"""Bedrock Automated Reasoning: policy inventory and guardrail ATTACHMENT coverage.

TWO FACTS, DELIBERATELY NOT ONE
-------------------------------
"Do we have Automated Reasoning?" decomposes into two independent measurements, and
collapsing them is the exact defect eight auto-detection probes in this repo were just
fixed for (see `core/guardrail_coverage`'s module docstring and
`govern_compliance_service.run_auto_detection`):

  1. **Policy inventory** - how many Automated Reasoning policies exist in the
     account/region. `bedrock:ListAutomatedReasoningPolicies`.
  2. **Attachment coverage** - how many guardrails actually reference one. Only
     `GetGuardrail` can answer this; `ListGuardrails` summaries carry no
     `automatedReasoningPolicy` member at all (verified against the pinned botocore
     1.43.108 service model), so attachment costs one `GetGuardrail` per guardrail.

Fact 1 being non-zero is NOT evidence for fact 2. Measured on the reference account
2026-10-23: 1 Automated Reasoning policy exists and 0 of 7 guardrails reference it.
A probe that reported "Automated Reasoning configured" off fact 1 alone would have been
wrong about every guardrail in the account while looking green.

So `policies_total` and the attachment buckets are separate fields with separate
liveness, and nothing in this module derives one from the other.

THREE BUCKETS, NEVER TWO
------------------------
Attachment mirrors `core.guardrail_coverage.GuardrailCoverage` exactly, including its
arithmetic invariants, and reuses its verdict ladder so the two surfaces cannot drift:

    guardrails_measured == guardrails_protected + guardrails_unprotected
    guardrails_measured + guardrails_unmeasured == guardrails_total

A guardrail whose `GetGuardrail` was refused, errored, or skipped for the cap is
**UNMEASURED**: excluded from both numerator and denominator, never counted as "no
policy attached". A failed read must not be indistinguishable from a measured zero,
because the two support opposite conclusions - one is a finding about the account, the
other is a finding about AVA's permissions.

Every count that could not be measured is `None`, never `0`. `0` is reserved for
measured-and-zero, which on this surface is the single most likely true answer and
therefore the one that must stay legible.
"""

from __future__ import annotations

from typing import List, Optional

from pydantic import BaseModel, Field


class AutomatedReasoningPolicySummary(BaseModel):
    """One Automated Reasoning policy that EXISTS. Says nothing about attachment."""

    policy_id: str
    name: str
    version: str = ""
    description: Optional[str] = None
    # Masked. The raw ARN embeds the account id, and an Automated Reasoning policy ARN
    # is `arn:aws:bedrock:<region>:<account>:automated-reasoning-policy/<id>` - the
    # account id is structurally unavoidable, so it is masked before it reaches the model.
    policy_arn: Optional[str] = None
    created_at: Optional[str] = None
    updated_at: Optional[str] = None
    attached_guardrail_count: Optional[int] = Field(
        default=None,
        description=(
            "Guardrails measured to reference this policy. None when the attachment walk "
            "did not run or could not complete - NOT 0, which would assert it is unused."
        ),
    )


class GuardrailAutomatedReasoningAttachment(BaseModel):
    """One guardrail's Automated Reasoning attachment state, from GetGuardrail."""

    guardrail_id: str
    name: str
    version: str = Field(
        "",
        description=(
            "The version whose configuration was read. ListGuardrails reports DRAFT for "
            "every guardrail in the reference account; a different published version can "
            "carry a different policy set, and this check does not see it."
        ),
    )
    status: str = ""
    attached: Optional[bool] = Field(
        default=None,
        description=(
            "True/False only when GetGuardrail answered. None means UNMEASURED - the read "
            "was refused, errored, or skipped for the cap - and must never render as False."
        ),
    )
    policy_count: Optional[int] = Field(
        default=None,
        description="Number of Automated Reasoning policy ARNs referenced. None when unmeasured.",
    )
    policy_arns: List[str] = Field(
        default_factory=list,
        description="Masked ARNs of the referenced policies; empty when unmeasured or none.",
    )
    confidence_threshold: Optional[float] = Field(
        default=None,
        description=(
            "automatedReasoningPolicy.confidenceThreshold. Optional in the API, so None "
            "here can mean either 'unmeasured' or 'attached with the service default' - "
            "read it with `attached`, never alone."
        ),
    )
    unmeasured_reason: Optional[str] = Field(
        default=None,
        description="Why this guardrail is unmeasured (masked). None when it was measured.",
    )


