"""A [DEMO] incident must not drive a live governance verdict on /govern/fleet.

WHY THIS FILE EXISTS
--------------------
`isSeededIncident` existed in exactly one place the backend could not reach
(`frontend/src/components/govern/operations/incidentProvenance.ts`), so the fleet's
incident join had NO provenance filter. All six incidents in the reference account's
Operations store are demo seed written by `scripts/demo/seed_ai_ops_demo.py`; they come
back from DynamoDB with `live: true`, and from there they produced:

  * `governance_status = "review_needed"`     (_derive_governance_status rule 2)
  * `+14` per incident in the risk composite  (_derive_risk_score)
  * an entry in the attention queue           (_needs_attention)
  * a `* 12` risk charge in the Agent Registry (openIncidents, via the exceptions queue)

while `/govern/operations` correctly badged the same rows as seeded.

WHAT IS ASSERTED, AND WHY EACH HALF
-----------------------------------
BOTH directions, every time. A fix that moved every row into the seeded bucket would be
exactly as wrong as the original: it would hide a real incident from a verdict. So every
"a plant is excluded" test is paired with "a genuine row is still counted", and the
partition `measured + seeded == total` is asserted so neither bucket can silently eat the
other.

The fixture carries a `[DEMO] ` title AND an `AVA-DEMO-SEED:<slug>` tag because that is
what the seeder writes, and a one-marker fixture could not fail if the predicate were
mutated to require both.
"""

from __future__ import annotations

import pytest

from core.incident_provenance import (
    DEMO_SEED_MARKER,
    DEMO_SEED_TAG,
    DEMO_TITLE_PREFIX,
    is_seeded_incident,
    is_seeded_record,
    partition_incidents,
)
from models.govern_region_provenance import RegionProvenance
from services.govern_fleet_service import (
    GovernFleetService,
    _derive_governance_status,
    _derive_risk_score,
    _needs_attention,
)


# ─────────────────────────── 1. the predicate itself ───────────────────────────


def test_the_bare_demo_seed_tag_marks_a_row_seeded():
    assert is_seeded_incident("Latency breach", [DEMO_SEED_TAG]) is True


def test_the_slug_marker_tag_marks_a_row_seeded():
    assert is_seeded_incident("Latency breach", [f"{DEMO_SEED_MARKER}:oncall-gap"]) is True


def test_the_title_prefix_alone_marks_a_row_seeded():
    """The fallback arm: a row written before `tags` was forwarded still classifies."""
    assert is_seeded_incident(f"{DEMO_TITLE_PREFIX}Only 8 of 29 runtimes", []) is True


def test_a_genuine_row_is_not_seeded():
    assert is_seeded_incident("Latency breach on agent-7", ["prod", "sev2"]) is False


def test_an_unrelated_tag_containing_demo_is_not_the_marker():
    """Substring matching is the other half of the unfailable-gate family. `demo` is not
    `demo-seed`, and a tag merely CONTAINING the marker mid-string is not the marker."""
    assert is_seeded_incident("Latency breach", ["demo"]) is False
    assert is_seeded_incident("Latency breach", ["see-AVA-DEMO-SEED-docs"]) is False


def test_absent_fields_do_not_classify_a_row_as_seeded():
    """None/None must be measured, not seeded: an unclassifiable row has to stay in the
    total where it is visible, never be silently moved out of a numerator."""
    assert is_seeded_incident(None, None) is False


def test_is_seeded_record_reads_a_dict_and_an_object():
    assert is_seeded_record({"title": "x", "tags": [DEMO_SEED_TAG]}) is True
    assert is_seeded_record({"title": "x", "tags": []}) is False

    class Row:
        title = f"{DEMO_TITLE_PREFIX}x"
        tags = [f"{DEMO_SEED_MARKER}:s"]

    assert is_seeded_record(Row()) is True


def test_the_two_buckets_partition_the_input():
    rows = [
        {"title": "real-1", "tags": []},
        {"title": f"{DEMO_TITLE_PREFIX}plant", "tags": [DEMO_SEED_TAG]},
        {"title": "real-2", "tags": ["prod"]},
    ]
    measured, seeded = partition_incidents(rows)
    assert len(measured) == 2
    assert len(seeded) == 1
    assert len(measured) + len(seeded) == len(rows)


# ──────────────────── 2. the fleet join: the real code path ────────────────────


class _Incident:
    """Just the four fields `_apply_open_incidents` reads off a stored incident."""

    def __init__(self, title, tags, status, affected):
        self.title = title
        self.tags = tags
        self.status = status
        self.affected_agents = affected


