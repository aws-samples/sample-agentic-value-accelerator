"""Govern LLM Quality — custom CloudWatch metrics for LLM output quality monitoring.

This module defines the data models for publishing and reading LLM quality metrics
to/from CloudWatch. Covers key quality dimensions: groundedness, relevance, coherence,
harmful/refusal rates, latency, token efficiency, and citation accuracy.

Works with a custom CloudWatch namespace (AVA/LLMQuality) rather than AWS-managed
metrics — you publish these from a Lambda post-processor or evaluation harness.
Includes anomaly detection alarms and a pre-built dashboard for governance visibility.
"""

from __future__ import annotations

from datetime import datetime
from enum import Enum
from typing import List, Optional

from pydantic import BaseModel, Field


class LlmQualityDimension(str, Enum):
    """Quality dimensions tracked for LLM outputs."""

    GROUNDEDNESS = "groundedness"
    RELEVANCE = "relevance"
    COHERENCE = "coherence"
    HARMFUL_RATE = "harmful_rate"
    REFUSAL_RATE = "refusal_rate"
    LATENCY_P99 = "latency_p99"
    TOKENS_PER_RESPONSE = "tokens_per_response"
    CITATION_ACCURACY = "citation_accuracy"


# Display metadata for each dimension
_DIMENSION_METADATA = {
    LlmQualityDimension.GROUNDEDNESS: (
        "Groundedness",
        "How well responses are grounded in provided context",
        "Percent",
        0.0,
        100.0,
    ),
    LlmQualityDimension.RELEVANCE: (
        "Relevance",
        "How relevant responses are to user queries",
        "Percent",
        0.0,
        100.0,
    ),
    LlmQualityDimension.COHERENCE: (
        "Coherence",
        "Logical consistency and clarity of responses",
        "Percent",
        0.0,
        100.0,
    ),
    LlmQualityDimension.HARMFUL_RATE: (
        "Harmful Rate",
        "Percentage of responses flagged as harmful",
        "Percent",
        0.0,
        100.0,
    ),
    LlmQualityDimension.REFUSAL_RATE: (
        "Refusal Rate",
        "Percentage of requests refused by the model",
        "Percent",
        0.0,
        100.0,
    ),
    LlmQualityDimension.LATENCY_P99: (
        "Latency (P99)",
        "99th percentile response latency",
        "Milliseconds",
        0.0,
        30000.0,
    ),
    LlmQualityDimension.TOKENS_PER_RESPONSE: (
        "Tokens per Response",
        "Average token count in responses",
        "Count",
        0.0,
        8000.0,
    ),
    LlmQualityDimension.CITATION_ACCURACY: (
        "Citation Accuracy",
        "Accuracy of citations/references in responses",
        "Percent",
        0.0,
        100.0,
    ),
}


def get_dimension_metadata(dim: LlmQualityDimension) -> dict:
    """Return display metadata for a dimension."""
    label, description, unit, min_val, max_val = _DIMENSION_METADATA[dim]
    return {
        "label": label,
        "description": description,
        "unit": unit,
        "min_value": min_val,
        "max_value": max_val,
    }


class LlmQualityMetric(BaseModel):
    """A single LLM quality metric data point.

    EVERY instance of this model is a MEASURED CloudWatch datapoint. A dimension with
    no datapoint is OMITTED from `LlmQualitySnapshot.metrics` and named in
    `unmeasured_dimensions` instead -- it is never emitted with a stand-in value.
    See the `LlmQualitySnapshot` docstring for the defect that earned that rule.
    """

    # `model_id` is an AI model identifier (a Bedrock modelId) - meaningful domain
    # vocabulary, not a pydantic internal. Pydantic reserves the `model_` prefix, so
    # the namespace guard is disabled deliberately; renaming the field would break
    # the API contract the frontend reads.
    model_config = {"protected_namespaces": ()}

    dimension: LlmQualityDimension
    value: float = Field(..., description="The metric value")
    unit: str = Field(..., description="CloudWatch unit (Percent, Milliseconds, Count)")
    model_id: Optional[str] = Field(None, description="Model ID (e.g., anthropic.claude-3)")
    use_case: Optional[str] = Field(None, description="Use case tag (e.g., customer-support)")
    timestamp: datetime = Field(..., description="When the metric was recorded")
    #: The CloudWatch MetricName this value was read from. Published so a reader can
    #: re-run the read, and so an absence can be stated as "no datapoint for <name>"
    #: rather than as a bare missing dimension.
    metric_name: Optional[str] = Field(None, description="CloudWatch MetricName read")
    #: Seconds between `timestamp` and the moment of the read. A dimension can be
    #: genuinely measured and badly STALE at the same time, and those are different
    #: claims: measured 2026-11-16, relevance_score and coherence_score last published
    #: 2026-11-15T13:15Z (~31h earlier) while groundedness_score and harmful_rate were
    #: current to the minute. Without this field all four read as "now".
    age_seconds: Optional[int] = Field(None, description="Age of the datapoint at read time")


