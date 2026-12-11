"""The six-domain evidence taxonomy for a governed use case, and its three-state status.

WHAT THIS IS A PORT OF, AND THE ONE THING THAT WAS DELIBERATELY NOT PORTED
--------------------------------------------------------------------------
Ported from the AI Trust platform's `evaluation-ui/src/pages/UseCaseLifecycle.js`, whose
per-use-case `evidence` array is the per-stage artifact map this module follows: each item
carries an `id`, a `name`, a `stage`, a `type`, a `source` and an `artifact`, and the
`source` encodes provenance as the literal `'Manual'` or `'Auto -- <engine>'` (measured in
that file: 35 items across 6 use cases, 9 of them `'Manual'`, the rest naming one of
sixteen engines). That provenance encoding is kept, as a structured pair rather than as a
formatted string - see `EvidenceProvenance` and `provenance_label`.

WHAT WAS NOT PORTED IS THE STATUS MODEL, and that is the whole point of this file.

The source grades every item into one of TWO states. Counted over that file: 35
`'Collected'` and 6 `'Collecting'`. There is no third value, and the consequence is that
the two sentences

    "AVA cannot produce this evidence at all"
    "AVA can produce this evidence and nobody has done it yet"

are the same string. They are not the same fact, and they do not go to the same person. The
first is a platform gap and belongs to whoever builds the platform; the second is
outstanding work and belongs to whoever owns the use case. Collapsing them makes every
platform gap look like somebody's unfinished task, which is both unfair and unactionable -
a reader cannot tell which of the two they are looking at, so the only safe reading of
`'Collecting'` is the flattering one.

So the status here is THREE-VALUED - `collected` / `collectable` / `not-collectable` - and
`not-collectable` is MANDATORY-REASONED. It is the member the source platform does not
have, and adding it is the reason this port is worth having.

WHY THE KIND VOCABULARY IS SHARED WITH THE GATE ENGINE RATHER THAN REINVENTED
-----------------------------------------------------------------------------
`models/govern_use_case_gates.py` already faced this exact problem one surface over: its
requirement verdict is three-valued (`met` / `unmet` / `unmeasurable`) and it carries an
`UnmeasurableKind` enum recording WHY a thing could not be measured, on the stated grounds
that each distinct problem needs a distinct fix. (This said "six different problems need six
different fixes" until 2026-12-01, by which date the gate enum held NINE - `NOT_APPLICABLE`
arrived with REQ-19's wiring and `NOT_TIERED` / `TIER_UNSIGNED` with REQ-07's rewiring - and
ELEVEN on 2026-12-02, when `NOT_DECLARED` and `NOT_DURABLE` were split out of `READ_FAILED`.
Note that this parenthetical has now been WRONG TWICE, each time within a day, which is the
argument against writing the count down at all: the enum's own docstring deliberately states
no count for exactly this reason; `len(list(...))` is the predicate.) An evidence item that
cannot be
produced and a requirement that cannot be measured are the same underlying condition
reported on two surfaces, so `EvidenceGapKind` MIRRORS `UnmeasurableKind` value for value
and adds only what this surface genuinely needs (`JOIN_NOT_WIRED`). THE MIRRORING IS
ASSERTED BY `tests/test_govern_use_case_evidence.py::
test_the_gap_kind_vocabulary_mirrors_the_gate_engines`, in BOTH directions - a kind added
to either enum fails it - so the two cannot drift into describing the same platform gap
with two different words.

(This line read "The gates test asserts the mirroring" until 2026-11-25, which pointed at
the wrong file: `test_govern_use_case_gates.py` contains ZERO references to
`EvidenceGapKind`. The assertion was real and the pointer was not, which is the worse of
the two failures - a reader who goes looking and finds nothing has to work out whether the
gate is missing or the pointer is, and a reader who does not go looking is reassured by a
citation to nothing.)

EVIDENCE IS PER LIFECYCLE STAGE, AND AN EMPTY LIST IS SOMETIMES THE RIGHT ANSWER
-------------------------------------------------------------------------------
`models/govern_use_case_lifecycle.py` owns the 14-stage axis and its three bands, and this
module keys every item's expectation off it rather than restating the stages. The source
platform's own evidence arrays tag items with exactly seven stage names - Submitted, Risk
Assessed, Evaluated, Reviewed, Approved, Onboarding, Deployed - and tag NOTHING to its
pre-governance band. That is correct and this module makes it explicit: a use case in
Ideation, Prototype or Prove Value has attested nothing because nothing is yet asked of it,
so an empty evidence list there is the RIGHT answer and must not be rendered as a gap.

`StageExpectation` therefore has three members, and `gap_count` counts only items that are
EXPECTED and not collected. The failure this prevents is the one the source platform
already has in its own UI: its detail view computes `stageIdx` against a nine-item stage
list, so a pre-governance use case yields `-1` and every checklist row renders as not-done
- a card that has done nothing wrong displayed as a card that has failed everything.

NO FABRICATED DIGEST. THIS IS THE LOAD-BEARING REFUSAL IN THIS MODULE.
----------------------------------------------------------------------
The source platform's `components/DocumentGenerator.js` emits an evidence package whose
header reads `Integrity Hash (SHA-256): <64 hex chars>` under the sentence "This document
is tamper-evident. Any modification invalidates the integrity hash." The value is
`crypto.getRandomValues(new Uint8Array(32))` - cryptographically strong randomness, bearing
no relationship whatsoever to the bytes it claims to authenticate. It is regenerated on
every render, so the same document hashes differently twice and a modified document hashes
no differently than an unmodified one. The claim is exactly inverted: the field cannot
detect tampering and its presence invites a reader to stop looking for something that can.

A false assurance inside a compliance artifact is worse than a missing one, because it is
load-bearing in the reader's decision not to verify. `content_sha256` below is therefore a
REAL SHA-256 over the canonical serialization of the items actually published, computed by
`content_digest()`, which any reader can recompute from the response body. Its field
description states precisely what that does and does not establish - it detects alteration
of this payload between production and reading, and it is NOT a tamper-evident seal,
because the digest travels in the same unsigned document as the content it covers.

EVERY COUNT CARRIES ITS COVERAGE STORY
--------------------------------------
`DomainEvidence.coverage_note` is non-optional and asserted non-empty. A collected-count of
zero with no explanation is the defect this repo keeps having to remove: it reads as a
measured absence when it is usually an unasked question. A read that was DENIED or errored
produces a `collectable` item carrying `READ_FAILED` and the masked error - never a
`collected` count of zero - and the denial note distinguishes an IAM gap from a
service-level refusal, because `services/govern_assurance_reads.classify_read_error` already
makes that split and it needs different remedies.
"""

from __future__ import annotations

import hashlib
import json
from dataclasses import dataclass
from enum import Enum
from typing import Dict, List, Optional, Tuple

from pydantic import BaseModel, Field

# IMPORTED, NOT REDECLARED. See the module docstring: the gate engine's `UnmeasurableKind`
# is the same vocabulary for the same condition on a neighbouring surface, and
# `EvidenceGapKind` mirrors it value for value so one platform gap cannot acquire two names.
from models.govern_use_case_gates import UnmeasurableKind
from models.govern_use_case_lifecycle import (
    LIFECYCLE_STAGES,
    PRE_GOVERNANCE_STAGES,
    TERMINAL_STAGES,
    LifecycleStage,
    position_of,
)

# ──────────────────────────── the status vocabulary ────────────────────────────


class EvidenceStatus(str, Enum):
    """The three states an evidence item can be in. NEVER two.

    The source platform has `'Collected'` and `'Collecting'` and nothing else, so
    "the platform cannot produce this" and "nobody has produced this yet" are one string
    there. They are separated here because they are different facts with different owners.
    """

    #: A real artifact was read from a real source. `observed` and `source` are both set.
    COLLECTED = "collected"
    #: AVA holds a signal that can produce this and it has not produced it: the read was
    #: not requested, or failed, or answered with an empty population, or the join between
    #: two readable signals has not been built. OUTSTANDING WORK, not a platform gap.
    COLLECTABLE = "collectable"
    #: AVA holds no signal that could produce this item for a use case. A PLATFORM GAP, and
    #: `reason` is mandatory - it names what is missing so somebody can decide to build it.
    NOT_COLLECTABLE = "not-collectable"


