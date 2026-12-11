"""The ModelChangeRecord: what MOVED, who decided it, and the state it left behind.

WHAT WAS MISSING, MEASURED. `GET /govern/models/onboarding` answers "what exists now" --
its population is `set(catalog) | set(profile_only) | set(evidence) | set(usage)`, four
sets that each describe the present tense. `POST /govern/models/decommission` (built
2026-11-03) added OUR retirement decision, one row per model. Neither records a CHANGE,
and in particular neither records a SWAP: "on date X we moved use case Y from model A to
model B" has no home anywhere in this backend. That absence is why the surface which once
claimed to show model migrations was pure fabrication -- 8 invented change records, 3
invented freeze windows and a hardcoded 2.3-day lead time -- and had to be deleted
(see the docblock of `components/govern/operations/ChangeManagement.tsx`).

A calendar, a freeze window and a lead-time metric are all DERIVABLE from a real change
log. None of them is derivable without one. So the log comes first.

THREE THINGS ALREADY LOOK LIKE A CHANGE AND NONE OF THEM IS ONE. Keeping them apart is
most of the design here, because the whole value of a change log is that it says WHO
DECIDED:

    lifecycle == "LEGACY" + eol_date   AWS's decision. 8 models on this account. `eol_date`
                                       is `modelLifecycle.endOfLifeTime` and `legacy_at` is
                                       `modelLifecycle.legacyTime`; the eight measured gaps
                                       are {181,181,181,182,184,184,184,185} days -- "183"
                                       and "six months" are both wrong. Read LIVE.
    evaluated_but_delisted             an INFERENCE FROM ABSENCE: real evaluation history,
                                       no catalog row in any governed region. 4 models.
    decommissioned                     OUR retirement decision, one per model, append-only.
                                       The precedent this module follows.

An AWS-forced end-of-life and an elective migration are not the same event and must never
render identically. That is what `ModelChangeType` plus `CHANGE_TYPE_DECIDED_BY` exist to
guarantee, and `decided_by` is COMPUTED from the type so the two cannot disagree.

Gated by tests/test_model_change_record.py.
"""

from __future__ import annotations

from enum import Enum
from typing import Any, Dict, List, Optional

from pydantic import BaseModel, Field, computed_field, field_validator

#: Minimum length of a stripped reason, matching the retirement record's rule and chosen
#: for the same reason: a change with no readable reason is an audit row nobody can use
#: later, which is worse than no row because it occupies the space where the answer should
#: be. 12 characters admits "superseded by X" (15) and refuses "cost" (4).
REASON_MIN_CHARS = 12
REASON_MAX_CHARS = 2000


# ══════════════════════════════════════════════════════════════════════════════════════
# The closed enum. Its members are chosen by WHO DECIDED, not by what moved.
# ══════════════════════════════════════════════════════════════════════════════════════


class ModelChangeType(str, Enum):
    """What kind of change this was. CLOSED -- an unknown value is a 422, never a row.

    Deliberately NOT the open `str` that `models.govern_operations.ChangeRecord.change_type`
    still is. That field documents four legal values in a `Field(description=...)` and
    validates none of them, so `POST /operations/changes` accepts any string at all --
    measured 2026-11-04 by reading the model, and the live store happens to be clean
    (6 rows in the CHANGE partition of `fsi-control-plane-govern-operations` in us-east-2:
    config 1, deployment 2, infrastructure 1, policy 2). A change-type that is not a closed
    set cannot support "never render an AWS decision and ours identically", because nothing
    stops a seventh value appearing that no renderer has a branch for.
    """

    #: A recorded decision to ALLOW this model. Auto-written when an approval-queue row
    #: whose `resource_kind == "model"` is approved. Never manually recordable: a
    #: hand-written `approved` change would be a claim that an approval happened.
    APPROVED = "approved"

    #: A recorded decision to RETIRE this model. Auto-written by the decommission apply.
    #: Never manually recordable, for the same reason.
    DECOMMISSIONED = "decommissioned"

    #: An ELECTIVE move off this model onto `successor_model_id`. The event the deleted
    #: fabrication pretended to show. Ours, and optional -- which is exactly what makes it
    #: different from `AWS_END_OF_LIFE`.
    MIGRATED = "migrated"

    #: OUR acknowledgement that AWS moved this model's lifecycle. See
    #: `AWS_LIFECYCLE_IS_READ_LIVE_NOTE`: the record carries NO AWS dates, because
    #: `legacyTime` / `endOfLifeTime` are read live and a copy here would be a second
    #: source for a date AWS can move. What it records is that WE saw it and what our
    #: governance posture was at that moment.
    AWS_END_OF_LIFE = "aws_end_of_life"

    #: An inference profile or prompt router stopped pointing at this model and started
    #: pointing at another. Ours. Distinct from MIGRATED because the workload did not
    #: move -- the plumbing under it did, and the rollback is a different operation.
    ROUTING_CHANGED = "routing_changed"

    #: The onboarding gate thresholds that JUDGE this model moved
    #: (`GOVERN_ONBOARD_QUALITY_FLOOR` / `_SAFETY_CEILING` / `_MIN_RECORDS`). Ours, and the
    #: one change type where the model itself did not move at all -- the verdict about it
    #: did. Recorded because a gate verdict that changed with no evaluation and no
    #: deployment is otherwise indistinguishable from a measurement error.
    THRESHOLD_CHANGED = "threshold_changed"


