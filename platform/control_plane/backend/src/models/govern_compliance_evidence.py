"""Govern Compliance Evidence Chain — mapping governance controls to compliance frameworks.

Provides a structured way to demonstrate how AVA Govern controls map to specific
compliance framework requirements (SOC 2, NIST AI RMF, ISO 42001, FFIEC, etc.).

Key concepts:
- ComplianceFramework: Enumeration of supported frameworks
- ControlMapping: How a framework control maps to AVA features
- EvidenceItem: Collected proof that a control is satisfied
- ComplianceReport: Full compliance coverage for a framework
- EvidenceExport: Auditor-ready export package
"""

from __future__ import annotations

import uuid
from datetime import datetime, timedelta
from enum import Enum
from typing import Any, Dict, List, Literal, Optional

from pydantic import BaseModel, Field

# IMPORTED, NOT REDECLARED. `ScopeUseCaseId` is an `Annotated` alias declared in
# `models/govern_operations.py` (and a second time in `models/business_case.py`); it is NOT
# in `core.use_case_scope`, which holds the regexes and the normalizers but not the pydantic
# coercion. `models/govern_use_case_artefacts.py` and `models/govern_use_case_lifecycle.py`
# both take the Govern one rather than minting a fourth copy, and this module does the same,
# so the boundary behaviour is shared: blank -> None, well-formed -> lowercased, anything
# else -> ValueError -> 422. A typo is REFUSED rather than nulled, because a nulled reference
# reads downstream as "no use case" and hides the broken pointer permanently.
#
# No import cycle: `models/govern_operations.py` imports only `core.use_case_scope`.
from models.govern_operations import ScopeUseCaseId


class ComplianceFramework(str, Enum):
    """Instruments the Evidence Chain models.

    THIS IS NOT AVA'S REGULATORY FRAMEWORK VOCABULARY, and adding a member here does not
    make AVA assess conformance with the instrument. The vocabulary of instruments AVA
    claims scope against is the 15-framework compliance catalog
    (``core.compliance_catalog.CATALOG_FRAMEWORK_META``, derived from the frontend
    ``COMPLIANCE_CENTER_FRAMEWORKS`` and the source of
    ``core.use_case_declarations.REGULATORY_FRAMEWORKS``). This enum is the much narrower
    question "which instruments does the Evidence Chain hold AVA-control mappings for".

    Two ids - ``nist-ai-rmf`` and ``iso-42001`` - are spelled identically to catalog ids and
    are DIFFERENT OBJECTS with different control-id namespaces: this enum's ``control_id``
    space for ``nist-ai-rmf`` ("GOVERN 1.1") is the catalog's ``section`` space, where the
    catalog's id is "NIST-GV-1.1". That divergence has already produced three unresolvable
    stored attestations (see ``core/compliance_catalog.py``). Do not add a member whose id
    collides with a catalog id unless you intend that overlap, and never treat a member here
    as evidence about the catalog framework of the same name.

    A member may carry NO control mappings. That is a declared state, not an omission - see
    ``services.govern_compliance_evidence_service.UNMAPPED_FRAMEWORKS``, which every member
    without mappings must be enrolled in, and which
    ``tests/test_govern_compliance_framework_accounting.py`` makes unskippable.
    """

    SOC2 = "soc2"
    NIST_AI_RMF = "nist-ai-rmf"
    ISO_42001 = "iso-42001"
    FFIEC = "ffiec"
    PCI_DSS = "pci-dss"
    GDPR_AI = "gdpr-ai"
    # Added 2026-11-30. Both are MODELLED AND UNMAPPED - see UNMAPPED_FRAMEWORKS for the
    # reason each carries no crosswalk, and read CONFORMANCE_PACK_NAMES_ARE_NOT_INSTRUMENTS
    # below before wiring either to an AWS signal.
    NIST_SP_800_53_R5 = "nist-sp-800-53-r5"
    # The Cyber Risk Institute PROFILE, a cyber-security instrument (v2.2 current). NOT the
    # catalog's `cri-fs-ai-rmf`, which is CRI's separate Financial Services AI RMF. Merging
    # the two is a RECORDED DEFECT in this repo: a surface called the AI framework a "Risk
    # Profile" and inherited a wrong organisation name and an invented emphasis from the
    # conflation. The verified distinction lives in ONE place,
    # `frontend/src/components/govern/criFsAiRmfProvenance.ts` - read it, do not restate it.
    CRI_PROFILE = "cri-profile"


# Human-readable framework names
FRAMEWORK_DISPLAY_NAMES: Dict[ComplianceFramework, str] = {
    ComplianceFramework.SOC2: "SOC 2 Type II",
    ComplianceFramework.NIST_AI_RMF: "NIST AI Risk Management Framework",
    ComplianceFramework.ISO_42001: "ISO/IEC 42001 AI Management System",
    ComplianceFramework.FFIEC: "FFIEC Model Risk Management",
    ComplianceFramework.PCI_DSS: "PCI DSS v4.0",
    ComplianceFramework.GDPR_AI: "GDPR AI Governance",
    ComplianceFramework.NIST_SP_800_53_R5: "NIST SP 800-53 Rev. 5",
    # Disambiguated in the NAME, not only in a comment: this string renders beside the
    # catalog's "CRI FS AI RMF" on surfaces that read both, and "CRI Profile" alone is what
    # the recorded conflation looked like.
    ComplianceFramework.CRI_PROFILE: "CRI Profile (cyber security, not the CRI FS AI RMF)",
}


