"""`or 0` fabricates a zero AND swallows a measured one. Both halves, pinned.

`x or 0` is wrong in both directions at once, which is why every test here comes in
pairs:

  * an UNMEASURED value must be EXCLUDED and DISCLOSED - None, never 0, and the
    response has to say so, because a failed read that reads as a measured zero turns
    a permissions problem into a finding about the customer's estate;
  * a MEASURED ZERO must SURVIVE and render as 0 - because `0 or 0` is `0`, every one
    of these sites destroyed the real zero at the same time as it invented the fake
    one, and the real zero is the half that gets forgotten.

Sites covered, one section each:

  1. govern_developer_ai_service - the by_tool / by_user token cuts. `CostByModel` was
     already migrated to Optional and the file's own comment calls the coercion "wrong
     twice"; these two cuts were simply missed.
  2. govern_data_sensitivity_service - `_verdict_count`, which published
     `buckets_analyzed = 0` from a Macie coverage read that reported neither verdict
     state. Understating PII scan coverage understates a real risk.
  3. govern_invocation_safety_service - CloudWatch Logs Insights OMITS the `sum()`
     column entirely for an embedding-only log group, so `int(float(d.get("inTok", 0)
     or 0))` manufactured a 0 from an absent field.
  5. govern_rai_posture_service - `unmeasured_count=(ar.guardrails_unmeasured or 0)`,
     i.e. "nothing was excluded" at precisely the moment nothing was read.
  6. govern_continuum_service - only the both-None case was screened, so a MIXED state
     asserted "No Security Agent application and no agent space exist" about a half
     that was never read. The live account's measured zeros (0 pentests, 0 threat
     models, 0 code reviews) are the POINT of that surface and are pinned here too.
  7. core.model_pricing - a priced output leg with no published count is priced at
     $0.00, so the figure is a FLOOR. Returning None would be worse (the callers read
     None as "no rate" and drop the row silently), so the floor is kept and the
     CALLERS declare it.

Account ids are always 123456789012, never a real one.
"""

import json
from datetime import datetime, timezone

import pytest

from core.model_pricing import price_tokens, unmeasured_priced_legs
from core.rai_control_verdicts import RaiSignalView
from models.govern_automated_reasoning import AutomatedReasoningCoverageResponse
from models.govern_continuum import ValidationActivity
from models.govern_invocation_safety import InvocationSafetyResponse
from services.govern_continuum_service import GovernContinuumService
from services.govern_data_sensitivity_service import (
    BucketCoverage,
    GovernDataSensitivityService,
)
from services.govern_developer_ai_service import (
    GovernDeveloperAIService,
    _InvocationTokens,
    _Tokens,
)
from services.govern_rai_posture_service import GovernRaiPostureService

ACCOUNT = "123456789012"


# ──────────────────────────────────────────────────────────────────────────────
# Site 1 — developer AI cost attribution: by_tool and by_user token cuts
# ──────────────────────────────────────────────────────────────────────────────

def _cost_service(monkeypatch, tokens: _InvocationTokens, events: list):
    """A service whose two cost inputs are supplied directly.

    `_calculate_cost_attribution` reads exactly two sources - the CloudTrail event pass
    and the invocation-log token pass - so patching both drives the whole join without
    touching AWS.

    Tests call `_calculate_cost_attribution`, NOT the public `get_cost_attribution`:
    the public method wraps the result in a module-level TTL cache keyed only on
    (region, days), so every test here uses the same key and the second test would read
    the first test's fleet. That presents as unrelated assertion failures (a token sum
    from the previous fixture) rather than as a cache problem, so it is worth naming.
    """
    svc = GovernDeveloperAIService(region="us-east-1")
    monkeypatch.setattr(
        svc, "_lookup_bedrock_invocation_events", lambda days: (events, None)
    )
    monkeypatch.setattr(svc, "get_invocation_tokens", lambda days: tokens)
    return svc


