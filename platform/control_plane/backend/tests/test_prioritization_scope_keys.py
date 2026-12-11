"""The use case's two outward join keys: do they validate, and do they reach DynamoDB?

A registered use case (``uc-<10hex>``) is the single scope anchor every module is meant to
filter by. It could not serve as one, for two separate reasons this module pins:

  1. There was no field naming the Foundry slug at all. The slug (``kyc_banking``) is the
     only token that currently reaches deployment records - as ``template_id="foundry-<slug>"``
     - and FinOps spend - as a LiteLLM virtual key's ``metadata["use_case"]``. With nothing
     on the use case naming it, spend and deployments could not be attributed to an
     initiative by any query. The reuse that looks free, folding it into the existing
     ``catalog_use_case_id``, is the trap: that field is an id into the Reference Catalog's
     own namespace, so the collision stays invisible until someone instantiates a use case
     from the catalog, at which point the catalog write overwrites the spend join key and
     the attribution silently disappears with no error anywhere.

  2. ``catalog_use_case_id`` lived only inside the ``data`` JSON string. DynamoDB cannot
     filter, index or join on a key buried in a string, so the link existed for a human
     reading one record and did not exist for any query. That is the specific defect the
     promotion here fixes.

Two behaviours are load bearing beyond "the value round-trips":

  - **Omission, never null.** ``_to_ddb`` passes None through unchanged, so promoting the
    attribute inline would write a DynamoDB NULL for every use case with no slug. A NULL is
    not absence: it lands on the item, so a sparse index keyed on the attribute stops being
    sparse, and once such an index exists DynamoDB rejects the entire PutItem over the key's
    type - an unrelated use-case save starts returning 500.
    ``test_create_omits_the_attributes_rather_than_writing_null`` is the guard.

  - **Reject, never silently coerce.** A malformed slug must raise, not collapse to None.
    None reads downstream as "this use case has no Foundry deployment", which is a different
    and reassuring fact, and it would hide the typo that caused it.

Faked by hand rather than with moto, following tests/test_govern_operations_store_provenance.py
and tests/test_app_factory_catalog_id.py - this repo uses neither moto nor responses.
"""

from __future__ import annotations

import json
from typing import Any, Dict, List, Optional

import pytest
from pydantic import ValidationError

from models.prioritization import (
    DimensionWeights,
    Scores,
    UseCase,
    UseCaseCreate,
    UseCaseUpdate,
)
from services.prioritization_service import PrioritizationService


# --------------------------------------------------------------------------------------
# Fakes
# --------------------------------------------------------------------------------------


class _FakeTable:
    """Records every write and answers get_item from one scripted stored item.

    `scan` ADDED 2026-12-01, because `create` now READS BEFORE IT WRITES. The
    already-promoted guard calls `self.list()` - a scan - to refuse promoting one catalog use
    case twice, so a fake without `scan` raises `AttributeError` from inside the create path.
    That is a genuine API-surface change and the fake has to follow it rather than the guard
    being bent to suit the fake.

    `scan_items` IS SEPARATE FROM `stored` ON PURPOSE. `stored` scripts `get_item` - a
    single-row read by key - while the guard's population is whatever the table holds. Echoing
    `stored` into `scan` would silently make every test with a stored row a duplicate-promotion
    test, which is not what any of them is about. Default empty: no existing row, so the guard
    finds nothing and the create proceeds, which is the precondition these tests assume.
    """

    def __init__(
        self,
        stored: Optional[Dict[str, Any]] = None,
        scan_items: Optional[List[Dict[str, Any]]] = None,
    ):
        self.stored = stored
        self.scan_items: List[Dict[str, Any]] = list(scan_items or [])
        self.puts: List[Dict[str, Any]] = []

    def put_item(self, Item):  # noqa: N803 - boto3's keyword, matched deliberately
        self.puts.append(Item)
        return {}

    def get_item(self, Key):  # noqa: N803 - boto3's keyword, matched deliberately
        return {"Item": self.stored} if self.stored is not None else {}

    def scan(self, **_kwargs):
        return {"Items": list(self.scan_items)}


def _svc(table: _FakeTable) -> PrioritizationService:
    svc = PrioritizationService(table_name="test-prioritization", region="us-east-1")
    svc.table = table
    return svc