class ChangeDecider(str, Enum):
    """WHO made the decision this record describes."""

    #: AWS decided and we recorded the consequence. Not ours to reverse.
    AWS = "aws"
    #: We decided. Reversible in principle, which is why `rollback_to` is meaningful.
    GOVERNANCE = "governance"


#: Which decider each change type belongs to. THE POINT OF THE ENUM, expressed as data so a
#: renderer can branch on one field instead of hard-coding a list of types.
#:
#: Exhaustive by gate: tests/test_model_change_record.py asserts
#: `set(CHANGE_TYPE_DECIDED_BY) == set(ModelChangeType)`, so adding a member without
#: classifying it fails rather than defaulting to "governance" -- which would attribute an
#: AWS decision to us, the one direction that matters.
CHANGE_TYPE_DECIDED_BY: Dict[ModelChangeType, ChangeDecider] = {
    ModelChangeType.APPROVED: ChangeDecider.GOVERNANCE,
    ModelChangeType.DECOMMISSIONED: ChangeDecider.GOVERNANCE,
    ModelChangeType.MIGRATED: ChangeDecider.GOVERNANCE,
    ModelChangeType.AWS_END_OF_LIFE: ChangeDecider.AWS,
    ModelChangeType.ROUTING_CHANGED: ChangeDecider.GOVERNANCE,
    ModelChangeType.THRESHOLD_CHANGED: ChangeDecider.GOVERNANCE,
}

#: Change types a human may record directly through `POST /govern/models/change`.
#:
#: `APPROVED` and `DECOMMISSIONED` are EXCLUDED, and that exclusion is a security property
#: rather than a convenience: both are auto-written from a decision that lives in the
#: approval store, so a hand-written one would be a record of a decision that was never
#: taken. The route answers 400 naming the endpoint that does produce them. The same shape
#: as `AuditEvent.control_action` being absent from `AuditEventCreate` so an OPERATOR
#: cannot forge an ADMIN-only containment record.
MANUALLY_RECORDABLE_CHANGE_TYPES = frozenset(
    {
        ModelChangeType.MIGRATED,
        ModelChangeType.AWS_END_OF_LIFE,
        ModelChangeType.ROUTING_CHANGED,
        ModelChangeType.THRESHOLD_CHANGED,
    }
)

#: Change types that are written only by an automatic hook. The complement of the above,
#: derived rather than restated so the two can never both be edited into disagreement.
AUTO_WRITTEN_CHANGE_TYPES = frozenset(set(ModelChangeType) - MANUALLY_RECORDABLE_CHANGE_TYPES)

#: Said once, quoted by the responses that need it. The rule it states is the one the
#: retirement record already follows and the reason this module stores verdicts about AWS
#: facts rather than the facts themselves.
AWS_LIFECYCLE_IS_READ_LIVE_NOTE = (
    "AWS lifecycle facts (modelLifecycle.status, legacyTime, endOfLifeTime) are NEVER "
    "copied onto a change record. They are read live and joined by model id, because a "
    "copy would be a second source for a date AWS can move and the stale copy would win "
    "on the one surface that matters."
)


# ══════════════════════════════════════════════════════════════════════════════════════
# Before / after state capture
# ══════════════════════════════════════════════════════════════════════════════════════