def _event(username: str, model: str, tool: str):
    """One CloudTrail InvokeModel row.

    `eventSource` is load-bearing and not decoration: `_calculate_cost_attribution`
    re-checks it against `_BEDROCK_EVENT_SOURCES` because EventName alone is
    service-agnostic, so an event without it is skipped entirely and every cut comes
    back empty.
    """
    return {
        "EventName": "InvokeModel",
        "Username": username,
        "EventTime": datetime(2026, 10, 23, tzinfo=timezone.utc),
        "CloudTrailEvent": json.dumps({
            "userAgent": tool,
            "eventSource": "bedrock-runtime.amazonaws.com",
            "requestParameters": {"modelId": model},
        }),
    }


def _tokens(by_identity_model: dict) -> _InvocationTokens:
    by_model: dict = {}
    for (_user, model), tok in by_identity_model.items():
        by_model[model] = tok
    return _InvocationTokens(
        available=True,
        reason=None,
        by_model=by_model,
        by_identity={},
        by_identity_model=by_identity_model,
        by_date_model={},
    )


def test_an_unmeasured_output_leg_is_excluded_from_by_tool_and_by_user(monkeypatch):
    """UNMEASURED HALF. A model that emits no output-token field yields None, not 0.

    Titan embeddings carry no `output.outputTokenCount` at all, so the invocation logs
    report `output=None`. `sum((t["output"] or 0) ...)` published "0 output tokens" for
    the tool and the identity - a measured-looking claim from an absent field.
    """
    model = "amazon.titan-embed-text-v2:0"
    tokens = _tokens({("alice", model): _Tokens(calls=4, input=1000, output=None)})
    svc = _cost_service(monkeypatch, tokens, [_event("alice", model, "claude-cli")])

    resp = svc._calculate_cost_attribution(days=7)

    assert len(resp.by_tool) == 1
    assert resp.by_tool[0].input_tokens == 1000
    assert resp.by_tool[0].output_tokens is None, "an absent field is not 0 tokens"
    assert len(resp.by_user) == 1
    assert resp.by_user[0].input_tokens == 1000
    assert resp.by_user[0].output_tokens is None


def test_a_measured_zero_survives_in_by_tool_and_by_user(monkeypatch):
    """MEASURED-ZERO HALF. A real 0 renders as 0, not as None and not as absent.

    Guardrail-blocked calls consume no tokens, so `output=0` is a measurement. The old
    `or 0` produced the same value as the unmeasured case above, which is exactly the
    confusion this split exists to remove - so pinning the None is only half the job.
    """
    model = "anthropic.claude-sonnet-4-5-20250929-v1:0"
    tokens = _tokens({("alice", model): _Tokens(calls=3, input=0, output=0)})
    svc = _cost_service(monkeypatch, tokens, [_event("alice", model, "claude-cli")])

    resp = svc._calculate_cost_attribution(days=7)

    assert resp.by_tool[0].input_tokens == 0
    assert resp.by_tool[0].output_tokens == 0
    assert resp.by_user[0].input_tokens == 0
    assert resp.by_user[0].output_tokens == 0
    # And a measured zero is a priced $0.00, not an unpriced row.
    assert resp.by_tool[0].estimated_cost_usd == 0.0
    assert resp.total_cost_is_floor is False


def test_a_partly_measured_bucket_ships_the_count_so_it_reads_as_a_floor(monkeypatch):
    """A sum over a mix of measured and unmeasured models is a FLOOR, and says so.

    Three buckets, never two: `models_measured + models_unmeasured` is the identity's
    whole model set, so a consumer can tell a complete total from a partial one without
    parsing prose.
    """
    measured = "anthropic.claude-sonnet-4-5-20250929-v1:0"
    unmeasured = "anthropic.claude-haiku-4-5-20251001-v1:0"
    tokens = _tokens({
        ("alice", measured): _Tokens(calls=2, input=500, output=250),
        ("alice", unmeasured): _Tokens(calls=1, input=None, output=None),
    })
    svc = _cost_service(monkeypatch, tokens, [
        _event("alice", measured, "claude-cli"),
        _event("alice", unmeasured, "claude-cli"),
    ])

    resp = svc._calculate_cost_attribution(days=7)

    row = resp.by_user[0]
    assert row.input_tokens == 500, "the measured contributor is summed"
    assert row.output_tokens == 250
    assert row.models_measured == 1
    assert row.models_unmeasured == 1
    assert row.models_measured + row.models_unmeasured == 2


