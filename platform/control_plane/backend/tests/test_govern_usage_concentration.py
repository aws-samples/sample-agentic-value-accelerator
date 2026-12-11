"""Usage concentration: the 77-point understatement, and the floors around the fix.

THE DEFECT
----------
The Govern concentration card published Amazon at 17.1% as third-party concentration.
That is Amazon's slice of the Bedrock foundation-model CATALOG - 21 of 123 models across
18 providers - i.e. what AWS OFFERS in us-east-1. Dependency is what you actually call.
Verified against the running backend on 2026-10-23:

  GET /api/v1/govern/models/catalog
  -> live: true, 123 models, 18 providers; Amazon 21 (17.1%), Anthropic 15 (12.2%)

  GET /api/v1/govern/models/invocations?hours=168
  -> live: true, source "cloudwatch-logs-insights:/aws/bedrock/model-invocations",
     total_invocations 2334, per_model:
       us.amazon.nova-pro-v1:0                                              2054
       arn:...:inference-profile/us.anthropic.claude-haiku-4-5-...:0          140
       arn:...::foundation-model/amazon.titan-embed-text-v2:0                140

  Amazon = 2054 + 140 = 2194 of 2334 = 94.0%.

17.1% -> 94.0% is a 76.9 percentage-point understatement in the reassuring direction, and
under the card's own thresholds (>=70 critical, >=50 high, >=30 medium) it spans the full
distance from "low" to "critical".

Two string normalisations are the whole distance between the live data and the honest
figure, and both are pinned below. The fixtures are not invented: a 30-day Logs Insights
query against the same group on 2026-10-23 returned 16,204 invocations across 14 distinct
modelId strings covering every shape asserted here, INCLUDING a live
`global.anthropic.claude-sonnet-4-5-20250929-v1:0`. Grouping those 14 raw strings without
normalising gives 14 "vendors" and a top share of 55.5% - a third wrong number.

The 30-day figure also shows why the window is a FLOOR rather than a total: the log group
retains 120 days and holds 16,204 invocations, of which the 168h window - the maximum the
route serves - sees 2,334, roughly one seventh.

Stubber validates fixtures against the response shape, so a fixture missing a required
member fails the TEST with ParamValidationError rather than revealing a code bug. Account
ids are always 123456789012 - never a real one.
"""

import boto3
import pytest
from botocore.stub import Stubber

from services.govern_invocations_service import (
    AGENT_ATTRIBUTION_NOTE,
    LOG_GROUP,
    MAX_WINDOW_HOURS,
    GovernInvocationsService,
    build_usage_concentration,
    concentration_tier,
    model_vendor_namespace,
    normalize_model_id,
    vendor_label,
)

ACCOUNT = "123456789012"
SOURCE = "cloudwatch-logs-insights:" + LOG_GROUP

# The three identifiers the live 168h window actually returns.
LIVE_168H_ROWS = [
    {"modelId": "us.amazon.nova-pro-v1:0", "invocations": "2054"},
    {
        "modelId": (
            f"arn:aws:bedrock:us-east-1:{ACCOUNT}:inference-profile/"
            "us.anthropic.claude-haiku-4-5-20251001-v1:0"
        ),
        "invocations": "140",
    },
    {
        "modelId": "arn:aws:bedrock:us-east-1::foundation-model/amazon.titan-embed-text-v2:0",
        "invocations": "140",
    },
]


def _rollup(rows, hours=MAX_WINDOW_HOURS, measured=True, truncated=False):
    return build_usage_concentration(
        rows, hours, rollup_query_measured=measured, models_truncated=truncated, source=SOURCE
    )


# ───────────────────────── Normalisation 1: the ARN prefix ─────────────────────────


@pytest.mark.parametrize(
    "raw,expected",
    [
        # Foundation-model ARN - note the empty account segment (`::`).
        (
            "arn:aws:bedrock:us-east-1::foundation-model/amazon.titan-embed-text-v2:0",
            "amazon.titan-embed-text-v2:0",
        ),
        # Inference-profile ARN - account id present, which is why masking runs downstream.
        (
            f"arn:aws:bedrock:us-east-1:{ACCOUNT}:inference-profile/us.amazon.nova-pro-v1:0",
            "amazon.nova-pro-v1:0",
        ),
    ],
)
def test_the_arn_prefix_is_stripped(raw, expected):
    assert normalize_model_id(raw) == expected


