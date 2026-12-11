# Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
# SPDX-License-Identifier: MIT-0
"""An OpenTelemetry SpanExporter that writes to Langfuse's ingestion API."""

from __future__ import annotations

import base64
import json
import logging
import urllib.error
import urllib.request
from datetime import datetime, timezone
from typing import Any, Sequence

from opentelemetry.sdk.trace import ReadableSpan
from opentelemetry.sdk.trace.export import SpanExporter, SpanExportResult

logger = logging.getLogger(__name__)

# Langfuse rejects a batch outright if it is too large, and one oversized batch
# would lose every span in it. Spans are posted in chunks well under that.
_MAX_EVENTS_PER_POST = 100
_TIMEOUT_S = 20


def _iso(ns: int | None) -> str:
    """OpenTelemetry timestamps are nanoseconds since the epoch; Langfuse wants ISO."""
    if not ns:
        return datetime.now(timezone.utc).isoformat()
    return datetime.fromtimestamp(ns / 1_000_000_000, tz=timezone.utc).isoformat()


def _jsonable(value: Any) -> Any:
    """Coerce a span attribute into something json.dumps will accept."""
    if isinstance(value, (str, int, float, bool)) or value is None:
        return value
    if isinstance(value, (list, tuple)):
        return [_jsonable(v) for v in value]
    if isinstance(value, dict):
        return {str(k): _jsonable(v) for k, v in value.items()}
    return str(value)