#: WHY A CONFORMANCE-PACK NAME IS NOT EVIDENCE ABOUT THE INSTRUMENT IT NAMES.
#:
#: Measured by me against the live demo account (us-east-1) at 2026-11-30T14:31:34Z, read
#: only, via `config:describe_conformance_pack_compliance` paginated to completion:
#:
#:   - The pack named `EU-AI-ACT` and the pack named `NIST-AI-RMF` resolve to the SAME 258
#:     base Config rules. Intersection 258 of 258; zero rules unique to either pack.
#:   - Zero of those rule names reference an EU AI Act article or annex. Zero reference a
#:     NIST AI RMF function (GOVERN / MAP / MEASURE / MANAGE).
#:   - The rules are generic AWS infrastructure checks - `vpc-flow-logs-enabled`,
#:     `iam-root-access-key-check`, `ebs-snapshot-public-restorable-check`,
#:     `kms-cmk-not-scheduled-for-deletion`, and so on.
#:
#: So the pack NAME is a label an operator typed and carries no instrument semantics. Two
#: packs with two instrument names and one identical rule set cannot both be a conformance
#: measurement, and neither is. Joining `EU-AI-ACT` pack results to the catalog's
#: `eu-ai-act` controls, or `NIST-AI-RMF` pack results to this enum's `nist-ai-rmf`
#: mappings, would publish an infrastructure-hygiene percentage as a regulatory conformance
#: figure - measured-looking, server-authoritative, and false.
#:
#: The pack that IS what its name says is `ava-agentic-ai-governance-baseline`: 5 rules, all
#: AVA-authored and AgentCore-specific. A pack whose rules name their subject can be joined
#: to the thing they name. Re-measure before relying on any of this: the account was being
#: changed while it was read, and three packs present in an earlier reading
#: (`CRI-PROFILE-V2`, `ISO-42001-2023`, `NIST-SP-800-53-R5`) were already absent by
#: 2026-11-30T14:27:06Z.
CONFORMANCE_PACK_NAMES_ARE_NOT_INSTRUMENTS = (
    "An AWS Config conformance pack's NAME does not establish what it measures. Measured "
    "2026-11-30: the packs named EU-AI-ACT and NIST-AI-RMF in the demo account resolve to "
    "the same 258 generic AWS infrastructure rules, none of which cites an article, annex "
    "or framework function of either instrument. Pack results are infrastructure posture; "
    "they are not conformance with the instrument the pack is named after."
)


class EvidenceStatus(str, Enum):
    """Status of evidence collection for a control."""

    COLLECTED = "collected"
    PENDING = "pending"
    GAP = "gap"
    EXPIRED = "expired"
    # Evidence exists but is an illustrative example, not a measurement. Distinct from
    # COLLECTED because "collected" is an assertion an auditor relies on: 11 of the 12
    # collectors in govern_compliance_evidence_service return hardcoded literals, and
    # reporting those as COLLECTED told the Compliance Evidence Chain that SOC 2 controls
    # were evidenced when nothing had been gathered.
    ILLUSTRATIVE = "illustrative"


class EvidenceType(str, Enum):
    """Types of evidence that can be collected."""

    KILLSWITCH_STATUS = "killswitch_status"
    AUDIT_ARTIFACT = "audit_artifact"
    VALIDATION_PANEL = "validation_panel"
    POLICY_CONFIG = "policy_config"
    INCIDENT_METRICS = "incident_metrics"
    TOOL_TIER_CONFIG = "tool_tier_config"
    PATH_JAIL_CONFIG = "path_jail_config"
    CLOUDTRAIL_EVENTS = "cloudtrail_events"
    APPROVAL_WORKFLOW = "approval_workflow"
    ACCESS_LOG = "access_log"
    DRIFT_DETECTION = "drift_detection"
    POSTURE_SCORE = "posture_score"


class AvaControl(str, Enum):
    """AVA Govern internal controls that can satisfy framework requirements.

    NAMES HERE ARE LOAD-BEARING. Each value is cited in FRAMEWORK_MAPPINGS as a control
    that satisfies a regulatory requirement, so a name that overstates what the code does
    becomes a compliance claim. `KILLSWITCH` was named "Emergency Kill-Switch" while the
    only thing it can do is suppress one read-only harness-discovery endpoint, and on that
    basis it was credited with satisfying five `priority="critical"` controls across SOC 2,
    NIST AI RMF, ISO 42001 and GDPR - all of which require the ability to STOP an AI
    system. Before adding a value here, name the mechanism, not the aspiration.
    """

    KILLSWITCH = "killswitch"
    AUDIT_ARTIFACTS = "audit_artifacts"
    VALIDATION_PANELS = "validation_panels"
    TOOL_TIERS = "tool_tiers"
    PATH_JAILING = "path_jailing"
    HARNESS_POLICIES = "harness_policies"
    CANDIDATE_INCIDENTS = "candidate_incidents"
    CLOUDTRAIL_INTEGRATION = "cloudtrail_integration"
    RBAC = "rbac"
    APPROVAL_WORKFLOWS = "approval_workflows"
    ADVERSARIAL_REVIEW = "adversarial_review"
    DRIFT_DETECTION = "drift_detection"
    POSTURE_SCORING = "posture_scoring"
    HARNESS_DETECTION = "harness_detection"


