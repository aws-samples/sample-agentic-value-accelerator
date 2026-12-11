"""Measured Automated Reasoning coverage: does any guardrail actually USE a policy?

Amazon Bedrock Automated Reasoning policies are a guardrail policy type - they are
attached to a guardrail (`CreateGuardrail.automatedReasoningPolicyConfig`) and enforced
through it, not invoked on their own. So "we have Automated Reasoning" is two facts, and
this service keeps them apart:

  1. `bedrock:ListAutomatedReasoningPolicies` - policies that EXIST in the region.
  2. `bedrock:GetGuardrail` per guardrail - guardrails that REFERENCE one.

Why (2) cannot be cheaper: verified against the pinned botocore 1.43.108 service model,
`GetGuardrail`'s output shape carries `automatedReasoningPolicy` while a `ListGuardrails`
summary carries only `['id', 'arn', 'status', 'name', 'description', 'version',
'createdAt', 'updatedAt', 'crossRegionDetails']`. There is no bulk attachment read, so
attachment is an unavoidable N+1 over the guardrail list - bounded here, and disclosed
when the bound bites.

WHY THE SEPARATION IS THE POINT
-------------------------------
Measured on the reference account (us-east-1, 2026-10-23): 1 Automated Reasoning policy
exists and 0 of 7 guardrails reference it. The policy's name and id are deliberately not
quoted here - they name a live resource in the reference account and this repo is
published; `GET /govern/guardrails/automated-reasoning` returns them at runtime, which is
where an identifier belongs, because a comment cannot go stale safely. Any probe that
derived coverage from the inventory being non-empty would have reported Automated
Reasoning as configured while nothing in the account enforced it. That is the
existence-as-coverage conflation `core/guardrail_coverage` was written to stop and that
eight auto-detection probes in `govern_compliance_service` were just fixed for; this
module is deliberately built so the same mistake cannot be made here.

THREE BUCKETS, DERIVED FROM THE ROWS
------------------------------------
The four attachment counters are NOT accumulated in the fan-out loop. They are derived
afterwards from the per-guardrail rows, where `attached` is tri-state:

    True  -> measured, references >= 1 policy      (protected)
    False -> measured, references none             (unprotected)
    None  -> UNMEASURED: refused, errored, or skipped for the cap

Deriving rather than accumulating makes the invariants structural instead of asserted:
`measured == protected + unprotected` holds because those are the only three values
`attached` can take, and `measured + unmeasured == total` holds because the loop appends
exactly one row per listed guardrail. `_verify_buckets` guards the one way that can still
break (a row count that disagrees with the listed total) by declining to answer, the same
way `derive_guardrail_coverage` handles its own impossible branch.

The verdict comes from `core.guardrail_coverage.coverage_verdict` - the SAME ladder the
per-agent guardrail check uses - so the two surfaces cannot drift on what a pass costs.
Only the evidence wording is local, which is what that module's docstring asks of callers.

REGION
------
Tier 2, the GOVERNED region (`core.region_config.get_governed_regions()[0]`), resolved by
the caller and passed in. Getting this wrong fails silently: Bedrock answers the
control-plane region with that region's (usually empty) inventory rather than an error,
so the mistake would surface as a measured zero under a Live badge rather than as a
degrade. The region actually read is published on the response for exactly that reason.
"""

from __future__ import annotations

import logging
import time
from typing import List, Optional, Tuple

import boto3
from botocore.config import Config as BotoConfig
from botocore.exceptions import BotoCoreError, ClientError

from core.aws_paging import paginate_bounded
from core.guardrail_coverage import (
    COVERAGE_OUTCOME_FAIL,
    COVERAGE_OUTCOME_PARTIAL,
    NO_GUARDRAIL_IN_ACCOUNT,
    VERDICT_NOT_MEASURED,
    CoverageVerdict,
    GuardrailCoverage,
    coverage_verdict,
)
from core.security_utils import mask_account_id, mask_arn_in_text
from core.ttl_cache import get_or_load
from core import aws_clients
from models.govern_automated_reasoning import (
    AutomatedReasoningCoverageResponse,
    AutomatedReasoningPolicySummary,
    GuardrailAutomatedReasoningAttachment,
)

logger = logging.getLogger(__name__)

