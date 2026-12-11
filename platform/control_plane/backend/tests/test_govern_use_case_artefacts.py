"""Gates for the per-use-case governance ARTEFACT store.

WHAT THESE TESTS ARE FOR
------------------------
Every assertion here defends one claim the store makes, and for every one of them a cheap
wrong answer is available and is already implemented SOMEWHERE in this repository or in the
platform this requirement table was ported from:

  * an unreadable store reported as "no threat model recorded" - the exact shape of a DENIED
    tag read counted as an untagged agent, and of `prioritization_service` swallowing
    `ResourceNotFoundException` so an outage and an empty table are indistinguishable,
  * a RECORD read as the ARTEFACT, so an assertion with no locator renders as a passing
    control - the source platform's `passed = True  # Assumed if at this stage` reached by a
    longer road,
  * a digest published under a label stronger than it supports. This repo shipped
    `crypto.getRandomValues()` under "Integrity Hash (SHA-256)" with the claim "this
    document is tamper-evident",
  * a caller naming its own `evidence_strength`, date, or digest - the same bypass a
    client-supplied tier would be,
  * supersession implemented as a REPLACE, which deletes the record it supersedes and makes
    the chain unauditable,
  * the lifecycle/tier merge-by-recency rule copied verbatim into an APPEND-ONLY store,
    where it silently drops records,
  * a staleness threshold invented here, hard-coding a review obligation nobody agreed to.

NO AWS. Every service is constructed with `table_name=''` (the in-memory path, which reports
`source="memory"`) or has `_table` set to a fake object - which is the attribute
`_get_table` actually consults, asserted by reading the service rather than guessed. Nothing
constructs a boto3 client, so `conftest._DynamoDBWriteBlocked` never has anything to fire
on. That guard exists because a test run once wrote 251 rows into a live table by patching
an attribute name that did not exist.
"""

from __future__ import annotations

import time
import hashlib
import inspect
import json
import re
from datetime import datetime, timedelta
from pathlib import Path
from typing import Any, Dict, List, Optional

import pytest
from botocore.exceptions import ClientError
from fastapi import FastAPI
from fastapi.testclient import TestClient
from pydantic import ValidationError

from core import ttl_cache
from core.rbac import Role, require_role
import models.govern_use_case_artefacts as artefact_models
from models.govern_use_case_artefacts import (
    ARTEFACT_KIND_SPECS,
    ARTEFACT_KIND_SPECS_BY_KIND,
    ARTEFACT_KINDS,
    CONTENT_DIGEST_CLAIM,
    EVIDENCE_STRENGTH_ORDER,
    INLINE_CONTENT_MAX_CHARS,
    SERVER_DERIVED_KEYS,
    STRENGTH_OF_REFERENCE,
    ArtefactKind,
    ArtefactRecord,
    ArtefactRecordRequest,
    ArtefactStoreSnapshot,
    ArtefactVerdict,
    EvidenceStrength,
    ReferenceKind,
    content_digest,
    new_artefact_id,
)
from models.govern_use_case_gates import SIGNAL_NONE, all_requirement_specs
import services.govern_use_case_artefact_service as artefact_service_mod
from services.govern_use_case_artefact_service import GovernUseCaseArtefactService

K = ArtefactKind
RK = ReferenceKind
S = EvidenceStrength
V = ArtefactVerdict

SRC = Path(__file__).resolve().parents[1] / "src"
GATES_FILE = SRC / "models" / "govern_use_case_gates.py"
ROUTE_FILE = SRC / "api" / "routes" / "govern_use_case_portfolio.py"
SERVICE_FILE = SRC / "services" / "govern_use_case_artefact_service.py"
MODEL_FILE = SRC / "models" / "govern_use_case_artefacts.py"

AUTHOR = "sec.analyst@example.test"
ACTOR = "operator@example.test"


# ───────────────────────────── fixtures and fakes ─────────────────────────────


@pytest.fixture(autouse=True)
def _clean_cache():
    """`core.ttl_cache` is process-global and keyed by table name.

    `all_artefacts()` caches only a `live` snapshot, so the memory path cannot leak - but
    the fake-table tests DO cache, and pytest-randomly varies order deliberately.
    """
    ttl_cache.clear_all()
    yield
    ttl_cache.clear_all()


def _uc(n: int) -> str:
    """A well-formed anchor: `uc-` plus exactly 10 lowercase hex characters."""
    return f"uc-{n:010x}"


UC = _uc(1)
UC2 = _uc(2)


class _FakeTable:
    """Stands in for a boto3 Table. Records every call so paging and keys are testable."""

    def __init__(self, items=None, query_error=None, put_error=None, pages=None):
        self.items = items or []
        self.query_error = query_error
        self.put_error = put_error
        self.pages = pages
        self.query_calls: List[Dict[str, Any]] = []
        self.put_calls: List[Dict[str, Any]] = []

    def query(self, **kwargs):
        self.query_calls.append(kwargs)
        if self.query_error is not None:
            raise self.query_error
        if self.pages is not None:
            start = kwargs.get("ExclusiveStartKey")
            idx = 0 if start is None else start["page"]
            page = self.pages[idx]
            out: Dict[str, Any] = {"Items": page}
            if idx + 1 < len(self.pages):
                out["LastEvaluatedKey"] = {"page": idx + 1}
            return out
        return {"Items": list(self.items)}

    def put_item(self, **kwargs):
        self.put_calls.append(kwargs)
        if self.put_error is not None:
            raise self.put_error
        self.items.append(kwargs["Item"])
        return {}


def _client_error(code="ProvisionedThroughputExceededException"):
    return ClientError({"Error": {"Code": code, "Message": "x"}}, "Query")


_TABLE_SEQ = iter(range(1, 100_000))


def _svc(table: Optional[_FakeTable] = None) -> GovernUseCaseArtefactService:
    """A service with no boto3 anywhere, and its OWN cache namespace.

    `_table` is set directly because that is the attribute `_get_table` consults - verified
    by reading the service, not guessed. A patch on a plausible-but-absent name (`_ddb`,
    `_dynamo`) is a no-op that reads as a precaution, which is how a test run once reached a
    live table and wrote 251 rows.

    THE TABLE NAME IS UNIQUE PER INSTANCE, AND THAT IS NOT COSMETIC. `_cache_key` is
    `f"govern:ucartefact:{suffix}:{self.table_name}"`, so two services built with the same
    name SHARE a process-global cache entry - correct in production, where
    `aws_clients.process_cached` means there is one instance, and a live hazard in a test
    that builds several.

    FOUND BY THIS FILE FAILING. `test_the_source_is_tri_state_...` constructed a healthy
    service and then a failing one under one name, and the failing one reported
    `source="dynamodb"` off the healthy one's cached snapshot. The test was RIGHT and the
    fixture was wrong - and the same collision had quietly made
    `test_the_three_counts_partition_...` assert its identity against one snapshot four
    times instead of four snapshots, which is this repo's "a fixture that does not cross the
    branch" defect in a form no inspection would have caught. A distinct name per instance
    removes the whole class rather than adding a `clear_all()` each caller must remember.
    """
    svc = GovernUseCaseArtefactService(
        table_name=f"tbl{next(_TABLE_SEQ)}" if table is not None else ""
    )
    assert "self._table" in inspect.getsource(
        GovernUseCaseArtefactService._get_table
    ), "_get_table no longer consults `_table`; this fixture would be patching nothing"
    if table is not None:
        svc._table = table
    return svc


def _request(**kwargs: Any) -> ArtefactRecordRequest:
    kwargs.setdefault("kind", K.THREAT_MODEL)
    kwargs.setdefault("title", "KYC Agent Threat Model v3")
    kwargs.setdefault("reference_kind", RK.DOCUMENT_NAME)
    if kwargs["reference_kind"] is not RK.INLINE_TEXT:
        kwargs.setdefault("reference", "SEC-TM-0142")
    kwargs.setdefault("author", AUTHOR)
    kwargs.setdefault("actor", ACTOR)
    return ArtefactRecordRequest(**kwargs)


def _record(
    uc_id: str = UC,
    kind: ArtefactKind = K.THREAT_MODEL,
    reference_kind: ReferenceKind = RK.DOCUMENT_NAME,
    recorded_at: Optional[datetime] = None,
    artefact_id: Optional[str] = None,
    content: Optional[str] = None,
    title: str = "KYC Agent Threat Model v3",
) -> ArtefactRecord:
    inline = reference_kind is RK.INLINE_TEXT
    body = content if inline else None
    return ArtefactRecord(
        artefact_id=artefact_id or new_artefact_id(),
        use_case_id=uc_id,
        kind=kind,
        title=title,
        reference_kind=reference_kind,
        reference=None if inline else "SEC-TM-0142",
        content=body,
        content_sha256=content_digest(body) if body is not None else None,
        evidence_strength=STRENGTH_OF_REFERENCE[reference_kind],
        author=AUTHOR,
        recorded_by=ACTOR,
        recorded_at=recorded_at or datetime(2026, 11, 24, 12, 0, 0),
    )


def _normalised(path: Path) -> str:
    """File text with whitespace collapsed AND Python string-concatenation seams removed.

    TWO STEPS, AND THE SECOND ONE IS THE ONE THAT WAS MISSING. Collapsing whitespace is not
    enough: these modules wrap long strings with implicit concatenation, so the source reads

        "No threat-model artefact store keyed by use case exists in AVA. "
        "`govern_continuum_service` mentions MAESTRO/STRIDE as framework vocabulary"

    and a whitespace-only collapse leaves a `" "` seam sitting in the middle of the
    sentence. The first run of this test failed on all four kinds for exactly that reason -
    which is worth recording, because the failure LOOKED like four stale quotes and was one
    broken normaliser. Joining the seams reconstructs the runtime string, which is what the
    quote should be compared against.

    Also independent of the file's newline, which CLAUDE.md names as a standing trap - some
    source and test files here are CRLF, so a `\\n` anchor finds zero hits.
    """
    collapsed = re.sub(r"\s+", " ", path.read_text(encoding="utf8", errors="replace"))
    # `" "` and `""` are the two shapes a seam takes once whitespace is collapsed.
    return collapsed.replace('" "', "").replace('""', "")


# ═════════════════ 1. the four kinds ARE the four requirements ═════════════════


