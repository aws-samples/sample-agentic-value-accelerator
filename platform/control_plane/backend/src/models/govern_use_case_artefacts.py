"""The per-use-case governance ARTEFACT store: what a record is, and what it is WORTH.

WHY THIS EXISTS
---------------
Four approval-gate requirements in `models/govern_use_case_gates.py` WERE `SIGNAL_NONE` for
one reason and one reason only - AVA held no store for the thing they ask about:

  REQ-10  "Threat model recorded"   (named "MAESTRO/STRIDE threat model completed" until
                                     2026-11-30 - the old name asserted a lens that nothing
                                     checks, and contradicted this module's own
                                     `what_a_record_does_not_prove` for that kind)
  REQ-11  "Architecture documented"
  REQ-12  "Dependencies mapped"
  REQ-27  "Drift detection baseline set"

Every other unmeasurable requirement on that table has two readable sides and wants a join.
These four had nothing to join, so a store had to exist first. This module is that store's
vocabulary; `services/govern_use_case_artefact_service.py` is the store.

ALL FOUR ARE NOW WIRED TO IT, as of 2026-11-25, which closed the Threat Modeled stage - the
last of the eight with no wired requirement at all, i.e. the last gate an operator could
stand at with nothing they could act on. `services/govern_use_case_gate_service.py`
(`_eval_artefact`) reads all four kinds off ONE snapshot per use case and maps this module's
three-valued verdict as `ArtefactVerdict` specifies: `recorded` -> met, `absent` -> UNMET (a
MEASURED absence), `unknown` -> unmeasurable.

THIS PARAGRAPH USED TO QUOTE THE FOUR BLOCKERS VERBATIM, AND THE QUOTES OUTLIVED THE FACT.
It read "are `SIGNAL_NONE` ... Their blockers say so verbatim" followed by four quoted
`unmeasurable_reason` strings - every one of which the wiring DELETED from the gate table,
because the model forbids an unmeasurable reason beside a real signal. So the header asserted
the opposite of what this file's own `gate_source_defect_quote` comment (below) records, in
present tense, with four quotations lending it authority. Found by a reviewer reading the two
halves against each other, not by any test. That is the failure this repo keeps paying for -
a correction landing on one artefact while the one that gets read first keeps the stale
claim - and it is recorded here rather than tidied away, because the quotes were the most
convincing thing in the file and they were the part that was wrong.

THE SPELLING IS `artefact`, DELIBERATELY, AND THE REST OF THE TREE SAYS `artifact`
----------------------------------------------------------------------------------
Measured 2026-11-25: `artifact` appears 454 times under `src/`, `artefact` 30. The minority
spelling wins HERE because the requirement text this module exists to make answerable - and
the text an operator will grep for when they ask what REQ-10 reads - spells it `artefact`.
Matching the requirement rather than the codebase majority keeps the two ends of one change
findable by one search. Anyone grepping this subject should run both spellings; that is
stated here rather than silently true.

(The original form of this paragraph justified the spelling by pointing at "the four
requirement blockers above", which the wiring then deleted. The reason survives the blockers
because the REQUIREMENTS still spell it this way; the citation had to move, not the
decision.)

════════════════════════════════════════════════════════════════════════════════════════
A RECORD IS NOT THE ARTEFACT. THIS IS THE WHOLE DESIGN.
════════════════════════════════════════════════════════════════════════════════════════
"A threat model exists" is a weaker claim than "here is the threat model", and both are
weaker than "the threat model has been reviewed and is adequate". A store that collapses
them publishes the strongest-sounding one, which is how a governance surface comes to assert
something nobody established.

THIS REPO HAS A SCAR AT EXACTLY THIS SPOT. A `content_sha256` was published under the label
"Integrity Hash (SHA-256)" with the claim "this document is tamper-evident", and the value
was `crypto.getRandomValues()`. It authenticated nothing. A false assurance inside a
compliance artefact is worse than a missing one, because it is load-bearing in the reader's
decision NOT to check. `services/govern_use_case_evidence_service` already carries the
corrected form of that claim, and this module uses the same wording for the same reason.

So evidence strength is a THREE-RUNG LADDER, stored on every record, and the top rung is
still not "verified":

  ASSERTED    Somebody recorded that the artefact exists and named it. There is no locator.
              AVA holds a CLAIM and nothing else. This is the weakest thing the store can
              hold and it is still worth holding - "nobody has even claimed a threat model"
              and "somebody claims one, here is who and when" are different facts, and the
              gate table currently cannot tell them apart at all.

  REFERENCED  A machine-resolvable locator was recorded (a URL, an S3 URI). AVA HAS NOT
              RESOLVED IT. A locator's existence is not the object's existence: the link can
              404, the bucket can be empty, the page can be a stub. Stronger than ASSERTED
              only because it is checkable by somebody else, not because it was checked.

  HELD        The artefact's text is in this store. A SHA-256 over that text is computable
              and recomputable by any reader, so the store can say the content has not
              changed since it was recorded. That is NOT tamper-evidence - the digest
              travels in the same unsigned record as the content it covers, so anything
              that could alter the content could alter the digest with it.

WHAT NO RUNG CLAIMS. None of the three says the artefact is ADEQUATE, that it follows
MAESTRO or STRIDE, that a reviewer read it, or that it describes the system as deployed
today. `method` and `reviewed_by` are recorded because an operator typed them, and are
published as DECLARED, never as measured. The gate that reads this store is answering "has
this been recorded, by whom, when, and how strongly" - not "is this good".

════════════════════════════════════════════════════════════════════════════════════════
SUPERSESSION: A RECORD CAN BE RE-RECORDED AND NEVER EDITED OR DELETED
════════════════════════════════════════════════════════════════════════════════════════
The store is APPEND-ONLY. Recording an artefact of a kind that already has one creates a
NEW record that SUPERSEDES the previous one; the previous record stays, with its original
author, date and digest intact. There is no update path and no delete path.

WHAT THAT MEANS FOR A GATE THAT ASKED "COMPLETED":

  * The verdict is read off the CURRENT record alone. A superseded record is evidence that
    an artefact existed at a point in time; it is not evidence that one exists for the
    system as it is now. A gate that counted the chain would report a use case whose threat
    model was replaced three times as three times as compliant.

  * Re-recording can never make a met requirement unmet. Once a kind has any record, there
    is always a current one. This is deliberate: a retraction path is a way to walk a
    governance verdict backwards with no audit of why, and the correct response to a wrong
    artefact is to record a right one - the chain then shows both, and `notes` on the new
    record can say what was wrong with the old.

  * KNOWN LIMIT, stated rather than discovered later: an artefact recorded against the
    WRONG use case cannot be retracted, so that use case's verdict stays `recorded`. The
    chain makes it visible and attributable (who recorded it, when) but nothing hides it.
    If the operator wants retraction it is a second OPERATOR-gated write with its own
    reason field, and it must publish the retraction on the response rather than making a
    row vanish. Not built, because an unaudited vanish is worse than a visible mistake.

  * FRESHNESS IS PUBLISHED, NOT JUDGED. `age_days` rides on every signal, so a gate can
    apply a staleness policy. This module does NOT invent one - "a threat model older than
    N months no longer counts" is a policy decision with a number in it, and inventing the
    number here would hard-code an obligation nobody agreed to. The same refusal
    `govern_use_case_tiering` makes about a computed cadence.

THE ANCHOR, AND A CORRECTION TO THE BRIEF THIS WAS BUILT FROM
-------------------------------------------------------------
`ScopeUseCaseId` is NOT in `core.use_case_scope`. It is an `Annotated` alias declared in
`models/govern_operations.py` (and a second time in `models/business_case.py`), and
`models/govern_use_case_lifecycle.py:52-59` already records that fact and the reason it
imports the Govern one rather than minting a fourth copy. This module does the same, so the
boundary coercion is shared: blank -> None, well-formed -> lowercased, anything else ->
ValueError -> 422. A typo is REFUSED rather than nulled, because a nulled reference reads
downstream as "no use case" and hides the broken pointer permanently.

The alias is `Optional` because its home surfaces - `Incident`, `Change`, `SLATarget` - use
it as a SPARSE attribution: those records exist whether or not a use case claims them. An
artefact record has no existence apart from its use case; it is the store's key. So the
field is typed with the shared alias and a model validator refuses None, with the reason
stated on the validator rather than left to be inferred from a `Field(...)`.
"""

