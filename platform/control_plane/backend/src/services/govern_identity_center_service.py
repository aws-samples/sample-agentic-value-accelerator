"""Resolve declared AI owners against the IAM Identity Center directory — HKMA ART A.2.

See models/govern_accountability.py for the full rationale, the three-state contract and
the personal-data rule. This module is the measurement.

── OPERATION AND MEMBER NAMES, VERIFIED ─────────────────────────────────────────────────

Every operation and every member below was checked against the INSTALLED botocore
(1.43.108) before being relied on, by enumerating the service models rather than by
recall — guessing here produces a probe that silently reports zero, which is the exact
failure this measurement exists to expose.

  sso-admin        (api 2020-07-20) ListInstances, DescribeInstance, ListPermissionSets,
                   ListAccountsForProvisionedPermissionSet, ListAccountAssignments
  identitystore    (api 2020-06-15) ListUsers, ListGroups
  cloudtrail       LookupEvents

Response members, verified live on 2026-10-23 as well as against the model:
  ListInstances  -> Instances[].{InstanceArn, IdentityStoreId, OwnerAccountId,
                                 CreatedDate, Status}
  ListUsers      -> Users[].{UserId, UserName, DisplayName, Name{GivenName, FamilyName},
                             Emails[].{Value, Type, Primary}, IdentityStoreId}
  ListGroups     -> Groups[].{GroupId, DisplayName, IdentityStoreId, ...}
  ListAccountAssignments -> AccountAssignments[].{AccountId, PermissionSetArn,
                                                  PrincipalId, PrincipalType}

Two names that are NOT used, and why:
  * `identitystore:DescribeUser` is deliberately not called. ListUsers already returns
    every member DescribeUser would (verified against the model: the output shapes are
    the same), so a per-user describe would be an N+1 fan-out over personal data that
    buys nothing. The cap-and-deadline rule therefore has nothing to bound here; what it
    would have protected is instead removed.
  * `sso-admin:ListRegions` exists in botocore 1.43.108 (multi-region Identity Center)
    but is NOT used: it requires an instance ARN, so it cannot help DISCOVER the region
    an instance lives in, which is the only region question this module has. It is also
    absent from the installed AWS CLI, so it could not be cross-checked by hand.
"""

from __future__ import annotations

import json
import logging
import re
import time
from typing import Dict, List, Optional, Set, Tuple

import boto3
from botocore.config import Config as BotoConfig
from botocore.exceptions import BotoCoreError, ClientError

from core.region_config import control_region, get_governed_regions
from core.security_utils import mask_account_id, mask_arn_in_text
from core.ttl_cache import get_or_load
from core import aws_clients
from models.govern_accountability import (
    AccountabilityAttributionResponse,
    DirectoryLimb,
    InvocationAttributionLimb,
    OwnershipLimb,
)

logger = logging.getLogger(__name__)

_TTL = 900  # 15 min. A directory and a fleet's declared owners both move slowly.

# Timeouts ONLY.
#
# Do NOT add `retries={"max_attempts": 1}`. `max_attempts` counts RETRIES, not attempts,
# so 1 disables botocore's adaptive retry entirely — measured on this backend 2026-10-23,
# that turned a working read into a ThrottlingException degrade. With no `config` at all
# botocore defaults to 60s connect / 60s read with 5 attempts, and this service probes up
# to three regions plus a permission-set fan-out, so an unbounded call could dominate the
# whole request. Timeouts bound each call; the deadlines below bound each walk.
_BOTO_CFG = BotoConfig(
    connect_timeout=5,
    read_timeout=20,
    # mode set EXPLICITLY. The default is legacy, and while legacy DOES retry this API
    # (sso-admin returns `ThrottlingException` at HTTP 400, which legacy's `_retry.json`
    # `throttling_exception` rule matches - measured 5 attempts / RetryAttempts=4 on
    # botocore 1.43.118), standard adds the retry QUOTA. That is what matters for the walk
    # below: it is multiplicative (permission sets x accounts), so without a shared quota
    # every one of hundreds of calls retries four times independently and the retries
    # themselves become the load that sustains the throttle.
    #
    # `max_attempts` IS RETRIES, NOT ATTEMPTS: this resolves to `total_max_attempts: 6`,
    # verified. Never set it to 1 - that means one retry and has already broken a working
    # read in this repo.
    retries={"mode": "standard", "max_attempts": 5},
)

# ── IDENTITY CENTER PAGE SIZE: 100 IS THE DOCUMENTED MAXIMUM ─────────────────────────
#
# Every sso-admin list operation this file pages caps MaxResults at 100 - read off the
# botocore service model on 1.43.118, which is generated from the service's own API spec:
#
#     sso-admin:ListPermissionSets.MaxResults                        min=1 max=100
#     sso-admin:ListAccountsForProvisionedPermissionSet.MaxResults   min=1 max=100
#     sso-admin:ListAccountAssignments.MaxResults                    min=1 max=100
#
# None of the three paginators passed a page size, so the service chose - and a service
# that chooses does not choose its maximum. That is the same defect that turned the
# Service Quotas capacity read into 281 requests instead of 59.
#
# IT COMPOUNDS WORSE HERE THAN ANYWHERE ELSE IN GOVERN, because the walk is NESTED and
# MULTIPLICATIVE: for each permission set, list the accounts it is provisioned to, then
# for each (permission set, account) pair walk the assignments. An undersized page is
# therefore multiplied by permission-sets x accounts rather than paid once. At the
# _PERMISSION_SET_CAP of 200 and a modest 50 accounts that is 10,000 inner walks, and the
# page size multiplies every one of them.
#
# NO BULK OPERATION EXISTS to flatten the nesting. Checked against the service model:
# `ListAccountAssignments` requires BOTH `AccountId` and `PermissionSetArn`, so there is no
# "all assignments for this instance" call to replace the pair loop.
# `ListAccountAssignmentsForPrincipal` exists but pivots on a principal, which is a third
# axis this surface does not have and would not reduce. The nesting is the floor; the page
# size and the fan-out discipline were the defects.
_SSO_PAGE_SIZE = 100

