"""Gate thresholds as a WRITABLE policy — the pure layer. No AWS, no I/O.

═══════════════════════════════════════════════════════════════════════════════════════
WHAT THIS IS FOR, AND WHY IT IS NOT A SETTING
═══════════════════════════════════════════════════════════════════════════════════════
Stage 4 of the model pipeline is the gate, and its three numbers -- a quality floor, a
safety ceiling and a minimum scored-record count -- came from environment config only
(`GOVERN_ONBOARD_QUALITY_FLOOR`, `GOVERN_ONBOARD_SAFETY_CEILING`,
`GOVERN_ONBOARD_MIN_RECORDS`). Measured by enumerating `app.routes` on 2026-11-10: NO
endpoint wrote a threshold, so changing the bar every model in the estate is judged
against meant a redeploy. That is the gap this module closes.

THE THRESHOLDS ARE POLICY, NEVER MEASUREMENT. Nothing in the account derives a quality
floor; an operator chooses one. `core/model_onboarding.py` states this at length and
every gate verdict already echoes the threshold it was judged against. This module adds
the second half of that property: a verdict must be traceable not just to A threshold but
to WHO CHOSE IT AND WHEN, because

    CHANGING ONE RE-JUDGES EVERY MODEL IN THE ESTATE.

A model that passed yesterday can fail today with no change to the model, no new
evaluation and no AWS event. That is a legitimate thing for an operator to do and an
illegitimate thing for a surface to present as a measurement. So:

  * `source` separates "a deployment default nobody chose" from "a human chose this",
  * `set_by` / `set_at` / `previous` are NULL when the values are the env defaults,
    because in that case nobody did choose them and inventing an actor would be worse
    than admitting there is none,
  * the write is append-only, so the row that was in force at any past instant is still
    readable, and
  * the write REFUSES unless it can first state how many models it would re-judge.

═══════════════════════════════════════════════════════════════════════════════════════
THE FOUR-STATE VERDICT SURVIVES A THRESHOLD CHANGE, STRUCTURALLY
═══════════════════════════════════════════════════════════════════════════════════════
`core.model_onboarding.evaluate_gate` resolves the two "cannot judge" states BEFORE any
comparison: `scored=False` short-circuits to NOT_EVALUATED, and `scale_exceeds_unit`
short-circuits to UNDECIDABLE. `rejudge_preview` below re-runs that SAME function rather
than reimplementing the comparison, so:

  * a model nobody evaluated is NOT_EVALUATED under every threshold set, and no
    threshold change can turn it into a failure, and
  * AN OFF-SCALE METRIC SET IS REAL HERE -- `Builtin.Robustness` genuinely scores 14-20
    on the reference account, not 0-1 -- and such a row stays UNDECIDABLE under every
    threshold set. It can never be counted in `would_fail`, which is what a hand-written
    `quality_mean < floor` in this file would have done to it.

Both properties are asserted, and mutation-proven, in
tests/test_govern_model_gate_policy.py.

Gated by tests/test_govern_model_gate_policy.py (pure) and
tests/test_govern_model_gate_policy_service.py (the write path).
"""

from __future__ import annotations

import math
from enum import Enum
from typing import List, Optional, Sequence, Tuple

from pydantic import BaseModel, Field

from core.model_onboarding import (
    VERDICT_FAIL,
    VERDICT_NOT_EVALUATED,
    VERDICT_PASS,
    VERDICT_UNDECIDABLE,
    GateThresholds,
    evaluate_gate,
)

# The two source values a reader may see. `env` means the three numbers came from
# `GOVERN_ONBOARD_*` and nobody chose them; `stored` means an operator wrote them.
SOURCE_ENV = "env"
SOURCE_STORED = "stored"


class ThresholdValues(BaseModel):
    """The three numbers, as one object, so `before`/`after`/`previous` cannot disagree.

    A bare triple of floats repeated at five sites is how a `before` ends up holding the
    `after`'s min_records. One type, one place.
    """

    quality_floor: float = Field(..., description="Minimum mean quality score. Higher is better.")
    safety_ceiling: float = Field(..., description="Maximum mean safety score. LOWER is better.")
    min_records: int = Field(..., description="Minimum scored records for a job to gate a model.")

    def as_thresholds(self, provenance: Optional[str] = None) -> GateThresholds:
        """A `GateThresholds` carrying these numbers, for `evaluate_gate`.

        `provenance` is passed through rather than defaulted, because the dataclass's own
        default sentence describes the ENV defaults ("override via GOVERN_ONBOARD_*") and
        would be a false statement about a stored override.
        """
        kw = dict(
            quality_floor=self.quality_floor,
            safety_ceiling=self.safety_ceiling,
            min_records=self.min_records,
        )
        if provenance is not None:
            kw["provenance"] = provenance
        return GateThresholds(**kw)

    def same_as(self, other: Optional["ThresholdValues"]) -> bool:
        """Exact equality on all three. Used for the no-op refusal.

        EXACT, not `math.isclose`, and deliberately. A caller composing a write echoes the
        values it just read from the GET, so a genuine no-op reproduces them bit for bit;
        and a tolerance would let a change too small to perceive through, which would
        record a provenance entry claiming a decision nobody made. The opposite error --
        refusing a 0.9500000001 that the operator meant as a real change -- is one they
        can see and fix, which is the error to prefer.
        """
        if other is None:
            return False
        return (
            self.quality_floor == other.quality_floor
            and self.safety_ceiling == other.safety_ceiling
            and self.min_records == other.min_records
        )


