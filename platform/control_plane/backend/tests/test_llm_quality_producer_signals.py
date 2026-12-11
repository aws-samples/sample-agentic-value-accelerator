"""The producer must not crash on an unmeasured input, nor contradict itself.

THREE DEFECTS THIS PINS, all measured on 2026-11-16 and all in the same function:

1. **A crash was discarding a measurable metric.** The invocation-safety branch read
   `if inv.live and inv.completion_calls > 0:`. `completion_calls` is `Optional[int]` and
   is None on this account -- its own field docstring says "None means UNMEASURED, which is
   what a log group with content delivery off produces". `None > 0` raised `TypeError`, a
   bare `except` swallowed it, and every five-minute cycle logged
   `skipped: refusal_rate + tokens_per_response (error)`.

   The cost was not the crash. `tokens_per_response` needs only `output_tokens` and
   `total_calls`, **both measured** (2,417,630 and 13,046), and it was being thrown away
   because it sat inside a guard about a different field. 2/2 became 3/3.

2. **`Builtin.Refusal` was emitted by every eval job and mapped by nothing**, while
   `refusal_rate` reported itself unmeasured. 44 completed jobs each carry it with a real
   `mean_score` over 150 scored records. 3/3 became 4/4.

3. **The same dimension appeared in the published list AND the skipped list.** Once (2)
   landed, the invocation branch still reported its own shortfall for a dimension signal 1
   had already measured -- so a consumer reading `skipped` would call a published metric
   unmeasured.

`(error)` IS NOT A REASON, which is the thread through all three. It conflated a crash in
our code with an honest unmeasured input, so no surface could say WHY a dimension was
blank.
"""

from __future__ import annotations

import sys
from pathlib import Path
from typing import Any, Dict, List, Optional

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "src"))

from core import llm_quality_producer as prod  # noqa: E402
from models.govern_llm_quality import LlmQualityDimension as D  # noqa: E402


class Telemetry:
    """An invocation-safety response. Defaults are THIS ACCOUNT's measured shape:
    counts and tokens present, completion-derived fields None."""

    def __init__(self, **kw):
        self.live = kw.get("live", True)
        self.total_calls = kw.get("total_calls", 13046)
        self.output_tokens = kw.get("output_tokens", 2417630)
        self.completion_calls = kw.get("completion_calls", None)
        self.intervention_rate_pct = kw.get("intervention_rate_pct", None)