def test_there_are_exactly_four_kinds_and_each_names_one_requirement():
    """FOUR, and the four requirement ids are exactly the ones with no store.

    The cardinality is pinned both ways. A fifth kind that answers no requirement turns this
    store into a free-text document store, which is a different product and makes the
    counts meaningless: "4 of 4 recorded" becomes "4 of 9" for a use case that owes four.
    """
    assert len(ARTEFACT_KINDS) == 4
    assert [k.value for k in ARTEFACT_KINDS] == [
        "threat-model",
        "architecture",
        "dependency-map",
        "drift-baseline",
    ]
    assert len(ARTEFACT_KIND_SPECS) == 4
    assert sorted(s.gate_requirement_id for s in ARTEFACT_KIND_SPECS) == [
        "REQ-10",
        "REQ-11",
        "REQ-12",
        "REQ-27",
    ]
    # ACCOUNTING IDENTITY over the spec map: every kind specced exactly once, nothing
    # specced that is not a kind. A derived map that silently lost an entry would make every
    # per-kind assertion below vacuous for that kind.
    assert set(ARTEFACT_KIND_SPECS_BY_KIND) == set(ARTEFACT_KINDS)
    assert len(ARTEFACT_KIND_SPECS_BY_KIND) == len(ARTEFACT_KIND_SPECS)


def test_each_kind_quotes_the_live_requirement_it_closes():
    """THE INDEPENDENT POPULATION IS THE GATES MODULE ITSELF.

    A spec claiming to close REQ-10 proves nothing if REQ-10 does not exist, is named
    something else, or was closed by a different signal. So the requirement id, its `name=`,
    and the quoted source defect are all read back out of
    `models/govern_use_case_gates.py` and compared - never transcribed from a report about
    it, which is how "17 of 11,526" got into this repo's own CLAUDE.md with no source
    anywhere.

    THIS TEST DID FIRE ON THE DAY THE GATE WAS WIRED, EXACTLY AS ITS PREVIOUS VERSION SAID
    IT WOULD. That version compared each spec against the requirement's
    `unmeasurable_reason`, and all four requirements were wired to this very store on
    2026-11-25 - so the gate table stopped recording a blocker for any of them and there was
    nothing left to quote. The field is `gate_source_defect_quote` now and quotes
    `source_defect`, which states what the PORTED PLATFORM did and therefore stays true
    permanently. Re-pointed in four strings, as that failure message instructed.

    AND THE PROPERTY IS STRONGER NOW, NOT WEAKER, which matters because the easy move here
    was to delete the assertion that had served its purpose. `source_defect` is quoted AND
    the requirement is asserted to be WIRED, so this test fires in BOTH directions: if the
    defect text is reworded, and if any of these four requirements ever loses its signal and
    reverts to unmeasurable. The second arm is the regression that would otherwise be
    invisible - a store that exists while the gate quietly stops reading it.

    ONE TRAP WORTH NAMING, because `_normalised` does not strip comments. A `# WIRED`
    comment that quoted the old blocker verbatim would have kept the previous version of
    this test GREEN while the field was stale - the "assertion satisfied by the comment that
    describes the line" shape CLAUDE.md records. The wiring comments were deliberately
    written to paraphrase rather than quote.
    """
    gates = _normalised(GATES_FILE)
    by_id = {s.id: s for s in all_requirement_specs()}
    for spec in ARTEFACT_KIND_SPECS:
        assert f'id="{spec.gate_requirement_id}"' in gates, (
            f"{spec.gate_requirement_id} is not declared in govern_use_case_gates.py, so "
            f"the {spec.kind.value} spec names a requirement that does not exist"
        )
        assert f'name="{spec.gate_requirement_name}"' in gates, (
            f"{spec.gate_requirement_id}'s name in the gate table is not "
            f"{spec.gate_requirement_name!r}; the spec has gone stale"
        )
        quote = re.sub(r"\s+", " ", spec.gate_source_defect_quote).strip()
        assert quote in gates, (
            f"{spec.kind.value}'s gate_source_defect_quote is not present verbatim in "
            f"govern_use_case_gates.py. Either {spec.gate_requirement_id}'s `source_defect` "
            f"was reworded, or the quote has gone stale. Re-point it in one string - a "
            f"quote beside a requirement it no longer matches is stale prose with a gate's "
            f"authority.\nquote: {quote[:160]}..."
        )
        # THE SECOND DIRECTION: this store exists to CLOSE these four, so a requirement that
        # reverts to unmeasurable while its spec still sits here is the regression.
        req = by_id.get(spec.gate_requirement_id)
        assert req is not None, (
            f"{spec.gate_requirement_id} is not in `all_requirement_specs()` even though its "
            f"id appears in the file - the spec names a requirement the table does not serve"
        )
        assert req.signal != SIGNAL_NONE, (
            f"{spec.gate_requirement_id} has reverted to SIGNAL_NONE, so the "
            f"{spec.kind.value} store is no longer read by the gate it was built to close. "
            f"A store nothing reads is not a control."
        )


def test_the_quote_check_can_actually_fail():
    """Non-vacuity on the cross-check above, which is otherwise a scan that found nothing.

    A `in gates` assertion over a 40 KB file is satisfied by a surprising amount of text, so
    the detector is run against a phrase that is NOT in the gate table. Without this, the
    test above passing means only "no mismatch was found", which is also what a broken read
    reports - this repo has shipped exactly that (a jargon scan whose pattern had stopped
    matching anything and was therefore free to delete).
    """
    gates = _normalised(GATES_FILE)
    assert "AVA holds a signed threat model for every use case" not in gates
    assert 'id="REQ-99"' not in gates
    # And the read reached a real file rather than an empty one.
    assert len(gates) > 10_000, "the gates module read as suspiciously small"


def test_every_kind_states_what_a_record_does_not_prove():
    """The disclaimer is REQUIRED on every kind, and it is not a stub.

    `what_a_record_does_not_prove` is the only thing keeping a recorded verdict from reading
    as a verified control, and it is published to the UI so the sentence lands on the same
    screen as the tick. An empty or boilerplate one is the failure, so each is asserted to be
    substantial AND to be distinct from every other kind's - a copy-pasted disclaimer stops
    describing the kind it sits on.
    """
    disclaimers = []
    for spec in ARTEFACT_KIND_SPECS:
        assert len(spec.what_a_record_does_not_prove) > 120, (
            f"{spec.kind.value}'s disclaimer is {len(spec.what_a_record_does_not_prove)} "
            "characters - too short to say anything specific"
        )
        assert len(spec.what_a_record_proves) > 60
        disclaimers.append(spec.what_a_record_does_not_prove)
    assert len(set(disclaimers)) == 4, "two kinds share a disclaimer, so one is generic"


def test_the_dependency_map_disclaimer_names_the_213_second_read_it_refuses():
    """REQ-12's recorded blocker is a SCOPE mismatch plus a cost, and both must survive.

    `/govern/model-dependencies` is MODEL-scoped and ~213 seconds cold. Both halves are the
    reason the requirement is unmeasurable, and both are reasons this store must not quietly
    start joining to it: the scope would answer a question nobody asked, and the cost would
    land on an arrival path. Pinned as prose because the restraint has no code to assert.
    """
    spec = ARTEFACT_KIND_SPECS_BY_KIND[K.DEPENDENCY_MAP]
    assert "213" in spec.what_a_record_does_not_prove
    assert "MODEL-scoped" in spec.what_a_record_does_not_prove
    # And nothing in the service or the route builder reaches that surface.
    for path in (SERVICE_FILE, ROUTE_FILE):
        src = path.read_text(encoding="utf8", errors="replace")
        assert "govern_model_dependencies" not in src, (
            f"{path.name} imports the model-dependencies service. That read is ~213s cold "
            "and its scope is the recorded reason REQ-12 is unmeasurable; wiring it here "
            "puts a four-minute fan-out on a use-case detail page."
        )


def test_the_drift_baseline_disclaimer_refuses_the_source_platforms_defect():
    """The ported check was `bool(uc.get('deployed'))` - a DATE read as a captured baseline.

    So the record is dated independently of any deployment, and the spec says so. A store
    that inferred a baseline from a deployment date would pass every deployed use case and
    fail every undeployed one, which is the defect verbatim.
    """
    spec = ARTEFACT_KIND_SPECS_BY_KIND[K.DRIFT_BASELINE]
    assert "DATED SEPARATELY FROM ANY DEPLOYMENT" in spec.what_a_record_proves
    assert "deployment DATE" in spec.what_a_record_proves
    assert "not the control" in spec.what_a_record_does_not_prove
    # Nothing in the store reads a deployment at all - the structural half of the claim.
    service_src = SERVICE_FILE.read_text(encoding="utf8", errors="replace")
    assert "deployment_service" not in service_src
    assert "DEPLOYMENT" not in service_src


# ═════════════════ 2. the evidence ladder is DERIVED, never chosen ═════════════════


def test_the_strength_map_is_total_over_the_reference_kinds():
    """ACCOUNTING IDENTITY. A new reference kind must not get a default strength.

    A `dict.get(kind, ASSERTED)` would silently rank a new pointer, and a
    `dict.get(kind, HELD)` would silently promote one. Both are decisions; neither is a
    default. The map is total, so a new kind is a KeyError at the write - loud, in a test,
    before it reaches a response.
    """
    assert set(STRENGTH_OF_REFERENCE) == set(ReferenceKind)
    assert len(STRENGTH_OF_REFERENCE) == 4
    assert set(STRENGTH_OF_REFERENCE.values()) == set(EvidenceStrength)
    # The specific assignment, as values, because the ladder is the claim this store makes.
    assert STRENGTH_OF_REFERENCE[RK.DOCUMENT_NAME] is S.ASSERTED
    assert STRENGTH_OF_REFERENCE[RK.URL] is S.REFERENCED
    assert STRENGTH_OF_REFERENCE[RK.S3_URI] is S.REFERENCED
    assert STRENGTH_OF_REFERENCE[RK.INLINE_TEXT] is S.HELD
    assert EVIDENCE_STRENGTH_ORDER == (S.ASSERTED, S.REFERENCED, S.HELD)