def _stored_item(body: Dict[str, Any], **promoted: str) -> Dict[str, Any]:
    """A stored item carrying `body` in `data`, with only the named top-level attributes.

    Written by hand instead of via `_to_item` so a test can describe a record that predates
    the promotion - which is the whole point of the legacy cases below.
    """
    item = {
        "pk": f"USECASE#{body['use_case_id']}",
        "sk": "LATEST",
        "use_case_id": body["use_case_id"],
        "status": body["status"],
        "name": body["name"],
        "ai_type": body["ai_type"],
        "created_at": body["created_at"],
        "updated_at": body["updated_at"],
        "data": json.dumps(body),
    }
    item.update(promoted)
    return item


def _create_req(**kwargs: Any) -> UseCaseCreate:
    """A create request with `scores` and `weights` supplied explicitly.

    Not cosmetic: `PrioritizationService.create` builds its UseCase with
    `req.model_dump(exclude_none=False)`, so a request that leaves either of those two
    Optional fields as None hands `None` to a non-Optional field and raises ValidationError
    before any write is attempted. That is a pre-existing defect (the same one the business
    case service has), it is unrelated to the join keys under test here, and it is left
    unfixed by this change - so these tests supply both fields and exercise the write path
    rather than that defect.
    """
    kwargs.setdefault("scores", Scores())
    kwargs.setdefault("weights", DimensionWeights())
    return UseCaseCreate(**kwargs)


def _legacy_body(use_case_id: str = "uc-0123456789") -> Dict[str, Any]:
    """The `data` blob as it was written before either join key was storable.

    Built from the current model and then stripped, so the day the model changes shape again
    this stays a real record rather than a hand-typed fossil.
    """
    body = UseCase(use_case_id=use_case_id, name="KYC document triage").model_dump(mode="json")
    body.pop("foundry_slug")
    body.pop("catalog_use_case_id")
    return body


# --------------------------------------------------------------------------------------
# The field: what it accepts
# --------------------------------------------------------------------------------------


@pytest.mark.parametrize(
    "slug",
    [
        "kyc_banking",   # the shape actually seen in LiteLLM virtual-key metadata
        "kyc-banking",   # hyphens are equally real in template ids
        "fraud2",
        "a",             # one character is a legal slug
        "0",             # a leading digit is legal; a leading _ or - is not
        "a" * 64,        # the documented maximum
    ],
)
def test_foundry_slug_accepts_the_charset_actually_used(slug: str):
    assert UseCase(name="x", foundry_slug=slug).foundry_slug == slug


@pytest.mark.parametrize(
    ("raw", "expected"),
    [
        ("kyc_banking", "kyc_banking"),
        ("  kyc_banking  ", "kyc_banking"),
        ("KYC_Banking", "kyc_banking"),
        # The two sources of this token disagree on the prefix: a value derived from
        # template_id arrives as "foundry-kyc_banking", a value read off a virtual key
        # arrives as "kyc_banking". They have to converge or the join fails for half the
        # records while looking perfectly populated.
        ("foundry-kyc_banking", "kyc_banking"),
        ("FOUNDRY-KYC_BANKING", "kyc_banking"),
        ("  Foundry-KYC_Banking  ", "kyc_banking"),
        # Only the exact "foundry-" prefix is stripped. A slug that merely starts with those
        # letters is left whole - a prefix strip that fired on "foundry" or "foundryops"
        # would mint tokens that match nothing on either side of the join.
        ("foundry", "foundry"),
        ("foundryops", "foundryops"),
        ("foundry_ops", "foundry_ops"),
    ],
)
def test_foundry_slug_normalises_both_sources_onto_one_token(raw: str, expected: str):
    assert UseCase(name="x", foundry_slug=raw).foundry_slug == expected


@pytest.mark.parametrize(
    "bad",
    [
        "kyc banking",    # a space is the most likely hand-typed error
        "kyc/banking",
        "kyc.banking",
        "kyc:banking",
        "_kyc",           # must start with a letter or digit
        "-kyc",
        "kyc!",
        "foundry-",       # the prefix with nothing behind it is not a slug
        "a" * 65,         # one over the documented maximum
        17,               # not a string at all
        ["kyc_banking"],
    ],
)
def test_foundry_slug_rejects_rather_than_silently_dropping(bad):
    """A typo must surface here.

    Collapsing it to None would be the reassuring failure: downstream, None means "this use
    case has no Foundry deployment", so a misspelled slug would present as a use case that
    was never deployed rather than as a broken reference.
    """
    with pytest.raises(ValidationError):
        UseCase(name="x", foundry_slug=bad)


