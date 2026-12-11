"""REQ-09: evidence that somebody IDENTIFIED a use case's security requirements per tier.

THE DEFECT THIS CLOSES IS AN ABSENCE OF EVIDENCE, NOT AN ABSENCE OF DATA, and that
distinction is the whole design. `effective_controls(tier)` already enumerates exactly what a
tier demands - cumulative policies and testing, plus that tier's approver, oversight and
revalidation cadence - and `GovernUseCaseControlPostureService.get_posture` already derives a
per-use-case posture from it. Neither persists anything.

REQ-09's own recorded reason says why that is not enough, and it is worth quoting because it
is the sentence that shaped this module:

    "What a tier DEMANDS is not evidence that somebody IDENTIFIED it, and grading the demand
     would pass every use case of that tier identically."

So the requirement could not be closed by wiring the available signal. Wiring
`effective_controls` would have made every Tier 2 use case report `met` for the same reason -
converting an ungraded control into a permanent pass, which is the exact defect the whole
gate port exists to remove. It needed a new ARTEFACT: a record that a named person looked at
this use case's control set and confirmed it.

THE SAME SHAPE AS THE TIER RECORD, DELIBERATELY. `UseCaseTierRecord` closed REQ-07 by the
identical move - the gate stopped grading `risk_score` (arithmetic) and started reading a
signed record (ten factors, an approver, a date). REQ-07 and REQ-09 had ONE defect between
them: **a gate grading a COMPUTATION where it should read an ATTESTATION.** This module is
that pattern applied a second time, which is the argument for treating it as a reusable
primitive rather than two one-offs.

AND IT NEEDS NO NEW VERDICT KIND, which is the result worth noticing. The obvious design
reached for `NOT_IDENTIFIED` and `SUPERSEDED` as new `UnmeasurableKind` members. Both are
wrong, because neither state is unmeasurable:

    "nobody identified the requirements"   -> a MEASURED absence  -> UNMET
    "identified, but at a superseded tier" -> a MEASURED mismatch -> UNMET

That matters beyond tidiness. REQ-09 can now report `met` from real evidence AND `unmet` from
a measured absence, which is the standing rule for when a requirement counts as closed -
"wiring something that can only ever abstain is not progress, and wiring something that can
only ever pass is the defect this port removes". It is the first of the three supposedly
unwireable requirements to become genuinely wireable.

TWO WAYS AN ATTESTATION GOES STALE, AND BOTH MUST INVALIDATE IT. This is the part a simpler
model would miss:

  1. The use case's TIER CHANGED. Requirements identified at Tier 2 say nothing about what
     Tier 4 demands, and a Tier 4 use case carrying a Tier 2 attestation is worse than one
     carrying none - it looks satisfied.
  2. What that tier DEMANDS CHANGED. The control set is methodology, and methodology is
     revised. An attestation made against an older control set has not been checked against
     the current one.

`tier_at_identification` and `control_set_fingerprint` carry those two facts, and the
evaluator compares BOTH against today's values rather than trusting a stored boolean. A
stored `is_current` flag could not know that the methodology moved after it was written -
the same reasoning that makes REQ-07 derive factor coverage from the live `FACTOR_IDS`
instead of a record's own `provisional` flag.
"""

from __future__ import annotations

import hashlib
from datetime import datetime
from typing import Dict, List, Optional

from pydantic import BaseModel, ConfigDict, Field, field_validator

from models.govern_use_case_tiering import RiskTier, effective_controls

#: DynamoDB partition for these attestations. A SEPARATE partition from the tier record and
#: the tier proposal, for the same reason those two are separate from each other: the
#: strongest available guarantee that one artefact is never read as another is that the Query
#: which loads one cannot see the other.
PK_USE_CASE_SECURITY_REQUIREMENTS = "USECASE_SECURITY_REQUIREMENTS"


def control_set_fingerprint(tier: RiskTier) -> str:
    """A stable digest of what this tier DEMANDS today.

    Over the control ids AND their labels AND the approver, oversight and revalidation
    strings - because a revision that renames nothing but changes a cadence still changes
    what was supposed to be identified, and an attestation made before it has not been
    checked against it.

    DERIVED FROM `effective_controls`, never from a parallel table. That function resolves
    the two CUMULATIVE dimensions (policies and testing accumulate from Tier 1 up; approver,
    oversight and revalidation come from the tier alone), and its own docstring records that
    reading the table as five independent rows is a defect which would publish a Tier 4 use
    case as needing one control instead of all of them. Re-deriving the cumulation here would
    be a second implementation of exactly that trap.
    """
    cs = effective_controls(tier)
    parts: List[str] = [
        f"tier:{int(cs.tier)}",
        f"approver:{cs.approver}",
        f"oversight:{cs.oversight}",
        f"revalidation:{cs.revalidation}",
    ]
    for group_name in ("policies", "testing"):
        for item in getattr(cs, group_name, None) or []:
            parts.append(
                f"{group_name}:{getattr(item, 'id', '')}:{getattr(item, 'label', '')}"
            )
    return hashlib.sha256("|".join(parts).encode("utf-8")).hexdigest()[:12]


