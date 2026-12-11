# Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
# SPDX-License-Identifier: MIT-0
"""Reconstruct an agent trajectory from telemetry instead of from the agent.

Why this exists
---------------
This is an evaluation *platform*: a customer brings whatever agent they already
run. Two ways to score its trajectory were rejected before this one.

Rebuilding the agent inside the orchestrator works, but it evaluates something
*equivalent to* the deployed agent rather than the deployed agent. Every drift
between the copy and the real thing is invisible, and it cannot evaluate an agent
the platform has no source for -- which is every customer agent.

Asking the agent to report its own tool calls in its response works too, but it
requires the customer to modify their agent, and it makes the system under test
its own witness. In a regulated context "the agent says it called the risk engine"
is the claim being tested, not evidence for it.

Telemetry avoids both. Spans are emitted as a side effect of running, by the
framework rather than by agent code, so nothing needs to change in the agent and
the record is not self-reported. The platform contract becomes: emit OpenTelemetry
spans to our endpoint and we can evaluate you.

What this module does NOT do
---------------------------
It never invents a step. If the trace does not arrive, or arrives with no tool
spans, that is raised. An empty trajectory scored as a pass is the exact failure
this codebase has already been bitten by: a phase that cannot fail is not
evidence. Note especially that "this agent emitted no tool spans" and "this agent
called no tools" are different findings, and conflating them turns a broken
integration into a green run. They are separate exceptions here.
"""

from __future__ import annotations

import json
import time
import urllib.error
import urllib.request
from base64 import b64encode
from dataclasses import dataclass, field
from datetime import datetime
from typing import Any, Iterable


# ---------------------------------------------------------------------------
# Failures, kept distinct on purpose
# ---------------------------------------------------------------------------


class TraceUnavailable(RuntimeError):
    """The trace never became readable within the wait budget.

    An infrastructure fault: the agent may have run perfectly. Never treat this as
    a statement about the agent's behaviour.
    """


class NoToolSpans(RuntimeError):
    """The trace was readable but carried no recognisable tool spans.

    Almost always an instrumentation gap rather than an agent that called nothing.
    Carries the diagnostics needed to tell a customer why their agent did not map.
    """

    def __init__(self, message: str, mapping: "SpanMapping") -> None:
        super().__init__(message)
        self.mapping = mapping


# ---------------------------------------------------------------------------
# Diagnostics
# ---------------------------------------------------------------------------


@dataclass
class SpanMapping:
    """How the spans were interpreted, so a non-mapping agent is explainable.

    "Why didn't my agent map" is the question every onboarding hits, so the mapper
    reports which convention it matched and what it could not place, rather than
    silently returning nothing.
    """

    convention: str = "none"          # gen_ai | strands | known_tool_names | none
    total_spans: int = 0
    tool_spans: int = 0
    matched_by: dict[str, int] = field(default_factory=dict)
    unmapped_span_names: list[str] = field(default_factory=list)

    def summary(self) -> str:
        if not self.tool_spans:
            names = ", ".join(self.unmapped_span_names[:6]) or "none"
            return (
                f"no tool spans in {self.total_spans} span(s); "
                f"span names seen: {names}"
            )
        by = ", ".join(f"{k}={v}" for k, v in sorted(self.matched_by.items()))
        return (
            f"{self.tool_spans}/{self.total_spans} span(s) mapped as tool calls "
            f"via {self.convention} ({by})"
        )


# ---------------------------------------------------------------------------
# Reading the trace
# ---------------------------------------------------------------------------


