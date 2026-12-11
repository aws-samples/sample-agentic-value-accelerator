"""A DENIED tag read is not an untagged agent — the fleet inventory's four buckets.

WHY THIS FILE EXISTS
--------------------
`FleetSummary.not_in_inventory` is the SHADOW-A.I. count: a deployed agent that no
registered use case claims. It is read as a governance finding, it feeds HKMA Principle
A.3, and through `core/hkma_art_verdicts.inventory_verdict` it used to produce
`OUTCOME_FAIL` at confidence 0.8.

The defect was that it also counted agents whose tags nobody could read. The per-agent
`ListTagsForResource` is a SEPARATE call from the inventory listing and fails on its own
- denied, throttled, or a `GetAgent` that never answered and so yielded no ARN. The old
code caught that exception, logged a warning, and left `use_case_id` at None, which is
byte-identical to the value for an agent measured as carrying no tag. So a permission
error became a confident failing verdict about the customer's estate.

The model's own comment asserted this could not happen: "they are plain ints because the
binding is always measurable: the `ava:use-case-id` tag is either on the resource or it
is not, and that read either succeeded or the whole fleet read failed." The second clause
is false, and these tests are what make it stay false-proof.

BOTH HALVES, EVERY TIME. A fix that moved everything into `unreadable` would be just as
wrong in the opposite direction, so every denial test here is paired with a test that a
genuinely untagged agent is still counted as a measured absence. The alarming fall-through
and the reassuring one are the same defect.

MEASURED TARGET, from the live reference estate on 2026-10-26 via the container:
`30 attributed / 8 unattributed / 0 dangling / 0 unreadable of 38`. The zero is a MEASURED
zero and has to survive - `inventory_unreadable == 0` means every agent's attribution was
established, which is a stronger claim than the field merely being absent.
"""

from __future__ import annotations

import pytest
from botocore.exceptions import ClientError, EndpointConnectionError

from core.hkma_art_verdicts import (
    OUTCOME_FAIL,
    VERDICT_INVENTORY_AGENTS_OUTSIDE,
    VERDICT_INVENTORY_NOT_MEASURED,
    VERDICT_INVENTORY_PARTIAL_COVERAGE,
    InventoryCensus,
    inventory_coverage_phrase,
    inventory_verdict,
)
from core.use_case_scope import (
    AGENT_USE_CASE_TAG,
    SCOPE_TAGS_ABSENT,
    SCOPE_TAGS_DENIED,
    SCOPE_TAGS_ERROR,
    SCOPE_TAGS_NO_ARN,
    SCOPE_TAGS_PRESENT,
    classify_scope_tags,
    scope_tag_failure,
)
from models.govern_fleet import (
    FleetSummary,
    GovernanceDistribution,
    RiskDistribution,
    ScopeDistribution,
)
from models.govern_region_provenance import RegionProvenance
from services.govern_fleet_service import GovernFleetService

# AWS's own documentation placeholder, never this estate's account.
_ACCOUNT = "123456789012"
_VALID_UC = "uc-0123456789"
_RUNTIME_ARN = (
    f"arn:aws:bedrock-agentcore:us-east-1:{_ACCOUNT}:runtime/universal_router-abc"
)
_AGENT_ARN = f"arn:aws:bedrock:us-east-1:{_ACCOUNT}:agent/ABCDEFGHIJ"


# ── 1. the classifier: a failed read and a measured absence are different readings ──


def test_a_denied_tag_read_is_unreadable_not_unattributed():
    """The load-bearing pair. Same null id, opposite facts."""
    denied = scope_tag_failure(
        "AccessDeniedException", "bedrock-agentcore:ListTagsForResource", denied=True
    )
    assert denied.source == SCOPE_TAGS_DENIED
    assert denied.live is False
    assert denied.measured is False
    assert denied.use_case_id is None
    assert denied.error_code == "AccessDeniedException"
    # The note must name the AWS error CODE, not an exception message.
    assert "AccessDeniedException" in denied.note
    assert "bedrock-agentcore:ListTagsForResource" in denied.note
    # And it must say which way to read the null.
    assert "not absent" in denied.note


