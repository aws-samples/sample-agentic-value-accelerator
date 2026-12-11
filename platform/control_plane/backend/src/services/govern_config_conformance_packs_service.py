"""AWS Config CONFORMANCE PACKS — read-through, bounded, honest about empty.

NOT ISO/IEC 42001 conformance. See `models/govern_config_conformance_packs` for the
distinction; nothing in `govern_conformance_service` or `govern_audit_posture` is touched
here.

WHICH APIs, AND WHY THESE RATHER THAN THE ALTERNATIVES
------------------------------------------------------
Four calls, each answering a question the others cannot:

  1. `DescribeConformancePacks`              -> the pack POPULATION. Primary read; `live`.
  2. `DescribeConformancePackStatus`         -> the DEPLOYMENT state per pack.
  3. `GetConformancePackComplianceSummary`   -> AWS's own COMPLIANT/NON_COMPLIANT roll-up.
  4. `DescribeConformancePackCompliance`     -> the per-RULE verdicts inside each pack.

(1) and (2) are separate APIs for a real reason: a pack can exist in
`DescribeConformancePacks` while its CloudFormation stack is `CREATE_FAILED`, so the
population and the deployment state are two different facts and only (2) carries the
second. Reporting (1) alone would publish a pack as present when nothing it contains is
evaluating anything.

(3) is not derivable from (4) and vice versa. (3) is AWS's roll-up for the pack;
(4) is the rule-level breakdown AVA needs in order to say *how many* rules are failing
rather than just *that* the pack is non-compliant. Both are read because an operator
looking at "NON_COMPLIANT" immediately asks "how many rules, and is the rest evaluated".

REJECTED ALTERNATIVES, with the reason:

  * `ListConformancePackComplianceScores` would give a single compliance SCORE per pack
    in one call, which is tempting. Rejected on two grounds: `can_paginate` is **False**
    for it on botocore 1.43.118 (verified, not recalled), so it would need the manual
    walk; and a score is a pre-divided ratio, which is exactly the shape that cannot
    express "0 rules evaluated" differently from "all rules passing". This module needs
    the numerator and the denominator separately.
  * `GetConformancePackComplianceDetails` returns per-RESOURCE evaluation results, which
    is an order of magnitude more data for a page that renders per-pack counts. Also
    `can_paginate` False. It is the right call for a drill-down and the wrong one here.
  * `DescribeOrganizationConformancePacks` / `GetOrganizationConformancePackDetailedStatus`
    exist in this botocore, and are deliberately NOT called. They are only answerable
    from an Organizations management or delegated-administrator account, and would return
    an org-level refusal from a member account that reads exactly like the IAM gap it is
    not. Asserting anything about org-level packs needs a verified org posture, which this
    reader does not have.
  * `DescribeAggregateComplianceByConformancePacks` needs a configuration AGGREGATOR,
    which this account has not been verified to have.

EVERYTHING PAGES. `--query`-style first-page reporting is a recorded defect in this repo:
one CLI call reported 10 agent runtimes where the paginated truth was 31. All four calls
above go through `core.aws_paging.paginate_bounded`, which pages to completion inside a
disclosed item bound and a wall-clock budget, and reports truncation STRUCTURALLY rather
than by silence. Verified on botocore 1.43.118 that all four answer
`client.can_paginate(op) is True`.

THE ONE INPUT CONSTRAINT THAT WOULD HAVE BLOWN UP AT RUNTIME.
`GetConformancePackComplianceSummary.ConformancePackNames` has `max: 5` in the service
model (`DescribeConformancePacks` allows 25, which is the number a reader would assume
carries over). Passing six names raises `ParamValidationError`, which `paginate_bounded`
re-raises on purpose rather than degrading - so an unchunked call would 500 the route on
any account with six or more packs, and never on the demo account, which has zero. The
chunk size is read off the service model at import so it cannot drift from botocore.

MEASURED STATE OF THE DEMO ACCOUNT, by me on 2026-11-30 via the paginated calls above
under the `ava-demo` profile in us-east-1: **0 conformance packs**, from a successful read
(1 configuration recorder, recording, lastStatus SUCCESS; 160 Config rules, 147 AWS-owned
+ 13 CUSTOM_LAMBDA). So this reader correctly returns `live=True, total=0,
measured_zero=True` against that account today. That is the right answer and it is
published as a measured zero, never as "compliant" and never as a failure.
"""

from __future__ import annotations

import logging
import time
from typing import Any, Dict, List, Optional