# Display names for AVA controls
AVA_CONTROL_DISPLAY_NAMES: Dict[AvaControl, str] = {
    # NOT "Emergency Kill-Switch". It gates harness DISCOVERY - the read-only inventory of
    # which AI coding tools developers have used - and stops no agent, session or
    # invocation. The old name was the whole reason it was mapped onto stop-capability
    # controls.
    AvaControl.KILLSWITCH: "Harness Discovery Kill-Switch",
    AvaControl.AUDIT_ARTIFACTS: "Audit Artifacts (VVAH)",
    AvaControl.VALIDATION_PANELS: "Adversarial Validation Panels",
    AvaControl.TOOL_TIERS: "Tool Access Tiers",
    AvaControl.PATH_JAILING: "Path Jailing Security",
    AvaControl.HARNESS_POLICIES: "Harness Policy Engine",
    AvaControl.CANDIDATE_INCIDENTS: "Candidate Incident Detection",
    AvaControl.CLOUDTRAIL_INTEGRATION: "CloudTrail Integration",
    AvaControl.RBAC: "Role-Based Access Control",
    AvaControl.APPROVAL_WORKFLOWS: "Human Approval Workflows",
    AvaControl.ADVERSARIAL_REVIEW: "Adversarial Security Review",
    AvaControl.DRIFT_DETECTION: "Configuration Drift Detection",
    AvaControl.POSTURE_SCORING: "Risk Posture Scoring",
    AvaControl.HARNESS_DETECTION: "Harness Discovery & Detection",
}


class ControlMapping(BaseModel):
    """Maps a compliance framework control to AVA Govern controls."""

    framework: ComplianceFramework = Field(..., description="Compliance framework")
    control_id: str = Field(
        ..., description="Framework control ID (e.g., 'CC6.1', 'GOVERN 1.1')"
    )
    control_name: str = Field(..., description="Control name")
    description: str = Field(..., description="Control description/requirement")
    ava_controls: List[AvaControl] = Field(
        default_factory=list,
        description="AVA controls that satisfy this requirement",
    )
    evidence_types: List[EvidenceType] = Field(
        default_factory=list,
        description="Types of evidence that prove compliance",
    )
    priority: str = Field(
        default="medium", description="Priority: critical, high, medium, low"
    )
    notes: Optional[str] = Field(None, description="Implementation notes")
    limitations: Optional[str] = Field(
        None,
        description=(
            "What this mapping does NOT establish, and why an AVA control was removed "
            "from `ava_controls` rather than left in place. Populated where a control was "
            "previously credited to a capability AVA does not have: a reader comparing "
            "`ava_controls` against the control description needs to know the omission is "
            "deliberate, or the next person restores the claim. This is documentation, not "
            "a scoring input - `_compute_coverage` reads evidence provenance, so removing "
            "the control from `ava_controls` is what actually stops the false credit."
        ),
    )


class EvidenceItem(BaseModel):
    """A piece of collected evidence for a control mapping."""

    evidence_id: str = Field(
        default_factory=lambda: f"ev-{uuid.uuid4().hex[:12]}",
        description="Unique evidence ID",
    )
    control_mapping_id: str = Field(
        ..., description="ID of control mapping (framework#control_id)"
    )
    evidence_type: EvidenceType = Field(..., description="Type of evidence")
    source: str = Field(
        ..., description="AVA feature that produced the evidence"
    )
    data: Dict[str, Any] = Field(
        default_factory=dict, description="Actual evidence data"
    )
    collected_at: datetime = Field(default_factory=datetime.utcnow)
    validity_period_days: int = Field(
        default=90, description="How long this evidence is valid"
    )
    status: EvidenceStatus = Field(default=EvidenceStatus.COLLECTED)
    collected_by: str = Field(default="system", description="Who collected the evidence")
    scope_use_case_id: ScopeUseCaseId = Field(
        default=None,
        description=(
            "The `uc-<10hex>` use case this item was FILED UNDER, or null when it was "
            "collected for the account rather than for one use case.\n\n"
            "SPARSE AND OPTIONAL, both deliberately. Every item collected before this field "
            "existed, and every item the account-scoped `/frameworks/{fw}/evidence/"
            "{control_id}` route collects today, is unanchored - and `null` there is a FACT "
            "(this item is not attributed to any use case), not a defect. Making it "
            "required would have meant inventing an anchor for the account-scoped corpus, "
            "which is the 'one use case's package satisfied by another's artefacts' failure "
            "that `models/govern_use_case_gates.py` REQ-18 and "
            "`models/govern_use_case_evidence.py` EV-ASR-06 both record as the reason this "
            "store could not be read per use case at all.\n\n"
            "WHAT THE ANCHOR DOES NOT DO. It records which use case an item was collected "
            "FOR; it does NOT turn an account-scoped reading into a fact about that use "
            "case. Every collector in `GovernComplianceEvidenceService` reads an "
            "account-level or in-process source, so an anchored item's `data` is identical "
            "whichever use case is named - which is why the completeness read counts only "
            "`provenance=\"measured\"` items and publishes the illustrative count beside "
            "them rather than summing the two."
        ),
    )
    provenance: Literal["measured", "illustrative"] = Field(
        default="illustrative",
        description=(
            "Whether `data` was read from a real source or is a worked example. Defaults to "
            "ILLUSTRATIVE deliberately: a new collector must opt in to claiming it measured "
            "something, rather than inheriting a claim it may not have earned. Only set "
            "'measured' when every field in `data` came from the named source."
        ),
    )

    @property
    def expires_at(self) -> datetime:
        """Calculate expiration timestamp."""
        return self.collected_at + timedelta(days=self.validity_period_days)

    @property
    def is_expired(self) -> bool:
        """Check if evidence has expired."""
        return datetime.utcnow() > self.expires_at