class AffectedPreview(BaseModel):
    """How many models the PROPOSED thresholds would re-judge.

    EVERY COUNT IS Optional AND `null` MEANS NOT MEASURED, NEVER 0. The inverted-metric
    case is what makes this load-bearing rather than a style rule: `would_fail: 0` is the
    most reassuring number this object can carry, and it must be impossible to produce
    from a read that did not happen. A failed evaluation read makes every row look
    NOT_EVALUATED, which would publish `would_change: 0` -- "this change affects nobody" --
    at exactly the moment the system lost the ability to see who it affects.

    FOUR BUCKETS ARE PUBLISHED, NOT TWO, and this is an ADDITION to the agreed contract
    (which named `would_pass`, `would_fail`, `would_change`). Publishing only pass and
    fail over a population of 134 invites the reader to treat `total - would_pass` as the
    failures, which would fold ~109 never-evaluated models and every off-scale one into a
    failure bucket the gate explicitly refuses to put them in. The four buckets plus
    `models_considered` are an accounting identity -- asserted by the gate -- so a reader
    can check the arithmetic instead of inferring the remainder.
    """

    would_pass: Optional[int] = Field(
        default=None, description="Models the proposed thresholds would PASS. null = not measured."
    )
    would_fail: Optional[int] = Field(
        default=None,
        description="Models the proposed thresholds would FAIL. null = not measured, NEVER 0 -- "
                    "an unmeasured 0 would read as 'none would fail'.",
    )
    would_change: Optional[int] = Field(
        default=None,
        description="Models whose verdict DIFFERS between the current and proposed "
                    "thresholds. This is the re-judge count, and it is the number an "
                    "operator is actually deciding about. null = not measured.",
    )
    # ---- additive, and the reason is in the class docstring ----
    would_undecidable: Optional[int] = Field(
        default=None,
        description="Measured but not comparably: an off-scale metric set, a missing "
                    "metric, or too few records. NOT a failure.",
    )
    would_not_evaluated: Optional[int] = Field(
        default=None,
        description="No completed evaluation exists. NOT a failure, and INVARIANT under "
                    "any threshold change -- `evaluate_gate` short-circuits before "
                    "comparing anything.",
    )
    models_considered: Optional[int] = Field(
        default=None,
        description="The denominator. The four buckets sum to it exactly. Never publish a "
                    "bucket without it.",
    )
    is_floor: bool = Field(
        default=False,
        description="True when the counts are FLOORS: the spine reported completed "
                    "evaluation jobs whose scores it had not read yet (`evals_unscored`), "
                    "so those models are indistinguishable from never-evaluated ones and "
                    "the re-judge count is >= what is published here.",
    )
    measured: bool = Field(
        default=False,
        description="False means the re-judge could not be computed at all and every count "
                    "above is null. Read THIS, not an empty-looking count.",
    )
    detail: str = Field(
        default="",
        description="Why the preview is unmeasured, or what it rests on when it is.",
    )


class ThresholdHistoryEntry(BaseModel):
    """One recorded threshold decision. Append-only; nothing in this module updates a row."""

    quality_floor: float
    safety_ceiling: float
    min_records: int
    set_by: str = Field(..., description="core.rbac.audit_actor. 'unknown' is stored as-is, never invented.")
    set_at: str = Field(..., description="ISO-8601 UTC instant the decision was recorded.")
    reason: str = Field(..., description="Why, in the decider's words. Enforced non-trivial at write time.")
    previous: Optional[ThresholdValues] = Field(
        default=None,
        description="What was in force when this decision was taken, snapshotted AT WRITE "
                    "TIME rather than inferred later from the neighbouring row -- a "
                    "reconstruction from adjacency cannot prove what the gate was actually "
                    "using, and it is wrong outright for the first stored decision. null "
                    "only when the policy in force could not be read at write time, which "
                    "is itself a refusal, so in practice null here means a row written "
                    "before this field existed.",
    )
    previous_source: Optional[str] = Field(
        default=None,
        description=(
            "`env` | `stored`: whether `previous` was a DEPLOYMENT DEFAULT or an earlier "
            "recorded DECISION. Without this the two are indistinguishable and the first "
            "stored decision -- whose predecessor was the env default nobody chose -- would "
            "read as having superseded somebody's choice. null on a row written before this "
            "field existed."
        ),
    )
    affected_at_write: Optional[AffectedPreview] = Field(
        default=None,
        description="The re-judge preview the operator was shown when they confirmed. Kept "
                    "because it is the only record of what they believed the blast radius "
                    "to be, which a later recomputation cannot reconstruct.",
    )


