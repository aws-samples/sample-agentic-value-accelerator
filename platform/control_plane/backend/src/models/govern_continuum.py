"""AWS Continuum / AWS Security Agent: exposure-validation adoption vs ACTIVITY.

AWS Security Agent is now part of AWS Continuum, AWS's exposure-management service
(docs.aws.amazon.com/securityagent/latest/userguide/what-is.html titles the page "What is
AWS Security Agent (now part of AWS Continuum)?"). Two API surfaces back one product and
they are read independently here, because they fail independently:

  * `securityagent` - applications, agent spaces, target domains, and the three
    continuous-validation artifacts (penetration tests, threat models, code reviews).
  * `continuum` - collectors, environments. ABSENT from the pinned boto3 floor this repo
    shipped with (1.43.0); present from 1.43.118. See the service module for how that
    absence is reported.

EXISTENCE IS NOT COVERAGE, AND THIS SURFACE IS THE PUREST CASE OF IT
--------------------------------------------------------------------
Measured on the reference account (us-east-1, 2026-10-23): 1 Security Agent application,
1 agent space, 1 target domain in `VERIFIED` state - and 0 penetration tests, 0 threat
models, 0 code reviews, ever. The service is adopted, its enablement precondition is
satisfied, and no exposure validation has ever been performed.

A probe that answered "is AWS Security Agent enabled?" would report that account green.
That is the exact conflation `core/guardrail_coverage` exists to stop and that eight
auto-detection probes in `govern_compliance_service` were fixed for. So adoption
(`applications_total`, `agent_spaces_total`) and activity (`validation`,
`spaces_validated`) are separate fields with separate liveness, and no field here is
derived from another. An agent space existing with zero artifacts is a FAILING control.

A MEASURED ZERO IS THE LIKELIEST TRUE ANSWER HERE, SO IT HAS TO SURVIVE
----------------------------------------------------------------------
Every count that could not be read is `None`, never `0`. On this surface that distinction
carries the whole finding: `pentests_total == 0` is "no penetration test has ever been
defined in this account", a real and damning exposure-governance gap, while
`pentests_total is None` is "AVA could not ask". They support opposite conclusions and a
consumer must not render them the same way.

THREE BUCKETS OVER THE AGENT SPACES, NEVER TWO
----------------------------------------------
    spaces_measured == spaces_validated + spaces_never_validated
    spaces_measured + spaces_unmeasured == agent_spaces_total

A space counts as `validated` when any one of its three artifact counts was measured
above zero; as `never_validated` only when ALL THREE answered and all three were zero;
and as `unmeasured` otherwise. The asymmetry is deliberate and it is what keeps the
conclusion monotone: one measured artifact is enough to prove activity, but proving the
ABSENCE of activity requires every read to have answered. A space with 0 pentests, 0 code
reviews and a refused `ListThreatModels` is `unmeasured`, not `never_validated`.

`live` IS A FLOOR OVER EIGHT INDEPENDENT READS
---------------------------------------------
One source answering must never badge the whole panel. Same semantics `ConnectorCensus`
(multicloud_connector_service) and `AgentCorePostureResponse.categories_measured` settled
on: the envelope COUNTS its sources, and a consumer MUST render
`sources_measured`/`sources_total` beside any badge derived from `live`. One source is one
AWS list operation; see `SOURCE_OPERATIONS` in the service module for the eight.
"""

from __future__ import annotations

from typing import List, Optional

from pydantic import BaseModel, Field

# ── Verdict ladder, local on purpose ────────────────────────────────────────────────
#
# The OUTCOME vocabulary (`pass` / `fail` / `partial`) is imported from
# `core.guardrail_coverage` by the service so this surface cannot drift from every other
# Govern control on what a pass costs. The verdict KINDS are local because the shared ones
# are spelled for agents and guardrails (`every-measured-agent-unprotected`) and reusing
# them here would publish a correct ladder under a wrong noun.
VERDICT_NOT_MEASURED = "continuum-exposure-not-measured"
VERDICT_NOT_ADOPTED = "security-agent-not-adopted"
VERDICT_ENABLED_NEVER_VALIDATED = "enabled-but-never-validated"
VERDICT_SOME_NEVER_VALIDATED = "some-spaces-never-validated"
VERDICT_EVERY_SPACE_VALIDATED = "every-measured-space-validated"


class SecurityAgentApplication(BaseModel):
    """One Security Agent application. Adoption only; says nothing about activity."""

    application_id: str = Field(
        ...,
        description=(
            "MASKED to a short stable prefix. The raw id is the join key for every "
            "`Start*` operation on this application, and a count does not need it."
        ),
    )
    name: str = Field(
        ..., description="Customer-chosen application name. NOT masked - see `domain`."
    )
    domain: Optional[str] = Field(
        default=None,
        description=(
            "MASKED. The leftmost label of the raw value is the application UUID and the "
            "whole string is a live internet-reachable console endpoint for the customer's "
            "security tooling; the zone suffix is kept because that is what identifies it "
            "as a Security Agent application domain."
        ),
    )
    customer_managed_key: Optional[bool] = Field(
        default=None,
        description=(
            "True when the application declares its own KMS key. None when the summary "
            "carried no `defaultKmsKeyId` member at all, which is not the same as 'no key'."
        ),
    )


