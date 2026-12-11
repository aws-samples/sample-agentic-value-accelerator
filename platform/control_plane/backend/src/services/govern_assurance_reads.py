"""Shared primitives for multi-service AWS assurance reads.

WHY THIS EXISTS
---------------
Two surfaces in this package fan a read out across several INDEPENDENT AWS
services — the resilience/assurance limbs and the AI-service census. Both have
to answer the same three questions about every leg, and both get them wrong in
the same way if each hand-rolls it:

  1. Did the call happen at all?  `None` means unmeasured. `0` means measured and
     zero. A failed read must never be indistinguishable from either.
  2. If it failed, WHY — our IAM gap, the customer never switching the service
     on, or something transient? Those three carry different remediations and the
     structured error code is the only stable signal for telling them apart.
  3. Is the envelope's `live` a completeness claim? It is not. With N independent
     services `live` is a FLOOR, so the envelope must publish a measured/attempted
     COUNT beside it. `ConnectorCensus` in multicloud_connector_service.py learned
     this after six providers were folded into one boolean; the newer precedent is
     `AgentCorePostureResponse.categories_measured` / `categories_total`.

THE STATUSES PARTITION
----------------------
Every leg lands in exactly one of MEASURED / DENIED / NOT_ENABLED / FAILED /
UNMEASURED, and they sum to the total. That is asserted by the tests, because a
census whose buckets do not add up to its denominator is how a silently dropped
leg disappears instead of being reported.

NOT-ENABLED IS NOT THE SAME FACT AS EMPTY
-----------------------------------------
Several of these services raise a distinctive error when they were never switched
on, and a few report it as AccessDenied with an explanatory message rather than
as their own code. `PROBE_SPECS` in govern_data_source_probes.py solves the same
problem with a `zero_means_not_enabled` flag (GuardDuty, Detective, IAM Access
Analyzer); this module solves the error-shaped half of it. Demotion is one-way:
a message match can only move a leg from DENIED to NOT_ENABLED, never promote
anything to MEASURED, so a false match changes a remediation hint and can never
manufacture a measurement.

Measured live on 2026-10-23, and the reason the hint list below is not empty:
`fms:ListPolicies` on this account raises

    AccessDeniedException: No default admin could be found for account <account>
    in Region us-east-1

which is Firewall Manager telling us no administrator account has been
designated — a customer enablement step. None of the pre-existing hint phrases in
govern_data_source_probes.py match it, so without the "no default admin" entry
below it reads as our IAM gap and the operator is sent to fix a policy that is
not broken.

TIMEOUTS ONLY IN THE BOTOCORE CONFIG
------------------------------------
`boto_config` sets connect/read timeouts and DELIBERATELY DOES NOT TOUCH
`retries`. Pinning `retries={"max_attempts": 1}` measurably broke a working read
in this codebase: the first attempt of a cold cross-region call is the one that
eats the SDK's own connection setup, and removing the retry turned an
intermittently slow success into a hard failure. The default standard retry mode
stays.
"""

from __future__ import annotations

import logging
import time
from dataclasses import dataclass
from typing import Optional

from botocore.config import Config as BotoConfig
from botocore.exceptions import (
    BotoCoreError,
    ClientError,
    DataNotFoundError,
    NoCredentialsError,
    UnknownServiceError,
)

from core.security_utils import mask_account_id, mask_arn_in_text

logger = logging.getLogger(__name__)


# --------------------------------------------------------------------------
# Status vocabulary
# --------------------------------------------------------------------------

#: The call returned. `resource_count` is an int — possibly 0, which is a RESULT.
READ_MEASURED = "measured"
#: Authorization failure. Unmeasured, and ours to fix.
READ_DENIED = "denied"
#: The service was never switched on / subscribed in this account or region.
READ_NOT_ENABLED = "not_enabled"
#: Throttle, timeout, bad parameter, unknown service model — unmeasured.
READ_FAILED = "failed"
#: Never attempted: the cap or the wall-clock deadline stopped the fan-out first.
READ_UNMEASURED = "unmeasured"