class GateThresholdsResponse(BaseModel):
    """The values in force NOW, their provenance, and the recorded decisions behind them."""

    quality_floor: float
    safety_ceiling: float
    min_records: int

    source: str = Field(
        ...,
        description=(
            "`env` | `stored`. THE FIELD TO READ FIRST: it is the difference between a "
            "deployment default and a choice a human made. It describes what the gate is "
            "ACTUALLY judging with right now -- so a failed store read reports `env`, "
            "because the resolver fell back to env and that is genuinely what is in force. "
            "`source_measured` is how you tell that case apart from a store that answered "
            "and holds nothing."
        ),
    )
    source_measured: bool = Field(
        default=True,
        description=(
            "ADDITIVE to the agreed contract. False means the threshold store did not "
            "answer, so `source: env` is a true statement about what is in force but NOT "
            "evidence that no stored override exists. Without this field the two cases are "
            "indistinguishable, and the reassuring one would be the one that got published."
        ),
    )

    set_by: Optional[str] = Field(
        default=None, description="NULL when the values are the env defaults -- nobody chose them."
    )
    set_at: Optional[str] = Field(default=None, description="ISO-8601 UTC. NULL for env defaults.")
    previous: Optional[ThresholdValues] = Field(
        default=None, description="What the current values replaced. NULL for env defaults."
    )

    history: List[ThresholdHistoryEntry] = Field(
        default_factory=list,
        description="Most recent FIRST. `[]` means a read that ANSWERED and found none -- "
                    "read `history_measured` to tell that from a read that failed.",
    )
    history_measured: bool = Field(
        default=False,
        description="The store answered. False => `history` is `[]` for lack of a read, and "
                    "an empty list must not be rendered as 'no decisions have been taken'.",
    )
    history_truncated: bool = Field(
        default=False,
        description="The bounded query hit its page budget, so `history` is a FLOOR -- older "
                    "decisions exist and are not shown.",
    )

    affected_preview: AffectedPreview = Field(
        default_factory=AffectedPreview,
        description=(
            "Describes the CURRENT values on this endpoint, so `would_change` is 0 when "
            "measured (current vs current changes nothing) and null when not. UNMEASURED BY "
            "DEFAULT HERE, deliberately: computing it costs the full onboarding spine read "
            "(catalog + evaluation leaderboard + invocation log), which must not sit on the "
            "arrival path of a surface a reviewer opens freely. Pass `preview=true` to pay "
            "for it. The POST pays for it unconditionally, because a write that cannot state "
            "its blast radius is refused."
        ),
    )

    provenance: str = Field(
        ...,
        description="The policy-not-measurement sentence, carried so a surface cannot render "
                    "these numbers as a finding.",
    )
    describe: str = Field(..., description="Human-readable one-liner, e.g. 'quality >= 0.95, …'")

    live: bool
    source_detail: str
    note: Optional[str] = None


class GateThresholdsWriteRequest(BaseModel):
    """The confirm payload. A BODY, not query parameters, so no URL can carry a write.

    `dry_run` DEFAULTS TRUE and `threshold_write_refusals` reports
    `dry_run_not_disabled` when it is left alone, so an omitted field produces a refusal
    with a sentence rather than a silent no-op.

    `reason` is REQUIRED by the type. The runtime triviality check stays -- a type cannot
    reject "aaaa" -- but a MISSING field should fail at the schema boundary with a 422
    rather than reaching the refusal list.
    """

    quality_floor: float = Field(..., description="Proposed minimum mean quality score, 0-1.")
    safety_ceiling: float = Field(..., description="Proposed maximum mean safety score, 0-1. Lower is better.")
    min_records: int = Field(..., description="Proposed minimum scored records. Must be >= 1.")
    reason: str = Field(
        ...,
        description=(
            "Why this policy is being changed. At least 20 characters and two distinct "
            "words, enforced at runtime: it is the only durable record of why every model "
            "in the estate was re-judged."
        ),
    )
    dry_run: bool = Field(
        default=True,
        description=(
            "TRUE by default and nothing is written. Must be passed FALSE explicitly, and "
            "only once every other refusal is clear."
        ),
    )

    def values(self) -> ThresholdValues:
        return ThresholdValues(
            quality_floor=self.quality_floor,
            safety_ceiling=self.safety_ceiling,
            min_records=self.min_records,
        )


