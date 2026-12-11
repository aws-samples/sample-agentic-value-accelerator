"""Govern Compliance Evidence Service — collect and manage compliance evidence.

Maps AVA Govern controls to compliance framework requirements and collects
evidence proving compliance. Supports SOC 2, NIST AI RMF, ISO 42001, FFIEC,
PCI DSS, and GDPR AI frameworks.

Evidence collection:
- Kill-switch: Current status + last test timestamp
- Audit artifacts: Sample artifacts from last 30 days
- Validation panels: Panel results with verdicts
- Policy configs: Current policy configurations
- Incident metrics: Incident counts + resolution metrics

TWO SCOPES, AND THE SECOND ONE IS NEW
-------------------------------------
Evidence is collected either FOR THE ACCOUNT - keyed `(framework, control_id)`, which is
every caller that existed before 2026-11-30 and still the default - or FOR ONE USE CASE,
keyed `(framework, control_id, uc-id)` with `EvidenceItem.scope_use_case_id` set. The two
live in separate dicts and are never counted together: the account-wide corpus and one use
case's package are different populations, and summing them is the "one use case's package
satisfied by another's artefacts" failure that `models/govern_use_case_gates.py` REQ-18 and
`models/govern_use_case_evidence.py` EV-ASR-06 both record as the reason this store could
not be read per use case at all.

`use_case_evidence(uc_id, in_scope_frameworks=...)` is the per-use-case read. Read its
docstring before using it: it answers THREE read verdicts and THREE package verdicts, and
the arm that matters most is that an unreadable store reports UNKNOWN and never a zero.

WHAT THE ANCHOR DOES NOT FIX, STATED HERE BECAUSE IT IS THE FIRST THING A READER WILL ASSUME
--------------------------------------------------------------------------------------------
The anchor closes the KEY. It does not make this store a source of use-case evidence, and
two separate properties still stand in the way - both of them already recorded verbatim in
`models/govern_use_case_evidence._NO_TEST_RESULT_JOIN`, which named all three defects
together:

  1. NO REACHABLE COLLECTOR PRODUCES MEASURED EVIDENCE. 11 of the 12 collectors return
     hardcoded worked examples and mark themselves `provenance="illustrative"`. The twelfth,
     `_collect_killswitch_evidence`, is the only `measured` one and it is referenced by NO
     control mapping (re-measured at this commit: `killswitch_status` is the single
     `EvidenceType` absent from every `evidence_types` list). So every control's evidence is
     illustrative today, which is why coverage is 0.0% and why an anchored package reports
     EVIDENCE_ILLUSTRATIVE_ONLY rather than satisfaction.
  2. ~~THE STORE IS NOT DURABLE.~~ **CLOSED 2026-11-30 for the per-use-case store, and
     still TRUE of the account-scoped one.** The anchored rows are now PUT to
     `fsi-control-plane-govern-compliance` under `PK_USE_CASE_EVIDENCE`, so a package read
     from the table reports `durable: true` and can reach `complete`. `_evidence_store` -
     the ACCOUNT-scoped dict - is deliberately still process memory, so `persisted: False`
     and `STORAGE_NOT_PERSISTED_NOTE` remain exactly true on the four account-scoped
     responses that carry them.

Blocker (1) is NOT closed and is not closed by relabelling a collector: it needs one that
reads a real per-use-case source. So `complete` is now REACHABLE in principle and still
unreached in practice, which is a different and better state than before - the refusal is
now about the evidence rather than about the filing cabinet.

WHY THE TWO STORES HAVE DIFFERENT DURABILITY, WHICH IS A DECISION AND NOT AN OVERSIGHT
--------------------------------------------------------------------------------------
Persisting the account-scoped store as well was considered and rejected on three grounds:

  * `persisted: False` and `STORAGE_NOT_PERSISTED_NOTE` are TRUE of it today and are pinned
    by 13 cases in `tests/test_govern_evidence_not_persisted.py`. Persisting it would make
    those disclosures false, and they were added deliberately by a reviewer.
  * `generate_report` RE-COLLECTS any control it does not find in the dict. Persisting
    means a month-old hardcoded illustrative literal is served as current evidence, with a
    `collected_at` to match - worse than re-collecting it.
  * `discard_collected_evidence`'s own docstring says "nothing is retained, superseded or
    marked deleted, because there is no durable record to supersede". That sentence stops
    being true the moment there is one, and a discard becomes a real deletion of evidence.

The per-use-case store has none of those properties: its rows are a governance record a
gate reads, they are append-only, and nothing re-collects them behind the operator's back.
"""

from __future__ import annotations

import json
import logging
from datetime import datetime, timedelta
from typing import Any, Dict, List, Optional, Sequence, Set, Tuple

from botocore.exceptions import ClientError

from core import aws_clients
from core.ttl_cache import get_or_load, invalidate
from core.use_case_declarations import DECLARED_NONE, REGULATORY_FRAMEWORKS
from core.use_case_scope import normalize_uc_id, scope_item_attrs
from models.govern_compliance_evidence import (
    AvaControl,
    AVA_CONTROL_DISPLAY_NAMES,
    ComplianceEvidenceStoreSnapshot,
    ComplianceFramework,
    ComplianceReport,
    ControlCoverage,
    ControlMapping,
    ControlMappingsResponse,
    EvidenceExport,
    EvidenceItem,
    EvidencePackageBlocker,
    EvidencePackageVerdict,
    EvidenceResponse,
    EvidenceStatus,
    EvidenceType,
    DURABLE_STORE_SOURCES,
    FRAMEWORK_DISPLAY_NAMES,
    FrameworkCoverageResponse,
    FrameworkListResponse,
    RequiredControlEvidence,
    STORAGE_NOT_PERSISTED_NOTE,
    USE_CASE_EVIDENCE_DURABLE_NOTE,
    UseCaseEvidencePackage,
    UseCaseEvidenceVerdict,
)

logger = logging.getLogger(__name__)


# ─────────────────────────────────────────────────────────────────────────────
# Control Mappings Database
# ─────────────────────────────────────────────────────────────────────────────

# SOC 2 Control Mappings
SOC2_MAPPINGS: List[ControlMapping] = [
    ControlMapping(
        framework=ComplianceFramework.SOC2,
        control_id="CC6.1",
        control_name="Logical Access Controls",
        description="The entity implements logical access security software, infrastructure, and architectures over protected information assets to protect them from security events.",
        ava_controls=[AvaControl.TOOL_TIERS, AvaControl.PATH_JAILING, AvaControl.RBAC],
        evidence_types=[EvidenceType.TOOL_TIER_CONFIG, EvidenceType.PATH_JAIL_CONFIG, EvidenceType.ACCESS_LOG],
        priority="critical",
    ),
    ControlMapping(
        framework=ComplianceFramework.SOC2,
        control_id="CC6.2",
        control_name="User Registration and Authorization",
        description="Prior to issuing system credentials and granting system access, the entity registers and authorizes new internal and external users.",
        ava_controls=[AvaControl.RBAC, AvaControl.APPROVAL_WORKFLOWS],
        evidence_types=[EvidenceType.ACCESS_LOG, EvidenceType.APPROVAL_WORKFLOW],
        priority="critical",
    ),
    ControlMapping(
        framework=ComplianceFramework.SOC2,
        control_id="CC6.6",
        control_name="System Operations",
        description="The entity implements controls to prevent or detect and act upon the introduction of unauthorized or malicious software.",
        ava_controls=[AvaControl.AUDIT_ARTIFACTS, AvaControl.HARNESS_POLICIES],
        evidence_types=[EvidenceType.AUDIT_ARTIFACT, EvidenceType.POLICY_CONFIG],
        priority="critical",
        limitations=(
            "AvaControl.KILLSWITCH was removed from this mapping. The harness kill switch "
            "writes one DynamoDB row and suppresses ONE read-only endpoint - harness "
            "discovery. For a control about preventing or DETECTING unauthorized software "
            "that is worse than neutral: discovery IS the detection, and tripping the "
            "switch turns it off. It was also the only `measured`-provenance evidence item "
            "in this service, so it was single-handedly marking this control covered."
        ),
    ),
    ControlMapping(
        framework=ComplianceFramework.SOC2,
        control_id="CC6.7",
        control_name="Restriction of Physical Access",
        description="The entity restricts physical access to facilities and protected information assets.",
        ava_controls=[AvaControl.PATH_JAILING],
        evidence_types=[EvidenceType.PATH_JAIL_CONFIG],
        priority="high",
        notes="AVA implements logical path restrictions; physical access is AWS responsibility.",
    ),
    ControlMapping(
        framework=ComplianceFramework.SOC2,
        control_id="CC7.2",
        control_name="System Monitoring",
        description="The entity monitors system components and the operation of those components for anomalies.",
        ava_controls=[AvaControl.CANDIDATE_INCIDENTS, AvaControl.CLOUDTRAIL_INTEGRATION, AvaControl.DRIFT_DETECTION],
        evidence_types=[EvidenceType.INCIDENT_METRICS, EvidenceType.CLOUDTRAIL_EVENTS, EvidenceType.DRIFT_DETECTION],
        priority="critical",
    ),
    ControlMapping(
        framework=ComplianceFramework.SOC2,
        control_id="CC7.3",
        control_name="Detection and Response",
        description="The entity evaluates security events to determine whether they could or have resulted in a failure to meet objectives.",
        ava_controls=[AvaControl.CANDIDATE_INCIDENTS, AvaControl.VALIDATION_PANELS],
        evidence_types=[EvidenceType.INCIDENT_METRICS, EvidenceType.VALIDATION_PANEL],
        priority="high",
    ),
    ControlMapping(
        framework=ComplianceFramework.SOC2,
        control_id="CC8.1",
        control_name="Change Management",
        description="The entity authorizes, designs, develops or acquires, configures, documents, tests, approves, and implements changes.",
        ava_controls=[AvaControl.APPROVAL_WORKFLOWS, AvaControl.AUDIT_ARTIFACTS, AvaControl.VALIDATION_PANELS],
        evidence_types=[EvidenceType.APPROVAL_WORKFLOW, EvidenceType.AUDIT_ARTIFACT, EvidenceType.VALIDATION_PANEL],
        priority="high",
    ),
]

# NIST AI RMF Control Mappings
NIST_AI_RMF_MAPPINGS: List[ControlMapping] = [
    ControlMapping(
        framework=ComplianceFramework.NIST_AI_RMF,
        control_id="GOVERN 1.1",
        control_name="AI Policies and Procedures",
        description="Policies, processes, and procedures are in place, transparent, and implemented effectively.",
        ava_controls=[AvaControl.HARNESS_POLICIES, AvaControl.TOOL_TIERS],
        evidence_types=[EvidenceType.POLICY_CONFIG, EvidenceType.TOOL_TIER_CONFIG],
        priority="critical",
    ),
    ControlMapping(
        framework=ComplianceFramework.NIST_AI_RMF,
        control_id="GOVERN 1.5",
        control_name="Risk Assessment Processes",
        description="Ongoing monitoring and periodic review of the risk management process and its outcomes.",
        ava_controls=[AvaControl.POSTURE_SCORING, AvaControl.DRIFT_DETECTION],
        evidence_types=[EvidenceType.POSTURE_SCORE, EvidenceType.DRIFT_DETECTION],
        priority="high",
    ),
    ControlMapping(
        framework=ComplianceFramework.NIST_AI_RMF,
        control_id="MAP 3.1",
        control_name="AI Risk Assessment",
        description="Potential risks and potential impacts or harms of AI systems are assessed.",
        ava_controls=[AvaControl.VALIDATION_PANELS, AvaControl.ADVERSARIAL_REVIEW],
        evidence_types=[EvidenceType.VALIDATION_PANEL],
        priority="critical",
    ),
    ControlMapping(
        framework=ComplianceFramework.NIST_AI_RMF,
        control_id="MEASURE 2.1",
        control_name="System Evaluation",
        description="Test sets, metrics, and methodologies are used for evaluating AI system performance.",
        ava_controls=[AvaControl.AUDIT_ARTIFACTS, AvaControl.POSTURE_SCORING],
        evidence_types=[EvidenceType.AUDIT_ARTIFACT, EvidenceType.POSTURE_SCORE],
        priority="high",
    ),
    ControlMapping(
        framework=ComplianceFramework.NIST_AI_RMF,
        control_id="MEASURE 4.1",
        control_name="Regular Monitoring",
        description="Measurement approaches for identifying AI risks are applied regularly and reviewed.",
        ava_controls=[AvaControl.CANDIDATE_INCIDENTS, AvaControl.DRIFT_DETECTION],
        evidence_types=[EvidenceType.INCIDENT_METRICS, EvidenceType.DRIFT_DETECTION],
        priority="high",
    ),
    ControlMapping(
        framework=ComplianceFramework.NIST_AI_RMF,
        control_id="MANAGE 2.1",
        control_name="Human Oversight",
        description="Human oversight is meaningful and effective in mitigating AI system risks.",
        ava_controls=[AvaControl.APPROVAL_WORKFLOWS],
        evidence_types=[EvidenceType.APPROVAL_WORKFLOW],
        priority="critical",
        limitations=(
            "AvaControl.KILLSWITCH was removed. This control turns on the word "
            "EFFECTIVE: oversight is only meaningful if the reviewer can act. No "
            "mechanism in this control plane can stop an agent, terminate a session or "
            "revoke its access - StopRuntimeSession appears nowhere here, only in "
            "reference implementations - so the kill switch does not make oversight "
            "actionable."
        ),
    ),
    ControlMapping(
        framework=ComplianceFramework.NIST_AI_RMF,
        control_id="MANAGE 4.1",
        control_name="Incident Response",
        description="Incident response procedures are in place for AI system failures or harmful outcomes.",
        ava_controls=[AvaControl.CANDIDATE_INCIDENTS],
        evidence_types=[EvidenceType.INCIDENT_METRICS],
        priority="critical",
        limitations=(
            "AvaControl.KILLSWITCH was removed. Incident response requires a containment "
            "action, and no containment action is executable from this control plane. "
            "Detecting and recording an incident is covered; acting on one is not."
        ),
    ),
]