# Count caps. Each is paired with a wall-clock deadline because a cap alone does not bound
# latency — 2000 users is 20 pages, and 20 slow pages is still a timeout.
_USER_CAP = 2000
_GROUP_CAP = 2000
_PERMISSION_SET_CAP = 200
# 45s, not 20s. Measured 2026-10-23: the whole directory read takes 8.8s against a warm
# botocore model cache, but on the FIRST call in a freshly recreated container it exceeded
# 20s — building the first sso-admin and identitystore clients loads their service models
# from disk. At 20s the budget expired before the assignment walk, which published a
# truncation warning and an assignment count of 0 on an account that has one assignment.
# Both were artifacts of the budget rather than measurements. The handler is sync and runs
# in a threadpool, so a 45s worst case bounds a worker, not the event loop.
_DIRECTORY_BUDGET_S = 45.0
_ASSIGNMENT_BUDGET_S = 12.0

# CloudTrail sample. Bounded hard: LookupEvents is slow and this limb only needs to answer
# a structural yes/no, not to inventory the account.
_CT_SOURCES = ("bedrock.amazonaws.com", "bedrock-agentcore.amazonaws.com")
_CT_SAMPLE_CAP = 200
_CT_BUDGET_S = 20.0

#: Markers that identify an IAM Identity Center principal in a CloudTrail userIdentity.
#: Read defensively off free-form event JSON — see InvocationAttributionLimb's docstring
#: for why these cannot be verified against the botocore model.
_SSO_ROLE_MARKER = "AWSReservedSSO_"

_WS = re.compile(r"\s+")


