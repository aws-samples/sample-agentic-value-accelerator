"""Approval CONDITIONS attached to a registered use case, and their verification state.

WHAT THIS CLOSES
----------------
`models/govern_use_case_gates.py` carries one blocker string, `_NO_CONDITIONS_STORE`, on
two requirements - REQ-21 "Conditions documented" and REQ-29 "All conditions verified" -
and states it verbatim:

    "AVA has no approval-conditions store. The source platform carries a `conditions` list
     on the use case itself; nothing in `models/prioritization.py` or the Govern operations
     table holds one, so neither the existence of conditions nor their verification status
     can be read."

This module is that store's shape. It is NOT added to `models/prioritization.py`: the Plan
module's record is read-only to Govern (the operator decision recorded in
`services/govern_use_case_lifecycle_service.py`), and a condition is a GOVERNED artefact -
somebody imposed it at an approval and somebody else has to discharge it - so it lives on
the Govern side keyed by the `uc-<10hex>` anchor, exactly as the lifecycle and tier records
do.

THE SOURCE DEFECT THIS MUST NOT REPRODUCE, AND HOW THE SHAPE PREVENTS IT
------------------------------------------------------------------------
The gate table records the source platform's check for REQ-29 verbatim:

    `all(c['status'] == 'Active' for c in conditions) if conditions else True`

So **a use case with no conditions recorded PASSED "All conditions verified"**. That is
`all([]) == True` wearing a governance verdict, and the gates module's `NO_POPULATION` note
names this exact family: "the vacuous-truth arm, and `all([])` being `True` in Python is
exactly how a requirement like this gets reported as a pass by accident".

Avoiding it by remembering to is not good enough, because the next reader of this response
will write `all(c.verified for c in conditions)` themselves. So the RESPONSE SHAPE makes the
mistake unrepresentable:

  * `all_verified` is `Optional[bool]`, and it is **None** when nothing was measured OR
    when the population is empty. There is no `True` available for an empty set.
  * A `model_validator` REFUSES to construct a response with `all_verified=True` and
    `total == 0`. A future caller who computes the verdict with a bare `all()` and passes it
    in gets a `ValidationError` naming this defect, not a silent green.
  * `documented` and `all_verified` are two separate fields answering the two separate
    requirements, so REQ-21 and REQ-29 cannot be served by one boolean that quietly means
    different things to each.

FOUR STATES, NOT TWO, AND THE TWO FALSY ONES ARE DIFFERENT ANSWERS
------------------------------------------------------------------
The same tri-state discipline the rest of this module uses (`live` / `source` / `note`, and
`ScopeResolution`'s MAPPED / UNMAPPED / CONFLICT / UNAVAILABLE):

    live=True,  total>0   the conditions were READ and there are some. Measured.
    live=True,  total==0  the conditions were READ and there are NONE. A measured ABSENCE -
                          which is what REQ-21 is unmet by, and what REQ-29 has no
                          population for. These are different verdicts from one fact.
    live=False            the store could not be read. Both questions are UNKNOWN. An
                          empty list here is the absence of a measurement, never the
                          absence of conditions.
    source="invalid-id"   no lookup was attempted at all, so this is not a statement about
                          the use case.

Collapsing rows 2 and 3 is the failure the whole design exists to prevent, and it is the
one `services/prioritization_service.py` and `services/business_case_service.py` already
make (both swallow `ResourceNotFoundException` and return empty).
"""

from __future__ import annotations

import uuid
from datetime import datetime
from enum import Enum
from typing import Dict, List, Optional

from pydantic import BaseModel, Field, field_validator, model_validator

# IMPORTED, NOT REDECLARED, and NOT from `core.use_case_scope` - it is not there.
# `models/govern_use_case_lifecycle.py:52-59` and `models/evaluations.py:14-27` both record
# this and both made the same choice, for the same reason: `ScopeUseCaseId` is an Annotated
# alias declared in `models/govern_operations.py`, and three copies of one boundary coercion
# is already two too many. Same three-outcome contract everywhere: blank -> None,
# valid -> stripped+lowercased, anything else -> ValueError -> HTTP 422.
from models.govern_operations import ScopeUseCaseId

