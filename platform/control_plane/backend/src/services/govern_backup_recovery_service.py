"""AWS Backup recovery evidence for the governed AI estate — HKMA ART R.4.3.

See models/govern_backup_recovery.py for the three evidence levels, the AI-coverage
question and the region-scope caveat. This module is the measurement.

── OPERATION AND MEMBER NAMES, VERIFIED ─────────────────────────────────────────────────

Checked against the INSTALLED botocore (1.43.108) by enumerating the `backup` service
model (api 2018-11-15) rather than by recall, then cross-checked against live responses on
2026-10-23. Every call below is a list/describe/get — this module performs NO writes, and
specifically never touches a plan, selection, vault or lock configuration.

  ListBackupPlans    -> BackupPlansList[].{BackupPlanId, BackupPlanArn, BackupPlanName,
                                           VersionId, CreationDate, LastExecutionDate,
                                           AdvancedBackupSettings}
  ListBackupSelections -> BackupSelectionsList[].{SelectionId, SelectionName,
                                                  BackupPlanId, CreationDate, IamRoleArn}
  GetBackupSelection -> BackupSelection.{SelectionName, IamRoleArn, Resources,
                                         ListOfTags, NotResources, Conditions}
  ListBackupVaults   -> BackupVaultList[].{BackupVaultName, BackupVaultArn, VaultType,
                                           CreationDate, EncryptionKeyArn,
                                           NumberOfRecoveryPoints, Locked}
  ListProtectedResources -> Results[].{ResourceArn, ResourceType, LastBackupTime,
                                       LastBackupVaultArn, LastRecoveryPointArn}
  ListRecoveryPointsByBackupVault -> RecoveryPoints[].{...}
  ListRestoreJobs    -> RestoreJobs[].{Status, ...}
  ListRestoreTestingPlans -> RestoreTestingPlans[].{RestoreTestingPlanName,
                                                    RestoreTestingPlanArn,
                                                    ScheduleExpression, LastExecutionTime}
  ListRestoreTestingSelections -> RestoreTestingSelections[]
  GetSupportedResourceTypes -> ResourceTypes[]

One naming trap worth recording: `ListBackupVaults` already returns `Locked` and
`NumberOfRecoveryPoints` per vault, so the lock posture and the recovery-point count come
from the LIST and need no per-vault `DescribeBackupVault` fan-out at all. The N+1 the
cap-and-deadline rule would have bounded is therefore removed rather than bounded — the
only remaining fan-out is the per-plan selection walk, which is capped and deadlined.
"""

from __future__ import annotations

import logging
import re
import time
from datetime import datetime, timezone
from typing import Dict, List, Optional, Set, Tuple

import boto3
from botocore.config import Config as BotoConfig
from botocore.exceptions import BotoCoreError, ClientError

from core.multiregion import run_over_regions
from core.region_config import get_governed_regions
from core.security_utils import mask_account_id, mask_arn_in_text
from core.ttl_cache import get_or_load
from core import aws_clients
from models.govern_backup_recovery import (
    AiRecoveryCoverageLimb,
    BackupConfigurationLimb,
    BackupRecoveryEvidenceResponse,
    RecoveryPointLimb,
    RestoreTestLimb,
)

logger = logging.getLogger(__name__)

_TTL = 900  # 15 min. Backup configuration and recovery points both move slowly.

# Timeouts ONLY.
#
# Do NOT add `retries={"max_attempts": 1}`. `max_attempts` counts RETRIES, not attempts, so
# 1 means "try once and give up" — measured on this backend 2026-10-23, that turned a
# working read into a ThrottlingException degrade. Timeouts bound each call; the deadlines
# below bound each walk.
_BOTO_CFG = BotoConfig(connect_timeout=5, read_timeout=20)

_PLAN_CAP = 200
_VAULT_CAP = 200
_PROTECTED_CAP = 1000
_RESTORE_JOB_CAP = 500
_TESTING_PLAN_CAP = 100
_SELECTION_BUDGET_S = 10.0
_REGION_BUDGET_S = 25.0

#: AWS service namespaces that carry what AVA governs. Used two ways: to look for an AI
#: resource in a protected-resource ARN, and to decide whether AWS Backup supports the
#: types at all. Published on the wire as `ai_service_namespaces_checked` so the check is
#: auditable rather than a hidden constant.
_AI_NAMESPACES = ("bedrock", "bedrock-agentcore", "sagemaker")

#: AWS Backup's own resource-type spellings for those namespaces, as they would appear in
#: GetSupportedResourceTypes. Measured 2026-10-23: the live list is 19 types and contains
#: NONE of these, which is what makes the coverage gap structural. Kept as a tuple rather
#: than inlined so a future AWS launch shows up as a changed measurement, not a code edit.
_AI_BACKUP_TYPES = ("Bedrock", "BedrockAgentCore", "SageMaker")