class SnapshotBasis(str, Enum):
    """How a snapshot came to exist. Stored, because it decides what the snapshot proves."""

    #: Read from the onboarding spine at capture time. A measurement.
    OBSERVED = "observed"
    #: Built from the OBSERVED snapshot plus the single field the decision moves, by the
    #: writer that made the decision. Not a measurement -- it is what the decision means,
    #: which is why it is labelled differently from a read.
    COMPOSED = "composed"


class ModelStateSnapshot(BaseModel):
    """The governance state of ONE model at ONE instant. What makes a change reversible.

    WHAT IS IN HERE IS OUR STATE, NOT AWS'S, and that boundary is the design:

      * `stage`, `gate_verdict`, `approved`, `evaluated`, `quality_mean`, `safety_mean`,
        `in_use`, `invocations` and the three thresholds are all either our decisions or
        measurements we took. None of them is re-derivable later: thresholds move, the
        invocation window moves, and a gate verdict is a function of both.
      * `lifecycle`, `eol_date`, `legacy_at` and `in_catalog` are DELIBERATELY ABSENT. All
        four are facts about AWS's catalog, read live on every spine load. See
        `AWS_LIFECYCLE_IS_READ_LIVE_NOTE`.

    `measured` IS INSIDE THE SNAPSHOT, NOT BESIDE IT, for the reason
    `DecommissionUsageSnapshot` gives: the whole object is meaningless without it, and on a
    change log `in_use: false` from a failed read reads as "nothing was disrupted" -- the
    most flattering possible reading of a change that may have cut off live traffic.
    """

    model_config = {"protected_namespaces": ()}

    basis: SnapshotBasis = Field(
        default=SnapshotBasis.OBSERVED,
        description="observed = read from the spine. composed = derived from the decision.",
    )
    captured_at: Optional[str] = Field(
        default=None, description="ISO-8601 UTC instant this snapshot was taken."
    )
    measured: bool = Field(
        False,
        description=(
            "Did the read behind this snapshot answer at all? False means every field "
            "below is null and the snapshot records only that a capture was ATTEMPTED."
        ),
    )

    # ---- our ladder position ----
    stage: Optional[str] = Field(
        default=None, description="Onboarding stage: the furthest rung with EVIDENCE."
    )
    gate_verdict: Optional[str] = Field(
        default=None, description="pass | fail | undecidable | not_evaluated. Null = unread."
    )

    # ---- our decisions ----
    approved: Optional[bool] = Field(
        default=None, description="null = the approval read did not answer. NOT False."
    )
    decommissioned: Optional[bool] = Field(
        default=None, description="null = the decision store did not answer. NOT False."
    )

    # ---- our evidence ----
    evaluated: Optional[bool] = None
    eval_job_count: Optional[int] = None
    best_job_name: Optional[str] = Field(
        default=None, description="The job whose scores the gate verdict rested on."
    )
    quality_mean: Optional[float] = Field(
        default=None, description="null = not measured, NEVER zero."
    )
    safety_mean: Optional[float] = Field(
        default=None,
        description=(
            "null = not measured, NEVER zero. Zero is the BEST safety value, so a "
            "fabricated zero would read as flawless."
        ),
    )

    # ---- our measurement of use ----
    in_use: Optional[bool] = Field(
        default=None, description="null = the invocation read did not answer. NOT False."
    )
    invocations: Optional[int] = Field(
        default=None, description="Invocations in the window. null = not measured, NEVER 0."
    )
    invocation_window_hours: Optional[int] = Field(
        default=None, description="The window the count was taken over. Its denominator."
    )

    # ---- the thresholds in force, which are OUR config and which move ----
    quality_floor: Optional[float] = None
    safety_ceiling: Optional[float] = None
    min_records: Optional[int] = None


# ══════════════════════════════════════════════════════════════════════════════════════
# Successor verification -- the sharpest requirement in this module
# ══════════════════════════════════════════════════════════════════════════════════════


class SuccessorCheck(str, Enum):
    """One leg of the successor verification. THREE states, never two.

    `UNKNOWN` and `FAIL` are different findings and the difference is the whole point: a
    successor whose approval read failed has not been shown to be unapproved, and
    collapsing the two would either block a legitimate migration or wave through an
    unverified one.
    """

    PASS = "pass"
    FAIL = "fail"
    UNKNOWN = "unknown"