class EvidenceGapKind(str, Enum):
    """WHY an item is not `collected`. Different kinds need different fixes.

    EVERY `UnmeasurableKind` VALUE IS MIRRORED HERE VALUE FOR VALUE (this said "the first six"
    before a seventh was added),
    deliberately, so the gate surface and this surface describe one platform gap with one
    word. `tests/test_govern_use_case_evidence.py` asserts that every `UnmeasurableKind`
    value appears here; adding a kind there without adding it here fails that gate.
    """

    #: No AVA field, table or API could produce this item for a use case at all. The only
    #: kind that maps to `NOT_COLLECTABLE`; everything else is outstanding work.
    NO_SIGNAL = "no-signal"
    #: The signal exists but its read was not requested (it is billable or a slow fan-out).
    NOT_REQUESTED = "not-requested"
    #: The read was attempted and did not answer. Carries the masked error.
    READ_FAILED = "read-failed"
    #: MIRRORS `UnmeasurableKind.NOT_DECLARED`, added 2026-12-02. The read SUCCEEDED and the
    #: INPUT the item needs was NEVER DECLARED. Nobody answered the question, so there is no
    #: denominator - and crucially NOTHING IS BROKEN.
    #:
    #: DISTINCT FROM `READ_FAILED`, WHICH IS WHY IT EXISTS AT ALL. `read-failed` is the kind
    #: an engineer triages first, because it says a store is broken; using it for an omission
    #: sends somebody to the wrong surface entirely, and it pollutes the one signal that would
    #: surface a real integration defect. The gate engine has the worked instance: REQ-18
    #: graded an undeclared `regulatory_frameworks` as `read-failed` and a census of
    #: `read-failed` across the estate then concluded the opposite of the truth.
    #:
    #: EMPHATICALLY DISTINCT FROM `NO_POPULATION`, and this is the load-bearing half. That one
    #: is an ASSESSED "none apply" - a COMPLETED governance step, read successfully off a
    #: declaration somebody made. This is an OMISSION, with no assessment behind it. Letting
    #: an unanswered question read as a finished assessment is the source platform's own
    #: defect, recorded as "the absence of the mapping is read as the absence of the
    #: obligation", and collapsing the two here would reintroduce it on this surface.
    #:
    #: COLLECTABLE: the operator closes it by declaring the field. It is outstanding work on
    #: the use case, so it belongs on the owner's list and NOT in `NOT_COLLECTABLE_KINDS`.
    NOT_DECLARED = "not-declared"
    #: MIRRORS `UnmeasurableKind.NOT_DURABLE`, added 2026-12-02. Every part of the item IS
    #: satisfied, and the evidence sits in a PROCESS-MEMORY FALLBACK that dies on restart and
    #: differs per worker - so it cannot be re-read later.
    #:
    #: NEVER `collected`, which is the tempting answer since everything is satisfied. An
    #: evidence item a reviewer cannot go back and read is not evidence; `content_sha256`
    #: above is the same refusal applied to the package as a whole.
    #:
    #: DISTINCT FROM `READ_FAILED`: the read worked perfectly. What failed is DURABILITY, and
    #: the remedy is to configure a real store rather than to retry or grant an IAM action.
    #: Distinct from `PARTIAL_COVERAGE` too - no part of the population is missing, so no
    #: count here is a floor.
    #:
    #: COLLECTABLE: the PLATFORM closes it by configuring a durable store. Deliberately not in
    #: `NOT_COLLECTABLE_KINDS` even though today's artefact is unreproducible - see that set's
    #: own comment.
    NOT_DURABLE = "not-durable"
    #: The record's scores are all still the model default, so reading them as an
    #: assessment would report arithmetic on untouched defaults as somebody's judgement.
    UNSCORED_DEFAULTS = "unscored-defaults"
    #: The read answered for only part of the population, so any count is a floor.
    PARTIAL_COVERAGE = "partial-coverage"
    #: The read succeeded and the population is EMPTY. Distinct from PARTIAL_COVERAGE
    #: (which has a measured part) and emphatically distinct from COLLECTED: a use case
    #: with no attributed agent has not evidenced "a guardrail is attached", it has no
    #: agent to attach one to.
    NO_POPULATION = "no-population"
    #: NEW ON THIS SURFACE, and the reason this enum is not simply `UnmeasurableKind`.
    #: BOTH SIDES of the join exist and are readable; nothing joins them. This is neither
    #: a product gap (the signals are there) nor an unasked read (asking would not help) -
    #: it is code nobody has written, and it is the cheapest class of gap to close, so
    #: filing it under NO_SIGNAL would hide the most actionable finding on the surface.
    JOIN_NOT_WIRED = "join-not-wired"
    #: MIRRORS `UnmeasurableKind.NOT_APPLICABLE`, added 2026-12-01 with REQ-19's wiring.
    #: The obligation DOES NOT ATTACH to this use case, assessed from a declaration that was
    #: actually made - so there is nothing to collect, and that is not the same as being
    #: unable to collect it.
    #:
    #: ADDED BECAUSE THE VOCABULARY GATE DEMANDED IT, and the gate was right: adding a kind
    #: to the gate engine without adding it here is how "the readiness strip and the evidence
    #: package come to call the same thing two things". No evidence item carries this kind
    #: today; the member exists so that when one does, both surfaces use one word for it.
    NOT_APPLICABLE = "not-applicable"
    #: MIRRORS `UnmeasurableKind.NOT_TIERED`, added 2026-12-01 with REQ-07's rewiring.
    #: No tier record and no proposal exist, so the Risk domain's "2.2 - Tier record with its
    #: ten factor scores, approver and date" has nothing behind it at all.
    #:
    #: COLLECTABLE, and it is the single most collectable gap on this surface: the ten
    #: factors are published by the methodology route and scoreable in the Plan workflow.
    NOT_TIERED = "not-tiered"
    #: MIRRORS `UnmeasurableKind.TIER_UNSIGNED`. A proposal carries all ten factor scores and
    #: a date; the approver is missing, which is precisely the third of the three things the
    #: evidence taxonomy requires. So the artefact is two-thirds assembled, and saying so is
    #: more useful than reporting it as absent.
    #:
    #: COLLECTABLE for the same reason - signing it is work somebody can do.
    TIER_UNSIGNED = "tier-unsigned"


#: The kinds that mean NOT_COLLECTABLE - TWO now, and the pair is worth reading together.
#: `status_for_kind` enforces the mapping so no collector has to remember it.
#:
#: This said "Exactly one, so the mapping is a property rather than a convention". It is still
#: a property; the set is simply no longer a singleton. `NOT_APPLICABLE` joins `NO_SIGNAL`
#: because both mean "this item will never be collected" - which is what the STATUS
#: communicates for planning - while differing entirely in WHY, which is what the KIND
#: communicates. `NO_SIGNAL` is a product gap somebody could close; `NOT_APPLICABLE` is work
#: nobody should do. Collapsing them would put an inapplicable item on a backlog, and
#: mapping `NOT_APPLICABLE` to COLLECTABLE would do exactly that.
#:
#: STILL TWO AFTER 2026-12-02's `NOT_DECLARED` / `NOT_DURABLE`, and `NOT_DURABLE` is the one
#: worth arguing about, so the argument is recorded rather than left to be rediscovered. It is
#: tempting to add, because today's artefact genuinely cannot be re-read - but the test for
#: membership here is "no work closes this", and configuring a durable store closes it. Adding
#: it would file a one-line configuration change alongside the product gaps nobody can close,
#: which is the same mistake as filing `JOIN_NOT_WIRED` under `NO_SIGNAL`. `NOT_DECLARED` is
#: not close to belonging: somebody declaring the field closes it.
NOT_COLLECTABLE_KINDS: frozenset = frozenset(
    {EvidenceGapKind.NO_SIGNAL, EvidenceGapKind.NOT_APPLICABLE}
)


def status_for_kind(kind: Optional[EvidenceGapKind]) -> EvidenceStatus:
    """The status a gap kind implies. The single place this mapping is decided.

    `None` -> COLLECTED, anything in `NOT_COLLECTABLE_KINDS` -> NOT_COLLECTABLE, everything
    else -> COLLECTABLE. TOTAL OVER THE ENUM BY CONSTRUCTION - the final `return` is the
    default arm, so a new kind lands on COLLECTABLE (outstanding work) rather than on a
    missing-key error or on a silent platform gap. That default is the right-way-round one:
    over-reporting work is recoverable, telling somebody a platform cannot do a thing it can
    is not.
    (This line named `NO_SIGNAL` as the sole not-collectable kind until 2026-12-02, which went
    stale when `NOT_APPLICABLE` joined the set on 2026-12-01 - a count in prose has no alarm
    on it, so the set is now cited instead of its members.)

    Derived rather than passed in, because a collector that could choose its own status
    independently of its kind is a collector that can report a platform gap as outstanding
    work (or the reverse) by typo.
    """
    if kind is None:
        return EvidenceStatus.COLLECTED
    if kind in NOT_COLLECTABLE_KINDS:
        return EvidenceStatus.NOT_COLLECTABLE
    return EvidenceStatus.COLLECTABLE


class EvidenceProvenance(str, Enum):
    """Who or what produced the item. The source platform's `'Manual'` / `'Auto -- X'`.

    Structured as a pair (`provenance` + `collector`) rather than carried as the source's
    single formatted string, so a consumer can filter on "everything a human attested"
    without parsing a prefix. `provenance_label` renders the source's spelling back for a
    reader who wants it.
    """

    #: A named AVA engine read it. `collector` names that engine and is MANDATORY.
    AUTO = "auto"
    #: A person attested it. `collector` names the attestation surface, where one exists.
    MANUAL = "manual"


class EvidenceScope(str, Enum):
    """What the item is actually a fact ABOUT. Published so it cannot be over-read.

    THIS FIELD EXISTS BECAUSE OF A NEAR-MISS THE GATE ENGINE DOCUMENTS. Several genuinely
    collectable facts here - CloudTrail validation, AWS Artifact's report catalog, the
    GuardDuty finding list - are properties of the ACCOUNT, not of one use case. They are
    real evidence and worth publishing, but an account-scoped `collected` rendered in a
    per-use-case package reads as "this use case has been assured", which it is not. The
    gate engine solved the same problem for REQ-26 by stating the scope inside the observed
    string; stating it as a field instead means a renderer can enforce it.
    """

    #: A fact about this use case, read through a per-use-case join.
    USE_CASE = "use-case"
    #: A fact about the account or region this use case runs in. True of every use case in
    #: the account equally, so it evidences the environment, not the use case.
    ACCOUNT = "account"


class StageExpectation(str, Enum):
    """Whether this item is expected of the use case AT THE STAGE IT HAS REACHED.

    Three members, not two, and the third is not padding: a terminal stage has no pipeline
    position (`position_of` returns None for Suspended and Decommissioned, because they are
    outcomes rather than steps) and an ungoverned use case has no stage at all, so for both
    of those the expectation is genuinely unknown rather than negative. Reporting unknown as
    `NOT_EXPECTED` would quietly excuse every retired use case from ever having evidenced
    anything, which is the opposite of what a retirement review needs.
    """

    #: The use case has reached the stage that attests this item, so a non-collected item
    #: here is a GAP and is counted as one.
    EXPECTED = "expected"
    #: The use case has not yet reached that stage. A non-collected item here is CORRECT
    #: and is NOT counted as a gap. This is the member that makes an empty evidence list at
    #: a pre-governance stage readable as "nothing is asked yet" instead of "nothing done".
    NOT_EXPECTED_YET = "not-expected-yet"
    #: No pipeline position to compare against - a terminal stage, or no lifecycle record.
    EXPECTATION_UNKNOWN = "expectation-unknown"


# ──────────────────────────── the six domains ────────────────────────────


class EvidenceDomain(str, Enum):
    """The six evidence domains, in the operator's own order."""

    PURPOSE = "purpose"
    RISK = "risk"
    CONTROL = "control"
    OVERSIGHT = "oversight"
    RESILIENCE = "resilience"
    ASSURANCE = "assurance"


#: The domain axis in order. Every grouping below is DERIVED from this tuple rather than
#: retyped, which is the property that stops a seventh domain being added to one list and
#: forgotten in another - the failure mode the source platform has with its stage list.
EVIDENCE_DOMAINS: Tuple[EvidenceDomain, ...] = (
    EvidenceDomain.PURPOSE,
    EvidenceDomain.RISK,
    EvidenceDomain.CONTROL,
    EvidenceDomain.OVERSIGHT,
    EvidenceDomain.RESILIENCE,
    EvidenceDomain.ASSURANCE,
)

#: Clause references, VERBATIM as the operator wrote them, including the ranges. These are
#: the audit hook: a reviewer reads a clause number off a policy document and expects to
#: find that exact string here, so a range is NOT expanded into its members (expanding
#: "2.13-2.15" into three clauses would silently assert that the policy has three separate
#: obligations where it states one) and nothing is renumbered or reordered.
DOMAIN_CLAUSES: Dict[EvidenceDomain, Tuple[str, ...]] = {
    EvidenceDomain.PURPOSE: ("2.1",),
    EvidenceDomain.RISK: ("2.2",),
    EvidenceDomain.CONTROL: ("2.3", "2.5-2.8", "2.11"),
    EvidenceDomain.OVERSIGHT: ("2.3", "2.4", "2.12", "2.16"),
    EvidenceDomain.RESILIENCE: ("2.10", "2.11"),
    EvidenceDomain.ASSURANCE: ("2.9", "2.13-2.15"),
}

