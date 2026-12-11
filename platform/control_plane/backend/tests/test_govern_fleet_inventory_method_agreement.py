"""Two Govern surfaces, one estate, two different in-inventory counts — and both honest.

WHY THIS FILE EXISTS
--------------------
On 2026-10-26 `/govern/fleet/summary` published 30 in-inventory / 8 absent / 0 unreadable
and `/govern/inventory-gate/status` published 23 / 8 / 7, over the SAME 38 agents. Both
were re-measured against the live account that day and both were correct. The cause is a
difference of METHOD, not of estate:

  - `bedrock-agent:ListAgents` summaries carry NO ARN field at all. Verified directly
    against the live account 2026-10-26: the summary keys are exactly agentId, agentName,
    agentStatus, latestAgentVersion, updatedAt. Tags can only be read on an ARN, so a
    reader that sees only summaries cannot attribute a classic agent.
  - The fleet service pays one extra `bedrock-agent:GetAgent` per classic agent, and
    GetAgent's full response DOES include `agentArn`. So it attributes all 7, and all 7
    do in fact carry a valid `ava:use-case-id` (verified the same day).
  - 23 + 7 == 30. The gate's 7 UNREADABLE is a property of AVA's reader, not of the
    customer's estate.

THOSE FIGURES ARE A DATED ILLUSTRATION AND THE ESTATE HAS SINCE MOVED, which changes
nothing about this file. RE-MEASURED 2026-11-29 in us-east-1 by paginating
`bedrock-agentcore-control:ListAgentRuntimes` and calling `ListTagsForResource` on every
runtime: 55 runtimes, 0 carrying `ava:use-case-id`, 0 tag reads denied or errored - a
MEASURED ZERO rather than a gap in the read, so the counts are not a floor. The 30/23/7
reading was real when taken; the runtimes were recreated between the two reads and no
cause beyond that is asserted. Every count below comes from this file's OWN fixtures, and
the tests deliberately refuse to hardcode an estate figure (see
`test_the_gate_note_reconciles_itself_against_the_fleet_summary`, whose docstring says a
hardcoded "30" would rot the moment the estate changes). So the fixtures stay as they are.

A demo where two Govern screens show different fleet sizes is the problem these tests
exist to stop. The fix is NOT to silently pick one number - that would discard a real
measurement - it is to make both surfaces NAME THE METHOD so the gap is legible. So the
assertions here are about published method strings as much as about counts: a count whose
method is unstated is the defect.

WHAT IS DELIBERATELY *NOT* TESTED HERE
--------------------------------------
That the two counts are EQUAL. They should not be. The gate keeps the cheaper shared
reader on purpose, so that it and `/govern/agentcore/agents` cannot disagree about who is
compliant - "the gate enforced against an agent the dashboard says is compliant" is a
production outage on a third party's agent. Equalising them belongs in the shared reader
(`govern_agentcore_service.get_agents`), where all three surfaces would move together.

THREE DEFECTS THESE TESTS PIN, ALL MEASURED RATHER THAN IMAGINED
----------------------------------------------------------------
1. A dropped agent silently shrank the fleet. `_fan_out` caught a bare `Exception` and
   DISCARDED the row; `total` is `len(agents)`, so the fleet AND its own denominator
   shrank together and the four-bucket partition assertion still passed. Measured
   2026-10-26 by raising a non-boto error in 3 of 31 AgentCore enrichers: total 38 -> 35.
2. An unreadable use-case REGISTRY turned 30 correct bindings into 30 "broken reference"
   findings. The in/dangling split needs a TIER 1 read that fails independently of the
   Tier 2 tag read. Measured 2026-10-26 by pointing Tier 1 at a region with no
   prioritization table: `in_inventory` 30 -> 0, `dangling_use_case_refs` 0 -> 30, with
   `live` True and `inventory_unreadable` 0 throughout.
3. `non_fleet` was the residual `total - fleet - build`, which folded in the
   `unclassified` population that `core/invocation_origin.py` explicitly keeps OUT of
   NON_FLEET_BUCKETS. Measured 2026-10-26: 1 record of 16,156 - a structural
   contradiction between two modules at a magnitude of one.

Account ids are always 123456789012, never this estate's.
"""