class LangfuseTraceReader:
    """Read a trace back out of Langfuse over its public API.

    Langfuse is an OpenTelemetry backend, so anything exporting OTLP to it -- any
    framework, not just the one this sample happens to use -- lands here in the
    same shape.
    """

    def __init__(
        self,
        host: str,
        public_key: str,
        secret_key: str,
        *,
        request_timeout_s: float = 10.0,
    ) -> None:
        if not host or not public_key or not secret_key:
            raise ValueError("LangfuseTraceReader needs host, public_key and secret_key")
        self.host = host.rstrip("/")
        self._auth = b64encode(f"{public_key}:{secret_key}".encode()).decode()
        self.request_timeout_s = request_timeout_s

    def _get(self, path: str) -> Any:
        req = urllib.request.Request(
            f"{self.host}{path}",
            headers={
                "Authorization": f"Basic {self._auth}",
                "Accept": "application/json",
            },
        )
        with urllib.request.urlopen(req, timeout=self.request_timeout_s) as resp:
            return json.loads(resp.read().decode("utf-8"))

    def fetch_trace(self, trace_id: str) -> dict | None:
        """Return the trace, or None when it is not (yet) present."""
        try:
            return self._get(f"/api/public/traces/{trace_id}")
        except urllib.error.HTTPError as e:
            if e.code in (404, 400):
                return None
            raise
        except urllib.error.URLError:
            return None

    def wait_for_trace(
        self,
        trace_id: str,
        *,
        wait_s: float = 90.0,
        interval_s: float = 3.0,
        min_observations: int = 1,
        settle_s: float = 4.0,
    ) -> dict:
        """Poll until the trace has spans, then let it settle before reading.

        Two properties of the pipeline force this shape. Spans leave the agent
        through a batching processor and Langfuse ingests them asynchronously, so
        the trace does not exist the instant the invocation returns. And a trace
        that has *started* arriving is not necessarily complete -- reading at first
        sight can miss later tool calls and silently shorten the trajectory, which
        would look like an agent that stopped early.

        So: wait for the first observations, then keep reading while the count is
        still climbing, and only return once it holds steady across `settle_s`.

        Raises TraceUnavailable rather than returning an empty trace.
        """
        deadline = time.monotonic() + wait_s
        trace: dict | None = None
        last_count = -1
        stable_since: float | None = None

        while time.monotonic() < deadline:
            candidate = self.fetch_trace(trace_id)
            count = len((candidate or {}).get("observations") or [])
            if candidate and count >= min_observations:
                trace = candidate
                if count == last_count:
                    if stable_since is None:
                        stable_since = time.monotonic()
                    elif time.monotonic() - stable_since >= settle_s:
                        return trace
                else:
                    stable_since = None
                last_count = count
            time.sleep(interval_s)

        if trace is not None:
            # Ran out of budget while it was still growing. Better to score what
            # arrived than to discard it, but the caller should know it may be short.
            return trace
        raise TraceUnavailable(
            f"trace {trace_id} had no observations after {wait_s:.0f}s. The agent may "
            f"have run correctly; this is a telemetry-delivery failure, not an agent "
            f"verdict. Check the agent's OTLP exporter configuration and endpoint."
        )


# ---------------------------------------------------------------------------
# Attribute access
# ---------------------------------------------------------------------------


def _flatten(obj: Any, prefix: str = "", out: dict | None = None) -> dict:
    """Flatten nested dicts to dotted keys so OTEL attributes are findable.

    Langfuse surfaces OTLP span attributes inside `metadata`, sometimes nested and
    sometimes already dotted (`gen_ai.tool.name`). Flattening makes both work
    without guessing which form a given exporter produced.
    """
    out = {} if out is None else out
    if isinstance(obj, dict):
        for k, v in obj.items():
            key = f"{prefix}.{k}" if prefix else str(k)
            if isinstance(v, (dict, list)):
                _flatten(v, key, out)
            else:
                out[key] = v
    elif isinstance(obj, list):
        for i, v in enumerate(obj):
            _flatten(v, f"{prefix}.{i}", out)
    return out


def _attrs(observation: dict) -> dict:
    """All searchable attributes for one observation, flattened."""
    merged: dict = {}
    for source in ("metadata", "input", "output"):
        value = observation.get(source)
        if isinstance(value, (dict, list)):
            _flatten(value, source if source != "metadata" else "", merged)
    return merged


def _first(attrs: dict, *names: str) -> Any:
    """First present attribute among `names`, matched case-insensitively."""
    lowered = {str(k).lower(): v for k, v in attrs.items()}
    for n in names:
        if n.lower() in lowered:
            v = lowered[n.lower()]
            if v not in (None, ""):
                return v
    return None


# ---------------------------------------------------------------------------
# Identifying tool spans
# ---------------------------------------------------------------------------

# OpenTelemetry GenAI semantic conventions. Preferred because they are the
# cross-framework contract: an agent built on anything that follows them maps
# without this module knowing the framework.
_GENAI_TOOL_NAME = ("gen_ai.tool.name", "gen_ai.tool_name", "tool.name", "tool")
_GENAI_OPERATION = ("gen_ai.operation.name", "gen_ai.operation", "operation.name")
_TOOL_OPERATIONS = {"execute_tool", "tool", "tool_call", "invoke_tool"}