# ISO 42001 Control Mappings
ISO_42001_MAPPINGS: List[ControlMapping] = [
    ControlMapping(
        framework=ComplianceFramework.ISO_42001,
        control_id="6.1.2",
        control_name="Risk Treatment",
        description="The organization shall plan actions to address AI-related risks and opportunities.",
        ava_controls=[AvaControl.VALIDATION_PANELS, AvaControl.HARNESS_POLICIES],
        evidence_types=[EvidenceType.VALIDATION_PANEL, EvidenceType.POLICY_CONFIG],
        priority="critical",
    ),
    ControlMapping(
        framework=ComplianceFramework.ISO_42001,
        control_id="8.2",
        control_name="AI System Development",
        description="The organization shall establish processes for AI system development.",
        ava_controls=[AvaControl.AUDIT_ARTIFACTS, AvaControl.APPROVAL_WORKFLOWS],
        evidence_types=[EvidenceType.AUDIT_ARTIFACT, EvidenceType.APPROVAL_WORKFLOW],
        priority="high",
    ),
    ControlMapping(
        framework=ComplianceFramework.ISO_42001,
        control_id="9.1",
        control_name="Monitoring and Measurement",
        description="The organization shall determine what needs to be monitored and measured.",
        ava_controls=[AvaControl.DRIFT_DETECTION, AvaControl.CANDIDATE_INCIDENTS, AvaControl.POSTURE_SCORING],
        evidence_types=[EvidenceType.DRIFT_DETECTION, EvidenceType.INCIDENT_METRICS, EvidenceType.POSTURE_SCORE],
        priority="critical",
    ),
    ControlMapping(
        framework=ComplianceFramework.ISO_42001,
        control_id="9.2",
        control_name="Internal Audit",
        description="The organization shall conduct internal audits at planned intervals.",
        ava_controls=[AvaControl.AUDIT_ARTIFACTS, AvaControl.VALIDATION_PANELS],
        evidence_types=[EvidenceType.AUDIT_ARTIFACT, EvidenceType.VALIDATION_PANEL],
        priority="high",
    ),
    ControlMapping(
        framework=ComplianceFramework.ISO_42001,
        control_id="10.1",
        control_name="Nonconformity and Corrective Action",
        description="The organization shall react to nonconformities and take action to control and correct them.",
        ava_controls=[AvaControl.CANDIDATE_INCIDENTS],
        evidence_types=[EvidenceType.INCIDENT_METRICS],
        priority="critical",
        limitations=(
            "AvaControl.KILLSWITCH was removed. 'Take action to control and correct' "
            "requires a corrective action to be executable; none is. Reacting to a "
            "nonconformity is partly covered by incident capture, correcting it is not."
        ),
    ),
]

# FFIEC (FSI) Control Mappings
FFIEC_MAPPINGS: List[ControlMapping] = [
    ControlMapping(
        framework=ComplianceFramework.FFIEC,
        control_id="MRM.1",
        control_name="Model Risk Management Framework",
        description="Banks should have a strong model risk management framework with effective challenge.",
        ava_controls=[AvaControl.VALIDATION_PANELS, AvaControl.AUDIT_ARTIFACTS],
        evidence_types=[EvidenceType.VALIDATION_PANEL, EvidenceType.AUDIT_ARTIFACT],
        priority="critical",
    ),
    ControlMapping(
        framework=ComplianceFramework.FFIEC,
        control_id="MRM.2",
        control_name="Model Validation",
        description="Model validation should be performed by qualified independent parties.",
        ava_controls=[AvaControl.VALIDATION_PANELS, AvaControl.ADVERSARIAL_REVIEW],
        evidence_types=[EvidenceType.VALIDATION_PANEL],
        priority="critical",
    ),
    ControlMapping(
        framework=ComplianceFramework.FFIEC,
        control_id="MRM.3",
        control_name="Model Inventory",
        description="Banks should maintain a comprehensive model inventory.",
        ava_controls=[AvaControl.HARNESS_DETECTION, AvaControl.AUDIT_ARTIFACTS],
        evidence_types=[EvidenceType.AUDIT_ARTIFACT],
        priority="high",
    ),
    ControlMapping(
        framework=ComplianceFramework.FFIEC,
        control_id="TPR.1",
        control_name="Third-Party Risk Assessment",
        description="Assessment of third-party service provider risk management capabilities.",
        ava_controls=[AvaControl.HARNESS_DETECTION, AvaControl.HARNESS_POLICIES],
        evidence_types=[EvidenceType.POLICY_CONFIG],
        priority="critical",
    ),
    ControlMapping(
        framework=ComplianceFramework.FFIEC,
        control_id="TPR.2",
        control_name="Third-Party Monitoring",
        description="Ongoing monitoring of third-party service provider performance and risks.",
        ava_controls=[AvaControl.DRIFT_DETECTION, AvaControl.CANDIDATE_INCIDENTS],
        evidence_types=[EvidenceType.DRIFT_DETECTION, EvidenceType.INCIDENT_METRICS],
        priority="high",
    ),
    ControlMapping(
        framework=ComplianceFramework.FFIEC,
        control_id="TPR.3",
        control_name="Third-Party Controls",
        description="Appropriate controls over third-party access to bank systems and data.",
        ava_controls=[AvaControl.TOOL_TIERS, AvaControl.PATH_JAILING, AvaControl.RBAC],
        evidence_types=[EvidenceType.TOOL_TIER_CONFIG, EvidenceType.PATH_JAIL_CONFIG, EvidenceType.ACCESS_LOG],
        priority="critical",
    ),
]

# PCI DSS Control Mappings
PCI_DSS_MAPPINGS: List[ControlMapping] = [
    ControlMapping(
        framework=ComplianceFramework.PCI_DSS,
        control_id="7.1",
        control_name="Restrict Access",
        description="Access to system components and cardholder data is limited to only those individuals whose job requires such access.",
        ava_controls=[AvaControl.RBAC, AvaControl.TOOL_TIERS],
        evidence_types=[EvidenceType.ACCESS_LOG, EvidenceType.TOOL_TIER_CONFIG],
        priority="critical",
    ),
    ControlMapping(
        framework=ComplianceFramework.PCI_DSS,
        control_id="8.3",
        control_name="Strong Authentication",
        description="Strong authentication for users and administrators is established and managed.",
        ava_controls=[AvaControl.RBAC],
        evidence_types=[EvidenceType.ACCESS_LOG],
        priority="critical",
    ),
    ControlMapping(
        framework=ComplianceFramework.PCI_DSS,
        control_id="10.1",
        control_name="Audit Trails",
        description="Implement audit trails to link all access to system components to each individual user.",
        ava_controls=[AvaControl.AUDIT_ARTIFACTS, AvaControl.CLOUDTRAIL_INTEGRATION],
        evidence_types=[EvidenceType.AUDIT_ARTIFACT, EvidenceType.CLOUDTRAIL_EVENTS],
        priority="critical",
    ),
    ControlMapping(
        framework=ComplianceFramework.PCI_DSS,
        control_id="10.6",
        control_name="Review Audit Logs",
        description="Review logs and security events for all system components to identify anomalies.",
        ava_controls=[AvaControl.CANDIDATE_INCIDENTS, AvaControl.AUDIT_ARTIFACTS],
        evidence_types=[EvidenceType.INCIDENT_METRICS, EvidenceType.AUDIT_ARTIFACT],
        priority="high",
    ),
]

# GDPR AI Control Mappings
GDPR_AI_MAPPINGS: List[ControlMapping] = [
    ControlMapping(
        framework=ComplianceFramework.GDPR_AI,
        control_id="GDPR.22",
        control_name="Automated Decision-Making",
        description="The data subject shall have the right not to be subject to a decision based solely on automated processing.",
        ava_controls=[AvaControl.APPROVAL_WORKFLOWS],
        evidence_types=[EvidenceType.APPROVAL_WORKFLOW],
        priority="critical",
        limitations=(
            "AvaControl.KILLSWITCH was removed. The Article 22 right requires the ability "
            "to halt automated processing for a data subject; the harness kill switch "
            "cannot halt any processing, and it is account-wide rather than per-subject "
            "even in intent."
        ),
    ),
    ControlMapping(
        framework=ComplianceFramework.GDPR_AI,
        control_id="GDPR.25",
        control_name="Data Protection by Design",
        description="Implement appropriate technical and organizational measures for data protection by design.",
        ava_controls=[AvaControl.PATH_JAILING, AvaControl.HARNESS_POLICIES],
        evidence_types=[EvidenceType.PATH_JAIL_CONFIG, EvidenceType.POLICY_CONFIG],
        priority="critical",
    ),
    ControlMapping(
        framework=ComplianceFramework.GDPR_AI,
        control_id="GDPR.30",
        control_name="Records of Processing",
        description="Maintain a record of processing activities under its responsibility.",
        ava_controls=[AvaControl.AUDIT_ARTIFACTS, AvaControl.CLOUDTRAIL_INTEGRATION],
        evidence_types=[EvidenceType.AUDIT_ARTIFACT, EvidenceType.CLOUDTRAIL_EVENTS],
        priority="high",
    ),
    ControlMapping(
        framework=ComplianceFramework.GDPR_AI,
        control_id="GDPR.32",
        control_name="Security of Processing",
        description="Implement appropriate technical and organizational measures to ensure security.",
        ava_controls=[AvaControl.TOOL_TIERS, AvaControl.PATH_JAILING, AvaControl.RBAC],
        evidence_types=[EvidenceType.TOOL_TIER_CONFIG, EvidenceType.PATH_JAIL_CONFIG, EvidenceType.ACCESS_LOG],
        priority="critical",
    ),
]

# Combined mappings by framework
FRAMEWORK_MAPPINGS: Dict[ComplianceFramework, List[ControlMapping]] = {
    ComplianceFramework.SOC2: SOC2_MAPPINGS,
    ComplianceFramework.NIST_AI_RMF: NIST_AI_RMF_MAPPINGS,
    ComplianceFramework.ISO_42001: ISO_42001_MAPPINGS,
    ComplianceFramework.FFIEC: FFIEC_MAPPINGS,
    ComplianceFramework.PCI_DSS: PCI_DSS_MAPPINGS,
    ComplianceFramework.GDPR_AI: GDPR_AI_MAPPINGS,
}


#: Frameworks this module MODELS but holds NO control mappings for, each with the reason.
#:
#: WHY THIS EXISTS RATHER THAN AN EMPTY LIST IN FRAMEWORK_MAPPINGS. Every read of
#: FRAMEWORK_MAPPINGS is `.get(fw, [])`, so a framework with no mappings is indistinguishable
#: from a framework whose mappings were FORGOTTEN - both answer 200 with `total_controls: 0,
#: coverage_percentage: 0.0`, and the export renders that into auditor-facing prose reading
#: "covering 0 of 0 controls ... (0.0% coverage)". Enrolment here makes "unmapped" a decision
#: a reader can see and a gate can check, and it is what lets every surface say MODELLED, NOT
#: MAPPED instead of drawing a 0% failure.
#:
#: WHY THESE TWO ARE UNMAPPED, AND WHY THAT IS THE HONEST STATE. A ControlMapping asserts
#: that a named framework control is satisfied by named AVA controls. Authoring one without
#: having read the framework's control text is fabrication, and a fabricated crosswalk inside
#: a compliance package is the worst defect this module can ship - it is worse than a gap,
#: because a gap is visible and a wrong crosswalk is not. Neither instrument's control text
#: was read, so neither gets a crosswalk. The AWS signals live in the account do NOT supply
#: one either: see
#: `models.govern_compliance_evidence.CONFORMANCE_PACK_NAMES_ARE_NOT_INSTRUMENTS` for the
#: measurement showing that a conformance pack named after an instrument carries generic
#: infrastructure rules rather than that instrument's controls.
#:
#: TO MAP ONE: read the instrument's own control text, add the ControlMapping rows with
#: `limitations` populated where an AVA control is deliberately NOT credited, and remove the
#: entry here. The accounting gate refuses a framework that is in both or in neither.
UNMAPPED_FRAMEWORKS: Dict[ComplianceFramework, str] = {
    ComplianceFramework.NIST_SP_800_53_R5: (
        "Modelled, not mapped. NIST SP 800-53 Rev. 5's control catalog has not been read "
        "into AVA, so no control here is crosswalked to an AVA control. The framework is "
        "listed so that a reader can see AVA does not assess it, rather than finding it "
        "absent and assuming it was overlooked."
    ),
    ComplianceFramework.CRI_PROFILE: (
        "Modelled, not mapped. The CRI Profile's control text has not been read into AVA, so "
        "no control here is crosswalked to an AVA control. Note this is the Cyber Risk "
        "Institute's cyber-security Profile, a DIFFERENT instrument from the compliance "
        "catalog's `cri-fs-ai-rmf` (CRI's Financial Services AI RMF); the two have separate "
        "control sets and nothing here speaks to the other."
    ),
}


# ─────────────────────────────────────────────────────────────────────────────
# The use-case -> framework crosswalk: where a per-use-case DENOMINATOR comes from
# ─────────────────────────────────────────────────────────────────────────────
#
# THE ONE JOIN THAT MAKES "EVIDENCE PACKAGE COMPLETE" ANSWERABLE FOR ONE USE CASE. A use
# case declares which regulatory frameworks it is in scope of (`DeclaredGovernance.
# regulatory_frameworks`, over the vocabulary in `core.use_case_declarations.
# REGULATORY_FRAMEWORKS`); this store holds control mappings per framework. Join the two and
# the denominator for one use case is the control set of the frameworks it declared - both
# sides in the same unit (a control of a framework), which is the property that makes the
# fraction mean anything.
#
# HAND-WRITTEN AND DELIBERATELY TINY, BECAUSE A SPELLING MATCH IS NOT AN IDENTITY.
# `ComplianceFramework`'s own docstring records that `nist-ai-rmf` and `iso-42001` are
# spelled identically to catalog ids and are DIFFERENT OBJECTS with different control-id
# namespaces - this enum's control space for `nist-ai-rmf` is "GOVERN 1.1" where the
# catalog's is "NIST-GV-1.1". The declaration vocabulary is derived from the CATALOG, so
# matching the two by string equality is matching two namespaces that merely agree on a
# label. Three terms are mapped here because for those three the Evidence Chain genuinely
# holds AVA-control mappings an operator can collect against; the mapping is an assertion
# per row, not a `{t: ComplianceFramework(t) for t in ...}` comprehension that would acquire
# a new row every time either side gained a member.
#
# `soc2` is the one term with no catalog framework behind it at all - it is hand-authored in
# `_OFF_CATALOG_FRAMEWORKS`, whose own comment records that it "is spelled as
# `models/govern_compliance_evidence.ComplianceFramework.SOC2` already spells it, so this is
# not a third spelling of SOC 2". That sentence is this crosswalk's charter for that row.
DECLARED_FRAMEWORK_TO_EVIDENCE_FRAMEWORK: Dict[str, ComplianceFramework] = {
    "soc2": ComplianceFramework.SOC2,
    "nist-ai-rmf": ComplianceFramework.NIST_AI_RMF,
    "iso-42001": ComplianceFramework.ISO_42001,
}

