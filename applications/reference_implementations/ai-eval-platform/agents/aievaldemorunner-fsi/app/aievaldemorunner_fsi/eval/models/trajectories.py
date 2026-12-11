# Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
# SPDX-License-Identifier: MIT-0
"""Agent and multi-agent trajectory models."""

from typing import Any

from pydantic import BaseModel, ConfigDict


class AgentStep(BaseModel):
    """A single step within an agent trajectory."""

    model_config = ConfigDict(populate_by_name=True)

    step_number: int
    action: str
    parameters: dict[str, Any]
    result: Any
    latency_ms: float
    error: str | None = None


class AgentTrajectory(BaseModel):
    """Ordered record of all steps taken by a single agent during task execution."""

    model_config = ConfigDict(populate_by_name=True)

    task: str
    steps: list[AgentStep]
    final_output: str
    total_latency_ms: float
    success: bool


class AgentHandoff(BaseModel):
    """Record of context transfer between two agents."""

    model_config = ConfigDict(populate_by_name=True)

    from_agent: str
    to_agent: str
    context_passed: dict[str, Any]
    context_expected: dict[str, Any]
    latency_ms: float


class MultiAgentTrajectory(BaseModel):
    """Composite record of a multi-agent system execution."""

    model_config = ConfigDict(populate_by_name=True)

    task: str
    agent_trajectories: dict[str, AgentTrajectory]
    handoffs: list[AgentHandoff]
    final_output: str
    total_latency_ms: float
    success: bool
