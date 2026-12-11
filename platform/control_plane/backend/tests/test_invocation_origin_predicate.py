"""The fleet-origin predicate across AgentCore's 2026-10-28 session rename.

WHY THIS FILE EXISTS
--------------------
`core/invocation_origin.py` shipped recognising ONE fleet session shape,
`BedrockAgentCore-<uuid>`. AgentCore renamed it. The predicate did not stop working
loudly - it went quiet, because an assumed role whose session matched nothing fell
through to `ORIGIN_OTHER_ROLE`, a member of `NON_FLEET_BUCKETS`, i.e. a POSITIVE claim
that the call was not an agent. The reassuring answer and the broken answer were
byte-identical.

MEASURED BY ME 2026-11-02, boto3 CloudWatch Logs Insights over
`/aws/bedrock/model-invocations` in us-east-1, parsing `identity.arn` into role + session
and summing each ANCHORED prefix inside the query so no grouped-row cap can truncate it:

    window  shape                                count  first seen            last seen
    100d    AgentCore-MicroVM-<8hex>-<endpoint>      25  2026-10-28T17:21:32Z  2026-10-30T15:41:18Z
    100d    BedrockAgentCore-<uuid-v4>               41  2026-09-21T13:34:18Z  2026-10-28T17:09:30Z
    100d    snapstart-build-<endpoint>               12  2026-10-13T11:40:12Z  2026-10-28T17:50:30Z

Twelve minutes separate the last legacy record from the first MicroVM record and the two
shapes NEVER overlap, so this is a clean platform-side rename rather than a new caller.
Both must be matched: 120-day retention keeps them coexisting in any window queried
today, so a new-shape-only predicate would silently zero all history.

The same predicate over the same group, three windows (this is the number that matters,
because 168h is the only window the endpoint can serve):

    window  legacy only (shipped)   both shapes (now)   total
      168h                     13                  38   2,467
       30d                     21                  46  15,728
      100d                     41                  66  25,324

WHAT EACH TEST BELOW IS FOR
---------------------------
The three fixtures are the OLD shape, the NEW shape and an UNRECOGNISED shape. The third
is the real subject: it must be counted as UNATTRIBUTED - published, in neither the fleet
nor the non-fleet total - rather than dropped or misclassified. An unrecognised shape is
exactly how this broke, so the fix has to make the next change loud.

MUTATION-PROVEN, because a gate nobody has seen go red is not a gate. Each test below
names the mutation that reddens it; all were run and all went red. See the bottom of this
file for the list and the results.

Every ARN here is a REAL shape measured on the estate, with the account id replaced by
AWS's documentation placeholder.
"""

from __future__ import annotations

import pytest

from core.invocation_origin import (
    FLEET_ORIGIN_BUCKETS,
    FLEET_SESSION_PREFIX,
    FLEET_SESSION_PREFIX_MICROVM,
    FLEET_SESSION_PREFIXES,
    FLEET_SESSION_SHAPES,
    NON_FLEET_BUCKETS,
    ORIGIN_AGENTCORE_BUILD,
    ORIGIN_AGENTCORE_UNKNOWN_SESSION,
    ORIGIN_FLEET_RUNTIME,
    ORIGIN_NON_FLEET_LAMBDA,
    ORIGIN_OTHER_ROLE,
    SESSION_SHAPE_LEGACY_UUID,
    SESSION_SHAPE_MICROVM,
    UNATTRIBUTED_BUCKETS,
    classify_invocation_origin,
)

# AWS's documentation placeholder, never this estate's account id.
_A = "123456789012"

# A toolkit-generated execution role, measured carrying BOTH fleet session shapes and the
# build session. Hash shortened; the real ones are 10 hex characters.
_TOOLKIT_ROLE = "AmazonBedrockAgentCoreSDKRuntime-us-east-1-48612cf6fd"


def _sts(role: str, session: str) -> str:
    return f"arn:aws:sts::{_A}:assumed-role/{role}/{session}"