#: What the evidence in each domain IS, in the operator's own words. Carried as data rather
#: than left in a docstring so `GET /evidence/taxonomy` can publish it.
DOMAIN_DEFINITIONS: Dict[EvidenceDomain, str] = {
    EvidenceDomain.PURPOSE: (
        "Purpose and permitted actions in the registry record; default-deny policies and "
        "their denials."
    ),
    EvidenceDomain.RISK: "Tier record with its ten factor scores, approver and date.",
    EvidenceDomain.CONTROL: (
        "Policy decisions, guardrail interventions, approval records."
    ),
    EvidenceDomain.OVERSIGHT: (
        "Traces, online evaluation scores, KRI reports to the committee."
    ),
    EvidenceDomain.RESILIENCE: (
        "Records of tested stops; GuardDuty findings and the response to each."
    ),
    EvidenceDomain.ASSURANCE: (
        "Test results, validated CloudTrail digests, AWS Artifact reports."
    ),
}


# ──────────────────────────── source naming ────────────────────────────

#: `source` for an item nothing in AVA can produce. A sentinel string rather than None so
#: the field is always readable on the wire, and so the catalog can assert that every spec
#: carrying it also carries a `gap_reason`. Mirrors `SIGNAL_NONE` in the gate model.
SOURCE_NONE = "not-collectable:no-ava-signal"

# The wired sources, named as THE READ THAT PRODUCES THEM rather than as a feature name, so
# a reader can go and re-run the measurement that produced an item. Same convention as the
# gate model's SIGNAL_* constants.
SOURCE_PLAN_RECORD = "prioritization-table:UseCaseScopeResolver.governance_map"
SOURCE_PLAN_SCORES = "prioritization-table:UseCase.scores (every sub-score vs the default)"
SOURCE_AGENT_TAG = "aws-resource-tag:ava:use-case-id (fleet GetAgent + ListTagsForResource)"
SOURCE_FLEET_GUARDRAIL = "fleet:GetAgent.guardrailConfiguration per attributed agent"
SOURCE_CONTROL_AUDIT = (
    "govern-audit:GovernControlAuditService.feed CONTROL_ACTION rows, dry_run=false"
)
SOURCE_CLOUDTRAIL_VALIDATION = (
    "cloudtrail:describe-trails LogFileValidationEnabled (account/region scope)"
)
SOURCE_CLOUDTRAIL_DIGEST = (
    "cloudtrail:get-trail-status LatestDigestDeliveryTime (account/region scope)"
)
SOURCE_GUARDDUTY = "guardduty:list-findings + get-findings (account/region scope)"
SOURCE_ARTIFACT = "artifact:list-reports (account scope)"
SOURCE_TIERING = "govern-use-case-tiering:tier record for this use case"

# The FOUR sources behind a `JOIN_NOT_WIRED` item. Named as the read they WOULD be, with
# what is missing stated, so the taxonomy can publish a buildable gap as buildable rather
# than filing it with the platform gaps it does not resemble.
#
# THEY SPLIT INTO TWO SHAPES AND THE DIFFERENCE IS WORTH KEEPING. The first two have both
# sides readable and NO JOIN WRITTEN ANYWHERE - the hop itself is the missing code. The last
# two (added 2026-11-29) have the join ALREADY BUILT and read by another surface; what is
# missing is a collector in `services/govern_use_case_evidence_service.py` that calls it.
# Both shapes are the same KIND - a local code change, not a product gap - which is why they
# share `JOIN_NOT_WIRED` rather than acquiring a seventh word for the same condition.
SOURCE_DENY_POLICY_JOIN = (
    "iam:GetRolePolicy AvaModelGovernanceDeny per attributed agent's execution role "
    "(agent -> role hop not built)"
)
SOURCE_TRACE_JOIN = (
    "agentcore-spans:AgentTrace.agent_id -> fleet agent_name -> ava:use-case-id "
    "(name-based hop not built)"
)
#: SPELLED IDENTICALLY to `models/govern_use_case_gates.py:518`'s REQ signal, deliberately.
#: The gate surface already reads this join; two spellings of one read is how two surfaces
#: come to disagree about whether it exists, which is the defect this correction removes.
SOURCE_EVAL_RUN_SCOPE = (
    "evaluations:EvalRun.scope_use_case_id -> EvaluationStore.runs_for_use_case"
)
#: Likewise identical to `models/govern_use_case_gates.py:578` (REQ-17) and `:639` (REQ-20).
SOURCE_APPROVAL_SCOPE = (
    "approval-requests:scope_use_case_id -> GovernUseCaseApprovalService.get_approvals"
)

#: The engine names published as `collector` when provenance is AUTO. The source platform
#: writes these into its `source` field as `'Auto -- Risk Engine'`; these are the AVA reads
#: that actually exist, named the same way.
COLLECTOR_PLAN = "use-case-scope-resolver"
COLLECTOR_FLEET = "govern-fleet-service"
COLLECTOR_CONTROL_AUDIT = "govern-control-audit-service"
COLLECTOR_AUDIT_POSTURE = "govern-audit-posture-service"
COLLECTOR_GUARDDUTY = "govern-guardduty-ai-service"
COLLECTOR_RESILIENCE_ASSURANCE = "govern-resilience-assurance-service"
COLLECTOR_TIERING = "govern-use-case-tiering-service"
#: Named for the four JOIN_NOT_WIRED items: the engine that would collect them once the
#: missing hop (or, for the last two, the missing collector here) exists. Published so the
#: gap names its own future owner.
COLLECTOR_MODEL_ENFORCEMENT = "govern-model-enforcement-service"
COLLECTOR_AGENTCORE = "govern-agentcore-service"
#: The two engines that ALREADY read their join. Named as the owner on the same grounds -
#: a reader who wants the figure can go and call these today, from another surface.
COLLECTOR_EVALUATION_STORE = "evaluation-store"
COLLECTOR_USE_CASE_APPROVALS = "govern-use-case-approval-service"


def provenance_label(
    provenance: Optional[EvidenceProvenance], collector: Optional[str]
) -> Optional[str]:
    """Render the source platform's own spelling: `'Manual'` or `'Auto -- <engine>'`.

    Published BESIDE the structured pair, not instead of it. The source carries only this
    string, so anything ported from its fixtures - or compared against its screenshots -
    needs the same spelling to line up; but a consumer that wants "every item a human
    attested" should filter `provenance`, not parse a prefix off this.
    """
    if provenance is None:
        return None
    if provenance is EvidenceProvenance.MANUAL:
        return "Manual"
    return f"Auto -- {collector}" if collector else "Auto"


# ──────────────────────────── the static catalog ────────────────────────────

# The gap reasons are long on purpose, and several are shared between items. Each one is the
# only place a reader learns why an item the source platform reports as `'Collecting'` is
# reported here as something AVA cannot produce at all, and the whole value of the three-
# state model is that the reason travels with the status. A short "not available" would be a
# shrug wearing a compliance surface's authority.

_NO_PERMITTED_ACTIONS = (
    "The AVA use-case record carries no permitted-actions or allowed-tools field. "
    "`DeclaredGovernance` has nine fields and none of them is a capability grant, and the "
    "two places AVA does model allowed actions are keyed on something else entirely: "
    "`govern_harness_policy`'s allowed-tool list is keyed on harness type and phase, and "
    "`TrustPolicy.allowed_actions` in `models/govern_a2a_trust.py` is keyed on source and "
    "target agent-id PATTERNS (and treats an empty list as 'any'). Neither carries a "
    "use-case reference, so neither can answer what THIS use case is permitted to do."
)

_NO_DENIAL_RECORD = (
    "AVA records no authorization DENIAL of any kind, from any engine. Three separate "
    "surfaces look like they would and do not: the model-enforcement service reads whether "
    "the deny policy is ATTACHED (`iam:GetRolePolicy` per role) and simulates a "
    "counterfactual decision (`iam:SimulatePrincipalPolicy`), neither of which is an "
    "observed denial; nothing in the backend mines CloudTrail for `AccessDenied` events; "
    "and the path-jail violation list has no writer at all, so its endpoint returns "
    "`live=false, source='no-recorder'` by construction. Cedar is the sharpest case - AVA "
    "never calls `IsAuthorized`, and even the decision counts that exist in CloudWatch "
    "carry no principal and no agent dimension because the gateway's authorizerType is "
    "NONE, so TWO join layers are missing there rather than one."
)

# CORRECTED 2026-11-29. THIS CONSTANT WAS CALLED `_NO_APPROVAL_JOIN` AND IT PUBLISHED A
# WORKING JOIN AS STRUCTURALLY IMPOSSIBLE. It read, verbatim:
#
#     "No approval record joins to a use case. `/api/v1/approval-requests` and
#      `services/approval_policy_engine.py` were grepped for `use_case`, `use-case`,
#      `useCase` and `scope_use_case`: zero hits in both. An approval row is keyed on
#      `request_id` and attributes to `resource_kind` plus an opaque per-kind `resource_id`
#      ... So a committee decision cannot be attributed here ..."
#
# The quoted grep result is the half that fails first, and it is quoted here rather than
# summarised because the next author's instinct is to re-derive the claim from its own
# stated method. Re-run against this commit: `/api/v1/approval-requests` DECLARES
# `scope_use_case_id` (`api/routes/approval_requests.py:208`), REQUIRES it on
# `POST /{id}/attribute` (`:246`) and WRITES it (`:816`, `:840`, with the prior value kept
# in `attribute_history`). The `approval_policy_engine.py` half of the old grep IS still 0
# and is now beside the point: the attribution lives on the REQUEST, not on the rule that
# decided it, so the engine's (kind, resource_id, action) keys were never the join.
#
# The gate engine moved first and this surface did not follow, which is the whole defect:
# `models/govern_use_case_gates.py:578` (REQ-17) and `:639` (REQ-20) have named
# `GovernUseCaseApprovalService.get_approvals` as their signal since before this correction,
# while `_NO_APPROVALS_JOIN` sits at `:259` of that same file DEFINED AND UNREFERENCED. So
# the evidence taxonomy was the last place in the backend still publishing the retraction's
# subject as a fact - and unlike the gate table, it is rendered.
#
# The renaming is deliberate. A constant literally named "no approval join" is the artefact
# the next author reads and restates; leaving the name while fixing the string would have
# left the false claim in the identifier.
_APPROVAL_JOIN_NOT_COLLECTED = (
    "Both sides of this exist, the join across them is BUILT, and this surface does not "
    "call it yet. `RequestCreate.scope_use_case_id` is declared on "
    "`/api/v1/approval-requests`, is REQUIRED (not merely accepted) on "
    "`POST /{id}/attribute`, and is written SPARSELY onto the row - an unattributed "
    "decision carries no key at all rather than `\"\"` or NULL. "
    "`GovernUseCaseApprovalService.get_approvals` reads it back per use case and splits "
    "the counts BY DECISION PROVENANCE, so an auto-approved audit-only row is never "
    "counted as a recorded committee decision, and `unattributed_decided` travels beside "
    "every count so a per-use-case zero reports as a FLOOR rather than as a measurement. "
    "What is missing is a collector in `services/govern_use_case_evidence_service.py` that "
    "calls it: a local code change, not a platform gap. Reading the registry record's own "
    "`go_no_go` as a substitute is still refused for the reason the gate engine states - it "
    "is arithmetic over the scoring model and reports 'CONDITIONAL GO' on a record whose "
    "every sub-score is still the default."
)

