"""AWS Config CONFORMANCE PACKS — response models.

NOT the same word as anywhere else in this module. `models/govern_conformance.py` and
`services/govern_conformance_service.py` are about ISO/IEC 42001 AIMS *conformance
records*, and `api/routes/govern_audit_posture.py` is about AGENTSEC05 conformance. A
conformance PACK is an AWS Config artifact: a CloudFormation-deployed bundle of Config
rules and remediation actions, deployed per account/region or per organization. The two
meanings share a word and nothing else; neither file above is read or written here.

WHAT THIS PUBLISHES AND WHY EACH FIELD IS SHAPED THE WAY IT IS
--------------------------------------------------------------
Every count that could be absent is `Optional[int]`, and the distinction is load-bearing
throughout: **None means the read did not happen, 0 means it happened and the answer is
zero.** Collapsing those is the defect this whole module is organised against - a failed
read that publishes 0 asserts a fact about the account that nobody measured.

`live` is about the READ, not the rows. A successful `DescribeConformancePacks` that
returns nothing is `live=True` with `total=0` and `measured_zero=True`. A refused or timed
out read is `live=False` with `total=0` and `measured_zero=False`, and `should_cache=lambda
r: r.live` keeps it out of the cache.

NO ARN IS PUBLISHED, DELIBERATELY. `ConformancePackArn`, `ConformancePackId` and `StackArn`
all carry the 12-digit account id, and `mask_arn` would reduce a pack ARN to a useless tail
(`conformance-pack-<hash>`). The pack NAME is customer-chosen, carries no account
identifier, and is the key every other conformance-pack API takes, so it is the only
identifier here.

THERE IS NO PACK-LEVEL LAST-EVALUATION TIME, and this model does not invent one.
Checked against botocore 1.43.118: `ConformancePackDetail` carries
`LastUpdateRequestedTime`, `ConformancePackStatusDetail` carries that plus
`LastUpdateCompletedTime`, and `ConformancePackRuleCompliance` carries no timestamp at all.
All of those are DEPLOYMENT times - when CloudFormation last reconciled the pack's stack -
not evaluation times. Publishing `LastUpdateCompletedTime` as "last evaluated" would be the
same class of error as this module's recorded incident where a `crypto.getRandomValues()`
value was labelled "Integrity Hash (SHA-256)": a real value under a label that means
something else. The fields are therefore named for what they are, and
`last_evaluated_available` states the absence rather than leaving a reader to infer it.
"""

from __future__ import annotations

from typing import List, Optional

from pydantic import BaseModel, Field


class ConformancePack(BaseModel):
    """One AWS Config conformance pack, as four APIs describe it.

    `name` is the only identifier - see the module docstring on why no ARN is published.
    """

    name: str = Field(description="ConformancePackName. Customer-chosen; carries no account id.")

    # --- DescribeConformancePacks -------------------------------------------------------
    created_by: Optional[str] = Field(
        default=None,
        description=(
            "AWS service that created the pack, when one did (Security Hub and Control "
            "Tower both deploy packs). None for an operator-deployed pack, which is a "
            "real distinction and not a missing value."
        ),
    )
    last_update_requested: Optional[str] = Field(
        default=None,
        description=(
            "LastUpdateRequestedTime, ISO-8601. When the pack's DEPLOYMENT was last "
            "requested - NOT when its rules last evaluated. See the module docstring."
        ),
    )

    # --- DescribeConformancePackStatus --------------------------------------------------
    deployment_state: Optional[str] = Field(
        default=None,
        description=(
            "ConformancePackState: CREATE_IN_PROGRESS / CREATE_COMPLETE / CREATE_FAILED / "
            "DELETE_IN_PROGRESS / DELETE_FAILED. None when the status read did not happen "
            "- read `status_measured` on the response before concluding anything from a "
            "None here."
        ),
    )
    deployment_state_reason: Optional[str] = Field(
        default=None, description="ConformancePackStatusReason, masked. Present mainly on a FAILED state."
    )
    last_deployment_completed: Optional[str] = Field(
        default=None,
        description=(
            "LastUpdateCompletedTime, ISO-8601. The closest thing any conformance-pack API "
            "offers to a recency signal, and it is still a DEPLOYMENT time."
        ),
    )

    # --- GetConformancePackComplianceSummary -------------------------------------------
    pack_compliance: Optional[str] = Field(
        default=None,
        description=(
            "ConformancePackComplianceStatus: COMPLIANT / NON_COMPLIANT / "
            "INSUFFICIENT_DATA. AWS's own roll-up for the whole pack. None when the "
            "summary read did not happen (`summary_measured` on the response)."
        ),
    )

    # --- DescribeConformancePackCompliance (per-rule detail within the pack) -----------
    rules_compliant: Optional[int] = Field(default=None, description="Rules evaluating COMPLIANT. None = unmeasured.")
    rules_non_compliant: Optional[int] = Field(default=None, description="Rules evaluating NON_COMPLIANT. None = unmeasured.")
    rules_insufficient_data: Optional[int] = Field(
        default=None,
        description=(
            "Rules AWS Config has no verdict for. Counted separately and NEVER folded into "
            "either verdict bucket: an unevaluated rule is not a passing rule."
        ),
    )
    rules_total: Optional[int] = Field(
        default=None,
        description="Rules in the pack that the compliance walk returned. None = unmeasured.",
    )
    rules_measured: bool = Field(
        default=False,
        description=(
            "The per-rule walk for THIS pack succeeded. False with rules_* all None means "
            "unmeasured; it does not mean the pack has no rules."
        ),
    )
    rules_truncated: bool = Field(
        default=False,
        description="The per-rule walk hit its bound, so rules_total is a floor, not a total.",
    )
    note: Optional[str] = Field(
        default=None, description="Per-pack caveat: why this pack's rule counts are missing or a floor."
    )