class SuccessorVerdict(str, Enum):
    """The combined verdict. FOUR states, because "none named" is not "unverified"."""

    #: All three legs PASS: ACTIVE, evaluated, approved, at `verified_at`.
    VERIFIED = "verified"
    #: At least one leg FAILED. Dominates UNKNOWN -- a successor AWS has marked LEGACY is
    #: unfit whether or not its approval read answered.
    FAILED = "failed"
    #: No leg failed and at least one could not be measured. Not a pass.
    UNKNOWN = "unknown"
    #: No successor was named. Legitimate for most change types.
    NO_SUCCESSOR = "no_successor"


class SuccessorVerification(BaseModel):
    """Was the named successor fit to receive the workload, AT THE MOMENT OF RECORDING?

    THE DEFECT THIS PREVENTS ALREADY SHIPPED ONCE. The deleted change-management surface
    recommended `sonnet-4-5` as the migration target for `sonnet-4-0` AFTER AWS had marked
    sonnet-4-5 LEGACY. Measured by me 2026-11-04 via `bedrock:ListFoundationModels` in
    us-east-1 (124 summaries, 8 LEGACY): `anthropic.claude-sonnet-4-5-20250929-v1:0` has
    `status=LEGACY`, `legacyTime=2026-10-08T08:00Z`, `endOfLifeTime=2027-04-08T08:00Z`. It
    is also the only LEGACY model with any traffic -- 161 invocations over a 720h read of
    `/aws/bedrock/model-invocations`, which is the repo's existing measurement at
    `api/routes/govern_models.py:824`, not mine. So it is exactly the model somebody would
    pick as a migration target.

    WHY THE VERDICT IS STORED AND THE AWS FACT IS NOT. `active: pass` at `verified_at` IS
    the statement "AWS reported this model ACTIVE at that instant", and that statement is
    not re-derivable later -- AWS can move the lifecycle, and then a live read can no longer
    tell you whether the recommendation was wrong when it was made or whether the world
    moved afterwards. Storing the raw `lifecycle` string instead would be a copy of a
    mutable AWS fact, which is what `AWS_LIFECYCLE_IS_READ_LIVE_NOTE` forbids. So: verdicts
    are stored, facts are read live and joined by `successor_model_id`.

    A FAILED VERIFICATION IS RECORDABLE. It is never silently accepted (the plan warns, the
    result's note names it, and the log counts it with its denominator) and never silently
    rejected (the write proceeds). Refusing the write would lose the record of a migration
    that happened anyway, which is strictly worse than recording it with the flag on.
    """

    model_config = {"protected_namespaces": ()}

    successor_model_id: Optional[str] = Field(
        default=None, description="Canonical id of the model checked. null when none named."
    )
    verdict: SuccessorVerdict = SuccessorVerdict.NO_SUCCESSOR
    verified_at: Optional[str] = Field(
        default=None,
        description=(
            "ISO-8601 UTC instant the three legs were evaluated. The verdict is a statement "
            "about THIS instant and about no other."
        ),
    )

    active: SuccessorCheck = Field(
        default=SuccessorCheck.UNKNOWN,
        description=(
            "PASS when the catalog read answered and reported modelLifecycle.status ACTIVE. "
            "FAIL when it answered and reported LEGACY, or reported no catalog row at all. "
            "UNKNOWN when the catalog read did not answer -- which is NOT a failure."
        ),
    )
    evaluated: SuccessorCheck = Field(
        default=SuccessorCheck.UNKNOWN,
        description=(
            "PASS when the evaluation leaderboard answered and the successor has >= 1 "
            "COMPLETED evaluation job. UNKNOWN when the leaderboard did not answer, AND "
            "also when it answered with unscored jobs outstanding, because the evaluated "
            "count is a FLOOR while that is true."
        ),
    )
    approved: SuccessorCheck = Field(
        default=SuccessorCheck.UNKNOWN,
        description=(
            "PASS when the decision store answered and holds an approval for the successor. "
            "FAIL when it answered and holds none. UNKNOWN when it did not answer."
        ),
    )

    evidence: List[str] = Field(
        default_factory=list,
        description=(
            "One line per leg, each carrying the number AND its denominator. Written so a "
            "reader can tell a measured negative from an unread one without consulting the "
            "code."
        ),
    )


# ══════════════════════════════════════════════════════════════════════════════════════
# The record
# ══════════════════════════════════════════════════════════════════════════════════════