class ControlCoverage(BaseModel):
    """Coverage status for a single control."""

    control_id: str
    control_name: str
    description: str
    ava_controls: List[str]  # Display names
    evidence_status: EvidenceStatus
    evidence_count: int = 0
    last_evidence_at: Optional[datetime] = None
    gap_reason: Optional[str] = None


# ─────────────────────────────────────────────────────────────────────────────
# Storage honesty
# ─────────────────────────────────────────────────────────────────────────────
#
# "Evidence Chain" is a NAME, not a mechanism. There is no chain: no prev_hash, no
# digest, no sequence number, no signature, and nothing is appended anywhere - the whole
# store is one class-level dict in process memory
# (govern_compliance_evidence_service._evidence_store). Three consequences a consumer
# cannot see from the payload, which is why they are stated in it:
#
#   1. It does not survive a restart. Every item is re-collected on the next request.
#   2. With more than one worker process, each worker holds a DIFFERENT dict, so two
#      identical export requests can legitimately return different packages.
#   3. Nothing establishes chain of custody. An item carries `collected_at` and
#      `provenance`, and that is the whole of its integrity story.
#
# `persisted: False` is a field rather than prose so a machine consumer can gate on it,
# and it is hardcoded False rather than computed: a computed value would read as True the
# day someone adds a cache, which is not the same as durability. Flip it only when the
# store is genuinely durable, and add the chain fields at the same time or not at all - a
# hash chain over a dict that dies on restart would be theatre.
STORAGE_NOT_PERSISTED_NOTE = (
    "Evidence is held in PROCESS MEMORY only (a class-level dict), not in a database. It "
    "does not survive a restart and is re-collected on demand, and with multiple worker "
    "processes each worker holds a different store - so two identical requests can return "
    "different results. Despite the 'Evidence Chain' name there is no hash chain, digest "
    "or chain of custody: nothing here is tamper-evident. Do not treat this as a durable "
    "or auditable record."
)


class ComplianceReport(BaseModel):
    """Full compliance report for a framework."""

    report_id: str = Field(
        default_factory=lambda: f"rpt-{uuid.uuid4().hex[:12]}",
        description="Report ID",
    )
    framework: ComplianceFramework
    framework_name: str
    coverage_percentage: float = Field(
        ..., ge=0, le=100, description="Percentage of controls with evidence"
    )
    total_controls: int
    covered_controls: int
    pending_controls: int
    gap_controls: int
    control_coverages: List[ControlCoverage] = Field(default_factory=list)
    evidence_items: List[EvidenceItem] = Field(default_factory=list)
    gaps: List[str] = Field(
        default_factory=list, description="Control IDs with gaps"
    )
    generated_at: datetime = Field(default_factory=datetime.utcnow)
    generated_by: str = Field(default="system")
    validity_days: int = Field(
        default=90, description="Report validity period"
    )
    # See STORAGE_NOT_PERSISTED_NOTE above.
    persisted: bool = Field(
        default=False,
        description=(
            "Whether the evidence behind this report is stored durably. Always False "
            "today: the evidence store is a process-memory dict."
        ),
    )
    note: Optional[str] = Field(
        default=STORAGE_NOT_PERSISTED_NOTE,
        description="Honest note on how the evidence behind this report is stored.",
    )


class EvidenceExport(BaseModel):
    """Auditor-ready export package."""

    export_id: str = Field(
        default_factory=lambda: f"exp-{uuid.uuid4().hex[:12]}",
        description="Export ID",
    )
    framework: ComplianceFramework
    framework_name: str
    export_format: str = Field(default="json", description="Export format (json/csv)")
    generated_at: datetime = Field(default_factory=datetime.utcnow)
    generated_by: str = Field(default="system")

    # Metadata
    organization: str = Field(default="AVA Platform")
    reporting_period_start: datetime
    reporting_period_end: datetime

    # Content
    report: ComplianceReport
    evidence_summary: Dict[str, int] = Field(
        default_factory=dict, description="Count of evidence by type"
    )
    attestation_statement: str = Field(
        default="",
        description="Statement attesting to evidence completeness",
    )
    # See STORAGE_NOT_PERSISTED_NOTE above. Repeated on the export rather than left to the
    # nested report: this object is the thing described as "auditor-ready", so it is the
    # one a consumer is most likely to read on its own and most likely to mistake for a
    # durable artifact.
    persisted: bool = Field(
        default=False,
        description=(
            "Whether the exported evidence came from durable storage. Always False "
            "today: the evidence store is a process-memory dict, so this package is a "
            "snapshot of one worker at one moment, not a retrieval of a stored record."
        ),
    )
    note: Optional[str] = Field(
        default=STORAGE_NOT_PERSISTED_NOTE,
        description="Honest note on how the exported evidence is stored.",
    )