#: Minimum length of a condition's text. The same substance rule
#: `models/govern_model_change.py` applies to a change reason, and for the same stated
#: reason: "a change with no readable reason is an audit row nobody can use later". A
#: condition is the sharper case - it is an obligation somebody must later discharge, and
#: "TBD", "see email" or "ok" cannot be discharged or disputed. 12 characters is not a
#: quality bar; it is a floor that stops the field being used as a checkbox.
CONDITION_TEXT_MIN = 12

#: Upper bound. Long enough for a real condition with its rationale, short enough that one
#: row cannot dominate a DynamoDB item.
CONDITION_TEXT_MAX = 2000

#: `source` values on a conditions read. The same four the lifecycle store publishes, so an
#: operator learns one vocabulary for the Govern-owned stores rather than one per store.
SOURCE_DYNAMODB = "dynamodb"
SOURCE_MEMORY = "memory"
SOURCE_UNAVAILABLE = "unavailable"
SOURCE_INVALID_ID = "invalid-id"


class ConditionState(str, Enum):
    """Whether a condition has been verified as discharged.

    TWO members and no third, deliberately. A "waived" state was considered and rejected:
    waiving a condition is a DECISION, with an approver and a rationale, and modelling it as
    a third value of this field would let it be set by the same OPERATOR-level verify call
    that records an ordinary discharge - i.e. it would turn "we decided this no longer
    applies" into a checkbox. If waiver is needed it belongs on the approval side, where
    there is already a decision record with an approver, not here.

    `UNVERIFIED` is the default and is a real state rather than a null: a condition exists
    the moment it is imposed, and it is outstanding until somebody says otherwise.
    """

    UNVERIFIED = "unverified"
    VERIFIED = "verified"