from __future__ import annotations

import pytest

from core.use_case_scope import (
    AGENT_USE_CASE_TAG,
    SCOPE_TAGS_ABSENT,
    SCOPE_TAGS_DENIED,
    SCOPE_TAGS_NO_ARN,
    SCOPE_TAGS_PRESENT,
)
from models.govern_agentcore import (
    SCOPE_TAGS_SOURCE_READ,
    DiscoveredAgent,
    DiscoveredAgentsResponse,
)
from models.govern_fleet import FleetSummary
from models.govern_region_provenance import RegionProvenance
from services.govern_agentcore_service import partition_scope
from services.govern_fleet_service import GovernFleetService
from services.govern_inventory_gate_service import GovernInventoryGateService

ACCOUNT = "123456789012"
UC = "uc-0123456789"
RUNTIME_ARN = f"arn:aws:bedrock-agentcore:us-east-1:{ACCOUNT}:runtime/router-abc"


# ───────────────────────────── fleet-side harness ─────────────────────────────


def _summary_over(agents: list[dict]) -> FleetSummary:
    """Run the REAL bucketing loop over hand-built rows.

    Only `_fetch_all_agents` is replaced, so `_fetch_summary` - which owns the four-bucket
    split, the partition assertion, the method string and the resolution flag - is the
    code under test.
    """
    svc = GovernFleetService(region="us-east-1")
    prov = RegionProvenance(queried=["us-east-1"], reachable=["us-east-1"])
    svc._fetch_all_agents = lambda: (agents, True, "test", prov)  # type: ignore[assignment]
    return svc._fetch_summary().summary


def _agent(
    *,
    scope_live: bool = True,
    uc: str | None = None,
    resolved_name: str | None = None,
    source: str = SCOPE_TAGS_ABSENT,
    declarations_live: bool = True,
) -> dict:
    """One normalized fleet row.

    `resolved_name` is the use case the tag pointed AT, which is what separates an
    in-inventory agent from a dangling reference - and it is only ever populated when the
    registry read succeeded, which is why `declarations_live` is a separate knob.
    """
    return {
        "id": "a", "name": "a", "platform": "agentcore-runtime", "status": "READY",
        "use_case_id": uc, "use_case_name": resolved_name,
        "owner": resolved_name and "owner",
        "scope_live": scope_live, "scope_source": source, "scope_note": None,
        "governance_declarations_live": declarations_live,
        "has_policy": None, "network_mode": None, "open_incidents": None,
        "environment": None, "scope_level": None, "business_unit": None,
    }


# ═════════ 1. the method is NAMED on the wire, which is what makes 23 vs 30 legible ═════════


def test_the_fleet_summary_states_how_attribution_was_established():
    """A count whose method is unstated is the defect. This is the assignment.

    The string has to name BOTH calls and BOTH surfaces, because its job is to let a
    viewer looking at 23 on one screen and 30 on another work out why without being told.
    """
    s = _summary_over([_agent(uc=UC, resolved_name="Triage", source=SCOPE_TAGS_PRESENT)])

    assert s.inventory_method, "the method must never be published empty on a live read"
    m = s.inventory_method
    # The extra call this surface pays, and the reason it has to.
    assert "GetAgent" in m
    assert "ListAgents" in m
    assert "agentArn" in m
    # The other surface, named, so the gap is attributable rather than mysterious.
    assert "/govern/inventory-gate/status" in m
    # The direction of the difference. "Different" alone would leave a viewer unable to
    # tell which screen to trust for what.
    assert "LOWER" in m
    # The honest denominator to compare FIRST.
    assert "inventory_measured" in m


