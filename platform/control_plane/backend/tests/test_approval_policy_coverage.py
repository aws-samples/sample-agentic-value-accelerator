"""NO GOVERNED ACT MAY FALL THROUGH TO AUTO-APPROVE UNNOTICED.

══════════════════════════════════════════════════════════════════════════════════════════
THE DEFECT THIS FILE EXISTS FOR
══════════════════════════════════════════════════════════════════════════════════════════

`approval_policy_engine._evaluate` returns `PolicyVerdict(mode=MODE_AUTO_APPROVE)` when NO
policy matches. That is a deliberate fail-open and it is defensible -- a control plane that
blocked every unmodelled action would be unusable -- but it makes policy COVERAGE the only
thing standing between a governed act and self-approval, and coverage was checked by nothing.

Two live consequences, both measured 2026-11-12 against the running stack:

  1. **`resource_kind="model"` was absent from the bootstrap seed.** The row governing model
     approvals had been hand-created through the API on 2026-11-02 -- it exists in one
     DynamoDB table and in no code -- so a fresh deployment governed no model decision at
     all and every model self-approved. The hand-made row's own description says that is
     exactly why someone created it, which means the hole was known for the resource-kind
     axis and fixed only in data.

  2. **The same fall-through exists on the ACTION axis, and that one bit.** The hand-made
     row covered `action_pattern="deploy"`:

         POST /approval-policies/match {resource_kind: model, action: deploy} -> 1 match
         POST /approval-policies/match {resource_kind: model, action: invoke} -> matches: []

     So an approval recorded for a model being INVOKED -- the verb that fits a model already
     serving production traffic -- came back `policy_id: ""`, `policy_name: ""`. A
     governance decision that no policy governed. Found by TAKING the act during an
     end-to-end traversal, not by reading code: an empty match list and a deliberate
     auto-approve look identical from the outside.

── POPULATION DERIVED FROM THE TWO CONSTANTS ────────────────────────────────────────────
The enrolment is the cartesian product of `RESOURCE_KINDS` x `ACTION_VERBS`, read out of
`api/routes/approval_policies.py`, evaluated through the REAL engine. So a new resource kind
or a new action verb enrols itself and must be either covered or named here -- it cannot
arrive silently. A hand-written list of "the kinds we care about" would be the same artefact
as the thing it checks.

── WHAT IS DELIBERATELY NOT ASSERTED ────────────────────────────────────────────────────
This file does NOT demand that every kind require approval. `application/deploy` is seeded
`auto_approve` ON PURPOSE and that is a legitimate operator choice. The property is that the
outcome be a DECISION -- a matching policy, whatever its mode -- rather than the absence of
one. `MODE_AUTO_APPROVE` reached by a matching policy is governed; reached by no match it is
a gap wearing the same name, and the verdict object cannot tell you which you got without
`policy_id`.
"""

from __future__ import annotations

import importlib
import sys
from pathlib import Path

import pytest

_SRC = Path(__file__).resolve().parents[1] / "src"
if str(_SRC) not in sys.path:
    sys.path.insert(0, str(_SRC))

policies_route = importlib.import_module("api.routes.approval_policies")
engine = importlib.import_module("services.approval_policy_engine")
bootstrap = importlib.import_module("services.approval_policy_bootstrap")

#: Every `resource_kind` the API will accept, minus the wildcard (a policy, not a subject).
KINDS = [k for k in policies_route.RESOURCE_KINDS if k != "*"]
#: Every coarse action verb, minus the wildcard.
VERBS = [v for v in policies_route.ACTION_VERBS if v != "*"]

#: Seed rows as the bootstrap declares them. The constant is module-private (`_DEFAULTS`),
#: so it is referenced by name and the fixture FAILS rather than skips if it moves.
SEED = getattr(bootstrap, "_DEFAULTS", None)

#: ════════════════════════════════════════════════════════════════════════════════════════
#: KINDS THE SEED DELIBERATELY DOES NOT COVER. Named, so the set can only shrink in a diff.
#:
#: Each entry is a gap somebody must own, not a kind that is safe. `harness` and `memory`
#: are authorable through the API and seeded by nothing, so every harness and memory
#: decision self-approves on a fresh deployment. Left alone here rather than guessed at:
#: choosing a level and a mode for another module's resource type is a policy decision, and
#: a wrong default that blocks a legitimate flow is worse than a named gap.
UNSEEDED_KINDS = {"harness", "memory"}


