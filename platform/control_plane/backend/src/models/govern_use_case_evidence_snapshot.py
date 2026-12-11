"""A DATED, PERSISTED copy of one use case's evidence package - and what that does not buy.

THE QUESTION THIS ANSWERS
-------------------------
`GET /govern/use-case-portfolio/{id}/evidence` computes a clause-anchored, three-valued,
stage-aware package over 31 items in six domains. It is computed on demand and, until this
module, was NEVER PERSISTED. So the question an auditor actually opens a file to ask -
*"show me the evidence package as it stood on 1 November"* - had no answer at all. There was
no dated artefact to produce, and a cold read exceeded 300s in measurement (2026-12-01), so
the package was not even interactively obtainable at the moment somebody asked.

A snapshot is the answer to that question and to nothing else. It buys **ANSWERABILITY OVER
TIME**: a package that was produced on a date, stored, and can be read back later with the
date it was produced on.

═══════════════════════════════════════════════════════════════════════════════════════
A PERSISTED SNAPSHOT IS **NOT TAMPER-EVIDENCE**. READ THIS BEFORE RENDERING ANY OF IT.
═══════════════════════════════════════════════════════════════════════════════════════
Measured platform-wide on 2026-12-01, and every clause of this is a measurement rather than
a caveat:

  * **There are ZERO signing primitives in `backend/src`.** No KMS `Sign`, no `generate_mac`,
    no `prev_hash`, no hash chain, no merkle tree. The one SHA-256 in the audit stack has
    zero callers. So nothing in this platform can attest that a stored row is the row that
    was written.
  * **The substrate can still be deleted, though it is now recoverable going forward.**
    CORRECTED TWICE - this said point-in-time recovery 0/9, then 1/9 on 2026-12-07, and it is
    **9/9 in us-east-1 as of 2026-12-08**, still **0/9 in us-east-2**, so the figure remains
    meaningless without its region. Method: `dynamodb describe_continuous_backups` (boto3,
    region passed explicitly) over the nine names `audit_evidence_table_names()` returns in
    `services/govern_audit_posture_service.py`, read fresh AFTER the write rather than taken
    from the write's own response. **PITR PROTECTS FORWARD ONLY, which is the whole limit of
    what this buys:** earliest restorable is `2026-12-08T08:52:06-06:00` on the eight newly
    enabled (the instant of the write) and `2026-12-04T11:46:48-06:00` on
    `fsi-control-plane-govern-operations` from its earlier hand-enable. Nothing before those
    instants is recoverable, so 9/9 says a backup now exists - never that history does.
    AND RECOVERABILITY IS NOT DETECTION: a deletion that can be restored is still one that
    nothing recorded, so the third reason below is narrowed rather than removed. (Deliberately
    phrased without repeating the claim-word: a cardinality pin in
    `test_govern_use_case_evidence_snapshot.py` counts occurrences of it here, on the argument
    that a module which keeps acquiring sentences about the property is drifting towards
    asserting it. Restating a refusal twice made is not worth moving that pin for.)
    Deletion protection moved too, on 2026-12-08: it was 0/9 and is now **9/9 in
    us-east-1** (9 of 132 account-wide, from 0 of 132), verified by a fresh
    describe_table per table. SCOPED TO THESE NINE ON PURPOSE - the other fourteen
    `fsi-control-plane-*` tables stay disposable because they are caches that can be
    re-derived. It closes the whole-store case and NOT the item case: `DeleteTable`
    fails, `DeleteItem` does not, and the principal can still bypass retention. Encryption is weaker than "no customer-managed key" suggested:
    `describe_table` returns **no `SSEDescription` at all** on any of the nine, which is
    AWS-OWNED default encryption, a tier below the AWS-managed key.
    `infrastructure/environments/dev/main.tf` DECLARES `point_in_time_recovery { enabled =
    true }` for **all nine**, not only the durable evidence table, while the live read
    returns `DISABLED` on eight - so the recovery control a reader might assume is behind
    this is declared-but-not-in-force for eight of the nine, and in force on the ninth only
    because an operator ran `update_continuous_backups` by hand, not because the declaration
    took effect.
  * **The digest travels in the same unsigned document as the content it covers.**
    `content_sha256` on the snapshot is a REAL recomputable SHA-256 (see
    `govern_use_case_evidence.content_digest`), and that model's own field description already
    makes exactly this concession: *"NOT tamper-evidence, because the digest travels in the
    same unsigned document."* Anyone who can edit the stored package can recompute the digest
    beside it.

**Therefore: persistence buys ANSWERABILITY OVER TIME, NOT INTEGRITY.** A surface that
implied a dated snapshot was tamper-evident would be the most consequential dishonesty
available on an audit surface, because a false assurance inside a compliance artefact is
load-bearing in the reader's decision not to verify. The platform's existing audit export is
literally named `'AVA Audit Event Export v2 (unattested)'` for this reason, and
`SNAPSHOT_ARTEFACT_FORMAT` below matches that standard deliberately:
`"AVA Use-Case Evidence Snapshot v1 (unattested)"`. The word is in the artefact's own name so
it survives being copied out of this module.

`PERSISTENCE_IS_NOT_TAMPER_EVIDENCE` is the sentence, and it is carried as a FIELD VALUE on
every response here (`integrity_note`) rather than left in a docstring. A docstring is read
by the next author; a field reaches the screen.

═══════════════════════════════════════════════════════════════════════════════════════
THE SCHEMA MUST TOLERATE THE 31-ITEM TAXONOMY CHANGING, AND THAT IS WHY `package` IS A DICT
═══════════════════════════════════════════════════════════════════════════════════════
THE WHOLE POINT OF A SNAPSHOT IS READING AN OLD ONE. So the one failure this schema may not
have is a snapshot that stops parsing because the catalog moved. `EvidenceSnapshot.package`
is therefore `Dict[str, Any]` - the package EXACTLY as it was serialized, never re-validated
against `UseCaseEvidenceResponse`.

A typed `package: UseCaseEvidenceResponse` would look tidier and is the trap. That model
nests SIX str-Enums (`EvidenceDomain`, `EvidenceStatus`, `EvidenceGapKind`, `EvidenceScope`,
`StageExpectation`, `LifecycleStage`), and pydantic rejects an enum value it does not know.
So renaming one domain, retiring one gap kind, or dropping one lifecycle stage would make
every previously-stored snapshot unparseable - `_from_item` would return None and the row
would **silently VANISH** from the list, logged as "unparseable". The surface would answer
"there are no snapshots for this use case", which is believable and completely wrong.

That hazard is not hypothetical here. It is the one recorded on `UseCaseTierProposal`, whose
own comment says the strict validator *"was written, it broke a test that was RIGHT"*, and it
is live today on `UseCaseTierRecord`, whose `_carries_every_factor` validator means adding an
eleventh factor would make every stored tier record unparseable.

Concretely, the five properties that make a snapshot written today readable after a
taxonomy change:

  1. `package` is an opaque dict. No enum, no item id, no domain name is validated on read.
  2. There is NO validator asserting an item count, a domain count, or any item id. A
     snapshot of 31 items and a snapshot of 34 are both valid rows.
  3. The list/summary view reads `EvidenceSnapshot`'s OWN flat scalar counts, never the
     package body - so a list of snapshots spanning three taxonomy generations renders
     without parsing any of them.
  4. `taxonomy_item_count` / `taxonomy_domain_count` are recorded AS CAPTURED and are
     deliberately NOT compared against today's catalog for validity. The comparison is
     PUBLISHED (`taxonomy_drifted`) so a reader can see the taxonomy moved, which is the
     whole reason to record the fingerprint rather than to enforce it.
  5. `_from_item` returns None rather than raising, and the service COUNTS what it could not
     parse and publishes that count - so if this tolerance is ever defeated anyway, the loss
     is visible as a number instead of as an empty list.

A SNAPSHOT IS IMMUTABLE AND APPEND-ONLY. Never edited, never superseded, never deleted by
this code: two snapshots of one use case a month apart are two rows, and the older one is the
artefact. That is also why the store is keyed per snapshot rather than per use case - see
`GovernUseCaseEvidenceService.snapshot_sort_key`.
"""

