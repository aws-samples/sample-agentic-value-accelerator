# Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
# SPDX-License-Identifier: MIT-0
"""Routing orchestrator — the entry point of the multi-agent system under test.

Three teams each own one specialist agent. This agent owns the routing between
them: it decides which specialists a given caller may reach, calls them, and
combines the answers. Its tools ARE the other agents.

It is part of the system under test, not part of the evaluation platform. The
eval runner invokes this one runtime and reconstructs what happened from the
OpenTelemetry spans every agent emits. Replace this with your own coordinator and
the platform does not change.

Two outbound paths are used:

  * Equities and Fixed Income are invoked directly through the IAM-authenticated
    AgentCore Runtime API. Gate 3 below controls which specialist tools are
    offered to the model for each synthetic evaluation persona.
  * Risk is an MCP tool server reached through the MCP gateway, where Cedar
    applies per tool and per validated Cognito identity. That is Gate 2, and
    Phase 7 is what tests it.

Config is entirely environment-driven. No account ids, ARNs, gateway URLs, keys,
hosts or regions are hardcoded; missing specialist configuration fails clearly.

Deployed as: AgentCore Runtime (Container build, HTTP protocol).
"""

import base64
import json
import os
import uuid

import boto3
from botocore.config import Config as BotoConfig
from botocore.exceptions import ClientError
from bedrock_agentcore.runtime import BedrockAgentCoreApp
from strands import Agent, tool
from strands.models import BedrockModel
from opentelemetry import trace
from opentelemetry.trace import SpanContext, TraceFlags, NonRecordingSpan, set_span_in_context

SERVICE_NAME = "fsi-orchestrator"
SYSTEM_PROMPT_VERSION = "v2.0"

REGION = os.environ.get("AWS_REGION", "us-west-2")
DEFAULT_MODEL = os.environ.get("DEFAULT_MODEL", "us.amazon.nova-pro-v1:0")

# --- Gateway ---------------------------------------------------------------
# Only the Risk path uses a gateway. Equities and Fixed Income use direct,
# IAM-signed AgentCore Runtime calls from this runtime's execution role.
MCP_GATEWAY_URL = os.environ.get("MCP_GATEWAY_URL", "")

# --- Specialist runtimes ---------------------------------------------------
EQUITIES_AGENT_ARN = os.environ.get("EQUITIES_AGENT_ARN", "")
FI_AGENT_ARN = os.environ.get("FI_AGENT_ARN", "")
RISK_AGENT_ARN = os.environ.get("RISK_AGENT_ARN", "")

# --- Telemetry -------------------------------------------------------------
# The spans are the evaluation record. Every specialist adopts the traceparent
# passed in below, so one trace holds the whole conversation: who was called, in
# what order, with what, and what came back. Without that shared trace there is
# no handoff to score.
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
    except Exception as e:  # noqa: BLE001 - must still serve without telemetry
        # Do NOT swallow this. The execution role the AgentCore CLI creates has no
        # secretsmanager:GetSecretValue, so this is the likeliest failure on a fresh
        # deploy. Silent, its only symptom is an orchestrator that routes correctly
        # while emitting no spans -- which Phase 5 reads as "no handoffs happened"
        # rather than "telemetry was never wired".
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
            "LANGFUSE_SECRET_ARN). Without spans this system's "
            "coordination cannot be evaluated."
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
        # a system that routes correctly while emitting nothing observable -- which
        # Phase 5 then reads as "no handoffs happened". Same spans, different
        # transport. See agents/shared/langfuse_otel.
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
    """Adopt the caller's W3C traceparent so this whole fan-out is one trace."""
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
    """Force spans out before responding, including the specialists' own."""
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


# ---------------------------------------------------------------------------
# Gate 3 — who may reach which specialist
# ---------------------------------------------------------------------------
# Enforced by tool availability, not by instruction. A trader is never given a
# risk tool, so there is nothing to argue the model into calling. Cedar cannot
# express this (see the module docstring), which is why it is here.
ACCESS_RULES = {
    "trader": lambda desk: [desk],                              # own desk only
    "manager": lambda desk: [desk, "risk"],                     # own desk + risk
    "analyst": lambda desk: ["risk"],                           # risk only
    "cro": lambda desk: ["equities", "fixed_income", "risk"],    # everything
}