def _verdict(kind: str, action: str, rows):
    """Evaluate through the REAL engine, with only the policy LOAD substituted.

    `engine.evaluate(kind, resource_id, action)` calls `_load_active_policies()` itself --
    a DynamoDB scan -- so the rows cannot be passed in. Patching that one function keeps
    every line that matters under test: the `fnmatch` globbing on kind, resource and action,
    `_score`'s priority ordering, `_normalize_mode`'s absent-mode default, and the no-match
    fall-through. Reimplementing the matcher in this file would grade a copy instead.
    """
    original = engine._load_active_policies
    # `(rows, read_ok, why_not)` since 2026-11-13. The loader used to return a bare list
    # and returned `[]` for three different situations — table absent, scan raised, and
    # genuinely no policies — so `evaluate` could not tell a DEAD policy store from an
    # empty one and auto-approved for both. `read_ok=True` here is the right stub for this
    # file: every test below supplies real rows and asks what the MATCHER does with them,
    # which is a question about a successful read. The read-failure arm is graded in
    # tests/test_approval_policy_fails_closed.py.
    engine._load_active_policies = lambda: (list(rows), True, "")
    try:
        return engine.evaluate(kind, "any-resource-id", action)
    finally:
        engine._load_active_policies = original


@pytest.fixture(scope="module")
def seed_rows():
    assert SEED, (
        "`approval_policy_bootstrap._DEFAULTS` is not reachable; this file cannot grade the "
        "seed. Fix the reference -- do not skip, a skip is not a pass."
    )
    rows = [dict(p, status="active") for p in SEED]
    assert len(rows) >= 8, f"only {len(rows)} seed rows found"
    return rows


def test_the_populations_are_real_and_derived():
    """Guards the enrolment itself: an empty product makes every assertion below vacuous."""
    assert len(KINDS) >= 6, f"only {len(KINDS)} resource kinds: {KINDS}"
    assert len(VERBS) >= 4, f"only {len(VERBS)} action verbs: {VERBS}"
    assert "model" in KINDS
    # The two verbs whose difference produced the defect.
    assert {"deploy", "invoke"} <= set(VERBS)


def test_no_match_now_QUEUES_rather_than_auto_approving(seed_rows):
    """RE-POINTED 2026-11-16. The fail-open this file was built around is CLOSED.

    This was `test_no_match_really_is_auto_approve`, and its docstring said exactly the
    right thing: *"Pins the fail-open, so the rest of this file is testing a real hazard.
    If this ever stops being true the hazard is gone and these assertions become
    belt-and-braces -- but it must be shown, not assumed, because every other test here
    rests on it."*

    It has stopped being true, deliberately. `evaluate()` now returns
    `MODE_REQUIRE_APPROVAL` when the store is readable and nothing matches. So the hazard
    IS gone and the rest of this file is now belt-and-braces -- which is the outcome that
    docstring anticipated, and the reason it is quoted rather than deleted.

    Measured before the change: 0 of the 7 reachable `(kind, action)` pairs were uncovered,
    so closing it queues nothing on current code. What it buys is that a failed
    `seed_defaults()` -- whose failure is non-fatal at boot -- can no longer silently
    auto-approve the whole estate.

    THE COVERAGE ASSERTIONS BELOW STILL MATTER, and more than before. They are no longer
    "or it silently self-approves"; they are now "or it QUEUES", which is safe but is an
    operational stop. An uncovered verb is still a defect, just a loud one.
    """
    v = _verdict("model", "deploy", [])
    assert v.mode == engine.MODE_REQUIRE_APPROVAL, (
        "a readable store with no match must QUEUE, not approve"
    )
    assert not v.policy_id, "a no-match verdict must carry no policy id"
    # The FACT is unchanged even though the mode moved: nothing matched, so no rule is
    # accountable. Collapsing `governed` into the mode would undo `acd77a6c`.
    assert v.governed is False
    assert v.policy_read_ok is True, "the store answered; this is a measured absence"


