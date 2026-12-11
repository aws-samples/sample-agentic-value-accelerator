"""Models for the resilience/assurance read — HKMA ART Resilience pillar.

FIVE INDEPENDENT AWS SERVICES, FIVE INDEPENDENT VERDICTS
--------------------------------------------------------
Well-Architected Tool, Resilience Hub, Fault Injection Simulator, WAFv2 and AWS
Artifact have nothing to do with each other operationally. Folding them into one
boolean is the defect `ConnectorCensus` was written to undo (six providers, one
OR) and that `AgentCorePostureResponse.categories_measured` / `categories_total`
fixed more recently, so the envelope here publishes `limbs_measured` /
`limbs_total` and a five-way partition beside `live`.

EVERY COUNT IS Optional[int] AND THAT IS LOAD-BEARING
-----------------------------------------------------
    None  the read did not happen (denied, not enabled, failed, or never attempted)
    0     the read happened and the answer is zero

Those are completely different facts and a consumer MUST test `is not None`
rather than truthiness, because a measured 0 is falsy. This is the same contract
`AgentRuntimeMetric` states in models/govern_agentcore.py after a collector
turned "queried, no datapoints" into a reassuring `0` for an error count.

A CAPABILITY IS NOT AN OUTCOME
------------------------------
Each limb separates existence from exercise, because the gap between them is
where an attestable label gets over-claimed:

  * a Well-Architected WORKLOAD existing is not a completed review, and a lens
    being AVAILABLE is not a lens having been APPLIED
  * a Resilience Hub POLICY carrying an RTO/RPO is a declared target, not a
    measured recovery, and not even an assessed one unless an app is attached
  * a FIS experiment TEMPLATE is not a drill; only an EXPERIMENT is
  * a web ACL EXISTING is not a web ACL with rules, and a web ACL with rules is
    not one associated with the resource in front of the agent

`establishes` / `does_not_establish` ship with the numbers for the same reason
`ModelContinuityResponse` carries them — see `continuity_evidence` in
services/govern_models_service.py.
"""

from __future__ import annotations

from typing import Dict, List, Optional

from pydantic import BaseModel, Field

_STATUS_DESC = (
    "measured | denied | not_enabled | failed | unmeasured. Exactly one per limb; "
    "the five partition `limbs_total`. Only `measured` licenses reading the counts."
)


class ResiliencyTarget(BaseModel):
    """One declared RTO/RPO pair, for one disruption type, from one policy.

    THE FIRST RTO/RPO IN THIS CODEBASE. A continuity audit found zero hits for
    either term anywhere in the repo, and `continuity_evidence` in
    govern_models_service.py states flatly that "No Bedrock API publishes a
    recovery time or recovery point objective". That remains true of Bedrock —
    Resilience Hub is a different API, and it does publish them.

    What it publishes is a TARGET, not an achievement. `policy_attached_to_apps`
    on the parent limb is what decides whether this number governs anything.
    """

    policy_name: str = Field(..., description="Resilience Hub policy name")
    policy_ref: Optional[str] = Field(
        None, description="Account-masked policy ARN tail. Never a full ARN."
    )
    disruption: str = Field(..., description="AZ | Hardware | Region | Software")
    rto_seconds: Optional[int] = Field(
        None, description="Declared recovery TIME objective. None if the policy omits it."
    )
    rpo_seconds: Optional[int] = Field(
        None, description="Declared recovery POINT objective. None if the policy omits it."
    )


class WellArchitectedAssurance(BaseModel):
    """AWS Well-Architected Tool — the actual tool, not AVA's scoring of prose.

    WHY THIS LIMB EXISTS AT ALL. AVA scores an Agentic AI Lens itself and reports a
    maturity level from it. That score is AVA's own reading of published guidance;
    it is not an AWS-attested review, and a customer looking at a maturity level
    beside an AWS logo may reasonably assume otherwise. `workloads == 0` is the
    honest refutation, and it is strictly stronger than silence.

    `agentic_lens_available` is worth its own field: the Well-Architected Tool's
    official lens catalog has no Agentic AI lens under any name. The closest thing
    AWS ships is the Generative AI Lens (`genai_lens_available`). So the lens AVA
    scores cannot be applied in the tool even if a workload existed.
    """

    status: str = Field("unmeasured", description=_STATUS_DESC)
    workloads: Optional[int] = Field(
        None, description="Workloads in the WA Tool. 0 means measured-and-zero."
    )
    lenses_available: Optional[int] = Field(
        None, description="Lenses the account can apply. AVAILABLE, not applied."
    )
    custom_lenses: Optional[int] = Field(
        None, description="Non-AWS_OFFICIAL lenses — a customer-authored or shared lens."
    )
    genai_lens_available: Optional[bool] = Field(
        None, description="Is the AWS official Generative AI Lens in the catalog?"
    )
    agentic_lens_available: Optional[bool] = Field(
        None,
        description=(
            "Is any lens named for agentic AI in the catalog? Measured False on this "
            "account: no such official lens exists, so AVA's Agentic AI Lens score has "
            "no counterpart in the tool."
        ),
    )
    reviewed_workloads: Optional[int] = Field(
        None,
        description=(
            "Workloads with at least one lens review. Exact and 0 when `workloads` is 0 "
            "(no review can exist without a workload — ListLensReviews requires a "
            "WorkloadId). A FLOOR when the review walk hit its cap or deadline."
        ),
    )
    review_walk_complete: Optional[bool] = Field(
        None, description="False when the per-workload review walk was cut short."
    )
    note: Optional[str] = None


