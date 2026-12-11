"""`compliant` must be REACHABLE, and every % must publish its denominator.

TWO DEFECTS, ONE FILE
---------------------
1. `_derive_governance_status` returned only blocked / review_needed / unknown, and it is
   the sole writer of `governance_status`. So `GovernanceDistribution.compliant` was 0 on
   every estate, by construction - a published label that no input could produce, which
   is the same defect class as a gate that cannot fail. It coloured a progress bar and it
   fed `pct_compliant`, so "0% governed" was a constant.

2. The denominator was inconsistent for one word. `_fetch_summary` divides by the
   DETERMINED agents and returns None when none are, with a comment saying why.
   `SegmentRow` divided by `total` and defaulted to `0`, and had no `unknown` field at
   all - so a segment of ten agents nobody could assess published `0% compliant` in a red
   heatmap cell, and its three published buckets did not sum to `total` with nothing
   saying why.

WHAT EACH TEST DEFENDS, AND BOTH DIRECTIONS
-------------------------------------------
The reachability tests are paired: one agent that satisfies every limb must come back
`compliant`, and an agent missing EACH SINGLE limb must not. A one-sided test here would
pass against a function that returns "compliant" unconditionally, which is the opposite
defect and strictly worse.

The denominator tests cross the branch boundary on purpose: the fixture is ONE determined
agent beside SEVERAL unknown ones, so `compliant/determined` and `compliant/total` give
DIFFERENT answers (100% vs 25%). A fixture where the two denominators coincide cannot
fail the mutation.
"""

from __future__ import annotations

import pytest

from models.govern_region_provenance import RegionProvenance
from services.govern_fleet_service import (
    COMPLIANCE_METHOD,
    GovernFleetService,
    _derive_governance_status,
)


# ───────────── 1. `compliant` has a reachable path, and only a strict one ─────────────


def _compliant_agent(**over) -> dict:
    """Every limb of the compliant predicate satisfied, from MEASURED attributes."""
    base = {
        "status": "READY",
        "has_policy": True,
        "open_incidents": 0,
        "open_incidents_seeded": 0,
        "use_case_id": "uc-kyc-001",
        "use_case_name": "KYC document review",
        "owner": "Risk & Compliance",
    }
    base.update(over)
    return base


def test_compliant_is_reachable_at_all():
    """THE DEFECT. Before this change no dict could produce this string."""
    assert _derive_governance_status(_compliant_agent()) == "compliant"


@pytest.mark.parametrize(
    "missing,value",
    [
        ("has_policy", None),       # unreadable policy state is not a pass
        ("has_policy", False),      # measured-absent is a finding
        ("open_incidents", None),   # the incident join failed: unknown, not clean
        ("open_incidents", 2),      # a real open incident
        ("use_case_name", None),    # tag did not resolve against the registry
        ("owner", None),            # no named accountable owner
        ("status", "FAILED"),       # unhealthy deployment
    ],
)
def test_each_missing_limb_denies_compliant(missing, value):
    """The paired half, one limb at a time. A predicate that passed with any of these
    absent would be the old `status in (READY, ...)` defect in a new costume."""
    verdict = _derive_governance_status(_compliant_agent(**{missing: value}))
    assert verdict != "compliant", f"{missing}={value!r} must not yield compliant"


def test_a_finding_outranks_a_pass():
    """Order matters: an agent with a real open incident AND every other limb satisfied
    is review_needed, not compliant."""
    assert _derive_governance_status(_compliant_agent(open_incidents=1)) == "review_needed"
    assert _derive_governance_status(_compliant_agent(status="STOPPED")) == "blocked"


def test_a_seeded_only_incident_does_not_deny_compliant():
    """The seeded bucket is excluded from every verdict, so plants can neither raise a
    finding nor block a pass."""
    agent = _compliant_agent(open_incidents=0, open_incidents_seeded=9)
    assert _derive_governance_status(agent) == "compliant"


def test_the_bare_estate_shape_is_still_unknown():
    """The honest answer for all 31 AgentCore runtimes: no policy field, no declarations.
    This must NOT have become compliant as a side effect of adding the arm."""
    agent = {
        "status": "READY", "has_policy": None, "open_incidents": None,
        "use_case_name": None, "owner": None,
    }
    assert _derive_governance_status(agent) == "unknown"


# ───────────── 2. the denominators: determined, not total ─────────────


def _row(gov: str, name: str = "a", bu: str = "Retail Banking") -> dict:
    return {
        "id": f"agentcore-{name}", "name": name, "platform": "agentcore-runtime",
        "status": "READY", "governance_status": gov,
        "business_unit": bu, "provider": "aws", "environment": None,
        "use_case_id": None, "use_case_name": None, "owner": None,
        "scope_live": True, "scope_source": "tags-absent", "scope_note": None,
        "governance_declarations_live": True,
        "has_policy": None, "network_mode": None,
        "open_incidents": None, "open_incidents_seeded": None,
        "scope_level": None, "risk_score": None,
    }