def test_nothing_measured_at_all_leaves_both_legs_none(monkeypatch):
    """Not 0 and not a partial sum: no contributor reported anything."""
    model = "anthropic.claude-opus-4-5-20251101-v1:0"
    tokens = _tokens({("alice", model): _Tokens(calls=1, input=None, output=None)})
    svc = _cost_service(monkeypatch, tokens, [_event("alice", model, "claude-cli")])

    resp = svc._calculate_cost_attribution(days=7)

    assert resp.by_tool[0].input_tokens is None
    assert resp.by_tool[0].output_tokens is None
    assert resp.by_tool[0].models_measured == 0
    assert resp.by_tool[0].models_unmeasured == 1


# ──────────────────────────────────────────────────────────────────────────────
# Site 7 — model_pricing: a priced leg with no count is a FLOOR, declared by the caller
# ──────────────────────────────────────────────────────────────────────────────

def test_an_unmeasured_priced_leg_is_reported_as_a_floor():
    """UNMEASURED HALF. The cost is still returned, and named as understating."""
    model = "anthropic.claude-sonnet-4-5-20250929-v1:0"
    # Input measured, output absent, output IS priced for this model.
    assert price_tokens(model, 1000, None) == pytest.approx(0.003)
    assert unmeasured_priced_legs(model, 1000, None) == ["output"]
    assert unmeasured_priced_legs(model, None, 1000) == ["input"]


def test_a_measured_zero_is_not_a_floor():
    """MEASURED-ZERO HALF. $0.00 from measured zeros is exact, not an understatement."""
    model = "anthropic.claude-sonnet-4-5-20250929-v1:0"
    assert price_tokens(model, 0, 0) == 0.0
    assert unmeasured_priced_legs(model, 0, 0) == []


def test_an_unpriced_leg_is_not_a_floor():
    """An embedding model has no output RATE, so an absent output count costs nothing.

    This is the case the old docstring wrongly claimed the `or 0` was there for. It is
    handled by the `rate.output is not None` guard, so it must not be reported as a
    floor - inflating alarm is as dishonest as suppressing it.
    """
    assert unmeasured_priced_legs("amazon.titan-embed-text-v2:0", 1000, None) == []
    # No rate at all is a different disclosure bucket, already handled by the caller.
    assert unmeasured_priced_legs("openai.gpt-5.5", None, None) == []


def test_the_cost_total_declares_itself_a_floor_when_a_priced_leg_was_unmeasured(
    monkeypatch,
):
    """THE CALLER is what makes the floor visible, machine-readably and in prose."""
    model = "anthropic.claude-sonnet-4-5-20250929-v1:0"
    tokens = _tokens({("alice", model): _Tokens(calls=2, input=1000, output=None)})
    svc = _cost_service(monkeypatch, tokens, [_event("alice", model, "claude-cli")])

    resp = svc._calculate_cost_attribution(days=7)

    assert resp.total_estimated_cost_usd > 0, "the floor is published, not dropped"
    assert resp.total_cost_is_floor is True
    assert resp.models_partially_priced == 1
    assert "FLOOR" in (resp.note or "")


# ──────────────────────────────────────────────────────────────────────────────
# Site 2 — Macie bucket coverage: `buckets_analyzed`
# ──────────────────────────────────────────────────────────────────────────────

def test_an_unreported_verdict_state_makes_the_analyzed_count_unknown():
    """UNMEASURED HALF. Neither verdict state reported means None, never 0.

    "0 buckets analyzed" reads as a measured finding about the estate. On a PII posture
    surface that understates a live risk.
    """
    coverage = BucketCoverage(buckets_total=51, not_classified=2)
    assert GovernDataSensitivityService._verdict_count(coverage) is None
    assert GovernDataSensitivityService._verdict_states_measured(coverage) == 0


