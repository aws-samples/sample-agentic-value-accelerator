"""Bounded, honest paging for AWS `list_*` operations, with truncation disclosed.

The sibling module `core/cloudtrail_paging` handles CloudTrail specifically, because
`LookupEvents` takes one lookup attribute per call and needs a walk per value. This module
is for the ordinary case: a `list_*` operation whose result feeds a count or a per-item
loop.

The defect this exists to stop is the same one, in its milder form. Across the Govern
services, calls like `list_agents(maxResults=100)` read ONE page and reported
`total=len(items)`. The request is legal - unlike the CloudTrail case, nothing is being
silently clamped - but there is no pagination, so the number is a hard ceiling reported as
a measurement. A fleet of 300 agents reports 100. That is invisible on a small account and
becomes wrong at exactly the moment the estate grows, which is the worst possible time for
a governance dashboard to start understating.

Two deliberate design choices:

**Paginators, not hand-rolled NextToken loops.** Every operation this module is used for
answers `client.can_paginate(op) is True` (verified at each call site). The paginator
knows each service's token field, so the same code works whether the service spells it
`nextToken`, `NextToken`, or `Marker`, and there is no token threading to get wrong.

**`MaxItems` for the bound, because that is what makes truncation detectable.** Breaking
out of a paginator loop by hand leaves `PageIterator.resume_token` as None, so a
hand-bounded walk CANNOT tell "I stopped early and more exists" from "I read everything" -
measured against botocore 1.43.10, resume_token was None in both cases. Passing `MaxItems`
lets the iterator stop itself, and then resume_token is populated only when data actually
remains. Verified, including the edge case that matters most: `MaxItems=3` against exactly
3 items yields resume_token None, so an exact count does not acquire a false caveat.

**The AWS error CODE survives the walk.** This module used to catch `ClientError` and keep
only `str(e)`, which dropped the one field a caller needs to tell "I am missing a grant"
from "this service is switched off" from "there really are zero rows". Three separate
regex workarounds grew up to claw the code back out of the message text -
`govern_agentcore_service._code_from_error_text`, `govern_data_catalog_service.
_degraded_from_error`, and the parenthesised-word scan in each - all parsing a botocore
`__str__` template that botocore does not promise to keep. `error_code`, `api` and
`service` are now carried structurally, so the denial a surface reports is the denial AWS
returned. The three fields are ADDITIVE: every pre-existing caller that reads `items`,
`failed`, `error`, `note` or `complete` is unaffected.

**`error_type` closes the codeless half of that.** A `BotoCoreError` has no contractual
code, and for a while that left exactly one diagnostic on the table - `str(e)` - so the
codeless branch of `note` pasted AWS free text into responses and eight services
interpolated the same text into their own sentences. The exception CLASS name names the
same fault ("EndpointConnectionError", "ConnectTimeoutError") and carries no endpoint
URL, ARN or account id, so `failure_reason` can always answer "why" in one safe phrase:
`"AccessDeniedException on bedrock:ListGuardrails"`. `error_code` still outranks it -
what AWS said beats what our client inferred - and neither is ever synthesised.
"""

from __future__ import annotations

import logging
import time
from dataclasses import dataclass
from typing import Any, Optional

from botocore.exceptions import BotoCoreError, ClientError, ParamValidationError

from core.security_utils import mask_aws_error

logger = logging.getLogger(__name__)

# Default ceiling on a single bounded walk. High enough that no realistic governed estate
# hits it during a dashboard load, low enough that a runaway account cannot hang a request.
DEFAULT_MAX_ITEMS = 5000

# Wall-clock budget for one walk. Reaching it is disclosed, never swallowed.
DEFAULT_BUDGET_S = 25.0

PAGE_FAILED_MARKER = "AWS list call failed"

