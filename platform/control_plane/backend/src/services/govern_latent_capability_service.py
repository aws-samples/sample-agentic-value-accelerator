"""Latent invoke capability service — two reads, one SUBTRACTION, no writes.

WHAT IT CALLS, STATED IN FULL BECAUSE A READ-ONLY CLAIM IS ONLY WORTH MAKING IF IT IS
CHECKABLE: `iam:GetAccountAuthorizationDetails` (paginated), `logs:DescribeLogGroups`,
and Logs Insights `logs:StartQuery` / `logs:GetQueryResults` via the invocations service's
poller. There is no `iam:Put*`, no `iam:Attach*`, no `iam:Delete*`, no `organizations:*`
and no write of any kind in this file. There is no apply arm and no sibling that takes one:
the remedy for a latent grant is a human revoking it, and a surface whose evidence is a
CEILING must not be wired to an act that removes permissions.

WHY THE PERMITTED HALF IS ONE PAGINATED CALL AND NOT A FAN-OUT
--------------------------------------------------------------
`iam:GetAccountAuthorizationDetails` returns, in the same pages, the role list, each role's
INLINE policy documents, each role's attached managed policy references, AND the documents
of every managed policy in use. The alternative shape -- `ListRoles`, then
`ListAttachedRolePolicies` per role, then `GetPolicyVersion` per policy -- is O(roles x
policies) calls against a service with a low throttling ceiling, and on an account with a
few hundred roles it does not finish inside any sane request budget. One paginated call is
not a shortcut here, it is the only version that completes.

CONSEQUENCE THAT SHAPES THE CODE: a managed policy's DOCUMENT can arrive on a later page
than the role that attaches it. So this is strictly two-phase -- collect every page, then
decide every role. Deciding a role as pages arrive would mark its managed policies
unreadable purely because of page order, and would turn a permitted role into an undecided
one at random.

AND THE READ IS EXPECTED TO BE DENIED ON THIS ACCOUNT, WHICH IS NOT A BUG
-------------------------------------------------------------------------
`govern_model_enforcement_service` publishes, in its own principal-discovery method, that
closing the latent-capability gap "needs a grant this role does not have
(iam:GetAccountAuthorizationDetails is absent from AVAGovernIAMRead)". So the live
behaviour of this surface today is very likely `live=False` with a READ_FAILED verdict --
and that is the honest answer, not a degradation to be worked around. The failure mode this
service exists to prevent is the OTHER one: an unreadable half silently becoming an empty
set, which would publish every permitted role in the account as latent.

SIBLING PRIVATES ARE REUSED ON PURPOSE
--------------------------------------
`GovernInvocationsService._run_insights` is the backend's only Logs Insights poller and
`govern_model_enforcement_service._caller_role_name` is its only corrected
`identity.arn` -> role-name reducer (it discards the per-call STS session name, without
which one role becomes thousands of principals). Re-implementing either would put a second
retry policy and a second parsing rule on the same records, and the enforcement service's
docstring records that its first enumeration was wrong in a way only a live measurement
found. `_START_QUERY_LIMIT` is imported for the same reason: a truncation check against a
locally-retyped cap is a check against a guess. A rename breaks
`tests/test_govern_latent_capability.py::test_the_reused_sibling_helpers_still_exist`
rather than this surface.
"""

from __future__ import annotations

import json
import logging
import time
import urllib.parse
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
from typing import Dict, List, Optional, Set, Tuple

from botocore.config import Config
from botocore.exceptions import BotoCoreError, ClientError

from core import aws_clients
from core.security_utils import mask_arn, mask_aws_error
from core.ttl_cache import get_or_load
from models.govern_latent_capability import (
    GrantDecision,
    LatentCapabilityResponse,
    LatentWindow,
    PERMITTED_READ_LIMITS,
    RoleGrant,
    UndecidedPrincipal,
    assess_latent_capability,
    latent_rows,
    published_method,
    role_grant_decision,
    window_sentence,
)
from models.govern_use_case_gates import RequirementVerdict
from services.govern_invocations_service import LOG_GROUP, GovernInvocationsService
from services.govern_model_enforcement_service import (
    _START_QUERY_LIMIT,
    _caller_role_name,
)
from services.govern_model_enforcement_service import (
    PRINCIPAL_WINDOW_HOURS as _ENFORCEMENT_LOG_WINDOW_HOURS,
)