def test_a_measured_zero_of_analyzed_buckets_survives_as_zero():
    """MEASURED-ZERO HALF. Macie reported both states and both were 0.

    Every bucket is not-classified or errored: a real, actionable finding that must not
    be flattened into the unmeasured case above.
    """
    coverage = BucketCoverage(
        buckets_total=51, sensitive=0, not_sensitive=0, not_classified=51
    )
    assert GovernDataSensitivityService._verdict_count(coverage) == 0
    assert GovernDataSensitivityService._verdict_states_measured(coverage) == 2


def test_one_reported_verdict_state_makes_the_analyzed_count_a_floor():
    """A partial sum is published, and `verdict_states_measured` says it is a floor."""
    coverage = BucketCoverage(buckets_total=51, sensitive=3)
    assert GovernDataSensitivityService._verdict_count(coverage) == 3
    assert GovernDataSensitivityService._verdict_states_measured(coverage) == 1


def test_the_coverage_sentence_names_an_unreported_verdict_state():
    """Silence about an omission reads as a complete picture, so it is named."""
    partial = GovernDataSensitivityService._coverage_sentence(
        BucketCoverage(buckets_total=51, sensitive=3)
    )
    assert "FLOOR" in partial
    assert "analyzed-none-found" in partial

    neither = GovernDataSensitivityService._coverage_sentence(
        BucketCoverage(buckets_total=51)
    )
    assert "UNKNOWN" in neither
    assert "it is not zero" in neither

    # And a fully measured read says nothing about floors or unknowns.
    full = GovernDataSensitivityService._coverage_sentence(
        BucketCoverage(buckets_total=51, sensitive=0, not_sensitive=51)
    )
    assert "FLOOR" not in full
    assert "UNKNOWN" not in full


# ──────────────────────────────────────────────────────────────────────────────
# Site 3 — invocation safety: Logs Insights omits the token column entirely
# ──────────────────────────────────────────────────────────────────────────────

def _safety_service(monkeypatch, agg_row: dict):
    """A service whose four Logs Insights queries are answered from a dict.

    `_run_query` is the single seam every query goes through, so the parse path under
    test runs exactly as it does in production.
    """
    import services.govern_invocation_safety_service as mod

    svc = mod.GovernInvocationSafetyService(region="us-east-1")
    # Third element is `content_bodies_logged`. True here because these tests are about
    # the TOKEN columns, which are top-level fields: holding content delivery on keeps
    # the stopReason-derived legs measured so they cannot confound the token assertions.
    monkeypatch.setattr(svc, "_log_group", lambda: ("/aws/bedrock/invocations", True, True))

    def _run_query(log_group, start, end, query):
        if query.startswith("stats count(*) as calls"):
            return [agg_row] if agg_row is not None else []
        if "as n by sr" in query:
            return [{"sr": "end_turn", "n": "7"}]
        return []

    monkeypatch.setattr(svc, "_run_query", _run_query)
    monkeypatch.setattr(svc, "_row", lambda r: r)
    return svc


def _empty_window_service(monkeypatch):
    """A service whose every Logs Insights leg SUCCEEDS and returns no rows.

    Distinct from `_safety_service(…, None)`: that helper still answers the stop-reason
    query with a row, and `total_calls` is derived from that leg -- so it cannot express
    "the window was genuinely empty".
    """
    import services.govern_invocation_safety_service as mod

    svc = mod.GovernInvocationSafetyService(region="us-east-1")
    monkeypatch.setattr(svc, "_log_group", lambda: ("/aws/bedrock/invocations", True, True))
    monkeypatch.setattr(svc, "_run_query", lambda *_a, **_k: [])
    monkeypatch.setattr(svc, "_row", lambda r: r)
    return svc