#: AWS error codes that mean "this identity is not allowed to do that", as distinct from
#: "the service is not enabled here" or "the resource is gone". Spellings vary by service
#: and all of the ones below are real: IAM-authorized services return
#: `AccessDeniedException`, S3 returns `AccessDenied`, EC2 returns
#: `UnauthorizedOperation`, and an identity whose credentials AWS cannot place at all
#: returns `UnrecognizedClientException` or `InvalidClientTokenId` - which is what a
#: broken role assumption looks like from the far side, so it belongs in this set.
DENIAL_CODES = frozenset({
    "AccessDenied",
    "AccessDeniedException",
    "AuthorizationError",
    "InvalidClientTokenId",
    "UnauthorizedAccess",
    "UnauthorizedException",
    "UnauthorizedOperation",
    "UnrecognizedClientException",
})

#: botocore service name -> IAM service prefix, for the services where they differ.
#:
#: This map is hand-maintained ON PURPOSE and the alternatives were measured. Neither
#: `ServiceModel.signing_name` nor `.endpoint_prefix` is the IAM prefix, and the two
#: disagree with each other as well - measured on botocore 1.43.108:
#:
#:   client id                 signing_name     endpoint_prefix        IAM prefix
#:   cloudwatch                monitoring       monitoring             cloudwatch
#:   sagemaker                 sagemaker        api.sagemaker          sagemaker
#:   resourcegroupstaggingapi  tagging          tagging                tag
#:   stepfunctions             states           states                 states
#:   bedrock-agent-runtime     bedrock          bedrock-agent-runtime  bedrock
#:
#: `cloudwatch` is the row that settles it: BOTH botocore fields say `monitoring`, and
#: `monitoring:` is not an IAM prefix at all (service-authorization reference,
#: list_cloudwatch.html: "service prefix: cloudwatch"). Deriving from either field there
#: produces an action string that reviews clean and names a service IAM has never heard
#: of, which is why `cloudwatch` is deliberately ABSENT from this map - the client id is
#: already the right answer. `ServiceModel.service_name` is right for the large majority,
#: so only the exceptions are listed, and the default is identity.
#:
#: A service absent from this map falls through to its botocore name. That is a guess for
#: anything new - correct so far for every client at the call sites, and the fallback is
#: stated rather than silent (see `iam_action`).
#:
#: THIS MAP IS DUPLICATED, deliberately, by `ACTION_PREFIX` in
#: tests/test_govern_iam_action_inventory.py, which derives the same prefix for the IAM
#: gate. The duplication is what lets that gate fail when THIS map is wrong; importing it
#: there would make both sides agree on the same mistake. Adding an entry here therefore
#: requires adding it there too, and
#: `test_every_runtime_prefix_entry_appears_in_this_map` enforces exactly that direction
#: (the test map may carry extras for clients that never reach this module).
_IAM_SERVICE_PREFIX: dict[str, str] = {
    # The AgentCore control plane authorizes under the data plane's prefix.
    "bedrock-agentcore-control": "bedrock-agentcore",
    # Every Bedrock client authorizes under one prefix.
    "bedrock-agent": "bedrock",
    "bedrock-agent-runtime": "bedrock",
    "bedrock-runtime": "bedrock",
    "accessanalyzer": "access-analyzer",
    "service-quotas": "servicequotas",
    "resourcegroupstaggingapi": "tag",
    "stepfunctions": "states",
    # IAM Identity Center. A fifth counterexample to the idea that the client id can be
    # used as the IAM prefix: the boto3 client is `sso-admin`, and there is no
    # `sso-admin:` IAM prefix at all - the admin APIs authorize under `sso:`, while the
    # directory APIs keep their own `identitystore:` prefix (so `identitystore` is
    # correctly absent from this map).
    #
    # Caught by tests/test_govern_iam_action_inventory.py rather than by reading: after
    # the role template was granted the correct `sso:*` actions, the gate still reported
    # four `sso-admin:*` actions ungranted, because the inventory composed the prefix from
    # the client id. The template was right and this map was wrong, which is the failure
    # direction worth noticing - a policy that grants `sso-admin:*` would look complete
    # and authorize nothing.
    "sso-admin": "sso",
}

