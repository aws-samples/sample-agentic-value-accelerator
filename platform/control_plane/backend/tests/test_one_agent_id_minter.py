"""The fleet agent id is minted in ONE place, and nothing re-derives a prefix inline.

WHY THIS GATE EXISTS, measured 2026-11-12. The conversion from AWS discovery's (platform,
bare_id) pair to the `agentcore-<id>` / `bedrock-<id>` form that every Govern endpoint and
surface speaks was implemented **19 times**: two byte-identical `_prefixed_id`
staticmethods and 17 inline f-strings across eight service modules. The inverse was
already centralised, so the parse had one home and the build had nineteen.

THE PREFIX IS NOT COSMETIC, which is what makes this worth a gate rather than a cleanup.
Handed an unprefixed id, the kill-switch backend probes BOTH control planes and acts on
whichever answers. A dropped or wrong prefix therefore does not raise — it attaches an IAM
Deny to a different agent than the caller named. Nineteen independent chances at that, and
no single place to fix it once.

THE POPULATION IS THE FILESYSTEM, NOT A LIST. Every `.py` under `src/` is scanned. A gate
that enumerated "the files allowed to mint ids" would be the same defect in test form: a
tenth service could start minting inline and nothing would add it to the list. The
allow-list here is of MINTER LOCATIONS (one module), which is the thing that must not
grow, and it is asserted to exist and to be the only definition.
"""

from __future__ import annotations

import re
from pathlib import Path

import pytest

SRC = Path(__file__).resolve().parents[1] / "src"
MINTER = SRC / "core" / "agent_id.py"

#: Files permitted to contain a literal prefix, with the reason each one is exempt.
#: Stated as a dict so an unexplained exemption is impossible to add.
ALLOWED: dict[str, str] = {
    "core/agent_id.py":
        "the minter itself — PLATFORM_PREFIXES is the single definition",
    "services/agent_registry_control_metadata.py":
        "holds the older `strip_agent_prefix` parse plus `agent_id_from_runtime_arn`; "
        "deliberately left in place because that module guarantees it builds no AWS "
        "clients at import so the registry schema can be gate-tested without "
        "credentials. Collapsing it into core/agent_id.py is a separate change with its "
        "own callers to re-point.",
}

#: An inline mint: an f-string that pastes a bare id directly after a platform prefix.
INLINE_MINT = re.compile(r'f"(?:agentcore|bedrock)-\{')


def _py_files() -> list[Path]:
    return sorted(p for p in SRC.rglob("*.py") if "__pycache__" not in p.parts)


def test_the_scan_has_a_real_population() -> None:
    """Non-vacuity floor.

    Without this, a wrong `SRC` path or a typo in the glob yields zero files and every
    assertion below passes by having nothing to read — the documented failure mode of a
    scan whose reach is not pinned.
    """
    files = _py_files()
    assert len(files) > 300, f"only {len(files)} python files found under {SRC}"
    assert MINTER.exists(), f"the minter is missing at {MINTER}"


def test_exactly_one_module_defines_the_prefix_mapping() -> None:
    """`PLATFORM_PREFIXES` is the single source of the platform -> prefix pair."""
    definers = [
        p.relative_to(SRC).as_posix()
        for p in _py_files()
        if re.search(r"^PLATFORM_PREFIXES\s*:", p.read_text(encoding="utf-8"), re.M)
    ]
    assert definers == ["core/agent_id.py"], (
        f"expected exactly one definition of PLATFORM_PREFIXES, found {definers}"
    )


def test_no_service_mints_a_prefixed_id_inline() -> None:
    """The 17 inline f-strings are gone and cannot come back unnoticed."""
    offenders: list[str] = []
    for p in _py_files():
        rel = p.relative_to(SRC).as_posix()
        if rel in ALLOWED:
            continue
        if INLINE_MINT.search(p.read_text(encoding="utf-8")):
            offenders.append(rel)
    assert not offenders, (
        "these files mint a fleet agent id inline instead of calling "
        "core.agent_id.fleet_agent_id: " + ", ".join(offenders)
        + ". An inline prefix is 19-way duplication of the one conversion that, when "
        "wrong, routes an IAM Deny to a different agent than the caller named."
    )


def test_every_exemption_names_a_file_that_exists_and_a_reason() -> None:
    """An allow-list entry for a deleted file is how an exemption outlives its reason."""
    for rel, reason in ALLOWED.items():
        assert (SRC / rel).exists(), f"ALLOWED names a missing file: {rel}"
        assert len(reason) > 40, f"ALLOWED[{rel}] needs a real reason, got {reason!r}"


def test_the_exemptions_are_actually_used() -> None:
    """A stale exemption is as bad as a missing one — it hides a future offender.

    If an allow-listed file stops containing a literal prefix, the entry should go, or the
    next file to be added under that name inherits a silent pass.
    """
    unused = [
        rel for rel in ALLOWED
        if not re.search(r"(agentcore|bedrock)-", (SRC / rel).read_text(encoding="utf-8"))
    ]
    assert not unused, f"these exemptions are no longer needed and should be removed: {unused}"


