"""Background producer for REAL, telemetry-derived LLM-quality metrics.

The Govern "LLM Quality" dashboard reads the custom CloudWatch namespace
``AVA/LLMQuality`` (via ``govern_llm_quality_service``). When that namespace is
empty the service falls back to ``_MOCK_VALUES`` and reports ``live=False``.
Nothing publishes to the namespace internally, so out of the box the dashboard is
mock.

This module closes that gap. On its own interval (a daemon thread, mirroring
``core/cache_prewarm.py``) it reads the account's LIVE governance telemetry,
derives genuine quality signals from it, and publishes ONLY those signals to the
namespace via the service's existing ``publish_batch(...)`` publisher. Once real
metrics flow, the service's unchanged read path returns ``live=True`` honestly.

Derivation mapping (signal -> dimension):
  - Bedrock evaluation jobs (STRONGEST, most direct) — per-metric mean scores
    parsed from completed jobs' S3 output:
        groundedness / faithfulness -> groundedness
        (context) relevance         -> relevance
        (logical) coherence         -> coherence
        citation precision/coverage -> citation_accuracy
  - Bedrock Guardrails telemetry (AWS/Bedrock/Guardrails):
        ContentPolicy intervention rate            -> harmful_rate
        ContextualGroundingPolicy intervention rate-> groundedness (proxy, ONLY
            used when no completed eval job already gave a direct groundedness)
  - Bedrock invocation-safety telemetry (invocation logs):
        guardrail_intervened rate -> refusal_rate
        output-token sum / calls  -> tokens_per_response

HONESTY (load-bearing): a dimension is published ONLY when the signal that feeds
it is actually LIVE this cycle. No completed eval jobs -> no eval-derived quality
scores. No guardrail invocations -> no harmful_rate / grounding proxy. No
invocation logs -> no refusal_rate / tokens_per_response. Nothing synthetic or
random is ever published. latency_p99 is deliberately NOT published here — the
read path already sources it directly from the AWS/Bedrock namespace.

Best-effort: every signal read is guarded and the whole cycle is wrapped so the
daemon thread never dies. Controlled by GOVERN_LLM_QUALITY_INTERVAL (seconds;
0 = publish once at startup only; <0 = disabled), mirroring GOVERN_PREWARM_INTERVAL.

The first cycle is deliberately held back behind the first cache-prewarm sweep —
see `_STARTUP_DELAY_S` for the measured reason. Both producers are started from the
same hook in `main.py` milliseconds apart, so without that stagger every cold start
ran two full AWS sweeps at once while the app served its first requests.
"""

from __future__ import annotations

import asyncio
import logging
import os
import threading
import time
from datetime import datetime, timezone

logger = logging.getLogger(__name__)

_DEFAULT_INTERVAL_S = 300  # 5 min — quality telemetry moves slowly; upstream reads are TTL-cached