from __future__ import annotations

import hashlib
import uuid
from datetime import datetime
from typing import Any, Dict, List, Optional, Tuple

from pydantic import BaseModel, ConfigDict, Field, field_validator, model_validator

from models.govern_use_case_evidence import EVIDENCE_DOMAINS, all_evidence_specs

# ───────────────────────── the claim, and the refusal of a bigger one ─────────────────────


#: THE SENTENCE. Carried as `integrity_note` on every response in this module, so it reaches
#: rendered copy rather than living only in a docstring. Phrased to match the standard the
#: platform already set on `content_sha256` - "NOT tamper-evidence, because the digest
#: travels in the same unsigned document" - and extended with the substrate facts, because a
#: reader who knows the digest is unsigned may still assume the ROW cannot be altered.
PERSISTENCE_IS_NOT_TAMPER_EVIDENCE = (
    "PERSISTENCE BUYS ANSWERABILITY OVER TIME, NOT INTEGRITY. This snapshot is NOT "
    "tamper-evidence. Three separate reasons, (1) and (2) measured on 2026-12-01 and (3) "
    "re-measured on 2026-12-07: (1) there are "
    "ZERO signing primitives anywhere in this backend - no KMS Sign, no HMAC, no hash "
    "chain, no merkle tree - so nothing can attest that the stored row is the row that was "
    "written; (2) `content_sha256` is a real recomputable digest but it travels in the same "
    "UNSIGNED document as the content it covers, so anyone who can edit the package can "
    "recompute it; (3) the substrate. This clause said the store underneath has "
    "point-in-time recovery DISABLED, then 1 of 9; measured 2026-12-08 by a fresh "
    "describe_continuous_backups per table over the nine audit tables, PITR is enabled on "
    "9 of 9 in us-east-1 and 0 of 9 in us-east-2. PITR PROTECTS FORWARD ONLY - earliest "
    "restorable is the instant of enablement (2026-12-08 for eight of them), so nothing "
    "before that is recoverable, and a recoverable deletion is still an untraceable one "
    "because nothing records that it happened; deletion protection was 0 of 9 and is 9 of 9 in us-east-1 as of 2026-12-08, which stops the table being dropped but not an item being edited; and none "
    "of the nine reports any SSEDescription, which is AWS-owned encryption. So the row can "
    "still be altered or deleted without trace; what changed is that a deletion in us-east-1 "
    "is now recoverable, not that it would be noticed. The Terraform DECLARES recovery "
    "enabled for all nine, and the drift is now INVERTED rather than closed: it is in force "
    "on all nine, but it got there by hand rather than by an apply, so the declaration is "
    "still not the reason and an apply from a root that holds no state could turn it back "
    "off. What a snapshot does "
    "establish is that a package with these contents was produced by this platform at the "
    "stated time and has been retrievable since."
)