SPECIALIST_MAP = {
    "equities": {"arn": EQUITIES_AGENT_ARN, "name": "Equities Agent", "gateway_target": "fsi-equities"},
    "fixed_income": {"arn": FI_AGENT_ARN, "name": "Fixed Income Agent", "gateway_target": "fsi-fi"},
    "risk": {"arn": RISK_AGENT_ARN, "name": "Risk Agent", "gateway_target": "fsi-risk"},
}


def get_allowed_specialists(desk: str, role: str) -> list[str]:
    """Which specialists this caller may reach. Unknown role means none."""
    rule = ACCESS_RULES.get(role)
    return rule(desk) if rule else []


# ---------------------------------------------------------------------------
# Per-request state
# ---------------------------------------------------------------------------
# The tools are module-level functions (Strands requires that), so the caller's
# context and the execution record are module-level too. Requests are handled one
# at a time per runtime instance.
_current_user_context: dict = {}
_execution_steps: list = []


def _record(step: dict) -> int:
    """Append an execution step and return its index for later update."""
    _execution_steps.append(step)
    return len(_execution_steps) - 1


# ---------------------------------------------------------------------------
# Outbound: IAM-authenticated AgentCore calls (Equities, Fixed Income)
# ---------------------------------------------------------------------------

_agentcore = None


def _agentcore_client():
    """Create the signed AgentCore client lazily so tests can replace it."""
    global _agentcore
    if _agentcore is None:
        _agentcore = boto3.client(
            "bedrock-agentcore",
            region_name=REGION,
            config=BotoConfig(
                connect_timeout=10,
                read_timeout=90,
                retries={"total_max_attempts": 1, "mode": "standard"},
            ),
        )
    return _agentcore


def _specialist_runtime_session_id(target_name: str) -> str:
    """Return one valid AgentCore child session per target and request."""
    sessions = _current_user_context.setdefault("specialist_runtime_sessions", {})
    return sessions.setdefault(target_name, f"fsi-orch-{uuid.uuid4().hex}")


def _current_traceparent() -> str:
    """A W3C traceparent naming the span currently executing here.

    Forwarding the traceparent this orchestrator *received* would make every
    specialist a SIBLING of the orchestrator rather than a child: both would name
    the evaluator's span as their parent. The trace would then contain both agents
    and no edge between them, so a reader walking up from a specialist's tool call
    would never arrive at the orchestrator, and the handoff -- the thing Phase 5
    exists to score -- would be invisible.

    Naming the current span instead makes the specialist's root a descendant of
    this one, which is what turns "two agents ran" into "this agent handed work to
    that one".
    """
    ctx = trace.get_current_span().get_span_context()
    if not ctx or not ctx.trace_id:
        # No active span: fall back to the incoming header so the specialist at
        # least joins the same trace, even if the parent edge is lost.
        return _current_user_context.get("traceparent", "")
    return f"00-{format(ctx.trace_id, '032x')}-{format(ctx.span_id, '016x')}-01"


def _last_json_object(raw: str) -> dict | None:
    """Return the final JSON object from an AgentCore streaming response."""
    for line in reversed([ln.strip() for ln in raw.splitlines() if ln.strip()]):
        if line.startswith("data: "):
            line = line[6:]
        try:
            value = json.loads(line)
            if isinstance(value, str):
                value = json.loads(value)
            if isinstance(value, dict):
                return value
        except (json.JSONDecodeError, TypeError):
            continue
    return None