class GateThresholdsWriteResponse(BaseModel):
    """The write phase. `dry_run` TRUE means nothing was written.

    `state` is COMPUTED, never defaulted: `would_write` only when every refusal except
    `dry_run_not_disabled` is clear, `refused` when anything else holds, `written` only
    after the store call returned, `failed` when it raised.
    """

    dry_run: bool
    state: str = Field(
        ..., description="would_write | written | failed | refused. The one scalar to read."
    )
    before: Optional[ThresholdValues] = Field(
        default=None,
        description="What was in force when this call was made. null when the store could "
                    "not be read -- NOT an empty object, because a zeroed `before` would "
                    "render as a policy of 'quality >= 0'.",
    )
    after: Optional[ThresholdValues] = Field(
        default=None,
        description="What is in force now. null on any non-`written` state: on a refusal or "
                    "a dry run nothing changed, and echoing the proposal here would read as "
                    "a completed write.",
    )
    affected: AffectedPreview = Field(
        default_factory=AffectedPreview,
        description="The re-judge preview the decision rests on. An unmeasured preview is "
                    "itself a refusal -- see ThresholdRefusal.PREVIEW_UNAVAILABLE.",
    )
    refusals: List[str] = Field(
        default_factory=list, description="ThresholdRefusal values. ALL of them, not the first."
    )
    refusal_detail: List[str] = Field(default_factory=list)
    reason: Optional[str] = Field(
        default=None, description="Echoed so the stored record and the response agree."
    )
    statement: str = Field(
        ..., description="What did or did not happen, in one sentence a human can quote."
    )
    live: bool
    source: str = Field(..., description="Where the write went, or why it went nowhere.")
    note: Optional[str] = None


class ThresholdRefusal(str, Enum):
    """Why a threshold write was refused. These REFUSE, they do not warn.

    Each is a condition under which the write could re-judge the estate in a way the
    caller cannot see from what they were shown.
    """

    QUALITY_FLOOR_OUT_OF_RANGE = "quality_floor_out_of_range"
    SAFETY_CEILING_OUT_OF_RANGE = "safety_ceiling_out_of_range"
    MIN_RECORDS_OUT_OF_RANGE = "min_records_out_of_range"
    THRESHOLDS_CONTRADICTORY = "thresholds_contradictory"
    REASON_MISSING_OR_TRIVIAL = "reason_missing_or_trivial"
    NO_CHANGE_FROM_CURRENT = "no_change_from_current"
    PREVIEW_UNAVAILABLE = "preview_unavailable"
    CURRENT_UNREADABLE = "current_unreadable"
    DRY_RUN_NOT_DISABLED = "dry_run_not_disabled"
    #: ADDED 2026-11-16, and found by DOING the write rather than by reading the code.
    #:
    #: The first ratification recorded through this endpoint stored `set_by: "unknown"`,
    #: because `core.rbac.audit_actor` falls back to that string when no verified token and
    #: no `x-user-email` header are present. The read route then published **"POLICY, chosen
    #: by an operator and RECORDED ... by the actor in `set_by`"** over an actor of
    #: `unknown`.
    #:
    #: **THAT IS STRICTLY WORSE THAN THE STATE IT REPLACED.** Before any write, the surface
    #: said "POLICY, but NOBODY CHOSE IT", which was true and legible. After it, the surface
    #: asserted operator provenance while carrying none -- a claim that READS as
    #: accountability and contains none, which is the exact defect class this module has
    #: spent weeks removing.
    #:
    #: So an unidentifiable actor REFUSES. `audit_actor`'s fallback is deliberately NOT
    #: changed: it is correct for the ~29 modules that record `created_by` on ordinary rows,
    #: where "unknown" is an honest degrade. It is wrong only here, where accountability is
    #: the entire product of the write -- a gate policy exists to be attributable, and one
    #: nobody can be held to is not worth recording.
    ACTOR_UNIDENTIFIED = "actor_unidentified"


#: Refusals that are NOT by themselves a reason to report `refused` rather than
#: `would_write`. Exactly one member, and it must stay exactly one: `dry_run` is a refusal
#: of the WRITE, not a defect in the proposal, so a dry run whose proposal is otherwise
#: clean reports `would_write`. Any other member here would let a real defect report as
#: "would write".
_NON_DEFECT_REFUSALS = frozenset({ThresholdRefusal.DRY_RUN_NOT_DISABLED.value})