#: Evidence-Chain frameworks a use case can never be in DECLARED scope of, because the
#: declaration vocabulary has no term for them. DERIVED from the enum minus the crosswalk, so
#: a framework added to either cannot silently fall out of this list.
#:
#: WHY THIS IS PUBLISHED RATHER THAN LEFT IMPLICIT. These frameworks' controls can never
#: enter any use case's denominator, so this store's per-use-case reach is strictly smaller
#: than its account-wide reach - and a reader comparing `required_count` against
#: `get_framework_coverage().total_controls` needs to know the gap is structural rather than
#: a dropped framework. Measured at this commit: 19 of 33 mapped controls are reachable per
#: use case (soc2 7 + nist-ai-rmf 7 + iso-42001 5); ffiec 6, pci-dss 4 and gdpr-ai 4 are
#: mapped and undeclarable, and the two UNMAPPED_FRAMEWORKS carry no controls at all.
UNDECLARABLE_EVIDENCE_FRAMEWORKS: Tuple[str, ...] = tuple(
    sorted(
        framework.value
        for framework in ComplianceFramework
        if framework not in set(DECLARED_FRAMEWORK_TO_EVIDENCE_FRAMEWORK.values())
    )
)

# REFUSED AT IMPORT, not in a test, for the reason `core/use_case_declarations.py` refuses a
# shadowed framework term at import: a crosswalk key that is not a declarable term is a row
# no declaration can ever match, so it would sit here looking like coverage and contribute
# nothing - and a duplicated value would put one framework's controls into the denominator
# twice, inflating it (which makes a package look LESS complete, so nobody would chase it).
_bad_terms: Tuple[str, ...] = tuple(
    sorted(set(DECLARED_FRAMEWORK_TO_EVIDENCE_FRAMEWORK) - set(REGULATORY_FRAMEWORKS))
)
if _bad_terms:
    raise ValueError(
        "services/govern_compliance_evidence_service: "
        f"{', '.join(_bad_terms)} is a key of DECLARED_FRAMEWORK_TO_EVIDENCE_FRAMEWORK and "
        "is not a term in core.use_case_declarations.REGULATORY_FRAMEWORKS, so no use case "
        "could ever declare it. Use the declarable spelling or drop the row."
    )
if len(set(DECLARED_FRAMEWORK_TO_EVIDENCE_FRAMEWORK.values())) != len(
    DECLARED_FRAMEWORK_TO_EVIDENCE_FRAMEWORK
):
    raise ValueError(
        "services/govern_compliance_evidence_service: two declaration terms map to one "
        "ComplianceFramework in DECLARED_FRAMEWORK_TO_EVIDENCE_FRAMEWORK. That framework's "
        "controls would enter a use case's denominator twice."
    )


#: What a per-use-case evidence package verdict does NOT assert. Published on every response
#: beside the verdict, never left in a docstring, because the operator reading the fraction
#: is the person who needs it - the same reason `ArtefactSignal.does_not_claim` is a required
#: field. Each sentence here names a thing a reader would otherwise reasonably assume.
_PACKAGE_DOES_NOT_CLAIM = (
    "That the evidence is adequate, that an auditor has accepted it, or that anything was "
    "inspected. It does NOT claim the items are facts about this use case: every collector "
    "in this service reads an account-level or in-process source, so an anchored item's "
    "contents are identical whichever use case it is filed under - the anchor records WHICH "
    "use case it was collected for and nothing more. It does not claim durability: the store "
    "is a process-memory dict, so this answer can differ between two workers and is gone "
    "after a restart. And a `complete` verdict would be complete only against the control "
    "set of the frameworks the CALLER stated, not against every obligation this use case has "
    "- see UNDECLARABLE_EVIDENCE_FRAMEWORKS for the frameworks no use case can be in "
    "declared scope of."
)

#: One concrete sentence per blocker, so a response names the fix rather than the condition.
#:
#: A TOTAL MAP OVER `EvidencePackageBlocker`, asserted by a gate. A blocker added to the enum
#: with no note here would raise a KeyError inside `_package_note` on a compliance surface,
#: which is a worse failure than the missing sentence - and a `.get(..., "")` default would
#: publish a blocker with no explanation, which is the shrug the three-state vocabulary
#: exists to replace.
_BLOCKER_NOTES: Dict[EvidencePackageBlocker, str] = {
    EvidencePackageBlocker.SCOPE_NOT_SUPPLIED: (
        "No framework scope was supplied for this use case, so the package has no "
        "denominator and its completeness was NOT computed. This is a statement about the "
        "call, not about the use case: pass the use case's declared "
        "`regulatory_frameworks`, which is the same field REQ-08 reads."
    ),
    EvidencePackageBlocker.NO_FRAMEWORK_IN_SCOPE: (
        "This use case declares that no regulatory framework applies (or declares none at "
        "all), so this store holds no control set to measure a package against. Reported as "
        "INDETERMINATE and deliberately NOT as complete: `0 of 0` is an absent denominator, "
        "not a satisfied one, and reading the absence of an obligation as the absence of a "
        "gap is the defect REQ-19 records in the platform this gate table was ported from."
    ),
    EvidencePackageBlocker.FRAMEWORK_NOT_IN_STORE: (
        "This use case is in declared scope of at least one framework the Compliance "
        "Evidence Chain holds no control mappings for, so part of its obligation cannot be "
        "evidenced here and the denominator is UNKNOWABLE rather than smaller. The "
        "frameworks are named in `unmappable_frameworks`. Shrinking the denominator to the "
        "frameworks that ARE mapped would publish a coverage ceiling as completeness."
    ),
    EvidencePackageBlocker.READ_FAILED: (
        "The store was not read - it failed, or the use-case anchor was malformed - so "
        "nothing here is a measurement of this use case."
    ),
    EvidencePackageBlocker.EVIDENCE_NOT_RECORDED: (
        "At least one required control has NO evidence item recorded under this use case's "
        "anchor. A MEASURED shortfall: the store answered. "
        "AND COLLECTING IT WILL NOT CURRENTLY SATISFY THE CONTROL, which is stated here so "
        "nobody is sent on an errand that cannot succeed: no collector reachable from any "
        "control mapping produces `provenance=\"measured\"` evidence. Measured at this "
        "commit (2026-11-30) by enumerating every `evidence_types` list in "
        "FRAMEWORK_MAPPINGS: `killswitch_status` is the ONLY EvidenceType absent from all of "
        "them, and `_collect_killswitch_evidence` is the ONLY `measured` collector in this "
        "service - so the measured collector and the mapped collectors are disjoint sets. "
        "`tests/test_govern_evidence_not_persisted.py::"
        "test_the_killswitch_collector_is_still_unreferenced_by_the_dispatcher` keeps that "
        "true; re-run it rather than trusting this sentence. The fix is a collector that "
        "reads a real per-use-case source, not a relabelled provenance."
    ),
    EvidencePackageBlocker.EVIDENCE_ILLUSTRATIVE_ONLY: (
        "At least one required control has evidence anchored to this use case and EVERY item "
        "is `provenance=\"illustrative\"` - a worked example, which evidences nothing. 11 of "
        "this service's 12 collectors return hardcoded literals and mark themselves "
        "illustrative, and the only `measured` collector (`_collect_killswitch_evidence`) is "
        "referenced by no control mapping, so no reachable collector can satisfy a control "
        "today. That is a PLATFORM gap, not work this use case's owner can do, and it is "
        "named separately for exactly that reason. Do not close it by relabelling a "
        "collector."
    ),
    EvidencePackageBlocker.STORE_NOT_DURABLE: (
        "Every required control is satisfied AND the verdict is still not `complete`, "
        "because THIS READ did not come from the durable table: the same question would "
        "answer differently from another worker and would answer nothing after a restart. A "
        "governance verdict that evaporates is worse than an honest UNMEASURABLE.\n\n"
        "TWO DIFFERENT CAUSES, and `source` tells them apart. `memory` means no compliance "
        "table is configured for this process, so its own dict is the store - a SETTING, "
        "fixed by passing `table_name` and `table_region` (see the service's `__init__`, and "
        "note the two regions are not interchangeable). `unavailable` means a table IS "
        "configured and the read or an earlier write FAILED, so the rows shown are this "
        "process's fallback - an OUTAGE or a missing grant, fixed by making the table "
        "reachable and re-collecting."
    ),
}

_missing_blocker_notes: Tuple[str, ...] = tuple(
    sorted(b.value for b in EvidencePackageBlocker if b not in _BLOCKER_NOTES)
)
if _missing_blocker_notes:
    raise ValueError(
        "services/govern_compliance_evidence_service: _BLOCKER_NOTES must be TOTAL over "
        f"EvidencePackageBlocker; {', '.join(_missing_blocker_notes)} has no sentence. A "
        "blocker with no explanation is published as a bare token on a compliance response."
    )