from __future__ import annotations

import hashlib
import uuid
from datetime import datetime
from enum import Enum
from typing import Dict, List, Optional, Tuple

from pydantic import BaseModel, ConfigDict, Field, field_validator, model_validator

# IMPORTED, NOT REDECLARED - see the header. Three copies of this coercion already exist in
# the tree; this module takes the Govern one rather than minting a fourth that could drift.
from models.govern_operations import ScopeUseCaseId


# ───────────────────────────── the four kinds ─────────────────────────────


class ArtefactKind(str, Enum):
    """The four artefact kinds, one per unmeasurable requirement this store closes.

    FOUR AND NOT MORE, on purpose. Each value exists because a named requirement in
    `models/govern_use_case_gates.py` has no signal without it, and each one's blocker is
    quoted in `ARTEFACT_KIND_SPECS` below. A fifth kind that answers no requirement is a
    free-text document store, which is a different product and would make this surface's
    counts meaningless (4 of 4 recorded becomes 4 of 9 for a use case that owes four).

    Values are hyphenated slugs rather than the human labels, unlike `LifecycleStage`, and
    the reason is the storage key: the sort key embeds the kind, so a label containing a
    space or a `#` would be a key this code has to escape. The label lives on the spec.
    """

    THREAT_MODEL = "threat-model"
    ARCHITECTURE = "architecture"
    DEPENDENCY_MAP = "dependency-map"
    DRIFT_BASELINE = "drift-baseline"


#: Declaration order, used wherever a response enumerates the kinds. Derived from the enum
#: so a kind cannot be added to one and forgotten in the other.
ARTEFACT_KINDS: Tuple[ArtefactKind, ...] = tuple(ArtefactKind)


class ReferenceKind(str, Enum):
    """HOW the artefact is pointed at. Decides `EvidenceStrength`, which is why it is
    required rather than inferred from the shape of a string.

    Inferring it was the first design and it was wrong in the dangerous direction: a
    `reference` beginning `s3://` would have been read as a resolvable locator, so a typed
    document NAME that happened to start with a scheme would have been promoted a rung up
    the ladder by its spelling. The caller states what they are giving.
    """

    #: A hyperlink - Confluence, SharePoint, a wiki, a ticket. Resolvable by a human.
    URL = "url"
    #: An `s3://bucket/key` URI. Resolvable by a machine with the right grant; AVA does not
    #: fetch it, so this is still a locator and not the object.
    S3_URI = "s3-uri"
    #: A document name or identifier with no locator at all. "KYC Agent Threat Model v3".
    #: The weakest reference: nothing but a claim and a label.
    DOCUMENT_NAME = "document-name"
    #: The artefact's text, recorded into this store. The only kind AVA actually holds.
    INLINE_TEXT = "inline-text"


class EvidenceStrength(str, Enum):
    """What the store can support about one record. See the header for the full ladder.

    AN ORDERED LADDER, but deliberately NOT an `IntEnum`. `Role` in `core/rbac.py` is an
    IntEnum because the platform compares levels monotonically and must; comparing evidence
    strengths with `>=` invites a threshold ("REFERENCED or better passes"), and that
    threshold is a policy decision belonging to the gate table, not to this module. A caller
    that wants the ordering can use `EVIDENCE_STRENGTH_ORDER`, which is explicit about being
    a presentation order.
    """

    ASSERTED = "asserted"
    REFERENCED = "referenced"
    HELD = "held"


#: Weakest to strongest, for rendering and for a gate that chooses to rank. NOT a threshold.
EVIDENCE_STRENGTH_ORDER: Tuple[EvidenceStrength, ...] = (
    EvidenceStrength.ASSERTED,
    EvidenceStrength.REFERENCED,
    EvidenceStrength.HELD,
)

