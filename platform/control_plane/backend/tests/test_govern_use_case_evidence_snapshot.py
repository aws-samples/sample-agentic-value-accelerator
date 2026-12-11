"""Gates for the DATED evidence snapshot: the model, the store, the write and the routes.

WHAT THESE TESTS DEFEND, in order of how badly it would hurt to lose it:

1. **NOTHING HERE MAY CLAIM TAMPER-EVIDENCE.** A persisted snapshot buys ANSWERABILITY OVER
   TIME and nothing about integrity: there are ZERO signing primitives in `backend/src`,
   `content_sha256` travels inside the same UNSIGNED row as the content it covers, and the
   table underneath has point-in-time recovery disabled and no deletion protection. A
   surface implying otherwise would be the most consequential dishonesty available on an
   audit surface, because a false assurance is load-bearing in the reader's decision not to
   verify. Section 1 asserts the disclosure reaches EVERY response as a field VALUE (not a
   docstring, which a renderer never sees) and that the forbidden claims appear nowhere in
   the shipped source.
2. **A SNAPSHOT WRITTEN TODAY MUST STILL PARSE AFTER THE 31-ITEM TAXONOMY CHANGES.** The
   whole point of the store is reading an OLD snapshot. Section 2 drives packages carrying
   an invented domain, a retired gap kind, a renamed stage, extra items, missing items and
   extra top-level fields - and asserts each round-trips through `_to_item`/`_from_item`.
   It also asserts, in the same tests, that `UseCaseEvidenceResponse` REFUSES those same
   bodies, which is what proves the tolerance is a property of this schema rather than an
   accident of the fixtures.
3. **AN UNREADABLE STORE IS NEVER AN EMPTY HISTORY.** `live` is about the READ, not the
   rows. `{}` from a healthy table is a measured absence; `{}` from a failed Query is
   UNKNOWN. Only `source`/`live` separate them, and a 404 for the second would read as a
   dated evidence artefact having been deleted.
4. **THE SERVER AUTHORS THE PROVENANCE.** The date, the actor, the id, the digest and the
   package are all stamped at the write and refused on the body by name. A caller who could
   supply them would be authoring an evidence artefact and the audit trail that vouches for
   it in one request.
5. **APPEND-ONLY.** Twelve snapshots of one use case are twelve rows. A merge rule that
   replaced per use case would DELETE dated artefacts, which is the one thing this store may
   never do.

NO AWS. Every service here is built with `snapshot_table_name=""` (the in-memory path) or
has `_snapshot_table` assigned - which is the attribute `_get_snapshot_table` actually
consults, asserted by READING THE SERVICE'S SOURCE rather than guessed. `tests/conftest.py`
blocks real DynamoDB traffic because a test run once wrote 251 rows into a live table after
patching an accessor name that did not exist; that guard fires AFTER the test has stopped
testing anything, so `_svc` checks the name instead of relying on it. Every
`monkeypatch.setattr` here uses the DEFAULT `raising=True`.

NEITHER moto NOR responses is used. The fakes are by hand, in the shape of
`tests/test_govern_use_case_tier_proposal.py`.
"""

from __future__ import annotations

import inspect
import json
import re
from datetime import datetime, timedelta
from itertools import count
from pathlib import Path
from typing import Any, Dict, List, Optional

import pytest
from botocore.exceptions import ClientError
from fastapi import FastAPI
from fastapi.testclient import TestClient
from pydantic import ValidationError

from core import rbac, ttl_cache
from core.rbac import Role, require_role
from core.use_case_scope import DeclaredGovernance
from models.govern_use_case_evidence import UseCaseEvidenceResponse, all_evidence_specs
from models.govern_use_case_evidence_snapshot import (
    CLIENT_SUPPLIED_PROVENANCE_KEYS,
    PERSISTENCE_IS_NOT_TAMPER_EVIDENCE,
    SNAPSHOT_ARTEFACT_FORMAT,
    TAXONOMY_DOMAIN_COUNT,
    TAXONOMY_FINGERPRINT,
    TAXONOMY_ITEM_COUNT,
    EvidenceSnapshot,
    EvidenceSnapshotCaptureResponse,
    EvidenceSnapshotListResponse,
    EvidenceSnapshotRequest,
    EvidenceSnapshotResponse,
    EvidenceSnapshotStoreSnapshot,
    EvidenceSnapshotSummary,
    new_snapshot_id,
)
from models.govern_use_case_lifecycle import LifecycleStage
from models.govern_use_case_portfolio import (
    UseCasePortfolioResponse,
    UseCasePortfolioRow,
)
from services.govern_use_case_evidence_service import GovernUseCaseEvidenceService

B = "/govern/use-case-portfolio"
UC = "uc-00000000aa"
UC2 = "uc-00000000bb"
ACTOR = "auditor@example.test"

#: A fresh cache scope per fake service, for the reason the sibling evidence test records:
#: the per-use-case PACKAGE read is keyed on the resolver's table name, so without this a
#: test driving the same use case twice gets the first read's package both times and its
#: later assertions pass vacuously against a report that never saw the change.
_SCOPE_SEQ = count()


@pytest.fixture(autouse=True)
def _clean_cache():
    """`core.ttl_cache` is process-global and keyed by table name.

    `all_snapshots()` caches a `live` store read, and pytest-randomly varies order on
    purpose, so a leaked entry would make a later file's read answer out of this one's cache.
    Cleared on BOTH sides: a leftover entry from a previous module poisons the first test
    here just as badly.
    """
    ttl_cache.clear_all()
    yield
    ttl_cache.clear_all()


# ───────────────────────────── fixtures and fakes ─────────────────────────────


class _FakeResolver:
    """Only what the engine reads: `governance_map()` and `table_name` (the cache scope)."""

    def __init__(self, declared: Dict[str, DeclaredGovernance], live: bool = True) -> None:
        self.table_name = f"fake-prioritization-{next(_SCOPE_SEQ)}"
        self._declared = declared
        self._live = live

    def governance_map(self):
        return dict(self._declared), self._live, "fake"


class _FakePortfolio:
    """Stands in for `GovernUseCasePortfolioService.get_portfolio` + `.resolver`."""

    def __init__(
        self,
        rows: List[UseCasePortfolioRow],
        live: bool = True,
        note: Optional[str] = None,
    ) -> None:
        self._rows = rows
        self._live = live
        self._note = note
        self.resolver = _FakeResolver({r.use_case_id: _declared(r.use_case_id) for r in rows}, live=live)

    def get_portfolio(self, include_build: bool = False) -> UseCasePortfolioResponse:
        governed = sum(1 for r in self._rows if r.governed)
        return UseCasePortfolioResponse(
            rows=list(self._rows),
            total_use_cases=len(self._rows),
            governed_count=governed,
            ungoverned_count=len(self._rows) - governed,
            live=self._live,
            source="fake" if self._live else "unavailable",
            note=self._note,
        )


def _declared(uc_id: str = UC) -> DeclaredGovernance:
    return DeclaredGovernance(
        use_case_id=uc_id,
        name="Loan Underwriting",
        business_owner="J. Martinez",
        technical_owner="Platform Eng",
        autonomy_scope_level=2,
    )


def _row(
    uc_id: str = UC, stage: Optional[LifecycleStage] = LifecycleStage.DEPLOYED
) -> UseCasePortfolioRow:
    return UseCasePortfolioRow(
        use_case_id=uc_id,
        name="Loan Underwriting",
        stage=stage,
        governed=stage is not None,
        agents_complete=True,
        risk_score=42,
        scoring_is_default=False,
    )


class _SnapshotFakeTable:
    """A fake boto3 Table that HONOURS `pk = :pk AND begins_with(sk, :sk)`.

    THIS IS THE WHOLE REASON THIS CLASS EXISTS rather than reusing a fake from a sibling
    file. `_PartitionedFakeTable` in `test_govern_use_case_tier_proposal.py` asserts the
    condition is exactly `pk = :pk` and would fail here; a fake that returned every row for
    every query would make "one use case's history does not leak into another's" pass BY
    CONSTRUCTION, which is a claim this store has to actually hold - the sort key is
    `<uc-id>#<snapshot_id>`, so the narrowing is the only thing keeping one panel from
    reading the whole partition.

    `put_item` replaces on (pk, sk) exactly as DynamoDB does, so two captures for one use
    case coexist (different snapshot_id in the sk) instead of one clobbering the other -
    which is itself a property under test, because this store is append-only.
    """

    def __init__(
        self,
        items: Optional[List[Dict[str, Any]]] = None,
        query_error: Optional[Exception] = None,
        put_error: Optional[Exception] = None,
        page_size: Optional[int] = None,
    ) -> None:
        self.items: List[Dict[str, Any]] = list(items or [])
        self.query_error = query_error
        self.put_error = put_error
        self.page_size = page_size
        self.query_calls: List[Dict[str, Any]] = []
        self.put_calls: List[Dict[str, Any]] = []

    # -- helpers the tests read ------------------------------------------------

    def queried_partitions(self) -> List[str]:
        return [q["ExpressionAttributeValues"][":pk"] for q in self.query_calls]

    def queried_prefixes(self) -> List[str]:
        return [q["ExpressionAttributeValues"][":sk"] for q in self.query_calls]

    def rows_on(self, pk: str) -> List[Dict[str, Any]]:
        return [i for i in self.items if i.get("pk") == pk]

    # -- the boto3 surface ----------------------------------------------------

    def query(self, **kwargs):
        self.query_calls.append(kwargs)
        if self.query_error is not None:
            raise self.query_error
        assert kwargs.get("KeyConditionExpression") == "pk = :pk AND begins_with(sk, :sk)", (
            "the service no longer narrows by `begins_with(sk, :sk)`, so this fake's prefix "
            "filter is not seeing the real condition - it would return every row on the "
            "partition and the per-use-case isolation tests would pass vacuously"
        )
        values = kwargs["ExpressionAttributeValues"]
        matching = [
            i
            for i in self.items
            if i.get("pk") == values[":pk"] and str(i.get("sk", "")).startswith(values[":sk"])
        ]
        matching.sort(key=lambda i: str(i.get("sk", "")))
        if self.page_size is None:
            return {"Items": list(matching)}
        start = kwargs.get("ExclusiveStartKey")
        offset = 0 if start is None else int(start["offset"])
        page = matching[offset : offset + self.page_size]
        out: Dict[str, Any] = {"Items": page}
        if offset + self.page_size < len(matching):
            out["LastEvaluatedKey"] = {"offset": offset + self.page_size}
        return out

    def put_item(self, **kwargs):
        self.put_calls.append(kwargs)
        if self.put_error is not None:
            raise self.put_error
        item = kwargs["Item"]
        key = (item.get("pk"), item.get("sk"))
        self.items = [i for i in self.items if (i.get("pk"), i.get("sk")) != key]
        self.items.append(item)
        return {}


def _client_error(code: str = "ProvisionedThroughputExceededException") -> ClientError:
    return ClientError({"Error": {"Code": code, "Message": "x"}}, "Query")


def _svc(
    table: Optional[_SnapshotFakeTable] = None,
    name: str = "tbl",
    rows: Optional[List[UseCasePortfolioRow]] = None,
    live: bool = True,
    note: Optional[str] = None,
) -> GovernUseCaseEvidenceService:
    """An evidence service with no boto3 anywhere.

    `_snapshot_table` is assigned because that is the attribute `_get_snapshot_table`
    consults - and the assertion below reads the service's own source to PROVE it, so a
    rename makes this fixture fail loudly instead of patching nothing and reaching a live
    table. The single most repeated mistake in this repo is a test that patches a
    plausible-but-nonexistent name: it reads as a precaution and tests nothing.

    Note the handle here is deliberately NOT called `_table`, unlike every sibling store, so
    a fixture copied from one of them fails rather than patching a name that happens to
    exist on the wrong object.

    `name` IS NOT COSMETIC. `core.ttl_cache` is process-global and `_snapshot_cache_key`
    includes the table name, so TWO services built with the same name in one test SHARE a
    cache entry - which is how an assertion about an `unavailable` read silently gets served
    a healthy store read a sibling service just cached.
    """
    svc = GovernUseCaseEvidenceService(
        portfolio_service=_FakePortfolio(
            rows if rows is not None else [_row()], live=live, note=note
        ),
        snapshot_table_name=name if table is not None else "",
    )
    source = inspect.getsource(GovernUseCaseEvidenceService._get_snapshot_table)
    assert "self._snapshot_table" in source, (
        "_get_snapshot_table no longer consults `_snapshot_table`; this fixture would be "
        "patching nothing and the real client would be reached"
    )
    assert "self._mem_snapshots" in inspect.getsource(
        GovernUseCaseEvidenceService._load_snapshots
    ), "the snapshot fallback is no longer `_mem_snapshots`; the fallback tests below lie"
    if table is not None:
        svc._snapshot_table = table
    return svc