#: (iam_prefix, ApiOperationName) -> IAM action, for operations whose IAM action is not
#: spelled like the API call. There is no way to compute these - each one comes from the
#: service's own authorization reference, and both entries below are recorded in
#: `infrastructure/iam/ava-govern-required-actions.md` section 1.
#:
#: Only operations actually reachable through this module are listed. The wider set in that
#: document (`s3:GetBucketEncryption` -> `s3:GetEncryptionConfiguration`, `s3:HeadObject`
#: -> `s3:GetObject`, and the rest of the S3 family) is deliberately absent: none of them
#: is a paginable list operation, so none of them can arrive here, and carrying a mapping
#: no code path can reach is how a map starts drifting from the thing it describes.
_IAM_ACTION_OVERRIDE: dict[tuple[str, str], str] = {
    # There is no `budgets:DescribeBudgets` action at all.
    ("budgets", "DescribeBudgets"): "budgets:ViewBudget",
    ("budgets", "DescribeBudgetActionsForBudget"): "budgets:DescribeBudgetActionsForBudget",
    # API Gateway authorizes by HTTP verb, so every GET* operation is one action.
    ("apigateway", "GetRestApis"): "apigateway:GET",
    ("apigateway", "GetStages"): "apigateway:GET",
}


def iam_action(service: Optional[str], api: Optional[str]) -> Optional[str]:
    """Best available IAM action string for one AWS API call, or None if unknown.

    `service` is a botocore service name (`client.meta.service_model.service_name`) and
    `api` the CamelCase operation name. Returns `"<iam-prefix>:<Action>"`.

    Honest about its own limits, because the whole point of this string is to be pasted
    into a policy: the prefix is mapped where the botocore name is wrong and falls back to
    the botocore name otherwise, and the action is the API operation unless an explicit
    override says the two are spelled differently. A service or operation this module has
    never seen therefore yields a plausible action rather than a verified one. It is
    always correct about WHICH CALL was denied, which is the part a reader cannot get any
    other way.
    """
    if not api:
        return None
    prefix = _IAM_SERVICE_PREFIX.get(service or "", (service or "").strip())
    if not prefix:
        return None
    return _IAM_ACTION_OVERRIDE.get((prefix, api), f"{prefix}:{api}")


def _client_facts(client, op_name: str) -> tuple[Optional[str], Optional[str]]:
    """(botocore service name, CamelCase API operation) for a client + snake_case op.

    Read off the client BEFORE the call, so the attribution survives a failure that never
    reaches AWS at all (a connect timeout, an unresolvable endpoint) and therefore carries
    no `operation_name`. `method_to_api_mapping` is botocore's own table, so the CamelCase
    name is exact rather than derived - `list_findings_v2` is `ListFindingsV2`, which no
    snake-to-camel rule gets right.

    Best effort by construction: callers pass stubs and test doubles, and an attribution
    that raised would turn a disclosed degrade into a 500.
    """
    service: Optional[str] = None
    api: Optional[str] = None
    try:
        service = client.meta.service_model.service_name
    except Exception:  # noqa: BLE001 - attribution must never break a read
        pass
    try:
        api = client.meta.method_to_api_mapping.get(op_name)
    except Exception:  # noqa: BLE001
        pass
    return service, api


def _error_code(exc: BaseException) -> Optional[str]:
    """The contractual AWS error code, or None when there is not one.

    A `BotoCoreError` (connect timeout, endpoint resolution, no credentials) never reached
    a service, so it has no code and must not be given a synthetic one: `None` here is the
    difference between "AWS denied this" and "the call never arrived", and inventing a
    code would make a network fault look like a policy decision.
    """
    response = getattr(exc, "response", None)
    if not isinstance(response, dict):
        return None
    code = (response.get("Error") or {}).get("Code")
    return str(code) if code else None