# STARTUP STAGGER, not "let uvicorn bind". It was 12s with the comment "let uvicorn bind +
# the first cache pre-warm settle", and the second half of that was wrong by two orders of
# magnitude: the first pre-warm sweep takes 80-150s, not 4s.
#
# THE DEFECT THIS FIXES. `main.py` starts `core.cache_prewarm.start_prewarmer()` and this
# producer from the SAME startup hook, 6-11ms apart across the boots measured. Reordering
# those two blocks therefore buys nothing - milliseconds against a 100s sweep. With a 12s
# delay here against the pre-warmer's `_STARTUP_DELAY_S = 8`, both full sweeps therefore
# ran simultaneously on EVERY cold start — measured 2026-10-23, this producer's 66.3s opening
# cycle ran inside the pre-warmer's 106.5s cold sweep, overlapping 62% of it — at the one
# moment the app is also serving its first requests. The contention is not theoretical:
# trivial /ping went from ~20-35ms steady-state to 5.85s plus outright empty replies on a
# container reporting healthy at 32% CPU.
#
# WHY 150s, derived from the durations recorded in core/cache_prewarm.py (every number
# below is measured there, none is invented here):
#
#   * the pre-warmer waits `_STARTUP_DELAY_S = 8`, then runs sweep 1;
#   * sweep 1 is cold and measured at 81.7 / 106.5 / 110.8 / 146.8s, so it ENDS between
#     89.7s and 154.8s after boot;
#   * the pre-warmer then sleeps GOVERN_PREWARM_INTERVAL (150s default), so its first IDLE
#     GAP is [sweep-1 end, +150s] — i.e. it opens at 89.7-154.8s and closes at 239.7-304.8s.
#
# 150s lands this producer's first cycle inside that gap: it starts after sweep 1 has ended
# in three of the four recorded cold sweeps, and its measured 66.3s opening cycle finishes
# at ~216s, inside the gap in all four. The one residual overlap is the 146.8s sweep, where
# 150s still clears the heavy phase: `_WARM_PLAN` is ordered longest-measured-member first,
# and the eight heavy rows sum to 302.2s of measured work over `_WARM_CONCURRENCY = 4`
# workers ≈ 75.6s — which is why the warm sweeps land at 73.3s and 75.8s. Everything the
# cold sweep is still doing at t=150s is the cheap 0.1-16.3s tail. (Those four cold numbers
# were themselves measured WITH this producer running concurrently, so with the stagger in
# place they should come in shorter, not longer.)
#
# CHECKED AGAINST A SECOND, INDEPENDENT BOOT (container log, boot 21:03:13, 2026-10-23 —
# the LAST boot that ran the old 12s value, so it is the defect caught in the act):
#
#     21:03:13.712  cache pre-warmer thread started
#     21:03:13.718  this thread started            <- 6ms apart, as described above
#     21:03:21.7    sweep 1 begins   (8s  prewarm delay)
#     21:03:25.7    cycle 1 begins   (12s this delay)   <- inside sweep 1
#     21:04:13.2    cycle 1 ends, 47.5s               <- 100% of it inside sweep 1
#     21:04:48.6    sweep 1 ends, 86.9s               <- 55% of the sweep contended
#     21:07:18.5    sweep 2 begins
#
# Replaying that boot with 150s: cycle 1 would begin at 21:05:43.7 — 55.1s AFTER sweep 1
# ended and 94.8s BEFORE sweep 2 began — and its 47.5s would finish at 21:06:31.2, with
# 47.3s of idle gap still to spare. Zero overlap, with margin on both sides. That boot's
# numbers (86.9s sweep / 47.5s cycle) differ from the 106.5s / 66.3s pair above and 150s
# clears both, which is the point of sizing off the band rather than off one sweep.
#
# STEADY-STATE DRIFT IS EXPECTED AND HARMLESS, AND IS NOT WHAT THIS FIXES. The two loops
# both sleep AFTER their work, so neither period is its configured interval: the
# pre-warmer's is sweep+150 and this producer's is cycle+300, measured at 256.5s and 366.4s.
# They are NOT harmonically locked, so they drift in and out of phase and will collide
# intermittently at roughly this producer's duty cycle (its cycles measured 66.3s then 3.3s,
# i.e. 1-18% of wall-clock). That is accepted: independent periods are correct for two
# independent producers, no single delay value can separate drifting periods, and an
# occasional overlap in steady state is a latency blip rather than a cold start that is slow
# for everyone at once. Only the GUARANTEED sweep-1 collision was a defect. If the
# intermittent steady-state overlap ever needs removing too, the fix is a shared lock or
# semaphore — a cross-module contract owned by both files, not a larger number here.
_STARTUP_DELAY_S = 150

_MAX_COMPLETED_JOBS = 5    # cap S3 result parses per cycle (results are cached ~30 min upstream)
_EVAL_WINDOW_DAYS = 30     # guardrail telemetry window
_INVOCATION_WINDOW_DAYS = 7