def test_a_successful_query_with_no_invocations_is_live(monkeypatch):
    """`live` IS A STATEMENT ABOUT THE READ, NOT ABOUT THE ROW COUNT.

    THE DEFECT, fixed 2026-11-20: this service published `live=total_calls > 0`, so a
    Logs Insights query that SUCCEEDED and found no invocations was reported as a failed
    read. That is the row-count liveness proxy this codebase has had to strip out of a
    dozen frontend surfaces, sitting in the one place no frontend could repair it --
    `logging_enabled` is True and the region reads `reachable` on BOTH this arm and the
    genuine failure arm, so a consumer cannot tell them apart from the payload.

    This file already covered invocation safety, but only for an omitted TOKEN column, so
    the gate was narrower than its name and this property was pinned by nothing.
    `get_invocation_records` eighty lines below the defect had always had it right and said
    so in its own comment -- two arms of one service disagreeing.
    """
    # EVERY leg must come back empty, not just the aggregate one. The shared
    # `_safety_service` helper always answers the stop-reason query with `n: 7`, and
    # `total_calls` is derived from THAT leg -- so using the helper here produced
    # `total_calls == 7` and the fixture never crossed the branch under test. Caught by
    # asserting the fixture's own precondition, which is the only reason it was visible.
    resp = _empty_window_service(monkeypatch)._fetch_telemetry(days=7)

    assert resp.total_calls == 0, "the fixture must reproduce an EMPTY window"
    assert resp.live is True, (
        "a query that returned is a measured zero, not a failed read -- `live` describes "
        "the read"
    )
    assert resp.logging_enabled is True
    # And the emptiness has to be DISCLOSED, or a measured zero is indistinguishable from
    # an unexamined one by any other means. Asserted against the note the service ALREADY
    # builds -- which names the two causes an operator can act on -- rather than against a
    # generic "measured zero" phrase. Writing that phrase in as a fallback was my first
    # attempt, and this assertion is what proved the branch unreachable and the extra
    # sentence redundant.
    note = (resp.note or "").lower()
    assert "no invocation log records were captured" in note
    assert "logging is enabled" in note


def test_no_invocations_and_a_failed_read_are_DIFFERENT_payloads(monkeypatch):
    """The two arms must be distinguishable, which is the whole point of the fix above.

    Asserted as a PAIR rather than as two independent facts: the defect was precisely that
    these two states produced the same `live` value, so testing either alone would have
    passed before the fix.
    """
    import services.govern_invocation_safety_service as mod

    empty = _empty_window_service(monkeypatch)._fetch_telemetry(days=7)

    svc = mod.GovernInvocationSafetyService(region="us-east-1")
    monkeypatch.setattr(svc, "_log_group", lambda: ("/aws/bedrock/invocations", True, True))

    def _boom(*_a, **_k):
        raise ValueError("Logs Insights refused the query")

    monkeypatch.setattr(svc, "_run_query", _boom)
    monkeypatch.setattr(svc, "_row", lambda r: r)
    failed = svc._fetch_telemetry(days=7)

    assert empty.live is True
    assert failed.live is False
    assert empty.live != failed.live, (
        "a successful empty window and a failed read must not publish the same liveness"
    )
    # BOTH carry total_calls == 0, which is exactly why `live` cannot be derived from it.
    assert empty.total_calls == 0 and failed.total_calls == 0
    # The failed arm must SAY which legs failed. A consumer told only "something failed"
    # cannot tell which figure to distrust.
    assert "did not complete" in (failed.note or "")
    assert "FLOOR" in (failed.note or "")


def test_an_omitted_token_column_is_unmeasured_not_zero(monkeypatch):
    """UNMEASURED HALF. An embedding-only group has no outTok column at all.

    Logs Insights drops the `sum()` field from the result row when no record in the
    window carried it, so `d.get("outTok", 0)` is the DEFAULT firing, not a measurement.
    """
    svc = _safety_service(monkeypatch, {"calls": "7", "inTok": "4096"})
    resp = svc._fetch_telemetry(days=7)

    assert resp.input_tokens == 4096
    assert resp.output_tokens is None, "an omitted column is not 0 tokens"
    assert "UNMEASURED, not zero" in (resp.note or "")
    assert "output" in (resp.note or "")


def test_a_measured_zero_token_sum_survives_as_zero(monkeypatch):
    """MEASURED-ZERO HALF. Logs Insights returns the string "0" for a real zero.

    A window of guardrail-blocked calls genuinely consumes no tokens. `or 0` made that
    identical to the omitted-column case above.
    """
    svc = _safety_service(monkeypatch, {"calls": "7", "inTok": "0", "outTok": "0"})
    resp = svc._fetch_telemetry(days=7)

    assert resp.input_tokens == 0
    assert resp.output_tokens == 0
    assert "UNMEASURED" not in (resp.note or "")


