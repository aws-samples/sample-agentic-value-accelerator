"""Security Hub CSPM standards + control posture — read-through, bounded, honest.

WHICH APIs, AND WHY THESE RATHER THAN THE ALTERNATIVES
------------------------------------------------------
  1. `GetEnabledStandards`        -> the enabled-subscription POPULATION. Primary; `live`.
  2. `DescribeStandards`          -> the CATALOG, for names and the "of what AWS offers"
                                     denominator. Enrichment only.
  3. `DescribeStandardsControls`  -> the CONTROL population per standard, with each
                                     control's ENABLED/DISABLED state.
  4. `GetFindings`                -> the only place a control's PASS/FAIL verdict exists.

**The choice between (3) and the two alternatives the brief offered was decided by reading
the service model, not from memory.** All three candidates are present in botocore
1.43.118, and they answer different questions:

  * `DescribeStandardsControls(StandardsSubscriptionArn)` is per-STANDARD and paginable
    (`can_paginate` True). One walk yields every control in the standard plus its
    `ControlStatus`. That is exactly the shape needed - a population and an enablement
    state, keyed by the thing being reported on.
  * `ListStandardsControlAssociations` **requires `SecurityControlId`** and is therefore
    the inverse index: it answers "which standards contain THIS control". Getting a
    standard's controls out of it means already knowing every control id, which is the
    thing being looked up. 366 calls to replace one walk.
  * `BatchGetSecurityControls` **requires `SecurityControlIds`**, has the same
    chicken-and-egg problem, and `can_paginate` is **False**. It also returns
    `SecurityControlStatus`, which is the ACCOUNT-level enablement of a control, not its
    state within a given standard - a different fact from what a per-standard posture
    needs.

So (3) is `DescribeStandardsControls`. The other two are the right calls for a
control-centric drill-down and the wrong ones for a standards-centric roll-up.

WHY (4) IS HERE AT ALL, GIVEN 21 EXISTING `get_findings` SITES. Because no CSPM API returns
a compliance verdict. Verified by reading the shapes: `StandardsControl.ControlStatus`,
`SecurityControl.SecurityControlStatus` and
`StandardsControlAssociationSummary.AssociationStatus` are every one `ENABLED | DISABLED`.
The verdict is `AwsSecurityFinding.Compliance.Status`. A "passed/failed control count"
cannot be produced from (1)-(3) by any arrangement of them, and the 21 existing sites read
findings by SEVERITY and RESOURCE, never joined to a control population - which is what
makes "0 failing" indistinguishable from "nothing evaluated" on those surfaces.

The findings read here is narrowed to exactly the control findings for ONE standard, using
`ComplianceAssociatedStandardsId`. **Verified live rather than assumed**: a sweep filtered
only on `ComplianceStatus` returned 421 findings carrying ZERO
`Compliance.SecurityControlId` values - they are GuardDuty/Inspector-style findings that
also have a compliance status - so filtering on compliance status alone measures the wrong
population entirely. `ComplianceAssociatedStandardsId` with the derived standards id
returned 1183 findings over 85 distinct controls on the same account, which is the right
population.

SUPPRESSED FINDINGS ARE EXCLUDED (`WorkflowStatus NOT_EQUALS SUPPRESSED`), matching what
Security Hub itself does when it rolls a control up. Counting a deliberately suppressed
finding as a failure would make an operator's own triage decision look like a regression.

ORG-LEVEL POSTURE IS NOT CLAIMED. `GetSecurityControlDefinition`,
`BatchGetStandardsControlAssociations` and the central-configuration operations exist in
this botocore, but nothing about an organization's configuration POLICY has been verified
against this account, and a member account reading an org API gets a refusal that looks
exactly like the IAM gap it is not. This reader is single-account, single-region, and says
so.

MEASURED STATE OF THE DEMO ACCOUNT - and the brief I was given was WRONG about it, which
is worth recording. Briefed as "0 enabled standards, therefore no controls evaluated and no
control-level findings". Measured by me on 2026-11-30 under the `ava-demo` profile in
us-east-1, read-only:

    hub enabled (subscribed 2026-11-18), AutoEnableControls True,
    ControlFindingGenerator SECURITY_CONTROL
    GetEnabledStandards      -> 1 subscription: AWS Foundational Security Best Practices
                                v1.0.0, StandardsStatus **PENDING**
    DescribeStandards        -> 15 standards in the catalog
    DescribeStandardsControls-> **366 controls, all ENABLED**,
                                ControlStatusUpdatedAt 2026-11-30T12:37:40Z
    control findings         -> 85 controls with a verdict (39 FAILED / 46 PASSED), so
                                **281 of 366 enabled controls are UNKNOWN**

The standard was enabled the same day, after the brief was written. Nothing here enabled
it - every call this module makes is a read, and the verification run that measured the
above made no `BatchEnableStandards` call. The 281 unknown is the single best argument for
this model's shape: a percentage over `passed + failed` alone would publish 54% for a
standard that has evaluated 23% of its controls.
"""

