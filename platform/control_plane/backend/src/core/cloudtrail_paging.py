"""Bounded, honest CloudTrail LookupEvents paging.

Three Govern services page CloudTrail for AI activity, and all three had the same
defect independently: they passed a MaxResults far above the API's ceiling, took the
first page, and reported it as the whole window.

Two facts make that failure mode invisible, which is why it survived so long:

  * **CloudTrail clamps MaxResults; it does not reject it.** `MaxResults=500` returns
    50 events and a NextToken. No exception, no warning, no `live=False` to propagate
    - just a smaller number under a Live badge.
  * **botocore will not catch the over-max value for you.** Its `range_check()`
    validates a parameter's `min` and never its `max`, so an out-of-range MaxResults
    serialises cleanly and reaches the wire. The SDK model is therefore *not*
    authoritative for maximums; only the service's own `ValidationException` - or
    observed clamping, as here - is.

So paging is mandatory, and paging has to be bounded: an unbounded walk of 30 days of
`InvokeModel` events on a busy account is a request that never returns. Every bound
this module applies is reported back through `LookupResult.note`, because a floor
presented without saying it is a floor reads as a total.

Callers pass the lookup attribute rather than inheriting one. `EventName` is usually
the right axis for invocations: `InvokeModel`/`Converse` are CloudTrail *data* events,
so unless data events are enabled they appear under no eventSource a caller can query,
while `EventSource=bedrock.amazonaws.com` returns only control-plane calls. Look up by
name, then re-check `EventSource` per event so a same-named event from another service
is not miscounted.
"""

from __future__ import annotations

import logging
import time
from concurrent.futures import ThreadPoolExecutor, as_completed
from dataclasses import dataclass, field
from datetime import datetime
from typing import Dict, List, Optional, Sequence

from botocore.config import Config
from botocore.exceptions import BotoCoreError, ClientError, ParamValidationError

from core.config import settings
from core.security_utils import mask_aws_error

logger = logging.getLogger(__name__)

# The API's real ceiling for LookupEvents. Enforced by clamping, not by an error.
# Confirmed against the API reference as well as by the observed clamping:
# "The default number of results returned is 50, with a maximum of 50 possible."
CT_PAGE_SIZE = 50

# Bounds on a single detection pass. Reaching either is disclosed, never swallowed.
CT_MAX_PAGES = 40
CT_BUDGET_S = 40.0

# ── THE RATE LIMIT, AND WHY THE FAN-OUT BELOW IS CAPPED AT TWO ───────────────────────
#
# Documented ceiling: "The rate of lookup requests is limited to two per second, per
# account, per Region. If this limit is exceeded, a throttling error occurs."
# (CloudTrail User Guide, "Viewing recent management events with the AWS CLI",
# docs.aws.amazon.com/awscloudtrail/latest/userguide/view-cloudtrail-events-cli.html,
# read 2026-10-23; repeated verbatim on the LookupEvents API operation docs.) It is the
# tightest ceiling any Govern reader works against - five times tighter than Service
# Quotas' 10/s - and it is per ACCOUNT per REGION, so it is shared with every other
# consumer, including the other Govern surfaces that page CloudTrail.
#
# `max_workers` USED TO BE `len(attribute_values)`, with no cap. The pool size was
# therefore whatever the caller's list length happened to be, which is the one number in
# this function that is not under this module's control. At the four names in
# BEDROCK_INVOKE_EVENT_NAMES that is four concurrent walks of up to CT_MAX_PAGES pages
# each, i.e. up to 160 requests issued as fast as four threads can push them, against a
# ceiling of two per second. Nothing in the old code limited that, and a caller passing a
# longer list - which the signature invites, since it takes a `Sequence[str]` - scaled the
# pool with it.
#
# The cap is 2 because that is the documented ceiling. Going wider cannot make the walk
# finish sooner (the service is what paces it) and can only convert latency into
# throttles, which is the worse failure: a throttle marks a value UNMEASURED and discards
# its rows, so over-wide fan-out buys nothing and costs data. Measured against the live
# account on 2026-10-23, a serial 22-page walk ran at 2.85 requests/second - already over
# the documented ceiling with no competing traffic and no parallelism at all - which is
# what settled the cap rather than a guess.
CT_MAX_WORKERS = 2