class FrameworkCoverageResponse(BaseModel):
    """Response for framework coverage API."""

    framework: ComplianceFramework
    framework_name: str
    total_controls: int
    covered_controls: int
    pending_controls: int
    gap_controls: int
    coverage_percentage: float
    last_updated: Optional[datetime] = None
    # WHY `mapped` TRAVELS WITH THE COVERAGE FIGURE. Without it, an unmapped framework and
    # a fully-mapped framework whose every control failed are the SAME payload: zeros
    # across the board with `coverage_percentage: 0.0`. A renderer cannot tell them apart,
    # and the one it is most likely to draw - a red 0% dial - asserts a measured compliance
    # failure over an estate that was never assessed. `gap_controls: 0` compounds it by
    # reading as "no gaps" when in fact nothing is mapped at all.
    #
    # Deliberately NOT inferred from `total_controls == 0` by the consumer: that is the
    # inference every consumer currently gets wrong, and the server is the only place that
    # knows whether zero controls is a decision or an omission.
    mapped: bool = Field(
        default=True,
        description=(
            "Whether AVA holds control mappings for this framework at all. False means "
            "MODELLED, NOT MAPPED: the framework is listed so its absence is visible, but "
            "no control is crosswalked to an AVA control and the zeros below are not a "
            "measurement of anything. Do not render a percentage when this is False."
        ),
    )
    unmapped_reason: Optional[str] = Field(
        default=None,
        description=(
            "Why this framework carries no control mappings. Non-null exactly when "
            "`mapped` is False; sourced from "
            "`services.govern_compliance_evidence_service.UNMAPPED_FRAMEWORKS`."
        ),
    )
    # See STORAGE_NOT_PERSISTED_NOTE above. This matters specifically for a coverage
    # figure: `covered_controls` counts controls whose evidence is in the dict RIGHT NOW,
    # so a restart takes the number to 0 and a second worker can answer differently -
    # neither of which is a change in the estate.
    persisted: bool = Field(
        default=False,
        description=(
            "Whether the evidence this coverage figure counts is stored durably. Always "
            "False today: the evidence store is a process-memory dict."
        ),
    )
    note: Optional[str] = Field(
        default=STORAGE_NOT_PERSISTED_NOTE,
        description="Honest note on how the counted evidence is stored.",
    )


class FrameworkListResponse(BaseModel):
    """Response listing all supported frameworks."""

    frameworks: List[Dict[str, Any]] = Field(default_factory=list)
    total: int = 0


class ControlMappingsResponse(BaseModel):
    """Response listing control mappings for a framework."""

    framework: ComplianceFramework
    framework_name: str
    mappings: List[ControlMapping] = Field(default_factory=list)
    total: int = 0


class EvidenceResponse(BaseModel):
    """Response for evidence collection."""

    control_mapping_id: str
    evidence_items: List[EvidenceItem] = Field(default_factory=list)
    status: EvidenceStatus
    total: int = 0
    # See STORAGE_NOT_PERSISTED_NOTE above. Carried here as well as on the aggregates
    # because this is the endpoint that returns the stored items themselves, so a caller
    # holding this payload is the one most likely to believe it was retrieved.
    persisted: bool = Field(
        default=False,
        description=(
            "Whether these evidence items are stored durably. Always False today: the "
            "evidence store is a process-memory dict."
        ),
    )
    note: Optional[str] = Field(
        default=STORAGE_NOT_PERSISTED_NOTE,
        description="Honest note on how these evidence items are stored.",
    )


