"""Govern Security Hub AI Inventory service — discovers AI workloads via Security Hub.

Queries Security Hub for AI-related resources (Bedrock, SageMaker) to support
the AI asset inventory and shadow AI detection. Follows the govern_cost
convention: honest live/source/note, graceful live=False fallback, TTL cache.
"""

from __future__ import annotations

import logging
import time
from dataclasses import dataclass, replace as dataclass_replace
from typing import Callable, Optional

import boto3
from botocore.exceptions import BotoCoreError, ClientError, ParamValidationError

from core.aws_paging import PageResult, denial_note, paginate_bounded
from core.security_utils import (
    mask_account_id,
    mask_arn,
    mask_arn_in_text,
    sanitize_finding_title,
)
from core.ttl_cache import get_or_load
from core import aws_clients

logger = logging.getLogger(__name__)

_CACHE_TTL = 300  # 5 min

# Per-request page sizes, set to each API's real maximum rather than a round number.
# A round number here is precisely how this bug class starts: it reads as a performance
# knob, so nobody revisits it, and then it becomes a ceiling on a reported total.
_BEDROCK_MAX = 1000       # bedrock:ListGuardrails maxResults max
_BEDROCK_AGENT_MAX = 1000  # bedrock-agent:ListAgents / ListKnowledgeBases maxResults max
_SAGEMAKER_MAX = 100      # sagemaker:ListEndpoints / ListModels MaxResults max
_SECURITY_HUB_MAX = 100   # securityhub:GetFindings MaxResults max

# Ceiling on Security Hub findings SCANNED for AI resources. The AI test is client-side,
# so this bounds the scan, not the matches - which is why hitting it makes with_findings a
# floor rather than a total.
_MAX_FINDINGS_SCANNED = 2000


@dataclass
class AIAssetSummary:
    """Summary of discovered AI assets from Security Hub.

    Every per-category count is `Optional[int]`, and None is the whole point: a category
    whose read FAILED knows nothing about the account, and `0` is the one value that
    cannot say so. These were plain `int` and a failed read landed as 0 - identical in
    the payload to a measured absence - with the only trace of the difference being a
    clause in `note`. `total` sums the categories that answered, so the three buckets
    hold: measured categories sum to `total`, unmeasured ones are excluded rather than
    zeroed, and `degraded` says at least one was excluded.
    """
    total: int
    bedrock_models: Optional[int]
    bedrock_agents: Optional[int]
    bedrock_guardrails: Optional[int]
    bedrock_knowledge_bases: Optional[int]
    sagemaker_endpoints: Optional[int]
    sagemaker_models: Optional[int]
    # None when the Security Hub finding scan failed. A zero here means "Security Hub
    # answered and no AI resource carries a finding", which is a real and good result.
    with_findings: Optional[int]
    critical_high: Optional[int]
    live: bool
    source: str
    note: Optional[str] = None
    # True only when every category was walked to the end of its list, so `total` is an
    # exact count. False means `total` is a FLOOR, and `note` says which category capped.
    complete: bool = True
    # At least one category could not be read. Its 0 is an artifact of the failure, so
    # `total` is an undercount by an unknown amount - and this response must not be cached,
    # because it says nothing about the account for that category.
    degraded: bool = False


def _mask_text(value: Optional[str]) -> Optional[str]:
    """Mask free text for publication: ARNs FIRST, then bare account ids.

    The order is not cosmetic. `_ARN` matches on a literal 12-digit account segment, so
    masking account ids first turns every ARN into `arn:aws:iam::************:assumed-role/
    <role>/<session>`, the regex no longer matches, and the role and session names survive
    into the response. Measured and fixed elsewhere in this codebase; do not reorder.
    """
    return mask_account_id(mask_arn_in_text(value))


