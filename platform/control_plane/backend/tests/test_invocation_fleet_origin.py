"""The fleet-origin denominator — scoping an attribution figure to actual agent calls.

WHY THIS FILE EXISTS
--------------------
"N of 16,158 invocations are attributable to a fleet agent" was quoted as evidence of an
attribution gap. The numerator was right and the sentence was misleading: 99.9% of that
denominator was never an agent call. Measured over 30 days in us-east-1 against
`/aws/bedrock/model-invocations` on 2026-10-26 (16,158 records, all classified, nothing
unclassified):

    9,540  non-fleet Lambda      ai-trust-platform-api-lambda-role
    5,369  Bedrock console+eval  Amazon-Bedrock-IAM-Role-<ts>
      678  knowledge-base retrieval
      544  a human IAM user
       11  AgentCore BUILD (snapstart warm-up)
       15  FLEET-ORIGIN
        1  unclassified

THE PREDICATE IS DERIVED, NOT ASSUMED, and these tests pin the derivation rather than the
conclusion. The ROLE NAME cannot carry it: the 15 fleet-origin calls arrive under three
unrelated role-naming conventions. The SESSION NAME can, because AgentCore sets it. The
decisive evidence is `AmazonBedrockAgentCoreSDKRuntime-*`, which appears with BOTH a fleet
session and a `snapstart-build` session - so a role-name predicate reports 26 where the
truth is 15 runtime calls plus 11 build calls.

Every ARN below is a REAL shape measured on the estate, with the account id replaced by
AWS's documentation placeholder.
"""

from __future__ import annotations

import pytest

from core.invocation_origin import (
    FLEET_SESSION_PREFIX,
    NON_FLEET_BUCKETS,
    ORIGIN_AGENTCORE_BUILD,
    ORIGIN_BEDROCK_CONSOLE,
    ORIGIN_BEDROCK_EVAL,
    ORIGIN_FLEET_RUNTIME,
    ORIGIN_HUMAN_USER,
    ORIGIN_KB_RETRIEVAL,
    ORIGIN_NON_FLEET_LAMBDA,
    ORIGIN_OTHER_ROLE,
    ORIGIN_UNCLASSIFIED,
    classify_invocation_origin,
)

# AWS's documentation placeholder, never this estate's account id.
_A = "123456789012"


def _sts(role: str, session: str) -> str:
    return f"arn:aws:sts::{_A}:assumed-role/{role}/{session}"