def test_both_token_columns_omitted_are_both_unmeasured(monkeypatch):
    svc = _safety_service(monkeypatch, {"calls": "7"})
    resp = svc._fetch_telemetry(days=7)

    assert resp.input_tokens is None
    assert resp.output_tokens is None
    assert "input or output" in (resp.note or "")


def test_the_region_merge_neither_fabricates_nor_drops_a_token_sum():
    """A merged total must not borrow a region's silence as a zero.

    One region measured 100 input tokens, the other reported no token column. Summing
    `d.get("input_tokens", 0)` would have published 100 as a TOTAL; it is a FLOOR, and
    `tokens_measured_regions` is what says so.
    """
    from api.routes.govern_invocation_safety import _merge

    measured = InvocationSafetyResponse(
        total_calls=5, input_tokens=100, output_tokens=0,
        live=True, source="bedrock-invocation-logs", logging_enabled=True,
    )
    unmeasured = InvocationSafetyResponse(
        total_calls=3, input_tokens=None, output_tokens=None,
        live=True, source="bedrock-invocation-logs", logging_enabled=True,
    )
    merged = _merge([("us-east-1", measured), ("us-west-2", unmeasured)], days=7)

    assert merged.input_tokens == 100
    # MEASURED-ZERO HALF of the merge: the one region that measured 0 output tokens
    # keeps its 0, rather than the pair collapsing to None or being dropped.
    assert merged.output_tokens == 0
    assert merged.tokens_measured_regions == 1
    assert "FLOOR" in (merged.note or "")

    # And when NO region reported a token column, the total is None, not 0.
    none_merged = _merge([("us-east-1", unmeasured)], days=7)
    assert none_merged.input_tokens is None
    assert none_merged.output_tokens is None
    assert none_merged.tokens_measured_regions == 0
    assert "UNMEASURED" in (none_merged.note or "")


# ──────────────────────────────────────────────────────────────────────────────
# Site 5 — RAI posture: "nothing was excluded" at the moment nothing was read
# ──────────────────────────────────────────────────────────────────────────────

def _ar(**kw) -> AutomatedReasoningCoverageResponse:
    base = dict(
        region="us-east-1", verdict="v", outcome="partial", confidence=0.5,
        evidence="e", live=True, source="bedrock", attachment_live=True,
    )
    base.update(kw)
    return AutomatedReasoningCoverageResponse(**base)


def test_a_failed_attachment_walk_does_not_claim_nothing_was_excluded():
    """UNMEASURED HALF. The most directly self-refuting of the twelve.

    `attachment_live=False` sets every attachment bucket to None by contract, so
    `(ar.guardrails_unmeasured or 0)` published "0 excluded" from a walk that read
    nothing. The honest count is the population we KNOW we failed to read: every
    guardrail ListGuardrails returned.
    """
    signal = GovernRaiPostureService._automated_reasoning_signal(
        _ar(attachment_live=False, guardrails_total=9), err=None
    )
    assert signal.measured is False
    assert signal.unmeasured_count == 9, "all 9 listed guardrails were excluded"

    # And when even the listing failed, the exclusion count is UNKNOWN, never 0.
    blind = GovernRaiPostureService._automated_reasoning_signal(None, err="denied")
    assert blind.unmeasured_count is None


def test_a_measured_zero_exclusion_count_survives_as_zero():
    """MEASURED-ZERO HALF. Every guardrail was read, so 0 were excluded.

    That is a real claim about completeness and must stay distinguishable from the
    unknown above - it is the difference between "we read all 9" and "we read none".
    """
    signal = GovernRaiPostureService._automated_reasoning_signal(
        _ar(
            guardrails_total=9, guardrails_measured=9, guardrails_protected=0,
            guardrails_unprotected=9, guardrails_unmeasured=0, policies_total=1,
        ),
        err=None,
    )
    assert signal.measured is True
    assert signal.numerator == 0, "a measured 0 of 9 protected is a FINDING"
    assert signal.denominator == 9
    assert signal.unmeasured_count == 0


