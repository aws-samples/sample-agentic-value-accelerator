"""Telling a SEEDED incident from a MEASURED one — one predicate, every module.

WHY THIS FILE EXISTS
--------------------
The predicate already existed, in exactly one place the backend could not reach:
`frontend/src/components/govern/operations/incidentProvenance.ts`. So
`/govern/operations` correctly badged all six rows of the reference account's incident
store as demo seed, while the FLEET service joined the SAME rows into `open_incidents`
with no provenance filter at all — and from there into `_derive_governance_status`
("review needed"), `_derive_risk_score` (+14 per incident), `_needs_attention`, and the
Agent Registry's `openIncidents * 12` risk charge. Two surfaces, one set of rows, and
only one of them knew the rows were plants.

`live: true` from DynamoDB is the backend's honest answer about the TRANSPORT: the table
was reachable and it answered. It is not an answer to "is this row a measurement of my
estate". A seeded row read out of a real table is still a seeded row, and a governance
verdict derived from one is a fabricated verdict under a Live badge.

THE MARKER VOCABULARY IS THE SEEDER'S, NOT A NEW ONE
----------------------------------------------------
`scripts/demo/seed_ai_ops_demo.py` marks every incident it writes TWICE (that script,
lines 566 and 730):

  * the human-visible `title` gets the `"[DEMO] "` prefix, and
  * `tags` gets BOTH a bare `"demo-seed"` entry and a slug entry `"AVA-DEMO-SEED:<slug>"`.

`services/govern_audit_service.py` reads the same two markers for audit EVENTS, and the
teardown (`marked_slug` in that same seeder) reads them to decide what it may delete.

WHICH RULE, AND WHY NOT THE OTHER ONE
-------------------------------------
This module ports the FRONTEND rule verbatim: a tag marker is sufficient, and the title
prefix is accepted as a fallback. It deliberately does NOT use the stricter
prefix-AND-token rule that `govern_audit_service.is_seeded_event` and the teardown apply.

The difference is not stylistic, and both choices are defensible, so here is the whole
argument:

  * The strict AND rule exists for audit EVENTS because `decision_context` is a field this
    repo QUOTES INTO — the attestation route copies an attestation's own notes there, and
    a seeded note made 16 GENUINE audit records carry the token. A token-only rule
    misclassified all 16 as plants. `tags` on an incident is not quoted into by anything,
    so that failure mode does not exist here.
  * The teardown needs AND because it DELETES. Over-classifying there destroys real data.
    This module only ever moves a row out of a graded numerator, so over-classifying
    understates a finding instead of deleting evidence — but understating a finding is
    still the dangerous direction, which is why BOTH buckets are always published
    (`seeded + measured == total`) and the caller must print the denominator.
  * Agreement is the property being bought. The defect was two surfaces disagreeing about
    the same six rows. A second, stricter server-side rule would reintroduce exactly that
    disagreement in a narrower form — a row with the tag but an edited title would be
    seeded on `/govern/operations` and measured on `/govern/fleet`.

So: same rule as the renderer, both buckets always published, predicate named on the wire.
"""

from __future__ import annotations

from typing import Iterable, Optional, Sequence

#: The bare tag `seed_ai_ops_demo.py` writes on every incident it creates (that script,
#: line 730: `["demo-seed", slug_tag(...)]`).
DEMO_SEED_TAG = "demo-seed"

#: The marker token the same script embeds in its per-row slug tag, e.g.
#: `AVA-DEMO-SEED:oncall-gap`. Matched as a PREFIX of a tag, because the slug varies.
DEMO_SEED_MARKER = "AVA-DEMO-SEED"

#: The display prefix the same script prepends to the stored title (that script, line 566).
#: Kept in the store untouched — the teardown matches on it.
DEMO_TITLE_PREFIX = "[DEMO] "

#: The sentence a response puts in its `source`/`note` so a reader can see WHICH predicate
#: separated the two buckets. Never publish a seeded/measured split without it: a number
#: whose detector is not named is a number nobody can check.
SEEDED_PREDICATE_NOTE = (
    "seeded rows identified by the demo seeder's own markers — a `demo-seed` or "
    "`AVA-DEMO-SEED:<slug>` tag, else a `[DEMO] ` title prefix "
    "(scripts/demo/seed_ai_ops_demo.py); the same predicate /govern/operations renders"
)


def is_seeded_incident(
    title: Optional[str] = None,
    tags: Optional[Iterable[str]] = None,
) -> bool:
    """Is this incident seeded demo data rather than something that happened?

    Tag first (structural), title prefix second (fallback for a row written before the
    tag scheme existed). Takes the two fields rather than a model so a dict row, a
    pydantic `Incident` and a test fixture all reach the same code.

    Returns a bool rather than a tri-state deliberately: the only two consequences are
    "exclude from the measured bucket" and "do not", and an unclassifiable row must fall
    on the side of being COUNTED as measured — which `False` here does. The asymmetry is
    then handled by the caller publishing both buckets, so a row this function cannot
    classify is visible in the total rather than silently dropped.
    """
    for tag in tags or ():
        text = str(tag)
        if text == DEMO_SEED_TAG:
            return True
        if text.startswith(DEMO_SEED_MARKER):
            return True
    return (title or "").startswith(DEMO_TITLE_PREFIX)


def is_seeded_record(record) -> bool:
    """`is_seeded_incident` against anything carrying `.title` / `.tags` or those keys."""
    if isinstance(record, dict):
        return is_seeded_incident(record.get("title"), record.get("tags"))
    return is_seeded_incident(
        getattr(record, "title", None), getattr(record, "tags", None)
    )


def partition_incidents(records: Sequence) -> tuple[list, list]:
    """Split rows into `(measured, seeded)`.

    Returned as two lists rather than counts so a caller can re-aggregate either bucket
    however it needs, and so `len(measured) + len(seeded) == len(records)` is checkable
    at the call site. Three buckets, never two: the TOTAL is the input length.
    """
    measured: list = []
    seeded: list = []
    for record in records:
        (seeded if is_seeded_record(record) else measured).append(record)
    return measured, seeded