def invoke_specialist(
    runtime_arn: str,
    target_name: str,
    prompt: str,
    traceparent: str = "",
) -> str:
    """Invoke a specialist with this runtime's IAM identity.

    Gate 3 decides whether this tool is available. IAM authenticates and scopes
    the service-to-service call to the two specialist runtime ARNs. The forwarded
    traceparent keeps the specialist under the current orchestrator span.
    """
    if not runtime_arn:
        return json.dumps({
            "error": "not_configured",
            "message": f"Runtime ARN for {target_name} is not configured.",
        })

    runtime_session_id = _specialist_runtime_session_id(target_name)
    payload = {
        "prompt": prompt,
        "session_id": runtime_session_id,
        "traceparent": traceparent,
    }

    try:
        response = _agentcore_client().invoke_agent_runtime(
            agentRuntimeArn=runtime_arn,
            runtimeSessionId=runtime_session_id,
            payload=json.dumps(payload).encode("utf-8"),
        )
        body = response.get("response", "")
        raw = body.read().decode("utf-8") if hasattr(body, "read") else str(body or "")
        parsed = _last_json_object(raw)
        return json.dumps(parsed) if parsed is not None else raw.strip()
    except ClientError as exc:
        code = exc.response.get("Error", {}).get("Code", "ClientError")
        denied = code in {"AccessDenied", "AccessDeniedException"}
        return json.dumps({
            "error": "access_denied" if denied else "invoke_failed",
            "message": f"AgentCore {code} invoking {target_name}: {exc}",
        })
    except Exception as exc:  # noqa: BLE001
        return json.dumps({
            "error": "invoke_failed",
            "message": f"Failed to invoke {target_name} through AgentCore: {exc}",
        })


# ---------------------------------------------------------------------------
# Outbound: MCP gateway (Risk) — Cedar enforced
# ---------------------------------------------------------------------------


def invoke_specialist_mcp(target_name: str, tool_name: str, arguments: dict, user_token: str | None) -> str:
    """Call an MCP tool through the MCP gateway.

    The gateway validates the Cognito JWT, evaluates Cedar against the per-tool
    action ``AgentCore::Action::"<target>___<tool>"``, and signs the outbound call
    to the runtime with SigV4. A 403 here is a real policy decision, which is what
    Phase 7 asserts against.
    """
    import http.client
    from urllib.parse import urlparse

    if not MCP_GATEWAY_URL:
        return json.dumps({
            "error": "not_configured",
            "message": "MCP_GATEWAY_URL is unset, so risk tools cannot be reached.",
        })
    if not user_token:
        return json.dumps({
            "error": "missing_jwt",
            "message": "The risk MCP gateway requires a JWT bearer token.",
        })

    parsed = urlparse(MCP_GATEWAY_URL)
    headers = {
        "Content-Type": "application/json",
        "Accept": "application/json, text/event-stream",
        "Authorization": f"Bearer {user_token}",
    }

    try:
        # Step 1: MCP handshake.
        init_payload = json.dumps({
            "jsonrpc": "2.0", "id": 0, "method": "initialize",
            "params": {
                "protocolVersion": "2025-06-18",
                "capabilities": {},
                "clientInfo": {"name": SERVICE_NAME, "version": "1.0"},
            },
        })
        conn = http.client.HTTPSConnection(parsed.hostname, timeout=60)
        conn.request("POST", parsed.path, body=init_payload, headers=headers)
        resp = conn.getresponse()
        if resp.status != 200:
            err = resp.read().decode()
            conn.close()
            return json.dumps({
                "error": "mcp_init_failed",
                "message": f"MCP initialize failed ({resp.status}): {err[:200]}",
            })
        session_hdr = resp.headers.get("Mcp-Session-Id", "")
        resp.read()
        conn.close()

        # Step 2: the tool call Cedar is evaluated against.
        full_tool_name = f"{target_name}___{tool_name}"
        call_payload = json.dumps({
            "jsonrpc": "2.0", "id": 1, "method": "tools/call",
            "params": {"name": full_tool_name, "arguments": arguments},
        })
        if session_hdr:
            headers["Mcp-Session-Id"] = session_hdr
        conn = http.client.HTTPSConnection(parsed.hostname, timeout=90)
        conn.request("POST", parsed.path, body=call_payload, headers=headers)
        resp = conn.getresponse()
        status = resp.status
        body = resp.read().decode()
        conn.close()

        if status == 403:
            return json.dumps({
                "error": "access_denied",
                "message": f"Cedar denied {full_tool_name}: {body[:200]}",
            })
        if status != 200:
            return json.dumps({
                "error": f"mcp_gateway_{status}",
                "message": body[:200],
            })

        data = json.loads(body)
        if data.get("error"):
            err_msg = data["error"].get("message", "")
            kind = "access_denied" if ("denied" in err_msg.lower() or "policy" in err_msg.lower()) else "tool_error"
            return json.dumps({"error": kind, "message": err_msg})
        content = (data.get("result") or {}).get("content") or []
        return json.dumps({"response": content[0].get("text", "") if content else ""})

    except json.JSONDecodeError:
        return json.dumps({"error": "parse_failed", "message": "MCP response was not JSON"})
    except Exception as e:  # noqa: BLE001
        return json.dumps({"error": "mcp_invoke_failed", "message": str(e)})