@pytest.mark.parametrize(
    "reference_kind,expected",
    [
        (RK.DOCUMENT_NAME, S.ASSERTED),
        (RK.URL, S.REFERENCED),
        (RK.S3_URI, S.REFERENCED),
        (RK.INLINE_TEXT, S.HELD),
    ],
)
def test_the_write_derives_the_strength_from_the_reference_kind(reference_kind, expected):
    """A URL is never HELD, and a pasted document is never merely ASSERTED."""
    svc = _svc(_FakeTable())
    kwargs: Dict[str, Any] = {"reference_kind": reference_kind}
    if reference_kind is RK.INLINE_TEXT:
        kwargs["content"] = "trust boundaries: ..."
    elif reference_kind is RK.S3_URI:
        kwargs["reference"] = "s3://example-governance/tm.pdf"
    elif reference_kind is RK.URL:
        kwargs["reference"] = "https://wiki.example.test/tm"
    resp = svc.record_artefact(UC, _request(**kwargs))
    signal = next(s for s in resp.signals if s.kind is K.THREAT_MODEL)
    assert signal.evidence_strength is expected
    assert signal.current is not None
    assert signal.current.evidence_strength is expected


@pytest.mark.parametrize("key", sorted(SERVER_DERIVED_KEYS))
def test_a_caller_cannot_name_any_server_derived_field(key):
    """SIX FIELDS AND A SEVENTH GUARD, each refused BY NAME with a reason.

    Parametrized so a key dropped from `SERVER_DERIVED_KEYS` fails as its own named test
    rather than shrinking a loop nobody counts - the recorded failure mode where deleting an
    entry from a hand-kept list passes.

    Each of these would let a caller manufacture the part of the record carrying its weight:
    the date is the audit trail, the strength is what the store claims the record is worth,
    the digest is an integrity claim over bytes, and the id plus `supersedes` are the chain's
    identity, so a chosen id could displace a stored record.
    """
    with pytest.raises(ValidationError) as exc:
        ArtefactRecordRequest(
            kind=K.THREAT_MODEL,
            title="t",
            reference_kind=RK.DOCUMENT_NAME,
            reference="r",
            author=AUTHOR,
            **{key: "anything"},
        )
    message = str(exc.value)
    assert key in message
    assert "derived by the server" in message


def test_the_server_derived_key_set_is_pinned():
    """CARDINALITY PIN. The refusal list may only grow, and it may not quietly shrink.

    A key removed here buys a blanket exemption from the parametrized test above - the
    "deleting an entry from a hand-kept list passes" defect in the direction that matters.
    Pinned as an exact set AND a length, so a one-line removal shows up in a diff against an
    assertion rather than as a smaller green loop.
    """
    assert set(SERVER_DERIVED_KEYS) == {
        "artefact_id",
        "content_sha256",
        "evidence_strength",
        "recorded_at",
        "recorded_by",
        "supersedes",
        "verdict",
    }
    assert len(SERVER_DERIVED_KEYS) == 7


def test_a_record_cannot_declare_a_strength_its_reference_kind_does_not_support():
    """The record's own validator closes the back door the request model closes at the front.

    The request forbids the field; this refuses a constructed record whose strength and
    reference kind disagree. Both, because the record is also rehydrated FROM STORAGE, where
    there is no request to have validated - so a row hand-edited in DynamoDB to claim HELD
    over a URL is refused on read and counted as unparseable rather than published.
    """
    with pytest.raises(ValidationError) as exc:
        ArtefactRecord(
            artefact_id=new_artefact_id(),
            use_case_id=UC,
            kind=K.THREAT_MODEL,
            title="t",
            reference_kind=RK.URL,
            reference="https://wiki.example.test/tm",
            evidence_strength=S.HELD,  # the lie
            author=AUTHOR,
            recorded_by=ACTOR,
            recorded_at=datetime(2026, 11, 24),
        )
    assert "does not follow from" in str(exc.value)
    assert "may not be chosen" in str(exc.value)


# ═════════════════ 3. the digest claims exactly what it can ═════════════════


def test_the_digest_is_a_real_sha256_over_the_stored_text_and_is_recomputable():
    """THE SCAR THIS DEFENDS: `crypto.getRandomValues()` under "Integrity Hash (SHA-256)".

    That value had the right shape and no relationship to the content it labelled. The only
    property that makes a digest worth publishing is that a READER can recompute it from the
    same response, so that is what is asserted - independently, with hashlib, rather than by
    calling the helper under test.
    """
    text = "p95_latency_ms=9400\neval_score=0.964\nwindow=2026-11-01..2026-11-21"
    svc = _svc(_FakeTable())
    resp = svc.record_artefact(
        UC,
        _request(
            kind=K.DRIFT_BASELINE,
            title="KYC baseline",
            reference_kind=RK.INLINE_TEXT,
            content=text,
            reference=None,
        ),
    )
    signal = next(s for s in resp.signals if s.kind is K.DRIFT_BASELINE)
    assert signal.current is not None
    # Recomputed from the PUBLISHED content, with the stdlib, not with `content_digest`.
    assert signal.current.content == text
    assert signal.current.content_sha256 == hashlib.sha256(text.encode("utf-8")).hexdigest()
    assert len(signal.current.content_sha256) == 64
    assert re.fullmatch(r"[0-9a-f]{64}", signal.current.content_sha256)


def test_a_record_whose_digest_does_not_match_its_content_is_refused():
    """A mismatched pair is the `getRandomValues` defect with extra steps."""
    with pytest.raises(ValidationError) as exc:
        ArtefactRecord(
            artefact_id=new_artefact_id(),
            use_case_id=UC,
            kind=K.DRIFT_BASELINE,
            title="t",
            reference_kind=RK.INLINE_TEXT,
            content="real content",
            content_sha256="0" * 64,
            evidence_strength=S.HELD,
            author=AUTHOR,
            recorded_by=ACTOR,
            recorded_at=datetime(2026, 11, 24),
        )
    assert "does not match SHA-256" in str(exc.value)
    assert "Integrity Hash (SHA-256)" in str(exc.value)


def test_a_pointer_record_carries_no_digest_at_all():
    """A digest beside a URL invites the reader to believe the document was hashed.

    Nothing was fetched, so there is nothing in this store to hash - a digest over the
    pointer, published next to a claim about the document, is worse than no digest.
    """
    svc = _svc(_FakeTable())
    resp = svc.record_artefact(
        UC, _request(reference_kind=RK.URL, reference="https://wiki.example.test/tm")
    )
    signal = next(s for s in resp.signals if s.kind is K.THREAT_MODEL)
    assert signal.current is not None
    assert signal.current.content is None
    assert signal.current.content_sha256 is None

    # And a constructed record carrying one is refused.
    with pytest.raises(ValidationError) as exc:
        ArtefactRecord(
            artefact_id=new_artefact_id(),
            use_case_id=UC,
            kind=K.THREAT_MODEL,
            title="t",
            reference_kind=RK.URL,
            reference="https://wiki.example.test/tm",
            content_sha256="a" * 64,
            evidence_strength=S.REFERENCED,
            author=AUTHOR,
            recorded_by=ACTOR,
            recorded_at=datetime(2026, 11, 24),
        )
    assert "must both be null" in str(exc.value)


def test_the_digest_claim_says_what_it_is_not_and_says_it_first():
    """ASSERTED ON ORDER, which is the device CLAUDE.md prescribes for a claim in prose.

    `not in` cannot be used: a good correction QUOTES what it supersedes, and this module's
    header correctly quotes "this document is tamper-evident" as the false claim the repo
    shipped. So the restriction must appear BEFORE any positive-sounding phrase, and a bare
    restatement with no negation above it fails.
    """
    assert "NOT tamper-evidence" in CONTENT_DIGEST_CLAIM
    assert "recomputable by any reader" in CONTENT_DIGEST_CLAIM
    assert "same unsigned record" in CONTENT_DIGEST_CLAIM
    # The claim never calls itself an integrity hash, which is the label the random value wore.
    assert "Integrity Hash" not in CONTENT_DIGEST_CLAIM

    src = MODEL_FILE.read_text(encoding="utf8", errors="replace")
    stale = "tamper-evident"

    # EVERY OCCURRENCE IS CHECKED, NOT THE FIRST ONE, AND THAT MATTERS - the first draft of
    # this assertion pinned the count at one and went red, because the phrase legitimately
    # appears TWICE: once in the header's account of the defect and once in the comment on
    # `CONTENT_DIGEST_CLAIM` explaining why the two surfaces must not drift. Both are framed.
    # "A marker precedes the FIRST occurrence" would have said nothing about the second.
    #
    # THE MARKER IS THE FRAMING, NOT THE EVENTUAL CORRECTION. A second draft looked for
    # "NOT tamper-evidence" / "authenticated nothing" and also went red, correctly: both sit
    # AFTER the quote, because a paragraph quotes a false claim and then refutes it.
    # CLAUDE.md's rule for a claim living in a comment is an ORDER assertion on the
    # SUPERSESSION MARKER - here, the phrase that frames the sentence as history before the
    # reader reaches it.
    #
    # A LOCAL WINDOW rather than a whole-file order, because that is the property that
    # actually matters: a framing sentence 8,000 characters earlier does not stop a bare
    # restatement reading as this module's own claim.
    FRAMING = ("HAS A SCAR", "was published under the label", "this repo published")
    WINDOW = 400
    occurrences = [m.start() for m in re.finditer(re.escape(stale), src)]
    assert len(occurrences) == 2, (
        f"{stale!r} appears {len(occurrences)} times in the model module (expected 2: the "
        "header's account of the defect, and the note on CONTENT_DIGEST_CLAIM). A third "
        "occurrence has to be argued for - an unframed one is the shape that reached six "
        "rendered strings last time."
    )
    for at in occurrences:
        before = src[max(0, at - WINDOW):at]
        assert any(marker in before for marker in FRAMING), (
            f"the occurrence of {stale!r} at offset {at} has no framing in the "
            f"{WINDOW} characters before it, so a reader meets it as a claim rather than as "
            f"the defect it was.\n...{before[-200:]!r}"
        )
    # And the refutation exists after the first one, so the paragraph does not merely report.
    assert src.index("authenticated nothing") > occurrences[0]