_NO_GUARDRAIL_INTERVENTION_JOIN = (
    "A guardrail intervention cannot be attributed to a use case, or even to an agent. "
    "`GovernGuardrailsService.get_telemetry` reads CloudWatch "
    "`AWS/Bedrock/Guardrails`, whose only dimensions are `GuardrailArn` + "
    "`GuardrailVersion` (and `GuardrailPolicyType` + `Operation` for the per-policy "
    "split). There is no agent dimension and no use-case dimension, and the service never "
    "calls `list_tags_for_resource`, so not even the guardrail resource's own "
    "`ava:use-case-id` tag is read. The account-wide intervention total IS measured and is "
    "deliberately NOT published here: dividing one account's interventions across its use "
    "cases would let one use case's traffic evidence another's control."
)

_NO_BLOCKED_SERIES = (
    "AWS publishes no blocked-invocation series for guardrails, so the count does not "
    "exist to be read. `models/govern_guardrails.py` records the measurement behind that "
    "(2026-11-01, us-east-1: 128 metrics across four metric names, none of them "
    "`InvocationsBlocked`) and its `blocked` field is therefore `Optional[int]` left at "
    "None rather than 0. Deriving it by subtracting interventions from invocations is "
    "explicitly forbidden in that field's own description, because the two series have "
    "different denominators and the difference is not a refusal count."
)

# CORRECTED 2026-11-29. THIS CONSTANT WAS CALLED `_NO_EVAL_JOIN` AND IT PUBLISHED A WORKING
# JOIN AS STRUCTURALLY IMPOSSIBLE. It read, verbatim:
#
#     "No evaluation run can be attributed to a use case. `models/evaluations.py` keys an
#      `EvalRun` on `deploymentId` and carries no use-case field (verified: zero `use_case`
#      occurrences in both `models/evaluations.py` and `services/evaluation_service.py`),
#      and the one hop that could bridge it - `Deployment.scope_use_case_id` - is declared
#      and validated but effectively never populated: 0 frontend paths can send it, 2 of 4
#      backend deploy paths supply it, and the deployments table holds no rows. The scores
#      exist in AVA; none of them is addressable from a use case."
#
# ITS OWN STATED VERIFICATION IS WHAT FAILS FIRST, which is why that clause is quoted rather
# than summarised: a parenthesised grep result reads as a re-runnable proof and gets trusted
# instead of re-run. Re-run at this commit:
#
#     models/evaluations.py          | grep -c scope_use_case_id        -> 6
#     services/evaluation_service.py | grep -c 'def runs_for_use_case'  -> 1
#
# `EvalRun.scope_use_case_id` is declared on the RUN (`models/evaluations.py:229`, on the
# class opened at `:208`) under the same `ScopeUseCaseId` coercion as `Incident`, the write
# boundary is `RunCreateRequest.scope_use_case_id` at `:289`, and
# `EvaluationStore.runs_for_use_case` (`services/evaluation_service.py:370`) reads it back.
# Re-grep these coordinates rather than trusting them: this repo has a recorded case of a
# true claim whose cited line number had drifted, which costs the next reader the whole
# investigation.
#
# Two clauses of the old reason are still true and are now beside the point:
# `Deployment.scope_use_case_id` is thinly
# populated, and that no longer matters because the attribution is recorded ON THE RUN
# rather than hopped through a deployment - one deployment can serve several use cases, so
# it could never have said which initiative a given run is evidence for. (The other half of
# the deployment clause, "0 frontend paths can send it", is itself false since `b47695a6`;
# see `models/govern_use_case_portfolio.py`'s header for that correction.)
#
# `models/govern_use_case_gates.py:518` has named this same read as its REQ signal since
# before this correction, so the taxonomy was the last place still publishing the retracted
# claim - and unlike the gate table, the taxonomy is rendered.
_EVAL_JOIN_NOT_COLLECTED = (
    "Both sides of this exist, the join across them is BUILT, and this surface does not "
    "call it yet. `EvalRun.scope_use_case_id` is declared on the run itself under the same "
    "`ScopeUseCaseId` coercion as `Incident`, is kept SPARSE on write (an unattributed run "
    "carries no key at all rather than `\"\"` or NULL) and is in the scan projection on "
    "purpose; `EvaluationStore.runs_for_use_case` reads it back per use case and returns a "
    "`UseCaseEvalEvidence` whose `coverage` is a `UseCaseEvalCoverage` publishing the "
    "UNATTRIBUTED REMAINDER alongside the matched runs, so a per-use-case zero over a store "
    "holding unattributed runs reports as a FLOOR rather than as a measurement. What is "
    "missing is a collector in "
    "`services/govern_use_case_evidence_service.py` that calls it: a local code change, not "
    "a platform gap. The `Deployment.scope_use_case_id` hop is deliberately NOT used - one "
    "deployment can serve several use cases, so it could never say which initiative a run "
    "is evidence for."
)

_NO_ONLINE_EVAL = (
    "AVA produces no online evaluation score for anything, let alone per use case. The "
    "only continuous-evaluation signal in the backend is "
    "`AgentCoreEvaluationsResponse.online_config_count` - a COUNT of AgentCore online "
    "evaluation configs from `ListOnlineEvaluationConfigs`, with no config detail, no "
    "evaluator binding and no scores, and measured zero in this region. The nearest thing "
    "to continuous scoring, the `AVA/LLMQuality` CloudWatch namespace, is published "
    "DIMENSIONLESS on purpose - `core/llm_quality_producer.py` leaves `model_id` and "
    "`use_case` unset because empty dimensions are what make its own read path retrieve "
    "the datapoints at all - so it is an account-level trend and not attributable. Its "
    "`use_case` field is also free text, not a `uc-` anchor."
)

_NO_INVOCATION_JOIN = (
    "No model-invocation record can be attributed to a use case or to an agent. "
    "`GovernInvocationsService` reads CloudWatch Logs Insights over "
    "`/aws/bedrock/model-invocations`, and its own response field says so: "
    "`CallerCount.agent_hint` is documented as ALWAYS null, with the note that no "
    "invocation record in that log group carries an agent-id field in either schema shape "
    "and that the `ava:use-case-id` resource tag remains the only join key. What IS "
    "attributable is the ORIGIN CLASS (whether the caller was a fleet session), via the "
    "STS session-name predicate in `core/invocation_origin.py` - which is a different "
    "fact and is not published under this item's name."
)

_NO_KRI_SURFACE = (
    "There is no KRI surface anywhere in the backend. Grepped across `src/` for `kri`, "
    "`risk indicator` and `committee`: the only `kri`-shaped hits are two unrelated "
    "docstring lines in `models/govern_developer_ai.py` (a coding-agent risk rollup), and "
    "every `committee` hit is in `models/govern_use_case_gates.py` as declared gate "
    "metadata - an `approver` string such as 'MRM Committee' - which names who WOULD sign "
    "a transition, not a report that was delivered to anyone. No route, no router and no "
    "response model publishes a KRI series, so there is nothing to collect and no "
    "committee-reporting record to read."
)

_NO_GUARDDUTY_ATTRIBUTION = (
    "A GuardDuty finding cannot be attributed to a use case, because the finding's "
    "resource identity is never an agent or a role. `GovernGuardDutyAIService` populates "
    "`resource_id` from exactly three branches - an EC2 `InstanceDetails.InstanceId`, a "
    "masked `AccessKeyDetails.AccessKeyId`, or the first `S3BucketDetails[].Name` - and "
    "then masks it. There is no ARN, no execution role and no tag read anywhere in that "
    "path, so there is nothing to join to the `ava:use-case-id` tag that attributes agents."
)

_NO_GUARDDUTY_RESPONSE = (
    "AVA records no response to a GuardDuty finding. There is no triage state, no "
    "acknowledgement, no remediation record and no assignment anywhere in the backend for "
    "a finding; the only affordance on the response is `investigate_url`, a console deep "
    "link, and following it records nothing in AVA. So 'the response to each finding' has "
    "no store to be read from, and a finding list with no response column must not be "
    "published as though the responses were simply outstanding."
)

_NO_FLEET_ACTION_ATTRIBUTION = (
    "A fleet-wide stop names no agent, so it cannot be attributed to a use case. "
    "`ControlActionRecord.agent_id` is populated only for the two per-agent kill-switch "
    "actions and is None for all six fleet actions, and `models/govern_control_audit.py` "
    "states that this None must NOT be read as 'all agents'. Attributing a fleet action to "
    "every use case would claim each one's containment was individually tested; "
    "attributing it to none loses it. It is reported here as unattributable rather than "
    "silently folded into either arm - the per-agent tested stops, which DO carry an agent "
    "id, are collected separately."
)

_NO_DIGEST_VERIFICATION = (
    "AVA performs no cryptographic verification of a CloudTrail digest, and no AWS API "
    "offers one - `aws cloudtrail validate-logs` is a client-side CLI routine with no "
    "boto3 equivalent, so verification means reading the `CloudTrail-Digest` objects out "
    "of S3 and walking the signature chain yourself. Grepped across the backend for "
    "`CloudTrail-Digest`, `validate_logs` and `validate-logs`: zero hits, no S3 digest "
    "read, no signature check. The two weaker claims ARE measured and are published as "
    "their own items, deliberately not under this one: that validation is ENABLED "
    "(`LogFileValidationEnabled`) and that a digest has been DELIVERED "
    "(`LatestDigestDeliveryTime`). Neither establishes that a digest was verified, and "
    "publishing either under the word 'validated' is the substitution this item refuses."
)

_NO_ARTIFACT_CAPTURE = (
    "An AWS Artifact report cannot be captured by an unattended collector, by the design "
    "of the API rather than by omission. `GetReport` requires a `termToken` that only "
    "`GetTermForReport` issues, and that call returns the terms document the caller is "
    "agreeing to - so fetching a report is a deliberate acceptance of AWS terms by a "
    "person, not a read. `models/govern_resilience_assurance.py` carries a "
    "`download_requires_terms_acceptance` field hardcoded True for exactly this reason: "
    "so that nothing downstream builds an evidence-attachment feature on a read that "
    "cannot support one. The report CATALOG is a plain paginated read and is collected as "
    "its own item."
)

# RE-VERIFIED 2026-11-29 AND STILL TRUE, which is why it is left alone. It is recorded here
# because this constant's stated method is the SAME SHAPE as the two that were retracted on
# that date (`_EVAL_JOIN_NOT_COLLECTED`, `_APPROVAL_JOIN_NOT_COLLECTED`): a parenthesised
# "verified: zero occurrences" with no date, which reads as a re-runnable proof and so gets
# trusted instead of re-run. Re-run at this commit:
#     services/govern_compliance_evidence_service.py | grep -c use_case -> 0
#     models/govern_compliance_evidence.py           | grep -c use_case -> 0
# A grep result is only evidence of the day it was run. If you are reading this later,
# re-run those two lines before relying on the sentence below.
_NO_TEST_RESULT_JOIN = (
    "AVA's evidence store is control-scoped, not use-case-scoped. "
    "`GovernComplianceEvidenceService` keys every item on `f\"{framework}#{control_id}\"` "
    "and carries no use-case field (verified 2026-11-29: zero `use_case` occurrences in "
    "both the "
    "service and `models/govern_compliance_evidence.py`), so the test results for one use "
    "case cannot be gathered - and counting the account's whole corpus against a "
    "per-use-case claim would let one use case's package be satisfied by another's "
    "artefacts. Two further properties make that store the wrong source even if it were "
    "keyed correctly: 11 of its 12 collectors return hardcoded literals and are marked "
    "`provenance=\"illustrative\"` by their own author, and the store is a class-level "
    "process dict whose every response carries `persisted=False`."
)

