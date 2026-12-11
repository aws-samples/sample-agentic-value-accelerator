"""The model decommission record: OUR retirement decision, kept after the model is gone.

WHAT WAS MISSING, MEASURED 2026-11-03 by driving `GET /govern/models/onboarding` on this
host. The onboarding spine's population is
`set(catalog) | set(profile_only) | set(evidence) | set(usage)`
(`services/govern_model_onboarding_service.py`). Every one of those four sets is a
statement about what EXISTS RIGHT NOW. A model that leaves the catalog, stops being
invoked, and has no eval history therefore does not change state -- it VANISHES from the
population. The row count was watched moving 131 -> 133 -> 134 -> 132 across consecutive
cold loads. With no tombstone, "what did we retire, when, by whom, and why" is
unanswerable from a module whose whole purpose is lifecycle governance.

THREE STATES ALREADY EXISTED AND NONE OF THEM IS A DECISION OF OURS. Conflating any of
them with a retirement is the mistake this module is built to prevent:

    lifecycle == "LEGACY" + eol_date   AWS retired it. 8 models on this account.
                                       `eol_date` is `modelLifecycle.endOfLifeTime` and
                                       `legacy_at` is `modelLifecycle.legacyTime`; the two
                                       differ by 181-185 days (the eight measured gaps are
                                       {181,181,181,182,184,184,184,185}). AWS'S DECISION.
    evaluated_but_delisted             real evaluation history, no catalog row in any
                                       governed region. 4 models. An INFERENCE FROM
                                       ABSENCE, not a record of a decision.
    approved                           a recorded decision to ALLOW. The mirror of this
                                       one, and it lives in the same store.

So all four combinations are legitimate and must stay independently readable: AWS-EOL,
retired by us, both, neither.

WHY THE AWS LIFECYCLE FACTS ARE NOT COPIED INTO THE RECORD. `eol_date`, `legacy_at` and
`lifecycle` are read LIVE from `list_foundation_models` on every spine load. A copy taken
at decision time would be a second source for a date AWS can move, and the stale copy
would win on the one surface that matters (a retirement register). They are joined at read
time instead, by model id.

WHAT *IS* SNAPSHOTTED, AND WHY THAT IS NOT THE SAME MISTAKE. `observed_*_at_decision`
holds the invocation reading taken when the decision was made. It is not re-derivable
later at all -- the 30-day window moves -- so it is not a copy of a live fact but a record
of what the operator could see. It carries its own `observed_at` and its own
`invocations_measured` flag, and NOTHING may render it as current usage.

Gated by tests/test_model_decommission.py.
"""

from __future__ import annotations

from typing import Any, Dict, List, Optional

from pydantic import BaseModel, Field, computed_field, field_validator

#: Minimum length of a stripped reason. A retirement with no readable reason is an audit
#: row nobody can use later, which is worse than no row because it occupies the space
#: where the answer should be. 12 characters admits "cost saving" (11) only once a reader
#: has said something more, and admits "superseded by X" (15).
REASON_MIN_CHARS = 12
REASON_MAX_CHARS = 2000


class ModelDecommissionRequest(BaseModel):
    """The POST body. `reason` is REQUIRED and validated for substance, not presence."""

    model_config = {"protected_namespaces": ()}

    model_id: str = Field(
        ...,
        min_length=1,
        max_length=400,
        description=(
            "The model to retire. Canonicalised server-side via "
            "`core.model_id.canonical_model_id`, so an ARN, a `us.`/`global.` prefixed id "
            "and a bare id all resolve to the same record."
        ),
    )
    reason: str = Field(
        ...,
        max_length=REASON_MAX_CHARS,
        description=(
            f"Why this model is being retired. Required, >= {REASON_MIN_CHARS} characters "
            "after stripping, and must not merely repeat the model id."
        ),
    )
    successor_model_id: Optional[str] = Field(
        default=None,
        max_length=400,
        description=(
            "The model that replaces this one, if any. Optional on purpose: plenty of "
            "retirements have no successor, and a required field would be filled with "
            "noise. Canonicalised the same way as `model_id`."
        ),
    )

    @field_validator("reason")
    @classmethod
    def _reason_has_substance(cls, v: str) -> str:
        stripped = (v or "").strip()
        if len(stripped) < REASON_MIN_CHARS:
            raise ValueError(
                f"reason must be at least {REASON_MIN_CHARS} characters of actual text "
                f"(got {len(stripped)} after stripping). A retirement with no readable "
                "reason is an audit row nobody can use later."
            )
        return stripped