class ModelChangeRecord(BaseModel):
    """One change, as published. The stored item is a superset.

    APPEND-ONLY, AND ONE ROW PER CAUSE. `change_id` is derived deterministically (see
    `services.govern_model_change_service.change_id_for`) and the put is conditional on
    `attribute_not_exists(request_id)`, so a retry cannot double-write. Unlike the
    retirement tombstone there are MANY rows per model -- two migrations of one model years
    apart are two changes -- so the key is a function of the CAUSE (an auto-write) or of the
    payload (a manual write), never of the model id alone.

    Every derivable flag on this record is a `computed_field` rather than a stored column,
    so it cannot disagree with the ids it is derived from. The retirement record made the
    same choice for `successor_named` and the reason is the same: a stored duplicate of a
    derivable bool is a future disagreement, and the ids are the thing an examiner checks.
    """

    model_config = {"protected_namespaces": ()}

    change_id: str = Field(
        ..., description="Deterministic. The idempotency key and the DynamoDB hash key."
    )
    model_id: str = Field(
        ..., description="Canonical model id -- the join key to the onboarding spine."
    )
    display_name: Optional[str] = None
    change_type: ModelChangeType
    occurred_at: Optional[str] = Field(
        default=None,
        description=(
            "ISO-8601 UTC instant the change HAPPENED. Caller-asserted on a manual record "
            "(a change recorded after the fact is the normal case), equal to the decision "
            "instant on an auto-write. null only on a malformed stored row."
        ),
    )
    recorded_at: Optional[str] = Field(
        default=None,
        description=(
            "ISO-8601 UTC instant WE wrote the row. Separate from `occurred_at` on purpose: "
            "their difference is the recording lag, which is the first real lead-time "
            "number this module can produce and the one the deleted surface faked at "
            "'2.3 days'."
        ),
    )
    actor: str = Field(
        ...,
        description=(
            "Resolved by `core.rbac.audit_actor`: verified token `email` claim, then the "
            "`x-user-email` header, then the literal 'unknown'. 'unknown' is stored as-is "
            "-- a falsifiable blank beats a plausible name nobody can check."
        ),
    )
    reason: str = Field(..., description="Why. Required; validated for substance on input.")

    before: Optional[ModelStateSnapshot] = Field(
        default=None,
        description=(
            "The governance state being LEFT. null means no pre-change state was captured "
            "-- see `state_capture_note`, which says why. A change with no prior state is "
            "not reversible, so the absence is named rather than left as a hole."
        ),
    )
    after: Optional[ModelStateSnapshot] = Field(
        default=None,
        description=(
            "The governance state ENTERED. Present only on an auto-write, where the writer "
            "IS the decision and therefore knows exactly which single field moved; null on "
            "a manual record, because a server that has not observed the outcome inventing "
            "one is the fabrication this whole module replaced."
        ),
    )
    state_capture_note: Optional[str] = Field(
        default=None,
        description="Why `before` and/or `after` are absent. null when both are present.",
    )

    justified_by_job: Optional[str] = Field(
        default=None,
        description=(
            "The evaluation job whose scores justified this change. Stored as given and NOT "
            "verified at write time -- corroboration is a read-time join against the "
            "leaderboard, and the plan warns when the cited job cannot be corroborated."
        ),
    )
    successor_model_id: Optional[str] = Field(
        default=None, description="Canonical id of the replacement. null = none named."
    )
    successor_verification: Optional[SuccessorVerification] = Field(
        default=None,
        description=(
            "The three-leg verdict taken at `recorded_at`. null on a row written before "
            "this field existed -- which is NOT the same as `no_successor`."
        ),
    )
    rollback_to: Optional[str] = Field(
        default=None,
        description=(
            "The model id to revert to. Usually equal to `model_id`, and stored separately "
            "anyway: on a ROUTING_CHANGED the revert target can be a third model, and "
            "assuming otherwise is how a rollback plan comes to name the wrong thing."
        ),
    )
    approval_decision_id: Optional[str] = Field(
        default=None,
        description=(
            "The row in the approval store that caused or authorised this change: an "
            "approval request id for an `approved` change, the deterministic decision id "
            "for a `decommissioned` one, null for a manual record."
        ),
    )
    audit_event_id: Optional[str] = Field(
        default=None,
        description=(
            "The `/govern/audit` event for this change. On an auto-write caused by a "
            "decision that already appended one, this is THAT event's id -- a change record "
            "does not append a second event for one decision. null means no event is linked "
            "from this end; the log's reconciliation reads the audit side independently."
        ),
    )
    schema_version: int = 1

    # ---- computed, so they cannot disagree with the ids above ----

    @computed_field  # type: ignore[prop-decorator]
    @property
    def has_successor(self) -> bool:
        """Whether a replacement was named. Also the disambiguator for
        `successor_verified is None`: no successor, versus a verification that could not
        decide."""
        return bool((self.successor_model_id or "").strip())

    @computed_field  # type: ignore[prop-decorator]
    @property
    def has_rollback_target(self) -> bool:
        """Whether this change states what to revert to. The reversibility flag."""
        return bool((self.rollback_to or "").strip())

    @computed_field  # type: ignore[prop-decorator]
    @property
    def is_justified(self) -> bool:
        """Whether an evaluation job was cited. Says nothing about whether it exists --
        `justified_by_job` is stored unverified, deliberately."""
        return bool((self.justified_by_job or "").strip())

    @computed_field  # type: ignore[prop-decorator]
    @property
    def decided_by(self) -> ChangeDecider:
        """WHO decided, from `CHANGE_TYPE_DECIDED_BY`. The field a renderer branches on so
        an AWS end-of-life and an elective migration cannot draw the same."""
        return CHANGE_TYPE_DECIDED_BY[self.change_type]

    @computed_field  # type: ignore[prop-decorator]
    @property
    def successor_verified(self) -> Optional[bool]:
        """TRI-STATE. True = all three legs passed. False = at least one FAILED. None =
        could not be decided, OR there is no verification on the row at all.

        `None` is deliberately NOT used for "no successor named": read `has_successor`
        first. `has_successor == False` means none was named; `has_successor == True` with
        `successor_verified is None` means one was named and the checks could not decide --
        which is the case an operator has to act on."""
        v = self.successor_verification
        if v is None:
            return None
        if v.verdict == SuccessorVerdict.VERIFIED:
            return True
        if v.verdict == SuccessorVerdict.FAILED:
            return False
        return None

    @computed_field  # type: ignore[prop-decorator]
    @property
    def before_precedes_change(self) -> Optional[bool]:
        """Did the `before` snapshot actually precede the change it claims to precede?

        THE HONESTY PROPERTY OF A RETROSPECTIVE RECORD. A manual change recorded after the
        fact gets a `before` snapshot read at `recorded_at`, which is AFTER `occurred_at` --
        so it is a reading of the post-change world wearing the label "before". That cannot
        be fixed (nobody kept the earlier state) but it can be DISCLOSED, and a computed
        comparison of the two timestamps discloses it without anybody having to remember to.

        null when either timestamp or the snapshot is missing: not measured, never False.
        """
        if self.before is None:
            return None
        captured = (self.before.captured_at or "").strip()
        occurred = (self.occurred_at or "").strip()
        if not captured or not occurred:
            return None
        return captured <= occurred