# ── THE THREE FIXTURES ──
#
# Verbatim in shape from the live log group, with their measured 30-day counts. The counts
# are what make this cross the branch: a legacy-only predicate scores 21 where the truth
# is 46, so an arithmetic assertion on 46 cannot pass under the old code.
OLD_SHAPE_ARN = _sts(
    "AmazonBedrockAgentCoreSDKRuntime-us-east-1-400c239394",
    "BedrockAgentCore-2a7a3925-ebf6-41bf-9d48-67daef248bcc",
)
OLD_SHAPE_COUNT_30D = 21

NEW_SHAPE_ARN = _sts(_TOOLKIT_ROLE, "AgentCore-MicroVM-c85e7a71-DEFAULT")
NEW_SHAPE_COUNT_30D = 25

# NOT measured - deliberately invented, because the point of this fixture is a shape that
# has never been seen. It wears a real AgentCore-family role so the only unknown is the
# session, which is precisely the 2026-10-28 situation replayed.
UNRECOGNISED_SHAPE_ARN = _sts(_TOOLKIT_ROLE, "AgentCore-Nanopod-9f3c1d04-DEFAULT")

MEASURED_FLEET_30D = OLD_SHAPE_COUNT_30D + NEW_SHAPE_COUNT_30D  # 46
MEASURED_TOTAL_30D = 15_728
MEASURED_BUILD_30D = 12
MEASURED_UNCLASSIFIED_30D = 1


# ────────────────────── 1. the three shapes classify correctly ──────────────────────


def test_the_legacy_session_shape_is_still_fleet_origin():
    """120-day retention means the legacy shape is live data, not history.

    A predicate that matched only the CURRENT shape would read 0 for every window ending
    before the cutover and would amputate 21 of 46 records from a 30-day window TODAY.

    MUTATION: drop the legacy entry from `FLEET_SESSION_SHAPES` -> RED.
    """
    o = classify_invocation_origin(OLD_SHAPE_ARN)
    assert o.bucket == ORIGIN_FLEET_RUNTIME
    assert o.is_fleet is True
    assert o.session_shape == SESSION_SHAPE_LEGACY_UUID


def test_the_current_microvm_session_shape_is_fleet_origin():
    """THE DEFECT THIS FILE WAS WRITTEN FOR. Before the fix this ARN classified as
    `other-assumed-role`, which is a member of NON_FLEET_BUCKETS - so 25 governed
    invocations were published as definitively-not-an-agent.

    MUTATION: drop the MicroVM entry from `FLEET_SESSION_SHAPES` -> RED.
    """
    o = classify_invocation_origin(NEW_SHAPE_ARN)
    assert o.bucket == ORIGIN_FLEET_RUNTIME
    assert o.is_fleet is True
    assert o.session_shape == SESSION_SHAPE_MICROVM
    # The specific wrong answer the shipped code gave, pinned so a regression names itself.
    assert o.bucket != ORIGIN_OTHER_ROLE
    assert o.is_known_non_fleet is False


def test_an_unrecognised_session_shape_is_unattributed_not_dropped_and_not_non_fleet():
    """THE LOAD-BEARING TEST. An AgentCore-family role with a session shape nobody has
    seen is an OPEN QUESTION: counted, published, and claimed in neither direction.

    Three distinct failures are excluded here, and they are different failures:
      * DROPPED      - absent from every bucket, so sum(buckets) != total and the share
                       silently shifts.
      * MISCLASSIFIED as fleet - over-reports governed traffic from a guess.
      * MISCLASSIFIED as non-fleet - what actually shipped. The flattering lie: it makes
                       an unknown look like a resolved negative.

    MUTATION: delete the `_AGENTCORE_FAMILY_ROLE` arm from `classify_invocation_origin`
    (the record then falls through to ORIGIN_OTHER_ROLE, the shipped behaviour) -> RED.
    """
    o = classify_invocation_origin(UNRECOGNISED_SHAPE_ARN)

    # Counted, under its own name - not dropped.
    assert o.bucket == ORIGIN_AGENTCORE_UNKNOWN_SESSION
    assert o.session == "AgentCore-Nanopod-9f3c1d04-DEFAULT", (
        "the unrecognised session must be carried through, not discarded, or an operator "
        "cannot see WHAT shape appeared"
    )
    assert o.role == _TOOLKIT_ROLE

    # Claimed in neither direction.
    assert o.is_fleet is False, "an unknown shape must not be guessed into the numerator"
    assert o.is_known_non_fleet is False, (
        "THE SHIPPED BUG: an unknown shape counted as definitively non-fleet is the "
        "flattering answer and is indistinguishable from a healthy reading"
    )
    assert o.is_unattributed is True