class DecommissionUsageSnapshot(BaseModel):
    """What the invocation read said WHEN THE DECISION WAS MADE. Never current.

    `invocations_measured` is inside the snapshot rather than beside it because the whole
    object is meaningless without it: `invocations: 0` from a failed read and `0` from a
    reachable log group are the same integer, and on a retirement register the first one
    reads as "nothing was lost" -- the most flattering possible reading of a decision that
    may have cut off live traffic.
    """

    observed_at: Optional[str] = Field(
        default=None, description="ISO-8601 UTC instant the reading was taken."
    )
    invocations_measured: Optional[bool] = Field(
        default=None,
        description=(
            "Did the invocation read answer at decision time? null means even that is "
            "unrecorded (a record written before this field existed). False means the "
            "operator decided WITHOUT being able to see usage, which is itself a finding."
        ),
    )
    invocations: Optional[int] = Field(
        default=None,
        description="Invocations in the window at decision time. null = not measured, NEVER 0.",
    )
    in_use: Optional[bool] = Field(
        default=None, description="null = the invocation read did not answer. Not False."
    )
    window_hours: Optional[int] = Field(
        default=None, description="The window the count was taken over. Its denominator."
    )


class ModelDecommissionRecord(BaseModel):
    """One retirement decision, as published. The stored item is a superset.

    THE RECORD IS APPEND-ONLY AND ONE-PER-MODEL. `decision_id` is derived
    deterministically from the canonical model id (see
    `services.govern_model_decommission_service.decision_id_for`), so:

      * a retry of the same apply cannot create a second tombstone, and
      * the count of retired models can never be inflated by a double-write, which would
        otherwise be the easiest way to corrupt this register.

    The cost of that choice is stated rather than hidden: there is no supersede or
    reinstate path in v1. A retirement recorded with the wrong reason stands as recorded,
    and correcting it needs a new endpoint this does not provide.
    """

    model_config = {"protected_namespaces": ()}

    decision_id: str = Field(
        ..., description="Deterministic, derived from the model id. The idempotency key."
    )
    model_id: str = Field(..., description="Canonical model id -- the join key to the spine")
    display_name: Optional[str] = None
    reason: str
    actor: str = Field(
        ...,
        description=(
            "Resolved by `core.rbac.audit_actor`: verified token `email` claim, then the "
            "`x-user-email` header, then the literal 'unknown'. 'unknown' is stored as-is "
            "-- a falsifiable blank beats a plausible name nobody can check."
        ),
    )
    decided_at: Optional[str] = Field(
        default=None, description="ISO-8601 UTC. null only on a malformed stored row."
    )
    successor_model_id: Optional[str] = None
    audit_event_id: Optional[str] = Field(
        default=None,
        description=(
            "The `/govern/audit` event appended for this decision, when the back-link "
            "landed. null does NOT mean no audit event exists -- the event itself carries "
            "`evidence=\"decision_id=<id>\"`, so the link is recorded from both ends and "
            "either direction is sufficient. See the register's reconciliation."
        ),
    )
    observed_at_decision: Optional[DecommissionUsageSnapshot] = None
    schema_version: int = 1

    @computed_field  # type: ignore[prop-decorator]
    @property
    def successor_named(self) -> bool:
        """Whether a successor was named. COMPUTED, so it cannot disagree with the id.

        Carried as its own field because it is the question a report asks ("how many of
        our retirements named a replacement"), and a stored duplicate of a derivable bool
        is a future disagreement.
        """
        return bool((self.successor_model_id or "").strip())


class ModelDecommissionPlan(BaseModel):
    """Exactly what an apply would write, and the live context for the decision.

    DRY RUN IS THE DEFAULT ARM. Nothing here touches DynamoDB.
    """

    model_config = {"protected_namespaces": ()}

    model_id: str
    decision_id: str = Field(
        ..., description="The deterministic key the apply would use. Derivable, so checkable."
    )
    table_name: Optional[str] = Field(
        default=None, description="null when the decision store is not configured"
    )
    table_region: Optional[str] = None
    item: Optional[Dict[str, Any]] = Field(
        default=None,
        description=(
            "The literal DynamoDB item an apply would put, minus nothing. This is the "
            "point of a dry run: a reviewer reads the bytes, not a description of them."
        ),
    )
    writes: int = Field(
        0,
        description=(
            "How many DynamoDB puts an apply would perform: 1, or 0 when the record "
            "already exists or the store is unusable."
        ),
    )
    already_recorded: bool = False
    existing: Optional[ModelDecommissionRecord] = Field(
        default=None, description="The record already on file, when `already_recorded`"
    )

    # ---- live context, READ not copied ----
    in_catalog: Optional[bool] = Field(
        default=None, description="null = the catalog read did not answer. Not False."
    )
    lifecycle: Optional[str] = None
    eol_date: Optional[str] = Field(
        default=None, description="AWS's endOfLifeTime, read live. Never stored on the record."
    )
    in_use: Optional[bool] = Field(
        default=None, description="null = the invocation read did not answer. Not False."
    )
    invocations: Optional[int] = None
    invocation_window_hours: Optional[int] = None
    context_measured: bool = Field(
        False,
        description=(
            "Did the spine read that supplies the live context above answer at all? False "
            "means every context field is null and the plan cannot tell you whether you "
            "are about to retire something in production."
        ),
    )
    blocking: List[str] = Field(
        default_factory=list,
        description="Conditions that make an apply impossible. Non-empty => apply returns 409.",
    )
    warnings: List[str] = Field(
        default_factory=list,
        description=(
            "Conditions a human should read before confirming, which do NOT block. The "
            "load-bearing one is 'this model was invoked N times in the last M hours'."
        ),
    )