def test_the_service_publishes_the_digest_claim_verbatim_and_not_a_paraphrase():
    """ONE definition of the claim, so the two ends cannot drift.

    The taxonomy route is what a UI renders beside a digest. If it carried its own wording,
    a correction to `CONTENT_DIGEST_CLAIM` would leave the screen saying the old thing - the
    exact propagation shape recorded in CLAUDE.md, where a false sentence reached six
    rendered strings because each site had its own copy.
    """
    taxonomy = _svc().get_taxonomy()
    assert taxonomy.content_digest_claim == CONTENT_DIGEST_CLAIM


# ═════════════════ 4. a record is not the artefact ═════════════════


def test_every_signal_carries_a_claim_and_a_disclaimer_in_every_state():
    """`does_not_claim` IS REQUIRED, not optional, and it is never empty.

    A verdict without it is the one that gets rendered as a passing control. Asserted across
    all four verdict-producing states, because the arm most likely to be written without a
    disclaimer is the one nobody looks at - `unknown` on an unreadable store.
    """
    states = [
        ("absent", _svc(_FakeTable())),
        ("memory", _svc()),
    ]
    unreadable = _svc(_FakeTable(query_error=_client_error()))
    states.append(("unavailable", unreadable))

    for label, svc in states:
        for signal in svc.artefact_signals(UC):
            assert signal.claim.strip(), f"{label}/{signal.kind.value} has an empty claim"
            assert signal.does_not_claim.strip(), (
                f"{label}/{signal.kind.value} has an empty does_not_claim - a verdict "
                "without a disclaimer is what gets rendered as a passing control"
            )
            assert signal.observed.strip()

    # ...and on a recorded verdict, and on a malformed anchor.
    svc = _svc(_FakeTable())
    svc.record_artefact(UC, _request())
    recorded = next(s for s in svc.artefact_signals(UC) if s.kind is K.THREAT_MODEL)
    assert recorded.verdict is V.RECORDED
    assert recorded.does_not_claim.strip()
    for signal in _svc(_FakeTable()).artefact_signals("readiness"):
        assert signal.does_not_claim.strip()


def test_a_recorded_signals_disclaimer_is_the_kinds_own_and_names_what_is_unchecked():
    """The disclaimer on a recorded verdict comes from the kind spec, not from a template.

    A generic "this may not be accurate" tells the reader nothing. The threat-model one has
    to say that `method` and `reviewed_by` are declared and unchecked, because those two
    fields are the ones a reader would otherwise take as evidence of a methodology and a
    review.
    """
    svc = _svc(_FakeTable())
    svc.record_artefact(UC, _request(method="STRIDE", reviewed_by="ciso@example.test"))
    signal = next(s for s in svc.artefact_signals(UC) if s.kind is K.THREAT_MODEL)
    spec = ARTEFACT_KIND_SPECS_BY_KIND[K.THREAT_MODEL]
    assert signal.does_not_claim == spec.what_a_record_does_not_prove
    assert signal.claim == spec.what_a_record_proves
    assert "DECLARED" in signal.does_not_claim
    assert "reviewed_by" in signal.does_not_claim
    # The record kept both, and kept them as declared rather than promoted to a strength.
    assert signal.current is not None
    assert signal.current.method == "STRIDE"
    assert signal.current.reviewed_by == "ciso@example.test"
    assert signal.evidence_strength is S.ASSERTED, (
        "a declared reviewer and method must not raise the evidence strength - a review "
        "nobody checked is not the artefact being held"
    )


def test_the_author_and_the_recording_actor_are_stored_separately():
    """Whoever wrote a threat model is routinely not whoever types it in.

    Collapsing them fabricates authorship, which is why `UseCaseTierRecord` keeps `approver`
    apart from `recorded_by` too. The actor is also the only one of the two the server
    overrides, so a record with an unattributable submitter still names its author.
    """
    svc = _svc(_FakeTable())
    resp = svc.record_artefact(
        UC, _request(author="sec.analyst@example.test", actor="operator@example.test")
    )
    record = next(s for s in resp.signals if s.kind is K.THREAT_MODEL).current
    assert record is not None
    assert record.author == "sec.analyst@example.test"
    assert record.recorded_by == "operator@example.test"
    assert record.author != record.recorded_by

    # No actor at all: the record is still made, attributed to the placeholder, and the
    # author survives. Refusing would lose the artefact over a missing header.
    svc2 = _svc(_FakeTable())
    resp2 = svc2.record_artefact(UC, _request(actor=None))
    record2 = next(s for s in resp2.signals if s.kind is K.THREAT_MODEL).current
    assert record2 is not None
    assert record2.recorded_by == "unknown"
    assert record2.author == AUTHOR


def test_a_blank_title_or_author_is_refused_at_both_boundaries():
    """Whitespace passes `min_length=1` and is not a name."""
    for field in ("title", "author"):
        with pytest.raises(ValidationError) as exc:
            _request(**{field: "   "})
        assert "must not be blank" in str(exc.value)
    with pytest.raises(ValidationError):
        ArtefactRecord(
            artefact_id=new_artefact_id(),
            use_case_id=UC,
            kind=K.THREAT_MODEL,
            title="  ",
            reference_kind=RK.DOCUMENT_NAME,
            reference="r",
            evidence_strength=S.ASSERTED,
            author=AUTHOR,
            recorded_by=ACTOR,
            recorded_at=datetime(2026, 11, 24),
        )


def test_a_blank_optional_is_stored_as_null_not_as_an_empty_string():
    """A stored `''` reads as a recorded value to every consumer.

    `reviewed_by=''` renders as "reviewed by" with nothing after it, which looks like a
    rendering bug over a data defect - and in a governance record it reads as a review
    having been recorded by somebody unnamed.
    """
    req = _request(reviewed_by="   ", method="", notes="  ")
    assert req.reviewed_by is None
    assert req.method is None
    assert req.notes is None


# ═════════════════ 5. the reference/content contract ═════════════════


def test_inline_text_requires_content_and_refuses_a_reference():
    """A locator beside inline content leaves two candidates and no rule for which wins."""
    with pytest.raises(ValidationError) as exc:
        ArtefactRecordRequest(
            kind=K.THREAT_MODEL,
            title="t",
            reference_kind=RK.INLINE_TEXT,
            author=AUTHOR,
        )
    assert "`content` is required" in str(exc.value)

    with pytest.raises(ValidationError) as exc:
        ArtefactRecordRequest(
            kind=K.THREAT_MODEL,
            title="t",
            reference_kind=RK.INLINE_TEXT,
            content="text",
            reference="also a pointer",
            author=AUTHOR,
        )
    assert "`reference` must be omitted" in str(exc.value)


@pytest.mark.parametrize("reference_kind", [RK.URL, RK.S3_URI, RK.DOCUMENT_NAME])
def test_a_pointer_kind_requires_a_reference_and_refuses_content(reference_kind):
    """Content stored under a pointer kind would be hashed and published beside a claim
    about a different document."""
    with pytest.raises(ValidationError) as exc:
        ArtefactRecordRequest(
            kind=K.THREAT_MODEL,
            title="t",
            reference_kind=reference_kind,
            author=AUTHOR,
        )
    assert "`reference` is required" in str(exc.value)

    with pytest.raises(ValidationError) as exc:
        ArtefactRecordRequest(
            kind=K.THREAT_MODEL,
            title="t",
            reference_kind=reference_kind,
            reference="r",
            content="smuggled",
            author=AUTHOR,
        )
    assert "`content` must be omitted" in str(exc.value)


def test_the_reference_kind_is_never_inferred_from_the_shape_of_the_reference():
    """A document NAME beginning `s3://` must not be promoted a rung by its spelling.

    Inferring the kind was the first design and it is wrong in the dangerous direction: it
    would read a typed label as a resolvable locator. The caller states what they are
    giving, so this records ASSERTED - the weaker, correct answer.
    """
    svc = _svc(_FakeTable())
    resp = svc.record_artefact(
        UC,
        _request(reference_kind=RK.DOCUMENT_NAME, reference="s3://not-really/a-bucket"),
    )
    signal = next(s for s in resp.signals if s.kind is K.THREAT_MODEL)
    assert signal.evidence_strength is S.ASSERTED
    assert signal.current is not None
    assert signal.current.reference_kind is RK.DOCUMENT_NAME


def test_oversized_inline_content_is_refused_at_the_boundary_not_by_the_table():
    """A 422 NAMING THE LIMIT, never a failed `put_item` reported as "not persisted".

    Without the bound the failure is silent and misattributed: an item over DynamoDB's
    400 KB limit raises `ValidationException`, the write path catches it as a failed durable
    write, and the operator is told the TABLE refused their artefact - sending them to look
    at infrastructure for a document that is simply too large. Two different fixes, one
    message.
    """
    with pytest.raises(ValidationError) as exc:
        ArtefactRecordRequest(
            kind=K.DRIFT_BASELINE,
            title="t",
            reference_kind=RK.INLINE_TEXT,
            content="x" * (INLINE_CONTENT_MAX_CHARS + 1),
            author=AUTHOR,
        )
    assert "at most" in str(exc.value)
    # And the bound is real rather than nominal: one under the limit is accepted.
    ok = ArtefactRecordRequest(
        kind=K.DRIFT_BASELINE,
        title="t",
        reference_kind=RK.INLINE_TEXT,
        content="x" * INLINE_CONTENT_MAX_CHARS,
        author=AUTHOR,
    )
    assert ok.content is not None and len(ok.content) == INLINE_CONTENT_MAX_CHARS


# ═════════════════ 6. the three verdicts, in every state ═════════════════


def test_an_unrecorded_kind_is_absent_and_the_read_is_live():
    """A MEASURED absence. The store answered; there is simply no record."""
    table = _FakeTable()
    svc = _svc(table)
    resp = svc.get_artefacts(UC)

    assert resp.recorded == 0
    assert resp.absent == 4
    assert resp.unknown == 0
    assert resp.live is True
    assert resp.source == "dynamodb"
    for signal in resp.signals:
        assert signal.verdict is V.ABSENT
        assert signal.current is None
        assert signal.evidence_strength is None
        assert signal.age_days is None
        assert signal.live is True
        assert "was read and holds no" in signal.observed
        assert "MEASURED absence" in signal.claim
    assert table.query_calls, "no read was attempted"


