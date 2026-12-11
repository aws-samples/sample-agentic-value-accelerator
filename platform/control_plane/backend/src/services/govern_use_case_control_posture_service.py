"""Observes whether a use case's tier-required controls are in place.

ONE CATALOGUE ENTRY PER METHODOLOGY ITEM, and the catalogue is TOTAL over
`effective_controls`. That totality is the point rather than tidiness: an item the operator
adds to the tier table and nobody adds here would otherwise vanish from the posture - the
obligation would exist in the methodology and not on the screen, which is the quietest
possible way to lose a control. `test_the_catalogue_is_total_over_every_tier` fails the
moment the two disagree, in either direction.

THREE OF NINETEEN ARE OBSERVABLE TODAY AND THAT IS THE HEADLINE, NOT A FOOTNOTE. Most of
this methodology is organisational - "Staffed hours", "Screens", "Red team", "One approval
per action" - and no AWS API reports them. A posture surface that treated those as failures
would tell an operator their Tier 4 system is 16% controlled when the truth is that AVA can
see three of its obligations. Each unobservable item therefore names WHAT WOULD MAKE IT
OBSERVABLE, so the gap is something an operator can price rather than a blank.
"""

from __future__ import annotations

import logging
from typing import Callable, Dict, List, Optional, Tuple

from models.govern_use_case_approver import APPROVER_SENIORITY, canonicalise
from models.govern_use_case_control_posture import (
    ControlBlock,
    ControlKind,
    ControlObservation,
    ControlPosture,
    ControlState,
    build_block,
)
from models.govern_use_case_tiering import (
    ALL_TIERS,
    RevalidationStatus,
    RiskTier,
    effective_controls,
)

logger = logging.getLogger(__name__)

#: item -> (why it cannot be observed, what would make it observable).
#:
#: THE REMEDY IS ITS OWN FIELD RATHER THAN A SENTENCE INSIDE THE REASON, and that is a
#: correction: the first version was a flat `Dict[str, str]` and the gate asserting "every
#: reason says what would change it" had to recognise the claim in prose, which meant a
#: marker list I chased across three runs. A test that greps for phrasings checks my
#: vocabulary, not the property. As data, `remedy=None` is an explicit and assertable
#: "nothing in AWS would answer this", distinct from an entry that simply forgot to say.
NotObservable = Tuple[str, Optional[str]]