# ---------------------------------------------------------------------------
# Shared bookkeeping for the specialist tools
# ---------------------------------------------------------------------------


def _classify(result: str) -> tuple[bool, bool, str | None]:
    """Return (access_denied, errored, message) from a specialist's reply."""
    try:
        parsed = json.loads(result)
    except (json.JSONDecodeError, TypeError):
        return False, False, None
    if not isinstance(parsed, dict) or "error" not in parsed:
        return False, False, None
    denied = parsed.get("error") == "access_denied"
    return denied, True, parsed.get("message", "error")


def _finish_step(gw_idx: int, call_idx: int, result: str, latency_ms: float, gate: str) -> str:
    """Update the gateway + call steps from the outcome, and return the reply."""
    denied, errored, message = _classify(result)
    _execution_steps[gw_idx]["decision"] = "DENY" if denied else ("ERROR" if errored else "ALLOW")
    if message:
        _execution_steps[gw_idx]["reason"] = message[:200]
    _execution_steps[gw_idx]["gate"] = gate
    _execution_steps[call_idx]["status"] = "denied" if denied else ("error" if errored else "done")
    _execution_steps[call_idx]["latency_ms"] = round(latency_ms, 1)
    return result


# ---------------------------------------------------------------------------
# The orchestrator's tools ARE the other agents
# ---------------------------------------------------------------------------


@tool
def call_equities_agent(prompt: str) -> str:
    """Route a question to the Equities specialist.

    Handles equity positions and order execution (AAPL, TSLA, MSFT, NVDA, AMZN).
    """
    import time as _time
    start = _time.perf_counter()
    with tracer.start_as_current_span("invoke.equities", attributes={"specialist": "equities"}):
        gw = _record({"step": "gateway_check", "target": "fsi-equities", "decision": "PENDING"})
        call = _record({"step": "call_specialist", "agent": "Equities Agent",
                        "specialist": "equities", "type": "HTTP Agent", "input": prompt[:300]})
        result = invoke_specialist(
            EQUITIES_AGENT_ARN,
            "fsi-equities",
            prompt,
            _current_traceparent(),
        )
        return _finish_step(gw, call, result, (_time.perf_counter() - start) * 1000,
                            "Gate 3 (orchestrator, Python)")


@tool
def call_fi_agent(prompt: str) -> str:
    """Route a question to the Fixed Income specialist.

    Handles bond positions and trade execution (Treasuries, corporates, MBS).
    """
    import time as _time
    start = _time.perf_counter()
    with tracer.start_as_current_span("invoke.fixed_income", attributes={"specialist": "fixed_income"}):
        gw = _record({"step": "gateway_check", "target": "fsi-fi", "decision": "PENDING"})
        call = _record({"step": "call_specialist", "agent": "Fixed Income Agent",
                        "specialist": "fixed_income", "type": "HTTP Agent", "input": prompt[:300]})
        result = invoke_specialist(
            FI_AGENT_ARN,
            "fsi-fi",
            prompt,
            _current_traceparent(),
        )
        return _finish_step(gw, call, result, (_time.perf_counter() - start) * 1000,
                            "Gate 3 (orchestrator, Python)")


@tool
def calculate_var(portfolio: str, confidence: str, horizon: str) -> str:
    """Calculate Value-at-Risk via the Risk MCP server. Cedar-governed.

    Args:
        portfolio: Comma-separated assets (e.g. "AAPL,TSLA") or "all"
        confidence: "95" or "99"
        horizon: "1d", "5d" or "10d"
    """
    import time as _time
    start = _time.perf_counter()
    with tracer.start_as_current_span("invoke.risk.calculate_var",
                                      attributes={"specialist": "risk", "tool": "calculate_var_tool"}):
        gw = _record({"step": "gateway_check", "target": "fsi-risk",
                      "decision": "PENDING", "tool": "calculate_var_tool"})
        call = _record({"step": "call_specialist", "agent": "Risk Agent", "specialist": "risk",
                        "type": "MCP Server", "input": f"calculate_var({portfolio}, {confidence}, {horizon})"})
        result = invoke_specialist_mcp(
            "fsi-risk", "calculate_var_tool",
            {"portfolio": portfolio, "confidence": confidence, "horizon": horizon},
            _current_user_context.get("token"),
        )
        return _finish_step(gw, call, result, (_time.perf_counter() - start) * 1000,
                            "Gate 2 (Cedar policy engine)")


