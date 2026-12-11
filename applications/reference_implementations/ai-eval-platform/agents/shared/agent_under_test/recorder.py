# Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
# SPDX-License-Identifier: MIT-0
"""Observed tool-call capture for trajectory scoring.

WHY THIS EXISTS
---------------
Phase 4 claims to prove that an agent genuinely called a tool rather than
claiming to. That claim only holds if the scored trajectory is *observed*.

Earlier, Phases 4 and 5 invoked the agent for real and then built the step list
from the scenario's ``expected_tools``, calling each tool directly to obtain a
result. A trajectory built that way shows ``run_risk_check`` as called whether
or not the agent called it — which inverts the entire argument. The root cause
was that Strands does not surface a structured trajectory from ``Agent.__call__``.

This module solves it at the tool boundary instead. Each Strands tool is
unwrapped to its plain function, re-wrapped with a recording shim, and
re-decorated with ``@tool``. The regenerated ``tool_spec`` is byte-identical to
the original, so the model sees exactly the same tool surface and behaviour is
unchanged. The only difference is that every invocation the model actually makes
is appended to a list, in order, with its real arguments and real return value.

USAGE
-----
    recorder = ToolCallRecorder()
    tools = recorder.wrap_all(ALL_TOOLS)
    agent = Agent(model=..., tools=tools, system_prompt=SYSTEM_PROMPT)

    recorder.reset()
    agent("Run a risk check on TRD-FI-03")
    steps = recorder.steps()   # what the agent ACTUALLY did, in order
"""

from __future__ import annotations

import functools
import time
from typing import Any

from strands import tool


class ToolCallRecorder:
    """Records the tool calls an agent actually makes, in invocation order.

    Not thread-safe by design. The orchestrator runs scenarios sequentially and
    calls :meth:`reset` between them, which keeps the recorded list scoped to a
    single scenario. If scenarios are ever parallelised, give each one its own
    recorder instance rather than sharing this one.
    """

    def __init__(self) -> None:
        self._calls: list[dict[str, Any]] = []

    # -- recording ---------------------------------------------------------
    def reset(self) -> None:
        """Clear recorded calls. Call this before each scenario."""
        self._calls = []

    def _record(self, name: str, args: tuple, kwargs: dict, result: Any, latency_ms: float) -> None:
        # Positional args are normalised into a dict when possible so the
        # persisted trajectory has stable, named parameters regardless of how
        # the model chose to pass them.
        params: dict[str, Any] = dict(kwargs)
        if args:
            params.setdefault("_positional", [_safe(a) for a in args])
        self._calls.append({
            "tool": name,
            "parameters": params,
            "result": _safe(result),
            "latency_ms": round(latency_ms, 1),
        })

    # -- wrapping ----------------------------------------------------------
    def wrap(self, decorated_tool: Any) -> Any:
        """Wrap one Strands tool so its invocations are recorded.

        Unwraps to the original function, adds the shim, and re-decorates. The
        resulting ``tool_spec`` matches the input tool exactly.
        """
        original = getattr(decorated_tool, "__wrapped__", None)
        name = getattr(decorated_tool, "tool_name", getattr(decorated_tool, "__name__", "unknown"))
        if original is None:
            # Not a Strands-decorated tool (or a future version changed the
            # internals). Return it untouched rather than breaking the agent —
            # the trajectory will simply be missing this tool's calls.
            return decorated_tool

        recorder = self

        @functools.wraps(original)
        def shim(*args, **kwargs):
            started = time.perf_counter()
            try:
                result = original(*args, **kwargs)
            except Exception as exc:  # record failures too; they are evidence
                latency_ms = (time.perf_counter() - started) * 1000
                recorder._record(name, args, kwargs, {"error": str(exc)[:200]}, latency_ms)
                raise
            latency_ms = (time.perf_counter() - started) * 1000
            recorder._record(name, args, kwargs, result, latency_ms)
            return result

        return tool(shim)

    def wrap_all(self, tools: list) -> list:
        """Wrap a list of Strands tools, preserving order."""
        return [self.wrap(t) for t in tools]

    # -- reading -----------------------------------------------------------
    @property
    def calls(self) -> list[dict[str, Any]]:
        """Raw recorded calls."""
        return list(self._calls)

    def tool_names(self) -> list[str]:
        """Tool names in the order the agent invoked them."""
        return [c["tool"] for c in self._calls]

    def steps(self) -> list[dict[str, Any]]:
        """Recorded calls as numbered trajectory steps for persistence."""
        return [
            {
                "step_number": i,
                "action": c["tool"],
                "parameters": c["parameters"],
                "result": c["result"],
                "latency_ms": c["latency_ms"],
                "error": c["result"].get("error") if isinstance(c["result"], dict) else None,
            }
            for i, c in enumerate(self._calls, start=1)
        ]


def _safe(value: Any) -> Any:
    """Coerce a tool result into something JSON/DynamoDB friendly."""
    if isinstance(value, (str, int, float, bool)) or value is None:
        return value
    if isinstance(value, dict):
        return {str(k): _safe(v) for k, v in value.items()}
    if isinstance(value, (list, tuple)):
        return [_safe(v) for v in value]
    return str(value)