def cloudtrail_config() -> Config:
    """botocore Config for a `cloudtrail` client: the default timeouts, plus retries.

    WHAT IS AND IS NOT BROKEN HERE, because the sibling Service Quotas fix found a
    legacy-mode blind spot and it does NOT generalise to this API. Measured on botocore
    1.43.118, one logical call against a faked throttle, one case per fresh process:

        service         throttle code             HTTP  legacy      standard(5)
        cloudtrail      ThrottlingException        400  5 attempts  6 attempts
        service-quotas  TooManyRequestsException   400  1 attempt   6 attempts

    CloudTrail returns `ThrottlingException`, which legacy's `_retry.json`
    `throttling_exception` rule matches exactly (`ThrottlingException` at HTTP 400), so
    legacy ALREADY retried this API four times. Service Quotas returns
    `TooManyRequestsException`, which matches no legacy rule and has no service override,
    so there it retried ZERO times. Do not copy that diagnosis across APIs without
    measuring: four of the five throttle codes this repo now depends on are retried by
    legacy, and only Service Quotas' is not.

    `standard` is still the right mode here, for the reason that survives the above:
    standard adds a RETRY QUOTA (a token bucket, botocore/retries/standard.py), so a
    sustained throttle stops being re-amplified by retries instead of each of 40 pages
    independently retrying four times. Against a 2/s ceiling that amplification is the
    thing that turns a slow read into a failed one. The extra attempt is incidental.

    `max_attempts` IS RETRIES, NOT ATTEMPTS - verified above, where
    `{"mode": "standard", "max_attempts": 5}` resolves to `total_max_attempts: 6`. Never
    set it to 1; that means one retry and has already broken a working read in this repo.
    """
    return Config(
        connect_timeout=settings.AVA_AWS_CONNECT_TIMEOUT_SECONDS,
        read_timeout=settings.AVA_AWS_READ_TIMEOUT_SECONDS,
        retries={"mode": "standard", "max_attempts": 5},
    )

# Appears in LookupResult.note when a lookup FAILED, as opposed to legitimately
# returning nothing. Callers use it as a cache predicate: a measured zero from a
# reachable CloudTrail is live data and must cache, but a zero that is an artifact of
# a failure must not - it says nothing about the account.
LOOKUP_FAILED_MARKER = "CloudTrail lookup failed"

# Bedrock model-invocation event names, shared by every caller that asks "who invoked
# a model". Kept here so the four names cannot drift between services.
BEDROCK_INVOKE_EVENT_NAMES = (
    "Converse",
    "ConverseStream",
    "InvokeModel",
    "InvokeModelWithResponseStream",
)


@dataclass(frozen=True)
class LookupResult:
    """Events plus an honest account of what was NOT read.

    `by_value` preserves the grouping so a caller can report per-source counts without
    re-deriving them; `events` is the flattened view most callers want.
    """

    by_value: Dict[str, list] = field(default_factory=dict)
    # Attribute values whose walk stopped on the page cap or the time budget.
    capped: tuple = ()
    # Attribute values whose walk stopped because the caller's target was reached.
    at_target: tuple = ()
    # Attribute values whose lookup raised. Their absence from `events` is an artifact
    # of the failure, not a fact about the account.
    failed: tuple = ()
    #: value -> the AWS error CODE its walk died on, e.g.
    #: `{"bedrock.amazonaws.com": "ThrottlingException"}`. Keyed only for values in
    #: `failed`, and only where AWS supplied a contractual code - a `BotoCoreError` never
    #: reached a service and must not be given a synthetic one, so it falls back to the
    #: exception CLASS name. Carried structurally for the same reason
    #: `aws_paging.PageResult.error_code` is: "the read failed" and "the read was
    #: throttled" need different sentences, and only the code can tell them apart.
    #: Never holds the AWS message tail, which carries ARNs and account ids.
    failure_codes: Dict[str, str] = field(default_factory=dict)
    max_pages: int = CT_MAX_PAGES
    budget_s: float = CT_BUDGET_S

    @property
    def events(self) -> list:
        out: list = []
        for group in self.by_value.values():
            out.extend(group)
        return out

    @property
    def complete(self) -> bool:
        """True when every value was walked to the end of the window."""
        return not (self.capped or self.at_target or self.failed)

    @property
    def note(self) -> Optional[str]:
        """Caveats to surface on the response, or None when nothing was cut short.

        None is meaningful: it means the counts derived from these events are totals
        for the window, not floors.
        """
        parts: List[str] = []
        if self.capped:
            parts.append(
                f"CloudTrail paging stopped at the {self.max_pages}-page / "
                f"{int(self.budget_s)}s bound for {', '.join(sorted(self.capped))}; "
                "counts are a floor, not a total"
            )
        if self.at_target:
            parts.append(
                f"Read only the most recent events for {', '.join(sorted(self.at_target))} "
                "up to the requested limit; counts are a floor, not a total"
            )
        if self.failed:
            # Name the AWS error code per value where AWS gave one. Without it this read
            # "CloudTrail lookup failed for bedrock.amazonaws.com", which cannot tell an
            # operator whether to grant a permission, enable a trail, or simply wait out
            # a throttle - and those are the three causes, with very different responses.
            # The code only; never the message tail.
            named = ", ".join(
                f"{v} ({self.failure_codes[v]})" if v in self.failure_codes else v
                for v in sorted(self.failed)
            )
            parts.append(
                f"{LOOKUP_FAILED_MARKER} for {named}; those values are UNMEASURED and any "
                "rows already read for them were discarded, so their counts are unknown "
                "rather than zero"
            )
        return "; ".join(parts) if parts else None