class AutomatedReasoningCoverageResponse(BaseModel):
    """Policy inventory + guardrail attachment coverage for one governed region.

    `live` is an honest FLOOR, not a completeness claim: True when at least one of the
    two independent sources answered. That is the semantics `ConnectorCensus`
    (multicloud_connector_service) and `AgentCorePostureResponse.categories_measured`
    settled on for the same shape of problem - a single boolean over several independent
    reads lets one success badge the whole panel while the failures vanish into the OR.

    So the envelope COUNTS its sources. A consumer must render `sources_measured` /
    `sources_total` beside any badge it derives from `live`, and - because the attachment
    walk is itself a fan-out that can partially fail - `guardrails_measured` /
    `guardrails_total` beside any attachment figure.
    """

    region: str = Field(..., description="The GOVERNED region read (tier 2), not the control-plane region")

    # ── Fact 1: policy inventory ────────────────────────────────────────────────
    policies: List[AutomatedReasoningPolicySummary] = Field(default_factory=list)
    policies_total: Optional[int] = Field(
        default=None,
        description=(
            "Automated Reasoning policies in this account/region. None when the list call "
            "failed; 0 is a measured zero and a legitimate result."
        ),
    )
    policies_total_is_floor: bool = Field(
        False,
        description="True when the policy walk truncated or timed out, so the total is a floor.",
    )
    policy_inventory_live: bool = Field(
        False, description="ListAutomatedReasoningPolicies answered."
    )
    policy_inventory_note: Optional[str] = None

    # ── Fact 2: attachment coverage ─────────────────────────────────────────────
    attachments: List[GuardrailAutomatedReasoningAttachment] = Field(default_factory=list)
    guardrails_total: Optional[int] = Field(
        default=None, description="Guardrails listed. None when ListGuardrails failed."
    )
    guardrails_total_is_floor: bool = Field(
        False, description="True when the guardrail walk truncated or timed out."
    )
    guardrails_measured: Optional[int] = Field(
        default=None,
        description="Guardrails whose GetGuardrail answered. The attachment DENOMINATOR.",
    )
    guardrails_protected: Optional[int] = Field(
        default=None,
        description="Measured guardrails referencing >=1 Automated Reasoning policy.",
    )
    guardrails_unprotected: Optional[int] = Field(
        default=None,
        description="Measured guardrails referencing none. A measured finding, not an unknown.",
    )
    guardrails_unmeasured: Optional[int] = Field(
        default=None,
        description=(
            "Guardrails whose configuration could not be read - refused, errored, or "
            "skipped for the cap. Excluded from BOTH numerator and denominator."
        ),
    )
    attachment_live: bool = Field(
        False,
        description=(
            "The attachment QUESTION was answered: ListGuardrails answered and either at "
            "least one GetGuardrail answered, or there were no guardrails to read (an "
            "account with no guardrails is a measured attachment answer, not an unknown). "
            "False means attachment is unmeasured, and every bucket below is None."
        ),
    )
    coverage_pct: Optional[float] = Field(
        default=None,
        description=(
            "protected / measured * 100. None when nothing was measured - a 0.0 there would "
            "assert full non-coverage over an empty denominator."
        ),
    )

    # ── Verdict, from the shared ladder in core.guardrail_coverage ──────────────
    verdict: str = Field(
        ..., description="CoverageVerdict.kind from core.guardrail_coverage - one shared ladder"
    )
    outcome: str = Field(..., description="pass | fail | partial")
    confidence: float = Field(..., description="How much of the verdict to believe, 0..1")
    evidence: str = Field(..., description="One sentence naming which question the numbers answered")

    # ── Honest-degrade envelope ─────────────────────────────────────────────────
    live: bool = Field(
        ..., description="FLOOR: at least one of the two sources answered. NOT completeness."
    )
    sources_measured: int = Field(
        0, description="Of the two independent sources (policy inventory, attachment), how many answered"
    )
    sources_total: int = Field(2, description="Independent sources attempted")
    source: str
    note: Optional[str] = None