def _package_body(
    *,
    domains: Optional[List[Dict[str, Any]]] = None,
    total: int = 31,
    **extra: Any,
) -> Dict[str, Any]:
    """A MINIMAL package body, as a plain dict - never built through the response model.

    Hand-written on purpose. Building it through `UseCaseEvidenceResponse` would make every
    taxonomy-tolerance test in section 2 impossible to write, because the model is exactly
    what refuses the shapes those tests have to store.
    """
    body: Dict[str, Any] = {
        "use_case_id": UC,
        "name": "Loan Underwriting",
        "current_stage": "Deployed",
        "band": "governance",
        "evidence_expected_at_stage": True,
        "domains": domains if domains is not None else [],
        "collected_count": 4,
        "collectable_count": 20,
        "not_collectable_count": 7,
        "total_count": total,
        "gap_count": 12,
        "platform_gap_count": 3,
        "content_sha256": "a" * 64,
        "live": True,
        "source": "fake",
        "note": None,
    }
    body.update(extra)
    return body


def _snapshot(
    uc_id: str = UC,
    snapshot_id: Optional[str] = None,
    captured_at: Optional[datetime] = None,
    *,
    package: Optional[Dict[str, Any]] = None,
    taxonomy_fingerprint: Optional[str] = None,
    package_live: bool = True,
    **extra: Any,
) -> EvidenceSnapshot:
    """A stored snapshot. `**extra` OVERRIDES the defaults rather than colliding with them.

    Built as a dict and `update`d, not passed as keyword arguments, because
    `_snapshot(total_count=999)` with explicit defaults raises `TypeError: got multiple
    values` - which reads as a broken test rather than as the override it was meant to be,
    and cost a real failure the first time this file ran.
    """
    fields: Dict[str, Any] = dict(
        snapshot_id=snapshot_id or new_snapshot_id(),
        use_case_id=uc_id,
        captured_at=captured_at or datetime(2026, 11, 1, 9, 0, 0),
        captured_by=ACTOR,
        reason="Quarterly audit pack.",
        package=package if package is not None else _package_body(),
        include_live_signals=False,
        package_live=package_live,
        package_source="fake",
        content_sha256="a" * 64,
        collected_count=4,
        collectable_count=20,
        not_collectable_count=7,
        total_count=31,
        gap_count=12,
        platform_gap_count=3,
        domain_count=6,
        current_stage="Deployed",
        evidence_expected_at_stage=True,
        taxonomy_fingerprint=taxonomy_fingerprint or TAXONOMY_FINGERPRINT,
        taxonomy_item_count=TAXONOMY_ITEM_COUNT,
        taxonomy_domain_count=TAXONOMY_DOMAIN_COUNT,
    )
    fields.update(extra)
    return EvidenceSnapshot(**fields)


def _real_package_body() -> Dict[str, Any]:
    """A GENUINELY VALID package body, produced by the real engine and serialized.

    THE BASELINE FOR EVERY TAXONOMY-TOLERANCE TEST, and it has to be this rather than a
    hand-written dict. The tests in section 2 mutate one field and assert that
    `UseCaseEvidenceResponse` refuses the result - and against a hand-written minimal dict
    that assertion passes for the WRONG REASON: the model raises about a missing required
    field (`clauses`, `definition`, `coverage_note`) and never reaches the mutation. The
    first draft of this file did exactly that, and four of its seven cases were vacuous.

    With a real body as the baseline, the mutation is the ONLY difference, so a refusal
    naming the mutated field path is proof the mutation is what crossed the boundary.
    """
    svc = _svc(_SnapshotFakeTable(), name="baseline-pkg")
    package = svc.get_evidence(UC)
    assert package is not None, "the fake portfolio stopped yielding a package"
    assert package.total_count == 31, (
        f"the baseline package has {package.total_count} items, not 31; re-derive the "
        "catalog size rather than trusting this number"
    )
    return package.model_dump(mode="json")


def _source_of(obj: Any) -> str:
    return Path(inspect.getfile(obj)).read_text(encoding="utf-8")


# ═════════ 1. THE DISCLOSURE: persistence is NOT tamper-evidence ═════════


def test_the_disclosure_names_all_three_measured_reasons():
    """THE SENTENCE ITSELF. Pinned by CONTENT, not merely by existing.

    A disclosure that said only "this is not tamper-evidence" would be true and useless: a
    reader cannot act on it, and the next author cannot tell whether it still applies. Each
    of the three reasons is independently fixable and independently load-bearing, so each is
    named - and if one is ever closed, this test is where somebody has to come and say so.
    """
    text = PERSISTENCE_IS_NOT_TAMPER_EVIDENCE
    assert "NOT " in text and "tamper-evidence" in text
    assert "ANSWERABILITY OVER TIME, NOT INTEGRITY" in text
    # Reason 1: no signing primitive exists at all.
    assert "ZERO signing primitives" in text
    assert "KMS Sign" in text and "hash chain" in text and "merkle" in text
    # Reason 2: the digest is inside the document it covers. This is the concession the
    # platform's own `content_sha256` field already makes, in the same words.
    assert "same" in text and "UNSIGNED document" in text
    # Reason 3: the substrate. This comment has now carried THREE figures in eight days -
    # "Measured 2026-12-01: PITR 0/9", then 1/9 on 2026-12-07, and 9/9 in us-east-1 as of
    # 2026-12-08 after the eight DISABLED tables were deliberately enabled (still 0/9 in
    # us-east-2). Measured each time by `dynamodb describe_continuous_backups` over the nine
    # names `audit_evidence_table_names()` returns; the last one read fresh after the write
    # rather than from the write's response. Deletion protection moved on the SAME DAY, so this
    # line's old ending - "still 0/9 throughout" - was false within hours of being written: it
    # is 9/9 in us-east-1 as of 2026-12-08, by a fresh describe_table per table.
    #
    # THE ASSERTIONS BELOW NEEDED NO EDIT ACROSS ANY OF THOSE THREE MOVES, and that is the
    # point of them: they are on the SHAPE of the disclosure rather than on the digits. The
    # sibling test further down pins the digits and has been re-pointed twice in two days.
    # Both are worth having - one proves the disclosure exists, the other proves it is
    # current - but only one of them costs an edit every time reality moves.
    assert "point-in-time recovery" in text
    assert "deletion protection" in text
    assert "DECLARES recovery enabled" in text
    # And what it DOES establish, because a disclosure with no positive claim gets read as
    # "this surface is worthless" and then gets deleted.
    assert "does" in text and "establish" in text


def test_the_artefact_format_carries_unattested_in_its_own_name():
    """MATCHES THE PLATFORM'S EXISTING STANDARD: 'AVA Audit Event Export v2 (unattested)'.

    The word is in the NAME, not in a sibling field, because the name is the string most
    likely to be copied into a filename, an email subject or a screenshot - and a disclosure
    that lives only beside the artefact is one a renderer can drop.
    """
    assert SNAPSHOT_ARTEFACT_FORMAT == "AVA Use-Case Evidence Snapshot v1 (unattested)"
    assert "unattested" in SNAPSHOT_ARTEFACT_FORMAT


@pytest.mark.parametrize(
    "model",
    [
        EvidenceSnapshotListResponse,
        EvidenceSnapshotResponse,
        EvidenceSnapshotCaptureResponse,
    ],
)
def test_every_response_model_carries_the_disclosure_as_a_field_value(model):
    """A FIELD VALUE, NOT A DOCSTRING. This is the distinction the whole section rests on.

    A docstring is read by the next author; a field reaches the screen. Asserted on the
    model's DEFAULT so a response constructed without naming it still carries it - a
    disclosure a caller has to remember to set is a disclosure that goes missing on the one
    code path nobody tested.
    """
    assert "integrity_note" in model.model_fields
    assert "artefact_format" in model.model_fields
    built = model(use_case_id=UC, live=True, source="dynamodb", **_required_extras(model))
    assert built.integrity_note == PERSISTENCE_IS_NOT_TAMPER_EVIDENCE
    assert built.artefact_format == SNAPSHOT_ARTEFACT_FORMAT


def _required_extras(model) -> Dict[str, Any]:
    """The non-defaulted fields each response model needs beyond the common three."""
    extras: Dict[str, Any] = {}
    if "snapshot_id" in model.model_fields and model.model_fields["snapshot_id"].is_required():
        extras["snapshot_id"] = "evs-000000000000"
    if "durable" in model.model_fields:
        extras["durable"] = True
    return extras


#: Claims this surface may never make. Each would be false, and each is a phrase a
#: well-meaning author reaches for when describing a store that persists compliance
#: documents.
#:
#: `immutable` ALONE IS DELIBERATELY ABSENT: the snapshot IS immutable in the sense this code
#: means it - never edited or deleted BY THIS CODE - which is a true and useful statement
#: about the write path. "immutable evidence" is the phrase that overreaches, because it
#: implies the STORE cannot be changed, and it can.
FORBIDDEN_CLAIMS = (
    "tamper-evident",
    "tamper evident",
    "tamper-proof",
    "tamperproof",
    "immutable evidence",
    "cryptographically signed",
    "integrity-verified",
    "chain of custody",
    "non-repudiable",
    "legally admissible",
)

#: Negation markers. An occurrence of a forbidden claim is ALLOWED only when one of these
#: appears in the `_NEGATION_WINDOW` characters immediately before it - i.e. in the same
#: clause, not merely the same paragraph.
_NEGATIONS = ("not ", "never", "cannot", "implied", "without", 'claim "', "claim '")

#: 60 characters, and the number is the whole point of the device. A wide window (240 chars,
#: the first draft) is satisfied by any unrelated "not" in the surrounding paragraph, so
#: deleting the NOT from "DOES NOT MAKE IT TAMPER-EVIDENT" would still pass - which is an
#: unfailable gate. 60 characters is roughly one clause, so the negation has to be attached
#: to the claim it negates. Verified by mutation: removing that NOT turns this red.
_NEGATION_WINDOW = 60

#: Occurrences of a forbidden claim PER FILE, pinned. There is no independent population for
#: "sentences allowed to quote a false claim in order to refuse it", so a cardinality pin is
#: the only device that makes a NEW occurrence visible in a diff - negated or not. Measured
#: 2026-12-01; all four are refusals ("DOES NOT MAKE IT TAMPER-EVIDENT") or statements of the
#: hazard ("a surface that implied a dated snapshot was tamper-evident would be dishonesty").
_EXPECTED_CLAIM_OCCURRENCES = {
    "models/govern_use_case_evidence_snapshot.py": 2,
    "services/govern_use_case_evidence_service.py": 2,
}


def _claim_sites(text: str) -> List[tuple]:
    """Every (phrase, offset) where a forbidden claim appears, lower-cased."""
    low = text.lower()
    out: List[tuple] = []
    for phrase in FORBIDDEN_CLAIMS:
        start = 0
        while True:
            at = low.find(phrase, start)
            if at < 0:
                break
            out.append((phrase, at))
            start = at + 1
    return out


@pytest.mark.parametrize(
    "obj",
    [EvidenceSnapshot, GovernUseCaseEvidenceService],
    ids=["model", "service"],
)
def test_every_forbidden_claim_in_the_source_is_attached_to_a_negation(obj):
    """THE CLAIM THAT MUST NOT BE MADE - scanned over RAW source, including docstrings.

    SCANNING RAW SOURCE IS THE OPPOSITE OF THIS REPO'S USUAL ADVICE, AND IT IS CORRECT HERE.
    The usual rule strips comments so a docstring describing a line cannot satisfy an
    assertion about the line. Here the docstrings ARE the hazard: a paragraph calling a
    snapshot tamper-evident is what the next author reads and then restates in a rendered
    string, which is exactly how the SR 26-2 falsehood reached six strings and six comments.

    BUT A BARE `not in` CANNOT WORK, because an honest module HAS to quote the claim it
    refuses - CLAUDE.md requires that a correction be able to show what it supersedes, and
    this module's whole point is refusing this claim. So the assertion is on ORDER, the
    device that file prescribes for a claim living in prose: every occurrence must have a
    negation within one clause before it.
    """
    text = _source_of(obj)
    for phrase, at in _claim_sites(text):
        window = text[max(0, at - _NEGATION_WINDOW) : at].lower()
        assert any(n in window for n in _NEGATIONS), (
            f"{Path(inspect.getfile(obj)).name} asserts {phrase!r} with no negation "
            f"attached to it. The preceding clause was ...{window!r}. A persisted snapshot "
            "is NOT tamper-evidence: there are no signing primitives in this backend, the "
            "digest travels in the same unsigned document as the content it covers, and the "
            "table has neither point-in-time recovery nor deletion protection."
        )