# ──────────────── Normalisation 2: the cross-region inference prefix ────────────────


@pytest.mark.parametrize(
    "raw,expected_namespace",
    [
        ("us.amazon.nova-pro-v1:0", "amazon"),
        ("eu.mistral.pixtral-large-2502-v1:0", "mistral"),
        ("apac.amazon.nova-lite-v1:0", "amazon"),
        # `global.` profiles exist and are LIVE on this account - 11 invocations of
        # global.anthropic.claude-sonnet-4-5 in the 30-day window. Not a hypothetical arm.
        ("global.anthropic.claude-sonnet-4-5-20250929-v1:0", "anthropic"),
        # A BARE model id with no prefix at all must survive untouched.
        ("amazon.nova-pro-v1:0", "amazon"),
        ("anthropic.claude-haiku-4-5-20251001-v1:0", "anthropic"),
    ],
)
def test_the_cross_region_prefix_is_stripped_and_a_bare_id_is_untouched(raw, expected_namespace):
    assert model_vendor_namespace(raw) == expected_namespace


def test_a_bare_id_is_byte_identical_after_normalisation():
    """A bare id must not be altered at all - not merely grouped the same way."""
    assert normalize_model_id("amazon.nova-pro-v1:0") == "amazon.nova-pro-v1:0"


def test_a_two_segment_id_is_not_mistaken_for_a_cross_region_id():
    """`us.something` has no vendor segment, so stripping `us.` would destroy the only
    grouping key the string has. A real cross-region id always has three segments."""
    assert normalize_model_id("us.something") == "us.something"
    assert model_vendor_namespace("us.something") == "us"


def test_the_four_live_shapes_of_one_vendor_collapse_to_one_namespace():
    """The whole point of the normalisation: Amazon arrives four ways."""
    shapes = [
        "amazon.nova-pro-v1:0",
        "us.amazon.nova-pro-v1:0",
        "arn:aws:bedrock:us-east-1::foundation-model/amazon.titan-embed-text-v2:0",
        f"arn:aws:bedrock:us-east-1:{ACCOUNT}:inference-profile/us.amazon.nova-pro-v1:0",
    ]
    assert {model_vendor_namespace(s) for s in shapes} == {"amazon"}


def test_two_namespaces_for_one_vendor_share_a_label():
    """`moonshot` and `moonshotai` are one vendor. This is why a map is required and a
    string transform is not enough."""
    assert vendor_label("moonshot") == ("Moonshot AI", True)
    assert vendor_label("moonshotai") == ("Moonshot AI", True)


def test_an_unknown_namespace_is_grouped_not_bucketed_into_unknown():
    """Bedrock assigns the namespace; we did not infer it. So it is a valid grouping key
    even when the display label is unconfirmed. Collapsing it into "Unknown" would merge
    genuinely distinct vendors."""
    label, mapped = vendor_label("acme")
    assert label == "acme"
    assert mapped is False


# ───────────────────────── The measured figure, end to end ─────────────────────────


def test_the_live_window_measures_amazon_at_94_percent_not_17():
    """The defect, pinned. 2194 of 2334 = 94.0%, tier critical."""
    uc = _rollup(LIVE_168H_ROWS)

    assert uc.attributed_invocations == 2334
    assert uc.top_provider == "Amazon"
    assert uc.top_share_pct == 94.0
    assert uc.tier == "critical"

    by_provider = {p.provider: p for p in uc.providers}
    assert by_provider["Amazon"].invocations == 2194
    assert by_provider["Anthropic"].invocations == 140
    assert by_provider["Anthropic"].share_pct == 6.0
    # Both Amazon identifiers rolled into the one vendor, and the account id is gone.
    assert by_provider["Amazon"].model_ids == [
        "amazon.nova-pro-v1:0",
        "amazon.titan-embed-text-v2:0",
    ]
    assert ACCOUNT not in str(uc.model_dump())