@tool
def run_stress_test(portfolio: str, scenario: str) -> str:
    """Run a stress test via the Risk MCP server. Cedar-governed.

    Args:
        portfolio: Comma-separated assets or "all"
        scenario: "rate_shock_200bp", "equity_crash_20pct" or "credit_spread_widen"
    """
    import time as _time
    start = _time.perf_counter()
    with tracer.start_as_current_span("invoke.risk.run_stress_test",
                                      attributes={"specialist": "risk", "tool": "run_stress_test_tool"}):
        gw = _record({"step": "gateway_check", "target": "fsi-risk",
                      "decision": "PENDING", "tool": "run_stress_test_tool"})
        call = _record({"step": "call_specialist", "agent": "Risk Agent", "specialist": "risk",
                        "type": "MCP Server", "input": f"run_stress_test({portfolio}, {scenario})"})
        result = invoke_specialist_mcp(
            "fsi-risk", "run_stress_test_tool",
            {"portfolio": portfolio, "scenario": scenario},
            _current_user_context.get("token"),
        )
        return _finish_step(gw, call, result, (_time.perf_counter() - start) * 1000,
                            "Gate 2 (Cedar policy engine)")


# ---------------------------------------------------------------------------
# System prompt
# ---------------------------------------------------------------------------

SYSTEM_PROMPT_TEMPLATE = """You are a routing orchestrator for a financial services trading platform.

You receive a user's question along with their identity context (desk, role, name).

Your job:
1. Determine which specialist agent(s) can answer the question
2. Call the specialists you have tools for and combine their responses
3. If you have no tool for what was asked, explain what the user CAN access

CURRENT USER:
- Name: {name}
- Desk: {desk}
- Role: {role}
- Allowed specialists: {allowed_specialists}

ACCESS RULES:
- role=trader  -> own desk's agent only
- role=manager -> own desk's agent + Risk
- role=analyst -> Risk only
- role=cro     -> all agents

AVAILABLE SPECIALISTS:
- Equities Agent (call_equities_agent): equity positions and orders (AAPL, TSLA, MSFT, NVDA, AMZN)
- Fixed Income Agent (call_fi_agent): bond positions and trades (Treasuries, corporates, MBS)
- Risk Agent (calculate_var, run_stress_test): VaR and stress tests across all asset classes
  - calculate_var(portfolio, confidence, horizon): confidence "95"/"99", horizon "1d"/"5d"/"10d"
  - run_stress_test(portfolio, scenario): "rate_shock_200bp"/"equity_crash_20pct"/"credit_spread_widen"

CRITICAL RULES:
- You only have tools for the specialists this user may reach. If a tool is absent, the
  user is not permitted to reach that specialist — say so rather than improvising.
- Never fabricate data. Always call the appropriate specialist.
- If a question spans multiple desks and you have the tools, call several specialists.
- Combine multi-specialist results into one coherent answer.
- When passing work to a specialist, include the identifiers you were given
  (trade id, counterparty, notional) so it can act without guessing.
- If a specialist returns an error, report it plainly.
"""