@dataclass(frozen=True)
class PageResult:
    """Items plus an honest account of whether they are all of them."""

    items: list
    # More items existed beyond the bound this walk applied.
    truncated: bool = False
    # The walk stopped on the wall-clock budget. Distinct from `truncated`: a timed-out
    # walk cannot even tell how much it missed.
    timed_out: bool = False
    # The call raised. An empty `items` here is an artifact of the failure, NOT a fact
    # about the account, and must never be cached or reported as a measured zero.
    failed: bool = False
    error: Optional[str] = None
    op: str = ""
    # --- additive attribution, all three None unless the walk failed against AWS -------
    # The contractual AWS error code, e.g. "AccessDeniedException". None for a failure
    # that never reached a service, which is a different fact and not a missing value.
    error_code: Optional[str] = None
    # CamelCase AWS API operation, e.g. "ListTagsForResource". Set even when the call
    # never left the process, because it is read off the client rather than the error.
    api: Optional[str] = None
    # botocore service name of the client, e.g. "bedrock-agentcore-control". NOT the IAM
    # prefix - use `iam_action` / the `denied_action` property for that.
    service: Optional[str] = None
    # The botocore EXCEPTION CLASS name, e.g. "ClientError", "EndpointConnectionError",
    # "ConnectTimeoutError". The only diagnostic a codeless failure has that is safe to
    # publish: a class name carries no ARN, no account id and no request context, unlike
    # `error`. `error_code` outranks it wherever both exist - a contractual code is a
    # statement by AWS, a class name is a statement about our client - but without it the
    # whole class of failures that never reached a service could only be described either
    # generically ("the read failed") or by pasting AWS free text into a response.
    error_type: Optional[str] = None

    @property
    def complete(self) -> bool:
        """True when this is genuinely every item, so len(items) is an exact total."""
        return not (self.truncated or self.timed_out or self.failed)

    @property
    def denied(self) -> bool:
        """True when AWS refused this call on authorization grounds.

        The one question every degraded Govern surface needs answered and could not ask:
        a denial is a missing grant the operator can fix, while every other failure is
        either an outage or a service that is simply not switched on. Both render as
        "unmeasured" today, and they need different sentences.
        """
        return bool(self.error_code) and self.error_code in DENIAL_CODES

    @property
    def denied_action(self) -> Optional[str]:
        """The IAM action this walk called, e.g. "bedrock-agentcore:ListTagsForResource".

        Populated whenever the service and operation are known, which is every walk, not
        only a failed one - it is a fact about the call rather than about the failure, and
        a truncated walk is worth attributing too. `failed` and `denied` are what say
        whether anything went wrong; this only says WHAT was asked for.

        See `iam_action` for exactly how far this string can be trusted.
        """
        return iam_action(self.service, self.api)

    @property
    def failure_reason(self) -> Optional[str]:
        """Why this walk failed, as a phrase a caller can drop into its own sentence.

        `"AccessDeniedException on bedrock:ListGuardrails"`. None when the walk did not
        fail, so `if read.failure_reason` is a safe test and an unmeasured surface cannot
        acquire a reason it does not have.

        This exists because `note` is a whole sentence with its own leading marker, and
        two thirds of the Govern services need the fact INSIDE a sentence they already
        wrote ("Guardrail list unavailable (...), so attachment could not be measured").
        Those call sites were interpolating `str(PageResult.error)` - the raw botocore
        message - for want of anything shorter, which lost the structure the walk had
        already captured and carried the AWS message tail into a response. Every one of
        them now interpolates this instead.

        Never None when `failed` is True: the fallback chain ends in the operation name,
        because a caller that cannot name a code must still be able to say something true
        about WHAT did not answer.
        """
        if not self.failed:
            return None
        subject = self.denied_action or self.op or "the read"
        # error_code first: it is AWS's own statement. error_type is ours, and is all
        # there is for a failure that never reached a service.
        code = self.error_code or self.error_type
        return f"{code} on {subject}" if code else f"{subject} did not answer"

    @property
    def note(self) -> Optional[str]:
        """Caveat to surface on the response, or None when the count is exact.

        None is load-bearing: it is the difference between "this is the total" and "this is
        a floor". Returning a caveat when the walk was complete would be its own small
        dishonesty, and an unfalsifiable one, since a reader cannot tell a reflexive
        caveat from a real one.

        The failed branch leads with PAGE_FAILED_MARKER as it always has - callers and
        tests match on it - and now names the code and the action behind it instead of
        pasting the raw botocore message. That is two improvements in one change: an
        operator gets a grant they can act on, and the message tail, which is AWS free
        text and routinely carries an ARN and an account id, stops reaching the response.
        The raw text is still on `error` for logging, where masking is applied at the
        point of use.
        """
        if self.failed:
            if self.error_code:
                subject = self.denied_action or self.op
                # "a denied read", not "a missing grant". An error CODE cannot tell those
                # two apart: several services return AccessDeniedException when the
                # service is simply NOT ENABLED in the region - measured live, macie2 in
                # a region without Macie answers exactly that, and
                # api/routes/govern_audit_manager.py records the same for Audit Manager,
                # where iam:SimulatePrincipalPolicy proved the action WAS allowed. Naming
                # the grant is right; asserting it is the cause is not.
                tail = (
                    " - a denied read, not a count of zero"
                    if self.denied
                    else " - the count is unknown, not zero"
                )
                return f"{PAGE_FAILED_MARKER}: {self.error_code} on {subject}{tail}"
            # No contractual code: the call never reached AWS, so there is nothing AWS
            # said to quote. This used to interpolate `self.error` - the raw botocore
            # message - on the grounds that it was the only diagnostic available. It was
            # not: `error_type` is the exception CLASS, which names the same fault class
            # ("EndpointConnectionError", "ConnectTimeoutError") without the free text.
            # The text routinely carries an endpoint URL and, for a credential fault, the
            # caller's own ARN, and this note is published in responses. The full text
            # stays on `error` for logging, where masking is applied at the point of use.
            return (
                f"{PAGE_FAILED_MARKER}: {self.failure_reason}"
                " - the count is unknown, not zero"
            )
        if self.timed_out:
            return (
                f"{self.op} paging stopped at its time budget after {len(self.items)} "
                "items; the count is a floor, not a total"
            )
        if self.truncated:
            return (
                f"{self.op} returned more than the {len(self.items)}-item bound applied "
                "here; the count is a floor, not a total"
            )
        return None