def test_the_gate_note_reconciles_itself_against_the_fleet_summary(monkeypatch):
    """The same reconciliation from the gate's side, by METHOD not by a quoted number.

    A hardcoded "30" here would rot the moment the estate changes, and this note is where
    a viewer looks. `_resolve_roles` is stubbed because the note under test does not
    depend on execution roles - the role walk is covered in test_govern_inventory_gate.py.
    """
    agents = [
        DiscoveredAgent(
            id="rt-1", name="router", status="READY", platform="agentcore-runtime",
            arn=RUNTIME_ARN, version="1", scope_use_case_id=UC, scope_live=True,
            scope_source=SCOPE_TAGS_PRESENT, scope_note=None,
        ),
        DiscoveredAgent(
            id="rt-2", name="untagged", status="READY", platform="agentcore-runtime",
            arn=RUNTIME_ARN, version="1", scope_use_case_id=None, scope_live=True,
            scope_source=SCOPE_TAGS_ABSENT, scope_note="no use-case tag",
        ),
        # The two classic agents: the whole cause of the 23-vs-30 gap.
        DiscoveredAgent(
            id="CLASSICONE", name="soc-triage", status="PREPARED",
            platform="bedrock-agent", arn=None, scope_use_case_id=None,
            scope_live=False, scope_source=SCOPE_TAGS_NO_ARN, scope_note="no ARN",
        ),
        DiscoveredAgent(
            id="CLASSICTWO", name="soc-chain", status="PREPARED",
            platform="bedrock-agent", arn=None, scope_use_case_id=None,
            scope_live=False, scope_source=SCOPE_TAGS_NO_ARN, scope_note="no ARN",
        ),
    ]
    note = _gate_note(agents, monkeypatch)

    assert "METHOD:" in note
    # Counted, and counted as the no-ARN rows specifically.
    assert "2 of those are unreadable HERE" in note
    assert "ListAgents" in note and "GetAgent" in note
    assert "/govern/fleet/summary" in note
    # The direction, and the arithmetic a viewer can check: 2 in-inventory here, 2 no-ARN,
    # so the fleet surface reports 4.
    assert "2 HIGHER than the 1 here" in note
    # And the reassurance that the gap is not an enforcement difference.
    assert "excluded either way" in note


def test_the_gate_reconciliation_is_keyed_on_no_arn_not_on_every_unreadable(monkeypatch):
    """A DENIED tag read is not recoverable by the deeper read, so it must not be claimed.

    This is the paired half. `part.indeterminate` counts denials too, and keying the
    METHOD sentence off it would promise that `/govern/fleet/summary` resolves agents it
    cannot see past either - the fleet service hits the same denial. Only the no-ARN rows
    are ones the extra GetAgent actually recovers.
    """
    agents = [
        DiscoveredAgent(
            id="rt-1", name="router", status="READY", platform="agentcore-runtime",
            arn=RUNTIME_ARN, version="1", scope_use_case_id=UC, scope_live=True,
            scope_source=SCOPE_TAGS_PRESENT, scope_note=None,
        ),
        # Unreadable, but because of a DENIAL - not a missing ARN.
        DiscoveredAgent(
            id="rt-2", name="denied", status="READY", platform="agentcore-runtime",
            arn=RUNTIME_ARN, version="1", scope_use_case_id=None, scope_live=False,
            scope_source=SCOPE_TAGS_DENIED, scope_note="AccessDeniedException",
        ),
    ]
    note = _gate_note(agents, monkeypatch)

    # The generic unreadable disclosure still fires...
    assert "EXCLUDED from enforcement" in note
    # ...but the method sentence must NOT, because nothing here is recoverable by it.
    assert "METHOD:" not in note
    assert "/govern/fleet/summary" not in note


def _gate_note(agents: list[DiscoveredAgent], monkeypatch) -> str:
    """A gate status over canned discovery, with the role walk stubbed out."""
    from core.ttl_cache import invalidate_prefix

    invalidate_prefix("inventory-gate:")
    part = partition_scope(agents)
    discovered = DiscoveredAgentsResponse(
        agents=agents, total=len(agents),
        bedrock_agents=sum(1 for a in agents if a.platform == "bedrock-agent"),
        agentcore_runtimes=sum(
            1 for a in agents if a.platform == "agentcore-runtime"
        ),
        live=True, source="bedrock+agentcore",
        scope_tags_live=part.complete, scope_tags_source=SCOPE_TAGS_SOURCE_READ,
        scope_attributed=part.attributed, scope_unattributed=part.unattributed,
        scope_indeterminate=part.indeterminate, scope_measured=part.measured,
        scope_regions_measured=1, scope_regions_total=1,
    )
    svc = GovernInventoryGateService(region="us-east-1")
    svc._agentcore.get_agents = lambda: discovered  # type: ignore[assignment]
    # No roles resolved: every verdict becomes BLOCKED_ROLE_UNRESOLVED, which is
    # irrelevant to the note sentences under test and costs no AWS call.
    svc._resolve_roles = lambda rows: ({}, {}, 0, False, None)  # type: ignore[assignment]
    status = svc._fetch_status()
    invalidate_prefix("inventory-gate:")
    return status.note or ""


