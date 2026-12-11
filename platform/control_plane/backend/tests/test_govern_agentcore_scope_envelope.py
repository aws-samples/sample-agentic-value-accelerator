"""The `/agentcore/agents` envelope must not contradict its own rows.

`DiscoveredAgentsResponse` carries three counts that the model's own docstring says
"partition the fleet: scope_attributed + scope_unattributed + scope_indeterminate ==
total". The SERVICE has always populated them. The multi-region MERGER in
api/routes/govern_agentcore.py did not: `_merge_agents` rebuilt the response from six
fields and named none of the six scope fields, so pydantic supplied their defaults -
`scope_tags_live=False`, `scope_tags_source="not-read"`, and all three counts None -
while the ROWS were copied straight through and kept their measured readings.

Measured live on the reference account 2026-10-23, BEFORE the fix:

    envelope: scope_tags_live=false  scope_tags_source="not-read"
              scope_attributed=null  scope_unattributed=null  scope_indeterminate=null
    rows:     23 tags-present + 8 tags-absent + 7 tags-no-arn  (= 38)

A consumer reading the envelope learned nothing; one reading the rows got the truth.

Two things make this worth pinning rather than merely fixing:

  * It was invisible to every service-level test, because the defect is in the route
    layer. And `run_over_regions` collapses to a pass-through for a single region, so
    the merger is on the hot path for EVERY deployment, not only multi-region ones.

  * The counts are now DERIVED from the merged rows by the shared `partition_scope`
    rather than summed from the per-region envelopes. Summing would also have worked
    and would also have been a second tally free to drift. Deriving from the rows makes
    the envelope structurally unable to disagree with them, which is the actual
    requirement - so the central test here asserts exactly that property, not a
    hard-coded 23/8/7.

The end-to-end test drives real botocore clients through `Stubber`, so what the paging
and tag-read code sees is a real botocore response, not a fake client's opinion of one.
Stubber validates fixtures against the response shape, so a fixture missing a required
member fails the TEST with ParamValidationError - that reads like a code bug and is not
one. Account ids are always 123456789012, never a real one.
"""

from datetime import datetime, timezone

import boto3
from botocore.stub import Stubber

from api.routes.govern_agentcore import _merge_agents
from models.govern_agentcore import (
    SCOPE_TAGS_ABSENT,
    SCOPE_TAGS_NO_ARN,
    SCOPE_TAGS_PRESENT,
    SCOPE_TAGS_SOURCE_NOT_READ,
    SCOPE_TAGS_SOURCE_READ,
    DiscoveredAgent,
    DiscoveredAgentsResponse,
)
from services.govern_agentcore_service import GovernAgentCoreService, partition_scope

ACCOUNT = "123456789012"
NOW = datetime(2026, 10, 23, tzinfo=timezone.utc)
UC = "uc-0123456789"


def _client(service):
    return boto3.client(
        service,
        region_name="us-east-1",
        aws_access_key_id="testing",
        aws_secret_access_key="testing",
    )


# ───────────────────────── row builders ─────────────────────────


def _runtime_arn(i):
    # The response-shape pattern requires `runtime/<name>-<10 alnum>`.
    return f"arn:aws:bedrock-agentcore:us-east-1:{ACCOUNT}:runtime/rt{i}-abcdefghij"


def _present(i):
    return DiscoveredAgent(
        id=f"rt{i}-abcdefghij", name=f"present-{i}", status="READY",
        platform="agentcore-runtime", arn=_runtime_arn(i),
        scope_use_case_id=UC, scope_source=SCOPE_TAGS_PRESENT, scope_live=True,
    )


def _absent(i):
    return DiscoveredAgent(
        id=f"ab{i}-abcdefghij", name=f"absent-{i}", status="READY",
        platform="agentcore-runtime", arn=_runtime_arn(i),
        scope_use_case_id=None, scope_source=SCOPE_TAGS_ABSENT, scope_live=True,
        scope_note="Tags read successfully; this runtime carries no tag.",
    )


def _unreadable(i):
    """A classic Bedrock agent: no ARN in its ListAgents summary, so tags unread."""
    return DiscoveredAgent(
        id=f"CLASSIC{i}", name=f"unreadable-{i}", status="PREPARED",
        platform="bedrock-agent", arn=None,
        scope_use_case_id=None, scope_source=SCOPE_TAGS_NO_ARN, scope_live=False,
        scope_note="No resource ARN was exposed, so attribution is unknown, not absent.",
    )


