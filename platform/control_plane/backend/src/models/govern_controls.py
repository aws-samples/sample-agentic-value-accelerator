"""Pydantic models for unified control evaluation."""

from __future__ import annotations

from datetime import datetime
from enum import Enum
from typing import Dict, List, Optional

from pydantic import BaseModel, Field


class EvaluationStatus(str, Enum):
    """Status of a control evaluation."""
    PASS = "pass"
    FAIL = "fail"
    PARTIAL = "partial"
    UNKNOWN = "unknown"
    ERROR = "error"


class AutoDetectSource(str, Enum):
    """Supported auto-detection sources.

    DOCUMENTATION ONLY - nothing validates against this. `ControlEvaluationRequest`
    declares `autoDetectSource` as a plain `str` so an unrecognised value degrades to
    `EvaluationStatus.UNKNOWN` with a named reason rather than a 422, and the authoritative
    dispatch table is `GovernControlsService.evaluate_controls`'s `evaluators` dict. Kept
    in step with it anyway: a list headed "supported sources" that silently stops being the
    supported set is the drift the last three members were added to close.
    """
    CLOUDTRAIL = "cloudtrail"
    CLOUDWATCH = "cloudwatch"
    BEDROCK_GUARDRAILS = "bedrock-guardrails"
    BEDROCK_AGENTS = "bedrock-agents"
    CONFIG = "config"
    CONFIG_RULES = "config-rules"
    SAGEMAKER = "sagemaker"
    IAM = "iam"
    GLUE = "glue"
    # The three re-pointed HKMA ART sources. Each measures the claim its control actually
    # makes, where the source above it measured only that something exists:
    # agent-inventory over bedrock-agents, audit-posture over cloudtrail, macie over glue.
    # See core/hkma_art_verdicts.py.
    AGENT_INVENTORY = "agent-inventory"
    AUDIT_POSTURE = "audit-posture"
    MACIE = "macie"


class ControlEvaluationRequest(BaseModel):
    """A single control to evaluate."""
    id: str = Field(..., description="Control ID (e.g., CRI-GV-1.1.1, ATLAS-REC-1)")
    autoDetectSource: str = Field(..., description="Source to use for auto-detection")


class EvaluateControlsRequest(BaseModel):
    """Request body for batch control evaluation."""
    controls: List[ControlEvaluationRequest] = Field(..., description="Controls to evaluate")


class ControlEvaluation(BaseModel):
    """Result of evaluating a single control."""
    controlId: str = Field(..., description="Control ID that was evaluated")
    status: EvaluationStatus = Field(..., description="Evaluation result status")
    evidence: str = Field(..., description="Human-readable evidence supporting the status")
    lastEvaluated: datetime = Field(..., description="Timestamp of this evaluation")
    confidence: float = Field(..., ge=0, le=1, description="Confidence in the evaluation (0-1)")
    source: Optional[str] = Field(None, description="Source that provided the evaluation")
    details: Optional[Dict] = Field(None, description="Additional structured details from the source")


class SourceStatus(BaseModel):
    """Status of a data source used in evaluation."""
    live: bool = Field(..., description="Whether the source returned live data")
    latency_ms: int = Field(..., description="Latency to fetch from source in milliseconds")
    note: Optional[str] = Field(None, description="Additional notes about the source status")
    error: Optional[str] = Field(None, description="Error message if source failed")


class EvaluateControlsResponse(BaseModel):
    """Response from batch control evaluation."""
    live: bool = Field(..., description="Whether all evaluations used live data")
    evaluations: List[ControlEvaluation] = Field(..., description="Evaluation results per control")
    sources: Dict[str, SourceStatus] = Field(..., description="Status of each data source used")
    evaluated_at: datetime = Field(default_factory=datetime.utcnow, description="When the evaluation was performed")


# ─────────────────── AWS Config Rules Compliance ───────────────────


class AwsConfigRule(BaseModel):
    """A single AWS Config rule and its current compliance status."""
    name: str = Field(..., description="Config rule name (ConfigRuleName)")
    description: Optional[str] = Field(None, description="Rule description, if provided")
    compliance: str = Field(
        ...,
        description="ComplianceType: COMPLIANT | NON_COMPLIANT | NOT_APPLICABLE | INSUFFICIENT_DATA",
    )
    noncompliant_resources: Optional[int] = Field(
        None,
        description="Capped count of non-compliant resources (from ComplianceContributorCount), when available",
    )
    source: Optional[str] = Field(
        None, description="Rule source owner, e.g. AWS or CUSTOM_LAMBDA"
    )