def test_an_unread_protected_count_does_not_become_a_failing_control():
    """The opposite error: `ar.guardrails_protected or 0` invented "0 of 9 protected".

    The denominator answered and the numerator did not, so the signal is UNMEASURED -
    not a measured gap. A fall-through arm may not land on an alarming verdict either.
    """
    signal = GovernRaiPostureService._automated_reasoning_signal(
        _ar(guardrails_total=9, guardrails_measured=9, guardrails_protected=None),
        err=None,
    )
    assert signal.measured is False
    assert signal.numerator is None
    assert "unknown rather than zero" in signal.detail
    assert signal.unmeasured_count == 9


def test_the_control_view_does_not_re_zero_an_unknown_exclusion_count():
    """`unmeasured_count=s.unmeasured_count or 0` was a second coercion downstream."""
    view = RaiSignalView(
        id="guardrail-automated-reasoning", label="x", api="y", grading=True,
        measured=False, numerator=None, denominator=None, share_pct=None,
        unmeasured_count=None, detail="d", unmeasured_reason="r",
    )
    assert view.unmeasured_count is None
    measured_zero = view._replace(unmeasured_count=0)
    assert measured_zero.unmeasured_count == 0


# ──────────────────────────────────────────────────────────────────────────────
# Site 6 — Continuum: a MIXED read must not assert non-adoption
# ──────────────────────────────────────────────────────────────────────────────

def _activity(key: str, total, live: bool) -> ValidationActivity:
    return ValidationActivity(
        activity=key, api=f"securityagent:List{key}", total=total, live=live
    )


def test_a_half_read_adoption_state_does_not_assert_that_nothing_exists():
    """UNMEASURED HALF. One read answered 0, the other failed.

    `(applications_total or 0) == 0 and (spaces_total or 0) == 0` screened only the
    both-None case, so this fell into the arm that asserts "No Security Agent
    application and no agent space exist" - about a half nobody read. That arm feeds
    VERDICT_NOT_ADOPTED, which is a FAIL.
    """
    sentence = GovernContinuumService._evidence(
        applications_total=None,
        spaces_total=0,
        activities=[_activity("pentests", 0, True)],
        measured=0, validated=0, never=0, unmeasured=0,
    )
    assert "No Security Agent application and no agent space exist" not in sentence
    assert "could not be read" in sentence
    assert "UNKNOWN rather than empty" in sentence


def test_a_measured_double_zero_still_asserts_non_adoption():
    """MEASURED-ZERO HALF, and it is the POINT of this surface.

    Both reads answered 0. Provable non-adoption is a FINDING, not an unknown, and the
    fix must not have softened it into a partial.
    """
    sentence = GovernContinuumService._evidence(
        applications_total=0,
        spaces_total=0,
        activities=[_activity("pentests", 0, True)],
        measured=0, validated=0, never=0, unmeasured=0,
    )
    assert "No Security Agent application and no agent space exist" in sentence


def test_the_live_accounts_measured_zeros_still_read_as_never_validated():
    """The reference account: 1 application, 1 agent space, 0 of all three artifacts.

    "Enabled but never validated" is a real failing control and the whole reason this
    surface exists. A measured zero here must survive as a measured zero.
    """
    sentence = GovernContinuumService._evidence(
        applications_total=1,
        spaces_total=1,
        activities=[
            _activity("pentests", 0, True),
            _activity("threat_models", 0, True),
            _activity("code_reviews", 0, True),
        ],
        measured=1, validated=0, never=1, unmeasured=0,
    )
    assert "1 Security Agent application and 1 agent space exist" in sentence
    assert "have EVER been run - a measured zero" in sentence
    assert "could not be read" not in sentence


def test_an_unreadable_artifact_list_is_not_a_measured_zero():
    """A refused ListPentests must not join the "measured zero" roll-up."""
    sentence = GovernContinuumService._evidence(
        applications_total=1,
        spaces_total=1,
        activities=[
            _activity("pentests", 0, True),
            _activity("threat_models", None, False),
            _activity("code_reviews", None, False),
        ],
        measured=1, validated=0, never=1, unmeasured=0,
    )
    assert "1 of 3 artifact types were measured" in sentence
    assert "not the whole validation picture" in sentence