class _Resp:
    def __init__(self, incidents, live=True, source="dynamodb"):
        self.incidents = incidents
        self.live = live
        self.source = source


def _join(monkeypatch, agents, incidents, live=True):
    """Run the REAL `_apply_open_incidents` over hand-built rows.

    Only the Operations store is stubbed, so the provenance split, the name matching and
    the note are the code under test.
    """
    svc = GovernFleetService(region="us-east-1")

    class _Ops:
        def __init__(self, *a, **kw):
            pass

        def list_incidents(self, **kw):
            return _Resp(incidents, live=live)

    import services.govern_operations_service as ops_mod

    monkeypatch.setattr(ops_mod, "GovernOperationsService", _Ops)
    return svc._apply_open_incidents(agents)


def _agent(name):
    return {
        "id": f"agentcore-{name}",
        "name": name,
        "platform": "agentcore-runtime",
        "status": "READY",
        "has_policy": None,
        "network_mode": None,
        "environment": None,
        "scope_level": None,
        "open_incidents": None,
        "open_incidents_seeded": None,
    }


# The seeder's own double marking: prefix on the human-visible title AND the slug tag.
def _plant(affected, status="open"):
    return _Incident(
        f"{DEMO_TITLE_PREFIX}Only 8 of 29 AgentCore runtimes are in the inventory",
        ["demo-seed", f"{DEMO_SEED_MARKER}:inventory-gap"],
        status,
        affected,
    )


def _real(affected, status="open"):
    return _Incident("Latency breach on soctriage", ["prod"], status, affected)


def test_a_seeded_incident_does_not_land_in_the_measured_bucket(monkeypatch):
    agents = [_agent("soctriage")]
    live, note = _join(monkeypatch, agents, [_plant(["soctriage"])])
    assert live is True
    assert agents[0]["open_incidents"] == 0
    assert agents[0]["open_incidents_seeded"] == 1


def test_a_genuine_incident_still_lands_in_the_measured_bucket(monkeypatch):
    """The paired half. Excluding plants must not exclude anything else."""
    agents = [_agent("soctriage")]
    live, note = _join(monkeypatch, agents, [_real(["soctriage"])])
    assert agents[0]["open_incidents"] == 1
    assert agents[0]["open_incidents_seeded"] == 0


def test_a_mixed_store_splits_rather_than_choosing(monkeypatch):
    agents = [_agent("soctriage")]
    _join(monkeypatch, agents, [_plant(["soctriage"]), _real(["soctriage"])])
    assert agents[0]["open_incidents"] == 1
    assert agents[0]["open_incidents_seeded"] == 1


def test_the_note_publishes_both_counts_and_names_the_predicate(monkeypatch):
    agents = [_agent("soctriage")]
    _, note = _join(monkeypatch, agents, [_plant(["soctriage"]), _real(["soctriage"])])
    assert "1 of 2 open incident(s) measured" in note
    assert "1 seeded" in note
    # The DETECTOR, carried with the number. A split whose predicate is not published is
    # a number nobody can check.
    assert "AVA-DEMO-SEED" in note
    assert "seed_ai_ops_demo.py" in note


def test_an_unreadable_store_leaves_both_buckets_unknown(monkeypatch):
    """None, not 0, in BOTH buckets: a failed read must not publish an incident-free
    fleet in either half."""
    agents = [_agent("soctriage")]
    live, note = _join(monkeypatch, agents, [], live=False)
    assert live is False
    assert agents[0]["open_incidents"] is None
    assert agents[0]["open_incidents_seeded"] is None


def test_the_project_target_naming_convention_still_resolves_a_plant(monkeypatch):
    """`soctriage_soctriage` is the `soctriage` an incident names — on BOTH buckets, or a
    plant would leak into the measured one through the fallback path."""
    agents = [_agent("soctriage_soctriage")]
    _join(monkeypatch, agents, [_plant(["soctriage"])])
    assert agents[0]["open_incidents"] == 0
    assert agents[0]["open_incidents_seeded"] == 1


def test_a_seeded_reference_to_an_unknown_agent_is_not_reported_as_unmatched(monkeypatch):
    """`unresolved` counts references matching no agent. A seeded reference that DOES
    match must not be double-counted as a dangling one."""
    agents = [_agent("soctriage")]
    _, note = _join(monkeypatch, agents, [_plant(["soctriage"])])
    assert "matched no agent" not in note


# ──────── 3. the verdicts: a plant must not grade the estate ────────