_NOT_OBSERVABLE: Dict[str, NotObservable] = {
    # ── POLICIES ────────────────────────────────────────────────────────────
    "Read-only allow-list; all else denied": (
        "AVA reads IAM policies for the model-governance deny plan, but nothing joins an "
        "IAM policy to a USE CASE: the `ava:use-case-id` tag is on agents, and an agent's "
        "execution role is shared across agents.",
        "Carry each agent's execution-role ARN on the fleet join, then read the role's "
        "effective permissions per use case.",
    ),
    "Role-scoped permits": (
        "The same missing join as the allow-list above. Reading the roles AVA can see would "
        "answer a fleet-wide question, not this one, and publishing that as this use case's "
        "posture would be the wrong denominator.",
        "The same per-use-case role join; both controls are then readable from one read.",
    ),
    "Input limits": (
        "A Bedrock guardrail can express input limits and AVA reads guardrail "
        "configuration, but no guardrail is attributed to a use case - guardrails attach to "
        "an invocation, and `ava:use-case-id` is not among their tags.",
        "Tag guardrails with the use case, or join the Bedrock invocation log per use case "
        "so the guardrail that served each call is known.",
    ),
    "Forbid rules": (
        "Guardrail denied-topics are readable fleet-wide and unattributable per use case, "
        "for the same reason as Input limits.",
        "The same guardrail-to-use-case attribution.",
    ),
    "One approval per action": (
        "A RUNTIME property of each invocation. AVA records lifecycle-stage approvals, not "
        "per-action ones, and the Bedrock invocation log carries no approval field.",
        None,
    ),
    "Screens": (
        "Whether a human sees the output before it acts is a property of the application "
        "around the agent, which AVA does not deploy or inspect.",
        None,
    ),
    "Stop-all": (
        "AVA HAS a kill switch (`/govern/agent-killswitch`, arm and disarm, reaching a real "
        "`iam:PutRolePolicy` deny) and this is the closest of the sixteen to observable. It "
        "is not claimed yet because arming is fleet-wide rather than per use case, so an "
        "armed switch would mark every use case's Stop-all in place including ones whose "
        "agents it does not cover.",
        "Read the switch's scope per agent and join it through the use-case tag.",
    ),
    "Session totals": (
        "A per-session spend or action ceiling, enforced inside the agent. No AWS API "
        "reports whether one is configured.",
        None,
    ),
    "Lapsing write access": (
        "Time-bounded write permission. An IAM policy CAN express it with a Date condition, "
        "so unlike the organisational items this one has a real signal - AVA simply reads "
        "policy ACTIONS and not policy CONDITIONS today.",
        "Parse policy conditions in the IAM reader AND add the per-use-case role join; both "
        "are needed, and the second is the same gap the allow-list describes.",
    ),
    "Staffed hours": (
        "Whether the agent only operates while somebody is on duty. A rota is an "
        "organisational fact with no system of record in AWS, and the nearest proxy - "
        "restricting invocation to a time window with an IAM Date condition - would only "
        "tell you the restriction EXISTS, never that anybody is on duty. Deliberately not "
        "approximated: a proxy published as this control would be a stronger claim than the "
        "evidence supports.",
        None,
    ),
    # ── TESTING ─────────────────────────────────────────────────────────────
    "Evaluations with thresholds": (
        "AVA runs Bedrock evaluation jobs and holds gate thresholds, but an evaluation job "
        "is not attributable to a use case - the job carries no `ava:use-case-id` and its "
        "target is a model, which several use cases share.",
        "Tag evaluation jobs with the use case, or make the model-to-use-case join so a "
        "job's target resolves to the use cases that depend on it.",
    ),
    "Repeated runs": (
        "Whether the evaluation was run more than once over time. The same attribution gap "
        "as the evaluations themselves, plus no retention of prior job results per use case.",
        "The same evaluation attribution, plus retaining job history per use case.",
    ),
    "Red team": (
        "An exercise, recorded in a document rather than an API. AVA holds no attestation "
        "store that would carry it per use case.",
        "An attestation store keyed by use case, which the evidence engine's Assurance "
        "domain would read as well - one store closes several items.",
    ),
    "Independent validation": (
        "Who performed the validation is an organisational fact. The evidence engine's "
        "Assurance domain asks the same question and reaches the same answer.",
        "The same per-use-case attestation store.",
    ),
    "Rehearsed containment": (
        "A drill. The resilience module reads AWS backup and recovery configuration, which "
        "is a different question from whether a containment of THIS agent was rehearsed.",
        "The same per-use-case attestation store, recording the drill and its date.",
    ),
    # ── OVERSIGHT (a REPLACE dimension) ─────────────────────────────────────
    "__oversight__": (
        "Every oversight model in the methodology - from 'A person reviews output' to "
        "'Overseer on duty halts it live' - describes who is watching and what they can do. "
        "AVA observes neither. The kill switch is the one mechanism it could eventually "
        "report on, and that is recorded against Stop-all rather than claimed here.",
        None,
    ),
}


def not_observable_reason(key: str) -> Optional[str]:
    """The full sentence for an unobservable control: why, plus the remedy or its absence.

    ASSEMBLED HERE so the two halves cannot drift apart in the rendered string, and so
    `remedy=None` always reads as a decision rather than as a truncated reason.
    """
    entry = _NOT_OBSERVABLE.get(key)
    if entry is None:
        return None
    why, remedy = entry
    if remedy is None:
        return (
            why + " NOTHING IN AWS WOULD ANSWER THIS - it is an organisational control, so "
            "the only route is an attestation somebody signs."
        )
    return why + " WHAT WOULD MAKE IT OBSERVABLE: " + remedy


def _observe_revalidation(ctx: "_PostureCtx") -> Tuple[ControlState, Optional[str], str]:
    """The REVALIDATION dimension. Genuinely observed, from the cadence and the history.

    `due-soon` is IN_PLACE, not a failure: the control is the cadence, and a review that has
    not yet fallen due is being complied with. Only a LAPSED review is a control not in
    place.
    """
    reval = ctx.revalidation
    if reval is None:
        return (
            ControlState.NOT_OBSERVABLE,
            None,
            "No revalidation state was computed for this use case, so whether its review "
            "cadence is being met is unknown.",
        )
    status = reval.status
    signal = "lifecycle stage history + the tier's revalidation cadence"
    if status is RevalidationStatus.OVERDUE:
        return ControlState.NOT_IN_PLACE, signal, reval.reason
    if status in (RevalidationStatus.CURRENT, RevalidationStatus.DUE_SOON):
        return (
            ControlState.IN_PLACE,
            signal,
            reval.reason
            + " A review that has not yet fallen due is the cadence being complied with, "
            "not a gap.",
        )
    return (ControlState.NOT_OBSERVABLE, None, reval.reason)