def test_the_three_bucket_sets_partition_the_vocabulary():
    """`fleet + known_non_fleet + unattributed` has to be a partition, or a caller cannot
    publish a total and the unattributed population gets absorbed by whichever side is
    computed as a residual.

    MUTATION: add ORIGIN_AGENTCORE_UNKNOWN_SESSION to NON_FLEET_BUCKETS -> RED.
    """
    assert not (FLEET_ORIGIN_BUCKETS & NON_FLEET_BUCKETS)
    assert not (UNATTRIBUTED_BUCKETS & NON_FLEET_BUCKETS), (
        "an unattributed bucket inside NON_FLEET_BUCKETS is a positive claim we did not "
        "measure"
    )
    assert not (UNATTRIBUTED_BUCKETS & FLEET_ORIGIN_BUCKETS)
    assert ORIGIN_AGENTCORE_UNKNOWN_SESSION in UNATTRIBUTED_BUCKETS

    # Every bucket a classification can return lands in exactly one of the three sets.
    all_sets = FLEET_ORIGIN_BUCKETS | NON_FLEET_BUCKETS | UNATTRIBUTED_BUCKETS
    for arn in (
        OLD_SHAPE_ARN,
        NEW_SHAPE_ARN,
        UNRECOGNISED_SHAPE_ARN,
        _sts(_TOOLKIT_ROLE, "snapstart-build-DEFAULT"),
        _sts("ai-trust-platform-api-lambda-role", "ai-trust-production-workload"),
        _sts("SomeAppRole", "some-session"),
        f"arn:aws:iam::{_A}:user/gs1",
        None,
    ):
        assert classify_invocation_origin(arn).bucket in all_sets, arn


def test_the_build_session_is_untouched_by_the_rename():
    """`snapstart-build-DEFAULT` still fires AFTER the first MicroVM record
    (2026-10-28T17:50:30Z > 17:21:32Z). That is one of the two independent proofs that
    MicroVM replaced the RUNTIME session rather than the build session - and it means the
    build bucket must not have moved.

    MUTATION: add the build prefix to FLEET_SESSION_SHAPES -> RED (and it would restate
    the role-name predicate's 26-vs-15 error in a new place).
    """
    o = classify_invocation_origin(_sts(_TOOLKIT_ROLE, "snapstart-build-DEFAULT"))
    assert o.bucket == ORIGIN_AGENTCORE_BUILD
    assert o.is_fleet is False
    assert o.is_known_non_fleet is True
    assert o.is_unattributed is False


# ──────────────── 2. the arithmetic, over the measured 30-day population ────────────────


def test_the_measured_population_reproduces_the_corrected_fleet_count():
    """46 of 15,728, from the real shapes and their real counts.

    THIS IS THE BRANCH-CROSSING ASSERTION. A legacy-only predicate scores 21 here, so it
    cannot pass; a MicroVM-only predicate scores 25, so that cannot either. The fixture
    straddles the cutover on purpose - a fixture of only post-rename records would have
    let the legacy regression back in silently, which is the exact mistake that produced
    five unfailable gates in this repo in one night.

    MUTATION: drop either entry from FLEET_SESSION_SHAPES -> RED with a number, not a
    type error.
    """
    population = [
        (OLD_SHAPE_ARN, OLD_SHAPE_COUNT_30D),
        (NEW_SHAPE_ARN, NEW_SHAPE_COUNT_30D),
        (_sts(_TOOLKIT_ROLE, "snapstart-build-DEFAULT"), MEASURED_BUILD_30D),
    ]
    fleet = sum(c for a, c in population if classify_invocation_origin(a).is_fleet)
    build = sum(
        c for a, c in population
        if classify_invocation_origin(a).bucket == ORIGIN_AGENTCORE_BUILD
    )
    assert fleet == MEASURED_FLEET_30D == 46
    assert build == MEASURED_BUILD_30D == 12

    # Both shapes contribute. Asserted separately so a regression says WHICH one went.
    by_shape = {}
    for arn, count in population:
        shape = classify_invocation_origin(arn).session_shape
        if shape:
            by_shape[shape] = by_shape.get(shape, 0) + count
    assert by_shape == {
        SESSION_SHAPE_MICROVM: NEW_SHAPE_COUNT_30D,
        SESSION_SHAPE_LEGACY_UUID: OLD_SHAPE_COUNT_30D,
    }
    assert sum(by_shape.values()) == fleet, "fleet_origin is the sum of the shape split"