def _mask_resource_id(value: Optional[str]) -> Optional[str]:
    """Mask a resource or finding identifier, whether or not it is an ARN.

    An ARN reduces to its resource tail AND THEN has account ids masked out of that tail.
    The second pass is not belt-and-braces, it is required: `mask_arn` removes the ARN's own
    account SEGMENT, but S3 bucket and IAM role names routinely EMBED the account id in the
    resource name, which survives into the tail. Measured against this account before the
    second pass existed - `arn:aws:s3:::sagemaker-us-east-1-<account>` published the real
    12-digit id, as did `AmazonSageMakerProvisioning-<account>`.

    Anything that is not an ARN - several Security Hub partner products emit a URL or an
    opaque product id as `Finding.Id` - goes through the free-text masker instead, because
    `mask_arn` returns a non-ARN UNCHANGED and would publish it verbatim.
    """
    if not value:
        return value
    if value.startswith("arn:"):
        return mask_account_id(mask_arn(value))
    return _mask_text(value)


@dataclass
class AIFinding:
    """One ACTIVE Security Hub finding on an AI resource, masked for publication.

    `severity` is `Optional[str]` for the usual reason: `Severity.Label` is not a required
    member of the Security Hub finding shape, and a finding that did not declare one is
    UNMEASURED, not LOW. Defaulting it would invent a severity, and a severity filter would
    then silently act on the invention.
    """

    # Finding ARN reduced to its tail. `control_id` carries the part a reader actually
    # wants (`S3.1`), so no ARN has to survive for the record to stay useful.
    id: Optional[str]
    severity: Optional[str]
    title: Optional[str]
    control_id: Optional[str]
    compliance_status: Optional[str]
    product: Optional[str]
    resource_type: Optional[str]
    resource_id: Optional[str]
    account_id: Optional[str]
    region: Optional[str]
    first_observed_at: Optional[str]
    updated_at: Optional[str]


@dataclass
class AIFindingsResult:
    """ACTIVE Security Hub findings on AI resources, over an optional look-back window.

    The counts are `Optional[int]` and `findings` is `Optional[list]` for the same reason
    `AIAssetSummary`'s are: a scan that FAILED knows nothing about the account, and `0` /
    `[]` are the two values that cannot say so. A caller must be able to tell "Security Hub
    answered and no AI resource carries an ACTIVE finding" - a real and good result - from
    "the scan never happened". `total is None` is that test.

    Three buckets, and they partition: `len(findings) == total`, and within it
    `sum(by_severity.values()) + severity_unknown == total`. `by_severity` is `{}` for a
    measured zero and `None` when unmeasured.
    """

    findings: Optional[list[AIFinding]]
    total: Optional[int]
    by_severity: Optional[dict[str, int]]
    # Findings that matched the AI test but declared no severity label. Excluded from
    # `by_severity` rather than bucketed into it, so no label is invented.
    severity_unknown: Optional[int]
    critical_high: Optional[int]
    # Findings SCANNED, which is the population the client-side AI test ran over. Published
    # because it is the only thing that distinguishes "no AI findings in 2,000 ACTIVE
    # findings" from "no AI findings in 3 ACTIVE findings". EXISTENCE IS NOT COVERAGE:
    # Security Hub being reachable is not the same fact as findings having been read.
    scanned: Optional[int]
    # The look-back window ACTUALLY applied, server-side, via the `UpdatedAt` DateFilter.
    # None means no window was applied and these are all ACTIVE findings, of any age.
    window_days: Optional[int]
    live: bool
    source: str
    note: Optional[str] = None
    # True only when the scan reached the end of the ACTIVE finding list. False means the
    # bound stopped it early, so every count here is a FLOOR - the unscanned tail may hold
    # more AI findings, because the AI test is client-side.
    complete: bool = True
    degraded: bool = False