def test_a_genuinely_untagged_agent_is_unattributed_and_measured():
    """The other half. Without this, a fix could hide every finding in `unreadable`."""
    absent = classify_scope_tags({"team": "fsi", "project": "kyc"})
    assert absent.source == SCOPE_TAGS_ABSENT
    assert absent.live is True
    assert absent.measured is True
    assert absent.use_case_id is None


def test_a_tagged_agent_is_attributed():
    present = classify_scope_tags({AGENT_USE_CASE_TAG: _VALID_UC})
    assert present.source == SCOPE_TAGS_PRESENT
    assert present.live is True
    assert present.use_case_id == _VALID_UC


def test_a_non_denial_error_is_unreadable_but_not_reported_as_a_denial():
    """A throttle is unmeasured too, and it needs a different fix from an IAM grant."""
    errored = scope_tag_failure(
        "ThrottlingException", "bedrock-agent:ListTagsForResource", denied=False
    )
    assert errored.source == SCOPE_TAGS_ERROR
    assert errored.live is False
    assert errored.use_case_id is None
    assert "ThrottlingException" in errored.note


def test_a_botocore_failure_with_no_contractual_code_is_still_unreadable():
    """No synthetic AWS code is invented for a call that never reached the service."""
    reading = scope_tag_failure(
        "EndpointConnectionError", "bedrock-agent:ListTagsForResource", denied=False
    )
    assert reading.live is False
    assert reading.source == SCOPE_TAGS_ERROR


def test_an_empty_tag_map_is_a_measured_absence_not_an_unread_one():
    """`{}` from a SUCCESSFUL read is a measured absence. The guard is the call site:
    a failed read must go through scope_tag_failure, never pass `{}` to the classifier."""
    reading = classify_scope_tags({})
    assert reading.live is True
    assert reading.source == SCOPE_TAGS_ABSENT


# ── 2. the service: a denied read must not land in the shadow-A.I. bucket ──


class _FakeBedrockAgent:
    """ListAgents + GetAgent + ListTagsForResource, with per-call failure injection."""

    def __init__(self, tags=None, tag_error=None, get_agent_error=None, arn=_AGENT_ARN):
        self._tags = tags if tags is not None else {}
        self._tag_error = tag_error
        self._get_agent_error = get_agent_error
        self._arn = arn

    def get_paginator(self, _name):
        outer = self

        class _P:
            def paginate(self, **_kw):
                return [{"agentSummaries": [
                    {"agentId": "ABCDEFGHIJ", "agentName": "soc-triage-agent",
                     "agentStatus": "PREPARED"},
                ]}]

        return _P()

    def get_agent(self, **_kw):
        if self._get_agent_error:
            raise ClientError({"Error": {"Code": self._get_agent_error}}, "GetAgent")
        return {"agent": {
            "foundationModel": "anthropic.claude-3-5-sonnet-20241022-v2:0",
            "agentArn": self._arn,
        }}

    def list_tags_for_resource(self, **_kw):
        if self._tag_error == "EndpointConnectionError":
            raise EndpointConnectionError(endpoint_url="https://bedrock.us-east-1.amazonaws.com")
        if self._tag_error:
            raise ClientError(
                {"Error": {"Code": self._tag_error}}, "ListTagsForResource"
            )
        return {"tags": self._tags}


class _FakeAgentCore:
    def __init__(self, tags=None, tag_error=None, arn=_RUNTIME_ARN):
        self._tags = tags if tags is not None else {}
        self._tag_error = tag_error
        self._arn = arn

    def get_paginator(self, _name):
        outer = self

        class _P:
            def paginate(self, **_kw):
                rt = {"agentRuntimeId": "ur-1", "agentRuntimeName": "universal_router",
                      "status": "READY"}
                if outer._arn:
                    rt["agentRuntimeArn"] = outer._arn
                return [{"agentRuntimes": [rt]}]

        return _P()

    def get_agent_runtime(self, **_kw):
        return {"networkConfiguration": {"networkMode": "PUBLIC"}}

    def list_tags_for_resource(self, **_kw):
        if self._tag_error:
            raise ClientError(
                {"Error": {"Code": self._tag_error}}, "ListTagsForResource"
            )
        return {"tags": self._tags}