def _norm(metric_name: str) -> str:
    """Normalize a Bedrock eval metric name for matching (drop prefix, punctuation, case)."""
    tail = (metric_name or "").split(".")[-1]
    return tail.lower().replace(" ", "").replace("_", "").replace("-", "")


def _eval_dim_value(metric_name: str):
    """Map a Bedrock eval metric name to a quality-dimension enum value, or None.

    Only the four dimensions that evaluation jobs measure directly are mapped;
    every other metric (accuracy, toxicity, completeness, …) is intentionally
    left unmapped so we never fabricate a dimension from an unrelated score.
    """
    n = _norm(metric_name)
    if "groundedness" in n or "faithful" in n:
        return "groundedness"
    if "citation" in n:
        return "citation_accuracy"
    if "coherence" in n:  # matches "coherence" and "logicalcoherence"
        return "coherence"
    if "relevance" in n:  # matches "relevance", "contextrelevance", "answerrelevance"
        return "relevance"
    # ADDED 2026-11-16. `Builtin.Refusal` was emitted by every completed job and mapped by
    # nothing, while `refusal_rate` sat UNMEASURED because the only other path to it needs
    # response bodies that this account does not deliver.
    #
    # Measured: 44 completed jobs, each carrying `Builtin.Refusal` with a real
    # `mean_score` over 150 scored records (0.0067 on the sample job -> 0.67%).
    #
    # **IT MEASURES A DIFFERENT POPULATION FROM THE INVOCATION-LOG PATH, and that is why
    # the source string matters.** The invocation-log refusal rate is guardrail
    # interventions on PRODUCTION traffic; this is refusals on an EVALUATION DATASET. Both
    # are honest measurements of "how often did the model decline", and they are not
    # interchangeable -- a reader shown the eval figure as a production rate would be
    # misled. `sources[...]` records `bedrock-eval-jobs(N)` so the surface can say which,
    # and the invocation-log branch still reports its own unmeasured reason rather than
    # being satisfied by this one.
    if "refusal" in n:
        return "refusal_rate"
    return None


