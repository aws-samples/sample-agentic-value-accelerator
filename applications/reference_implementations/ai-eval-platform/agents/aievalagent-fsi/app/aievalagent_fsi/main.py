# Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
# SPDX-License-Identifier: MIT-0
"""Trade Operations Agent — FSI Evaluation Platform.

This is the agent BEING EVALUATED. It handles trade operations queries
across Equities, Fixed Income, and Risk desks.

Deployed via: agentcore deploy (Container build)
Invoked by: aievaldemorunner-fsi (evaluation orchestrator)
"""

import os
import json

from bedrock_agentcore.runtime import BedrockAgentCoreApp
from strands import Agent
from strands.models import BedrockModel

# The tools and the system prompt come from the shared agent_under_test package,
# which scripts/deploy.sh stages into this build context. The evaluation
# orchestrator imports the same package, so the agent that gets evaluated is
# definitionally the agent that gets deployed.
from agent_under_test import ALL_TOOLS, SYSTEM_PROMPT

# ---------------------------------------------------------------------------
# Telemetry — this is how the agent becomes evaluable
# ---------------------------------------------------------------------------
# The evaluation platform does not read this agent's response to learn what it
# did. It reads the agent's *spans*. Strands emits a span per tool call named
# "execute_tool <name>", carrying gen_ai.tool.name, and the orchestrator
# reconstructs the trajectory from those spans.
#
# That inversion is the point. Nothing here reports the agent's own tool calls
# back to the evaluator, so the system under test is not its own witness, and any
# agent that exports OpenTelemetry spans can be evaluated without changing its
# code. Strands is what this sample happens to use; the contract is OpenTelemetry.
#
# Two things are required and neither is optional:
#   1. A span exporter must be registered. AgentCore sets
#      DISABLE_ADOT_OBSERVABILITY, which turns off the auto-instrumentation that
#      would otherwise register one, so without this no spans leave the container.
#      Export goes to Langfuse's ingestion API rather than over OTLP: the Langfuse
#      v2 line has no OTLP receiver (see agents/shared/langfuse_otel).
#   2. Spans must be flushed before the response returns (see _flush_spans).
#      BatchSpanProcessor exports on a timer, and AgentCore may idle the container
#      between invocations, so unflushed spans can simply never arrive.
import base64
from opentelemetry import trace
from opentelemetry.trace import SpanContext, TraceFlags, NonRecordingSpan, set_span_in_context

# Where to export. Spans are posted to Langfuse's ingestion API; set
# LANGFUSE_HOST plus keys, or LANGFUSE_SECRET_ARN to resolve them at runtime.
LANGFUSE_HOST = os.environ.get("LANGFUSE_HOST", "").rstrip("/")
LANGFUSE_PUBLIC_KEY = os.environ.get("LANGFUSE_PUBLIC_KEY", "")
LANGFUSE_SECRET_KEY = os.environ.get("LANGFUSE_SECRET_KEY", "")
LANGFUSE_SECRET_ARN = os.environ.get("LANGFUSE_SECRET_ARN", "")
# Escape hatch for a collector that is not Langfuse. Used verbatim when set.
OTLP_TRACES_ENDPOINT = os.environ.get("OTEL_EXPORTER_OTLP_TRACES_ENDPOINT", "")

_secret_error = None
if (not LANGFUSE_PUBLIC_KEY or not LANGFUSE_SECRET_KEY) and LANGFUSE_SECRET_ARN:
    # Same pattern the orchestrator uses: keys are resolved at runtime from
    # Secrets Manager so none live in the repo or the runtime config.
    try:
        import boto3
        _sv = json.loads(
            boto3.client("secretsmanager").get_secret_value(SecretId=LANGFUSE_SECRET_ARN)["SecretString"]
        )
        LANGFUSE_PUBLIC_KEY = LANGFUSE_PUBLIC_KEY or _sv.get("publicKey", "")
        LANGFUSE_SECRET_KEY = LANGFUSE_SECRET_KEY or _sv.get("secretKey", "")
    except Exception as e:  # noqa: BLE001 - the agent must still serve without telemetry
        # Do NOT swallow this. The execution role the AgentCore CLI creates has no
        # secretsmanager:GetSecretValue, so this is the one failure most likely to
        # happen on a fresh deploy -- and if it is silent the only symptom is an
        # agent that serves traffic while emitting no spans, which downstream looks
        # like "the agent called no tools" rather than "telemetry was never wired".
        _secret_error = f"could not read {LANGFUSE_SECRET_ARN}: {type(e).__name__}: {e}"
        print(f"[agent-under-test] WARNING {_secret_error}", flush=True)

_tracer_provider = None
_exporter = None
_telemetry_error = None