class ModelChangeRequest(BaseModel):
    """The `POST /govern/models/change` body. Manual records only."""

    model_config = {"protected_namespaces": ()}

    model_id: str = Field(
        ...,
        min_length=1,
        max_length=400,
        description=(
            "The model this change is about. Canonicalised server-side via "
            "`core.model_id.canonical_model_id`, so an ARN, a `us.`/`global.` prefixed id "
            "and a bare id all resolve to the same record."
        ),
    )
    change_type: ModelChangeType = Field(
        ...,
        description=(
            "One of the manually recordable types. `approved` and `decommissioned` are "
            "refused with a 400 naming the endpoint that writes them, because a "
            "hand-written one would be a record of a decision nobody took."
        ),
    )
    reason: str = Field(
        ...,
        max_length=REASON_MAX_CHARS,
        description=f"Why. Required, >= {REASON_MIN_CHARS} characters after stripping.",
    )
    occurred_at: Optional[str] = Field(
        default=None,
        max_length=64,
        description=(
            "ISO-8601 UTC instant the change happened, when it was not now. Omit for a "
            "change being recorded as it happens. SUPPLYING IT ALSO CHANGES THE IDEMPOTENCY "
            "KEY (see `change_id_for`): two migrations of one model at different times are "
            "two changes, and without a distinct instant they would collide into one."
        ),
    )
    successor_model_id: Optional[str] = Field(
        default=None,
        max_length=400,
        description=(
            "The replacement. Optional -- a routing change or a threshold change often has "
            "none. When given it is VERIFIED ACTIVE + evaluated + approved and the verdict "
            "is stored; a failed verification is recorded and flagged, not refused."
        ),
    )
    rollback_to: Optional[str] = Field(
        default=None,
        max_length=400,
        description="What to revert to. Defaults to nothing; it is not inferred from `model_id`.",
    )
    justified_by_job: Optional[str] = Field(
        default=None,
        max_length=240,
        description="The evaluation job that justified this change, if one did.",
    )

    @field_validator("reason")
    @classmethod
    def _reason_has_substance(cls, v: str) -> str:
        stripped = (v or "").strip()
        if len(stripped) < REASON_MIN_CHARS:
            raise ValueError(
                f"reason must be at least {REASON_MIN_CHARS} characters of actual text "
                f"(got {len(stripped)} after stripping). A change with no readable reason "
                "is an audit row nobody can use later."
            )
        return stripped


