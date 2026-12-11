"""Security Hub CSPM — enabled STANDARDS and their control-level posture.

THE PRODUCT NAME. AWS now distinguishes "AWS Security Hub CSPM" - the cloud security
posture management product, formerly just "Security Hub" - from the newer "AWS Security
Hub". The `securityhub` boto3 client is CSPM, which is verifiable from the client itself
rather than from a marketing page: every operation this model is fed by
(`GetEnabledStandards`, `DescribeStandards`, `DescribeStandardsControls`) is a CSPM
standards/controls operation, and the newer product's operations are the separate `*V2`
family in the same client. `source` is therefore `aws-securityhub-cspm`.

THE API LIMIT THAT SHAPES THIS WHOLE MODEL, verified against botocore 1.43.118 by reading
the service model rather than from memory:

    **No Security Hub CSPM API returns a control's PASS/FAIL compliance verdict.**

    `DescribeStandardsControls` -> `StandardsControl.ControlStatus` is
    `ENABLED | DISABLED`. `BatchGetSecurityControls` -> `SecurityControl.
    SecurityControlStatus` is `ENABLED | DISABLED`. `ListStandardsControlAssociations` ->
    `StandardsControlAssociationSummary.AssociationStatus` is `ENABLED | DISABLED`. All
    three are ENABLEMENT states. The compliance verdict exists only on findings, as
    `AwsSecurityFinding.Compliance.Status` (`PASSED | WARNING | FAILED | NOT_AVAILABLE`).

That is why enablement and verdict are two separate groups of fields with two separate
`*_measured` flags. Reading `ControlStatus: ENABLED` as "the control passes" would publish
a real value under a label that means something else - the same class of error as this
module's recorded incident where a `crypto.getRandomValues()` value was published as
"Integrity Hash (SHA-256)".

THE EMPTY-POPULATION RULE, which is the reason `pct_controls_passing` is Optional.
"0 of 0 controls failing" must never render as 100% compliant. An account with zero enabled
standards has no control coverage at all, which is the OPPOSITE of compliant, and an
account whose standard is still evaluating has a large `controls_unknown` that a percentage
over `passed + failed` alone would hide. So the percentage is None whenever its denominator
is empty, whenever the verdict read did not complete, and whenever it truncated - and
`controls_unknown` is a first-class field so a consumer cannot render a verdict split
without the unevaluated remainder beside it.

NO SUBSCRIPTION ARN IS PUBLISHED. `StandardsSubscriptionArn` carries the 12-digit account
id, and `mask_arn` would reduce it to `1.0.0`, which identifies nothing. `standards_id`
(`standards/aws-foundational-security-best-practices/v/1.0.0`) is the account-free,
service-defined identifier, it is what `DescribeStandards` keys on, and it is the exact
value the findings filter `ComplianceAssociatedStandardsId` accepts - verified live.
"""

from __future__ import annotations

from typing import List, Optional

from pydantic import BaseModel, Field


