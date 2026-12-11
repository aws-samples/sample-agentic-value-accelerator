# Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
# SPDX-License-Identifier: MIT-0
"""Strands agent adapter — fully implemented for AWS/Bedrock-based agents.

Tracing is built into the adapter — every execute() call emits a parent
span with child spans for each tool call, producing a timeline of every
decision the agent made. Spans are exported only when an OTLP endpoint is
configured; the agent's prompts, responses, and costs are captured in
Langfuse regardless.
"""

from __future__ import annotations

import json
import logging
import time
from typing import Any

from eval.models import AgentStep, AgentTrajectory
from eval.telemetry.setup import get_tracer

from .agent_base import AgentAdapter

logger = logging.getLogger(__name__)


class StrandsAgentAdapter(AgentAdapter):
    """Adapter that wraps a Strands SDK agent and captures its execution as an AgentTrajectory.

    Parameters
    ----------
    agent:
        A Strands ``Agent`` instance (or any callable that accepts a prompt string
        and returns a result with ``tool_use`` / ``message`` information).
    model_id:
        Optional model identifier for logging and reporting purposes.
    """

    def __init__(self, agent: Any, model_id: str | None = None) -> None:
        self.agent = agent
        self.model_id = model_id

    # ------------------------------------------------------------------
    # Public interface
    # ------------------------------------------------------------------

    async def execute(self, task: str, params: dict | None = None) -> AgentTrajectory:
        """Run the Strands agent on *task* and return an ``AgentTrajectory``.

        Emits a parent span for the full agent execution, with child spans
        for each tool call — producing a nested timeline.
        """
        from opentelemetry.trace import StatusCode

        tracer = get_tracer()
        agent_name = self.model_id or type(self.agent).__name__

        with tracer.start_as_current_span(
            f"agent.execute.{agent_name}",
            attributes={
                "agent.name": agent_name,
                "agent.task": task[:500],
                "agent.type": "single",
            },
        ) as parent_span:
            steps: list[AgentStep] = []
            final_output = ""
            success = True
            total_start = time.perf_counter()

            try:
                step_start = time.perf_counter()
                result = self.agent(task)
                step_elapsed_ms = (time.perf_counter() - step_start) * 1000

                final_output = str(result)

                # Walk the agent's message history to capture tool-use steps.
                messages = getattr(self.agent, "messages", []) or []
                step_number = 1
                for message in messages:
                    content_blocks = message.get("content", [])
                    if not isinstance(content_blocks, list):
                        continue
                    for block in content_blocks:
                        if isinstance(block, dict) and "toolUse" in block:
                            tool_use = block["toolUse"]
                            tool_result = self._find_tool_result(
                                messages, tool_use.get("toolUseId", "")
                            )
                            error = self._extract_error(tool_result)

                            # Child span for each tool call
                            with tracer.start_as_current_span(
                                f"agent.tool.{tool_use.get('name', 'unknown')}",
                                attributes={
                                    "agent.tool.name": tool_use.get("name", "unknown"),
                                    "agent.tool.step_number": step_number,
                                    "agent.tool.has_error": error is not None,
                                },
                            ) as tool_span:
                                params_str = json.dumps(tool_use.get("input", {}), default=str)
                                if len(params_str) <= 1000:
                                    tool_span.set_attribute("agent.tool.parameters", params_str)
                                if tool_result is not None:
                                    result_str = json.dumps(tool_result, default=str)[:1000]
                                    tool_span.set_attribute("agent.tool.result", result_str)
                                if error:
                                    tool_span.set_status(StatusCode.ERROR, error)
                                    tool_span.set_attribute("agent.tool.error", error)
                                else:
                                    tool_span.set_status(StatusCode.OK)

                            steps.append(
                                AgentStep(
                                    step_number=step_number,
                                    action=tool_use.get("name", "unknown"),
                                    parameters=tool_use.get("input", {}),
                                    result=tool_result,
                                    latency_ms=step_elapsed_ms / max(len(messages), 1),
                                    error=error,
                                )
                            )
                            step_number += 1

            except Exception as exc:
                logger.exception("Strands agent execution failed for task: %s", task)
                success = False
                final_output = str(exc)
                steps.append(
                    AgentStep(
                        step_number=len(steps) + 1,
                        action="agent_error",
                        parameters={"task": task},
                        result=None,
                        latency_ms=0.0,
                        error=str(exc),
                    )
                )

            total_latency_ms = (time.perf_counter() - total_start) * 1000

            trajectory = AgentTrajectory(
                task=task,
                steps=steps,
                final_output=final_output,
                total_latency_ms=total_latency_ms,
                success=success,
            )

            # Enrich parent span with trajectory summary
            parent_span.set_attribute("agent.success", success)
            parent_span.set_attribute("agent.total_steps", len(steps))
            parent_span.set_attribute("agent.total_latency_ms", round(total_latency_ms, 2))
            parent_span.set_attribute("agent.final_output", final_output[:500])
            parent_span.set_attribute("verdict", "PASS" if success else "FAIL")

            if success:
                parent_span.set_status(StatusCode.OK)
            else:
                parent_span.set_status(StatusCode.ERROR, "Agent execution failed")

            return trajectory

    async def validate_connection(self) -> bool:
        """Return ``True`` if the agent object is not ``None``."""
        return self.agent is not None

    # ------------------------------------------------------------------
    # Internal helpers
    # ------------------------------------------------------------------

    @staticmethod
    def _find_tool_result(messages: list[dict], tool_use_id: str) -> Any:
        """Search *messages* for the ``toolResult`` matching *tool_use_id*.

        Returns the full ``toolResult`` dict so that callers can inspect
        both the ``status`` field (for error detection) and the ``content``.
        """
        for msg in messages:
            for block in msg.get("content", []):
                if isinstance(block, dict) and "toolResult" in block:
                    tr = block["toolResult"]
                    if tr.get("toolUseId") == tool_use_id:
                        return tr
        return None

    @staticmethod
    def _extract_error(tool_result: Any) -> str | None:
        """Return an error string if the tool result indicates a failure."""
        if isinstance(tool_result, dict) and tool_result.get("status") == "error":
            content = tool_result.get("content", "")
            if isinstance(content, list):
                texts = [b.get("text", "") for b in content if isinstance(b, dict)]
                return "; ".join(t for t in texts if t) or "tool error"
            return str(content) or "tool error"
        return None