# Strands emits spans named "execute_tool <name>"; other frameworks use these.
_NAME_PREFIXES = ("execute_tool", "tool.execute", "tool:", "tool ", "invoke_tool", "run_tool")


def _tool_name_from_span(
    observation: dict,
    attrs: dict,
    known_tool_names: set[str],
) -> tuple[str | None, str | None]:
    """Return (tool_name, how_it_matched) for a tool span, else (None, None)."""
    # 1. GenAI semantic conventions — the portable signal.
    name = _first(attrs, *_GENAI_TOOL_NAME)
    if isinstance(name, str) and name.strip():
        return name.strip(), "gen_ai"

    operation = _first(attrs, *_GENAI_OPERATION)
    span_name = str(observation.get("name") or "").strip()
    if isinstance(operation, str) and operation.strip().lower() in _TOOL_OPERATIONS:
        # Operation says tool, but the name attribute is missing; the span name is
        # the next best source.
        return (span_name.split()[-1] if span_name else "unknown"), "gen_ai"

    # 2. Framework span-name conventions.
    lowered = span_name.lower()
    for prefix in _NAME_PREFIXES:
        if lowered.startswith(prefix):
            remainder = span_name[len(prefix):].strip(" :.-")
            return (remainder or "unknown"), "strands"

    # 3. The span is named exactly for a tool the agent is registered to have.
    #    Framework-agnostic and needs no conventions at all, which is what makes it
    #    a useful backstop for an agent whose instrumentation we do not control.
    if known_tool_names:
        bare = span_name.split()[-1] if span_name else ""
        for candidate in (span_name, bare):
            if candidate and candidate in known_tool_names:
                return candidate, "known_tool_names"

    return None, None


# ---------------------------------------------------------------------------
# Building the trajectory
# ---------------------------------------------------------------------------


def _parse_time(value: Any) -> datetime | None:
    if not value or not isinstance(value, str):
        return None
    try:
        return datetime.fromisoformat(value.replace("Z", "+00:00"))
    except ValueError:
        return None


def _latency_ms(observation: dict) -> float:
    """Span duration in ms, tolerating the several ways it can be absent."""
    latency = observation.get("latency")
    if isinstance(latency, (int, float)) and latency >= 0:
        # Langfuse reports this in seconds.
        return round(float(latency) * 1000.0, 1)
    start = _parse_time(observation.get("startTime"))
    end = _parse_time(observation.get("endTime"))
    if start and end:
        return round((end - start).total_seconds() * 1000.0, 1)
    return 0.0


def _unwrap_parameters(value: Any) -> dict:
    """Best-effort tool arguments from a span's input payload."""
    if isinstance(value, dict):
        for key in ("arguments", "args", "input", "parameters", "tool_input"):
            inner = value.get(key)
            if isinstance(inner, dict):
                return inner
            if isinstance(inner, str):
                try:
                    parsed = json.loads(inner)
                    if isinstance(parsed, dict):
                        return parsed
                except (ValueError, TypeError):
                    return {"value": inner}
        return value
    if isinstance(value, str) and value.strip():
        try:
            parsed = json.loads(value)
            return parsed if isinstance(parsed, dict) else {"value": parsed}
        except (ValueError, TypeError):
            return {"value": value}
    return {}


def _span_error(observation: dict) -> str | None:
    level = str(observation.get("level") or "").upper()
    if level in ("ERROR", "FATAL"):
        return str(observation.get("statusMessage") or "error")
    return None


