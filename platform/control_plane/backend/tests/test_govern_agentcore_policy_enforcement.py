"""`/govern/agentcore/policy-engines` must report enforcement, and must not overclaim it.

The route had ZERO frontend call sites and carried engine-level fields only — id, name,
status, timestamps. On this estate that understated the single Cedar surface in the account
that is actually attached: the engine holds two policies and BOTH are at
`enforcementMode: ACTIVE`, and the old payload had no field in which to say so. A surface
reading it could have reported "1 engine, ACTIVE" and nothing at all about enforcement.

`ListPolicySummaries` is now folded in per engine. Two opposite failure directions are
pinned here, and the second is the one that matters for a governance product:

  * UNDER-reporting. `enforcementMode` is a POLICY attribute; there is no engine-level
    enforcement field in the API, so the only way to report it is the per-engine walk. The
    enum is `ACTIVE | LOG_ONLY` (verified against the botocore service model) and `status`
    is a SEPARATE axis — a policy can be `status: ACTIVE` and `enforcementMode: LOG_ONLY`,
    which enforces nothing. Both spell a value "ACTIVE".

  * OVER-reporting. A refused `ListPolicySummaries` must leave the counts None, never 0.
    "We could not read this engine's policies" and "this engine holds no policies" are
    different claims and the second is a finding. And nothing on the response may describe
    TRAFFIC: there is deliberately no decision count, because the engine has decided 24
    times in 60 days on exactly two days, both coinciding with AVA's own attach work; the
    gateway's `authorizerType` is NONE; and AVA makes zero `IsAuthorized` calls repo-wide.
    The note has to carry that caveat so a reader cannot take an inventory for enforcement.

The N+1 fan-out is bounded by an engine cap AND a wall-clock deadline, both disclosed
through `engines_with_unread_policies` — an engine past a bound reports unknown, not zero.

Stubber validates fixtures against the real response shape. Account ids are 123456789012.
"""

from datetime import datetime, timezone

import boto3
from botocore.stub import ANY, Stubber

from services import govern_agentcore_service as mod
from services.govern_agentcore_service import GovernAgentCoreService

ACCOUNT = "123456789012"


def _client():
    return boto3.client(
        "bedrock-agentcore-control",
        region_name="us-east-1",
        aws_access_key_id="testing",
        aws_secret_access_key="testing",
    )


def _service(ac):
    svc = GovernAgentCoreService(region="us-east-1")
    svc._agentcore = lambda: ac
    return svc


def _engine(i, status="ACTIVE"):
    # Every member here is REQUIRED by the ListPolicyEngines response shape — Stubber
    # validates fixtures, so omitting one fails this test file rather than hiding a code
    # defect. `statusReasons` is empty because an ACTIVE engine has nothing to explain.
    return {
        "policyEngineId": f"PolicyEngine_P{i}-y_2qsnuwtp",
        "name": f"PolicyEngine_P{i}",
        "status": status,
        "policyEngineArn": (
            f"arn:aws:bedrock-agentcore:us-east-1:{ACCOUNT}:policy-engine/"
            f"PolicyEngine_P{i}-y_2qsnuwtp"
        ),
        "createdAt": datetime(2025, 12, 17, 12, 49, 23, tzinfo=timezone.utc),
        "updatedAt": datetime(2025, 12, 17, 12, 49, 23, tzinfo=timezone.utc),
        "statusReasons": [],
    }


def _policy(name, mode="ACTIVE", status="ACTIVE"):
    # `status` and `enforcementMode` are the two axes that get conflated: this fixture
    # carries both so a test can set them independently.
    return {
        "policyId": f"{name}-48i5u2ftou",
        "name": name,
        "policyEngineId": "PolicyEngine_P1-y_2qsnuwtp",
        "status": status,
        "enforcementMode": mode,
        "policyArn": (
            f"arn:aws:bedrock-agentcore:us-east-1:{ACCOUNT}:policy-engine/"
            f"PolicyEngine_P1-y_2qsnuwtp/policy/{name}"
        ),
        "createdAt": datetime(2026, 10, 21, 18, 47, 29, tzinfo=timezone.utc),
        "updatedAt": datetime(2026, 10, 21, 18, 47, 36, tzinfo=timezone.utc),
    }


def _expect_engines(stub, engines, next_token=None):
    body = {"policyEngines": engines}
    if next_token:
        body["nextToken"] = next_token
    stub.add_response("list_policy_engines", body, {"maxResults": ANY})


def _expect_policies(stub, policies, next_token=None):
    body = {"policies": policies}
    if next_token:
        body["nextToken"] = next_token
    stub.add_response(
        "list_policy_summaries", body, {"policyEngineId": ANY, "maxResults": ANY}
    )