#: The artefact's own name, carried on every response. MATCHES THE EXISTING STANDARD: the
#: platform's audit export is `'AVA Audit Event Export v2 (unattested)'`, which states its
#: own limitation in the one string most likely to be copied into a filename, an email or a
#: screenshot. The word `unattested` is in the NAME on purpose - a disclosure that lives only
#: in a sibling field is a disclosure a renderer can drop.
SNAPSHOT_ARTEFACT_FORMAT = "AVA Use-Case Evidence Snapshot v1 (unattested)"


def _taxonomy_fingerprint() -> str:
    """A short stable digest of the evidence CATALOG, so a snapshot is readable in its terms.

    A snapshot taken last quarter under a different catalog is still evidence of what the
    package said; it is NOT evidence about today's taxonomy. Storing this with the row is
    what lets a read say which of the two a reader is looking at, instead of silently
    re-interpreting an old package under new item names.

    Over ids AND names AND domains AND `first_expected_at`: a recalibration that renames
    nothing but moves an item's first-expected stage changes which packages legitimately
    show it as a gap, which is exactly the drift this has to catch.

    DELIBERATELY NOT A VALIDATION INPUT. Nothing refuses a row whose fingerprint differs -
    see the module docstring, property 4. This is the same shape as
    `govern_use_case_tiering.FACTOR_SET_FINGERPRINT`, which is also recorded and published
    rather than enforced.
    """
    material = "|".join(
        f"{spec.id}:{spec.domain.value}:{spec.name}:{spec.first_expected_at.value}"
        for spec in all_evidence_specs()
    )
    return hashlib.sha256(material.encode("utf-8")).hexdigest()[:12]


#: The catalog digest, stamped onto every snapshot written. Computed at import, like
#: `FACTOR_SET_FINGERPRINT`, because the catalog is a module-level constant.
TAXONOMY_FINGERPRINT: str = _taxonomy_fingerprint()

#: How many items and domains the catalog holds in THIS build. Recorded on each snapshot so a
#: reader comparing two snapshots can see the taxonomy grew, rather than concluding that an
#: item was dropped from a package. DERIVED from the catalog, never typed as a literal: 31
#: and 6 as measured 2026-12-01, and a literal here would be a second source of truth that
#: goes stale the first time an item lands.
TAXONOMY_ITEM_COUNT: int = len(all_evidence_specs())
TAXONOMY_DOMAIN_COUNT: int = len(EVIDENCE_DOMAINS)


def new_snapshot_id() -> str:
    """`evs-<12 lowercase hex>`.

    SERVER-GENERATED, never caller-supplied. The id is the snapshot's identity in an
    append-only store, so a caller who could choose it could overwrite a snapshot that
    already exists - which on an evidence artefact is the one write this store must not
    offer. Twelve hex characters rather than the use-case anchor's ten because there are
    many snapshots per use case and only one anchor.
    """
    return f"evs-{uuid.uuid4().hex[:12]}"


# ───────────────────────────── the stored artefact ─────────────────────────────