# ═══════ 2. a dropped agent must not shrink the fleet it would have been counted in ═══════


def test_an_enricher_that_raises_outside_its_except_clause_keeps_its_place(monkeypatch):
    """THE DEFECT: `total` is `len(agents)`, so a dropped row shrank its own denominator.

    Every enricher guards its AWS calls with a TYPED `except (BotoCoreError, ClientError)`
    - which is right, a synthetic error code must not be invented for a fault AWS never
    reported - so anything else escapes to `_fan_out`, which logged and discarded the row.
    Measured 2026-10-26: 3 of 31 raising took total 38 -> 35 with the partition assertion
    still satisfied and `source` reading "28 AgentCore".
    """
    svc = GovernFleetService(region="us-east-1")
    items = [
        {"agentRuntimeId": f"rt-{i}", "agentRuntimeName": f"runtime-{i}",
         "status": "READY"}
        for i in range(5)
    ]

    def _enricher(s: dict) -> dict:
        if s["agentRuntimeId"] in ("rt-1", "rt-3"):
            raise RuntimeError("simulated response-shape failure")
        row = svc._blank_agent("us-east-1")
        row.update({"id": "agentcore-" + s["agentRuntimeId"],
                    "name": s["agentRuntimeName"], "platform": "agentcore-runtime",
                    "status": "READY"})
        return row

    rows = svc._fan_out(
        _enricher,
        items,
        lambda s, e: svc._enrichment_failed_agent(
            "us-east-1", "agentcore-runtime", f"agentcore-{s['agentRuntimeId']}",
            s.get("agentRuntimeName"), s.get("status"), e,
        ),
    )

    assert len(rows) == 5, "every discovered agent must yield a row or a placeholder"
    failed = [r for r in rows if r["id"] in ("agentcore-rt-1", "agentcore-rt-3")]
    assert len(failed) == 2
    for r in failed:
        # It is in the estate and it is named - the id and name came from the LIST call,
        # which succeeded.
        assert r["name"] in ("runtime-1", "runtime-3")
        assert r["platform"] == "agentcore-runtime"
        # And everything the enricher would have measured is UNMEASURED, not defaulted.
        assert r["scope_live"] is False
        assert r["use_case_id"] is None
        assert r["scope_source"] != SCOPE_TAGS_ABSENT, (
            "a failed enrichment must never read as a measured absence of the tag"
        )
        # The cause is NAMED, by exception class - never by message, which can carry an
        # ARN or an account id.
        assert "RuntimeError" in (r["scope_note"] or "")
        assert ACCOUNT not in (r["scope_note"] or "")


def test_a_failed_enrichment_lands_in_unreadable_and_the_fleet_total_survives():
    """The bucket half: the placeholder is UNKNOWN attribution, not an absent tag."""
    s = _summary_over([
        _agent(uc=UC, resolved_name="Triage", source=SCOPE_TAGS_PRESENT),
        _agent(source=SCOPE_TAGS_ABSENT),
        # the placeholder shape
        _agent(scope_live=False, source="tags-error"),
    ])

    assert s.total == 3, "the fleet total must count the agent nobody could enrich"
    assert s.in_inventory == 1
    assert s.not_in_inventory == 1
    assert s.inventory_unreadable == 1
    assert s.inventory_measured == 2, "the honest denominator excludes the unreadable one"
    assert s.inventory_measured + s.inventory_unreadable == s.total