@pytest.mark.parametrize("relpath, expected", sorted(_EXPECTED_CLAIM_OCCURRENCES.items()))
def test_the_number_of_forbidden_claim_occurrences_is_pinned(relpath, expected):
    """A CARDINALITY PIN beside the order check, because the order check alone cannot see a
    NEW negated occurrence - and a module that keeps acquiring sentences about
    tamper-evidence is a module drifting towards making the claim. Any change here is a
    human decision, not a digit edit."""
    src = Path(inspect.getfile(GovernUseCaseEvidenceService)).parents[1]
    text = (src / relpath).read_text(encoding="utf-8")
    sites = _claim_sites(text)
    assert len(sites) == expected, (
        f"{relpath} now has {len(sites)} forbidden-claim occurrence(s), pinned at "
        f"{expected}: {[p for p, _ in sites]}. Every one must be a refusal or a statement of "
        "the hazard; read them before moving this number."
    )


def test_the_route_section_makes_no_positive_claim_either():
    """The route module is shared, so only the snapshot SECTION is scanned - a whole-file
    scan would assert things about unrelated routes and go red for reasons that have nothing
    to do with this surface. (The live `get_evidence` docstring legitimately quotes the
    source platform's own false "this document is tamper-evident" claim twice, which is why
    the section boundary matters.)"""
    from api.routes import govern_use_case_portfolio as route_mod

    text = _source_of(route_mod)
    start = text.index("dated evidence snapshots")
    section = text[start : start + 14000]
    assert "tamper-evidence" in section.lower(), (
        "the section markers moved, so this gate is scanning the wrong text and proving "
        "nothing"
    )
    for phrase, at in _claim_sites(section):
        window = section[max(0, at - _NEGATION_WINDOW) : at].lower()
        assert any(n in window for n in _NEGATIONS), (
            f"the evidence-snapshot route section asserts {phrase!r} with no negation "
            f"attached. Preceding clause: ...{window!r}"
        )


def test_the_negation_check_can_actually_fail():
    """A GATE THAT CANNOT FAIL IS NOT A GATE. Driven with both shapes directly.

    Five unfailable gates were written in one night in this repo and none was caught by
    inspection, so the negation window is exercised here rather than trusted - including the
    case the first draft got wrong, where the negation sits outside the clause.
    """
    honest = "PERSISTING THIS DOES NOT MAKE IT TAMPER-EVIDENT. Read the module docstring."
    sites = _claim_sites(honest)
    assert sites, "the probe text no longer contains a forbidden claim"
    phrase, at = sites[0]
    assert any(
        n in honest[max(0, at - _NEGATION_WINDOW) : at].lower() for n in _NEGATIONS
    )

    lying = "PERSISTING THIS MAKES IT TAMPER-EVIDENT. Read the module docstring."
    phrase, at = _claim_sites(lying)[0]
    assert not any(
        n in lying[max(0, at - _NEGATION_WINDOW) : at].lower() for n in _NEGATIONS
    ), "the negation check passes a bare positive claim, so it is unfailable"

    # AND THE WIDE-WINDOW DEFECT, pinned: with the first draft's 240-char window this exact
    # text passed, because an unrelated "not" three sentences earlier satisfied it.
    far = (
        "A reader should not have to verify this themselves. " + "x" * 120
        + " PERSISTING THIS MAKES IT TAMPER-EVIDENT."
    )
    phrase, at = _claim_sites(far)[0]
    assert not any(
        n in far[max(0, at - _NEGATION_WINDOW) : at].lower() for n in _NEGATIONS
    ), "a 'not' outside the clause satisfied the window; widen nothing, narrow it"
    assert any(
        n in far[max(0, at - 240) : at].lower() for n in _NEGATIONS
    ), "the 240-char window no longer reproduces the defect this narrow one fixes"


def test_the_three_route_docstrings_each_state_the_limitation():
    """ALL THREE, because a reader arrives at whichever one their client called.

    The briefing for this work required the statement in the model docstring, the route
    docstring, and any rendered copy. This is the route half, asserted per handler rather
    than once over the file - one `in` check over the module would be satisfied by whichever
    handler happened to carry it.
    """
    from api.routes import govern_use_case_portfolio as route_mod

    for fn in (
        route_mod.capture_evidence_snapshot,
        route_mod.list_evidence_snapshots,
        route_mod.get_evidence_snapshot,
    ):
        doc = (fn.__doc__ or "").lower()
        assert "tamper-evidence" in doc, (
            f"{fn.__name__} does not state that a persisted snapshot is not tamper-evidence"
        )


def test_the_model_module_docstring_states_the_limitation_and_the_substrate_facts():
    """The model module is where the next author starts, so the full argument lives there."""
    import models.govern_use_case_evidence_snapshot as mod

    doc = mod.__doc__ or ""
    assert "NOT TAMPER-EVIDENCE" in doc
    assert "ZERO signing primitives" in doc
    # PITR: RE-POINTED 2026-12-07. This assertion was `assert "point-in-time recovery 0/9"
    # in doc`, and it was pinning a figure that had stopped being true - a gate pinning a
    # wrong number is the defect, not the authority. Re-measured by
    # `dynamodb describe_continuous_backups` over the nine names
    # `audit_evidence_table_names()` returns: 1/9 in us-east-1
    # (`fsi-control-plane-govern-operations`, enabled by hand 2026-12-04), 0/9 in us-east-2.
    #
    # NOTE WHY THE OLD FORM CANNOT SIMPLY BE UPDATED IN PLACE: the corrected docstring has
    # to quote what it supersedes, so the literal "point-in-time recovery 0/9" is STILL in
    # the docstring and `assert "point-in-time recovery 0/9" in doc` would still pass. It is
    # now vacuous. This is the repo's documented trap - a source assertion satisfied by the
    # prose that describes the correction - so the figure is pinned by its measured value
    # and by ORDER instead.
    # RE-POINTED AGAIN 2026-12-08, one day later, and the reason is the sharpest instance of
    # this repo's own rule that I have on record. The 0/9 -> 1/9 correction above was
    # measured, dated and carried its method - and it went stale in a DAY, because the next
    # action taken was to enable PITR on the eight tables the figure existed to describe.
    # A NUMBER THAT JUSTIFIES NOT DOING SOMETHING IS THE ONE MOST LIKELY TO BE INVALIDATED BY
    # DOING IT. Measured by a fresh describe_continuous_backups per table AFTER the write:
    # 9/9 in us-east-1, still 0/9 in us-east-2.
    assert "9/9 in us-east-1" in doc
    assert "0/9 in us-east-2" in doc
    # The figure must never be published without its region: us-east-1 and us-east-2
    # genuinely disagree (9/9 vs 0/9), so a region-less PITR figure is the next defect.
    assert "us-east-1" in doc and "us-east-2" in doc
    # FORWARD-ONLY IS NOT OPTIONAL PROSE, so it is pinned. 9/9 states that a backup now
    # exists, never that history does: earliest restorable is the instant of enablement, so
    # nothing before 2026-12-08 is recoverable on the eight. A docstring publishing 9/9
    # without that limit would overstate the control, which is the defect class this whole
    # module is about.
    assert "FORWARD ONLY" in doc.upper()
    # And it must still say what PITR does NOT buy: a deletion that can be restored is not a
    # deletion that was noticed. Asserted on this phrasing rather than on the claim-word,
    # because the sibling cardinality pin counts occurrences of that word in this file and
    # restating a refusal already made twice is not worth moving the pin for - so the
    # docstring deliberately says it WITHOUT the word, and this assertion has to follow it
    # there. First draft of this line asserted "untraceable" and went red for exactly that
    # reason: the rewording to satisfy one gate moved the string another gate was reading.
    assert "RECOVERABILITY IS NOT DETECTION" in doc.upper()
    assert "nothing recorded" in doc.lower()
    # ORDER IS THE LOAD-BEARING ASSERTION, now over TWO superseded figures rather than one.
    # The supersession marker must appear BEFORE both stale strings it quotes. Reinstating
    # either as the live figure puts a stale string first, or drops the marker, and this goes
    # red. Asserted against both because a correction that quotes only its most recent
    # predecessor loses the trail - and this figure has now moved twice in two days.
    marker = doc.index("CORRECTED TWICE")
    assert marker < doc.index("point-in-time recovery 0/9")
    assert marker < doc.index("1/9 on 2026-12-07")
    # Deletion protection: RE-POINTED 2026-12-08. The lead-in to this comment read "UNCHANGED
    # at 0/9" and then corrected itself in its own next clause, which is how a frozen
    # mid-correction reads - so the stale half is gone and only the measured figure is stated.
    # Re-pointed for the same reason as the PITR figure above, and on the same
    # day: the nine audit tables were given deletion protection, so 0/9 became 9/9 (9 of
    # 132 account-wide, from 0 of 132). This is the THIRD move of this pair in three days.
    #
    # NOT `assert "deletion protection 0/9"` ANY MORE, and not its 9/9 equivalent either
    # as a bare substring: the corrected prose has to quote the figure it supersedes, so
    # the literal "0/9" is still in the docstring and the old assertion would now pass
    # VACUOUSLY. Same trap the PITR assertion fell into. Pinned by the measured value
    # plus ORDER instead.
    # A SINGLE assertion, not the three-way OR this was first written as. A disjunction is
    # satisfied by any one branch, so it is weaker than its longest arm and hides which arm
    # is actually carrying it - measured here: two of the three matched and one never could.
    # That is the same family as a negative assertion that cannot match.
    assert "9/9 in us-east-1" in doc
    # What it does NOT buy must travel with it, or 9/9 reads as tamper-resistance.
    assert "DeleteItem" in doc
    # ORDER: the supersession marker precedes the stale figure it quotes.
    assert doc.index("Deletion protection moved too") < doc.index("it was 0/9")
    assert "ANSWERABILITY OVER TIME, NOT INTEGRITY" in doc
    # It must also quote the standard it is matching, so the next author can see the
    # precedent rather than re-deciding the question.
    assert "AVA Audit Event Export v2 (unattested)" in doc


def test_the_service_docstring_states_the_limitation():
    doc = GovernUseCaseEvidenceService.__doc__ or ""
    assert "NOT TAMPER-EVIDENCE" in doc or "not tamper-evidence" in doc.lower()


def test_durable_is_published_separately_from_live_so_neither_implies_integrity():
    """`durable` SAYS THE WRITE LANDED. IT DOES NOT SAY THE ROW CANNOT CHANGE.

    Two fields rather than one because they answer different questions and a reader of an
    evidence artefact needs the word "durable" - but a durable row in a table with no
    point-in-time recovery and no deletion protection can still be altered or deleted
    without trace, which is why `integrity_note` rides along on the same response.
    """
    assert "durable" in EvidenceSnapshotCaptureResponse.model_fields
    assert "live" in EvidenceSnapshotCaptureResponse.model_fields
    svc = _svc(_SnapshotFakeTable())
    result = svc.capture_snapshot(UC, EvidenceSnapshotRequest())
    assert result is not None
    assert result.durable is True and result.live is True
    assert result.integrity_note == PERSISTENCE_IS_NOT_TAMPER_EVIDENCE
    assert PERSISTENCE_IS_NOT_TAMPER_EVIDENCE in (result.note or "")


# ═════════ 2. TAXONOMY TOLERANCE: an old snapshot must still parse ═════════


def test_the_stored_package_is_an_opaque_dict_and_not_the_response_model():
    """THE LOAD-BEARING DECISION. Asserted on the annotation, so a "tidy-up" goes red.

    A typed `package: UseCaseEvidenceResponse` would nest six str-Enums, and pydantic rejects
    an enum value it does not know - so renaming one domain would make every stored row fail
    validation, `_from_snapshot_item` would return None, and the rows would VANISH from the
    list while being logged as "unparseable". The surface would then answer "no snapshots
    exist" for a use case with a year of them.
    """
    annotation = EvidenceSnapshot.model_fields["package"].annotation
    # `==`, NOT `is`: typing generics are not interned, so `Dict[str, Any] is Dict[str, Any]`
    # is False and the `is` form made this test fail against a correct annotation - a red
    # that reads as a real finding.
    assert annotation == Dict[str, Any], (
        f"package is annotated {annotation!r}. It must stay an opaque dict - see the model "
        "module docstring for why a typed package is a data-loss hazard."
    )
    # And `current_stage` is a plain string for the same reason, on the one field most
    # likely to be renamed.
    assert EvidenceSnapshot.model_fields["current_stage"].annotation == Optional[str]


def _mutate_domain(field: str, value: Any):
    return lambda b: b["domains"][0].__setitem__(field, value)


def _mutate_item(field: str, value: Any):
    return lambda b: b["domains"][0]["items"][0].__setitem__(field, value)


def _mutate_top(field: str, value: Any):
    return lambda b: b.__setitem__(field, value)