class SecurityAgentSpaceActivity(BaseModel):
    """One agent space and its three continuous-validation artifact counts.

    Each count is independently tri-state: an integer when that one list operation
    answered for this space, `None` when it did not. A space can therefore be partly
    measured, which is why `validated` is tri-state too rather than being derived from
    the counts by the consumer.
    """

    agent_space_id: str = Field(
        ..., description="MASKED to a short stable prefix, for the same reason as `application_id`."
    )
    name: str = Field(
        ...,
        description=(
            "Customer-chosen agent space name, NOT masked. It is the only field an "
            "operator can act on ('this space has run zero penetration tests') and it "
            "carries no account id, ARN or credential - the same treatment guardrail and "
            "Automated Reasoning policy names already get on this API."
        ),
    )
    created_at: Optional[str] = None
    updated_at: Optional[str] = None

    pentests: Optional[int] = Field(
        default=None,
        description="`securityagent:ListPentests` for this space. None when unmeasured, NOT 0.",
    )
    threat_models: Optional[int] = Field(
        default=None,
        description="`securityagent:ListThreatModels` for this space. None when unmeasured.",
    )
    code_reviews: Optional[int] = Field(
        default=None,
        description="`securityagent:ListCodeReviews` for this space. None when unmeasured.",
    )

    validated: Optional[bool] = Field(
        default=None,
        description=(
            "True when any artifact count was measured above zero. False ONLY when all "
            "three reads answered and all three were zero - a measured finding that this "
            "space has never been validated. None means UNMEASURED and must never render "
            "as False: the absence of activity cannot be proven from a read that failed."
        ),
    )
    unmeasured_reason: Optional[str] = Field(
        default=None,
        description="Why this space is unmeasured (masked). None when `validated` is not None.",
    )


class ValidationActivity(BaseModel):
    """One of the three continuous-validation artifact types, fanned out over the spaces.

    Three rows rather than three scalars because the three are three independent list
    operations over the same space set: `ListPentests` can be denied while
    `ListCodeReviews` answers, and collapsing them would let one failure hide inside
    another's total.
    """

    activity: str = Field(..., description="pentests | threat_models | code_reviews")
    api: str = Field(..., description="The IAM action this row's total was read with")
    total: Optional[int] = Field(
        default=None,
        description=(
            "Artifacts of this type across every MEASURED space. None when no space could "
            "be measured. 0 is a measured zero and on this surface the likeliest true "
            "answer - it means this validation has never been performed."
        ),
    )
    total_is_floor: bool = Field(
        False,
        description=(
            "True when a per-space walk truncated or timed out, or when some spaces were "
            "not read at all, so the total is a floor over the spaces that answered."
        ),
    )
    spaces_measured: Optional[int] = Field(
        default=None, description="Spaces this operation answered for. The DENOMINATOR."
    )
    spaces_unmeasured: Optional[int] = Field(
        default=None,
        description=(
            "Spaces it did not answer for - refused, errored, or skipped for a bound. "
            "Excluded from `total` rather than contributing a zero to it."
        ),
    )
    live: bool = Field(
        False,
        description=(
            "This operation answered for at least one space, OR there were no agent spaces "
            "to ask about (a measured zero of spaces is a measured zero of artifacts)."
        ),
    )
    note: Optional[str] = None


class TargetDomainVerification(BaseModel):
    """One registered target domain and its ownership-verification state.

    The enablement precondition for a penetration test: AWS requires proof of domain
    ownership (a DNS TXT record or an uploaded verification file) before a pentest may
    run against it. An unverified domain is therefore a legitimate causal explanation for
    zero penetration tests - and a VERIFIED one removes that explanation, which is the
    stronger finding.
    """

    target_domain_id: str = Field(..., description="MASKED to a short stable prefix.")
    domain_name: Optional[str] = Field(
        default=None,
        description=(
            "MASKED to `****.<zone>`. This is the literal target of a simulated attack, "
            "the most reconnaissance-sensitive string on this surface; the zone is kept "
            "because it is what tells an operator what class of asset is in scope."
        ),
    )
    verification_status: Optional[str] = Field(
        default=None,
        description=(
            "PENDING | VERIFIED | FAILED | UNREACHABLE, per the botocore 1.43.108 service "
            "model enum. None when the summary carried no status member - unknown, not "
            "unverified."
        ),
    )


class StatusCount(BaseModel):
    """How many target domains are in one verification state."""

    status: str
    count: int