_NO_ROLE_USE_CASE_HOP = (
    "Both halves of this exist and nothing joins them. The deny-policy ATTACHMENT is "
    "readable per IAM role (`GovernModelEnforcementService._read_attachment` calls "
    "`iam:GetRolePolicy` for `AvaModelGovernanceDeny` and returns None rather than False "
    "on an unreadable role), and agents are attributable to a use case through the "
    "`ava:use-case-id` tag - but the enforcement service discovers its roles from Logs "
    "Insights and a fleet role sweep WITHOUT carrying the agent id alongside, so there is "
    "no agent -> role edge to hop across. Closing this needs the role discovery to keep "
    "its agent, which is code rather than a new AWS read; filed as a join gap rather than "
    "as a missing signal because that is the cheapest class of gap to close and "
    "mislabelling it would hide the most actionable finding here."
)

_NO_TRACE_USE_CASE_JOIN = (
    "Both halves of this exist and nothing joins them, and the one plausible join is "
    "identity-unsafe. X-Ray carries NO agent identity at all - `models/govern_xray.py` "
    "states that AgentCore runtimes emit no X-Ray segments, so nothing there is fleet "
    "coverage. The traces that DO carry an agent are the AgentCore OTel spans behind "
    "`GovernAgentcoreService.get_traces`, whose `agent_id` is derived as "
    "`service.name.split('.')[0]` - the runtime NAME, not its id. Joining a name to the "
    "fleet's `agent_name` to reach the tag is what forced `govern_xray_service`'s own "
    "fleet-coverage read into substring matching (`a == n or a in n or n in a`), and a "
    "substring match on a name is not an identity: it would attribute one use case's "
    "traces to another whenever one runtime's name contains another's. So the join is "
    "reported as not wired rather than built on a predicate that can over-attribute."
)

#: PUBLIC, because the service needs the identical string for its runtime module-absent arm
#: and two copies of a gap explanation is how a surface comes to disagree with its own
#: taxonomy. Not prefixed with an underscore for that reason alone.
TIERING_MODULE_ABSENT_REASON = (
    "The use-case tiering module is not present in this build. "
    "`models/govern_use_case_tiering.py` and "
    "`services/govern_use_case_tiering_service.py` are imported defensively here and "
    "neither resolved, so the tier record - its ten factor scores, its approver and its "
    "approval date - has no store to be read from. This is reported as a platform gap "
    "rather than as an empty tier because the two are different: an absent module means "
    "nobody can record a tier, while an empty record would mean nobody has. If the module "
    "lands, these items collect without a change here: the import is attempted on every "
    "read, so the only thing that changes is which arm it takes."
)


@dataclass(frozen=True)
class EvidenceItemSpec:
    """One evidence item, as a static descriptor. Frozen: the catalog is a constant.

    `static_gap_kind` and `gap_reason` are set together or not at all, asserted in the
    gates. They name a gap that is a property of THE BUILD rather than of any use case - no
    per-use-case read can close it, so there is nothing to attempt and the reason is the
    whole answer. An item with no stated reason is the shape this module exists to replace:
    it would read as a shrug where the source platform read as progress.

    TWO STATIC KINDS ARE LEGAL AND THE DIFFERENCE IS LOAD-BEARING. `NO_SIGNAL` means the
    platform holds nothing that could produce the item, so `source` must be `SOURCE_NONE`.
    `JOIN_NOT_WIRED` means BOTH SIDES are readable and nothing joins them, so `source` names
    the read it WOULD be and the item is `collectable` - because somebody can close it with
    a local change, which is a different conversation from a product gap.
    """

    id: str
    domain: EvidenceDomain
    name: str
    #: What the evidence IS, in the operator's terms. Carried per item so the taxonomy
    #: endpoint can say what a collector is trying to produce, not just whether it did.
    description: str
    #: The earliest lifecycle stage at which this item is expected. Before it, a missing
    #: item is CORRECT and is not counted as a gap. Keyed to the imported axis, never to a
    #: restated stage list or an integer index.
    first_expected_at: LifecycleStage
    #: The read that produces it, named as a re-runnable measurement, or `SOURCE_NONE`.
    source: str
    scope: EvidenceScope = EvidenceScope.USE_CASE
    #: Prospective provenance: who would produce it. None exactly when nothing can.
    provenance: Optional[EvidenceProvenance] = None
    #: The named engine, mandatory when `provenance` is AUTO.
    collector: Optional[str] = None
    #: True when the read needs a billable or slow AWS fan-out this surface will not pay
    #: for on every view. Such an item reports `collectable: not-requested` until asked for.
    needs_live_signals: bool = False
    #: The build-level gap, when there is one. `NO_SIGNAL` or `JOIN_NOT_WIRED` only; set
    #: together with `gap_reason`. See the class docstring for why the two differ.
    static_gap_kind: Optional[EvidenceGapKind] = None
    #: Why it cannot be collected today. Mandatory iff `static_gap_kind` is set.
    gap_reason: Optional[str] = None
    #: Set when the item's NAME claims more than the read delivers, naming the dropped part
    #: so a `collected` cannot be read as satisfying the wider claim.
    narrowed_from: Optional[str] = None