def test_fan_out_fails_loudly_rather_than_returning_a_fleet_short_one_agent():
    """When even the PLACEHOLDER cannot be built, a 500 beats a silent undercount.

    This drives the REAL `_fan_out` - an earlier version of this test asserted against a
    local copy of the loop, which could not fail no matter what the source did. The only
    way `_fan_out` can now under-return is if the fallback itself raises, so that is the
    path exercised: a shorter list would publish a smaller estate, and `total` is
    `len(agents)`, so nothing downstream could detect the shortfall.
    """
    svc = GovernFleetService(region="us-east-1")
    items = [{"agentRuntimeId": "rt-0", "agentRuntimeName": "r0", "status": "READY"}]

    def _always_raises(_s):
        raise RuntimeError("the enricher failed")

    def _broken_fallback(_s, _e):
        raise ValueError("and so did the placeholder")

    with pytest.raises(AssertionError, match="refusing to return a fleet that is short"):
        svc._fan_out(_always_raises, items, _broken_fallback)

    # The healthy path over the same input still returns one row per item.
    rows = svc._fan_out(
        _always_raises, items,
        lambda s, e: svc._enrichment_failed_agent(
            "us-east-1", "agentcore-runtime", "agentcore-rt-0", "r0", "READY", e,
        ),
    )
    assert len(rows) == 1
    assert rows[0]["scope_live"] is False


# ═══ 3. an unreadable REGISTRY must not manufacture 30 "broken reference" findings ═══


def test_an_unreadable_use_case_registry_leaves_the_split_unmeasured():
    """THE DEFECT, measured: in_inventory 30 -> 0 and dangling 0 -> 30 under a Live badge.

    `not_in_inventory` needs only the TIER 2 tag read. The in/dangling split ALSO needs a
    TIER 1 read - the prioritization table, in AVA's own control-plane region - and that
    read fails on its own. `declarations_live` already knew; it was simply not applied
    one bucket over.
    """
    # Three agents that DO carry a valid use-case tag, and one that genuinely does not.
    # The registry is unreadable, so no tag can be resolved and `resolved_name` is None
    # for all of them - which is exactly the state that made them look dangling.
    agents = [
        _agent(uc=UC, resolved_name=None, source=SCOPE_TAGS_PRESENT,
               declarations_live=False)
        for _ in range(3)
    ] + [_agent(source=SCOPE_TAGS_ABSENT, declarations_live=False)]
    s = _summary_over(agents)

    assert s.use_case_resolution_measured is False, (
        "the flag is what lets a consumer suppress a finding it cannot support"
    )
    # The shadow-A.I. count is UNAFFECTED - it never needed the registry.
    assert s.not_in_inventory == 1
    # And the caveat is on the wire, not only in a comment, because
    # `dangling_use_case_refs` renders as a finding.
    assert "use-case REGISTRY could not be read" in s.source
    assert "UNMEASURED" in s.source
    assert "dangling_use_case_refs is not a finding on this reading" in s.source
    assert "not_in_inventory (1) is unaffected" in s.source


def test_a_readable_registry_still_reports_a_real_dangling_reference():
    """The paired half. Suppressing the finding whenever it is INCONVENIENT is the same
    defect in the reassuring direction - a tag pointing at a use case nobody registered
    is a genuine broken reference and must survive."""
    s = _summary_over([
        _agent(uc=UC, resolved_name="Triage", source=SCOPE_TAGS_PRESENT),
        # tag read, tag present, resolves to NOTHING - with a live registry.
        _agent(uc="uc-deadbeef99", resolved_name=None, source=SCOPE_TAGS_PRESENT),
    ])

    assert s.use_case_resolution_measured is True
    assert s.in_inventory == 1
    assert s.dangling_use_case_refs == 1
    assert "use-case REGISTRY could not be read" not in s.source


def test_a_measured_zero_unreadable_count_survives():
    """`inventory_unreadable == 0` is a MEASURED claim - every agent was attributed - and
    is stronger than the field merely being absent. The no-caveat path must not add one."""
    s = _summary_over([_agent(uc=UC, resolved_name="Triage",
                              source=SCOPE_TAGS_PRESENT)])

    assert s.inventory_unreadable == 0
    assert s.inventory_measured == s.total == 1
    assert AGENT_USE_CASE_TAG not in s.source or "FLOORS" not in s.source