class EvidenceSnapshot(BaseModel):
    """ONE dated evidence package, as stored. Immutable: never edited, never deleted here.

    **NOT TAMPER-EVIDENCE.** See `PERSISTENCE_IS_NOT_TAMPER_EVIDENCE`, which this model
    carries onto every response that returns it. The three reasons in one line: no signing
    primitive exists in this backend, the digest travels inside the same unsigned document as
    the content it covers, and the DynamoDB table underneath has point-in-time recovery and
    deletion protection both off. A snapshot answers *"what did the package say on this
    date"*; it cannot answer *"has this row been altered since"*.

    `package` IS AN OPAQUE DICT AND THAT IS THE LOAD-BEARING DECISION IN THIS FILE. The 31-
    item, six-domain taxonomy will change, and the whole point of a snapshot is that an OLD
    one still reads. A typed `UseCaseEvidenceResponse` here would nest six str-Enums, so
    renaming one domain or retiring one gap kind would make every stored row unparseable -
    and because `_from_item` returns None on a parse failure, those rows would VANISH from
    the list rather than erroring. The surface would then report "no snapshots" for a use
    case that has twelve. See the module docstring for the full argument and the four other
    properties that follow from it.

    NO `extra="forbid"`, matching `UseCaseTierRecord`, `UseCaseTierProposal` and
    `ArtefactRecord`, and for the same reason: this model is server-constructed and then
    rehydrated from storage, so forbidding extras buys no safety and costs forward
    compatibility - a field added and later rolled back would turn every stored row into an
    unparseable one. The REQUEST model forbids extras, for the different reason that a caller
    must not be able to supply a date or a digest.
    """

    snapshot_id: str = Field(
        description="`evs-<12 hex>`. Server-generated; see `new_snapshot_id`."
    )
    use_case_id: str
    captured_at: datetime = Field(
        description=(
            "When the package was produced. REQUIRED with NO DEFAULT and stamped by the "
            "server at the moment of the write. A model-defaulted date is a date nobody "
            "observed, and a CALLER-supplied date on an evidence artefact is a "
            "caller-supplied audit trail - which is the entire value of a dated snapshot "
            "handed to whoever is asking for one."
        )
    )
    captured_by: str = Field(
        description=(
            "The authenticated actor who asked for the snapshot, from `audit_actor`. This is "
            "NOT an approver and must never be rendered as one: nobody signs an evidence "
            "package, and this store has no approver field precisely so that it cannot "
            "appear to have been signed."
        )
    )
    reason: Optional[str] = Field(
        None,
        description=(
            "Why this snapshot was taken, recorded verbatim. Optional: a snapshot with no "
            "stated reason is still a dated artefact, and demanding one would mean the "
            "cheapest moment to capture evidence is also the moment somebody has to compose "
            "a sentence."
        ),
    )

    # ── what was captured, as a dict on purpose ────────────────────────────────

    package: Dict[str, Any] = Field(
        description=(
            "The evidence package EXACTLY as serialized at capture time, and deliberately "
            "NOT typed as `UseCaseEvidenceResponse`. Nothing re-validates it on read, so a "
            "snapshot written today still parses after an item is added, renamed or retired "
            "- which is the only way an OLD snapshot stays readable, and the entire reason "
            "the store exists. See the module docstring."
        )
    )
    include_live_signals: bool = Field(
        description=(
            "Whether the five slow/billable AWS reads were paid for when this package was "
            "produced. RECORDED BECAUSE IT CHANGES WHAT THE PACKAGE MEANS, not as a "
            "performance note: with it off, the items behind those reads report "
            "`collectable: not-requested`, which is an UNKNOWN and not a measured absence. "
            "So a `false` snapshot UNDERSTATES what had been collected, and comparing one "
            "against a `true` snapshot would read as regression where it is a different "
            "question having been asked."
        )
    )
    package_live: bool = Field(
        description=(
            "The `live` flag OF THE PACKAGE at capture time - i.e. whether the underlying "
            "reads answered. SEPARATE from the `live` on the response that returns this "
            "snapshot, which is about whether the SNAPSHOT STORE answered. A durably stored "
            "snapshot of an unreadable estate is a live read of a non-live package, and "
            "collapsing the two would publish the first as the second."
        )
    )
    package_source: str = Field(
        description="The package's own `source` at capture time. Stored, never recomputed."
    )
    content_sha256: Optional[str] = Field(
        None,
        description=(
            "The package's own REAL SHA-256 over the canonical serialization of its items, "
            "copied as captured and recomputable by any reader with "
            "`govern_use_case_evidence.content_digest`. Null when the package resolved no "
            "items.\n\n"
            "IT ESTABLISHES that the item list in `package` is the list that was hashed. IT "
            "IS NOT TAMPER-EVIDENCE and PERSISTING IT DOES NOT MAKE IT SO: the digest sits "
            "inside the same unsigned row as the content it covers, so anyone who can edit "
            "the package can recompute it, and the table it sits in has no point-in-time "
            "recovery and no deletion protection. See "
            "`PERSISTENCE_IS_NOT_TAMPER_EVIDENCE`."
        ),
    )

    # ── flat counts, so a list view never parses a package ─────────────────────

    collected_count: int = 0
    collectable_count: int = 0
    not_collectable_count: int = 0
    total_count: int = 0
    gap_count: int = 0
    platform_gap_count: int = 0
    domain_count: int = 0
    current_stage: Optional[str] = Field(
        None,
        description=(
            "The lifecycle stage the use case was AT when captured, as a plain STRING rather "
            "than a `LifecycleStage`. A str-Enum here would refuse to load a snapshot taken "
            "at a stage that has since been renamed or retired - the same taxonomy-tolerance "
            "rule the package itself follows, applied to the one field most likely to move."
        ),
    )
    evidence_expected_at_stage: bool = Field(
        False,
        description=(
            "As captured. False for a pre-governance, terminal or ungoverned use case, where "
            "every gap count is zero BY CONSTRUCTION - so a zero `gap_count` on this summary "
            "must be read together with this flag, exactly as on the live package."
        ),
    )

    # ── which taxonomy produced it ─────────────────────────────────────────────

    taxonomy_fingerprint: str = Field(
        description=(
            "The evidence catalog this package was produced under. A snapshot whose "
            "fingerprint differs from `TAXONOMY_FINGERPRINT` was produced against different "
            "item ids, names, domains or stage expectations, and its counts must not be "
            "silently compared against today's. PUBLISHED, NEVER ENFORCED: a row with an old "
            "fingerprint loads normally, because a validator that refused to load it could "
            "not let anyone read the fingerprint that explains it."
        )
    )
    taxonomy_item_count: int = Field(
        description=(
            "How many items the catalog held when captured - 31 as measured 2026-12-01. "
            "Stored so a later reader can tell a package that is SHORT of today's catalog "
            "from one produced before the catalog grew. Deliberately not asserted against "
            "`TAXONOMY_ITEM_COUNT`."
        )
    )
    taxonomy_domain_count: int = Field(
        description="How many domains the catalog held when captured - 6 as measured 2026-12-01."
    )
    artefact_format: str = Field(
        default=SNAPSHOT_ARTEFACT_FORMAT,
        description=(
            "The artefact's own name, carrying `(unattested)` inside it. Matches the "
            "platform's existing `'AVA Audit Event Export v2 (unattested)'` standard so the "
            "limitation survives being copied into a filename or a screenshot."
        ),
    )

    @field_validator("snapshot_id", "use_case_id", "captured_by", "package_source")
    @classmethod
    def _not_blank(cls, value: str) -> str:
        """A whitespace id or actor passes a bare `str` annotation and is not one."""
        if not value.strip():
            raise ValueError(
                "snapshot_id, use_case_id, captured_by and package_source must all carry a "
                "value. A snapshot with no id cannot be fetched back, and one with no actor "
                "is a dated artefact nobody can be asked about."
            )
        return value.strip()

    # NO VALIDATOR ASSERTS AN ITEM COUNT, A DOMAIN COUNT, OR ANY ITEM ID, AND THAT IS THE
    # POINT OF THIS MODEL. A `_carries_every_item` validator in the shape of
    # `UseCaseTierRecord._carries_every_factor` is the obvious next edit and it is a DATA-LOSS
    # HAZARD here: the first time an item is added to the 31, every stored snapshot would stop
    # parsing, `_from_item` would return None, and the rows would vanish from the list while
    # being logged as "unparseable". The surface would answer "no snapshots exist" for a use
    # case with a year of them.
    #
    # The invariant that CAN be enforced without that cost is enforced at the WRITE, in
    # `capture_snapshot`, which is the only path that creates a snapshot and which copies the
    # counts off the live package rather than taking them from a caller. The READ is
    # deliberately tolerant. `taxonomy_fingerprint` exists so a reader can SEE that the
    # catalog moved - and a validator that refuses the row cannot let anyone read it.

    @property
    def is_from_current_taxonomy(self) -> bool:
        """Whether this snapshot was produced under the catalog this build holds.

        A PROPERTY rather than a stored field, because it is a function of
        `taxonomy_fingerprint` and the current build - a stored copy would be a statement
        about the build that wrote it, which is never the question being asked.
        """
        return self.taxonomy_fingerprint == TAXONOMY_FINGERPRINT


