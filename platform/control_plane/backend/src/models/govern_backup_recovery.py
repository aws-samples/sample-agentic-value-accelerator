"""AWS Backup recovery evidence — HKMA ART R.4.3 response and recovery arrangements.

Prior work established that AVA has no containment primitive beyond the kill switch: no
quarantine, no decommission, and no restore evidence of any kind. This module reads the
one recovery system in the account that publishes an API, AWS Backup, and reports what it
actually establishes.

── THE THREE EVIDENCE LEVELS, WHICH ARE NOT THE SAME CLAIM ──────────────────────────────

Conflating these is the failure mode this module exists to prevent, and it is the same
"a capability exists" vs "it is attached and enforcing" confusion that eight probes were
fixed for on this codebase. Stated as three separately-settling limbs:

  1. CONFIGURATION — a backup PLAN exists, with selections naming what it should cover.
     This is intent. A plan that has never run, or whose selection matches nothing, is
     still a plan. `BackupConfigurationLimb`.

  2. EVIDENCE OF A BACKUP — a RECOVERY POINT exists in a vault. This is proof that
     something was actually copied, with a timestamp. It is strictly stronger than (1)
     and strictly weaker than (3). `RecoveryPointLimb`.

  3. EVIDENCE OF A TESTED RESTORE — a restore JOB completed, or a restore TESTING plan
     ran against real selections. This is the only level that establishes the data can
     be brought back. A recovery point is an untested artifact until something restores
     it. `RestoreTestLimb`.

Nothing in AWS Backup reports an RTO or an RPO, and this module does not compute one.

── AND THE QUESTION THAT DECIDES WHETHER ANY OF IT IS AI EVIDENCE ───────────────────────

`AiRecoveryCoverageLimb`. A backup plan protecting unrelated infrastructure is not AI
recovery evidence, however well-configured it is. The cross-reference is therefore the
load-bearing limb, and on this account it answers in the strongest available form: AWS
Backup's own `GetSupportedResourceTypes` is read live, and Bedrock, AgentCore and
SageMaker are absent from it. So the coverage gap is STRUCTURAL rather than incidental —
the service cannot protect the governed fleet, which is a different and more useful
finding than "it happens not to today". That distinction is what `ai_types_supported`
and `structurally_impossible` carry.

── REGION SCOPE ─────────────────────────────────────────────────────────────────────────

AWS Backup is regional, and the read fans out over the governed-region set (tier 2 in
core/region_config.py: the customer's AI estate, read-only, therefore legitimately
multi-region). It does NOT sweep every AWS region. That is deliberate and it is a real
limitation worth stating on the wire, because a plan in an ungoverned region is invisible
here by construction — measured live on 2026-10-23, this account has a plan in us-west-2
that a governed set of [us-east-1] does not and should not see. `regions_measured` /
`regions_total` publish the scope so a reader can tell a complete read from a partial one.
"""

from __future__ import annotations

from typing import Dict, List, Optional

from pydantic import BaseModel, Field


class BackupConfigurationLimb(BaseModel):
    """Level 1 — CONFIGURATION. Plans and selections exist. This is intent, not evidence."""

    measured: bool = Field(
        ...,
        description=(
            "True when at least one governed region answered ListBackupPlans. A region "
            "answering with zero plans IS a measurement; zero plans is a legitimate "
            "measured result and a finding in its own right."
        ),
    )
    plans_total: Optional[int] = Field(
        None,
        description=(
            "Backup plans across the governed regions. None when no region was readable, "
            "never 0 — a denied Backup API is not an unprotected account."
        ),
    )
    selections_total: Optional[int] = Field(
        None, description="Selections across all plans — what the plans claim to cover."
    )
    plans_without_selection: Optional[int] = Field(
        None,
        description=(
            "Plans with zero selections. A plan with no selection covers NOTHING however "
            "healthy its schedule looks, so this is a configuration finding, not a detail."
        ),
    )
    selection_resource_patterns: List[str] = Field(
        default_factory=list,
        description=(
            "Distinct resource-ARN patterns the selections name, account id masked, e.g. "
            "'arn:aws:ec2:*:*:instance/*'. Published because a wildcard over one service "
            "is the clearest possible statement of what a plan does and does not reach."
        ),
    )
    selection_services: List[str] = Field(
        default_factory=list,
        description=(
            "Distinct AWS service namespaces appearing in the selection patterns (the "
            "third ARN segment), e.g. ['ec2']. The honest summary of plan reach."
        ),
    )
    tag_based_selections: Optional[int] = Field(
        None,
        description=(
            "Selections that match on TAGS rather than ARNs. Counted because a tag-based "
            "selection's reach cannot be determined from the selection alone — it depends "
            "on what is tagged — so it is the one arm where this limb cannot tell you what "
            "is covered."
        ),
    )
    regions_measured: Optional[int] = Field(
        None, description="Governed regions that answered. None when none did."
    )
    regions_total: int = Field(0, description="Governed regions attempted.")
    note: Optional[str] = None