# ───────────────────── The enforcement split is reported at all ─────────────────────


def test_the_live_estate_reports_two_policies_both_enforcing():
    """The actual account: 1 engine ACTIVE, 2 policies, both enforcementMode ACTIVE."""
    ac = Stubber(c := _client())
    _expect_engines(ac, [_engine(1)])
    _expect_policies(
        ac,
        [_policy("Ava_Tool_Allowlist"), _policy("Restricted_Operations")],
    )

    with ac:
        result = _service(c)._fetch_policy_engines_list()

    assert result.live is True
    assert result.total == 1
    assert result.total_policies == 2
    assert result.total_enforcing_policies == 2
    assert result.engines_with_unread_policies == 0

    engine = result.policy_engines[0]
    assert engine.policies_read is True
    assert engine.policy_count == 2
    assert engine.enforcing_policy_count == 2
    assert engine.log_only_policy_count == 0
    assert engine.unknown_mode_policy_count == 0
    assert [p.enforcement_mode for p in engine.policies] == ["ACTIVE", "ACTIVE"]


def test_log_only_is_counted_separately_from_active():
    """`status: ACTIVE` + `enforcementMode: LOG_ONLY` enforces nothing. Both enums spell a
    value "ACTIVE", which is how an inventory starts reading as a control."""
    ac = Stubber(c := _client())
    _expect_engines(ac, [_engine(1)])
    _expect_policies(
        ac,
        [
            _policy("Enforcing", mode="ACTIVE", status="ACTIVE"),
            _policy("Watching", mode="LOG_ONLY", status="ACTIVE"),
            _policy("AlsoWatching", mode="LOG_ONLY", status="ACTIVE"),
        ],
    )

    with ac:
        result = _service(c)._fetch_policy_engines_list()

    engine = result.policy_engines[0]
    assert engine.policy_count == 3
    assert engine.enforcing_policy_count == 1
    assert engine.log_only_policy_count == 2
    assert result.total_enforcing_policies == 1
    # The split must not be collapsible: three policies, one of which can deny.
    assert engine.enforcing_policy_count + engine.log_only_policy_count == engine.policy_count


def test_an_engine_with_no_policies_is_a_measured_zero():
    ac = Stubber(c := _client())
    _expect_engines(ac, [_engine(1)])
    _expect_policies(ac, [])

    with ac:
        result = _service(c)._fetch_policy_engines_list()

    engine = result.policy_engines[0]
    # The read answered, so 0 is a FACT: this engine enforces nothing. It must survive as 0.
    assert engine.policies_read is True
    assert engine.policy_count == 0
    assert engine.enforcing_policy_count == 0
    assert result.total_policies == 0
    assert result.total_enforcing_policies == 0


# ───────────────────── A refused read is unknown, never zero ─────────────────────


def test_a_refused_policy_read_leaves_the_counts_unknown():
    ac = Stubber(c := _client())
    _expect_engines(ac, [_engine(1)])
    ac.add_client_error(
        "list_policy_summaries", service_error_code="AccessDeniedException"
    )

    with ac:
        result = _service(c)._fetch_policy_engines_list()

    # The engine ROSTER is still real: ListPolicyEngines answered.
    assert result.live is True
    assert result.total == 1

    engine = result.policy_engines[0]
    assert engine.policies_read is False
    # The defect. 0 here would say "this engine holds no policies", which is a finding.
    assert engine.policy_count is None
    assert engine.enforcing_policy_count is None
    assert engine.log_only_policy_count is None
    assert engine.policies == []

    # None, not 0, at the response level too.
    assert result.total_policies is None
    assert result.total_enforcing_policies is None
    assert result.engines_with_unread_policies == 1
    assert "not as zero" in result.note


def test_one_refused_engine_makes_the_totals_a_floor_without_losing_the_other():
    ac = Stubber(c := _client())
    _expect_engines(ac, [_engine(1), _engine(2)])
    _expect_policies(ac, [_policy("Ava_Tool_Allowlist")])
    ac.add_client_error(
        "list_policy_summaries", service_error_code="AccessDeniedException"
    )

    with ac:
        result = _service(c)._fetch_policy_engines_list()

    # The engine that answered contributes; the one that did not is disclosed.
    assert result.total_policies == 1
    assert result.total_enforcing_policies == 1
    assert result.engines_with_unread_policies == 1
    assert "floors" in result.note
    assert result.policy_engines[0].policy_count == 1
    assert result.policy_engines[1].policy_count is None