#: (mutation, why it is a realistic taxonomy change, the field path the RESPONSE MODEL
#: refuses it at - or None when the model tolerates it too).
#:
#: THE THIRD ELEMENT IS WHAT MAKES THIS NON-VACUOUS, and it is MEASURED rather than assumed.
#: Probed against the real `UseCaseEvidenceResponse` on 2026-12-01: SEVEN of these eleven are
#: refused by it (every nested str-Enum, plus `current_stage` and `first_expected_at`), and
#: FOUR are tolerated (a new item id, an extra top-level field, a changed count, a dropped
#: domain) because that model has no `extra="forbid"` and no count validator. Recording which
#: is which, with the field path, is what stops a refusal being credited to the mutation when
#: it was really a missing required field.
_TAXONOMY_MUTATIONS = [
    pytest.param(
        _mutate_domain("domain", "an-invented-domain"),
        "a seventh evidence domain is added",
        "domains.0.domain",
        id="invented-domain",
    ),
    pytest.param(
        _mutate_item("gap_kind", "a-retired-kind"),
        "a gap kind is renamed or retired",
        "domains.0.items.0.gap_kind",
        id="unknown-gap-kind",
    ),
    pytest.param(
        _mutate_item("status", "a-new-status"),
        "a fourth status is added to the three-valued model",
        "domains.0.items.0.status",
        id="unknown-status",
    ),
    pytest.param(
        _mutate_item("scope", "a-new-scope"),
        "a third evidence scope is added",
        "domains.0.items.0.scope",
        id="unknown-scope",
    ),
    pytest.param(
        _mutate_item("expectation", "a-new-expectation"),
        "a fourth stage expectation is added",
        "domains.0.items.0.expectation",
        id="unknown-expectation",
    ),
    pytest.param(
        _mutate_item("first_expected_at", "A-Brand-New-Stage"),
        "a lifecycle stage is inserted into the axis",
        "domains.0.items.0.first_expected_at",
        id="unknown-first-expected-at",
    ),
    pytest.param(
        _mutate_top("current_stage", "A-Stage-That-Does-Not-Exist"),
        "a lifecycle stage is renamed",
        "current_stage",
        id="renamed-stage",
    ),
    pytest.param(
        lambda b: b["domains"][0]["items"].append(
            dict(b["domains"][0]["items"][0], id="EV-NEW-99")
        ),
        "a 32nd item is added to the catalog",
        None,
        id="new-item-id",
    ),
    pytest.param(
        _mutate_top("a_field_added_next_quarter", {"nested": [1, 2, 3]}),
        "a new top-level field lands on the package",
        None,
        id="extra-top-level-field",
    ),
    pytest.param(
        _mutate_top("total_count", 34),
        "the catalog grows and the counts move with it",
        None,
        id="changed-count",
    ),
    pytest.param(
        lambda b: b.__setitem__("domains", b["domains"][:5]),
        "a domain is retired from the taxonomy",
        None,
        id="dropped-domain",
    ),
]


@pytest.mark.parametrize("mutate, why, refused_at", _TAXONOMY_MUTATIONS)
def test_a_snapshot_round_trips_after_the_taxonomy_changes(mutate, why, refused_at):
    """THE CRUX. A snapshot written today MUST still parse after the catalog moves.

    Each mutation is applied to a GENUINELY VALID package body produced by the real engine
    (see `_real_package_body`), so the mutation is the ONLY difference - and each mutated
    body round-trips through the real `_to_snapshot_item` / `_from_snapshot_item` pair.

    `refused_at` IS WHAT MAKES THIS NON-VACUOUS, and it is asserted on the FIELD PATH in the
    `ValidationError` rather than on the mere fact of raising. A bare `pytest.raises` here
    would be satisfied by the model complaining about a missing required field and never
    reaching the mutation at all - which is exactly how the first draft of this file got four
    vacuous cases.

    `refused_at=None` marks the four shapes `UseCaseEvidenceResponse` ALSO tolerates. They
    still round-trip, and asserting that the model accepts them is the honest record: those
    four cases say nothing about enum tolerance, and pretending they did would overstate what
    this test proves.
    """
    body = _real_package_body()
    mutate(body)
    snapshot = _snapshot(package=body)

    item = _svc(_SnapshotFakeTable(), name="roundtrip")._to_snapshot_item(snapshot)
    back = GovernUseCaseEvidenceService._from_snapshot_item(item)

    assert back is not None, (
        f"a stored snapshot stopped parsing when {why}. This is the data-loss hazard the "
        "schema exists to avoid: `_from_snapshot_item` returns None, so the row would VANISH "
        "from the list - logged as unparseable - and the surface would report 'no snapshots' "
        "for a use case that has them."
    )
    assert back.package == body, "the package did not survive the round trip byte for byte"
    assert back.snapshot_id == snapshot.snapshot_id
    assert back.captured_at == snapshot.captured_at
    # The summary still renders, which is the list view's half of the same property.
    assert EvidenceSnapshotSummary.of(back).total_count == 31

    if refused_at is None:
        # MEASURED TOLERANCE, asserted so a future tightening of `UseCaseEvidenceResponse`
        # (an `extra="forbid"`, say) shows up here as a change in what this case proves
        # rather than silently making it a stronger test than it was written to be.
        assert UseCaseEvidenceResponse(**body).use_case_id == UC
    else:
        with pytest.raises(ValidationError) as exc:
            UseCaseEvidenceResponse(**body)
        assert refused_at in str(exc.value), (
            f"the response model raised, but not at {refused_at!r} - so this case is not "
            f"proving what it claims. Error was: {str(exc.value)[:300]}"
        )


def test_the_baseline_package_body_is_itself_valid_which_is_what_makes_the_above_non_vacuous():
    """THE CONTROL ON THE CONTROL, and the first draft of this file needed it.

    If the baseline body did not validate as a `UseCaseEvidenceResponse`, every
    `pytest.raises` above would pass for the wrong reason. Asserted separately so the failure
    says "the fixture is broken" instead of "the schema regressed".
    """
    body = _real_package_body()
    revalidated = UseCaseEvidenceResponse(**body)
    assert revalidated.total_count == 31
    assert len(revalidated.domains) == 6
    assert revalidated.content_sha256 is not None
    # And the snapshot schema accepts it too, so both halves of every case above start from
    # a shape both models agree on.
    assert _snapshot(package=body).package == body


def test_no_validator_asserts_an_item_count_a_domain_count_or_any_item_id():
    """AN AST CHECK, because this is the edit a future tidy-up will make.

    `UseCaseTierRecord` carries exactly this validator (`_carries_every_factor`) and
    therefore carries exactly this hazard: adding an eleventh factor would make every stored
    tier record unparseable. Pinned here as a SOURCE property rather than only behaviourally,
    so the regression is caught at the moment somebody writes the validator and not later
    when a catalog change silently empties the store.
    """
    import ast

    import models.govern_use_case_evidence_snapshot as mod

    tree = ast.parse(_source_of(mod))
    snapshot_cls = next(
        n
        for n in ast.walk(tree)
        if isinstance(n, ast.ClassDef) and n.name == "EvidenceSnapshot"
    )
    decorated = [
        n.name
        for n in snapshot_cls.body
        if isinstance(n, (ast.FunctionDef, ast.AsyncFunctionDef))
        and any(
            "validator" in ast.unparse(d) for d in n.decorator_list
        )
    ]
    assert decorated == ["_not_blank"], (
        f"EvidenceSnapshot grew validator(s) {decorated}. Only `_not_blank` is safe - it "
        "checks ids and actors, which are this module's own fields. A validator over the "
        "PACKAGE, the item count, the domain count or any item id is a data-loss hazard: "
        "the first catalog change would make every stored row unparseable and the rows "
        "would vanish from the list. See the comment in the class body."
    )
    # Behavioural half, so the AST check cannot be satisfied by moving the validator.
    for count_field in ("total_count", "domain_count", "taxonomy_item_count"):
        odd = _snapshot(**{count_field: 999})
        assert getattr(odd, count_field) == 999, (
            f"{count_field} is constrained against the current catalog. A snapshot's counts "
            "are a record of what WAS, not a claim about today's taxonomy."
        )


def test_a_snapshot_from_an_older_catalog_loads_and_is_flagged_rather_than_refused():
    """PUBLISHED, NEVER ENFORCED. The fingerprint exists so a reader can SEE the drift.

    A validator refusing the row could not let anyone read the fingerprint that explains it,
    which defeats the field entirely - the same argument `UseCaseTierProposal` records for
    not validating its factor keys.
    """
    old = _snapshot(taxonomy_fingerprint="0000deadbeef")
    assert old.is_from_current_taxonomy is False
    assert EvidenceSnapshotSummary.of(old).taxonomy_drifted is True

    current = _snapshot()
    assert current.is_from_current_taxonomy is True
    assert EvidenceSnapshotSummary.of(current).taxonomy_drifted is False


def test_is_from_current_taxonomy_is_derived_and_a_stored_copy_cannot_disagree():
    """A PROPERTY, not a field. A stored copy would be a claim about the build that WROTE it."""
    assert "is_from_current_taxonomy" not in EvidenceSnapshot.model_fields
    assert isinstance(
        inspect.getattr_static(EvidenceSnapshot, "is_from_current_taxonomy"), property
    )
    lying = EvidenceSnapshot(
        **{
            **_snapshot(taxonomy_fingerprint="0000deadbeef").model_dump(),
            "is_from_current_taxonomy": True,
        }
    )
    assert lying.is_from_current_taxonomy is False


def test_the_taxonomy_fingerprint_is_derived_from_the_catalog_and_moves_with_it():
    """DERIVED, so it cannot disagree with the catalog it describes.

    Covers ids, domains, names AND `first_expected_at`: a recalibration that renames nothing
    but moves an item's first-expected stage changes which packages legitimately show it as
    a gap, which is exactly the drift this has to catch.
    """
    import models.govern_use_case_evidence_snapshot as mod

    assert TAXONOMY_ITEM_COUNT == len(all_evidence_specs()) == 31
    assert TAXONOMY_DOMAIN_COUNT == 6
    assert re.fullmatch(r"[0-9a-f]{12}", TAXONOMY_FINGERPRINT)
    assert mod._taxonomy_fingerprint() == TAXONOMY_FINGERPRINT

    material = inspect.getsource(mod._taxonomy_fingerprint)
    for part in ("spec.id", "spec.domain.value", "spec.name", "spec.first_expected_at"):
        assert part in material, (
            f"the fingerprint no longer covers {part}, so a change to it would go unnoticed"
        )


def test_the_summary_is_built_from_the_snapshots_own_counts_and_never_from_the_package():
    """SO A LIST SPANNING THREE TAXONOMY GENERATIONS RENDERS WITHOUT PARSING ANY PACKAGE.

    Driven with a package that is NOT a dict at all - a list - which is a shape no parser
    could read. If `EvidenceSnapshotSummary.of` touched the package, this would raise.
    """
    snapshot = _snapshot(package={"this": ["is", "not", "a", "package"]})
    summary = EvidenceSnapshotSummary.of(snapshot)
    assert summary.total_count == 31 and summary.gap_count == 12
    assert "package" not in EvidenceSnapshotSummary.model_fields, (
        "a nullable package on the summary would make 'this snapshot has no package' and "
        "'this response did not include it' the same value - a corrupt artefact and a list "
        "view working correctly"
    )


# ═════════ 3. the request model: the server authors the provenance ═════════


@pytest.mark.parametrize("key", list(CLIENT_SUPPLIED_PROVENANCE_KEYS))
def test_the_request_refuses_every_server_authored_field_by_name(key):
    """BY NAME, with a reason. Not merely by `extra="forbid"`.

    An uninterpretable 422 gets worked around rather than fixed, and the work-around
    available here is the dangerous one: supply the date and the dated artefact is dated by
    whoever asked for it.
    """
    with pytest.raises(ValidationError) as exc:
        EvidenceSnapshotRequest(**{key: "x"})
    message = str(exc.value)
    assert "produced by the SERVER" in message
    assert key in message, "the refusal must name the offending key"
    assert "Extra inputs are not permitted" not in message, (
        "the named refusal must run BEFORE pydantic's generic extra-field message, or the "
        "explanation never reaches the caller"
    )


def test_the_refused_keys_are_exactly_the_eight_the_server_stamps():
    """A CARDINALITY PIN. There is no independent population for "names a caller must not
    send", so asserting the exact membership and length is the only device that makes
    shrinking it visible in a diff."""
    assert CLIENT_SUPPLIED_PROVENANCE_KEYS == (
        "captured_at",
        "captured_by",
        "snapshot_id",
        "content_sha256",
        "package",
        "taxonomy_fingerprint",
        "package_live",
        "package_source",
    )
    assert len(CLIENT_SUPPLIED_PROVENANCE_KEYS) == 8
    # Every refused key is a real field on the STORED artefact, so the list cannot drift
    # into refusing names that do not matter while missing one that does.
    for key in CLIENT_SUPPLIED_PROVENANCE_KEYS:
        assert key in EvidenceSnapshot.model_fields, (
            f"{key} is refused on the body but is not a field on the stored snapshot"
        )