def denial_note(subject: str, result: Optional[PageResult]) -> str:
    """One sentence for the honest-degrade `note` of a surface whose read failed.

    Lives here, not in each service, because three services had grown three different
    phrasings of the same fact and only one of them named a grant. The wording has to
    carry three things at once:

    * **"could not be read", outright.** These surfaces render a count, so the note is
      all that stands between a reader and the conclusion that the estate is empty. It
      cannot sound like a rounding caveat - the truncation notes already occupy that
      register and a reader who cannot tell them apart will read the louder one as noise.
    * **The call AWS refused, when AWS named one.** "AccessDeniedException on
      `bedrock-agentcore:ListTagsForResource`" is a sentence an operator can act on
      without opening the backend logs, and attributing the denial is the entire point of
      carrying `error_code` through the walk.
    * **Nothing from the AWS message tail.** It is service free text and routinely
      carries an ARN and an account id. The full text stays on `PageResult.error` for
      logging, where masking is applied at the point of use.

    What it deliberately does NOT claim is that a denial is a *missing grant*. An error
    code cannot establish that: several services return `AccessDeniedException` when the
    service is simply not enabled in the region. Measured live - macie2 in a region
    without Macie answers `AccessDeniedException: Macie is not enabled`, and
    `api/routes/govern_audit_manager.py:190-219` records the same for Audit Manager, where
    `iam:SimulatePrincipalPolicy` proved the action was already allowed. So the sentence
    names the refused action and offers both causes, which is as far as the evidence goes.
    Separating them needs a second call (`iam:SimulatePrincipalPolicy`) and is a different
    feature.

    `result=None` is accepted for the caller that has no PageResult to offer (a read that
    raised before paging began); it degrades to the unattributed sentence rather than
    inventing an attribution.
    """
    if result is None or not result.error_code:
        # A codeless failure has no statement by AWS to quote, so "permissions or
        # enablement" is the wrong pair of causes to offer - a missing code is what a
        # transport, endpoint or credential fault looks like. `failure_reason` names the
        # exception class and the call, which is as far as the evidence goes and is still
        # actionable. `result=None` keeps the unattributed sentence rather than inventing
        # an attribution.
        if result is not None and result.failure_reason:
            return (
                f"{subject} could not be read: {result.failure_reason}. AWS returned no "
                f"error code for it, so this is not a denial - and not a count of zero."
            )
        return (
            f"{subject} could not be read; this is a permissions or enablement failure, "
            "not a count of zero."
        )
    action = result.denied_action or result.op
    if result.denied:
        return (
            f"{subject} could not be read: AWS returned {result.error_code} on {action}. "
            f"Grant that action, or confirm the service is enabled in this region - some "
            f"services report 'not enabled' as a denial. Either way this is not a count "
            f"of zero."
        )
    return (
        f"{subject} could not be read: AWS returned {result.error_code} on {action}. "
        "The count is unknown, not zero."
    )


