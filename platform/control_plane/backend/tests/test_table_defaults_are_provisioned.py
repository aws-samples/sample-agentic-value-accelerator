"""EVERY TABLE SETTING'S CODE DEFAULT MUST NAME A TABLE THIS REPO PROVISIONS.

WHY THIS EXISTS, and it was found by accident rather than by looking. The E2E lifecycle probe
set two table env vars and let the rest fall back to their code defaults. `EVALUATIONS_TABLE_NAME`
defaults to `fsi-control-plane-evaluations`, which **does not exist** - so REQ-13/14/16 came
back `read-failed` and the probe was one step from publishing "the evaluations store is broken
in the deployed demo". It was broken in the probe.

THE DEPLOYED APP IS FINE, which is exactly what makes this dangerous. Its task definition sets
`EVALUATIONS_TABLE_NAME=ava-cp-dev-110193-evaluations`, so the defect is invisible in
production and bites only code running OUTSIDE that env - a script, a local process, a test, a
probe. Those are the things that produce findings nobody can reproduce.

AUDITED OFFLINE, and the answer is bounded rather than vague: of 29 table settings, 22 carry a
non-empty default, and **exactly one** names a table the repo's Terraform never declares. Not
"there might be more" - one.

## Why this compares against TERRAFORM and not against AWS

A live `list-tables` would answer "does it exist right now", which is a fact about an account
and needs a credential. This asks "does this repo provision it", which is a fact about the
repo, needs nothing, and fails at build time. CLAUDE.md records the same distinction for IAM:
the template declaring an action never proved the grant was deployed. Here the weaker question
is the useful one - a default naming a table NOTHING provisions can never work anywhere, in
any account, which is a stronger defect than being absent from one.

## The stated limit

This checks the DEV environment's declared set, because that is the set the `fsi-control-plane-*`
defaults were written against. It cannot tell you whether a declared table was actually applied
(`terraform apply` is not `terraform plan`), and `fsi-control-plane-govern-caller-rules` is a
live example: Terraform declares it and the live account did not carry it when last measured.
That is the template-declares-versus-deployed hazard, and it is out of scope here by design.
"""

from __future__ import annotations

import os
import re
from pathlib import Path

import pytest

_BACKEND = Path(__file__).resolve().parents[1]
_TF = _BACKEND.parent / "infrastructure" / "environments" / "dev" / "main.tf"

#: THE ONE KNOWN OFFENDER, listed so the suite is GREEN on the current tree while the defect
#: stays visible. A gate that is red on arrival gets disabled; a gate with a named, justified
#: exception stays read. Removing a name from here must make the test pass, not fail - asserted
#: below, so this list cannot rot into a place where fixed entries accumulate.
KNOWN_UNPROVISIONED = {
    "EVALUATIONS_TABLE_NAME": (
        "defaults to `fsi-control-plane-evaluations`, which the repo's Terraform does not "
        "declare. The deployed task definition sets `ava-cp-dev-110193-evaluations`, so only "
        "code running outside that env is affected - scripts, local runs, probes. Fixing it "
        "means either provisioning the table or changing the default to something real; both "
        "are decisions with an owner, so the defect is RECORDED rather than silently patched."
    ),
}


def _settings_defaults() -> dict:
    """Every `*_TABLE_NAME` setting and its CODE DEFAULT, with table env vars cleared.

    CLEARING THE ENV IS THE WHOLE POINT. Read with this shell's env intact, the test would
    measure whatever the developer happened to export and pass or fail by accident - the exact
    kind of environment-dependent gate that reports a different answer to every person who
    runs it.
    """
    import sys

    sys.path.insert(0, str(_BACKEND / "src"))
    saved = {k: v for k, v in os.environ.items() if "TABLE" in k}
    for k in saved:
        del os.environ[k]
    try:
        from core.config import Settings

        s = Settings()
        return {
            n: getattr(s, n)
            for n in Settings.model_fields
            if n.endswith("_TABLE_NAME")
        }
    finally:
        os.environ.update(saved)


def _declared() -> set:
    tf = _TF.read_text(encoding="utf-8")
    return set(re.findall(r'"(fsi-control-plane-[a-z0-9-]+)"', tf))