# 5 minutes. Guardrail configuration and a policy inventory barely move minute-to-minute,
# and the per-guardrail fan-out is the expensive part of this read.
_TTL = 300.0

# `maxResults` maximum on both list operations is 1000 per the botocore service model
# (ListAutomatedReasoningPolicies: min 1, max 1000). Named rather than inlined so the
# value is stated once and a test can pin it - a round number inlined at a call site is
# how a page size becomes an undisclosed ceiling on a reported total.
_PAGE = 1000
_POLICY_MAX_ITEMS = 2000
_GUARDRAIL_MAX_ITEMS = 2000
_LIST_BUDGET_S = 8.0

# ── Caps on the N+1 ─────────────────────────────────────────────────────────────
# `GetGuardrail` is one call PER GUARDRAIL and there is no bulk alternative, so this is
# the only genuinely unbounded part of the read. Both bounds are disclosed in the note
# when they bite, and every guardrail they skip is counted as UNMEASURED - never as
# "no policy attached", which would fabricate a finding out of a performance decision.
_ATTACH_MAX_GUARDRAILS = 200
_ATTACH_BUDGET_S = 10.0

# Bounded on purpose. With no `config`, botocore defaults to 60s connect / 60s read with
# 5 attempts - roughly ten minutes on a single call, and this service makes up to
# `_ATTACH_MAX_GUARDRAILS + 2` of them. The remedy is the one established in
# services/agent_registry_client.py. Worst case per call here is ~2 x (3 + 5)s; the
# deadline below is tested BEFORE each call, so the walk can overshoot `_ATTACH_BUDGET_S`
# by at most one call's timeout rather than by one per remaining guardrail.
_BOTO_CONFIG = BotoConfig(
    connect_timeout=3,
    read_timeout=5,
    retries={"max_attempts": 2},
)

_SOURCE = (
    "bedrock:ListAutomatedReasoningPolicies + bedrock:ListGuardrails + bedrock:GetGuardrail"
)


def _err_code(err: Exception) -> str:
    return getattr(err, "response", {}).get("Error", {}).get("Code", "") if hasattr(err, "response") else ""


def _safe(err) -> str:
    """AWS error text fit to put in a response or a log.

    An AccessDenied quotes the caller's own role ARN, which embeds the account id, so
    every error string on this path is masked before it reaches either egress. Same
    composition as `_load_scp_policies`: ARNs collapsed to their resource tail first,
    then any bare 12-digit account id left over.

    Takes an exception OR a pre-stringified error (`PageResult.error` is already a str),
    because the one thing that must not vary by call site is whether masking happened.
    """
    return mask_account_id(mask_arn_in_text(str(err) if err else "unknown")) or "unknown"


def _iso(value) -> Optional[str]:
    if value is None:
        return None
    return value.isoformat() if hasattr(value, "isoformat") else str(value)


def _policies_phrase(n: int) -> str:
    """"1 Automated Reasoning policy exists" / "3 Automated Reasoning policies exist".

    One helper rather than two inline conditionals, because the first version agreed the
    noun and forgot the verb - the live response read "1 Automated Reasoning policy exist
    in this account". This string is the headline of a customer-facing finding, so it is
    built once and reused by both the evidence sentence and the note.
    """
    return (
        f"{n} Automated Reasoning polic{'y' if n == 1 else 'ies'} "
        f"{'exists' if n == 1 else 'exist'}"
    )


def _policy_key(arn: Optional[str]) -> str:
    """Join key for an Automated Reasoning policy ARN, version suffix removed.

    An attached ARN may be version-qualified (`…automated-reasoning-policy/abc123:4`)
    while the inventory reports the unqualified form, so a raw string join would miss
    every versioned attachment and under-report `attached_guardrail_count` to 0 - a
    measured-looking zero produced by string handling. The resource id after the final
    `/` is the stable part; anything after a `:` within it is the version.
    """
    if not arn:
        return ""
    tail = arn.rsplit("/", 1)[-1]
    return tail.split(":", 1)[0]