# ─────────────────────────────────────────────────────────────────────────────
# The per-use-case read: what is recorded FOR one use case, and whether that is
# a COMPLETE package
# ─────────────────────────────────────────────────────────────────────────────
#
# WHY THIS EXISTS. `models/govern_use_case_gates.py` REQ-18 ("Evidence package complete",
# `source_check="evidence_complete"`, `threshold=5`) has `signal=SIGNAL_NONE`, and its
# recorded `unmeasurable_reason` names this module: the store keys every item on
# `(framework, control_id)` and carries no use-case field. `EV-ASR-06` ("Test results for
# this use case") in `models/govern_use_case_evidence.py` records the SAME gap in almost the
# same words, under `static_gap_kind=NO_SIGNAL`. The anchor above closes the KEY half of
# both. These models are what a gate reads off it.
#
# WHAT "COMPLETE" MEANS HERE, AND WHY IT IS NOT A COUNT. The source platform this
# requirement table was ported from graded this as a bare count of recorded artefacts
# (hence `threshold=5`; its own evidence arrays hold 35 items across 6 use cases, i.e. ~5.8
# each). A count of what somebody happened to record is not completeness: the numerator IS
# the population, so recording five anything satisfies it and recording the five WRONG
# things satisfies it identically. Completeness needs a DENOMINATOR established somewhere
# other than the recorded items.
#
# The denominator used here is the CONTROL SET OF THE FRAMEWORKS THE USE CASE DECLARED IT IS
# IN SCOPE OF. Both sides are then in the same units - a control of a framework - which is
# the property that makes the fraction mean anything: the numerator counts controls with
# anchored measured evidence, the denominator counts controls of the in-scope frameworks.
# The framework scope comes from the use case's own declaration
# (`DeclaredGovernance.regulatory_frameworks`, the field REQ-08 already reads) and the
# control set from `services.govern_compliance_evidence_service.FRAMEWORK_MAPPINGS`, which
# is code. Neither is derived from what has been collected.
#
# THE DENOMINATOR IS PASSED IN RATHER THAN READ HERE, and that is a design decision rather
# than laziness. The declaration lives in the prioritization table, which the gate engine
# already reads for REQ-08; opening a second reader of it from this service is the move
# `models/govern_use_case_evidence.py` EV-PUR-01 explicitly refuses ("two readers of one
# table is how two surfaces start disagreeing about how many use cases exist"). Passing it
# in also makes the no-denominator case STRUCTURAL: with nothing supplied there is nothing
# to divide by, so the verdict is INDETERMINATE by construction and not by a guard somebody
# can delete.


#: Store sources under which a read came from something that SURVIVES A RESTART.
#:
#: THE ONE DEFINITION OF "DURABLE" ON THIS SURFACE, and `UseCaseEvidencePackage.durable` is
#: derived from it rather than from a module-level literal. It used to be a
#: `STORE_IS_DURABLE: bool = False` class constant on the service - correct while there was
#: no table, and wrong the moment there was one, because durability is a property of THE READ
#: THAT HAPPENED and not of the build. A `memory` read is real and not durable; an
#: `unavailable` read is not even that.
#:
#: A FROZENSET WITH ONE MEMBER RATHER THAN `source == "dynamodb"` inline, because the
#: comparison is made in three places (the verdict, `persisted`, and the note selection) and
#: three copies of a durability test is three places it can stop agreeing.
DURABLE_STORE_SOURCES: frozenset = frozenset({"dynamodb"})

#: The note for a per-use-case read that DID come from the durable table. The counterpart of
#: STORAGE_NOT_PERSISTED_NOTE, which stays attached to the four account-scoped responses
#: because it stays TRUE of them - their store is still a process dict.
#:
#: WHAT IT CONCEDES IS THE POINT. Durability closes exactly one of the three things
#: STORAGE_NOT_PERSISTED_NOTE discloses: the rows now survive a restart and every worker
#: reads the same ones. It closes NEITHER of the other two - there is still no hash chain, no
#: digest and no chain of custody, and an anchored item's contents are still an account-level
#: reading filed under a use case. Saying "persisted" without saying that would let a reader
#: upgrade the whole payload's credibility on the strength of one fixed property, which is
#: the move the "Evidence Chain" name already invites.
USE_CASE_EVIDENCE_DURABLE_NOTE = (
    "This evidence was read from the durable compliance table (DynamoDB, point-in-time "
    "recovery enabled), so it survives a restart and every worker process reads the same "
    "rows - which is what the process-memory store could not do. That is the ONLY property "
    "durability adds. There is still no hash chain, digest, signature or chain of custody "
    "behind the 'Evidence Chain' name: nothing here is tamper-evident. Rows are APPEND-ONLY "
    "and nothing is edited or deleted, so a re-collection adds rows beside the earlier ones "
    "rather than replacing them."
)


class UseCaseEvidenceVerdict(str, Enum):
    """THREE-VALUED, about the READ. The third value is the reason this is not a bool.

    * `recorded` - the store was read and holds at least one item anchored to this use case.
    * `absent`   - the store was read and holds none. A MEASURED absence, of a RECORD.
    * `unknown`  - the store could not be read, or the anchor was malformed. Nothing was
                   measured, so this is not a statement about the use case at all.

    Collapsing `unknown` into `absent` is the failure this whole surface is shaped against:
    it reports an unreadable store as a use case with no evidence, which is a compliance
    finding manufactured out of an outage. Same vocabulary and same mapping as
    `models.govern_use_case_artefacts.ArtefactVerdict`, deliberately, so one condition on
    two neighbouring surfaces does not acquire two names.
    """

    RECORDED = "recorded"
    ABSENT = "absent"
    UNKNOWN = "unknown"


class EvidencePackageVerdict(str, Enum):
    """Whether the evidence package for one use case is COMPLETE. Three-valued.

    THE GATE MAPPING, stated here so the gate table does not have to invent it:
    `complete` -> met, `incomplete` -> UNMET (a measured shortfall against a stated
    denominator), `indeterminate` -> UNMEASURABLE.

    `indeterminate` IS NOT A FOURTH WAY OF SAYING INCOMPLETE. It is the answer whenever
    there is no honest denominator to measure against - no framework scope was supplied, the
    use case assessed that no framework applies, a declared framework has no controls in
    this store, or the read did not complete. Every one of those would otherwise fall
    through to a `0 of 0` that reads as 100%, which is the empty-population pass this module
    refuses.
    """

    COMPLETE = "complete"
    INCOMPLETE = "incomplete"
    INDETERMINATE = "indeterminate"