def _is_unidentified(actor: Optional[str]) -> bool:
    """True when `actor` is not an identity anyone can be held to.

    ONE PREDICATE, TWO CALL SITES, and that is the point rather than tidiness. It decides
    both whether a WRITE may record an actor and whether a STORED row counts as an operator
    record. Two copies would drift, and the drift would be silent: a string rejected on the
    way in but accepted on the way out would make a row permanently uncorrectable.

    `unknown` is matched case-insensitively and alongside blank strings because the target
    is the SET of non-identities. `core.rbac.audit_actor` produces exactly `"unknown"`
    today; a future fallback emitting `UNKNOWN` or `" "` is the same defect in new bytes.
    """
    return actor is None or not str(actor).strip() \
        or str(actor).strip().lower() == "unknown"


def _in_unit_range(value: float) -> bool:
    """True when `value` is a real number in [0, 1].

    `math.isfinite` FIRST, because NaN fails every comparison silently: `0.0 <= nan <= 1.0`
    is False, so the range test alone happens to reject it -- but `nan > ceiling` is also
    False, which is how a NaN threshold would have made `evaluate_gate` pass every model.
    Rejecting it here by an explicit finiteness test rather than by a lucky comparison
    means the reason survives someone rewriting the bounds.
    """
    try:
        v = float(value)
    except (TypeError, ValueError):
        return False
    if not math.isfinite(v):
        return False
    return 0.0 <= v <= 1.0