# ═══ 4. the origin split: one predicate, one operator, and no residual smuggling ═══


def test_the_origin_query_anchors_the_prefix_the_published_predicate_claims():
    """Sharing a CONSTANT does not share the OPERATOR, and the operator is half a predicate.

    The response says the session name BEGINS with the prefix and
    `classify_invocation_origin` implements `.startswith()`, but the Insights query used
    `strcontains`, which matches anywhere. Measured 2026-10-26 over 30 days in us-east-1:
    anchored and unanchored both returned 15 of 16,156, so nothing diverged on this data.
    Latent, not active - and a session name is attacker-influenceable in general, so the
    unanchored arm is the one that could over-report.
    """
    from core.invocation_origin import BUILD_SESSION_PREFIX, FLEET_SESSION_PREFIX
    from services.govern_invocations_service import _QUERIES

    q = _QUERIES["origin"]
    assert f"_session like /^{FLEET_SESSION_PREFIX}/" in q
    assert f"_session like /^{BUILD_SESSION_PREFIX}/" in q
    assert "strcontains(_session" not in q, (
        "an unanchored match contradicts the predicate this endpoint publishes"
    )


def test_unclassified_invocations_are_not_smuggled_into_non_fleet():
    """`core/invocation_origin.py` keeps ORIGIN_UNCLASSIFIED out of NON_FLEET_BUCKETS on
    the stated grounds that an unrecognised identity is not evidence of a non-fleet call.
    `non_fleet` was the residual `total - fleet - build` and folded them back in anyway,
    so the two modules contradicted each other.

    Measured against the live account 2026-10-26 at hours=168: total 2,337 with
    unclassified 1, and `non_fleet` went 2,337 -> 2,336.
    """
    from core.invocation_origin import NON_FLEET_BUCKETS, ORIGIN_UNCLASSIFIED
    from services.govern_invocations_service import _QUERIES, InvocationOriginSplit

    # The rule this is enforcing, asserted at its source so the test fails if the rule
    # itself is ever reversed without the arithmetic following.
    assert ORIGIN_UNCLASSIFIED not in NON_FLEET_BUCKETS

    # The query has to COUNT them; a residual cannot exclude a population it never saw.
    assert "as unclassified" in _QUERIES["origin"]

    split = InvocationOriginSplit(
        total=100, fleet_origin=3, agentcore_build=2, unclassified=5,
        non_fleet=max(0, 100 - 3 - 2 - 5), fleet_share_pct=3.0, measured=True,
    )
    assert split.non_fleet == 90
    assert (
        split.fleet_origin + split.agentcore_build + split.unclassified
        + split.non_fleet == split.total
    ), "the four populations must partition the invocation total"


def test_the_attribution_note_carries_the_window_its_figure_came_from():
    """A derived figure without its window is the same defect as one without its
    denominator.

    The note asserts "15 of 16,158 ... over 30 days" while `MAX_WINDOW_HOURS` caps a
    request at 168h, and all 15 of those calls were over 20 days old when measured on
    2026-10-26 - so this endpoint structurally reports `fleet_origin: 0` for them.
    Verified against the live backend at hours=168: total 2,341 / fleet_origin 0 /
    measured true. A reader seeing 0 beside a note claiming 15 had no way to tell a stale
    claim from a real one.
    """
    from services.govern_invocations_service import (
        AGENT_ATTRIBUTION_NOTE,
        MAX_WINDOW_HOURS,
    )

    assert str(MAX_WINDOW_HOURS) in AGENT_ATTRIBUTION_NOTE
    assert "WIDER than this endpoint can query" in AGENT_ATTRIBUTION_NOTE
    assert "check the window" in AGENT_ATTRIBUTION_NOTE
    # The claims the existing guard in test_invocation_fleet_origin.py pins must survive
    # this addition - restated here so an edit to the note fails in one place.
    assert "0 invocations are attributable" not in AGENT_ATTRIBUTION_NOTE
    assert "never to the invocation total" in AGENT_ATTRIBUTION_NOTE