class EvidenceSnapshotSummary(BaseModel):
    """One snapshot WITHOUT its package. The list row.

    A SEPARATE TYPE RATHER THAN AN `EvidenceSnapshot` WITH THE PACKAGE NULLED. Two reasons,
    and the second is the one that matters:

      * SIZE. A package is 31 items with prose on each. A list of twelve snapshots would be
        hundreds of kilobytes of body for a view whose job is to show dates.
      * A nullable `package` would make "this snapshot has no package" and "this response did
        not include the package" the same value. The first is a corrupt artefact and the
        second is a list view working correctly, and nothing downstream could tell them
        apart. The type IS the distinction, so a caller holding a summary cannot mistake it
        for the artefact.

    `taxonomy_drifted` is RESOLVED HERE rather than left to the client, because the
    comparison needs the build's own fingerprint and a client does not have it.
    """

    snapshot_id: str
    use_case_id: str
    captured_at: datetime
    captured_by: str
    reason: Optional[str] = None
    include_live_signals: bool
    package_live: bool
    package_source: str
    content_sha256: Optional[str] = None
    collected_count: int
    collectable_count: int
    not_collectable_count: int
    total_count: int
    gap_count: int
    platform_gap_count: int
    domain_count: int
    current_stage: Optional[str] = None
    evidence_expected_at_stage: bool
    taxonomy_fingerprint: str
    taxonomy_item_count: int
    taxonomy_domain_count: int
    taxonomy_drifted: bool = Field(
        description=(
            "True when this snapshot's catalog fingerprint differs from the one this build "
            "holds. The snapshot is still exactly what it was; it is no longer directly "
            "comparable against a package produced today, and its counts have a different "
            "denominator. Resolved server-side because a client cannot know the build's "
            "fingerprint."
        )
    )

    @classmethod
    def of(cls, snapshot: EvidenceSnapshot) -> "EvidenceSnapshotSummary":
        """Project a stored snapshot onto its list row. The ONE place that projection lives.

        Reads the snapshot's OWN flat counts and NEVER the package body - which is what makes
        a list spanning three taxonomy generations renderable without parsing any of them.
        """
        return cls(
            snapshot_id=snapshot.snapshot_id,
            use_case_id=snapshot.use_case_id,
            captured_at=snapshot.captured_at,
            captured_by=snapshot.captured_by,
            reason=snapshot.reason,
            include_live_signals=snapshot.include_live_signals,
            package_live=snapshot.package_live,
            package_source=snapshot.package_source,
            content_sha256=snapshot.content_sha256,
            collected_count=snapshot.collected_count,
            collectable_count=snapshot.collectable_count,
            not_collectable_count=snapshot.not_collectable_count,
            total_count=snapshot.total_count,
            gap_count=snapshot.gap_count,
            platform_gap_count=snapshot.platform_gap_count,
            domain_count=snapshot.domain_count,
            current_stage=snapshot.current_stage,
            evidence_expected_at_stage=snapshot.evidence_expected_at_stage,
            taxonomy_fingerprint=snapshot.taxonomy_fingerprint,
            taxonomy_item_count=snapshot.taxonomy_item_count,
            taxonomy_domain_count=snapshot.taxonomy_domain_count,
            taxonomy_drifted=not snapshot.is_from_current_taxonomy,
        )