class GovernSecurityHubAIService:
    """Service for discovering AI assets via Security Hub and related APIs."""

    # Resource types that indicate AI workloads
    AI_RESOURCE_TYPES = [
        "AwsBedrock",
        "AwsBedrockAgent",
        "AwsBedrockGuardrail",
        "AwsBedrockKnowledgeBase",
        "AwsSageMakerEndpoint",
        "AwsSageMakerModel",
        "AwsSageMakerNotebookInstance",
    ]

    # Keywords in resource IDs/ARNs that indicate AI workloads
    AI_KEYWORDS = ["bedrock", "sagemaker", "ml.", "ai-", "llm", "agent"]

    def __init__(self, region: str = "us-east-1"):
        self.region = region
        self._sh = None
        self._bedrock = None

    def _security_hub_client(self):
        if self._sh is None:
            self._sh = aws_clients.client("securityhub", self.region)
        return self._sh

    def _bedrock_client(self):
        if self._bedrock is None:
            self._bedrock = aws_clients.client("bedrock", self.region)
        return self._bedrock

    def get_ai_inventory(self) -> AIAssetSummary:
        """Get cached AI asset inventory (5 min TTL)."""
        # should_cache rejects a degraded read, not a falsy one. A measured zero from
        # reachable Bedrock/SageMaker IS live data and must cache; a zero produced by an
        # AccessDenied on one category must not, because it says nothing about the account
        # and would then be served as "0 AI assets" for the whole TTL. Truthiness
        # (`bool(r.total)`) cannot tell those two apart, which is why `degraded` exists.
        result, cached_at = get_or_load(
            f"security_hub_ai:inventory:{self.region}",
            _CACHE_TTL,
            self._fetch_ai_inventory,
            should_cache=lambda r: r.live and not r.degraded,
        )
        if result.live and (time.time() - cached_at) >= 2:
            stamp = f"Cached {int(time.time() - cached_at)}s ago"
            # ttl_cache hands back the object it still holds, so mutating result.note
            # would append a stamp per hit and grow the cached note without bound.
            # AIAssetSummary is a @dataclass, not a pydantic BaseModel, so it has no
            # model_copy — calling it raised AttributeError on every cache hit, which
            # only reproduced on the SECOND request inside a TTL window (the block is
            # guarded on cached_at being >= 2s old), so a single cold call never hit it.
            # dataclasses.replace is the equivalent: a shallow copy that swaps this one
            # top-level scalar and leaves the cached instance and its nested lists intact.
            result = dataclass_replace(
                result,
                note=f"{result.note} · {stamp}" if result.note else stamp,
            )
        return result

    @staticmethod
    def _guarded(label: str, read: Callable[[], PageResult]) -> PageResult:
        """Run one inventory read so that a failure lands as FAILED, never as a silent 0.

        This replaces six `except Exception: pass` blocks. Under those, a category that
        errored contributed 0 to the sum and was indistinguishable from a category that was
        genuinely empty - so `total` was reported as "N AI assets discovered" when it could
        be an undercount caused entirely by errors.

        `paginate_bounded` already reports every ClientError / BotoCoreError as
        `failed`; this wrapper covers what it cannot, namely client construction (a bad
        region or a missing endpoint raises before any request) and an unexpected response
        shape. ParamValidationError still propagates: it means THIS code built a malformed
        request, and reporting our own bug as a failed AWS integration would hide it.
        """
        try:
            return read()
        except ParamValidationError:
            raise
        except Exception as e:  # noqa: BLE001 - narrowed by the re-raise above
            # Masked: `e` here is routinely a botocore message quoting the caller's own
            # assumed-role ARN and the resource ARN, and a log is not exempt from the
            # masking rule. ARN first, then account id - see `_mask_text`. The sibling
            # client-construction branch in `_scan_ai_findings` already did this; this one
            # was interpolating `e` bare.
            logger.warning("AI inventory read '%s' failed: %s", label, _mask_text(str(e)))
            # `error_code` stays None - nothing here reached a service, so there is no
            # contractual code and a synthetic one would read as a denial. `error_type`
            # carries the exception CLASS, which is the only safe diagnostic a codeless
            # failure has and is what `PageResult.failure_reason` falls back to, so the
            # note can still say WHY rather than only THAT.
            return PageResult(
                items=[], failed=True, error=str(e), op=label,
                error_type=type(e).__name__,
            )

    def _bedrock_models(self) -> PageResult:
        """Foundation models. Not paged, and correctly so.

        `bedrock:ListFoundationModels` takes no maxResults and its response shape carries no
        token (verified on botocore 1.43.10: output is `modelSummaries` alone), so one call
        returns the whole list. This count was never capped.
        """
        resp = self._bedrock_client().list_foundation_models()
        return PageResult(items=list(resp.get("modelSummaries") or []), op="list_foundation_models")

    def _fetch_ai_inventory(self) -> AIAssetSummary:
        """Fetch AI asset inventory from Security Hub and Bedrock APIs.

        Every count below is paged to completion within a bound. Before, each was one
        capped page: six `maxResults=50` reads summed into a `total` presented as
        "N AI assets discovered", so an account with 60 SageMaker models reported 50 and
        nothing anywhere said the number was short.
        """
        bedrock_agent = None

        def _agent_client():
            nonlocal bedrock_agent
            if bedrock_agent is None:
                bedrock_agent = aws_clients.client("bedrock-agent", self.region)
            return bedrock_agent

        # (count key, human label, read). Each read pages to the end of its list.
        readers: list[tuple[str, str, Callable[[], PageResult]]] = [
            ("bedrock_models", "Bedrock foundation models", self._bedrock_models),
            ("bedrock_guardrails", "Bedrock guardrails", lambda: paginate_bounded(
                self._bedrock_client(), "list_guardrails", "guardrails",
                page_size=_BEDROCK_MAX)),
            ("bedrock_agents", "Bedrock agents", lambda: paginate_bounded(
                _agent_client(), "list_agents", "agentSummaries",
                page_size=_BEDROCK_AGENT_MAX)),
            ("bedrock_knowledge_bases", "Bedrock knowledge bases", lambda: paginate_bounded(
                _agent_client(), "list_knowledge_bases", "knowledgeBaseSummaries",
                page_size=_BEDROCK_AGENT_MAX)),
            ("sagemaker_endpoints", "SageMaker endpoints", lambda: paginate_bounded(
                aws_clients.client("sagemaker", self.region),
                "list_endpoints", "Endpoints", page_size=_SAGEMAKER_MAX)),
            ("sagemaker_models", "SageMaker models", lambda: paginate_bounded(
                aws_clients.client("sagemaker", self.region),
                "list_models", "Models", page_size=_SAGEMAKER_MAX)),
        ]

        reads: dict[str, PageResult] = {}
        labels: dict[str, str] = {}
        for key, label, read in readers:
            reads[key] = self._guarded(label, read)
            labels[key] = label

        # None, not len([]), for a failed read. `len(r.items)` is 0 for both a measured
        # empty category and a category that errored, and that collapse is the whole
        # defect: the second one knows nothing about the account.
        counts: dict[str, Optional[int]] = {
            key: (None if r.failed else len(r.items)) for key, r in reads.items()
        }
        sh_findings, critical_high, sh_read = self._ai_findings()

        # Sum over the categories that ANSWERED. Unmeasured categories are excluded, so
        # `total` is a floor rather than a count that quietly includes zeros nobody read.
        total = sum(c for c in counts.values() if c is not None)
        floors = sorted(labels[k] for k, r in reads.items() if r.truncated or r.timed_out)
        # The reason travels with the label. "SageMaker models could not be read" told an
        # operator nothing they could act on; "(AccessDeniedException on
        # sagemaker:ListModels)" names the grant, and the code is the only part of an AWS
        # failure that is contractual - the message tail is free text that routinely
        # carries an ARN, so it stays on PageResult.error for the log.
        failures = sorted(
            f"{labels[k]} ({r.failure_reason})" for k, r in reads.items() if r.failed
        )

        # A category is "measured" when its read did not fail. At least one such category is
        # what makes this response live - NOT `total > 0`, which would call an all-failed
        # read live the moment any other source happened to return something, and not the
        # old `len(sources) > 0` either, since `sources` was appended unconditionally after
        # the inner try blocks and so was non-empty even when all six reads had failed.
        bedrock_ok = any(not reads[k].failed for k in
                         ("bedrock_models", "bedrock_guardrails", "bedrock_agents",
                          "bedrock_knowledge_bases"))
        sagemaker_ok = any(not reads[k].failed for k in
                           ("sagemaker_endpoints", "sagemaker_models"))
        sources = []
        # Reached, not "returned findings": Security Hub with zero AI findings is a measured
        # zero and still a source. The old test (`with_findings > 0`) conflated an empty
        # result with an unreachable service.
        if sh_read is not None and not sh_read.failed:
            sources.append("SecurityHub")
        if bedrock_ok:
            sources.append("Bedrock")
        if sagemaker_ok:
            sources.append("SageMaker")

        if sh_read is not None and (sh_read.truncated or sh_read.timed_out):
            floors.append("Security Hub AI findings")
        if sh_read is not None and sh_read.failed:
            failures.append(f"Security Hub AI findings ({sh_read.failure_reason})")
        elif sh_read is None:
            # The client itself could not be built, so there is no PageResult to attribute
            # and `with_findings` is None below. Disclosed rather than folded into the
            # measured set: an absent Security Hub is not a Security Hub with no findings.
            failures.append("Security Hub AI findings (client unavailable in this region)")

        complete = not floors and not failures
        parts = []
        if total > 0 or not complete:
            parts.append(
                f"{total} AI assets discovered" if complete
                else f"at least {total} AI assets discovered"
            )
        if floors:
            parts.append(
                f"paging stopped at its bound for {', '.join(floors)}, so those counts are "
                "floors"
            )
        if failures:
            parts.append(
                f"{', '.join(failures)} could not be read, so the total is an undercount by "
                "an unknown amount"
            )

        return AIAssetSummary(
            total=total,
            bedrock_models=counts["bedrock_models"],
            bedrock_agents=counts["bedrock_agents"],
            bedrock_guardrails=counts["bedrock_guardrails"],
            bedrock_knowledge_bases=counts["bedrock_knowledge_bases"],
            sagemaker_endpoints=counts["sagemaker_endpoints"],
            sagemaker_models=counts["sagemaker_models"],
            with_findings=sh_findings,
            critical_high=critical_high,
            live=bool(sources),
            source="+".join(sources) if sources else "none",
            # None on a clean measured zero. A caveat that does not apply is unfalsifiable,
            # and it teaches a reader to ignore the ones that do.
            note="; ".join(parts) if parts else None,
            complete=complete,
            degraded=bool(failures),
        )

    # ---- Security Hub AI findings -----------------------------------------------------
    #
    # Three layers, deliberately: `_scan_ai_findings` is the ONE implementation of the
    # client-side AI test and the bound disclosure; `_ai_findings` is the count-only 3-tuple
    # the inventory has always consumed; `get_ai_findings` is the public, cached, windowed
    # read that agent tools consume. Before this split there was no public findings read at
    # all, so the two agent tools that wanted one invented method names
    # (`list_ai_findings`, `get_findings`) that had never existed.

    def get_ai_findings(self, days: Optional[int] = None) -> AIFindingsResult:
        """ACTIVE Security Hub findings on AI resources, as records, with a real window.

        This is the public findings read. `get_ai_inventory` cannot answer the question it
        answers: that method returns two all-time finding SCALARS (`with_findings`,
        `critical_high`) over a fixed ACTIVE filter, so it can say how many AI resources
        carry a finding but not WHICH findings, at WHAT severity, or WITHIN what window.

        Args:
            days: look-back window in days, applied SERVER-SIDE as a Security Hub
                `UpdatedAt` DateFilter (`DateRange {Unit: DAYS, Comparison: WITHIN}`;
                shape verified against the botocore securityhub model). Must be >= 1.
                Pass None for no window, i.e. every ACTIVE finding of any age - and note
                that the returned `window_days` then reads None rather than a number, so a
                caller can never mistake an all-time count for a windowed one.

        Returns:
            AIFindingsResult. Read `total is None` - not `not findings` - to test whether
            the scan happened at all.

        Raises:
            ValueError: if `days` is not a positive integer. Clamping it silently would
                make the window the caller asked for and the window actually applied two
                different numbers with nothing saying so.
        """
        if days is not None and (isinstance(days, bool) or not isinstance(days, int) or days < 1):
            raise ValueError(f"days must be a positive integer or None, got {days!r}")

        result, cached_at = get_or_load(
            f"security_hub_ai:findings:{self.region}:{days if days is not None else 'all'}",
            _CACHE_TTL,
            lambda: self._fetch_ai_findings(days),
            should_cache=lambda r: r.live and not r.degraded,
        )
        if result.live and (time.time() - cached_at) >= 2:
            stamp = f"Cached {int(time.time() - cached_at)}s ago"
            # dataclasses.replace, NOT model_copy: AIFindingsResult is a @dataclass, and
            # the sibling bug on `get_ai_inventory` was exactly this - model_copy raised
            # AttributeError on every cache hit and a single cold call never reached it.
            result = dataclass_replace(
                result,
                note=f"{result.note} · {stamp}" if result.note else stamp,
            )
        return result

    def _fetch_ai_findings(self, days: Optional[int]) -> AIFindingsResult:
        """Scan once, then partition the matches by severity without inventing one."""
        matched, read = self._scan_ai_findings(days)

        if matched is None:
            # Unmeasured, and every count says so. `findings=None` rather than `[]`: an
            # empty list under a method called "get findings" reads as "there are none",
            # which is the one conclusion this read cannot support.
            note = (
                denial_note("Security Hub AI findings", read)
                if read is not None
                else "Security Hub AI findings could not be read: the securityhub client "
                     "could not be built for this region, so the service may not be "
                     "available here. This is not a count of zero."
            )
            return AIFindingsResult(
                findings=None, total=None, by_severity=None, severity_unknown=None,
                critical_high=None, scanned=None, window_days=days,
                live=False, source="none", note=note, complete=False, degraded=True,
            )

        by_severity: dict[str, int] = {}
        severity_unknown = 0
        for f in matched:
            if f.severity is None:
                severity_unknown += 1
            else:
                by_severity[f.severity] = by_severity.get(f.severity, 0) + 1
        critical_high = by_severity.get("CRITICAL", 0) + by_severity.get("HIGH", 0)

        truncated = read.truncated or read.timed_out
        parts: list[str] = []
        window = (
            f"the last {days} day(s) by UpdatedAt" if days is not None
            else "all ages (no look-back window applied)"
        )
        parts.append(
            f"{len(matched)} AI finding(s) matched out of {len(read.items)} ACTIVE "
            f"finding(s) scanned over {window}"
        )
        if truncated:
            # The bound is on findings SCANNED, not on matches, because the AI test is
            # client-side. So the unscanned tail may hold more AI findings and every count
            # above is a floor - a distinction the inventory's note already draws.
            parts.append(
                f"the scan stopped at its {_MAX_FINDINGS_SCANNED}-finding bound before the "
                "end of the ACTIVE finding list, and the AI test is applied client-side, so "
                "these counts are floors rather than totals"
            )
        if severity_unknown:
            parts.append(
                f"{severity_unknown} matched finding(s) carried no severity label and are "
                "counted in `total` but excluded from `by_severity` and `critical_high` "
                "rather than assigned a severity"
            )

        return AIFindingsResult(
            findings=matched,
            total=len(matched),
            by_severity=by_severity,
            severity_unknown=severity_unknown,
            critical_high=critical_high,
            scanned=len(read.items),
            window_days=days,
            # Reached, not "returned findings". Security Hub with zero AI findings is a
            # measured zero and still a live source.
            live=True,
            source="SecurityHub",
            note="; ".join(parts),
            complete=not truncated,
            degraded=False,
        )

    def _ai_findings(self) -> tuple[Optional[int], Optional[int], Optional[PageResult]]:
        """Count ACTIVE Security Hub findings on AI resources, and the CRITICAL/HIGH subset.

        Returns (ai_finding_count, critical_high_count, read). `read` is None only when the
        Security Hub client itself could not be built. Unchanged contract: this is what
        `_fetch_ai_inventory` consumes, and it now delegates to `_scan_ai_findings` so the
        AI test exists in exactly one place.

        Both counts are None when nothing was scanned, and that is the honest value: the
        AI test runs client-side over the findings this walk returned, so a failed walk
        yields "no AI findings matched" from a population of nothing. Returning `0, 0`
        there - which this did - published "no AI resource in this account carries a
        security finding", a reassuring claim derived from a read that never happened.

        The AI test is client-side, so the bound applies to findings SCANNED rather than to
        matches. That is why a truncated scan makes the returned counts floors: the
        unscanned tail may hold more AI findings. The predecessor stopped at 200 matches with
        no disclosure at all.

        No window: the inventory's `with_findings` has always been every ACTIVE finding, and
        narrowing it here would silently change a number six surfaces already render.
        """
        matched, read = self._scan_ai_findings(None)
        if matched is None:
            return None, None, read
        # `f.severity is None` is not in this tuple, so an unlabelled finding counts toward
        # `with_findings` and not toward `critical_high` - byte-identical to the behaviour
        # this replaced. `get_ai_findings` is where the unknown bucket is published.
        critical_high = sum(1 for f in matched if f.severity in ("CRITICAL", "HIGH"))
        return len(matched), critical_high, read

    def _first_ai_resource(self, finding: dict) -> Optional[dict]:
        """The first resource on this finding that looks like an AI workload, else None.

        One match per finding, by design and preserved from the predecessor's `break`: a
        finding on three Bedrock resources is one finding, not three.
        """
        for res in finding.get("Resources", []) or []:
            res_type = res.get("Type", "") or ""
            res_id = (res.get("Id", "") or "").lower()
            if (
                any(t in res_type for t in ("Bedrock", "SageMaker"))
                or any(kw in res_id for kw in self.AI_KEYWORDS)
            ):
                return res
        return None

    def _scan_ai_findings(
        self, days: Optional[int]
    ) -> tuple[Optional[list[AIFinding]], Optional[PageResult]]:
        """One bounded walk of ACTIVE findings, keeping those on AI resources.

        Returns (matched, read). `matched` is None - never `[]` - when nothing was scanned,
        so a failed walk cannot be mistaken for an account with no AI findings. `read` is
        None only when the client itself could not be built, which is a different fact again
        and is why both are returned rather than one Optional.
        """
        try:
            sh = self._security_hub_client()
        except (BotoCoreError, ClientError) as e:
            # Masked: a credential or endpoint fault routinely puts the caller's own ARN
            # (and therefore an account id) in the message, and this line is published to
            # the log. ARN first, then account id - see `_mask_text`.
            logger.warning("Security Hub client unavailable: %s", _mask_text(str(e)))
            return None, None

        filters: dict = {"RecordState": [{"Value": "ACTIVE", "Comparison": "EQUALS"}]}
        if days is not None:
            # Server-side, so the window is applied to the POPULATION rather than to the
            # 2,000 findings this walk happened to scan. Filtering client-side would make
            # `days` a filter over an already-bounded sample, which is a different and
            # much weaker claim than the parameter's name promises.
            filters["UpdatedAt"] = [
                {"DateRange": {"Unit": "DAYS", "Value": days, "Comparison": "WITHIN"}}
            ]

        read = self._guarded("Security Hub AI findings", lambda: paginate_bounded(
            sh, "get_findings", "Findings",
            max_items=_MAX_FINDINGS_SCANNED,
            page_size=_SECURITY_HUB_MAX,
            Filters=filters,
        ))

        if read.failed:
            # The items in hand after a mid-walk failure are a partial scan of an unknown
            # population, so counting them would publish a floor as a count. Unmeasured.
            return None, read

        matched: list[AIFinding] = []
        for finding in read.items:
            res = self._first_ai_resource(finding)
            if res is None:
                continue
            compliance = finding.get("Compliance") or {}
            matched.append(AIFinding(
                id=_mask_resource_id(finding.get("Id")),
                # `or None`, not `or ""`: an absent label is unmeasured, and "" would be a
                # fourth severity value that every caller has to remember to special-case.
                severity=(finding.get("Severity") or {}).get("Label") or None,
                title=sanitize_finding_title(finding.get("Title")),
                control_id=compliance.get("SecurityControlId")
                or _mask_resource_id(finding.get("GeneratorId")),
                compliance_status=compliance.get("Status") or None,
                product=finding.get("ProductName") or None,
                resource_type=res.get("Type") or None,
                resource_id=_mask_resource_id(res.get("Id")),
                account_id=mask_account_id(finding.get("AwsAccountId")),
                region=finding.get("Region") or None,
                first_observed_at=finding.get("FirstObservedAt") or None,
                updated_at=finding.get("UpdatedAt") or None,
            ))
        return matched, read