def test_the_request_declares_exactly_three_fields():
    """THE SHAPE IS THE CONTROL. Asserted as an exact set rather than with `in` checks:
    adding `captured_at` or `package` as a real FIELD would sail past the before-validator,
    which only refuses them as supplied keys on a dict."""
    assert set(EvidenceSnapshotRequest.model_fields) == {
        "reason",
        "include_live_signals",
        "actor",
    }
    assert EvidenceSnapshotRequest.model_config.get("extra") == "forbid"


def test_include_live_signals_defaults_off_exactly_as_on_the_live_read():
    assert EvidenceSnapshotRequest().include_live_signals is False


def test_a_reason_past_the_cap_is_refused_and_one_at_the_cap_is_not():
    """CROSSES THE BOUNDARY BOTH WAYS, because a one-sided test of a cap passes against a
    cap that is off by any amount."""
    assert EvidenceSnapshotRequest(reason="x" * 4000).reason == "x" * 4000
    with pytest.raises(ValidationError):
        EvidenceSnapshotRequest(reason="x" * 4001)


# ═════════ 4. the write: the server stamps the date ═════════


def test_capture_stamps_the_date_server_side_and_a_caller_cannot_influence_it():
    """THE DATE IS THE ENTIRE VALUE OF THE ARTEFACT, so it is the field a caller must not
    touch. Bracketed around the call, and there is no field to supply."""
    before = datetime.utcnow() - timedelta(seconds=1)
    result = _svc(_SnapshotFakeTable()).capture_snapshot(UC, EvidenceSnapshotRequest())
    after = datetime.utcnow() + timedelta(seconds=1)
    assert result is not None and result.snapshot is not None
    assert before <= result.snapshot.captured_at <= after
    assert "captured_at" not in EvidenceSnapshotRequest.model_fields
    assert EvidenceSnapshot.model_fields["captured_at"].is_required(), (
        "captured_at acquired a default; a model-defaulted date is a date nobody observed"
    )


def test_capture_generates_the_id_and_two_captures_are_two_distinct_snapshots():
    """APPEND-ONLY. Twelve snapshots of one use case are twelve rows."""
    table = _SnapshotFakeTable()
    svc = _svc(table)
    first = svc.capture_snapshot(UC, EvidenceSnapshotRequest(reason="one"))
    second = svc.capture_snapshot(UC, EvidenceSnapshotRequest(reason="two"))
    assert first is not None and second is not None
    assert first.snapshot is not None and second.snapshot is not None
    assert first.snapshot.snapshot_id != second.snapshot.snapshot_id
    assert re.fullmatch(r"evs-[0-9a-f]{12}", first.snapshot.snapshot_id)
    assert len(table.rows_on(GovernUseCaseEvidenceService.PK_USE_CASE_EVIDENCE_SNAPSHOT)) == 2
    listed = svc.list_snapshots(UC)
    assert listed.snapshot_count == 2
    assert {s.reason for s in listed.snapshots} == {"one", "two"}


def test_capture_copies_the_packages_real_counts_and_digest_rather_than_inventing_them():
    """DRIVEN THROUGH THE REAL ENGINE, so the counts are the ones a reader would recompute.

    Asserts the snapshot's flat counts EQUAL the live package's, field by field - not that
    they are non-zero. A snapshot whose counts drifted from its own package would be an
    artefact that contradicts itself, and only an equality can catch that.
    """
    svc = _svc(_SnapshotFakeTable())
    package = svc.get_evidence(UC)
    assert package is not None
    ttl_cache.clear_all()

    result = svc.capture_snapshot(UC, EvidenceSnapshotRequest())
    assert result is not None and result.snapshot is not None
    snap = result.snapshot

    assert snap.total_count == package.total_count == 31
    assert snap.collected_count == package.collected_count
    assert snap.collectable_count == package.collectable_count
    assert snap.not_collectable_count == package.not_collectable_count
    assert snap.gap_count == package.gap_count
    assert snap.platform_gap_count == package.platform_gap_count
    assert snap.domain_count == len(package.domains) == 6
    assert snap.content_sha256 == package.content_sha256
    assert snap.content_sha256 is not None
    assert re.fullmatch(r"[0-9a-f]{64}", snap.content_sha256)
    assert snap.current_stage == "Deployed"
    assert snap.evidence_expected_at_stage is package.evidence_expected_at_stage
    # The counts still partition, inside the stored artefact.
    assert (
        snap.collected_count + snap.collectable_count + snap.not_collectable_count
        == snap.total_count
    )


def test_the_captured_package_holds_primitives_and_not_enum_OBJECTS():
    """`mode="json"`, so no pydantic enum object survives into the in-process artefact.

    THE OBVIOUS ASSERTIONS HERE ARE ALL BLIND, AND MUTATION PROVED IT. The first draft used
    `isinstance(package["domains"][0]["domain"], str)` and
    `json.loads(json.dumps(package)) == package`, and a mutation of `mode="json"` to
    `mode="python"` SURVIVED both - because `EvidenceDomain` is a `str` subclass, so it
    satisfies `isinstance(..., str)`, `json.dumps` serializes it happily, and it compares
    equal to the plain string it round-trips into. Three assertions, none of which could
    distinguish the two modes.

    MEASURED WHILE FIXING THAT, and it bounds what this test can honestly claim: the STORED
    BLOB is byte-identical under both modes. `_to_snapshot_item` calls
    `snapshot.model_dump(mode="json")` itself, which re-serializes the `Dict[str, Any]`
    field's contents either way - so `json.dumps(...)` produces the same bytes and the
    rehydrated packages are equal. The storage boundary therefore cannot tell the two apart,
    and a test claiming it could would be overstating.

    WHAT IS REAL, AND WHAT THIS NOW ASSERTS: the artefact held IN THIS PROCESS. The
    `_mem_snapshots` fallback stores the object `capture_snapshot` built, and
    `_load_snapshots` hands it straight back - so under `mode="python"` a `memory` read
    returns enum OBJECTS where a `dynamodb` read returns strings, and the same artefact read
    two ways would differ in type. `type(...) is str` is the assertion that can see it.
    """
    svc = _svc(_SnapshotFakeTable())
    result = svc.capture_snapshot(UC, EvidenceSnapshotRequest())
    assert result is not None and result.snapshot is not None
    package = result.snapshot.package

    assert isinstance(package, dict)
    assert len(package["domains"]) == 6
    assert package["current_stage"] == "Deployed"
    # EXACT TYPE, never isinstance: `EvidenceDomain` IS a `str`, so isinstance proves nothing.
    assert type(package["domains"][0]["domain"]) is str, (
        f"the captured package holds a {type(package['domains'][0]['domain']).__name__} "
        "object rather than a plain string. `model_dump(mode=\"json\")` is what flattens it, "
        "and without that a memory-sourced read returns enum objects where a "
        "dynamodb-sourced read returns strings."
    )
    assert type(package["domains"][0]["items"][0]["status"]) is str
    assert type(package["current_stage"]) is str
    assert type(package["domains"][0]["items"][0]["expectation"]) is str

    # THE TWO READ PATHS MUST AGREE ON TYPE. This is the property the exact-type check above
    # is really defending, asserted end to end rather than inferred.
    stored = svc.get_snapshot(UC, result.snapshot.snapshot_id)
    assert stored.snapshot is not None
    assert type(stored.snapshot.package["domains"][0]["domain"]) is str
    assert stored.snapshot.package == package

    fallback = _svc(None, name="fallback-types")
    mem = fallback.capture_snapshot(UC, EvidenceSnapshotRequest())
    assert mem is not None and mem.snapshot is not None
    assert mem.source == "memory"
    mem_read = fallback.get_snapshot(UC, mem.snapshot.snapshot_id)
    assert mem_read.snapshot is not None
    assert type(mem_read.snapshot.package["domains"][0]["domain"]) is str, (
        "a memory-sourced read returns a different type than a dynamodb-sourced one for the "
        "same field"
    )


def test_the_actor_is_recorded_and_falls_back_to_the_unknown_placeholder():
    svc = _svc(_SnapshotFakeTable())
    named = svc.capture_snapshot(UC, EvidenceSnapshotRequest(actor=ACTOR))
    assert named is not None and named.snapshot is not None
    assert named.snapshot.captured_by == ACTOR

    anonymous = svc.capture_snapshot(UC, EvidenceSnapshotRequest())
    assert anonymous is not None and anonymous.snapshot is not None
    assert anonymous.snapshot.captured_by == "unknown"


def test_the_snapshot_carries_no_approver_field_at_all():
    """NOBODY SIGNS AN EVIDENCE PACKAGE, so there is no field that could appear to be a
    signature. `captured_by` is who ASKED for the snapshot and must never be rendered as an
    approver - the same separation `UseCaseTierProposal` makes between `proposed_by` and the
    approver it deliberately lacks."""
    assert "approver" not in EvidenceSnapshot.model_fields
    assert "approved" not in EvidenceSnapshot.model_fields
    assert "signature" not in EvidenceSnapshot.model_fields
    assert "attestation" not in EvidenceSnapshot.model_fields


def test_include_live_signals_is_recorded_on_the_row_both_ways():
    """RECORDED BECAUSE IT CHANGES WHAT THE PACKAGE MEANS, not as a performance note.

    Both directions, because a flag stored as a constant would pass a one-sided test.
    """
    svc = _svc(_SnapshotFakeTable())
    off = svc.capture_snapshot(UC, EvidenceSnapshotRequest(include_live_signals=False))
    ttl_cache.clear_all()
    on = svc.capture_snapshot(UC, EvidenceSnapshotRequest(include_live_signals=True))
    assert off is not None and off.snapshot is not None
    assert on is not None and on.snapshot is not None
    assert off.snapshot.include_live_signals is False
    assert on.snapshot.include_live_signals is True
    assert "UNDERSTATES" in (off.note or ""), (
        "a snapshot taken without the slow reads must say it understates what was collected"
    )
    assert "UNDERSTATES" not in (on.note or "")


def test_a_package_with_zero_items_is_refused_rather_than_stored_as_an_all_clear():
    """THE ONE REFUSAL ON THIS WRITE, and the reason is the shape of the artefact it avoids.

    An unreadable registry makes `get_evidence` return a package with NO domains and
    `total_count` 0. Storing that would put a dated row in the history whose `gap_count: 0`
    and `total_count: 0` sit beside real snapshots, so a reader scanning dates would find an
    entry for that date asserting nothing while LOOKING like an all-clear. A believable empty
    artefact is worse than a refusal with a reason.
    """
    table = _SnapshotFakeTable()
    svc = _svc(table, rows=[], live=False, note="registry unreadable")
    result = svc.capture_snapshot(UC, EvidenceSnapshotRequest())

    assert result is not None
    assert result.snapshot is None
    assert result.durable is False and result.live is False
    assert "NO SNAPSHOT WAS CAPTURED" in (result.note or "")
    assert "ZERO items" in (result.note or "")
    assert "all-clear" in (result.note or "")
    assert table.put_calls == [], "a package asserting nothing was written to the store"
    assert svc.list_snapshots(UC).snapshot_count == 0


def test_a_non_live_but_POPULATED_package_is_still_stored_and_says_so():
    """THE OTHER SIDE OF THAT REFUSAL, and the distinction is the whole point.

    A package resolved from a memory fallback is a REAL package - 31 items, all resolved -
    and hiding it would lose the dated record of what was readable that day. So it is stored
    with `package_live=False` recorded, and the note says the counts are not a measurement of
    the estate. Only a package with ZERO items is refused.
    """
    svc = _svc(_SnapshotFakeTable(), live=False, note="read from fallback")
    result = svc.capture_snapshot(UC, EvidenceSnapshotRequest())
    assert result is not None and result.snapshot is not None
    assert result.snapshot.total_count == 31
    assert result.snapshot.package_live is False
    assert result.durable is True, "a non-live PACKAGE must not make the WRITE non-durable"
    assert "NOT A LIVE READ" in (result.note or "")
    assert "not a measurement of the estate" in (result.note or "").lower()


def test_package_live_and_the_responses_live_are_different_claims():
    """A DURABLE SNAPSHOT OF AN UNREADABLE ESTATE IS A LIVE READ OF A NON-LIVE PACKAGE.

    Collapsing the two would publish the first as the second. Asserted as a 2x2 so neither
    field can be a copy of the other.
    """
    svc = _svc(_SnapshotFakeTable(), name="live-write", live=False)
    written = svc.capture_snapshot(UC, EvidenceSnapshotRequest())
    assert written is not None and written.snapshot is not None
    assert (written.live, written.snapshot.package_live) == (True, False)

    other = _svc(None, name="mem-write", live=True)
    fallback = other.capture_snapshot(UC, EvidenceSnapshotRequest())
    assert fallback is not None and fallback.snapshot is not None
    assert (fallback.live, fallback.snapshot.package_live) == (False, True)