def _derive(telemetry: Telemetry, eval_metrics: Optional[List[Any]] = None):
    """Drive the REAL `_derive_and_publish` and return (derived, skipped, sources).

    MY FIRST VERSION REIMPLEMENTED THE BRANCH LOGIC HERE, and that is the one mistake this
    repo records as fatal to a gate: "one agent asserted against a local COPY of the loop
    under test, so it could not fail whatever the source did". A mutation to
    `llm_quality_producer.py` would have left every test below green.

    So this stubs the three SERVICES the function lazily imports and captures the real
    `PutMetricData` call. The branch logic under test is the shipped one.
    """
    import services.govern_evals_service as evsvc
    import services.govern_guardrails_service as grsvc
    import services.govern_invocation_safety_service as invsvc
    import core.aws_clients as ac

    captured: Dict[str, float] = {}
    log: List[str] = []

    class _Metric:
        def __init__(self, metric, mean_score, count):
            self.metric, self.mean_score, self.count = metric, mean_score, count

    class _Scores:
        live = True
        source = "bedrock-eval-s3"
        def __init__(self, metrics): self.metrics = metrics

    class _Job:
        def __init__(self, n): self.name, self.status = n, "COMPLETED"

    class _Jobs:
        live = True
        def __init__(self, jobs): self.jobs = jobs

    class FakeEvals:
        def __init__(self, *a, **k): pass
        def get_jobs(self, **k): return _Jobs([_Job("j1")] if eval_metrics else [])
        def get_job_scores_by_name(self, name):
            return _Scores([_Metric(*m) for m in (eval_metrics or [])])

    class FakeGuardrails:
        def __init__(self, *a, **k): pass
        def get_telemetry(self, **k):
            # Deliberately NOT live: this gate is about signals 1 and 3, and a live
            # guardrail signal would add dimensions that obscure which branch produced what.
            return type("G", (), {"live": False, "total_invocations": 0})()

    class FakeInv:
        def __init__(self, *a, **k): pass
        def get_telemetry(self, **k): return telemetry

    real_client = ac.client

    def fake_client(svc, region=None, *a, **k):
        if svc != "cloudwatch":
            return real_client(svc, region, *a, **k)
        class W:
            @staticmethod
            def put_metric_data(**kw):
                for d in kw.get("MetricData", []):
                    captured[d["MetricName"]] = d["Value"]
        return W()

    import logging
    class _Cap(logging.Handler):
        def emit(self, rec): log.append(rec.getMessage())
    handler = _Cap()
    lg = logging.getLogger("core.llm_quality_producer")
    lg.addHandler(handler); lg.setLevel(logging.INFO)

    olds = (evsvc.GovernEvalsService, grsvc.GovernGuardrailsService,
            invsvc.GovernInvocationSafetyService, ac.client)
    try:
        evsvc.GovernEvalsService = FakeEvals
        grsvc.GovernGuardrailsService = FakeGuardrails
        invsvc.GovernInvocationSafetyService = FakeInv
        ac.client = fake_client
        prod._derive_and_publish("us-east-1")
    finally:
        (evsvc.GovernEvalsService, grsvc.GovernGuardrailsService,
         invsvc.GovernInvocationSafetyService, ac.client) = olds
        lg.removeHandler(handler)

    import re as _re
    line = " | ".join(log)
    derived = {D(k): v for k, v in captured.items() if k in {d.value for d in D}}
    # Per-dimension attribution, parsed out of the producer's own `dim=value [source]`
    # format. Returning the whole log line instead made a `"invocation" not in source`
    # assertion fail on a DIFFERENT dimension's text -- the sharpest reminder that a
    # substring check needs the right haystack, not just the right needle.
    sources = {}
    for name, src in _re.findall(r"([a-z0-9_]+)=[-\d.]+ \[([^\]]+)\]", line):
        if name in {d.value for d in D}:
            sources[D(name)] = src
    skipped = (
        [s.strip() for s in line.split("skipped:")[-1].split(";")]
        if "skipped:" in line else []
    )
    return derived, skipped, sources


# ───────────────── 1. the crash, and the metric it was discarding ─────────────────


def test_a_None_completion_count_does_NOT_raise():
    """The exact shape that crashed: `None > 0`.

    Asserting "does not raise" is weak on its own, so the next test asserts what it
    PRODUCES -- a branch that swallowed the error would also not raise.
    """
    derived, _, _ = _derive(Telemetry())  # completion_calls=None by default
    assert isinstance(derived, dict)


def test_tokens_per_response_is_DERIVED_even_though_completion_calls_is_None():
    """THE METRIC THAT WAS BEING THROWN AWAY.

    It needs `output_tokens` and `total_calls` only. Coupling it to `completion_calls`
    meant an unmeasurable dimension suppressed a measurable one.
    """
    derived, skipped, sources = _derive(Telemetry())
    assert D.TOKENS_PER_RESPONSE in derived
    assert derived[D.TOKENS_PER_RESPONSE] == pytest.approx(2417630 / 13046, abs=0.01)
    assert sources[D.TOKENS_PER_RESPONSE] == "invocation-safety-output-tokens"
    # And the refusal rate is still honestly absent, with a reason that is not "(error)".
    assert D.REFUSAL_RATE not in derived
    joined = " ".join(skipped)
    assert "UNMEASURED" in joined and "response bodies" in joined
    assert "(error)" not in joined


def test_an_unmeasured_refusal_rate_is_NOT_coerced_to_zero():
    """`completion_calls or 0` would make "could not measure" and "zero" the same value."""
    derived, _, _ = _derive(Telemetry())
    assert derived.get(D.REFUSAL_RATE) is None, "absent, not 0.0"


def test_a_MEASURED_zero_is_distinguished_from_unmeasured():
    """0 completion calls is a measurement; None is not. Different skip reasons."""
    derived, skipped, _ = _derive(
        Telemetry(completion_calls=0, intervention_rate_pct=0.0)
    )
    assert D.REFUSAL_RATE not in derived
    assert any("measured" in s and "0 completion calls" in s for s in skipped)