def _one_agentcore_row(monkeypatch, **kw) -> dict:
    svc = GovernFleetService(region="us-east-1")
    fake = _FakeAgentCore(**kw)
    monkeypatch.setattr(svc, "_agentcore", lambda region=None: fake)
    return svc._enrich_agentcore_runtime(
        "us-east-1",
        {"agentRuntimeId": "ur-1", "agentRuntimeName": "universal_router",
         "status": "READY", **({"agentRuntimeArn": kw.get("arn", _RUNTIME_ARN)}
                              if kw.get("arn", _RUNTIME_ARN) else {})},
    )


def _one_classic_row(monkeypatch, **kw) -> dict:
    svc = GovernFleetService(region="us-east-1")
    fake = _FakeBedrockAgent(**kw)
    monkeypatch.setattr(svc, "_bedrock_agent", lambda region=None: fake)
    return svc._enrich_classic_agent(
        "us-east-1",
        {"agentId": "ABCDEFGHIJ", "agentName": "soc-triage-agent",
         "agentStatus": "PREPARED"},
    )


@pytest.mark.parametrize("code", ["AccessDeniedException", "AccessDenied",
                                  "UnauthorizedOperation"])
def test_a_denied_runtime_tag_read_leaves_scope_live_false(monkeypatch, code):
    row = _one_agentcore_row(monkeypatch, tag_error=code)
    assert row["use_case_id"] is None
    assert row["scope_live"] is False, "a denial must never be a measured absence"
    assert row["scope_source"] == SCOPE_TAGS_DENIED
    assert code in row["scope_note"]


def test_a_denied_classic_tag_read_leaves_scope_live_false(monkeypatch):
    row = _one_classic_row(monkeypatch, tag_error="AccessDeniedException")
    assert row["use_case_id"] is None
    assert row["scope_live"] is False
    assert row["scope_source"] == SCOPE_TAGS_DENIED
    # The inventory attributes that DID read must survive the tag failure.
    assert row["model"] == "anthropic.claude-3-5-sonnet-20241022-v2:0"


def test_an_untagged_runtime_is_a_measured_absence(monkeypatch):
    row = _one_agentcore_row(monkeypatch, tags={"team": "fsi"})
    assert row["use_case_id"] is None
    assert row["scope_live"] is True, "a read that answered IS a measurement"
    assert row["scope_source"] == SCOPE_TAGS_ABSENT
    assert row["business_unit"] == "fsi"


def test_a_tagged_runtime_resolves(monkeypatch):
    row = _one_agentcore_row(monkeypatch, tags={AGENT_USE_CASE_TAG: _VALID_UC})
    assert row["use_case_id"] == _VALID_UC
    assert row["scope_live"] is True
    assert row["scope_source"] == SCOPE_TAGS_PRESENT


def test_a_runtime_with_no_arn_is_unreadable_not_unattributed(monkeypatch):
    row = _one_agentcore_row(monkeypatch, arn=None)
    assert row["use_case_id"] is None
    assert row["scope_live"] is False
    assert row["scope_source"] == SCOPE_TAGS_NO_ARN


def test_a_failed_get_agent_is_unreadable_because_it_carried_the_arn(monkeypatch):
    """GetAgent is where a classic agent's ARN comes from, so losing it loses the tag
    read. That must not read as an untagged agent either."""
    row = _one_classic_row(monkeypatch, get_agent_error="AccessDeniedException")
    assert row["use_case_id"] is None
    assert row["scope_live"] is False
    assert row["scope_source"] == SCOPE_TAGS_NO_ARN


def test_a_denied_tag_read_does_not_assert_the_agent_has_no_business_unit(monkeypatch):
    """business_unit comes out of the same tag map, so an unreadable set leaves it
    unknown rather than asserting the agent belongs to no team."""
    row = _one_agentcore_row(monkeypatch, tag_error="AccessDeniedException")
    assert row["business_unit"] is None
    assert row["scope_live"] is False


def test_the_blank_agent_starts_unmeasured_not_unattributed():
    """An enricher that returns early must not leave a falsy default that reads as a
    measured absence."""
    svc = GovernFleetService(region="us-east-1")
    blank = svc._blank_agent("us-east-1")
    assert blank["scope_live"] is False
    assert blank["use_case_id"] is None
    assert blank["scope_source"] != SCOPE_TAGS_ABSENT


# ── 3. the summary: four buckets that partition the fleet ──