logger = logging.getLogger(__name__)

#: The widest window this surface serves, SHARED BY VALUE with the model-enforcement plan's
#: read over the same log group. Two surfaces querying one group must not claim different
#: maxima -- a reader comparing them would read the difference as an estate change.
#:
#: DELIBERATELY NOT 168. `api/routes/govern_invocations.py` caps its own `hours` at 168, and
#: that cap belongs to THAT route; importing it here would have been cargo-cult. A wider
#: window makes this surface's ceiling TIGHTER (more roles get seen invoking), which is the
#: direction that reduces false latency. The default is still 168 so a figure here and a
#: figure there can be compared without conversion -- see `DEFAULT_WINDOW_HOURS`.
LATENT_WINDOW_MAX_HOURS = _ENFORCEMENT_LOG_WINDOW_HOURS

#: The default window. 168h, matching the invocations route's CAP rather than its default,
#: so the commonest figure from this surface lines up with the commonest figure from there.
DEFAULT_WINDOW_HOURS = 168

#: Callers only. No `modelId` cross-tab: this surface asks WHETHER a principal invoked, not
#: what it invoked, and a cross-tab's row count is strictly larger than either dimension
#: alone -- which on this account is a measured truncation hazard rather than a theoretical
#: one (knowledge-base retrieval sessions are unique per call). The narrower query is the
#: one less likely to hit the 1,000-row cap, and a truncated actual set inflates the
#: published difference.
_ACTUAL_QUERY = "stats count(*) as cnt by identity.arn as caller"

#: Wall-clock budget for the IAM pagination. Past it the read reports TRUNCATED rather than
#: returning a confident subset: a smaller permitted set produces a smaller difference, and
#: publishing a smaller difference is the flattering direction.
_IAM_BUDGET_S = 45.0

#: Page ceiling, as a second brake independent of the clock. 1,000 roles per page, so this
#: covers 20,000 roles; an account past that is a real finding about the account rather than
#: something to silently fan out over.
_MAX_IAM_PAGES = 20

#: Cache TTL. Short, because the permitted half changes the moment somebody edits a policy
#: and a stale "no latent grants" is the exact claim that must not outlive its evidence.
_TTL = 120.0


@dataclass(frozen=True)
class _PermittedRead:
    """The IAM half. `grants is None` means the read DID NOT ANSWER, never 'no grants'."""

    grants: Optional[Dict[str, RoleGrant]]
    roles_read: Optional[int]
    truncated: bool
    error: Optional[str]


@dataclass(frozen=True)
class _ActualRead:
    """The invocation half. `roles is None` means the read DID NOT ANSWER, never 'nobody invoked'.

    An empty SET with `roles is not None` is a measured zero: the group exists, the query
    completed, and nothing invoked. Keeping those two apart is why this is a dataclass with
    an Optional member rather than a plain set with an empty default.
    """

    roles: Optional[Set[str]]
    truncated: bool
    non_role_callers: int
    error: Optional[str]
    #: The log group's own `creationTime`. Bounds the evidence independently of the window.
    data_available_from: Optional[datetime]


def _coerce_document(raw: object) -> Tuple[Optional[dict], bool]:
    """`(document, readable)` from whatever shape a policy document arrives in.

    botocore's `json_decode_policies` after-call handler decodes IAM policy documents into
    dicts, so `raw` is normally a dict. The URL-encoded-string branch is not dead defence:
    if that handler is ever dropped or the call is made through a client whose handlers were
    customised, a string arrives, `statements_of` finds no statements, and EVERY ROLE IN THE
    ACCOUNT reads as "does not hold the grant" -- a silent, total, flattering wrong answer
    with no error anywhere. So an undecodable document returns `readable=False` and the
    caller turns that role UNDECIDABLE instead.
    """
    if isinstance(raw, dict):
        return raw, True
    if isinstance(raw, str):
        try:
            return json.loads(urllib.parse.unquote(raw)), True
        except (ValueError, TypeError):
            return None, False
    return None, False