def test_an_unreadable_store_is_unknown_and_never_absent():
    """THE FAILURE THIS WHOLE STORE IS SHAPED AGAINST.

    `absent` is a control finding somebody has to close; `unknown` is an outage. Reporting
    the second as the first manufactures a governance failure out of a DynamoDB error, and
    the two are indistinguishable by inspection once published. Same shape as a DENIED tag
    read counted as an untagged agent, which this repo has already paid for.
    """
    svc = _svc(_FakeTable(query_error=_client_error()))
    resp = svc.get_artefacts(UC)

    assert resp.unknown == 4
    assert resp.absent == 0
    assert resp.recorded == 0
    assert resp.live is False
    assert resp.source == "unavailable"
    for signal in resp.signals:
        assert signal.verdict is V.UNKNOWN
        assert signal.live is False
        assert signal.source == "unavailable"
        assert "UNKNOWN" in signal.observed
        assert "UNMEASURABLE" in signal.does_not_claim
        assert "never as unmet" in signal.does_not_claim


def test_the_unknown_verdict_names_the_requirement_it_must_not_fail():
    """The disclaimer on an unreadable read names the requirement BY ID.

    A gate author reading this response has to know which requirement is being told to
    report UNMEASURABLE. Naming it means the instruction cannot be mis-applied to a
    neighbouring row.
    """
    svc = _svc(_FakeTable(query_error=_client_error()))
    for signal in svc.artefact_signals(UC):
        spec = ARTEFACT_KIND_SPECS_BY_KIND[signal.kind]
        assert spec.gate_requirement_id in signal.does_not_claim


def test_the_unknown_observed_line_is_grammatical_for_every_kind():
    """"nobody has recorded a architecture document" reached a user-visible field.

    Found by driving the surface, not by inspection. `_a` is a crude vowel check and it is
    correct for all four labels, which are the only strings it is applied to - so all four
    are asserted rather than the helper being trusted.
    """
    svc = _svc(_FakeTable(query_error=_client_error()))
    by_kind = {s.kind: s for s in svc.artefact_signals(UC)}
    assert "an architecture document" in by_kind[K.ARCHITECTURE].observed
    assert "a threat model" in by_kind[K.THREAT_MODEL].observed
    assert "a dependency map" in by_kind[K.DEPENDENCY_MAP].observed
    assert "a drift baseline" in by_kind[K.DRIFT_BASELINE].observed
    # And nothing anywhere renders the broken pair.
    for signal in by_kind.values():
        assert "a architecture" not in signal.observed
        assert "a architecture" not in signal.does_not_claim


def test_a_malformed_anchor_is_answered_without_a_lookup():
    """Not a statement about whether the use case exists, and not a statement about records."""
    table = _FakeTable()
    svc = _svc(table)
    resp = svc.get_artefacts("readiness")

    assert resp.source == "invalid-id"
    assert resp.live is False
    assert resp.unknown == 4
    assert resp.absent == 0
    assert "anchor" in (resp.note or "")
    for signal in resp.signals:
        assert signal.verdict is V.UNKNOWN
        assert signal.source == "invalid-id"
        assert "no artefact lookup was attempted" in signal.observed
    assert table.query_calls == [], "a malformed anchor triggered a table read"

    with pytest.raises(ValueError) as exc:
        svc.record_artefact("not-an-anchor", _request())
    assert "anchor" in str(exc.value)
    assert table.put_calls == []


def test_the_three_counts_partition_the_four_kinds_in_every_state():
    """ACCOUNTING IDENTITY: `recorded + absent + unknown == kind_count == 4`.

    Derived from the `signals` list itself rather than tallied independently, which is the
    only reason this means anything: a kind dropped from the list and from a count together
    would otherwise still sum.
    """
    svc = _svc(_FakeTable())
    svc.record_artefact(UC, _request(kind=K.THREAT_MODEL))
    svc.record_artefact(
        UC,
        _request(
            kind=K.DRIFT_BASELINE,
            reference_kind=RK.INLINE_TEXT,
            content="baseline",
            reference=None,
        ),
    )
    for resp in (
        svc.get_artefacts(UC),
        _svc(_FakeTable()).get_artefacts(UC2),
        _svc(_FakeTable(query_error=_client_error())).get_artefacts(UC),
        _svc(_FakeTable()).get_artefacts("nonsense"),
        _svc().get_artefacts(UC),
    ):
        assert resp.kind_count == 4
        assert len(resp.signals) == 4
        assert resp.recorded + resp.absent + resp.unknown == resp.kind_count
        assert [s.kind for s in resp.signals] == list(ARTEFACT_KINDS)

    settled = svc.get_artefacts(UC)
    assert (settled.recorded, settled.absent, settled.unknown) == (2, 2, 0)


def test_the_signal_list_is_never_filtered_to_the_recorded_kinds():
    """An empty list reads as "nothing is required of this use case".

    And a filtered one makes "three of four recorded" indistinguishable from "three of
    three", which is the shape that turns a gap into a clean sheet.
    """
    svc = _svc(_FakeTable())
    svc.record_artefact(UC, _request())
    assert len(svc.get_artefacts(UC).signals) == 4
    assert len(svc.artefact_signals(UC)) == 4
    assert len(_svc(_FakeTable()).artefact_signals(UC2)) == 4
    assert len(_svc(_FakeTable(query_error=_client_error())).artefact_signals(UC)) == 4
    assert len(_svc(_FakeTable()).artefact_signals("bad")) == 4


def test_the_narrow_and_wide_signal_entry_points_agree():
    """`artefact_signal` and `artefact_signals` must not give different verdicts.

    Two readers of one store that can disagree is how one component disables a control while
    its neighbour offers it, with no way to tell which is right.
    """
    svc = _svc(_FakeTable())
    svc.record_artefact(UC, _request())
    wide = {s.kind: s for s in svc.artefact_signals(UC)}
    for kind in ARTEFACT_KINDS:
        narrow = svc.artefact_signal(UC, kind)
        assert narrow.verdict is wide[kind].verdict
        assert narrow.observed == wide[kind].observed
        assert narrow.evidence_strength is wide[kind].evidence_strength


# ═════════════════ 7. supersession is APPEND-ONLY ═════════════════


def test_re_recording_supersedes_and_keeps_the_previous_record_whole():
    """NOTHING IS EDITED AND NOTHING IS DELETED.

    A supersession implemented as a replace destroys the record it supersedes, and the chain
    is then unauditable: nobody can show what was signed and when. So the old record stays,
    with its own author, date and digest, and the verdict reads the CURRENT one alone.
    """
    table = _FakeTable()
    svc = _svc(table)
    first = svc.record_artefact(UC, _request(title="Threat Model v3"))
    first_id = next(s for s in first.signals if s.kind is K.THREAT_MODEL).current.artefact_id

    # THE TWO RECORDINGS MUST LAND IN DIFFERENT `utcnow()` TICKS, and without this the test
    # was FLAKY AT ROUGHLY 1 IN 12 (measured over 12 runs: 11 passed, 1 failed).
    #
    # The service is NOT at fault and was deliberately not changed. `_group` sorts a chain
    # by `(recorded_at, artefact_id)` descending, and its docstring argues correctly that
    # the id tiebreak makes a same-tick pair DETERMINISTIC for a given store - the ids are
    # fixed once written, so two reads of the same rows always agree and no gate verdict
    # flaps. That reasoning holds in production.
    #
    # It does not hold across RUNS OF THIS TEST, because each run mints fresh random
    # `art-<12hex>` ids, so which of two same-tick records sorts higher is a coin flip. The
    # test was asserting an order that is genuinely arbitrary at that resolution. Sleeping
    # past the tick makes the ordering real rather than asserted - which is also the only
    # honest version, since this test is about supersession and supersession means "later".
    time.sleep(0.002)

    second = svc.record_artefact(
        UC,
        _request(
            title="Threat Model v4",
            reference_kind=RK.S3_URI,
            reference="s3://example-governance/tm-v4.pdf",
            notes="v3 missed the prompt-injection path",
        ),
    )
    signal = next(s for s in second.signals if s.kind is K.THREAT_MODEL)

    assert signal.verdict is V.RECORDED
    assert signal.current is not None
    assert signal.current.title == "Threat Model v4"
    assert signal.current.supersedes == first_id
    assert signal.current.evidence_strength is S.REFERENCED
    # The old record survives, intact, and is NOT the verdict's basis.
    assert signal.superseded_count == 1
    assert len(signal.superseded) == 1
    assert signal.superseded[0].artefact_id == first_id
    assert signal.superseded[0].title == "Threat Model v3"
    assert signal.superseded[0].evidence_strength is S.ASSERTED
    assert signal.superseded[0].author == AUTHOR
    # TWO ROWS, TWO KEYS. A replace would be one `put_item` at one sort key.
    assert len(table.put_calls) == 2
    keys = [call["Item"]["sk"] for call in table.put_calls]
    assert len(set(keys)) == 2, "the second write reused the first key, so it REPLACED it"
    assert all(k.startswith(f"{UC}#threat-model#") for k in keys)
    # And the count does not accumulate: one kind recorded, not two.
    assert second.recorded == 1


def test_superseding_cannot_make_a_requirement_unmet():
    """Once a kind has any record there is always a current one.

    This is the property that makes the absence of a retraction path safe rather than merely
    convenient: no sequence of writes walks the verdict backwards, so a gate cannot be
    un-met by somebody re-recording. The consequence - a mis-recorded artefact cannot be
    retracted - is stated on the response rather than hidden.
    """
    svc = _svc(_FakeTable())
    for i in range(4):
        resp = svc.record_artefact(UC, _request(title=f"v{i}"))
        signal = next(s for s in resp.signals if s.kind is K.THREAT_MODEL)
        assert signal.verdict is V.RECORDED, f"verdict went backwards at write {i}"
        assert signal.superseded_count == i
    # No delete or update surface exists on the service, which is the structural half.
    for name in ("delete_artefact", "update_artefact", "retract_artefact", "withdraw"):
        assert not hasattr(GovernUseCaseArtefactService, name), (
            f"{name} exists; the append-only claim in the module docstring is false"
        )