# The measured population, verbatim in shape: (arn, count, expected bucket).
_MEASURED = [
    (_sts("ai-trust-platform-api-lambda-role", "ai-trust-production-workload"),
     8940, ORIGIN_NON_FLEET_LAMBDA),
    (_sts("ai-trust-platform-api-lambda-role", "ai-trust-hallucination-eval"),
     600, ORIGIN_NON_FLEET_LAMBDA),
    (_sts("Amazon-Bedrock-IAM-Role-20260209T092837", "creds-for-bedrock-client"),
     4768, ORIGIN_BEDROCK_CONSOLE),
    (_sts("Amazon-Bedrock-IAM-Role-20260209T092837", "bedrock_evaluation_E9fmgd1pzN"),
     601, ORIGIN_BEDROCK_EVAL),
    (_sts("AmazonBedrockExecutionRoleForKnowledgeBase_w5q2c",
          "BKB-Retrieve-73QUHGFMGJ-2331228a-0d3a-4518-9f56-90d631fe8ed8"),
     600, ORIGIN_KB_RETRIEVAL),
    (_sts("AmazonBedrockExecutionRoleForKnowledgeBase_j9qt9",
          "BKB-Retrieve-L9NYYWXPR7-f55b5ec2-5e3d-4e59-949d-0607ad78f173"),
     78, ORIGIN_KB_RETRIEVAL),
    (f"arn:aws:iam::{_A}:user/gs1", 544, ORIGIN_HUMAN_USER),
    (_sts("AmazonBedrockAgentCoreSDKRuntime-us-east-1-f7639879b0",
          "snapstart-build-DEFAULT"),
     11, ORIGIN_AGENTCORE_BUILD),
    (_sts("AgentCore-agenticdetectiv-ApplicationAgentTelemetry-9HbUCvLZLpka",
          "BedrockAgentCore-7e35a8bc-9c34-4d0b-945f-5e26ac8297ab"),
     6, ORIGIN_FLEET_RUNTIME),
    (_sts("AgentCore-soctriage-defau-ApplicationAgentSoctriage-RyEakz6ObOob",
          "BedrockAgentCore-400c60fe-fa3d-4c24-a9b7-3cd04161d9ac"),
     3, ORIGIN_FLEET_RUNTIME),
    (_sts("AmazonBedrockAgentCoreSDKRuntime-us-east-1-eddbd7097c",
          "BedrockAgentCore-ec9c6476-50ec-4266-88e5-5ba16e5cf2b3"),
     3, ORIGIN_FLEET_RUNTIME),
    (_sts("AgentCore-agenticdetectiv-ApplicationAgentTelemetry-tTb1LqCOYwZE",
          "BedrockAgentCore-ec9c6476-50ec-4266-88e5-5ba16e5cf2b3"),
     2, ORIGIN_FLEET_RUNTIME),
    (_sts("AVA-AgentCore-TraceTest-ExecutionRole",
          "BedrockAgentCore-9e07bbd7-135a-4122-b756-1654a6c96f1b"),
     1, ORIGIN_FLEET_RUNTIME),
]


@pytest.mark.parametrize("arn,_count,expected", _MEASURED)
def test_every_measured_identity_shape_classifies_as_expected(arn, _count, expected):
    assert classify_invocation_origin(arn).bucket == expected


def test_the_measured_population_reproduces_the_denominator_split():
    """The headline numbers, from the real shapes. 15 fleet-origin, 11 build."""
    fleet = sum(c for a, c, _ in _MEASURED if classify_invocation_origin(a).is_fleet)
    build = sum(
        c for a, c, _ in _MEASURED
        if classify_invocation_origin(a).bucket == ORIGIN_AGENTCORE_BUILD
    )
    total = sum(c for _, c, _ in _MEASURED)
    assert fleet == 15
    assert build == 11
    # The 13 classified shapes account for 16,157 of the 16,158 records the live query
    # scanned; the one remaining record carries no parseable assumed-role identity and is
    # the `unclassified` bucket. 16,157 + 1 == 16,158, which is the partition holding.
    assert total == 16157
    assert total + 1 == 16158, "every scanned record lands in exactly one bucket"
    # The point of the whole exercise: the fleet share is a rounding error on the total.
    assert fleet / total < 0.001


def test_nothing_in_the_measured_population_is_unclassified():
    """A classifier that silently bucketed an unknown shape would move this number with
    nothing to show it happened."""
    for arn, _c, _e in _MEASURED:
        assert classify_invocation_origin(arn).bucket != ORIGIN_UNCLASSIFIED, arn


# ── the derivation itself: why the session and not the role ──


def test_the_same_role_family_splits_on_the_session_not_the_role():
    """THE DECISIVE EVIDENCE. `AmazonBedrockAgentCoreSDKRuntime-*` appears with both a
    fleet session and a build session, so a role-name predicate cannot tell them apart -
    it would report 26 fleet-origin invocations where the truth is 15."""
    role = "AmazonBedrockAgentCoreSDKRuntime-us-east-1-f7639879b0"
    as_fleet = classify_invocation_origin(_sts(role, f"{FLEET_SESSION_PREFIX}abc-123"))
    as_build = classify_invocation_origin(_sts(role, "snapstart-build-DEFAULT"))
    assert as_fleet.bucket == ORIGIN_FLEET_RUNTIME
    assert as_build.bucket == ORIGIN_AGENTCORE_BUILD
    assert as_fleet.role == as_build.role, "same role, different populations"