class ResilienceHubAssurance(BaseModel):
    """AWS Resilience Hub — apps, assessments, and the declared RTO/RPO targets.

    The three counts are deliberately separate rather than summarised. Measured on
    this account: 0 apps, 0 assessments, 1 policy carrying four RTO/RPO pairs. A
    single boolean, or a single "resilience configured" count, would read as
    partial coverage; the truth is that a complete set of recovery targets exists
    and governs NOTHING, because no application is attached to it and no
    assessment has ever run. That is a sharper finding than either number alone.
    """

    status: str = Field("unmeasured", description=_STATUS_DESC)
    apps: Optional[int] = Field(None, description="Applications onboarded to Resilience Hub.")
    assessments: Optional[int] = Field(
        None, description="Resilience assessments ever run. 0 = measured, never assessed."
    )
    policies: Optional[int] = Field(None, description="Resiliency policies defined.")
    targets: List[ResiliencyTarget] = Field(
        default_factory=list, description="Declared RTO/RPO pairs, per policy per disruption type."
    )
    policies_with_rto: Optional[int] = Field(
        None, description="Policies declaring at least one RTO."
    )
    strictest_region_rto_seconds: Optional[int] = Field(
        None,
        description=(
            "Smallest declared Region-disruption RTO across policies — the tightest "
            "commitment on record. None when no policy declares one."
        ),
    )
    policy_attached_to_apps: Optional[bool] = Field(
        None,
        description=(
            "False when policies exist and `apps` is 0: the targets are declared and "
            "attached to nothing, so they bind no workload. None when unmeasured."
        ),
    )
    truncated: bool = Field(
        False, description="A cap or deadline bit, so the counts above are floors."
    )
    note: Optional[str] = None


class FaultInjectionAssurance(BaseModel):
    """AWS Fault Injection Simulator — HKMA ART R.4.1 "stressed conditions".

    R.4.1 asks for testing under representative AND stressed conditions. FIS is
    literally the stressed half. The two counts must not be merged: a TEMPLATE is a
    plan and an EXPERIMENT is a drill, and only the second is evidence. Measured
    here: 0 and 0 — nothing has ever even been planned.
    """

    status: str = Field("unmeasured", description=_STATUS_DESC)
    experiment_templates: Optional[int] = Field(
        None, description="Experiment templates defined. A PLAN, not a drill."
    )
    experiments_run: Optional[int] = Field(
        None, description="Experiments ever started. This is the only drill evidence."
    )
    note: Optional[str] = None


class WebAclAssurance(BaseModel):
    """AWS WAFv2 — the "AI firewall" half of AVA's QoS/DDoS control.

    AVA's controls reference an AI firewall and read an API Gateway stage's
    `webAclArn`, but never WAF itself, so the control could only ever fail or pass
    on one side of the question. Two scopes are read because WAFv2 keeps them in
    separate namespaces:

      REGIONAL    ALB / API Gateway / AppSync / Cognito, in the governed region
      CLOUDFRONT  CloudFront distributions, and ONLY resolvable in us-east-1

    `cloudfront_region` records where the CLOUDFRONT read was actually issued, so a
    reader can see it was not the governed region. Measured here: 0 REGIONAL, 1
    CLOUDFRONT with 7 managed rule groups — which is why `rule_groups` exists. A
    web ACL with zero rules enforces nothing, and counting it as protection is the
    capability-versus-enforcement conflation this surface is meant to avoid.
    """

    status: str = Field("unmeasured", description=_STATUS_DESC)
    regional_web_acls: Optional[int] = Field(
        None, description="Web ACLs at REGIONAL scope in the governed region."
    )
    cloudfront_web_acls: Optional[int] = Field(
        None, description="Web ACLs at CLOUDFRONT scope. Always read in us-east-1."
    )
    cloudfront_region: Optional[str] = Field(
        None, description="Region the CLOUDFRONT-scope read was issued in (us-east-1 only)."
    )
    web_acls_with_rules: Optional[int] = Field(
        None,
        description=(
            "Web ACLs carrying at least one rule. A web ACL with 0 rules exists and "
            "enforces nothing. FLOOR when `rule_inspection_complete` is False."
        ),
    )
    rule_groups: Optional[int] = Field(
        None, description="Total rules across inspected web ACLs (managed + rate-based + custom)."
    )
    default_allow_web_acls: Optional[int] = Field(
        None,
        description=(
            "Inspected web ACLs whose default action is Allow — i.e. an allowlist of "
            "blocks rather than a denylist posture. Not a defect, but it is the "
            "difference between filtering and gating."
        ),
    )
    rule_inspection_complete: Optional[bool] = Field(
        None, description="False when the per-ACL GetWebACL walk hit its cap or deadline."
    )
    association_measurable: bool = Field(
        False,
        description=(
            "Whether ASSOCIATION to a protected resource was establishable. False for "
            "CLOUDFRONT-scope ACLs: ListResourcesForWebACL covers REGIONAL resources "
            "only, so a 0 from it is NOT evidence that a CloudFront ACL is unattached. "
            "Reported rather than silently rendered as unprotected."
        ),
    )
    note: Optional[str] = None