def test_the_chain_is_newest_first_with_a_deterministic_tiebreak():
    """Two records inside one `utcnow()` tick must not reorder between reads.

    Without a stable second key the chain sorts by whatever order the Query returned, so
    "which record is current" differs between two reads of the same store - and the gate
    verdict flaps. The tiebreak is the artefact id: arbitrary between the two, and the same
    arbitrary answer every time, which is what matters.
    """
    svc = _svc(_FakeTable())
    same_instant = datetime(2026, 11, 24, 12, 0, 0)
    a = _record(artefact_id="art-aaaaaaaaaaaa", recorded_at=same_instant, title="A")
    b = _record(artefact_id="art-bbbbbbbbbbbb", recorded_at=same_instant, title="B")
    older = _record(
        artefact_id="art-cccccccccccc",
        recorded_at=same_instant - timedelta(days=5),
        title="C",
    )
    # FED IN ASCENDING ID ORDER, WHICH IS THE ONLY ORDER THAT CROSSES THE BRANCH.
    #
    # `_group` iterates the merged dict, so insertion order IS the pre-sort order, and
    # Python's sort is STABLE. Fed as (b, older, a) - the first version of this fixture - a
    # sort keyed on `recorded_at` alone returns B, A, C by stability and the assertion below
    # passes with the tiebreak deleted. The mutation would have survived and the test would
    # have proved nothing. Fed ascending, stability gives A, B, C and only the id tiebreak
    # produces B, A, C.
    for record in (a, older, b):
        svc._mem[record.artefact_id] = record

    chain = svc.all_artefacts().records[ArtefactStoreSnapshot.chain_key(UC, K.THREAT_MODEL)]
    assert [r.title for r in chain] == ["B", "A", "C"]
    # And the same answer on a second read of the same store.
    ttl_cache.clear_all()
    again = svc.all_artefacts().records[ArtefactStoreSnapshot.chain_key(UC, K.THREAT_MODEL)]
    assert [r.title for r in again] == [r.title for r in chain]


def test_the_supersession_rule_is_published_and_states_the_retraction_decision():
    """A decision nobody can read is a decision nobody made.

    The rule is published on the taxonomy so a UI cannot restate it loosely, and it has to
    carry the UNCOMFORTABLE half - that there is no retraction - rather than only the
    reassuring one.
    """
    rule = _svc().get_taxonomy().supersession_rule
    assert "APPEND-ONLY" in rule
    assert "no retraction path" in rule
    assert "CURRENT record alone" in rule
    assert "cannot make a met requirement unmet" in rule
    assert "nothing is deleted" in rule


def test_a_different_kind_never_supersedes_another():
    """The chain is per (use case, kind). An architecture record must not displace a threat
    model, which a chain keyed on the use case alone would do."""
    svc = _svc(_FakeTable())
    svc.record_artefact(UC, _request(kind=K.THREAT_MODEL, title="TM"))
    resp = svc.record_artefact(
        UC, _request(kind=K.ARCHITECTURE, title="Arch", reference="ARCH-1")
    )
    by_kind = {s.kind: s for s in resp.signals}
    assert by_kind[K.THREAT_MODEL].verdict is V.RECORDED
    assert by_kind[K.THREAT_MODEL].superseded_count == 0
    assert by_kind[K.ARCHITECTURE].verdict is V.RECORDED
    assert by_kind[K.ARCHITECTURE].current is not None
    assert by_kind[K.ARCHITECTURE].current.supersedes is None
    assert resp.recorded == 2


def test_one_use_cases_records_never_leak_into_another():
    """The partition holds every use case's rows, so the per-use-case split is in code."""
    svc = _svc(_FakeTable())
    svc.record_artefact(UC, _request())
    svc.record_artefact(UC2, _request(kind=K.ARCHITECTURE, reference="ARCH-9"))

    a = {s.kind: s.verdict for s in svc.get_artefacts(UC).signals}
    b = {s.kind: s.verdict for s in svc.get_artefacts(UC2).signals}
    assert a[K.THREAT_MODEL] is V.RECORDED and a[K.ARCHITECTURE] is V.ABSENT
    assert b[K.ARCHITECTURE] is V.RECORDED and b[K.THREAT_MODEL] is V.ABSENT


# ═════════════════ 8. the store: tri-state, union merge, cache ═════════════════


def test_the_source_is_tri_state_and_memory_is_not_an_outage():
    """`memory` means no table is CONFIGURED; `unavailable` means a configured one FAILED.

    Collapsing them reports an absent setting as an outage - the defect the lifecycle
    service records at length, where every transition in every environment without a table,
    including the whole unit-test path, was refused with an error blaming a concurrent
    operator.
    """
    assert _svc().all_artefacts().source == "memory"
    assert _svc().all_artefacts().live is False
    assert _svc(_FakeTable()).all_artefacts().source == "dynamodb"
    assert _svc(_FakeTable()).all_artefacts().live is True
    failed = _svc(_FakeTable(query_error=_client_error())).all_artefacts()
    assert failed.source == "unavailable"
    assert failed.live is False


def test_the_merge_is_a_union_and_not_the_lifecycle_stores_recency_replace():
    """COPYING THE RECENCY RULE INTO AN APPEND-ONLY STORE SILENTLY DROPS RECORDS.

    The lifecycle and tier stores hold ONE row per use case, so a fallback row is a failed
    overwrite of a stored row for the same key and "newer wins" is right. Here a fallback
    threat-model record and a stored architecture record for the SAME use case are both real;
    a per-use-case recency merge would pick one and delete the other.

    THE FIXTURE CROSSES THE BRANCH, which is the thing that makes this test able to fail: the
    two records share a use case and differ in kind, and the memory one is NEWER - so a
    recency-by-use-case rule returns 1 record where a union returns 2.
    """
    table = _FakeTable()
    svc = _svc(table)
    stored = _record(
        kind=K.ARCHITECTURE, recorded_at=datetime(2026, 1, 1), title="Arch (stored)"
    )
    table.items = [svc._to_item(stored)]
    svc._mem["art-memmemmemmem"] = _record(
        kind=K.THREAT_MODEL,
        artefact_id="art-memmemmemmem",
        recorded_at=datetime(2026, 11, 1),
        title="TM (memory, newer)",
    )

    resp = svc.get_artefacts(UC)
    by_kind = {s.kind: s for s in resp.signals}
    assert by_kind[K.ARCHITECTURE].verdict is V.RECORDED, (
        "the stored architecture record was dropped - the merge is replacing rather than "
        "unioning, which deletes real records in an append-only store"
    )
    assert by_kind[K.THREAT_MODEL].verdict is V.RECORDED
    assert resp.recorded == 2


def test_a_failed_durable_write_stays_visible_to_the_process_that_made_it():
    """THE RECORDED DEFECT, in both of its forms.

    The lifecycle service's own comment: a merge rule of "whatever reached DynamoDB wins"
    made a failed write invisible even to the process that made it, so the very next read
    returned the stale stored state and contradicted the response the write had just
    returned. The tiering service then reintroduced it a different way - an `unavailable`
    short-circuit that discarded the record it had already fetched.

    Both arms are exercised: a PUT that fails while the read works, and a read that fails
    while this process holds a fallback.
    """
    # Arm 1: the read works, the write fails.
    table = _FakeTable(put_error=_client_error("ValidationException"))
    svc = _svc(table)
    written = svc.record_artefact(UC, _request(title="TM held in memory"))
    signal = next(s for s in written.signals if s.kind is K.THREAT_MODEL)
    assert signal.verdict is V.RECORDED
    assert written.live is False
    assert written.source == "memory"
    assert "NOT PERSISTED" in (written.note or "")
    # ...and the very next read in the same process still sees it.
    ttl_cache.clear_all()
    again = next(s for s in svc.get_artefacts(UC).signals if s.kind is K.THREAT_MODEL)
    assert again.verdict is V.RECORDED, (
        "the record vanished on the next read - the fallback is not merged, which is the "
        "defect the lifecycle service's merge comment exists to prevent"
    )
    assert again.current is not None and again.current.title == "TM held in memory"

    # Arm 2: the read itself fails, and a fallback exists. The record must still be served,
    # with live=False, rather than the whole use case reported UNKNOWN.
    table.query_error = _client_error()
    ttl_cache.clear_all()
    unreadable = svc.get_artefacts(UC)
    served = next(s for s in unreadable.signals if s.kind is K.THREAT_MODEL)
    assert served.verdict is V.RECORDED, (
        "an unavailable short-circuit discarded a fallback record this process holds - the "
        "exact defect GovernUseCaseTieringService.get_tier carried until 2026-11-25"
    )
    assert served.live is False
    assert "NOT DURABLE" in (served.note or "")
    # The kinds with no fallback are UNKNOWN in the same response, not absent.
    assert unreadable.unknown == 3
    assert unreadable.recorded == 1
    assert unreadable.absent == 0


def test_an_unavailable_snapshot_is_never_cached():
    """One transient failure must not pin the surface to unreadable for a TTL window."""
    good = _FakeTable()
    svc = _svc(good)
    broken = _FakeTable(query_error=_client_error())

    svc._table = broken
    assert svc.all_artefacts().source == "unavailable"
    # No `clear_all` between these two: if the failed read had been cached, the next call
    # would return it from the cache and never reach the healthy table.
    svc._table = good
    assert svc.all_artefacts().source == "dynamodb"


def test_a_memory_snapshot_is_never_cached_either():
    """The dict IS the store, so a cached snapshot of it would serve a stale copy."""
    svc = _svc()
    assert svc.all_artefacts().records == {}
    svc._mem["art-aaaaaaaaaaaa"] = _record(artefact_id="art-aaaaaaaaaaaa")
    # No cache clear. A cached empty snapshot would hide the record just added.
    assert svc.all_artefacts().records != {}


def test_a_live_snapshot_is_cached_and_a_write_invalidates_it():
    """The TTL exists; the write must not leave an operator reading their own stale board."""
    table = _FakeTable()
    svc = _svc(table)
    svc.all_artefacts()
    svc.all_artefacts()
    assert len(table.query_calls) == 1, "the live snapshot was not cached"

    svc.record_artefact(UC, _request())
    after = svc.get_artefacts(UC)
    assert next(s for s in after.signals if s.kind is K.THREAT_MODEL).verdict is V.RECORDED
    assert len(table.query_calls) > 1, "the write did not invalidate the cache"


