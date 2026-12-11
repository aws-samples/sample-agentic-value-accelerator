# Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
# SPDX-License-Identifier: MIT-0
"""Configuration models for the evaluation platform."""

from typing import Any

from pydantic import BaseModel, ConfigDict, Field

from .enums import SystemType


class ThresholdConfig(BaseModel):
    """Threshold configuration for regression detection and gating."""

    model_config = ConfigDict(populate_by_name=True)

    default_degradation_pct: float = 5.0
    metric_overrides: dict[str, float] = Field(default_factory=dict)
    task_completion_min: float = 0.90
    goal_drift_max: float = 0.15
    handoff_quality_min: float = 0.85
    tool_accuracy_min: float = 0.90


class AdapterConfig(BaseModel):
    """Configuration for a model or agent adapter."""

    model_config = ConfigDict(populate_by_name=True)

    adapter_type: str
    model_id: str | None = None
    endpoint: str | None = None
    params: dict[str, Any] = Field(default_factory=dict)


class PhaseConfig(BaseModel):
    """Configuration for a single evaluation phase."""

    model_config = ConfigDict(populate_by_name=True)

    name: str
    metrics: list[str]
    thresholds: ThresholdConfig | None = None


class PipelineConfig(BaseModel):
    """Configuration for a multi-phase evaluation pipeline."""

    model_config = ConfigDict(populate_by_name=True)

    system_type: SystemType
    adapter: AdapterConfig
    dataset_path: str
    phases: list[PhaseConfig]
    output_path: str | None = None
    output_format: str = "json"
    timeout_seconds: int = 600


class MonitorConfig(BaseModel):
    """Configuration for continuous production monitoring."""

    model_config = ConfigDict(populate_by_name=True)

    sample_rate: float = 0.05
    window_minutes: int = 60
    cloudwatch_namespace: str = "AI/Evaluations"
    alert_channels: list[str] = Field(default_factory=list)


class GateConfig(BaseModel):
    """Configuration for CI/CD evaluation gate."""

    model_config = ConfigDict(populate_by_name=True)

    suite: str
    dataset_path: str
    thresholds: ThresholdConfig
    timeout_seconds: int = 600
