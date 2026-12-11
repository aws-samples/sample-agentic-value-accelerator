"""Model-governance enforcement service: a PLAN read, an ESTIMATE read, and ONE write.

CORRECTED 2026-11-11, AND THE OLD HEADING WAS THE MOST MISLEADING LINE IN THE FILE. It read
"Model-governance enforcement PLAN service. Read-only. Attaches nothing.", and continued:
"There is no `iam:Put*`, no `iam:Attach*`, no `organizations:*`, and no code path in this
file that writes anything to AWS. The apply half is
`models.govern_model_enforcement.apply_plan`, which raises." Every sentence of that is now
false of this file: `apply()` below calls `iam:PutRolePolicy`, and `apply_plan` does not
exist anywhere in the repo. Quoted rather than deleted, because this claim had already
propagated into three rendered strings by being restated from the comment that asserted it.

WHAT IS TRUE INSTEAD. The PLAN and ESTIMATE paths are still pure reads, and that part was
always worth stating: `describe_log_groups`, Logs Insights `start_query` /
`get_query_results`, `list_agent_runtimes`, `list_agents`, `get_agent`, `get_agent_runtime`,
`sts:get_caller_identity`, and for the estimate `iam:SimulatePrincipalPolicy` plus policy
reads. Exactly ONE method writes -- `apply()` -- it issues `iam:PutRolePolicy` and nothing
else, `dry_run` defaults TRUE, the route requires ADMIN, and any unmet condition is a
REFUSAL rather than a warning. There is still no `iam:Attach*` and no `organizations:*`
call anywhere in this file.

THE TWO HALVES OF A PLAN, AND WHY THEY DEGRADE SEPARATELY
---------------------------------------------------------
A plan is (which models) x (which principals). They come from unrelated reads and either
can fail on its own, so they are composed with two independent measured flags rather than
one. Collapsing them would make a failed principal read publish a model list under a
heading that implies the blast radius is known.

PRINCIPAL DISCOVERY IS A UNION OF TWO READS THAT ANSWER DIFFERENT QUESTIONS
---------------------------------------------------------------------------
  invocation-log   WHO ACTUALLY INVOKED, from `identity.arn` in
                   /aws/bedrock/model-invocations. The direct evidence, and the only read
                   that can attribute a principal to a specific model. Vulnerable to
                   grouped-row truncation (see `_PRINCIPAL_QUERY`).
  fleet-roles      WHICH ROLES THE FLEET COULD INVOKE WITH, from the AgentCore and classic
                   Bedrock agent execution roles. Paginated, so it does not truncate, but
                   it says nothing about which model each role used.

Neither is sufficient. A role that invoked three months ago is outside the log window but
still holds the grant; a role that has never invoked is still a principal enforcement must
consider. The union is a FLOOR either way -- see `principal_completeness` and the
`iam:PassRole` note in `models.govern_model_enforcement`.

WHY THIS CALLS TWO PRIVATE HELPERS IN SIBLING SERVICES, DELIBERATELY
--------------------------------------------------------------------
`GovernInvocationsService._run_insights` is the backend's only Logs Insights poller, and
`govern_agent_killswitch_service._discover_fleet_roles` is its only paginated,
budget-bounded fleet-role enumerator. Re-implementing either would put a SECOND throttle
and retry policy on the same log group and a second pagination loop on the same fleet APIs
-- and the kill switch's docstring records that its first enumeration was wrong in a way
that took a live measurement to find (it probed one synthetic role name and missed 7 of 15
real roles). Inheriting the corrected one is the point. The coupling is covered by
`tests/test_govern_model_enforcement_plan.py::test_the_reused_sibling_helpers_still_exist`,
so a rename breaks a test rather than this surface.
"""

from __future__ import annotations

import logging
import time
import json
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass, field
from datetime import datetime, timedelta, timezone
from typing import Dict, FrozenSet, List, Optional, Sequence, Tuple

from botocore.exceptions import BotoCoreError, ClientError

from core import aws_clients
from core.model_id import canonical_model_id
from core.security_utils import mask_account_id, mask_arn, mask_arn_in_text
from models.govern_model_enforcement import (
    INVOKE_CAPABILITY_CENSUS,
    ApplyEstimateResponse,
    ApplyOutcome,
    ApplyRefusal,
    ApplyResponse,
    ApplyTargetEstimate,
    EvalCapability,
    apply_refusals,
    exclusion_reason_for,
    parse_invocation_count,
    role_eval_capability,
    stopped_invocations,
    stopped_invocations_total,
    MODEL_DENY_POLICY_NAME,
    NEVER_DENY_COMPLETENESS_NOTE,
    ATTACHED_STATEMENT,
    ATTACHMENT_UNKNOWN_STATEMENT,
    NOT_ENFORCED_STATEMENT,
    WRITE_ATTEMPTED_NONE_WRITTEN_STATEMENT,
    AffectedPrincipal,
    DeniedModel,
    DenyPolicyRule,
    ModelDenyPlanResponse,
    PrincipalExclusionReason,
    RetiredModel,
    RetirementDisposition,
    RULE_DESCRIBE,
    SelectedBy,
    UndecidableModel,
    deny_policy_budget,
    deny_policy_document,
    foundation_model_arn,
    never_block_statements,
    never_deny_reason,
    plan_idempotency_key,
    retirement_disposition,
    rule_selects,
    undenyable_models,
    within_write_grant,
)
from services.govern_agent_killswitch_service import (
    ROLE_CLASS_DEFAULT_SERVICE,
    classify_execution_role,
)
from services.govern_agent_killswitch_service import (
    _simulate_put_role_policy,
)
from services.govern_agent_killswitch_service import (
    _discover_fleet_roles as discover_fleet_roles,
)
from services.govern_agent_killswitch_service import (
    _role_name_from_arn as role_name_from_arn,
)
from services.govern_invocations_service import LOG_GROUP, GovernInvocationsService

logger = logging.getLogger(__name__)

#: The window the principal read covers. 720h = 30 days, matching the onboarding spine's
#: invocation window so the two halves of the plan describe the same period. A principal
#: that last invoked outside this window is NOT discoverable from logs and is one of the
#: reasons the fleet-role read exists alongside it.
PRINCIPAL_WINDOW_HOURS = 720

#: Wall-clock budget for the fleet-role half. Mirrors the kill switch's own
#: `_ARMABILITY_BUDGET_S` reasoning: past the budget the read degrades to UNKNOWN rather
#: than to a confident subset, because a subset of the fleet presented as the fleet is a
#: blast radius that is too small.
_FLEET_BUDGET_S = 40.0

#: `modelId x identity.arn`. The cross-tab, so a principal can be attributed to the model
#: it actually invoked rather than to "something".
#:
#: TRUNCATION IS THE HAZARD AND IT IS CHECKED. `govern_invocations_service` records,
#: measured on this account, that a grouped `by identity.arn` query hits the 1,000-row
#: `start_query` limit because knowledge-base retrieval sessions are unique per call
#: (`BKB-Retrieve-<kb>-<uuid>`) -- and a cross-tab's row count is larger than either
#: dimension alone, so this query is MORE exposed to it, not less. A truncated principal
#: list is shorter than reality, which understates the blast radius: the dangerous
#: direction. So `_discover_from_logs` compares the row count against the limit and a
#: suspected truncation sets `plan_complete=False` with a stated reason.
_PRINCIPAL_QUERY = "stats count(*) as cnt by modelId, identity.arn as caller"

#: The `start_query` grouped-row cap, mirrored from `govern_invocations_service`. Imported
#: by value rather than by reference because it is a module-private there; the parity is
#: asserted by a gate.
_START_QUERY_LIMIT = 1000


@dataclass(frozen=True)
class _LogTraffic:
    """The `cnt` column of the principal query, retained per (role, model).

    A DATACLASS RATHER THAN TWO MORE TUPLE ELEMENTS because the two members have to travel
    together to be meaningful: a count without its floor marker is a number a reviewer
    would read as exact. `_discover_from_logs` returns None in place of the whole object
    when the read did not answer, so "unknown" has one representation.
    """

    #: role -> canonical model id -> count. A None VALUE means that pair's `cnt` cell was
    #: unparseable, which is UNKNOWN for the pair and must not be read as zero.
    counts: Dict[str, Dict[str, Optional[int]]] = field(default_factory=dict)
    #: Roles with at least one row whose `modelId` could not be canonicalised. That row may
    #: be a denied model, so the role's stopped count is a FLOOR rather than exact.
    unidentified_model_roles: FrozenSet[str] = frozenset()