class ContinuumExposureResponse(BaseModel):
    """Security Agent adoption, validation ACTIVITY, and Continuum API reachability.

    Read `spaces_validated` against `spaces_measured`, never against `agent_spaces_total`:
    `spaces_unmeasured` counts spaces whose artifact reads did not all answer, and those
    are excluded from both numerator and denominator rather than counted as unvalidated.
    """

    region: str = Field(
        ...,
        description=(
            "The GOVERNED region read (tier 2), not the control-plane region. Published "
            "because Security Agent resources are per-region and a wrong region answers "
            "200 with that region's empty inventory rather than failing."
        ),
    )

    # ── Adoption, source 1: securityagent:ListApplications ──────────────────────────
    applications: List[SecurityAgentApplication] = Field(default_factory=list)
    applications_total: Optional[int] = Field(
        default=None,
        description="Applications in this account/region. None when the list call failed.",
    )
    applications_total_is_floor: bool = False
    applications_live: bool = False
    applications_note: Optional[str] = None

    # ── Adoption, source 2: securityagent:ListAgentSpaces ───────────────────────────
    agent_spaces: List[SecurityAgentSpaceActivity] = Field(default_factory=list)
    agent_spaces_total: Optional[int] = Field(
        default=None,
        description="Agent spaces in this account/region. None when the list call failed.",
    )
    agent_spaces_total_is_floor: bool = False
    agent_spaces_live: bool = False
    agent_spaces_note: Optional[str] = None

    # ── Activity, sources 3-5: the three per-space artifact walks ───────────────────
    validation: List[ValidationActivity] = Field(
        default_factory=list, description="Exactly three rows, in a fixed order"
    )
    validation_live: bool = Field(
        False,
        description=(
            "FLOOR over the three artifact operations. Render each row's own `live` too - "
            "this being True does not mean all three answered."
        ),
    )
    spaces_validated: Optional[int] = Field(
        default=None,
        description="Measured spaces with at least one artifact of any type. The NUMERATOR.",
    )
    spaces_never_validated: Optional[int] = Field(
        default=None,
        description=(
            "Measured spaces where all three reads answered zero. A measured finding about "
            "the account, not an unknown - this is the failing-control population."
        ),
    )
    spaces_measured: Optional[int] = Field(
        default=None, description="spaces_validated + spaces_never_validated"
    )
    spaces_unmeasured: Optional[int] = Field(
        default=None,
        description="Spaces excluded from BOTH numerator and denominator. Never 'unvalidated'.",
    )
    validation_note: Optional[str] = None

    # ── Precondition, source 6: securityagent:ListTargetDomains ─────────────────────
    target_domains: List[TargetDomainVerification] = Field(default_factory=list)
    target_domains_total: Optional[int] = None
    target_domains_total_is_floor: bool = False
    target_domains_verified: Optional[int] = Field(
        default=None, description="Domains whose status was measured as VERIFIED."
    )
    target_domains_unverified: Optional[int] = Field(
        default=None,
        description=(
            "Domains measured in a NON-verified state (PENDING, FAILED, UNREACHABLE). "
            "Domains whose status member was absent are in neither count."
        ),
    )
    target_domains_by_status: List[StatusCount] = Field(default_factory=list)
    target_domains_live: bool = False
    target_domains_note: Optional[str] = None
    pentest_precondition: str = Field(
        ...,
        description=(
            "One sentence stating whether domain-ownership verification explains the "
            "penetration-test count, or whether it has been ruled out as the explanation."
        ),
    )

    # ── Continuum, sources 7-8: continuum:ListEnvironments / ListCollectors ─────────
    continuum_client_available: bool = Field(
        False,
        description=(
            "The installed boto3 can construct a `continuum` client at all. False means "
            "both Continuum counts are UNMEASURED for a client-library reason, not an AWS "
            "one - see `continuum_client_note` for the version that adds it."
        ),
    )
    continuum_client_note: Optional[str] = None
    continuum_environments_total: Optional[int] = None
    continuum_environments_live: bool = False
    continuum_collectors_total: Optional[int] = None
    continuum_collectors_live: bool = False
    continuum_note: Optional[str] = None

    # ── Verdict ─────────────────────────────────────────────────────────────────────
    verdict: str = Field(..., description="One of the VERDICT_* constants in this module")
    outcome: str = Field(..., description="pass | fail | partial, from core.guardrail_coverage")
    confidence: float = Field(..., description="How much of the verdict to believe, 0..1")
    evidence: str = Field(
        ..., description="One sentence naming which question the numbers actually answered"
    )

    # ── Honest-degrade envelope ─────────────────────────────────────────────────────
    live: bool = Field(
        ...,
        description="FLOOR: at least one of the eight sources answered. NOT a completeness claim.",
    )
    sources_measured: int = Field(
        0, description="How many of the eight independent list operations answered"
    )
    sources_total: int = Field(8, description="Independent list operations attempted")
    source: str
    note: Optional[str] = None