def paginate_bounded(
    client,
    op_name: str,
    result_key: str,
    *,
    max_items: int = DEFAULT_MAX_ITEMS,
    page_size: Optional[int] = None,
    budget_s: float = DEFAULT_BUDGET_S,
    **op_kwargs: Any,
) -> PageResult:
    """Page an AWS `list_*` operation to completion within a bound, and say if it truncated.

    Args:
        client: a boto3 client. Passed in rather than built here so the caller owns region
            selection: the wrong region does not raise, it returns another region's
            (usually empty) inventory.
        op_name: snake_case operation, e.g. "list_agents".
        result_key: the response field holding the items, e.g. "agentSummaries".
        max_items: bound on items collected. Exceeding it sets `truncated`.
        page_size: per-request page size. Omit to let the service choose; the paginator
            passes it through as the operation's own limit parameter.
        budget_s: wall-clock budget. Uses `time.monotonic`, not wall clock, so an NTP step
            cannot silently extend or expire the window.
        **op_kwargs: forwarded to the operation (e.g. gatewayIdentifier=...).

    Raises:
        ParamValidationError: propagated deliberately. It subclasses BotoCoreError, so a
            broad `except (ClientError, BotoCoreError)` would report a malformed request
            THIS code built as an AWS-side outage, and degrade honestly to a conclusion
            that is wrong for a reason nobody can see.
    """
    if not client.can_paginate(op_name):
        # Not a supported shape here. Better to say so than to silently read one page.
        raise ValueError(
            f"{op_name} is not paginable on this client; use the operation directly "
            "and disclose the bound yourself"
        )

    config: dict = {"MaxItems": max_items}
    if page_size is not None:
        config["PageSize"] = page_size

    deadline = time.monotonic() + budget_s
    items: list = []
    timed_out = False
    # Read before the call so the attribution exists even for a failure that never
    # reaches AWS and therefore carries no operation name of its own.
    service, api = _client_facts(client, op_name)

    try:
        paginator = client.get_paginator(op_name)
        page_iterator = paginator.paginate(PaginationConfig=config, **op_kwargs)
        for page in page_iterator:
            items.extend(page.get(result_key, []))
            if time.monotonic() >= deadline:
                timed_out = True
                break
        # Only meaningful when the iterator stopped itself on MaxItems. After a manual
        # break it is None regardless of what remains, which is why `timed_out` is
        # tracked separately rather than inferred from this.
        truncated = bool(page_iterator.resume_token) and not timed_out
    except ParamValidationError:
        raise
    except (ClientError, BotoCoreError) as e:
        code = _error_code(e)
        # Log the attributed action, not just the snake_case method: this line is what an
        # operator greps when a surface reads unmeasured, and it has to name a grant.
        #
        # MASKED. The docstrings above promise the raw text "stays on `error` for logging,
        # where masking is applied at the point of use" - this is that point, and it was
        # interpolating `e` bare. A denied botocore message quotes the caller's own
        # assumed-role ARN and the resource ARN, so the account id reached the log on the
        # shared paging path that nearly every Govern read goes through. The error CODE and
        # the IAM action are unaffected, so the line stays just as diagnosable.
        logger.warning(
            "Paged %s failed after %d items (%s on %s): %s",
            op_name, len(items), code or type(e).__name__,
            iam_action(service, api) or op_name, mask_aws_error(str(e)),
        )
        return PageResult(
            items=items, failed=True, error=str(e), op=op_name,
            error_code=code, api=api, service=service,
            error_type=type(e).__name__,
        )

    if timed_out:
        logger.warning(
            "Paged %s stopped at its %.0fs budget with %d items collected",
            op_name, budget_s, len(items),
        )
    elif truncated:
        logger.warning(
            "Paged %s hit its %d-item bound; more items exist", op_name, max_items
        )

    return PageResult(
        items=items, truncated=truncated, timed_out=timed_out, op=op_name,
        api=api, service=service,
    )