#: Display/partition order. Every leg is in exactly one, and they sum to the total.
ALL_READ_STATUSES: tuple[str, ...] = (
    READ_MEASURED,
    READ_DENIED,
    READ_NOT_ENABLED,
    READ_FAILED,
    READ_UNMEASURED,
)

#: Read the structured error code, never the message — message text is unstable
#: across services and regions, the code is contractual. Same set as
#: govern_data_source_probes.DENIAL_CODES, kept local so the two can diverge
#: without one silently changing the other's classification.
_DENIAL_CODES = frozenset({
    "AccessDenied",
    "AccessDeniedError",
    "AccessDeniedException",
    "AuthorizationError",
    "MissingAuthenticationToken",
    "NotAuthorized",
    "UnauthorizedAccess",
    "UnauthorizedOperation",
    "UnrecognizedClientException",
})

_NOT_ENABLED_CODES = frozenset({
    "AWSOrganizationsNotInUseException",
    "DataUnavailableException",
    "InvalidAccessException",
    "OptInRequiredException",
    "OrganizationsNotInUseException",
    "SubscriptionRequiredException",
})

#: `BadRequestException` is POINTEDLY ABSENT from _NOT_ENABLED_CODES, unlike in
#: govern_data_source_probes.py, and this is the single most important line in the
#: file. Measured live on 2026-10-23:
#:
#:     controltower:ListLandingZones(maxResults=5)
#:       -> BadRequestException: Invalid request body
#:     controltower:ListLandingZones(maxResults=1)
#:       -> 200, landingZones=[]
#:
#: The botocore model declares `maxResults` with min=1 AND max=1, and botocore does
#: not enforce integer ranges client-side, so an out-of-range cap sails through to
#: the service. Had BadRequestException mapped to NOT_ENABLED, OUR OWN PARAMETER BUG
#: would have been published as the finding "AWS Control Tower is not enabled" — a
#: confident, wrong, customer-facing statement produced by a typo. It maps to FAILED
#: with an `investigate` reading instead, which is what a 400 deserves.
_RETRYABLE_CODES = frozenset({
    "RequestLimitExceeded",
    "ThrottledException",
    "Throttling",
    "ThrottlingException",
    "TooManyRequestsException",
})

#: Message fragments that demote DENIED -> NOT_ENABLED. Demotion only: both are
#: non-green, so a false match costs a remediation hint and can never fabricate a
#: measurement. "no default admin could be found" is the live Firewall Manager case
#: described in the module docstring.
_NOT_ENABLED_HINTS = (
    "not enabled",
    "not subscribed",
    "no such subscription",
    "must enable",
    "no default admin",
    "is not authorized to perform this operation because the service is not",
    "you must create a landing zone first",
)


def boto_config(read_timeout: int = 10, connect_timeout: int = 4) -> BotoConfig:
    """Bounded botocore config. TIMEOUTS ONLY — see the module docstring on retries."""
    return BotoConfig(connect_timeout=connect_timeout, read_timeout=read_timeout)


def _err_code(exc: BaseException) -> str:
    response = getattr(exc, "response", None)
    if isinstance(response, dict):
        return response.get("Error", {}).get("Code", "") or ""
    return ""


def _err_message(exc: BaseException) -> str:
    response = getattr(exc, "response", None)
    if isinstance(response, dict):
        return response.get("Error", {}).get("Message", "") or str(exc)
    return str(exc)


def safe_error(message: str | None, limit: int = 200) -> str:
    """Account-mask and ARN-mask an AWS error before it leaves the backend.

    Raw boto3 messages routinely embed the caller's ARN and 12-digit account id —
    the live Firewall Manager denial above names the account outright. Everything
    here reaches a VIEWER-visible API field, so it goes through core.security_utils
    rather than through a local regex.
    """
    masked = mask_account_id(mask_arn_in_text(message or "")) or ""
    return " ".join(masked.split())[:limit]


