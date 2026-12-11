"""AWS Continuum / AWS Security Agent as a live Govern source: adopted, but is it RUNNING?

AWS Continuum is AWS's exposure-management service - it continuously prioritizes security
exposures by correlating vulnerabilities, threats and exploit activity, and auto-remediates
by business risk. AWS Security Agent is now part of it: it deploys AI agents that read
first-party source code and docs, run multi-step attack chains against OWASP Top 10 and
business-logic flaws, and open pull requests with fixes.

For Govern, that makes it the one AWS service that can answer "is anyone actually
validating our exposure?" rather than "do we have a tool for it". Which is also why the
only interesting measurement here is ACTIVITY, not enablement.

WHAT IS MEASURED, AND WHY EACH READ IS SEPARATE
-----------------------------------------------
Eight independent list operations, one per source. `live` is a floor over them and
`sources_measured` travels with it, because a single operation answering must never badge
the panel (`ConnectorCensus` and `AgentCorePostureResponse.categories_measured` are the
precedents).

  1 `securityagent:ListApplications`    adoption
  2 `securityagent:ListAgentSpaces`     adoption
  3 `securityagent:ListPentests`        activity, fanned out per space
  4 `securityagent:ListThreatModels`    activity, fanned out per space
  5 `securityagent:ListCodeReviews`     activity, fanned out per space
  6 `securityagent:ListTargetDomains`   the enablement PRECONDITION for a pentest
  7 `continuum:ListEnvironments`        is Continuum's own API reachable
  8 `continuum:ListCollectors`          is Continuum's own API reachable

MEASURED ON THE REFERENCE ACCOUNT (us-east-1, 2026-10-23)
---------------------------------------------------------
1 application, 1 agent space, 1 target domain in `VERIFIED` state, and 0 penetration
tests / 0 threat models / 0 code reviews. Continuum answered 0 environments and 0
collectors. Every one of those zeros is MEASURED.

The verified domain is what makes this finding sharp rather than merely bad. AWS requires
proof of domain ownership - a DNS TXT record or an uploaded verification file - before a
penetration test may run, so an unverified domain would have been a legitimate causal
explanation for zero pentests. The domain is verified. The precondition is satisfied and
the validation still has never been performed, which is why `pentest_precondition` states
the causal link in both directions rather than only flagging the unverified case.

THE TRAP THAT MUST NOT BE RE-INTRODUCED
---------------------------------------
`boto3.session.Session().get_available_regions("securityagent")` returns an EMPTY LIST on
botocore 1.43.108, while real calls succeed in us-east-1, us-east-2 and us-west-2
(verified live). Gating availability on that function would report a working live source
as unavailable - the worst failure direction this codebase has, because it is
indistinguishable in the UI from the service not being enabled. So this module ATTEMPTS
the call and classifies the error. Nothing here consults `get_available_regions`.

The AWS CLI installed alongside this repo is OLDER than boto3 and has no `securityagent`
command at all (`Found invalid choice`). Verify against boto3's service model, never
against the CLI.

THE CONTINUUM CLIENT CAN BE ABSENT, AND THAT IS NOT A ZERO
----------------------------------------------------------
`continuum` is not in boto3 1.43.108, which the shipped `requirements.txt` floor
(`boto3>=1.43.0`) permits. It IS in 1.43.118 - verified by extracting
`botocore/data/continuum/2022-07-26/` from the official wheel, and by constructing the
client in an isolated 1.43.118 environment and reading the live account with it. The
floor is therefore bumped to 1.43.118, and until a container rebuilds on that floor
`_continuum_client()` raises `UnknownServiceError`, which this module reports as
UNMEASURED with a note naming the version that fixes it. Never a zero, never a silent
skip, and never an import-time crash: the import of `continuum` happens inside a method.

`UnknownServiceError` subclasses `DataNotFoundError` subclasses `BotoCoreError`, so it is
caught BEFORE the generic AWS-failure handler. Letting it fall through would report a
missing client library as an AWS outage.

REGION
------
Tier 2, the GOVERNED region, resolved by the caller and passed in (see
`core.region_config`). The live application is in us-east-1 and us-east-2 holds zero,
which is consistent with these being per-region resources - and is exactly the shape of
mistake that fails silently, since AWS answers the wrong region with that region's empty
inventory rather than with an error. The region actually read is on the response.
"""

from __future__ import annotations

import logging
import re
import time
from typing import Dict, List, Optional, Tuple

import boto3
from botocore.config import Config as BotoConfig
from botocore.exceptions import (
    BotoCoreError,
    ClientError,
    DataNotFoundError,
    UnknownServiceError,
)

from core import aws_clients
from core import region_config
from core.aws_paging import PageResult, denial_note, paginate_bounded
from core.guardrail_coverage import (
    COVERAGE_OUTCOME_FAIL,
    COVERAGE_OUTCOME_PARTIAL,
    COVERAGE_OUTCOME_PASS,
)
from core.security_utils import mask_account_id, mask_arn_in_text
from core.ttl_cache import get_or_load
from models.govern_continuum import (
    ContinuumExposureResponse,
    SecurityAgentApplication,
    SecurityAgentSpaceActivity,
    StatusCount,
    TargetDomainVerification,
    ValidationActivity,
    VERDICT_ENABLED_NEVER_VALIDATED,
    VERDICT_EVERY_SPACE_VALIDATED,
    VERDICT_NOT_ADOPTED,
    VERDICT_NOT_MEASURED,
    VERDICT_SOME_NEVER_VALIDATED,
)

logger = logging.getLogger(__name__)