def test_a_plant_only_agent_is_not_review_needed():
    """Rule 2 of `_derive_governance_status` fired on the raw join, so six demo rows
    published `review_needed` for the agents they named."""
    agent = {"status": "READY", "open_incidents": 0, "open_incidents_seeded": 3,
             "has_policy": None}
    assert _derive_governance_status(agent) == "unknown"


def test_a_genuine_incident_is_still_review_needed():
    agent = {"status": "READY", "open_incidents": 3, "open_incidents_seeded": 0,
             "has_policy": None}
    assert _derive_governance_status(agent) == "review_needed"


def test_a_plant_only_agent_is_not_charged_risk_points():
    """`_derive_risk_score` adds 14 per incident. Over the measured bucket a plant adds
    nothing, so two otherwise identical agents score identically."""
    base = {"scope_level": 2, "environment": "dev", "has_policy": True}
    planted = _derive_risk_score({**base, "open_incidents": 0, "open_incidents_seeded": 5})
    clean = _derive_risk_score({**base, "open_incidents": 0, "open_incidents_seeded": 0})
    assert planted == clean
    # And the paired half: a real incident still moves the score.
    real = _derive_risk_score({**base, "open_incidents": 1, "open_incidents_seeded": 0})
    assert real is not None and clean is not None and real > clean


def test_a_plant_only_agent_does_not_need_attention():
    agent = {"governance_status": "compliant", "open_incidents": 0,
             "open_incidents_seeded": 4, "scope_level": 2, "environment": "dev"}
    assert _needs_attention(agent) is False
    assert _needs_attention({**agent, "open_incidents": 1}) is True


# ──────── 4. the aggregate: both buckets published, or neither ────────


def _summary_over(agents):
    svc = GovernFleetService(region="us-east-1")
    prov = RegionProvenance(queried=["us-east-1"], reachable=["us-east-1"])
    svc._fetch_all_agents = lambda: (agents, True, "test", prov)  # type: ignore[assignment]
    return svc._fetch_summary().summary


def _summary_agent(open_measured, open_seeded):
    return {
        "id": "a", "name": "a", "platform": "agentcore-runtime", "status": "READY",
        "use_case_id": None, "use_case_name": None, "owner": None,
        "scope_live": True, "scope_source": "tags-absent", "scope_note": None,
        "governance_declarations_live": True,
        "has_policy": None, "network_mode": None,
        "open_incidents": open_measured, "open_incidents_seeded": open_seeded,
        "environment": None, "scope_level": None, "business_unit": None,
    }


def test_the_summary_publishes_the_seeded_count_beside_the_measured_one():
    """The reference shape: a store full of plants reads 0 measured / N seeded, NOT a
    bare 0 that is indistinguishable from an empty store."""
    s = _summary_over([_summary_agent(0, 4), _summary_agent(0, 2)])
    assert s.open_incidents == 0
    assert s.open_incidents_seeded == 6


def test_the_summary_keeps_a_measured_nonzero_in_the_measured_bucket():
    s = _summary_over([_summary_agent(3, 1)])
    assert s.open_incidents == 3
    assert s.open_incidents_seeded == 1


def test_an_unreadable_incident_source_nulls_both_summary_buckets():
    s = _summary_over([_summary_agent(None, None)])
    assert s.open_incidents is None
    assert s.open_incidents_seeded is None


# ──────── 5. the queue: the seeded rows are disclosed, never flagged ────────


def _exceptions_over(agents):
    svc = GovernFleetService(region="us-east-1")
    prov = RegionProvenance(queried=["us-east-1"], reachable=["us-east-1"])
    svc._fetch_all_agents = lambda: (agents, True, "test", prov)  # type: ignore[assignment]
    return svc._fetch_exceptions(100, None)


def test_the_queue_discloses_seeded_references_without_flagging_them():
    row = _summary_agent(0, 5)
    row["governance_status"] = "unknown"
    resp = _exceptions_over([row])
    reasons = resp.queue[0].reasons
    assert resp.queue[0].open_incidents == 0
    assert resp.queue[0].open_incidents_seeded == 5
    joined = " · ".join(reasons)
    assert "demo seed" in joined
    # And it must NOT read as a finding.
    assert "5 open incidents" not in joined


def test_the_queue_still_flags_a_genuine_incident():
    row = _summary_agent(2, 0)
    row["governance_status"] = "review_needed"
    resp = _exceptions_over([row])
    joined = " · ".join(resp.queue[0].reasons)
    assert "2 open incidents" in joined
    assert "demo seed" not in joined


if __name__ == "__main__":  # pragma: no cover
    pytest.main([__file__, "-q"])