def _summary_over(agents: list[dict]) -> FleetSummary:
    """Run the REAL bucketing loop over hand-built agent rows.

    Only `_fetch_all_agents` is replaced, so `_fetch_summary` - the function that owns
    the four-bucket split and the partition assertion - is the code under test.
    """
    svc = GovernFleetService(region="us-east-1")
    prov = RegionProvenance(queried=["us-east-1"], reachable=["us-east-1"])

    def _fake_fetch():
        return agents, True, "test", prov

    svc._fetch_all_agents = _fake_fetch  # type: ignore[assignment]
    return svc._fetch_summary().summary


def _agent(scope_live: bool, uc: str | None, name: str | None = None,
           source: str = SCOPE_TAGS_ABSENT) -> dict:
    return {
        "id": "a", "name": "a", "platform": "agentcore-runtime", "status": "READY",
        "use_case_id": uc, "use_case_name": name, "owner": name and "owner",
        "scope_live": scope_live, "scope_source": source, "scope_note": None,
        "governance_declarations_live": True,
        "has_policy": None, "network_mode": None, "open_incidents": None,
        "environment": None, "scope_level": None, "business_unit": None,
    }


def test_the_four_buckets_partition_the_fleet_at_the_measured_target():
    """The live reference shape: 30 attributed / 8 unattributed / 0 dangling /
    0 unreadable of 38, verified against the container on 2026-10-26."""
    agents = (
        [_agent(True, _VALID_UC, "KYC", SCOPE_TAGS_PRESENT) for _ in range(30)]
        + [_agent(True, None, None, SCOPE_TAGS_ABSENT) for _ in range(8)]
    )
    s = _summary_over(agents)
    assert s.total == 38
    assert s.in_inventory == 30
    assert s.not_in_inventory == 8
    assert s.dangling_use_case_refs == 0
    assert s.inventory_unreadable == 0
    assert s.inventory_measured == 38
    assert (
        s.in_inventory + s.not_in_inventory + s.dangling_use_case_refs
        + s.inventory_unreadable == s.total
    )


def test_a_denied_agent_lands_in_unreadable_and_not_in_the_shadow_ai_count():
    """THE DEFECT, pinned. One denial must move one agent out of not_in_inventory."""
    agents = (
        [_agent(True, _VALID_UC, "KYC", SCOPE_TAGS_PRESENT) for _ in range(30)]
        + [_agent(True, None, None, SCOPE_TAGS_ABSENT) for _ in range(5)]
        + [_agent(False, None, None, SCOPE_TAGS_DENIED) for _ in range(3)]
    )
    s = _summary_over(agents)
    assert s.total == 38
    assert s.not_in_inventory == 5, "the 3 denials must NOT be shadow A.I."
    assert s.inventory_unreadable == 3
    assert s.inventory_measured == 35, "the honest denominator excludes the unread"
    assert s.in_inventory + s.not_in_inventory + s.dangling_use_case_refs \
        + s.inventory_unreadable == s.total


def test_a_partial_fleet_discloses_the_floor_in_its_source():
    agents = (
        [_agent(True, _VALID_UC, "KYC", SCOPE_TAGS_PRESENT) for _ in range(2)]
        + [_agent(False, None, None, SCOPE_TAGS_DENIED)]
    )
    s = _summary_over(agents)
    assert "FLOOR" in s.source
    assert SCOPE_TAGS_DENIED in s.source
    assert "UNKNOWN, not untagged" in s.source


def test_a_fully_measured_fleet_adds_no_floor_caveat():
    """A measured zero needs no hedge, and adding one would be its own dishonesty."""
    s = _summary_over([_agent(True, _VALID_UC, "KYC", SCOPE_TAGS_PRESENT)])
    assert s.inventory_unreadable == 0
    assert "FLOOR" not in s.source


def test_a_dangling_reference_stays_its_own_bucket():
    """A tag that resolves to nothing is neither inventoried nor untagged."""
    agents = [_agent(True, _VALID_UC, None, SCOPE_TAGS_PRESENT)]
    s = _summary_over(agents)
    assert s.dangling_use_case_refs == 1
    assert s.not_in_inventory == 0
    assert s.in_inventory == 0
    assert s.inventory_measured == 1


# ── 4. the HKMA verdict: a denial must never manufacture a confident FAIL ──