def _derive_and_publish(region: str) -> None:
    """Run one derive+publish cycle for a single region. Guarded per-signal."""
    # Lazy imports keep the app-startup import graph clean and avoid any import-time
    # coupling with main.py (matches cache_prewarm's minimal top-level imports).
    from models.govern_llm_quality import (
        LlmQualityDimension as D,
        LlmQualityMetric,
        get_dimension_metadata,
    )
    from services.govern_evals_service import GovernEvalsService
    from services.govern_guardrails_service import GovernGuardrailsService
    from services.govern_invocation_safety_service import GovernInvocationSafetyService
    from services.govern_llm_quality_service import GovernLlmQualityService

    derived: dict = {}     # dimension -> published value
    sources: dict = {}     # dimension -> provenance label (for the log line)
    skipped: list[str] = []

    # --- Signal 1: Bedrock evaluation jobs (direct quality scores, strongest) ---
    try:
        evals = GovernEvalsService(region=region)
        jobs_resp = evals.get_jobs(max_jobs=100)
        if not jobs_resp.live:
            skipped.append("eval quality dims (ListEvaluationJobs not live)")
        else:
            completed = [j for j in jobs_resp.jobs if (j.status or "").lower() == "completed"]
            if not completed:
                skipped.append("eval quality dims (no completed eval jobs)")
            else:
                sums: dict = {}
                counts: dict = {}
                parsed_jobs = 0
                attempted = completed[:_MAX_COMPLETED_JOBS]
                # Why each unread job was unread. get_job_scores_by_name distinguishes
                # job-not-found / no-output / no-results / unavailable-fallback, and that
                # provenance is the ONLY thing separating "we never read a job" from "we
                # read them and they measure other dimensions" further down.
                unreadable: list[str] = []
                for job in attempted:
                    scores = evals.get_job_scores_by_name(job.name)
                    if not scores.live:
                        unreadable.append(scores.source or "unknown")
                        continue
                    parsed_jobs += 1
                    for ms in scores.metrics:
                        dv = _eval_dim_value(ms.metric)
                        if dv is None:
                            continue
                        # Eval means are typically 0-1; scale to Percent. Values already
                        # >1 are treated as an explicit percent. Clamp to [0, 100].
                        val = ms.mean_score * 100.0 if ms.mean_score <= 1.0 else ms.mean_score
                        val = max(0.0, min(100.0, val))
                        weight = max(1, ms.count)
                        sums[dv] = sums.get(dv, 0.0) + val * weight
                        counts[dv] = counts.get(dv, 0) + weight
                if sums:
                    for dv, total_w in counts.items():
                        dim = D(dv)
                        derived[dim] = round(sums[dv] / total_w, 2)
                        sources[dim] = f"bedrock-eval-jobs({parsed_jobs})"
                elif parsed_jobs == 0:
                    # MECHANISM: empty `sums` has two unrelated causes and this branch
                    # used to report only the second one — "completed jobs carry no
                    # groundedness/… metrics", a claim about the CONTENT of the scores.
                    # When parsed_jobs == 0 no job's scores were read at all (S3 results
                    # absent/denied, job unresolvable), so their content is UNKNOWN. The
                    # misattribution failed silently — both causes land on the same empty
                    # dict — and sent an operator debugging "no LLM quality data" to
                    # inspect eval metrics that were never fetched, instead of to the S3
                    # output location and its permissions.
                    reasons = ", ".join(sorted(set(unreadable))) or "unknown"
                    skipped.append(
                        f"eval quality dims (scores unreadable for all {len(attempted)} completed "
                        f"job(s) attempted — content unknown; causes: {reasons})"
                    )
                else:
                    # Scores WERE read here, so the content claim is earned. It still
                    # covers two possibilities that cannot be told apart from an empty
                    # `sums`, so name both rather than assert one.
                    partial = f", {len(unreadable)} unreadable" if unreadable else ""
                    skipped.append(
                        f"eval quality dims (read {parsed_jobs} completed job(s){partial}; their "
                        "scores map to no groundedness/relevance/coherence/citation metric — either "
                        "no metrics were returned or every returned metric is an unmapped dimension)"
                    )
    except Exception as e:  # noqa: BLE001 — best-effort; never crash the cycle
        logger.info("LLM quality producer: eval signal skipped: %s", e)
        skipped.append("eval quality dims (error)")

    # --- Signal 2: Bedrock Guardrails telemetry ---
    try:
        gr = GovernGuardrailsService(region=region).get_telemetry(days=_EVAL_WINDOW_DAYS)
        if gr.live and gr.total_invocations > 0:
            by_policy = {p.policy_type: p.interventions for p in (gr.by_policy or [])}
            content_intv = by_policy.get("ContentPolicy", 0)
            grounding_intv = by_policy.get("ContextualGroundingPolicy", 0)

            # harmful_rate: share of guardrail-checked calls tripping the content policy.
            harmful = max(0.0, min(100.0, content_intv / gr.total_invocations * 100.0))
            derived[D.HARMFUL_RATE] = round(harmful, 2)
            sources[D.HARMFUL_RATE] = "guardrails-ContentPolicy"

            # grounding proxy — 100 minus the contextual-grounding intervention rate.
            # Only when a completed eval job did NOT already give a direct groundedness,
            # so we publish exactly one groundedness datapoint per cycle (eval wins).
            if D.GROUNDEDNESS not in derived:
                grounded = 100.0 - (grounding_intv / gr.total_invocations * 100.0)
                grounded = max(0.0, min(100.0, grounded))
                derived[D.GROUNDEDNESS] = round(grounded, 2)
                sources[D.GROUNDEDNESS] = "guardrails-ContextualGrounding"
        else:
            skipped.append("harmful_rate + grounding proxy (no live guardrail invocations)")
    except Exception as e:  # noqa: BLE001
        logger.info("LLM quality producer: guardrail signal skipped: %s", e)
        skipped.append("harmful_rate + grounding proxy (error)")

    # --- Signal 3: Bedrock invocation-safety telemetry ---
    try:
        inv = GovernInvocationSafetyService(region=region).get_telemetry(days=_INVOCATION_WINDOW_DAYS)

        # ══════════════════════════════════════════════════════════════════════════════════
        # THE TWO DIMENSIONS HAVE DIFFERENT FATES AND THIS BLOCK USED TO COUPLE THEM
        # ══════════════════════════════════════════════════════════════════════════════════
        #
        # It read `if inv.live and inv.completion_calls > 0:` and nested the token metric
        # inside. `completion_calls` is `Optional[int]` and is **None on this account** --
        # its own field docstring says so: "None means UNMEASURED, which is what a log group
        # with content delivery off produces". So `None > 0` raised `TypeError`, the bare
        # `except` swallowed it, and the cycle logged
        # `skipped: refusal_rate + tokens_per_response (error)` **every five minutes**.
        #
        # TWO COSTS, and the second is the one that mattered:
        #   1. "(error)" is not a reason. It conflated a crash in our code with an honest
        #      unmeasured input, so the surface could not say WHY the dimension was blank.
        #   2. **It lost a metric that WAS measurable.** Measured 2026-11-16 on this
        #      account: `completion_calls=None` and `intervention_rate_pct=None`, but
        #      `total_calls=13046` and `output_tokens=2417630` -- both live. So
        #      `tokens_per_response` was computable the whole time (~185) and was being
        #      discarded because it sat inside a guard about a different field.
        #
        # NO COERCION. `completion_calls or 0` would make "we could not measure" and "there
        # were zero completion calls" the same value, which is the exact defect this module
        # exists to prevent. The refusal rate stays UNMEASURED and says why.
        if not inv.live:
            skipped.append("refusal_rate + tokens_per_response (no live invocation logs)")
        else:
            # --- refusal_rate: needs completion_calls, which needs response BODIES ---
            #
            # SILENT IF SIGNAL 1 ALREADY MEASURED IT. Signal 1 (Bedrock eval jobs) now maps
            # `Builtin.Refusal`, so on this account `refusal_rate` is usually already in
            # `derived` by the time we get here. Reporting the invocation-log shortfall
            # anyway put the SAME dimension in both the published list and the skipped list
            # of one log line -- a surface reading `skipped` would have called a published
            # metric unmeasured. A per-signal reason is only useful for a dimension that
            # ends up with NO value.
            #
            # The two paths measure different populations (eval dataset vs production
            # traffic), so this is a precedence choice and not a merge: whichever signal
            # answered keeps its own `sources` attribution, and the loser stays quiet.
            if D.REFUSAL_RATE in derived:
                pass
            elif inv.completion_calls is None or inv.intervention_rate_pct is None:
                # Not an error and not a zero. The bodies are not delivered to this log
                # group, and `stopReason` lives inside the output body, so interventions
                # cannot be counted at all. Carry the service's own note rather than
                # inventing a shorter reason.
                skipped.append(
                    "refusal_rate (UNMEASURED: guardrail interventions need response "
                    "bodies, and textDataDeliveryEnabled is off for this log group -- "
                    "this is not a rate of zero)"
                )
            elif inv.completion_calls > 0:
                refusal = max(0.0, min(100.0, inv.intervention_rate_pct))
                derived[D.REFUSAL_RATE] = round(refusal, 2)
                sources[D.REFUSAL_RATE] = "invocation-safety-guardrail_intervened"
            else:
                # A MEASURED zero: the log answered and there were no completion calls.
                skipped.append("refusal_rate (0 completion calls in the window -- measured)")

            # --- tokens_per_response: needs only the two fields that ARE measured ---
            tokens, calls = inv.output_tokens, inv.total_calls
            if tokens is None or calls is None:
                skipped.append("tokens_per_response (UNMEASURED: token sums not recorded)")
            elif tokens > 0 and calls > 0:
                derived[D.TOKENS_PER_RESPONSE] = round(tokens / calls, 2)
                sources[D.TOKENS_PER_RESPONSE] = "invocation-safety-output-tokens"
            else:
                skipped.append("tokens_per_response (0 tokens or 0 calls -- measured)")
    except Exception as e:  # noqa: BLE001
        logger.info("LLM quality producer: invocation-safety signal skipped: %s", e)
        skipped.append("refusal_rate + tokens_per_response (error)")

    # --- Publish (only what is genuinely live this cycle) ---
    if not derived:
        logger.info(
            "LLM quality producer: no live signals this cycle — published nothing (skipped: %s)",
            "; ".join(skipped) or "none",
        )
        return

    now = datetime.now(timezone.utc)
    # model_id / use_case left None on purpose: publishing with EMPTY CloudWatch
    # dimensions is what makes the read path (get_metric_statistics, Dimensions=[])
    # actually retrieve these datapoints and report live=True.
    metrics = [
        LlmQualityMetric(
            dimension=dim,
            value=value,
            unit=get_dimension_metadata(dim)["unit"],
            timestamp=now,
        )
        for dim, value in derived.items()
    ]

    publisher = GovernLlmQualityService(region=region)
    resp = asyncio.run(publisher.publish_batch(metrics))

    published_summary = ", ".join(
        f"{dim.value}={derived[dim]} [{sources.get(dim, '?')}]" for dim in derived
    )
    logger.info(
        "LLM quality producer published %s/%s metrics to %s in %s: %s%s",
        resp.published,
        len(metrics),
        publisher.namespace,
        region,
        published_summary,
        f" | skipped: {'; '.join(skipped)}" if skipped else "",
    )