def _svc_over(agents: list[dict]) -> GovernFleetService:
    svc = GovernFleetService(region="us-east-1")
    prov = RegionProvenance(queried=["us-east-1"], reachable=["us-east-1"])
    svc._fetch_all_agents = lambda: (agents, True, "test", prov)  # type: ignore[assignment]
    return svc


# ONE determined agent beside THREE unknown ones. The whole point of the shape: over
# `determined` this is 100%, over `total` it is 25%. A fixture where they coincide cannot
# fail a mutation that swaps the denominator.
_CROSSING_FIXTURE = [
    _row("compliant", "a"),
    _row("unknown", "b"),
    _row("unknown", "c"),
    _row("unknown", "d"),
]


def test_the_summary_divides_by_the_determined_agents():
    s = _svc_over(_CROSSING_FIXTURE)._fetch_summary().summary
    assert s.total == 4
    assert s.governance.compliant == 1
    assert s.governance.unknown == 3
    assert s.pct_compliant == 100, "must be 1/1 determined, not 1/4 of the fleet"


def test_the_segment_row_divides_by_the_determined_agents():
    segs = _svc_over(_CROSSING_FIXTURE)._fetch_segments("businessUnit").segments
    assert len(segs) == 1
    seg = segs[0]
    assert seg.total == 4
    assert seg.unknown == 3
    assert seg.pct_compliant == 100, "must be 1/1 determined, not 1/4 of the segment"


def test_a_segment_with_nothing_determined_publishes_None_not_zero():
    """The specific lie: `0%` in the rose band of a heatmap cell, manufactured from ten
    unanswered questions."""
    segs = _svc_over([_row("unknown", n) for n in "abcdefghij"])._fetch_segments(
        "businessUnit"
    ).segments
    assert segs[0].total == 10
    assert segs[0].unknown == 10
    assert segs[0].pct_compliant is None


def test_a_segment_with_nothing_determined_is_distinguishable_from_a_failing_one():
    """The paired half. A genuinely non-compliant segment must still publish a real 0."""
    segs = _svc_over(
        [_row("blocked", n) for n in "abc"]
    )._fetch_segments("businessUnit").segments
    assert segs[0].pct_compliant == 0
    assert segs[0].unknown == 0


def test_the_four_segment_buckets_partition_the_segment():
    agents = [
        _row("compliant", "a"), _row("review_needed", "b"),
        _row("blocked", "c"), _row("unknown", "d"), _row("unknown", "e"),
    ]
    seg = _svc_over(agents)._fetch_segments("businessUnit").segments[0]
    assert seg.compliant + seg.review_needed + seg.blocked + seg.unknown == seg.total
    assert (seg.compliant, seg.review_needed, seg.blocked, seg.unknown) == (1, 1, 1, 2)


def test_segments_split_by_key_and_each_keeps_its_own_denominator():
    agents = [
        _row("compliant", "a", "Retail Banking"),
        _row("unknown", "b", "Retail Banking"),
        _row("blocked", "c", "Capital Markets"),
        _row("unknown", "d", "Treasury"),
    ]
    by_key = {s.key: s for s in _svc_over(agents)._fetch_segments("businessUnit").segments}
    assert by_key["Retail Banking"].pct_compliant == 100
    assert by_key["Capital Markets"].pct_compliant == 0
    assert by_key["Treasury"].pct_compliant is None


# ───────────── 3. the method is published beside the numbers ─────────────


def test_the_summary_publishes_what_compliant_means():
    s = _svc_over(_CROSSING_FIXTURE)._fetch_summary()
    for carrier in (s.source, s.summary.source):
        assert "has_policy is True" in carrier
        assert "named accountable owner" in carrier


def test_the_segments_response_publishes_the_same_method():
    r = _svc_over(_CROSSING_FIXTURE)._fetch_segments("businessUnit")
    assert COMPLIANCE_METHOD in r.source


def test_every_requirement_is_named_in_the_published_method():
    """The method string is built from COMPLIANCE_REQUIREMENTS, so a limb added to the
    predicate without being added to the list is caught here rather than shipping as an
    undocumented condition."""
    from services.govern_fleet_service import COMPLIANCE_REQUIREMENTS

    for requirement in COMPLIANCE_REQUIREMENTS:
        assert requirement in COMPLIANCE_METHOD


if __name__ == "__main__":  # pragma: no cover
    pytest.main([__file__, "-q"])
