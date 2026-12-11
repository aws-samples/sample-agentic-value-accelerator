# Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
# SPDX-License-Identifier: MIT-0
"""Evaluation result models."""

from datetime import datetime
from typing import Any

from pydantic import BaseModel, ConfigDict, Field

from .enums import SystemType


class MetricScore(BaseModel):
    """Aggregate and per-sample scores for a single metric."""

    model_config = ConfigDict(populate_by_name=True)

    name: str
    per_sample: list[float]
    mean: float
    median: float
    min_val: float = Field(alias="min")
    max_val: float = Field(alias="max")
    std_dev: float


class JudgeScore(BaseModel):
    """LLM-as-judge score for a single dimension."""

    model_config = ConfigDict(populate_by_name=True)

    dimension: str
    score: float
    explanation: str


class AgentEvalResult(BaseModel):
    """Evaluation results for a single agent trajectory."""

    model_config = ConfigDict(populate_by_name=True)

    scenario_task: str
    # Trajectory metrics
    task_completion: float
    tool_selection_accuracy: float
    tool_parameter_accuracy: float
    trajectory_efficiency: float
    error_recovery_rate: float
    goal_drift: float
    reasoning_quality: float
    # Result metrics (final output quality)
    result_correctness: float | None = None
    result_relevance: float | None = None
    # Latency metrics
    total_latency_ms: float
    per_step_latency: list[float]
    total_steps: int
    error_count: int


class MultiAgentEvalResult(BaseModel):
    """Evaluation results for a multi-agent system execution."""

    model_config = ConfigDict(populate_by_name=True)

    scenario_task: str
    end_to_end_success: float
    handoff_quality: float
    coordination_efficiency: float
    delegation_accuracy: float
    redundancy_rate: float
    failure_cascade_rate: float
    role_adherence: float
    bottleneck_agent: str
    per_agent_results: dict[str, AgentEvalResult]
    total_latency_ms: float
    total_steps_all_agents: int


class EvaluationJobRecord(BaseModel):
    """Persisted record of a completed evaluation job."""

    model_config = ConfigDict(populate_by_name=True)

    job_id: str
    system_type: SystemType
    system_id: str
    dataset_id: str
    timestamp: datetime
    metric_scores: list[MetricScore]
    judge_scores: list[JudgeScore] | None = None
    agent_results: list[AgentEvalResult] | None = None
    multi_agent_results: list[MultiAgentEvalResult] | None = None
    config: dict[str, Any]
    pass_fail: bool | None = None


class EvaluationReport(BaseModel):
    """Consolidated report combining results from all evaluation phases."""

    model_config = ConfigDict(populate_by_name=True)

    job_id: str
    system_type: SystemType
    system_id: str
    dataset_id: str
    timestamp: datetime
    metric_scores: list[MetricScore]
    judge_scores: list[JudgeScore] | None = None
    rag_scores: dict[str, MetricScore] | None = None
    agent_results: list[AgentEvalResult] | None = None
    multi_agent_results: list[MultiAgentEvalResult] | None = None
    comparison: dict[str, Any] | None = None
    pass_fail: bool | None = None
    total_execution_time_ms: float
    per_phase_execution_times: dict[str, float] | None = None
    total_inference_count: int