def extract_tool_steps(
    observations: Iterable[dict],
    *,
    known_tool_names: Iterable[str] = (),
) -> tuple[list[dict], SpanMapping]:
    """Map spans to ordered trajectory steps.

    Steps are shaped to match eval.models.trajectories.AgentStep so the existing
    scorers consume a trace-derived trajectory and a locally captured one
    identically -- the scoring code should not care where the trajectory came from.
    """
    obs = [o for o in observations if isinstance(o, dict)]
    known = {str(n) for n in known_tool_names if n}
    mapping = SpanMapping(total_spans=len(obs))

    found: list[tuple[datetime | None, dict, str, str]] = []
    for o in obs:
        attrs = _attrs(o)
        tool, how = _tool_name_from_span(o, attrs, known)
        if tool and how:
            found.append((_parse_time(o.get("startTime")), o, tool, how))
        else:
            span_name = str(o.get("name") or "?")
            if span_name not in mapping.unmapped_span_names:
                mapping.unmapped_span_names.append(span_name)

    # Chronological, so the step order is the order the agent acted in. Spans
    # missing a start time sort last rather than corrupting the sequence.
    found.sort(key=lambda row: (row[0] is None, row[0] or datetime.max))

    steps: list[dict] = []
    for index, (_, o, tool, how) in enumerate(found, start=1):
        mapping.matched_by[how] = mapping.matched_by.get(how, 0) + 1
        steps.append(
            {
                "step_number": index,
                "action": tool,
                "parameters": _unwrap_parameters(o.get("input")),
                "result": o.get("output"),
                "latency_ms": _latency_ms(o),
                "error": _span_error(o),
            }
        )

    mapping.tool_spans = len(steps)
    if steps:
        # The convention that mapped the most spans, for the headline.
        mapping.convention = max(mapping.matched_by.items(), key=lambda kv: kv[1])[0]
    return steps, mapping


def build_trajectory_from_trace(
    trace: dict,
    *,
    task: str,
    final_output: str,
    known_tool_names: Iterable[str] = (),
    required_tools: Iterable[str] = (),
) -> tuple[dict, SpanMapping]:
    """Turn a fetched trace into a trajectory dict plus its diagnostics.

    Raises NoToolSpans when nothing mapped, because the alternative -- returning an
    empty trajectory -- is indistinguishable from an agent that did nothing, and
    would be scored as a real (failing or passing) result rather than as the broken
    integration it actually is.
    """
    observations = trace.get("observations") or []
    steps, mapping = extract_tool_steps(observations, known_tool_names=known_tool_names)

    if not steps:
        raise NoToolSpans(
            "the trace carried no recognisable tool spans, so the agent's tool use "
            "cannot be evaluated. This is an instrumentation gap, not a finding "
            "about the agent: it is not the same as the agent calling no tools. "
            f"Diagnostics: {mapping.summary()}",
            mapping,
        )

    observed = [s["action"] for s in steps]
    missing = [t for t in required_tools if t not in observed]
    tool_latency = sum(s["latency_ms"] for s in steps)

    steps.append(
        {
            "step_number": len(steps) + 1,
            "action": "final_response",
            "parameters": {},
            "result": (final_output or "")[:600],
            "latency_ms": 0.0,
            "error": None,
        }
    )

    trajectory = {
        "task": task,
        "steps": steps,
        "final_output": (final_output or "")[:800],
        "total_latency_ms": round(tool_latency, 1),
        # Same rule the locally captured path uses: the agent must actually have
        # invoked the tools the scenario requires.
        "success": bool(observed) and not missing,
        "observed_tools": observed,
        "missing_tools": missing,
        "trajectory_source": f"telemetry:{mapping.convention}",
    }
    return trajectory, mapping


# ---------------------------------------------------------------------------
# Multi-agent: one trace, several agents
# ---------------------------------------------------------------------------
#
# When every agent adopts the caller's traceparent, a single trace holds the whole
# conversation. Reconstructing it means answering two questions from the span tree:
# which agent made each tool call, and what was carried across each handoff.
#
# Agent boundaries are the spans an agent opens for itself. The entry point opens
# one root span; each downstream agent opens its own. Tool calls belong to the
# nearest such ancestor, which is what stops a specialist's tool call being
# attributed to the orchestrator that called it.

# Span-name prefixes that mark "a new agent starts here". Matched case-insensitively.
#
# THIS TUPLE IS THE ONE INSTRUMENTATION CONTRACT Phase 5 imposes on the system under
# test. A system that names its agent-boundary spans outside these prefixes is read
# as having no agents, and Phase 5 reports an instrumentation gap rather than a
# score. Opening one span per agent named `agent.<name>` is the cheapest way to
# satisfy it.
#
# WHY NOT THE GenAI `gen_ai.agent.name` ATTRIBUTE, given tool detection prefers the
# GenAI conventions? Because in practice it carries the FRAMEWORK's name, not the
# agent's identity. Measured on a real orchestrator+specialist trace from this
# sample: two separate `invoke_agent Strands Agents` spans -- one under the
# orchestrator, one under the fixed income specialist -- both reported
# `gen_ai.agent.name = "Strands Agents"`. Trusting that attribute collapses every
# agent in the trace into a single one called "strands agents", and because
# `_owning_agent` stops at the NEAREST agent-owning ancestor, each specialist's tool
# calls would be attributed to it instead of to the specialist. The span name is the
# only signal in that trace that distinguishes fixed_income from equities.
_AGENT_SPAN_PREFIXES = (
    "specialist.",      # this sample's specialists
    "agent.",           # the single-agent convention
    "orchestrator.",    # the entry point
    "subagent.",        # common in hierarchical frameworks
    "worker.",          # common in supervisor/worker frameworks
)