def test_the_legacy_only_predicate_would_have_missed_more_than_half():
    """The size of the silence, asserted so it cannot be described as a rounding error.

    21 of 46 over 30 days, and 13 of 38 over the 168h window this endpoint actually
    serves - so the shipped reading was missing 54% and 66% respectively.
    """
    legacy_only = sum(
        c
        for a, c in ((OLD_SHAPE_ARN, OLD_SHAPE_COUNT_30D), (NEW_SHAPE_ARN, NEW_SHAPE_COUNT_30D))
        if classify_invocation_origin(a).session_shape == SESSION_SHAPE_LEGACY_UUID
    )
    assert legacy_only == 21
    assert legacy_only / MEASURED_FLEET_30D < 0.5, (
        "a predicate matching only the legacy shape reports under half of governed traffic"
    )


# ──────────────── 3. the predicate table itself: data-driven and visible ────────────────


def test_both_prefixes_are_exported_and_the_table_is_their_only_source():
    """The prefixes a caller builds a query from are DERIVED from the shape table, so a
    query and the classifier cannot drift - the defect class that previously shipped as
    `strcontains` in the query beside `.startswith()` in the classifier.

    MUTATION: hard-code FLEET_SESSION_PREFIXES to a literal tuple missing MicroVM -> RED.
    """
    assert FLEET_SESSION_PREFIXES == tuple(p for p, _ in FLEET_SESSION_SHAPES)
    assert FLEET_SESSION_PREFIX_MICROVM in FLEET_SESSION_PREFIXES
    assert FLEET_SESSION_PREFIX in FLEET_SESSION_PREFIXES
    assert len(FLEET_SESSION_SHAPES) >= 2, (
        "a single-entry predicate is the latent outage this file documents"
    )
    # Distinct tags, or the shape split silently merges and the early warning is gone.
    tags = [t for _, t in FLEET_SESSION_SHAPES]
    assert len(set(tags)) == len(tags)


@pytest.mark.parametrize(
    "prefix,shape",
    [
        (FLEET_SESSION_PREFIX_MICROVM, SESSION_SHAPE_MICROVM),
        (FLEET_SESSION_PREFIX, SESSION_SHAPE_LEGACY_UUID),
    ],
)
def test_each_shape_is_anchored_at_the_start_of_the_session_name(prefix, shape):
    """The predicate says the session BEGINS with the prefix. A session name is
    operator- and caller-influenceable in general, so an unanchored match is the arm that
    could over-report fleet origin.

    MUTATION: change `.startswith(prefix)` to `prefix in session` -> RED.
    """
    assert classify_invocation_origin(
        _sts(_TOOLKIT_ROLE, f"{prefix}abc-DEFAULT")
    ).session_shape == shape

    # The prefix present but NOT at the start: an AgentCore-family role, so this lands in
    # the unattributed bucket rather than being claimed either way.
    embedded = classify_invocation_origin(_sts(_TOOLKIT_ROLE, f"spoofed-{prefix}abc"))
    assert embedded.is_fleet is False, "an unanchored match would over-report fleet origin"
    assert embedded.bucket == ORIGIN_AGENTCORE_UNKNOWN_SESSION