def test_a_fully_denied_fleet_does_not_produce_outcome_fail():
    """THE SECOND HALF OF THE DEFECT. 38 agents, not one tag read. The old census put
    all 38 in not_in_inventory, so `outside` was 38 and the ladder returned
    OUTCOME_FAIL at confidence 0.8 - a confident failing verdict on HKMA-A-3 derived
    entirely from a permission error."""
    census = InventoryCensus(
        total=38, in_inventory=0, not_in_inventory=0, dangling=0, unreadable=38
    )
    assert census.outside == 0
    assert census.measured == 0
    assert census.complete is False

    verdict = inventory_verdict(census)
    assert verdict.outcome != OUTCOME_FAIL, "a denial is not a finding"
    assert verdict.kind == VERDICT_INVENTORY_NOT_MEASURED
    assert verdict.confidence == 0.3
    assert not verdict.passing, "nor may it be reassuring"


def test_a_measured_shortfall_still_fails():
    """The other half: the fix must not disarm the control. Agents genuinely outside
    the inventory were observed, and that is a real finding."""
    census = InventoryCensus(
        total=38, in_inventory=30, not_in_inventory=8, dangling=0, unreadable=0
    )
    verdict = inventory_verdict(census)
    assert verdict.outcome == OUTCOME_FAIL
    assert verdict.kind == VERDICT_INVENTORY_AGENTS_OUTSIDE
    assert verdict.confidence == 0.8


def test_a_measured_shortfall_beside_unreadable_agents_still_fails():
    """A partially measured fleet with a real shortfall is still a finding - the
    unreadable remainder cannot make an observed breach go away."""
    census = InventoryCensus(
        total=38, in_inventory=20, not_in_inventory=5, dangling=0, unreadable=13
    )
    verdict = inventory_verdict(census)
    assert verdict.outcome == OUTCOME_FAIL
    assert verdict.kind == VERDICT_INVENTORY_AGENTS_OUTSIDE


def test_a_clean_but_incompletely_covered_fleet_is_not_the_clean_fleet_verdict():
    """No fall-through may land on a reassuring verdict. Every MEASURED agent is bound,
    but 13 were never measured, so this is not 'all agents are bound'."""
    census = InventoryCensus(
        total=38, in_inventory=25, not_in_inventory=0, dangling=0, unreadable=13
    )
    verdict = inventory_verdict(census)
    assert verdict.outcome != OUTCOME_FAIL
    assert verdict.kind == VERDICT_INVENTORY_PARTIAL_COVERAGE
    assert not verdict.passing


def test_the_ladder_never_passes_whatever_the_census():
    """HKMA-A-3's restriction limb is unevidenced in every arm, so no census may pass."""
    for census in [
        None,
        InventoryCensus(0, 0, 0, 0, 0),
        InventoryCensus(38, 38, 0, 0, 0),
        InventoryCensus(38, 30, 8, 0, 0),
        InventoryCensus(38, 0, 0, 0, 38),
        InventoryCensus(38, 25, 0, 0, 13),
        InventoryCensus(38, 20, 5, 3, 10),
    ]:
        assert not inventory_verdict(census).passing, census


def test_the_coverage_phrase_is_stated_when_unreadable_and_silent_when_not():
    complete = InventoryCensus(38, 30, 8, 0, 0)
    assert inventory_coverage_phrase(complete) == ""

    partial = InventoryCensus(38, 20, 5, 0, 13)
    phrase = inventory_coverage_phrase(partial)
    assert "25 of 38" in phrase, "the measured denominator, not the total"
    assert "FLOOR" in phrase
    assert "not an untagged agent" in phrase


def test_the_census_defaults_unreadable_to_zero_for_an_older_summary():
    """derive_inventory_census reads the field through getattr, so a FleetSummary built
    without it degrades to 'nothing unreadable' rather than raising."""
    from core.hkma_art_verdicts import derive_inventory_census

    summary = FleetSummary(
        total=38, governance=GovernanceDistribution(), risk=RiskDistribution(),
        scope=ScopeDistribution(), live=True, source="t",
        in_inventory=30, not_in_inventory=8, dangling_use_case_refs=0,
    )
    resp = type("R", (), {"live": True, "summary": summary})()
    census, reason = derive_inventory_census(resp)
    assert reason is None
    assert census.unreadable == 0
    assert census.measured == 38