class GovernComplianceEvidenceService:
    """Service for managing compliance evidence collection.

    NOT A CHAIN, DESPITE THE NAME. "Compliance Evidence Chain" is the product name for
    this surface and there is no chain underneath it: no `prev_hash`, no digest, no
    sequence number, no signature, nothing append-only. `_evidence_store` below is a
    single class-level dict in process memory. Reading the name as a description is the
    specific mistake the `persisted` field and STORAGE_NOT_PERSISTED_NOTE on every
    response exist to prevent.

    Do NOT add a hash chain over this dict. A digest over state that disappears on
    restart, and that differs per worker, is tamper-evidence theatre: it would make the
    payload look more trustworthy without making it more trustworthy. Durability first,
    integrity second, in that order.

    DURABILITY HAS NOW LANDED FOR THE PER-USE-CASE ROWS, AND THAT DOES NOT AUTHORISE THE
    CHAIN. The sentence above was written as a precondition - "durability first" - and it has
    been met for `PK_USE_CASE_EVIDENCE` only. It was never a promise that a hash chain
    follows: a digest stored in the same unsigned row as the content it covers is not
    tamper-evidence wherever it lives, which is the correction
    `models/govern_use_case_artefacts.CONTENT_DIGEST_CLAIM` and
    `govern_use_case_evidence.content_digest` both state at length after this repo published
    `crypto.getRandomValues()` under the label "Integrity Hash (SHA-256)". If a chain is ever
    wanted it needs a signature from a key the writer does not hold, not a digest beside the
    bytes. `USE_CASE_EVIDENCE_DURABLE_NOTE` says so on every durable response, so the fixed
    property cannot be read as upgrading the payload's credibility as a whole.
    """

    # In-memory evidence storage. NOT durable, and the API says so.
    #
    # Class-level, so every lazily-constructed instance in the process shares one dict -
    # which is what makes the per-worker divergence happen: with N uvicorn workers there
    # are N of these, each holding whatever its own worker happened to collect, and a
    # load-balanced export hits one of them arbitrarily. Written in collect_evidence, read
    # in get_framework_coverage and generate_report, cleared through
    # discard_collected_evidence (the route used to reach in and `del` the key itself).
    #
    # Making this durable is a separate piece of work: a table, a key schema, a region
    # resolution through core.region_config, and a decision about whether an evidence item
    # is append-only. Until then the honest move is disclosure, not a silent upgrade.
    _evidence_store: Dict[str, List[EvidenceItem]] = {}

    #: The partition key for the DURABLE per-use-case evidence rows.
    #:
    #: A THIRD PARTITION ON A TABLE THAT ALREADY HAS TWO, AND THE NAME HAD TO AVOID BOTH.
    #: `GovernComplianceService` already owns `COMPLIANCE#<framework_id>` (attestations) and
    #: `EVIDENCE#<framework_id>#<control_id>` (their evidence) on this same table. Using
    #: `EVIDENCE#...` here would have been a COLLISION rather than a convention, and a
    #: subtle one: that service's `framework_id` comes from the 15-framework compliance
    #: CATALOG, whose ids overlap in spelling with this module's `ComplianceFramework` for
    #: `nist-ai-rmf` and `iso-42001` while using a completely different control-id namespace
    #: ("NIST-GV-1.1" there, "GOVERN 1.1" here). Two writers with one partition prefix and
    #: two control vocabularies is exactly the divergence `ComplianceFramework`'s own
    #: docstring records as having already produced three unresolvable stored attestations.
    #:
    #: ONE LITERAL PARTITION, like `GovernUseCaseArtefactService.PK_USE_CASE_ARTEFACT`, so
    #: every row is one Query away rather than a Scan.
    PK_USE_CASE_EVIDENCE = "USECASE_CHAIN_EVIDENCE"

    #: TTL for the durable read. Short, for the reason the artefact, lifecycle and tier
    #: stores' TTLs are short: this store is written through a request, and evidence that has
    #: just been collected must appear on the next read rather than a minute later. The write
    #: invalidates the key anyway; the TTL only bounds how stale a read can be when ANOTHER
    #: process did the writing.
    _TTL_USE_CASE_EVIDENCE = 30

    # THE IN-MEMORY FALLBACK FOR THE DURABLE STORE, and it is NOT the same thing as
    # `_evidence_store` above. That dict is the account-scoped store and is the intended
    # store there. This one exists so a failed durable write stays visible to the process
    # that made it - the property `GovernUseCaseArtefactService._load_all` records at
    # length, because without it a POST returns an item and the immediate GET denies it.
    #
    # KEYED BY `evidence_id`, NOT BY CONTROL, because this store is APPEND-ONLY: two
    # collections for one control are two rows, so a per-control dict would make a fallback
    # write overwrite the row it was meant to sit beside.
    #
    # A row here is REAL and NOT DURABLE, which are two true things. `DURABLE_STORE_SOURCES`
    # excludes `memory`, so a package resting on these rows still refuses `complete`.
    _mem_use_case_evidence: Dict[str, EvidenceItem] = {}

    def __init__(
        self,
        region: str = "us-east-1",
        *,
        table_name: str = "",
        table_region: Optional[str] = None,
    ):
        """
        TWO REGIONS, DELIBERATELY, AND CONFLATING THEM IS THE MOST DANGEROUS MISTAKE
        AVAILABLE HERE. `region` is the GOVERNED fleet's region (`GOVERN_AWS_REGION`) - the
        route has always passed it and it is still the region the one AWS-shaped collector
        will need. `table_region` is the CONTROL-PLANE region that holds
        `fsi-control-plane-govern-compliance`, which resolves through
        `region_config.table_region("GOVERN_COMPLIANCE")`, exactly as
        `api/routes/govern_compliance.py` resolves it for the attestation store on the same
        table.

        THEY ARE DIFFERENT VALUES IN THE LOCAL STACK: compose sets `AWS_REGION=us-east-2`
        and `GOVERN_AWS_REGION=us-east-1`. Reading the table in the governed region would
        therefore read a DIFFERENT REGION'S table of the same name - and a wrong-region
        DynamoDB read does not reliably come back empty, it comes back with a plausible,
        self-consistent, completely wrong answer. This repo has already lost a whole pass to
        exactly that on this table family: two regions held byte-identical item ids, a Scan
        of the wrong one returned rows that looked like the right answer, and the deployed
        app went on serving the other copy.

        `table_region` IS REQUIRED WHENEVER `table_name` IS SET, and refused rather than
        defaulted to `region`. A silent fallback is what would make the conflation above
        happen without a symptom: every caller that forgot it would read the governed region
        and get an answer. `table_name` defaults EMPTY, which selects the in-memory path, so
        a bare `GovernComplianceEvidenceService(region=...)` keeps working for the tests and
        callers that want no table at all - and reports `source="memory"` rather than
        pretending.
        """
        self.region = region
        self.table_name = table_name
        if table_name and not table_region:
            raise ValueError(
                "GovernComplianceEvidenceService was given a table_name with no "
                "table_region. The two regions are NOT interchangeable: `region` is the "
                "governed fleet's region and the compliance table lives in the "
                "control-plane region, which resolves through "
                'region_config.table_region("GOVERN_COMPLIANCE"). Defaulting one to the '
                "other would read a different region's table of the same name, and a "
                "wrong-region read returns a plausible wrong answer rather than an error."
            )
        self.table_region = table_region or region
        self._dynamodb = None
        self._table = None

    # ─────────────────────────────────────────────────────────────────────────
    # Store access (the only sanctioned entry points)
    # ─────────────────────────────────────────────────────────────────────────

    def _get_table(self):
        """The boto3 Table, built lazily. Returns None when no table is configured.

        `_table` IS THE ATTRIBUTE THE TESTS PATCH AND IT IS THE ATTRIBUTE THIS METHOD
        ACTUALLY CONSULTS, which is the entire point of stating it. The standing failure in
        this repo is a test that patches a GUESSED accessor name (`_ddb`, `_dynamo`,
        `_approvals_table`), silently patches nothing, reaches the real client and writes to
        a live table - `tests/conftest.py` raises `_DynamoDBWriteBlocked` because a run once
        wrote 251 rows that way, and a patch against a name that does not exist is a no-op
        that READS AS A PRECAUTION. Copied verbatim in shape from
        `GovernUseCaseArtefactService._get_table` so the two cannot drift.

        Built against `self.table_region`, never `self.region` - see `__init__`.
        """
        if self._table is None and self.table_name:
            if self._dynamodb is None:
                self._dynamodb = aws_clients.resource("dynamodb", self.table_region)
            self._table = self._dynamodb.Table(self.table_name)
        return self._table

    def _cache_key(self) -> str:
        """Scoped on the TABLE, not left global.

        Two services pointed at two tables must not serve each other's evidence - the same
        hazard `GovernUseCaseLifecycleService._cache_key` and the gate service's `_scope`
        both guard, and on this surface it would mean one environment's compliance package
        answering for another's.
        """
        return f"govern:ucevidence:all:{self.table_name}:{self.table_region}"

    def _control_key(self, framework: ComplianceFramework, control_id: str) -> str:
        """The store key for one control. One spelling, in one place.

        The f-string was duplicated in five places including the route module, which is
        how `api/routes/govern_compliance_evidence.py` ended up rebuilding it by hand to
        delete from a private attribute.
        """
        return f"{framework.value}#{control_id}"

    @classmethod
    def sort_key(cls, item: EvidenceItem) -> str:
        """`<uc-id>#<framework>#<control_id>#<evidence_id>`. One definition.

        THE ANCHOR LEADS, which is the load-bearing ordering choice. `control_mapping_id` is
        already `<framework>#<control_id>`, so this is the anchor plus that plus the row's
        own id - and with the anchor first a future `begins_with("uc-0123456789#")` Query
        narrows to ONE USE CASE without reading the partition, and
        `begins_with("uc-0123456789#soc2#CC6.1#")` to one of its controls. Putting the
        framework first would have made the only cheap narrowing "one framework across every
        use case", which is the account-scoped question this partition does not exist to
        answer.

        FOUR SEGMENTS BECAUSE THE STORE IS APPEND-ONLY. The `evidence_id` is in the key or a
        second collection for the same control would overwrite the first - which is the
        supersession-by-deletion that is tolerable in a process dict (nothing survived
        anyway) and is an unaudited deletion of evidence once rows are durable.
        """
        return f"{item.scope_use_case_id}#{item.control_mapping_id}#{item.evidence_id}"

    def _to_item(self, item: EvidenceItem) -> Dict[str, Any]:
        """The whole record as JSON in `data`, plus promoted attributes.

        The promoted attributes are WRITE-ONLY, exactly as in the artefact, lifecycle, tier
        and operations services: `_from_item` rehydrates from `data` alone, so a promoted
        copy can never become a second, divergent source of truth. They exist so a future
        server-side filter ("every use case with no measured evidence") has something to
        filter on without parsing JSON.

        THE SCOPE ATTRIBUTE COMES FROM `core.use_case_scope.scope_item_attrs`, NOT FROM A
        LITERAL. The helper is the one definition of the sparse-write rule and it emits
        exactly `scope_use_case_id` - the attribute name the `scope-use-case-index` GSI is
        keyed on and the name every other scoped store writes. Both halves of its reasoning
        apply HERE in a way they did not to the process dict: boto3 serialises
        `{"scope_use_case_id": None}` as a DynamoDB NULL, which is a STORED VALUE that makes
        an unattributed row look like one attributed to nothing in particular; and once a GSI
        is keyed on the attribute, a NULL or empty key value makes DynamoDB reject the ENTIRE
        PutItem, turning a plain write into a 500 the day the index lands.

        It cannot be empty here - `collect_evidence` refuses a malformed anchor and this
        store is only written on the anchored path - and if it ever were, the row would carry
        no promoted scope attribute while `sk` and `data` still hold the id.
        """
        return {
            "pk": self.PK_USE_CASE_EVIDENCE,
            "sk": self.sort_key(item),
            **scope_item_attrs(item.scope_use_case_id),
            "control_mapping_id": item.control_mapping_id,
            "evidence_id": item.evidence_id,
            "evidence_type": item.evidence_type.value,
            "provenance": item.provenance,
            "collected_at": item.collected_at.isoformat(),
            "data": json.dumps(item.model_dump(mode="json")),
        }

    @staticmethod
    def _from_item(row: Dict[str, Any]) -> Optional[EvidenceItem]:
        """Rehydrate from `data`. Returns None on a row this code cannot parse.

        None rather than raising: one malformed row must not take out the whole evidence
        read. The caller counts what it could not parse and publishes that count, so a
        corrupt row is visible as a gap rather than as an outage - and for an evidence store
        an unparseable record is itself a finding worth surfacing.
        """
        raw = row.get("data")
        if not raw:
            return None
        try:
            return EvidenceItem(**json.loads(raw))
        except Exception:  # noqa: BLE001 - any parse/validation failure is the same gap
            logger.warning(
                "unparseable use-case evidence row sk=%s", row.get("sk"), exc_info=True
            )
            return None

    def _load_all(self) -> ComplianceEvidenceStoreSnapshot:
        """Every anchored evidence row, as a snapshot carrying its own `live`.

        A Query on the partition, not a Scan: `pk` is the partition key, so every row is one
        Query away.

        `source` is TRI-STATE and load-bearing - see `ComplianceEvidenceStoreSnapshot`.

        THE MERGE RULE IS A UNION BY `evidence_id`, NOT A REPLACE, for the reason
        `GovernUseCaseArtefactService._load_all` gives: this store is append-only, so a
        fallback row is a row that is simply MISSING from DynamoDB rather than a failed
        overwrite of a stored one. Merging by recency per control would DELETE rows - a
        fallback item for one control and a stored item for another are both real.

        The property the union preserves is the one that matters: a failed durable write
        stays visible to the process that made it, so the very next read in the same process
        cannot contradict the response the write just returned.
        """
        table = self._get_table()
        if table is None:
            return ComplianceEvidenceStoreSnapshot(
                items=dict(self._mem_use_case_evidence),
                unparseable=0,
                source="memory",
                live=False,
            )

        stored: Dict[str, EvidenceItem] = {}
        unparseable = 0
        try:
            kwargs: Dict[str, Any] = {
                "KeyConditionExpression": "pk = :pk",
                "ExpressionAttributeValues": {":pk": self.PK_USE_CASE_EVIDENCE},
            }
            while True:
                resp = table.query(**kwargs)
                for row in resp.get("Items", []):
                    item = self._from_item(row)
                    if item is None:
                        unparseable += 1
                        continue
                    stored[item.evidence_id] = item
                nxt = resp.get("LastEvaluatedKey")
                if not nxt:
                    break
                kwargs["ExclusiveStartKey"] = nxt
        except ClientError:
            logger.warning("use-case evidence query failed", exc_info=True)
            return ComplianceEvidenceStoreSnapshot(
                items=dict(self._mem_use_case_evidence),
                unparseable=unparseable,
                source="unavailable",
                live=False,
            )

        merged = dict(stored)
        for evidence_id, mem_item in self._mem_use_case_evidence.items():
            merged.setdefault(evidence_id, mem_item)
        return ComplianceEvidenceStoreSnapshot(
            items=merged,
            unparseable=unparseable,
            source="dynamodb",
            live=True,
        )

    def all_use_case_evidence(self) -> ComplianceEvidenceStoreSnapshot:
        """Cached `_load_all`. Cached ONLY when the table answered.

        `should_cache=lambda r: r.live` is the honesty hook, and `live` is True only for
        `source="dynamodb"`. So an `unavailable` result is returned to this caller but never
        stored - one transient DynamoDB failure cannot pin the whole surface to "unreadable"
        for a TTL window - and a `memory` result is not stored either, because the dict IS
        the store and caching a snapshot of it would serve a stale copy of something already
        in this process.
        """
        snapshot, _cached_at = get_or_load(
            self._cache_key(),
            self._TTL_USE_CASE_EVIDENCE,
            self._load_all,
            should_cache=lambda r: r.live,
        )
        return snapshot

    @staticmethod
    def _anchored_items(
        snapshot: ComplianceEvidenceStoreSnapshot, use_case_id: str
    ) -> List[EvidenceItem]:
        """Every item in `snapshot` anchored to `use_case_id`.

        A pure filter over an already-loaded snapshot, so the read's success or failure is
        decided ONCE in `_load_all` and carried on `snapshot.source` rather than re-derived
        here. The previous shape raised from inside this method; moving the failure to the
        loader is what lets one read answer for every control at once and lets the fallback
        rows be unioned in rather than lost.
        """
        return [
            item
            for item in snapshot.items.values()
            if item.scope_use_case_id == use_case_id
        ]

    def has_collected_evidence(
        self, framework: ComplianceFramework, control_id: str
    ) -> bool:
        """Whether this control currently has evidence in the process-memory store."""
        return self._control_key(framework, control_id) in self._evidence_store

    def discard_collected_evidence(
        self, framework: ComplianceFramework, control_id: str
    ) -> bool:
        """Drop one control's collected evidence. True if anything was dropped.

        Replaces `del service._evidence_store[control_key]` in the refresh route. That
        reached past the service into a private class attribute and rebuilt the key
        format, so the storage shape had two owners and the route would break silently the
        moment the store moved - which is exactly the change this service needs to be able
        to make.

        DISCARD, not revoke: nothing is retained, superseded or marked deleted, because
        there is no durable record to supersede. Naming it honestly keeps it from reading
        as an audited deletion.
        """
        return self._evidence_store.pop(self._control_key(framework, control_id), None) is not None

    # ─────────────────────────────────────────────────────────────────────────
    # Framework & Mapping Queries
    # ─────────────────────────────────────────────────────────────────────────

    def list_frameworks(self) -> FrameworkListResponse:
        """List all supported compliance frameworks.

        `mapped` and `unmapped_reason` travel WITH `control_count`, because
        `control_count: 0` on its own is ambiguous between "this framework is deliberately
        unmapped" and "this framework's mappings are missing", and a consumer that renders
        the count alone draws a 0% compliance failure for a framework nobody assessed.
        """
        frameworks = []
        for fw in ComplianceFramework:
            mappings = FRAMEWORK_MAPPINGS.get(fw, [])
            unmapped_reason = UNMAPPED_FRAMEWORKS.get(fw)
            frameworks.append({
                "id": fw.value,
                "name": FRAMEWORK_DISPLAY_NAMES.get(fw, fw.value),
                "control_count": len(mappings),
                "description": self._get_framework_description(fw),
                "mapped": bool(mappings),
                "unmapped_reason": unmapped_reason,
            })
        return FrameworkListResponse(frameworks=frameworks, total=len(frameworks))

    def _get_framework_description(self, framework: ComplianceFramework) -> str:
        """Get description for a framework.

        Returning "" for an unknown framework is why every member must be present here: the
        frontend types this field as a non-optional string, so an empty one renders as a
        satisfied description rather than as a missing one. The accounting gate in
        tests/test_govern_compliance_framework_accounting.py asserts this dict covers the
        enum exactly.
        """
        descriptions = {
            ComplianceFramework.SOC2: "Service Organization Control 2 - Trust Services Criteria for security, availability, processing integrity, confidentiality, and privacy.",
            ComplianceFramework.NIST_AI_RMF: "NIST AI Risk Management Framework - Guidance for managing AI system risks throughout the AI lifecycle.",
            ComplianceFramework.ISO_42001: "ISO/IEC 42001 - International standard for AI management systems.",
            ComplianceFramework.FFIEC: "FFIEC Model Risk Management - Federal Financial Institutions Examination Council guidance for model risk.",
            ComplianceFramework.PCI_DSS: "Payment Card Industry Data Security Standard - Security standards for organizations handling cardholder data.",
            ComplianceFramework.GDPR_AI: "GDPR AI Governance - General Data Protection Regulation requirements for AI systems processing personal data.",
            # Both descriptions state what the instrument IS and that AVA does not assess it.
            # Neither characterises the instrument's requirements, because its control text
            # has not been read - describing obligations from the title is how an invented
            # emphasis gets into a compliance surface.
            ComplianceFramework.NIST_SP_800_53_R5: (
                "NIST SP 800-53 Rev. 5 - the US federal catalog of security and privacy "
                "controls for information systems. MODELLED, NOT MAPPED: AVA holds no "
                "crosswalk from its controls to AVA controls and does not assess it."
            ),
            ComplianceFramework.CRI_PROFILE: (
                "CRI Profile - the Cyber Risk Institute's cyber-security framework for "
                "financial services. A DIFFERENT instrument from CRI's Financial Services "
                "AI RMF, which the compliance catalog carries separately as `cri-fs-ai-rmf`. "
                "MODELLED, NOT MAPPED: AVA holds no crosswalk from its controls to AVA "
                "controls and does not assess it."
            ),
        }
        return descriptions.get(framework, "")

    def get_control_mappings(self, framework: ComplianceFramework) -> ControlMappingsResponse:
        """Get all control mappings for a framework."""
        mappings = FRAMEWORK_MAPPINGS.get(framework, [])
        return ControlMappingsResponse(
            framework=framework,
            framework_name=FRAMEWORK_DISPLAY_NAMES.get(framework, framework.value),
            mappings=mappings,
            total=len(mappings),
        )

    # ─────────────────────────────────────────────────────────────────────────
    # Coverage Calculation
    # ─────────────────────────────────────────────────────────────────────────

    def get_framework_coverage(self, framework: ComplianceFramework) -> FrameworkCoverageResponse:
        """Calculate coverage percentage for a framework.

        An unmapped framework returns `mapped=False` with its reason, so the all-zero body
        cannot be read as a measured 0%. See FrameworkCoverageResponse.mapped.
        """
        mappings = FRAMEWORK_MAPPINGS.get(framework, [])
        if not mappings:
            return FrameworkCoverageResponse(
                framework=framework,
                framework_name=FRAMEWORK_DISPLAY_NAMES.get(framework, framework.value),
                total_controls=0,
                covered_controls=0,
                pending_controls=0,
                gap_controls=0,
                coverage_percentage=0.0,
                mapped=False,
                unmapped_reason=UNMAPPED_FRAMEWORKS.get(
                    framework,
                    # A framework with no mappings AND no enrolment is a defect, not a
                    # decision. Say so in the payload rather than returning null, which
                    # would be indistinguishable from a mapped framework.
                    "No control mappings are defined for this framework and no reason is "
                    "recorded in UNMAPPED_FRAMEWORKS. Treat the zeros as unexplained, not "
                    "as a measurement.",
                ),
            )

        covered = 0
        pending = 0
        gaps = 0
        last_updated = None

        for mapping in mappings:
            control_key = self._control_key(framework, mapping.control_id)
            evidence_items = self._evidence_store.get(control_key, [])

            if evidence_items:
                # Check if any evidence is valid (not expired) AND measured. Illustrative
                # items are worked examples, so a control backed only by those is not
                # covered - it is awaiting real collection, which is what `pending` means.
                # Counting them as covered inflated coverage_percentage for a figure an
                # auditor reads as evidenced control coverage.
                valid_evidence = [
                    e for e in evidence_items
                    if not e.is_expired and e.provenance == "measured"
                ]
                has_illustrative_only = (
                    not valid_evidence
                    and any(not e.is_expired for e in evidence_items)
                )
                if valid_evidence:
                    covered += 1
                    # Track most recent evidence
                    for ev in valid_evidence:
                        if last_updated is None or ev.collected_at > last_updated:
                            last_updated = ev.collected_at
                elif has_illustrative_only:
                    pending += 1  # Illustrative evidence only - real collection pending
                else:
                    pending += 1  # Has evidence but expired
            elif mapping.ava_controls:
                # Has AVA controls but no evidence collected yet
                pending += 1
            else:
                gaps += 1

        total = len(mappings)
        coverage_pct = (covered / total * 100) if total > 0 else 0.0

        return FrameworkCoverageResponse(
            framework=framework,
            framework_name=FRAMEWORK_DISPLAY_NAMES.get(framework, framework.value),
            total_controls=total,
            covered_controls=covered,
            pending_controls=pending,
            gap_controls=gaps,
            coverage_percentage=round(coverage_pct, 1),
            last_updated=last_updated,
        )

    # ─────────────────────────────────────────────────────────────────────────
    # The per-use-case read: what is recorded FOR one use case
    # ─────────────────────────────────────────────────────────────────────────

    def use_case_evidence(
        self,
        use_case_id: str,
        *,
        in_scope_frameworks: Optional[Sequence[str]] = None,
    ) -> UseCaseEvidencePackage:
        """What this store holds FOR one use case, and whether that package is COMPLETE.

        THE ENTRY POINT `models/govern_use_case_gates.py` REQ-18 WAS MISSING. Its recorded
        `unmeasurable_reason` is that this store "keys every item on (framework, control id)
        and carries no use-case field, so the five artefacts this requirement counts cannot
        be gathered for one use case".  `EvidenceItem.scope_use_case_id` closes the key half
        and this method is the read. `EV-ASR-06` in `models/govern_use_case_evidence.py`
        records the same gap in almost the same words.

        IT NEVER RAISES AND NEVER RETURNS None. Three read verdicts and three package
        verdicts are exactly so there is nothing a caller has to represent with an exception.

        ── `in_scope_frameworks` IS THE DENOMINATOR AND IT IS PASSED IN ───────────────
        The use case's own DECLARED framework terms, as
        `DeclaredGovernance.regulatory_frameworks` carries them (`['soc2', 'eu-ai-act']`,
        `['none-apply']`, or None). Three reasons it is an argument rather than a read:

          * The declaration lives in the prioritization table, which the gate engine already
            reads for REQ-08. Opening a second reader of it here is what
            `models/govern_use_case_evidence.py` EV-PUR-01 refuses in as many words - "two
            readers of one table is how two surfaces start disagreeing about how many use
            cases exist".
          * It makes the no-denominator case STRUCTURAL. With nothing supplied there is
            nothing to divide by, so the verdict is `indeterminate` by construction rather
            than by a guard somebody can delete.
          * It keeps the denominator's provenance on the response (`in_scope_frameworks`), so
            a reader can see WHICH frameworks a `4 of 19` was measured against.

        `None` means the declaration was not read or was not supplied - NOT that no framework
        applies. Those are different facts and they get different blockers.

        ── WHAT "COMPLETE" MEANS, AND WHY IT IS NOT A COUNT ──────────────────────────
        Complete iff EVERY control of EVERY in-scope framework has at least one anchored,
        unexpired, `provenance="measured"` evidence item - and the store is durable.

        NOT `anchored_item_count >= 5`, which is what the source platform graded (hence
        REQ-18's `threshold=5`) and what this refuses. A count of what somebody happened to
        record has its own population as its denominator: five of anything satisfies it, and
        the five WRONG things satisfy it identically. The threshold is kept on the spec as
        the source's declared number, which is that model's convention, and is not the
        predicate here.

        NOT `coverage_percentage` either. That figure's denominator is the whole framework's
        control set for the ACCOUNT, which is a different population from one use case's
        obligations.

        ── EVERY ARM THAT REFUSES `complete`, AND WHY NONE OF THEM IS `incomplete` ────
        `indeterminate` is reserved for "there is no honest denominator", which is NOT the
        same statement as "the package falls short":

          * no framework scope supplied                  -> SCOPE_NOT_SUPPLIED
          * `['none-apply']` or an empty list            -> NO_FRAMEWORK_IN_SCOPE
          * a declared framework this store holds no control mappings for
                                                         -> FRAMEWORK_NOT_IN_STORE
          * the store could not be read, or a malformed anchor
                                                         -> READ_FAILED
          * every required control satisfied, store not durable
                                                         -> STORE_NOT_DURABLE

        The `none-apply` arm is the one worth dwelling on. An assessed "no framework applies"
        is a real decision and it is NOT completeness: there is no package for it to be
        complete, so the denominator is ABSENT rather than zero. Letting it through as
        `0 of 0 = complete` is the empty-population pass, and it is the exact defect
        `govern_use_case_gates` REQ-19 records in the source platform - "A use case with NO
        frameworks mapped therefore PASSES: the absence of the mapping is read as the absence
        of the obligation."

        FRAMEWORK_NOT_IN_STORE forces `indeterminate` rather than shrinking the denominator
        to the frameworks this store happens to cover. Shrinking it would report a use case
        declaring `eu-ai-act` + `soc2` as having a complete package on the strength of SOC 2
        alone - a ceiling published as completeness. `UNDECLARABLE_EVIDENCE_FRAMEWORKS`
        records the opposite half of the same coverage limit.
        """
        uc_id = normalize_uc_id(use_case_id)
        if uc_id is None:
            return self._invalid_anchor_package(use_case_id)

        try:
            snapshot = self.all_use_case_evidence()
        except Exception:  # noqa: BLE001 - any store failure is the same unknown
            logger.warning(
                "use-case compliance-evidence read failed uc=%s", uc_id, exc_info=True
            )
            return self._unreadable_package(uc_id, source="unavailable")
        anchored = self._anchored_items(snapshot, uc_id)

        # THE ORDER OF THESE TWO CHECKS MATTERS AND THE FIRST ONE IS THE ONE THAT GETS
        # MISSED. An `unavailable` arm placed BEFORE the anchored lookup discards the
        # fallback rows this process holds - exactly the defect
        # `GovernUseCaseTieringService.get_tier` carried until 2026-11-25, where the
        # unavailable arm was reached on the source alone and threw away the record fetched
        # one line above, so a POST returned a value and the immediate GET returned null.
        # So the rows are read FIRST and the unavailable arm applies only when there is
        # nothing to serve.
        if snapshot.source == "unavailable" and not anchored:
            return self._unreadable_package(
                uc_id, source="unavailable", unparseable=snapshot.unparseable
            )

        measured = [i for i in anchored if i.provenance == "measured" and not i.is_expired]
        illustrative = [
            i for i in anchored if i.provenance != "measured" and not i.is_expired
        ]
        expired = [i for i in anchored if i.is_expired]
        read_verdict = (
            UseCaseEvidenceVerdict.RECORDED if anchored else UseCaseEvidenceVerdict.ABSENT
        )

        # ONE DEFINITION OF DURABILITY, read off the snapshot's own source. Not a service
        # constant, not a settings flag, and not "a table name is configured" - the question
        # is whether THIS READ came out of something that survives a restart.
        durable = snapshot.source in DURABLE_STORE_SOURCES

        in_scope, unmappable, scope_blocker = self._resolve_scope(in_scope_frameworks)
        required = self._required_controls(in_scope, anchored)
        satisfied = [row for row in required if row.satisfied]

        blockers: List[EvidencePackageBlocker] = []
        if scope_blocker is not None:
            blockers.append(scope_blocker)
        if unmappable:
            blockers.append(EvidencePackageBlocker.FRAMEWORK_NOT_IN_STORE)

        # NULL, NEVER 0, WHEN THERE IS NO DENOMINATOR. A zero here invites `0 of 0 = 100%`;
        # null says there was nothing to divide by. This is the single most load-bearing
        # expression in the method.
        has_denominator = not blockers and bool(required)
        if not blockers and not required:
            # Every declared term crosswalked, and the frameworks they name hold no control
            # mappings at all - `UNMAPPED_FRAMEWORKS` is the declared form of this state.
            blockers.append(EvidencePackageBlocker.FRAMEWORK_NOT_IN_STORE)
        required_count = len(required) if has_denominator else None
        satisfied_count = len(satisfied) if has_denominator else 0

        if has_denominator:
            shortfall = [row for row in required if not row.satisfied]
            if shortfall:
                # TWO DIFFERENT BLOCKERS FOR TWO DIFFERENT FIXES, and both can apply. A
                # control with nothing anchored needs a collection; a control whose every
                # anchored item is a worked example needs a collector that reads something.
                if any(
                    row.measured_item_count == 0 and row.illustrative_item_count > 0
                    for row in shortfall
                ):
                    blockers.append(EvidencePackageBlocker.EVIDENCE_ILLUSTRATIVE_ONLY)
                if any(
                    row.measured_item_count == 0 and row.illustrative_item_count == 0
                    for row in shortfall
                ):
                    blockers.append(EvidencePackageBlocker.EVIDENCE_NOT_RECORDED)
                package_verdict = EvidencePackageVerdict.INCOMPLETE
            elif not durable:
                # DERIVED FROM THE READ, not from a build-time constant. `durable` is True
                # only for a `dynamodb` snapshot: a `memory` read is REAL and not durable, and
                # an `unavailable` read with fallback rows is the same. A governance verdict
                # that differs between two workers and is gone after a restart is worth less
                # than an honest UNMEASURABLE, so this REFUSES `complete` rather than
                # annotating it.
                blockers.append(EvidencePackageBlocker.STORE_NOT_DURABLE)
                package_verdict = EvidencePackageVerdict.INDETERMINATE
            else:
                package_verdict = EvidencePackageVerdict.COMPLETE
        else:
            package_verdict = EvidencePackageVerdict.INDETERMINATE

        return UseCaseEvidencePackage(
            use_case_id=uc_id,
            read_verdict=read_verdict,
            package_verdict=package_verdict,
            blockers=blockers,
            in_scope_frameworks=[f.value for f in in_scope],
            unmappable_frameworks=list(unmappable),
            required_count=required_count,
            satisfied_count=satisfied_count,
            # EMPTY WHENEVER `required_count` IS NULL, so the two cannot disagree. Without
            # this a caller declaring `['soc2', 'eu-ai-act']` would get `required_count:
            # null` beside seven enumerated SOC 2 rows, and `len(required_controls)` is
            # exactly the shrunk denominator the FRAMEWORK_NOT_IN_STORE arm refuses to
            # publish. A list a reader can count IS a denominator, whatever the field beside
            # it says.
            required_controls=required if has_denominator else [],
            anchored_item_count=len(anchored),
            measured_item_count=len(measured),
            illustrative_item_count=len(illustrative),
            expired_item_count=len(expired),
            durable=durable,
            persisted=durable,
            unparseable=snapshot.unparseable,
            # `live` IS ABOUT THE READ, and True only for the store of record. A `memory`
            # snapshot is this process's own dict and an `unavailable` one with fallback rows
            # is serving something real that is not durable - both are `live=False` with the
            # note saying which, the same split `ArtefactSignal` makes.
            live=snapshot.live,
            # THE SNAPSHOT'S SOURCE VERBATIM, and deliberately NOT collapsed to "memory"
            # when a configured table failed. `GovernUseCaseArtefactService._signal_from`
            # does collapse it, and that is the one thing from that store not copied here:
            # reporting `memory` for a table that was configured and REFUSED THE READ
            # conflates an absent setting with an outage, which is the exact distinction the
            # tri-state exists to carry. Both are `live=False` and both refuse `complete`;
            # they need different fixes, so they keep different names.
            source=snapshot.source,
            observed=self._package_observed(
                uc_id,
                required_count=required_count,
                satisfied_count=satisfied_count,
                anchored_count=len(anchored),
                measured_count=len(measured),
                illustrative_count=len(illustrative),
                in_scope=in_scope,
                unmappable=unmappable,
            ),
            claim=(
                "What this process's compliance-evidence store currently holds under this "
                "use case's anchor, counted against the control set of the frameworks the "
                "caller stated this use case is in scope of."
            ),
            does_not_claim=_PACKAGE_DOES_NOT_CLAIM,
            note=self._package_note(blockers, snapshot.source, snapshot.unparseable),
        )

    # ── the denominator ─────────────────────────────────────────────────────

    @staticmethod
    def _resolve_scope(
        in_scope_frameworks: Optional[Sequence[str]],
    ) -> Tuple[List[ComplianceFramework], List[str], Optional[EvidencePackageBlocker]]:
        """Declared terms -> (crosswalked frameworks, unmappable terms, scope blocker).

        THREE OUTCOMES, kept apart because they need three different responses: nobody
        supplied a scope (read the declaration), the use case assessed that nothing applies
        (there is no package), and the use case is in scope of something this store cannot
        evidence (map the framework, or accept that this gate cannot answer).

        `DECLARED_NONE` is filtered out BEFORE the crosswalk rather than treated as an
        unmappable term. It is a declaration vocabulary member meaning "assessed: none
        apply", not a framework, so reporting it as a framework this store has no controls
        for would send somebody to go and author control mappings for it.
        """
        if in_scope_frameworks is None:
            return [], [], EvidencePackageBlocker.SCOPE_NOT_SUPPLIED

        terms = [
            stripped
            for term in in_scope_frameworks
            if isinstance(term, str) and (stripped := term.strip().lower())
        ]
        terms = [term for term in terms if term != DECLARED_NONE]
        if not terms:
            return [], [], EvidencePackageBlocker.NO_FRAMEWORK_IN_SCOPE

        frameworks: List[ComplianceFramework] = []
        unmappable: List[str] = []
        seen: Set[ComplianceFramework] = set()
        for term in terms:
            framework = DECLARED_FRAMEWORK_TO_EVIDENCE_FRAMEWORK.get(term)
            if framework is None or not FRAMEWORK_MAPPINGS.get(framework):
                # BOTH CONDITIONS ARE THE SAME FINDING for a denominator: the use case is in
                # scope of an instrument whose controls are not in this store. A crosswalked
                # but UNMAPPED framework (see `UNMAPPED_FRAMEWORKS`) would otherwise
                # contribute 0 controls and silently vanish from the denominator, which is
                # the shrink this refuses.
                unmappable.append(term)
                continue
            if framework not in seen:
                seen.add(framework)
                frameworks.append(framework)
        return frameworks, sorted(set(unmappable)), None

    def _required_controls(
        self,
        in_scope: Sequence[ComplianceFramework],
        anchored: Sequence[EvidenceItem],
    ) -> List[RequiredControlEvidence]:
        """One row per control of every in-scope framework, with what is anchored against it.

        The denominator, enumerated. Built from `FRAMEWORK_MAPPINGS` - code - and the
        caller's framework scope, and NEVER from the anchored items: a denominator derived
        from the numerator is the defect this whole read exists to avoid.
        """
        # GROUPED BY THE TWO-SEGMENT CONTROL KEY, which is what an item's
        # `control_mapping_id` carries - the collectors build it from
        # `_control_key(mapping.framework, mapping.control_id)` and the anchor does not
        # change the identity of the control mapping. The three-segment `_scoped_key` is the
        # STORE key only; grouping by it here would match nothing and report every control as
        # unevidenced, which is a confident wrong answer in the alarming direction. The
        # anchor is not needed in this key because `anchored` is already filtered to one use
        # case.
        by_control: Dict[str, List[EvidenceItem]] = {}
        for item in anchored:
            by_control.setdefault(item.control_mapping_id, []).append(item)

        rows: List[RequiredControlEvidence] = []
        for framework in in_scope:
            for mapping in FRAMEWORK_MAPPINGS.get(framework, []):
                # An item collected before the anchor existed, or through the account-scoped
                # route, carries no `scope_use_case_id`, so it is not in `anchored` at all
                # and cannot be counted here - which is correct: it was collected for the
                # account, not for this use case.
                items = by_control.get(self._control_key(framework, mapping.control_id), [])
                measured = [
                    i for i in items if i.provenance == "measured" and not i.is_expired
                ]
                rows.append(
                    RequiredControlEvidence(
                        framework=framework,
                        framework_name=FRAMEWORK_DISPLAY_NAMES.get(
                            framework, framework.value
                        ),
                        control_id=mapping.control_id,
                        control_name=mapping.control_name,
                        priority=mapping.priority,
                        satisfied=bool(measured),
                        measured_item_count=len(measured),
                        illustrative_item_count=len(
                            [
                                i
                                for i in items
                                if i.provenance != "measured" and not i.is_expired
                            ]
                        ),
                        expired_item_count=len([i for i in items if i.is_expired]),
                    )
                )
        return rows

    # ── the three answers that are not a measurement of the use case ────────

    def _invalid_anchor_package(self, use_case_id: object) -> UseCaseEvidencePackage:
        """A malformed anchor is answered WITHOUT a lookup, and says so.

        `unknown` rather than `absent`, and `source="invalid-id"` rather than any store
        value: no lookup was attempted, so this is not a statement about whether the use case
        has any evidence. The same shape `GovernUseCaseArtefactService._invalid_id_signal`
        uses.
        """
        return UseCaseEvidencePackage(
            use_case_id=str(use_case_id),
            read_verdict=UseCaseEvidenceVerdict.UNKNOWN,
            package_verdict=EvidencePackageVerdict.INDETERMINATE,
            blockers=[EvidencePackageBlocker.READ_FAILED],
            required_count=None,
            # FALSE BECAUSE NOTHING WAS READ, not because the store is not durable. The
            # store may well be the table; this answer simply is not a read of it, so
            # claiming its durability would attach the table's credibility to a refusal.
            durable=False,
            persisted=False,
            live=False,
            source="invalid-id",
            observed=(
                f"{str(use_case_id)!r} is not a use-case anchor, so no evidence lookup was "
                "attempted."
            ),
            claim="Nothing. No lookup was attempted.",
            does_not_claim=(
                "That no evidence has been recorded for this use case, and not that the use "
                "case does not exist. Neither question was asked."
            ),
            note=(
                f"{str(use_case_id)!r} is not a use-case anchor. An anchor is 'uc-' followed "
                f"by exactly 10 lowercase hex characters. No store was consulted, so this "
                "says nothing about where this platform's evidence is held or whether it is "
                "durable."
            ),
        )

    def _unreadable_package(
        self, uc_id: str, *, source: str = "unavailable", unparseable: int = 0
    ) -> UseCaseEvidencePackage:
        """The store could not be read. UNKNOWN, never a zero.

        THE ARM THAT MATTERS MOST ON THIS SURFACE, and making the store durable did not make
        it less important - it made it more, because there is now a network call that can
        fail where before there was a dict that could not. A zero-state here would tell an
        MRM committee that a use case whose evidence was collected last week has none: a
        compliance finding manufactured out of a failed read, indistinguishable from the real
        thing by inspection.

        `durable` IS FALSE HERE WHATEVER THE STORE IS. The table may be perfectly durable;
        this answer is not a read of it. Reporting `durable=True` beside a failed read would
        let the table's credibility attach to a non-answer.
        """
        return UseCaseEvidencePackage(
            use_case_id=uc_id,
            read_verdict=UseCaseEvidenceVerdict.UNKNOWN,
            package_verdict=EvidencePackageVerdict.INDETERMINATE,
            blockers=[EvidencePackageBlocker.READ_FAILED],
            required_count=None,
            durable=False,
            persisted=False,
            unparseable=unparseable,
            live=False,
            source=source,
            observed=(
                "The compliance-evidence store could not be read, so what is recorded for "
                "this use case is UNKNOWN."
            ),
            claim=(
                "Nothing. No read completed, so this is not a measurement of this use case."
            ),
            does_not_claim=(
                "That no evidence has been recorded for this use case. An unreadable store "
                "and an empty one are different facts, and this is the first one - REQ-18 "
                "must read this as UNMEASURABLE, never as unmet."
            ),
            note=(
                "The compliance-evidence store could not be read. Nothing can be said about "
                "this use case's evidence package either way. The read did not complete, so "
                "no storage claim is made here in either direction - this is NOT a statement "
                "that the evidence is absent, and not one that it is held somewhere."
            ),
        )

    @staticmethod
    def _package_note(
        blockers: Sequence[EvidencePackageBlocker],
        store_source: str,
        unparseable: int = 0,
    ) -> str:
        """One concrete sentence per blocker, then the storage note for the store that ANSWERED.

        A STORAGE NOTE IS ON EVERY RESPONSE, as on every other response in this module - but
        it is now the RIGHT one rather than always the not-persisted one. Emitting
        STORAGE_NOT_PERSISTED_NOTE ("Evidence is held in PROCESS MEMORY only... not in a
        database") beside a row that came out of DynamoDB would be a false disclosure, and
        the inverse - the durable note beside a memory read - would be very much worse,
        because a reader would take a non-durable package as auditable.

        The per-blocker sentences come first because they are the actionable half.
        """
        parts = [_BLOCKER_NOTES[blocker] for blocker in blockers]
        if unparseable:
            parts.append(
                f"{unparseable} stored row(s) could not be parsed and are counted rather "
                "than hidden; an unparseable evidence record is itself a finding."
            )
        parts.append(
            USE_CASE_EVIDENCE_DURABLE_NOTE
            if store_source in DURABLE_STORE_SOURCES
            else STORAGE_NOT_PERSISTED_NOTE
        )
        return " ".join(parts)

    @staticmethod
    def _package_observed(
        uc_id: str,
        *,
        required_count: Optional[int],
        satisfied_count: int,
        anchored_count: int,
        measured_count: int,
        illustrative_count: int,
        in_scope: Sequence[ComplianceFramework],
        unmappable: Sequence[str],
    ) -> str:
        """The sentence a gate publishes. Always names the denominator or its absence.

        NEVER A BARE FRACTION. "4 of 19" with no frameworks named is unauditable, and a
        fraction with no denominator at all is the thing this surface refuses to print - so
        when `required_count` is None the sentence says so in words rather than rendering
        `0 of 0`.
        """
        where = (
            f" against {', '.join(FRAMEWORK_DISPLAY_NAMES.get(f, f.value) for f in in_scope)}"
            if in_scope
            else ""
        )
        if required_count is None:
            head = (
                "No framework control set could be established for this use case, so the "
                "completeness of its evidence package has no denominator and was not "
                "computed."
            )
        else:
            head = (
                f"{satisfied_count} of {required_count} framework control(s){where} have at "
                "least one measured, unexpired evidence item recorded under this use case's "
                "anchor."
            )
        held = (
            f" The store holds {anchored_count} item(s) anchored to {uc_id}: "
            f"{measured_count} measured, {illustrative_count} illustrative (a worked "
            "example, which evidences nothing)."
            if anchored_count
            else f" The store was read and holds no item anchored to {uc_id}."
        )
        missing = (
            " Declared framework(s) with no control mappings in this store: "
            f"{', '.join(unmappable)}."
            if unmappable
            else ""
        )
        return f"{head}{held}{missing}"

    # ─────────────────────────────────────────────────────────────────────────
    # Evidence Collection
    # ─────────────────────────────────────────────────────────────────────────

    def collect_evidence(
        self,
        framework: ComplianceFramework,
        control_id: str,
        *,
        use_case_id: Optional[str] = None,
    ) -> EvidenceResponse:
        """Collect evidence for a specific control, optionally FOR one use case.

        `use_case_id` IS KEYWORD-ONLY AND OPTIONAL, and both matter. Every existing caller -
        the four routes, `generate_report`, and `collect_all_evidence` - passes two
        positional arguments and keeps the byte-identical account-scoped behaviour it had:
        the items carry no anchor and land in `_evidence_store` under `_control_key`.
        Keyword-only so a use case id can never slide into the `control_id` slot, which would
        silently collect evidence for a control that does not exist and return a GAP.

        WITH AN ANCHOR the items carry `scope_use_case_id` and are PUT to the compliance
        table under `PK_USE_CASE_EVIDENCE`, one row per item, keyed by `sort_key`. The
        account-scoped store is NOT written on this path, deliberately: an anchored
        collection is an addition to one use case's package, not a statement about the
        account's coverage, and letting it move `get_framework_coverage` would make a
        per-use-case action change an account figure.

        APPEND-ONLY. A second collection for a control that already has evidence ADDS rows
        beside the existing ones; nothing is replaced and nothing is deleted. The process
        dict this replaced did replace the list at its key, which was tolerable while nothing
        survived a restart and is an unaudited deletion of evidence once rows are durable.
        The response therefore reports what THIS call collected, which is a subset of what
        the store holds for the control - read it with `use_case_evidence`.

        A FAILED DURABLE WRITE IS REPORTED, NOT SWALLOWED, and the item still lands in
        `_mem_use_case_evidence` so this process can see it. `persisted` on the response is
        True only when EVERY item reached the table. Two true things are published instead of
        one false one: the evidence is real, and it is not durable.

        A MALFORMED ANCHOR IS REFUSED WITH A `ValueError`, never normalized away and never
        silently dropped to the account-scoped path. Dropping it would write the items where
        the caller cannot read them back and return 200, so the caller would be told its
        use-case collection succeeded while the package stayed empty - the exact shape of
        "stored, lost, and reported as a successful write" that
        `ArtefactRecord._anchor_is_present` refuses for the same reason.

        WHAT AN ANCHORED ITEM IS WORTH, STATED HERE BECAUSE THIS IS THE WRITE. Every
        collector in this service reads an account-level or in-process source, so an anchored
        item's `data` is identical whichever use case is named, and 11 of the 12 collectors
        return hardcoded worked examples that mark themselves `provenance="illustrative"`.
        Anchoring does not change either fact. `use_case_evidence` therefore counts only
        `measured`, unexpired items toward a control being satisfied and publishes the
        illustrative count separately - the same rule `get_framework_coverage` already
        applies, for the same reason.
        """
        anchor = None
        if use_case_id is not None:
            anchor = normalize_uc_id(use_case_id)
            if anchor is None:
                raise ValueError(
                    f"{str(use_case_id)!r} is not a use-case anchor ('uc-' followed by "
                    "exactly 10 lowercase hex characters). No evidence was collected. The "
                    "value is refused rather than ignored: collecting it into the "
                    "account-scoped store would return a success this use case could never "
                    "read back."
                )

        control_key = self._control_key(framework, control_id)

        # Find the mapping
        mappings = FRAMEWORK_MAPPINGS.get(framework, [])
        mapping = next((m for m in mappings if m.control_id == control_id), None)

        if not mapping:
            return EvidenceResponse(
                control_mapping_id=control_key,
                evidence_items=[],
                status=EvidenceStatus.GAP,
                total=0,
            )

        # Collect evidence based on evidence types
        collected_items: List[EvidenceItem] = []

        for evidence_type in mapping.evidence_types:
            evidence = self._collect_evidence_by_type(evidence_type, mapping)
            if evidence:
                # THROUGH `scope_item_attrs`, NOT A LITERAL `scope_use_case_id=anchor`, and
                # the helper's own docstring is the reason: it is the ONE definition of the
                # sparse rule, it emits exactly the attribute name this field carries, and it
                # returns `{}` for a value that does not normalize - so an unset or malformed
                # anchor contributes NOTHING and the model's `None` default stands, rather
                # than an explicit null being written over it.
                #
                # BOTH HALVES OF THE HELPER'S REASONING NOW APPLY, where only one did while
                # this was a process dict: these items are serialised into a DynamoDB row by
                # `_to_item`, so a NULL would be a stored value and would break a GSI-keyed
                # PutItem the day the index lands. The comment here used to concede that
                # limit; the limit is gone.
                evidence = evidence.model_copy(update=scope_item_attrs(anchor))
                collected_items.append(evidence)

        # Store evidence.
        #
        # THE TWO PATHS NOW DIFFER IN DURABILITY, NOT JUST IN PARTITIONING, and that
        # asymmetry is a decision rather than an oversight - see the module docstring. The
        # account-scoped dict stays process memory because `persisted: False` and
        # STORAGE_NOT_PERSISTED_NOTE are TRUE of it, because `generate_report` re-collects
        # anything it does not find (so a persisted month-old illustrative literal would be
        # served as current evidence), and because `discard_collected_evidence`'s own
        # docstring - "nothing is retained, superseded or marked deleted, because there is no
        # durable record to supersede" - stops being true the moment it is.
        durably_stored = 0
        write_failed = 0
        if anchor is None:
            self._evidence_store[control_key] = collected_items
        else:
            table = self._get_table()
            for item in collected_items:
                stored = False
                if table is not None:
                    try:
                        table.put_item(Item=self._to_item(item))
                        stored = True
                    except ClientError:
                        logger.warning(
                            "use-case evidence write failed uc=%s control=%s",
                            anchor,
                            control_key,
                            exc_info=True,
                        )
                if stored:
                    durably_stored += 1
                else:
                    if table is not None:
                        write_failed += 1
                    # VISIBLE TO THIS PROCESS, AND NOT DURABLE. Both are true and the
                    # response says which. Dropping the item instead would make the write
                    # return 200 for something no later read could ever find.
                    self._mem_use_case_evidence[item.evidence_id] = item
            invalidate(self._cache_key())

        # Determine status.
        #
        # A control counts as COLLECTED only when at least one of its evidence items was
        # actually measured. This used to be `if collected_items: COLLECTED`, which reported
        # every control as evidenced the moment any item existed - and 11 of the 12 collectors
        # return hardcoded worked examples, so nearly every SOC 2 and NIST AI RMF control in
        # the Compliance Evidence Chain read "collected" without anything being gathered.
        if collected_items:
            measured = [e for e in collected_items if e.provenance == "measured"]
            status = EvidenceStatus.COLLECTED if measured else EvidenceStatus.ILLUSTRATIVE
        elif mapping.ava_controls:
            status = EvidenceStatus.PENDING
        else:
            status = EvidenceStatus.GAP

        # `persisted` IS NOW TRUE ON ONE PATH, so it is computed rather than defaulted -
        # but ONLY for an anchored collection in which EVERY item reached the table. A
        # partial write is reported as not persisted, because "some of your evidence is
        # durable" is not a state a caller can act on and the generous reading of it is the
        # dangerous one.
        anchored = anchor is not None
        all_stored = anchored and write_failed == 0 and durably_stored == len(collected_items)
        return EvidenceResponse(
            # `control_key` on BOTH paths. `control_mapping_id` is documented as
            # "framework#control_id" and is the identity of the control MAPPING, which the
            # anchor does not change; the four-segment value is a STORE key and belongs only
            # to the store. An anchored response is told apart from an account-scoped one by
            # `scope_use_case_id` on the items, which is the field that carries the fact.
            control_mapping_id=control_key,
            evidence_items=collected_items,
            status=status,
            total=len(collected_items),
            persisted=all_stored,
            note=(
                USE_CASE_EVIDENCE_DURABLE_NOTE
                if all_stored
                else self._write_fallback_note(anchored, write_failed, collected_items)
            ),
        )

    def _write_fallback_note(
        self, anchored: bool, write_failed: int, collected_items: List[EvidenceItem]
    ) -> str:
        """Why this collection is not durable. Three different reasons, three messages.

        The account-scoped path keeps STORAGE_NOT_PERSISTED_NOTE verbatim, because it is the
        note 13 existing cases pin and it remains exactly true of that store. The two
        anchored failures are separated because they need different fixes: no table
        configured is a SETTING, a refused write is an OUTAGE or a permission.
        """
        if not anchored:
            return STORAGE_NOT_PERSISTED_NOTE
        if not self.table_name:
            return (
                "THIS EVIDENCE WAS NOT PERSISTED. No compliance table is configured, so "
                "this process's in-memory store is the intended store here. Correct for "
                "this process, invisible to every other one, and not durable evidence - so "
                "a use case whose every control is evidenced this way still reports "
                f"`indeterminate` rather than `complete`. {STORAGE_NOT_PERSISTED_NOTE}"
            )
        return (
            f"THIS EVIDENCE WAS NOT PERSISTED. The compliance table did not accept "
            f"{write_failed} of {len(collected_items)} item(s), so they exist in this "
            "process only: they will be lost on restart and no other process can see them. "
            "This process CAN see them - the read path unions the fallback in by evidence "
            "id - so the package below is real and not durable, which are two true things "
            "where the old shape of this answer would have been one false one. Re-collect "
            "once the table is reachable."
        )

    def _collect_evidence_by_type(
        self, evidence_type: EvidenceType, mapping: ControlMapping
    ) -> Optional[EvidenceItem]:
        """Collect evidence based on type."""
        control_key = self._control_key(mapping.framework, mapping.control_id)

        if evidence_type == EvidenceType.KILLSWITCH_STATUS:
            return self._collect_killswitch_evidence(control_key)
        elif evidence_type == EvidenceType.AUDIT_ARTIFACT:
            return self._collect_audit_artifact_evidence(control_key)
        elif evidence_type == EvidenceType.VALIDATION_PANEL:
            return self._collect_validation_panel_evidence(control_key)
        elif evidence_type == EvidenceType.POLICY_CONFIG:
            return self._collect_policy_config_evidence(control_key)
        elif evidence_type == EvidenceType.INCIDENT_METRICS:
            return self._collect_incident_metrics_evidence(control_key)
        elif evidence_type == EvidenceType.TOOL_TIER_CONFIG:
            return self._collect_tool_tier_evidence(control_key)
        elif evidence_type == EvidenceType.PATH_JAIL_CONFIG:
            return self._collect_path_jail_evidence(control_key)
        elif evidence_type == EvidenceType.ACCESS_LOG:
            return self._collect_access_log_evidence(control_key)
        elif evidence_type == EvidenceType.DRIFT_DETECTION:
            return self._collect_drift_evidence(control_key)
        elif evidence_type == EvidenceType.POSTURE_SCORE:
            return self._collect_posture_score_evidence(control_key)
        elif evidence_type == EvidenceType.APPROVAL_WORKFLOW:
            return self._collect_approval_workflow_evidence(control_key)
        elif evidence_type == EvidenceType.CLOUDTRAIL_EVENTS:
            return self._collect_cloudtrail_evidence(control_key)

        return None

    def _collect_killswitch_evidence(self, control_key: str) -> EvidenceItem:
        """Collect harness-discovery kill-switch status evidence.

        WHAT THIS IS EVIDENCE OF, PRECISELY.
        A readable flag whose only effect is to make `GET /govern/aidlc/harnesses` - the
        read-only inventory of which AI coding harnesses developers have used - return an
        empty list. `provenance="measured"` is correct about the READ: the flag's state
        genuinely was read. It is not evidence that anything can be stopped.

        That distinction used to be lost downstream. This is the only `measured` collector
        in the service, and coverage credits a control as soon as one measured item exists,
        so this single flag was marking SOC 2 CC6.6, NIST AI RMF MANAGE 2.1 and 4.1, ISO
        42001 10.1 and GDPR Art. 22 as covered - five `priority="critical"` controls that
        each require the ability to stop an AI system. AvaControl.KILLSWITCH has been
        removed from all five mappings, each carrying a `limitations` note; the fix is in
        the mapping rather than here, because the reading itself was never the problem.

        CONSEQUENCE: this collector is now UNREFERENCED. The dispatcher keys on
        EvidenceType.KILLSWITCH_STATUS, which no mapping lists any more, so nothing calls
        it. Kept rather than deleted because it is a correct reading of a real source and
        will have an honest subject once a kill switch that can actually suspend an agent,
        revoke its access and prevent further actions exists - at which point re-map it to
        the controls above and delete this paragraph. Do not re-map it before then.
        """
        from core.harness_killswitch import get_killswitch_status

        try:
            status = get_killswitch_status()
            data = status.to_dict()
            # `test_result: "functional"` used to be set here unconditionally. Reading the
            # kill switch's reported status is not the same as exercising it, and an auditor
            # reading "functional" takes it as the outcome of a test. Only the status is
            # evidence; whether it has been tested is not known here.
            data["status_read_at"] = datetime.utcnow().isoformat()
            data["tested"] = False
            # Stated in the evidence payload itself, so the scope travels with the artifact
            # into an export or an auditor's hands rather than living only in this comment.
            data["enforcement_scope"] = (
                "Suppresses the harness-discovery read only. Does not stop, suspend or "
                "revoke any agent, session, invocation or credential."
            )
            data["stops_agents"] = False
        except Exception as e:
            data = {
                "error": str(e),
                "status": "unknown",
                "last_test_timestamp": datetime.utcnow().isoformat(),
            }

        return EvidenceItem(
            control_mapping_id=control_key,
            evidence_type=EvidenceType.KILLSWITCH_STATUS,
            source="core/harness_killswitch.py",
            data=data,
            validity_period_days=30,
            # The only collector in this service that reads a real source.
            provenance="measured",
            status=EvidenceStatus.COLLECTED,
        )

    def _collect_audit_artifact_evidence(self, control_key: str) -> EvidenceItem:
        """Collect audit artifact evidence (sample from last 30 days)."""
        # In production, this would query the audit artifact store
        data = {
            "artifact_count_30d": 156,
            "by_action_type": {
                "discovery": 42,
                "invocation": 78,
                "tool_use": 28,
                "validation": 8,
            },
            "by_verdict": {
                "allowed": 142,
                "blocked": 10,
                "needs_review": 4,
            },
            "sample_artifacts": [
                {
                    "artifact_id": "haa-sample-001",
                    "harness_type": "claude-code",
                    "action_type": "invocation",
                    "verdict": "allowed",
                    "timestamp": (datetime.utcnow() - timedelta(hours=2)).isoformat(),
                }
            ],
        }

        return EvidenceItem(
            control_mapping_id=control_key,
            evidence_type=EvidenceType.AUDIT_ARTIFACT,
            source="models/govern_harness_audit.py",
            data=data,
            validity_period_days=90,
            # Hardcoded worked example, not a reading from the named source. Marked so the
            # Compliance Evidence Chain does not report this control as evidenced.
            provenance="illustrative",
            status=EvidenceStatus.ILLUSTRATIVE,
        )

    def _collect_validation_panel_evidence(self, control_key: str) -> EvidenceItem:
        """Collect validation panel evidence."""
        data = {
            "panel_count_30d": 12,
            "by_verdict": {
                "validated": 9,
                "validation_failed": 1,
                "needs_review": 2,
            },
            "criteria_weights": {
                "root_cause_analysis": 0.43,
                "instance_coverage": 0.25,
                "no_new_vulnerabilities": 0.19,
                "best_practices": 0.14,
            },
            "average_score": 82.5,
            "critical_gates_pass_rate": 0.92,
        }

        return EvidenceItem(
            control_mapping_id=control_key,
            evidence_type=EvidenceType.VALIDATION_PANEL,
            source="models/govern_validation_panel.py",
            data=data,
            validity_period_days=90,
            # Hardcoded worked example, not a reading from the named source. Marked so the
            # Compliance Evidence Chain does not report this control as evidenced.
            provenance="illustrative",
            status=EvidenceStatus.ILLUSTRATIVE,
        )

    def _collect_policy_config_evidence(self, control_key: str) -> EvidenceItem:
        """Collect policy configuration evidence."""
        data = {
            "active_policies": 5,
            "policies": [
                {
                    "policy_id": "claude-code-standard",
                    "harness_type": "claude-code",
                    "allowed_tier": "read_write",
                    "require_human_approval": False,
                },
                {
                    "policy_id": "kiro-restricted",
                    "harness_type": "kiro-ide",
                    "allowed_tier": "read_only",
                    "require_human_approval": True,
                },
            ],
            "blocked_paths_default": [
                "**/secrets/**",
                "**/.env",
                "**/credentials/**",
            ],
        }

        return EvidenceItem(
            control_mapping_id=control_key,
            evidence_type=EvidenceType.POLICY_CONFIG,
            source="services/govern_harness_policy_service.py",
            data=data,
            validity_period_days=30,
            # Hardcoded worked example, not a reading from the named source. Marked so the
            # Compliance Evidence Chain does not report this control as evidenced.
            provenance="illustrative",
            status=EvidenceStatus.ILLUSTRATIVE,
        )

    def _collect_incident_metrics_evidence(self, control_key: str) -> EvidenceItem:
        """Collect incident metrics evidence."""
        data = {
            "incident_count_30d": 7,
            "by_severity": {
                "critical": 0,
                "high": 1,
                "medium": 4,
                "low": 2,
            },
            "resolution_metrics": {
                "mean_time_to_detect_hours": 1.2,
                "mean_time_to_resolve_hours": 4.8,
                "resolution_rate": 1.0,
            },
            "source_breakdown": {
                "cloudtrail": 3,
                "drift_detection": 2,
                "manual_report": 2,
            },
        }

        return EvidenceItem(
            control_mapping_id=control_key,
            evidence_type=EvidenceType.INCIDENT_METRICS,
            source="candidate_incidents",
            data=data,
            validity_period_days=30,
            # Hardcoded worked example, not a reading from the named source. Marked so the
            # Compliance Evidence Chain does not report this control as evidenced.
            provenance="illustrative",
            status=EvidenceStatus.ILLUSTRATIVE,
        )

    def _collect_tool_tier_evidence(self, control_key: str) -> EvidenceItem:
        """Collect tool tier configuration evidence."""
        data = {
            "tiers": {
                "read_only": ["Glob", "Grep", "Read", "WebFetch", "ToolSearch"],
                "read_write": ["Glob", "Grep", "Read", "WebFetch", "ToolSearch", "Edit", "Write", "NotebookEdit"],
                "full": ["Glob", "Grep", "Read", "WebFetch", "ToolSearch", "Edit", "Write", "NotebookEdit", "Bash", "Agent", "SendMessage"],
            },
            "tier_assignments": {
                "claude-code": "read_write",
                "kiro-ide": "read_only",
                "codex-cli": "read_only",
            },
        }

        return EvidenceItem(
            control_mapping_id=control_key,
            evidence_type=EvidenceType.TOOL_TIER_CONFIG,
            source="models/govern_harness_policy.py",
            data=data,
            validity_period_days=30,
            # Hardcoded worked example, not a reading from the named source. Marked so the
            # Compliance Evidence Chain does not report this control as evidenced.
            provenance="illustrative",
            status=EvidenceStatus.ILLUSTRATIVE,
        )

    def _collect_path_jail_evidence(self, control_key: str) -> EvidenceItem:
        """Collect path jailing configuration evidence."""
        data = {
            "blocked_patterns": [
                "**/secrets/**",
                "**/.env",
                "**/.env.*",
                "**/credentials/**",
                "**/*.pem",
                "**/*.key",
                "**/id_rsa*",
                "**/.aws/**",
                "**/.ssh/**",
            ],
            "violation_types": [
                "traversal_attack",
                "symlink_escape",
                "absolute_outside",
                "blocked_pattern",
                "not_allowed",
            ],
            # `"violations_blocked_30d": 23` was here. Removed, not corrected: there is no
            # 30-day violation count to correct it to. Nothing records path jail violations
            # (GET /govern/path-jail/violations returns an empty list with live=False for
            # the same reason), so the 23 was invented.
            #
            # The ILLUSTRATIVE marking below does not make it safe. The other keys in this
            # dict are configuration - the patterns and violation types really are what
            # core/path_jail.py defines, so an illustrative label reads as "here is the
            # shape of the evidence". A bare integer has no shape; it reads as a reading,
            # and a reader who skips the provenance field walks away with a number they
            # can quote in an audit. A missing count is recoverable; a fabricated one that
            # has been quoted is not.
        }

        return EvidenceItem(
            control_mapping_id=control_key,
            evidence_type=EvidenceType.PATH_JAIL_CONFIG,
            source="core/path_jail.py",
            data=data,
            validity_period_days=30,
            # Hardcoded worked example, not a reading from the named source. Marked so the
            # Compliance Evidence Chain does not report this control as evidenced.
            provenance="illustrative",
            status=EvidenceStatus.ILLUSTRATIVE,
        )

    def _collect_access_log_evidence(self, control_key: str) -> EvidenceItem:
        """Collect RBAC access log evidence."""
        data = {
            "roles": ["VIEWER", "OPERATOR", "ADMIN"],
            "access_events_30d": 1247,
            "by_role": {
                "VIEWER": 892,
                "OPERATOR": 312,
                "ADMIN": 43,
            },
            "denied_requests_30d": 18,
            "authentication_method": "cognito_jwt",
        }

        return EvidenceItem(
            control_mapping_id=control_key,
            evidence_type=EvidenceType.ACCESS_LOG,
            source="core/rbac.py",
            data=data,
            validity_period_days=30,
            # Hardcoded worked example, not a reading from the named source. Marked so the
            # Compliance Evidence Chain does not report this control as evidenced.
            provenance="illustrative",
            status=EvidenceStatus.ILLUSTRATIVE,
        )

    def _collect_drift_evidence(self, control_key: str) -> EvidenceItem:
        """Collect drift detection evidence."""
        data = {
            "monitoring_enabled": True,
            "check_frequency_hours": 1,
            "drift_events_30d": 5,
            "auto_remediated": 3,
            "manual_review_required": 2,
            "drift_types": ["policy_change", "version_drift", "config_drift"],
        }

        return EvidenceItem(
            control_mapping_id=control_key,
            evidence_type=EvidenceType.DRIFT_DETECTION,
            source="drift_detection",
            data=data,
            validity_period_days=30,
            # Hardcoded worked example, not a reading from the named source. Marked so the
            # Compliance Evidence Chain does not report this control as evidenced.
            provenance="illustrative",
            status=EvidenceStatus.ILLUSTRATIVE,
        )

    def _collect_posture_score_evidence(self, control_key: str) -> EvidenceItem:
        """Collect posture score evidence."""
        data = {
            "overall_score": 78.5,
            "category_scores": {
                "access_control": 85,
                "monitoring": 72,
                "incident_response": 80,
                "policy_enforcement": 77,
            },
            "trend_30d": "+3.2",
            "last_assessment": datetime.utcnow().isoformat(),
        }

        return EvidenceItem(
            control_mapping_id=control_key,
            evidence_type=EvidenceType.POSTURE_SCORE,
            source="posture_scoring",
            data=data,
            validity_period_days=30,
            # Hardcoded worked example, not a reading from the named source. Marked so the
            # Compliance Evidence Chain does not report this control as evidenced.
            provenance="illustrative",
            status=EvidenceStatus.ILLUSTRATIVE,
        )

    def _collect_approval_workflow_evidence(self, control_key: str) -> EvidenceItem:
        """Collect approval workflow evidence."""
        data = {
            "workflows_configured": 3,
            "approvals_processed_30d": 28,
            "approval_rate": 0.89,
            "average_approval_time_hours": 2.4,
            "escalations": 2,
        }

        return EvidenceItem(
            control_mapping_id=control_key,
            evidence_type=EvidenceType.APPROVAL_WORKFLOW,
            source="approval_workflows",
            data=data,
            validity_period_days=30,
            # Hardcoded worked example, not a reading from the named source. Marked so the
            # Compliance Evidence Chain does not report this control as evidenced.
            provenance="illustrative",
            status=EvidenceStatus.ILLUSTRATIVE,
        )

    def _collect_cloudtrail_evidence(self, control_key: str) -> EvidenceItem:
        """Collect CloudTrail integration evidence."""
        data = {
            "integration_status": "active",
            "trails_configured": 2,
            "events_processed_30d": 15420,
            "ai_related_events": 892,
            "anomalies_detected": 3,
        }

        return EvidenceItem(
            control_mapping_id=control_key,
            evidence_type=EvidenceType.CLOUDTRAIL_EVENTS,
            source="cloudtrail_integration",
            data=data,
            validity_period_days=30,
            # Hardcoded worked example, not a reading from the named source. Marked so the
            # Compliance Evidence Chain does not report this control as evidenced.
            provenance="illustrative",
            status=EvidenceStatus.ILLUSTRATIVE,
        )

    # ─────────────────────────────────────────────────────────────────────────
    # Report Generation
    # ─────────────────────────────────────────────────────────────────────────

    def generate_report(
        self, framework: ComplianceFramework, generated_by: str = "system"
    ) -> ComplianceReport:
        """Generate a full compliance report for a framework."""
        mappings = FRAMEWORK_MAPPINGS.get(framework, [])

        control_coverages: List[ControlCoverage] = []
        evidence_items: List[EvidenceItem] = []
        gaps: List[str] = []

        covered_count = 0
        pending_count = 0
        gap_count = 0

        for mapping in mappings:
            control_key = self._control_key(framework, mapping.control_id)

            # Collect evidence if not already collected
            if control_key not in self._evidence_store:
                self.collect_evidence(framework, mapping.control_id)

            items = self._evidence_store.get(control_key, [])
            valid_items = [e for e in items if not e.is_expired]

            # Determine status. Same rule as get_framework_coverage: only measured evidence
            # makes a control covered. This report is the Compliance Evidence Chain's output,
            # so "collected" here is the claim an auditor would rely on.
            measured_items = [e for e in valid_items if e.provenance == "measured"]
            if measured_items:
                status = EvidenceStatus.COLLECTED
                covered_count += 1
            elif valid_items:
                status = EvidenceStatus.ILLUSTRATIVE
                pending_count += 1
            elif mapping.ava_controls:
                status = EvidenceStatus.PENDING
                pending_count += 1
            else:
                status = EvidenceStatus.GAP
                gap_count += 1
                gaps.append(mapping.control_id)

            # Get AVA control display names
            ava_control_names = [
                AVA_CONTROL_DISPLAY_NAMES.get(ctrl, ctrl.value)
                for ctrl in mapping.ava_controls
            ]

            coverage = ControlCoverage(
                control_id=mapping.control_id,
                control_name=mapping.control_name,
                description=mapping.description,
                ava_controls=ava_control_names,
                evidence_status=status,
                evidence_count=len(valid_items),
                last_evidence_at=max((e.collected_at for e in valid_items), default=None) if valid_items else None,
                gap_reason="No AVA controls mapped" if status == EvidenceStatus.GAP else None,
            )
            control_coverages.append(coverage)
            evidence_items.extend(valid_items)

        total = len(mappings)
        coverage_pct = (covered_count / total * 100) if total > 0 else 0.0

        return ComplianceReport(
            framework=framework,
            framework_name=FRAMEWORK_DISPLAY_NAMES.get(framework, framework.value),
            coverage_percentage=round(coverage_pct, 1),
            total_controls=total,
            covered_controls=covered_count,
            pending_controls=pending_count,
            gap_controls=gap_count,
            control_coverages=control_coverages,
            evidence_items=evidence_items,
            gaps=gaps,
            generated_by=generated_by,
        )

    # ─────────────────────────────────────────────────────────────────────────
    # Export
    # ─────────────────────────────────────────────────────────────────────────

    def export_evidence(
        self,
        framework: ComplianceFramework,
        export_format: str = "json",
        generated_by: str = "system",
    ) -> EvidenceExport:
        """Generate an auditor-ready export package."""
        report = self.generate_report(framework, generated_by)

        # Count evidence by type
        evidence_summary: Dict[str, int] = {}
        for item in report.evidence_items:
            key = item.evidence_type.value
            evidence_summary[key] = evidence_summary.get(key, 0) + 1

        # Generate attestation statement.
        #
        # The storage caveat is appended to the STATEMENT, not just carried in the
        # `note` field beside it. This string is the prose an auditor actually reads
        # and the one most likely to be copied out of the payload into a document, so a
        # disclosure that lives only in a sibling field does not travel with the claim.
        # An UNMAPPED framework gets a different statement, not the same one with zeros in
        # it. "covering 0 of 0 controls (0.0% coverage)" is a coverage CLAIM about an
        # estate that does not exist, and this is the string most likely to be copied out
        # of the payload into an auditor's document - where the `mapped: false` flag beside
        # it does not travel. The package is still returned: refusing it would hide the
        # fact that AVA models the framework at all.
        unmapped_reason = UNMAPPED_FRAMEWORKS.get(framework)
        if not FRAMEWORK_MAPPINGS.get(framework, []):
            attestation = (
                f"This package was generated on {datetime.utcnow().isoformat()} by the AVA "
                f"Govern Compliance Evidence Chain system and CONTAINS NO EVIDENCE, because "
                f"AVA holds no control mappings for {report.framework_name}. "
                f"NO COVERAGE IS ASSERTED OR DENIED: AVA does not assess this framework, so "
                f"the zero counts in this package are not a measurement and must not be read "
                f"as a compliance failure. "
                f"REASON: {unmapped_reason or 'not recorded - see UNMAPPED_FRAMEWORKS.'} "
                f"STORAGE: {STORAGE_NOT_PERSISTED_NOTE}"
            )
        else:
            attestation = (
                f"This evidence package was generated on {datetime.utcnow().isoformat()} "
                f"by the AVA Govern Compliance Evidence Chain system. "
                f"It contains {len(report.evidence_items)} evidence items collected from "
                f"AVA Govern controls covering {report.covered_controls} of {report.total_controls} "
                f"controls in the {report.framework_name} framework ({report.coverage_percentage}% coverage). "
                f"Evidence validity period: {report.validity_days} days. "
                f"STORAGE: {STORAGE_NOT_PERSISTED_NOTE}"
            )

        return EvidenceExport(
            framework=framework,
            framework_name=report.framework_name,
            export_format=export_format,
            generated_by=generated_by,
            reporting_period_start=datetime.utcnow() - timedelta(days=30),
            reporting_period_end=datetime.utcnow(),
            report=report,
            evidence_summary=evidence_summary,
            attestation_statement=attestation,
        )