def test_a_real_intervention_rate_is_published_when_bodies_ARE_delivered():
    """The arm that works on an account with text delivery on -- so the guard above is a
    real condition rather than dead code."""
    derived, _, sources = _derive(
        Telemetry(completion_calls=900, intervention_rate_pct=2.5)
    )
    assert derived[D.REFUSAL_RATE] == pytest.approx(2.5)
    assert sources[D.REFUSAL_RATE] == "invocation-safety-guardrail_intervened"


# ───────────────── 2. Builtin.Refusal maps to refusal_rate ─────────────────


def test_Builtin_Refusal_maps_to_refusal_rate():
    """Emitted by all 44 completed jobs and mapped by nothing until 2026-11-16."""
    assert prod._eval_dim_value("Builtin.Refusal") == "refusal_rate"
    # The normaliser drops the prefix/case/punctuation, so these must all map too.
    for name in ("refusal", "Refusal", "Builtin.Refusal_Rate", "refusal-rate"):
        assert prod._eval_dim_value(name) == "refusal_rate", name


def test_the_other_builtin_metrics_still_map_as_before():
    """A new arm must not shadow the existing ones."""
    assert prod._eval_dim_value("Builtin.Faithfulness") == "groundedness"
    assert prod._eval_dim_value("Builtin.Coherence") == "coherence"
    assert prod._eval_dim_value("Builtin.Relevance") == "relevance"
    assert prod._eval_dim_value("Builtin.CitationPrecision") == "citation_accuracy"


def test_UNRELATED_metrics_stay_unmapped_so_no_dimension_is_fabricated():
    """`Builtin.Correctness` and `Builtin.Harmfulness` are emitted and deliberately NOT
    mapped: correctness is not one of these dimensions, and `harmful_rate` has a better
    source (guardrail telemetry on production traffic, not an eval dataset)."""
    for name in ("Builtin.Correctness", "Builtin.Completeness", "accuracy", "toxicity"):
        assert prod._eval_dim_value(name) is None, name
    # Harmfulness is the one worth stating explicitly, because mapping it would look right.
    assert prod._eval_dim_value("Builtin.Harmfulness") is None


def test_an_eval_refusal_score_is_scaled_and_attributed_to_the_EVAL_dataset():
    """0.0067 is a fraction; the dimension is a percent. And the SOURCE must say which
    population it measured -- an eval dataset is not production traffic."""
    derived, skipped, sources = _derive(
        Telemetry(), eval_metrics=[("Builtin.Refusal", 0.0067, 150)]
    )
    assert derived[D.REFUSAL_RATE] == pytest.approx(0.67, abs=0.01)
    assert "bedrock-eval-jobs" in sources[D.REFUSAL_RATE]
    assert "invocation" not in sources[D.REFUSAL_RATE], (
        "an eval-dataset refusal rate must not be attributed to production traffic"
    )


# ───────────────── 3. no dimension is both published and skipped ─────────────────


def test_a_dimension_is_NEVER_in_both_the_derived_and_the_skipped_set():
    """The contradiction the refusal mapping exposed.

    Once signal 1 measures `refusal_rate`, the invocation branch must stay quiet about it.
    A consumer reading `skipped` would otherwise call a published metric unmeasured.
    """
    derived, skipped, _ = _derive(
        Telemetry(), eval_metrics=[("Builtin.Refusal", 0.0067, 150)]
    )
    assert D.REFUSAL_RATE in derived
    assert not [s for s in skipped if "refusal_rate" in s], skipped
    # tokens_per_response is still derived from the other branch, so the test is not
    # passing merely because `skipped` is empty.
    assert D.TOKENS_PER_RESPONSE in derived


def test_the_reason_still_appears_when_NOTHING_measured_the_dimension():
    """The suppression must be conditional, not a deletion of the reason."""
    _, skipped, _ = _derive(Telemetry(), eval_metrics=[])
    assert any("refusal_rate" in s for s in skipped)


def test_a_dead_invocation_read_reports_both_dimensions_once():
    """`live: false` is a third state: neither measured nor individually diagnosable."""
    derived, skipped, _ = _derive(Telemetry(live=False))
    assert D.TOKENS_PER_RESPONSE not in derived
    assert len([s for s in skipped if "tokens_per_response" in s]) == 1