#: Reference kind -> the strength a record carrying it is worth. TOTAL over `ReferenceKind`,
#: asserted by a gate: a new reference kind does not get a default strength, somebody has to
#: decide what it proves. A default here would silently promote a new weak pointer.
STRENGTH_OF_REFERENCE: Dict[ReferenceKind, EvidenceStrength] = {
    ReferenceKind.DOCUMENT_NAME: EvidenceStrength.ASSERTED,
    ReferenceKind.URL: EvidenceStrength.REFERENCED,
    ReferenceKind.S3_URI: EvidenceStrength.REFERENCED,
    ReferenceKind.INLINE_TEXT: EvidenceStrength.HELD,
}

#: The exact sentence published beside a `content_sha256`, and the ONLY claim it makes.
#:
#: VERBATIM-COMPATIBLE WITH `govern_use_case_evidence_service`'s corrected wording, because
#: the two must not drift: this repo published a random number under the label "Integrity
#: Hash (SHA-256)" with the claim "this document is tamper-evident", and the correction only
#: holds if every surface that shows a digest says the same restricted thing.
CONTENT_DIGEST_CLAIM = (
    "SHA-256 over the recorded text exactly as stored, recomputable by any reader. It "
    "establishes only that the text has not changed since it was recorded. It is NOT "
    "tamper-evidence: the digest is stored in the same unsigned record as the content it "
    "covers, so anything able to alter one could alter the other."
)


class ArtefactKindSpec(BaseModel):
    """What one kind is, which requirement it feeds, and what a record of it does NOT prove.

    `what_a_record_does_not_prove` IS NOT DECORATION. It is the field that stops this store
    being read as stronger than it is, and it is published to the UI so the disclaimer is on
    the same screen as the tick rather than in a docstring nobody opens. The source platform
    this requirement table was ported from had `passed = True  # Assumed if at this stage`
    for two of these four; a store that records an assertion and renders it as a completed
    control reproduces that outcome through a different mechanism.
    """

    kind: ArtefactKind
    label: str = Field(description="The human name, for a UI that must not restate it.")
    definition: str
    #: The requirement id in `models/govern_use_case_gates.py` this kind exists to answer.
    #: A ONE-WAY reference: this module names the requirement, the gate table decides what
    #: to do about it. Nothing here edits or imports that table.
    gate_requirement_id: str
    gate_requirement_name: str
    #: What the SOURCE PLATFORM did for this requirement instead, quoted verbatim from the
    #: gate table's own `source_defect`. Carried so the UI can show an operator why an
    #: attestation on file beats what used to stand in its place, and so a reader can check
    #: this module against the gate table without opening both.
    #:
    #: RE-POINTED 2026-11-25, FROM THE REQUIREMENT'S `unmeasurable_reason`. This field used
    #: to be called `gate_blocker_quote` and quoted the gate's recorded reason for having no
    #: signal. All four requirements are now WIRED to this store, so the gate table no longer
    #: records a blocker for any of them - the field had nothing left to quote, and a
    #: "why this had no signal" sentence sitting beside a requirement that now HAS one is
    #: exactly the stale prose this module is shaped against. `source_defect` is the durable
    #: target: it states what the ported platform did, which stays true permanently.
    gate_source_defect_quote: str
    what_a_record_proves: str
    what_a_record_does_not_prove: str
    #: Free-text method vocabulary a UI may offer. SUGGESTIONS, not a closed set: a
    #: validated enum would refuse a bank's own in-house methodology, and the store has no
    #: business deciding that PASTA or LINDDUN is not a threat-modelling method.
    method_examples: Tuple[str, ...] = ()