@pytest.mark.parametrize("blank", [None, "", "   ", "\t\n"])
def test_blank_slug_is_none_and_never_an_empty_string(blank):
    """Absent and empty are the same fact here, and None is the only one that stays absent.

    An empty string would survive into the stored item as a real attribute value, which is a
    fabricated join key: it matches nothing and yet reads as populated.
    """
    uc = UseCase(name="x", foundry_slug=blank)
    assert uc.foundry_slug is None
    assert uc.model_dump()["foundry_slug"] is None


def test_create_and_update_variants_both_carry_the_field():
    """UseCaseUpdate re-declares every field instead of inheriting UseCaseBase.

    So inheritance covers UseCaseCreate and UseCase for free and covers UseCaseUpdate not at
    all. Without the explicit re-declaration a PUT carrying a slug is dropped by FastAPI
    before the service ever sees it - a silent no-op, not an error.
    """
    assert "foundry_slug" in UseCaseCreate.model_fields
    assert "foundry_slug" in UseCaseUpdate.model_fields
    assert UseCaseCreate(name="x", foundry_slug="Foundry-KYC").foundry_slug == "kyc"
    assert UseCaseUpdate(foundry_slug="Foundry-KYC").foundry_slug == "kyc"


def test_an_update_that_does_not_mention_the_slug_leaves_it_alone():
    """Pins the current partial-update semantics, including what they cannot do.

    `PrioritizationService.update` applies `model_dump(exclude_none=True)`, so an unset slug
    is dropped and an existing one survives - which also means the slug cannot be CLEARED
    through this path. That is a known limitation, not an accident: clearing needs an
    explicit sentinel, and inventing one here would make "" a writable value.
    """
    assert "foundry_slug" not in UseCaseUpdate(name="renamed").model_dump(exclude_none=True)


# --------------------------------------------------------------------------------------
# The service: what reaches DynamoDB
# --------------------------------------------------------------------------------------


def test_create_promotes_both_join_keys_to_top_level():
    table = _FakeTable()
    uc = _svc(table).create(
        _create_req(
            name="KYC document triage",
            foundry_slug="foundry-KYC_Banking",
            catalog_use_case_id="UC-0042",
        )
    )

    assert len(table.puts) == 1
    item = table.puts[0]

    # Top level: the only place a Query, a FilterExpression or a GSI can see them.
    assert item["foundry_slug"] == "kyc_banking"
    assert item["catalog_use_case_id"] == "UC-0042"

    # And still inside `data`, which is the authority on read.
    body = json.loads(item["data"])
    assert body["foundry_slug"] == "kyc_banking"
    assert body["catalog_use_case_id"] == "UC-0042"

    # The normalised token is what was returned to the caller too, so the API response and
    # the stored row cannot disagree about which slug was recorded.
    assert uc.foundry_slug == "kyc_banking"


def test_create_omits_the_attributes_rather_than_writing_null():
    """The hazard that makes this a contract rather than a preference.

    `_to_ddb` passes None through unchanged, so `"foundry_slug": uc.foundry_slug` inline
    would write a DynamoDB NULL for every use case without a slug. That is not absence: the
    attribute is present on the item, so a sparse index keyed on it holds every row, and
    once the index exists DynamoDB rejects the whole PutItem over the key's type - a
    use-case save starts failing for a reason that has nothing to do with the use case.
    """
    table = _FakeTable()
    _svc(table).create(_create_req(name="Standalone scoring record"))

    item = table.puts[0]
    assert "foundry_slug" not in item
    assert "catalog_use_case_id" not in item
    # Nothing else may sneak a None in either - the same NULL hazard applies to every key.
    assert [k for k, v in item.items() if v is None] == []


def test_an_empty_catalog_link_is_not_promoted():
    """Not a hypothetical: every live record stores this field as "" rather than as None.

    Measured with a read-only scan of `fsi-control-plane-prioritization` in us-east-2 - all
    5 records carry `catalog_use_case_id: ""` inside `data`. So the promotion test has to be
    truthiness, not `is not None`: the latter would put an empty string on every live record
    the next time it was saved, filling a sparse index with a key value that matches nothing
    while reading as populated.

    The blob is left exactly as it was - normalising "" to None there would change what the
    API returns for a field this change is not otherwise touching.
    """
    table = _FakeTable()
    _svc(table).create(_create_req(name="Standalone scoring record", catalog_use_case_id=""))

    item = table.puts[0]
    assert "catalog_use_case_id" not in item
    assert json.loads(item["data"])["catalog_use_case_id"] == ""