#: 10 minutes. A penetration test is a long-running job and an agent space is created once;
#: nothing on this surface moves minute-to-minute, and the per-space fan-out is the
#: expensive part. Longer than the 300s band most Govern surfaces use, for that reason.
_TTL = 600.0

#: boto3 version that first carries the `continuum` service model. Verified by extracting
#: `botocore/data/continuum/2022-07-26/service-2.json.gz` from the official 1.43.118 wheel
#: and by constructing the client in an isolated 1.43.118 environment.
_CONTINUUM_MIN_BOTO3 = "1.43.118"

#: `maxResults` is optional on every list operation used here, so no page size is passed:
#: the service picks, and nothing in this module turns a page size into an undisclosed
#: ceiling. The item bounds below are what cap the walk, and they are disclosed.
_LIST_MAX_ITEMS = 2000
_LIST_BUDGET_S = 8.0

# ── Caps on the per-space fan-out ────────────────────────────────────────────────────
#: Three calls per agent space with no bulk alternative (`ListPentests`,
#: `ListThreatModels` and `ListCodeReviews` each require `agentSpaceId`). Both bounds are
#: disclosed when they bite, and every space they skip is UNMEASURED - never "never
#: validated", which would fabricate a finding out of a performance decision.
_SPACE_MAX = 25
_SPACE_BUDGET_S = 12.0
_SPACE_LIST_MAX_ITEMS = 500
_SPACE_LIST_BUDGET_S = 4.0

#: Bounded on purpose. With no `config` botocore defaults to 60s connect / 60s read and 5
#: retries, and this service makes up to `3 * _SPACE_MAX + 4` calls. `max_attempts` is
#: RETRIES not total attempts (verified in botocore 1.43.108's own Config docstring:
#: "setting this value to 2 will result in the request being retried at most two times
#: AFTER the initial request"), so 2 here is 3 attempts. It is deliberately NOT 1: that
#: measurably broke a working read in this repo with a ThrottlingException.
_BOTO_CONFIG = BotoConfig(
    connect_timeout=3,
    read_timeout=8,
    retries={"max_attempts": 2},
)

#: The three continuous-validation artifact types, in the fixed order they are published.
#: (activity key, IAM action, snake_case operation, response result key)
#:
#: KNOWN BLIND SPOT IN THE IAM ACTION-INVENTORY GATE, measured 2026-10-23. Because the
#: operation names live here rather than as literals at the `paginate_bounded` call site,
#: `tests/test_govern_iam_action_inventory.py` derives only `ListApplications`,
#: `ListAgentSpaces` and `ListTargetDomains` from this module. Its pass D does find these
#: three, but pass D's output is filtered to the `SWEEP_CONFIRMED` set, which they are not
#: in. All six actions ARE granted by `infrastructure/iam/ava-govern-role.yaml`, so nothing
#: is ungranted today - but the gate could not currently catch it if one were dropped. The
#: fix is three entries in that test's `SWEEP_CONFIRMED` and belongs in that file, which is
#: owned elsewhere; this comment exists so the gap is not discovered twice.
#:
#: `continuum:*` is invisible to the same gate for a DIFFERENT reason: it resolves
#: operation names through the installed botocore service model, and 1.43.108 has no
#: `continuum` model at all. Both actions become derivable once the bumped floor is
#: installed.
_ACTIVITIES: Tuple[Tuple[str, str, str, str], ...] = (
    ("pentests", "securityagent:ListPentests", "list_pentests", "pentestSummaries"),
    ("threat_models", "securityagent:ListThreatModels", "list_threat_models", "threatModelSummaries"),
    ("code_reviews", "securityagent:ListCodeReviews", "list_code_reviews", "codeReviewSummaries"),
)

#: One source is one AWS list operation. Stated here so `sources_total` cannot drift away
#: from the thing it counts, and so a reader can see what a partial `live` is partial over.
SOURCE_OPERATIONS: Tuple[str, ...] = (
    "securityagent:ListApplications",
    "securityagent:ListAgentSpaces",
    "securityagent:ListPentests",
    "securityagent:ListThreatModels",
    "securityagent:ListCodeReviews",
    "securityagent:ListTargetDomains",
    "continuum:ListEnvironments",
    "continuum:ListCollectors",
)

_SOURCE = " + ".join(SOURCE_OPERATIONS)

#: `verificationStatus` enum on the `ListTargetDomains` output shape, botocore 1.43.108.
#: Only VERIFIED means a penetration test may legally run against the domain.
_VERIFIED_STATUS = "VERIFIED"
_NON_VERIFIED_STATUSES = ("PENDING", "FAILED", "UNREACHABLE")

#: Leftmost DNS label, for `_mask_hostname`.
_FIRST_LABEL = re.compile(r"^[^.]+\.")


def _safe(err) -> str:
    """AWS error text fit to put in a response or a log.

    An AccessDenied quotes the caller's own role ARN, which embeds the account id, so
    every error string on this path is masked before it reaches either egress: ARNs
    collapsed to their resource tail first, then any bare 12-digit account id left over.
    Same composition and same reason as `govern_automated_reasoning_service._safe`.

    Takes an exception OR a pre-stringified error (`PageResult.error` is already a str),
    because the one thing that must not vary by call site is whether masking happened.
    """
    return mask_account_id(mask_arn_in_text(str(err) if err else "unknown")) or "unknown"


def _installed_boto3() -> str:
    """The running boto3 version, for the client-absent note.

    Looked up rather than hardcoded: the whole point of that note is to tell a reader
    which floor they are actually on, and a literal would be the one thing in the
    sentence that could be wrong. Best effort - an unreadable `__version__` must not turn
    a disclosed degrade into an exception.
    """
    try:
        return str(boto3.__version__)
    except Exception:  # noqa: BLE001 - reporting must never break a read
        return "unknown version"