ARTEFACT_KIND_SPECS: Tuple[ArtefactKindSpec, ...] = (
    ArtefactKindSpec(
        kind=ArtefactKind.THREAT_MODEL,
        label="Threat model",
        definition=(
            "A structured analysis of how this use case can be attacked or misused, and "
            "what mitigates each path. `method` records the LENS it was produced under, as "
            "declared - MAESTRO and STRIDE are agent- and application-level lenses, and an "
            "AWS or customer-supplied control framework (CCMv4 / Lightning Lane, NIST "
            "800-53, CIS, ISO 27001) is equally valid. `lens_reference` is where that lens "
            "itself is published, which is what lets a customer bring their own rather than "
            "pick from a list."
        ),
        gate_requirement_id="REQ-10",
        # RENAMED 2026-11-30 together with the gate table, which `test_govern_use_case_
        # artefacts.py:320` pins to this string - so these two cannot drift apart. The old
        # name ("MAESTRO/STRIDE threat model completed") asserted a lens that nothing checks,
        # and contradicted this very spec's `what_a_record_does_not_prove` below.
        gate_requirement_name="Threat model recorded",
        gate_source_defect_quote=(
            "Circular: `STAGES.index(stage) >= 2`. Threat Modeled is index 2, so the check "
            "is satisfied by the use case having reached the stage whose exit it guards. It "
            "can never be false at the point it is asked."
        ),
        what_a_record_proves=(
            "That a named person recorded, on a stated date, that a threat model for this "
            "use case exists - and, at REFERENCED or HELD, where it is or what it says."
        ),
        what_a_record_does_not_prove=(
            "That the threat model is complete, that it actually follows the lens named in "
            "`method`, that anyone reviewed it, or that it covers the system as currently "
            "deployed. `method`, `lens_reference` and `reviewed_by` are DECLARED by whoever "
            "recorded them and are not checked against anything - in particular, nothing "
            "verifies that the threat model addresses the objectives of the referenced lens, "
            "so this reports PROVENANCE and never COVERAGE."
        ),
        # SUGGESTIONS, NOT A VOCABULARY, and the distinction is the point: `method` is a free
        # string precisely so a customer can declare a lens nobody here has heard of. A closed
        # enum would force every such lens to arrive as "other" and lose its identity.
        #
        # The AWS entries were added 2026-11-30. `CCMv4_LightningLane.xlsx` is already bundled
        # in this repo under `service_approval/plugin` and is already parsed into normalized
        # `framework_objectives[]` by the `map-parse-framework` skill, which also accepts
        # `--framework-file=<path>` for a customer's own file. That pipeline currently feeds
        # SERVICE APPROVAL and nothing joins it to this artefact - see the note on
        # `lens_reference` for what is and is not wired.
        method_examples=(
            "MAESTRO",
            "STRIDE",
            "PASTA",
            "LINDDUN",
            "attack trees",
            "CCMv4 / Lightning Lane",
            "NIST 800-53",
            "CIS Benchmarks",
            "ISO 27001",
        ),
    ),
    ArtefactKindSpec(
        kind=ArtefactKind.ARCHITECTURE,
        label="Architecture document",
        definition=(
            "The design of this use case as built: components, data flows, trust "
            "boundaries, the models and services it calls."
        ),
        gate_requirement_id="REQ-11",
        gate_requirement_name="Architecture documented",
        gate_source_defect_quote=(
            "`passed = True  # Assumed if at this stage`. Unconditional, and the source "
            "says so in the comment beside it."
        ),
        what_a_record_proves=(
            "That a named person recorded, on a stated date, that an architecture document "
            "for this use case has been produced, and where it is."
        ),
        what_a_record_does_not_prove=(
            "That the document is accurate, current, or that it matches what is actually "
            "deployed. AVA can see the deployed fleet by resource tag and this record by "
            "its own store, and NOTHING compares the two - so a record here beside a fleet "
            "of five agents is not a statement that those five are the ones documented."
        ),
        method_examples=("C4", "AWS architecture diagram", "sequence diagrams"),
    ),
    ArtefactKindSpec(
        kind=ArtefactKind.DEPENDENCY_MAP,
        label="Dependency map",
        definition=(
            "What this use case depends on to function: models, data sources, internal and "
            "third-party services, and what fails if each one does."
        ),
        gate_requirement_id="REQ-12",
        gate_requirement_name="Dependencies mapped",
        gate_source_defect_quote=(
            "`passed = True  # Assumed if at this stage`. Unconditional, same shape as "
            "REQ-11."
        ),
        what_a_record_proves=(
            "That a named person recorded, on a stated date, that this use case's "
            "dependencies have been mapped, and where the map is."
        ),
        what_a_record_does_not_prove=(
            "That the map is complete or current, and in particular NOT that it agrees with "
            "`/govern/model-dependencies`. That surface is MODEL-scoped and ~213 seconds "
            "cold; nothing here reads it, joins it, or is placed on a path that would. A "
            "record of a map is not a measured dependency graph."
        ),
        method_examples=("service dependency matrix", "model lineage", "BIA"),
    ),
    ArtefactKindSpec(
        kind=ArtefactKind.DRIFT_BASELINE,
        label="Drift baseline",
        definition=(
            "The captured reference state that later behaviour is compared against - which "
            "metrics, over which window, at which values, and the threshold at which a "
            "deviation is a finding."
        ),
        gate_requirement_id="REQ-27",
        gate_requirement_name="Drift detection baseline set",
        gate_source_defect_quote=(
            "`bool(uc.get('deployed'))` - a deployment DATE read as a baseline having been "
            "captured. The two are unrelated: a use case can be deployed with nothing "
            "captured, and the source would report its drift baseline set."
        ),
        what_a_record_proves=(
            "That a named person recorded, on a stated date, that a drift baseline has been "
            "captured for this use case, and where it is or what it contains. THE RECORD IS "
            "DATED SEPARATELY FROM ANY DEPLOYMENT, which is the specific defect the source "
            "platform had: it read a deployment DATE as proof a baseline had been captured, "
            "so every deployed use case passed and no undeployed one could."
        ),
        what_a_record_does_not_prove=(
            "That drift detection is RUNNING, that any comparison has been made against the "
            "baseline, or that the baseline's numbers are right. A baseline is an input to a "
            "control, not the control. Deployment status is read from nothing here - a use "
            "case can have a baseline and no deployment, or a deployment and no baseline, "
            "and those are two different findings."
        ),
        method_examples=(
            "CloudWatch metric snapshot",
            "evaluation score baseline",
            "golden dataset",
        ),
    ),
)

#: Spec by kind, for O(1) lookup. Built from the tuple, so the two cannot disagree.
ARTEFACT_KIND_SPECS_BY_KIND: Dict[ArtefactKind, ArtefactKindSpec] = {
    spec.kind: spec for spec in ARTEFACT_KIND_SPECS
}


# ───────────────────────────── bounds ─────────────────────────────

#: Max characters of inline artefact text. 60k UTF-8 characters is comfortably inside
#: DynamoDB's 400 KB item limit once the record is JSON-encoded into `data` alongside its
#: metadata, with room for the digest and the supersession chain pointer.
#:
#: A BOUND RATHER THAN NO BOUND, because the failure without one is silent: a `put_item`
#: over 400 KB raises `ValidationException`, which this service's write path catches as a
#: failed durable write and reports as "held in memory only". The operator would be told
#: their artefact is not persisted and given a note about the table, when the real cause is
#: their own document being too large - two different fixes, one message. Refused at the
#: model boundary as a 422 that says the limit instead.
INLINE_CONTENT_MAX_CHARS = 60_000

#: Max characters for the free-text fields. Bounded for the same reason every other operator
#: input in this module is: an unbounded string lands in a stored evidence record and in a
#: viewer-visible response.
TITLE_MAX_CHARS = 300
REFERENCE_MAX_CHARS = 2_000
METHOD_MAX_CHARS = 200
PERSON_MAX_CHARS = 200
NOTES_MAX_CHARS = 4_000


def content_digest(text: str) -> str:
    """SHA-256 hex over `text`, UTF-8 encoded. See `CONTENT_DIGEST_CLAIM` for the claim.

    A REAL hash over the real bytes, which is the whole point of its existing at all. The
    defect this repo shipped was `crypto.getRandomValues()` published under the label
    "Integrity Hash (SHA-256)" - a value with the right shape and no relationship to the
    content. Any reader can recompute this one from the `content` on the same response,
    which is the only property that makes a digest worth publishing.
    """
    return hashlib.sha256(text.encode("utf-8")).hexdigest()


def new_artefact_id() -> str:
    """`art-<12 lowercase hex>`.

    Server-generated, never caller-supplied: the id is the supersession chain's identity, so
    a caller who could choose it could overwrite a record that already exists. Twelve hex
    characters rather than the use case anchor's ten because these are per use case per kind
    and there will be more of them than there are use cases.
    """
    return f"art-{uuid.uuid4().hex[:12]}"


# ───────────────────────────── the record ─────────────────────────────