class ConformancePacksResponse(BaseModel):
    """Every conformance pack in one account/region, with the read's own honesty."""

    packs: List[ConformancePack] = Field(default_factory=list)
    total: int = Field(
        default=0,
        description=(
            "Packs returned by DescribeConformancePacks. Read it WITH `live` and "
            "`measured_zero`: 0 under live=False is an artifact of the failure."
        ),
    )
    measured_zero: bool = Field(
        default=False,
        description=(
            "The pack enumeration SUCCEEDED and returned nothing. The explicit, "
            "positively-stated form of 'this account has no conformance packs', so a "
            "consumer never has to infer a measured zero from `total == 0` - which is "
            "also what a failed read looks like. True only when live is True."
        ),
    )
    packs_truncated: bool = Field(
        default=False,
        description="The pack enumeration hit its bound; `total` is a floor, not a total.",
    )

    # --- roll-ups, all Optional for the same reason the per-pack counts are ------------
    packs_compliant: Optional[int] = Field(
        default=None, description="Packs whose AWS roll-up is COMPLIANT. None when the summary read did not happen."
    )
    packs_non_compliant: Optional[int] = Field(default=None, description="Packs whose AWS roll-up is NON_COMPLIANT.")
    packs_insufficient_data: Optional[int] = Field(
        default=None, description="Packs with no verdict yet. Never folded into either bucket above."
    )
    pct_packs_compliant: Optional[float] = Field(
        default=None,
        description=(
            "packs_compliant / total * 100, published ONLY when every pack has a verdict "
            "(packs_insufficient_data == 0) and the summary read completed. None "
            "otherwise.\n\n"
            "A ZERO-GUARD ALONE IS NOT ENOUGH, which is why the denominator is `total` "
            "rather than `compliant + non_compliant`. One COMPLIANT pack beside nine "
            "INSUFFICIENT_DATA ones gives a non-empty denominator, so an `if denom` guard "
            "passes, and 100% is published for an estate that is 10% assessed. The sibling "
            "CSPM reader shipped exactly that and it was caught by driving it live on "
            "2026-11-30 (CRI Profile: 399 enabled controls, 1 evaluated, 100.0 published). "
            "The platform AVA was ported from has the same defect in "
            "`conditions_verified`, which divides by an empty population and publishes a "
            "perfect score for an account nobody assessed; that is treated as a defect "
            "here, not a convention."
        ),
    )
    packs_deployed_complete: Optional[int] = Field(
        default=None,
        description="Packs in CREATE_COMPLETE. None when the status read did not happen.",
    )

    status_measured: bool = Field(
        default=False,
        description="DescribeConformancePackStatus succeeded. Gate every deployment_state on this.",
    )
    summary_measured: bool = Field(
        default=False,
        description="GetConformancePackComplianceSummary succeeded. Gate pack_compliance and the pct on this.",
    )
    rule_detail_packs_measured: int = Field(
        default=0, description="Packs whose per-rule DescribeConformancePackCompliance walk succeeded."
    )
    last_evaluated_available: bool = Field(
        default=False,
        description=(
            "Always False on botocore 1.43.118, and a field rather than silence so the "
            "absence is auditable. No conformance-pack API returns a rule EVALUATION "
            "time; the timestamps published here are deployment times and are named as "
            "such. If AWS adds one, this flips and a new field carries it."
        ),
    )

    # --- the honest-degrade triple ------------------------------------------------------
    live: bool = Field(
        description=(
            "The READ succeeded, not 'rows were found'. True with total=0 is a measured "
            "empty estate; False means nothing about this account was established."
        )
    )
    source: str
    note: Optional[str] = None
    refusal_kind: Optional[str] = Field(
        default=None,
        description=(
            "When the read was refused: 'iam' (AWS named a principal and an action), "
            "'service' (AWS refused on the account's behalf - an enablement gap no policy "
            "edit fixes), or 'unknown'. See core.aws_errors.classify_refusal, including "
            "its measured false positive."
        ),
    )
    remediation: Optional[str] = Field(
        default=None, description="'grant-iam' / 'enable-service' / 'none', from the refusal shape."
    )