def test_the_catalog_tier_and_the_usage_tier_are_opposite_ends_of_the_same_scale():
    """17.1% catalog availability tiers `low`; 94.0% measured usage tiers `critical`.
    Same thresholds, same population guard - the inputs were simply different facts."""
    assert concentration_tier(17.1, 123) == "low"
    assert concentration_tier(94.0, 2334) == "critical"


@pytest.mark.parametrize(
    "pct,expected",
    [(100.0, "critical"), (70.0, "critical"), (69.9, "high"), (50.0, "high"),
     (49.9, "medium"), (30.0, "medium"), (29.9, "low"), (0.0, "low")],
)
def test_the_tier_boundaries_are_inclusive(pct, expected):
    assert concentration_tier(pct, 2334) == expected


# ─────────────────── An unmeasured input is EXCLUDED, never zeroed ───────────────────


def test_a_failed_read_yields_no_percentage_rather_than_zero_percent():
    """The rule this codebase keeps relearning: "nobody looked" and "we looked and found
    nothing" must not be the same value. None, never 0.0."""
    uc = _rollup(LIVE_168H_ROWS, measured=False)

    assert uc.rollup_query_measured is False
    assert uc.live is False
    assert uc.attributed_invocations is None
    assert uc.total_invocations is None
    assert uc.unattributable_invocations is None
    assert uc.top_share_pct is None
    assert uc.providers == []
    # And explicitly NOT the reassuring end of the scale.
    assert uc.tier is None
    assert uc.tier != "low"
    assert "not a finding of zero concentration" in uc.note


def test_an_unmeasured_tier_is_not_green():
    """`concentration_tier` must return None - not "low" - for every unmeasured or
    unsupportable input. "low" is the emerald arm in the renderer, so returning it here
    would paint a failed read green."""
    assert concentration_tier(None, 2334) is None
    assert concentration_tier(94.0, 0) is None
    assert concentration_tier(100.0, 9) is None  # 1-of-1 style denominator artifact
    assert concentration_tier(100.0, 10) == "critical"  # at the guard, it scores


def test_a_measured_empty_window_is_distinguishable_from_a_failed_read():
    """Both are live=False, but one measured and the other did not. The frontend gates on
    `rollup_query_measured` to avoid printing "NOT ASSESSED" over a real empty window."""
    measured_empty = _rollup([])
    failed = _rollup([], measured=False)

    assert measured_empty.rollup_query_measured is True
    assert measured_empty.attributed_invocations == 0
    assert measured_empty.live is False

    assert failed.rollup_query_measured is False
    assert failed.attributed_invocations is None


# ─────────────── Unattributable invocations leave the denominator ───────────────


def test_unattributable_invocations_are_excluded_from_the_denominator_not_bucketed():
    """A provisioned- or custom-model ARN carries no vendor segment. Counting it as a
    vendor would invent a dependency; counting it in the denominator would dilute every
    real share. It is excluded, counted, and published."""
    rows = LIVE_168H_ROWS + [
        {"modelId": f"arn:aws:bedrock:us-east-1:{ACCOUNT}:provisioned-model/abc123xyz", "invocations": "500"},
        {"modelId": f"arn:aws:bedrock:us-east-1:{ACCOUNT}:custom-model/my-tuned-model", "invocations": "100"},
    ]
    uc = _rollup(rows)

    assert uc.total_invocations == 2934          # everything seen
    assert uc.unattributable_invocations == 600  # excluded
    assert uc.attributed_invocations == 2334     # the denominator is unchanged

    # No vendor row absorbed them, and no "Unknown" vendor was invented.
    assert sum(p.invocations for p in uc.providers) == 2334
    assert {p.provider for p in uc.providers} == {"Amazon", "Anthropic"}
    # Amazon's share is NOT diluted by the exclusion.
    assert uc.top_share_pct == 94.0
    # The exclusion is auditable rather than invisible.
    assert set(uc.unattributable_model_ids) == {"abc123xyz", "my-tuned-model"}
    assert "excluded from the denominator" in uc.note


# ─────────────────────────── The denominator is published ───────────────────────────