EVIDENCE_CATALOG: Dict[EvidenceDomain, Tuple[EvidenceItemSpec, ...]] = {
    # ── 1. PURPOSE (2.1) ────────────────────────────────────────────────────────
    EvidenceDomain.PURPOSE: (
        EvidenceItemSpec(
            id="EV-PUR-01",
            domain=EvidenceDomain.PURPOSE,
            name="Declared purpose on the registry record",
            description=(
                "The use case's own statement of what it is for, as recorded in the Plan "
                "registry at intake."
            ),
            first_expected_at=LifecycleStage.SUBMITTED,
            source=SOURCE_PLAN_RECORD,
            provenance=EvidenceProvenance.AUTO,
            collector=COLLECTOR_PLAN,
            narrowed_from=(
                "Purpose AND description. NARROWED to the name alone, because "
                "`DeclaredGovernance` does not carry a description: its own docstring says "
                "'name/description already carry purpose', but the model has nine fields "
                "and `description` is not among them, and `_load_governance_map` never "
                "reads one off the stored blob. The text DOES exist one layer down on "
                "`UseCaseBase.description`, reachable through `PrioritizationService.get`, "
                "but this module will not open a second reader of the prioritization table "
                "to fetch one field - two readers of one table is how two surfaces start "
                "disagreeing about how many use cases exist. Publishing this as a declared "
                "purpose while silently resting on the name alone would be the "
                "half-evidence pass the three-state model exists to remove."
            ),
        ),
        EvidenceItemSpec(
            id="EV-PUR-02",
            domain=EvidenceDomain.PURPOSE,
            name="Declared business and technical owner",
            description=(
                "Who answers for this use case on the business side and who operates it."
            ),
            first_expected_at=LifecycleStage.SUBMITTED,
            source=SOURCE_PLAN_RECORD,
            provenance=EvidenceProvenance.AUTO,
            collector=COLLECTOR_PLAN,
        ),
        EvidenceItemSpec(
            id="EV-PUR-03",
            domain=EvidenceDomain.PURPOSE,
            name="Declared permitted actions for the use case",
            description=(
                "The bounded set of actions this use case is allowed to take - the second "
                "half of clause 2.1's 'purpose and permitted actions'."
            ),
            first_expected_at=LifecycleStage.SUBMITTED,
            source=SOURCE_NONE,
            static_gap_kind=EvidenceGapKind.NO_SIGNAL,
            gap_reason=_NO_PERMITTED_ACTIONS,
        ),
        EvidenceItemSpec(
            id="EV-PUR-04",
            domain=EvidenceDomain.PURPOSE,
            name="Agents attributed to this use case",
            description=(
                "Which deployed agents carry this use case's anchor, establishing what the "
                "declared purpose actually governs."
            ),
            first_expected_at=LifecycleStage.ONBOARDING,
            source=SOURCE_AGENT_TAG,
            provenance=EvidenceProvenance.AUTO,
            collector=COLLECTOR_FLEET,
            needs_live_signals=True,
        ),
        EvidenceItemSpec(
            id="EV-PUR-05",
            domain=EvidenceDomain.PURPOSE,
            name="Default-deny policy attached to this use case's execution roles",
            description=(
                "That the agents serving this use case run under a deny-by-default model "
                "rather than an allow-by-default one."
            ),
            first_expected_at=LifecycleStage.ONBOARDING,
            # JOIN_NOT_WIRED, not NO_SIGNAL, and the distinction is the finding: both the
            # per-role attachment read and the agent attribution exist and answer today.
            # Filing this with the platform gaps would bury the cheapest fix on the surface.
            source=SOURCE_DENY_POLICY_JOIN,
            provenance=EvidenceProvenance.AUTO,
            collector=COLLECTOR_MODEL_ENFORCEMENT,
            static_gap_kind=EvidenceGapKind.JOIN_NOT_WIRED,
            gap_reason=_NO_ROLE_USE_CASE_HOP,
        ),
        EvidenceItemSpec(
            id="EV-PUR-06",
            domain=EvidenceDomain.PURPOSE,
            name="Denials produced by the default-deny policies",
            description=(
                "That the deny policy is not merely attached but has actually refused "
                "something - the evidence a control is live rather than configured."
            ),
            first_expected_at=LifecycleStage.DEPLOYED,
            source=SOURCE_NONE,
            static_gap_kind=EvidenceGapKind.NO_SIGNAL,
            gap_reason=_NO_DENIAL_RECORD,
        ),
    ),
    # ── 2. RISK (2.2) ───────────────────────────────────────────────────────────
    EvidenceDomain.RISK: (
        EvidenceItemSpec(
            id="EV-RSK-01",
            domain=EvidenceDomain.RISK,
            name="Tier record with its ten factor scores",
            description=(
                "The risk tier this use case was assigned, with each of the ten factor "
                "scores that produced it."
            ),
            first_expected_at=LifecycleStage.RISK_ASSESSED,
            # WIRED. The tiering module landed mid-flight (it was absent when this catalog
            # was first written), and its service exposes exactly what clause 2.2 asks for:
            # `get_tier` returns a record carrying ten `factor_scores`, an `approver` and a
            # `recorded_at`. NO static gap is declared, because the gap is now a RUNTIME
            # question - is the module importable, did the store answer, is there a record -
            # and the collector answers all three. `TIERING_MODULE_ABSENT_REASON` is the arm
            # a build without the module takes.
            source=SOURCE_TIERING,
            provenance=EvidenceProvenance.AUTO,
            collector=COLLECTOR_TIERING,
        ),
        EvidenceItemSpec(
            id="EV-RSK-02",
            domain=EvidenceDomain.RISK,
            name="Tier approver and approval date",
            description=(
                "Who signed the tier off and when - the attestation that makes a tier a "
                "decision rather than a calculation."
            ),
            first_expected_at=LifecycleStage.RISK_ASSESSED,
            # WIRED, same record as EV-RSK-01. Kept a SEPARATE item rather than folded into
            # it because the two can diverge in exactly the way clause 2.2 cares about: the
            # tiering response's `approved` flag is False whenever a record carries no
            # approver, and its own field description says that makes every tier on the
            # response "arithmetic, not a decision". A scored-but-unsigned tier must show up
            # as one item collected and one not, which a single merged item could not say.
            source=SOURCE_TIERING,
            provenance=EvidenceProvenance.AUTO,
            collector=COLLECTOR_TIERING,
        ),
        EvidenceItemSpec(
            id="EV-RSK-03",
            domain=EvidenceDomain.RISK,
            name="Risk score on the registry record",
            description=(
                "The composite risk score the Plan module computed for this use case, "
                "WITH whether anybody actually scored it."
            ),
            first_expected_at=LifecycleStage.RISK_ASSESSED,
            source=SOURCE_PLAN_SCORES,
            provenance=EvidenceProvenance.AUTO,
            collector=COLLECTOR_PLAN,
        ),
        EvidenceItemSpec(
            id="EV-RSK-04",
            domain=EvidenceDomain.RISK,
            name="Declared autonomy scope level",
            description=(
                "How much the use case is permitted to do without a human in the loop, as "
                "declared at intake."
            ),
            first_expected_at=LifecycleStage.RISK_ASSESSED,
            source=SOURCE_PLAN_RECORD,
            provenance=EvidenceProvenance.AUTO,
            collector=COLLECTOR_PLAN,
        ),
    ),
    # ── 3. CONTROL (2.3, 2.5-2.8, 2.11) ─────────────────────────────────────────
    EvidenceDomain.CONTROL: (
        EvidenceItemSpec(
            id="EV-CTL-01",
            domain=EvidenceDomain.CONTROL,
            name="Guardrail attached to each attributed agent",
            description=(
                "That every agent serving this use case has a Bedrock guardrail "
                "configured on it."
            ),
            first_expected_at=LifecycleStage.ONBOARDING,
            source=SOURCE_FLEET_GUARDRAIL,
            provenance=EvidenceProvenance.AUTO,
            collector=COLLECTOR_FLEET,
            needs_live_signals=True,
            narrowed_from=(
                "Guardrail CONTROL. Narrowed to ATTACHMENT, which is a configuration fact "
                "and not an operational one: it establishes that a guardrail would be "
                "consulted, never that it ever intervened. The intervention half is "
                "EV-CTL-02 and is not collectable, so a `collected` here must not be read "
                "as evidence that the control has acted."
            ),
        ),
        EvidenceItemSpec(
            id="EV-CTL-02",
            domain=EvidenceDomain.CONTROL,
            name="Guardrail interventions for this use case",
            description=(
                "The occasions on which a guardrail actually intervened on this use "
                "case's traffic."
            ),
            first_expected_at=LifecycleStage.DEPLOYED,
            source=SOURCE_NONE,
            static_gap_kind=EvidenceGapKind.NO_SIGNAL,
            gap_reason=_NO_GUARDRAIL_INTERVENTION_JOIN,
        ),
        EvidenceItemSpec(
            id="EV-CTL-03",
            domain=EvidenceDomain.CONTROL,
            name="Guardrail blocked-invocation count",
            description=(
                "How many invocations a guardrail refused outright, as distinct from how "
                "many it intervened on."
            ),
            first_expected_at=LifecycleStage.DEPLOYED,
            source=SOURCE_NONE,
            static_gap_kind=EvidenceGapKind.NO_SIGNAL,
            gap_reason=_NO_BLOCKED_SERIES,
        ),
        EvidenceItemSpec(
            id="EV-CTL-04",
            domain=EvidenceDomain.CONTROL,
            name="Approval record for this use case",
            description=(
                "The decision record showing who approved this use case, under what "
                "conditions, and when."
            ),
            first_expected_at=LifecycleStage.APPROVED,
            # RE-POINTED 2026-11-29, from `source=SOURCE_NONE` +
            # `static_gap_kind=NO_SIGNAL` + `gap_reason=_NO_APPROVAL_JOIN`. That triple told
            # a reader the platform CANNOT attribute an approval to a use case, which is the
            # most consequential class of error available on this surface: `NO_SIGNAL` is
            # the only kind that maps to `not-collectable`, so the item was published as a
            # product gap nobody could close by doing any work - while the write half has
            # been live on `/api/v1/approval-requests` and the read half in
            # `GovernUseCaseApprovalService` the whole time, and the gate engine was already
            # reading them. JOIN_NOT_WIRED is the honest kind: `collectable`, owned by
            # whoever writes the collector, and counted apart from the product gaps.
            source=SOURCE_APPROVAL_SCOPE,
            provenance=EvidenceProvenance.AUTO,
            collector=COLLECTOR_USE_CASE_APPROVALS,
            static_gap_kind=EvidenceGapKind.JOIN_NOT_WIRED,
            gap_reason=_APPROVAL_JOIN_NOT_COLLECTED,
        ),
        EvidenceItemSpec(
            id="EV-CTL-05",
            domain=EvidenceDomain.CONTROL,
            name="Policy decisions affecting this use case",
            description=(
                "Authorization decisions - SCP, IAM or Cedar - taken on this use case's "
                "requests."
            ),
            first_expected_at=LifecycleStage.DEPLOYED,
            source=SOURCE_NONE,
            static_gap_kind=EvidenceGapKind.NO_SIGNAL,
            gap_reason=_NO_DENIAL_RECORD,
        ),
    ),
    # ── 4. OVERSIGHT (2.3, 2.4, 2.12, 2.16) ─────────────────────────────────────
    EvidenceDomain.OVERSIGHT: (
        EvidenceItemSpec(
            id="EV-OVS-01",
            domain=EvidenceDomain.OVERSIGHT,
            name="Traces for this use case",
            description=(
                "Execution traces showing what this use case's agents actually did, "
                "step by step."
            ),
            first_expected_at=LifecycleStage.DEPLOYED,
            # JOIN_NOT_WIRED, not NO_SIGNAL: AgentCore spans DO carry an agent identity and
            # the fleet DOES carry the anchor, so an exact-name join is buildable. What is
            # refused is the SUBSTRING match the X-Ray coverage read had to resort to - see
            # the reason. "Buildable but unbuilt" and "impossible" are different answers.
            source=SOURCE_TRACE_JOIN,
            provenance=EvidenceProvenance.AUTO,
            collector=COLLECTOR_AGENTCORE,
            static_gap_kind=EvidenceGapKind.JOIN_NOT_WIRED,
            gap_reason=_NO_TRACE_USE_CASE_JOIN,
        ),
        EvidenceItemSpec(
            id="EV-OVS-02",
            domain=EvidenceDomain.OVERSIGHT,
            name="Online evaluation scores for this use case",
            description=(
                "Continuous, in-production quality scoring of this use case's outputs."
            ),
            first_expected_at=LifecycleStage.DEPLOYED,
            source=SOURCE_NONE,
            static_gap_kind=EvidenceGapKind.NO_SIGNAL,
            gap_reason=_NO_ONLINE_EVAL,
        ),
        EvidenceItemSpec(
            id="EV-OVS-03",
            domain=EvidenceDomain.OVERSIGHT,
            name="Batch evaluation results for this use case",
            description=(
                "The pre-deployment evaluation run - its score, its safety result and its "
                "test-case count - attributed to this use case."
            ),
            first_expected_at=LifecycleStage.EVALUATED,
            # RE-POINTED 2026-11-29, from `source=SOURCE_NONE` +
            # `static_gap_kind=NO_SIGNAL` + `gap_reason=_NO_EVAL_JOIN`, for the same reason
            # as EV-CTL-04 above: `NO_SIGNAL` is the only kind that reaches
            # `not-collectable`, so this item told a reader no evaluation score in AVA is
            # addressable from a use case - a statement `EvaluationStore.runs_for_use_case`
            # refutes by existing. See the constant's own comment for the retracted text and
            # the greps that fail it.
            source=SOURCE_EVAL_RUN_SCOPE,
            provenance=EvidenceProvenance.AUTO,
            collector=COLLECTOR_EVALUATION_STORE,
            static_gap_kind=EvidenceGapKind.JOIN_NOT_WIRED,
            gap_reason=_EVAL_JOIN_NOT_COLLECTED,
        ),
        EvidenceItemSpec(
            id="EV-OVS-04",
            domain=EvidenceDomain.OVERSIGHT,
            name="Invocation records attributed to this use case",
            description=(
                "The model invocations this use case was responsible for, with their "
                "tokens and outcomes."
            ),
            first_expected_at=LifecycleStage.DEPLOYED,
            source=SOURCE_NONE,
            static_gap_kind=EvidenceGapKind.NO_SIGNAL,
            gap_reason=_NO_INVOCATION_JOIN,
        ),
        EvidenceItemSpec(
            id="EV-OVS-05",
            domain=EvidenceDomain.OVERSIGHT,
            name="KRI report delivered to the governance committee",
            description=(
                "The periodic key-risk-indicator pack this use case contributed to, and "
                "the committee meeting it was presented at."
            ),
            first_expected_at=LifecycleStage.DEPLOYED,
            source=SOURCE_NONE,
            static_gap_kind=EvidenceGapKind.NO_SIGNAL,
            gap_reason=_NO_KRI_SURFACE,
        ),
    ),
    # ── 5. RESILIENCE (2.10, 2.11) ──────────────────────────────────────────────
    EvidenceDomain.RESILIENCE: (
        EvidenceItemSpec(
            id="EV-RES-01",
            domain=EvidenceDomain.RESILIENCE,
            name="Records of tested stops on this use case's agents",
            description=(
                "That the kill switch was actually exercised on an agent serving this use "
                "case - a performed stop, not an available one."
            ),
            first_expected_at=LifecycleStage.DEPLOYED,
            source=SOURCE_CONTROL_AUDIT,
            provenance=EvidenceProvenance.AUTO,
            collector=COLLECTOR_CONTROL_AUDIT,
            needs_live_signals=True,
            narrowed_from=(
                "Tested stops. Narrowed to the two PER-AGENT kill-switch actions, because "
                "those are the only control-action rows that name an agent and can "
                "therefore reach a use case. The six fleet-wide stops are reported "
                "separately as unattributable (EV-RES-02), so a `collected` here counts "
                "this use case's own tested containment and not the estate's."
            ),
        ),
        EvidenceItemSpec(
            id="EV-RES-02",
            domain=EvidenceDomain.RESILIENCE,
            name="Fleet-wide tested stops attributed to this use case",
            description=(
                "Whether an estate-wide containment action covered this use case's agents."
            ),
            first_expected_at=LifecycleStage.DEPLOYED,
            source=SOURCE_NONE,
            static_gap_kind=EvidenceGapKind.NO_SIGNAL,
            gap_reason=_NO_FLEET_ACTION_ATTRIBUTION,
        ),
        EvidenceItemSpec(
            id="EV-RES-03",
            domain=EvidenceDomain.RESILIENCE,
            name="GuardDuty findings in the account",
            description=(
                "The AI-relevant GuardDuty findings raised in the account this use case "
                "runs in."
            ),
            first_expected_at=LifecycleStage.DEPLOYED,
            source=SOURCE_GUARDDUTY,
            scope=EvidenceScope.ACCOUNT,
            provenance=EvidenceProvenance.AUTO,
            collector=COLLECTOR_GUARDDUTY,
            needs_live_signals=True,
        ),
        EvidenceItemSpec(
            id="EV-RES-04",
            domain=EvidenceDomain.RESILIENCE,
            name="GuardDuty findings attributable to this use case",
            description=(
                "Which of those findings concern a resource belonging to this use case."
            ),
            first_expected_at=LifecycleStage.DEPLOYED,
            source=SOURCE_NONE,
            static_gap_kind=EvidenceGapKind.NO_SIGNAL,
            gap_reason=_NO_GUARDDUTY_ATTRIBUTION,
        ),
        EvidenceItemSpec(
            id="EV-RES-05",
            domain=EvidenceDomain.RESILIENCE,
            name="The recorded response to each GuardDuty finding",
            description=(
                "What was done about each finding, by whom and when - the second half of "
                "'findings and the response to each'."
            ),
            first_expected_at=LifecycleStage.DEPLOYED,
            source=SOURCE_NONE,
            static_gap_kind=EvidenceGapKind.NO_SIGNAL,
            gap_reason=_NO_GUARDDUTY_RESPONSE,
        ),
    ),
    # ── 6. ASSURANCE (2.9, 2.13-2.15) ───────────────────────────────────────────
    EvidenceDomain.ASSURANCE: (
        EvidenceItemSpec(
            id="EV-ASR-01",
            domain=EvidenceDomain.ASSURANCE,
            name="CloudTrail log-file validation enabled",
            description=(
                "That every trail covering this account is configured to produce "
                "signed digest files."
            ),
            first_expected_at=LifecycleStage.ONBOARDING,
            source=SOURCE_CLOUDTRAIL_VALIDATION,
            scope=EvidenceScope.ACCOUNT,
            provenance=EvidenceProvenance.AUTO,
            collector=COLLECTOR_AUDIT_POSTURE,
            needs_live_signals=True,
        ),
        EvidenceItemSpec(
            id="EV-ASR-02",
            domain=EvidenceDomain.ASSURANCE,
            name="CloudTrail digest delivery observed",
            description=(
                "That digest files are actually being delivered, not merely switched on."
            ),
            first_expected_at=LifecycleStage.DEPLOYED,
            source=SOURCE_CLOUDTRAIL_DIGEST,
            scope=EvidenceScope.ACCOUNT,
            provenance=EvidenceProvenance.AUTO,
            collector=COLLECTOR_AUDIT_POSTURE,
            needs_live_signals=True,
        ),
        EvidenceItemSpec(
            id="EV-ASR-03",
            domain=EvidenceDomain.ASSURANCE,
            name="Cryptographically verified CloudTrail digest chain",
            description=(
                "That a digest file was fetched and its signature chain verified - the "
                "claim the phrase 'validated CloudTrail digests' actually makes."
            ),
            first_expected_at=LifecycleStage.DEPLOYED,
            source=SOURCE_NONE,
            static_gap_kind=EvidenceGapKind.NO_SIGNAL,
            gap_reason=_NO_DIGEST_VERIFICATION,
        ),
        EvidenceItemSpec(
            id="EV-ASR-04",
            domain=EvidenceDomain.ASSURANCE,
            name="AWS Artifact reports available to the account",
            description=(
                "The third-party assurance reports AWS publishes for the services this "
                "use case is built on."
            ),
            first_expected_at=LifecycleStage.ONBOARDING,
            source=SOURCE_ARTIFACT,
            scope=EvidenceScope.ACCOUNT,
            provenance=EvidenceProvenance.AUTO,
            collector=COLLECTOR_RESILIENCE_ASSURANCE,
            needs_live_signals=True,
            narrowed_from=(
                "AWS Artifact reports. Narrowed to the report CATALOG - that the reports "
                "exist and are available to this account - because the content cannot be "
                "captured unattended (EV-ASR-05). And narrowed in subject: an Artifact "
                "report evidences AWS's controls over its own services, never this use "
                "case's controls over its own behaviour, so a `collected` here is "
                "third-party due diligence and not an assurance about the use case."
            ),
        ),
        EvidenceItemSpec(
            id="EV-ASR-05",
            domain=EvidenceDomain.ASSURANCE,
            name="AWS Artifact report content captured",
            description=(
                "The report itself, attached to this use case's evidence package."
            ),
            first_expected_at=LifecycleStage.ONBOARDING,
            source=SOURCE_NONE,
            static_gap_kind=EvidenceGapKind.NO_SIGNAL,
            gap_reason=_NO_ARTIFACT_CAPTURE,
        ),
        EvidenceItemSpec(
            id="EV-ASR-06",
            domain=EvidenceDomain.ASSURANCE,
            name="Test results for this use case",
            description=(
                "The control test results gathered for this use case's own compliance "
                "package."
            ),
            first_expected_at=LifecycleStage.EVALUATED,
            source=SOURCE_NONE,
            static_gap_kind=EvidenceGapKind.NO_SIGNAL,
            gap_reason=_NO_TEST_RESULT_JOIN,
        ),
    ),
}