class ApprovalCondition(BaseModel):
    """One condition imposed on a use case, with who imposed it, when, and its state.

    THE FOUR FACTS REQ-21 AND REQ-29 NEED, and they are stored rather than derived: the
    text, who set it, when, and the verification state with its own actor and instant.
    `verified_by` / `verified_at` are separate from `set_by` / `set_at` because they are
    routinely different people at different times, and an audit that cannot distinguish the
    imposer from the discharger cannot answer the only interesting question about a
    condition - whether anybody independent checked it.

    THE INVARIANT IS ENFORCED, NOT DOCUMENTED. `state == VERIFIED` requires BOTH
    `verified_by` and `verified_at`, and `state == UNVERIFIED` forbids both. Without that, a
    row reading `state="verified", verified_by=None` would publish a discharge nobody is
    accountable for - and because `verified_by` is rendered beside the state, it would
    render as a verification by a blank. The reverse half matters just as much: a row
    carrying `verified_at` while still `unverified` would make any "when was this
    discharged" report count a date for a condition that was not.
    """

    condition_id: str = Field(
        default_factory=lambda: f"ucc-{uuid.uuid4().hex[:12]}",
        description=(
            "Stable id for this condition. `ucc-` + 12 hex, generated server-side. "
            "Deliberately not the array index: a verify call that addressed a condition by "
            "position would discharge the wrong one as soon as another is added."
        ),
    )
    use_case_id: ScopeUseCaseId = Field(
        ...,
        description=(
            "The registered use case (uc-) this condition is attached to. Validated with "
            "the one platform coercion, so a typo is a 422 rather than a condition filed "
            "against nothing. REQUIRED - unlike every other surface carrying this anchor, "
            "where it is optional and sparse."
        ),
    )

    @field_validator("use_case_id")
    @classmethod
    def _anchor_is_required_here(cls, value: Optional[str]) -> str:
        """`None` is refused, and this validator is NOT redundant with `Field(...)`.

        FOUND BY A TEST, not by inspection, and it was a real hole.
        `ScopeUseCaseId` is `Annotated[Optional[str], BeforeValidator(...)]` and its
        coercion maps `""` and `"   "` to `None` - correct on every OTHER surface, where an
        unattributed record is a fact rather than an error. `Field(...)` only requires the
        key to be PRESENT, and `None` is a legal value for an `Optional[str]`, so
        `ApprovalCondition(use_case_id="")` was constructing successfully with
        `use_case_id=None`.

        The consequence was not cosmetic. `_to_item` would then write
        `sk = "None#ucc-<hex>"` and promote `scope_use_case_id: None` - a DynamoDB NULL,
        which is the single shape `core.use_case_scope.scope_item_attrs` exists to prevent
        and which breaks the whole PutItem once a GSI is keyed on that attribute. It would
        also have been unreadable: no `begins_with(sk, "<uc>#")` query could ever find it
        again.

        A condition with no use case is not a sparsely-attributed record. It is not a
        record at all - there is nobody it obliges - which is why this one field is
        required while the identically-named field on `Incident`, `SLATarget`,
        `ChangeRecord`, `EvalRun` and `BusinessCase` is not.
        """
        if value is None:
            raise ValueError(
                "use_case_id is required on a condition and must be a registered use case "
                "id of the form uc-<10 lowercase hex>. A blank anchor coerces to None on "
                "the shared type - correct where attribution is optional, wrong here: a "
                "condition with no use case obliges nobody, and it would be stored under "
                "an unqueryable sort key."
            )
        return value
    text: str = Field(
        ...,
        min_length=CONDITION_TEXT_MIN,
        max_length=CONDITION_TEXT_MAX,
        description=(
            "What must be true. The obligation itself, in enough words that whoever "
            "discharges it later can tell whether they have."
        ),
    )
    set_by: str = Field(
        ...,
        min_length=1,
        description=(
            "Who imposed the condition. Taken from the authenticated request by the route, "
            "never from the body - a client-supplied actor on a governance record is a "
            "client-supplied audit trail."
        ),
    )
    set_at: datetime = Field(
        default_factory=datetime.utcnow,
        description="When the condition was recorded. Server-stamped.",
    )
    state: ConditionState = Field(
        default=ConditionState.UNVERIFIED,
        description="unverified until somebody records a verification. Never defaults to verified.",
    )
    verified_by: Optional[str] = Field(
        default=None,
        description="Who verified it. Required when state is verified, forbidden otherwise.",
    )
    verified_at: Optional[datetime] = Field(
        default=None,
        description="When it was verified. Required when state is verified, forbidden otherwise.",
    )
    verification_note: Optional[str] = Field(
        default=None,
        max_length=CONDITION_TEXT_MAX,
        description=(
            "Optional evidence or caveat recorded with the verification. Optional because a "
            "mandatory note on every discharge produces 'done' on every row, which is "
            "worse than nothing: it looks like evidence."
        ),
    )
    source_approval_request_id: Optional[str] = Field(
        default=None,
        description=(
            "The approval-queue row that imposed this condition, when there was one. "
            "Optional and sparse: a condition can legitimately come out of a committee "
            "minute with no AVA row behind it, and inventing a link would be a fabricated "
            "join."
        ),
    )

    @model_validator(mode="after")
    def _state_and_actor_agree(self) -> "ApprovalCondition":
        """VERIFIED needs both an actor and an instant; UNVERIFIED must carry neither.

        Both directions are checked. The forward one stops an unaccountable discharge; the
        reverse one stops a `verified_at` sitting on an outstanding condition, which any
        later "time to discharge" arithmetic would read as a real date.
        """
        if self.state is ConditionState.VERIFIED:
            missing = [
                name
                for name, value in (("verified_by", self.verified_by), ("verified_at", self.verified_at))
                if value is None or (isinstance(value, str) and not value.strip())
            ]
            if missing:
                raise ValueError(
                    "A verified condition must record who verified it and when; missing "
                    f"{', '.join(missing)}. A discharge nobody is accountable for is not "
                    "evidence, and it renders as a verification by a blank."
                )
        else:
            present = [
                name
                for name, value in (("verified_by", self.verified_by), ("verified_at", self.verified_at))
                if value is not None
            ]
            if present:
                raise ValueError(
                    f"An unverified condition must not carry {', '.join(present)}. A "
                    "verification timestamp on an outstanding condition would be counted "
                    "as a real discharge date by anything measuring how long conditions "
                    "take to clear."
                )
        return self