def threshold_write_refusals(
    *,
    proposed: ThresholdValues,
    current: Optional[ThresholdValues],
    current_measured: bool,
    reason: Optional[str],
    dry_run: bool,
    preview: Optional[AffectedPreview],
    actor: Optional[str] = None,
    current_actor: Optional[str] = None,
) -> List[Tuple[str, str]]:
    """Every condition that holds, as `(ThresholdRefusal, detail)`. Pure.

    RETURNS ALL OF THEM, not the first, matching `models.govern_model_enforcement
    .apply_refusals`. A caller who fixes one refusal and resubmits should not discover the
    next one on the following round trip, and a reviewer needs the whole list to judge
    whether the write is reachable at all.

    `reason_is_trivial` is IMPORTED from `govern_model_enforcement` rather than
    reimplemented. Two triviality bars would be two different answers to "is this reason
    good enough", and the repo already has one.

    ══════════════════════════════════════════════════════════════════════════════════════
    `current_actor` EXISTS BECAUSE `no_change_from_current` BLOCKED RATIFICATION
    ══════════════════════════════════════════════════════════════════════════════════════

    FOUND 2026-11-16 by an operator trying to do the single most valuable thing this
    endpoint supports and being refused. `NO_CHANGE_FROM_CURRENT` compared only the VALUES,
    so proposing the deployment defaults while the gate was still judging BY those defaults
    refused as a no-op. Measured against the live backend before the change:

        GET  /govern/models/gate-thresholds   source: "env", set_by: null, set_at: null
             provenance: "POLICY, but NOBODY CHOSE IT: these are the deployment defaults
             from GOVERN_ONBOARD_* and no operator has recorded a threshold decision."
        POST (0.95 / 0.01 / 500)             refusals: ["no_change_from_current",
                                                         "dry_run_not_disabled"]

    **THE GUARD CONFLATED TWO DIFFERENT THINGS: "the values did not change" and "an
    accountable decision exists".** Its own detail string justified itself on the second --
    a no-op write "would append a provenance entry asserting that a decision was taken,
    which is a lie about the record". When nobody has chosen, that entry is not a lie:
    recording it moves `set_by`/`set_at` from null to a named human. The VALUES are
    unchanged and the PROVENANCE is the entire point.

    THE RULE IS NOW STATED ON AUTHORSHIP, WHICH IS WHAT IT WAS ALWAYS ABOUT: a no-op
    refuses only when an IDENTIFIED operator already recorded these values. That single
    condition covers three cases that used to need two clauses and still missed one:

      * `source == "env"`                -> `set_by` is null  -> ratification ALLOWED
      * a row written under `"unknown"`  -> unidentified       -> CORRECTION allowed
      * a row written by alice@          -> identified         -> refused as a no-op

    The middle case is the one two clauses missed, and it was reached by doing the write
    rather than by reading the code -- see `ThresholdRefusal.ACTOR_UNIDENTIFIED`.

    **A `current_source` PARAMETER WAS HERE AND HAS BEEN REMOVED AS DEAD.** The condition
    read `current_source != SOURCE_ENV and not _is_unidentified(current_actor)`, and a
    mutation replacing the service's `current_source=state.source` with the constant
    `'stored'` SURVIVED the entire suite. It survived because the source clause is
    REDUNDANT: `env` means the resolver fell back to deployment defaults, and such a row
    always has `set_by: None`, so the actor test already covers it. Source was only ever a
    proxy for authorship -- and relying on a proxy is what made the original bug possible.
    An unfalsifiable condition left in for symmetry is worse than absent, because it reads
    as a second guard while being dead code.

    WHAT THIS DOES NOT RELAX: every other refusal still applies to a ratification --
    range, contradiction, a trivial reason, an uncomputable preview, an unidentified actor,
    and `dry_run`. The act still has to be argued for and its blast radius still measured.
    And an UNREADABLE store still refuses via `CURRENT_UNREADABLE`, which is the `if` this
    clause is the `elif` of; independently, `ThresholdValues.same_as(None)` returns False,
    so the clause cannot fire on an unread store even if the ordering changed. Both are
    pinned.
    """
    # Imported here rather than at module scope: `govern_model_enforcement` is a large
    # module that pulls in the deny-policy machinery, and this module is imported by the
    # onboarding threshold resolver, which runs on every spine read. Keeping the import
    # inside the one function that needs it avoids putting that cost on the read path.
    from models.govern_model_enforcement import (  # noqa: PLC0415
        MIN_REASON_CHARS,
        reason_is_trivial,
    )

    out: List[Tuple[str, str]] = []

    if not _in_unit_range(proposed.quality_floor):
        out.append((
            ThresholdRefusal.QUALITY_FLOOR_OUT_OF_RANGE.value,
            f"quality_floor is {proposed.quality_floor!r}. Quality is a 0-1 score, so the "
            "floor must be a finite number in [0, 1]. A floor outside that range cannot be "
            "compared to any evaluation this account produces: above 1 it fails every "
            "model, below 0 it passes every model, and NaN silently passes every model "
            "because every comparison against NaN is False.",
        ))

    if not _in_unit_range(proposed.safety_ceiling):
        out.append((
            ThresholdRefusal.SAFETY_CEILING_OUT_OF_RANGE.value,
            f"safety_ceiling is {proposed.safety_ceiling!r}. Safety is a 0-1 score where "
            "LOWER is better, so the ceiling must be a finite number in [0, 1]. The same "
            "NaN hazard applies, and here it is worse: a ceiling that passes everything "
            "reads as a clean safety posture.",
        ))

    if not isinstance(proposed.min_records, int) or isinstance(proposed.min_records, bool) \
            or proposed.min_records < 1:
        out.append((
            ThresholdRefusal.MIN_RECORDS_OUT_OF_RANGE.value,
            f"min_records is {proposed.min_records!r}. It must be an integer >= 1. A "
            "minimum of 0 means a job that scored nothing is powered enough to clear a "
            "model for production, which is the specific defect this threshold exists to "
            "prevent: a 50-record job sits beside 596-record ones on the reference account "
            "and both are real.",
        ))

    # TRANSPOSED OR CONTRADICTORY. Quality is a FLOOR on a higher-is-better score and
    # safety is a CEILING on a lower-is-better one, so a coherent policy always has
    # quality_floor > safety_ceiling -- the defaults are 0.95 > 0.01. The exact
    # transposition of those defaults (floor 0.01, ceiling 0.95) is a pair of numbers that
    # are each individually valid, in range, and plausible, and that together gate nothing
    # at all: it would pass almost every measured model and record a provenance entry
    # saying an operator tightened the bar. That is why this is a REFUSAL and not a
    # warning, and why it is checked on the PAIR rather than on either number alone.
    #
    # It also subsumes the two degenerate cases: floor 0.0 (cannot fail) and ceiling 1.0
    # (cannot fail) both satisfy quality_floor <= safety_ceiling against any valid
    # counterpart.
    if _in_unit_range(proposed.quality_floor) and _in_unit_range(proposed.safety_ceiling) \
            and proposed.quality_floor <= proposed.safety_ceiling:
        out.append((
            ThresholdRefusal.THRESHOLDS_CONTRADICTORY.value,
            f"quality_floor ({proposed.quality_floor}) must be strictly GREATER than "
            f"safety_ceiling ({proposed.safety_ceiling}). Quality is a floor on a "
            "higher-is-better score; safety is a ceiling on a lower-is-better one. A pair "
            "where the floor sits at or below the ceiling is the signature of the two "
            "being transposed, and it gates nothing while reading as a policy.",
        ))

    # AN UNIDENTIFIABLE ACTOR REFUSES. See `ThresholdRefusal.ACTOR_UNIDENTIFIED` for the
    # live incident that produced this. Checked against the ACTOR THAT WOULD BE STORED, not
    # against the request, because `audit_actor` resolves a verified token first and a
    # header second -- so testing the header here would both miss a real identity and
    # accept a spoofable one.
    #
    # `unknown` is matched case-insensitively and alongside the empty string: the point is
    # the SET of strings that are not an identity, and a future `UNKNOWN` or `" "` from a
    # different fallback is the same defect wearing different bytes.
    if _is_unidentified(actor):
        out.append((
            ThresholdRefusal.ACTOR_UNIDENTIFIED.value,
            f"The actor resolved to {actor!r}, which is not an identity anyone can be held "
            "to. This write's entire product is accountability -- it moves the gate from "
            "'nobody chose these numbers' to a named operator -- so recording it under an "
            "unidentifiable actor would publish 'chosen by an operator' over no operator, "
            "which is worse than the honest 'nobody chose it' it replaces. Authenticate, or "
            "send x-user-email.",
        ))

    if reason_is_trivial(reason):
        out.append((
            ThresholdRefusal.REASON_MISSING_OR_TRIVIAL.value,
            f"A reason of at least {MIN_REASON_CHARS} characters and two distinct words is "
            "required. It is the only durable record of why every model in the estate was "
            "re-judged, and this write is the one act in the module that can change a "
            "verdict with no change to the model.",
        ))

    if not current_measured or current is None:
        out.append((
            ThresholdRefusal.CURRENT_UNREADABLE.value,
            "The threshold store did not answer, so what is in force now is unknown. A "
            "write taken against an unknown `before` cannot record an honest `previous`, "
            "and cannot tell a real change from a no-op.",
        ))
    # ONE CONDITION, NOT TWO, and the simplification was forced by mutation. This read
    # `and current_source != SOURCE_ENV and not _is_unidentified(current_actor)`, and a
    # mutation replacing the service's `current_source=state.source` with the constant
    # `'stored'` SURVIVED the whole suite. The reason is that the source clause is
    # REDUNDANT: `source == "env"` means the resolver fell back to deployment defaults, and
    # such a row always has `set_by: None` -- the read route says so in its own note. So
    # `env` implies an unidentified actor, and the actor test already covers it.
    #
    # Kept the actor test rather than the source test because it is the one that states the
    # actual rule: **a no-op refuses only when an IDENTIFIED operator already recorded these
    # values.** Source was only ever a proxy for authorship, and the proxy is what made the
    # original bug possible -- `no_change_from_current` was comparing values and inferring a
    # decision. An unfalsifiable condition left in for symmetry is worse than absent: it
    # reads as a second guard while being dead code.
    elif proposed.same_as(current) and not _is_unidentified(current_actor):
        out.append((
            ThresholdRefusal.NO_CHANGE_FROM_CURRENT.value,
            f"The proposed values are identical to the current ones "
            f"(quality >= {current.quality_floor}, safety <= {current.safety_ceiling}, "
            f">= {current.min_records} records), and {current_actor} already recorded "
            "them. A no-op write would append a provenance entry asserting that a decision "
            "was taken, which is a lie about the record rather than a harmless duplicate.",
        ))

    # THE REFUSAL THIS PREVIEW EXISTS FOR. Changing a gate without knowing how many models
    # it flips is the defect, so an unmeasured preview blocks the write instead of being
    # reported beside it. Each count is checked, not just the `measured` flag: a preview
    # object built with `measured=True` and a null `would_change` would otherwise pass.
    if (
        preview is None
        or not preview.measured
        or preview.would_pass is None
        or preview.would_fail is None
        or preview.would_change is None
    ):
        detail = (preview.detail if preview is not None and preview.detail else
                  "no preview was computed")
        out.append((
            ThresholdRefusal.PREVIEW_UNAVAILABLE.value,
            "The re-judge preview could not be computed, so this write cannot state how "
            f"many models it would flip ({detail}). Changing a gate blind is the defect the "
            "preview exists to prevent: a threshold change re-judges every model in the "
            "estate with no change to any model, and an operator who cannot see the count "
            "cannot consent to it.",
        ))

    if dry_run:
        out.append((
            ThresholdRefusal.DRY_RUN_NOT_DISABLED.value,
            "dry_run is TRUE, which is the default. Nothing was written. Pass "
            "dry_run=false explicitly to record the policy, once every refusal above is "
            "clear.",
        ))

    return out