class SecurityRequirementsAttestationRequest(BaseModel):
    """The POST body. The server supplies the tier, the control set and the date.

    `extra="forbid"` plus the named refusals below are two layers on one rule, and the rule
    is the same one `TierAssignmentRequest` enforces: a caller who could name the tier would
    be naming the control set, the approver ladder and the revalidation cadence with it,
    because all three follow from the tier. Here it is worse - a caller who could name the
    control set could attest to a set of requirements that is not the one their tier demands,
    which is an attestation to the wrong thing that reads exactly like a correct one.
    """

    model_config = ConfigDict(extra="forbid")

    identified_by: str = Field(
        min_length=1,
        description=(
            "Who confirmed that this use case's security requirements were identified. "
            "Required and may not be blank. The tier's own control set names WHO should sign "
            "at each tier, and the methodology route publishes it."
        ),
    )
    #: Optional, recorded verbatim. Not graded - a rationale nobody reads is not a control,
    #: and grading free text would invite a sentence written to pass.
    rationale: Optional[str] = Field(None, max_length=4000)
    #: Which of the demanded controls the identifier confirmed, by id. OPTIONAL and
    #: deliberately NOT required to be complete: a partial confirmation is a real state and
    #: refusing it would push an assessor to claim completeness they do not have. The
    #: evaluator reports coverage from this against the live control set.
    controls_confirmed: List[str] = Field(default_factory=list)
    actor: Optional[str] = Field(
        None,
        description=(
            "Overwritten by the route with `audit_actor(...)` when that resolves to a real "
            "principal. Present so the dev-auth path still carries an attributable submitter."
        ),
    )

    @field_validator("identified_by")
    @classmethod
    def _identifier_is_not_blank(cls, value: str) -> str:
        """`min_length=1` IS NOT ENOUGH, and I found that by probing rather than by reading.

        `min_length=1` counts characters, so `"  "` passes it - a two-space identifier would
        have been stored as a signature, and `is_current_for` would then report an
        attestation nobody made as current. `TierAssignmentRequest` carries the same explicit
        validator for the same reason ("a tier recorded with no approver is not evidence of
        an approval"), which is the tell that the constraint is not expressible as a length.
        """
        if not value.strip():
            raise ValueError(
                "identified_by must name a person or a body. An attestation with a blank "
                "identifier is not evidence that anybody identified anything, and it would "
                "satisfy REQ-09 while meaning nothing."
            )
        return value.strip()


class SecurityRequirementsAttestation(BaseModel):
    """A SIGNED statement that this use case's per-tier security requirements were identified.

    NO `extra="forbid"`, matching `UseCaseTierRecord` and for the same reason: this is
    server-constructed and then rehydrated from storage, so forbidding extras costs forward
    compatibility and buys nothing. A field added and later rolled back would otherwise turn
    every stored row into an unparseable one.

    AND NO STRICT COMPLETENESS VALIDATOR, deliberately, which is a lesson from earlier today.
    `UseCaseTierRecord` requires all ten factor keys, so adding a factor to the methodology
    would make every stored record fail to parse - and because `_from_item` returns None on a
    parse failure, the row would VANISH, logged as "unparseable". A control set is revised
    more often than a factor set, so a validator demanding today's control ids would be an
    even sharper version of that hazard. Staleness is DETECTED by comparing fingerprints, not
    enforced by refusing to load.
    """

    use_case_id: str
    #: The tier this identification was made AT. Load-bearing: an attestation made at Tier 2
    #: says nothing about what Tier 4 demands.
    tier_at_identification: RiskTier
    tier_label_at_identification: str
    #: What that tier demanded WHEN the attestation was made. Compared against today's.
    control_set_fingerprint: str
    #: The control ids the identifier confirmed. May be a subset; coverage is derived.
    controls_confirmed: List[str] = Field(default_factory=list)
    #: How many controls the tier demanded at the time, so a stored row can report its own
    #: coverage even if the methodology has since moved.
    controls_demanded_at_identification: int = 0
    identified_by: str = Field(
        min_length=1,
        description="Who confirmed it. Required; a blank identifier is refused.",
    )
    identified_at: datetime = Field(
        description="When. Required, stamped by the server, no default."
    )
    recorded_by: str = Field(
        description=(
            "The authenticated actor who submitted it. SEPARATE from `identified_by`: the "
            "person who signs off a Tier 4 control set is routinely not the person typing, "
            "and collapsing them would fabricate an approval."
        )
    )
    rationale: Optional[str] = None

    def is_current_for(self, tier: Optional[RiskTier]) -> bool:
        """Does this attestation still speak to `tier` as the methodology stands NOW?

        Both staleness axes, checked live rather than read off a stored flag:
          * the use case's tier must be the tier this was identified at, and
          * what that tier demands must not have changed since.

        A METHOD rather than a stored `is_current` boolean, because a stored copy written
        before a methodology revision cannot know the revision happened - the same argument
        that makes REQ-07 derive factor coverage from the live factor set.
        """
        if tier is None or tier != self.tier_at_identification:
            return False
        return self.control_set_fingerprint == control_set_fingerprint(tier)


class SecurityRequirementsStoreSnapshot(BaseModel):
    """One read of the attestation store. Tri-state `source`, `live` only for `dynamodb`.

    Same contract as `TierStoreSnapshot`: `dynamodb` (the table answered), `memory` (no table
    is CONFIGURED, so this process's dict IS the store), `unavailable` (a table is configured
    and the call FAILED). A boolean cannot carry those three, and collapsing the last two
    reports an absent setting as an outage.

    It matters here as much as for tiers: an unreadable store must report READ_FAILED rather
    than "nobody has identified any security requirements", which is a believable and
    completely wrong answer about every use case at once.
    """

    attestations: Dict[str, SecurityRequirementsAttestation] = Field(default_factory=dict)
    unparseable: int = 0
    source: str
    live: bool