class EvidencePackageBlocker(str, Enum):
    """WHY a package is not `complete`. Each kind needs a different fix, and they do NOT
    all land on the same person.

    Published as a list on the response rather than folded into one sentence, because the
    distinction between "this use case owes evidence" and "this platform cannot produce
    evidence" is the distinction `models/govern_use_case_evidence.py` keeps `gap_count` and
    `platform_gap_count` separate to preserve: the two must never land on one list.
    """

    #: No framework scope was supplied, so there is no denominator. The declaration was not
    #: read, or the caller did not pass it.
    SCOPE_NOT_SUPPLIED = "scope-not-supplied"
    #: The use case declared `none-apply`, or an empty list. An assessed "no framework
    #: applies" is a real decision and is NOT completeness: there is no package to be
    #: complete, so the denominator is absent rather than zero.
    NO_FRAMEWORK_IN_SCOPE = "no-framework-in-scope"
    #: A declared framework has no control mappings in THIS store, so the obligation it
    #: creates cannot be evidenced here and the denominator is unknowable rather than
    #: smaller. Reported rather than silently dropped: dropping it would shrink the
    #: denominator to what the platform happens to cover and call that complete.
    FRAMEWORK_NOT_IN_STORE = "framework-not-in-store"
    #: The store could not be read, or the anchor was malformed.
    READ_FAILED = "read-failed"
    #: Controls in the denominator have no anchored, unexpired, measured evidence item.
    #: OUTSTANDING WORK on this use case - the only blocker here that is.
    EVIDENCE_NOT_RECORDED = "evidence-not-recorded"
    #: Anchored items exist for a control and every one of them is `illustrative`. A worked
    #: example filed under a use case evidences nothing, and counting it would reproduce the
    #: defect `EvidenceStatus.ILLUSTRATIVE` was added to remove.
    EVIDENCE_ILLUSTRATIVE_ONLY = "evidence-illustrative-only"
    #: Every required control is satisfied AND the store is a process-memory dict. A
    #: governance verdict resting on state that dies on restart and differs per worker is
    #: false five minutes later, so this REFUSES the `complete` verdict rather than
    #: qualifying it in a note. See `STORAGE_NOT_PERSISTED_NOTE`, whose last sentence is
    #: "Do not treat this as a durable or auditable record."
    STORE_NOT_DURABLE = "store-not-durable"


class RequiredControlEvidence(BaseModel):
    """One control in the denominator, and what is anchored against it for this use case.

    Published per control rather than only as a total, because `3 of 19` does not tell an
    operator which three. The counts are kept apart rather than summed for the reason
    `get_framework_coverage` keeps them apart: a measured item is evidence, an illustrative
    one is a worked example, and an expired one was evidence.
    """

    framework: ComplianceFramework
    framework_name: str
    control_id: str
    control_name: str
    priority: str
    satisfied: bool = Field(
        description=(
            "True when at least one anchored item for this control is `measured` and "
            "unexpired. Illustrative and expired items never satisfy a control."
        )
    )
    measured_item_count: int = 0
    illustrative_item_count: int = 0
    expired_item_count: int = 0