class GovernLatentCapabilityService:
    """Reads the permitted set and the actual set, and publishes the DIFFERENCE with its bound."""

    def __init__(self, region: str):
        #: One region. IAM is account-global, the invocation log is per-region, and the
        #: ASYMMETRY IS ITSELF A CEILING REASON: a role that invoked in another region
        #: looks latent here. Stated in `coverage_limits`, never hidden.
        self.region = region

    # ───────────────────────────── public ─────────────────────────────

    def get_latent_capability(self, hours: int = DEFAULT_WINDOW_HOURS) -> LatentCapabilityResponse:
        """The ceiling set for `bedrock:InvokeModel`, cached per (region, hours).

        `should_cache=lambda r: r.live` so a denied or failed read is never cached: a
        transient IAM denial must not pin an UNMEASURABLE verdict on the surface for the
        whole TTL, and a `live=False` response is cheap to re-attempt.
        """
        result, _cached_at = get_or_load(
            f"latent-capability:{self.region}:{hours}",
            _TTL,
            lambda: self._build(hours),
            should_cache=lambda r: r.live,
        )
        return result

    # ───────────────────────── the permitted half ─────────────────────────

    def _read_permitted(self) -> _PermittedRead:
        """Paginated `iam:GetAccountAuthorizationDetails(Filter=['Role'])`, decided in two phases.

        Phase 1 collects every page's `RoleDetailList` AND every page's `Policies` entry
        (the managed policy documents). Phase 2 decides each role against the documents it
        can actually see. See the module docstring for why the phases cannot be merged.
        """
        try:
            iam = aws_clients.client(
                "iam",
                self.region,
                config=Config(connect_timeout=5, read_timeout=25),
            )
        except (BotoCoreError, ClientError) as e:
            return _PermittedRead(None, None, False, f"IAM client unavailable ({type(e).__name__})")

        role_details: List[dict] = []
        managed: Dict[str, dict] = {}
        marker: Optional[str] = None
        truncated = False
        pages = 0
        deadline = time.monotonic() + _IAM_BUDGET_S

        while True:
            kwargs: Dict[str, object] = {"Filter": ["Role"], "MaxItems": 1000}
            if marker:
                kwargs["Marker"] = marker
            try:
                resp = iam.get_account_authorization_details(**kwargs)
            except (BotoCoreError, ClientError) as e:
                if pages:
                    # SOME pages landed. That is a PARTIAL population, not a population:
                    # reporting it as truncated keeps the difference from being published
                    # as complete, and keeps the rows we did read, which are correct.
                    truncated = True
                    logger.info(
                        "latent-capability: authorization-details page %d failed (%s); "
                        "treating the permitted read as truncated.",
                        pages + 1,
                        type(e).__name__,
                    )
                    break
                return _PermittedRead(
                    None,
                    None,
                    False,
                    "iam:GetAccountAuthorizationDetails did not answer "
                    f"({type(e).__name__}): {mask_aws_error(str(e))}",
                )

            role_details.extend(resp.get("RoleDetailList") or [])
            for pol in resp.get("Policies") or []:
                arn = pol.get("Arn")
                if not arn:
                    continue
                for ver in pol.get("PolicyVersionList") or []:
                    if ver.get("IsDefaultVersion"):
                        managed[arn] = {
                            "name": pol.get("PolicyName") or "<unnamed managed policy>",
                            "document": ver.get("Document"),
                        }
                        break
            pages += 1

            if not resp.get("IsTruncated"):
                break
            marker = resp.get("Marker")
            if not marker:
                # IsTruncated with no Marker is not a finished read. Saying so beats
                # looping or pretending.
                truncated = True
                break
            if pages >= _MAX_IAM_PAGES or time.monotonic() > deadline:
                truncated = True
                break

        grants: Dict[str, RoleGrant] = {}
        for rd in role_details:
            name = (rd.get("RoleName") or "").strip()
            if not name:
                continue
            policies: List[Tuple[str, Optional[dict]]] = []
            unreadable: List[str] = []
            for inline in rd.get("RolePolicyList") or []:
                pname = inline.get("PolicyName") or "<unnamed inline policy>"
                doc, ok = _coerce_document(inline.get("PolicyDocument"))
                if ok:
                    policies.append((pname, doc))
                else:
                    unreadable.append(pname)
            for att in rd.get("AttachedManagedPolicies") or []:
                pname = att.get("PolicyName") or "<unnamed managed policy>"
                entry = managed.get(att.get("PolicyArn") or "")
                if entry is None:
                    # Attached, and its document is not in the response. Possible when the
                    # pagination stopped early, so it is an UNDECIDED role rather than a
                    # role with one fewer policy.
                    unreadable.append(pname)
                    continue
                doc, ok = _coerce_document(entry.get("document"))
                if ok:
                    policies.append((pname, doc))
                else:
                    unreadable.append(pname)
            grants[name] = role_grant_decision(
                policies,
                has_permissions_boundary=bool(rd.get("PermissionsBoundary")),
                unreadable_policies=unreadable,
            )

        return _PermittedRead(grants, len(grants), truncated, None)

    # ─────────────────────────── the actual half ───────────────────────────

    def _describe_group(self, logs) -> Tuple[Optional[bool], Optional[int]]:
        """`(exists, creation_time_ms)` from ONE `describe_log_groups` call.

        `creationTime` is the field nothing in Govern published until now, and CLAUDE.md
        records a whole-group deletion that every surface missed for exactly that reason:
        the group was destroyed and recreated, the retention policy still said 120 days, and
        every query went on returning an honest-looking figure over 13 days of data. The
        window alone cannot detect that; the group's start date can.

        `(None, None)` means the describe did not answer -- commonly a denial -- and is kept
        apart from `(False, None)`, which means the group is definitively absent.
        """
        try:
            resp = logs.describe_log_groups(logGroupNamePrefix=LOG_GROUP, limit=5)
        except (BotoCoreError, ClientError) as e:
            logger.debug("latent-capability: describe_log_groups inconclusive: %s", type(e).__name__)
            return None, None
        for g in resp.get("logGroups") or []:
            if g.get("logGroupName") == LOG_GROUP:
                created = g.get("creationTime")
                return True, created if isinstance(created, int) else None
        return False, None

    def _read_actual(self, hours: int, end: datetime) -> _ActualRead:
        """Which roles invoked inside the window, from `identity.arn`.

        Returns `roles=None` on every path where the read did not answer. The distinction
        is load-bearing on this surface above all others: `None` becomes an UNMEASURABLE
        verdict, while an empty set becomes a real difference. Collapsing them publishes the
        whole permitted set as latent.
        """
        try:
            inv = GovernInvocationsService(region=self.region)
            logs = inv._logs()
        except (BotoCoreError, ClientError) as e:
            return _ActualRead(None, False, 0, f"CloudWatch Logs client unavailable ({type(e).__name__})", None)

        exists, created_ms = self._describe_group(logs)
        data_from = (
            datetime.fromtimestamp(created_ms / 1000.0, tz=timezone.utc)
            if isinstance(created_ms, int)
            else None
        )
        if exists is False:
            return _ActualRead(
                None,
                False,
                0,
                f"Bedrock model-invocation logging is not enabled to {LOG_GROUP}, so WHO "
                "invoked is recorded nowhere. The difference is UNMEASURABLE: with no "
                "actual set, every permitted role would look latent.",
                None,
            )
        if exists is None:
            return _ActualRead(
                None,
                False,
                0,
                f"Could not determine whether {LOG_GROUP} exists (the describe read was "
                "inconclusive, commonly a denial), so the actual set is UNKNOWN.",
                None,
            )

        start = end - timedelta(hours=hours)
        try:
            batch = inv._run_insights(
                logs,
                int(start.timestamp()),
                int(end.timestamp()),
                {"callers": _ACTUAL_QUERY},
            )
        except (BotoCoreError, ClientError) as e:
            return _ActualRead(None, False, 0, f"Logs Insights read failed ({type(e).__name__})", data_from)

        rows = (batch.get("results") or {}).get("callers")
        if rows is None:
            return _ActualRead(
                None,
                False,
                0,
                "The Logs Insights caller query did not complete (it failed, timed out or "
                "was cancelled), so the actual set is UNKNOWN rather than empty.",
                data_from,
            )

        truncated = len(rows) >= _START_QUERY_LIMIT
        roles: Set[str] = set()
        non_role = 0
        for row in rows:
            fields = {f.get("field"): f.get("value") for f in row if f.get("field")}
            name = _caller_role_name(fields.get("caller"))
            if not name:
                # An IAM user, a root call or a service principal. It invoked, so it is not
                # nothing -- but it is not a role, so it cannot cancel a role's latency and
                # it cannot appear in the permitted population either. Counted.
                non_role += 1
                continue
            roles.add(name)
        return _ActualRead(roles, truncated, non_role, None, data_from)

    # ─────────────────────────── the subtraction ───────────────────────────

    def _build(self, hours: int) -> LatentCapabilityResponse:
        end = datetime.now(timezone.utc)
        start = end - timedelta(hours=hours)
        permitted = self._read_permitted()
        actual = self._read_actual(hours, end)

        data_from_iso = (
            actual.data_available_from.isoformat().replace("+00:00", "Z")
            if actual.data_available_from
            else None
        )
        effective_hours: Optional[int] = None
        window_exceeds_data: Optional[bool] = None
        if actual.data_available_from is not None:
            available = (end - actual.data_available_from).total_seconds() / 3600.0
            # Floored, and never below 0: a group created in the future (clock skew) must
            # not render as a negative window.
            effective_hours = max(0, min(hours, int(available)))
            window_exceeds_data = available < hours

        window = LatentWindow(
            hours=hours,
            start=start.isoformat().replace("+00:00", "Z"),
            end=end.isoformat().replace("+00:00", "Z"),
            max_hours=LATENT_WINDOW_MAX_HOURS,
            data_available_from=data_from_iso,
            effective_hours=effective_hours,
            window_exceeds_data=window_exceeds_data,
            note=window_sentence(
                hours=hours,
                effective_hours=effective_hours,
                data_available_from=data_from_iso,
                window_exceeds_data=window_exceeds_data,
            ),
        )

        permitted_live = permitted.grants is not None
        actual_live = actual.roles is not None
        both = permitted_live and actual_live

        grants: Dict[str, RoleGrant] = permitted.grants or {}
        exercised: Set[str] = actual.roles or set()
        allowed = {n for n, g in grants.items() if g.decision is GrantDecision.ALLOWS}
        # MASKED at the publishing boundary, like `latent_rows` does, and for the same
        # measured reason: an account id baked into a generated role NAME survives every
        # ARN-shaped defence. Sorted on the RAW name so the order is stable even where two
        # names mask to the same string.
        undecided = [
            UndecidedPrincipal(
                role_name=mask_arn(n) or "<unnamed>",
                reason=g.undecided_reason or "undecided",
            )
            for n, g in sorted(grants.items())
            if g.decision is GrantDecision.UNDECIDABLE
        ]

        rows = (
            latent_rows(permitted=grants, exercised=sorted(exercised), hours=hours)
            if both
            else []
        )
        assessment = assess_latent_capability(
            actual_live=actual_live,
            permitted_live=permitted_live,
            roles_read=permitted.roles_read,
            latent_count=len(rows) if both else None,
            permitted_truncated=permitted.truncated,
            undecided_count=len(undecided),
        )

        limits = self._coverage_limits(
            permitted=permitted,
            actual=actual,
            window=window,
            undecided=len(undecided),
        )

        source_parts: List[str] = []
        if permitted_live:
            source_parts.append("iam:GetAccountAuthorizationDetails")
        if actual_live:
            source_parts.append(f"CloudWatch Logs Insights ({LOG_GROUP})")
        errors = [e for e in (permitted.error, actual.error) if e]

        return LatentCapabilityResponse(
            bound=assessment.bound,
            verdict=assessment.verdict,
            unmeasurable_kind=assessment.unmeasurable_kind,
            verdict_reason=assessment.reason,
            window=window,
            # Every count below is null unless BOTH halves answered. A count derived from
            # one half is a count of something nobody asked about.
            latent_count=len(rows) if both else None,
            latent_principals=rows,
            permitted_count=len(allowed) if permitted_live else None,
            exercised_count=len(allowed & exercised) if both else None,
            roles_read=permitted.roles_read if permitted_live else None,
            callers_in_window=len(exercised) if actual_live else None,
            # The DIFFERENCE is taken on raw names and the mask applied after, for the
            # reason `latent_rows` records: a length-preserving mask collapses two distinct
            # roles onto one string, and subtracting masked names cancels the wrong pair.
            invoking_roles_not_permitted=(
                [mask_arn(n) or "<unnamed>" for n in sorted(exercised - allowed)]
                if both
                else []
            ),
            undecided_principals=undecided if permitted_live else [],
            permitted_truncated=permitted.truncated,
            actual_truncated=actual.truncated,
            coverage_limits=limits,
            live=both,
            source=" + ".join(source_parts) if source_parts else "unavailable",
            note=(
                None
                if assessment.verdict is not RequirementVerdict.UNMEASURABLE
                else "; ".join(errors)
                or "The difference is UNMEASURABLE; see `verdict_reason`."
            ),
            method=published_method(
                region=self.region,
                log_group=LOG_GROUP,
                actual_query=_ACTUAL_QUERY,
                hours=hours,
            ),
        )

    def _coverage_limits(
        self,
        *,
        permitted: _PermittedRead,
        actual: _ActualRead,
        window: LatentWindow,
        undecided: int,
    ) -> List[str]:
        """Every stated bound on this answer, as sentences. Ordered worst-first.

        A LIMIT IS PUBLISHED EVEN WHEN IT DID NOT BITE. The region asymmetry and the
        identity-based-policy-only caveat are permanent properties of the method, so they
        are on every response; the truncation and window sentences are conditional, and
        appear first when they fire because they are the ones that change what the number
        means.
        """
        out: List[str] = []
        if permitted.error:
            out.append(permitted.error)
        if actual.error:
            out.append(actual.error)
        if permitted.truncated:
            out.append(
                "The IAM role enumeration DID NOT FINISH, so the permitted set is a subset "
                "and the difference is smaller than the truth. The verdict withholds a pass "
                "for this reason rather than publishing the smaller difference."
            )
        if actual.truncated:
            out.append(
                f"The Logs Insights caller query returned its {_START_QUERY_LIMIT}-row cap, "
                "so some invoking principals are missing from the actual set and the "
                "difference is INFLATED. Rows here are more likely than usual to be roles "
                "that did invoke."
            )
        if window.window_exceeds_data:
            out.append(window.note)
        elif window.data_available_from is None and actual.roles is not None:
            out.append(window.note)
        if actual.non_role_callers:
            out.append(
                f"{actual.non_role_callers} caller(s) in the window are not roles (an IAM "
                "user, a root call or an AWS service principal). They invoked, but they are "
                "outside the role population this surface subtracts over, so they neither "
                "appear here nor cancel any row."
            )
        if undecided:
            out.append(
                f"{undecided} role(s) could not be decided and are listed in "
                "`undecided_principals`. Each could be permitted, so the difference could "
                "be larger."
            )
        out.append(
            "REGION ASYMMETRY. The permitted half is account-global (IAM has no region); "
            f"the actual half is read in {self.region} only. A role that invoked Bedrock in "
            "another region did invoke and appears here as latent. This is the single "
            "largest reason a row may be wrong."
        )
        out.append(PERMITTED_READ_LIMITS)
        return out