def test_every_share_ships_with_its_denominator():
    """A share without its denominator is not a measurement. The denominator is a field,
    and it is also spelled out in the note."""
    uc = _rollup(LIVE_168H_ROWS)

    assert uc.attributed_invocations == 2334
    assert "2334 attributed invocation" in uc.note
    assert "94.0%" in uc.note
    # Each row carries the numerator next to the share, so the pair is never separable.
    for p in uc.providers:
        assert isinstance(p.invocations, int)
        assert p.share_pct == round(p.invocations / uc.attributed_invocations * 100, 1)


# ─────────────────────────────── FLOOR disclosure ───────────────────────────────


def test_the_max_window_is_disclosed_as_a_floor():
    """168h is the route's ceiling while the group retains 120 days, so the 7-day answer
    bounds a longer-range claim rather than measuring it."""
    uc = _rollup(LIVE_168H_ROWS, hours=MAX_WINDOW_HOURS)
    assert uc.window_is_floor is True
    assert "FLOOR" in uc.note
    assert "120 days" in uc.note


def test_a_short_window_is_not_falsely_flagged_as_a_floor():
    uc = _rollup(LIVE_168H_ROWS, hours=24)
    assert uc.window_is_floor is False
    assert "FLOOR" not in uc.note


def test_a_truncated_grouping_is_disclosed_as_a_floor():
    uc = _rollup(LIVE_168H_ROWS, hours=24, truncated=True)
    assert uc.models_truncated is True
    assert "FLOOR" in uc.note


# ─────────────────────── Scope: provider, NOT per-agent ───────────────────────


def test_the_envelope_states_that_this_is_not_per_agent_concentration():
    """Neither record shape carries an agent-id FIELD, so the copy must not let a reader
    take these for per-agent shares.

    CORRECTED ASSERTION. This used to pin the sentence "0 invocations are attributable to
    a named fleet agent", which did not follow from the premise above it: the absence of
    a dedicated agent-id field is not the absence of attribution. The execution role in
    `identity.arn` names the agent for CDK-created runtimes, and 15 of 16,158 invocations
    measured over 30 days in us-east-1 on 2026-10-26 are fleet-origin at all - the roles
    behind them name `soctriage` and `telemetry`. "0 attributable" was the strongest form
    of the claim and it was false.

    The DENOMINATOR point the note was reaching for is the true one and is still pinned:
    almost nothing in this log group is an agent call, so a per-agent figure must be
    scoped to the fleet-origin count rather than to the invocation total.
    """
    uc = _rollup(LIVE_168H_ROWS)
    assert uc.agent_attribution == AGENT_ATTRIBUTION_NOTE
    assert "NOT per-agent dependency" in uc.agent_attribution
    assert "0 invocations are attributable" not in uc.agent_attribution
    assert "fleet-origin" in uc.agent_attribution
    assert "never to the invocation total" in uc.agent_attribution


# ─────────────────── Through the service, against a stubbed CloudWatch ───────────────────


def _logs_client():
    return boto3.client(
        "logs",
        region_name="us-east-1",
        aws_access_key_id="testing",
        aws_secret_access_key="testing",
    )


def _service(logs, content_logged=True):
    svc = GovernInvocationsService(region="us-east-1")
    svc._logs = lambda: logs
    # Pinned, NOT left to find its own answer. `_fetch_aggregates` reads
    # `textDataDeliveryEnabled` to decide whether the two body-dependent queries are
    # worth running, and that read builds its own bedrock client - which this helper does
    # not stub. Left unpinned the call escapes to the REAL account whenever the suite runs
    # somewhere with credentials, and the number of queries started then depends on a live
    # configuration flag. That is exactly what happened: switching the real account's
    # invocation logging to metadata-only dropped the batch from four queries to two,
    # desynchronised the queued Stubber responses, and failed these tests with a
    # StubResponseError that pointed at CloudWatch rather than at the unstubbed read.
    svc._content_bodies_logged = lambda: content_logged  # type: ignore[method-assign]
    # Bypass the TTL cache so each test observes its own stubbed read.
    svc.get_invocation_aggregates = lambda hours=24: svc._fetch_aggregates(hours)  # type: ignore[method-assign]
    return svc


def _results(rows):
    return [[{"field": k, "value": v} for k, v in row.items()] for row in rows]