@pytest.mark.parametrize(
    "bad", ["nope", "", "uc-", "uc-zzzzzzzzzz", "uc-00000000001", "uc-0000000", None, 7]
)
def test_a_malformed_anchor_raises_ValueError_and_writes_nothing(bad):
    """ValueError, which the route maps to 400. The refusal happens BEFORE the store or the
    package build is touched, so a bad id cannot leave a partial row behind or pay for a
    300-second read."""
    table = _SnapshotFakeTable()
    svc = _svc(table)
    with pytest.raises(ValueError) as exc:
        svc.capture_snapshot(bad, EvidenceSnapshotRequest())
    assert "not a use-case anchor" in str(exc.value)
    assert "No evidence snapshot was captured" in str(exc.value)
    assert table.put_calls == []


def test_an_id_the_registry_does_not_list_returns_None_and_writes_nothing():
    """None (-> 404 at the route), mirroring `get_evidence`. NOT an empty snapshot, which
    would be a dated artefact about a use case that does not exist."""
    table = _SnapshotFakeTable()
    svc = _svc(table, rows=[_row(UC)], live=True)
    assert svc.capture_snapshot(UC2, EvidenceSnapshotRequest()) is None
    assert table.put_calls == []


def test_a_capture_invalidates_only_its_own_use_cases_snapshot_cache():
    svc = _svc(_SnapshotFakeTable())
    svc.list_snapshots(UC)
    svc.list_snapshots(UC2)
    queries_before = len(svc._snapshot_table.query_calls)
    assert queries_before == 2

    svc.capture_snapshot(UC, EvidenceSnapshotRequest())

    # UC goes back to the table and sees the new row...
    assert svc.list_snapshots(UC).snapshot_count == 1
    # ...and UC2 is still served from its own cache: no third query for its prefix.
    svc.list_snapshots(UC2)
    assert svc._snapshot_table.queried_prefixes().count(f"{UC2}#") == 1


# ═════════ 5. the store: partition, keys, tri-state, unparseable, paging ═════════


def test_the_partition_key_is_its_own_and_is_pinned():
    """Pinned to its literal value, and asserted DISTINCT from every sibling artefact's.

    A snapshot carries a whole evidence package and no approver. If it shared a partition
    with the tier record, the lifecycle row or the recorded artefact, a type confusion would
    render an unsigned unattested document wherever one of those artefacts was expected.
    """
    from services.govern_use_case_artefact_service import GovernUseCaseArtefactService
    from services.govern_use_case_lifecycle_service import (
        GovernUseCaseLifecycleService,
    )
    from services.govern_use_case_tiering_service import GovernUseCaseTieringService

    pk = GovernUseCaseEvidenceService.PK_USE_CASE_EVIDENCE_SNAPSHOT
    assert pk == "USECASE_EVIDENCE_SNAPSHOT"
    siblings = {
        GovernUseCaseTieringService.PK_USE_CASE_TIER,
        GovernUseCaseTieringService.PK_USE_CASE_TIER_PROPOSAL,
        GovernUseCaseArtefactService.PK_USE_CASE_ARTEFACT,
        GovernUseCaseLifecycleService.PK_USE_CASE_LIFECYCLE,
    }
    assert pk not in siblings, f"the snapshot partition collides with {siblings}"


def test_the_row_carries_the_snapshot_partition_and_an_exact_promoted_attribute_set():
    """The promoted attributes are an exact set, so adding one later shows up in a diff.

    `package` must NOT be promoted: it is 31 items with prose on each, and a promoted copy
    would double the item size for a filter nobody would run over a document body.
    """
    svc = _svc(_SnapshotFakeTable())
    snapshot = _snapshot(snapshot_id="evs-0123456789ab")
    item = svc._to_snapshot_item(snapshot)

    assert item["pk"] == GovernUseCaseEvidenceService.PK_USE_CASE_EVIDENCE_SNAPSHOT
    assert item["sk"] == f"{UC}#evs-0123456789ab"
    assert set(item) == {
        "pk",
        "sk",
        "scope_use_case_id",
        "snapshot_id",
        "captured_at",
        "taxonomy_fingerprint",
        "data",
    }
    assert "package" not in item
    assert "approver" not in item
    # The shared sparse scope attribute, not a bare `use_case_id`, so one GSI serves this
    # store and every other scoped one.
    assert item["scope_use_case_id"] == UC
    assert json.loads(item["data"])["snapshot_id"] == "evs-0123456789ab"


def test_the_read_rehydrates_from_data_alone_so_a_promoted_copy_cannot_diverge():
    """THE PROMOTED ATTRIBUTES ARE WRITE-ONLY. Proven by LYING in them.

    `captured_at` is the one duplicated field on the row, and it is the field whose
    divergence would matter most - so the row is handed a promoted date a year out from the
    one in `data` and the parse must take `data`'s.
    """
    svc = _svc(_SnapshotFakeTable())
    snapshot = _snapshot(captured_at=datetime(2026, 11, 1, 9, 0, 0))
    item = svc._to_snapshot_item(snapshot)
    item["captured_at"] = "2099-01-01T00:00:00"
    item["taxonomy_fingerprint"] = "ffffffffffff"
    item["snapshot_id"] = "evs-ffffffffffff"

    back = GovernUseCaseEvidenceService._from_snapshot_item(item)
    assert back is not None
    assert back.captured_at == datetime(2026, 11, 1, 9, 0, 0)
    assert back.taxonomy_fingerprint == TAXONOMY_FINGERPRINT
    assert back.snapshot_id == snapshot.snapshot_id


def test_the_sort_key_leads_with_the_use_case_and_has_one_definition():
    svc = _svc(_SnapshotFakeTable())
    snapshot = _snapshot(uc_id=UC, snapshot_id="evs-aaaaaaaaaaaa")
    assert GovernUseCaseEvidenceService.snapshot_sort_key(snapshot) == (
        f"{UC}#evs-aaaaaaaaaaaa"
    )
    assert svc._to_snapshot_item(snapshot)["sk"] == f"{UC}#evs-aaaaaaaaaaaa"


def test_one_use_cases_history_does_not_leak_into_anothers():
    """THE NARROWED QUERY IS THE CLAIM, and the fake honours `begins_with` so this is real.

    Asserted on the prefix asked for as well as on the rows returned, because an empty
    result would also be produced by a read that asked the right prefix and then dropped
    every row - a different bug.
    """
    table = _SnapshotFakeTable()
    svc = _svc(table, rows=[_row(UC), _row(UC2)])
    svc.capture_snapshot(UC, EvidenceSnapshotRequest(reason="first uc"))
    svc.capture_snapshot(UC2, EvidenceSnapshotRequest(reason="second uc"))

    mine = svc.list_snapshots(UC)
    assert mine.snapshot_count == 1
    assert mine.snapshots[0].reason == "first uc"
    assert all(s.use_case_id == UC for s in mine.snapshots)
    assert f"{UC}#" in table.queried_prefixes()
    assert table.queried_partitions() == [
        GovernUseCaseEvidenceService.PK_USE_CASE_EVIDENCE_SNAPSHOT
    ] * len(table.queried_partitions())
    # Both rows ARE on the table, so the narrowing is a key boundary and not a lost write.
    assert len(table.rows_on(GovernUseCaseEvidenceService.PK_USE_CASE_EVIDENCE_SNAPSHOT)) == 2


@pytest.mark.parametrize(
    "bad_data",
    [
        pytest.param(None, id="data-key-absent"),
        pytest.param("", id="data-empty"),
        pytest.param("not json at all", id="data-not-json"),
        pytest.param("[1, 2, 3]", id="data-is-a-list"),
        pytest.param('{"snapshot_id": "evs-000000000000"}', id="data-missing-everything"),
        pytest.param(
            json.dumps({"snapshot_id": "evs-1", "use_case_id": UC, "package": {}}),
            id="data-missing-captured_at",
        ),
    ],
)
def test_from_snapshot_item_returns_None_rather_than_raising(bad_data):
    """None, not an exception: one malformed row must not take out the whole read."""
    item: Dict[str, Any] = {"sk": f"{UC}#evs-1"}
    if bad_data is not None:
        item["data"] = bad_data
    assert GovernUseCaseEvidenceService._from_snapshot_item(item) is None


@pytest.mark.parametrize(
    "field", ["snapshot_id", "use_case_id", "captured_by", "package_source"]
)
@pytest.mark.parametrize("blank", ["", "   ", "\t\n"])
def test_a_blank_id_or_actor_is_refused_and_that_is_what_makes_the_row_unparseable(
    field, blank
):
    """THE `_not_blank` VALIDATOR, EXERCISED ON ITS OWN. Mutation found this gap.

    A `data-blank-id` case used to live in the parametrize above, as
    `{"snapshot_id": "  ", "use_case_id": UC}` - and it was VACUOUS: that body is missing
    `captured_at`, `package`, `package_live` and five more required fields, so it returns
    None whatever the validator does. Mutating `_not_blank` to a no-op SURVIVED the whole
    file, which is the only way that was ever going to be found.

    So the blank check is now driven against an OTHERWISE-VALID snapshot, one field at a
    time, and through the real rehydrator as well as the constructor - because the two could
    diverge and the rehydrator is the path a stored row takes.
    """
    valid = _snapshot().model_dump(mode="json")
    valid[field] = blank
    with pytest.raises(ValidationError) as exc:
        EvidenceSnapshot(**valid)
    assert "must all carry a value" in str(exc.value)

    # ...and the same body arriving from storage is reported as unparseable rather than
    # raising out of the read.
    assert (
        GovernUseCaseEvidenceService._from_snapshot_item(
            {"sk": f"{UC}#evs-1", "data": json.dumps(valid)}
        )
        is None
    )


@pytest.mark.parametrize(
    "field", ["snapshot_id", "use_case_id", "captured_by", "package_source"]
)
def test_the_blank_check_strips_rather_than_merely_refusing(field):
    """A VALUE WITH SURROUNDING WHITESPACE IS STORED STRIPPED, not refused.

    Pinned because the validator does two things and a test of the refusal alone would pass
    against a version that refused `" evs-1 "` outright - which would make a snapshot
    unfetchable by the id its own response published.
    """
    valid = _snapshot().model_dump(mode="json")
    original = valid[field]
    valid[field] = f"  {original}  "
    assert getattr(EvidenceSnapshot(**valid), field) == original


def test_an_unparseable_row_is_COUNTED_and_published_and_the_good_rows_still_load():
    """THE COUNT IS THE PUBLISHED SIGNAL. A row this build cannot read is a FINDING, not a
    gap in the history - the artefact exists and this build cannot read it - and it is
    otherwise indistinguishable from a snapshot nobody took."""
    svc = _svc(_SnapshotFakeTable())
    pk = GovernUseCaseEvidenceService.PK_USE_CASE_EVIDENCE_SNAPSHOT
    good = svc._to_snapshot_item(_snapshot(snapshot_id="evs-000000000001"))
    svc._snapshot_table.items = [
        good,
        {"pk": pk, "sk": f"{UC}#evs-000000000002", "data": "{not json"},
        {"pk": pk, "sk": f"{UC}#evs-000000000003"},
    ]

    listed = svc.list_snapshots(UC)
    assert listed.unparseable == 2
    assert listed.snapshot_count == 1
    assert listed.snapshots[0].snapshot_id == "evs-000000000001"
    assert listed.live is True
    assert "could not be parsed" in (listed.note or "")
    assert "finding" in (listed.note or "")


def test_the_query_pages_to_the_end():
    """`LastEvaluatedKey` must be followed, or a truncated read is served as a shorter
    history - and on a dated store a missing page is a missing month."""
    svc = _svc(_SnapshotFakeTable(page_size=2))
    svc._snapshot_table.items = [
        svc._to_snapshot_item(
            _snapshot(
                snapshot_id=f"evs-00000000000{n}",
                captured_at=datetime(2026, 11, n, 9, 0, 0),
            )
        )
        for n in range(1, 6)
    ]
    listed = svc.list_snapshots(UC)
    assert listed.snapshot_count == 5
    assert len(svc._snapshot_table.query_calls) == 3


@pytest.mark.parametrize(
    "table_factory, source, live",
    [
        pytest.param(lambda: None, "memory", False, id="no-table-configured"),
        pytest.param(_SnapshotFakeTable, "dynamodb", True, id="table-answered"),
        pytest.param(
            lambda: _SnapshotFakeTable(query_error=_client_error()),
            "unavailable",
            False,
            id="table-failed",
        ),
    ],
)
def test_the_source_is_tri_state_and_live_is_true_only_for_dynamodb(
    table_factory, source, live
):
    """A BOOLEAN CANNOT CARRY THESE THREE. `memory` means no table is CONFIGURED, so this
    process's dict IS the store; `unavailable` means a table is configured and the call
    FAILED. Collapsing them reports an absent setting as an outage - and an outage as an
    absent setting, which is the direction that publishes a believable zero."""
    svc = _svc(table_factory(), name=f"tbl-{source}")
    store = svc.all_snapshots(UC)
    assert store.source == source
    assert store.live is live
    assert store.live is (store.source == "dynamodb")

    listed = svc.list_snapshots(UC)
    assert (listed.source, listed.live) == (source, live)