class CspmStandard(BaseModel):
    """One ENABLED Security Hub CSPM standard and its control posture."""

    standards_id: Optional[str] = Field(
        default=None,
        description=(
            "Service-defined standard id, e.g. "
            "'standards/aws-foundational-security-best-practices/v/1.0.0'. Parsed as ARN "
            "segment 6 (`arn:partition:service:region:account:resource`), NOT by splitting "
            "on '::' - the CIS v1.2.0 standard's ARN is "
            "'arn:aws:securityhub:::ruleset/cis-...', so a '::' split yields a value with a "
            "leading colon that no API accepts. None when the ARN did not parse, in which "
            "case nothing is guessed and the verdict read for this standard is skipped."
        ),
    )
    name: Optional[str] = Field(
        default=None,
        description=(
            "Human name from DescribeStandards, joined on the exact StandardsArn. None "
            "when the catalog read did not happen (`catalog_measured` on the response) or "
            "when AWS returned a subscription for a standard its own catalog does not "
            "list. Never derived from the ARN text."
        ),
    )
    enabled: bool = Field(
        default=True,
        description=(
            "True by construction: this row came from GetEnabledStandards, which returns "
            "subscriptions only. Kept as an explicit field because a consumer rendering "
            "'enabled standards' alongside the DescribeStandards catalog needs the flag to "
            "exist on the row rather than be implied by which list it came from."
        ),
    )
    subscription_status: Optional[str] = Field(
        default=None,
        description=(
            "StandardsStatus: PENDING / READY / FAILED / DELETING / INCOMPLETE. PENDING is "
            "load-bearing, not cosmetic - a PENDING standard is still deploying its Config "
            "rules and most of its controls have no verdict yet, so a low failure count "
            "under PENDING means 'not evaluated', not 'healthy'."
        ),
    )
    subscription_status_reason: Optional[str] = Field(
        default=None,
        description=(
            "StandardsStatusReason.StatusReasonCode, e.g. "
            "NO_AVAILABLE_CONFIGURATION_RECORDER - which is the single most common reason a "
            "standard is enabled and measuring nothing."
        ),
    )
    controls_updatable: Optional[str] = Field(
        default=None, description="StandardsControlsUpdatable: READY_FOR_UPDATES / NOT_READY_FOR_UPDATES."
    )
    provider: Optional[str] = Field(default=None, description="Standard provider, e.g. AWS or Azure.")

    # --- ENABLEMENT, from DescribeStandardsControls. Not a verdict. --------------------
    controls_total: Optional[int] = Field(
        default=None, description="Controls in this standard. None = the control read did not happen."
    )
    controls_enabled: Optional[int] = Field(
        default=None,
        description=(
            "Controls with ControlStatus ENABLED. This is the DENOMINATOR for the verdict "
            "split below, because a DISABLED control generates no findings and so can "
            "never be passed, failed or unknown."
        ),
    )
    controls_disabled: Optional[int] = Field(default=None, description="Controls with ControlStatus DISABLED.")
    controls_measured: bool = Field(
        default=False,
        description=(
            "DescribeStandardsControls succeeded for this standard. False with the counts "
            "None means unmeasured; it does not mean the standard has no controls."
        ),
    )
    controls_truncated: bool = Field(
        default=False, description="The control walk hit its bound; controls_total is a floor."
    )

    # --- VERDICT, from control findings. A different fact, measured separately. --------
    controls_passed: Optional[int] = Field(
        default=None,
        description=(
            "ENABLED controls whose worst active finding is PASSED. None = the verdict read "
            "did not happen for this standard."
        ),
    )
    controls_failed: Optional[int] = Field(
        default=None,
        description="ENABLED controls with at least one active FAILED finding. None = unmeasured.",
    )
    controls_unknown: Optional[int] = Field(
        default=None,
        description=(
            "ENABLED controls with NO active pass/fail finding, plus those whose only "
            "findings are WARNING or NOT_AVAILABLE. **Render this. It is the field that "
            "stops a sparsely-evaluated standard reading as a clean one** - measured on the "
            "demo account 2026-11-30: 366 enabled controls, 85 with a verdict, 281 unknown."
        ),
    )
    controls_evaluated: Optional[int] = Field(
        default=None,
        description=(
            "controls_passed + controls_failed - the controls that actually answered. "
            "Published so a consumer that wants a partial ratio must compose it from a "
            "numerator and a denominator it can see, rather than being handed a "
            "pre-divided figure whose population it cannot inspect."
        ),
    )
    verdicts_measured: bool = Field(
        default=False,
        description=(
            "The control-findings read for this standard succeeded AND the control "
            "enablement population it joins against was measured. Both are required: a "
            "verdict split without its denominator is not a measurement."
        ),
    )
    verdicts_truncated: bool = Field(
        default=False,
        description=(
            "The findings walk hit its bound or budget. Truncation inflates "
            "controls_unknown and can only UNDERSTATE controls_failed and controls_passed, "
            "which is the safe direction - but the percentage is withheld when it is set."
        ),
    )
    verdicts_unjoined: Optional[int] = Field(
        default=None,
        description=(
            "Control ids present in this standard's findings that DescribeStandardsControls "
            "did not return. Expected to be 0; a non-zero value means the two populations "
            "disagree and the split should be read as approximate. Published rather than "
            "silently dropped."
        ),
    )
    pct_controls_passing: Optional[float] = Field(
        default=None,
        description=(
            "controls_passed / controls_enabled * 100, published ONLY when every enabled "
            "control has a verdict (controls_unknown == 0), the verdict read completed, "
            "and the walk did not truncate. None otherwise - which on a real account is "
            "most of the time, and that is the honest answer rather than a defect.\n\n"
            "WHY THE DENOMINATOR IS controls_enabled AND NOT passed + failed. The first "
            "version divided by passed + failed and guarded only the zero case. Measured "
            "live 2026-11-30: CRI Profile v2.2.0 had 399 enabled controls, 1 passed, 0 "
            "failed, 398 unknown - and published **100.0**. The denominator was non-empty "
            "so the zero-guard did not fire, yet the label still implied the standard's "
            "controls rather than the 0.25% of them that had answered. Dividing by "
            "controls_enabled instead would have reported 0.3%, which treats 'not yet "
            "evaluated' as 'failing'; so the field is withheld entirely until the "
            "population is complete, and `controls_evaluated` is published so a partial "
            "ratio must be composed from visible parts."
        ),
    )
    note: Optional[str] = Field(default=None, description="Per-standard caveat.")


