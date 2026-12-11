"""Govern GuardDuty AI — AI-related threat detection findings from GuardDuty.

Source of truth: guardduty:ListFindings + GetFindings filtered for AI/ML services.
Surfaces AI-specific threat findings: prompt injection, model abuse, data exfiltration,
unauthorized access to Bedrock/SageMaker resources.

Honest live/source/note flags, graceful live=False fallback.
"""

from __future__ import annotations

from typing import List, Literal, Optional

from pydantic import BaseModel, Field


AICategory = Literal[
    "prompt_injection",
    "data_exfiltration",
    "model_abuse",
    "credential_access",
    "unauthorized_access",
    "anomalous_behavior",
]

Severity = Literal["CRITICAL", "HIGH", "MEDIUM", "LOW"]


class GuardDutyAIFinding(BaseModel):
    """One GuardDuty AI-related finding.

    `severity` and `confidence` are Optional for the same reason: neither `Severity` nor
    `Confidence` is a required member of the GuardDuty finding shape, and a finding that
    declared neither is UNMEASURED, not low-severity and not low-confidence. Both used to
    carry a default (`Severity` 0.0, which mapped to the label "LOW", and `Confidence` 50),
    so an unlabelled finding was published as a reassuring verdict nobody reached.
    """

    id: str
    type: str = Field(..., description="GuardDuty finding type, e.g. UnauthorizedAccess:IAMUser/AnomalousBehavior")
    title: str
    description: str
    severity: Optional[Severity] = Field(
        default=None,
        description=(
            "GuardDuty's own severity band, or null when the finding declared no "
            "`Severity`. Null is excluded from `by_severity` and counted in "
            "`severity_unknown`; it is never defaulted to a band."
        ),
    )
    resource_type: str = Field(..., description="AWS resource type, e.g. AWS::Bedrock::Model")
    resource_id: str
    region: str
    service: str = Field(..., description="AWS service, e.g. bedrock, sagemaker")
    created_at: str
    updated_at: str
    ai_category: AICategory
    confidence: Optional[int] = Field(
        default=None,
        ge=0,
        le=100,
        description="Confidence score 0-100, or null when GuardDuty supplied none",
    )
    account_id: Optional[str] = None
    investigate_url: Optional[str] = None


class SeverityCount(BaseModel):
    severity: Severity
    count: int


class CategoryCount(BaseModel):
    category: str
    count: int


class GuardDutyAIFindingsResponse(BaseModel):
    """GuardDuty AI findings response with severity and category breakdowns.

    Three buckets, and they partition exactly:
    `sum(c.count for c in by_severity) + severity_unknown == total`. `by_severity`
    therefore only ever carries bands GuardDuty itself assigned - no synthetic one is
    added to make the arithmetic close.
    """

    findings: List[GuardDutyAIFinding] = Field(default_factory=list)
    total: int = 0
    by_severity: List[SeverityCount] = Field(default_factory=list)
    severity_unknown: int = Field(
        default=0,
        ge=0,
        description=(
            "Returned findings that declared no GuardDuty severity. Counted in `total` and "
            "present in `findings`, but EXCLUDED from `by_severity` rather than assigned a "
            "band. `sum(by_severity) + severity_unknown == total`."
        ),
    )
    by_category: List[CategoryCount] = Field(default_factory=list)
    live: bool
    source: str
    note: Optional[str] = None