def test_an_unreadable_engine_roster_is_not_an_empty_estate():
    ac = Stubber(c := _client())
    ac.add_client_error("list_policy_engines", service_error_code="AccessDeniedException")

    with ac:
        result = _service(c)._fetch_policy_engines_list()

    assert result.live is False
    assert result.total == 0
    # Nothing was read, so nothing is known about the population.
    assert result.total_policies is None
    assert result.total_enforcing_policies is None


# ───────────────────── Bounds are disclosed, not silent ─────────────────────


def test_the_engine_cap_leaves_the_excess_engines_unread(monkeypatch):
    monkeypatch.setattr(mod, "_POLICY_SUMMARIES_ENGINE_CAP", 1)
    ac = Stubber(c := _client())
    _expect_engines(ac, [_engine(1), _engine(2), _engine(3)])
    _expect_policies(ac, [_policy("Ava_Tool_Allowlist")])   # only the first engine

    with ac:
        result = _service(c)._fetch_policy_engines_list()

    assert result.total == 3
    assert result.engines_with_unread_policies == 2
    assert result.policy_engines[0].policies_read is True
    # Past the cap: unknown, not zero, and said out loud.
    assert result.policy_engines[1].policies_read is False
    assert result.policy_engines[1].policy_count is None
    assert result.policy_engines[2].policy_count is None
    assert "floors" in result.note


def test_a_bounded_policy_walk_is_marked_a_floor(monkeypatch):
    monkeypatch.setattr(mod, "_POLICY_SUMMARIES_MAX", 1)
    ac = Stubber(c := _client())
    _expect_engines(ac, [_engine(1)])
    _expect_policies(ac, [_policy("Ava_Tool_Allowlist")], next_token="more-policies")

    with ac:
        result = _service(c)._fetch_policy_engines_list()

    engine = result.policy_engines[0]
    assert engine.policies_read is True       # what was read is real
    assert engine.policies_truncated is True  # and it is a floor
    assert engine.policy_count == 1
    assert "bound" in result.note


# ───────────────────── The note must not read as enforcement ─────────────────────


def test_the_note_says_an_active_mode_is_not_evidence_of_a_decision():
    """The whole reason this surface is safe to render.

    Two policies at enforcementMode ACTIVE is a CAPABILITY. The engine has decided 24 times
    in 60 days on exactly two days, both coinciding with AVA's own attach work; the
    gateway's authorizerType is NONE; and AVA makes no IsAuthorized call. Without this
    sentence a reader takes "2 ACTIVE" for enforced traffic.
    """
    ac = Stubber(c := _client())
    _expect_engines(ac, [_engine(1)])
    _expect_policies(ac, [_policy("A"), _policy("B")])

    with ac:
        result = _service(c)._fetch_policy_engines_list()

    note = result.note
    assert "POLICY CAPABILITY" in note
    assert "not evidence that any request was evaluated" in note
    assert "no decision count" in note
    assert "IsAuthorized" in note


def test_the_response_carries_no_decision_or_coverage_field():
    """An inventory must not grow a traffic-shaped field. Adding one is the regression:
    an `enforcement_coverage` derived from 2-of-2 ACTIVE would be a fabricated measurement
    of requests nobody observed, published under a Live badge."""
    ac = Stubber(c := _client())
    _expect_engines(ac, [_engine(1)])
    _expect_policies(ac, [_policy("A")])

    with ac:
        result = _service(c)._fetch_policy_engines_list()

    keys = set(result.model_dump().keys()) | set(result.policy_engines[0].model_dump().keys())
    for forbidden in (
        "decisions",
        "decision_count",
        "allowed",
        "denied",
        "allow_rate",
        "deny_rate",
        "enforced",
        "enforcement_coverage",
        "evaluated",
        "requests",
    ):
        assert forbidden not in keys, f"{forbidden} describes traffic this endpoint cannot see"


def test_the_source_names_both_calls():
    ac = Stubber(c := _client())
    _expect_engines(ac, [_engine(1)])
    _expect_policies(ac, [_policy("A")])

    with ac:
        result = _service(c)._fetch_policy_engines_list()

    # A reader checking provenance must see that the enforcement split came from
    # ListPolicySummaries and not from the engine record.
    assert "ListPolicyEngines" in result.source
    assert "ListPolicySummaries" in result.source


# ────────── The read/unread PAIR, so a total reads as a floor and not a census ──────────
#
# `total_policies` was summed as `sum(e.policy_count or 0 for e in answered)`.
# `or 0` is wrong in BOTH directions at once on this surface:
#
#   * An engine that answered but carried no count would contribute a silent 0
#     to the Cedar policy total - the one number here an operator acts on.
#   * `0 or 0` is `0`, so a MEASURED zero (an engine that really holds no policy,
#     which is itself a finding) was indistinguishable from that default.
#
# The sum now selects contributors with `is not None` and publishes
# `engines_with_read_policies` beside `engines_with_unread_policies`, so
# read + unread == total and the totals are explicitly a floor over the pair.