class ConditionCreate(BaseModel):
    """Payload to record a condition against a use case.

    `set_by` is absent ON PURPOSE. The route supplies it from `audit_actor`, the same helper
    the Operations writes, the lifecycle transition and the tier assignment all use, so a
    condition is attributed the same way an incident is and a caller cannot nominate its
    own author.
    """

    text: str = Field(
        ...,
        min_length=CONDITION_TEXT_MIN,
        max_length=CONDITION_TEXT_MAX,
        description=(
            f"The obligation. At least {CONDITION_TEXT_MIN} characters: a condition nobody "
            "can read is an obligation nobody can discharge or dispute."
        ),
    )
    source_approval_request_id: Optional[str] = Field(
        default=None,
        max_length=120,
        description=(
            "The approval-queue row this condition came out of, when there is one. Omit it "
            "rather than guessing - a wrong link reads as provenance."
        ),
    )


class ConditionVerifyRequest(BaseModel):
    """Payload to record that a condition has been verified as discharged.

    `verified_by` is absent for the same reason `ConditionCreate.set_by` is: the route takes
    the actor from the authenticated request. The whole value of a verification is that it
    names somebody other than the person who imposed the condition, which a client-supplied
    string cannot establish.
    """

    note: Optional[str] = Field(
        default=None,
        max_length=CONDITION_TEXT_MAX,
        description="Optional evidence or caveat recorded with the verification.",
    )