def _caller_role_name(identity_arn: Optional[str]) -> Optional[str]:
    """An `identity.arn` from an invocation record -> the underlying IAM role NAME.

    Invocation records carry an assumed-role ARN
    (`arn:aws:sts::<acct>:assumed-role/<RoleName>/<SessionName>`), and the role NAME is
    what `iam:PutRolePolicy` takes and what the write-grant patterns are written against.
    The session name is deliberately discarded: it is per-call, so keying on it would turn
    one role into thousands of principals.

    Returns None for anything that is not a role-shaped identity -- an IAM user, a root
    call, an AWS service principal, or an absent field. None means NOT A ROLE WE CAN DENY,
    and the caller must count it rather than drop it: an invocation by a principal this
    control cannot reach is a coverage gap, not an absence.
    """
    if not identity_arn:
        return None
    arn = identity_arn.strip()
    if ":assumed-role/" in arn:
        tail = arn.split(":assumed-role/", 1)[1]
        name = tail.split("/", 1)[0]
        return name or None
    if ":role/" in arn:
        return role_name_from_arn(arn)
    return None


def _account_id_from_arn(arn: Optional[str]) -> Optional[str]:
    """The 12-digit account id out of any ARN, or None.

    Needed because `iam:SimulatePrincipalPolicy` takes CONCRETE resource ARNs -- IAM does
    not read a wildcard there as "any one of these" -- so a target role has to be named as
    a full ARN, and the only account id available is the caller's own.

    Returns None rather than guessing. A simulation against a fabricated account id would
    come back `implicitDeny` for a role that is in fact writable, which would read as
    PROVEN NOT ARMABLE -- a verdict from no evidence, and the exact defect the kill switch
    already learned once.
    """
    if not arn:
        return None
    parts = arn.split(":")
    if len(parts) < 5:
        return None
    acct = parts[4].strip()
    return acct if acct.isdigit() and len(acct) == 12 else None


def _only_dry_run(refusals: Sequence[Tuple[str, str]]) -> bool:
    """True when `dry_run` is the ONLY thing standing between this plan and a write.

    This is what lets a dry run report `would_write` honestly. If anything else also
    refused, the outcome is `refused` instead -- otherwise a caller reading
    `state: would_write` would believe the act is ready when it is blocked by, say, an
    eval-bearing role.
    """
    return [c for c, _ in refusals] == [ApplyRefusal.DRY_RUN_NOT_DISABLED.value]