def test_the_read_pages_and_a_second_page_is_not_dropped():
    """A single-page read reports a truncated store as a complete one."""
    svc = GovernUseCaseArtefactService(table_name="tbl")
    page_one = [svc._to_item(_record(kind=K.THREAT_MODEL))]
    page_two = [svc._to_item(_record(uc_id=UC2, kind=K.ARCHITECTURE))]
    svc._table = _FakeTable(pages=[page_one, page_two])

    snapshot = svc.all_artefacts()
    assert len(snapshot.records) == 2
    assert ArtefactStoreSnapshot.chain_key(UC, K.THREAT_MODEL) in snapshot.records
    assert ArtefactStoreSnapshot.chain_key(UC2, K.ARCHITECTURE) in snapshot.records


def test_an_unparseable_row_is_counted_rather_than_taking_out_the_read():
    """One bad row must not lose the whole store, and the gap must be VISIBLE.

    For an evidence store an unparseable record is itself a finding, so it is published as a
    count. Swallowing it silently would make a corrupt row indistinguishable from an absent
    one, and the absent one is the honest zero.
    """
    svc = GovernUseCaseArtefactService(table_name="tbl")
    good = svc._to_item(_record())
    svc._table = _FakeTable(
        items=[
            good,
            {"pk": "USECASE_ARTEFACT", "sk": "junk", "data": "{not json"},
            {"pk": "USECASE_ARTEFACT", "sk": "nodata"},
        ]
    )
    snapshot = svc.all_artefacts()
    assert snapshot.unparseable == 2
    assert len(snapshot.records) == 1
    resp = svc.get_artefacts(UC)
    assert resp.unparseable == 2
    assert "could not be parsed" in (resp.note or "")


def test_the_scope_attribute_comes_from_the_shared_sparse_helper():
    """ONE definition of the sparse-write rule, and the GSI-safe attribute NAME.

    `core.use_case_scope.scope_item_attrs` is the single definition - its own docstring
    records that four copies already existed, that `{"scope_use_case_id": None}` serialises
    as a DynamoDB NULL (a STORED value, which makes an unattributed record look attributed to
    nothing in particular), and that a NULL key value makes DynamoDB reject the ENTIRE
    PutItem once a GSI is keyed on it. So this store must not mint a fifth copy, and the
    attribute must be the one every other scoped store writes.

    PINNED AGAINST THE HELPER'S OWN OUTPUT rather than against the literal
    `"scope_use_case_id"`. A hard-coded expectation would keep passing if the helper were
    changed and this store stopped matching the GSI - the two must be compared, not
    separately transcribed.
    """
    from core.use_case_scope import scope_item_attrs

    svc = GovernUseCaseArtefactService(table_name="tbl")
    item = svc._to_item(_record())
    expected = scope_item_attrs(UC)
    assert expected, "the helper returned nothing for a valid anchor; this test is vacuous"
    for key, value in expected.items():
        assert item[key] == value
    # The store does NOT also promote a second, divergent copy under another name.
    assert "use_case_id" not in item, (
        "a second promoted copy of the anchor exists beside the shared one, which is two "
        "places a later reader could join on and two places they could disagree"
    )
    # And the import is the shared one rather than a local re-implementation.
    service_src = SERVICE_FILE.read_text(encoding="utf8", errors="replace")
    assert "from core.use_case_scope import normalize_uc_id, scope_item_attrs" in service_src
    assert "_scope_attrs" not in service_src, "the service mints its own copy of the helper"


def test_the_promoted_attributes_are_write_only_and_content_is_not_promoted():
    """`_from_item` rehydrates from `data` ALONE, so a promoted copy cannot diverge.

    And `content` is deliberately NOT promoted: inline artefact text is up to 60k
    characters, so a promoted copy would double the item size for a filter nobody would ever
    run over a document body.
    """
    svc = GovernUseCaseArtefactService(table_name="tbl")
    record = _record(reference_kind=RK.INLINE_TEXT, content="the whole threat model text")
    item = svc._to_item(record)

    assert item["pk"] == "USECASE_ARTEFACT"
    assert item["sk"] == f"{UC}#threat-model#{record.artefact_id}"
    assert item["kind"] == "threat-model"
    assert item["evidence_strength"] == "held"
    assert "content" not in item, "the artefact body was promoted as its own attribute"
    assert "content_sha256" not in item

    # A promoted attribute LYING must not change the rehydrated record.
    item["kind"] = "architecture"
    item["evidence_strength"] = "asserted"
    back = svc._from_item(item)
    assert back is not None
    assert back.kind is K.THREAT_MODEL
    assert back.evidence_strength is S.HELD
    assert back.content == "the whole threat model text"
    assert json.loads(item["data"])["artefact_id"] == record.artefact_id


def test_the_partition_key_is_its_own_and_does_not_collide_with_the_sibling_stores():
    """Three stores share one table; a shared `pk` would make three Queries return each
    other's rows."""
    from services.govern_use_case_lifecycle_service import GovernUseCaseLifecycleService
    from services.govern_use_case_tiering_service import GovernUseCaseTieringService

    keys = {
        GovernUseCaseArtefactService.PK_USE_CASE_ARTEFACT,
        GovernUseCaseLifecycleService.PK_USE_CASE_LIFECYCLE,
        GovernUseCaseTieringService.PK_USE_CASE_TIER,
    }
    assert len(keys) == 3
    assert GovernUseCaseArtefactService.PK_USE_CASE_ARTEFACT == "USECASE_ARTEFACT"
    # The Query uses that key and nothing else, so a sibling's rows cannot be read.
    table = _FakeTable()
    _svc(table).all_artefacts()
    assert table.query_calls[0]["ExpressionAttributeValues"] == {
        ":pk": "USECASE_ARTEFACT"
    }


def test_no_new_table_is_provisioned():
    """The store rides the existing operations table, under its own partition key.

    Pinned because the alternative is a Terraform change and a deploy before one row can be
    written, and provisioning it in the module that carries the scope GSIs would produce a
    table the backend cannot see.
    """
    route_src = ROUTE_FILE.read_text(encoding="utf8", errors="replace")
    # SLICED TO THE NEXT TOP-LEVEL `def`, not to a NAMED sibling builder. This router is a
    # serialization point across several concurrent workstreams - two of them added builders
    # and six routes to it while this change was being written - so anchoring on
    # `get_control_posture_service` would silently widen or narrow the slice the moment
    # somebody inserts a builder between the two. A structural anchor cannot be moved by a
    # neighbour's edit.
    start = route_src.index("def get_artefact_service")
    rest = route_src[start + 1:]
    end = rest.index("\ndef ") if "\ndef " in rest else len(rest)
    builder = rest[:end]
    assert "GOVERN_OPERATIONS_TABLE_NAME" in builder
    assert 'region_config.table_region("GOVERN_OPERATIONS")' in builder
    assert "process_cached" in builder
    assert "ARTEFACT_TABLE_NAME" not in route_src


# ═════════════════ 9. freshness is published, not judged ═════════════════


def test_age_is_published_and_no_staleness_verdict_is_invented():
    """"A threat model older than N months no longer counts" is a POLICY with a number in it.

    This store publishing one would hard-code a review obligation nobody agreed to - the
    same refusal `govern_use_case_tiering` makes about computing a revalidation cadence from
    an unsigned tier. So `age_days` rides on the signal and no field ranks it.
    """
    from models.govern_use_case_artefacts import ArtefactSignal

    svc = _svc(_FakeTable())
    svc._mem["art-oldoldoldold"] = _record(
        artefact_id="art-oldoldoldold",
        recorded_at=datetime.utcnow() - timedelta(days=400),
    )
    signal = svc.artefact_signal(UC, K.THREAT_MODEL)
    assert signal.verdict is V.RECORDED, "age must not change the verdict"
    assert signal.age_days is not None
    assert 399 < signal.age_days < 402

    banned = {"stale", "fresh", "expired", "overdue", "valid_until", "is_current"}
    assert not (banned & set(ArtefactSignal.model_fields)), (
        "a staleness field appeared on the signal; the threshold behind it is a policy "
        "number this store is not entitled to choose"
    )
    # And no month/day threshold constant exists in either module.
    for path in (MODEL_FILE, SERVICE_FILE):
        src = path.read_text(encoding="utf8", errors="replace")
        assert not re.search(r"(STALE|MAX_AGE|FRESHNESS)[A-Z_]*\s*=", src), (
            f"{path.name} declares a staleness threshold"
        )


def test_the_recorded_date_is_stamped_by_the_server_and_is_not_a_model_default():
    """A server-defaulted date is a date nobody observed.

    `recorded_at` has NO default on the record - the service stamps it explicitly at the
    moment of the write, which is a different thing from the model inventing one whenever it
    is constructed. Same rule `UseCaseTierRecord.recorded_at` follows.
    """
    assert ArtefactRecord.model_fields["recorded_at"].is_required()
    before = datetime.utcnow()
    svc = _svc(_FakeTable())
    record = next(
        s for s in svc.record_artefact(UC, _request()).signals if s.kind is K.THREAT_MODEL
    ).current
    after = datetime.utcnow()
    assert record is not None
    assert before <= record.recorded_at <= after


# ═════════════════ 10. the anchor ═════════════════


def test_the_anchor_type_is_the_shared_one_and_is_not_redeclared():
    """THREE copies of this coercion already exist in the tree; this module makes no fourth.

    `ScopeUseCaseId` is imported from `models/govern_operations.py` - NOT from
    `core.use_case_scope`, which does not define it, a point
    `models/govern_use_case_lifecycle.py` already records. Asserted on the import rather
    than inferred from behaviour, because a locally-minted regex would behave identically
    today and drift tomorrow.
    """
    src = MODEL_FILE.read_text(encoding="utf8", errors="replace")
    assert "from models.govern_operations import ScopeUseCaseId" in src
    assert "UC_ID_RE" not in src, "the module declares its own anchor regex"
    assert "BeforeValidator" not in src, "the module mints its own anchor coercion"
    assert (
        artefact_models.ScopeUseCaseId
        is __import__("models.govern_operations", fromlist=["ScopeUseCaseId"]).ScopeUseCaseId
    )