def classify_read_error(exc: BaseException) -> tuple[str, str]:
    """Map an exception from one leg of a fan-out to (status, masked note).

    Never returns READ_MEASURED: a leg that raised was not measured, and the
    caller must leave its count at None rather than at 0.
    """
    if isinstance(exc, (UnknownServiceError, DataNotFoundError)):
        return READ_FAILED, (
            "No botocore service model for this API in the installed version, so no "
            "reading can exist. Not a fact about the account."
        )
    if isinstance(exc, NoCredentialsError):
        return READ_FAILED, "No AWS credentials available."

    code = _err_code(exc)
    message = safe_error(_err_message(exc))

    if code in _DENIAL_CODES:
        lowered = message.lower()
        if any(hint in lowered for hint in _NOT_ENABLED_HINTS):
            return READ_NOT_ENABLED, f"{code}, but the message is an enablement gap: {message}"
        return READ_DENIED, f"{code}: {message}"
    if code in _NOT_ENABLED_CODES:
        return READ_NOT_ENABLED, f"{code}: {message}"
    if code in _RETRYABLE_CODES:
        return READ_FAILED, f"{code} (transient): {message}"

    lowered = message.lower()
    if any(hint in lowered for hint in _NOT_ENABLED_HINTS):
        return READ_NOT_ENABLED, f"{code or type(exc).__name__}: {message}"
    if isinstance(exc, ClientError):
        return READ_FAILED, f"{code or 'ClientError'}: {message}"
    if isinstance(exc, BotoCoreError):
        return READ_FAILED, f"{type(exc).__name__}: {message}"
    return READ_FAILED, f"{code or type(exc).__name__}: {message}"


@dataclass
class ReadBudget:
    """A count cap AND a wall-clock deadline for one fan-out.

    Both limbs are required and they bound different failures. The cap bounds an
    account with a very large resource list; the deadline bounds a SLOW one, which
    the cap cannot see — `_load_scp_policies` in govern_governance_service.py uses
    exactly this pair because its per-policy attachment walk is an unbounded N+1
    that a count cap alone does not contain.

    `spent()` is what a caller reports in its note. A cap that bit and was not
    disclosed turns a floor into a total, which is the defect
    test_govern_scp_truncation.py was written for.
    """

    max_items: int
    deadline_seconds: float
    _started: float = 0.0
    used: int = 0
    cap_hit: bool = False
    deadline_hit: bool = False

    def __post_init__(self) -> None:
        self._started = time.monotonic()

    def take(self) -> bool:
        """Claim one unit of budget. False means this leg must stay UNMEASURED."""
        if self.used >= self.max_items:
            self.cap_hit = True
            return False
        if time.monotonic() - self._started >= self.deadline_seconds:
            self.deadline_hit = True
            return False
        self.used += 1
        return True

    @property
    def exhausted(self) -> bool:
        return self.cap_hit or self.deadline_hit

    def disclosure(self) -> Optional[str]:
        """The sentence to merge into `note` when a limit actually bit, else None."""
        if self.cap_hit and self.deadline_hit:
            return (
                f"Stopped at the {self.max_items}-read cap and the "
                f"{self.deadline_seconds:g}s deadline; every count is a floor."
            )
        if self.cap_hit:
            return f"Stopped at the {self.max_items}-read cap; every count is a floor."
        if self.deadline_hit:
            return (
                f"Stopped at the {self.deadline_seconds:g}s wall-clock deadline; "
                f"every count is a floor."
            )
        return None


def census_note(
    label: str,
    measured: int,
    total: int,
    denied: int,
    not_enabled: int,
    failed: int,
    unmeasured: int,
) -> str:
    """One sentence that states the split rather than a boolean.

    `live` on the envelope above this is a floor. This is the text that stops a
    renderer badging "Live" over a 1-of-10 read, which is the failure
    ConnectorCensus and AgentCorePostureResponse both document.
    """
    parts = [f"{measured} of {total} {label} measured"]
    if denied:
        parts.append(f"{denied} denied (IAM)")
    if not_enabled:
        parts.append(f"{not_enabled} not enabled")
    if failed:
        parts.append(f"{failed} failed")
    if unmeasured:
        parts.append(f"{unmeasured} never attempted")
    if measured < total:
        parts.append("so every count here is a FLOOR, not a total")
    return ". ".join([", ".join(parts)]) + "."
