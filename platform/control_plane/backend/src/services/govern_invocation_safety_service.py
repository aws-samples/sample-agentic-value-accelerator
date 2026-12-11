"""Govern Invocation Safety service — live runtime safety telemetry, read-through + cached.

Discovers the Bedrock model-invocation log group (get-model-invocation-logging-
configuration) and runs CloudWatch Logs Insights aggregation queries over it:
  - total calls + stop-reason distribution (guardrail_intervened is the key signal)
  - per-model call + intervention counts
  - input/output token sums
  - a daily calls/interventions trend

Follows the govern_cost / govern_guardrails convention: lazy boto3 clients, honest
live/source/note flags, graceful live=False fallback that never raises, TTL cache.

PRIVACY: emits only aggregates (counts/rates/sums) — never raw prompt/response
bodies or caller identities, which the underlying records contain.
"""

from __future__ import annotations

import logging
import time
from concurrent.futures import ThreadPoolExecutor, as_completed
from datetime import datetime, timedelta, timezone

import boto3
from botocore.exceptions import BotoCoreError, ClientError

from core.model_id import short_model_name
from core.ttl_cache import get_or_load
from core import aws_clients
from models.govern_invocation_safety import (
    DailyPoint,
    InvocationRecord,
    InvocationRecordsResponse,
    InvocationSafetyResponse,
    ModelInvocationRollup,
    StopReasonCount,
)

logger = logging.getLogger(__name__)

_TTL = 180  # 3 min — invocation aggregates move slowly; Logs Insights queries are not free
_QUERY_TIMEOUT_S = 25       # cap the poll loop per query
_QUERY_POLL_INTERVAL = 0.6


def _to_int_or_none(value) -> int | None:
    """Coerce a Logs Insights scalar to int, or None when absent/blank/malformed."""
    if value is None or value == "":
        return None
    try:
        return int(float(value))
    except (TypeError, ValueError):
        return None