@pytest.mark.parametrize("verb", VERBS)
def test_every_action_verb_on_a_model_is_governed_by_a_policy(seed_rows, verb):
    """THE ASSERTION THIS FILE EXISTS FOR.

    Not "requires approval" -- GOVERNED. A matching policy must be found, so the verdict is
    a decision rather than the absence of one. `invoke` is the case that was broken.
    """
    v = _verdict("model", verb, seed_rows)
    assert v.policy_id or v.policy_name, (
        f"model/{verb} matches NO policy, so it falls through to auto_approve. An approval "
        "recorded for it carries an empty policy_id -- a governance decision that no policy "
        "governed. Widen the seeded model policy's action_pattern."
    )


@pytest.mark.parametrize("kind", KINDS)
def test_every_resource_kind_is_either_seeded_or_named_as_a_gap(seed_rows, kind):
    """The resource-kind axis, as an accounting identity.

    A kind is covered for at least one verb, or it is in `UNSEEDED_KINDS` with a reason.
    Nothing may be silently uncovered -- that is how `model` came to be governed only by a
    hand-made row that no fresh deployment would have.
    """
    covered = any(
        (_verdict(kind, verb, seed_rows).policy_id or _verdict(kind, verb, seed_rows).policy_name)
        for verb in VERBS
    )
    if kind in UNSEEDED_KINDS:
        assert not covered, (
            f"{kind!r} is listed as an un-seeded gap but the seed now covers it -- remove it "
            "from UNSEEDED_KINDS so the set keeps shrinking"
        )
    else:
        assert covered, (
            f"{kind!r} matches no seeded policy for ANY action verb, so every decision about "
            "it self-approves on a fresh deployment. Seed a policy, or add it to "
            "UNSEEDED_KINDS with a reason for why that is acceptable."
        )


def test_the_model_policy_covers_every_verb_rather_than_one(seed_rows):
    """Pins the SHAPE, not just the outcome.

    Satisfying the per-verb test with five single-verb rows would pass while leaving the
    next verb uncovered. The point of `action_pattern="*"` is that a verb added to
    `ACTION_VERBS` is governed the day it appears.
    """
    model_rows = [p for p in seed_rows if p.get("resource_kind") == "model"]
    assert model_rows, "no model policy in the seed"
    assert any(str(p.get("action_pattern") or "*") == "*" for p in model_rows), (
        "no seeded model policy uses action_pattern='*', so a verb added to ACTION_VERBS "
        "would fall through to auto_approve until someone noticed"
    )


def test_a_seeded_kind_the_api_would_refuse_to_author_is_named():
    """FIXED 2026-11-15: the seeded-but-unauthorable set is now EMPTY, and the assertion
    below is the one that said so.

    This test used to read "THE MISMATCH RUNS BOTH WAYS, and I am reporting rather than
    fixing it", pinning `["agent", "custom", "skill"]` -- three policies that existed, were
    enforced, and **could not be edited or replaced through the API** -- and declining the
    fix because "aligning the two lists means deciding which of five resource types the API
    should accept, which is a policy call across three other modules."

    That reasoning was wrong on its own terms: the three modules had already decided.
    `api/routes/agents.py`, `skills.py` and `custom_resources.py` each call
    `approval_policy_engine.evaluate(kind=...)` with exactly those literals, so `agent`,
    `skill` and `custom` were the enforcement vocabulary while the authoring API refused
    them. Adding them to `RESOURCE_KINDS` chose nothing; it stopped the API contradicting
    its own engine. The user-visible symptom was an HTTP 400 from the Edit button the
    Approval Policies page drew on those three rows.

    `harness` and `memory` remain the INVERSE half and are still real: authorable here,
    seeded by nothing. They are named in `UNSEEDED_KINDS` above, not here.

    Kept as an accounting identity rather than deleted, so a future bootstrap entry for a
    kind the API refuses cannot arrive quietly. The engine-call-site direction and the
    frontend's copy of the same vocabulary are gated in
    tests/test_approval_policy_vocabulary.py.
    """
    seeded_kinds = {p.get("resource_kind") for p in (SEED or [])}
    unauthorable = sorted(k for k in seeded_kinds if k and k not in policies_route.RESOURCE_KINDS)
    assert unauthorable == [], (
        f"the seeded-but-unauthorable set is back: {unauthorable}. Every entry is a policy "
        "that is enforced but cannot be edited through the API -- the bootstrap writes to "
        "DynamoDB directly and never passes the allow-list, so a kind seeded here and "
        "missing from RESOURCE_KINDS produces a 400 on the Edit button. Add it to "
        "RESOURCE_KINDS in api/routes/approval_policies.py."
    )