def _init_telemetry():
    """Register the OTLP span exporter. Returns None, records failure reason."""
    global _tracer_provider, _telemetry_error, _exporter
    if _tracer_provider is not None or _telemetry_error is not None:
        return

    if not (LANGFUSE_HOST and LANGFUSE_PUBLIC_KEY and LANGFUSE_SECRET_KEY):
        _telemetry_error = (
            "no Langfuse endpoint: set LANGFUSE_HOST plus keys (or "
            "LANGFUSE_SECRET_ARN). Without spans this agent cannot "
            "be evaluated for trajectory."
        )
        # If the keys were meant to come from Secrets Manager and that read failed,
        # that is the actual cause -- report it instead of the generic symptom.
        if _secret_error:
            _telemetry_error += f" Cause: {_secret_error}"
        return

    try:
        # Spans go to Langfuse's ingestion API rather than over OTLP, because the
        # Langfuse v2 line has no OTLP receiver: /api/public/otel/v1/traces answers
        # 404 and the OTLP exporter reports that only in the container log. The
        # agent would keep answering while emitting nothing, and Phase 4 would read
        # the empty trace as "this agent called no tools". Same spans, different
        # transport. See agents/shared/langfuse_otel.
        from langfuse_otel import install_langfuse_tracing

        _exporter = install_langfuse_tracing(
            host=LANGFUSE_HOST,
            public_key=LANGFUSE_PUBLIC_KEY,
            secret_key=LANGFUSE_SECRET_KEY,
            service_name="aievalagent-fsi",
        )
        _tracer_provider = trace.get_tracer_provider()
    except Exception as e:  # noqa: BLE001
        _telemetry_error = f"{type(e).__name__}: {e}"


_init_telemetry()
tracer = trace.get_tracer("aievalagent-fsi")


def _parent_context(traceparent: str):
    """Adopt the caller's W3C traceparent so our spans join their trace.

    The orchestrator generates the trace id, hands it over on the way in, and then
    reads that trace back out of the telemetry backend. Without this the agent
    would start its own unrelated trace and the evaluator would have no reliable
    way to find the spans belonging to the invocation it just made.
    """
    try:
        parts = str(traceparent).split("-")
        if len(parts) != 4:
            return None
        _, trace_hex, span_hex, flags = parts
        ctx = SpanContext(
            trace_id=int(trace_hex, 16),
            span_id=int(span_hex, 16),
            is_remote=True,
            trace_flags=TraceFlags(int(flags, 16)),
        )
        return set_span_in_context(NonRecordingSpan(ctx))
    except (ValueError, AttributeError):
        return None


def _flush_spans(timeout_ms: int = 20000) -> bool:
    """Force spans out before responding.

    Without this the batch processor may still be holding them when AgentCore
    idles the container, and an evaluator polling for the trace would time out
    against an agent that actually ran correctly.
    """
    provider = trace.get_tracer_provider()
    force_flush = getattr(provider, "force_flush", None)
    if not callable(force_flush):
        return False
    try:
        return bool(force_flush(timeout_ms))
    except Exception:  # noqa: BLE001
        return False

app = BedrockAgentCoreApp()
log = app.logger

@app.entrypoint
async def handle_request(payload, context):
    """Handle an incoming trade operations request."""
    prompt = payload.get("prompt", "")
    # Cross-region inference profile ("us." prefix) — bare on-demand ids are
    # rejected in us-west-2.
    model_id = payload.get("model", "us.amazon.nova-pro-v1:0")
    # The caller may hand us a W3C traceparent. When it does, our spans join its
    # trace, which is what lets the evaluator find them afterwards.
    traceparent = payload.get("traceparent") or ""

    log.info(f"Request: {prompt[:100]}... | model={model_id} | traceparent={traceparent or 'none'}")
    if _telemetry_error:
        log.warning(f"Telemetry not exporting: {_telemetry_error}")

    parent = _parent_context(traceparent) if traceparent else None
    with tracer.start_as_current_span(
        "agent.eval_request",
        context=parent,
        attributes={"agent.prompt": prompt[:500], "agent.model": model_id},
    ) as span:
        # streaming=False on purpose. Strands' BedrockModel defaults to
        # ConverseStream, and Bedrock rejects tool use in streaming mode for some
        # models ("This model doesn't support tool use in streaming mode" —
        # ValidationException), which failed every scenario for Llama 4 Maverick
        # about a second in, before any tool ran.
        #
        # Nothing here consumes tokens incrementally: this call blocks and the
        # result is immediately flattened to a string. Streaming bought us no
        # benefit and cost us model compatibility.
        model = BedrockModel(model_id=model_id, streaming=False)
        agent = Agent(
            model=model,
            tools=ALL_TOOLS,
            system_prompt=SYSTEM_PROMPT,
        )

        response = agent(prompt)
        result = str(response)

        trace_id = format(span.get_span_context().trace_id, '032x')
        span.set_attribute("agent.response_length", len(result))

    # Flush AFTER closing the span, so the span itself is included. This is what
    # makes the trajectory readable promptly instead of whenever the batch
    # processor next fires — or never, if the container is idled first.
    flushed = _flush_spans()

    # Deliberately no tool calls in this payload. The evaluator reads them from
    # the trace. Reporting them here would make the agent the witness to its own
    # behaviour, which is the claim under test rather than evidence for it.
    output = json.dumps({
        "response": result,
        "trace_id": trace_id,
        "telemetry": {
            # Reports what the backend ACCEPTED, not merely that an exporter was
            # configured and flush() returned. Those are different facts, and the
            # difference is exactly the failure this pipeline hit before: spans
            # were "exported" into a 404 and the agent reported success.
            "exported": bool(
                flushed and not _telemetry_error
                and _exporter is not None and _exporter.spans_accepted > 0
            ),
            "spans_accepted": getattr(_exporter, "spans_accepted", 0),
            "export_error": getattr(_exporter, "last_error", None),
            "flushed": flushed,
            "error": _telemetry_error,
        },
    })
    yield output


if __name__ == "__main__":
    app.run()