class ArtefactRecord(BaseModel):
    """ONE recorded artefact. Immutable once written: never edited, never deleted.

    NO `extra="forbid"`, deliberately, where `ArtefactRecordRequest` does forbid extras -
    the same split `UseCaseTierRecord` makes and for the same reason. This model is
    server-constructed and then rehydrated from storage, so forbidding extras buys no safety
    and costs forward compatibility: a field added and later rolled back would turn every
    stored row into an unparseable one. The request forbids extras because a caller must not
    be able to name a derived field.

    FIVE FIELDS ARE SERVER-DERIVED AND THE REQUEST MODEL REFUSES ALL FIVE BY NAME:
    `artefact_id`, `recorded_at`, `evidence_strength`, `content_sha256`, `supersedes`. A
    caller-supplied date on an evidence record is a caller-supplied audit trail; a
    caller-supplied evidence strength is a caller promoting their own claim up the ladder;
    a caller-supplied digest is the `getRandomValues` defect with extra steps.
    """

    artefact_id: str = Field(
        description="`art-<12hex>`, server-generated. The supersession chain's identity."
    )
    use_case_id: ScopeUseCaseId = Field(
        description=(
            "The `uc-<10hex>` anchor this artefact belongs to. Validated by the shared "
            "`ScopeUseCaseId` coercion, and REQUIRED here (see `_anchor_is_present`) "
            "because it is the store's key rather than a sparse attribution."
        )
    )
    kind: ArtefactKind
    title: str = Field(
        min_length=1,
        max_length=TITLE_MAX_CHARS,
        description="What this artefact is called. Required; a blank title is refused.",
    )

    reference_kind: ReferenceKind
    reference: Optional[str] = Field(
        None,
        max_length=REFERENCE_MAX_CHARS,
        description=(
            "The locator or name, as given. Null only for `inline-text`, where `content` "
            "is the artefact. Recorded verbatim - the same treatment the tier record's "
            "`rationale` gets - because masking a locator would break the pointer an "
            "operator needs to open the document."
        ),
    )
    content: Optional[str] = Field(
        None,
        max_length=INLINE_CONTENT_MAX_CHARS,
        description=(
            "The artefact's text, present only for `inline-text`. This is the one case "
            "where AVA holds the artefact rather than a pointer to it."
        ),
    )
    content_sha256: Optional[str] = Field(
        None,
        description=(
            "SHA-256 over `content`, present only when `content` is. Null for every other "
            "reference kind, because there is nothing in this store to hash - a digest over "
            "a URL would be a digest of the pointer, published next to a claim about the "
            "document. See CONTENT_DIGEST_CLAIM for exactly what it supports."
        ),
    )
    evidence_strength: EvidenceStrength = Field(
        description=(
            "DERIVED from `reference_kind` via STRENGTH_OF_REFERENCE. Never taken from the "
            "request. See the module header for what each rung does and does not claim."
        )
    )

    author: str = Field(
        min_length=1,
        max_length=PERSON_MAX_CHARS,
        description=(
            "Who PRODUCED the artefact. Required and separate from `recorded_by` for the "
            "reason `UseCaseTierRecord` keeps `approver` separate from `recorded_by`: the "
            "person who wrote a threat model is routinely not the person typing it into a "
            "governance tool, and collapsing them fabricates authorship."
        ),
    )
    reviewed_by: Optional[str] = Field(
        None,
        max_length=PERSON_MAX_CHARS,
        description=(
            "Who reviewed it, if anyone. DECLARED, not verified - nothing in AVA confirms a "
            "review happened. Null means nobody recorded a reviewer, which is NOT the same "
            "as nobody having reviewed it, and the response says so rather than rendering "
            "'unreviewed'."
        ),
    )
    method: Optional[str] = Field(
        None,
        max_length=METHOD_MAX_CHARS,
        description=(
            "The LENS this artefact was produced under, as declared. Free text, not an enum: "
            "a validated set would refuse an in-house methodology, and this store has no "
            "business deciding what counts as threat modelling. See `method_examples` on the "
            "kind spec for suggestions, which now include the AWS/CSA control frameworks "
            "(CCMv4 / Lightning Lane, NIST 800-53, CIS, ISO 27001) alongside the agent- and "
            "application-level lenses. Null means nobody declared one, which is NOT the same "
            "as no lens having been used, and the gate sentence says so rather than inferring."
        ),
    )
    lens_reference: Optional[str] = Field(
        None,
        max_length=REFERENCE_MAX_CHARS,
        description=(
            "Where the LENS itself is published - not where the threat model is. `reference` "
            "already points at the artefact; this points at the standard it was produced "
            "against, which is the field that lets a customer bring their OWN lens rather "
            "than pick a name off a list. A URL, an S3 URI, or a document name.\n\n"
            "ADDITIVE AND SPARSE, matching the four governance declarations on the Plan "
            "record: Optional with a None default, nothing computes from it, and no verdict "
            "changes because of it - so a record written before this field existed keeps "
            "loading and never acquires a value by inference.\n\n"
            "WHAT IT IS NOT: a coverage check. Nothing reads the referenced lens, extracts "
            "its objectives, or confirms the threat model addresses them. The repo already "
            "has machinery that could - `service_approval/plugin` normalizes a "
            "customer-provided xlsx/json/md framework into `framework_objectives[]` via its "
            "`map-parse-framework` skill, and bundles `CCMv4_LightningLane.xlsx` - but that "
            "pipeline feeds service approval and nothing joins it to this store. Recording "
            "the reference is the prerequisite for that join, not the join itself, and "
            "`what_a_record_does_not_prove` states the limit where an operator will read it."
        ),
    )
    notes: Optional[str] = Field(
        None, max_length=NOTES_MAX_CHARS, description="Recorded verbatim."
    )

    recorded_by: str = Field(
        description=(
            "The authenticated actor who submitted this record, from `audit_actor`. Falls "
            "back to the literal 'unknown' when no principal could be resolved - recorded "
            "rather than refused, because `author` is separate and required, so the record "
            "still names who produced the artefact."
        )
    )
    recorded_at: datetime = Field(
        description="When it was recorded. Stamped by the server at the write, no default."
    )

    supersedes: Optional[str] = Field(
        None,
        description=(
            "The `artefact_id` this record replaces, resolved by the server from the store "
            "at write time. Null for the first record of a kind. Nothing is edited or "
            "deleted: the superseded record stays, with its own author, date and digest."
        ),
    )

    @field_validator("title", "author")
    @classmethod
    def _not_blank(cls, value: str) -> str:
        """Whitespace passes `min_length` and is not a name.

        The same validator shape `UseCaseTierRecord._approver_is_not_blank` uses, and for
        the same reason: ' ' is length 1.
        """
        if not value.strip():
            raise ValueError(
                "must not be blank. An artefact record with no title or no author is not "
                "evidence that anything was produced."
            )
        return value.strip()

    @model_validator(mode="after")
    def _anchor_is_present(self) -> "ArtefactRecord":
        """The anchor is REQUIRED here even though the shared alias is Optional.

        `ScopeUseCaseId` is Optional because its home surfaces (`Incident`, `Change`,
        `SLATarget`) use it as a sparse attribution - those records exist whether or not a
        use case claims them, and `None` there means "not attributed", which is a fact.

        An artefact record has no existence apart from its use case: the store is keyed by
        the anchor and every read is "what has been recorded for THIS use case". A record
        with a null anchor would be written to a key nobody can query and would be invisible
        to every gate - stored, lost, and reported as a successful write. Refused here
        instead, which is a 422 at the boundary.
        """
        if self.use_case_id is None:
            raise ValueError(
                "use_case_id is required on an artefact record: the store is keyed by the "
                "`uc-<10hex>` anchor, so a record without one could never be read back by "
                "any use case and no gate could see it."
            )
        return self

    @model_validator(mode="after")
    def _reference_and_content_agree(self) -> "ArtefactRecord":
        """`inline-text` carries content and a digest; nothing else carries either.

        FOUR SEPARATE REFUSALS rather than one, because each is a different mistake with a
        different fix, and a single "invalid reference" message sends the reader to re-read
        the schema instead of to the field they got wrong.
        """
        inline = self.reference_kind is ReferenceKind.INLINE_TEXT

        if inline:
            if not (self.content or "").strip():
                raise ValueError(
                    "reference_kind 'inline-text' means the artefact's text IS the record, "
                    "so `content` is required and may not be blank. To record only that an "
                    "artefact exists elsewhere, use 'document-name', 'url' or 's3-uri' - "
                    "those are honestly weaker and the response says so."
                )
            if self.content_sha256 != content_digest(self.content or ""):
                raise ValueError(
                    "content_sha256 does not match SHA-256 over `content`. The digest is "
                    "derived by the server at the write and is the one claim this record "
                    "makes about its own bytes; a digest that does not match its content is "
                    "the defect this repo already shipped once, where a random value was "
                    "published under the label 'Integrity Hash (SHA-256)'."
                )
        else:
            if not (self.reference or "").strip():
                raise ValueError(
                    f"reference_kind {self.reference_kind.value!r} points AT the artefact, "
                    "so `reference` is required and may not be blank. A pointer to nothing "
                    "is weaker than the 'document-name' it would otherwise be recorded as."
                )
            if self.content is not None or self.content_sha256 is not None:
                raise ValueError(
                    f"reference_kind {self.reference_kind.value!r} does not hold the "
                    "artefact, so `content` and `content_sha256` must both be null. A "
                    "digest beside a pointer invites the reader to believe the pointed-at "
                    "document was hashed, when nothing was fetched."
                )

        expected = STRENGTH_OF_REFERENCE[self.reference_kind]
        if self.evidence_strength is not expected:
            raise ValueError(
                f"evidence_strength {self.evidence_strength.value!r} does not follow from "
                f"reference_kind {self.reference_kind.value!r}, which is worth "
                f"{expected.value!r}. The strength is DERIVED and may not be chosen - a "
                "record that could name its own strength is a claim promoting itself."
            )
        return self

    @property
    def age_days(self) -> float:
        """Days since this record was made. Published so a gate can apply a freshness rule.

        NOT clamped to a staleness verdict here. "A threat model older than N months no
        longer counts" is a policy with a number in it, and this module inventing the number
        would hard-code an obligation nobody agreed to - the same refusal
        `govern_use_case_tiering` makes about computing a revalidation cadence from an
        unsigned tier.
        """
        return max(0.0, (datetime.utcnow() - self.recorded_at).total_seconds() / 86400.0)