def test_the_role_family_never_asserts_fleet_origin_only_uncertainty():
    """The role family is a deliberately weak signal used for a deliberately weak claim.

    Measured over 100 days: all 17 roles behind a fleet-shaped session match
    `AgentCore|AgentRuntime`, and no role behind a non-fleet session does. But the family
    must only ever move a record from "definitely not an agent" to "we cannot tell" -
    never into the fleet numerator, which only a recognised session shape can do.

    MUTATION: return ORIGIN_FLEET_RUNTIME from the family arm -> RED.
    """
    assert classify_invocation_origin(UNRECOGNISED_SHAPE_ARN).is_fleet is False

    # A non-family role with an unknown session keeps the stronger, correct verdict.
    outside = classify_invocation_origin(_sts("SomeAppRole", "some-session"))
    assert outside.bucket == ORIGIN_OTHER_ROLE
    assert outside.is_known_non_fleet is True

    # And a session rule always wins over the family rule, so a known non-fleet caller
    # that happens to carry the token is not dragged into the unknown bucket.
    lambda_family = classify_invocation_origin(
        _sts("agentcore-helper-lambda-role", "ai-trust-production-workload")
    )
    assert lambda_family.bucket == ORIGIN_NON_FLEET_LAMBDA


# ──────────────── 4. the response split: the unattributed count is published ────────────


def _origin_row(**overrides):
    """One Logs Insights result row for the `origin` query, in wire shape."""
    row = {
        "origin_total": str(MEASURED_TOTAL_30D),
        "fleet_origin_microvm": str(NEW_SHAPE_COUNT_30D),
        "fleet_origin_legacy": str(OLD_SHAPE_COUNT_30D),
        "agentcore_build": str(MEASURED_BUILD_30D),
        "agentcore_unattributed": "0",
        "unclassified": str(MEASURED_UNCLASSIFIED_30D),
    }
    row.update({k: str(v) for k, v in overrides.items()})
    return [[{"field": k, "value": v} for k, v in row.items()]]


def _per_model_rows(invocations: int = MEASURED_TOTAL_30D):
    """One `per_model` row carrying the same total as the origin fixture.

    Required, not decoration: the loader returns an "empty window" degrade when
    `total_invocations` is 0 and DISCARDS the origin split on that path, so a fixture
    without this never reaches the arithmetic under test. Keeping the two totals equal
    also keeps the fixture self-consistent - both queries read the same records.
    """
    return [
        [
            {"field": "modelId", "value": "us.amazon.nova-pro-v1:0"},
            {"field": "operation", "value": "ConverseStream"},
            {"field": "invocations", "value": str(invocations)},
            {"field": "input_tokens", "value": "0"},
            {"field": "output_tokens", "value": "0"},
        ]
    ]


def _drive_aggregates(monkeypatch, origin_rows):
    """Run the real aggregate builder with only the AWS edges stubbed.

    The arithmetic under test lives in the loader, not in the model, so this drives the
    loader. Stubbing the model instead would have produced a gate that cannot see the
    residual - which is the one line that absorbed 25 governed invocations.

    `_fetch_aggregates` is called rather than `get_invocation_aggregates` deliberately:
    the public method sits behind a TTL cache keyed on (region, hours), so a cached entry
    from another test would decide this one's result. A gate whose outcome depends on
    cache order is not a gate.
    """
    from services import govern_invocations_service as svc

    service = svc.GovernInvocationsService()
    monkeypatch.setattr(service, "_logs", lambda: object())
    monkeypatch.setattr(service, "_log_group_exists", lambda _logs: True)
    monkeypatch.setattr(service, "_content_bodies_logged", lambda: False)
    monkeypatch.setattr(
        service,
        "_run_insights",
        lambda _logs, _s, _e, _q: {
            "results": {
                "origin": origin_rows,
                "per_model": _per_model_rows() if origin_rows else [],
                "callers": [],
            },
            "stats": {},
            "attempted": 1,
        },
    )
    return service._fetch_aggregates(hours=168)