class LlmQualitySnapshot(BaseModel):
    """Current values for the LLM quality dimensions THAT WERE MEASURED.

    ── WHY `metrics` IS NOT TOTAL OVER `LlmQualityDimension` ────────────────────────────
    It used to be, and that was a live honesty defect. `_fetch_current_metrics` set ONE
    `has_real_data` boolean across eight dimensions, so a single dimension with a
    datapoint published `live: true` for the whole snapshot -- while the dimensions with
    NO datapoint were filled in from a module-level `_MOCK_VALUES` table and emitted
    alongside the real ones, indistinguishable.

    Measured by driving `GET /api/v1/govern/llm-quality/metrics` on 2026-11-16: the
    response carried `live: true` and EIGHT dimensions when the `AVA/LLMQuality`
    namespace holds FOUR metrics, of which only two were publishing. So
    `relevance: 92.3` and `coherence: 89.1` (both verbatim `_MOCK_VALUES` entries, against
    real CloudWatch values of 98.74 and 98.62) reached the UI under a Live badge. The
    only tell was the timestamp shape: measured dimensions carried a CloudWatch bucket
    boundary, invented ones carried `utcnow()`.

    So the rule is structural rather than a matter of discipline: an unmeasured dimension
    has NO `LlmQualityMetric` to render, which is why the four list fields below exist.
    `measured + unmeasured == the dimensions asked for`, and a consumer that iterates
    `metrics` cannot reach a value that was not read from CloudWatch.
    """

    metrics: List[LlmQualityMetric] = Field(default_factory=list)
    period_minutes: int = Field(5, description="Aggregation period in minutes")
    #: The CloudWatch namespace read. Published so the surface can name it.
    namespace: str = Field("AVA/LLMQuality", description="CloudWatch namespace read")
    #: Dimensions that returned a datapoint. Exactly the dimensions in `metrics`.
    measured_dimensions: List[LlmQualityDimension] = Field(default_factory=list)
    #: Dimensions asked for that returned NO datapoint in the window. These have no
    #: entry in `metrics` at all. Render them as unmeasured, never as 0.
    unmeasured_dimensions: List[LlmQualityDimension] = Field(default_factory=list)
    #: Measured dimensions whose newest datapoint is older than `stale_after_seconds`.
    #: A SUBSET of `measured_dimensions`, not a third bucket.
    stale_dimensions: List[LlmQualityDimension] = Field(default_factory=list)
    stale_after_seconds: int = Field(3600, description="Staleness horizon for the field above")
    live: bool = Field(..., description="True if from real CloudWatch data")
    source: str = Field(..., description="Data source identifier")
    note: Optional[str] = Field(None, description="Status message or caveat")


class LlmQualityDatapoint(BaseModel):
    """A single datapoint in a time series."""

    timestamp: str = Field(..., description="ISO8601 timestamp")
    value: float = Field(..., description="Metric value at this point")
    unit: str = Field("", description="CloudWatch unit")


class LlmQualityTrend(BaseModel):
    """Time series for a specific quality dimension.

    `datapoints` is EMPTY when the series does not exist in CloudWatch. It used to be
    filled by `_generate_mock_trend`, which built 24 points from `random.uniform` --
    so two successive reads of the same window returned different "history", and the
    series was not even reproducible, let alone measured. `live: false` with an empty
    list and a note naming the MetricName that was looked up is the honest shape: the
    caller cannot plot a fabricated line, and it is told what to go and publish.
    """

    dimension: LlmQualityDimension
    label: str = Field("", description="Human-friendly dimension label")
    datapoints: List[LlmQualityDatapoint] = Field(default_factory=list)
    period_hours: int = Field(24, description="Trend window in hours")
    #: The CloudWatch MetricName queried, present on the empty/absent arm too so the
    #: surface can say WHICH series is missing rather than that "the trend" is missing.
    metric_name: Optional[str] = Field(None, description="CloudWatch MetricName queried")
    live: bool = Field(..., description="True if from real CloudWatch data")
    source: str = Field("", description="Data source identifier")
    note: Optional[str] = Field(None, description="Status message or caveat")


class LlmMonitoringStatus(BaseModel):
    """Status of LLM quality monitoring infrastructure."""

    guardrail_monitoring_active: bool = Field(
        False, description="True if guardrails with grounding checks exist"
    )
    custom_metrics_active: bool = Field(
        False, description="True if custom metrics exist in AVA/LLMQuality namespace"
    )
    active_alarms: List[str] = Field(default_factory=list, description="All LLM quality alarms")
    alarms_in_alarm: List[str] = Field(default_factory=list, description="Alarms currently firing")
    dashboard_deployed: bool = Field(False, description="True if AVA-LLM-Quality dashboard exists")
    namespace: str = Field("AVA/LLMQuality", description="CloudWatch namespace for metrics")
    live: bool = Field(..., description="True if status was fetched from AWS")
    source: str = Field(..., description="Data source identifier")
    note: Optional[str] = Field(None, description="Status message or caveat")


class PublishMetricsResponse(BaseModel):
    """Response from publishing metrics."""

    published: int = Field(..., description="Number of metrics successfully published")
    failed: int = Field(0, description="Number of metrics that failed to publish")
    live: bool = Field(True, description="Always true for write operations")
    note: Optional[str] = Field(None, description="Status message")


class CreateDashboardResponse(BaseModel):
    """Response from creating/updating the CloudWatch dashboard."""

    dashboard_name: str = Field(..., description="Name of the created dashboard")
    created: bool = Field(..., description="True if newly created, False if updated")
    live: bool = Field(True, description="Always true for write operations")
    note: Optional[str] = Field(None, description="Status message")


class CreateAlarmsResponse(BaseModel):
    """Response from creating anomaly detection alarms."""

    alarm_names: List[str] = Field(default_factory=list, description="Names of created alarms")
    created: int = Field(0, description="Number of alarms created")
    skipped: int = Field(0, description="Number of alarms skipped (already exist)")
    live: bool = Field(True, description="Always true for write operations")
    note: Optional[str] = Field(None, description="Status message")