def _region_response(present=0, absent=0, unreadable=0, **overrides):
    """One region's response, with the scope dimension populated as the service does."""
    agents = (
        [_present(i) for i in range(present)]
        + [_absent(i) for i in range(absent)]
        + [_unreadable(i) for i in range(unreadable)]
    )
    part = partition_scope(agents)
    kwargs = dict(
        agents=agents,
        total=len(agents),
        bedrock_agents=unreadable,
        agentcore_runtimes=present + absent,
        live=True,
        source="bedrock+agentcore",
        scope_tags_live=part.complete,
        scope_tags_source=SCOPE_TAGS_SOURCE_READ,
        scope_tags_note="n of m runtimes carry the tag.",
        scope_attributed=part.attributed,
        scope_unattributed=part.unattributed,
        scope_indeterminate=part.indeterminate,
        scope_measured=part.measured,
        scope_regions_measured=1,
        scope_regions_total=1,
    )
    kwargs.update(overrides)
    return DiscoveredAgentsResponse(**kwargs)


# ───────────────────── the regression this file exists for ─────────────────────


def test_the_envelope_counts_cannot_be_null_while_rows_carry_readings():
    """THE DEFECT. Every row measured, envelope said nothing had been read."""
    merged = _merge_agents([("us-east-1", _region_response(present=23, absent=8, unreadable=7))])

    # The rows carry readings. (They go into the merger as `model_dump()` dicts and come
    # back out as models, because pydantic revalidates them on the way into the response -
    # which is why `partition_scope` has to accept both shapes.)
    assert len(merged.agents) == 38
    assert all(a.scope_source for a in merged.agents)

    # ...so the envelope must not claim otherwise.
    assert merged.scope_attributed is not None
    assert merged.scope_unattributed is not None
    assert merged.scope_indeterminate is not None
    assert merged.scope_tags_source != SCOPE_TAGS_SOURCE_NOT_READ

    # And it must agree with them, on the live account's exact numbers.
    assert (merged.scope_attributed, merged.scope_unattributed, merged.scope_indeterminate) == (23, 8, 7)
    assert merged.scope_measured == 31


def test_the_envelope_is_derived_from_the_rows_so_it_cannot_disagree():
    """The structural property, asserted over several shapes rather than one.

    This is the test that would catch a reintroduced independent tally: whatever the
    rows say, the envelope says the same thing, with no fixture encoding the answer.
    """
    for present, absent, unreadable in [(0, 0, 0), (1, 0, 0), (0, 1, 0), (0, 0, 1),
                                        (23, 8, 7), (5, 0, 3), (2, 9, 0)]:
        merged = _merge_agents(
            [("us-east-1", _region_response(present, absent, unreadable))]
        )
        from_rows = partition_scope(merged.agents)
        assert merged.scope_attributed == from_rows.attributed
        assert merged.scope_unattributed == from_rows.unattributed
        assert merged.scope_indeterminate == from_rows.indeterminate
        assert merged.scope_measured == from_rows.measured


def test_the_three_counts_partition_the_total():
    merged = _merge_agents([("us-east-1", _region_response(present=23, absent=8, unreadable=7))])
    assert (
        merged.scope_attributed + merged.scope_unattributed + merged.scope_indeterminate
        == merged.total
    )
    # The other half of the house rule: measured + unreadable == total.
    assert merged.scope_measured + merged.scope_indeterminate == merged.total


def test_an_unreadable_tag_is_never_counted_as_an_absence():
    """The ordering bug `partition_scope` is written to prevent.

    A denied tag read ALSO leaves `scope_use_case_id` None, so a classifier that tests
    the id before `scope_live` files "we could not look" under "carries no tag" - which
    is what a gate would then enforce against.
    """
    part = partition_scope([
        {"scope_live": False, "scope_use_case_id": None},   # unreadable
        {"scope_live": True, "scope_use_case_id": None},    # measured absence
    ])
    assert part.unattributed == 1
    assert part.indeterminate == 1
    assert part.measured == 1, "an unread agent must not inflate the measured denominator"


def test_no_region_contributing_leaves_the_counts_none_not_zero():
    """House rule: return None, not 0, when nothing was measured."""
    dark = _merge_agents([("us-east-1", None)])
    assert dark.scope_attributed is None
    assert dark.scope_unattributed is None
    assert dark.scope_indeterminate is None
    assert dark.scope_measured is None
    assert dark.scope_regions_measured == 0
    assert dark.scope_regions_total == 1
    assert dark.scope_tags_source == SCOPE_TAGS_SOURCE_NOT_READ


def test_a_measured_empty_fleet_reports_zero_not_none():
    """The other side of the same rule: a real zero must be a zero.

    A region that read both inventories and found nothing MEASURED an empty estate, and
    collapsing that to None would hide a clean result behind a "not computed" badge.
    """
    empty = _merge_agents([("us-east-1", _region_response(0, 0, 0))])
    assert empty.scope_attributed == 0
    assert empty.scope_unattributed == 0
    assert empty.scope_indeterminate == 0
    assert empty.scope_regions_measured == 1