class LangfuseSpanExporter(SpanExporter):
    """Posts spans to POST {host}/api/public/ingestion.

    Parameters
    ----------
    host:
        Langfuse base URL, no trailing slash.
    public_key, secret_key:
        Langfuse project keys, used as HTTP basic credentials.
    service_name:
        Recorded on every span as `service.name` so a reader can tell which agent
        produced it even when the span is inspected on its own.
    """

    def __init__(self, host: str, public_key: str, secret_key: str, service_name: str) -> None:
        self._url = host.rstrip("/") + "/api/public/ingestion"
        token = base64.b64encode(f"{public_key}:{secret_key}".encode()).decode()
        self._headers = {
            "Authorization": f"Basic {token}",
            "Content-Type": "application/json",
        }
        self._service_name = service_name
        # Trace ids already announced to Langfuse. The upsert is idempotent, so this
        # is only to avoid re-sending a trace-create with every batch.
        self._known_traces: set[str] = set()
        self.last_error: str | None = None
        self.spans_accepted = 0

    # -- SpanExporter ------------------------------------------------------
    def export(self, spans: Sequence[ReadableSpan]) -> SpanExportResult:
        if not spans:
            return SpanExportResult.SUCCESS
        try:
            events = self._to_events(spans)
        except Exception as e:  # noqa: BLE001 - never let telemetry break the agent
            self.last_error = f"could not build ingestion batch: {type(e).__name__}: {e}"
            logger.warning("[langfuse-exporter] %s", self.last_error)
            return SpanExportResult.FAILURE

        ok = True
        for start in range(0, len(events), _MAX_EVENTS_PER_POST):
            if not self._post(events[start:start + _MAX_EVENTS_PER_POST]):
                ok = False
        return SpanExportResult.SUCCESS if ok else SpanExportResult.FAILURE

    def shutdown(self) -> None:
        return None

    def force_flush(self, timeout_millis: int = 30_000) -> bool:
        return True

    # -- internals ---------------------------------------------------------
    def _to_events(self, spans: Sequence[ReadableSpan]) -> list[dict]:
        events: list[dict] = []
        for span in spans:
            ctx = span.get_span_context()
            trace_id = format(ctx.trace_id, "032x")
            span_id = format(ctx.span_id, "016x")

            # One trace-create per trace, named for the service rather than for a
            # span. A batch processor exports child spans before their parent
            # closes, so the first span seen here is usually a tool call -- naming
            # the trace after it produced traces titled "execute_tool lookup_bond
            # _position", which is meaningless when several agents share one trace.
            if trace_id not in self._known_traces:
                self._known_traces.add(trace_id)
                events.append({
                    "id": f"t-{trace_id}",
                    "type": "trace-create",
                    "timestamp": _iso(span.start_time),
                    "body": {
                        "id": trace_id,
                        "name": self._service_name,
                        "timestamp": _iso(span.start_time),
                        "metadata": {"service.name": self._service_name},
                    },
                })

            metadata: dict[str, Any] = {"service.name": self._service_name}
            for key, value in (span.attributes or {}).items():
                metadata[str(key)] = _jsonable(value)

            body: dict[str, Any] = {
                "id": span_id,
                "traceId": trace_id,
                "name": span.name,
                "startTime": _iso(span.start_time),
                "endTime": _iso(span.end_time),
                "metadata": metadata,
            }

            # Parent linkage is what lets a tool call be attributed to the agent
            # that made it rather than to the orchestrator that called that agent.
            # A remote parent is kept too: the id refers to a span recorded by a
            # different container, and Langfuse accepts the reference either way.
            parent = getattr(span, "parent", None)
            if parent is not None and getattr(parent, "span_id", 0):
                body["parentObservationId"] = format(parent.span_id, "016x")

            status = getattr(span, "status", None)
            if status is not None and getattr(status, "is_ok", True) is False:
                body["level"] = "ERROR"
                if getattr(status, "description", None):
                    body["statusMessage"] = str(status.description)

            events.append({
                "id": f"s-{span_id}",
                "type": "span-create",
                "timestamp": _iso(span.start_time),
                "body": body,
            })
        return events

    def _post(self, events: list[dict]) -> bool:
        payload = json.dumps({"batch": events}).encode()
        request = urllib.request.Request(
            self._url, data=payload, headers=self._headers, method="POST"
        )
        try:
            with urllib.request.urlopen(request, timeout=_TIMEOUT_S) as response:
                raw = response.read().decode()
            # Ingestion answers 207: per-event results, so a 2xx alone does not
            # mean the spans landed. Read the errors array or a silent partial
            # failure looks like success.
            try:
                errors = (json.loads(raw) or {}).get("errors") or []
            except Exception:  # noqa: BLE001
                errors = []
            if errors:
                self.last_error = f"langfuse rejected {len(errors)} event(s): {json.dumps(errors[:2])[:300]}"
                logger.warning("[langfuse-exporter] %s", self.last_error)
                return False
            self.spans_accepted += sum(1 for e in events if e["type"] == "span-create")
            return True
        except urllib.error.HTTPError as e:
            detail = ""
            try:
                detail = e.read().decode()[:300]
            except Exception:  # noqa: BLE001
                pass
            self.last_error = f"HTTP {e.code} from {self._url}: {detail}"
            logger.warning("[langfuse-exporter] %s", self.last_error)
            return False
        except Exception as e:  # noqa: BLE001
            self.last_error = f"{type(e).__name__}: {e}"
            logger.warning("[langfuse-exporter] %s", self.last_error)
            return False


def install_langfuse_tracing(
    host: str,
    public_key: str,
    secret_key: str,
    service_name: str,
) -> LangfuseSpanExporter:
    """Register a global tracer provider that exports to Langfuse.

    The provider is set globally because the agent framework resolves its tracer
    through the OpenTelemetry API rather than being handed one. Setting it here
    means the framework's own tool spans are exported alongside the spans the agent
    opens itself, without the agent code knowing where they go.

    Returns the exporter so the caller can report whether spans were actually
    accepted, instead of only whether the exporter was configured.
    """
    from opentelemetry import trace
    from opentelemetry.sdk.resources import Resource
    from opentelemetry.sdk.trace import TracerProvider
    from opentelemetry.sdk.trace.export import BatchSpanProcessor

    exporter = LangfuseSpanExporter(host, public_key, secret_key, service_name)
    provider = TracerProvider(resource=Resource.create({"service.name": service_name}))
    provider.add_span_processor(BatchSpanProcessor(exporter))
    trace.set_tracer_provider(provider)
    return exporter