def test_the_split_publishes_both_shapes_and_the_unattributed_count(monkeypatch):
    """`fleet_origin` is the SUM of the shapes, and the shape split is published beside it
    so the next rename is a visible mix change rather than a quiet decline.

    MUTATION: set `fleet = _to_int(row.get("fleet_origin_legacy"))` in the loader, i.e.
    reinstate the old single-shape read -> RED (fleet_origin 21, not 46).
    """
    resp = _drive_aggregates(monkeypatch, _origin_row())
    split = resp.origin

    assert split is not None and split.measured is True
    assert split.fleet_origin == MEASURED_FLEET_30D == 46
    assert split.fleet_origin_by_shape == {
        SESSION_SHAPE_MICROVM: NEW_SHAPE_COUNT_30D,
        SESSION_SHAPE_LEGACY_UUID: OLD_SHAPE_COUNT_30D,
    }
    assert sum(split.fleet_origin_by_shape.values()) == split.fleet_origin

    # The denominator travels with the numerator.
    assert split.total == MEASURED_TOTAL_30D
    assert split.fleet_share_pct == pytest.approx(46 / 15_728 * 100, abs=0.001)

    # And the predicate names BOTH shapes, so a reader never has to infer what was counted.
    assert FLEET_SESSION_PREFIX_MICROVM in split.predicate
    assert FLEET_SESSION_PREFIX in split.predicate


def test_an_unrecognised_shape_is_published_not_absorbed_by_the_non_fleet_residual(
    monkeypatch,
):
    """THE SECOND HALF OF THE LOAD-BEARING TEST, at the response boundary.

    `non_fleet` is the only bucket computed as a RESIDUAL, so any population not
    subtracted from it silently acquires a non-fleet claim. That is mechanically how 25
    governed invocations were published as definitely-not-an-agent for five days.

    The fixture crosses the branch: `agentcore_unattributed` is 7, a value the measured
    data does not currently contain, because a gate built on the measured 0 would pass
    whether or not the residual subtracts it.

    MUTATION: drop `- unattributed` from the `non_fleet` residual -> RED (residual 15,669
    rather than 15,662, and the partition assertion below breaks too).
    """
    resp = _drive_aggregates(monkeypatch, _origin_row(agentcore_unattributed=7))
    split = resp.origin
    assert split is not None

    # Published under its own name, with a real value.
    assert split.agentcore_unattributed == 7

    # Excluded from BOTH claims.
    assert split.fleet_origin == MEASURED_FLEET_30D, (
        "an unrecognised shape must not be guessed into the fleet numerator"
    )
    expected_non_fleet = (
        MEASURED_TOTAL_30D - MEASURED_FLEET_30D - MEASURED_BUILD_30D
        - 7 - MEASURED_UNCLASSIFIED_30D
    )
    # Both an expression AND the literal it evaluates to. The expression alone would
    # mirror the loader's own arithmetic, so the literal is the independent witness:
    # without the `- unattributed` term the residual is 15,669.
    assert split.non_fleet == expected_non_fleet == 15_662, (
        "the residual must subtract the unattributed population explicitly, or it "
        "publishes it as definitively non-fleet (15,669 instead of 15,662)"
    )

    # The partition, which is the property that makes the above checkable by a consumer.
    assert (
        split.fleet_origin
        + split.agentcore_build
        + split.agentcore_unattributed
        + split.unclassified
        + split.non_fleet
    ) == split.total


def test_a_measured_zero_unattributed_is_not_the_same_as_unmeasured(monkeypatch):
    """0 here is a REAL statement - the query counts the condition rather than inferring
    it - and it is what lets a reader tell "no new shape appeared" from "nobody looked".
    `measured=False` is the only thing that means the latter.
    """
    resp = _drive_aggregates(monkeypatch, _origin_row())
    split = resp.origin
    assert split is not None
    assert split.agentcore_unattributed == 0
    assert split.measured is True

    # No origin row at all: every count is a non-measurement, and the model must say so
    # rather than publishing a reassuring zero.
    unmeasured = _drive_aggregates(monkeypatch, [])
    assert unmeasured.origin is None, (
        "a query that never answered must not materialise as 0 fleet-origin traffic"
    )


