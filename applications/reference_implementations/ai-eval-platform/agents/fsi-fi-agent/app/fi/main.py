# Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
# SPDX-License-Identifier: MIT-0
"""Fixed Income desk specialist — one of three agents in the multi-agent tier.

The point of the multi-agent phase is that three teams each build and own one
agent, and the platform evaluates how they coordinate. This is the Fixed Income team's
agent: bond positions and trade execution. It knows nothing about equities or risk
analytics and says so when asked.

Invoked directly by the orchestrator through the IAM-authenticated AgentCore
Runtime API. It does not call anything else, so it is a leaf in the routing tree.

Config is entirely environment-driven — no account ids, ARNs, keys, hosts or
regions are hardcoded.

Deployed as: AgentCore Runtime (Container build, HTTP protocol).
"""

import base64
import json
import os

from bedrock_agentcore.runtime import BedrockAgentCoreApp
from strands import Agent
from strands.models import BedrockModel
from opentelemetry import trace
from opentelemetry.trace import SpanContext, TraceFlags, NonRecordingSpan, set_span_in_context

from tools import lookup_bond_position, execute_bond_trade

SERVICE_NAME = "fsi-fi-agent"
SPECIALIST = "fixed_income"

# Cross-region inference profile. Bare on-demand model ids are rejected in some
# regions, so the "us." prefix is the default rather than something the caller
# has to remember.
DEFAULT_MODEL = os.environ.get("DEFAULT_MODEL", "us.amazon.nova-lite-v1:0")
REGION = os.environ.get("AWS_REGION", "us-west-2")

# --- Telemetry -------------------------------------------------------------
# The evaluator does not read this agent's response to learn which tools it
# called. It reads the spans. Strands emits one span per tool call named
# "execute_tool <name>" carrying gen_ai.tool.name, and the orchestrator's
# traceparent is adopted below so this agent's spans join the caller's trace —
# which is what lets a handoff be scored across two agents.
LANGFUSE_HOST = os.environ.get("LANGFUSE_HOST", "").rstrip("/")
LANGFUSE_PUBLIC_KEY = os.environ.get("LANGFUSE_PUBLIC_KEY", "")
LANGFUSE_SECRET_KEY = os.environ.get("LANGFUSE_SECRET_KEY", "")
LANGFUSE_SECRET_ARN = os.environ.get("LANGFUSE_SECRET_ARN", "")
OTLP_TRACES_ENDPOINT = os.environ.get("OTEL_EXPORTER_OTLP_TRACES_ENDPOINT", "")

_secret_error = None
if (not LANGFUSE_PUBLIC_KEY or not LANGFUSE_SECRET_KEY) and LANGFUSE_SECRET_ARN:
    try:
        import boto3

        _sv = json.loads(
            boto3.client("secretsmanager", region_name=REGION)
            .get_secret_value(SecretId=LANGFUSE_SECRET_ARN)["SecretString"]
        )
        LANGFUSE_PUBLIC_KEY = LANGFUSE_PUBLIC_KEY or _sv.get("publicKey", "")
        LANGFUSE_SECRET_KEY = LANGFUSE_SECRET_KEY or _sv.get("secretKey", "")
    except Exception as e:  # noqa: BLE001 - the agent must still serve without telemetry
        # Do NOT swallow this. The execution role the AgentCore CLI creates has no
        # secretsmanager:GetSecretValue, so this is the one failure most likely to
        # happen on a fresh deploy -- and if it is silent the only symptom is an
        # agent that serves traffic while emitting no spans, which downstream looks
        # like "the agent called no tools" rather than "telemetry was never wired".
        # Keep serving, but remember why, and say so in the response.
        _secret_error = f"could not read {LANGFUSE_SECRET_ARN}: {type(e).__name__}: {e}"
        print(f"[{SERVICE_NAME}] WARNING {_secret_error}", flush=True)

_telemetry_error = None
_exporter = None