_ARN_SERVICE = re.compile(r"^arn:[^:]*:([^:]+):")

#: Splits an ARN into its first six colon-delimited fields plus the resource tail, so the
#: tail can be generalised without disturbing the partition/service/region/account fields.
_ARN_PARTS = re.compile(r"^(arn:[^:]*:[^:]*:[^:]*:[^:]*:)(.*)$")

#: A concrete AWS resource id inside a selection's resource tail. Generalised to `*` by
#: `_generalize_selection_pattern` - see that function for why.
_CONCRETE_ID = re.compile(
    r"(i-[0-9a-f]{8,}|vol-[0-9a-f]{8,}|ami-[0-9a-f]{8,}|snap-[0-9a-f]{8,}"
    r"|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})",
    re.IGNORECASE,
)


def _generalize_selection_pattern(arn: str) -> str:
    """Publish a selection's REACH without publishing the resources it names.

    A selection's `Resources` entry answers one question worth publishing - which service
    and resource type does this plan reach, and is it a wildcard or a named list - and the
    reference account answers it with `arn:aws:ec2:*:*:instance/*`, which carries no
    identifier at all.

    But a selection MAY name concrete resources, and then the raw pattern would put live
    instance / volume / snapshot ids on the wire. Those add nothing to the reach statement
    and are a reconnaissance detail, so the resource tail's concrete ids are generalised to
    `*` while the type prefix is kept: `.../instance/i-0abc123def456789a` publishes as
    `.../instance/*`. The account id is masked separately by `mask_account_id`, which does
    not touch a resource id - the two maskers cover different fields and both are needed.
    """
    masked = mask_account_id(arn) or arn
    match = _ARN_PARTS.match(masked)
    if not match:
        return _CONCRETE_ID.sub("*", masked)
    prefix, tail = match.group(1), match.group(2)
    return prefix + _CONCRETE_ID.sub("*", tail)


def _with_cache_note(result, cached_at: float):
    """Stamp an honest 'cached as of' age onto a live response's note.

    ttl_cache hands back the object it still holds, so mutating result.note would append a
    stamp per hit and grow the cached note without bound. model_copy swaps only this
    top-level scalar, leaving the cache entry intact.
    """
    if not getattr(result, "live", False):
        return result
    age = time.time() - cached_at
    if age < 2:
        return result
    stamp = f"Cached {int(age)}s ago"
    note = f"{result.note} · {stamp}" if result.note else stamp
    return result.model_copy(update={"note": note})


def _safe_err(e: BaseException) -> str:
    """Mask an AWS error before it reaches a note or a log line.

    Both maskers, not just the ARN one: `mask_arn` keeps only the segment after the final
    colon, which on a backup-plan or vault ARN discards the resource and can leave the
    account id behind, so `mask_account_id` is the one that actually matters here.
    """
    return mask_account_id(mask_arn_in_text(str(e))) or "unavailable"


def _arn_service(arn: str) -> Optional[str]:
    """The service namespace from an ARN's third segment, or None if it is not an ARN."""
    match = _ARN_SERVICE.match(arn or "")
    return match.group(1) if match else None