def _observe_approver(ctx: "_PostureCtx") -> Tuple[ControlState, Optional[str], str]:
    """The APPROVER dimension: did a body AT LEAST as senior as the tier requires sign?

    Compared on `APPROVER_SENIORITY`, the same ladder the effective-approver resolution
    uses, rather than by string equality - a Tier 2 use case signed by the CRO satisfies its
    approver requirement, and an equality test would report that as a gap.
    """
    record = ctx.tier_record
    required = ctx.required_approver
    if record is None or required is None:
        return (
            ControlState.NOT_OBSERVABLE,
            None,
            "No tier record, so there is no recorded approver to compare against the "
            "tier's requirement.",
        )
    actual = canonicalise(getattr(record, "approver", None))
    signal = "the tier record's own approver field, ranked on APPROVER_SENIORITY"
    if actual is None:
        return (
            ControlState.NOT_IN_PLACE,
            signal,
            f"The tier record carries no approver, so nobody has signed at the "
            f"{required!r} level this tier requires. The tier is arithmetic rather than a "
            "decision.",
        )
    try:
        actual_rank = APPROVER_SENIORITY.index(actual)
        required_rank = APPROVER_SENIORITY.index(canonicalise(required))
    except ValueError:
        return (
            ControlState.NOT_OBSERVABLE,
            None,
            f"{actual!r} or {required!r} is not on the seniority ladder, so the two cannot "
            "be compared. An unranked body is not a junior one - add it to "
            "APPROVER_SENIORITY rather than reading this as a gap.",
        )
    if actual_rank >= required_rank:
        return (
            ControlState.IN_PLACE,
            signal,
            f"Signed by {actual!r}, which is at least as senior as the {required!r} this "
            "tier requires.",
        )
    return (
        ControlState.NOT_IN_PLACE,
        signal,
        f"Signed by {actual!r}, which is JUNIOR to the {required!r} this tier requires. "
        "Re-record the tier with an approver at or above that level.",
    )


def _observe_recorded_approval(ctx: "_PostureCtx") -> Tuple[ControlState, Optional[str], str]:
    """The "Recorded approval" POLICY item (introduced at Tier 2).

    A DIFFERENT QUESTION FROM THE APPROVER DIMENSION, and the pair is worth keeping apart:
    this asks whether an approval was RECORDED AT ALL - a name and a date somebody can be
    held to - while the approver dimension asks whether that person was senior enough. A use
    case can satisfy this and fail that.
    """
    record = ctx.tier_record
    if record is None:
        return (
            ControlState.NOT_OBSERVABLE,
            None,
            "No tier record exists, so whether an approval was recorded cannot be read. "
            "This is not 'no approval was recorded' - nothing was read.",
        )
    approver = (getattr(record, "approver", None) or "").strip()
    recorded_at = getattr(record, "recorded_at", None)
    signal = "the tier record's approver and recorded_at fields"
    if approver and recorded_at is not None:
        return (
            ControlState.IN_PLACE,
            signal,
            f"Approval recorded: {approver!r} on {getattr(recorded_at, 'date', lambda: recorded_at)()}.",
        )
    if approver:
        return (
            ControlState.NOT_IN_PLACE,
            signal,
            f"{approver!r} is named but the record carries no date, so the approval cannot "
            "be placed in time. An approval without a date is not an audit record.",
        )
    return (
        ControlState.NOT_IN_PLACE,
        signal,
        "A tier record exists and names no approver, so no approval has been recorded.",
    )


#: item text -> observer. Everything NOT in here is reported NOT_OBSERVABLE with its reason
#: from `_NOT_OBSERVABLE`, and the catalogue totality test proves every item is in exactly
#: one of the two.
_OBSERVERS: Dict[str, Callable[["_PostureCtx"], Tuple[ControlState, Optional[str], str]]] = {
    "__revalidation__": _observe_revalidation,
    "__approver__": _observe_approver,
    "Recorded approval": _observe_recorded_approval,
}


class _PostureCtx:
    """Everything an observer may read. Assembled once per use case."""

    def __init__(self, tier_record, required_approver, revalidation) -> None:
        self.tier_record = tier_record
        self.required_approver = required_approver
        self.revalidation = revalidation