# ───────────────────────────── the write ─────────────────────────────

#: Body keys that would let a caller name a DERIVED field. Refused BY NAME, with an
#: explanation, rather than only by `extra="forbid"` - pydantic's own "Extra inputs are not
#: permitted" does not say why, and an uninterpretable 422 gets worked around rather than
#: fixed. The same device `CLIENT_SUPPLIED_TIER_KEYS` is.
#:
#: A MODULE-LEVEL CONSTANT, NOT A CLASS ATTRIBUTE: in pydantic v2 a leading-underscore
#: assignment in a model body becomes a `ModelPrivateAttr`, so `k in cls._KEYS` would not do
#: what it reads like.
SERVER_DERIVED_KEYS: Tuple[str, ...] = (
    "artefact_id",
    "content_sha256",
    "evidence_strength",
    "recorded_at",
    "recorded_by",
    "supersedes",
    "verdict",
)


class ArtefactRecordRequest(BaseModel):
    """The POST body. No id, no date, no digest, no strength.

    Every field here is something a person knows and the server cannot derive. Everything
    the server CAN derive is refused by name, because each of those would let a caller
    manufacture the part of the record that carries its authority: the date (an audit
    trail), the strength (a promotion up the ladder), the digest (an integrity claim over
    bytes nobody hashed), the id and `supersedes` (the chain's identity, so a chosen id
    could displace an existing record).
    """

    model_config = ConfigDict(extra="forbid")

    kind: ArtefactKind = Field(
        description="Which of the four artefact kinds this is. See GET /artefacts/kinds."
    )
    title: str = Field(min_length=1, max_length=TITLE_MAX_CHARS)
    reference_kind: ReferenceKind = Field(
        description=(
            "How the artefact is pointed at. REQUIRED rather than inferred from the shape "
            "of `reference`: inferring it would promote a document NAME that happens to "
            "start with a scheme up the evidence ladder by its spelling."
        )
    )
    reference: Optional[str] = Field(None, max_length=REFERENCE_MAX_CHARS)
    content: Optional[str] = Field(
        None,
        max_length=INLINE_CONTENT_MAX_CHARS,
        description=(
            f"The artefact's text, for `inline-text` only. Bounded at "
            f"{INLINE_CONTENT_MAX_CHARS} characters so an oversized document is refused "
            "here with a 422 naming the limit, rather than failing the DynamoDB write and "
            "being reported as 'not persisted, the table did not accept it' - two different "
            "fixes, one message."
        ),
    )
    author: str = Field(
        min_length=1,
        max_length=PERSON_MAX_CHARS,
        description="Who produced the artefact. Required.",
    )
    reviewed_by: Optional[str] = Field(None, max_length=PERSON_MAX_CHARS)
    method: Optional[str] = Field(None, max_length=METHOD_MAX_CHARS)
    # Where the LENS is published, as opposed to `reference`, which points at the artefact.
    # Optional so every existing caller keeps compiling and every stored record keeps loading.
    lens_reference: Optional[str] = Field(None, max_length=REFERENCE_MAX_CHARS)
    notes: Optional[str] = Field(None, max_length=NOTES_MAX_CHARS)
    actor: Optional[str] = Field(
        None,
        description=(
            "NOT a caller-supplied identity in practice: the route overwrites this with "
            "`audit_actor(request, x_user_email)` whenever that resolves to a real "
            "principal. Present so the body still carries an attributable actor on the "
            "dev-auth path, matching the lifecycle transition and tier routes."
        ),
    )

    @model_validator(mode="before")
    @classmethod
    def _refuse_server_derived_fields(cls, data: object) -> object:
        if isinstance(data, dict):
            offenders = sorted(k for k in data if k in SERVER_DERIVED_KEYS)
            if offenders:
                raise ValueError(
                    f"these fields are derived by the server and may not be supplied by a "
                    f"caller; remove {offenders}. The date is the record's audit trail, the "
                    "evidence strength is what the store claims the record is worth, the "
                    "digest is an integrity claim over bytes, and the id plus `supersedes` "
                    "are the supersession chain's identity - a caller who could name any of "
                    "them could manufacture the part of the record that carries its weight."
                )
        return data

    @field_validator("title", "author")
    @classmethod
    def _not_blank(cls, value: str) -> str:
        if not value.strip():
            raise ValueError(
                "must not be blank. An artefact record with no title or no author is not "
                "evidence that anything was produced."
            )
        return value.strip()

    # `lens_reference` ADDED TO THIS LIST 2026-11-30, and it was missing for a day. The field
    # was added beside `method` and the validator beside it was not updated, so
    # `method="  "` normalized to None while `lens_reference="  "` stored two spaces - the
    # exact asymmetry this validator exists to prevent, reintroduced by adding a sibling.
    # Found by MUTATION, not by review: the test asserting whitespace-is-absent passed because
    # `method` was being normalized, so it never exercised the new field at all.
    @field_validator(
        "reference", "reviewed_by", "method", "lens_reference", "notes", "content"
    )
    @classmethod
    def _blank_is_none(cls, value: Optional[str]) -> Optional[str]:
        """A whitespace-only optional is None, not a stored empty string.

        Same rule the scope coercion applies to a blank anchor. A stored `''` reads as a
        recorded value to every consumer - a `reviewed_by` of `''` renders as "reviewed by"
        with nothing after it, which looks like a rendering bug over a data defect.
        """
        if value is None:
            return None
        stripped = value.strip()
        return stripped or None

    @model_validator(mode="after")
    def _reference_and_content_agree(self) -> "ArtefactRecordRequest":
        """The same two-sided check the record makes, at the request boundary.

        DELIBERATELY DUPLICATED rather than deferred to the record. Validating only on the
        record would surface a caller's mistake as a 500 from the service's own construction
        (or as a 400 with a message about an internal model), where this is a 422 naming the
        field. The record keeps its copy because it is also rehydrated from storage, where
        there is no request to have validated.
        """
        if self.reference_kind is ReferenceKind.INLINE_TEXT:
            if not (self.content or "").strip():
                raise ValueError(
                    "reference_kind 'inline-text' means the artefact's text IS the record, "
                    "so `content` is required. To record only that an artefact exists "
                    "elsewhere, use 'document-name', 'url' or 's3-uri'."
                )
            if self.reference is not None:
                raise ValueError(
                    "reference_kind 'inline-text' holds the artefact, so `reference` must "
                    "be omitted. A locator beside inline content leaves two candidates for "
                    "what the record is about and no rule for which wins."
                )
        else:
            if not (self.reference or "").strip():
                raise ValueError(
                    f"reference_kind {self.reference_kind.value!r} points AT the artefact, "
                    "so `reference` is required."
                )
            if self.content is not None:
                raise ValueError(
                    f"reference_kind {self.reference_kind.value!r} does not hold the "
                    "artefact, so `content` must be omitted. Content stored under a pointer "
                    "kind would be hashed and published beside a claim about a different "
                    "document."
                )
        return self