def _norm(value: Optional[str]) -> Optional[str]:
    """Normalize a join key: casefold + collapse whitespace. Returns None for empty.

    Both `None` and `""` must normalize to None, because the create and update models for
    a use case default differently (`""` vs `None`) and both empties are present in the
    stored data. An empty owner is UNMEASURABLE, so letting `""` through as a key would
    silently make every ownerless agent match every other ownerless agent.

    Deliberately NOT a fuzzy normalizer. No punctuation stripping, no token sorting, no
    initialisms: the only transformations are the two that are safe to call identity-
    preserving. Anything more would start manufacturing matches.
    """
    if not value:
        return None
    out = _WS.sub(" ", str(value)).strip().casefold()
    return out or None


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

    `mask_account_id` is applied as well as `mask_arn_in_text` because mask_arn keeps only
    the segment after the final colon, which on several ARN shapes discards the account id
    rather than the resource — so the ARN masker alone can leave an account id in free
    text. Identity Center errors quote instance and identity-store ARNs readily.
    """
    return mask_account_id(mask_arn_in_text(str(e))) or "unavailable"


class GovernIdentityCenterService:
    """Measures whether declared AI ownership resolves to a real directory identity.

    `region` is a FALLBACK ONLY and is not where the directory is read from. Identity
    Center's region is DISCOVERED (see `_candidate_regions`), because the wrong region
    returns an empty instance list rather than an error.
    """

    def __init__(self, region: str = "us-east-1"):
        self.region = region

    # -- clients ---------------------------------------------------------------------
    # Built per call rather than memoised per instance because each probes a DIFFERENT
    # region; a single cached client would pin the first region probed. Overridable by
    # name in tests (svc._sso_admin = lambda region: stub), which is the house injection
    # pattern — see tests/test_govern_scp_truncation.py.

    def _sso_admin(self, region: str):
        return aws_clients.client("sso-admin", region, config=_BOTO_CFG)

    def _identitystore(self, region: str):
        return aws_clients.client("identitystore", region, config=_BOTO_CFG)

    def _cloudtrail(self, region: str):
        return aws_clients.client("cloudtrail", region, config=_BOTO_CFG)

    def _candidate_regions(self) -> List[str]:
        """Regions to probe for an Identity Center instance, most likely first.

        Order is tier 2 (the governed AI estate) → tier 1 (the control plane) → us-east-1.
        Identity Center belongs to none of those tiers: it is an organization-level
        directory enabled in exactly one region of the payer account, and
        core/region_config.py has no entry for it precisely because it is not configured
        anywhere in this deployment. Rather than add a fourth tier or guess, the region is
        discovered and REPORTED, so the answer carries its own provenance.

        us-east-1 is the documented last resort, not a default: it is where Identity
        Center is most commonly enabled and where it is enabled on the reference account.
        It is appended rather than prepended so a deployment that states its governed
        region is honoured first.
        """
        candidates = list(get_governed_regions()) + [control_region(), "us-east-1"]
        seen: Set[str] = set()
        out: List[str] = []
        for r in candidates:
            r = (r or "").strip()
            if r and r not in seen:
                seen.add(r)
                out.append(r)
        return out

    # -- limb 1: the directory -------------------------------------------------------

    def _measure_directory(self) -> Tuple[DirectoryLimb, Dict[str, str]]:
        """Find the Identity Center instance, count the directory, and build match keys.

        Returns (limb, match_keys) where match_keys maps a normalized directory key to
        "user" or "group". The keys are derived from personal data and NEVER published;
        only `len(match_keys)` reaches the wire, as `match_keys_available`.
        """
        candidates = self._candidate_regions()
        deadline = time.monotonic() + _DIRECTORY_BUDGET_S
        unreadable = 0
        notes: List[str] = []

        # Regions ACTUALLY attempted, not the candidate list. The probe stops at the first
        # region returning an instance, so publishing the candidates as `regions_probed`
        # would claim a region had been checked and found empty when it was never asked —
        # which is the same silent-empty confusion this whole limb exists to avoid.
        regions: List[str] = []
        instance_region: Optional[str] = None
        identity_store_id: Optional[str] = None
        instances_total: Optional[int] = None
        any_region_answered = False

        for region in candidates:
            if time.monotonic() >= deadline:
                notes.append(
                    f"Region probe stopped at the {_DIRECTORY_BUDGET_S:.0f}s deadline after "
                    f"{len(regions)} of {len(candidates)} candidate region(s); an "
                    "instance may exist in a region that was not reached."
                )
                break
            regions.append(region)
            try:
                resp = self._sso_admin(region).list_instances()
            except (ClientError, BotoCoreError) as e:
                unreadable += 1
                logger.info("sso-admin:ListInstances failed in %s: %s", region, _safe_err(e))
                continue

            any_region_answered = True
            instances = resp.get("Instances", []) or []
            if instances:
                instance_region = region
                instances_total = len(instances)
                # First ACTIVE instance; fall back to the first at all so a PROVISIONING
                # directory is still reported rather than silently dropped.
                chosen = next(
                    (i for i in instances if (i.get("Status") or "") == "ACTIVE"), instances[0]
                )
                identity_store_id = chosen.get("IdentityStoreId")
                break

        if not any_region_answered:
            # Every candidate region errored. This is UNMEASURED, not an account without a
            # directory — the whole point of the three-state contract.
            return (
                DirectoryLimb(
                    measured=False,
                    instance_present=False,
                    regions_probed=regions,
                    regions_unreadable=unreadable,
                    note=(
                        f"IAM Identity Center could not be read in any of "
                        f"{len(regions)} candidate region(s) ({', '.join(regions)}). "
                        "sso-admin:ListInstances is required. Ownership is UNMEASURABLE, "
                        "not zero-resolvable."
                        + (" · " + " · ".join(notes) if notes else "")
                    ),
                ),
                {},
            )

        if not instance_region or not identity_store_id:
            # Measured, and the measured answer is "no directory here". Legitimate.
            return (
                DirectoryLimb(
                    measured=True,
                    instance_present=False,
                    regions_probed=regions,
                    regions_unreadable=unreadable,
                    instances_total=0,
                    note=(
                        f"No IAM Identity Center instance in any probed region "
                        f"({', '.join(regions)}). This is a measured zero: the account has "
                        "no directory to resolve an owner against, so ownership is "
                        "UNMEASURABLE rather than unresolvable."
                        + (" · " + " · ".join(notes) if notes else "")
                    ),
                ),
                {},
            )

        match_keys: Dict[str, str] = {}
        cap_hit: List[str] = []

        users_total = self._count_users(instance_region, identity_store_id, match_keys, deadline)
        if users_total is not None and users_total >= _USER_CAP:
            cap_hit.append(f"{_USER_CAP} users")
        groups_total = self._count_groups(instance_region, identity_store_id, match_keys, deadline)
        if groups_total is not None and groups_total >= _GROUP_CAP:
            cap_hit.append(f"{_GROUP_CAP} groups")

        ps_total, assignments_total, assignment_failures, ps_truncated = self._count_assignments(
            instance_region, deadline
        )
        truncated = bool(cap_hit) or ps_truncated

        # Cap and deadline are reported as DIFFERENT causes. Collapsing them into "a cap or
        # a deadline" was actively misleading against the live account: a 2-user directory
        # carried a note naming a 2000-user cap, which reads as an enormous directory
        # truncated rather than as a slow cold start.
        if cap_hit:
            notes.append(
                f"A directory walk stopped at a cap ({' / '.join(cap_hit)}), so every count "
                "here is a FLOOR rather than a total."
            )
        if ps_truncated and not cap_hit:
            notes.append(
                f"The permission-set / assignment walk stopped early (cap "
                f"{_PERMISSION_SET_CAP}, budget {_ASSIGNMENT_BUDGET_S:.0f}s within an overall "
                f"{_DIRECTORY_BUDGET_S:.0f}s directory budget), so the permission-set and "
                "assignment counts are floors. The user and group counts above are unaffected."
            )
        if assignments_total is None and ps_total:
            notes.append(
                f"{ps_total} permission set(s) exist but none was walked before the budget "
                "expired, so account_assignments_total is UNMEASURED (null) rather than 0 — "
                "0 would assert that no principal is bound to any account."
            )
        if unreadable:
            notes.append(
                f"{unreadable} candidate region(s) could not be read before the instance was "
                "found; the counts are from the region that answered."
            )
        if assignment_failures:
            notes.append(
                f"{assignment_failures} permission set(s) failed their assignment walk and "
                "contribute no assignments, so account_assignments_total is a floor."
            )
        if users_total == 0:
            notes.append(
                "The directory is present but holds zero users — a measured result, and one "
                "that makes every declared owner unresolvable by construction."
            )

        return (
            DirectoryLimb(
                measured=True,
                instance_present=True,
                instance_region=instance_region,
                regions_probed=regions,
                regions_unreadable=unreadable,
                instances_total=instances_total,
                users_total=users_total,
                groups_total=groups_total,
                permission_sets_total=ps_total,
                account_assignments_total=assignments_total,
                assignment_failures=assignment_failures,
                truncated=truncated,
                match_keys_available=len(match_keys),
                note=" · ".join(notes) if notes else None,
            ),
            match_keys,
        )

    def _count_users(
        self, region: str, store_id: str, match_keys: Dict[str, str], deadline: float
    ) -> Optional[int]:
        """Count users and harvest their join keys. Returns None when the read failed.

        Every key derived here is personal data. It is added to an in-memory dict, used
        for equality, and discarded when the request ends. Nothing is logged.
        """
        try:
            total = 0
            paginator = self._identitystore(region).get_paginator("list_users")
            for page in paginator.paginate(
                IdentityStoreId=store_id, PaginationConfig={"MaxItems": _USER_CAP}
            ):
                for u in page.get("Users", []) or []:
                    total += 1
                    for key in (
                        _norm(u.get("UserName")),
                        _norm(u.get("DisplayName")),
                    ):
                        if key:
                            match_keys.setdefault(key, "user")
                    name = u.get("Name") or {}
                    given, family = name.get("GivenName"), name.get("FamilyName")
                    if given and family:
                        full = _norm(f"{given} {family}")
                        if full:
                            match_keys.setdefault(full, "user")
                    for email in u.get("Emails") or []:
                        key = _norm(email.get("Value"))
                        if key:
                            match_keys.setdefault(key, "user")
                if time.monotonic() >= deadline:
                    break
            return total
        except (ClientError, BotoCoreError) as e:
            logger.info("identitystore:ListUsers failed in %s: %s", region, _safe_err(e))
            return None

    def _count_groups(
        self, region: str, store_id: str, match_keys: Dict[str, str], deadline: float
    ) -> Optional[int]:
        """Count groups and harvest display names as join keys. None when the read failed.

        Group display names are a weaker form of accountability than a person and are
        tagged "group" so `resolved_to_group` can report them separately — see
        OwnershipLimb.resolved_to_group. `setdefault` means a name that is both a user key
        and a group name stays attributed to the USER, which is the stronger claim.
        """
        try:
            total = 0
            paginator = self._identitystore(region).get_paginator("list_groups")
            for page in paginator.paginate(
                IdentityStoreId=store_id, PaginationConfig={"MaxItems": _GROUP_CAP}
            ):
                for g in page.get("Groups", []) or []:
                    total += 1
                    key = _norm(g.get("DisplayName"))
                    if key:
                        match_keys.setdefault(key, "group")
                if time.monotonic() >= deadline:
                    break
            return total
        except (ClientError, BotoCoreError) as e:
            logger.info("identitystore:ListGroups failed in %s: %s", region, _safe_err(e))
            return None

    def _count_assignments(
        self, region: str, outer_deadline: float
    ) -> Tuple[Optional[int], Optional[int], int, bool]:
        """Count permission sets and their account assignments.

        Returns (permission_sets, assignments, failures, truncated).

        ListAccountAssignments takes no cap and is one paginated walk PER
        (permission set x account), so this is an unbounded N+1 that can dominate the
        request. Bounded by both a count cap and its own wall-clock budget, and per-set
        failures are COUNTED rather than collapsed into zero assignments — the pattern
        `_load_scp_policies` in govern_governance_service.py established for exactly this
        shape. Past the budget the walk stops and `truncated` makes the total a floor.
        """
        client = self._sso_admin(region)
        try:
            instances = client.list_instances().get("Instances", []) or []
            if not instances:
                return None, None, 0, False
            instance_arn = instances[0].get("InstanceArn")
            if not instance_arn:
                return None, None, 0, False
        except (ClientError, BotoCoreError) as e:
            logger.info("sso-admin:ListInstances re-read failed in %s: %s", region, _safe_err(e))
            return None, None, 0, False

        ps_arns: List[str] = []
        truncated = False
        try:
            paginator = client.get_paginator("list_permission_sets")
            page_iter = paginator.paginate(
                InstanceArn=instance_arn,
                # PageSize is the operation's documented maximum (100). See
                # _SSO_PAGE_SIZE: omitting it let the service choose, and the choice is
                # then multiplied by the nested walk below.
                PaginationConfig={
                    "MaxItems": _PERMISSION_SET_CAP, "PageSize": _SSO_PAGE_SIZE
                },
            )
            for page in page_iter:
                ps_arns.extend(page.get("PermissionSets", []) or [])
            # botocore's own statement that it stopped early because of MaxItems rather
            # than because the service ran out of pages. Preferred over comparing len()
            # against the cap, which cannot tell an account holding exactly _PERMISSION_SET_CAP
            # sets (not truncated) from one holding more (truncated).
            truncated = page_iter.resume_token is not None
        except (ClientError, BotoCoreError) as e:
            logger.info("sso-admin:ListPermissionSets failed in %s: %s", region, _safe_err(e))
            return None, None, 0, False

        deadline = min(time.monotonic() + _ASSIGNMENT_BUDGET_S, outer_deadline)
        assignments = 0
        failures = 0
        sets_walked = 0
        for ps_arn in ps_arns:
            if time.monotonic() >= deadline:
                truncated = True
                break
            sets_walked += 1
            try:
                acct_pages = client.get_paginator(
                    "list_accounts_for_provisioned_permission_set"
                ).paginate(
                    InstanceArn=instance_arn,
                    PermissionSetArn=ps_arn,
                    PaginationConfig={"PageSize": _SSO_PAGE_SIZE},
                )
                account_ids: List[str] = []
                for ap in acct_pages:
                    account_ids.extend(ap.get("AccountIds", []) or [])

                for account_id in account_ids:
                    if time.monotonic() >= deadline:
                        truncated = True
                        break
                    # The innermost walk, and the one where PageSize pays most: it runs
                    # once per (permission set x account) pair, so the page size is
                    # multiplied by the product rather than paid once.
                    a_pages = client.get_paginator("list_account_assignments").paginate(
                        InstanceArn=instance_arn,
                        AccountId=account_id,
                        PermissionSetArn=ps_arn,
                        PaginationConfig={"PageSize": _SSO_PAGE_SIZE},
                    )
                    for a_page in a_pages:
                        assignments += len(a_page.get("AccountAssignments", []) or [])
            except (ClientError, BotoCoreError) as e:
                # Was going to be logger.debug, which is off in every deployed
                # configuration — so a systematic denial here would leave a zero with no
                # trace anywhere. Counted and disclosed in the note instead.
                failures += 1
                logger.info(
                    "sso-admin assignment walk failed for one permission set in %s: %s",
                    region,
                    _safe_err(e),
                )

        if ps_arns and sets_walked == 0:
            # The budget expired before a single permission set was walked, so NOTHING was
            # counted. Returning the initialised 0 here was a real defect, caught against
            # the live account on 2026-10-23: a cold container published
            # `account_assignments_total: 0` for a directory that has one assignment, which
            # asserts "no principal is bound to any account" from a read that never ran.
            # None is the only honest value — unmeasured, not zero.
            return len(ps_arns), None, failures, True

        return len(ps_arns), assignments, failures, truncated

    # -- limb 2: the ownership join --------------------------------------------------

    def _fleet_agents(self) -> Tuple[Optional[List[dict]], Optional[str]]:
        """Read the whole governed fleet. Returns (agents, error_note).

        Calls `GovernFleetService._fetch_all_agents()`, which is private, and does so
        deliberately: it is the ONLY whole-fleet producer in that service. The public
        `get_exceptions()` is a bounded, filtered attention QUEUE — on the reference
        estate all 38 agents happen to need attention, so it currently returns the whole
        fleet by coincidence, and building a denominator on that coincidence would make
        this measurement silently wrong the moment one agent stops needing attention.

        Imported inside the function to keep the module import graph acyclic and to keep a
        slow fleet import off this module's import path.
        """
        try:
            from services.govern_fleet_service import GovernFleetService

            agents, live, source_note, _prov = GovernFleetService(
                region=self.region
            )._fetch_all_agents()
            if not live:
                return None, (
                    "The governed fleet could not be read "
                    f"({mask_account_id(mask_arn_in_text(source_note or 'unavailable'))}), "
                    "so ownership is UNMEASURABLE rather than zero-resolvable."
                )
            return list(agents or []), None
        except Exception as e:  # noqa: BLE001 - a fleet failure must degrade, never 500
            logger.info("Fleet read failed for the ownership join: %s", _safe_err(e))
            return None, (
                f"The governed fleet could not be read ({_safe_err(e)}), so ownership is "
                "UNMEASURABLE rather than zero-resolvable."
            )

    def _measure_ownership(self, match_keys: Dict[str, str]) -> OwnershipLimb:
        """Join each agent's declared owners against the directory keys. Three states.

        The join is EXACT on a normalized key. There is no heuristic, and that is the
        design: see models/govern_accountability.py. A role title ("Head of Security
        Operations") or a team name ("AI Platform Engineering") will never equal a
        person's name or email address, so on an estate that declares ownership at
        department granularity the measured answer is 0 resolvable — and publishing that
        number is the deliverable.
        """
        agents, fleet_err = self._fleet_agents()

        if agents is None or not match_keys:
            # A join needs two sides. Missing either leaves every agent UNMEASURABLE —
            # explicitly None rather than 0 on every count, so a failed read can never be
            # read as "we looked and found none".
            reasons: List[str] = []
            if fleet_err:
                reasons.append(fleet_err)
            if not match_keys:
                reasons.append(
                    "No directory match keys are available (no readable IAM Identity Center "
                    "directory), so no owner string can be resolved either way and every "
                    "agent is UNMEASURABLE rather than zero-resolvable."
                )
            total = len(agents) if agents is not None else None
            return OwnershipLimb(
                measured=False,
                fleet_total=total,
                owner_unmeasurable=total,
                technical_owner_unmeasurable=total,
                note=" · ".join(reasons) or "Ownership could not be measured.",
            )

        fleet_total = len(agents)
        counts = {
            "owner": {"declared": 0, "resolvable": 0, "not_resolvable": 0},
            "technical_owner": {"declared": 0, "resolvable": 0, "not_resolvable": 0},
        }
        resolved_to_user = 0
        resolved_to_group = 0
        distinct_values: Set[str] = set()

        for agent in agents:
            for field in ("owner", "technical_owner"):
                key = _norm(agent.get(field))
                if key is None:
                    # No owner declared. UNMEASURABLE — a different finding from an
                    # unresolvable one, already counted by FleetSummary.ownerless, and
                    # counting it as a failure here would double-charge it.
                    continue
                counts[field]["declared"] += 1
                distinct_values.add(key)
                kind = match_keys.get(key)
                if kind is None:
                    counts[field]["not_resolvable"] += 1
                else:
                    counts[field]["resolvable"] += 1
                    if kind == "group":
                        resolved_to_group += 1
                    else:
                        resolved_to_user += 1

        o, t = counts["owner"], counts["technical_owner"]
        o_measured = o["resolvable"] + o["not_resolvable"]
        t_measured = t["resolvable"] + t["not_resolvable"]

        notes: List[str] = []
        if o["not_resolvable"]:
            notes.append(
                f"{o['not_resolvable']} of {o_measured} declared business owner(s) match no "
                f"identity in the {len(match_keys)}-key directory. Matching is exact on "
                "username, display name, given+family name, email address or group name — no "
                "heuristic links a role title to a person, and none is applied."
            )
        if o_measured == 0:
            notes.append(
                f"No agent declares a business owner, so all {fleet_total} are unmeasurable "
                "against the directory. HKMA Principle A.2 requires one per deployed use case."
            )
        unmeasurable = fleet_total - o_measured
        if unmeasurable:
            notes.append(
                f"{unmeasurable} of {fleet_total} agent(s) declare no business owner at all and "
                "are excluded from both the numerator and the denominator above."
            )

        return OwnershipLimb(
            measured=True,
            fleet_total=fleet_total,
            owner_declared=o["declared"],
            owner_resolvable=o["resolvable"],
            owner_not_resolvable=o["not_resolvable"],
            owner_unmeasurable=fleet_total - o_measured,
            owner_measured=o_measured,
            technical_owner_declared=t["declared"],
            technical_owner_resolvable=t["resolvable"],
            technical_owner_not_resolvable=t["not_resolvable"],
            technical_owner_unmeasurable=fleet_total - t_measured,
            technical_owner_measured=t_measured,
            resolved_to_user=resolved_to_user,
            resolved_to_group=resolved_to_group,
            distinct_owner_values=len(distinct_values),
            note=" · ".join(notes) if notes else None,
        )

    # -- limb 3: can an invocation be tied to a human? -------------------------------

    def _measure_invocation_attribution(self, region: str) -> InvocationAttributionLimb:
        """Sample CloudTrail and count how many AI calls carry a directory principal.

        Bounded by a per-source event cap AND a wall-clock deadline; both are disclosed
        when they bite, because `events_with_directory_principal == 0` is only ever a
        floor over the sample.
        """
        deadline = time.monotonic() + _CT_BUDGET_S
        sampled = 0
        with_directory = 0
        with_human = 0
        type_counts: Dict[str, int] = {}
        unreadable = 0
        truncated = False
        answered = False

        for source in _CT_SOURCES:
            if time.monotonic() >= deadline:
                truncated = True
                break
            try:
                paginator = self._cloudtrail(region).get_paginator("lookup_events")
                pages = paginator.paginate(
                    LookupAttributes=[
                        {"AttributeKey": "EventSource", "AttributeValue": source}
                    ],
                    PaginationConfig={"MaxItems": _CT_SAMPLE_CAP},
                )
                per_source = 0
                for page in pages:
                    for event in page.get("Events", []) or []:
                        sampled += 1
                        per_source += 1
                        ui = self._user_identity(event)
                        itype = (ui.get("type") or "unknown") if ui else "unparseable"
                        type_counts[itype] = type_counts.get(itype, 0) + 1
                        if ui:
                            if self._is_directory_principal(ui):
                                with_directory += 1
                            if self._is_named_human_principal(ui):
                                with_human += 1
                    if time.monotonic() >= deadline:
                        truncated = True
                        break
                answered = True
                if per_source >= _CT_SAMPLE_CAP:
                    truncated = True
            except (ClientError, BotoCoreError) as e:
                unreadable += 1
                logger.info(
                    "cloudtrail:LookupEvents failed for %s in %s: %s", source, region, _safe_err(e)
                )

        if not answered:
            return InvocationAttributionLimb(
                measured=False,
                sources_probed=list(_CT_SOURCES),
                sources_unreadable=unreadable,
                sample_cap=_CT_SAMPLE_CAP,
                note=(
                    "CloudTrail could not be read for any AI event source "
                    f"(region {region}); cloudtrail:LookupEvents is required. Whether an "
                    "invocation carries a directory principal is UNMEASURED, not zero."
                ),
            )

        notes: List[str] = []
        if sampled == 0:
            notes.append(
                "CloudTrail answered with zero events for both AI event sources in "
                f"{region} over its 90-day lookup window — a measured zero, and nothing to "
                "attribute either way."
            )
        elif with_directory == 0:
            notes.append(
                f"0 of {sampled} sampled AI control-plane event(s) carry an IAM Identity "
                "Center principal. The call path uses IAM principals directly, so the "
                "directory cannot attribute an invocation to a human no matter how "
                "completely it is populated — a structural gap, not a configuration one."
            )
        if with_human and with_directory == 0:
            notes.append(
                f"{with_human} sampled event(s) DO name a long-lived IAM user, which is a "
                "named principal but NOT a directory identity and carries no attestation "
                "that a human made the call."
            )
        if truncated:
            notes.append(
                f"Sample capped at {_CT_SAMPLE_CAP} event(s) per source (or stopped at the "
                f"{_CT_BUDGET_S:.0f}s deadline), so every count here is a floor over the "
                "sample rather than a statement about all invocations."
            )
        if unreadable:
            notes.append(f"{unreadable} of {len(_CT_SOURCES)} event source(s) could not be read.")

        return InvocationAttributionLimb(
            measured=True,
            events_sampled=sampled,
            events_with_directory_principal=with_directory,
            events_with_human_principal=with_human,
            principal_type_counts=type_counts,
            sources_probed=list(_CT_SOURCES),
            sources_unreadable=unreadable,
            sample_cap=_CT_SAMPLE_CAP,
            truncated=truncated,
            note=" · ".join(notes) if notes else None,
        )

    @staticmethod
    def _user_identity(event: dict) -> Optional[dict]:
        """Pull userIdentity out of the free-form CloudTrailEvent JSON string.

        `Events[].CloudTrailEvent` is a JSON *string* in the botocore model, so nothing
        inside it is model-verifiable. Parsed defensively: a malformed or absent event
        yields None, which is counted under the "unparseable" principal type rather than
        being silently dropped or crashing the walk.
        """
        raw = event.get("CloudTrailEvent")
        if not raw:
            return None
        try:
            parsed = json.loads(raw)
        except (ValueError, TypeError):
            return None
        ui = parsed.get("userIdentity")
        return ui if isinstance(ui, dict) else None

    @staticmethod
    def _is_directory_principal(ui: dict) -> bool:
        """True when userIdentity names an IAM Identity Center principal.

        Three independent markers, any of which is sufficient, checked without assuming
        any is present:
          * the assumed-role ARN or its sessionIssuer contains `AWSReservedSSO_`, which is
            the reserved prefix Identity Center gives every permission-set role;
          * `identityStoreArn` appears anywhere in userIdentity or its sessionContext;
          * an `onBehalfOf` block names a directory user.

        Measured live on 2026-10-23 over 400 Bedrock + AgentCore events: none of the three
        was present on any event. 391 were `IAMUser` and 9 were `AssumedRole` whose
        sessionIssuer type was a plain `Role`; the 3 events carrying an `inScopeOf` block
        named `AWS::Lambda::Function`, i.e. machine-to-machine, not a human.
        """
        session = ui.get("sessionContext") or {}
        issuer = session.get("sessionIssuer") or {}
        haystacks = (
            str(ui.get("arn") or ""),
            str(issuer.get("arn") or ""),
            str(issuer.get("userName") or ""),
        )
        if any(_SSO_ROLE_MARKER in h for h in haystacks):
            return True
        if ui.get("identityStoreArn") or session.get("identityStoreArn"):
            return True
        on_behalf_of = ui.get("onBehalfOf")
        if isinstance(on_behalf_of, dict) and (
            on_behalf_of.get("userId") or on_behalf_of.get("identityStoreArn")
        ):
            return True
        return False

    @staticmethod
    def _is_named_human_principal(ui: dict) -> bool:
        """True when userIdentity names any human principal, directory or not.

        Deliberately broader than `_is_directory_principal` and reported separately. An
        `IAMUser` is a named principal and may well be a person, but it is a long-lived
        access key with no directory record, no lifecycle and no attestation that a human
        was present — so counting it as attribution would overstate the measurement. It
        is counted here precisely so the two numbers can be compared.
        """
        if GovernIdentityCenterService._is_directory_principal(ui):
            return True
        return (ui.get("type") or "") == "IAMUser" and bool(ui.get("userName"))

    # -- envelope --------------------------------------------------------------------

    def get_accountability(self) -> AccountabilityAttributionResponse:
        """Cached wrapper around the accountability measurement (15 min TTL)."""
        key = f"accountability:identity-center:{self.region}"
        result, cached_at = get_or_load(
            key, _TTL, self._fetch_accountability, should_cache=lambda r: r.live
        )
        return _with_cache_note(result, cached_at)

    def _fetch_accountability(self) -> AccountabilityAttributionResponse:
        """Settle the three limbs independently and count them in the envelope."""
        directory, match_keys = self._measure_directory()
        ownership = self._measure_ownership(match_keys)
        # CloudTrail is read from the region the directory was found in when there is one,
        # so the attribution question is asked where the identities actually live; the
        # governed region otherwise. Both are stated in `sources_probed`'s sibling note.
        ct_region = directory.instance_region or (get_governed_regions() or [self.region])[0]
        attribution = self._measure_invocation_attribution(ct_region)

        limbs = (directory, ownership, attribution)
        measured = [limb for limb in limbs if limb.measured]
        unmeasured_labels = [
            label
            for label, limb in (
                ("Identity Center directory", directory),
                ("owner resolution", ownership),
                ("invocation attribution", attribution),
            )
            if not limb.measured
        ]
        live = bool(measured)

        establishes, does_not = self._evidence(directory, ownership, attribution)

        notes: List[str] = []
        if not live:
            notes.append(
                "No limb settled: IAM Identity Center, the governed fleet and CloudTrail "
                "were all unreadable. Nothing here is a measurement."
            )
        elif unmeasured_labels:
            notes.append(
                f"{len(unmeasured_labels)} of {len(limbs)} limbs could not be measured "
                f"({', '.join(unmeasured_labels)}) — the counts below cover the rest."
            )
        for limb in limbs:
            if limb.note:
                notes.append(limb.note)

        return AccountabilityAttributionResponse(
            directory=directory,
            ownership=ownership,
            invocation_attribution=attribution,
            limbs_measured=len(measured),
            limbs_total=len(limbs),
            establishes=establishes,
            does_not_establish=does_not,
            live=live,
            source="sso-admin-list-instances + identitystore-list-users + cloudtrail-lookup-events",
            note=" · ".join(notes) if notes else None,
        )

    @staticmethod
    def _evidence(
        directory: DirectoryLimb,
        ownership: OwnershipLimb,
        attribution: InvocationAttributionLimb,
    ) -> Tuple[List[str], List[str]]:
        """What the measurement supports, and what a reader must not read into it.

        Written as explicit paired sentences because the gap between "an owner field is
        populated" and "someone is accountable" is exactly where an attestable label gets
        over-claimed. The negative list is partly unconditional: nothing measurable here
        can establish that a resolvable owner is the RIGHT owner, that they ever accepted
        the accountability, or that they sanctioned any individual invocation.
        """
        establishes: List[str] = []
        if directory.measured and directory.instance_present:
            establishes.append(
                f"An IAM Identity Center directory exists in {directory.instance_region} with "
                f"{directory.users_total} user(s) and {directory.groups_total} group(s), giving "
                f"{directory.match_keys_available} distinct identity key(s) to resolve a "
                "declared owner against."
            )
        elif directory.measured:
            establishes.append(
                "No IAM Identity Center directory exists in any probed region — measured, "
                "so there is no authoritative list of humans to hold accountable."
            )
        if ownership.measured:
            establishes.append(
                f"{ownership.owner_resolvable} of {ownership.owner_measured} declared business "
                f"owner(s) resolve to a directory identity "
                f"({ownership.resolved_to_user} to a named person, "
                f"{ownership.resolved_to_group} to a group), and "
                f"{ownership.owner_not_resolvable} resolve to nothing. "
                f"{ownership.owner_unmeasurable} of {ownership.fleet_total} agent(s) declare no "
                "business owner and are excluded from both figures."
            )
            establishes.append(
                f"Ownership is declared at a granularity of {ownership.distinct_owner_values} "
                f"distinct value(s) across {ownership.fleet_total} agent(s) — the spread of the "
                "declarations, measured rather than assumed."
            )
        if attribution.measured:
            establishes.append(
                f"{attribution.events_with_directory_principal} of "
                f"{attribution.events_sampled} sampled AI control-plane event(s) carry an IAM "
                f"Identity Center principal, and {attribution.events_with_human_principal} name "
                "any human principal at all."
            )

        does_not = [
            "NOT proof that a resolvable owner is the CORRECT owner. Matching a directory "
            "identity shows the string names somebody real; it says nothing about whether "
            "that person is the right accountable party for this use case.",
            "NOT an accepted accountability. No AWS API records that an owner was informed, "
            "agreed, or signed anything, and none is inferred here.",
            "NOT per-invocation authorization. A resolvable owner is accountable for a use "
            "case, which is a different fact from who ran a given inference.",
            "NOT a validation of the owner FIELD. The field remains unvalidated free text "
            "(max_length=120, no format, no validator); this read measures it after the "
            "fact and cannot prevent the next unresolvable value from being saved.",
        ]
        if ownership.measured and ownership.owner_resolvable == 0:
            does_not.append(
                "NOT a join that exists. 0 resolvable owners against a non-empty directory "
                "means there is no link between the declared owner values and the directory "
                "at all. No heuristic was applied to manufacture one, and a role title or a "
                "team name can never equal a person's name or email address."
            )
        if attribution.measured and attribution.events_with_directory_principal == 0:
            does_not.append(
                "NOT closable by populating the directory. 0 sampled events carry an Identity "
                "Center principal, so even a complete directory cannot attribute an "
                "invocation to a human on this call path."
            )
        if attribution.measured and attribution.truncated:
            does_not.append(
                "NOT a complete attribution picture: the CloudTrail sample was capped, so the "
                "attribution counts are a floor over the sample and not a statement about "
                "every invocation."
            )
        if directory.truncated:
            does_not.append(
                "NOT a complete directory picture: a directory walk hit a cap or a deadline, "
                "so an owner reported unresolvable might match an identity beyond the cap."
            )
        return establishes, does_not