class GovernInvocationSafetyService:
    def __init__(self, region: str = "us-east-1"):
        self.region = region
        self._bedrock = None
        self._logs = None

    def _bedrock_client(self):
        if self._bedrock is None:
            self._bedrock = aws_clients.client("bedrock", self.region)
        return self._bedrock

    def _logs_client(self):
        if self._logs is None:
            self._logs = aws_clients.client("logs", self.region)
        return self._logs

    def get_telemetry(self, days: int = 7) -> InvocationSafetyResponse:
        """Cached wrapper around the Logs-Insights aggregation (3 min TTL)."""
        result, cached_at = get_or_load(
            f"invsafety:telemetry:{self.region}:{days}", _TTL,
            lambda: self._fetch_telemetry(days), should_cache=lambda r: r.live,
        )
        if result.live and (time.time() - cached_at) >= 2:
            stamp = f"Cached {int(time.time() - cached_at)}s ago"
            # ttl_cache hands back the object it still holds, so mutating result.note
            # would append a stamp per hit and grow the cached note without bound.
            # model_copy swaps only this top-level scalar, leaving the cache entry intact.
            result = result.model_copy(
                update={"note": f"{result.note} · {stamp}" if result.note else stamp}
            )
        return result

    def get_invocations(self, days: int = 7, limit: int = 100) -> InvocationRecordsResponse:
        """Cached wrapper around the per-invocation METADATA query (3 min TTL)."""
        result, cached_at = get_or_load(
            f"invsafety:records:{self.region}:{days}:{limit}", _TTL,
            lambda: self._fetch_invocations(days, limit), should_cache=lambda r: r.live,
        )
        if result.live and (time.time() - cached_at) >= 2:
            stamp = f"Cached {int(time.time() - cached_at)}s ago"
            # ttl_cache hands back the object it still holds, so mutating result.note
            # would append a stamp per hit and grow the cached note without bound.
            # model_copy swaps only this top-level scalar, leaving the cache entry intact.
            result = result.model_copy(
                update={"note": f"{result.note} · {stamp}" if result.note else stamp}
            )
        return result

    def _log_group(self) -> tuple[str | None, bool, bool | None]:
        """Resolve the invocation log group, whether logging is on, and whether
        prompt/completion BODIES are delivered.

        The third value is what decides whether half this surface is measurable at all.
        Every stopReason-derived number here - the stop-reason distribution, the
        guardrail intervention count, the intervention rate, the per-model and per-day
        intervention columns - is parsed out of `output.outputBodyJson.stopReason`, which
        exists in the log record ONLY when `textDataDeliveryEnabled` is true. With text
        delivery off, Bedrock still delivers a record per invocation carrying timestamp,
        modelId, identity and the top-level token counts, and drops both content bodies
        (verified live against a post-change record). So the queries still run, still
        succeed, and return nothing - which is indistinguishable from a clean window
        unless this flag is read.

        None, not False, when the configuration could not be read: "we could not look" is
        not "content is not logged", and only the former leaves the flag itself unknown.
        """
        try:
            cfg = self._bedrock_client().get_model_invocation_logging_configuration()
            lc = (cfg.get("loggingConfig") or {})
            cw = (lc.get("cloudWatchConfig") or {})
            group = cw.get("logGroupName")
            # Absent `loggingConfig` means logging is off entirely; there is no content
            # flag to report in that case either.
            content = bool(lc.get("textDataDeliveryEnabled")) if lc else None
            return group, bool(group), content
        except (ClientError, BotoCoreError, KeyError, ValueError) as e:
            logger.info("Invocation logging config unavailable: %s", e)
            return None, False, None

    def _run_query(self, log_group: str, start: int, end: int, query: str) -> list[list[dict]]:
        """Run one Logs Insights query and return its rows (bounded poll)."""
        logs = self._logs_client()
        qid = logs.start_query(
            logGroupName=log_group, startTime=start, endTime=end, queryString=query,
        )["queryId"]
        waited = 0.0
        while waited < _QUERY_TIMEOUT_S:
            resp = logs.get_query_results(queryId=qid)
            status = resp.get("status")
            if status == "Complete":
                return resp.get("results", [])
            if status in ("Failed", "Cancelled", "Timeout"):
                # RAISE, DO NOT RETURN []. A terminal query status is a FAILED READ, and
                # returning an empty list made it indistinguishable from a window that
                # genuinely held no invocations -- the caller received `[]` either way.
                # That was survivable only while `live` was wrongly derived from the row
                # count; once `live` became a statement about the read (2026-11-20), a
                # swallowed failure would have published `live: True` over nothing, which
                # is strictly worse than the bug it replaced. The caller counts these.
                logger.warning("Logs Insights query %s ended: %s", qid, status)
                raise RuntimeError(f"Logs Insights query ended {status}")
            time.sleep(_QUERY_POLL_INTERVAL)
            waited += _QUERY_POLL_INTERVAL
        # Timed out our own poll — stop the query so it doesn't linger.
        try:
            logs.stop_query(queryId=qid)
        except (ClientError, BotoCoreError):
            pass
        return []

    @staticmethod
    def _row(fields: list[dict]) -> dict:
        return {f["field"]: f["value"] for f in fields}

    def _fetch_telemetry(self, days: int = 7) -> InvocationSafetyResponse:
        log_group, enabled, content_logged = self._log_group()
        if not enabled or not log_group:
            return InvocationSafetyResponse(
                window_days=days, logging_enabled=False, live=False, source="logging-disabled",
                content_bodies_logged=content_logged,
                note="Bedrock model-invocation logging is not enabled — enable it to see runtime safety telemetry.",
            )
        try:
            end = int(datetime.now(timezone.utc).timestamp())
            start = int((datetime.now(timezone.utc) - timedelta(days=days)).timestamp())

            # When the content bodies are not delivered there is no `stopReason` in any
            # record, so the three stopReason queries would run, succeed, and return
            # nothing. Rather than publish that as a clean safety record, the two queries
            # that have a content-free half (per-model and per-day CALL counts) are run in
            # a variant that drops the parse, and the stop-reason distribution is not run
            # at all. `calls` stays measured; only the intervention columns go None.
            measurable = content_logged is not False
            queries = {
                "aggregates": (
                    'stats count(*) as calls, sum(input.inputTokenCount) as inTok, '
                    'sum(output.outputTokenCount) as outTok'
                ),
            }
            if measurable:
                queries["stop_reasons"] = (
                    'parse @message /"stopReason":"(?<sr>[^"]+)"/ '
                    '| filter ispresent(sr) '
                    '| stats count(*) as n by sr | sort n desc | limit 25'
                )
                queries["by_model"] = (
                    'parse @message /"stopReason":"(?<sr>[^"]+)"/ '
                    '| filter ispresent(sr) '
                    '| stats count(*) as calls, sum(sr="guardrail_intervened") as intv by modelId '
                    '| sort calls desc | limit 20'
                )
                queries["trend"] = (
                    'parse @message /"stopReason":"(?<sr>[^"]+)"/ '
                    '| stats count(*) as calls, sum(sr="guardrail_intervened") as intv by bin(1d) as day '
                    '| sort day asc | limit 90'
                )
            else:
                queries["by_model"] = (
                    'stats count(*) as calls by modelId | sort calls desc | limit 20'
                )
                queries["trend"] = (
                    'stats count(*) as calls by bin(1d) as day | sort day asc | limit 90'
                )

            # Run all 4 queries in parallel — cuts cold-load from ~10s to ~3s.
            results: dict[str, list] = {}
            with ThreadPoolExecutor(max_workers=4) as pool:
                futures = {
                    pool.submit(self._run_query, log_group, start, end, q): name
                    for name, q in queries.items()
                }
                # WHICH LEGS FAILED, NOT JUST THAT SOME DID. Each failure used to be
                # swallowed into `results[name] = []`, so a query that errored was
                # indistinguishable downstream from one that found nothing. `live` is a
                # statement about the read, so it has to know.
                failed_legs: list[str] = []
                for fut in as_completed(futures):
                    name = futures[fut]
                    try:
                        results[name] = fut.result()
                    except Exception as e:
                        logger.warning("Logs Insights query %s failed: %s", name, e)
                        results[name] = []
                        failed_legs.append(name)

            # 1) Parse stop-reason distribution. Both counters start as None when the
            #    field they are derived from is not in the log records at all, so a
            #    missing input can never surface as a measured zero.
            stop_reasons: list[StopReasonCount] = []
            completions_with_sr: int | None = 0 if measurable else None
            intervened: int | None = 0 if measurable else None
            for r in results.get("stop_reasons", []):
                d = self._row(r)
                reason = d.get("sr")
                if not reason:
                    continue
                n = int(d.get("n", 0) or 0)
                stop_reasons.append(StopReasonCount(reason=reason, count=n))
                completions_with_sr += n
                if reason == "guardrail_intervened":
                    intervened += n

            # 2) Parse aggregates.
            #
            # `in_tok` / `out_tok` start as None, not 0. Logs Insights OMITS a
            # `sum()` column from the result row entirely when no record in the
            # window carried that field - which is exactly what an embedding-only
            # log group produces, since embeddings emit no
            # `output.outputTokenCount`. The old `int(float(d.get("inTok", 0) or 0))`
            # was wrong in both directions at once: it manufactured a 0 out of that
            # omission, and because `0 or 0` is 0 it also flattened a genuinely
            # measured zero (a window of guardrail-blocked calls consumes no tokens)
            # into the same indistinguishable value. `_to_int_or_none` above is the
            # helper this file already uses on the per-record path for the same
            # reason; it is reused rather than reimplemented.
            total_calls = 0
            in_tok: int | None = None
            out_tok: int | None = None
            agg_rows = results.get("aggregates", [])
            if agg_rows:
                d = self._row(agg_rows[0])
                total_calls = int(float(d.get("calls", 0) or 0))
                in_tok = _to_int_or_none(d.get("inTok"))
                out_tok = _to_int_or_none(d.get("outTok"))
            if not total_calls and completions_with_sr:
                total_calls = completions_with_sr

            # 3) Parse per-model rollup. `calls` is measured either way; the intervention
            #    column is None when the content-free query variant produced the rows.
            by_model: list[ModelInvocationRollup] = []
            for r in results.get("by_model", []):
                d = self._row(r)
                by_model.append(ModelInvocationRollup(
                    model_id=short_model_name(d.get("modelId", "")),
                    calls=int(float(d.get("calls", 0) or 0)),
                    guardrail_intervened=(
                        int(float(d.get("intv", 0) or 0)) if measurable else None
                    ),
                ))

            # 4) Parse daily trend.
            trend: list[DailyPoint] = []
            for r in results.get("trend", []):
                d = self._row(r)
                day_raw = d.get("day", "")
                date = day_raw.split(" ")[0].split("T")[0] if day_raw else ""
                trend.append(DailyPoint(
                    date=date,
                    calls=int(float(d.get("calls", 0) or 0)),
                    guardrail_intervened=(
                        int(float(d.get("intv", 0) or 0)) if measurable else None
                    ),
                ))

            # The flag could not be read AND nothing matched. Those two together cannot
            # be told apart from a clean window, so both legs are unmeasured. A non-zero
            # result is self-proving and stays measured.
            if content_logged is None and not completions_with_sr:
                completions_with_sr = None
                intervened = None

            # A rate needs BOTH legs measured. None, never 0.0 - a 0.0% intervention rate
            # is an affirmative safety claim and must not be synthesised from an absent
            # numerator, an absent denominator, or a denominator of zero.
            if intervened is None or not completions_with_sr:
                rate: float | None = None
            else:
                rate = round((intervened / completions_with_sr * 100), 2)

            # Disclose an unmeasured token leg rather than letting the None render
            # as a blank with no explanation. Both legs unmeasured alongside real
            # calls is the embedding-only log group; one leg is the embedding model
            # mixed in with generation traffic.
            notes: list[str] = []
            if failed_legs:
                # NAMED, not merely counted. A partial read's figures are floors, and which
                # leg failed decides which figure: a failed `stop_reasons` leg makes the
                # intervention counts unmeasured, a failed aggregate leg makes the call and
                # token totals unmeasured. A consumer that is told only "something failed"
                # cannot tell which number to distrust.
                notes.append(
                    f"{len(failed_legs)} of {len(queries)} Logs Insights queries did not "
                    f"complete ({', '.join(sorted(failed_legs))}), so every figure below is "
                    f"a FLOOR and `live` is false. This is a failed read, not a measurement "
                    f"of zero."
                )
            if total_calls <= 0:
                notes.append(
                    f"Invocation logging is enabled but no invocation log records were captured in the last {days}d. "
                    "If Bedrock invocation metrics show traffic for this window, the model-invocation log group is "
                    "missing or the delivery role lacks write access (recreate the log group / verify the role)."
                )
            else:
                missing = [
                    name for name, v in (("input", in_tok), ("output", out_tok)) if v is None
                ]
                if missing:
                    notes.append(
                        f"No {' or '.join(missing)} token count was reported for this window: "
                        "CloudWatch Logs Insights omits the column entirely when no record "
                        "carried the field, which is what an embedding-only log group looks "
                        "like. That total is UNMEASURED, not zero."
                    )
            if content_logged is False:
                notes.append(
                    "Prompt/completion bodies are NOT delivered to this log group "
                    "(textDataDeliveryEnabled is off), and `stopReason` lives inside the "
                    "output body. Guardrail interventions, the intervention rate and the "
                    "stop-reason distribution are therefore UNMEASURED for this window, "
                    "not zero. Invocation counts, per-model counts and token totals are "
                    "unaffected and remain measured."
                )
            elif content_logged is None:
                notes.append(
                    "The invocation-logging configuration could not be read, so whether "
                    "stopReason is present in these records is unknown."
                )

            return InvocationSafetyResponse(
                window_days=days,
                total_calls=total_calls,
                completion_calls=completions_with_sr,
                guardrail_intervened=intervened,
                intervention_rate_pct=rate,
                content_bodies_logged=content_logged,
                stop_reasons=stop_reasons,
                by_model=by_model,
                trend=trend,
                input_tokens=in_tok,
                output_tokens=out_tok,
                log_group=None,  # Redacted: log group name can reveal internal naming
                logging_enabled=True,
                # `live` IS A STATEMENT ABOUT THE READ, NOT ABOUT THE ROW COUNT.
                #
                # This was `live=total_calls > 0` until 2026-11-20, which made a SUCCESSFUL
                # Logs Insights query that found no invocations publish as `live: False` --
                # a measured zero reported as a failed read. That is the row-count liveness
                # proxy this codebase has had to remove from a dozen frontend surfaces, in
                # the one place no frontend can repair it: `logging_enabled` is True and the
                # region reads `reachable` on BOTH the success-with-zero arm and the failure
                # arm, so a consumer cannot tell them apart from the payload.
                #
                # Reaching this line means the query returned. `get_invocation_records`
                # eighty lines below has always had it right and says so in its own comment
                # ("query returned — honest empty"); the two arms of one service disagreed.
                # An empty window is disclosed through `note`, which is where it belongs.
                # EVERY LEG MUST HAVE COMPLETED. Not `total_calls > 0` (a row count says
                # nothing about the read, and made a successful empty window publish as a
                # failure) and not an unconditional `True` either, because the per-leg
                # handler above turns an errored query into an empty result -- so a wholly
                # failed read would otherwise publish `live: True` over nothing.
                live=not failed_legs,
                source="bedrock-invocation-logs",
                # `notes` ALREADY discloses an empty window, and more usefully than a
                # generic "measured zero" line would: it names the two causes an operator
                # can act on (the log group missing, or the delivery role lacking write
                # access). A fallback message here was written and then deleted on
                # 2026-11-20 once a test proved this branch is never empty on that path --
                # a second, vaguer sentence competing with a specific one is a regression.
                note=" ".join(notes) if notes else None,
            )
        except (ClientError, BotoCoreError, KeyError, ValueError) as e:
            logger.warning("Invocation safety telemetry unavailable, returning fallback: %s", e)
            return InvocationSafetyResponse(
                window_days=days, logging_enabled=enabled, log_group=None,
                live=False, source="unavailable-fallback",
                note="CloudWatch Logs unreachable or logs:StartQuery not granted.",
            )

    def _fetch_invocations(self, days: int = 7, limit: int = 100) -> InvocationRecordsResponse:
        """Per-invocation METADATA rows from the same log group / logs client as the aggregate path.

        PRIVACY (load-bearing): the Logs Insights query below selects ONLY scalar
        metadata fields — @timestamp, modelId, operation, token counts — plus the
        stopReason parsed out of @message. It NEVER selects, parses, logs, or returns
        input.inputBodyJson / output.outputBodyJson (the prompt and completion text).
        """
        log_group, enabled, content_logged = self._log_group()
        if not enabled or not log_group:
            # Not "mock": this response carries no records at all. Labelling an empty
            # payload "mock" claims there is illustrative data to look at, when the real
            # state is that the customer has not turned invocation logging on. The
            # aggregate path 15 lines above already uses a reason-shaped source for the
            # same class of condition.
            return InvocationRecordsResponse(
                window_days=days, logging_enabled=False, live=False, source="logging-disabled",
                note="Bedrock model-invocation logging is not enabled — per-invocation telemetry is unavailable.",
            )
        try:
            end = int(datetime.now(timezone.utc).timestamp())
            start = int((datetime.now(timezone.utc) - timedelta(days=days)).timestamp())

            # METADATA-ONLY query — no `stats`, one row per invocation. Reuses the exact
            # field paths the aggregate queries use (modelId, input.inputTokenCount,
            # output.outputTokenCount, stopReason via @message regex). Content bodies
            # (input.inputBodyJson / output.outputBodyJson) are deliberately NOT selected.
            # NOTE: the parsed capture `sr` must NOT be re-listed in `| fields` — a parsed
            # ephemeral field auto-appears in results, and listing it again makes Logs
            # Insights reject the query with "Ephemeral field is already defined". So we
            # parse it (read below as d["sr"]) but only list the raw fields in `fields`.
            query = (
                'parse @message /"stopReason":"(?<sr>[^"]+)"/ '
                '| fields @timestamp, modelId, operation, '
                'input.inputTokenCount as inTok, output.outputTokenCount as outTok '
                '| sort @timestamp desc '
                f'| limit {int(limit)}'
            )
            rows = self._run_query(log_group, start, end, query)

            records: list[InvocationRecord] = []
            for r in rows:
                d = self._row(r)
                stop_reason = d.get("sr") or None
                # None, not False, when stopReason is not in the log records at all:
                # "this invocation was not blocked" and "we cannot tell whether it was"
                # are different statements about a safety control.
                intervened = (
                    (stop_reason == "guardrail_intervened")
                    if content_logged is not False
                    else None
                )
                records.append(InvocationRecord(
                    timestamp=d.get("@timestamp", ""),
                    model_id=short_model_name(d.get("modelId", "")),
                    region=self.region,
                    operation=d.get("operation") or None,
                    stop_reason=stop_reason,
                    input_tokens=_to_int_or_none(d.get("inTok")),
                    output_tokens=_to_int_or_none(d.get("outTok")),
                    guardrail_intervened=intervened,
                    guardrail_action=stop_reason if intervened else None,
                ))

            truncated = len(records) >= int(limit)
            return InvocationRecordsResponse(
                window_days=days,
                records=records,
                count=len(records),
                truncated=truncated,
                log_group=None,  # Redacted: log group name can reveal internal naming
                logging_enabled=True,
                live=True,  # query returned — honest empty when no records captured
                source="bedrock-invocation-logs",
                note=None if records else (
                    f"Invocation logging is enabled but no invocation log records were captured in the last {days}d."
                ),
            )
        except (ClientError, BotoCoreError, KeyError, ValueError) as e:
            logger.warning("Invocation records unavailable, returning fallback: %s", e)
            # Same correction, and the same token the aggregate path uses for this exact
            # failure: no records were returned, so there is nothing illustrative here.
            return InvocationRecordsResponse(
                window_days=days, logging_enabled=enabled, log_group=None,
                live=False, source="unavailable-fallback",
                note="CloudWatch Logs unreachable or logs:StartQuery not granted.",
            )