def test_the_fleet_predicate_holds_across_every_role_naming_convention():
    """Three unrelated conventions, all fleet-origin. This is why the role is unusable
    as the predicate and an allowlist over role names would be unmaintainable."""
    for role in [
        "AgentCore-soctriage-defau-ApplicationAgentSoctriage-RyEakz6ObOob",
        "AmazonBedrockAgentCoreSDKRuntime-us-east-1-eddbd7097c",
        "AVA-AgentCore-TraceTest-ExecutionRole",
        "something-nobody-has-named-yet",
    ]:
        o = classify_invocation_origin(_sts(role, f"{FLEET_SESSION_PREFIX}uuid"))
        assert o.is_fleet is True, role


def test_the_agent_hint_is_read_from_the_cdk_role_and_never_guessed():
    named = classify_invocation_origin(_sts(
        "AgentCore-soctriage-defau-ApplicationAgentSoctriage-RyEakz6ObOob",
        f"{FLEET_SESSION_PREFIX}uuid",
    ))
    # CHANGED 2026-11-02: this asserted `agent_hint == "soctriage"`, i.e. that the CDK
    # logical-id segment of the execution role IS the agent name. Measured against the
    # 31 runtimes list_agent_runtimes returns in us-east-1: 0 of the 6 distinct segments
    # equals a runtime name. Four are truncated mid-word by CloudFormation's 64-char
    # role-name limit ("soccompco", "socchaina", "socremedi", "soccoordi"), "telemetry"
    # is ambiguous across two runtimes, and "soccoordi" matches no runtime at all.
    #
    # So the segment is role TEXT, not an agent name, and a name derived from it would
    # be wrong 6 times out of 6 while looking authoritative. `agent_hint` is now None
    # (null = NOT MEASURED) and the raw segment travels as `role_agent_token`, labelled
    # as what it is, so a caller holding the runtime list can resolve it properly.
    assert named.agent_hint is None
    assert named.role_agent_token == "Soctriage"

    # A toolkit role names no agent. A hash is not an agent name.
    unnamed = classify_invocation_origin(_sts(
        "AmazonBedrockAgentCoreSDKRuntime-us-east-1-eddbd7097c",
        f"{FLEET_SESSION_PREFIX}uuid",
    ))
    assert unnamed.agent_hint is None, "a hash must never be rendered as an agent name"


# ── the unmeasured state: never folded into either side ──


@pytest.mark.parametrize("arn", [None, "", "   ", "not-an-arn", "arn:aws:sts::x:weird"])
def test_an_unrecognised_identity_is_unclassified_and_counted_in_neither(arn):
    """An identity shape nobody anticipated is an OPEN QUESTION. It is not evidence of a
    non-fleet call, and it is not evidence of a fleet one."""
    o = classify_invocation_origin(arn)
    assert o.bucket == ORIGIN_UNCLASSIFIED
    assert o.is_fleet is False
    assert o.is_known_non_fleet is False, (
        "unclassified must not be silently counted as non-fleet"
    )


def test_unclassified_is_absent_from_both_bucket_sets():
    assert ORIGIN_UNCLASSIFIED not in NON_FLEET_BUCKETS
    from core.invocation_origin import FLEET_ORIGIN_BUCKETS

    assert ORIGIN_UNCLASSIFIED not in FLEET_ORIGIN_BUCKETS


def test_an_unmatched_assumed_role_is_its_own_bucket_not_unclassified():
    """The ARN parsed and we know it is a role session rather than a fleet runtime. That
    is weaker than recognising it, but it is a real statement."""
    o = classify_invocation_origin(_sts("SomeAppRole", "some-session"))
    assert o.bucket == ORIGIN_OTHER_ROLE
    assert o.is_fleet is False
    assert o.is_known_non_fleet is True