# ───────────────────────────── the read ─────────────────────────────


class ArtefactVerdict(str, Enum):
    """THREE-VALUED, and the third value is the reason this is not a bool.

    * `recorded`  - a current record exists for this kind. The store answered.
    * `absent`    - the store answered and there is no record. A MEASURED absence.
    * `unknown`   - the store could not be read, or the anchor was malformed. Nothing was
                    measured, so this is not a statement about the use case at all.

    THE GATE MAPPING, stated here so the gate table does not have to invent it:
    `recorded` -> met, `absent` -> UNMET (measured), `unknown` -> UNMEASURABLE. Collapsing
    `unknown` into `absent` is the failure this whole module is shaped against - it reports
    an unreadable store as a use case with no threat model, which is a control finding
    manufactured out of an outage.
    """

    RECORDED = "recorded"
    ABSENT = "absent"
    UNKNOWN = "unknown"


class ArtefactSignal(BaseModel):
    """What the store can say about ONE kind for ONE use case. The gate-facing shape.

    `verdict` is the only field a gate must read, and `observed` is the sentence it can
    publish beside it. Everything else is for a reader deciding whether to believe it:
    `evidence_strength` says how strong the record is, `age_days` how old, `claim` and
    `does_not_claim` what the store is and is not asserting.

    `claim` AND `does_not_claim` TRAVEL WITH THE VERDICT, not in a docstring. A verdict of
    `recorded` rendered alone reads as "this control is in place"; rendered beside "a named
    person asserted this exists; nobody checked it" it reads as what it is. The source
    platform's equivalent was `passed = True  # Assumed if at this stage` - a store that
    records an assertion and publishes it as a passing control reaches the same place by a
    longer road.
    """

    kind: ArtefactKind
    verdict: ArtefactVerdict
    current: Optional[ArtefactRecord] = Field(
        None,
        description=(
            "The record a `recorded` verdict rests on. Null for `absent` and `unknown`. "
            "The CURRENT record only - see `superseded` for the rest of the chain."
        ),
    )
    superseded: List[ArtefactRecord] = Field(
        default_factory=list,
        description=(
            "Earlier records for this kind, newest first, each superseded by the one "
            "recorded after it. Published because they are evidence of what existed WHEN - "
            "and deliberately kept out of the verdict, which reads the current record "
            "alone: a use case whose threat model was replaced three times is not three "
            "times as compliant."
        ),
    )
    superseded_count: int = 0
    evidence_strength: Optional[EvidenceStrength] = Field(
        None, description="The current record's strength. Null when there is no record."
    )
    age_days: Optional[float] = Field(
        None,
        description=(
            "Days since the current record was made. Published so a gate can apply a "
            "freshness policy; this module does not define one, because the threshold is a "
            "number nobody here is entitled to choose."
        ),
    )
    live: bool = Field(
        description=(
            "Whether the READ happened, not whether a record was found. True only for a "
            "store read that completed against DynamoDB."
        )
    )
    source: str = Field(description="dynamodb | memory | unavailable | invalid-id")
    observed: str = Field(
        description=(
            "The sentence a gate can publish as its `observed`. Always names what was read "
            "and from where, so a reader is never left to assume the artefact itself was "
            "inspected."
        )
    )
    claim: str = Field(
        description="Exactly what this signal asserts. Never more than the store supports."
    )
    does_not_claim: str = Field(
        description=(
            "Exactly what it does NOT assert. Required rather than optional: a verdict "
            "without this field is the one that gets rendered as a passing control."
        )
    )
    note: Optional[str] = Field(
        None,
        description=(
            "Set whenever the verdict is not a plain durable read: an unreadable store, an "
            "in-memory fallback, a malformed anchor. Names the concrete reason."
        ),
    )