class RecoveryPointLimb(BaseModel):
    """Level 2 — EVIDENCE OF A BACKUP. Recovery points exist, so something was really copied."""

    measured: bool = Field(..., description="True when at least one region answered the vault reads.")
    vaults_total: Optional[int] = Field(None, description="Backup vaults. None when unread.")
    recovery_points_total: Optional[int] = Field(
        None,
        description=(
            "Recovery points, summed from each vault's own NumberOfRecoveryPoints. This "
            "is the count that distinguishes a plan that runs from a plan that does not."
        ),
    )
    protected_resources_total: Optional[int] = Field(
        None,
        description=(
            "Resources AWS Backup reports it has actually backed up at least once "
            "(ListProtectedResources). A resource appears here only after a real backup, "
            "so this is evidence and not configuration."
        ),
    )
    protected_resource_type_counts: Dict[str, int] = Field(
        default_factory=dict,
        description=(
            "ResourceType → count over the protected resources, e.g. {'EC2': 2}. Types "
            "only; no resource ARN is published."
        ),
    )
    vaults_locked: Optional[int] = Field(
        None,
        description=(
            "Vaults with AWS Backup Vault Lock engaged, read from DescribeBackupVault's "
            "`Locked` member. Lock is what makes a recovery point immutable and therefore "
            "defensible as forensic evidence; an unlocked vault's contents are deletable "
            "by anyone with the permission."
        ),
    )
    vaults_unlocked: Optional[int] = Field(
        None, description="Vaults with no lock. A measured finding, not a missing value."
    )
    vault_lock_failures: int = Field(
        0,
        description=(
            "Vaults whose DescribeBackupVault call failed. Counted rather than collapsed "
            "into 'not locked' — a denied describe must never be reported as an absent "
            "protection."
        ),
    )
    newest_backup_age_hours: Optional[float] = Field(
        None,
        description=(
            "Hours since the most recent LastBackupTime across protected resources. None "
            "when nothing is protected or nothing was readable. Freshness, because a "
            "recovery point from last year is evidence of a backup and not of a working one."
        ),
    )
    truncated: bool = Field(
        False, description="True when a cap or the deadline bit, making every count a floor."
    )
    note: Optional[str] = None


class RestoreTestLimb(BaseModel):
    """Level 3 — EVIDENCE OF A TESTED RESTORE. The only level that shows data comes back.

    Read because the gap between levels 2 and 3 is exactly where a recovery attestation
    gets over-claimed. A recovery point is an untested artifact; `restore_jobs_completed`
    is the only field in this entire module that speaks to whether a restore actually works.

    Note the trap this limb is built to catch, measured live on this account: a restore
    TESTING plan can exist, carry a cron schedule, and report a `LastExecutionTime` of
    today while having ZERO selections — so it tested nothing. `testing_plans_without_selection`
    exists so a scheduled-and-recently-run testing plan cannot be read as a passing test.
    """

    measured: bool = Field(..., description="True when at least one region answered a restore read.")
    restore_jobs_total: Optional[int] = Field(
        None,
        description=(
            "Restore jobs AWS Backup still retains. None when unread. 0 is a legitimate "
            "measured result and means no restore has been performed in the retention "
            "window — which is the absence of tested-restore evidence."
        ),
    )
    restore_jobs_completed: Optional[int] = Field(
        None,
        description=(
            "Restore jobs in a COMPLETED state. The single strongest recovery signal "
            "available from this API. 0 means no restore is known to have succeeded."
        ),
    )
    restore_testing_plans_total: Optional[int] = Field(
        None, description="Restore testing plans configured (ListRestoreTestingPlans)."
    )
    restore_testing_selections_total: Optional[int] = Field(
        None, description="Selections across those testing plans — what they actually test."
    )
    testing_plans_without_selection: Optional[int] = Field(
        None,
        description=(
            "Testing plans with zero selections, i.e. scheduled tests that exercise "
            "nothing. See this class's docstring — this is a measured state on the "
            "reference account and it is why a testing plan's existence is not evidence."
        ),
    )
    testing_selection_failures: int = Field(
        0, description="Testing plans whose selection walk failed. Counted, not zeroed."
    )
    truncated: bool = False
    note: Optional[str] = None