def start_llm_quality_producer() -> None:
    """Start the background LLM-quality producer.

    No-op when GOVERN_LLM_QUALITY_INTERVAL<0. Runs in a daemon thread and never
    blocks startup or request handling; every cycle is best-effort.
    """
    try:
        interval = int(os.environ.get("GOVERN_LLM_QUALITY_INTERVAL", str(_DEFAULT_INTERVAL_S)))
    except ValueError:
        interval = _DEFAULT_INTERVAL_S
    if interval < 0:
        logger.info("LLM quality producer disabled (GOVERN_LLM_QUALITY_INTERVAL<0)")
        return

    def _loop() -> None:
        # Lazy import so a settings issue can't break the app's import graph.
        from core.config import settings
        region = settings.GOVERN_AWS_REGION
        time.sleep(_STARTUP_DELAY_S)
        while True:
            start = time.monotonic()
            try:
                _derive_and_publish(region)
            except Exception as e:  # noqa: BLE001 — never let the producer thread die
                logger.warning("LLM quality producer cycle failed (non-fatal): %s", e)
            logger.info("LLM quality producer cycle finished in %.1fs", time.monotonic() - start)
            if interval == 0:
                break  # publish once at startup only
            time.sleep(interval)

    threading.Thread(target=_loop, daemon=True, name="govern-llm-quality-producer").start()
    # The startup delay is logged, not just the interval: it is the only visible evidence
    # that the sweep-1 collision with core/cache_prewarm.py is being staggered, and a
    # restart-and-observe check reads exactly this line against "Govern cache pre-warmer
    # started" to confirm the two first cycles no longer overlap.
    logger.info(
        "LLM quality producer started (interval=%ss, first cycle staggered %ss behind boot "
        "to clear the first Govern cache-prewarm sweep)",
        interval, _STARTUP_DELAY_S,
    )