def test_the_read_unread_pair_partitions_the_engine_roster():
    ac = Stubber(c := _client())
    _expect_engines(ac, [_engine(1), _engine(2)])
    _expect_policies(ac, [_policy("Ava_Tool_Allowlist")])
    ac.add_client_error("list_policy_summaries", service_error_code="AccessDeniedException")

    with ac:
        result = _service(c)._fetch_policy_engines_list()

    assert result.engines_with_read_policies == 1
    assert result.engines_with_unread_policies == 1
    # The three-bucket rule: measured + unmeasured == total, with nothing implied.
    assert result.engines_with_read_policies + result.engines_with_unread_policies == result.total
    # The total names its own denominator rather than reading as a census.
    assert "1 of 2 engine(s)" in result.note
    assert "floors" in result.note
    # And the AWS code survives into the note, not an invented explanation.
    assert "AccessDeniedException" in result.note


def test_a_measured_zero_engine_counts_as_READ_not_as_UNREAD():
    """The forgotten half. An engine that answered and holds NO policy is a
    finding - it enforces nothing - and it must be counted among the engines
    that were read. Filing it as unread would turn a finding into a gap."""
    ac = Stubber(c := _client())
    _expect_engines(ac, [_engine(1)])
    _expect_policies(ac, [])

    with ac:
        result = _service(c)._fetch_policy_engines_list()

    assert result.policy_engines[0].policy_count == 0
    # 0, not None: the estate really does hold no policy on this engine.
    assert result.total_policies == 0
    assert result.total_enforcing_policies == 0
    assert result.engines_with_read_policies == 1
    assert result.engines_with_unread_policies == 0
    # Nothing was excluded, so the total is NOT hedged as a floor.
    assert "floors" not in result.note
    assert "0 policy(ies) read across 1 of 1 engine(s)" in result.note


def test_policies_read_always_pairs_with_a_usable_policy_count():
    """The invariant the sum depends on, asserted rather than assumed. It is the
    same class of unenforced pairing that let `(region_count or 0) <= 1` publish
    an unmeasured inference-profile fan-out as single-region."""
    ac = Stubber(c := _client())
    _expect_engines(ac, [_engine(1), _engine(2)])
    _expect_policies(ac, [_policy("Enforcing"), _policy("Watching", mode="LOG_ONLY")])
    ac.add_client_error("list_policy_summaries", service_error_code="ThrottlingException")

    with ac:
        result = _service(c)._fetch_policy_engines_list()

    for e in result.policy_engines:
        assert e.policies_read == (e.policy_count is not None), e.policy_engine_id
        assert e.policies_read == (e.enforcing_policy_count is not None), e.policy_engine_id


def test_a_region_omitting_the_pair_does_not_erase_the_floor():
    """Merged across regions, an absent key must not be read as "all engines read"."""
    from api.routes.govern_agentcore import _merge_policy_engines

    good = {
        "policy_engines": [], "total": 2,
        "total_policies": 5, "total_enforcing_policies": 3,
        "engines_with_read_policies": 2, "engines_with_unread_policies": 0,
        "live": True,
    }
    # A peer that predates the pair, or one whose policy reads all failed.
    legacy = {
        "policy_engines": [], "total": 4,
        "total_policies": None, "total_enforcing_policies": None,
        "live": True,
    }
    result = _merge_policy_engines([("us-east-1", good), ("us-west-2", legacy)])

    assert result.total == 6
    # The measured total survives untouched - None never summed into it.
    assert result.total_policies == 5
    assert result.total_enforcing_policies == 3
    assert result.engines_with_read_policies == 2
    # 4, not 0: that region told us nothing about its engines' policies.
    assert result.engines_with_unread_policies == 4
    assert result.engines_with_read_policies + result.engines_with_unread_policies == result.total


def test_a_merged_measured_zero_stays_zero_across_regions():
    """MEASURED ZERO HALF at the merge: two regions that each read every engine
    and found no policy must report 0, not None and not a floor."""
    from api.routes.govern_agentcore import _merge_policy_engines

    region = {
        "policy_engines": [], "total": 1,
        "total_policies": 0, "total_enforcing_policies": 0,
        "engines_with_read_policies": 1, "engines_with_unread_policies": 0,
        "live": True,
    }
    result = _merge_policy_engines([("us-east-1", region), ("us-west-2", dict(region))])

    assert result.total_policies == 0
    assert result.total_enforcing_policies == 0
    assert result.engines_with_read_policies == 2
    assert result.engines_with_unread_policies == 0