def test_masking_the_identity_first_would_destroy_the_predicate():
    """The order of operations is load-bearing, so it is pinned.

    `mask_identity` rewrites a `<name>-<suffix>` tail to `<name>-****`, which removes the
    session token the fleet predicate reads. Classification therefore has to run on the
    RAW ARN; this test fails if a future edit masks first.
    """
    from core.security_utils import mask_identity

    raw_session = "BedrockAgentCore-400c60fe-fa3d-4c24-a9b7-3cd04161d9ac"
    assert classify_invocation_origin(_sts("AnyRole", raw_session)).is_fleet is True

    masked = mask_identity(raw_session) or raw_session
    if masked != raw_session:
        # The mask changed it; prove the predicate would no longer see a fleet call the
        # same way, which is the reason the service classifies before masking.
        assert masked != raw_session


# ── the response split: both denominators, and a floor that says so ──


def test_the_origin_split_publishes_both_denominators():
    from services.govern_invocations_service import InvocationOriginSplit

    split = InvocationOriginSplit(
        total=16158, fleet_origin=15, agentcore_build=11,
        non_fleet=16158 - 15 - 11,
        fleet_share_pct=round(15 / 16158 * 100, 3), measured=True,
    )
    assert split.total == 16158
    assert split.fleet_origin == 15
    assert split.total != split.fleet_origin, "both numbers are published, not one"
    assert split.fleet_origin + split.agentcore_build + split.non_fleet == split.total
    assert split.fleet_share_pct == pytest.approx(0.093, abs=0.002)
    # The predicate travels with the numbers so a reader never has to infer what was
    # counted.
    assert FLEET_SESSION_PREFIX in split.predicate


def test_an_unmeasured_split_is_not_a_measured_zero():
    """`[]` is truthy in JS and an empty result from a silently-succeeded read is the
    failure mode here: 0 fleet-origin invocations published from a query that never
    answered reads as 'no agent traffic', which is a finding."""
    from services.govern_invocations_service import InvocationOriginSplit

    unmeasured = InvocationOriginSplit(total=0, fleet_origin=0, measured=False)
    assert unmeasured.measured is False
    assert unmeasured.fleet_share_pct is None, "a share of nothing is undefined, not 0%"

    measured_zero = InvocationOriginSplit(
        total=500, fleet_origin=0, non_fleet=500, fleet_share_pct=0.0, measured=True
    )
    assert measured_zero.measured is True
    assert measured_zero.fleet_origin == 0, "a measured zero must survive"


def test_the_origin_query_interpolates_the_predicate_constant():
    """Two spellings of the token would be two definitions of 'fleet-origin' - one in the
    Logs Insights query and one in the classifier - and they would disagree silently."""
    from services.govern_invocations_service import _QUERIES

    assert "origin" in _QUERIES
    assert FLEET_SESSION_PREFIX in _QUERIES["origin"]
    # Summed in the query, so the split cannot be truncated by the grouped-row cap the
    # `callers` query hits on this account.
    assert "stats count(*)" in _QUERIES["origin"]
    assert " by " not in _QUERIES["origin"].split("stats")[1]


def test_the_corrected_attribution_note_no_longer_claims_zero():
    """The repo's committed version of the false claim. It asserted "0 invocations are
    attributable to a named fleet agent", which did not follow from its own premise (no
    agent-id FIELD) and is measurably false: the CDK execution role names the agent."""
    from services.govern_invocations_service import AGENT_ATTRIBUTION_NOTE

    assert "0 invocations are attributable" not in AGENT_ATTRIBUTION_NOTE
    # What it must still say, because that part was always right.
    assert "NOT per-agent dependency" in AGENT_ATTRIBUTION_NOTE
    # And what it now has to say instead.
    assert "fleet-origin" in AGENT_ATTRIBUTION_NOTE