# ───────────────────────────── the request ─────────────────────────────


#: Body keys that would let a caller author the artefact's own provenance. Refused BY NAME,
#: with an explanation, rather than only by `extra="forbid"`: pydantic's "Extra inputs are
#: not permitted" does not say WHY, and an uninterpretable 422 gets worked around rather than
#: fixed. The work-around available here is the dangerous one - supply a date and the dated
#: artefact is dated by whoever asked for it.
#:
#: A MODULE-LEVEL CONSTANT, NOT A CLASS ATTRIBUTE, for the reason
#: `CLIENT_SUPPLIED_TIER_KEYS` records: in pydantic v2 a leading-underscore assignment in a
#: model body becomes a `ModelPrivateAttr`, so `k in cls._KEYS` would not do what it reads
#: like.
CLIENT_SUPPLIED_PROVENANCE_KEYS: Tuple[str, ...] = (
    "captured_at",
    "captured_by",
    "snapshot_id",
    "content_sha256",
    "package",
    "taxonomy_fingerprint",
    "package_live",
    "package_source",
)


class EvidenceSnapshotRequest(BaseModel):
    """The POST body: an optional reason, and whether to pay for the slow reads. NOTHING ELSE.

    `extra="forbid"` plus the named refusal below are two layers on one rule, and both are
    deliberate. EVERY field of the stored artefact that carries provenance - the date, the
    actor, the id, the digest, and the package itself - is produced by the server. A caller
    who could supply any of them could author an evidence artefact and its own audit trail in
    one request, which is strictly worse than having no snapshot at all: a fabricated dated
    package is load-bearing in a reader's decision not to verify, where a missing one is
    merely missing.
    """

    model_config = ConfigDict(extra="forbid")

    reason: Optional[str] = Field(
        None,
        max_length=4000,
        description="Why this snapshot is being taken. Optional, recorded verbatim.",
    )
    include_live_signals: bool = Field(
        False,
        description=(
            "Pay for the five slow/billable AWS reads (fleet fan-out, control-action feed, "
            "account posture probe, GuardDuty, resilience assurance) so the items behind "
            "them are resolved rather than reported `not-requested`. OFF by default, exactly "
            "as on the live read. RECORDED ON THE SNAPSHOT either way, because it changes "
            "what the package MEANS - a snapshot taken without it understates what had been "
            "collected, and a reader comparing two snapshots that differ on this flag would "
            "otherwise read a different question as a change in the estate."
        ),
    )
    actor: Optional[str] = Field(
        None,
        description=(
            "NOT a caller-supplied identity in practice: the route overwrites this with "
            "`audit_actor(request, x_user_email)` whenever that resolves to a real principal. "
            "Present so the body still carries an attributable actor in the dev-auth path, "
            "matching the tier and lifecycle write routes. Note `captured_by` is refused by "
            "name - this field is the input the server may override, not the stored value."
        ),
    )

    @model_validator(mode="before")
    @classmethod
    def _refuse_caller_authored_provenance(cls, data: object) -> object:
        if isinstance(data, dict):
            offenders = sorted(k for k in data if k in CLIENT_SUPPLIED_PROVENANCE_KEYS)
            if offenders:
                raise ValueError(
                    f"the snapshot's provenance is produced by the SERVER and may not be "
                    f"supplied by a caller; remove {offenders}. The date, the actor, the id, "
                    "the digest and the package itself are all stamped at the moment of the "
                    "write. A caller who could supply them would be authoring both an "
                    "evidence artefact and the audit trail that vouches for it, which is "
                    "worse than having no snapshot: a fabricated dated package is "
                    "load-bearing in a reader's decision not to verify."
                )
        return data