def _err_code(err: BaseException) -> str:
    response = getattr(err, "response", None)
    if isinstance(response, dict):
        return str((response.get("Error") or {}).get("Code") or "") or type(err).__name__
    return type(err).__name__


def _mask_opaque_id(value: Optional[str], keep: int = 6) -> str:
    """Short, stable prefix of an opaque resource id.

    Not `mask_arn`: these are bare ids, not ARNs, so `mask_arn` would pass them through
    untouched. They are masked anyway because the raw id is the join key every `Start*`
    operation on the resource takes - `StartPentestJob` among them - and a count does not
    need it. Keeping a stable prefix means rows stay correlatable across refreshes, which
    is the same trade `mask_identity` makes for a session name.
    """
    if not value:
        return ""
    if len(value) <= keep:
        return value
    return f"{value[:keep]}****"


def _mask_hostname(host: Optional[str]) -> Optional[str]:
    """Mask the leftmost DNS label, keep the zone.

    One rule for two fields, deliberately, so a hostname added here later cannot arrive
    unmasked by accident:

      * A Security Agent application `domain` is `app-<uuid>.securityagent.global.app.aws`.
        The leftmost label CONTAINS THE APPLICATION UUID, and the whole string is a live
        internet-reachable endpoint for the customer's security tooling. The zone is a
        fixed AWS-owned suffix, so keeping it preserves the only signal a reader needs
        (this is a Security Agent application domain) while removing the identifier.
      * A target domain `domainName` is the literal target of a simulated attack. It is
        the most reconnaissance-sensitive string on this surface. The zone is kept because
        that is what tells an operator what class of asset is in scope.

    A single-label value has no zone to fall back on, so it is masked whole rather than
    passed through.
    """
    if not host:
        return host
    if "." not in host:
        return "****"
    return _FIRST_LABEL.sub("****.", host, count=1)


def _iso(value) -> Optional[str]:
    """datetime -> ISO string. `createdAt`/`updatedAt` arrive as datetimes and are not
    JSON-serializable, which is how a whole response becomes a 500 at the last step."""
    if value is None:
        return None
    return value.isoformat() if hasattr(value, "isoformat") else str(value)


def _floor(read: PageResult) -> bool:
    return bool(read.truncated or read.timed_out)


