# Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
# SPDX-License-Identifier: MIT-0
"""Evaluation dataset models."""

from datetime import datetime
from typing import Any

from pydantic import BaseModel, ConfigDict, Field

from .enums import SystemType


class AgentScenario(BaseModel):
    """Test case for single-agent evaluation."""

    model_config = ConfigDict(populate_by_name=True)

    task: str
    expected_tools: list[str] = Field(alias="expectedTools")
    expected_params: dict[str, dict[str, Any]] = Field(alias="expectedParams")
    optimal_steps: int = Field(alias="optimalSteps")
    milestones: list[str] | None = None
    expected_result: str | None = Field(None, alias="expectedResult")


class MultiAgentScenario(AgentScenario):
    """Test case for multi-agent evaluation, extending AgentScenario."""

    agent_roles: dict[str, str] = Field(alias="agentRoles")
    expected_delegation: dict[str, str] = Field(alias="expectedDelegation")
    expected_handoff_context: list[str] = Field(alias="expectedHandoffContext")


class EvaluationRecord(BaseModel):
    """A single record in an evaluation dataset."""

    model_config = ConfigDict(populate_by_name=True)

    prompt: str
    reference_response: str | None = Field(None, alias="referenceResponse")
    contexts: list[str] | None = None
    scenario: AgentScenario | None = None
    multi_agent_scenario: MultiAgentScenario | None = Field(
        None, alias="multiAgentScenario"
    )
    metadata: dict[str, Any] | None = None


class EvaluationDataset(BaseModel):
    """A structured collection of evaluation records."""

    model_config = ConfigDict(populate_by_name=True)

    id: str
    file_path: str
    record_count: int
    dataset_type: SystemType
    load_timestamp: datetime
    records: list[EvaluationRecord]