def _init_telemetry():
    """Register the OTLP span exporter. Records the reason on failure."""
    global _telemetry_error, _exporter
    if not (LANGFUSE_HOST and LANGFUSE_PUBLIC_KEY and LANGFUSE_SECRET_KEY):
        _telemetry_error = (
            "no Langfuse endpoint: set LANGFUSE_HOST plus keys (or "
            "LANGFUSE_SECRET_ARN). Without spans this agent's tool "
            "use cannot be evaluated."
        )
        # If the keys were meant to come from Secrets Manager and that read failed,
        # that is the actual cause -- report it instead of the generic symptom.
        if _secret_error:
            _telemetry_error += f" Cause: {_secret_error}"
        return
    try:
        # Spans go to Langfuse's ingestion API rather than over OTLP, because the
        # Langfuse v2 line has no OTLP receiver: /api/public/otel/v1/traces answers
        # 404 and the OTLP exporter reports that only in the container log, leaving
        # an agent that serves traffic while emitting nothing observable. Same
        # spans, different transport -- see agents/shared/langfuse_otel.
        from langfuse_otel import install_langfuse_tracing

        _exporter = install_langfuse_tracing(
            host=LANGFUSE_HOST,
            public_key=LANGFUSE_PUBLIC_KEY,
            secret_key=LANGFUSE_SECRET_KEY,
            service_name=SERVICE_NAME,
        )
    except Exception as e:  # noqa: BLE001
        _telemetry_error = f"{type(e).__name__}: {e}"


_init_telemetry()
tracer = trace.get_tracer(SERVICE_NAME)


def _parent_context(traceparent: str):
    """Adopt the orchestrator's W3C traceparent so our spans join its trace."""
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

    Without this the batch processor may still hold them when AgentCore idles the
    container, and an evaluator polling for the trace would time out against an
    agent that ran correctly.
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

SYSTEM_PROMPT = """You are a fixed income trading operations assistant.
You help with bond positions and trade execution for a financial services firm.

Your capabilities:
- Look up current bond positions (notional, yield, duration)
- Execute buy/sell trades within risk limits

Rules:
- Always use your tools to look up data — never fabricate numbers
- Trades over $75M exceed the desk limit (tool will reject)
- Cannot sell more notional than currently held
- Report exact figures from tool responses
- If a request is outside your scope (equities, risk analytics), say so clearly
"""

TOOLS = [lookup_bond_position, execute_bond_trade]


@app.entrypoint
async def handle_request(payload, context):
    """Handle a fixed income request routed from the orchestrator."""
    import time as _time
    request_start = _time.perf_counter()

    prompt = payload.get("prompt", "")
    model_id = payload.get("model", DEFAULT_MODEL)
    session_id = payload.get("session_id", None)
    traceparent = payload.get("traceparent") or ""

    log.info(f"[{SPECIALIST}] Request: {prompt[:100]}... | session={session_id}")
    if _telemetry_error:
        log.warning(f"[{SPECIALIST}] Telemetry not exporting: {_telemetry_error}")

    parent = _parent_context(traceparent) if traceparent else None
    with tracer.start_as_current_span(
        f"specialist.{SPECIALIST}",
        context=parent,
        attributes={
            "agent.prompt": prompt[:500],
            "agent.model": model_id,
            "agent.session": session_id or "none",
            "agent.specialist": SPECIALIST,
        },
    ) as span:
        agent = Agent(
            model=BedrockModel(model_id=model_id),
            tools=TOOLS,
            system_prompt=SYSTEM_PROMPT,
        )
        response = agent(prompt)
        result = str(response)
        total_latency_ms = (_time.perf_counter() - request_start) * 1000

        trace_id = format(span.get_span_context().trace_id, "032x")
        span.set_attribute("agent.response_length", len(result))

    flushed = _flush_spans()
    log.info(f"[{SPECIALIST}] Responded in {total_latency_ms:.0f}ms | trace_id={trace_id}")

    # No tools_used field here on purpose. The original version inferred it by
    # substring-matching the prompt and the response, which reports tools the
    # agent may never have called and would make any handoff score fiction. The
    # tool calls are in the spans, where they were actually observed.
    yield json.dumps({
        "response": result,
        "trace_id": trace_id,
        "specialist": SPECIALIST,
        "latency_ms": round(total_latency_ms, 1),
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
            "error": _telemetry_error,
        },
    })


if __name__ == "__main__":
    app.run()