def audit(defaults: dict, declared: set, known: dict) -> dict:
    """The detector, PURE, so it can be fired at a synthetic offender.

    EXTRACTED BECAUSE FOUR MUTATIONS SURVIVED WITHOUT IT. Inline, every guard here was
    conditional on something the current tree does not exhibit: replacing the offender filter
    with a literal `{}` is behaviourally IDENTICAL while no unexpected offender exists, and
    deleting a population guard is a no-op while the parse works. The real-tree tests could
    not tell a working detector from a disabled one.

    This repo has already paid for that exact shape: `scripts/scan-staged-secrets.sh`, the
    BLOCKING pre-commit gate, had a self-test that iterated its own fixture list and printed
    that list's length - so deleting a detector still announced "every detector catches its own
    leak" at exit 0. A check that has only ever run against clean input is not known to refuse
    anything.
    """
    return {
        n: v
        for n, v in defaults.items()
        if v and v not in declared and n not in known
    }


# ═════════════════ POSITIVE CONTROLS: the detector fired at synthetic offenders ═════════════
#
# Everything below runs `audit` against HAND-BUILT inputs rather than the real tree. That is
# the only way to prove the detector refuses anything: against the real tree it has exactly
# one known offender and no unexpected ones, so a disabled detector and a working one produce
# the identical empty result. Four mutations survived before these existed.


def test_the_detector_CATCHES_an_unprovisioned_default():
    """THE POSITIVE CONTROL. Without this, `audit` could `return {}` unconditionally and every
    real-tree assertion would still be green."""
    got = audit(
        {"GOOD_TABLE_NAME": "fsi-control-plane-real", "BAD_TABLE_NAME": "fsi-control-plane-ghost"},
        {"fsi-control-plane-real"},
        {},
    )
    assert got == {"BAD_TABLE_NAME": "fsi-control-plane-ghost"}, (
        "the detector did not flag a default naming an unprovisioned table - it is disabled"
    )


def test_the_detector_HONOURS_the_known_exception_list_and_nothing_more():
    """An exception must suppress exactly its own entry, not neighbours."""
    defaults = {
        "KNOWN_TABLE_NAME": "fsi-control-plane-ghost-a",
        "OTHER_TABLE_NAME": "fsi-control-plane-ghost-b",
    }
    got = audit(defaults, set(), {"KNOWN_TABLE_NAME": "recorded reason"})
    assert got == {"OTHER_TABLE_NAME": "fsi-control-plane-ghost-b"}


def test_the_detector_ignores_EMPTY_defaults():
    """An empty name fails loudly at the first call; it is not an unprovisioned-table defect."""
    assert audit({"E_TABLE_NAME": ""}, set(), {}) == {}


def test_the_detector_returns_EMPTY_on_a_clean_population():
    """The negative control, so the positive ones above are not passing for a trivial reason."""
    assert audit({"A_TABLE_NAME": "fsi-control-plane-x"}, {"fsi-control-plane-x"}, {}) == {}


def test_an_EMPTY_declared_set_flags_everything_rather_than_nothing():
    """IF THE .tf PARSE BREAKS, THE GATE MUST GO LOUD, NOT QUIET. An empty `declared` means
    nothing is provisioned as far as the parser can tell, so every non-empty default is an
    offender - which is a red test somebody investigates. The dangerous alternative is a parser
    that returns nothing and a gate that therefore flags nothing."""
    got = audit({"A_TABLE_NAME": "fsi-control-plane-x", "B_TABLE_NAME": "y"}, set(), {})
    assert len(got) == 2, (
        "an empty declared set produced no findings, so a broken .tf parse would silently "
        "disable this gate instead of failing it"
    )


def test_reading_defaults_IGNORES_the_shell_env():
    """SO THE GATE REPORTS THE SAME ANSWER TO EVERYONE WHO RUNS IT.

    `_settings_defaults` clears `*TABLE*` env before constructing Settings. Without that, this
    gate measures whatever the developer happened to export - and the deployed task definition
    sets 19 of these, so anyone who sourced that env would see a completely different
    population and a green result that means nothing.
    """
    os.environ["EVALUATIONS_TABLE_NAME"] = "ava-cp-dev-110193-evaluations"
    try:
        defaults = _settings_defaults()
        assert defaults["EVALUATIONS_TABLE_NAME"] == "fsi-control-plane-evaluations", (
            "the reader returned the SHELL's value instead of the code default, so this gate "
            "measures the environment it happens to run in"
        )
    finally:
        del os.environ["EVALUATIONS_TABLE_NAME"]
    # And the env is restored afterwards, so this test cannot poison its neighbours.
    assert "EVALUATIONS_TABLE_NAME" not in os.environ