class AwsConfigRulesResponse(BaseModel):
    """AWS Config rules compliance summary + per-rule detail.

    Honest live/source/note envelope mirroring the other Govern read-through
    slices: live=True on a successful call (empty rule set is still live),
    live=False with a note on graceful fallback.

    ── TRUNCATION IS EXPLICIT, not inferable from `note` prose ──────────────────────

    Both AWS walks behind this response are bounded (see
    `GovernControlsService._fetch_config_rules`), and the bound used to be disclosed ONLY
    in the `note` string. Two frontend surfaces were therefore forced to pattern-match
    that prose to decide whether a count was a floor - `configRulesTruncation()` in
    ComplianceCenter.tsx and `catalogueTruncation` in operations/RemediationPlaybooks.tsx -
    and each one's own comment named that as the argument for fixing the endpoint. The
    prose is also load-bearing in a way that makes the regex fragile: `get_config_rules`
    appends a cache-age stamp to the SAME field, so "a note exists" is not "truncated".
    This is that fix, matching the precedent landed for SCPs in
    `models.govern_governance.AwsScpResponse`.

    ── TWO BOUNDS, TWO DIRECTIONS. They are not flattened into one flag ─────────────

    `truncated` is the single question "is anything here exact?", and it is the OR of two
    independent bounds whose consequences point OPPOSITE WAYS:

      rules_truncated       the DescribeConfigRules enumeration stopped at its cap or its
                            wall-clock budget. `total` and `scanned` are FLOORS: rules
                            exist that this response does not list at all.

      compliance_truncated  the DescribeComplianceByConfigRule join stopped short. Every
                            rule whose verdict was not read falls into the
                            INSUFFICIENT_DATA bucket by default, so `insufficient_data`
                            becomes an UPPER BOUND inflated by the shortfall, while
                            `compliant` / `noncompliant` / `not_applicable` can only grow
                            as more verdicts are read and are therefore FLOORS.

    Collapsing those two into one boolean would lose which number is overstated and which
    is understated, and would point a reader at the wrong one. The frontend already renders
    the distinction (`≥` on the three verdicts, `≤` on INSUFFICIENT_DATA) and now reads it
    from these fields rather than guessing it from the wording of a sentence.

    Two different things land in `insufficient_data`, and they must be tellable apart.
    `compliance_scanned` is published next to it so a consumer can do that by comparing
    it against `total`:

        a finding about the ESTATE     AWS returned INSUFFICIENT_DATA for this rule
        a finding about THIS ENDPOINT  AWS returned no record for this rule at all

    CORRECTED 2026-10-29, and the correction IS the distinction above. An earlier revision
    of this docstring offered the governed region's `insufficient_data: 689` as its example
    of the FIRST kind - "AWS Config's own verdict on 689 rules over a COMPLETE walk". That
    is backwards, and `govern_controls_service.py` records the measurement that refutes it
    in the same branch that wrote both: measured 2026-10-23, `DescribeConfigRules` returned
    710 rules, `DescribeComplianceByConfigRule` returned **25 records with no NextToken**,
    and the remaining 685 were defaulted into INSUFFICIENT_DATA by the else-branch. So of
    that 689, **685 are the SECOND kind and only 4 are AWS's own verdict** - the example was
    an instance of precisely the thing it was offered as the counter-example to.

    The walk was complete (no NextToken), which is why `truncated` stays False on that arm;
    a complete walk that AWS answers only partially is a third case, and folding it into
    truncation would be a different false statement rather than a fix. Do not cite 689 as
    measured estate posture.
    """
    rules: List[AwsConfigRule] = Field(default_factory=list, description="Per-rule compliance detail")
    total: int = Field(0, description="Total number of Config rules. A FLOOR when `rules_truncated`.")
    compliant: int = Field(0, description="Rules with ComplianceType COMPLIANT. A FLOOR when `compliance_truncated`.")
    noncompliant: int = Field(0, description="Rules with ComplianceType NON_COMPLIANT. A FLOOR when `compliance_truncated`.")
    not_applicable: int = Field(0, description="Rules with ComplianceType NOT_APPLICABLE. A FLOOR when `compliance_truncated`.")
    insufficient_data: int = Field(
        0,
        description=(
            "Rules with ComplianceType INSUFFICIENT_DATA. An UPPER BOUND when "
            "`compliance_truncated` — unread verdicts land here by default."
        ),
    )
    truncated: bool = Field(
        False,
        description=(
            "Either AWS Config walk stopped at its item cap or its time budget, so no "
            "count on this response is exact. OR of rules_truncated / "
            "compliance_truncated — read those for WHICH direction each count is bounded."
        ),
    )
    rules_truncated: bool = Field(
        False,
        description=(
            "The DescribeConfigRules enumeration was bounded, so `total` and `scanned` "
            "are floors and rules exist that `rules` does not list."
        ),
    )
    compliance_truncated: bool = Field(
        False,
        description=(
            "The DescribeComplianceByConfigRule join was bounded. `insufficient_data` is "
            "then an upper bound (unread verdicts default into it) and the three real "
            "verdict counts are floors."
        ),
    )
    scanned: int = Field(
        0,
        description=(
            "Config rules the enumeration walk actually returned — where the walk got to. "
            "Equals `total` unless the compliance join named a rule the enumeration did "
            "not. A floor when `rules_truncated`."
        ),
    )
    compliance_scanned: int = Field(
        0,
        description=(
            "Per-rule compliance verdicts the join actually read. Compare with `total`: a "
            "shortfall is how much of `insufficient_data` is unread rather than measured."
        ),
    )
    live: bool = Field(False, description="Whether the data came from a live AWS Config call")
    source: str = Field("aws-config", description="Data source identifier")
    note: Optional[str] = Field(None, description="Honest note about status / staleness / fallback")