def test_an_unreadable_store_never_reads_as_no_snapshots_have_been_taken():
    """THE TWO READS BELOW RETURN AN IDENTICAL EMPTY LIST AND MEAN OPPOSITE THINGS.

    `[]` from a healthy table is a measured absence; `[]` from a failed Query is UNKNOWN.
    Only `source` and `live` separate them - and on a dated evidence store the wrong reading
    tells an auditor that nothing was ever captured.
    """
    healthy = _svc(_SnapshotFakeTable(), name="healthy").list_snapshots(UC)
    broken = _svc(
        _SnapshotFakeTable(query_error=_client_error()), name="broken"
    ).list_snapshots(UC)

    assert healthy.snapshots == broken.snapshots == []
    assert healthy.snapshot_count == broken.snapshot_count == 0
    assert (healthy.source, healthy.live) == ("dynamodb", True)
    assert (broken.source, broken.live) == ("unavailable", False)
    assert "COULD NOT BE READ" in (broken.note or "")
    assert "not 'no snapshots have been taken'" in (broken.note or "").lower()
    # And neither one invents a date.
    assert healthy.latest_captured_at is broken.latest_captured_at is None
    assert healthy.earliest_captured_at is broken.earliest_captured_at is None


def test_an_unavailable_read_is_not_cached_and_a_live_one_is():
    """`should_cache=lambda r: r.live`. One transient failure must not pin the surface to
    unreadable for a whole TTL window."""
    broken = _svc(_SnapshotFakeTable(query_error=_client_error()), name="broken")
    broken.all_snapshots(UC)
    broken.all_snapshots(UC)
    assert len(broken._snapshot_table.query_calls) == 2, "an unavailable read was cached"

    healthy = _svc(_SnapshotFakeTable(), name="healthy")
    healthy.all_snapshots(UC)
    healthy.all_snapshots(UC)
    assert len(healthy._snapshot_table.query_calls) == 1, "a live read was not cached"


def test_a_failed_write_falls_back_to_memory_and_the_next_read_sees_it():
    """A rule of "whatever reached DynamoDB wins" makes a failed write invisible even to the
    process that made it, so the very next read contradicts the response just returned. The
    tier service records that defect verbatim; this is the same merge, for an append-only
    store."""
    svc = _svc(_SnapshotFakeTable(put_error=_client_error("ValidationException")))
    result = svc.capture_snapshot(UC, EvidenceSnapshotRequest(reason="not durable"))
    assert result is not None and result.snapshot is not None
    assert result.durable is False and result.live is False
    assert "NOT PERSISTED" in (result.note or "")
    assert "not durable evidence" in (result.note or "").lower()
    assert svc._snapshot_table_ok is False

    listed = svc.list_snapshots(UC)
    assert listed.snapshot_count == 1
    assert listed.snapshots[0].reason == "not durable"

    fetched = svc.get_snapshot(UC, result.snapshot.snapshot_id)
    assert fetched.snapshot is not None, (
        "the capture returned a snapshot and the immediate fetch returned null - the exact "
        "defect the tier service's merge comment exists to prevent"
    )


def test_an_unreadable_table_still_serves_a_fallback_row_this_process_holds():
    """BOTH TRUE THINGS AT ONCE: the snapshot exists AND it is not durable.

    The tier service records the defect of the alternative - an `unavailable` short-circuit
    that discarded the row the process was holding, so a POST returned the artefact and the
    immediate GET returned null.
    """
    svc = _svc(_SnapshotFakeTable(put_error=_client_error("ValidationException")))
    captured = svc.capture_snapshot(UC, EvidenceSnapshotRequest())
    assert captured is not None and captured.snapshot is not None
    ttl_cache.clear_all()
    svc._snapshot_table.query_error = _client_error()

    fetched = svc.get_snapshot(UC, captured.snapshot.snapshot_id)
    assert fetched.snapshot is not None
    assert fetched.live is False and fetched.source == "unavailable"
    assert "NOT DURABLE" in (fetched.note or "")


def test_the_merge_is_a_union_so_a_fallback_row_never_deletes_a_stored_one():
    """APPEND-ONLY, SO A UNION AND NOT A REPLACE. This is a real difference from the
    lifecycle and tier stores, which hold one row per use case and merge by recency.

    A fallback snapshot is a row that is simply MISSING from DynamoDB - there is nothing it
    was trying to overwrite. Merging by recency per use case would DELETE dated artefacts,
    which is the one thing this store may never do.
    """
    svc = _svc(_SnapshotFakeTable())
    svc._snapshot_table.items = [
        svc._to_snapshot_item(
            _snapshot(
                snapshot_id="evs-stored000001", captured_at=datetime(2026, 11, 1, 9, 0, 0)
            )
        )
    ]
    svc._mem_snapshots["evs-memory000001"] = _snapshot(
        snapshot_id="evs-memory000001", captured_at=datetime(2026, 12, 1, 9, 0, 0)
    )
    svc._mem_snapshots["evs-oldmemory001"] = _snapshot(
        snapshot_id="evs-oldmemory001", captured_at=datetime(2026, 10, 1, 9, 0, 0)
    )
    # A fallback row for a DIFFERENT use case must not appear in this use case's history.
    svc._mem_snapshots["evs-otheruc00001"] = _snapshot(
        uc_id=UC2, snapshot_id="evs-otheruc00001"
    )

    listed = svc.list_snapshots(UC)
    assert [s.snapshot_id for s in listed.snapshots] == [
        "evs-memory000001",
        "evs-stored000001",
        "evs-oldmemory001",
    ], "the union lost a dated artefact, or ordering is not newest-first"


def test_the_order_is_newest_first_and_a_same_tick_tie_is_deterministic():
    """THE ID TIEBREAK IS LOAD-BEARING, not tidiness. Two captures inside the same
    `utcnow()` tick would otherwise sort by whatever order the Query returned them in, so
    "which snapshot is the latest" would differ between two reads of the same store and a
    rendered "latest" would flap between page loads."""
    svc = _svc(_SnapshotFakeTable())
    same = datetime(2026, 11, 1, 9, 0, 0)
    svc._snapshot_table.items = [
        svc._to_snapshot_item(_snapshot(snapshot_id=sid, captured_at=same))
        for sid in ("evs-00000000000a", "evs-00000000000c", "evs-00000000000b")
    ]
    first = [s.snapshot_id for s in svc.list_snapshots(UC).snapshots]
    ttl_cache.clear_all()
    svc._snapshot_table.items.reverse()
    second = [s.snapshot_id for s in svc.list_snapshots(UC).snapshots]
    assert first == second == [
        "evs-00000000000c",
        "evs-00000000000b",
        "evs-00000000000a",
    ]


def test_the_list_publishes_the_earliest_date_because_a_count_cannot_answer_the_question():
    """A STORE HOLDING TWELVE SNAPSHOTS ALL FROM THIS WEEK CANNOT ANSWER "1 NOVEMBER".

    Only the earliest date says so, and a count beside a dated history reads as coverage.
    """
    svc = _svc(_SnapshotFakeTable())
    svc._snapshot_table.items = [
        svc._to_snapshot_item(
            _snapshot(
                snapshot_id=f"evs-00000000000{n}",
                captured_at=datetime(2026, 11, 20 + n, 9, 0, 0),
            )
        )
        for n in (1, 2, 3)
    ]
    listed = svc.list_snapshots(UC)
    assert listed.latest_captured_at == datetime(2026, 11, 23, 9, 0, 0)
    assert listed.earliest_captured_at == datetime(2026, 11, 21, 9, 0, 0)
    assert listed.snapshot_count == 3


def test_a_malformed_anchor_is_answered_without_a_lookup_on_both_reads():
    table = _SnapshotFakeTable()
    svc = _svc(table)

    listed = svc.list_snapshots("nope")
    assert listed.live is False and listed.source == "invalid-id"
    assert "NO LOOKUP WAS ATTEMPTED" in (listed.note or "")

    fetched = svc.get_snapshot("nope", "evs-000000000000")
    assert fetched.snapshot is None
    assert fetched.live is False and fetched.source == "invalid-id"
    assert fetched.taxonomy_drifted is None, "null is not 'has not drifted'"

    assert table.query_calls == [], "a malformed anchor still cost a Query"


def test_get_snapshot_separates_a_measured_absence_from_an_unreadable_store():
    """THE SAME NULL, THREE MEANINGS, and `live`/`source` are the only separators.

    A 404 for the unreadable case would read as the dated artefact having been DELETED,
    which is the single most alarming wrong answer available on this surface.
    """
    svc = _svc(_SnapshotFakeTable(), name="healthy")
    missing = svc.get_snapshot(UC, "evs-doesnotexist")
    assert missing.snapshot is None
    assert missing.live is True and missing.source == "dynamodb"
    assert "MEASURED absence" in (missing.note or "")

    broken = _svc(
        _SnapshotFakeTable(query_error=_client_error()), name="broken"
    ).get_snapshot(UC, "evs-doesnotexist")
    assert broken.snapshot is None
    assert broken.live is False and broken.source == "unavailable"
    assert "UNKNOWN" in (broken.note or "")
    assert "must NOT be answered as a 404" in (broken.note or "")


def test_get_snapshot_returns_the_package_exactly_as_written_and_says_it_was_not_recomputed():
    """THE ROUTE THAT ANSWERS THE QUESTION. The counts and the digest are that day's."""
    svc = _svc(_SnapshotFakeTable())
    captured = svc.capture_snapshot(UC, EvidenceSnapshotRequest(reason="Nov pack"))
    assert captured is not None and captured.snapshot is not None

    fetched = svc.get_snapshot(UC, captured.snapshot.snapshot_id)
    assert fetched.snapshot is not None
    assert fetched.snapshot.package == captured.snapshot.package
    assert fetched.snapshot.content_sha256 == captured.snapshot.content_sha256
    assert fetched.snapshot.reason == "Nov pack"
    assert fetched.taxonomy_drifted is False
    assert "NOT recomputed" in (fetched.note or "")
    assert fetched.integrity_note == PERSISTENCE_IS_NOT_TAMPER_EVIDENCE


def test_a_drifted_snapshot_is_served_with_its_drift_stated():
    svc = _svc(_SnapshotFakeTable())
    svc._snapshot_table.items = [
        svc._to_snapshot_item(
            _snapshot(snapshot_id="evs-olddddddddd1", taxonomy_fingerprint="0000deadbeef")
        )
    ]
    fetched = svc.get_snapshot(UC, "evs-olddddddddd1")
    assert fetched.snapshot is not None
    assert fetched.taxonomy_drifted is True
    assert "CATALOG HAS CHANGED" in (fetched.note or "")
    assert "0000deadbeef" in (fetched.note or "")
    assert TAXONOMY_FINGERPRINT in (fetched.note or "")

    listed = svc.list_snapshots(UC)
    assert listed.snapshots[0].taxonomy_drifted is True
    assert "DIFFERENT" in (listed.note or "")


def test_two_services_pointed_at_two_tables_do_not_serve_each_others_snapshots():
    """The cache key carries the TABLE NAME. A snapshot read from the wrong store is a dated
    artefact about the wrong estate - this repo's wrong-region-read failure in its worst
    form, because the same table NAME exists and is POPULATED in two regions with identical
    item ids."""
    one = _svc(_SnapshotFakeTable(), name="table-one")
    two = _svc(_SnapshotFakeTable(), name="table-two")
    assert one._snapshot_cache_key(UC) != two._snapshot_cache_key(UC)
    assert one._snapshot_cache_key(UC) != one._snapshot_cache_key(UC2)

    one.capture_snapshot(UC, EvidenceSnapshotRequest(reason="table one"))
    assert one.list_snapshots(UC).snapshot_count == 1
    assert two.list_snapshots(UC).snapshot_count == 0


def test_the_store_read_type_is_its_own_and_carries_live_about_the_READ():
    """"Snapshot" means two things here and they must not be one type: this is a READ of the
    store, `EvidenceSnapshot` is the stored ARTEFACT, and `live` is about the former."""
    svc = _svc(_SnapshotFakeTable())
    store = svc.all_snapshots(UC)
    assert isinstance(store, EvidenceSnapshotStoreSnapshot)
    assert hasattr(store, "snapshots") and hasattr(store, "unparseable")
    assert "package_live" not in EvidenceSnapshotStoreSnapshot.model_fields, (
        "the store read must not carry a package-level liveness claim; each stored snapshot "
        "carries its own"
    )


# ═════════ 6. the routes ═════════