def lookup_events_paged(
    client,
    *,
    attribute_key: str,
    attribute_values: Sequence[str],
    start_time: datetime,
    end_time: Optional[datetime] = None,
    target_per_value: Optional[int] = None,
    page_size: int = CT_PAGE_SIZE,
    max_pages: int = CT_MAX_PAGES,
    budget_s: float = CT_BUDGET_S,
    parallel: bool = True,
) -> LookupResult:
    """Page `cloudtrail:LookupEvents` for each attribute value, bounded and disclosed.

    Args:
        client: a boto3 CloudTrail client. Passed in rather than built here so the
            caller owns region selection - the wrong region does not raise, it just
            returns another region's (usually empty) history.
        attribute_key: e.g. "EventName" or "EventSource". LookupEvents accepts exactly
            one attribute per call, which is why values are walked separately.
        attribute_values: one paged walk per value.
        start_time / end_time: the lookup window.
        target_per_value: stop a value's walk once it has this many events. Reaching it
            is recorded in `at_target` and disclosed, because "the 200 most recent" is
            not "all of them".
        page_size: capped at CT_PAGE_SIZE - a larger value would be silently clamped by
            the service anyway, and pretending otherwise is how this bug class started.
        max_pages / budget_s: bounds on a single pass.
        parallel: walk values concurrently. One thread per value; there are never more
            than a handful.

    Raises:
        ParamValidationError: propagated deliberately. It subclasses BotoCoreError, so
            a broad `except (ClientError, BotoCoreError)` would report a *programming*
            error - a malformed parameter this code built - as an AWS-side outage, and
            degrade honestly to the wrong conclusion.
    """
    if page_size > CT_PAGE_SIZE:
        # Clamp locally and say so. Left to the service, this is invisible.
        logger.debug(
            "Requested CloudTrail page size %d exceeds the API ceiling; using %d",
            page_size, CT_PAGE_SIZE,
        )
        page_size = CT_PAGE_SIZE

    # monotonic, not wall clock: an NTP step must not be able to extend this budget or
    # expire it instantly.
    deadline = time.monotonic() + budget_s

    def _walk(value: str):
        """Return (events, capped, at_target) for one attribute value."""
        out: list = []
        token = None
        pages = 0
        while pages < max_pages and time.monotonic() < deadline:
            kwargs = {
                "LookupAttributes": [
                    {"AttributeKey": attribute_key, "AttributeValue": value}
                ],
                "StartTime": start_time,
                "MaxResults": page_size,
            }
            if end_time is not None:
                kwargs["EndTime"] = end_time
            if token:
                kwargs["NextToken"] = token
            resp = client.lookup_events(**kwargs)
            pages += 1
            out.extend(resp.get("Events", []))
            token = resp.get("NextToken")

            if target_per_value is not None and len(out) >= target_per_value:
                # Reaching the caller's limit does not by itself mean anything was hidden.
                # It hides history in exactly two cases: more events are waiting behind a
                # NextToken, or this page overshot and the slice below discards events that
                # really are in the window. If neither holds, the target simply landed at or
                # above the true total and the count is exact - reporting a "counts are a
                # floor" caveat there would be its own small dishonesty, and an unfalsifiable
                # one, since the reader cannot tell a real caveat from a reflexive one.
                hid_history = bool(token) or len(out) > target_per_value
                return out[:target_per_value], False, hid_history

            if not token:
                return out, False, False       # walked the whole window
        return out, True, False                # hit the page cap or the time budget

    by_value: Dict[str, list] = {}
    capped: List[str] = []
    at_target: List[str] = []
    failed: List[str] = []
    failure_codes: Dict[str, str] = {}

    def _record(value: str, outcome) -> None:
        events, was_capped, hit_target = outcome
        by_value[value] = events
        if was_capped:
            capped.append(value)
        if hit_target:
            at_target.append(value)

    def _record_failure(value: str, e: BaseException) -> None:
        """One failed value: no rows, named in `failed`, attributed where AWS attributed it.

        `by_value[value] = []` is the row-discarding half and it is deliberate. `_walk`
        accumulates into a local, so a walk that dies on page 9 of 40 loses the eight pages
        it had already read - and that is the CORRECT outcome. A fragment of a window is
        not a measurement of that window, and merging it would put the value in `events`
        and in this failure list simultaneously, which is exactly the shape that let the
        Service Quotas defect publish a 0.4% sample as a complete posture.
        """
        # The contractual AWS code where there is one; otherwise the exception CLASS, which
        # names the same fault ("EndpointConnectionError") without the free text. Never a
        # synthetic code - None would mean "the call never reached CloudTrail", which is a
        # different fact from a denial.
        response = getattr(e, "response", None)
        code = None
        if isinstance(response, dict):
            code = (response.get("Error") or {}).get("Code")
        failure_codes[value] = str(code) if code else type(e).__name__
        # WARNING, not debug. A lookup that fails on every request is
        # invisible at debug level, and its emptiness is indistinguishable
        # from "this account has no AI activity" - which is exactly how
        # three services came to report a measured zero they never measured.
        #
        # MASKED. This used to interpolate `e` bare. A botocore message quotes the calling
        # principal's own `assumed-role/<role>/<session>` ARN and the resource ARN, so the
        # account id reached the log on the path every CloudTrail reader in Govern uses.
        # The error code and the attribute value are untouched, so the line stays just as
        # diagnosable. See core/security_utils.mask_aws_error on why the ARN pass must run
        # before the account-id pass.
        logger.warning(
            "CloudTrail %s=%s lookup failed (%s): %s",
            attribute_key, value, failure_codes[value], mask_aws_error(str(e)),
        )
        by_value[value] = []
        failed.append(value)

    # The pool is capped at the API's documented 2/s ceiling, NOT at len(attribute_values).
    # See CT_MAX_WORKERS for the measurement; the short version is that a wider pool
    # against a rate-limited API cannot finish sooner and can only turn latency into
    # throttles, and a throttle here discards rows.
    workers = min(len(attribute_values), CT_MAX_WORKERS)
    if parallel and workers > 1:
        with ThreadPoolExecutor(max_workers=workers) as pool:
            futures = {pool.submit(_walk, v): v for v in attribute_values}
            for fut in as_completed(futures):
                value = futures[fut]
                try:
                    _record(value, fut.result())
                except ParamValidationError:
                    raise
                except (ClientError, BotoCoreError) as e:
                    _record_failure(value, e)
    else:
        for value in attribute_values:
            try:
                _record(value, _walk(value))
            except ParamValidationError:
                raise
            except (ClientError, BotoCoreError) as e:
                _record_failure(value, e)

    return LookupResult(
        by_value=by_value,
        capped=tuple(capped),
        at_target=tuple(at_target),
        failed=tuple(failed),
        failure_codes=failure_codes,
        max_pages=max_pages,
        budget_s=budget_s,
    )