from __future__ import annotations

import logging
import time
from typing import Any, Dict, List, Optional, Set

from core import aws_clients
from core.aws_errors import classify_refusal
from core.aws_paging import PageResult, denial_note, paginate_bounded
from core.security_utils import mask_aws_error
from core.ttl_cache import get_or_load
from models.govern_cspm_standards import CspmStandard, CspmStandardsResponse

logger = logging.getLogger(__name__)

_TTL = 300  # 5 min

_MAX_SUBSCRIPTIONS = 100   # AWS offers 15 standards in this region; 100 is slack, not hope
_MAX_CATALOG = 200
_MAX_CONTROLS = 2000       # FSBP alone is 366; the largest standards are in the hundreds
_MAX_FINDINGS = 6000       # measured: 1183 for one standard mid-deployment

_SUBSCRIPTION_BUDGET_S = 8.0
_CATALOG_BUDGET_S = 8.0
_CONTROL_BUDGET_S = 12.0
#: The findings walk is the expensive one - measured 8.1s for 1183 findings over 12 pages.
_FINDINGS_BUDGET_S = 15.0

#: Standards whose verdicts are read per request. Each costs its own findings walk, so this
#: is the fan-out bound and it is disclosed whenever it bites.
_MAX_STANDARDS_WITH_VERDICTS = 5

#: Shared wall-clock budget across ALL the per-standard findings walks in one request.
#: The count bound above is not a time bound: measured live 2026-11-30, four standards cost
#: 23.7s, and 5 x `_FINDINGS_BUDGET_S` is a 75s worst case on a route a page calls. The
#: deadline is checked before each standard, so one slow walk cannot be interrupted
#: mid-flight but cannot start a sixth either.
_VERDICTS_TOTAL_BUDGET_S = 30.0

#: Compliance.Status values, in worst-first precedence. A control with any FAILED finding
#: is failing however many PASSED ones it also has; WARNING and NOT_AVAILABLE mean the
#: check could not be completed, which is UNKNOWN and deliberately not a pass.
_STATUS_PRECEDENCE = ("FAILED", "PASSED", "WARNING", "NOT_AVAILABLE")

#: Only these two roll up to a verdict. Everything else - WARNING, NOT_AVAILABLE, a value
#: AWS adds later, and a control with no finding at all - is UNKNOWN. The default is
#: deliberately pessimistic: a status this code does not recognise must not become a pass.
_PASSING = "PASSED"
_FAILING = "FAILED"


def standards_id_from_arn(arn: Optional[str]) -> Optional[str]:
    """The service-defined standard id out of a standards ARN, or None.

    `arn:aws:securityhub:us-east-1::standards/aws-foundational-security-best-practices/v/1.0.0`
        -> `standards/aws-foundational-security-best-practices/v/1.0.0`
    `arn:aws:securityhub:::ruleset/cis-aws-foundations-benchmark/v/1.2.0`
        -> `ruleset/cis-aws-foundations-benchmark/v/1.2.0`

    SPLIT ON THE ARN'S OWN STRUCTURE, NOT ON `"::"`. Both forms above are real - measured
    from `DescribeStandards` on 2026-11-30, where CIS v1.2.0 is the one standard whose
    resource segment is `ruleset/` rather than `standards/` and whose ARN has an empty
    region AS WELL AS an empty account. `arn.split("::", 1)[1]` yields
    `":ruleset/cis-aws-foundations-benchmark/v/1.2.0"` for it - a leading colon that no API
    accepts and that silently returns zero findings, i.e. a plausible wrong answer rather
    than an error. Taking segment 6 of `arn:partition:service:region:account:resource`
    handles both.

    THIS IS NOT A NORMALISER, and the distinction matters here for the same reason it does
    for `bare_model_id` elsewhere in this repo: it does not trim versions, does not strip
    prefixes, and does not fuzzy-match. It either reads the exact resource segment AWS put
    in the ARN, or returns None so the caller skips the read rather than guessing. CIS
    v1.2.0 and v1.4.0 are adjacent versions of one benchmark and must never collapse.
    """
    if not arn or not isinstance(arn, str):
        return None
    parts = arn.split(":", 5)
    if len(parts) != 6 or parts[0] != "arn" or not parts[5]:
        return None
    return parts[5]