from core import aws_clients
from core.aws_errors import classify_refusal
from core.aws_paging import PageResult, denial_note, paginate_bounded
from core.security_utils import mask_arn_in_text, mask_aws_error
from core.ttl_cache import get_or_load
from models.govern_config_conformance_packs import (
    ConformancePack,
    ConformancePacksResponse,
)

logger = logging.getLogger(__name__)

_TTL = 300  # 5 min. Pack deployment and rule evaluation both move on minutes-to-hours.

#: Item bound per walk. Well above any realistic pack count (the AWS service quota is 50
#: conformance packs per account per region) and above any pack's rule count, so reaching
#: it means something is wrong rather than large.
_MAX_PACKS = 500
_MAX_RULES_PER_PACK = 2000

#: Wall-clock budget. The operative cap, for the reason `govern_controls_service` records:
#: it bounds the call in the unit a page view cares about, while the item bound is the
#: backstop.
_PACK_BUDGET_S = 10.0
_RULE_BUDGET_S = 8.0

#: Packs whose per-rule detail is walked. Each pack costs its own paginated walk, so this
#: is the fan-out bound, disclosed in `note` whenever it bites.
_MAX_PACKS_DETAILED = 50


def _summary_chunk_size() -> int:
    """`ConformancePackNames`' max length for GetConformancePackComplianceSummary.

    Read off the installed botocore service model rather than hard-coded, because the
    number is NOT the one a reader would guess: it is 5 here and 25 on
    `DescribeConformancePacks`. A literal would be a silent runtime trap the moment AWS
    changed it, and `paginate_bounded` re-raises `ParamValidationError` by design, so the
    failure mode is a 500 rather than an honest degrade.

    Falls back to 5 if the model cannot be introspected - the conservative direction, since
    a too-small chunk is merely an extra round trip while a too-large one is a hard error.
    """
    try:
        import boto3

        session = boto3.session.Session()
        model = session.get_service_model("config")
        shape = model.operation_model("GetConformancePackComplianceSummary").input_shape
        limit = shape.members["ConformancePackNames"].metadata.get("max")
        return int(limit) if limit else 5
    except Exception:  # noqa: BLE001 - introspection must never break the read
        logger.debug("could not read ConformancePackNames max from the service model")
        return 5


_SUMMARY_CHUNK = _summary_chunk_size()


def _iso(value: Any) -> Optional[str]:
    """ISO-8601 for a botocore timestamp, or None. Never a stringified datetime repr."""
    if value is None:
        return None
    if hasattr(value, "isoformat"):
        return value.isoformat()
    text = str(value).strip()
    return text or None