class AiRecoveryCoverageLimb(BaseModel):
    """Does any of the above cover anything AVA governs? The limb that decides relevance.

    Two independent checks, because they answer different questions and the second is
    much stronger:

      INCIDENTAL  do the protected-resource ARNs intersect the governed fleet? Compares
                  each fleet agent's underlying AWS id against the protected ARNs, and
                  looks for AI service namespaces (bedrock, bedrock-agentcore, sagemaker)
                  anywhere in them. `fleet_agents_protected`.

      STRUCTURAL  can AWS Backup protect these resource types AT ALL? Read live from
                  `GetSupportedResourceTypes`. `ai_types_supported` /
                  `structurally_impossible`.

    A zero on the first is a gap. A zero on the second means the gap cannot be closed with
    this service, which is a procurement and architecture finding rather than a
    configuration one — and it is the answer on this account.
    """

    measured: bool = Field(
        ...,
        description=(
            "True when BOTH sides were readable: the protected-resource/supported-type "
            "read AND the fleet. Either missing leaves coverage unmeasurable rather than "
            "zero, because an unreadable fleet cannot prove an absence of overlap."
        ),
    )
    fleet_total: Optional[int] = Field(None, description="Governed agents. None when the fleet was unread.")
    fleet_agents_protected: Optional[int] = Field(
        None,
        description=(
            "Governed agents whose underlying AWS resource appears among the protected "
            "resources. 0 against a readable fleet and readable protected resources is a "
            "measured finding: the backup estate and the AI estate do not intersect."
        ),
    )
    protected_resources_total: Optional[int] = Field(
        None, description="Protected resources compared against, i.e. the size of the other side."
    )
    ai_protected_resources: Optional[int] = Field(
        None,
        description=(
            "Protected resources whose ARN names an AI service namespace, regardless of "
            "whether AVA governs that specific resource. A second, looser check so a "
            "fleet-id mismatch cannot hide real AI coverage."
        ),
    )
    supported_resource_types_total: Optional[int] = Field(
        None, description="Resource types AWS Backup supports (GetSupportedResourceTypes)."
    )
    ai_types_supported: Optional[int] = Field(
        None,
        description=(
            "How many of the AI resource types AVA governs are in the supported list. "
            "None when the supported-type read failed."
        ),
    )
    ai_service_namespaces_checked: List[str] = Field(
        default_factory=list,
        description="The AI namespaces this limb looked for, published so the check is auditable.",
    )
    structurally_impossible: Optional[bool] = Field(
        None,
        description=(
            "True when AWS Backup supports NONE of the AI resource types AVA governs, so "
            "no amount of configuration could make it cover the fleet. None when the "
            "supported-type read failed — the strong claim is never asserted from a "
            "failed read."
        ),
    )
    note: Optional[str] = None


class BackupRecoveryEvidenceResponse(BaseModel):
    """AWS Backup recovery evidence for the governed AI estate — HKMA ART R.4.3.

    `live` is an honest FLOOR: True when at least one limb settled, with
    `limbs_measured` / `limbs_total` published beside it for the reason
    `AgentCorePostureResponse` documents. A consumer must render the counts next to any
    badge derived from `live`.

    `establishes` / `does_not_establish` follow the pattern `continuity_evidence` in
    govern_models_service.py settled on: paired explicit sentences, with the negative list
    partly unconditional, because the gap between "a backup exists" and "recovery is
    assured" is precisely where an attestable label gets over-claimed.
    """

    configuration: BackupConfigurationLimb
    recovery_points: RecoveryPointLimb
    restore_tests: RestoreTestLimb
    ai_coverage: AiRecoveryCoverageLimb

    limbs_measured: int = Field(0, description="Limbs that settled")
    limbs_total: int = Field(0, description="Limbs attempted")

    establishes: List[str] = Field(default_factory=list)
    does_not_establish: List[str] = Field(default_factory=list)

    live: bool = Field(..., description="Floor: at least one limb settled. NOT completeness.")
    source: str
    note: Optional[str] = None