class UseCaseArtefactsResponse(BaseModel):
    """Every kind's signal for one use case, plus the counts that partition them.

    `signals` ALWAYS CARRIES ALL FOUR KINDS, in `ARTEFACT_KINDS` order, whatever the verdict.
    A response that listed only the recorded ones would make "three of four recorded" look
    identical to "three of three recorded", and an empty list would read as "nothing is
    required of this use case" rather than "nothing has been recorded".

    THE THREE COUNTS PARTITION THE FOUR KINDS: `recorded + absent + unknown == kind_count`.
    An accounting identity rather than three independent tallies, so a kind cannot be dropped
    from the response and from a count at the same time without the sum breaking.
    """

    use_case_id: str
    signals: List[ArtefactSignal]
    kind_count: int = Field(
        description="Always len(ARTEFACT_KINDS). The denominator, carried so no reader has "
        "to assume it."
    )
    recorded: int
    absent: int
    unknown: int
    unparseable: int = Field(
        0,
        description=(
            "Stored rows this code could not parse. Published as a visible gap rather than "
            "swallowed: for an evidence store an unparseable record is itself a finding, and "
            "one bad row must not take out the read."
        ),
    )
    live: bool
    source: str
    note: Optional[str] = None


class ArtefactTaxonomyResponse(BaseModel):
    """The four kinds, the evidence ladder, and the digest claim. Static - no store, no AWS.

    Published whole so no UI restates any of it. The failure this prevents is the one
    `GET /stages` was built against, where six files redeclared one axis at three different
    lengths - and here it is sharper than a label drift: the `what_a_record_does_not_prove`
    sentences are the disclaimers that keep this store from reading as a verified control,
    and a UI paraphrasing them is a UI free to paraphrase them away.

    `live` is True and `source` is "static" because it IS code. That says the READ happened;
    it is not a claim that any artefact exists anywhere.
    """

    kinds: List[ArtefactKindSpec]
    kind_count: int
    evidence_ladder: List[Dict[str, str]] = Field(
        description=(
            "The three rungs weakest to strongest, each with what it means and what it "
            "still does not claim. Carried as data so the ladder cannot be re-ordered or "
            "re-worded in a component."
        )
    )
    content_digest_claim: str = Field(
        description="CONTENT_DIGEST_CLAIM verbatim. The only claim a digest here makes."
    )
    supersession_rule: str
    live: bool = True
    source: str = "static"
    note: Optional[str] = None


class ArtefactStoreSnapshot(BaseModel):
    """One read of the artefact store. Carries `live` so the TTL cache can refuse to cache it.

    TRI-STATE `source`, for the reason `GovernUseCaseLifecycleService._load_all` spells out
    at length and `TierStoreSnapshot` repeats: `dynamodb` (the table answered), `memory` (no
    table is CONFIGURED, so this process's dict IS the store), `unavailable` (a table is
    configured and the call FAILED). A boolean cannot carry those three, and collapsing the
    last two reports an absent setting as an outage.

    `records` is keyed by `(use_case_id, kind)` -> chain, newest first. Grouped at load
    rather than at every query because the alternative is re-sorting the whole partition per
    signal, and `artefact_signals` asks for four at once.
    """

    records: Dict[str, List[ArtefactRecord]] = Field(
        default_factory=dict,
        description=(
            "`'<uc-id>#<kind>'` -> that chain, NEWEST FIRST. The string key rather than a "
            "tuple because this model is serialised to JSON by the TTL cache's own typing "
            "and a tuple key is not a JSON object key."
        ),
    )
    unparseable: int = 0
    source: str
    live: bool

    @staticmethod
    def chain_key(use_case_id: str, kind: ArtefactKind) -> str:
        """The `records` key. One definition, so a reader and a writer cannot disagree."""
        return f"{use_case_id}#{kind.value}"