# ───────────────────────────── the responses ─────────────────────────────


class EvidenceSnapshotStoreSnapshot(BaseModel):
    """One READ of the snapshot store. Carries `live` so the TTL cache can refuse to cache it.

    TRI-STATE `source`, for the reason the lifecycle and tier stores spell out at length:
    `dynamodb` (the table answered), `memory` (no table is CONFIGURED, so this process's dict
    IS the store), `unavailable` (a table is configured and the call FAILED). A boolean cannot
    carry those three, and collapsing the last two reports an absent setting as an outage -
    and, in the other direction, an outage as an absent setting, which is the direction that
    publishes a believable zero.

    `live` is True only for `source="dynamodb"`. That is what `should_cache=lambda r: r.live`
    keys off: an `unavailable` read must never be cached, or one transient failure pins the
    surface to unreadable for a whole TTL window, and a `memory` read must not be cached
    either because the dict it came from is already in this process.

    NOTE THE NAME COLLISION AND WHAT IT MEANS. "Snapshot" here is a READ of the store, and
    `EvidenceSnapshot` is the stored ARTEFACT. They are different things, and `live` is about
    this one: whether the store answered, never whether the stored packages were live. Those
    carry their own `package_live`.
    """

    snapshots: List[EvidenceSnapshot] = Field(default_factory=list)
    unparseable: int = Field(
        0,
        description=(
            "Rows this build could not parse. PUBLISHED, not just logged, because a snapshot "
            "that cannot be read is indistinguishable from a snapshot that was never taken - "
            "and on an evidence store the second is a believable answer to the first. See "
            "the module docstring on why the schema is shaped to make this number zero even "
            "after the taxonomy moves."
        ),
    )
    source: str
    live: bool