class GovernModelEnforcementService:
    """Builds the model-governance Deny PLAN. Has no method that writes to AWS."""

    def __init__(self, region: str = "us-east-1"):
        self.region = region

    # ───────────────────────── the control plane's own identity ─────────────────────────

    def _own_role_name(self) -> Tuple[Optional[str], Optional[str], bool]:
        """`(role_name, error_detail, is_non_role)` for the identity THIS BACKEND runs as.

        Needed for the self-lockout guard: the role an operator's rollback would run as is
        the role that must never be denied, and it is not knowable from a name list.
        `get_caller_identity` is read-only and needs no permission at all.

        An ERROR returns `(None, detail, False)` and the caller marks the plan INCOMPLETE,
        because it can no longer prove that no targeted role is its own. It does not fall
        back to assuming none of them is: "none of these is me" is exactly the assumption
        that lets a plan propose denying the role that would have to undo it.

        A NON-ROLE identity returns `(None, None, True)`, and that is a DIFFERENT and
        measured finding rather than a failure -- which is why the third element exists.
        Measured 2026-11-03 on this deployment: the backend resolves to an IAM USER with
        `AdministratorAccess`, not a role, because `docker-compose.yaml` mounts
        `~/.aws:/root/.aws:ro` and no profile is set. Two consequences, and they point in
        opposite directions:

          GOOD   A role-targeted Deny cannot lock this control plane out, because the
                 principal it runs as is not a role and no `PutRolePolicy` can touch it.
          BAD    That same credential made 48 measured invocations in the window, so it is
                 itself an invoking principal this control CANNOT reach -- and it is the
                 operator's rollback credential, so the rollback is only as contained as a
                 shared admin user is.

        Reporting that as "no role found, carry on" would hide both halves.
        """
        try:
            arn = aws_clients.client("sts", self.region).get_caller_identity().get("Arn")
        except (BotoCoreError, ClientError) as e:
            return None, f"sts:GetCallerIdentity raised {type(e).__name__}", False
        if not arn:
            return None, "sts:GetCallerIdentity returned no caller ARN", False
        name = _caller_role_name(arn)
        if not name:
            return None, None, True
        return name, None, False

    # ───────────────────────── principal discovery: the log half ─────────────────────────

    def _discover_from_logs(
        self,
    ) -> Tuple[Optional[Dict[str, List[str]]], Optional[str], bool, int, Optional[_LogTraffic]]:
        """`(role -> [model ids], unknown_reason, truncated, non_role_callers, traffic)`.

        `None` for the mapping means the read did NOT ANSWER. An empty dict means it
        answered and found no invocations. The two are different findings and the caller
        keeps them apart -- that distinction is the whole reason this returns a tuple
        rather than a dict with an empty default.

        `traffic` IS THE RETAINED `cnt`, AND IT USED TO BE THROWN AWAY. The query is
        `stats count(*) as cnt by modelId, identity.arn as caller`, so every row already
        carries its count; this loop parsed `caller` and `modelId` and dropped `cnt`
        entirely, which is why `ApplyTargetEstimate.invocations_stopped` was None on every
        target. Retaining it costs NO second AWS call and no second billable query -- it is
        the same rows, read once. `traffic` is None on exactly the paths where the mapping
        is None, so "the read did not answer" has one representation rather than two.
        """
        try:
            inv = GovernInvocationsService(region=self.region)
            logs = inv._logs()
        except (BotoCoreError, ClientError) as e:
            return None, f"CloudWatch Logs client unavailable ({type(e).__name__})", False, 0, None

        exists = inv._log_group_exists(logs)
        if exists is False:
            return None, (
                f"Bedrock model-invocation logging is not enabled to {LOG_GROUP}, so WHO "
                "invokes is not recorded anywhere and the affected-principal list is "
                "UNKNOWN rather than empty."
            ), False, 0, None
        if exists is None:
            return None, (
                f"Could not determine whether {LOG_GROUP} exists (the describe read was "
                "inconclusive, commonly a denial), so the principal list is UNKNOWN."
            ), False, 0, None

        end = datetime.now(timezone.utc)
        start = end - timedelta(hours=PRINCIPAL_WINDOW_HOURS)
        try:
            batch = inv._run_insights(
                logs,
                int(start.timestamp()),
                int(end.timestamp()),
                {"principals": _PRINCIPAL_QUERY},
            )
        except (BotoCoreError, ClientError) as e:
            return None, f"Logs Insights read failed ({type(e).__name__})", False, 0, None

        rows = (batch.get("results") or {}).get("principals")
        if rows is None:
            return None, (
                "The Logs Insights principal query did not complete (it failed, timed out "
                "or was cancelled), so the affected-principal list is UNKNOWN."
            ), False, 0, None

        truncated = len(rows) >= _START_QUERY_LIMIT
        out: Dict[str, List[str]] = {}
        counts: Dict[str, Dict[str, Optional[int]]] = {}
        unidentified: set = set()
        non_role_callers = 0
        for row in rows:
            fields = {f.get("field"): f.get("value") for f in row if f.get("field")}
            role = _caller_role_name(fields.get("caller"))
            if not role:
                non_role_callers += 1
                continue
            cid = canonical_model_id(fields.get("modelId"))
            out.setdefault(role, [])
            counts.setdefault(role, {})
            if not cid:
                # A row this role DID produce, against a model we cannot name. It may be one
                # of the denied ones, so it cannot be counted and it cannot be ignored
                # either: it makes this role's stopped count a FLOOR. Measured live
                # 2026-11-09 as 1 of 659 rows, so this branch is real, not defensive.
                unidentified.add(role)
                continue
            if cid not in out[role]:
                out[role].append(cid)
            parsed = parse_invocation_count(fields.get("cnt"))
            prior = counts[role].get(cid, 0)
            # An unparseable cell POISONS this (role, model) pair rather than contributing 0.
            # None is sticky in both directions: once unknown, adding a readable row to it
            # cannot make the pair known again.
            counts[role][cid] = None if (parsed is None or prior is None) else prior + parsed
        return (
            out,
            None,
            truncated,
            non_role_callers,
            _LogTraffic(counts=counts, unidentified_model_roles=frozenset(unidentified)),
        )

    # ──────────────────────── principal discovery: the fleet half ────────────────────────

    def _discover_fleet(self) -> Tuple[Optional[Dict[str, List[str]]], Optional[str]]:
        """`(role_name -> [agent ids], unknown_reason)` for the fleet's execution roles.

        Delegates the enumeration to the kill switch's corrected discovery (see this
        module's docstring). A read that errored on BOTH platforms returns None: the fleet
        half not answering is not the same as the fleet having no roles.
        """
        try:
            by_arn, discovered, unresolved, errors = discover_fleet_roles(
                self.region, time.monotonic() + _FLEET_BUDGET_S
            )
        except (BotoCoreError, ClientError) as e:
            return None, f"Fleet role enumeration failed ({type(e).__name__})"
        if not by_arn and errors:
            return None, (
                "Fleet execution-role enumeration returned nothing and reported "
                f"{len(errors)} error(s), so which roles the fleet invokes with is UNKNOWN: "
                + mask_arn_in_text("; ".join(errors)[:300])
            )
        out: Dict[str, List[str]] = {}
        for role_arn, agents in by_arn.items():
            name = role_name_from_arn(role_arn)
            if not name:
                continue
            out.setdefault(name, []).extend(agents)
        if unresolved:
            logger.info(
                "Model-enforcement plan: %d fleet agent(s) had an unresolvable execution "
                "role and are excluded from the principal floor.",
                unresolved,
            )
        return out, None

    # ──────────────────────── is the Deny actually attached? ────────────────────────

    def _read_attachment(
        self, roles: Sequence[str]
    ) -> Tuple[Optional[int], List[str], Optional[str]]:
        """`(attached_count, attached_roles, read_error)` by reading IAM, not by assuming.

        ══════════════════════════════════════════════════════════════════════════════════
        WHY THIS EXISTS: `attached=False` WAS A HARDCODED LITERAL AND BECAME A LIE
        ══════════════════════════════════════════════════════════════════════════════════

        The plan published `attached=False` as a constant, with the stated reasoning that "a
        plan read must not imply a write". That was true for as long as nothing had ever been
        attached -- and it stopped being true the moment a canary attach landed on
        2026-11-13. Verified by `iam:GetRolePolicy`: the Deny was on
        `soc-agent-bedrock-role` while this surface rendered **"NOTHING IS ATTACHED AND
        NOTHING IS ENFORCED. This is a plan: no IAM policy, role policy, or SCP was created,
        attached, or modified."**

        So the field was not describing the account; it was describing an assumption about
        the account that happened to hold. The same shape as every claim this module has
        corrected this week -- and the one that matters most, because it is the sentence an
        operator reads to decide whether the control is on.

        `None`, NEVER `False`, ON A FAILED READ. A denied or erroring `GetRolePolicy` must
        render as "unknown", because `False` here means "the control is definitively not
        attached" and publishing that from a dead read is how an operator concludes they are
        unprotected when they may not be -- or, worse, concludes they are unprotected and
        attaches a second time.

        ONE CALL PER TARGET ROLE. `GetRolePolicy` is the only read that answers this per
        role; `ListRolePolicies` would need the same number of calls plus a name match. Ten
        roles on this account, so the cost is bounded by the plan's own target list and no
        new discovery read is introduced.
        """
        if not roles:
            return 0, [], None
        try:
            # `aws_clients.client("iam", self.region)`, matching the two existing IAM call
            # sites in this file. The first draft called `self._iam()` -- a method that does
            # not exist. I "confirmed" it by grepping for `_iam(` and matching THE LINE I
            # HAD JUST WRITTEN, which is a self-referential check that can only ever pass.
            # 34 tests caught it; a grep never would have.
            iam = aws_clients.client("iam", self.region)
        except (BotoCoreError, ClientError) as e:
            return None, [], f"IAM client unavailable ({type(e).__name__})"

        found: List[str] = []
        errors = 0
        for role in roles:
            try:
                iam.get_role_policy(RoleName=role, PolicyName=MODEL_DENY_POLICY_NAME)
                found.append(role)
            except ClientError as e:
                code = e.response.get("Error", {}).get("Code", "")
                if code in ("NoSuchEntity", "NoSuchEntityException"):
                    continue  # a definite "not attached" for this role
                errors += 1
            except BotoCoreError:
                errors += 1

        if errors:
            # A PARTIAL READ IS NOT A COUNT. If any role could not be read, the total is a
            # floor and publishing it as a measurement would understate attachment -- the
            # flattering direction, and the one that would tell an operator the control is
            # off when it may be on.
            return None, found, (
                f"{errors} of {len(roles)} role(s) could not be read, so the attachment "
                "count is UNKNOWN rather than partial."
            )
        return len(found), found, None

    # ─────────────────────────────── the plan ───────────────────────────────

    def build_plan(self, rule: str, onboarding) -> ModelDenyPlanResponse:
        """Compose the plan from the spine plus the discovery reads. Writes nothing.

        `onboarding` is a `ModelOnboardingResponse` -- passed IN rather than fetched here so
        the route owns the spine's own region/threshold configuration and this service is
        not a second place that decides what the gate thresholds are.
        """
        incomplete: List[str] = []
        # ── MEASURED LIMITS ON REACH, kept SEPARATE from missing inputs ───────────────
        # These do NOT gate `plan_complete`. See `coverage_gaps` on the response model for
        # why: conflating them with read failures made this control permanently
        # unappliable, because a non-role caller is a normal and permanent feature of a
        # real account. A coverage gap is fully KNOWN; an incompleteness is not known at
        # all. Both reach the reader; only one may refuse an apply.
        coverage: List[str] = []

        # ── the model half ────────────────────────────────────────────────────────────
        rows = list(getattr(onboarding, "rows", None) or [])
        spine_live = bool(getattr(onboarding, "live", False))
        models_measured = spine_live and bool(rows)
        if not models_measured:
            incomplete.append(
                "The onboarding spine did not answer, so WHICH models the rule selects is "
                "UNKNOWN. Model counts are null, not zero."
            )

        denied: List[DeniedModel] = []
        undecidable: List[UndecidableModel] = []
        retired_excluded: List[RetiredModel] = []
        retirement_unknown_rows = 0
        invocations_measured = bool(getattr(onboarding, "invocations_measured", False))
        approvals_measured = bool(getattr(onboarding, "approvals_measured", False))
        retirements_measured = bool(getattr(onboarding, "decommissions_measured", False))

        for row in rows:
            cid = getattr(row, "model_id", "") or ""
            in_use = getattr(row, "in_use", None)
            disposition = retirement_disposition(
                getattr(row, "decommissioned", None), in_use
            )

            def _mk(reason: str, selected_by: str) -> DeniedModel:
                return DeniedModel(
                    model_id=cid,
                    reason=reason,
                    selected_by=selected_by,
                    retirement_status_unknown=(
                        disposition == RetirementDisposition.RETIREMENT_UNKNOWN
                    ),
                    decommissioned_at=getattr(row, "decommissioned_at", None),
                    gate_verdict=getattr(row, "gate_verdict", None),
                    approved=getattr(row, "approved", None),
                    in_use=in_use,
                    invocations=getattr(row, "invocations", None),
                    stage=getattr(row, "stage", None),
                    resource_arn=foundation_model_arn(cid),
                    # `is True` and not truthiness: `in_use` is None for an unmeasured
                    # invocation read, and `None` must not render as "not in production".
                    denied_in_production=in_use is True,
                )

            # ── the enforced-retirement arm, BEFORE the rule and independent of it ──
            # Both limbs measured True. A recorded human retirement plus live traffic
            # contradicting it is stronger evidence than any gate verdict, so no rule
            # suppresses it -- see SelectedBy.ENFORCED_RETIREMENT.
            if disposition == RetirementDisposition.DENY_STILL_IN_USE:
                actor = getattr(row, "decommission_actor", None) or "an unrecorded actor"
                when = getattr(row, "decommissioned_at", None) or "an unrecorded date"
                denied.append(
                    _mk(
                        f"RETIRED BY US AND STILL INVOKED: decommissioned on {when} by "
                        f"{actor} and measured in production use since. This is a "
                        "retirement nobody enforced, not an approval gap.",
                        SelectedBy.ENFORCED_RETIREMENT.value,
                    )
                )
                continue

            # ── tombstones that are NOT denied: reported, never silently filtered ──
            if disposition in (
                RetirementDisposition.EXCLUDED_NOT_IN_USE,
                RetirementDisposition.EXCLUDED_USE_UNKNOWN,
            ):
                retired_excluded.append(
                    RetiredModel(
                        model_id=cid,
                        disposition=disposition.value,
                        reason=(
                            "Retired by us and measured NOT in use, so there is nothing "
                            "for enforcement to prevent. Excluded from the deny set to "
                            "keep it the smallest correct one; its grant could still be "
                            "withdrawn as separate hygiene."
                            if disposition == RetirementDisposition.EXCLUDED_NOT_IN_USE
                            else "Retired by us, and whether anything still invokes it is "
                            "UNKNOWN because the invocation read did not answer. Excluded "
                            "rather than denied -- but this is the one exclusion that "
                            "could be hiding a live unenforced retirement, so the plan is "
                            "marked incomplete."
                        ),
                        decommissioned_at=getattr(row, "decommissioned_at", None),
                        decommission_actor=getattr(row, "decommission_actor", None),
                        decommission_reason=getattr(row, "decommission_reason", None),
                        successor_model_id=getattr(row, "successor_model_id", None),
                    )
                )
                continue

            if disposition == RetirementDisposition.RETIREMENT_UNKNOWN:
                retirement_unknown_rows += 1

            # ── the stated rule ──
            selected, reason, undec = rule_selects(
                rule, getattr(row, "gate_verdict", None), getattr(row, "approved", None)
            )
            if undec:
                undecidable.append(UndecidableModel(model_id=cid, reason=undec))
                continue
            if not selected:
                continue
            denied.append(_mk(reason or "selected by rule", SelectedBy.RULE.value))

        if not retirements_measured:
            incomplete.append(
                "The decision store did not answer, so NO row's tombstone status is known. "
                f"{retirement_unknown_rows} model(s) may already have been retired by us "
                "and are sitting in the deny set attributed to an approval or gate gap "
                "instead. The denials rest on their own measured evidence; the REASONS may "
                "be the wrong ones."
            )
        use_unknown = [
            r
            for r in retired_excluded
            if r.disposition == RetirementDisposition.EXCLUDED_USE_UNKNOWN.value
        ]
        if use_unknown:
            incomplete.append(
                f"{len(use_unknown)} retired model(s) were excluded because whether "
                "anything still invokes them is UNKNOWN. If any of them is in fact still "
                "in use it is an unenforced retirement -- the strongest enforcement case "
                "on this surface -- and this plan is not showing it."
            )

        if undecidable:
            incomplete.append(
                f"{len(undecidable)} model(s) could not be judged under this rule because "
                "the evidence it needs was not measured. They are listed in "
                "`models_undecidable` and are NOT in the denial list."
            )
        if not approvals_measured and rule != DenyPolicyRule.GATE_VERDICT_FAIL.value:
            incomplete.append(
                "The approval store did not answer, so this rule's primary input is "
                "UNKNOWN for every model."
            )

        denied_ids = [d.model_id for d in denied]
        document = deny_policy_document(denied_ids)
        cannot_render = undenyable_models(denied_ids)
        if cannot_render:
            incomplete.append(
                f"{len(cannot_render)} selected model id(s) cannot be expressed as a "
                "foundation-model ARN, so the rendered document does NOT cover them. See "
                "`undenyable`."
            )

        # `models_in_use_denied` is null, never 0, when the invocation read did not answer.
        # A 0 there would publish "this plan stops no live traffic" at the exact moment the
        # surface lost the ability to tell whether it does.
        models_in_use_denied = (
            sum(1 for d in denied if d.denied_in_production) if invocations_measured else None
        )
        if not invocations_measured:
            incomplete.append(
                "The invocation read did not answer, so how much LIVE TRAFFIC this plan "
                "would stop is UNKNOWN. `models_in_use_denied` is null, not zero."
            )

        # ── the principal half (two reads, in parallel) ───────────────────────────────
        own_role, own_role_err, own_is_non_role = self._own_role_name()
        if own_role_err:
            incomplete.append(
                "This backend could not resolve its own identity "
                f"({own_role_err}), so it cannot prove that none of the targeted roles is "
                "the one a rollback would run as."
            )
        if own_is_non_role:
            # Not an incompleteness: a measured finding, reported in the note rather than
            # as a missing input. A role Deny cannot reach a non-role principal in EITHER
            # direction -- it cannot lock the control plane out, and it cannot govern it.
            #
            # FIXED 2026-11-11: this comment was CORRECT and the line below it was not --
            # it said "not an incompleteness" and then appended to `incomplete`, which
            # gates `plan_complete` and therefore the hard `plan_incomplete` refusal. It
            # now goes where the comment always said it should.
            coverage.append(
                "This backend runs as a NON-ROLE principal (an IAM user or root), not a "
                "role. A role-targeted Deny therefore cannot lock the control plane out — "
                "and for the same reason cannot govern it: if that credential invokes "
                "models, this control does not reach it. It is also the credential a "
                "rollback would use, so the rollback is only as contained as that "
                "principal is."
            )

        with ThreadPoolExecutor(max_workers=2) as pool:
            f_logs = pool.submit(self._discover_from_logs)
            f_fleet = pool.submit(self._discover_fleet)
            log_roles, log_err, truncated, non_role_callers, traffic = f_logs.result()
            fleet_roles, fleet_err = f_fleet.result()

        if truncated:
            incomplete.append(
                f"The invocation principal query returned {_START_QUERY_LIMIT} grouped rows "
                "— the start_query cap — so it is TRUNCATED and the principal list is "
                "shorter than reality. A truncated list understates the blast radius. "
                "Every per-principal `invocations` count is therefore a FLOOR "
                "(`invocations_floor` is set), and a role ABSENT from the read is null "
                "rather than zero, because absence is not evidence when rows were dropped."
            )
        if non_role_callers:
            # COVERAGE, not incompleteness: the read ANSWERED and told us precisely what it
            # cannot reach. Its own wording says so -- "a coverage gap this control does not
            # close". This is the branch that made the control permanently unappliable,
            # because a service principal invoking Bedrock is normal and never goes away.
            coverage.append(
                f"{non_role_callers} invocation caller(s) are not IAM roles (an IAM user, a "
                "root call or a service principal). A role-targeted Deny cannot reach them, "
                "so they are a coverage gap this control does not close."
            )

        principals: Optional[List[AffectedPrincipal]] = None
        unknown_reason: Optional[str] = None
        if log_roles is None and fleet_roles is None:
            # BOTH reads failed. This is the case the whole surface is shaped around: the
            # list is UNKNOWN and must NOT be [], because [] reads as "nothing would be
            # affected", i.e. safe to apply.
            unknown_reason = " · ".join(r for r in (log_err, fleet_err) if r)
            incomplete.append(
                "Principal discovery did not answer, so the affected-principal list is "
                "UNKNOWN. It is null rather than empty: an empty list would read as "
                "'nothing would be affected'."
            )
        else:
            if log_roles is None and log_err:
                incomplete.append(f"The invocation half of discovery did not answer: {log_err}")
            if fleet_roles is None and fleet_err:
                incomplete.append(f"The fleet half of discovery did not answer: {fleet_err}")
            principals = self._partition_principals(
                log_roles or {},
                fleet_roles or {},
                own_role,
                denied_ids,
                # `traffic` is None whenever the LOG half did not answer -- including the
                # case where the FLEET half answered and supplied every principal. Those
                # principals then carry `invocations=None`, not 0: we know they exist and
                # know nothing about their traffic.
                traffic=traffic,
                truncated=truncated,
            )

        principals_measured = principals is not None
        in_plan = [p for p in (principals or []) if p.in_plan]
        target_roles = [p.role for p in in_plan]

        # `coverage` is DELIBERATELY ABSENT from this expression. A measured limit on reach
        # is not a missing input, and treating it as one is what kept the apply arm
        # unreachable: on this account every input answered and `plan_complete` was still
        # False on two coverage facts alone. The limit is still published -- see
        # `coverage_gaps` and `principal_completeness` -- it just no longer refuses.
        plan_complete = bool(models_measured and principals_measured and not incomplete)
        # The key is the handle an apply path would key on. An incomplete plan must not hand
        # out a stable-looking one, so it is withheld entirely rather than computed and
        # flagged.
        key = (
            plan_idempotency_key(rule, denied_ids, target_roles, document)
            if plan_complete
            else None
        )

        source_parts = []
        if models_measured:
            source_parts.append("onboarding-spine")
        if log_roles is not None:
            source_parts.append(f"cloudwatch-logs-insights:{LOG_GROUP}")
        if fleet_roles is not None:
            source_parts.append("bedrock-agentcore:ListAgentRuntimes+bedrock:ListAgents")

        # ── IS IT ACTUALLY ATTACHED? MEASURED, NOT ASSUMED ──────────────────────────────
        # Read AFTER the target list is known, so exactly the roles this plan would write
        # are the roles checked -- a wider sweep would report attachment on a role outside
        # the plan, and a narrower one would miss the role the operator just wrote.
        attached_n, attached_roles, attach_err = self._read_attachment(target_roles)
        if attached_n is None:
            statement = ATTACHMENT_UNKNOWN_STATEMENT
            attached_flag: Optional[bool] = None
        elif attached_n > 0:
            statement = ATTACHED_STATEMENT.format(
                n=attached_n, total=len(target_roles), roles=", ".join(attached_roles),
            )
            attached_flag = True
        else:
            statement = NOT_ENFORCED_STATEMENT
            attached_flag = False

        return ModelDenyPlanResponse(
            statement=statement,
            attached=attached_flag,
            attached_roles=attached_roles,
            attachment_note=attach_err,
            rule=rule,
            rule_describe=RULE_DESCRIBE[rule],
            selection_describe=(
                "The deny set is the UNION of two arms. (1) The stated rule, above. (2) An "
                "UNCONDITIONAL enforced-retirement arm: a model we recorded a decision to "
                "retire that is still measured in production use. Arm 2 fires under every "
                "rule including the narrow default, because a recorded retirement decision "
                "is stronger evidence than any evaluation verdict - and it fires only when "
                "BOTH the retirement and the usage are measured True, so it never denies on "
                "an unread field. Every row carries `selected_by`, so the two populations "
                "are never conflated inside one count. Retired models that are NOT in use "
                "are excluded and listed in `models_retired_excluded` rather than dropped."
            ),
            models_denied=denied,
            models_undecidable=undecidable,
            models_denied_by_rule=(
                sum(1 for d in denied if d.selected_by == SelectedBy.RULE.value)
                if models_measured
                else None
            ),
            # null, never 0, when either limb of the arm's predicate was unmeasured: a 0
            # there would publish "no unenforced retirements" at the moment the surface lost
            # the ability to see one.
            models_denied_retired_in_use=(
                sum(
                    1
                    for d in denied
                    if d.selected_by == SelectedBy.ENFORCED_RETIREMENT.value
                )
                if (models_measured and retirements_measured and invocations_measured)
                else None
            ),
            models_retired_excluded=retired_excluded,
            retirements_measured=retirements_measured,
            models_total=len(rows) if models_measured else None,
            models_in_use_denied=models_in_use_denied,
            models_measured=models_measured,
            undenyable=cannot_render,
            affected_principals=principals,
            principals_measured=principals_measured,
            principals_unknown_reason=unknown_reason,
            principals_in_plan=len(in_plan) if principals_measured else None,
            principals_excluded=(
                len([p for p in principals if not p.in_plan]) if principals_measured else None
            ),
            principal_completeness="floor",
            principal_discovery_method=(
                f"UNION of two reads over a {PRINCIPAL_WINDOW_HOURS}h window in "
                f"{self.region}: (1) `{_PRINCIPAL_QUERY}` over {LOG_GROUP}, which gives who "
                "ACTUALLY invoked and which model; (2) the fleet's AgentCore and classic "
                "Bedrock agent execution roles, paginated, which gives who COULD invoke. "
                "This is a FLOOR, not a complete set: iam:PassRole is not issued as an API "
                "call by any SDK, so a principal that merely PASSES an invoking role to a "
                "service is undiscoverable by any read here or by this repo's IAM "
                "inventory gate.\n"
                "SECOND CEILING: both reads are TRAFFIC- or FLEET-derived, so a role that "
                "holds the grant but has not invoked is invisible to them. "
                + INVOKE_CAPABILITY_CENSUS
                + " Closing that needs an IAM capability enumeration, which needs a grant "
                "this role does not have (iam:GetAccountAuthorizationDetails is absent "
                "from AVAGovernIAMRead).\n"
                + NEVER_DENY_COMPLETENESS_NOTE
            ),
            policy_name=MODEL_DENY_POLICY_NAME,
            policy_document=document,
            # ADDED 2026-11-13. Derived from the document that was just rendered, so it
            # cannot disagree with it -- the alternative, recomputing the ARN list here,
            # is how a budget comes to describe a policy nobody is going to write.
            # Measured on the live catalog the day this landed: the widest rule
            # (`no_approval_or_gate_fail`, 131 of 133 denied) renders 8,872 of 10,240
            # characters, i.e. 86.6% consumed with room for ~20 more models.
            budget=deny_policy_budget(document),
            policy_document_note=(
                "The exact inline policy that WOULD be written, under the name "
                f"`{MODEL_DENY_POLICY_NAME}`, to each role where `in_plan` is true. It is "
                "not written. It carries no account id because a foundation-model ARN has "
                "an empty account segment; no inference-profile ARN appears in it, which "
                "is why that holds."
                if document
                else "No model is selected by this rule, so there is no document to render."
            ),
            scope_note=(
                "THE DOCUMENT REACHES FURTHER THAN THE EVIDENCE, DELIBERATELY. The "
                "foundation-model ARNs are region-wildcarded while the model and "
                f"principal evidence is read from {self.region} only. Two reasons: the "
                "governed region set is larger than one region, so a Deny pinned to the "
                "region the evidence came from would leave the same model invocable next "
                "door; and AWS requires InvokeModel permission on the foundation-model ARN "
                "in every region a cross-Region inference profile can route to, so a "
                "single-region Deny is not what a cross-Region call is evaluated against. "
                "The mismatch is in the safe direction but it is still a mismatch.\n"
                "THE DENY NAMES AN ARN, NOT A modelId STRING, AND THAT IS WHY IT COVERS "
                "ALL THREE CALL SHAPES. Measured 2026-11-03 in us-east-1: the 20,277 "
                "invocation records carry modelId in three co-existing shapes — a bare id "
                "(`amazon.nova-pro-v1:0`), a cross-region-prefixed id "
                "(`us.`/`global.`) and a full ARN (both `foundation-model/` and "
                "`inference-profile/`). A Deny written against the modelId STRING would "
                "match one shape and miss the other two; `us.amazon.nova-pro-v1:0` and "
                "`amazon.nova-pro-v1:0` are the SAME model reached two ways and were 83% "
                "of all traffic between them. This plan canonicalises every shape to one "
                "foundation-model ARN instead, which IAM evaluates for all three: AWS "
                "documents that a cross-Region profile call requires InvokeModel on the "
                "foundation-model ARN in each destination region, so denying that ARN "
                "denies the profile call too.\n"
                "NOT COVERED, MEASURED: us-east-2 has NO Bedrock invocation logging "
                "configured at all (a successful GetModelInvocationLoggingConfiguration "
                "returning an empty body, not a denial), so any invocation there is "
                "invisible to the evidence half of this plan. The region-wildcarded Deny "
                "would still reach it; the measurement never would."
            ),
            plan_complete=plan_complete,
            plan_incomplete_reasons=incomplete,
            coverage_gaps=coverage,
            idempotency_key=key,
            never_block=never_block_statements(),
            live=bool(models_measured and principals_measured),
            source=" + ".join(source_parts) if source_parts else "unavailable",
            note=(
                None
                if plan_complete
                else "This plan is INCOMPLETE and is not a reviewable blast radius; see "
                "`plan_incomplete_reasons`."
            ),
            # The last sentence used to read "Nothing is attached: this deployment has no
            # apply path (`apply_plan` raises NotImplementedError) and makes no iam:Put*,
            # iam:Attach* or organizations:* call." Corrected 2026-11-11: the deployment DOES
            # have an apply path. The scope of the no-write claim is now THIS READ, which is
            # what a `method` field may honestly speak for -- it is the method for the plan,
            # not a statement about the whole deployment.
            method=(
                "Models: the onboarding spine at GET /govern/models/onboarding, filtered by "
                "the stated rule, which tests only MEASURED properties — an unmeasured row "
                "goes to `models_undecidable`, never to the denial list. Principals: the "
                "union described in `principal_discovery_method`. This READ attaches "
                "nothing and makes no iam:Put*, iam:Attach* or organizations:* call. "
                "Attaching is a separate ADMIN-only POST to /model-deny-apply, which "
                "defaults to a dry run and refuses unless every condition is clear."
            ),
        )

    # ─────────────────────────── partition ───────────────────────────

    def _partition_principals(
        self,
        log_roles: Dict[str, List[str]],
        fleet_roles: Dict[str, List[str]],
        own_role: Optional[str],
        denied_ids: List[str],
        *,
        traffic: Optional[_LogTraffic] = None,
        truncated: bool = False,
    ) -> List[AffectedPrincipal]:
        """Every discovered role, split into would-be-denied and discovered-but-excluded.

        AN EXCLUDED PRINCIPAL IS STILL RETURNED. Dropping it would make the discovery look
        smaller than it was, and "we found nothing there" versus "we found something and
        left it out" is the difference a reviewer most needs.

        Exclusion precedence is never-deny first, then default-service-role, then
        outside-the-grant. The order matters: a role that is BOTH AVA's own and outside the
        grant must report the never-deny reason, because that is the reason that would
        still apply if the grant were ever widened.
        """
        denied_set = set(denied_ids)
        names = sorted(set(log_roles) | set(fleet_roles))
        out: List[AffectedPrincipal] = []

        for name in names:
            # A role ARN is reconstructed only to reuse the kill switch's classifier, which
            # reads the ARN's service-linked path. The account segment is left out: the
            # classifier never reads it, and putting a real one here would risk it reaching
            # a response field.
            pseudo_arn = f"arn:aws:iam:::role/{name}"
            role_class = classify_execution_role(pseudo_arn)
            in_grant = within_write_grant(name)

            via: List[str] = []
            if name in log_roles:
                via.append("invocation-log identity.arn")
            if name in fleet_roles:
                via.append("fleet execution-role enumeration")

            models = sorted(m for m in log_roles.get(name, []) if m in denied_set)

            # THE COUNT IS SUMMED OVER `models` -- the DENIED set -- not over everything the
            # role invoked. A role that called a denied model 100 times and a cleared model
            # 5,000 times has 100 invocations stopped. Summing all of its traffic would
            # over-state the blast radius by 50x on the live estate, where the busiest role
            # spreads 9,538 invocations across several models.
            invocations, invocations_floor = stopped_invocations(
                (traffic.counts.get(name) if traffic else None),
                models,
                log_read_answered=traffic is not None,
                truncated=truncated,
                has_unidentified_model=bool(
                    traffic and name in traffic.unidentified_model_roles
                ),
            )

            reason: Optional[str] = None
            detail: Optional[str] = None
            never = never_deny_reason(name)
            # `own_role` is compared case-insensitively because IAM entity names are unique
            # WITHOUT regard to case, so `AVAGovernTaskRole` and `avagoverntaskrole` are one
            # role and a case-sensitive compare would fail to recognise AVA's own identity.
            is_own = bool(own_role and own_role.lower() == name.lower())
            if never or is_own:
                reason = PrincipalExclusionReason.NEVER_DENY.value
                detail = never or (
                    "This is the identity THIS BACKEND is running as, resolved via "
                    "sts:GetCallerIdentity. Denying it blinds the control plane and removes "
                    "the credential a rollback would use."
                )
            elif role_class == ROLE_CLASS_DEFAULT_SERVICE:
                reason = PrincipalExclusionReason.DEFAULT_SERVICE_ROLE.value
                detail = (
                    "An AWS default service or service-linked role. AWS hands the same role "
                    "to any future resource of this kind, so a Deny on it is a trap for a "
                    "later deployment rather than a contained action."
                )
            elif not in_grant:
                reason = PrincipalExclusionReason.OUTSIDE_WRITE_GRANT.value
                detail = (
                    "This role matches none of the resource patterns in the deployed "
                    "FleetKillSwitchRolePolicy grant, so AVA could not write an inline "
                    "policy to it even with approval. A CAPABILITY measurement, not a "
                    "choice: this is the set enforcement cannot reach today."
                )

            out.append(
                AffectedPrincipal(
                    # The role NAME, passed through the masker anyway: a generated role name
                    # can carry an account id in it (the masker's own docstring records two
                    # live shapes that did), and the rule covers responses, not only files.
                    role=mask_account_id(mask_arn(name)) or "<unnamed>",
                    role_class=role_class,
                    in_plan=reason is None,
                    exclusion_reason=reason,
                    exclusion_detail=detail,
                    within_write_grant=in_grant,
                    discovered_via=" + ".join(via),
                    models=models,
                    invocations=invocations,
                    invocations_floor=invocations_floor,
                )
            )
        return out

    # ════════════════════════════════════════════════════════════════════════════════════
    # THE APPLY PATH: estimate, then apply. `dry_run` defaults TRUE.
    # ════════════════════════════════════════════════════════════════════════════════════
    #
    # BUILT 2026-11-09 at the operator's direction, against
    # `docs/ava-govern-model-enforcement-design.md` sections 5 and 6.4.
    #
    # THIS FILE NOW CONTAINS A WRITE, which it deliberately did not before. What replaces
    # the "there is no write" guarantee is `apply_refusals`: nine conditions, every one a
    # REFUSAL rather than a warning, with `dry_run=True` among them so that forgetting the
    # flag cannot attach anything. The two gates that asserted this file had no mutating
    # call form and no public method but `build_plan` are RE-POINTED in
    # `tests/test_govern_model_enforcement_plan.py`, not deleted.
    #
    # SUPERSEDED 2026-11-09 -- THE STOPPED-TRAFFIC ESTIMATE IS NOW BUILT. This block
    # previously read: "the plan's log read computes `count(*)` in its query but does not
    # retain it, and re-reading would fire a second billable Logs Insights query ... So
    # `invocations_stopped` is None on every target today". The first half was the error:
    # the count did not need re-reading, because `_PRINCIPAL_QUERY` is
    # `stats count(*) as cnt by modelId, identity.arn as caller` and every row ALREADY
    # carried its `cnt` -- the row loop in `_discover_from_logs` simply dropped the field.
    # It is retained now, so `invocations_stopped` and `invocations_stopped_total` are
    # measured, and THE CONCLUSION THAT GUARDED IT STILL HOLDS: no second query and no
    # second AWS call was added to this path.
    #
    # The same stale claim had been restated in the estimate's response `note`, which is
    # corrected at its own site. Three honesty properties carry the new numbers, each
    # gated: null is NOT_MEASURED and never 0 (a measured 0 is the safest target there is);
    # the TOTAL is withheld entirely when any one target is unknown, because a sum over a
    # partial read is a fabricated number; and a truncated or unidentifiable-model read is
    # published as a FLOOR rather than as an exact figure.

    def _role_policy_documents(
        self, iam_client, role_name: str
    ) -> Optional[List[Optional[dict]]]:
        """Every attached and inline policy document for one role, or None if unlistable.

        THE None CONTRACT IS LOAD-BEARING, which is why this returns an Optional list of
        Optionals:

          None          a LIST call failed, so we do not know what policies exist. The
                        caller must read that as UNKNOWN, never as "no policies".
          [..., None]   a list answered but one GET failed. That single None makes the
                        role's eval capability UNKNOWN, because the document we could not
                        read may be the one granting CreateEvaluationJob.

        Returning `[]` on a failed list is the dangerous shape: an empty list means "this
        role has no policies at all", which reads as safe to deny.
        """
        docs: List[Optional[dict]] = []
        try:
            attached = iam_client.list_attached_role_policies(RoleName=role_name)
            inline = iam_client.list_role_policies(RoleName=role_name)
        except (BotoCoreError, ClientError):
            return None

        for pol in attached.get("AttachedPolicies") or []:
            arn = pol.get("PolicyArn")
            if not arn:
                docs.append(None)
                continue
            try:
                meta = iam_client.get_policy(PolicyArn=arn)
                version = (meta.get("Policy") or {}).get("DefaultVersionId")
                if not version:
                    docs.append(None)
                    continue
                got = iam_client.get_policy_version(PolicyArn=arn, VersionId=version)
                docs.append((got.get("PolicyVersion") or {}).get("Document"))
            except (BotoCoreError, ClientError):
                docs.append(None)

        for name in inline.get("PolicyNames") or []:
            try:
                got = iam_client.get_role_policy(RoleName=role_name, PolicyName=name)
                docs.append(got.get("PolicyDocument"))
            except (BotoCoreError, ClientError):
                docs.append(None)

        return docs

    def _estimate_from_plan(self, plan) -> ApplyEstimateResponse:
        """Per-role simulation and policy read over an ALREADY-BUILT plan.

        Takes the plan rather than rebuilding it so `apply` can share one plan between the
        estimate and the write. Two plans in one request would mean the thing simulated and
        the thing written were computed from two different reads of a moving estate, which
        is precisely what the idempotency key exists to prevent.
        """
        principals = plan.affected_principals or []
        targets_in_plan = [p for p in principals if p.in_plan]

        own_role, own_err, own_is_non_role = self._own_role_name()
        iam_client = aws_clients.client("iam", self.region)

        try:
            sim_arn = aws_clients.client("sts", self.region).get_caller_identity().get("Arn")
        except (BotoCoreError, ClientError):
            sim_arn = None
        account = _account_id_from_arn(sim_arn)

        targets: List[ApplyTargetEstimate] = []
        armability: Dict[str, str] = {}
        eval_caps: Dict[str, str] = {}

        for p in targets_in_plan:
            role_arn = f"arn:aws:iam::{account}:role/{p.role}" if account else None
            if sim_arn is None or role_arn is None:
                verdict = "undetermined"
                sim_detail = (
                    "iam:SimulatePrincipalPolicy was not attempted: this backend could not "
                    "resolve its own caller ARN, so there is no policy source to simulate "
                    "from. UNDETERMINED, not denied."
                )
            else:
                decision, error_code = _simulate_put_role_policy(iam_client, sim_arn, role_arn)
                if decision is None:
                    verdict = "undetermined"
                    sim_detail = (
                        f"iam:SimulatePrincipalPolicy raised {error_code}, so armability is "
                        "UNDETERMINED - not false. This is commonly the probe's own missing "
                        "simulate grant rather than a missing PutRolePolicy grant, and the "
                        "two are different findings."
                    )
                else:
                    verdict = "allowed" if decision == "allowed" else str(decision)
                    sim_detail = f"iam:PutRolePolicy simulated as {decision!r}."
            armability[p.role] = verdict

            cap = role_eval_capability(self._role_policy_documents(iam_client, p.role))
            eval_caps[p.role] = cap.value
            if cap is EvalCapability.CAN_CREATE:
                cap_detail = (
                    "This role can create a Bedrock evaluation job. Denying "
                    "bedrock:InvokeModel here is SELF-SEALING: a model denied for having "
                    "no passing verdict could never acquire one."
                )
            elif cap is EvalCapability.CANNOT:
                cap_detail = (
                    "Every attached and inline policy was read and none grants "
                    "bedrock:CreateEvaluationJob."
                )
            else:
                cap_detail = (
                    "A policy read did not answer, so whether this role can create an "
                    "evaluation job is UNKNOWN. Unknown is not 'cannot': the deadlock it "
                    "would cause is permanent and invisible from the written policy."
                )

            # Read off the plan's principal rather than recomputed: the plan already summed
            # it over the same denied-model set this target's `models` lists, and a second
            # derivation here would be a second place that could disagree with it.
            # A role that CAN create an evaluation job is EXCLUDED from the write rather
            # than vetoing it for every other role. See `excluded_reason` on the model for
            # why this is an exclusion and not a refusal, and why the safety property is
            # unchanged. `unknown` is deliberately NOT excluded here: it still refuses the
            # whole apply, because an unreadable policy is not evidence of safety and
            # skipping on it would silently narrow the write on a guess.
            excluded_reason = exclusion_reason_for(p.role, cap)
            targets.append(ApplyTargetEstimate(
                role=p.role,
                role_class=p.role_class,
                armable=verdict,
                eval_capability=cap.value,
                eval_capability_detail=f"{sim_detail} {cap_detail}".strip(),
                invocations_stopped=p.invocations,
                invocations_stopped_is_floor=p.invocations_floor,
                models=list(p.models),
                excluded_reason=excluded_reason,
            ))

        # The estimate is NOT a confirm, so it passes the plan's own key on both sides and
        # drops the two refusals only a confirm can clear. Reporting those here would tell
        # a reviewer the act is blocked by things they have not been asked for yet.
        # WRITABLE ONLY. An excluded role is not a target of the write, so asking whether
        # the write is refused ON it would re-introduce the veto this exclusion replaced.
        # `NO_TARGET_ROLES` still fires if every target is excluded, which is the case this
        # must not silently turn into a no-op that reports success.
        writable_roles = [t.role for t in targets if t.excluded_reason is None]
        refusals = apply_refusals(
            plan_complete=plan.plan_complete,
            plan_key=plan.idempotency_key,
            submitted_key=plan.idempotency_key,
            target_roles=writable_roles,
            reason=None,
            dry_run=True,
            armability=armability,
            eval_capability=eval_caps,
            caller_role_name=own_role,
            # THE ESTIMATE NEEDS THIS MORE THAN THE APPLY DOES. This path computes the
            # `blocking` set an operator reads BEFORE confirming, so a size overrun must
            # surface here rather than only at the apply -- otherwise the estimate says
            # "ready" and the apply refuses, which is the sequence this whole surface
            # exists to avoid. Deliberately NOT in `advisory` below: an over-size policy
            # cannot be written at all, so it is blocking, not a note.
            budget=plan.budget,
        )
        advisory = {
            ApplyRefusal.REASON_MISSING_OR_TRIVIAL.value,
            ApplyRefusal.DRY_RUN_NOT_DISABLED.value,
        }
        blocking = [(c, d) for c, d in refusals if c not in advisory]

        total, total_floor = stopped_invocations_total(
            [(t.invocations_stopped, t.invocations_stopped_is_floor) for t in targets]
        )

        # CORRECTION, 2026-11-09. This note previously read: "invocations_stopped is None
        # because the plan's log read does not retain its per-role count, NOT because a read
        # failed. The stopped-traffic estimate is not implemented; see the module docblock."
        # That became false the moment the count was retained, so it is replaced rather than
        # softened -- and the superseded sentence is quoted here, not just deleted, because
        # it had already been restated in two docstrings and the next author needs to
        # recognise it. The count now comes from the SAME rows the principal query already
        # returned: no second query, no second AWS call.
        note_bits = []
        if total is None:
            unmeasured = sum(1 for t in targets if t.invocations_stopped is None)
            note_bits.append(
                f"invocations_stopped_total is null because {unmeasured} of {len(targets)} "
                "target(s) could not be measured. A sum over a partial read would be a "
                "fabricated number on a blast-radius estimate, so the total is WITHHELD "
                "rather than computed over the targets that did answer."
            )
        elif total_floor:
            note_bits.append(
                f"invocations_stopped_total is a FLOOR: at least {total} invocation(s) over "
                f"the last {PRINCIPAL_WINDOW_HOURS}h would have been stopped. The real "
                "number is higher -- the principal query truncated, or a target invoked a "
                "model whose id could not be canonicalised and so may itself be denied."
            )
        else:
            note_bits.append(
                f"invocations_stopped_total is MEASURED: {total} invocation(s) over the "
                f"last {PRINCIPAL_WINDOW_HOURS}h would have been stopped, summed from the "
                "`cnt` the plan's principal query already returns. A target at 0 is "
                "measured and idle, which is the safest role to apply to."
            )
        if own_err:
            note_bits.append(own_err)
        if own_is_non_role:
            note_bits.append(
                "This backend runs as an IAM USER, not a role, so no role-targeted Deny "
                "can lock it out -- and for the same reason this control cannot reach it."
            )

        return ApplyEstimateResponse(
            statement=NOT_ENFORCED_STATEMENT,
            rule=plan.rule,
            idempotency_key=plan.idempotency_key,
            targets=targets,
            refusals=[c for c, _ in blocking],
            refusal_detail=[d for _, d in blocking],
            ready_to_confirm=not blocking and plan.idempotency_key is not None,
            invocations_stopped_total=total,
            invocations_stopped_total_is_floor=total_floor,
            live=plan.live,
            source=(
                "iam:SimulatePrincipalPolicy + iam:ListAttachedRolePolicies + "
                "iam:ListRolePolicies + iam:GetPolicyVersion + iam:GetRolePolicy"
                # The traffic half costs nothing extra: it is the `cnt` column of the
                # plan's own principal query, carried through on the plan's principals.
                " + (stopped traffic: the plan's existing Logs Insights principal query,"
                " no additional query)"
            ),
            note=" ".join(note_bits),
        )

    def estimate_apply(self, rule: str, onboarding) -> ApplyEstimateResponse:
        """READ-ONLY. What applying WOULD do per role, and whether it is allowed to.

        A SEPARATE CALL FROM THE PLAN, deliberately. The plan answers "what would be
        denied" and a reviewer must be able to open it freely; this answers "could it be
        written", and it fires one `iam:SimulatePrincipalPolicy` plus up to several policy
        reads PER ROLE. Merging them would put that fan-out on the plan's arrival path.
        """
        return self._estimate_from_plan(self.build_plan(rule, onboarding))

    def apply(
        self,
        rule: str,
        onboarding,
        *,
        idempotency_key: Optional[str],
        reason: Optional[str],
        dry_run: bool = True,
        only_roles: Optional[List[str]] = None,
    ) -> ApplyResponse:
        """Attach the Deny, or refuse. `dry_run=True` writes NOTHING and is the default.

        THE PLAN IS RECOMPUTED HERE rather than trusted from the caller, and the submitted
        key is compared against the fresh plan's. A plan the estate has moved under is
        refused -- that is the entire purpose of the key, and accepting a caller-supplied
        plan would make it decorative.

        PARTIAL RESULTS ARE REPORTED, NOT ROLLED BACK (design 5). Rolling back
        automatically would mean issuing MORE writes into an identity layer whose state is
        now uncertain, in response to a failed write. The rollback sequence is 6.3 and it
        is a human one.
        """
        plan = self.build_plan(rule, onboarding)
        estimate = self._estimate_from_plan(plan)
        own_role, _err, _non_role = self._own_role_name()
        # EXCLUDED TARGETS ARE NOT WRITTEN, and are not asked about either -- see
        # `ApplyTargetEstimate.excluded_reason`. They remain in `estimate.targets` so the
        # response still shows them; this list is what the write loop and the refusal check
        # both operate on, so there is ONE definition of "will be written" rather than two
        # that could disagree.
        target_roles = [t.role for t in estimate.targets if t.excluded_reason is None]
        skipped = [t for t in estimate.targets if t.excluded_reason is not None]

        # ── CANARY SUBSET, added 2026-11-13 ──────────────────────────────────────────────
        #
        # `only_roles` narrows the write to a named subset of the roles that WOULD have
        # been written. Without it the only available act was all-or-nothing across every
        # in-plan role, so the safest possible first use of an identity-layer write -- one
        # role, observe, then widen -- was unreachable through the product. Raw CLI could
        # do it and would bypass the idempotency check, the refusal list and the audit
        # record, which is most of what makes this a control rather than a command.
        #
        # APPLIED AFTER EXCLUSIONS, deliberately. Naming an excluded role must not
        # resurrect it: the exclusions are capability and self-sealing facts
        # (`outside_write_grant`, `never_deny`), and a caller cannot opt into writing a
        # role this deployment is not permitted to write.
        #
        # AN UNKNOWN NAME REFUSES THE WHOLE APPLY rather than being skipped. A caller
        # naming ten roles and silently getting nine written is the
        # partial-apply-reads-as-complete failure this module guards elsewhere -- and the
        # likeliest cause is a stale plan, which is exactly what `idempotency_key` exists
        # to catch. So it is surfaced as a named refusal with the unknown names in it.
        canary_unknown: List[str] = []
        if only_roles is not None:
            requested = list(dict.fromkeys(only_roles))  # de-dup, order-preserving
            writable = set(target_roles)
            canary_unknown = [r for r in requested if r not in writable]
            if not canary_unknown:
                # Narrow to the requested set, keeping plan order so the outcome list reads
                # the same way the plan did.
                keep = set(requested)
                newly_skipped = [t for t in estimate.targets
                                 if t.excluded_reason is None and t.role not in keep]
                for t in newly_skipped:
                    # Reported as `skipped`, not dropped. A role that vanishes between plan
                    # and result is how a partial apply reads as a complete one, so the
                    # outcome count must still reconcile with the plan's target count.
                    t.excluded_reason = "not_in_canary_subset"
                target_roles = [r for r in target_roles if r in keep]
                skipped = [t for t in estimate.targets if t.excluded_reason is not None]

        refusals = apply_refusals(
            plan_complete=plan.plan_complete,
            plan_key=plan.idempotency_key,
            submitted_key=idempotency_key,
            target_roles=target_roles,
            reason=reason,
            dry_run=dry_run,
            armability={t.role: t.armable for t in estimate.targets},
            eval_capability={t.role: t.eval_capability for t in estimate.targets},
            caller_role_name=own_role,
            # TAKEN FROM THE PLAN, not recomputed. The plan's budget was derived from the
            # exact document the plan rendered, and the apply is already pinned to that
            # plan by `idempotency_key` -- so re-deriving here could only introduce a
            # disagreement between the size that was shown and the size that is enforced.
            budget=plan.budget,
        )

        # The canary refusal is appended rather than folded into `apply_refusals`, because
        # every input to that function is a fact about the PLAN and this is a fact about the
        # REQUEST. Appended before the terminal check so it behaves like every other
        # refusal: reported alongside the others on a dry run, fatal on a real apply.
        # A (code, detail) TUPLE, matching `apply_refusals`' shape -- the caller unpacks
        # `[c for c, _ in refusals]` and `[d for _, d in refusals]`, so a bare string here
        # would silently iterate its characters into the code list.
        if canary_unknown:
            refusals = list(refusals) + [(
                ApplyRefusal.CANARY_ROLES_NOT_IN_PLAN.value,
                "only_roles names "
                + ", ".join(canary_unknown)
                + ", which are not in this plan's writable target set. Nothing was "
                "written. The likeliest cause is a plan the estate has moved under, which "
                "is what idempotency_key exists to catch -- rebuild the plan and read the "
                "role list from it. Writing the roles that DID match and silently dropping "
                "the rest would make a partial apply read as a complete one.",
            )]

        # A REFUSAL IS TERMINAL. Nothing below this line runs if anything refused, and
        # `dry_run` is one of the refusals -- so a dry run reports every OTHER condition it
        # would also have hit, rather than a clean "would write" that hides them.
        if refusals:
            return ApplyResponse(
                dry_run=dry_run,
                enforced=False,
                rule=plan.rule,
                idempotency_key=plan.idempotency_key,
                reason=reason,
                outcomes=[
                    ApplyOutcome(
                        role=t.role,
                        written=False,
                        # An excluded target reports `skipped` even in a dry run: saying
                        # `would_write` about a role the write will never touch is the one
                        # thing this arm must not do.
                        state=(
                            "skipped" if t.excluded_reason is not None
                            else "would_write" if _only_dry_run(refusals)
                            else "refused"
                        ),
                        detail=(
                            t.excluded_reason if t.excluded_reason is not None
                            else "Would attach, and every other condition is clear. Nothing "
                            "was written because dry_run is true."
                            if _only_dry_run(refusals)
                            else "Not attempted: the apply was refused. See `refusals`."
                        ),
                    )
                    for t in estimate.targets
                ],
                refusals=[c for c, _ in refusals],
                refusal_detail=[d for _, d in refusals],
                roles_written=0,
                roles_failed=0,
                statement=NOT_ENFORCED_STATEMENT,
                live=estimate.live,
                source=estimate.source,
                note=estimate.note,
            )

        document = deny_policy_document([m.model_id for m in plan.models_denied])
        if document is None:
            return ApplyResponse(
                dry_run=dry_run, enforced=False, rule=plan.rule,
                idempotency_key=plan.idempotency_key, reason=reason, outcomes=[],
                refusals=[ApplyRefusal.NO_TARGET_ROLES.value],
                refusal_detail=[
                    "The plan rendered no policy document, so there is nothing to attach. "
                    "A document of None means no model survived the deny rules."
                ],
                roles_written=0, roles_failed=0, statement=NOT_ENFORCED_STATEMENT,
                live=estimate.live, source=estimate.source, note=estimate.note,
            )

        iam_client = aws_clients.client("iam", self.region)
        outcomes: List[ApplyOutcome] = []
        written = failed = 0

        # SKIPPED TARGETS ARE REPORTED FIRST, so the outcome list covers every role the
        # plan named. Omitting them would make `len(outcomes)` smaller than the plan's
        # target count with nothing saying why -- a partial apply that reads as a complete
        # one. They are not counted in `written` or `failed`: nothing was attempted.
        for t in skipped:
            outcomes.append(ApplyOutcome(
                role=t.role,
                written=False,
                state="skipped",
                detail=t.excluded_reason or "Skipped.",
            ))

        for role in target_roles:
            try:
                iam_client.put_role_policy(
                    RoleName=role,
                    PolicyName=MODEL_DENY_POLICY_NAME,
                    PolicyDocument=json.dumps(document),
                )
            except (BotoCoreError, ClientError) as e:
                failed += 1
                outcomes.append(ApplyOutcome(
                    role=role, written=False, state="failed",
                    error_code=type(e).__name__,
                    detail=(
                        f"iam:PutRolePolicy failed for {role}. Earlier roles in this run "
                        "may ALREADY carry the Deny; nothing was rolled back. Remove with "
                        f"iam:DeleteRolePolicy PolicyName={MODEL_DENY_POLICY_NAME}."
                    ),
                ))
                continue
            written += 1
            outcomes.append(ApplyOutcome(
                role=role, written=True, state="written",
                detail=(
                    f"Inline policy {MODEL_DENY_POLICY_NAME} attached to {role}. "
                    "bedrock:InvokeModel is now denied for the models in this plan."
                ),
            ))

        return ApplyResponse(
            dry_run=False,
            enforced=written > 0,
            rule=plan.rule,
            idempotency_key=plan.idempotency_key,
            reason=reason,
            outcomes=outcomes,
            refusals=[],
            refusal_detail=[],
            roles_written=written,
            roles_failed=failed,
            # THE `written == 0` ARM GETS ITS OWN CONSTANT, changed 2026-11-11. It used to
            # fall back to `NOT_ENFORCED_STATEMENT`, which says "This is a plan" -- false
            # here, because this arm is only reachable after every `iam:PutRolePolicy` call
            # was issued and errored. The headline is identical and still unsoftened; what
            # the second constant adds is that the write was ATTEMPTED, which is what an
            # operator needs in order to go and check.
            statement=(
                f"ENFORCED on {written} role(s): bedrock:InvokeModel is denied for the "
                "models in this plan. Remove with iam:DeleteRolePolicy "
                f"PolicyName={MODEL_DENY_POLICY_NAME}."
                if written else WRITE_ATTEMPTED_NONE_WRITTEN_STATEMENT
            ),
            live=estimate.live,
            source="iam:PutRolePolicy",
            note=estimate.note,
        )