@pytest.fixture
def client(monkeypatch):
    """The REAL router on a bare app, with the evidence service replaced by a fake.

    The router is the shipped one, so route ORDER is the real order rather than a copy of it.
    `get_evidence_service` is patched with the DEFAULT `raising=True`, so a rename fails this
    fixture loudly instead of silently reaching a live table.

    Every RBAC dependency is overridden with ADMIN here, which is why the role tests below
    use a DIFFERENT app: a fixture that grants ADMIN cannot observe a 403.
    """
    from api.routes import govern_use_case_portfolio as route_mod

    svc = _svc(_SnapshotFakeTable(), rows=[_row(UC)])
    monkeypatch.setattr(route_mod, "get_evidence_service", lambda: svc, raising=True)

    app = FastAPI()
    app.include_router(route_mod.router)
    for role in (Role.VIEWER, Role.OPERATOR, Role.ADMIN):
        app.dependency_overrides[require_role(role)] = lambda: Role.ADMIN
    for route in route_mod.router.routes:
        for dep in getattr(getattr(route, "dependant", None), "dependencies", []) or []:
            if dep.call is not None:
                app.dependency_overrides[dep.call] = lambda: Role.ADMIN
    with TestClient(app) as c:
        c.service = svc  # type: ignore[attr-defined]
        yield c


@pytest.fixture
def rbac_client(monkeypatch):
    """The real router with NO dependency overrides, so `require_role` actually runs.

    Patches `core.rbac._extract_role`, the single function `require_role`'s checker consults,
    which sits BELOW the dev-auth bypass and the `x-user-role` header - so these tests state
    a role outright and do not depend on `USE_DEV_AUTH`.

    A SERVICE-LEVEL TEST CANNOT SEE A STATUS CODE, and a wrong code has survived a full
    service suite in this repo before.
    """
    from api.routes import govern_use_case_portfolio as route_mod

    svc = _svc(_SnapshotFakeTable(), name="rbac", rows=[_row(UC)])
    monkeypatch.setattr(route_mod, "get_evidence_service", lambda: svc, raising=True)

    app = FastAPI()
    app.include_router(route_mod.router)

    def _as(role: Role) -> TestClient:
        monkeypatch.setattr(rbac, "_extract_role", lambda _request: role)
        return TestClient(app)

    _as.service = svc  # type: ignore[attr-defined]
    return _as


def test_all_three_snapshot_routes_are_reachable_and_not_shadowed(client):
    """`/{id}/evidence/snapshots` must not bind to `/{id}/evidence`, and the per-snapshot
    route must not bind to the list.

    The symptom of getting this wrong is a 200 from the LIVE evidence route for a request the
    caller believes went to the snapshot store - which is the worst available failure here,
    because the response shape is close enough to look right while being a recomputed
    package rather than a dated one.
    """
    listed = client.get(f"{B}/{UC}/evidence/snapshots")
    assert listed.status_code == 200, listed.text
    body = listed.json()
    assert body["snapshot_count"] == 0
    assert "integrity_note" in body

    captured = client.post(f"{B}/{UC}/evidence/snapshots", json={})
    assert captured.status_code == 200, captured.text
    snapshot_id = captured.json()["snapshot"]["snapshot_id"]

    one = client.get(f"{B}/{UC}/evidence/snapshots/{snapshot_id}")
    assert one.status_code == 200, one.text
    assert one.json()["snapshot"]["snapshot_id"] == snapshot_id
    # The live route is still the live route: no `snapshot_id`, no `integrity_note`.
    live = client.get(f"{B}/{UC}/evidence")
    assert live.status_code == 200, live.text
    assert "snapshot" not in live.json() and "integrity_note" not in live.json()
    assert live.json()["total_count"] == 31


def test_the_capture_route_returns_the_dated_artefact_and_the_get_reads_it_back(client):
    resp = client.post(
        f"{B}/{UC}/evidence/snapshots",
        json={"reason": "Q4 audit pack", "include_live_signals": False},
        headers={"x-user-email": "greg@example.test"},
    )
    assert resp.status_code == 200, resp.text
    body = resp.json()
    assert body["durable"] is True and body["live"] is True
    assert body["integrity_note"] == PERSISTENCE_IS_NOT_TAMPER_EVIDENCE
    assert body["artefact_format"] == SNAPSHOT_ARTEFACT_FORMAT
    snap = body["snapshot"]
    assert snap["captured_by"] == "greg@example.test"
    assert snap["reason"] == "Q4 audit pack"
    assert snap["total_count"] == 31
    assert snap["taxonomy_item_count"] == 31
    assert snap["taxonomy_domain_count"] == 6
    assert snap["taxonomy_fingerprint"] == TAXONOMY_FINGERPRINT
    assert len(snap["package"]["domains"]) == 6
    assert "approver" not in snap

    again = client.get(f"{B}/{UC}/evidence/snapshots/{snap['snapshot_id']}").json()
    assert again["snapshot"]["captured_at"] == snap["captured_at"]
    assert again["snapshot"]["package"] == snap["package"]
    assert again["taxonomy_drifted"] is False
    assert again["integrity_note"] == PERSISTENCE_IS_NOT_TAMPER_EVIDENCE


def test_the_capturer_is_the_header_then_the_body_then_the_unknown_placeholder(client):
    """`audit_actor` returns the literal "unknown", which is TRUTHY - so a bare `if actor`
    would overwrite a usable body actor with the placeholder, which is how a store fills up
    with artefacts captured by "unknown". This is the ROUTE's override rule, and a
    service-level test cannot see it."""
    with_header = client.post(
        f"{B}/{UC}/evidence/snapshots",
        json={"actor": "body@example.test"},
        headers={"x-user-email": "header@example.test"},
    ).json()
    assert with_header["snapshot"]["captured_by"] == "header@example.test"

    ttl_cache.clear_all()
    body_only = client.post(
        f"{B}/{UC}/evidence/snapshots", json={"actor": "body@example.test"}
    ).json()
    assert body_only["snapshot"]["captured_by"] == "body@example.test", (
        "a caller-supplied actor was overwritten with the 'unknown' placeholder"
    )

    ttl_cache.clear_all()
    anonymous = client.post(f"{B}/{UC}/evidence/snapshots", json={}).json()
    assert anonymous["snapshot"]["captured_by"] == "unknown"


def test_the_list_route_is_summaries_and_never_ships_a_package(client):
    """A list of twelve 31-item packages would be hundreds of kilobytes for a view whose job
    is to show dates - and the summary TYPE is what stops a caller mistaking one for the
    artefact."""
    for n in range(3):
        client.post(f"{B}/{UC}/evidence/snapshots", json={"reason": f"take {n}"})
    body = client.get(f"{B}/{UC}/evidence/snapshots").json()
    assert body["snapshot_count"] == 3
    assert body["live"] is True and body["source"] == "dynamodb"
    for row in body["snapshots"]:
        assert "package" not in row
        assert row["total_count"] == 31
        assert row["taxonomy_drifted"] is False
    assert body["latest_captured_at"] is not None
    assert body["earliest_captured_at"] is not None


@pytest.mark.parametrize("key", list(CLIENT_SUPPLIED_PROVENANCE_KEYS))
def test_the_capture_route_refuses_caller_authored_provenance_with_422(client, key):
    resp = client.post(f"{B}/{UC}/evidence/snapshots", json={key: "x"})
    assert resp.status_code == 422, resp.text
    assert "produced by the SERVER" in resp.text
    assert client.service.list_snapshots(UC).snapshot_count == 0, "a 422 still wrote a row"


@pytest.mark.parametrize("bad", ["nope", "uc-zzzzzzzzzz", "uc-00000000001"])
def test_a_malformed_anchor_is_400_on_the_capture(client, bad):
    """The service's ValueError becomes a 400 - not a 422 (the body is fine) and not a 500."""
    resp = client.post(f"{B}/{bad}/evidence/snapshots", json={})
    assert resp.status_code == 400, resp.text
    assert "not a use-case anchor" in resp.json()["detail"]


def test_an_unknown_use_case_is_404_on_the_capture_and_nothing_is_written(client):
    resp = client.post(f"{B}/{UC2}/evidence/snapshots", json={})
    assert resp.status_code == 404, resp.text
    assert "no evidence package to snapshot" in resp.json()["detail"]
    assert "Nothing was written" in resp.json()["detail"]


def test_a_malformed_anchor_lists_as_200_invalid_id_rather_than_404(client):
    """No lookup was attempted, so this is not a statement about what exists."""
    resp = client.get(f"{B}/nope/evidence/snapshots")
    assert resp.status_code == 200, resp.text
    assert resp.json()["source"] == "invalid-id"
    assert resp.json()["live"] is False


def test_a_missing_snapshot_is_404_only_when_the_store_ANSWERED(client, monkeypatch):
    """THE WHOLE DIFFERENCE IS GATING THE 404 ON `live`, not on `snapshot is None`.

    A 404 on a dated evidence artefact reads as the artefact having been DELETED, so it may
    only be returned for a MEASURED absence.
    """
    measured = client.get(f"{B}/{UC}/evidence/snapshots/evs-doesnotexist")
    assert measured.status_code == 404, measured.text
    assert "MEASURED absence" in measured.json()["detail"]

    from api.routes import govern_use_case_portfolio as route_mod

    broken = _svc(
        _SnapshotFakeTable(query_error=_client_error()), name="broken", rows=[_row(UC)]
    )
    monkeypatch.setattr(route_mod, "get_evidence_service", lambda: broken, raising=True)
    ttl_cache.clear_all()
    unreadable = client.get(f"{B}/{UC}/evidence/snapshots/evs-doesnotexist")
    assert unreadable.status_code == 200, unreadable.text
    assert unreadable.json()["snapshot"] is None
    assert unreadable.json()["live"] is False
    assert unreadable.json()["source"] == "unavailable"
    assert unreadable.json()["taxonomy_drifted"] is None


def test_the_capture_is_operator_gated_and_both_reads_are_viewer_gated(rbac_client):
    """STATUS CODES AT THE ROUTE. `Role.VIEWER` is 0 and the check is
    `user_role < min_role`, so a mutating endpoint declared at VIEWER authorizes nothing -
    and the only way to see that is to drive the route with a VIEWER."""
    viewer = rbac_client(Role.VIEWER)
    refused = viewer.post(f"{B}/{UC}/evidence/snapshots", json={})
    assert refused.status_code == 403, refused.text
    assert "operator" in refused.json()["detail"].lower()
    assert rbac_client.service.list_snapshots(UC).snapshot_count == 0, (
        "a 403 still captured a snapshot"
    )

    assert viewer.get(f"{B}/{UC}/evidence/snapshots").status_code == 200
    assert viewer.get(f"{B}/{UC}/evidence/snapshots/evs-x").status_code == 404

    for role in (Role.OPERATOR, Role.ADMIN):
        ttl_cache.clear_all()
        allowed = rbac_client(role).post(f"{B}/{UC}/evidence/snapshots", json={})
        assert allowed.status_code == 200, f"{role.name} was refused: {allowed.text}"


def test_the_declared_roles_are_read_off_the_route_source():
    """An AST walk over the SOURCE, not over the live dependency: the behaviour test above
    drives the real checker, and this pins the DECLARED level so a future refactor cannot
    satisfy one without the other."""
    import ast

    from api.routes import govern_use_case_portfolio as route_mod

    tree = ast.parse(_source_of(route_mod))
    roles: Dict[str, List[str]] = {}
    for node in ast.walk(tree):
        if not isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)):
            continue
        found = []
        for call in ast.walk(node.args):
            if (
                isinstance(call, ast.Call)
                and isinstance(call.func, ast.Name)
                and call.func.id == "require_role"
                and call.args
                and isinstance(call.args[0], ast.Attribute)
            ):
                found.append(call.args[0].attr)
        if found:
            roles[node.name] = found

    assert roles["capture_evidence_snapshot"] == ["OPERATOR"], (
        "the capture WRITES a governance artefact; VIEWER draws no line"
    )
    assert roles["list_evidence_snapshots"] == ["VIEWER"]
    assert roles["get_evidence_snapshot"] == ["VIEWER"]
    # The live read is unchanged by this work and must stay VIEWER.
    assert roles["get_evidence"] == ["VIEWER"]


def test_the_three_snapshot_handlers_are_plain_def():
    """All three do blocking DynamoDB - and the capture also builds the whole package - so
    all three must run in the threadpool rather than on the event loop.
    `test_api_route_handlers_are_sync.py` is the module-wide gate; this pins the three added
    here at the point they were added."""
    from api.routes import govern_use_case_portfolio as route_mod

    for fn in (
        route_mod.capture_evidence_snapshot,
        route_mod.list_evidence_snapshots,
        route_mod.get_evidence_snapshot,
    ):
        assert not inspect.iscoroutinefunction(fn), f"{fn.__name__} must be a plain def"


def test_the_router_declares_a_region_scope():
    """`tests/test_region_tier_assertion.py` is the module-wide gate and fails without this;
    pinned here too because these routes read a control-plane table whose region resolution
    is the thing `REGION_SCOPE` describes."""
    from api.routes import govern_use_case_portfolio as route_mod

    assert route_mod.REGION_SCOPE is not None