class EvidenceSnapshotListResponse(BaseModel):
    """The dated snapshots held for one use case, newest first. Summaries, not packages.

    `live` IS ABOUT THE READ, NOT THE ROWS. An empty `snapshots` with `live=True` is a
    measured absence - nobody has captured one. An empty `snapshots` with `live=False` is
    UNKNOWN, and rendering it as "no snapshots have been taken" would answer an outage with a
    fact about the use case.
    """

    use_case_id: str
    snapshots: List[EvidenceSnapshotSummary] = Field(default_factory=list)
    snapshot_count: int = 0
    unparseable: int = 0
    latest_captured_at: Optional[datetime] = Field(
        None,
        description=(
            "The newest snapshot's date, or null when there are none. Null is NOT a date and "
            "must not be rendered as 'never' when `live` is False."
        ),
    )
    earliest_captured_at: Optional[datetime] = Field(
        None,
        description=(
            "The oldest snapshot's date. THE ANSWER TO 'HOW FAR BACK CAN YOU GO', which is "
            "the question a dated store exists to answer and which no count can answer. A "
            "store holding twelve snapshots all from this week cannot answer a question "
            "about 1 November, and only this field says so."
        ),
    )
    taxonomy_fingerprint: str = Field(
        default=TAXONOMY_FINGERPRINT,
        description="The catalog THIS BUILD holds, so a client can see which rows have drifted.",
    )
    integrity_note: str = Field(
        default=PERSISTENCE_IS_NOT_TAMPER_EVIDENCE,
        description=(
            "The standing disclosure, carried as a VALUE so it reaches rendered copy. A "
            "dated list of stored evidence packages is exactly the surface on which a reader "
            "would otherwise assume integrity, and nothing here provides it."
        ),
    )
    artefact_format: str = SNAPSHOT_ARTEFACT_FORMAT
    live: bool
    source: str = Field(description="dynamodb | memory | unavailable | invalid-id")
    note: Optional[str] = None


class EvidenceSnapshotResponse(BaseModel):
    """ONE dated snapshot with its package, or a stated reason there is none.

    `snapshot` is null in three different situations and the OTHER FIELDS are what separate
    them, which is why this is a model and not a bare `Optional[EvidenceSnapshot]`:
    the store answered and holds no such id (`live=True`), the store could not be read
    (`live=False, source="unavailable"`), or the anchor was malformed so no lookup happened
    (`source="invalid-id"`). A client that received a bare null could not tell the first from
    the second, and the first is a 404 while the second is emphatically not.
    """

    use_case_id: str
    snapshot_id: str
    snapshot: Optional[EvidenceSnapshot] = Field(
        None,
        description=(
            "The stored artefact, package included. Null when it was not found OR not "
            "readable - read `live` and `source` to tell those apart."
        ),
    )
    taxonomy_fingerprint: str = Field(
        default=TAXONOMY_FINGERPRINT,
        description="The catalog this BUILD holds. Compare against the snapshot's own.",
    )
    taxonomy_drifted: Optional[bool] = Field(
        None,
        description=(
            "True when the stored snapshot was produced under a different catalog. NULL when "
            "there is no snapshot to compare - null is not 'has not drifted'."
        ),
    )
    integrity_note: str = Field(
        default=PERSISTENCE_IS_NOT_TAMPER_EVIDENCE,
        description=(
            "The standing disclosure, carried as a VALUE. This is the response that hands a "
            "reader a dated compliance document, so it is the response on which an implied "
            "integrity claim would do the most damage."
        ),
    )
    artefact_format: str = SNAPSHOT_ARTEFACT_FORMAT
    live: bool
    source: str = Field(description="dynamodb | memory | unavailable | invalid-id")
    note: Optional[str] = None


class EvidenceSnapshotCaptureResponse(BaseModel):
    """The result of a capture: the snapshot written, and whether it was actually DURABLE.

    `durable` IS SEPARATE FROM `live` AND BOTH ARE NEEDED. `live` says the write reached
    DynamoDB. `durable` says the same thing in the word that matters to a reader of an
    evidence artefact, and the `note` says what to do when it is False - because a snapshot
    held only in this process's memory is REAL (somebody took it) and NOT DURABLE (invisible
    to every other process, gone on restart), which is two true things where a bare
    `live=False` is one ambiguous one.

    AND `durable` STILL DOES NOT MEAN TAMPER-EVIDENT. A durable row in a table with no
    point-in-time recovery and no deletion protection can be altered or deleted without
    trace. `integrity_note` says so on every one of these.
    """

    use_case_id: str
    snapshot: Optional[EvidenceSnapshot] = Field(
        None,
        description=(
            "The snapshot as written. Null ONLY when the package could not be produced at "
            "all, in which case nothing was stored and `note` says why - a snapshot of an "
            "unreadable package would be a dated artefact asserting nothing."
        ),
    )
    durable: bool = Field(
        description=(
            "Whether the write reached the store. False means the snapshot exists in this "
            "process only: invisible to every other process, lost on restart, and NOT "
            "durable evidence. Named rather than inferred from `live` because this is the "
            "word a reader of an evidence artefact needs."
        )
    )
    taxonomy_fingerprint: str = TAXONOMY_FINGERPRINT
    integrity_note: str = PERSISTENCE_IS_NOT_TAMPER_EVIDENCE
    artefact_format: str = SNAPSHOT_ARTEFACT_FORMAT
    live: bool
    source: str = Field(description="dynamodb | memory | unavailable | invalid-id")
    note: Optional[str] = None