# ───────────────────────────── behaviour of the minter ─────────────────────────────

def test_both_platforms_mint_distinct_prefixes() -> None:
    from core.agent_id import fleet_agent_id

    ac = fleet_agent_id("agentcore-runtime", "SAME")
    br = fleet_agent_id("bedrock-agent", "SAME")
    assert ac == "agentcore-SAME"
    assert br == "bedrock-SAME"
    # Independently-sourced right-hand sides above, so this is not a derived-vs-derived
    # comparison that would mutate together; the inequality guards the one mutation that
    # silently routes to the wrong control plane.
    assert ac != br


def test_an_unknown_platform_returns_the_bare_id_rather_than_inventing_a_prefix() -> None:
    from core.agent_id import fleet_agent_id

    assert fleet_agent_id("martian-runtime", "ABC") == "ABC"
    assert fleet_agent_id(None, "ABC") == "ABC"


def test_an_empty_id_never_yields_a_bare_prefix() -> None:
    """`"agentcore-"` is a syntactically valid id pointing at nothing."""
    from core.agent_id import fleet_agent_id

    assert fleet_agent_id("agentcore-runtime", "") == ""
    assert fleet_agent_id("agentcore-runtime", None) == ""
    assert fleet_agent_id("agentcore-runtime", "   ") == ""


def test_round_trip_survives_an_id_containing_the_delimiter() -> None:
    """A real AgentCore runtime id ends in `-<10 chars>`, so a split-on-dash truncates."""
    from core.agent_id import fleet_agent_id, strip_fleet_agent_id

    bare = "my-runtime-aBcDeFgHiJ"
    minted = fleet_agent_id("agentcore-runtime", bare)
    assert minted == "agentcore-my-runtime-aBcDeFgHiJ"
    assert strip_fleet_agent_id(minted) == bare


def test_strip_leaves_an_UNPREFIXED_id_completely_alone() -> None:
    """The branch the round-trip test above does NOT cross, found by mutation.

    `strip_fleet_agent_id` mutated to `raw.split("-", 1)[1] if "-" in raw else raw`
    SURVIVED the round-trip assertion, because for a *prefixed* input that expression
    returns exactly the right answer — `"agentcore-my-runtime-X".split("-", 1)[1]` is
    `"my-runtime-X"`. The two implementations only diverge on an id that carries NO known
    prefix, which the round-trip never supplies.

    That divergence is the dangerous one in production: discovery rows and registry
    records both hold bare ids, so a strip that chops at the first dash silently renames
    `my-runtime-aBcDeFgHiJ` to `runtime-aBcDeFgHiJ` — an id that matches no agent, on a
    path whose whole job is identity.
    """
    from core.agent_id import strip_fleet_agent_id

    for untouched in (
        "my-runtime-aBcDeFgHiJ",   # bare id that merely CONTAINS dashes
        "runtime-with-many-dashes",
        "nodashes",
        "agentcorefake-X",         # starts like a prefix but is not one
        "bedrockish-Y",
    ):
        assert strip_fleet_agent_id(untouched) == untouched, (
            f"strip must not alter {untouched!r}: it carries no known platform prefix"
        )


def test_is_fleet_agent_id_rejects_a_bare_prefix_and_a_bare_id() -> None:
    from core.agent_id import is_fleet_agent_id

    assert is_fleet_agent_id("agentcore-X") is True
    assert is_fleet_agent_id("bedrock-X") is True
    assert is_fleet_agent_id("X") is False
    assert is_fleet_agent_id("agentcore-") is False
    assert is_fleet_agent_id(None) is False


def test_require_refuses_rather_than_returning_an_unroutable_id() -> None:
    """The act-path variant. Returning a bare id here is the defect, not the fallback."""
    from core.agent_id import require_fleet_agent_id

    assert require_fleet_agent_id("bedrock-agent", "A") == "bedrock-A"
    with pytest.raises(ValueError) as exc:
        require_fleet_agent_id("martian-runtime", "A")
    # The message must name BOTH inputs and the known platforms, or the caller cannot tell
    # which half was wrong.
    msg = str(exc.value)
    assert "martian-runtime" in msg
    assert "agentcore-runtime" in msg and "bedrock-agent" in msg


def test_the_two_former_duplicates_now_delegate() -> None:
    """Both `_prefixed_id` staticmethods must call the minter, not re-implement it."""
    for rel in (
        "services/govern_fleet_actions_service.py",
        "services/govern_inventory_gate_service.py",
    ):
        body = (SRC / rel).read_text(encoding="utf-8")
        assert "return fleet_agent_id(platform, bare_id)" in body, (
            f"{rel} no longer delegates to the minter"
        )