def test_a_dark_region_makes_scope_tags_live_false_even_when_every_row_is_measured():
    """`scope_tags_live` is strict, because the inventory gate keys its refusal off it.

    Both rows below are measured, so the row-only test would pass - but one of two
    regions never answered, so the fleet total is a floor and the completeness claim
    must not be made.
    """
    merged = _merge_agents([
        ("us-east-1", _region_response(present=2, absent=1)),
        ("eu-west-1", None),
    ])
    assert partition_scope(merged.agents).complete is True
    assert merged.scope_tags_live is False
    assert merged.scope_regions_measured == 1
    assert merged.scope_regions_total == 2


def test_two_live_regions_sum_and_stay_complete():
    merged = _merge_agents([
        ("us-east-1", _region_response(present=3, absent=1)),
        ("eu-west-1", _region_response(present=2, absent=2)),
    ])
    assert merged.total == 8
    assert (merged.scope_attributed, merged.scope_unattributed) == (5, 3)
    assert merged.scope_indeterminate == 0
    assert merged.scope_tags_live is True
    assert merged.scope_regions_measured == 2


def test_distinct_per_region_sources_are_both_reported():
    """Neither region's fact may hide behind the other's."""
    merged = _merge_agents([
        ("us-east-1", _region_response(present=1)),
        ("eu-west-1", _region_response(present=1, scope_tags_source="not-applicable")),
    ])
    assert SCOPE_TAGS_SOURCE_READ in merged.scope_tags_source
    assert "not-applicable" in merged.scope_tags_source


# ───────────────── end to end: the service and the merger must agree ─────────────────


def test_service_and_merger_describe_the_same_fleet_identically():
    """Drive `_fetch_agents` through Stubber, then merge its output.

    The producer and the merger are the two places this fleet gets partitioned. Before
    the fix they disagreed completely; this asserts they agree field for field, which is
    the invariant a future edit to either side has to keep.
    """
    bedrock, agentcore = _client("bedrock-agent"), _client("bedrock-agentcore-control")
    sb, sa = Stubber(bedrock), Stubber(agentcore)

    # Two classic agents, which carry NO ARN in their summaries -> tags-no-arn.
    sb.add_response(
        "list_agents",
        {"agentSummaries": [
            {"agentId": f"CLASSIC{i}", "agentName": f"classic-{i}", "agentStatus": "PREPARED",
             "updatedAt": NOW, "latestAgentVersion": "1"} for i in (1, 2)
        ]},
        {"maxResults": 100},
    )
    # Three runtimes, which do.
    sa.add_response(
        "list_agent_runtimes",
        {"agentRuntimes": [
            # `description` is REQUIRED by the ListAgentRuntimes response shape even
            # though nothing in this test reads it. Stubber validates the fixture, so
            # omitting it fails the TEST with ParamValidationError.
            {"agentRuntimeId": f"rt{i}-abcdefghij", "agentRuntimeName": f"rt-{i}",
             "agentRuntimeArn": _runtime_arn(i), "agentRuntimeVersion": "1",
             "description": f"runtime {i}", "status": "READY", "lastUpdatedAt": NOW}
            for i in (1, 2, 3)
        ]},
        {"maxResults": 100},
    )
    # `_scope_tag_batch` reads the sorted set of runtime ARNs, one call each, and with
    # the tag read fanned out the ORDER is not guaranteed - so every ARN gets the same
    # canned reply and the assertion below is on the partition, not on which ARN got
    # which tag. Two carry the tag, so one ARN is answered untagged; to keep that
    # deterministic the fan-out reads one ARN at a time here.
    for arn in sorted(_runtime_arn(i) for i in (1, 2, 3)):
        tags = {} if arn == sorted(_runtime_arn(i) for i in (1, 2, 3))[0] else {"ava:use-case-id": UC}
        sa.add_response("list_tags_for_resource", {"tags": tags}, {"resourceArn": arn})

    svc = GovernAgentCoreService(region="us-east-1")
    svc._bedrock_agent = lambda: bedrock
    svc._agentcore = lambda: agentcore

    with sb, sa:
        # Single worker so the Stubber's ordered queue matches the call order.
        import services.govern_agentcore_service as mod
        saved = mod._SCOPE_TAG_WORKERS
        mod._SCOPE_TAG_WORKERS = 1
        try:
            produced = svc._fetch_agents()
        finally:
            mod._SCOPE_TAG_WORKERS = saved
        sb.assert_no_pending_responses()
        sa.assert_no_pending_responses()

    # The producer: 2 tagged runtimes, 1 untagged runtime, 2 ARN-less classic agents.
    assert produced.total == 5
    assert (produced.scope_attributed, produced.scope_unattributed, produced.scope_indeterminate) == (2, 1, 2)
    assert produced.scope_measured == 3
    assert produced.scope_tags_live is False  # the 2 classic agents are unmeasured

    # The merger must not change any of it.
    merged = _merge_agents([("us-east-1", produced)])
    for field in ("total", "scope_attributed", "scope_unattributed",
                  "scope_indeterminate", "scope_measured", "scope_tags_live"):
        assert getattr(merged, field) == getattr(produced, field), field