def paginate_bounded_manual(
    client,
    op_name: str,
    result_key: str,
    *,
    token_param: str = "NextToken",
    token_field: str = "NextToken",
    max_items: int = DEFAULT_MAX_ITEMS,
    budget_s: float = DEFAULT_BUDGET_S,
    **op_kwargs: Any,
) -> PageResult:
    """Same contract as `paginate_bounded`, for operations botocore cannot paginate.

    A handful of AWS operations return a `NextToken` but have no entry in botocore's
    paginator model, so `can_paginate()` is False and `paginate_bounded` (correctly)
    refuses them. `glue:ListDataQualityRulesets` is one: verified on botocore 1.43.10,
    `can_paginate("list_data_quality_rulesets")` is False while the response shape carries
    `NextToken`. Reading its first page and counting it is the same defect as everywhere
    else, so it needs the same disclosure rather than an exemption.

    Prefer `paginate_bounded` whenever `client.can_paginate(op_name)` is True: the
    paginator knows each service's token field from the service model, and there is no
    threading to get wrong. This function exists only for the residue.

    Truncation detection here is actually MORE direct than in the paginator path. That
    path has to lean on `PageIterator.resume_token` because a manual `break` destroys the
    signal; here the token is in hand, so "more remains" is read straight off the
    response. The one subtlety preserved from `paginate_bounded`: reaching `max_items`
    only counts as truncation when items really remained beyond it, so a bound that lands
    exactly on the total emits no caveat.

    Do NOT pass the operation's own page-size parameter as `page_size`; put it in
    `op_kwargs` under its real name (`MaxResults=1000`), since without a paginator model
    there is nothing that knows what this operation calls it.

    Raises:
        ParamValidationError: propagated deliberately, for the reason given on
            `paginate_bounded` - a malformed request THIS code built must not be reported
            as an AWS-side outage.
    """
    # monotonic, not wall clock, so an NTP step cannot extend or expire the budget.
    deadline = time.monotonic() + budget_s
    items: list = []
    token: Optional[str] = None
    operation = getattr(client, op_name)
    service, api = _client_facts(client, op_name)

    try:
        while True:
            kwargs = dict(op_kwargs)
            if token:
                kwargs[token_param] = token
            response = operation(**kwargs)
            items.extend(response.get(result_key) or [])
            token = response.get(token_field) or None

            if len(items) >= max_items:
                # Landing ON the total is the trap: from inside the loop it looks the same
                # as truncation. The honest discriminator is that nothing remained.
                truncated = len(items) > max_items or token is not None
                del items[max_items:]
                if truncated:
                    logger.warning(
                        "Paged %s hit its %d-item bound; more items exist",
                        op_name, max_items,
                    )
                return PageResult(
                    items=items, truncated=truncated, op=op_name,
                    api=api, service=service,
                )

            if not token:
                # Walked the whole list.
                return PageResult(items=items, op=op_name, api=api, service=service)

            # Checked AFTER the completion test, so a walk that finishes exactly as the
            # budget expires is reported complete rather than acquiring a false caveat.
            if time.monotonic() >= deadline:
                logger.warning(
                    "Paged %s stopped at its %.0fs budget with %d items collected",
                    op_name, budget_s, len(items),
                )
                return PageResult(
                    items=items, timed_out=True, op=op_name, api=api, service=service,
                )
    except ParamValidationError:
        raise
    except (ClientError, BotoCoreError) as e:
        code = _error_code(e)
        # Masked for the same reason as the paginator branch above: a botocore message
        # quotes the calling principal's ARN, and this is the point of use.
        logger.warning(
            "Paged %s failed after %d items (%s on %s): %s",
            op_name, len(items), code or type(e).__name__,
            iam_action(service, api) or op_name, mask_aws_error(str(e)),
        )
        return PageResult(
            items=items, failed=True, error=str(e), op=op_name,
            error_code=code, api=api, service=service,
            error_type=type(e).__name__,
        )