class ModelDecommissionResult(BaseModel):
    """The response to `POST /govern/models/decommission`, both arms.

    `applied` is the one field that must never be ambiguous, so it is a plain bool and the
    plan is returned in BOTH arms: a reader compares `plan.item` to `record` and sees
    whether the write it was shown is the write that happened.
    """

    model_config = {"protected_namespaces": ()}

    applied: bool = Field(
        False,
        description=(
            "False in the dry-run arm, and false after a no-op apply (the record already "
            "existed). Never true unless a put_item succeeded in THIS call."
        ),
    )
    dry_run: bool = Field(
        True, description="True whenever `apply` was not set. The default."
    )
    plan: ModelDecommissionPlan
    record: Optional[ModelDecommissionRecord] = Field(
        default=None, description="The record on file after this call, in either arm"
    )
    audit_event_id: Optional[str] = None
    audit_durable: Optional[bool] = Field(
        default=None,
        description=(
            "Did the audit event reach DynamoDB, or only the in-memory buffer? null in a "
            "dry run (no event was appended). False means the retirement IS recorded and "
            "its examiner-facing audit row will be lost on the next restart -- "
            "`GovernAuditService.was_buffered` is the non-racy source for this."
        ),
    )
    audit_linked: Optional[bool] = Field(
        default=None,
        description=(
            "Did the back-link from the record to the audit event land? A false here is "
            "cosmetic: the audit event carries the decision id in its `evidence`, so the "
            "two are joinable from the audit side regardless."
        ),
    )
    change_record_id: Optional[str] = Field(
        default=None,
        description=(
            "The `decommissioned` entry auto-written to the model CHANGE LOG for this "
            "retirement (`GET /govern/models/changes`). Deterministic from the decision id, "
            "so it is derivable and therefore checkable. null in a dry run."
        ),
    )
    change_recorded: Optional[bool] = Field(
        default=None,
        description=(
            "Did the change-log entry land? null in a dry run. FALSE means the retirement IS "
            "recorded and the change log does NOT show it -- the retirement register is "
            "still correct, but the one timeline that answers 'what changed and when' has a "
            "hole in it, and `note` says why. Never raised: a failed change-log write must "
            "not undo a decision that already landed."
        ),
    )
    live: bool
    source: str
    note: Optional[str] = None


class ModelDecommissionRegister(BaseModel):
    """`GET /govern/models/decommissions` -- the retirement register, for reporting.

    EVERY COUNT CARRIES ITS DENOMINATOR AND ITS PREDICATE, because the interesting numbers
    here are all inverted: a register reporting "0 retired models still in use" is the
    reassuring reading, and it must be impossible to produce it from a read that failed.
    """

    model_config = {"protected_namespaces": ()}

    records: List[ModelDecommissionRecord] = Field(default_factory=list)

    total: Optional[int] = Field(
        default=None,
        description=(
            "Retirement decisions on file. null = the decision store did not answer. A "
            "MEASURED 0 means the store answered and holds none -- the two are different "
            "findings and must never render the same."
        ),
    )
    still_in_use: Optional[int] = Field(
        default=None,
        description=(
            "Retired models the invocation log still shows traffic for -- the headline "
            "finding. null unless BOTH the decision read and the invocation read "
            "answered, because the finding is a conjunction of the two."
        ),
    )
    successor_named: Optional[int] = Field(
        default=None, description="Of `total`, how many named a replacement model."
    )
    still_in_catalog: Optional[int] = Field(
        default=None,
        description=(
            "Retired models AWS still lists. Not a defect -- a model we stopped using "
            "generally remains available -- but it is the denominator that distinguishes "
            "'we retired it' from 'AWS withdrew it'."
        ),
    )

    decisions_measured: bool = Field(
        False, description="The decision store answered. False => every count above is null."
    )
    usage_measured: bool = Field(
        False, description="The invocation read answered. False => `still_in_use` is null."
    )
    catalog_measured: bool = Field(
        False, description="The catalog read answered. False => `still_in_catalog` is null."
    )
    audit_events_measured: bool = Field(
        False,
        description=(
            "The audit log read answered, so `audit_backed` means something. False => it "
            "is null and NOT zero."
        ),
    )
    audit_backed: Optional[int] = Field(
        default=None,
        description=(
            "Of `total`, how many have a matching event in the examiner-facing audit log. "
            "Reconciled by scanning `/govern/audit` events with "
            "`action == 'model-decommission'` and reading the decision id out of their "
            "`evidence` field -- so a record whose back-link write failed is still counted. "
            "Any shortfall is reported in `note` rather than smoothed over."
        ),
    )
    audit_action: str = Field(
        "model-decommission",
        description="The `action` value to filter the audit log on. Published so a reporting surface does not have to guess it.",
    )

    store: Optional[str] = Field(
        default=None, description="Which store answered, or why it could not"
    )
    scan_truncated: bool = Field(
        False,
        description=(
            "The bounded scan of the decision store hit its page budget, so `total` is a "
            "FLOOR. See the service for why a Scan is acceptable here and what bounds it."
        ),
    )
    live: bool
    source: str
    note: Optional[str] = None