class CspmStandardsResponse(BaseModel):
    """Security Hub CSPM standards posture for one account/region."""

    standards: List[CspmStandard] = Field(default_factory=list)
    total_enabled: int = Field(
        default=0,
        description=(
            "Enabled standard subscriptions. Read it WITH `live` and `measured_zero`: 0 "
            "under live=False establishes nothing about the account."
        ),
    )
    measured_zero: bool = Field(
        default=False,
        description=(
            "GetEnabledStandards SUCCEEDED and returned nothing. The positively-stated "
            "measured zero, so a consumer never infers it from `total_enabled == 0`, which "
            "is also what a failed read looks like. True only when live is True. **It is "
            "not a compliance verdict**: zero enabled standards means zero control "
            "coverage."
        ),
    )
    standards_truncated: bool = Field(
        default=False, description="The subscription walk hit its bound; total_enabled is a floor."
    )

    catalog_total: Optional[int] = Field(
        default=None,
        description=(
            "Standards DescribeStandards offers in this region, enabled or not - the "
            "denominator for 'how much of what AWS offers is switched on'. None when the "
            "catalog read did not happen; a failure there degrades `name` and this field "
            "only, never `live`."
        ),
    )
    catalog_measured: bool = Field(default=False, description="DescribeStandards succeeded.")

    controls_enabled_total: Optional[int] = Field(
        default=None,
        description=(
            "Sum of controls_enabled across standards whose control read succeeded. None "
            "when no standard's control read succeeded. NOT a distinct-control count: one "
            "control can belong to several standards, so this double-counts by design and "
            "is labelled a per-standard sum."
        ),
    )
    controls_failed_total: Optional[int] = Field(
        default=None, description="Per-standard sum of controls_failed, over standards with a measured verdict."
    )
    controls_unknown_total: Optional[int] = Field(
        default=None, description="Per-standard sum of controls_unknown, over standards with a measured verdict."
    )
    standards_with_measured_verdicts: int = Field(
        default=0, description="Standards whose verdict read AND control read both succeeded."
    )

    control_status_is_enablement_not_verdict: bool = Field(
        default=True,
        description=(
            "Always True, and a field rather than a comment so the API limit is auditable "
            "from the response. DescribeStandardsControls.ControlStatus, "
            "SecurityControl.SecurityControlStatus and "
            "StandardsControlAssociationSummary.AssociationStatus are all ENABLED/DISABLED. "
            "The pass/fail verdict comes from Compliance.Status on control findings, which "
            "is a separate read with its own *_measured flag."
        ),
    )

    # --- the honest-degrade triple ------------------------------------------------------
    live: bool = Field(
        description=(
            "The GetEnabledStandards READ succeeded, not 'standards were found'. True with "
            "total_enabled=0 is a measured empty posture; False means nothing was "
            "established."
        )
    )
    source: str
    note: Optional[str] = None
    refusal_kind: Optional[str] = Field(
        default=None,
        description=(
            "'iam' / 'service' / 'unknown' when the read was refused. See "
            "core.aws_errors.classify_refusal, including its measured false positive on a "
            "Security Hub V2 operation denied to an AdministratorAccess principal."
        ),
    )
    remediation: Optional[str] = Field(
        default=None, description="'grant-iam' / 'enable-service' / 'none', from the refusal shape."
    )