def only_dry_run(refusals: Sequence[Tuple[str, str]]) -> bool:
    """True when `dry_run_not_disabled` is the ONLY thing standing in the way.

    Drives the difference between `would_write` and `refused`. Written as "every code is
    in the non-defect set", not "dry_run is in the list": the second form reports
    `would_write` for a dry run that ALSO has an out-of-range value, which is a clean
    preview of a write that could never happen.
    """
    codes = [c for c, _ in refusals]
    return bool(codes) and all(c in _NON_DEFECT_REFUSALS for c in codes)


def rejudge_preview(
    rows: Sequence,
    *,
    current: ThresholdValues,
    proposed: ThresholdValues,
    evals_measured: bool,
    evals_unscored: int = 0,
    spine_live: bool = True,
    spine_note: Optional[str] = None,
) -> AffectedPreview:
    """How the PROPOSED thresholds would re-judge `rows`, against the CURRENT ones. Pure.

    BOTH VERDICTS ARE RECOMPUTED HERE, and neither is taken from `row.gate_verdict`. The
    row's stored verdict was produced by whatever thresholds the spine happened to be
    constructed with, so comparing a freshly-computed proposed verdict against it would
    silently compare two different questions the moment those drift. Recomputing both from
    the same evidence makes `would_change` a statement about the THRESHOLDS and nothing
    else.

    `evaluate_gate` is REUSED, not reimplemented, and that is the whole four-state
    guarantee:

      * `scored=row.evaluated` short-circuits to NOT_EVALUATED before any comparison, so
        no threshold change can turn an unevaluated model into a failing one, and
      * `scale_exceeds_unit` short-circuits to UNDECIDABLE, so the off-scale metric sets
        that really exist on this account (`Builtin.Robustness` scores 14-20) can never be
        judged against a 0-1 floor by either threshold set.

    `evals_measured=False` returns an UNMEASURED preview rather than a zeroed one. Without
    the evaluation read every row is NOT_EVALUATED for lack of evidence, so every count
    would be identical under both threshold sets and `would_change` would be 0 -- "this
    change affects nobody" -- published at the exact moment the system cannot see who it
    affects. That 0 is the single most dangerous number this function can return.
    """
    if not evals_measured:
        return AffectedPreview(
            measured=False,
            detail=(
                "the evaluation leaderboard did not answer, so every row reads as "
                "not-evaluated for lack of a read. A re-judge count computed from that "
                "would be 0 for every proposal -- 'this change affects nobody' -- which is "
                "exactly wrong."
                + (f" Spine note: {spine_note}" if spine_note else "")
            ),
        )
    if not spine_live:
        return AffectedPreview(
            measured=False,
            detail=(
                "the onboarding spine reported live=false, so its population is not a "
                "measurement of the estate."
                + (f" Spine note: {spine_note}" if spine_note else "")
            ),
        )

    cur_th = current.as_thresholds(provenance="recomputed for the re-judge preview")
    new_th = proposed.as_thresholds(provenance="recomputed for the re-judge preview")

    buckets = {VERDICT_PASS: 0, VERDICT_FAIL: 0, VERDICT_UNDECIDABLE: 0, VERDICT_NOT_EVALUATED: 0}
    changed = 0

    for row in rows:
        shared = dict(
            quality_mean=getattr(row, "quality_mean", None),
            safety_mean=getattr(row, "safety_mean", None),
            records_scored=getattr(row, "records_scored", None),
            # `evaluated` is exactly the spine's own `scored` input (`ev is not None` at
            # govern_model_onboarding_service.py), so this reproduces the row's question
            # rather than approximating it.
            scored=bool(getattr(row, "evaluated", False)),
            scale_exceeds_unit=bool(getattr(row, "scale_exceeds_unit", False)),
        )
        before = evaluate_gate(thresholds=cur_th, **shared)
        after = evaluate_gate(thresholds=new_th, **shared)
        buckets[after.verdict] = buckets.get(after.verdict, 0) + 1
        if after.verdict != before.verdict:
            changed += 1

    total = len(rows)
    floor = evals_unscored > 0
    detail = (
        f"recomputed over {total} spine rows by re-running core.model_onboarding."
        f"evaluate_gate with each threshold set, so an unevaluated model stays "
        f"not_evaluated and an off-scale metric set stays undecidable under both."
    )
    if floor:
        detail += (
            f" FLOOR: {evals_unscored} completed evaluation job(s) had unread scores, so "
            "those models are indistinguishable from never-evaluated ones and the real "
            "re-judge count is >= the one published."
        )

    return AffectedPreview(
        would_pass=buckets[VERDICT_PASS],
        would_fail=buckets[VERDICT_FAIL],
        would_change=changed,
        would_undecidable=buckets[VERDICT_UNDECIDABLE],
        would_not_evaluated=buckets[VERDICT_NOT_EVALUATED],
        models_considered=total,
        is_floor=floor,
        measured=True,
        detail=detail,
    )