class ArtifactAssurance(BaseModel):
    """AWS Artifact — third-party due-diligence evidence for HKMA ART R.5.2.

    R.5.2 third-party due diligence is currently backed by a nine-entry hardcoded
    literal. Artifact's `ListReports` is a plain paginated read and returns the real
    catalog (397 on this account), so the literal can be replaced by a measurement.

    THE API IS USABLE FOR LISTING AND NOT FOR UNATTENDED DOWNLOAD. `GetReport`
    requires a `termToken`, which only `GetTermForReport` issues, and that call
    returns the terms document the caller is agreeing to. Enumerating evidence is
    therefore free and read-only; CAPTURING a report is a deliberate acceptance of
    AWS terms and is out of scope for an automated collector.
    `download_requires_terms_acceptance` states that in the response so a consumer
    does not build an evidence-attachment feature on a read that cannot support it.
    """

    status: str = Field("unmeasured", description=_STATUS_DESC)
    reports: Optional[int] = Field(
        None, description="Compliance reports available to this account."
    )
    by_category: Dict[str, int] = Field(
        default_factory=dict, description="Report count per Artifact category."
    )
    by_series: Dict[str, int] = Field(
        default_factory=dict, description="Report count per series (SOC, ISO, PCI, ...). Top entries."
    )
    explicit_acceptance_reports: Optional[int] = Field(
        None,
        description=(
            "Reports whose acceptanceType is EXPLICIT — a named agreement must be "
            "accepted before download, as opposed to PASSTHROUGH."
        ),
    )
    download_requires_terms_acceptance: bool = Field(
        True,
        description=(
            "Always True. GetReport needs a termToken from GetTermForReport, so no "
            "unattended collector can fetch a report. Listing is read-only; capture is not."
        ),
    )
    truncated: bool = Field(False, description="A cap or deadline bit; counts are floors.")
    note: Optional[str] = None


class ResilienceAssuranceResponse(BaseModel):
    """Five resilience/assurance limbs, counted rather than ORed.

    `live` is a FLOOR: True when at least one limb was measured. It is NOT a
    completeness claim and a renderer must put `limbs_measured` / `limbs_total`
    next to any badge derived from it — the same contract, for the same reason, as
    `AgentCorePostureResponse`.

    The five status buckets PARTITION `limbs_total`: every limb is in exactly one,
    and `limbs_measured + limbs_denied + limbs_not_enabled + limbs_failed +
    limbs_unmeasured == limbs_total`. A census whose buckets do not close is how a
    dropped leg vanishes instead of being reported, so the tests assert it.
    """

    well_architected: WellArchitectedAssurance = Field(default_factory=WellArchitectedAssurance)
    resilience_hub: ResilienceHubAssurance = Field(default_factory=ResilienceHubAssurance)
    fault_injection: FaultInjectionAssurance = Field(default_factory=FaultInjectionAssurance)
    web_acl: WebAclAssurance = Field(default_factory=WebAclAssurance)
    aws_artifact: ArtifactAssurance = Field(default_factory=ArtifactAssurance)

    limbs_total: int = Field(5, description="Limbs attempted. The denominator for all five counts.")
    limbs_measured: int = Field(0, description="Limbs whose read answered.")
    limbs_denied: int = Field(0, description="Limbs refused on authorization — our IAM gap.")
    limbs_not_enabled: int = Field(0, description="Limbs whose service was never switched on.")
    limbs_failed: int = Field(0, description="Limbs that errored for any other reason.")
    limbs_unmeasured: int = Field(0, description="Limbs the cap or deadline stopped before attempting.")

    live: bool = Field(
        False, description="FLOOR: at least one limb measured. NOT a completeness claim."
    )
    source: str = ""
    note: str = ""
    establishes: List[str] = Field(
        default_factory=list, description="What these numbers DO support."
    )
    does_not_establish: List[str] = Field(
        default_factory=list, description="What a reader must NOT conclude from them."
    )
    region: str = Field("", description="Governed region the regional reads were issued in.")