class GovernBackupRecoveryService:
    """Reads AWS Backup and reports what it establishes about AI recovery. Read-only."""

    def __init__(self, region: Optional[str] = None):
        # The default is the governed region, not the literal "us-east-1". AWS Backup is a
        # tier-2 (governed fleet) read, so a caller constructing this with no argument
        # would otherwise silently measure whatever happened to live in us-east-1
        # regardless of GOVERN_AWS_REGION — a wrong-estate answer with no error to notice,
        # which is the failure mode core/region_config.py exists to prevent.
        self.region = region or (get_governed_regions() or ["us-east-1"])[0]

    def _backup(self, region: str):
        """Per-region client. Overridable by name in tests (svc._backup = lambda r: stub)."""
        return aws_clients.client("backup", region, config=_BOTO_CFG)

    # -- per-region raw read ---------------------------------------------------------

    def _read_region(self, region: str) -> Optional[dict]:
        """Every Backup read for one region. None when the region is wholly unreadable.

        Each sub-read settles on its own: a denial on restore jobs must not zero the
        recovery points. A sub-read that failed stores None, which the aggregators below
        keep distinct from an empty list.
        """
        client = self._backup(region)
        deadline = time.monotonic() + _REGION_BUDGET_S
        out: dict = {
            "region": region,
            "plans": None,
            "selections": None,
            "selection_failures": 0,
            "selection_truncated": False,
            "vaults": None,
            "protected": None,
            "protected_truncated": False,
            "restore_jobs": None,
            "restore_jobs_truncated": False,
            "testing_plans": None,
            "testing_selections": None,
            "testing_selection_failures": 0,
            "supported_types": None,
            "plan_truncated": False,
        }
        answered = False

        # --- level 1: plans + selections (CONFIGURATION) ---
        try:
            plans: List[dict] = []
            paginator = client.get_paginator("list_backup_plans")
            page_iter = paginator.paginate(PaginationConfig={"MaxItems": _PLAN_CAP})
            for page in page_iter:
                plans.extend(page.get("BackupPlansList", []) or [])
            # botocore's own statement that it stopped for MaxItems rather than because the
            # service ran out of pages. Preferred over len() >= cap, which cannot tell an
            # account holding exactly _PLAN_CAP plans from one holding more.
            out["plan_truncated"] = page_iter.resume_token is not None
            out["plans"] = plans
            answered = True
        except (ClientError, BotoCoreError) as e:
            logger.info("backup:ListBackupPlans failed in %s: %s", region, _safe_err(e))

        if out["plans"]:
            selections: List[dict] = []
            failures = 0
            sel_deadline = min(time.monotonic() + _SELECTION_BUDGET_S, deadline)
            truncated = False
            for plan in out["plans"]:
                plan_id = plan.get("BackupPlanId")
                if not plan_id:
                    continue
                if time.monotonic() >= sel_deadline:
                    truncated = True
                    break
                try:
                    sel_pages = client.get_paginator("list_backup_selections").paginate(
                        BackupPlanId=plan_id
                    )
                    summaries: List[dict] = []
                    for sp in sel_pages:
                        summaries.extend(sp.get("BackupSelectionsList", []) or [])
                    for summary in summaries:
                        selection_id = summary.get("SelectionId")
                        record = {"plan_id": plan_id, "resources": None, "tags": None}
                        if selection_id:
                            try:
                                detail = client.get_backup_selection(
                                    BackupPlanId=plan_id, SelectionId=selection_id
                                ).get("BackupSelection", {}) or {}
                                record["resources"] = detail.get("Resources") or []
                                record["tags"] = detail.get("ListOfTags") or []
                            except (ClientError, BotoCoreError) as e:
                                # Counted, never collapsed into "covers nothing": a denied
                                # GetBackupSelection must not be reported as an empty
                                # selection, which would understate coverage.
                                failures += 1
                                logger.info(
                                    "backup:GetBackupSelection failed in %s: %s",
                                    region,
                                    _safe_err(e),
                                )
                        selections.append(record)
                except (ClientError, BotoCoreError) as e:
                    failures += 1
                    logger.info(
                        "backup:ListBackupSelections failed in %s: %s", region, _safe_err(e)
                    )
            out["selections"] = selections
            out["selection_failures"] = failures
            out["selection_truncated"] = truncated
        elif out["plans"] is not None:
            out["selections"] = []

        # --- level 2: vaults + protected resources (EVIDENCE OF A BACKUP) ---
        try:
            vaults: List[dict] = []
            v_pages = client.get_paginator("list_backup_vaults").paginate(
                PaginationConfig={"MaxItems": _VAULT_CAP}
            )
            for page in v_pages:
                vaults.extend(page.get("BackupVaultList", []) or [])
            out["vaults"] = vaults
            answered = True
        except (ClientError, BotoCoreError) as e:
            logger.info("backup:ListBackupVaults failed in %s: %s", region, _safe_err(e))

        try:
            protected: List[dict] = []
            p_pages = client.get_paginator("list_protected_resources").paginate(
                PaginationConfig={"MaxItems": _PROTECTED_CAP}
            )
            for page in p_pages:
                protected.extend(page.get("Results", []) or [])
            out["protected"] = protected
            out["protected_truncated"] = p_pages.resume_token is not None
            answered = True
        except (ClientError, BotoCoreError) as e:
            logger.info("backup:ListProtectedResources failed in %s: %s", region, _safe_err(e))

        # --- level 3: restore jobs + restore testing (EVIDENCE OF A TESTED RESTORE) ---
        try:
            jobs: List[dict] = []
            j_pages = client.get_paginator("list_restore_jobs").paginate(
                PaginationConfig={"MaxItems": _RESTORE_JOB_CAP}
            )
            for page in j_pages:
                jobs.extend(page.get("RestoreJobs", []) or [])
            out["restore_jobs"] = jobs
            out["restore_jobs_truncated"] = j_pages.resume_token is not None
            answered = True
        except (ClientError, BotoCoreError) as e:
            logger.info("backup:ListRestoreJobs failed in %s: %s", region, _safe_err(e))

        try:
            tplans: List[dict] = []
            t_pages = client.get_paginator("list_restore_testing_plans").paginate(
                PaginationConfig={"MaxItems": _TESTING_PLAN_CAP}
            )
            for page in t_pages:
                tplans.extend(page.get("RestoreTestingPlans", []) or [])
            out["testing_plans"] = tplans
            answered = True
        except (ClientError, BotoCoreError) as e:
            logger.info(
                "backup:ListRestoreTestingPlans failed in %s: %s", region, _safe_err(e)
            )

        if out["testing_plans"]:
            t_selections = 0
            t_failures = 0
            per_plan: List[int] = []
            for tplan in out["testing_plans"]:
                name = tplan.get("RestoreTestingPlanName")
                if not name:
                    continue
                if time.monotonic() >= deadline:
                    break
                try:
                    count = 0
                    ts_pages = client.get_paginator(
                        "list_restore_testing_selections"
                    ).paginate(RestoreTestingPlanName=name)
                    for page in ts_pages:
                        count += len(page.get("RestoreTestingSelections", []) or [])
                    t_selections += count
                    per_plan.append(count)
                except (ClientError, BotoCoreError) as e:
                    t_failures += 1
                    logger.info(
                        "backup:ListRestoreTestingSelections failed in %s: %s",
                        region,
                        _safe_err(e),
                    )
            out["testing_selections"] = {"total": t_selections, "per_plan": per_plan}
            out["testing_selection_failures"] = t_failures
        elif out["testing_plans"] is not None:
            out["testing_selections"] = {"total": 0, "per_plan": []}

        # --- the structural question: what can AWS Backup protect at all? ---
        try:
            out["supported_types"] = (
                client.get_supported_resource_types().get("ResourceTypes", []) or []
            )
            answered = True
        except (ClientError, BotoCoreError) as e:
            logger.info(
                "backup:GetSupportedResourceTypes failed in %s: %s", region, _safe_err(e)
            )

        return out if answered else None

    # -- aggregation -----------------------------------------------------------------

    def _configuration(self, reads: List[dict], regions_total: int) -> BackupConfigurationLimb:
        """Level 1 — plans and selections exist. Intent, not evidence."""
        contributing = [r for r in reads if r.get("plans") is not None]
        if not contributing:
            return BackupConfigurationLimb(
                measured=False,
                regions_total=regions_total,
                note=(
                    "backup:ListBackupPlans could not be read in any governed region, so "
                    "whether backup is configured is UNMEASURED — not unconfigured."
                ),
            )

        plans_total = sum(len(r["plans"]) for r in contributing)
        selections = [s for r in contributing for s in (r.get("selections") or [])]
        plan_ids_with_selection = {s["plan_id"] for s in selections}
        plans_without = sum(
            1
            for r in contributing
            for p in r["plans"]
            if p.get("BackupPlanId") not in plan_ids_with_selection
        )

        patterns: Set[str] = set()
        services: Set[str] = set()
        tag_based = 0
        for selection in selections:
            resources = selection.get("resources")
            tags = selection.get("tags")
            if tags:
                tag_based += 1
            for arn in resources or []:
                patterns.add(_generalize_selection_pattern(arn))
                service = _arn_service(arn)
                if service:
                    services.add(service)

        failures = sum(r.get("selection_failures", 0) for r in contributing)
        truncated = any(
            r.get("plan_truncated") or r.get("selection_truncated") for r in contributing
        )

        notes: List[str] = []
        if plans_total == 0:
            notes.append(
                "Zero backup plans in the governed region(s) — a measured zero, and the "
                "absence of any configured recovery arrangement for the AI estate."
            )
        if plans_without:
            notes.append(
                f"{plans_without} plan(s) have no selection and therefore cover NOTHING, "
                "however healthy their schedule looks."
            )
        if tag_based:
            notes.append(
                f"{tag_based} selection(s) match on TAGS rather than ARNs; what they cover "
                "depends on what is tagged and cannot be determined from the selection alone."
            )
        if failures:
            notes.append(
                f"{failures} selection read(s) failed and contribute no coverage, so the "
                "patterns above are a floor."
            )
        if truncated:
            notes.append(
                f"A plan or selection walk stopped at a cap ({_PLAN_CAP} plans) or at the "
                f"{_SELECTION_BUDGET_S:.0f}s deadline, so every count is a floor."
            )
        if len(contributing) < regions_total:
            notes.append(
                f"{regions_total - len(contributing)} of {regions_total} governed region(s) "
                "could not be read; counts cover the rest."
            )

        return BackupConfigurationLimb(
            measured=True,
            plans_total=plans_total,
            selections_total=len(selections),
            plans_without_selection=plans_without,
            selection_resource_patterns=sorted(patterns),
            selection_services=sorted(services),
            tag_based_selections=tag_based,
            regions_measured=len(contributing),
            regions_total=regions_total,
            note=" · ".join(notes) if notes else None,
        )

    def _recovery_points(self, reads: List[dict]) -> RecoveryPointLimb:
        """Level 2 — recovery points exist, so something was really copied."""
        vault_reads = [r for r in reads if r.get("vaults") is not None]
        protected_reads = [r for r in reads if r.get("protected") is not None]
        if not vault_reads and not protected_reads:
            return RecoveryPointLimb(
                measured=False,
                note=(
                    "Neither backup:ListBackupVaults nor backup:ListProtectedResources "
                    "could be read, so whether anything has actually been backed up is "
                    "UNMEASURED — not zero."
                ),
            )

        vaults = [v for r in vault_reads for v in r["vaults"]]
        vaults_total = len(vaults) if vault_reads else None
        recovery_points = (
            sum(int(v.get("NumberOfRecoveryPoints") or 0) for v in vaults) if vault_reads else None
        )
        locked = sum(1 for v in vaults if v.get("Locked") is True) if vault_reads else None
        unlocked = sum(1 for v in vaults if v.get("Locked") is False) if vault_reads else None
        # A vault whose `Locked` member is absent entirely is neither locked nor unlocked:
        # it is unmeasured, and counting it as unlocked would assert a missing protection.
        lock_unknown = (
            sum(1 for v in vaults if v.get("Locked") is None) if vault_reads else 0
        )

        protected = [p for r in protected_reads for p in r["protected"]]
        protected_total = len(protected) if protected_reads else None
        type_counts: Dict[str, int] = {}
        newest: Optional[datetime] = None
        for resource in protected:
            rtype = resource.get("ResourceType") or "unknown"
            type_counts[rtype] = type_counts.get(rtype, 0) + 1
            last = resource.get("LastBackupTime")
            if isinstance(last, datetime):
                if last.tzinfo is None:
                    last = last.replace(tzinfo=timezone.utc)
                if newest is None or last > newest:
                    newest = last

        age_hours = None
        if newest is not None:
            age_hours = round(
                (datetime.now(timezone.utc) - newest).total_seconds() / 3600.0, 2
            )

        truncated = any(r.get("protected_truncated") for r in protected_reads)

        notes: List[str] = []
        if recovery_points == 0:
            notes.append(
                "Zero recovery points across every readable vault — a measured zero. Plans "
                "may exist, but nothing has been backed up."
            )
        if protected_total == 0:
            notes.append(
                "Zero protected resources: AWS Backup reports nothing it has ever backed up "
                "in the governed region(s)."
            )
        if unlocked:
            notes.append(
                f"{unlocked} of {vaults_total} vault(s) have no Vault Lock, so their recovery "
                "points are deletable and are not defensible as immutable evidence."
            )
        if lock_unknown:
            notes.append(
                f"{lock_unknown} vault(s) did not report a lock state and are counted as "
                "neither locked nor unlocked."
            )
        if truncated:
            notes.append(
                f"The protected-resource walk stopped at the {_PROTECTED_CAP} cap, so the "
                "counts are a floor."
            )

        return RecoveryPointLimb(
            measured=True,
            vaults_total=vaults_total,
            recovery_points_total=recovery_points,
            protected_resources_total=protected_total,
            protected_resource_type_counts=type_counts,
            vaults_locked=locked,
            vaults_unlocked=unlocked,
            vault_lock_failures=lock_unknown,
            newest_backup_age_hours=age_hours,
            truncated=truncated,
            note=" · ".join(notes) if notes else None,
        )

    def _restore_tests(self, reads: List[dict]) -> RestoreTestLimb:
        """Level 3 — the only level that establishes data actually comes back."""
        job_reads = [r for r in reads if r.get("restore_jobs") is not None]
        plan_reads = [r for r in reads if r.get("testing_plans") is not None]
        if not job_reads and not plan_reads:
            return RestoreTestLimb(
                measured=False,
                note=(
                    "Neither backup:ListRestoreJobs nor backup:ListRestoreTestingPlans "
                    "could be read, so whether a restore has ever been tested is "
                    "UNMEASURED — not untested."
                ),
            )

        jobs = [j for r in job_reads for j in r["restore_jobs"]]
        jobs_total = len(jobs) if job_reads else None
        completed = (
            sum(1 for j in jobs if (j.get("Status") or "").upper() == "COMPLETED")
            if job_reads
            else None
        )

        tplans = [p for r in plan_reads for p in r["testing_plans"]]
        tplans_total = len(tplans) if plan_reads else None
        t_selections = None
        without_selection = None
        if plan_reads:
            t_selections = 0
            without_selection = 0
            for read in plan_reads:
                bundle = read.get("testing_selections") or {}
                t_selections += int(bundle.get("total") or 0)
                without_selection += sum(1 for c in bundle.get("per_plan") or [] if c == 0)

        failures = sum(r.get("testing_selection_failures", 0) for r in plan_reads)
        truncated = any(r.get("restore_jobs_truncated") for r in job_reads)

        notes: List[str] = []
        if completed == 0:
            notes.append(
                "Zero COMPLETED restore jobs in the AWS Backup retention window — a measured "
                "zero. No restore is known to have succeeded, so nothing here establishes "
                "that a backup can actually be recovered."
            )
        if tplans_total and without_selection:
            notes.append(
                f"{without_selection} of {tplans_total} restore testing plan(s) have ZERO "
                "selections, so they test nothing. A scheduled testing plan with a recent "
                "LastExecutionTime is therefore not evidence of a passing test."
            )
        if tplans_total == 0:
            notes.append(
                "No restore testing plans are configured, so restores are not being "
                "exercised on a schedule."
            )
        if failures:
            notes.append(
                f"{failures} testing plan(s) failed their selection walk and contribute no "
                "selections, so the selection count is a floor."
            )
        if truncated:
            notes.append(
                f"The restore-job walk stopped at the {_RESTORE_JOB_CAP} cap, so the job "
                "counts are a floor."
            )

        return RestoreTestLimb(
            measured=True,
            restore_jobs_total=jobs_total,
            restore_jobs_completed=completed,
            restore_testing_plans_total=tplans_total,
            restore_testing_selections_total=t_selections,
            testing_plans_without_selection=without_selection,
            testing_selection_failures=failures,
            truncated=truncated,
            note=" · ".join(notes) if notes else None,
        )

    def _fleet_resource_ids(self) -> Tuple[Optional[int], Optional[Set[str]], Optional[str]]:
        """Return (fleet_total, underlying AWS resource ids, error_note).

        Calls `GovernFleetService._fetch_all_agents()`, which is private, deliberately: it
        is the ONLY whole-fleet producer in that service. The public `get_exceptions()` is
        a bounded, filtered attention QUEUE that happens to return all 38 agents on the
        reference estate, and a denominator built on that coincidence would go silently
        wrong the moment one agent stopped needing attention.

        Fleet agent dicts carry no ARN — only a synthesised `id` of the form
        `bedrock-<agentId>` / `agentcore-<runtimeId>` (see `_blank_agent`). The prefix is
        stripped so the remaining AWS-side id can be matched inside a protected-resource
        ARN, which is the only join these two datasets permit.
        """
        try:
            from services.govern_fleet_service import GovernFleetService

            agents, live, source_note, _prov = GovernFleetService(
                region=self.region
            )._fetch_all_agents()
            if not live:
                return None, None, (
                    "The governed fleet could not be read "
                    f"({mask_account_id(mask_arn_in_text(source_note or 'unavailable'))}), so AI "
                    "coverage is UNMEASURABLE — an unreadable fleet cannot prove an absence "
                    "of overlap."
                )
            ids: Set[str] = set()
            for agent in agents or []:
                agent_id = (agent.get("id") or "").strip()
                if not agent_id:
                    continue
                for prefix in ("bedrock-", "agentcore-"):
                    if agent_id.startswith(prefix):
                        agent_id = agent_id[len(prefix):]
                        break
                if agent_id:
                    ids.add(agent_id)
            return len(agents or []), ids, None
        except Exception as e:  # noqa: BLE001 - a fleet failure must degrade, never 500
            logger.info("Fleet read failed for the AI coverage cross-reference: %s", _safe_err(e))
            return None, None, (
                f"The governed fleet could not be read ({_safe_err(e)}), so AI coverage is "
                "UNMEASURABLE."
            )

    def _ai_coverage(self, reads: List[dict]) -> AiRecoveryCoverageLimb:
        """Does any of the backup estate cover anything AVA governs?"""
        protected_reads = [r for r in reads if r.get("protected") is not None]
        type_reads = [r for r in reads if r.get("supported_types") is not None]
        fleet_total, fleet_ids, fleet_err = self._fleet_resource_ids()

        supported: Optional[Set[str]] = None
        if type_reads:
            supported = {t for r in type_reads for t in r["supported_types"]}
        ai_types_supported = (
            sum(1 for t in _AI_BACKUP_TYPES if t in supported) if supported is not None else None
        )
        structurally_impossible = (
            (ai_types_supported == 0) if ai_types_supported is not None else None
        )

        if not protected_reads or fleet_ids is None:
            # Either side missing makes coverage UNMEASURABLE rather than zero. The
            # structural answer is kept when it was readable, because "AWS Backup cannot
            # protect these types" does not depend on the fleet at all.
            reasons: List[str] = []
            if fleet_err:
                reasons.append(fleet_err)
            if not protected_reads:
                reasons.append(
                    "backup:ListProtectedResources could not be read, so there is nothing "
                    "to cross-reference the fleet against."
                )
            if structurally_impossible:
                reasons.append(
                    f"Independently of the fleet, AWS Backup supports {len(supported or [])} "
                    f"resource type(s) and NONE of {', '.join(_AI_BACKUP_TYPES)} is among "
                    "them, so it could not protect the governed fleet under any configuration."
                )
            return AiRecoveryCoverageLimb(
                measured=False,
                fleet_total=fleet_total,
                supported_resource_types_total=len(supported) if supported is not None else None,
                ai_types_supported=ai_types_supported,
                ai_service_namespaces_checked=list(_AI_NAMESPACES),
                structurally_impossible=structurally_impossible,
                note=" · ".join(reasons) or "AI recovery coverage could not be measured.",
            )

        protected = [p for r in protected_reads for p in r["protected"]]
        ai_protected = 0
        matched_agents: Set[str] = set()
        for resource in protected:
            arn = resource.get("ResourceArn") or ""
            service = _arn_service(arn)
            if service in _AI_NAMESPACES:
                ai_protected += 1
            for agent_id in fleet_ids:
                # Substring rather than equality: the fleet holds a bare AWS id and the
                # protected resource holds a full ARN, so the id is the only shared token.
                if agent_id and agent_id in arn:
                    matched_agents.add(agent_id)

        notes: List[str] = []
        if not matched_agents:
            notes.append(
                f"0 of {fleet_total} governed agent(s) appear among the "
                f"{len(protected)} protected resource(s) — the backup estate and the AI "
                "estate do not intersect. A backup plan protecting unrelated "
                "infrastructure is not AI recovery evidence."
            )
        if structurally_impossible:
            notes.append(
                f"AWS Backup supports {len(supported or [])} resource type(s) and NONE of "
                f"{', '.join(_AI_BACKUP_TYPES)} is among them, so this gap is STRUCTURAL: no "
                "configuration of AWS Backup could protect Bedrock agents or AgentCore "
                "runtimes. Closing it needs a different mechanism, not a different plan."
            )
        elif ai_types_supported:
            notes.append(
                f"{ai_types_supported} AI resource type(s) ARE supported by AWS Backup, so "
                "the coverage gap is a configuration gap and not a structural one."
            )
        if ai_types_supported is None:
            notes.append(
                "backup:GetSupportedResourceTypes could not be read, so whether AWS Backup "
                "could cover the fleet at all is unmeasured; the structural claim is not "
                "asserted from a failed read."
            )

        return AiRecoveryCoverageLimb(
            measured=True,
            fleet_total=fleet_total,
            fleet_agents_protected=len(matched_agents),
            protected_resources_total=len(protected),
            ai_protected_resources=ai_protected,
            supported_resource_types_total=len(supported) if supported is not None else None,
            ai_types_supported=ai_types_supported,
            ai_service_namespaces_checked=list(_AI_NAMESPACES),
            structurally_impossible=structurally_impossible,
            note=" · ".join(notes) if notes else None,
        )

    # -- envelope --------------------------------------------------------------------

    def get_recovery_evidence(self) -> BackupRecoveryEvidenceResponse:
        """Cached wrapper around the recovery-evidence read (15 min TTL)."""
        regions = get_governed_regions() or [self.region]
        key = f"backup:recovery-evidence:{','.join(regions)}"
        result, cached_at = get_or_load(
            key, _TTL, self._fetch_recovery_evidence, should_cache=lambda r: r.live
        )
        return _with_cache_note(result, cached_at)

    def _fetch_recovery_evidence(self) -> BackupRecoveryEvidenceResponse:
        """Fan out over the governed regions, then settle the four limbs independently."""
        regions = get_governed_regions() or [self.region]
        results = run_over_regions(self._read_region, regions=regions)
        reads = [value for _region, value in results if value is not None]

        configuration = self._configuration(reads, len(regions))
        recovery_points = self._recovery_points(reads)
        restore_tests = self._restore_tests(reads)
        ai_coverage = self._ai_coverage(reads)

        limbs = (configuration, recovery_points, restore_tests, ai_coverage)
        measured = [limb for limb in limbs if limb.measured]
        unmeasured_labels = [
            label
            for label, limb in (
                ("backup configuration", configuration),
                ("recovery points", recovery_points),
                ("restore tests", restore_tests),
                ("AI coverage", ai_coverage),
            )
            if not limb.measured
        ]
        live = bool(measured)

        establishes, does_not = self._evidence(
            configuration, recovery_points, restore_tests, ai_coverage
        )

        notes: List[str] = []
        if not live:
            notes.append(
                "AWS Backup could not be read in any governed region "
                f"({', '.join(regions)}); nothing here is a measurement."
            )
        elif unmeasured_labels:
            notes.append(
                f"{len(unmeasured_labels)} of {len(limbs)} limbs could not be measured "
                f"({', '.join(unmeasured_labels)}) — the counts below cover the rest."
            )
        notes.append(
            f"Scope: the governed-region set ({', '.join(regions)}), not every AWS region. A "
            "backup plan in an ungoverned region is invisible here by construction."
        )
        for limb in limbs:
            if limb.note:
                notes.append(limb.note)

        return BackupRecoveryEvidenceResponse(
            configuration=configuration,
            recovery_points=recovery_points,
            restore_tests=restore_tests,
            ai_coverage=ai_coverage,
            limbs_measured=len(measured),
            limbs_total=len(limbs),
            establishes=establishes,
            does_not_establish=does_not,
            live=live,
            source=(
                "backup-list-backup-plans + backup-list-backup-vaults + "
                "backup-list-protected-resources + backup-list-restore-jobs + "
                "backup-get-supported-resource-types"
            ),
            note=" · ".join(notes) if notes else None,
        )

    @staticmethod
    def _evidence(
        configuration: BackupConfigurationLimb,
        recovery_points: RecoveryPointLimb,
        restore_tests: RestoreTestLimb,
        ai_coverage: AiRecoveryCoverageLimb,
    ) -> Tuple[List[str], List[str]]:
        """What the measurement supports, and what a reader must not read into it.

        Paired explicit sentences, following `continuity_evidence` in
        govern_models_service.py. The three evidence levels appear as three separate
        positive statements on purpose: a plan, a recovery point and a tested restore are
        three different claims, and a single "backup is configured" sentence would let the
        weakest of them stand in for the strongest.
        """
        establishes: List[str] = []
        if configuration.measured:
            establishes.append(
                f"CONFIGURATION: {configuration.plans_total} backup plan(s) with "
                f"{configuration.selections_total} selection(s) exist across "
                f"{configuration.regions_measured} of {configuration.regions_total} governed "
                f"region(s), reaching "
                f"{', '.join(configuration.selection_services) or 'no service'}. This is "
                "intent — a plan that has never run is still a plan."
            )
        if recovery_points.measured:
            establishes.append(
                f"EVIDENCE OF A BACKUP: {recovery_points.recovery_points_total} recovery "
                f"point(s) exist across {recovery_points.vaults_total} vault(s), and "
                f"{recovery_points.protected_resources_total} resource(s) have been backed up "
                "at least once"
                + (
                    f", most recently {recovery_points.newest_backup_age_hours}h ago"
                    if recovery_points.newest_backup_age_hours is not None
                    else ""
                )
                + ". Something was really copied."
            )
        if restore_tests.measured:
            establishes.append(
                f"TESTED RESTORE: {restore_tests.restore_jobs_completed} of "
                f"{restore_tests.restore_jobs_total} retained restore job(s) COMPLETED, and "
                f"{restore_tests.restore_testing_plans_total} restore testing plan(s) hold "
                f"{restore_tests.restore_testing_selections_total} selection(s). This is the "
                "only figure here that speaks to whether data actually comes back."
            )
        if ai_coverage.measured:
            establishes.append(
                f"AI COVERAGE: {ai_coverage.fleet_agents_protected} of "
                f"{ai_coverage.fleet_total} governed agent(s) appear among the "
                f"{ai_coverage.protected_resources_total} protected resource(s), and "
                f"{ai_coverage.ai_types_supported} of {len(_AI_BACKUP_TYPES)} AI resource "
                f"type(s) are supported by AWS Backup at all "
                f"(of {ai_coverage.supported_resource_types_total} supported types)."
            )

        does_not = [
            "NOT a tested recovery of the AI estate. A recovery point is an untested "
            "artifact; only a COMPLETED restore job shows data comes back, and a restore "
            "job against unrelated infrastructure says nothing about the AI estate.",
            "NOT an RTO or an RPO. No AWS Backup API publishes a recovery time or recovery "
            "point objective, and none is computed here.",
            "NOT a containment primitive. Backup is recovery, not response: nothing here "
            "quarantines an agent, decommissions one, or revokes its credentials. AVA still "
            "has no containment primitive beyond the kill switch.",
            "NOT continuity of the agent application. A backed-up EC2 instance does not "
            "restore an agent's prompts, tools, memory, gateway or model access.",
        ]
        if configuration.measured and configuration.plans_without_selection:
            does_not.append(
                f"NOT full plan coverage: {configuration.plans_without_selection} plan(s) have "
                "no selection and cover nothing at all."
            )
        if restore_tests.measured and not restore_tests.restore_jobs_completed:
            does_not.append(
                "NOT a proven restore. Zero COMPLETED restore jobs are retained, so no "
                "restore is known ever to have succeeded in this account."
            )
        if restore_tests.measured and restore_tests.testing_plans_without_selection:
            does_not.append(
                f"NOT a passing restore test: "
                f"{restore_tests.testing_plans_without_selection} restore testing plan(s) have "
                "zero selections, so a recent LastExecutionTime means a scheduled run that "
                "exercised nothing."
            )
        if recovery_points.measured and recovery_points.vaults_unlocked:
            does_not.append(
                f"NOT immutable evidence: {recovery_points.vaults_unlocked} vault(s) have no "
                "Vault Lock, so their recovery points can be deleted and do not survive as "
                "forensic evidence."
            )
        if ai_coverage.measured and ai_coverage.fleet_agents_protected == 0:
            does_not.append(
                "NOT AI recovery evidence. No governed agent is protected by any backup plan, "
                "so every figure above describes infrastructure AVA does not govern."
            )
        if ai_coverage.structurally_impossible:
            does_not.append(
                "NOT closable with AWS Backup. The service supports none of the AI resource "
                "types AVA governs, so this is an architecture gap rather than a "
                "configuration one and no plan change can close it."
            )
        return establishes, does_not