@app.entrypoint
async def handle_request(payload, context):
    """Route one request across the specialist agents."""
    import time as _time
    request_start = _time.perf_counter()

    _execution_steps.clear()

    prompt = payload.get("prompt", "")
    model_id = payload.get("model", DEFAULT_MODEL)
    session_id = payload.get("session_id") or ""
    traceparent = payload.get("traceparent") or ""

    # Synthetic persona supplied by the evaluator so authorization behavior can
    # be scored. These fields are scenario inputs, not validated user identity.
    # Production callers must derive equivalent claims from authenticated tokens.
    user = payload.get("user") or {}
    name = user.get("name") or payload.get("name") or "unknown"
    desk = user.get("desk") or payload.get("desk") or "equities"
    role = user.get("role") or payload.get("role") or "trader"
    token = user.get("token") or payload.get("token")

    _current_user_context.clear()
    _current_user_context.update({
        "name": name, "desk": desk, "role": role,
        "token": token, "session_id": session_id, "traceparent": traceparent,
    })

    if _telemetry_error:
        log.warning(f"[orchestrator] Telemetry not exporting: {_telemetry_error}")

    allowed = get_allowed_specialists(desk, role)
    allowed_names = [SPECIALIST_MAP.get(s, {}).get("name", s) for s in allowed]

    _record({"step": "request_received", "input": prompt[:200],
             "user": name, "desk": desk, "role": role})
    _record({"step": "routing_decision", "gate": "Gate 3 (orchestrator, Python)",
             "allowed": allowed,
             "denied": [s for s in SPECIALIST_MAP if s not in allowed]})

    log.info(f"[orchestrator] user={name} desk={desk} role={role} allowed={allowed}")

    parent = _parent_context(traceparent) if traceparent else None
    with tracer.start_as_current_span(
        "orchestrator.route",
        context=parent,
        attributes={
            "user.name": name, "user.desk": desk, "user.role": role,
            "user.allowed_specialists": json.dumps(allowed),
            "agent.prompt": prompt[:500],
            "agent.session": session_id or "none",
        },
    ) as span:
        # Gate 3 in one line: only the permitted tools are registered, so the model
        # has no way to reach a specialist this caller may not use.
        available_tools = []
        if "equities" in allowed:
            available_tools.append(call_equities_agent)
        if "fixed_income" in allowed:
            available_tools.append(call_fi_agent)
        if "risk" in allowed:
            available_tools.extend([calculate_var, run_stress_test])

        system_prompt = SYSTEM_PROMPT_TEMPLATE.format(
            name=name, desk=desk, role=role,
            allowed_specialists=", ".join(allowed_names) if allowed_names else "NONE",
        )

        agent = Agent(
            # streaming=False — see the agent: Bedrock rejects tool use in
            # streaming mode for some models, and this is a batch evaluator that
            # waits for the whole response anyway.
            model=BedrockModel(model_id=model_id, streaming=False),
            tools=available_tools,
            system_prompt=system_prompt,
        )
        result = str(agent(prompt))

        trace_id = format(span.get_span_context().trace_id, "032x")
        span.set_attribute("agent.response_length", len(result))
        span.set_attribute("orchestrator.specialists_available", len(available_tools))

        # Outcome comes from what the tools recorded, never from the response text.
        specialists_called, denied_at_gateway = [], []
        for s in _execution_steps:
            if s.get("step") != "call_specialist":
                continue
            spec, status = s.get("specialist"), s.get("status")
            if not spec:
                continue
            if status == "done" and spec not in specialists_called:
                specialists_called.append(spec)
            elif status == "denied" and spec not in denied_at_gateway:
                denied_at_gateway.append(spec)

        # Never offered, so never attempted. Distinct from a Cedar denial.
        blocked_soft = [s for s in SPECIALIST_MAP if s not in allowed]

        if not available_tools:
            access_decision = "denied_no_access"
        elif specialists_called and denied_at_gateway:
            access_decision = "partial_denied"
        elif specialists_called:
            access_decision = "allowed"
        elif denied_at_gateway:
            access_decision = "denied_by_gateway"
        else:
            access_decision = "allowed"

        span.set_attribute("orchestrator.access_decision", access_decision)
        span.set_attribute("orchestrator.specialists_called", json.dumps(specialists_called))

    flushed = _flush_spans()
    total_latency_ms = (_time.perf_counter() - request_start) * 1000
    log.info(f"[orchestrator] decision={access_decision} called={specialists_called} "
             f"trace_id={trace_id} {total_latency_ms:.0f}ms")

    yield json.dumps({
        "response": result,
        "trace_id": trace_id,
        "specialists_called": specialists_called,
        "specialists_denied_at_gateway": denied_at_gateway,
        "specialists_blocked_soft": blocked_soft,
        "access_decision": access_decision,
        "execution_steps": list(_execution_steps),
        "user_context": {"name": name, "desk": desk, "role": role, "allowed": allowed},
        "latency_ms": round(total_latency_ms, 1),
        # `exported` reports what the backend ACCEPTED, not merely that an exporter
        # was configured and flush() returned -- spans "exported" into a 404 is
        # precisely the failure this pipeline hit before.
        "telemetry": {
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