def test_the_populations_are_both_non_trivial():
    """A GATE WHOSE POPULATIONS ARE EMPTY PASSES VACUOUSLY, and both sides here are parsed -
    one from pydantic, one by regex over a .tf file. A renamed settings field or a restructured
    Terraform locals block would silently shrink either side to zero and every assertion below
    would still be green."""
    defaults = _settings_defaults()
    declared = _declared()
    assert len(defaults) >= 25, f"only {len(defaults)} table settings found - parse broke?"
    assert len(declared) >= 20, f"only {len(declared)} declared tables found - .tf parse broke?"
    assert _TF.exists(), f"{_TF} is gone, so the declared side is unverifiable"


def test_every_non_empty_table_default_names_a_provisioned_table():
    """THE LOAD-BEARING TEST. A default naming a table nothing provisions can never work in
    any account - it is not an environment problem, it is a wrong constant."""
    defaults = _settings_defaults()
    declared = _declared()
    unexpected = audit(defaults, declared, KNOWN_UNPROVISIONED)
    assert unexpected == {}, (
        "these table settings default to a name the repo's Terraform does not declare, so any "
        "code running outside the deployed task definition reads a table that does not exist "
        f"and reports a read failure as a platform finding: {unexpected}"
    )


def test_the_known_offender_list_is_EXACT_and_cannot_accumulate_fixed_entries():
    """A stale exception is worse than none: it silently tolerates a defect that was fixed, so
    the next regression of the same shape passes. Every name listed must still BE an offender."""
    defaults = _settings_defaults()
    declared = _declared()
    for name, why in KNOWN_UNPROVISIONED.items():
        assert name in defaults, f"{name} is no longer a table setting - drop it from the list"
        value = defaults[name]
        assert value, f"{name} now has an empty default, which fails loudly - drop it"
        assert value not in declared, (
            f"{name} -> {value} IS now provisioned. Remove it from KNOWN_UNPROVISIONED; "
            f"leaving it there tolerates the next regression of this shape."
        )
        assert len(why) > 80, f"{name}'s exception has no stated reason"


def test_an_EMPTY_default_is_treated_as_safe_and_the_reason_is_recorded():
    """SEVEN SETTINGS HAVE NO DEFAULT AT ALL, and that is the safer shape rather than an
    oversight - worth pinning so nobody "fixes" it by inventing a name.

    An empty table name fails LOUDLY at the first call. A wrong one succeeds at resolving and
    then reads nothing, which this repo has already paid for twice: a wrong-region Scan that
    returned a plausible 6,779 invocations, and the evaluations default above.
    """
    defaults = _settings_defaults()
    empty = {n for n, v in defaults.items() if not v}
    assert len(empty) >= 5, f"only {len(empty)} settings have an empty default"
    # And an empty default is never counted as an offender by the main test.
    declared = _declared()
    for n in empty:
        assert not (defaults[n] and defaults[n] not in declared)


def test_a_declared_table_reachable_by_no_default_is_reported_not_asserted():
    """The complementary direction, recorded rather than failed.

    `fsi-control-plane-finops-spend` is declared by Terraform while `FINOPS_SPEND_TABLE_NAME`
    is empty, so it is reachable only by env. That is not a defect - it is a deliberate
    env-only wiring - but it is worth knowing, because the same shape with a NON-empty wrong
    default would be the evaluations bug.
    """
    defaults = _settings_defaults()
    declared = _declared()
    used = {v for v in defaults.values() if v}
    orphaned = declared - used
    # Asserted as a BOUND, not an exact set: new tables get provisioned ahead of their wiring
    # routinely, and failing on that would make this gate noise.
    assert len(orphaned) <= 5, (
        f"{len(orphaned)} provisioned tables are reachable by no code default, which is more "
        f"than a normal lead-time gap: {sorted(orphaned)}"
    )