class GovernConfigConformancePacksService:
    """Reads AWS Config conformance packs in one account/region. Never raises."""

    def __init__(self, region: str):
        self.region = region
        self._client = None

    def _config(self):
        if self._client is None:
            self._client = aws_clients.client("config", self.region)
        return self._client

    # -- public ------------------------------------------------------------------------

    def get_conformance_packs(self) -> ConformancePacksResponse:
        """Cached read. A failed read is NOT cached, so it is retried on the next request.

        `should_cache=lambda r: r.live` is the module's standing pattern and it is the
        reason an AccessDenied or a throttle does not pin a surface as unmeasured for the
        whole TTL.
        """
        result, cached_at = get_or_load(
            f"govern:config-conformance-packs:{self.region}",
            _TTL,
            self._fetch,
            should_cache=lambda r: r.live,
        )
        if result.live and (time.time() - cached_at) >= 2:
            stamp = f"Cached {int(time.time() - cached_at)}s ago"
            # model_copy, never mutation: ttl_cache returns the object it still holds, so
            # appending to result.note in place would grow the cached note per hit.
            result = result.model_copy(
                update={"note": f"{result.note} · {stamp}" if result.note else stamp}
            )
        return result

    # -- the read ----------------------------------------------------------------------

    def _fetch(self) -> ConformancePacksResponse:
        try:
            client = self._config()
        except Exception as e:  # noqa: BLE001 - a role-assumption failure is a degrade
            logger.warning("config client unavailable: %s", mask_aws_error(str(e)))
            return ConformancePacksResponse(
                live=False,
                source="aws-config",
                note="AWS Config client could not be built, so conformance packs were not read.",
            )

        # 1. THE POPULATION. This walk alone decides `live`.
        packs_read = paginate_bounded(
            client,
            "describe_conformance_packs",
            "ConformancePackDetails",
            max_items=_MAX_PACKS,
            budget_s=_PACK_BUDGET_S,
        )
        if packs_read.failed:
            return self._failed(packs_read)

        details: List[Dict[str, Any]] = [
            d for d in packs_read.items if d.get("ConformancePackName")
        ]
        names = [d["ConformancePackName"] for d in details]

        # THE MEASURED ZERO. A successful enumeration that returned nothing is a FACT about
        # the account, and it is published as one: live stays True, measured_zero is set,
        # and every Optional roll-up stays None rather than becoming a 0 that a consumer
        # could divide into a 100%.
        if not names:
            # AN INCOMPLETE WALK THAT COLLECTED NOTHING IS NOT A MEASURED ZERO, and this
            # branch said it was until a mutation sweep found it on 2026-11-30. The walk
            # can end with zero items AND `timed_out` True: `paginate_bounded` checks its
            # deadline AFTER extending from each page, so one slow page that returns
            # nothing exhausts the budget and yields exactly this shape. `measured_zero`
            # would then assert "this account has no conformance packs" on the strength of
            # a read that gave up - the same conflation the flag exists to prevent, in the
            # one place nobody looks for it.
            walk_complete = not (packs_read.truncated or packs_read.timed_out)
            return ConformancePacksResponse(
                packs=[],
                total=0,
                measured_zero=walk_complete,
                packs_truncated=not walk_complete,
                # status_measured / summary_measured stay False: with no pack names there
                # is nothing to call those APIs ABOUT, and claiming they were measured
                # would be a claim about calls that never happened.
                live=True,
                source="aws-config",
                note=(
                    (
                        "AWS Config returned zero conformance packs in this region. This "
                        "is a measured zero from a successful DescribeConformancePacks "
                        "read, not a failed read - and it is not a compliance verdict: an "
                        "account with no conformance packs has no pack-based assurance, "
                        "which is the opposite of compliant."
                    )
                    if walk_complete
                    else (
                        "The conformance pack walk stopped at its bound or time budget "
                        "before returning any pack, so zero here is NOT a measured zero - "
                        f"it is an unfinished read. {packs_read.note}"
                    )
                ),
            )

        # 2. DEPLOYMENT STATE per pack. Non-fatal: a failure here degrades the status
        #    fields to None and sets status_measured=False, without touching `live`. The
        #    population is still a real measurement.
        status_read = paginate_bounded(
            client,
            "describe_conformance_pack_status",
            "ConformancePackStatusDetails",
            max_items=_MAX_PACKS,
            budget_s=_PACK_BUDGET_S,
        )
        status_by_name: Dict[str, Dict[str, Any]] = {}
        if status_read.failed:
            logger.warning(
                "conformance pack status unmeasured (%s): %s",
                status_read.failure_reason,
                mask_aws_error(status_read.error or ""),
            )
        else:
            for s in status_read.items:
                n = s.get("ConformancePackName")
                if n:
                    status_by_name[n] = s

        # 3. AWS's OWN ROLL-UP per pack, chunked at the service model's own max.
        summary_by_name: Dict[str, str] = {}
        summary_failures: List[PageResult] = []
        for i in range(0, len(names), _SUMMARY_CHUNK):
            chunk = names[i: i + _SUMMARY_CHUNK]
            summary_read = paginate_bounded(
                client,
                "get_conformance_pack_compliance_summary",
                "ConformancePackComplianceSummaryList",
                max_items=_MAX_PACKS,
                budget_s=_PACK_BUDGET_S,
                ConformancePackNames=chunk,
            )
            if summary_read.failed:
                summary_failures.append(summary_read)
                logger.warning(
                    "conformance pack summary unmeasured for %d packs (%s)",
                    len(chunk),
                    summary_read.failure_reason,
                )
                continue
            for s in summary_read.items:
                n = s.get("ConformancePackName")
                status = s.get("ConformancePackComplianceStatus")
                if n and status:
                    summary_by_name[n] = status

        # A PARTIAL summary is not a measured summary. If any chunk failed, the roll-up
        # denominator is incomplete, so the response-level flag says so and the percentage
        # is withheld. Reporting a percentage over the chunks that happened to answer is
        # how a partial read becomes a confident wrong number.
        summary_measured = not summary_failures

        # 4. PER-RULE detail, one bounded walk per pack, up to the fan-out bound.
        detail_names = names[:_MAX_PACKS_DETAILED]
        rule_counts: Dict[str, Dict[str, Any]] = {}
        for name in detail_names:
            rule_counts[name] = self._pack_rule_compliance(client, name)

        packs = [
            self._build_pack(
                detail=d,
                status=status_by_name.get(d["ConformancePackName"]),
                status_measured=not status_read.failed,
                pack_compliance=summary_by_name.get(d["ConformancePackName"]),
                rules=rule_counts.get(d["ConformancePackName"]),
                detailed=d["ConformancePackName"] in rule_counts,
            )
            for d in details
        ]

        return self._assemble(
            packs=packs,
            packs_read=packs_read,
            status_read=status_read,
            summary_measured=summary_measured,
            summary_failures=summary_failures,
            detail_requested=len(detail_names),
        )

    # -- per-pack -----------------------------------------------------------------------

    def _pack_rule_compliance(self, client, name: str) -> Dict[str, Any]:
        """Rule-level verdict counts inside one pack. Returns a dict, never raises.

        `measured` False means this pack's walk was refused or timed out. It does NOT mean
        the pack has no rules, which is why the counts stay None rather than 0.
        """
        read = paginate_bounded(
            client,
            "describe_conformance_pack_compliance",
            "ConformancePackRuleComplianceList",
            max_items=_MAX_RULES_PER_PACK,
            budget_s=_RULE_BUDGET_S,
            ConformancePackName=name,
        )
        if read.failed:
            logger.warning(
                "conformance pack rule compliance unmeasured (%s)", read.failure_reason
            )
            return {
                "measured": False,
                "truncated": False,
                "note": (
                    f"Rule-level compliance for this pack could not be read: "
                    f"{read.failure_reason}. The rule counts are unknown, not zero."
                ),
            }

        compliant = non_compliant = insufficient = 0
        for row in read.items:
            ctype = row.get("ComplianceType")
            if ctype == "COMPLIANT":
                compliant += 1
            elif ctype == "NON_COMPLIANT":
                non_compliant += 1
            else:
                # INSUFFICIENT_DATA, and anything AWS adds later. Counted into its own
                # bucket on purpose: an unevaluated rule is not a passing rule, and an
                # unrecognised future value must not land in a verdict bucket.
                insufficient += 1

        truncated = read.truncated or read.timed_out
        return {
            "measured": True,
            "truncated": truncated,
            "compliant": compliant,
            "non_compliant": non_compliant,
            "insufficient": insufficient,
            "total": compliant + non_compliant + insufficient,
            "note": read.note if truncated else None,
        }

    def _build_pack(
        self,
        *,
        detail: Dict[str, Any],
        status: Optional[Dict[str, Any]],
        status_measured: bool,
        pack_compliance: Optional[str],
        rules: Optional[Dict[str, Any]],
        detailed: bool,
    ) -> ConformancePack:
        status = status or {}
        rules = rules or {}
        measured = bool(rules.get("measured"))

        notes: List[str] = []
        if rules.get("note"):
            notes.append(str(rules["note"]))
        if not detailed:
            notes.append(
                f"Rule-level compliance was not requested for this pack: only the first "
                f"{_MAX_PACKS_DETAILED} packs are walked per request."
            )
        if status_measured and not status:
            # The status walk succeeded and this pack was not in it. A real condition -
            # a pack deleted between the two calls - and distinct from an unmeasured read.
            notes.append(
                "DescribeConformancePackStatus succeeded but did not return this pack; it "
                "may have been deleted between the two calls."
            )

        return ConformancePack(
            name=detail["ConformancePackName"],
            created_by=detail.get("CreatedBy") or None,
            last_update_requested=_iso(detail.get("LastUpdateRequestedTime")),
            deployment_state=status.get("ConformancePackState"),
            # Masked: a CloudFormation status reason quotes the stack ARN, which carries
            # the account id.
            deployment_state_reason=mask_arn_in_text(
                status.get("ConformancePackStatusReason")
            ),
            last_deployment_completed=_iso(status.get("LastUpdateCompletedTime")),
            pack_compliance=pack_compliance,
            rules_compliant=rules.get("compliant") if measured else None,
            rules_non_compliant=rules.get("non_compliant") if measured else None,
            rules_insufficient_data=rules.get("insufficient") if measured else None,
            rules_total=rules.get("total") if measured else None,
            rules_measured=measured,
            rules_truncated=bool(rules.get("truncated")),
            note=" · ".join(notes) if notes else None,
        )

    # -- assembly ----------------------------------------------------------------------

    def _assemble(
        self,
        *,
        packs: List[ConformancePack],
        packs_read: PageResult,
        status_read: PageResult,
        summary_measured: bool,
        summary_failures: List[PageResult],
        detail_requested: int,
    ) -> ConformancePacksResponse:
        status_measured = not status_read.failed

        packs_compliant = packs_non_compliant = packs_insufficient = None
        pct = None
        if summary_measured:
            packs_compliant = sum(1 for p in packs if p.pack_compliance == "COMPLIANT")
            packs_non_compliant = sum(
                1 for p in packs if p.pack_compliance == "NON_COMPLIANT"
            )
            packs_insufficient = sum(
                1
                for p in packs
                if p.pack_compliance is not None
                and p.pack_compliance not in ("COMPLIANT", "NON_COMPLIANT")
            )
            # THE DIVISION THIS MODULE REFUSES TO FAKE, and the `== 0` guard alone is NOT
            # ENOUGH. Divided by `compliant + non_compliant` it reports 100% for one
            # COMPLIANT pack beside nine INSUFFICIENT_DATA ones - the denominator is
            # non-empty, so a zero-guard does not fire, and the label still implies every
            # pack. That exact shape was caught live in the sibling CSPM reader on
            # 2026-11-30 (CRI Profile: 399 enabled controls, 1 evaluated, published
            # 100.0), so the same rule applies here: the percentage is published ONLY when
            # every pack has a verdict, and `packs_insufficient_data` is published so a
            # partial ratio must be composed from visible parts.
            pct = (
                round(packs_compliant / len(packs) * 100, 1)
                if packs and packs_insufficient == 0
                else None
            )

        deployed_complete = (
            sum(1 for p in packs if p.deployment_state == "CREATE_COMPLETE")
            if status_measured
            else None
        )

        notes: List[str] = []
        if packs_read.note:
            notes.append(packs_read.note)
        if not status_measured:
            notes.append(
                denial_note("Conformance pack deployment status", status_read)
                + " Pack deployment state is unmeasured; the pack list itself is measured."
            )
        elif status_read.truncated or status_read.timed_out:
            notes.append(str(status_read.note))
        if summary_failures:
            notes.append(
                denial_note("Conformance pack compliance summary", summary_failures[0])
                + f" {len(summary_failures)} of "
                f"{(len(packs) + _SUMMARY_CHUNK - 1) // _SUMMARY_CHUNK} summary batches "
                "failed, so the pack-level roll-up and its percentage are withheld "
                "rather than computed over a partial population."
            )
        if detail_requested < len(packs):
            notes.append(
                f"Rule-level compliance was walked for {detail_requested} of {len(packs)} "
                "packs (per-request fan-out bound)."
            )
        unmeasured_rules = sum(1 for p in packs if not p.rules_measured)
        if unmeasured_rules and detail_requested:
            notes.append(
                f"{unmeasured_rules} of {len(packs)} packs have unmeasured rule counts; "
                "their rules_* fields are null, not zero."
            )

        return ConformancePacksResponse(
            packs=packs,
            total=len(packs),
            # `measured_zero` is about an EMPTY successful read. A populated read is not a
            # measured zero, so it stays False here by construction rather than by luck.
            measured_zero=False,
            packs_truncated=packs_read.truncated or packs_read.timed_out,
            packs_compliant=packs_compliant,
            packs_non_compliant=packs_non_compliant,
            packs_insufficient_data=packs_insufficient,
            pct_packs_compliant=pct,
            packs_deployed_complete=deployed_complete,
            status_measured=status_measured,
            summary_measured=summary_measured,
            rule_detail_packs_measured=sum(1 for p in packs if p.rules_measured),
            # Checked against botocore 1.43.118: no conformance-pack API returns a rule
            # evaluation time. Stated as a field so the absence is auditable.
            last_evaluated_available=False,
            live=True,
            source="aws-config",
            note=" · ".join(notes) if notes else None,
        )

    def _failed(self, read: PageResult) -> ConformancePacksResponse:
        """The ONE unmeasured shape: the pack enumeration itself was refused.

        Every count stays None or 0-with-live-False, `measured_zero` stays False, and the
        refusal is CLASSIFIED rather than assumed to be an IAM gap - see
        `core.aws_errors.classify_refusal` for the measured case where an
        `AdministratorAccess` principal received the same denial.
        """
        logger.warning(
            "conformance pack enumeration failed (%s): %s",
            read.failure_reason,
            mask_aws_error(read.error or ""),
        )
        kind, remediation = classify_refusal(read.error_code, read.error)
        return ConformancePacksResponse(
            packs=[],
            total=0,
            measured_zero=False,
            live=False,
            source="aws-config",
            note=denial_note("AWS Config conformance packs", read),
            refusal_kind=kind,
            remediation=remediation,
        )