def test_the_origin_query_counts_the_unattributed_condition(monkeypatch):
    """A residual cannot exclude a population it never counted, so the column has to
    exist in the query - and it has to use the inline `(?i)` form.

    BEWARE `/pattern/i`: CloudWatch Logs Insights ACCEPTS the trailing flag and then
    matches NOTHING. Probed against the live group 2026-11-02 over 30 days,
    `_role like /agentcore/i` returned 0 while `_role like /(?i)agentcore/` returned 57
    (identical to the case-sensitive `/AgentCore/`). A query that parses and silently
    returns a flattering zero is the worst available failure, so the form is pinned here.

    MUTATION: change `(?i)agentcore|agentruntime` to `agentcore|agentruntime` or to the
    `/i` suffix form -> RED.
    """
    from services.govern_invocations_service import (
        _INSIGHTS_AGENTCORE_FAMILY,
        _QUERIES,
    )

    q = _QUERIES["origin"]
    assert "as agentcore_unattributed" in q
    assert _INSIGHTS_AGENTCORE_FAMILY.startswith("(?i)"), (
        "Logs Insights silently matches nothing for /pattern/i; the inline flag is "
        "mandatory"
    )
    assert f"/{_INSIGHTS_AGENTCORE_FAMILY}/" in q
    assert "/i " not in q and "/i)" not in q

    # Both fleet shapes are summed, anchored, under distinct names.
    assert f"_session like /^{FLEET_SESSION_PREFIX_MICROVM}/) as fleet_origin_microvm" in q
    assert f"_session like /^{FLEET_SESSION_PREFIX}/) as fleet_origin_legacy" in q

    # And the Insights family pattern agrees with the classifier's on every role name
    # measured behind a fleet-shaped session. The query restates the pattern in another
    # language, so the agreement is checked rather than assumed.
    import re

    from core.invocation_origin import _AGENTCORE_FAMILY_ROLE

    insights = re.compile(_INSIGHTS_AGENTCORE_FAMILY)
    for role in [
        "AmazonBedrockAgentCoreSDKRuntime-us-east-1-eddbd7097c",
        "AgentCore-agenticdetectiv-ApplicationAgentTelemetry-9HbUCvLZLpka",
        "AgentCore-soctriage-defau-ApplicationAgentSoctriage-RyEakz6ObOob",
        "AVA-AgentCore-TraceTest-ExecutionRole",
        "AvaAgentRuntime-ava_strands_eval",
    ]:
        assert bool(insights.search(role)) is True, role
        assert bool(_AGENTCORE_FAMILY_ROLE.search(role)) is True, role
    for role in [
        "ai-trust-platform-api-lambda-role",
        "Amazon-Bedrock-IAM-Role-20260209T092837",
        "AmazonBedrockExecutionRoleForKnowledgeBase_w5q2c",
    ]:
        assert bool(insights.search(role)) is False, role
        assert bool(_AGENTCORE_FAMILY_ROLE.search(role)) is False, role


# ──────────────── 5. the agent hint: a wrong name is worse than a blank ────────────────


# Every CDK-shaped execution role measured over 100 days, with the segment the old
# `_agent_hint` returned and what `list_agent_runtimes` actually holds (31 runtimes,
# boto3 paginator, 4 pages, us-east-1, 2026-11-02). Not one segment is a runtime name.
_CDK_ROLE_SEGMENTS = [
    ("AgentCore-agenticdetectiv-ApplicationAgentTelemetry-9HbUCvLZLpka", "Telemetry"),
    ("AgentCore-agenticdetectiv-ApplicationAgentTelemetry-tTb1LqCOYwZE", "Telemetry"),
    ("AgentCore-soctriage-defau-ApplicationAgentSoctriage-RyEakz6ObOob", "Soctriage"),
    ("AgentCore-soccompcontrols-ApplicationAgentSoccompco-N5hOxILQd2K3", "Soccompco"),
    ("AgentCore-soccoordinator--ApplicationAgentSoccoordi-m02eybjfUbu9", "Soccoordi"),
    ("AgentCore-socchainanalyst-ApplicationAgentSocchaina-tztwHy9xa0VN", "Socchaina"),
    ("AgentCore-socremediation--ApplicationAgentSocremedi-YkrTatjp2geQ", "Socremedi"),
]

# The runtime names that actually exist, measured 2026-11-02.
_LIVE_RUNTIME_NAMES = {
    "agenticdetectiveprobe_telemetryprobe",
    "agenticdetectiveprobe_telemetryprobe311",
    "ava_strands_eval",
    "socchainanalyst_socchainanalyst",
    "soccompcontrols_soccompcontrols",
    "socremediation_socremediation",
    "soctriage_soctriage",
}