def test_the_service_rolls_up_the_live_window_through_cloudwatch():
    stub = Stubber(c := _logs_client())
    stub.add_response(
        "describe_log_groups",
        {"logGroups": [{"logGroupName": LOG_GROUP}]},
        {"logGroupNamePrefix": LOG_GROUP, "limit": 5},
    )
    # `_QUERIES` declares four aggregate queries; only per_model feeds the rollup, and
    # it is declared first so it is polled first (see `_run_insights`).
    for _ in range(4):
        stub.add_response("start_query", {"queryId": "q"})
    stub.add_response(
        "get_query_results",
        {"status": "Complete", "results": _results(LIVE_168H_ROWS), "statistics": {"recordsScanned": 2334.0}},
        {"queryId": "q"},
    )
    for _ in range(3):
        stub.add_response("get_query_results", {"status": "Complete", "results": []}, {"queryId": "q"})

    with stub:
        resp = _service(c).get_invocation_aggregates(hours=168)

    assert resp.live is True
    assert resp.total_invocations == 2334
    assert resp.queries_measured == 4
    assert resp.queries_attempted == 4
    assert resp.models_truncated is False

    uc = resp.usage_concentration
    assert uc is not None
    assert uc.top_provider == "Amazon"
    assert uc.top_share_pct == 94.0
    assert uc.tier == "critical"
    assert uc.attributed_invocations == 2334
    assert ACCOUNT not in str(resp.model_dump())


def test_a_partial_batch_is_disclosed_as_a_floor_with_a_measured_over_attempted_count():
    """`live=True` with queries_measured < queries_attempted is a FLOOR, and the envelope
    carries the count rather than collapsing partiality into a boolean. Precedents:
    ConnectorCensus, AgentCorePostureResponse.categories_measured/categories_total."""
    stub = Stubber(c := _logs_client())
    stub.add_response(
        "describe_log_groups",
        {"logGroups": [{"logGroupName": LOG_GROUP}]},
        {"logGroupNamePrefix": LOG_GROUP, "limit": 5},
    )
    for _ in range(4):
        stub.add_response("start_query", {"queryId": "q"})
    stub.add_response(
        "get_query_results",
        {"status": "Complete", "results": _results(LIVE_168H_ROWS), "statistics": {"recordsScanned": 2334.0}},
        {"queryId": "q"},
    )
    # Three of four queries fail to complete.
    for _ in range(3):
        stub.add_response("get_query_results", {"status": "Failed", "results": []}, {"queryId": "q"})

    with stub:
        resp = _service(c).get_invocation_aggregates(hours=168)

    assert resp.queries_measured == 1
    assert resp.queries_attempted == 4
    assert "PARTIAL: 1 of 4" in resp.note
    # The rollup still answered, because per_model is the query it depends on.
    assert resp.usage_concentration is not None
    assert resp.usage_concentration.rollup_query_measured is True


def test_a_denied_per_model_query_yields_no_concentration_rather_than_zero():
    """AccessDenied on the grouping query must not publish 0% concentration, and the AWS
    error must not reach the response (an AccessDenied quotes the caller's own role ARN,
    which embeds the account id)."""
    stub = Stubber(c := _logs_client())
    stub.add_response(
        "describe_log_groups",
        {"logGroups": [{"logGroupName": LOG_GROUP}]},
        {"logGroupNamePrefix": LOG_GROUP, "limit": 5},
    )
    for _ in range(4):
        stub.add_client_error("start_query", service_error_code="AccessDeniedException")

    with stub:
        resp = _service(c).get_invocation_aggregates(hours=168)

    assert resp.live is False
    assert resp.queries_attempted == 0
    # No rollup was attempted at all, which is distinct from one that measured zero.
    assert resp.usage_concentration is None
    assert ACCOUNT not in str(resp.model_dump())
    assert "AccessDenied" not in str(resp.model_dump())


def test_an_absent_log_group_is_not_a_zero_concentration_estate():
    stub = Stubber(c := _logs_client())
    stub.add_response("describe_log_groups", {"logGroups": []}, {"logGroupNamePrefix": LOG_GROUP, "limit": 5})

    with stub:
        resp = _service(c).get_invocation_aggregates(hours=168)

    assert resp.live is False
    assert resp.source == "not-configured"
    assert resp.usage_concentration is None
    assert resp.total_invocations == 0  # the pre-existing envelope default