# Span-name remainders that name the request rather than the agent, so they must
# not become the agent's name.
_GENERIC_SPAN_REMAINDERS = ("eval_request", "request", "invoke", "run", "call")


def _agent_name_from_span(name: str) -> str | None:
    """Return the agent this span belongs to, if the span starts an agent."""
    lowered = str(name or "").strip().lower()
    for prefix in _AGENT_SPAN_PREFIXES:
        if lowered.startswith(prefix):
            remainder = lowered[len(prefix):].strip(" :.-")
            if prefix == "orchestrator.":
                return "orchestrator"
            if remainder in _GENERIC_SPAN_REMAINDERS:
                # e.g. "agent.eval_request" names the request, not the agent.
                return prefix.rstrip(".")
            return remainder or prefix.rstrip(".")
    return None


def _owning_agent(observation: dict, by_id: dict, agent_of: dict) -> str | None:
    """Walk up the parent chain to the nearest agent-owning span."""
    seen = set()
    current = observation
    while current is not None:
        oid = current.get("id")
        if oid in seen:            # defensive: malformed parent cycle
            return None
        seen.add(oid)
        if oid in agent_of:
            return agent_of[oid]
        current = by_id.get(current.get("parentObservationId"))
    return None


def _context_from_text(
    text: str,
    fields: Iterable[str],
    values: dict | None = None,
) -> dict:
    """Which of `fields` actually reached the next agent, and how it was detected.

    Two signals, strongest first:

    1. VALUE match. When the scenario declares the value a field should carry
       (``handoff_values``), the field counts as crossed if that value appears in
       what was passed. This is the signal that means something: it says the
       identifier itself arrived.
    2. NAME match. Otherwise fall back to looking for the field name, or its
       space-separated form, in the text.

    Why the value signal was added: name matching alone measures whether the
    upstream agent's prose happens to use our snake_case field names, which is a
    naming coincidence rather than information transfer. Measured on a real trace,
    the orchestrator handed the fixed income specialist "Why did trade TRD-FI-03
    fail its pre-trade risk check?" -- the trade identifier plainly crossed, yet
    ``trade_id`` scored as absent because the literal string "trade_id" was not in
    the sentence. Another scenario scored 0.33 only because "notional" happens to
    be an ordinary English word. The metric had gone from unfailable to unpassable
    without ever measuring the handoff.

    Values are still ground truth from the dataset rather than anything the agent
    reports about itself, so this does not reintroduce self-reporting.
    """
    haystack = str(text or "").lower()
    declared = {str(k): v for k, v in (values or {}).items()}
    found: dict[str, str] = {}
    for field_name in fields:
        key = str(field_name)
        expected = declared.get(key)
        if expected is not None and str(expected).strip():
            if str(expected).strip().lower() in haystack:
                found[key] = "value"
                continue
        needle = key.lower().replace("_", " ")
        if key.lower() in haystack or needle in haystack:
            found[key] = "name"
    return found