class UseCaseEvidencePackage(BaseModel):
    """What the compliance-evidence store holds FOR one use case, and whether it is complete.

    `read_verdict` and `package_verdict` are SEPARATE FIELDS and a consumer needs both.
    "The store was read and holds nothing anchored to this use case" (`absent`) and "the
    package is not complete" (`incomplete`) are different statements, and the second can be
    true while the first is false. Collapsing them would make an unreadable store
    indistinguishable from a use case that owes evidence.
    """

    use_case_id: str
    read_verdict: UseCaseEvidenceVerdict
    package_verdict: EvidencePackageVerdict
    blockers: List[EvidencePackageBlocker] = Field(
        default_factory=list,
        description=(
            "Every reason the verdict is not `complete`, in declaration order. Empty "
            "exactly when the verdict IS `complete`."
        ),
    )

    # ── the denominator ──
    in_scope_frameworks: List[str] = Field(
        default_factory=list,
        description=(
            "The declaration terms that were supplied and that this store holds controls "
            "for, normalized. The denominator's provenance."
        ),
    )
    unmappable_frameworks: List[str] = Field(
        default_factory=list,
        description=(
            "Declared terms this store holds NO control mappings for. Non-empty forces "
            "`indeterminate`: the use case is in scope of something the store cannot "
            "evidence, so the denominator is unknowable rather than smaller."
        ),
    )
    required_count: Optional[int] = Field(
        None,
        description=(
            "The DENOMINATOR: controls of the in-scope frameworks. NULL - never 0 - when no "
            "denominator could be established, and that distinction is the single most "
            "important field on this model. A 0 here would invite `0 of 0 = 100%`, which is "
            "the empty-population pass; null says there was nothing to divide by."
        ),
    )
    satisfied_count: int = Field(
        0, description="Controls in the denominator with anchored measured unexpired evidence."
    )
    required_controls: List[RequiredControlEvidence] = Field(default_factory=list)

    # ── what was actually anchored ──
    anchored_item_count: int = Field(
        0, description="Every item anchored to this use case, whatever its provenance."
    )
    measured_item_count: int = 0
    illustrative_item_count: int = 0
    expired_item_count: int = 0

    # ── the honest-degrade triple, plus the durability fact ──
    durable: bool = Field(
        description=(
            "Whether the store this answer came from SURVIVES A RESTART. Derived from "
            "`source` via `DURABLE_STORE_SOURCES` - a property of the read that happened, "
            "never a build-time constant.\n\n"
            "False REFUSES a `complete` verdict; it does not merely annotate one. A "
            "governance verdict resting on a process dict differs between two workers and "
            "is gone after a restart, so an honest UNMEASURABLE is worth more than a "
            "`complete` that evaporates. This is why a `memory` read that holds every "
            "required control's evidence still grades `indeterminate`."
        )
    )
    persisted: bool = Field(
        default=False,
        description=(
            "Whether the counted evidence is stored durably. TRUE when this read came from "
            "the compliance table, False for the in-memory fallback and for a read that did "
            "not complete.\n\n"
            "COMPUTED HERE, UNLIKE THE FOUR ACCOUNT-SCOPED RESPONSES IN THIS MODULE, which "
            "hardcode it False. Their comment gives the reason for the hardcoding - 'a "
            "computed value would read as True the day someone adds a cache, which is not "
            "the same as durability' - and it still applies to them, because their store is "
            "still a process dict. This field is computed from the STORE SOURCE, which is "
            "durability itself and not a proxy for it: `dynamodb` means the row came out of "
            "the table."
        ),
    )
    live: bool = Field(
        description=(
            "Whether the READ happened, not whether anything was found. False for an "
            "unreadable store, for a malformed anchor, and for the in-memory fallback - "
            "which is REAL but is not a read of the store of record."
        )
    )
    source: str = Field(
        description=(
            "dynamodb | memory | unavailable | invalid-id. TRI-STATE on the store plus the "
            "no-lookup case, because a boolean cannot carry them: `memory` means no table "
            "is configured so this process's dict IS the store, while `unavailable` means a "
            "table is configured and the call FAILED. Collapsing those two reports an "
            "absent setting as an outage."
        )
    )
    observed: str = Field(
        description=(
            "The sentence a gate can publish as its `observed`. Always names what was read "
            "and from where, so a reader is never left to assume an auditor's package was "
            "inspected."
        )
    )
    claim: str = Field(
        description="Exactly what this answer asserts. Never more than the store supports."
    )
    does_not_claim: str = Field(
        description=(
            "Exactly what it does NOT assert. Required rather than optional: a verdict "
            "without this field is the one that gets rendered as a passing control."
        )
    )
    note: Optional[str] = Field(
        default=None,
        description=(
            "One concrete sentence per blocker, then the STORAGE note for whichever store "
            "answered - `USE_CASE_EVIDENCE_DURABLE_NOTE` for a table read, "
            "`STORAGE_NOT_PERSISTED_NOTE` otherwise. Never both, and never the wrong one: "
            "emitting the not-persisted note beside a durable read would be a false "
            "disclosure, and emitting the durable note beside a memory read would be the "
            "much worse inverse."
        ),
    )
    unparseable: int = Field(
        0,
        description=(
            "Stored rows this code could not parse. Published as a visible gap rather than "
            "swallowed: for an evidence store an unparseable record is itself a finding, "
            "and one bad row must not take out the read."
        ),
    )


class ComplianceEvidenceStoreSnapshot(BaseModel):
    """One read of the durable per-use-case evidence store. Carries its own `live`.

    TRI-STATE `source`, for the reason `ArtefactStoreSnapshot` and
    `GovernUseCaseLifecycleService._load_all` both spell out at length: `dynamodb` (the table
    answered), `memory` (no table is CONFIGURED, so this process's dict IS the store),
    `unavailable` (a table is configured and the call FAILED). A boolean cannot carry those
    three, and collapsing the last two reports an absent setting as an outage.

    `items` IS KEYED BY `evidence_id`, NOT BY CONTROL, and that follows the artefact store
    rather than the process dict this replaces. The store is APPEND-ONLY: two collections for
    one control are two rows, so a per-control dict would make a fallback write overwrite the
    row it was meant to sit beside. The old process dict held `control_key -> List[item]` and
    REPLACED the list on every collection, which was tolerable while nothing survived a
    restart and is not once rows are durable - replacing would be an unaudited deletion of
    evidence.
    """

    items: Dict[str, EvidenceItem] = Field(
        default_factory=dict,
        description="`evidence_id` -> item. Every anchored row on the partition.",
    )
    unparseable: int = 0
    source: str = Field(description="dynamodb | memory | unavailable")
    live: bool

    @property
    def durable(self) -> bool:
        """Whether this read came from a store that survives a restart. One definition."""
        return self.source in DURABLE_STORE_SOURCES
