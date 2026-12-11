"""Govern Guardrails — real Bedrock Guardrails telemetry, read-through.

Two live AWS sources:
  - bedrock:ListGuardrails            → the account's configured guardrails
  - cloudwatch AWS/Bedrock/Guardrails → real Invocations / InvocationsIntervened,
    both per-guardrail (GuardrailArn) and per-policy-type (GuardrailPolicyType:
    ContentPolicy | TopicPolicy | WordPolicy | SensitiveInformationPolicy |
    ContextualGroundingPolicy).

This is a live safety/bias signal: what the account's guardrails actually blocked
or redacted — content filters (hate/violence/insults/…), denied topics, PII
redaction, and contextual-grounding checks. Honest live/source/note flags,
graceful live=False fallback.
"""

from __future__ import annotations

from typing import List, Optional

from pydantic import BaseModel, Field

from models.govern_region_provenance import RegionProvenance


class GuardrailSummary(BaseModel):
    """One configured guardrail, from ListGuardrails."""

    guardrail_id: str
    name: str
    region: Optional[str] = Field(
        default=None,
        description=(
            "Governed region this guardrail is defined in. Guardrails are region-scoped, "
            "so the merged fleet can hold same-named guardrails from different regions."
        ),
    )
    status: str = Field("", description="e.g. READY | FAILED | …")
    version: str = ""
    description: Optional[str] = None
    created_at: Optional[str] = Field(default=None, description="createdAt ISO8601, if present")
    # Per-guardrail CloudWatch rollup over the window (0 when no metrics emitted).
    invocations: int = 0
    interventions: int = Field(
        0,
        description=(
            "InvocationsIntervened: any guardrail action, including PII masking that "
            "still returned a response. NOT a refusal count - use `blocked` for that."
        ),
    )
    blocked: Optional[int] = Field(
        None,
        description=(
            "InvocationsBlocked: refusals only, always <= interventions - or NULL when "
            "unmeasured, which is the live state. AWS does not publish an "
            "InvocationsBlocked metric in AWS/Bedrock/Guardrails (measured 2026-11-01, "
            "us-east-1: 128 metrics across four names, none of them this one), so the "
            "value is null rather than 0. A 0 here previously shipped under live=true and "
            "two surfaces read it as 'no refusals occurred'."
        ),
    )
    intervention_rate_pct: float = 0.0
    has_metrics: bool = Field(False, description="True when CloudWatch returned data for this guardrail")


class PolicyBreakdown(BaseModel):
    """Interventions attributed to one guardrail policy type across the account."""

    policy_type: str = Field(..., description="ContentPolicy | TopicPolicy | WordPolicy | SensitiveInformationPolicy | ContextualGroundingPolicy")
    label: str = Field(..., description="Human-friendly label")
    interventions: int = 0
    dimension: str = Field("", description="What this policy guards, e.g. 'PII / sensitive data'")


class GuardrailTelemetryResponse(BaseModel):
    """The account's guardrail fleet + real intervention telemetry."""

    guardrails: List[GuardrailSummary] = Field(default_factory=list)
    by_policy: List[PolicyBreakdown] = Field(default_factory=list)
    total_guardrails: int = 0
    total_invocations: int = 0
    total_interventions: int = 0
    total_blocked: Optional[int] = Field(
        None,
        description=(
            "Sum of InvocationsBlocked across guardrails that reported one - refusals "
            "only - or NULL when no guardrail reported the metric. NULL IS THE LIVE "
            "STATE: AWS publishes no InvocationsBlocked series, so this is unmeasured "
            "rather than zero, and `note` says so. Do NOT infer the refusal/masking split "
            "from it, and do NOT derive an 'allowed' count by subtracting interventions "
            "from invocations - an intervention is any guardrail action, so that "
            "arithmetic reported a 98.3% refusal rate on an estate with no measured "
            "refusals at all."
        ),
    )
    intervention_rate_pct: float = Field(0.0, description="interventions / invocations * 100 over the window")
    guardrails_with_metrics: int = 0
    window_days: int = 30
    live: bool
    source: str
    note: Optional[str] = None
    regions: Optional[RegionProvenance] = Field(
        default=None,
        description=(
            "Which governed regions this aggregate covers. When `unreachable` is "
            "non-empty every total here is a floor, not a count."
        ),
    )