def test_a_malformed_anchor_on_a_record_is_refused_not_nulled():
    """Collapsing a typo to None hides the broken reference permanently.

    The shared coercion's three outcomes: blank -> None, valid -> lowercased, anything else
    -> ValueError. A nulled anchor would read downstream as "no use case" and the caller
    would have no way to tell it had been dropped.
    """
    with pytest.raises(ValidationError):
        _record_with_anchor("uc-NOTHEX")
    with pytest.raises(ValidationError):
        _record_with_anchor("uc-123")
    # Blank normalises to None, which this record type then REFUSES - because the anchor is
    # the store's key, not a sparse attribution the way Incident's is.
    with pytest.raises(ValidationError) as exc:
        _record_with_anchor("")
    assert "use_case_id is required" in str(exc.value)
    # Upper case is lowercased, so the key stays an exact match.
    assert _record_with_anchor("UC-00000000AB").use_case_id == "uc-00000000ab"


def _record_with_anchor(anchor: str) -> ArtefactRecord:
    return ArtefactRecord(
        artefact_id=new_artefact_id(),
        use_case_id=anchor,
        kind=K.THREAT_MODEL,
        title="t",
        reference_kind=RK.DOCUMENT_NAME,
        reference="r",
        evidence_strength=S.ASSERTED,
        author=AUTHOR,
        recorded_by=ACTOR,
        recorded_at=datetime(2026, 11, 24),
    )


def test_the_artefact_id_is_server_generated_and_well_shaped():
    """A caller-chosen id could name one that already exists and displace a stored record."""
    assert "artefact_id" not in ArtefactRecordRequest.model_fields
    ids = {new_artefact_id() for _ in range(200)}
    assert len(ids) == 200
    for value in ids:
        assert re.fullmatch(r"art-[0-9a-f]{12}", value), value


# ═════════════════ 11. the routes ═════════════════


@pytest.fixture
def client(monkeypatch):
    """The REAL router, mounted on a bare app, with the artefact service replaced by a fake.

    The router is the real one, so route ORDER - the thing
    `test_the_artefact_routes_are_reachable_and_not_shadowed` is about - is the shipped order
    rather than a copy of it.

    Patched by overriding the ROUTE MODULE's `get_artefact_service`, which is a real
    attribute of a real module, with `raising=True`. The standing failure in this repo is a
    test that patches a GUESSED attribute name, silently patches nothing, and reaches a live
    table; a rename of `get_artefact_service` fails this fixture loudly instead.
    """
    from api.routes import govern_use_case_portfolio as route_mod

    svc = _svc(_FakeTable())
    monkeypatch.setattr(route_mod, "get_artefact_service", lambda: svc, raising=True)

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


B = "/govern/use-case-portfolio"


def test_the_artefact_routes_are_reachable_and_not_shadowed(client):
    """`/artefacts/kinds` must not bind as `/{use_case_id}`.

    The symptom of getting this wrong is a 404 whose message talks about anchor format,
    which reads like a client error rather than a routing bug. `/{use_case_id}` is one
    segment deep so it cannot bind a two-segment path - this asserts that rather than
    assuming it, which is what the comment above the route claims.
    """
    kinds = client.get(f"{B}/artefacts/kinds")
    assert kinds.status_code == 200, kinds.text
    body = kinds.json()
    assert body["kind_count"] == 4
    assert [k["kind"] for k in body["kinds"]] == [k.value for k in ARTEFACT_KINDS]
    assert body["source"] == "static"
    # The gate requirement ids reach the wire, so a UI can show WHY recording closes
    # something without restating the gate table.
    assert sorted(k["gate_requirement_id"] for k in body["kinds"]) == [
        "REQ-10", "REQ-11", "REQ-12", "REQ-27",
    ]

    got = client.get(f"{B}/{UC}/artefacts")
    assert got.status_code == 200, got.text
    assert len(got.json()["signals"]) == 4


def test_the_post_records_and_the_response_carries_the_disclaimer(client):
    posted = client.post(
        f"{B}/{UC}/artefacts",
        json={
            "kind": "threat-model",
            "title": "KYC Agent Threat Model v3",
            "reference_kind": "document-name",
            "reference": "SEC-TM-0142",
            "author": AUTHOR,
            "method": "STRIDE",
        },
    )
    assert posted.status_code == 200, posted.text
    body = posted.json()
    assert body["recorded"] == 1
    assert body["absent"] == 3
    signal = next(s for s in body["signals"] if s["kind"] == "threat-model")
    assert signal["verdict"] == "recorded"
    assert signal["evidence_strength"] == "asserted"
    assert signal["does_not_claim"]
    assert "DECLARED" in signal["does_not_claim"]
    assert "derived by the server" in body["note"]
    # And the GET agrees with the POST, immediately.
    again = client.get(f"{B}/{UC}/artefacts").json()
    assert next(s for s in again["signals"] if s["kind"] == "threat-model")["verdict"] == (
        "recorded"
    )


@pytest.mark.parametrize(
    "payload,fragment",
    [
        ({"evidence_strength": "held"}, "derived by the server"),
        ({"content_sha256": "0" * 64}, "derived by the server"),
        ({"recorded_at": "2020-01-01T00:00:00"}, "derived by the server"),
        ({"artefact_id": "art-deadbeefcafe"}, "derived by the server"),
        ({"supersedes": "art-deadbeefcafe"}, "derived by the server"),
        ({"kind": "not-a-kind"}, ""),
        ({"title": "   "}, "must not be blank"),
        ({"reference": None}, "`reference` is required"),
    ],
)
def test_a_bad_body_is_a_422_that_says_why(client, payload, fragment):
    """422 at the model boundary, with an INTERPRETABLE message.

    pydantic's own "Extra inputs are not permitted" does not say why, and a 422 a caller
    cannot interpret gets worked around rather than fixed.
    """
    body = {
        "kind": "threat-model",
        "title": "t",
        "reference_kind": "document-name",
        "reference": "r",
        "author": AUTHOR,
    }
    body.update(payload)
    resp = client.post(f"{B}/{UC}/artefacts", json=body)
    assert resp.status_code == 422, resp.text
    if fragment:
        assert fragment in resp.text


def test_a_malformed_anchor_on_the_write_is_a_400_and_writes_nothing(client):
    resp = client.post(
        f"{B}/not-an-anchor/artefacts",
        json={
            "kind": "threat-model",
            "title": "t",
            "reference_kind": "document-name",
            "reference": "r",
            "author": AUTHOR,
        },
    )
    assert resp.status_code == 400
    assert "anchor" in resp.json()["detail"]
    assert client.service._table.put_calls == []  # type: ignore[attr-defined]


def test_the_write_is_gated_at_operator_and_the_reads_at_viewer():
    """PARSED OUT OF THE ROUTE SOURCE, not asserted against a copy of the policy.

    `test_govern_rbac_write_coverage.py` is the tree-wide accounting identity and it would
    catch a VIEWER-gated write anywhere. This pins the SPECIFIC intent for these three
    endpoints, so a future edit that flattens them has to come here and change a stated
    decision - the device the marketplace OPERATOR/OPERATOR/ADMIN split uses.

    `require_role(Role.VIEWER)` on the write would authenticate the caller and then
    distinguish none of the platform's three roles, which is precisely the defect that gate
    was created for.
    """
    import ast

    tree = ast.parse(ROUTE_FILE.read_text(encoding="utf8", errors="replace"))
    found: Dict[str, Dict[str, str]] = {}
    for node in ast.walk(tree):
        if not isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)):
            continue
        for dec in node.decorator_list:
            if not (isinstance(dec, ast.Call) and isinstance(dec.func, ast.Attribute)):
                continue
            verb = dec.func.attr.lower()
            path = dec.args[0].value if dec.args else None
            if not isinstance(path, str) or "artefact" not in path:
                continue
            level = None
            for default in list(node.args.defaults) + list(node.args.kw_defaults or []):
                if default is None:
                    continue
                for sub in ast.walk(default):
                    if (
                        isinstance(sub, ast.Call)
                        and isinstance(sub.func, ast.Name)
                        and sub.func.id == "require_role"
                        and sub.args
                    ):
                        level = getattr(sub.args[0], "attr", None)
            found[f"{verb.upper()} {path}"] = {"role": level, "handler": node.name}

    # NON-VACUITY FIRST: a parse that matched nothing satisfies every assertion below.
    assert len(found) == 3, f"expected 3 artefact endpoints, parsed {sorted(found)}"
    assert found["GET /artefacts/kinds"]["role"] == "VIEWER"
    assert found["GET /{use_case_id}/artefacts"]["role"] == "VIEWER"
    assert found["POST /{use_case_id}/artefacts"]["role"] == "OPERATOR", (
        "the artefact write is not OPERATOR-gated. VIEWER authenticates the caller and then "
        "distinguishes none of the platform's three roles, so a read-only user could record "
        "governance evidence that four approval-gate requirements read."
    )
    # No DELETE or PUT exists, which is the append-only claim's structural half at the route
    # layer - and it also means the create/delete role inversion this repo gates for cannot
    # arise here.
    assert not any(k.startswith(("DELETE", "PUT", "PATCH")) for k in found)


def test_every_artefact_handler_is_sync():
    """`async def` here would run blocking DynamoDB on the event loop.

    The module docstring states the rule and `tests/test_api_route_handlers_are_sync.py` is
    the tree-wide gate; this asserts it for the three new handlers specifically, because a
    module where one handler is shaped differently is a module where somebody tidies up the
    other twelve.
    """
    import ast

    tree = ast.parse(ROUTE_FILE.read_text(encoding="utf8", errors="replace"))
    names = {"get_artefact_kinds", "get_artefacts", "record_artefact"}
    seen = set()
    for node in ast.walk(tree):
        if isinstance(node, ast.AsyncFunctionDef) and node.name in names:
            raise AssertionError(f"{node.name} is async def; it does blocking DynamoDB I/O")
        if isinstance(node, ast.FunctionDef) and node.name in names:
            seen.add(node.name)
    assert seen == names, f"handlers not found in the route module: {sorted(names - seen)}"


def test_the_service_builder_takes_no_slow_collaborator(client):
    """The panel must not be able to start a 213-second fan-out.

    `get_gate_service` and `get_evidence_service` both take optional slow services on
    purpose. This one takes none, and the restraint is asserted on the SIGNATURE rather than
    left to a comment - a comment saying "do not wire the dependency service here" is
    exactly the kind of prose this repo has watched go false.
    """
    params = inspect.signature(GovernUseCaseArtefactService.__init__).parameters
    assert set(params) == {"self", "table_name", "region"}
