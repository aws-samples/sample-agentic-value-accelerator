# Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
# SPDX-License-Identifier: MIT-0
"""Strands multi-agent adapter — implements MultiAgentAdapter ABC.

Wraps a Strands multi-agent system (coordinator + specialists) and captures
the full execution as a MultiAgentTrajectory with handoffs between agents.

Tracing is built in — every execute() call emits a parent span with child
spans for each agent's execution and handoff events.
"""

from __future__ import annotations

import json
import logging
import time
from typing import Any, Callable

from eval.models import (
    AgentHandoff,
    AgentStep,
    AgentTrajectory,
    MultiAgentTrajectory,
)
from eval.telemetry.setup import get_tracer

from .multi_agent_base import MultiAgentAdapter

logger = logging.getLogger(__name__)


class StrandsMultiAgentAdapter(MultiAgentAdapter):
    """Adapter that wraps a Strands multi-agent system and captures execution
    as a ``MultiAgentTrajectory``.

    Parameters
    ----------
    coordinator:
        The coordinator Strands Agent (callable with a prompt string).
    agent_factories:
        Dict mapping agent role names to factory functions that create
        the specialist agents. Used to identify which agent handled what.
    model_id:
        Optional model identifier for logging.
    """

    def __init__(
        self,
        coordinator: Any,
        agent_roles: dict[str, str] | None = None,
        model_id: str | None = None,
    ) -> None:
        self.coordinator = coordinator
        self.agent_roles = agent_roles or {}
        self.model_id = model_id

    async def execute(
        self, task: str, params: dict | None = None
    ) -> MultiAgentTrajectory:
        """Execute the multi-agent system and return a ``MultiAgentTrajectory``.

        Emits a parent span for the full multi-agent execution, with child
        spans for each agent's work and handoff events.
        """
        from opentelemetry.trace import StatusCode

        tracer = get_tracer()
        system_name = self.model_id or "multi-agent-system"

        with tracer.start_as_current_span(
            f"multi_agent.execute.{system_name}",
            attributes={
                "multi_agent.system": system_name,
                "multi_agent.task": task[:500],
                "multi_agent.agent_count": len(self.agent_roles),
                "multi_agent.roles": json.dumps(self.agent_roles),
            },
        ) as parent_span:
            agent_trajectories: dict[str, AgentTrajectory] = {}
            handoffs: list[AgentHandoff] = []
            final_output = ""
            success = True
            total_start = time.perf_counter()

            try:
                # Invoke the coordinator — it delegates to specialists internally
                result = self.coordinator(task)
                final_output = str(result)

                # Walk the coordinator's message history to extract agent delegations
                messages = getattr(self.coordinator, "messages", []) or []
                agent_trajectories, handoffs = self._extract_agent_trajectories(
                    messages, tracer
                )

                # If no sub-agent trajectories were extracted, create one for coordinator
                if not agent_trajectories:
                    coord_steps = self._extract_steps(messages)
                    agent_trajectories["coordinator"] = AgentTrajectory(
                        task=task,
                        steps=coord_steps,
                        final_output=final_output,
                        total_latency_ms=0.0,
                        success=True,
                    )

            except Exception as exc:
                logger.exception("Multi-agent execution failed for task: %s", task)
                success = False
                final_output = str(exc)
                agent_trajectories["coordinator"] = AgentTrajectory(
                    task=task,
                    steps=[
                        AgentStep(
                            step_number=1,
                            action="system_error",
                            parameters={"task": task},
                            result=None,
                            latency_ms=0.0,
                            error=str(exc),
                        )
                    ],
                    final_output=str(exc),
                    total_latency_ms=0.0,
                    success=False,
                )

            total_latency_ms = (time.perf_counter() - total_start) * 1000

            trajectory = MultiAgentTrajectory(
                task=task,
                agent_trajectories=agent_trajectories,
                handoffs=handoffs,
                final_output=final_output,
                total_latency_ms=total_latency_ms,
                success=success,
            )

            # Enrich parent span
            parent_span.set_attribute("multi_agent.success", success)
            parent_span.set_attribute(
                "multi_agent.agents_involved",
                json.dumps(list(agent_trajectories.keys())),
            )
            parent_span.set_attribute("multi_agent.handoff_count", len(handoffs))
            parent_span.set_attribute(
                "multi_agent.total_latency_ms", round(total_latency_ms, 2)
            )
            parent_span.set_attribute(
                "multi_agent.final_output", final_output[:500]
            )
            parent_span.set_attribute("verdict", "PASS" if success else "FAIL")

            if success:
                parent_span.set_status(StatusCode.OK)
            else:
                parent_span.set_status(StatusCode.ERROR, "Multi-agent execution failed")

            return trajectory

    # ------------------------------------------------------------------
    # Internal helpers
    # ------------------------------------------------------------------

    def _extract_agent_trajectories(
        self, messages: list[dict], tracer: Any
    ) -> tuple[dict[str, AgentTrajectory], list[AgentHandoff]]:
        """Extract per-agent trajectories and handoffs from coordinator messages.

        The coordinator delegates via tool calls like ``delegate_to_researcher``
        and ``delegate_to_resolver``. Each delegation becomes a separate agent
        trajectory, and the transition between them becomes a handoff.
        """
        from opentelemetry.trace import StatusCode

        agent_trajectories: dict[str, AgentTrajectory] = {}
        handoffs: list[AgentHandoff] = []
        previous_agent: str | None = None

        for message in messages:
            content_blocks = message.get("content", [])
            if not isinstance(content_blocks, list):
                continue

            for block in content_blocks:
                if not isinstance(block, dict) or "toolUse" not in block:
                    continue

                tool_use = block["toolUse"]
                tool_name = tool_use.get("name", "unknown")
                tool_input = tool_use.get("input", {})
                tool_use_id = tool_use.get("toolUseId", "")

                # Identify agent name from delegation tool
                agent_name = self._identify_agent(tool_name)
                if not agent_name:
                    continue

                # Find the tool result
                tool_result = self._find_tool_result(messages, tool_use_id)
                result_text = self._extract_result_text(tool_result)

                # Create child span for this agent's work
                with tracer.start_as_current_span(
                    f"multi_agent.agent.{agent_name}",
                    attributes={
                        "agent.name": agent_name,
                        "agent.delegation_tool": tool_name,
                        "agent.task": str(tool_input.get("task", ""))[:500],
                    },
                ) as agent_span:
                    agent_span.set_attribute(
                        "agent.output", result_text[:500]
                    )
                    agent_span.set_status(StatusCode.OK)

                # Build trajectory for this agent
                agent_trajectories[agent_name] = AgentTrajectory(
                    task=str(tool_input.get("task", tool_input)),
                    steps=[
                        AgentStep(
                            step_number=1,
                            action=tool_name,
                            parameters=tool_input,
                            result=result_text,
                            latency_ms=0.0,
                            error=None,
                        )
                    ],
                    final_output=result_text,
                    total_latency_ms=0.0,
                    success=True,
                )

                # Record handoff from previous agent
                if previous_agent:
                    handoff = AgentHandoff(
                        from_agent=previous_agent,
                        to_agent=agent_name,
                        context_passed=tool_input,
                        context_expected=tool_input,
                        latency_ms=0.0,
                    )
                    handoffs.append(handoff)

                    with tracer.start_as_current_span(
                        f"multi_agent.handoff.{previous_agent}_to_{agent_name}",
                        attributes={
                            "handoff.from": previous_agent,
                            "handoff.to": agent_name,
                            "handoff.context_keys": json.dumps(
                                list(tool_input.keys())
                            ),
                        },
                    ) as handoff_span:
                        handoff_span.set_status(StatusCode.OK)

                previous_agent = agent_name

        return agent_trajectories, handoffs

    @staticmethod
    def _identify_agent(tool_name: str) -> str | None:
        """Map a delegation tool name to an agent role name."""
        mapping = {
            "delegate_to_researcher": "researcher",
            "delegate_to_resolver": "resolver",
            "delegate_to_analyst": "analyst",
            "delegate_to_reporter": "reporter",
        }
        return mapping.get(tool_name)

    @staticmethod
    def _find_tool_result(messages: list[dict], tool_use_id: str) -> Any:
        """Find the toolResult matching a toolUseId."""
        for msg in messages:
            for block in msg.get("content", []):
                if isinstance(block, dict) and "toolResult" in block:
                    tr = block["toolResult"]
                    if tr.get("toolUseId") == tool_use_id:
                        return tr
        return None

    @staticmethod
    def _extract_result_text(tool_result: Any) -> str:
        """Extract text from a tool result."""
        if tool_result is None:
            return ""
        if isinstance(tool_result, dict):
            content = tool_result.get("content", [])
            if isinstance(content, list):
                texts = [
                    b.get("text", "")
                    for b in content
                    if isinstance(b, dict)
                ]
                return " ".join(t for t in texts if t)
            return str(content)
        return str(tool_result)

    @staticmethod
    def _extract_steps(messages: list[dict]) -> list[AgentStep]:
        """Extract AgentSteps from raw message history."""
        steps: list[AgentStep] = []
        step_number = 1
        for message in messages:
            content_blocks = message.get("content", [])
            if not isinstance(content_blocks, list):
                continue
            for block in content_blocks:
                if isinstance(block, dict) and "toolUse" in block:
                    tool_use = block["toolUse"]
                    steps.append(
                        AgentStep(
                            step_number=step_number,
                            action=tool_use.get("name", "unknown"),
                            parameters=tool_use.get("input", {}),
                            result=None,
                            latency_ms=0.0,
                            error=None,
                        )
                    )
                    step_number += 1
        return steps