# ──────────────────────────── per-stage expectation ────────────────────────────

#: Why no evidence is expected, per band. Published rather than left as an empty list,
#: because an empty list with no reason is the single most dangerous shape on this surface:
#: it reads as "everything collected" to a renderer that counts rows.
NO_EVIDENCE_EXPECTED_REASONS: Dict[str, str] = {
    "pre-governance": (
        "This use case is in the pre-governance band (Ideation, Prototype or Prove Value), "
        "where nothing has been attested because nothing is yet asked. An empty evidence "
        "list here is the CORRECT answer and is not a gap - the source platform this was "
        "ported from gets this wrong in its own UI, computing a stage index against a "
        "nine-item list so that a pre-governance use case yields -1 and every checklist "
        "row renders as not-done."
    ),
    "terminal": (
        "This use case is at a terminal stage (Suspended or Decommissioned), which is an "
        "OUTCOME rather than a position on the pipeline - `position_of` returns null for "
        "both. The lifecycle row carries the current stage and not the furthest stage "
        "reached, so which items were expected of it before it was retired cannot be "
        "derived here. Reported as unknown rather than as 'none expected', which would "
        "excuse every retired use case from ever having evidenced anything."
    ),
    "ungoverned": (
        "This use case has no lifecycle record, so it has no stage and no item can be "
        "said to be expected of it yet. Deliberately distinct from a pre-governance "
        "stage: that is a use case somebody has placed in the funnel, this is one nobody "
        "has started governing."
    ),
}


def expectation_for(
    stage: Optional[LifecycleStage], first_expected_at: LifecycleStage
) -> Tuple[StageExpectation, str]:
    """Whether an item is expected of a use case at `stage`, and the one-line reason.

    THE ORDER OF THESE BRANCHES IS THE CONTRACT. Ungoverned and terminal are tested BEFORE
    any position comparison, because `position_of` returns None for a terminal stage and
    comparing None to an int raises - and because both are genuinely unknown rather than
    negative. Pre-governance is tested next and short-circuits to NOT_EXPECTED_YET without
    a position comparison, so the band's "nothing is asked here" property holds even for an
    item whose own `first_expected_at` were ever set inside that band.
    """
    if stage is None:
        return (
            StageExpectation.EXPECTATION_UNKNOWN,
            NO_EVIDENCE_EXPECTED_REASONS["ungoverned"],
        )
    if stage in TERMINAL_STAGES:
        return (
            StageExpectation.EXPECTATION_UNKNOWN,
            NO_EVIDENCE_EXPECTED_REASONS["terminal"],
        )
    if stage in PRE_GOVERNANCE_STAGES:
        return (
            StageExpectation.NOT_EXPECTED_YET,
            NO_EVIDENCE_EXPECTED_REASONS["pre-governance"],
        )
    here = position_of(stage)
    wanted = position_of(first_expected_at)
    # Neither can be None at this point - both are pipeline stages - but a defensive
    # unknown is still better than an exception on a compliance surface.
    if here is None or wanted is None:
        return (
            StageExpectation.EXPECTATION_UNKNOWN,
            "This stage has no pipeline position, so the expectation cannot be derived.",
        )
    if here >= wanted:
        return (
            StageExpectation.EXPECTED,
            (
                f"Expected from {first_expected_at.value} onward; this use case is at "
                f"{stage.value}."
            ),
        )
    return (
        StageExpectation.NOT_EXPECTED_YET,
        (
            f"Not expected until {first_expected_at.value}; this use case is at "
            f"{stage.value}. A missing item here is correct, not a gap."
        ),
    )


# ──────────────────────────── the real digest ────────────────────────────


def content_digest(items: List["EvidenceItem"]) -> str:
    """A REAL SHA-256 over the canonical serialization of the items published.

    READ THE MODULE DOCSTRING BEFORE CHANGING THIS. The platform this is ported from emits
    `crypto.getRandomValues(new Uint8Array(32))` under the label
    "Integrity Hash (SHA-256)" and the claim "This document is tamper-evident". That value
    is unrelated to the bytes it claims to cover, so it changes when the document has not
    and does not change when the document has.

    This digest is computed from the item fields that carry the actual assertions - id,
    status, provenance, collector, source, observed, scope and expectation - serialized with
    sorted keys and no whitespace so the same content always produces the same hash on any
    build. A reader can recompute it from the response body.

    WHAT IT ESTABLISHES: that the item list was not altered between this process producing
    it and a reader hashing it.
    WHAT IT DOES NOT ESTABLISH: tamper-EVIDENCE. The digest travels inside the same
    unsigned document as the content it covers, so anyone who can change the items can
    recompute it. It is an integrity check against accident and transport, not a seal
    against an adversary, and the field description on the response says so.
    """
    canonical = [
        {
            "id": it.id,
            "status": it.status.value,
            "provenance": it.provenance.value if it.provenance else None,
            "collector": it.collector,
            "source": it.source,
            "observed": it.observed,
            "scope": it.scope.value,
            "expectation": it.expectation.value,
        }
        for it in items
    ]
    blob = json.dumps(canonical, sort_keys=True, separators=(",", ":"))
    return hashlib.sha256(blob.encode("utf-8")).hexdigest()


# ──────────────────────────── response models ────────────────────────────