class GovernUseCaseControlPostureService:
    """Observes the control set a use case's RECORDED tier requires."""

    def __init__(self, tiering_service=None) -> None:
        # Optional on the same terms as every other join in this module: with no tiering
        # service there is no tier, so there is no control set to check and the posture says
        # so rather than checking against Tier 1's by default.
        self.tiering = tiering_service

    def get_posture(self, use_case_id: str) -> ControlPosture:
        """One use case's control posture. `applies=False` whenever there is no tier."""
        if self.tiering is None:
            return ControlPosture(
                use_case_id=use_case_id,
                applies=False,
                reason=(
                    "No tiering service is wired in, so this use case's tier - and "
                    "therefore the control set it owes - could not be read. Reported as "
                    "not applicable rather than as a posture of zero."
                ),
            )
        try:
            tier_resp = self.tiering.get_tier(use_case_id)
        except Exception:  # noqa: BLE001 - any failure is the same unknown
            logger.warning("tier read failed for control posture", exc_info=True)
            return ControlPosture(
                use_case_id=use_case_id,
                applies=False,
                reason=(
                    "The tier store could not be read, so the control set this use case "
                    "owes is UNKNOWN. This is not 'no controls required'."
                ),
            )

        tier = getattr(tier_resp, "recorded_tier", None)
        if tier is None:
            return ControlPosture(
                use_case_id=use_case_id,
                tier=None,
                applies=False,
                reason=(
                    "No tier is recorded for this use case, so there is no control set to "
                    "check it against. Deliberately NOT checked against Tier 1's controls: "
                    "publishing the lightest control set for an unassessed use case would "
                    "hand it a posture it is not entitled to. Record a tier to get one."
                ),
            )

        controls = effective_controls(RiskTier(int(tier)))
        ctx = _PostureCtx(
            tier_record=getattr(tier_resp, "recorded", None),
            required_approver=controls.approver,
            revalidation=getattr(tier_resp, "revalidation", None),
        )

        cumulative = [
            self._observe(dim, item.item, ControlKind.CUMULATIVE, ctx, item.introduced_at_tier)
            for dim, items in (("policies", controls.policies), ("testing", controls.testing))
            for item in items
        ]
        # THE REPLACE BLOCK IS KEYED ON A SENTINEL, NOT ON THE ITEM TEXT, because the item
        # text for these three CHANGES WITH THE TIER ("Owner, annually" vs "Independent,
        # 6-monthly"). A text-keyed observer map would silently stop matching at Tier 4,
        # which is exactly the tier where it matters most.
        replace = [
            self._observe("approver", controls.approver, ControlKind.REPLACE, ctx, None,
                          observer_key="__approver__"),
            self._observe("oversight", controls.oversight, ControlKind.REPLACE, ctx, None,
                          observer_key="__oversight__"),
            self._observe("revalidation", controls.revalidation, ControlKind.REPLACE, ctx,
                          None, observer_key="__revalidation__"),
        ]

        return ControlPosture(
            use_case_id=use_case_id,
            tier=int(tier),
            tier_label=getattr(controls, "tier_label", None),
            tier_is_signed=bool(
                (getattr(ctx.tier_record, "approver", None) or "").strip()
            ),
            cumulative=build_block(ControlKind.CUMULATIVE, cumulative),
            replace=build_block(ControlKind.REPLACE, replace),
            applies=True,
            reason=(
                f"Checked against the {len(cumulative)} cumulative and {len(replace)} "
                f"single-slot controls that {controls.tier_label} requires. The two are "
                "counted separately and never summed - they share no denominator."
            ),
        )

    @staticmethod
    def _observe(
        dimension: str,
        item: str,
        kind: ControlKind,
        ctx: _PostureCtx,
        introduced_at_tier,
        *,
        observer_key: Optional[str] = None,
    ) -> ControlObservation:
        key = observer_key or item
        observer = _OBSERVERS.get(key)
        if observer is not None:
            state, signal, reason = observer(ctx)
        else:
            reason = not_observable_reason(key)
            if reason is None:
                # A control in the methodology that this catalogue does not cover. Reported
                # as unobservable with the omission NAMED, never dropped: a missing entry
                # must surface as a visible gap rather than shrink the obligation. The
                # totality test fails on this too, so it should never reach a reader.
                reason = (
                    f"{item!r} is required by this tier and this surface has no entry for "
                    "it - neither an observer nor a stated reason. Reported as "
                    "unobservable so the obligation is still counted; add it to the "
                    "catalogue."
                )
            state, signal = ControlState.NOT_OBSERVABLE, None
        return ControlObservation(
            dimension=dimension,
            kind=kind,
            item=item,
            introduced_at_tier=(
                int(introduced_at_tier) if introduced_at_tier is not None else None
            ),
            state=state,
            signal=signal,
            reason=reason,
        )


def catalogue_coverage() -> Tuple[List[str], List[str]]:
    """(every control item across all tiers, items the catalogue does not cover).

    Exported so a test can assert totality against `effective_controls` rather than against
    a list typed here - the hand-maintained-list hazard this repo keeps rediscovering.
    """
    items: List[str] = []
    for tier in ALL_TIERS:
        controls = effective_controls(tier)
        items.extend(i.item for i in controls.policies)
        items.extend(i.item for i in controls.testing)
    unique = sorted(set(items))
    covered = set(_OBSERVERS) | set(_NOT_OBSERVABLE)
    return unique, [i for i in unique if i not in covered]