class GovernCspmStandardsService:
    """Reads Security Hub CSPM standards + control posture. Never raises."""

    def __init__(self, region: str):
        self.region = region
        self._client = None

    def _securityhub(self):
        if self._client is None:
            self._client = aws_clients.client("securityhub", self.region)
        return self._client

    # -- public ------------------------------------------------------------------------

    def get_standards_posture(self) -> CspmStandardsResponse:
        """Cached read. A failed read is NOT cached (`should_cache=lambda r: r.live`)."""
        result, cached_at = get_or_load(
            f"govern:cspm-standards:{self.region}",
            _TTL,
            self._fetch,
            should_cache=lambda r: r.live,
        )
        if result.live and (time.time() - cached_at) >= 2:
            stamp = f"Cached {int(time.time() - cached_at)}s ago"
            # model_copy, never in-place mutation - see core/ttl_cache's immutability
            # contract. Mutating result.note would grow the cached note per hit.
            result = result.model_copy(
                update={"note": f"{result.note} · {stamp}" if result.note else stamp}
            )
        return result

    # -- the read ----------------------------------------------------------------------

    def _fetch(self) -> CspmStandardsResponse:
        try:
            client = self._securityhub()
        except Exception as e:  # noqa: BLE001
            logger.warning("securityhub client unavailable: %s", mask_aws_error(str(e)))
            return CspmStandardsResponse(
                live=False,
                source="aws-securityhub-cspm",
                note=(
                    "The Security Hub CSPM client could not be built, so no standard was "
                    "read."
                ),
            )

        # 1. THE POPULATION. This walk alone decides `live`.
        subs_read = paginate_bounded(
            client,
            "get_enabled_standards",
            "StandardsSubscriptions",
            max_items=_MAX_SUBSCRIPTIONS,
            budget_s=_SUBSCRIPTION_BUDGET_S,
        )
        if subs_read.failed:
            return self._failed(subs_read)

        subscriptions = [s for s in subs_read.items if s.get("StandardsSubscriptionArn")]

        # 2. THE CATALOG. Read even when zero standards are enabled, because
        #    "0 of 15 available standards are on" is a materially better statement than
        #    "0 standards", and its denominator is exactly what makes it one.
        catalog_read = paginate_bounded(
            client,
            "describe_standards",
            "Standards",
            max_items=_MAX_CATALOG,
            budget_s=_CATALOG_BUDGET_S,
        )
        catalog_measured = not catalog_read.failed
        catalog_by_arn: Dict[str, Dict[str, Any]] = {}
        if catalog_measured:
            for s in catalog_read.items:
                arn = s.get("StandardsArn")
                if arn:
                    # Joined on the EXACT ARN. No parsing, no suffix matching.
                    catalog_by_arn[arn] = s
        else:
            logger.warning(
                "Security Hub CSPM standards catalog unmeasured (%s): %s",
                catalog_read.failure_reason,
                mask_aws_error(catalog_read.error or ""),
            )

        # THE MEASURED ZERO.
        #
        # AN INCOMPLETE WALK THAT COLLECTED NOTHING IS NOT ONE, and this branch claimed it
        # was until a mutation sweep found it on 2026-11-30. `paginate_bounded` checks its
        # deadline AFTER extending from each page, so a walk can end with zero items and
        # `timed_out` True - at which point `measured_zero` would assert "no standard is
        # enabled in this account" on the strength of a read that gave up.
        if not subscriptions:
            walk_complete = not (subs_read.truncated or subs_read.timed_out)
            return CspmStandardsResponse(
                standards=[],
                total_enabled=0,
                measured_zero=walk_complete,
                standards_truncated=not walk_complete,
                catalog_total=len(catalog_by_arn) if catalog_measured else None,
                catalog_measured=catalog_measured,
                live=True,
                source="aws-securityhub-cspm",
                note=(
                    self._empty_note(catalog_measured, len(catalog_by_arn), catalog_read)
                    if walk_complete
                    else (
                        "The enabled-standards walk stopped at its bound or time budget "
                        "before returning any subscription, so zero here is NOT a measured "
                        f"zero - it is an unfinished read. {subs_read.note}"
                    )
                ),
            )

        # TWO BUDGETS ON THE VERDICT PHASE, because the count bound alone is not a time
        # bound. Measured live on 2026-11-30: four enabled standards took **23.7s** end to
        # end, almost all of it the four findings walks, and FSBP alone truncated at its
        # own 15s. With `_MAX_STANDARDS_WITH_VERDICTS` = 5 the worst case is 5 x 15s = 75s
        # - past any sensible client budget, on a route a page calls.
        #
        # So the phase carries a shared wall-clock deadline as well. A standard the
        # deadline denies reports `verdicts_measured=False` with a stated reason, which is
        # the honest outcome: its verdicts are UNMEASURED, not zero. `time.monotonic`, so
        # an NTP step cannot extend or expire the window.
        verdict_budget = _MAX_STANDARDS_WITH_VERDICTS
        verdict_deadline = time.monotonic() + _VERDICTS_TOTAL_BUDGET_S
        standards: List[CspmStandard] = []
        for sub in subscriptions:
            allowed = verdict_budget > 0 and time.monotonic() < verdict_deadline
            standard, spent = self._build_standard(
                client, sub, catalog_by_arn, catalog_measured, allowed
            )
            verdict_budget -= spent
            standards.append(standard)

        return self._assemble(
            standards=standards,
            subs_read=subs_read,
            catalog_read=catalog_read,
            catalog_measured=catalog_measured,
            catalog_total=len(catalog_by_arn),
        )

    # -- per-standard -------------------------------------------------------------------

    def _build_standard(
        self,
        client,
        sub: Dict[str, Any],
        catalog_by_arn: Dict[str, Dict[str, Any]],
        catalog_measured: bool,
        verdicts_allowed: bool,
    ) -> tuple[CspmStandard, int]:
        """One standard row, and 1 if it spent a verdict-read slot (else 0)."""
        arn = sub.get("StandardsArn")
        sid = standards_id_from_arn(arn)
        catalog = catalog_by_arn.get(arn or "", {})
        notes: List[str] = []

        if catalog_measured and arn and arn not in catalog_by_arn:
            notes.append(
                "DescribeStandards succeeded but does not list this standard, so its name "
                "is unavailable. The subscription itself is measured."
            )
        if sid is None:
            notes.append(
                "The standard's ARN did not parse into a standard id, so the control and "
                "verdict reads for it were skipped rather than run against a guessed id."
            )

        # 3. CONTROL ENABLEMENT. ControlStatus is ENABLED/DISABLED - not a verdict.
        controls_read: Optional[PageResult] = None
        control_ids_enabled: Set[str] = set()
        total = enabled = disabled = None
        if sid is not None:
            controls_read = paginate_bounded(
                client,
                "describe_standards_controls",
                "Controls",
                max_items=_MAX_CONTROLS,
                budget_s=_CONTROL_BUDGET_S,
                StandardsSubscriptionArn=sub["StandardsSubscriptionArn"],
            )
            if controls_read.failed:
                logger.warning(
                    "Security Hub CSPM controls unmeasured (%s)", controls_read.failure_reason
                )
                notes.append(
                    f"Control enablement could not be read: {controls_read.failure_reason}. "
                    "The control counts are unknown, not zero."
                )
            else:
                total = enabled = disabled = 0
                for c in controls_read.items:
                    total += 1
                    cid = c.get("ControlId")
                    if c.get("ControlStatus") == "ENABLED":
                        enabled += 1
                        if cid:
                            control_ids_enabled.add(cid)
                    else:
                        # DISABLED, and anything else AWS returns. A control whose state
                        # this code does not recognise is NOT counted as enabled, so it
                        # cannot enter the verdict denominator.
                        disabled += 1
                if controls_read.note:
                    notes.append(str(controls_read.note))

        controls_measured = bool(controls_read is not None and not controls_read.failed)

        # 4. VERDICTS, from this standard's control findings only.
        passed = failed = unknown = unjoined = None
        verdicts_measured = False
        verdicts_truncated = False
        spent = 0
        if not controls_measured:
            if sid is not None:
                notes.append(
                    "Verdicts were not read: without the control enablement population "
                    "there is no denominator to join them to, and a verdict split without "
                    "its denominator is not a measurement."
                )
        elif not verdicts_allowed:
            notes.append(
                "Verdicts were not read for this standard: the request's control-findings "
                f"budget was spent (at most {_MAX_STANDARDS_WITH_VERDICTS} standards and "
                f"{_VERDICTS_TOTAL_BUDGET_S:.0f}s in total). Passed, failed and unknown "
                "are null, not zero."
            )
        else:
            spent = 1
            verdict = self._control_verdicts(client, sid or "", control_ids_enabled)
            if verdict["measured"]:
                verdicts_measured = True
                verdicts_truncated = verdict["truncated"]
                passed = verdict["passed"]
                failed = verdict["failed"]
                unknown = verdict["unknown"]
                unjoined = verdict["unjoined"]
                if verdicts_truncated:
                    notes.append(
                        "The control-findings walk hit its bound, so controls_failed and "
                        "controls_passed are floors and controls_unknown is inflated. The "
                        "passing percentage is withheld."
                    )
                if unjoined:
                    notes.append(
                        f"{unjoined} control id(s) appeared in this standard's findings but "
                        "not in its control list; the split is approximate."
                    )
            else:
                notes.append(
                    f"Control verdicts could not be read: {verdict['reason']}. Passed, "
                    "failed and unknown are null, not zero."
                )

        # THE PERCENTAGE, withheld in every case where it would be a guess.
        #
        # ITS DENOMINATOR IS `controls_enabled`, AND IT IS PUBLISHED ONLY WHEN EVERY
        # ENABLED CONTROL HAS A VERDICT. The first version divided by `passed + failed`
        # and guarded only the `== 0` case, which is what the brief asked for and is NOT
        # ENOUGH - found by driving this reader against the live demo account on
        # 2026-11-30, where CRI Profile v2.2.0 reported
        #
        #     controls_enabled 399, passed 1, failed 0, unknown 398
        #     -> pct_controls_passing 100.0
        #
        # One evaluated control out of 399, published as a perfect score. That is the
        # division-by-empty-population defect with 1 substituted for 0: the denominator
        # was non-empty, so the `if denom` guard passed, and the label
        # "pct_controls_passing" still implied the standard's controls rather than the
        # 0.25% of them that had answered.
        #
        # Two candidate fixes were rejected. Dividing by `controls_enabled` unconditionally
        # would report CRI Profile at 0.3% passing, which treats "not yet evaluated" as
        # "failing" and is dishonest in the other direction - and it would make every
        # standard look catastrophic while it deploys. A coverage THRESHOLD (publish above
        # 80% evaluated, say) is a number nobody can justify, and a surface that changes
        # its mind at an arbitrary line is worse than one that declines.
        #
        # So: complete or nothing, with `controls_evaluated` published alongside so a
        # consumer that wants a partial ratio must compose it from a numerator and a
        # denominator it can see - the "carry the denominator with the figure" rule.
        evaluated = ((passed or 0) + (failed or 0)) if verdicts_measured else None
        pct = None
        if (
            verdicts_measured
            and not verdicts_truncated
            and (unknown or 0) == 0
            and (enabled or 0) > 0
        ):
            pct = round((passed or 0) / enabled * 100, 1)
        elif verdicts_measured and not verdicts_truncated and (unknown or 0) > 0:
            notes.append(
                f"No passing percentage is published: {unknown} of {enabled} enabled "
                "controls have no verdict, so a ratio over the "
                f"{evaluated} that answered would describe a different population from "
                "the one its label names. Read controls_passed, controls_failed and "
                "controls_unknown instead."
            )

        reason = (sub.get("StandardsStatusReason") or {}).get("StatusReasonCode")
        if sub.get("StandardsStatus") == "PENDING":
            notes.append(
                "This standard is PENDING - still deploying its controls - so a low "
                "failure count here means 'not yet evaluated', not 'healthy'."
            )

        return (
            CspmStandard(
                standards_id=sid,
                name=catalog.get("Name"),
                enabled=True,
                subscription_status=sub.get("StandardsStatus"),
                subscription_status_reason=reason,
                controls_updatable=sub.get("StandardsControlsUpdatable"),
                provider=sub.get("Provider") or catalog.get("Provider"),
                controls_total=total,
                controls_enabled=enabled,
                controls_disabled=disabled,
                controls_measured=controls_measured,
                controls_truncated=bool(
                    controls_read is not None
                    and not controls_read.failed
                    and (controls_read.truncated or controls_read.timed_out)
                ),
                controls_passed=passed,
                controls_failed=failed,
                controls_unknown=unknown,
                controls_evaluated=evaluated,
                verdicts_measured=verdicts_measured,
                verdicts_truncated=verdicts_truncated,
                verdicts_unjoined=unjoined,
                pct_controls_passing=pct,
                note=" · ".join(notes) if notes else None,
            ),
            spent,
        )

    def _control_verdicts(
        self, client, standards_id: str, enabled_control_ids: Set[str]
    ) -> Dict[str, Any]:
        """Pass/fail/unknown over the ENABLED controls of one standard. Never raises.

        THE ACCOUNTING IDENTITY, asserted by the tests: for a measured read,
        `passed + failed + unknown == len(enabled_control_ids)`. Every enabled control
        starts UNKNOWN and is only moved by evidence, so a findings read that returns
        nothing leaves every control unknown rather than passing - which is the whole
        point. `unjoined` counts control ids seen in findings that are NOT in the enabled
        population; they are reported separately and never folded into the identity.
        """
        read = paginate_bounded(
            client,
            "get_findings",
            "Findings",
            max_items=_MAX_FINDINGS,
            page_size=100,
            budget_s=_FINDINGS_BUDGET_S,
            Filters={
                # The ONLY filter that selects control findings for one standard. Verified
                # live: filtering on ComplianceStatus alone returned 421 findings with zero
                # SecurityControlId values, i.e. the wrong population entirely.
                "ComplianceAssociatedStandardsId": [
                    {"Value": standards_id, "Comparison": "EQUALS"}
                ],
                "RecordState": [{"Value": "ACTIVE", "Comparison": "EQUALS"}],
                # Security Hub excludes suppressed findings from its own control roll-up.
                # Counting one as a failure would turn an operator's triage decision into
                # a regression.
                "WorkflowStatus": [
                    {"Value": "SUPPRESSED", "Comparison": "NOT_EQUALS"}
                ],
            },
        )
        if read.failed:
            logger.warning(
                "Security Hub CSPM control verdicts unmeasured (%s)", read.failure_reason
            )
            return {"measured": False, "reason": read.failure_reason}

        worst: Dict[str, str] = {}
        for finding in read.items:
            compliance = finding.get("Compliance") or {}
            cid = compliance.get("SecurityControlId")
            status = compliance.get("Status")
            if not cid or not status:
                continue
            current = worst.get(cid)
            if current is None or _rank(status) < _rank(current):
                worst[cid] = status

        passed = failed = unknown = 0
        for cid in enabled_control_ids:
            status = worst.get(cid)
            if status == _PASSING:
                passed += 1
            elif status == _FAILING:
                failed += 1
            else:
                # No finding, WARNING, NOT_AVAILABLE, or a status this code does not
                # recognise. All UNKNOWN. Never a pass.
                unknown += 1

        return {
            "measured": True,
            "truncated": read.truncated or read.timed_out,
            "passed": passed,
            "failed": failed,
            "unknown": unknown,
            "unjoined": len(set(worst) - enabled_control_ids),
            "reason": None,
        }

    # -- assembly ----------------------------------------------------------------------

    def _empty_note(
        self, catalog_measured: bool, catalog_total: int, catalog_read: PageResult
    ) -> str:
        head = (
            "Security Hub CSPM returned zero ENABLED standards in this region. This is a "
            "measured zero from a successful GetEnabledStandards read, not a failed read. "
            "It is also not a compliance verdict: with no standard enabled, no control is "
            "evaluated, so nothing passes and nothing fails."
        )
        if catalog_measured:
            return (
                f"{head} DescribeStandards offers {catalog_total} standards here, none of "
                "them switched on."
            )
        return f"{head} {denial_note('The standards catalog', catalog_read)}"

    def _assemble(
        self,
        *,
        standards: List[CspmStandard],
        subs_read: PageResult,
        catalog_read: PageResult,
        catalog_measured: bool,
        catalog_total: int,
    ) -> CspmStandardsResponse:
        with_controls = [s for s in standards if s.controls_measured]
        with_verdicts = [s for s in standards if s.verdicts_measured]

        notes: List[str] = []
        if subs_read.note:
            notes.append(subs_read.note)
        if not catalog_measured:
            notes.append(
                denial_note("The Security Hub CSPM standards catalog", catalog_read)
                + " Standard names and the available-standards denominator are unmeasured; "
                "the enabled subscriptions themselves are measured."
            )
        elif catalog_read.truncated or catalog_read.timed_out:
            notes.append(str(catalog_read.note))
        unmeasured_controls = len(standards) - len(with_controls)
        if unmeasured_controls:
            notes.append(
                f"{unmeasured_controls} of {len(standards)} enabled standards have "
                "unmeasured control counts; their controls_* fields are null, not zero."
            )
        if with_verdicts:
            total_unknown = sum(s.controls_unknown or 0 for s in with_verdicts)
            total_enabled_controls = sum(s.controls_enabled or 0 for s in with_verdicts)
            if total_unknown:
                notes.append(
                    f"{total_unknown} of {total_enabled_controls} enabled controls have NO "
                    "pass/fail verdict yet. Do not read the remainder as compliant."
                )
        if len(with_verdicts) < len(standards):
            notes.append(
                f"Control verdicts were measured for {len(with_verdicts)} of "
                f"{len(standards)} enabled standards."
            )

        return CspmStandardsResponse(
            standards=standards,
            total_enabled=len(standards),
            # A populated read is not a measured zero, by construction.
            measured_zero=False,
            standards_truncated=subs_read.truncated or subs_read.timed_out,
            catalog_total=catalog_total if catalog_measured else None,
            catalog_measured=catalog_measured,
            controls_enabled_total=(
                sum(s.controls_enabled or 0 for s in with_controls) if with_controls else None
            ),
            controls_failed_total=(
                sum(s.controls_failed or 0 for s in with_verdicts) if with_verdicts else None
            ),
            controls_unknown_total=(
                sum(s.controls_unknown or 0 for s in with_verdicts) if with_verdicts else None
            ),
            standards_with_measured_verdicts=len(with_verdicts),
            control_status_is_enablement_not_verdict=True,
            live=True,
            source="aws-securityhub-cspm",
            note=" · ".join(notes) if notes else None,
        )

    def _failed(self, read: PageResult) -> CspmStandardsResponse:
        """The ONE unmeasured shape: GetEnabledStandards itself was refused."""
        logger.warning(
            "Security Hub CSPM standards read failed (%s): %s",
            read.failure_reason,
            mask_aws_error(read.error or ""),
        )
        kind, remediation = classify_refusal(read.error_code, read.error)
        return CspmStandardsResponse(
            standards=[],
            total_enabled=0,
            measured_zero=False,
            live=False,
            source="aws-securityhub-cspm",
            note=denial_note("Security Hub CSPM enabled standards", read),
            refusal_kind=kind,
            remediation=remediation,
        )


def _rank(status: str) -> int:
    """Worst-first index of a Compliance.Status, for the per-control roll-up.

    An unrecognised status sorts LAST, so a future AWS value cannot outrank FAILED and
    turn a failing control into something else.
    """
    try:
        return _STATUS_PRECEDENCE.index(status)
    except ValueError:
        return len(_STATUS_PRECEDENCE)