class EvidenceItem(BaseModel):
    """One evidence item, resolved against the signals. `reason` is mandatory unless met."""

    id: str
    domain: EvidenceDomain
    name: str
    description: str
    status: EvidenceStatus
    gap_kind: Optional[EvidenceGapKind] = Field(
        None,
        description=(
            "Set exactly when `status` is not `collected`, and it DETERMINES the status "
            "rather than accompanying it - see `status_for_kind`. `no-signal` and "
            "`not-applicable` are the kinds that mean not-collectable; EVERY OTHER KIND IS "
            "OUTSTANDING WORK, including `not-declared` (declare the field) and "
            "`not-durable` (configure a durable store). Read the status, not this list: the "
            "membership is `NOT_COLLECTABLE_KINDS` and this sentence is a description of it."
        ),
    )
    reason: Optional[str] = Field(
        None,
        description=(
            "Why this item is not collected. MANDATORY for `collectable` and "
            "`not-collectable`. A status with no reason is the shrug the source platform's "
            "two-state model could only ever produce."
        ),
    )
    scope: EvidenceScope = Field(
        description=(
            "Whether this is a fact about the use case or about the account it runs in. An "
            "`account`-scoped `collected` item evidences the environment and must NOT be "
            "rendered as an attestation about this use case."
        )
    )
    provenance: Optional[EvidenceProvenance] = Field(
        None,
        description=(
            "`auto` when a named engine read it, `manual` when a person attested it. Null "
            "ONLY when the status is `not-collectable` - nothing produced it and nothing "
            "could."
        ),
    )
    collector: Optional[str] = Field(
        None,
        description="The named engine that read it. Mandatory when provenance is `auto`.",
    )
    provenance_label: Optional[str] = Field(
        None,
        description=(
            "The source platform's own spelling of the pair above - `Manual` or "
            "`Auto -- <engine>` - carried for fixture and screenshot comparability. Filter "
            "on `provenance`, not on this."
        ),
    )
    source: Optional[str] = Field(
        None,
        description=(
            "The read that produced it, named as a re-runnable measurement. Null only when "
            "nothing can produce it."
        ),
    )
    observed: Optional[str] = Field(
        None,
        description=(
            "WHAT WAS READ, and from where, including its scope. Non-null only when the "
            "status is `collected`: this is the field that makes a collected item "
            "auditable rather than merely asserted."
        ),
    )
    expectation: StageExpectation = Field(
        description=(
            "Whether this item is expected at the stage the use case has reached. "
            "`not-expected-yet` means a missing item is CORRECT here and is excluded from "
            "`gap_count`."
        )
    )
    expectation_reason: str = Field(
        description="One line naming the stage comparison behind `expectation`."
    )
    first_expected_at: LifecycleStage = Field(
        description="The earliest stage at which this item is expected."
    )
    narrowed_from: Optional[str] = Field(
        None,
        description=(
            "Set when the item's name claims more than the read delivers, naming the "
            "dropped part. A `collected` on a narrowed item must not be read as satisfying "
            "the wider claim."
        ),
    )


class DomainEvidence(BaseModel):
    """One evidence domain for one use case, with its clauses and its coverage story.

    THE THREE STATUS COUNTS PARTITION, ALWAYS: `collected + collectable + not_collectable
    == total`. So do the three expectation counts. Both are asserted in the gates, because
    a count silently failing to be classified is how a compliance surface quietly shrinks.
    """

    domain: EvidenceDomain
    clauses: List[str] = Field(
        description=(
            "The policy clauses this domain answers, VERBATIM including ranges. The audit "
            "hook: a reviewer matches these strings against a policy document."
        )
    )
    definition: str
    items: List[EvidenceItem] = Field(default_factory=list)
    collected_count: int = 0
    collectable_count: int = 0
    not_collectable_count: int = 0
    total_count: int = 0
    expected_count: int = Field(
        0,
        description=(
            "Items expected at the stage this use case has reached. Zero for a "
            "pre-governance use case, which is correct and not a gap."
        ),
    )
    not_expected_yet_count: int = 0
    expectation_unknown_count: int = 0
    gap_count: int = Field(
        0,
        description=(
            "Items that are EXPECTED at this stage and not collected. THE ONLY NUMBER ON "
            "THIS MODEL THAT MEANS SOMEBODY HAS WORK TO DO. Deliberately excludes "
            "not-collectable items (nobody can close those by working harder) and items "
            "not yet expected (nothing is being asked of them)."
        ),
    )
    platform_gap_count: int = Field(
        0,
        description=(
            "Items that are EXPECTED at this stage and NOT COLLECTABLE. The complement of "
            "`gap_count`: these need the platform changed, not the use case worked on, and "
            "they are counted separately so the two never land on the same person's list."
        ),
    )
    coverage_note: str = Field(
        description=(
            "MANDATORY and asserted non-empty. The story behind `collected_count`, "
            "including what was not asked for and what could not be read. A zero with no "
            "explanation is the defect this field exists to prevent: it reads as a "
            "measured absence when it is usually an unasked question."
        )
    )


class UseCaseEvidenceResponse(BaseModel):
    """The per-domain evidence package for one use case."""

    use_case_id: str
    name: Optional[str] = None
    current_stage: Optional[LifecycleStage] = Field(
        None,
        description=(
            "Null when the use case has never entered the governed lifecycle. NOT "
            "defaulted to the first stage - entering is a recorded decision."
        ),
    )
    band: Optional[str] = Field(
        None, description="pre-governance | governance | terminal. Null when ungoverned."
    )
    evidence_expected_at_stage: bool = Field(
        description=(
            "False for a pre-governance stage, a terminal stage and an ungoverned use "
            "case. When False, `no_evidence_expected_reason` says why and every `gap_count` "
            "is zero BY CONSTRUCTION rather than by luck - which is the distinction this "
            "whole field exists to publish: 'no evidence expected here' is not 'evidence "
            "expected and missing'."
        )
    )
    no_evidence_expected_reason: Optional[str] = Field(
        None, description="Mandatory whenever `evidence_expected_at_stage` is False."
    )
    domains: List[DomainEvidence] = Field(default_factory=list)
    collected_count: int = 0
    collectable_count: int = 0
    not_collectable_count: int = 0
    total_count: int = 0
    gap_count: int = 0
    platform_gap_count: int = 0
    content_sha256: Optional[str] = Field(
        None,
        description=(
            "A REAL SHA-256 over the canonical serialization of the items above, "
            "recomputable by any reader with `content_digest`. Null when no item was "
            "resolved.\n\n"
            "IT ESTABLISHES that this item list was not altered between production and "
            "reading. IT IS NOT TAMPER-EVIDENCE: the digest travels in the same unsigned "
            "document as the content it covers, so anyone who can edit the items can "
            "recompute it. The platform this surface was ported from published "
            "`crypto.getRandomValues()` under the label 'Integrity Hash (SHA-256)' and the "
            "claim 'this document is tamper-evident'; that value authenticated nothing, "
            "and this field is named and described to make the weaker, true claim instead."
        ),
    )
    live: bool
    source: str
    note: Optional[str] = None


class TaxonomySignal(BaseModel):
    """One item on the taxonomy: what it is, and whether AVA can read it at all."""

    id: str
    name: str
    description: str
    first_expected_at: LifecycleStage
    scope: EvidenceScope
    collectable_in_principle: bool = Field(
        description=(
            "True when a wired AVA read can produce this item. False means no signal "
            "exists and `gap_reason` names what is missing - a statement about the "
            "PLATFORM, not about any one use case."
        )
    )
    source: Optional[str] = None
    provenance: Optional[EvidenceProvenance] = None
    collector: Optional[str] = None
    provenance_label: Optional[str] = None
    needs_live_signals: bool = Field(
        description=(
            "True when the read is billable or a slow fan-out, so it is off by default and "
            "reports `collectable: not-requested` until asked for."
        )
    )
    gap_reason: Optional[str] = None
    narrowed_from: Optional[str] = None


class TaxonomyDomain(BaseModel):
    """One of the six domains, with its clauses and its readable/unreadable split."""

    domain: EvidenceDomain
    clauses: List[str]
    definition: str
    signals_available: List[TaxonomySignal] = Field(
        default_factory=list, description="Items a wired AVA read can produce."
    )
    signals_unavailable: List[TaxonomySignal] = Field(
        default_factory=list,
        description=(
            "Items no AVA signal can produce, each with the reason. This list is the "
            "platform's own gap register and is the most useful half of this response."
        ),
    )
    available_count: int = 0
    unavailable_count: int = 0
    total_count: int = 0


class EvidenceTaxonomyResponse(BaseModel):
    """The six domains, their clauses, and what AVA can and cannot read for each.

    STATIC. The taxonomy is code, not data, so it is always `live` - it describes the
    PLATFORM'S capability and says nothing about any use case. The per-use-case reads are
    `GET /{use_case_id}/evidence`.
    """

    domains: List[TaxonomyDomain] = Field(default_factory=list)
    domain_count: int = 0
    item_count: int = 0
    available_count: int = 0
    unavailable_count: int = 0
    billable_count: int = Field(
        0,
        description=(
            "Items behind `include_live_signals` because their read is billable or slow. "
            "Published so a caller can see what a default view is NOT paying for."
        ),
    )
    live: bool = True
    source: str = "static"
    note: Optional[str] = None


# ──────────────────────────── derived helpers ────────────────────────────


def all_evidence_specs() -> Tuple[EvidenceItemSpec, ...]:
    """Every item in the catalog, in domain order then declaration order.

    DERIVED from `EVIDENCE_CATALOG` rather than kept as a second list, so any census of the
    catalog cannot be satisfied by a list that has drifted from the table it describes.
    """
    return tuple(
        spec for domain in EVIDENCE_DOMAINS for spec in EVIDENCE_CATALOG[domain]
    )


def spec_for(item_id: str) -> Optional[EvidenceItemSpec]:
    """One spec by id, or None."""
    for spec in all_evidence_specs():
        if spec.id == item_id:
            return spec
    return None


def specs_for_domain(domain: EvidenceDomain) -> Tuple[EvidenceItemSpec, ...]:
    """Every item in one domain."""
    return EVIDENCE_CATALOG.get(domain, ())


def is_wired(spec: EvidenceItemSpec) -> bool:
    """Whether AVA holds a signal that could produce this item at all.

    TRUE for a `JOIN_NOT_WIRED` item, deliberately: both of its sides are readable, so the
    platform HAS the signal and only lacks the code joining them. Calling that unwired
    would file a local change alongside the product gaps and hide the cheapest fixes.
    """
    return spec.static_gap_kind is not EvidenceGapKind.NO_SIGNAL


#: Stages at which at least one catalog item is first expected. DERIVED, so it cannot
#: disagree with the catalog. Used by the gates to assert that nothing is expected inside
#: the pre-governance band.
def stages_with_expectations() -> Tuple[LifecycleStage, ...]:
    """Every stage that is some item's `first_expected_at`, in axis order."""
    wanted = {spec.first_expected_at for spec in all_evidence_specs()}
    return tuple(s for s in LIFECYCLE_STAGES if s in wanted)