class ModelChangePlan(BaseModel):
    """Exactly what an apply would write, plus the live context for the decision.

    DRY RUN IS THE DEFAULT ARM. Nothing here touches DynamoDB except the read that looks
    for an existing row under the same deterministic key.
    """

    model_config = {"protected_namespaces": ()}

    model_id: str
    change_type: ModelChangeType
    change_id: str = Field(
        ..., description="The deterministic key the apply would use. Derivable, so checkable."
    )
    table_name: Optional[str] = Field(
        default=None, description="null when the decision store is not configured."
    )
    table_region: Optional[str] = None
    item: Optional[Dict[str, Any]] = Field(
        default=None,
        description=(
            "The literal DynamoDB item an apply would put, minus nothing. This is the point "
            "of a dry run: a reviewer reads the bytes, not a description of them."
        ),
    )
    writes: int = Field(
        0,
        description=(
            "DynamoDB puts an apply would perform: 1, or 0 when the row already exists or "
            "the store is unusable."
        ),
    )
    already_recorded: bool = False
    existing: Optional[ModelChangeRecord] = Field(
        default=None, description="The record already on file, when `already_recorded`."
    )

    before: Optional[ModelStateSnapshot] = Field(
        default=None, description="The snapshot the apply would store. Shown, not described."
    )
    successor_verification: Optional[SuccessorVerification] = Field(
        default=None,
        description=(
            "The verdict the apply would store. Computed in the DRY RUN too, so a reviewer "
            "sees the successor is unfit BEFORE confirming rather than after."
        ),
    )
    context_measured: bool = Field(
        False,
        description=(
            "Did the spine read behind `before` and the verification answer at all? False "
            "means the snapshot is empty and every verification leg is UNKNOWN."
        ),
    )
    blocking: List[str] = Field(
        default_factory=list,
        description="Conditions that make an apply impossible. Non-empty => apply refuses.",
    )
    warnings: List[str] = Field(
        default_factory=list,
        description=(
            "Conditions a human must read before confirming, which do NOT block. The "
            "load-bearing ones are an unfit successor and an uncorroborated justification "
            "job."
        ),
    )


class ModelChangeResult(BaseModel):
    """The response to `POST /govern/models/change`, both arms.

    The plan is returned in BOTH arms so a reader can compare `plan.item` to `record` and
    see whether the write they were shown is the write that happened.
    """

    model_config = {"protected_namespaces": ()}

    applied: bool = Field(
        False,
        description=(
            "False in the dry-run arm, and false after a no-op apply (the row already "
            "existed). Never true unless a put_item succeeded in THIS call."
        ),
    )
    dry_run: bool = Field(True, description="True whenever `apply` was not set. The default.")
    plan: ModelChangePlan
    record: Optional[ModelChangeRecord] = Field(
        default=None, description="The record on file after this call, in either arm."
    )
    audit_event_id: Optional[str] = None
    audit_durable: Optional[bool] = Field(
        default=None,
        description=(
            "Did the audit event reach DynamoDB, or only the in-memory buffer? null in a dry "
            "run (no event was appended) and null when the cause already appended the event. "
            "False means the change IS recorded and its examiner-facing row will be lost on "
            "the next restart."
        ),
    )
    audit_linked: Optional[bool] = Field(
        default=None,
        description=(
            "Did the back-link from the record to the audit event land? A false here is "
            "cosmetic: the event carries the change id in its `evidence`, so the two remain "
            "joinable from the audit side."
        ),
    )
    live: bool
    source: str
    note: Optional[str] = None