def build_multi_agent_trajectory_from_trace(
    trace: dict,
    *,
    task: str,
    final_output: str,
    handoff_fields: Iterable[str] = (),
    handoff_values: dict | None = None,
    known_tool_names: Iterable[str] = (),
) -> tuple[dict, SpanMapping]:
    """Reconstruct a multi-agent trajectory from one shared trace.

    ``handoff_values`` optionally maps a handoff field to the value it should
    carry, which lets a handoff be judged on whether the identifier itself
    crossed rather than on whether the upstream agent's wording happened to
    include our field name. See ``_context_from_text``.

    Returns a dict shaped for eval.models.trajectories.MultiAgentTrajectory, plus
    the span diagnostics. Raises NoToolSpans when no agent made an observable tool
    call, for the same reason the single-agent path does: an empty trajectory
    scored as a result is worse than a reported integration gap.
    """
    observations = [o for o in (trace.get("observations") or []) if isinstance(o, dict)]
    by_id = {o.get("id"): o for o in observations}

    # Which spans start an agent, and what that agent is called.
    agent_of = {}
    for o in observations:
        agent = _agent_name_from_span(o.get("name"))
        if agent:
            agent_of[o.get("id")] = agent

    mapping = SpanMapping(total_spans=len(observations))

    # Bucket the tool spans by owning agent.
    per_agent_spans: dict[str, list[dict]] = {}
    for o in observations:
        attrs = _attrs(o)
        tool, how = _tool_name_from_span(o, attrs, {str(n) for n in known_tool_names if n})
        if not (tool and how):
            continue
        owner = _owning_agent(o, by_id, agent_of) or "unattributed"
        per_agent_spans.setdefault(owner, []).append(o)

    agent_trajectories: dict[str, dict] = {}
    total_latency = 0.0
    # Every agent that OPENED A SPAN is reported, including one that made no tool
    # call. Such an agent used to be dropped, which produced the self-contradictory
    # result "agents observed: ['orchestrator'], handoffs: 1" -- the specialist had
    # plainly run and received the handoff, but vanished from the report because it
    # called nothing. That is the most interesting finding a coordination
    # evaluation can produce (a specialist that was delegated to and did no work),
    # so hiding it was exactly backwards.
    #
    # `success` is now derived from whether the agent actually did something,
    # replacing a hardcoded True that made every agent's task_completion 1.0.
    for agent in sorted(set(agent_of.values()) | set(per_agent_spans)):
        spans = per_agent_spans.get(agent, [])
        steps, agent_mapping = extract_tool_steps(spans, known_tool_names=known_tool_names)
        latency = sum(s["latency_ms"] for s in steps)
        total_latency += latency
        agent_trajectories[agent] = {
            "task": task,
            "steps": steps,
            "final_output": "",
            "total_latency_ms": round(latency, 1),
            "success": bool(steps),
            "observed_tools": [s["action"] for s in steps],
        }
        mapping.tool_spans += agent_mapping.tool_spans
        for k, v in agent_mapping.matched_by.items():
            mapping.matched_by[k] = mapping.matched_by.get(k, 0) + v

    # The phase is still only meaningful if SOMETHING was observed doing work.
    if not any(t["steps"] for t in agent_trajectories.values()):
        agent_trajectories = {}

    if not agent_trajectories:
        for o in observations:
            n = str(o.get("name") or "?")
            if n not in mapping.unmapped_span_names:
                mapping.unmapped_span_names.append(n)
        raise NoToolSpans(
            "no agent in this trace made an observable tool call, so coordination "
            "cannot be evaluated. This is an instrumentation gap, not a finding "
            f"about the agents. Diagnostics: {mapping.summary()}",
            mapping,
        )

    if mapping.matched_by:
        mapping.convention = max(mapping.matched_by.items(), key=lambda kv: kv[1])[0]

    # Handoffs: every downstream agent span is work passed to it by its caller.
    fields = [str(f) for f in handoff_fields if f]
    handoffs = []
    for o in observations:
        agent = agent_of.get(o.get("id"))
        if not agent or agent == "orchestrator":
            continue
        parent_agent = None
        parent = by_id.get(o.get("parentObservationId"))
        while parent is not None:
            candidate = agent_of.get(parent.get("id"))
            if candidate and candidate != agent:
                parent_agent = candidate
                break
            parent = by_id.get(parent.get("parentObservationId"))
        if not parent_agent:
            continue

        attrs = _attrs(o)
        passed_text = _first(attrs, "agent.prompt", "prompt", "input", "input.prompt") or ""
        handoffs.append({
            "from_agent": parent_agent,
            "to_agent": agent,
            "context_passed": _context_from_text(passed_text, fields, handoff_values),
            "context_expected": {f: None for f in fields},
            "latency_ms": _latency_ms(o),
        })

    return (
        {
            "task": task,
            "agent_trajectories": agent_trajectories,
            "handoffs": handoffs,
            "final_output": (final_output or "")[:800],
            "total_latency_ms": round(total_latency, 1),
            "success": bool(agent_trajectories),
            "agents_observed": sorted(agent_trajectories.keys()),
            # Named separately because "ran but called nothing" is a finding, and
            # it is invisible if it only shows up as an absent trajectory.
            "agents_without_tool_calls": sorted(
                a for a, t in agent_trajectories.items() if not t["steps"]
            ),
            "trajectory_source": f"telemetry:{mapping.convention}",
        },
        mapping,
    )