@pytest.mark.parametrize("role,segment", _CDK_ROLE_SEGMENTS)
def test_the_agent_hint_is_none_because_no_role_names_a_runtime(role, segment):
    """`agent_hint` used to return the CDK logical-id segment lower-cased and call it the
    agent NAME. It is not one, and the error ran in the flattering direction: a
    plausible-looking name on an attribution surface is a fabricated join.

    Measured: 0 of 6 distinct segments equals a runtime name. Four are truncated mid-word
    by CloudFormation's 64-character role-name limit, 'Telemetry' is ambiguous across two
    runtimes, and 'Soccoordi' matches NO runtime at all - a confident label for nothing.

    So the honest answer is None, which under this module's contract means NOT MEASURED
    rather than "no agent". The raw segment survives as `role_agent_token`, named for
    what it is.

    MUTATION: restore `return match.group(1).lower()` in `_agent_hint` -> RED.
    """
    o = classify_invocation_origin(_sts(role, f"{FLEET_SESSION_PREFIX_MICROVM}abc-DEFAULT"))
    assert o.is_fleet is True
    assert o.agent_hint is None, (
        f"{segment!r} is role text, not a runtime name; null means NOT MEASURED"
    )
    # The signal is preserved, verbatim and labelled - not thrown away.
    assert o.role_agent_token == segment


@pytest.mark.parametrize("role,segment", _CDK_ROLE_SEGMENTS)
def test_the_role_segment_is_measurably_not_a_runtime_name(role, segment):
    """The evidence behind the test above, asserted rather than asserted-about. If a
    future AgentCore release makes the segment equal a runtime name, THIS test fails and
    the None becomes worth revisiting - which is the only honest trigger for doing so.
    """
    assert segment.lower() not in _LIVE_RUNTIME_NAMES, (
        "a segment that IS a runtime name would change the conclusion"
    )
    candidates = [r for r in _LIVE_RUNTIME_NAMES if segment.lower() in r]
    assert len(candidates) != 1 or candidates[0] != segment.lower()


def test_the_telemetry_segment_is_ambiguous_and_soccoordi_matches_nothing():
    """The two worst cases, named, because 'it is only a hint' was the defence for
    rendering them.
    """
    telemetry = [r for r in _LIVE_RUNTIME_NAMES if "telemetry" in r]
    assert len(telemetry) == 2, (
        "a 1:1 render of 'telemetry' is a fabricated join where the relation is 1:2"
    )
    assert [r for r in _LIVE_RUNTIME_NAMES if "soccoordi" in r] == [], (
        "'soccoordi' labelled a runtime that does not exist"
    )


def test_a_toolkit_role_still_yields_no_token_at_all():
    """A hash names nothing and nothing is invented from one. Unchanged behaviour, pinned
    because it is the half of the old function that was always right.
    """
    o = classify_invocation_origin(
        _sts(_TOOLKIT_ROLE, f"{FLEET_SESSION_PREFIX_MICROVM}abc-DEFAULT")
    )
    assert o.agent_hint is None
    assert o.role_agent_token is None


# ───────────────────────────── MUTATION PROOF ─────────────────────────────
#
# Run 2026-11-02 with `venv312/Scripts/python.exe -m pytest tests/test_invocation_origin_predicate.py`.
# Each mutation was applied, the suite run, then the source restored byte-identically
# (verified with `git diff --stat`). Results are recorded in the task report; every
# mutation below went RED, which is why each test above names the one that reddens it.
#
#   M1  FLEET_SESSION_SHAPES: drop the MicroVM entry          (the shipped bug)
#   M2  FLEET_SESSION_SHAPES: drop the legacy entry           (would zero all history)
#   M3  classify_invocation_origin: delete the family arm     (fall through to OTHER_ROLE)
#   M4  NON_FLEET_BUCKETS: add ORIGIN_AGENTCORE_UNKNOWN_SESSION
#   M5  loader: non_fleet residual stops subtracting `unattributed`
#   M6  loader: fleet = fleet_origin_legacy only              (single-shape read)
#   M7  _agent_hint: restore `return match.group(1).lower()`
#   M8  _INSIGHTS_AGENTCORE_FAMILY: drop the inline `(?i)`
#   M9  classify: `.startswith(prefix)` -> `prefix in session` (unanchored match)