class ModelChangeLog(BaseModel):
    """`GET /govern/models/changes` -- the change log, for reporting and for the timeline.

    EVERY COUNT CARRIES ITS DENOMINATOR AND ITS PREDICATE. The interesting numbers here are
    inverted, exactly as on the retirement register: a log reporting "0 changes with an
    unverified successor" is the reassuring reading, and it must be impossible to produce
    that from a read that failed.
    """

    model_config = {"protected_namespaces": ()}

    records: List[ModelChangeRecord] = Field(default_factory=list)

    total: Optional[int] = Field(
        default=None,
        description=(
            "Change records matching the filter. null = the store did not answer. A MEASURED "
            "0 means it answered and holds none -- different findings, never rendered the "
            "same."
        ),
    )
    stored_total: Optional[int] = Field(
        default=None,
        description=(
            "Change records in the store BEFORE any filter -- the denominator for `total`. "
            "Published because a filtered count with no unfiltered count beside it is how "
            "'we have 1 model change' gets read off a log holding 40."
        ),
    )
    by_change_type: Optional[Dict[str, int]] = Field(
        default=None,
        description=(
            "Counts over the FILTERED set, with every ModelChangeType key present so a "
            "missing type reads as a measured 0 rather than as an absent key. null when the "
            "store did not answer."
        ),
    )

    with_successor: Optional[int] = Field(
        default=None, description="Of `total`, how many named a replacement model."
    )
    successor_verified: Optional[int] = Field(
        default=None,
        description="Of `with_successor`, how many passed all three legs at record time.",
    )
    successor_failed: Optional[int] = Field(
        default=None,
        description=(
            "Of `with_successor`, how many named a successor that FAILED verification -- the "
            "headline defect count. The exact shape of the sonnet-4-5 defect."
        ),
    )
    successor_unknown: Optional[int] = Field(
        default=None,
        description=(
            "Of `with_successor`, how many could not be decided. Distinct from "
            "`successor_failed`: these were not shown to be unfit, they were not shown to "
            "be fit."
        ),
    )
    justified: Optional[int] = Field(
        default=None, description="Of `total`, how many cite an evaluation job."
    )
    reversible: Optional[int] = Field(
        default=None, description="Of `total`, how many state a rollback target."
    )
    aws_decided: Optional[int] = Field(
        default=None,
        description=(
            "Of `total`, how many were AWS's decision rather than ours "
            "(`decided_by == 'aws'`). Its complement is `total - aws_decided`."
        ),
    )
    with_before_state: Optional[int] = Field(
        default=None,
        description="Of `total`, how many captured a pre-change snapshot at all.",
    )
    retrospective: Optional[int] = Field(
        default=None,
        description=(
            "Of `with_before_state`, how many had their 'before' snapshot taken AFTER the "
            "change occurred -- so the snapshot describes the post-change world. Computed "
            "from the two timestamps, never stored."
        ),
    )

    audit_backed: Optional[int] = Field(
        default=None,
        description=(
            "Of `total`, how many have a matching event in the examiner-facing audit log. "
            "Reconciled from the AUDIT side -- `action == 'model-change'` with "
            "`change_id=` in `evidence`, or `action == 'model-decommission'` with a "
            "`decision_id=` matching the record's `approval_decision_id` -- so a record "
            "whose back-link write failed is still counted."
        ),
    )
    audit_events_measured: bool = Field(
        False,
        description="The audit log read answered. False => `audit_backed` is null, NOT zero.",
    )
    audit_action: str = Field(
        "model-change",
        description=(
            "The `action` value to filter the audit log on. Published so a reporting surface "
            "does not have to guess it."
        ),
    )

    changes_measured: bool = Field(
        False, description="The store answered. False => every count above is null."
    )
    store: Optional[str] = Field(
        default=None, description="Which store answered, or why it could not."
    )
    scan_truncated: bool = Field(
        False,
        description=(
            "The bounded Scan hit its page budget, so every count is a FLOOR. More likely to "
            "bind here than on the retirement register: there is one change row per EVENT, "
            "not one per model, so this log grows without bound."
        ),
    )
    filtered_by_model_id: Optional[str] = None
    filtered_by_change_type: Optional[ModelChangeType] = None

    live: bool
    source: str
    note: Optional[str] = None