class GovernAutomatedReasoningService:
    """Automated Reasoning policy inventory + measured guardrail attachment, one region."""

    def __init__(self, region: str = "us-east-1"):
        self.region = region
        self._bedrock = None

    def _bedrock_client(self):
        if self._bedrock is None:
            self._bedrock = aws_clients.client("bedrock", self.region, config=_BOTO_CONFIG)
        return self._bedrock

    # ── Public read ─────────────────────────────────────────────────────────────

    def get_coverage(self) -> AutomatedReasoningCoverageResponse:
        """Cached Automated Reasoning coverage for this region (5 min TTL).

        `should_cache=lambda r: r.live` so a region that answered nothing at all is not
        pinned for the whole TTL; a partial read IS cached, because `sources_measured`
        and `guardrails_measured` travel with it and say how partial it was.
        """
        result, _cached_at = get_or_load(
            f"govern:automated-reasoning:coverage:{self.region}",
            _TTL,
            self._fetch_coverage,
            should_cache=lambda r: r.live,
        )
        return result

    # ── Fact 1: the policy inventory ────────────────────────────────────────────

    def _fetch_policies(self) -> Tuple[List[AutomatedReasoningPolicySummary], bool, Optional[str], bool]:
        """Returns (policies, live, note, is_floor)."""
        client = self._bedrock_client()
        read = paginate_bounded(
            client,
            "list_automated_reasoning_policies",
            "automatedReasoningPolicySummaries",
            page_size=_PAGE,
            max_items=_POLICY_MAX_ITEMS,
            budget_s=_LIST_BUDGET_S,
        )
        if read.failed:
            # items may be non-empty here (a mid-walk failure), but a partial inventory
            # cannot support a total, so the whole fact degrades rather than publishing
            # a floor dressed as a count.
            #
            # `failure_reason`, not `_safe(read.error)`. The masked botocore message was
            # the whole sentence's evidence and it is the wrong artifact twice over: it
            # buries the one contractual field (the CODE) inside service free text, and
            # it cannot distinguish a denial from a throttle from an unreachable endpoint
            # without a reader parsing it. The raw text stays on the log line below.
            note = (
                f"Automated Reasoning policy inventory unavailable ({read.failure_reason}). "
                "Grant that action, or confirm Automated Reasoning is available in this "
                "region - this is not a count of zero policies."
            )
            logger.warning(
                "bedrock:ListAutomatedReasoningPolicies failed (%s): %s",
                read.failure_reason, _safe(read.error),
            )
            return [], False, note, False

        policies = [
            AutomatedReasoningPolicySummary(
                policy_id=p.get("policyId", ""),
                name=p.get("name", p.get("policyId", "")),
                version=p.get("version", "") or "",
                description=p.get("description") or None,
                # mask_account_id, NOT mask_arn: mask_arn reduces an ARN to the segment
                # after the final ':', which for a version-qualified policy ARN is the
                # VERSION NUMBER - it would throw away the policy id, the one part of
                # this ARN that makes the row correlatable. Same choice `_load_scp_policies`
                # makes for SCP ARNs.
                policy_arn=mask_account_id(p.get("policyArn")),
                created_at=_iso(p.get("createdAt")),
                updated_at=_iso(p.get("updatedAt")),
            )
            for p in read.items
        ]
        return policies, True, read.note, bool(read.truncated or read.timed_out)

    # ── Fact 2: measured attachment ─────────────────────────────────────────────

    def _fetch_attachments(
        self,
    ) -> Tuple[Optional[List[GuardrailAutomatedReasoningAttachment]], Optional[int], bool, List[str]]:
        """Read every guardrail's configuration and record its attachment state.

        Returns (rows, guardrails_total, list_is_floor, notes). `rows` is None - not [] -
        when `ListGuardrails` itself failed: an empty list there would be read as "this
        account has no guardrails", which is a claim about the account rather than about
        the call.
        """
        client = self._bedrock_client()
        notes: List[str] = []

        read = paginate_bounded(
            client, "list_guardrails", "guardrails",
            page_size=_PAGE, max_items=_GUARDRAIL_MAX_ITEMS, budget_s=_LIST_BUDGET_S,
        )
        if read.failed:
            logger.warning(
                "bedrock:ListGuardrails failed (%s): %s",
                read.failure_reason, _safe(read.error),
            )
            notes.append(
                f"Guardrail list unavailable ({read.failure_reason}), so Automated "
                "Reasoning attachment could not be measured at all - this is not a "
                "report of zero."
            )
            return None, None, False, notes
        if read.note:
            notes.append(read.note)

        summaries = read.items
        total = len(summaries)
        rows: List[GuardrailAutomatedReasoningAttachment] = []

        deadline = time.monotonic() + _ATTACH_BUDGET_S
        cap_hit = 0
        budget_hit = 0
        failures = 0

        for index, summary in enumerate(summaries):
            gid = summary.get("id") or ""
            # ListGuardrails reports the version it is describing; read THAT version's
            # configuration rather than hardcoding DRAFT, so the row and the attachment
            # it reports describe the same object. Falls back to DRAFT because
            # guardrailVersion is optional on GetGuardrail and DRAFT is what it returns.
            version = summary.get("version") or "DRAFT"
            base = dict(
                guardrail_id=gid,
                name=summary.get("name") or gid,
                version=version,
                status=summary.get("status") or "",
            )

            if not gid:
                # Nothing to query. Unmeasured, not unattached.
                rows.append(GuardrailAutomatedReasoningAttachment(
                    **base,
                    unmeasured_reason="guardrail summary carried no id to query",
                ))
                continue

            if index >= _ATTACH_MAX_GUARDRAILS:
                cap_hit += 1
                rows.append(GuardrailAutomatedReasoningAttachment(
                    **base,
                    unmeasured_reason=f"skipped: per-request cap of {_ATTACH_MAX_GUARDRAILS} GetGuardrail calls",
                ))
                continue

            if time.monotonic() >= deadline:
                budget_hit += 1
                rows.append(GuardrailAutomatedReasoningAttachment(
                    **base,
                    unmeasured_reason=f"skipped: {_ATTACH_BUDGET_S:.0f}s attachment-read budget reached",
                ))
                continue

            try:
                detail = client.get_guardrail(guardrailIdentifier=gid, guardrailVersion=version)
            except (ClientError, BotoCoreError) as err:
                # COUNTED and disclosed, not collapsed into "not configured". A systematic
                # denial on GetGuardrail would otherwise render as every guardrail in the
                # account lacking an Automated Reasoning policy, which is a finding AVA
                # would have invented about the customer.
                failures += 1
                code = _err_code(err) or type(err).__name__
                logger.info("bedrock:GetGuardrail %s failed (%s): %s", gid, code, _safe(err))
                rows.append(GuardrailAutomatedReasoningAttachment(
                    **base,
                    unmeasured_reason=f"GetGuardrail refused or failed ({code})",
                ))
                continue

            ar = detail.get("automatedReasoningPolicy") or {}
            arns = list(ar.get("policies") or [])
            rows.append(GuardrailAutomatedReasoningAttachment(
                **base,
                attached=bool(arns),
                policy_count=len(arns),
                policy_arns=[mask_account_id(a) or "" for a in arns],
                confidence_threshold=ar.get("confidenceThreshold"),
            ))

        if cap_hit:
            notes.append(
                f"{cap_hit} of {total} guardrails were not read: the per-request cap of "
                f"{_ATTACH_MAX_GUARDRAILS} GetGuardrail calls was reached. They are counted as "
                "unmeasured, not as unattached."
            )
        if budget_hit:
            notes.append(
                f"{budget_hit} of {total} guardrails were not read: the "
                f"{_ATTACH_BUDGET_S:.0f}s attachment-read budget was reached. They are counted "
                "as unmeasured, not as unattached."
            )
        if failures:
            notes.append(
                f"GetGuardrail was refused or failed for {failures} of {total} guardrails; "
                "their attachment is unknown rather than absent."
            )

        return rows, total, bool(read.truncated or read.timed_out), notes

    # ── Bucket derivation and its invariants ────────────────────────────────────

    @staticmethod
    def _buckets(
        rows: List[GuardrailAutomatedReasoningAttachment], total: int
    ) -> Tuple[int, int, int, int]:
        """(measured, protected, unprotected, unmeasured), derived from the rows.

        Derived, never accumulated alongside the loop. `attached` is tri-state and the
        loop appends exactly one row per listed guardrail, which is what makes
        `measured == protected + unprotected` and `measured + unmeasured == total`
        structural rather than asserted.
        """
        protected = sum(1 for r in rows if r.attached is True)
        unprotected = sum(1 for r in rows if r.attached is False)
        measured = protected + unprotected
        return measured, protected, unprotected, total - measured

    @staticmethod
    def _verify_buckets(measured: int, protected: int, unprotected: int, unmeasured: int, total: int) -> bool:
        """The one remaining way the arithmetic can break: a row count that disagrees.

        `_buckets` makes the identities structural given `len(rows) == total`, so this
        only fails if the fan-out ever stops appending a row per guardrail. On failure
        the caller declines to answer rather than publishing a negative or
        non-summing bucket, which is how `derive_guardrail_coverage` handles its own
        impossible branch.
        """
        if measured != protected + unprotected or measured + unmeasured != total:
            logger.warning(
                "Automated Reasoning attachment buckets disagree (total=%s, measured=%s, "
                "protected=%s, unprotected=%s, unmeasured=%s); declining to publish them",
                total, measured, protected, unprotected, unmeasured,
            )
            return False
        if min(measured, protected, unprotected, unmeasured) < 0:
            logger.warning("Automated Reasoning attachment produced a negative bucket; declining")
            return False
        return True

    @staticmethod
    def _evidence(
        policies_total: Optional[int],
        measured: Optional[int],
        protected: Optional[int],
        unprotected: Optional[int],
        unmeasured: Optional[int],
        total: Optional[int],
    ) -> str:
        """One sentence naming which question the numbers answered.

        Deliberately local rather than reusing `coverage_evidence_phrase`: that function's
        wording is about fleet AGENTS, and the ladder's docstring asks callers to pick
        their own wording from the verdict kind. The ladder itself is shared; only the
        prose is not.
        """
        if policies_total is None:
            inventory = "The Automated Reasoning policy inventory could not be read"
        elif policies_total == 0:
            inventory = (
                "No Automated Reasoning policy exists in this account and region, so no "
                "guardrail could reference one"
            )
        else:
            inventory = f"{_policies_phrase(policies_total)} in this account and region"

        if total is None or measured is None:
            attach = (
                "guardrail attachment was not measured, so existence is the only fact here "
                "and it is not coverage"
            )
        elif total == 0:
            attach = "there are no guardrails in this account for a policy to be attached to"
        elif measured == 0:
            attach = (
                f"no guardrail's configuration could be read ({unmeasured} of {total} "
                "unmeasured), so attachment is unknown rather than absent"
            )
        elif unprotected and unprotected == measured:
            attach = (
                f"NONE of the {measured} guardrails whose configuration could be read "
                "references one"
            )
        elif unprotected:
            attach = (
                f"{unprotected} of {measured} guardrails with readable configuration "
                f"reference none ({protected} do)"
            )
        else:
            attach = (
                f"all {measured} guardrails with readable configuration reference one"
            )

        parts = [f"{inventory}; {attach}."]
        if unmeasured:
            parts.append(
                f"{unmeasured} of {total} guardrails are excluded from both the numerator "
                "and the denominator because their configuration could not be read."
            )
        parts.append(
            "Attachment is read from the guardrail version ListGuardrails reported; a "
            "different published version can carry a different policy set."
        )
        return " ".join(parts)

    # ── Composition ─────────────────────────────────────────────────────────────

    def _fetch_coverage(self) -> AutomatedReasoningCoverageResponse:
        """Both facts, measured independently, composed without deriving one from the other."""
        policies, inv_live, inv_note, inv_floor = self._fetch_policies()
        rows, total, list_floor, attach_notes = self._fetch_attachments()

        measured = protected = unprotected = unmeasured = None
        attach_live = False
        verdict: CoverageVerdict = CoverageVerdict(VERDICT_NOT_MEASURED, COVERAGE_OUTCOME_PARTIAL, 0.3)
        coverage_pct: Optional[float] = None
        rows_out: List[GuardrailAutomatedReasoningAttachment] = rows or []

        if rows is not None and total is not None:
            m, p, u, n = self._buckets(rows, total)
            if not self._verify_buckets(m, p, u, n, total):
                # Declining: the rows are still returned so the failure is inspectable,
                # but no bucket is published and `attach_live` stays False.
                attach_notes.append(
                    "Attachment counts withheld: the per-guardrail rows and the guardrail "
                    "total disagree, and a bucket that does not sum is worse than no bucket."
                )
            elif total == 0:
                # ListGuardrails answered and there is nothing in the account that COULD
                # carry a policy. That is a measured answer to the attachment question even
                # though no GetGuardrail ran, so it uses the shared ladder's own arm for it.
                measured, protected, unprotected, unmeasured = 0, 0, 0, 0
                attach_live = True
                verdict = NO_GUARDRAIL_IN_ACCOUNT
            else:
                measured, unmeasured = m, n
                # None, not 0, when nothing answered: a 0 in `protected`/`unprotected` is a
                # measured claim, and over an empty denominator it is a claim nobody made.
                # `measured` itself stays 0 - that IS measured ("0 of N answered").
                if m > 0:
                    protected, unprotected = p, u
                    coverage_pct = round(p / m * 100, 1)
                    attach_live = True
                verdict = coverage_verdict(
                    GuardrailCoverage(total=total, measured=m, unprotected=u if m else 0,
                                      unmeasured=n if m else total)
                )

        # `live` is a FLOOR over two independent sources, which is why the counts below
        # travel with it. One source answering must never badge the whole surface complete.
        sources_measured = int(inv_live) + int(attach_live)
        live = sources_measured > 0

        notes: List[str] = []
        if inv_note:
            notes.append(inv_note)
        notes.extend(attach_notes)
        if sources_measured == 0:
            notes.append(
                "Neither the Automated Reasoning policy inventory nor guardrail attachment "
                "could be read in this region; no count on this response is a measurement."
            )
        elif sources_measured < 2:
            notes.append(
                f"{sources_measured} of 2 sources answered, so `live` is a floor rather than "
                "a completeness claim."
            )
        if (
            inv_live and policies and verdict.outcome == COVERAGE_OUTCOME_FAIL
            and measured and not protected
        ):
            # The headline finding, stated so a reader cannot mistake fact 1 for fact 2.
            notes.append(
                f"{_policies_phrase(len(policies))} but no measured guardrail references "
                f"{'it' if len(policies) == 1 else 'one'}, so nothing in this region "
                f"enforces {'it' if len(policies) == 1 else 'them'}."
            )

        policy_counts = self._attached_counts(policies, rows_out, attach_live)

        return AutomatedReasoningCoverageResponse(
            region=self.region,
            policies=policy_counts,
            policies_total=len(policies) if inv_live else None,
            policies_total_is_floor=inv_floor,
            policy_inventory_live=inv_live,
            policy_inventory_note=inv_note,
            attachments=rows_out,
            guardrails_total=total,
            guardrails_total_is_floor=list_floor,
            guardrails_measured=measured,
            guardrails_protected=protected,
            guardrails_unprotected=unprotected,
            guardrails_unmeasured=unmeasured,
            attachment_live=attach_live,
            coverage_pct=coverage_pct,
            verdict=verdict.kind,
            outcome=verdict.outcome,
            confidence=verdict.confidence,
            evidence=self._evidence(
                len(policies) if inv_live else None,
                measured, protected, unprotected, unmeasured, total,
            ),
            live=live,
            sources_measured=sources_measured,
            sources_total=2,
            source=_SOURCE,
            note=" ".join(notes) if notes else None,
        )

    @staticmethod
    def _attached_counts(
        policies: List[AutomatedReasoningPolicySummary],
        rows: List[GuardrailAutomatedReasoningAttachment],
        attach_live: bool,
    ) -> List[AutomatedReasoningPolicySummary]:
        """Fill `attached_guardrail_count` per policy, only when attachment was measured.

        Left as None when it was not. A 0 there would assert the policy is unused, which
        is precisely the claim an unread guardrail list cannot support - and it is the
        claim a customer would act on.
        """
        if not attach_live:
            return policies
        counts: dict[str, int] = {}
        for r in rows:
            if r.attached is not True:
                continue
            for arn in r.policy_arns:
                counts[_policy_key(arn)] = counts.get(_policy_key(arn), 0) + 1
        return [
            p.model_copy(update={
                "attached_guardrail_count": counts.get(_policy_key(p.policy_arn) or p.policy_id, 0)
            })
            for p in policies
        ]