def test_update_promotes_the_slug_onto_a_record_that_lacked_it():
    """No migration script: a legacy record picks the attribute up on its next normal save.

    This is the only mechanism by which the 5 live records become attributable, so it has to
    work through the ordinary update path rather than through a one-off backfill.
    """
    body = _legacy_body()
    table = _FakeTable(stored=_stored_item(body))

    uc = _svc(table).update(body["use_case_id"], UseCaseUpdate(foundry_slug="kyc_banking"))

    assert uc is not None and uc.foundry_slug == "kyc_banking"
    item = table.puts[0]
    assert item["foundry_slug"] == "kyc_banking"
    assert json.loads(item["data"])["foundry_slug"] == "kyc_banking"
    # Untouched by this update, so it must still be absent rather than NULL.
    assert "catalog_use_case_id" not in item


def test_update_that_leaves_the_slug_unset_does_not_write_it():
    table = _FakeTable(stored=_stored_item(_legacy_body()))

    _svc(table).update("uc-0123456789", UseCaseUpdate(name="renamed"))

    item = table.puts[0]
    assert item["name"] == "renamed"
    assert "foundry_slug" not in item


def test_a_legacy_record_without_either_attribute_still_loads():
    """The read path must tolerate absence, or this change breaks the 5 live records.

    It does, structurally: `_from_item` rehydrates from `data` alone, and a blob written
    before the field existed simply omits the key.
    """
    table = _FakeTable(stored=_stored_item(_legacy_body()))

    uc = _svc(table).get("uc-0123456789")

    assert uc is not None
    assert uc.foundry_slug is None
    assert uc.catalog_use_case_id is None
    assert uc.name == "KYC document triage"


def test_an_empty_slug_in_a_stored_blob_reads_as_absent():
    """Defence against a value some other writer may already have put in the blob.

    An empty string is not a slug, and letting it through would hand downstream code a join
    key that matches nothing while reading as populated.
    """
    body = _legacy_body()
    body["foundry_slug"] = ""
    table = _FakeTable(stored=_stored_item(body))

    uc = _svc(table).get(body["use_case_id"])

    assert uc is not None and uc.foundry_slug is None


def test_data_is_the_read_authority_not_the_promoted_attribute():
    """The promoted copy is write-only, and the test says so out loud.

    If a future writer updates `data` and forgets to re-promote, the two copies disagree.
    Reading `data` means the record still reports what it actually contains; reading the
    promoted attribute would report a stale value with no way to tell.
    """
    body = _legacy_body()
    body["foundry_slug"] = "kyc_banking"
    table = _FakeTable(stored=_stored_item(body, foundry_slug="stale_slug"))

    uc = _svc(table).get(body["use_case_id"])

    assert uc is not None and uc.foundry_slug == "kyc_banking"


def test_round_trip_through_the_item_preserves_both_keys():
    svc = _svc(_FakeTable())
    uc = UseCase(name="KYC document triage", foundry_slug="kyc_banking", catalog_use_case_id="UC-0042")

    back = svc._from_item(svc._to_item(uc))

    assert back.foundry_slug == "kyc_banking"
    assert back.catalog_use_case_id == "UC-0042"
    assert back.use_case_id == uc.use_case_id


def test_the_promoted_attribute_set_is_exactly_the_allowlist():
    """Promotion is an allowlist, so an accidental removal has to be visible.

    `list()` filters on `status` and sorts on the composite it reads out of `data`; dropping
    a promoted attribute would not raise anywhere, it would just quietly stop a query
    working. Pinning the exact set makes that a test failure instead.
    """
    svc = _svc(_FakeTable())
    uc = UseCase(name="x", foundry_slug="kyc_banking", catalog_use_case_id="UC-0042")

    assert set(svc._to_item(uc)) == {
        "pk",
        "sk",
        "use_case_id",
        "status",
        "name",
        "ai_type",
        "created_at",
        "updated_at",
        "data",
        "foundry_slug",
        "catalog_use_case_id",
    }