class UseCaseConditionsResponse(BaseModel):
    """One use case's conditions, with the two gate questions answered SEPARATELY.

    `documented` answers REQ-21 and `all_verified` answers REQ-29, and they are different
    types on purpose:

      * `documented` is `Optional[bool]`. True / False on a live read (conditions exist /
        measurably do not); None when the read failed, because "nothing is documented" and
        "we could not look" are different answers and only one of them is somebody's work
        to do.
      * `all_verified` is `Optional[bool]` with a THIRD reason to be None: an EMPTY
        population. A use case with no conditions has not satisfied "all conditions
        verified" - there is nothing for the claim to be true of. See the module docstring
        for the source defect this prevents, and `_no_vacuous_pass` below for the
        enforcement.

    `unverified` travels beside them so a consumer never has to recompute it from the list
    (and so a truncated list cannot silently change the answer).
    """

    use_case_id: str = Field(..., description="The anchor asked about, as supplied.")
    conditions: List[ApprovalCondition] = Field(
        default_factory=list,
        description=(
            "The conditions, newest first. EMPTY on a failed read as well as on a genuinely "
            "empty one, which is why `live` must be read first - the list alone cannot tell "
            "the two apart."
        ),
    )
    total: int = Field(default=0, ge=0, description="How many conditions are recorded.")
    verified: int = Field(default=0, ge=0, description="How many are verified.")
    unverified: int = Field(default=0, ge=0, description="How many are still outstanding.")
    documented: Optional[bool] = Field(
        default=None,
        description=(
            "REQ-21. True when at least one condition is recorded, False when a successful "
            "read found none, None when nothing was measured."
        ),
    )
    all_verified: Optional[bool] = Field(
        default=None,
        description=(
            "REQ-29. True only when the read succeeded AND there is at least one condition "
            "AND every one is verified. None for an empty population - 'no conditions "
            "recorded' is NOT 'all conditions verified' - and None for a failed read."
        ),
    )
    live: bool = Field(
        default=False,
        description=(
            "True only when the conditions were actually READ. About the read, not the rows: "
            "`live=True, total=0` is a measured absence; `live=False, total=0` is ignorance."
        ),
    )
    source: str = Field(
        default=SOURCE_UNAVAILABLE,
        description="dynamodb | memory | unavailable | invalid-id",
    )
    note: Optional[str] = Field(
        default=None,
        description=(
            "Required whenever `all_verified` or `documented` is None: names the concrete "
            "reason, so an operator can tell an unreadable table from an empty one."
        ),
    )

    @model_validator(mode="after")
    def _no_vacuous_pass(self) -> "UseCaseConditionsResponse":
        """Make the source platform's defect UNREPRESENTABLE, plus the arithmetic identity.

        FOUR refusals, each of which is a wrong answer somebody could otherwise construct:

        1. `all_verified=True` with `total == 0`. This is `all([]) == True` - the exact
           check the gate table quotes as the source's defect, where a use case with no
           recorded conditions passed "All conditions verified". A caller who computes the
           verdict with a bare `all()` gets a ValidationError naming the defect rather than
           a silent green.
        2. Any non-None verdict on a dead read (`live=False`). An unreadable store cannot
           establish either requirement, and a False here would read as a measured finding
           - "this use case documented no conditions" - on the strength of a ClientError.
        3. `verified + unverified != total`. The three are published together and a
           consumer will divide one by another; if they do not reconcile, the percentage is
           arithmetic on a miscount.
        4. `all_verified=True` while `unverified > 0`, and its mirror. The summary must
           agree with the counts it sits beside, or the two halves of the same response
           disagree and a reader has to guess which to believe.
        """
        if self.verified + self.unverified != self.total:
            raise ValueError(
                f"verified ({self.verified}) + unverified ({self.unverified}) must equal "
                f"total ({self.total}); these three are published together and divided by "
                "each other."
            )
        if self.all_verified is True and self.total == 0:
            raise ValueError(
                "all_verified cannot be True with no conditions recorded. That is "
                "`all([]) == True`, the exact defect the source platform shipped "
                "(`all(c['status'] == 'Active' for c in conditions) if conditions else "
                "True`), under which a use case with nothing recorded passed 'All "
                "conditions verified'. Use None: an empty population has no verdict."
            )
        if not self.live and (self.all_verified is not None or self.documented is not None):
            raise ValueError(
                "Neither `documented` nor `all_verified` may carry a verdict when "
                "`live` is False. Nothing was measured, so both are unknown - a False "
                "here would publish a finding about the use case on the strength of a "
                "failed read."
            )
        if self.all_verified is True and self.unverified > 0:
            raise ValueError(
                f"all_verified is True while {self.unverified} condition(s) are "
                "unverified; the summary must agree with the counts beside it."
            )
        if self.all_verified is False and self.unverified == 0 and self.total > 0:
            raise ValueError(
                "all_verified is False while every recorded condition is verified; the "
                "summary must agree with the counts beside it."
            )
        return self


class UseCaseConditionsSummary(BaseModel):
    """Portfolio-wide conditions, for a board that needs one row per use case.

    Separate from `UseCaseConditionsResponse` rather than a list of them, because the
    PORTFOLIO-level `live` / `source` is one fact about one read and must not be restated
    per row - a per-row `live` copied from the same read invites a reader to believe the
    rows were measured independently.
    """

    by_use_case: Dict[str, Dict[str, int]] = Field(
        default_factory=dict,
        description=(
            "uc-id -> {total, verified, unverified}. Only use cases WITH conditions appear - "
            "this store cannot enumerate the registry, so an entry of {total: 0} for every "
            "other use case would be a claim about a population it never saw. Absence from "
            "this map means 'this store holds nothing for that id', NOT 'that use case has "
            "no conditions'; the second question is answered by joining against the registry."
        ),
    )
    use_cases_with_conditions: int = Field(default=0, ge=0)
    total_conditions: int = Field(default=0, ge=0)
    unparseable_rows: int = Field(
        default=0,
        ge=0,
        description=(
            "Stored rows this code could not parse. Published rather than swallowed: a "
            "corrupt row is a GAP in the numbers beside it, and a silent skip would make "
            "an incomplete count look total."
        ),
    )
    live: bool = Field(default=False)
    source: str = Field(default=SOURCE_UNAVAILABLE)
    note: Optional[str] = Field(default=None)