class GovernContinuumService:
    """Security Agent adoption + validation activity + Continuum reachability, one region."""

    def __init__(self, region: str | None = None):
        region = region or region_config.control_region()
        self.region = region
        self._sa = None
        self._continuum = None
        #: Set once `_continuum_client` has been attempted, so the absence is reported from
        #: one place rather than re-derived per call.
        self._continuum_absent_note: Optional[str] = None

    # ── Clients ─────────────────────────────────────────────────────────────────────

    def _sa_client(self):
        if self._sa is None:
            self._sa = aws_clients.client(
                "securityagent", self.region, config=_BOTO_CONFIG
            )
        return self._sa

    def _continuum_client(self):
        """A `continuum` client, or None when the installed boto3 has no such service.

        The whole point of this method is that the absence is a VALUE, not an exception:
        `continuum` is missing from boto3 1.43.108 and present from 1.43.118, so a
        deployment running the old pinned floor must degrade to UNMEASURED with a note
        naming the version - not crash, not report zero, and not fail at import time,
        which is why the client is built here rather than at module scope.

        `UnknownServiceError` subclasses `DataNotFoundError` subclasses `BotoCoreError`.
        Both are named explicitly so this cannot be swallowed by a broad AWS-failure
        handler and reported as an outage.

        Built through `core.aws_clients`, which does not catch either of those, so the
        degrade below is unchanged. It CAN raise `RoleAssumptionError`, and that is
        deliberately not caught: a role that cannot be assumed is a misconfiguration to
        surface, not evidence that this boto3 lacks the service model.
        """
        if self._continuum is not None:
            return self._continuum
        if self._continuum_absent_note is not None:
            return None
        try:
            self._continuum = aws_clients.client(
                "continuum", self.region, config=_BOTO_CONFIG
            )
        except (UnknownServiceError, DataNotFoundError) as e:
            # The exception TYPE and the installed version, deliberately NOT `str(e)`.
            # botocore's UnknownServiceError message appends its entire list of ~700 valid
            # service names - measured at ~7KB - and this note is interpolated into three
            # fields on the response, so pasting it put ~21KB of irrelevant text into one
            # JSON payload and buried the actionable sentence. The message carries no
            # information the two named facts do not.
            self._continuum_absent_note = (
                f"The installed boto3 ({_installed_boto3()}) has no `continuum` client, so "
                f"Continuum's own environments and collectors are UNMEASURED - not zero, "
                f"and not an AWS failure. boto3 >={_CONTINUUM_MIN_BOTO3} adds it; this "
                f"deployment needs a rebuild on that floor. ({type(e).__name__})"
            )
            logger.warning(
                "continuum client unavailable in boto3 %s (%s); 2 of %d sources unmeasured",
                _installed_boto3(), type(e).__name__, len(SOURCE_OPERATIONS),
            )
            return None
        return self._continuum

    # ── Public read ─────────────────────────────────────────────────────────────────

    def get_exposure(self) -> ContinuumExposureResponse:
        """Cached exposure-validation posture for this region (10 min TTL).

        The key carries only the region, and the route takes no query parameters, so the
        pre-warmer's HTTP GET of `/govern/continuum/exposure` populates THIS entry. A key
        that embedded a parameter set would not be pre-warmed at all, which already cost
        this backend a 56.8s cold read on another endpoint.

        `should_cache=lambda r: r.live` so a region where nothing answered is not pinned
        for the whole TTL. A partial read IS cached, because `sources_measured` travels
        with it and says how partial it was.
        """
        result, _cached_at = get_or_load(
            f"govern:continuum:exposure:{self.region}",
            _TTL,
            self._fetch_exposure,
            should_cache=lambda r: r.live,
        )
        return result

    # ── Source 1: applications ──────────────────────────────────────────────────────

    def _fetch_applications(
        self,
    ) -> Tuple[List[SecurityAgentApplication], Optional[int], bool, bool, Optional[str]]:
        """(rows, total, live, is_floor, note). `total` is None when the read failed."""
        read = paginate_bounded(
            self._sa_client(),
            "list_applications",
            "applicationSummaries",
            max_items=_LIST_MAX_ITEMS,
            budget_s=_LIST_BUDGET_S,
        )
        if read.failed:
            logger.warning("securityagent:ListApplications failed: %s", _safe(read.error))
            return [], None, False, False, denial_note("Security Agent applications", read)

        rows = [
            SecurityAgentApplication(
                application_id=_mask_opaque_id(a.get("applicationId")),
                name=a.get("applicationName") or "",
                domain=_mask_hostname(a.get("domain")),
                # `defaultKmsKeyId` is optional on the summary shape, so absence is
                # "the summary did not say", not "no customer-managed key".
                customer_managed_key=(
                    bool(a.get("defaultKmsKeyId")) if "defaultKmsKeyId" in a else None
                ),
            )
            for a in read.items
        ]
        return rows, len(rows), True, _floor(read), read.note

    # ── Source 2: agent spaces ──────────────────────────────────────────────────────

    def _fetch_agent_spaces(
        self,
    ) -> Tuple[Optional[List[dict]], Optional[int], bool, bool, Optional[str]]:
        """(raw summaries, total, live, is_floor, note).

        `None` summaries - not `[]` - when the list call failed: an empty list there would
        be read as "this account has no agent spaces", which is a claim about the account
        rather than about the call, and it would then propagate into three artifact totals
        of zero.
        """
        read = paginate_bounded(
            self._sa_client(),
            "list_agent_spaces",
            "agentSpaceSummaries",
            max_items=_LIST_MAX_ITEMS,
            budget_s=_LIST_BUDGET_S,
        )
        if read.failed:
            logger.warning("securityagent:ListAgentSpaces failed: %s", _safe(read.error))
            return None, None, False, False, denial_note("Security Agent agent spaces", read)
        return read.items, len(read.items), True, _floor(read), read.note

    # ── Sources 3-5: the per-space artifact fan-out ─────────────────────────────────

    def _fetch_activity(
        self, summaries: List[dict]
    ) -> Tuple[List[SecurityAgentSpaceActivity], List[ValidationActivity]]:
        """Read all three artifact lists for every agent space, within the bounds.

        Returns exactly one space row per summary - that is what makes
        `spaces_measured + spaces_unmeasured == agent_spaces_total` structural rather than
        asserted - plus one `ValidationActivity` row per artifact type.

        A space that is skipped for a bound carries `None` in all three counts and an
        `unmeasured_reason`. It is NEVER recorded as having zero artifacts.
        """
        total_spaces = len(summaries)
        rows: List[SecurityAgentSpaceActivity] = []

        # Per-activity accumulators. `measured` counts (space, activity) pairs that
        # answered; `total` sums only those. A skipped or refused pair contributes to
        # neither, so a denial cannot masquerade as a zero.
        acc: Dict[str, Dict[str, int]] = {
            key: {"total": 0, "measured": 0, "failed": 0, "skipped": 0, "floor": 0}
            for key, _a, _op, _rk in _ACTIVITIES
        }
        # The contractual AWS error CODES seen per activity, deduplicated. Carried
        # separately from the counts because the code is the one field that tells an
        # operator WHICH kind of failure this was - a denial they can grant away, or a
        # service that is not enabled - and the note is where they will read it. A note
        # that says only "refused or failed" is a degrade nobody can act on.
        codes: Dict[str, list] = {key: [] for key, _a, _op, _rk in _ACTIVITIES}

        deadline = time.monotonic() + _SPACE_BUDGET_S
        cap_hit = 0
        budget_hit = 0

        for index, summary in enumerate(summaries):
            space_id = summary.get("agentSpaceId") or ""
            base = dict(
                agent_space_id=_mask_opaque_id(space_id),
                name=summary.get("name") or _mask_opaque_id(space_id),
                created_at=_iso(summary.get("createdAt")),
                updated_at=_iso(summary.get("updatedAt")),
            )

            if not space_id:
                rows.append(SecurityAgentSpaceActivity(
                    **base,
                    unmeasured_reason="agent space summary carried no id to query",
                ))
                for key in acc:
                    acc[key]["skipped"] += 1
                continue

            if index >= _SPACE_MAX:
                cap_hit += 1
                rows.append(SecurityAgentSpaceActivity(
                    **base,
                    unmeasured_reason=f"skipped: per-request cap of {_SPACE_MAX} agent spaces",
                ))
                for key in acc:
                    acc[key]["skipped"] += 1
                continue

            if time.monotonic() >= deadline:
                budget_hit += 1
                rows.append(SecurityAgentSpaceActivity(
                    **base,
                    unmeasured_reason=f"skipped: {_SPACE_BUDGET_S:.0f}s activity-read budget reached",
                ))
                for key in acc:
                    acc[key]["skipped"] += 1
                continue

            counts: Dict[str, Optional[int]] = {}
            refused: List[str] = []
            for key, action, op, result_key in _ACTIVITIES:
                read = paginate_bounded(
                    self._sa_client(),
                    op,
                    result_key,
                    max_items=_SPACE_LIST_MAX_ITEMS,
                    budget_s=_SPACE_LIST_BUDGET_S,
                    agentSpaceId=space_id,
                )
                if read.failed:
                    # COUNTED and disclosed, not collapsed into a zero. A systematic
                    # denial on ListPentests would otherwise render as "this account has
                    # never run a penetration test", which is a finding AVA would have
                    # invented about the customer.
                    counts[key] = None
                    acc[key]["failed"] += 1
                    # `None` from `PageResult.error_code` means the call never reached
                    # AWS (a connect timeout, an unresolvable endpoint), which is a
                    # different fact from a denial and must not be given a synthetic code.
                    code = read.error_code or "no AWS error code - the call never reached AWS"
                    if code not in codes[key]:
                        codes[key].append(code)
                    refused.append(f"{action} ({code})")
                    logger.info(
                        "%s failed for one agent space: %s", action, _safe(read.error)
                    )
                    continue
                counts[key] = len(read.items)
                acc[key]["measured"] += 1
                acc[key]["total"] += len(read.items)
                if _floor(read):
                    acc[key]["floor"] += 1

            # `validated` is asymmetric ON PURPOSE. One measured artifact proves activity,
            # so True needs only one. Proving the ABSENCE of activity needs every read to
            # have answered, so False requires all three - otherwise a refused
            # ListThreatModels would turn "0 pentests, 0 code reviews, threat models
            # unknown" into a measured claim that this space has never been validated.
            measured_values = [v for v in counts.values() if v is not None]
            if any(v > 0 for v in measured_values):
                validated: Optional[bool] = True
                reason = None
            elif len(measured_values) == len(_ACTIVITIES):
                validated = False
                reason = None
            else:
                validated = None
                reason = (
                    "not all three artifact lists answered for this space: "
                    + _safe("; ".join(refused))
                )

            rows.append(SecurityAgentSpaceActivity(
                **base,
                pentests=counts.get("pentests"),
                threat_models=counts.get("threat_models"),
                code_reviews=counts.get("code_reviews"),
                validated=validated,
                unmeasured_reason=reason,
            ))

        activities: List[ValidationActivity] = []
        for key, action, _op, _rk in _ACTIVITIES:
            a = acc[key]
            measured = a["measured"]
            unmeasured = total_spaces - measured
            # An account with no agent spaces is a MEASURED zero of artifacts, not an
            # unknown: there is nothing an artifact could belong to. Same arm the
            # Automated Reasoning service uses for an account with no guardrails.
            live = measured > 0 or total_spaces == 0
            notes: List[str] = []
            if a["failed"]:
                notes.append(
                    f"{action} was refused or failed for {a['failed']} of {total_spaces} "
                    f"agent spaces (AWS returned {', '.join(codes[key])}); their count is "
                    "unknown rather than zero. Grant that action, or confirm the service "
                    "is enabled in this region - some services report 'not enabled' as a "
                    "denial."
                )
            if a["skipped"]:
                notes.append(
                    f"{a['skipped']} of {total_spaces} agent spaces were not read at all; "
                    "they are counted as unmeasured, not as having no artifacts."
                )
            if a["floor"]:
                notes.append(
                    f"{a['floor']} agent space walk(s) truncated or hit their time budget, "
                    "so this total is a floor."
                )
            activities.append(ValidationActivity(
                activity=key,
                api=action,
                total=a["total"] if live else None,
                total_is_floor=bool(a["floor"] or a["skipped"] or a["failed"]),
                spaces_measured=measured if live else None,
                spaces_unmeasured=unmeasured if live else None,
                live=live,
                note=" ".join(notes) if notes else None,
            ))

        if cap_hit:
            logger.warning(
                "Security Agent activity read hit its %d-space cap; %d spaces unmeasured",
                _SPACE_MAX, cap_hit,
            )
        if budget_hit:
            logger.warning(
                "Security Agent activity read hit its %.0fs budget; %d spaces unmeasured",
                _SPACE_BUDGET_S, budget_hit,
            )
        return rows, activities

    # ── Source 6: target domains, the pentest precondition ──────────────────────────

    def _fetch_target_domains(
        self,
    ) -> Tuple[
        List[TargetDomainVerification], Optional[int], Optional[int], Optional[int],
        List[StatusCount], bool, bool, Optional[str],
    ]:
        """(rows, total, verified, unverified, by_status, live, is_floor, note).

        `ListTargetDomains` is ACCOUNT-level: it accepts only `nextToken` and `maxResults`,
        NOT an `agentSpaceId`. Verified against the botocore 1.43.108 input shape, and
        worth stating because every other activity read on this surface is per-space and
        the asymmetry reads like an omission.
        """
        read = paginate_bounded(
            self._sa_client(),
            "list_target_domains",
            "targetDomainSummaries",
            max_items=_LIST_MAX_ITEMS,
            budget_s=_LIST_BUDGET_S,
        )
        if read.failed:
            logger.warning("securityagent:ListTargetDomains failed: %s", _safe(read.error))
            return (
                [], None, None, None, [], False, False,
                denial_note("Security Agent target domains", read),
            )

        rows: List[TargetDomainVerification] = []
        by_status: Dict[str, int] = {}
        verified = 0
        unverified = 0
        for d in read.items:
            status = d.get("verificationStatus") or None
            rows.append(TargetDomainVerification(
                target_domain_id=_mask_opaque_id(d.get("targetDomainId")),
                domain_name=_mask_hostname(d.get("domainName")),
                verification_status=status,
            ))
            if status is None:
                # `verificationStatus` is optional on the summary shape. Absent means the
                # state is UNKNOWN, which is not the same as unverified, so it is in
                # neither count - and it is still visible in `by_status`.
                by_status["UNKNOWN"] = by_status.get("UNKNOWN", 0) + 1
                continue
            by_status[status] = by_status.get(status, 0) + 1
            if status == _VERIFIED_STATUS:
                verified += 1
            elif status in _NON_VERIFIED_STATUSES:
                unverified += 1

        counts = [
            StatusCount(status=s, count=n)
            for s, n in sorted(by_status.items(), key=lambda kv: (-kv[1], kv[0]))
        ]
        return (
            rows, len(rows), verified, unverified, counts, True, _floor(read), read.note,
        )

    # ── Sources 7-8: is Continuum's own API reachable at all ────────────────────────

    def _fetch_continuum(self) -> Tuple[
        bool, Optional[str], Optional[int], bool, Optional[int], bool, Optional[str]
    ]:
        """(client_available, client_note, environments, env_live, collectors, coll_live, note).

        `ListCollectors` is read directly rather than through `paginate_bounded`: verified
        against the 1.43.118 service model, its output shape carries ONLY `items` - no
        `nextToken` at all - and `can_paginate("list_collectors")` is False. There is
        therefore no truncation question to disclose for it, which is a different fact from
        a truncation that went unreported. `ListEnvironments` does page and goes through
        the bounded walk.
        """
        client = self._continuum_client()
        if client is None:
            note = self._continuum_absent_note
            return False, note, None, False, None, False, note

        env_total: Optional[int] = None
        env_live = False
        notes: List[str] = []

        read = paginate_bounded(
            client, "list_environments", "items",
            max_items=_LIST_MAX_ITEMS, budget_s=_LIST_BUDGET_S,
        )
        if read.failed:
            logger.warning("continuum:ListEnvironments failed: %s", _safe(read.error))
            notes.append(denial_note("Continuum environments", read))
        else:
            env_total = len(read.items)
            env_live = True
            if read.note:
                notes.append(read.note)

        coll_total: Optional[int] = None
        coll_live = False
        try:
            resp = client.list_collectors()
        except (ClientError, BotoCoreError) as e:
            code = _err_code(e)
            logger.warning("continuum:ListCollectors failed (%s): %s", code, _safe(e))
            notes.append(
                f"Continuum collectors could not be read: AWS returned {code} on "
                "continuum:ListCollectors. The count is unknown, not zero."
            )
        else:
            coll_total = len(resp.get("items") or [])
            coll_live = True

        return (
            True, None, env_total, env_live, coll_total, coll_live,
            " ".join(notes) if notes else None,
        )

    # ── Bucket derivation and its invariants ────────────────────────────────────────

    @staticmethod
    def _space_buckets(
        rows: List[SecurityAgentSpaceActivity], total: int
    ) -> Tuple[int, int, int, int]:
        """(measured, validated, never_validated, unmeasured), derived from the rows.

        Derived, never accumulated alongside the fan-out. `validated` is tri-state and the
        loop appends exactly one row per listed space, which is what makes
        `measured == validated + never_validated` and `measured + unmeasured == total`
        structural rather than asserted.
        """
        validated = sum(1 for r in rows if r.validated is True)
        never = sum(1 for r in rows if r.validated is False)
        measured = validated + never
        return measured, validated, never, total - measured

    @staticmethod
    def _verify_buckets(measured: int, validated: int, never: int, unmeasured: int, total: int) -> bool:
        """The one remaining way the arithmetic can break: a row count that disagrees.

        On failure the caller declines to publish any bucket rather than publishing a
        negative or non-summing one - the same way `derive_guardrail_coverage` handles its
        own impossible branch. A bucket that does not sum is worse than no bucket, because
        a reader cannot tell it is wrong.
        """
        if measured != validated + never or measured + unmeasured != total:
            logger.warning(
                "Continuum space buckets disagree (total=%s, measured=%s, validated=%s, "
                "never=%s, unmeasured=%s); declining to publish them",
                total, measured, validated, never, unmeasured,
            )
            return False
        if min(measured, validated, never, unmeasured) < 0:
            logger.warning("Continuum space buckets produced a negative value; declining")
            return False
        return True

    # ── Prose ───────────────────────────────────────────────────────────────────────

    @staticmethod
    def _precondition_sentence(
        live: bool,
        total: Optional[int],
        verified: Optional[int],
        unverified: Optional[int],
        pentests: Optional[int],
    ) -> str:
        """Whether domain-ownership verification explains the penetration-test count.

        Stated in BOTH directions, which is the point. AWS requires proof of domain
        ownership - a DNS TXT record or an uploaded verification file - before a
        penetration test may run, so an unverified domain is a legitimate cause of zero
        pentests and naming it saves an operator from chasing a permissions ghost. But a
        VERIFIED domain RULES THAT CAUSE OUT, and that is the stronger finding: the
        precondition is satisfied and the validation still never ran. Only flagging the
        unverified case would publish the weaker half of the measurement.
        """
        if not live or total is None:
            return (
                "Target-domain verification could not be read, so whether a penetration "
                "test was even eligible to run is unknown."
            )
        if total == 0:
            return (
                "No target domain is registered, so no penetration test could run: AWS "
                "requires a verified domain before a pentest may be started. Registering "
                "and verifying a domain is the prerequisite, not a permissions change."
            )
        if verified:
            satisfied = (
                f"{verified} of {total} target domain(s) are VERIFIED, so the "
                "domain-ownership precondition for a penetration test is satisfied"
            )
            if pentests == 0:
                return (
                    f"{satisfied} - which RULES OUT domain verification as the reason zero "
                    "penetration tests have been run. The capability is enabled and "
                    "eligible, and the validation has still never been performed."
                )
            return f"{satisfied}."
        return (
            f"None of the {total} registered target domain(s) is VERIFIED "
            f"({unverified if unverified is not None else 'an unknown number'} in a "
            "non-verified state), so no penetration test was eligible to run against them. "
            "Domain ownership must be proven with a DNS TXT record or an uploaded "
            "verification file first."
        )

    @staticmethod
    def _evidence(
        applications_total: Optional[int],
        spaces_total: Optional[int],
        activities: List[ValidationActivity],
        measured: Optional[int],
        validated: Optional[int],
        never: Optional[int],
        unmeasured: Optional[int],
    ) -> str:
        """One sentence naming which question the numbers answered.

        Local rather than reusing `coverage_evidence_phrase`: that wording is about fleet
        agents, and the shared ladder's docstring asks each caller to supply its own prose.
        """
        if applications_total is None and spaces_total is None:
            adoption = "Security Agent adoption could not be read"
        elif applications_total == 0 and spaces_total == 0:
            # BOTH must be a measured 0. `(x or 0) == 0` screened only the
            # both-None case, so a MIXED state (one read answered 0, the other
            # failed) fell in here and asserted "No Security Agent application and
            # no agent space exist" about a half that was never read - and that arm
            # feeds VERDICT_NOT_ADOPTED, a FAIL. The measured double zero still
            # lands here and still reads exactly as before; only the half-read case
            # now falls through to the parts list below, which already omits an
            # unmeasured side and so states just the half that answered.
            adoption = (
                "No Security Agent application and no agent space exist in this account "
                "and region, so no exposure validation could have run"
            )
        else:
            parts = []
            # The unread half is NAMED, not omitted. This arm now also carries the
            # half-read case, and listing only the side that answered would let the
            # sentence read as a complete account of adoption.
            unread = []
            if applications_total is not None:
                parts.append(
                    f"{applications_total} Security Agent application"
                    f"{'' if applications_total == 1 else 's'}"
                )
            else:
                unread.append("the Security Agent application list")
            if spaces_total is not None:
                parts.append(f"{spaces_total} agent space{'' if spaces_total == 1 else 's'}")
            else:
                unread.append("the agent space list")
            adoption = f"{' and '.join(parts)} exist in this account and region"
            if unread:
                adoption += (
                    f", and {' and '.join(unread)} could not be read, so that side is "
                    "UNKNOWN rather than empty"
                )

        # `a.live` implies `a.total is not None` by construction in `_fetch_activity`
        # (`total=a["total"] if live else None`), but the pairing is asserted here
        # rather than assumed: a live row with no total must not be summarised as a
        # measured zero, so it is treated as unmeasured and counted in the
        # "N of M artifact types were measured" disclosure below.
        live_rows = [a for a in activities if a.live and a.total is not None]
        if not live_rows:
            activity = (
                "no artifact list could be read, so whether any validation has been "
                "performed is unknown - existence is the only fact here and it is not "
                "coverage"
            )
        else:
            totals = ", ".join(f"{a.total} {a.activity.replace('_', ' ')}" for a in live_rows)
            if all(a.total == 0 for a in live_rows):
                activity = (
                    f"and {totals} have EVER been run - a measured zero, so nothing in "
                    "this account is validating its exposure"
                )
            else:
                activity = f"and {totals} exist"

        sentence = f"{adoption}, {activity}."
        if measured is not None and unmeasured:
            sentence += (
                f" {unmeasured} of {spaces_total} agent spaces are excluded from both the "
                "numerator and the denominator because their artifact reads did not all "
                "answer."
            )
        if measured is not None and never:
            sentence += (
                f" {never} of {measured} agent spaces with readable artifact lists have "
                f"never been validated ({validated} have)."
            )
        if len(live_rows) < len(activities):
            sentence += (
                f" {len(live_rows)} of {len(activities)} artifact types were measured, so "
                "the totals above are not the whole validation picture."
            )
        return sentence

    # ── Composition ─────────────────────────────────────────────────────────────────

    def _fetch_exposure(self) -> ContinuumExposureResponse:
        """Eight independent reads, composed without deriving one from another."""
        apps, apps_total, apps_live, apps_floor, apps_note = self._fetch_applications()
        summaries, spaces_total, spaces_live, spaces_floor, spaces_note = self._fetch_agent_spaces()
        (
            td_rows, td_total, td_verified, td_unverified, td_by_status,
            td_live, td_floor, td_note,
        ) = self._fetch_target_domains()
        (
            cont_available, cont_client_note, cont_env, cont_env_live,
            cont_coll, cont_coll_live, cont_note,
        ) = self._fetch_continuum()

        space_rows: List[SecurityAgentSpaceActivity] = []
        activities: List[ValidationActivity] = []
        measured = validated = never = unmeasured = None
        validation_notes: List[str] = []

        if summaries is not None:
            space_rows, activities = self._fetch_activity(summaries)
            m, v, n, u = self._space_buckets(space_rows, len(summaries))
            if not self._verify_buckets(m, v, n, u, len(summaries)):
                validation_notes.append(
                    "Agent space validation counts withheld: the per-space rows and the "
                    "agent space total disagree, and a bucket that does not sum is worse "
                    "than no bucket."
                )
            elif len(summaries) == 0:
                # ListAgentSpaces answered and there is nothing that COULD hold an
                # artifact. A measured answer to the activity question even though no
                # per-space call ran.
                measured, validated, never, unmeasured = 0, 0, 0, 0
            else:
                measured, unmeasured = m, u
                # None, not 0, when nothing answered: a 0 in `validated`/`never_validated`
                # is a measured claim, and over an empty denominator it is a claim nobody
                # made. `measured` itself stays 0 - that IS measured ("0 of N answered").
                if m > 0:
                    validated, never = v, n
        else:
            # ListAgentSpaces failed. The three artifact types are UNMEASURED rather than
            # zero, and they are still published as rows so the surface says so per type
            # instead of omitting them. Never borrow the agent space read's liveness for
            # them, and never let its failure become three zeros.
            for key, action, _op, _rk in _ACTIVITIES:
                activities.append(ValidationActivity(
                    activity=key,
                    api=action,
                    live=False,
                    note=(
                        "Not attempted: the agent space list could not be read, and this "
                        "operation requires an agentSpaceId. The count is unknown, not zero."
                    ),
                ))

        for a in activities:
            if a.note:
                validation_notes.append(a.note)
        validation_live = any(a.live for a in activities)

        pentest_row = next((a for a in activities if a.activity == "pentests"), None)
        precondition = self._precondition_sentence(
            td_live, td_total, td_verified, td_unverified,
            pentest_row.total if pentest_row and pentest_row.live else None,
        )

        # ── Verdict ladder ──────────────────────────────────────────────────────────
        verdict = VERDICT_NOT_MEASURED
        outcome = COVERAGE_OUTCOME_PARTIAL
        confidence = 0.3
        if apps_live and spaces_live and apps_total == 0 and spaces_total == 0:
            # Measured non-adoption. A fail rather than a partial: exposure validation is
            # provably not happening, which is a finding and not an unknown.
            #
            # `== 0` rather than `(x or 0) == 0`. The `*_live` flags already imply a
            # non-None total today, so this is identical on every reachable input and
            # the measured double zero still reaches this FAIL. It is explicit because
            # the `or 0` form would publish a FAIL verdict off an unread total the
            # moment that implication stopped holding.
            verdict, outcome, confidence = VERDICT_NOT_ADOPTED, COVERAGE_OUTCOME_FAIL, 0.85
        elif measured:
            if never == measured:
                # EXISTENCE IS NOT COVERAGE, and this is the arm that enforces it. Agent
                # spaces exist, every readable one has zero artifacts of every type, so
                # any control claiming that validation is being performed FAILS here.
                verdict = VERDICT_ENABLED_NEVER_VALIDATED
                outcome = COVERAGE_OUTCOME_FAIL
                confidence = 0.9
            elif never:
                verdict = VERDICT_SOME_NEVER_VALIDATED
                outcome = COVERAGE_OUTCOME_PARTIAL
                confidence = 0.8
            else:
                verdict = VERDICT_EVERY_SPACE_VALIDATED
                outcome = COVERAGE_OUTCOME_PASS
                confidence = 0.85 if not unmeasured else 0.6

        # ── Envelope: a FLOOR over eight independent sources, with the count ────────
        sources_measured = sum([
            apps_live,
            spaces_live,
            *[a.live for a in activities],
            td_live,
            cont_env_live,
            cont_coll_live,
        ])
        sources_total = len(SOURCE_OPERATIONS)
        live = sources_measured > 0

        notes: List[str] = []
        for n in (apps_note, spaces_note):
            if n:
                notes.append(n)
        notes.extend(validation_notes)
        if td_note:
            notes.append(td_note)
        if cont_note:
            notes.append(cont_note)
        if sources_measured == 0:
            notes.append(
                "None of the eight Security Agent or Continuum reads answered in this "
                "region; no count on this response is a measurement."
            )
        elif sources_measured < sources_total:
            notes.append(
                f"{sources_measured} of {sources_total} sources answered, so `live` is a "
                "floor rather than a completeness claim."
            )
        if verdict == VERDICT_ENABLED_NEVER_VALIDATED:
            notes.append(
                "AWS Security Agent is adopted and has never been used: every agent space "
                "with readable artifact lists has run zero penetration tests, zero threat "
                "models and zero code reviews. Enablement is not validation, so any "
                "control asserting that exposure validation is performed FAILS on this "
                "evidence."
            )

        return ContinuumExposureResponse(
            region=self.region,
            applications=apps,
            applications_total=apps_total,
            applications_total_is_floor=apps_floor,
            applications_live=apps_live,
            applications_note=apps_note,
            agent_spaces=space_rows,
            agent_spaces_total=spaces_total,
            agent_spaces_total_is_floor=spaces_floor,
            agent_spaces_live=spaces_live,
            agent_spaces_note=spaces_note,
            validation=activities,
            validation_live=validation_live,
            spaces_validated=validated,
            spaces_never_validated=never,
            spaces_measured=measured,
            spaces_unmeasured=unmeasured,
            validation_note=" ".join(validation_notes) if validation_notes else None,
            target_domains=td_rows,
            target_domains_total=td_total,
            target_domains_total_is_floor=td_floor,
            target_domains_verified=td_verified,
            target_domains_unverified=td_unverified,
            target_domains_by_status=td_by_status,
            target_domains_live=td_live,
            target_domains_note=td_note,
            pentest_precondition=precondition,
            continuum_client_available=cont_available,
            continuum_client_note=cont_client_note,
            continuum_environments_total=cont_env,
            continuum_environments_live=cont_env_live,
            continuum_collectors_total=cont_coll,
            continuum_collectors_live=cont_coll_live,
            continuum_note=cont_note,
            verdict=verdict,
            outcome=outcome,
            confidence=confidence,
            evidence=self._evidence(
                apps_total, spaces_total, activities, measured, validated, never, unmeasured,
            ),
            live=live,
            sources_measured=sources_measured,
            sources_total=sources_total,
            source=_SOURCE,
            note=" ".join(notes) if notes else None,
        )
