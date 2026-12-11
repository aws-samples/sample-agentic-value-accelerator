"""Business case -> registered use case (uc-) scope link.

Phase 0 of making "filter every dashboard to one business initiative" possible. A business
case had ZERO foreign keys, so nothing could join it to the initiative it belongs to. This
covers the two halves of that link and, more importantly, the ways it could lie:

  1. BOUNDARY VALIDATION. A malformed reference must be rejected, not quietly turned into
     None. Those are opposite facts downstream: None reads as "this business case is not
     attributed to any initiative", while a typo'd id means "it IS attributed and we lost
     track of where". Collapsing the second into the first is unrecoverable.

  2. SPARSE PROMOTION. The attribute is promoted to top level for a future GSI, and it is
     OMITTED - never written as None or "" - when unset. Two independent reasons, either
     one sufficient: `_to_ddb` passes None through unchanged, so boto3 serialises a
     DynamoDB NULL; and once a GSI is keyed on the attribute, a NULL or empty-string key
     makes DynamoDB reject the entire PutItem with ValidationException, so an unrelated
     save starts returning 500. An empty string would also be a fabricated join key, which
     is the failure this whole change exists to prevent.

  3. LEGACY TOLERANCE. The live records predate the field. `_from_item` rebuilds from the
     `data` JSON blob alone, so a blob without the key must still load - and the top-level
     promoted copy must never be treated as the authority on read.

  4. THE NAME-UNIQUENESS MARKER. Name uniqueness is enforced by a second item in the same
     table (pk `BCNAME#<lowercased name>`, sk `REF`) written under
     `attribute_not_exists(pk)`. The scope change touches the same write path, so the 409
     behaviour is pinned here to catch a careless edit - and the marker itself must stay
     free of the scope attribute, or a sparse index would surface marker rows as business
     cases.

Faked by hand, following tests/test_govern_operations_write_path.py - this repo uses
neither moto nor responses, and nothing here talks to AWS.
"""

from __future__ import annotations

import copy
import json
from typing import Dict, List, Optional, Tuple

import pytest
from botocore.exceptions import ClientError
from pydantic import ValidationError

import services.business_case_service as bcs
from models.business_case import (
    BenefitModel,
    BusinessCase,
    BusinessCaseCreate,
    BusinessCaseStatus,
    BusinessCaseUpdate,
    Computed,
    CostModel,
    ProjectInputs,
    RiskScorecard,
    RiskWeights,
    _default_benefits,
    _default_costs,
)
from services.business_case_service import BusinessCaseService, NameTakenError

_TABLE = "bc-scope-table"
_UC = "uc-a1b2c3d4e5"
_UC_OTHER = "uc-f6a7b8c9d0"


# ===========================================================================
# Fakes
# ===========================================================================


class FakeTable:
    """A Table that stores items by (pk, sk) and honours the one ConditionExpression
    this service uses, `attribute_not_exists(pk)`.

    Read-back matters: every promotion assertion below is "write, then read what a reader
    would see", and a write-only fake would let a lost write pass. Items are deep-copied
    in and out so a test cannot mutate the store by accident.

    `scan` approximates the service's `FilterExpression=Attr("pk").begins_with("BC#")`
    directly rather than interpreting the boto3 condition object. No test here passes a
    status filter, so nothing is silently dropped.
    """

    def __init__(self, items: Optional[List[dict]] = None) -> None:
        self.items: Dict[Tuple[str, str], dict] = {}
        self.puts: List[dict] = []
        self.deletes: List[dict] = []
        for item in items or []:
            self.items[(item["pk"], item["sk"])] = copy.deepcopy(item)

    def put_item(self, Item: dict, ConditionExpression: Optional[str] = None):  # noqa: N803
        key = (Item["pk"], Item["sk"])
        if ConditionExpression == "attribute_not_exists(pk)" and key in self.items:
            raise ClientError(
                {"Error": {"Code": "ConditionalCheckFailedException", "Message": "exists"}},
                "PutItem",
            )
        self.items[key] = copy.deepcopy(Item)
        self.puts.append(copy.deepcopy(Item))
        return {}

    def get_item(self, Key: dict):  # noqa: N803
        item = self.items.get((Key["pk"], Key["sk"]))
        return {"Item": copy.deepcopy(item)} if item is not None else {}

    def scan(self, **kwargs):
        rows = [
            copy.deepcopy(v)
            for (pk, _sk), v in self.items.items()
            if pk.startswith(BusinessCaseService.PK_PREFIX)
        ]
        return {"Items": rows}

    def delete_item(self, Key: dict):  # noqa: N803
        self.deletes.append(dict(Key))
        self.items.pop((Key["pk"], Key["sk"]), None)
        return {}

    # --- helpers for assertions ------------------------------------------

    def case_puts(self) -> List[dict]:
        """Only the business-case rows, not the BCNAME# uniqueness markers."""
        return [p for p in self.puts if p["pk"].startswith(BusinessCaseService.PK_PREFIX)]

    def marker_puts(self) -> List[dict]:
        return [p for p in self.puts if p["pk"].startswith("BCNAME#")]


class FakeDynamoResource:
    def __init__(self, table: FakeTable) -> None:
        self._table = table

    def Table(self, name: str) -> FakeTable:  # noqa: N802 - boto3's own method name
        return self._table


@pytest.fixture
def table() -> FakeTable:
    return FakeTable()


@pytest.fixture
def svc(table: FakeTable, monkeypatch: pytest.MonkeyPatch) -> BusinessCaseService:
    monkeypatch.setattr(bcs.boto3, "resource", lambda *a, **k: FakeDynamoResource(table))
    return BusinessCaseService(table_name=_TABLE, region="us-east-2")


def _create_req(name: str, scope: Optional[str] = None) -> BusinessCaseCreate:
    """A fully populated create request.

    Every optional sub-model is supplied on purpose. `BusinessCaseService.create` uses
    `model_dump(exclude_none=False)`, so an omitted sub-model arrives as an explicit None
    against a non-Optional field on `BusinessCase` and raises - a pre-existing defect in
    this service that has nothing to do with scope. Filling them in keeps this file
    testing the scope link rather than re-failing that bug.
    """
    kwargs: Dict[str, object] = {
        "name": name,
        "description": "",
        "status": BusinessCaseStatus.DRAFT,
        "inputs": ProjectInputs(),
        "costs": _default_costs(),
        "benefits": _default_benefits(),
        "risk_scores": RiskScorecard(),
        "risk_weights": RiskWeights(),
    }
    if scope is not None:
        kwargs["scope_use_case_id"] = scope
    return BusinessCaseCreate(**kwargs)


# ===========================================================================
# 1. Boundary validation
# ===========================================================================


def test_scope_defaults_to_none():
    """Unscoped is the default. There is no "unknown"/"unattributed" sentinel."""
    assert BusinessCase(name="x").scope_use_case_id is None


def test_scope_accepts_a_well_formed_uc_id():
    assert BusinessCase(name="x", scope_use_case_id=_UC).scope_use_case_id == _UC


@pytest.mark.parametrize("raw", ["  uc-A1B2C3D4E5 ", "UC-A1B2C3D4E5", "uc-a1b2c3d4e5\n"])
def test_scope_is_normalised_to_lowercase_and_stripped(raw: str):
    """The stored form must be exactly what `pk = USECASE#<id>` expects, or the join
    silently misses even though the reference is right."""
    assert BusinessCase(name="x", scope_use_case_id=raw).scope_use_case_id == _UC


@pytest.mark.parametrize(
    "bad",
    [
        "uc-a1b2c3d4e",        # 9 hex - too short
        "uc-a1b2c3d4e5f",      # 11 hex - too long
        "uc-a1b2c3d4eg",       # 'g' is not hex
        "uc-A1B2C3D4EZ",       # 'z' is not hex, uppercase form
        "bc-a1b2c3d4e5",       # a business case id, not a use case id
        "kyc_banking",         # a Foundry slug (concept C), not the anchor
        "uc_a1b2c3d4e5",       # underscore instead of hyphen
        "useCase-a1b2c3d4e5",
        "uc-",
        "unattributed",
        "unknown",
        "0",
        "uc-a1b2c3d4e5 extra",
    ],
)
def test_scope_rejects_a_malformed_reference(bad: str):
    """Rejected at the boundary, NOT collapsed to None. A typo must not become
    "no initiative" - that is an unrecoverable loss of the operator's intent."""
    with pytest.raises(ValidationError):
        BusinessCase(name="x", scope_use_case_id=bad)


@pytest.mark.parametrize("blank", ["", "   ", "\t\n"])
def test_blank_scope_becomes_none_not_empty_string(blank: str):
    """An empty string in a join key is a fabricated join, and once a GSI is keyed on the
    attribute DynamoDB rejects the whole PutItem for it."""
    assert BusinessCase(name="x", scope_use_case_id=blank).scope_use_case_id is None


@pytest.mark.parametrize("bad", [123, 12.5, True, ["uc-a1b2c3d4e5"], {"id": _UC}])
def test_scope_rejects_non_string_input(bad: object):
    with pytest.raises(ValidationError):
        BusinessCase(name="x", scope_use_case_id=bad)


def test_scope_is_declared_on_create_and_update_and_validated_there_too():
    """BusinessCaseUpdate re-declares every field instead of inheriting the base, so it is
    the model most likely to be missed - and it is the one the PATCH route binds."""
    assert "scope_use_case_id" in BusinessCaseCreate.model_fields
    assert "scope_use_case_id" in BusinessCaseUpdate.model_fields
    assert BusinessCaseUpdate().scope_use_case_id is None
    assert BusinessCaseUpdate(scope_use_case_id="  UC-A1B2C3D4E5 ").scope_use_case_id == _UC
    with pytest.raises(ValidationError):
        BusinessCaseUpdate(scope_use_case_id="uc-nothex1234")
    with pytest.raises(ValidationError):
        BusinessCaseCreate(name="x", scope_use_case_id="uc-nothex1234")


def test_scope_lives_on_the_persisted_layer_not_the_derived_or_free_text_ones():
    """It is a persisted property of the business case: not part of the recomputed
    `computed` block (which is regenerated on every save and would drop it) and not
    free-text project metadata like inputs.sponsor."""
    assert "scope_use_case_id" in BusinessCase.model_fields
    assert "scope_use_case_id" not in Computed.model_fields
    assert "scope_use_case_id" not in ProjectInputs.model_fields


# ===========================================================================
# 2. Sparse promotion to a top-level DynamoDB attribute
# ===========================================================================


def test_create_promotes_scope_to_top_level(svc: BusinessCaseService, table: FakeTable):
    bc = svc.create(_create_req("Scoped case", scope=_UC))
    assert bc.scope_use_case_id == _UC

    item = table.case_puts()[-1]
    assert item["scope_use_case_id"] == _UC
    # Promoted alongside, not instead of, the existing top-level attrs.
    for attr in ("business_case_id", "name", "name_lc", "status", "created_at", "updated_at"):
        assert attr in item


def test_create_without_scope_writes_no_attribute_at_all(
    svc: BusinessCaseService, table: FakeTable
):
    """Omitted, not None and not "". `_to_ddb` would pass None through to a DynamoDB
    NULL, and a GSI keyed on this attribute rejects a NULL key for the whole PutItem."""
    svc.create(_create_req("Unscoped case"))
    item = table.case_puts()[-1]
    assert "scope_use_case_id" not in item


def test_explicit_none_and_blank_both_write_no_attribute(
    svc: BusinessCaseService, table: FakeTable
):
    svc.create(_create_req("Explicit none", scope=None))
    assert "scope_use_case_id" not in table.case_puts()[-1]

    svc.create(_create_req("Blank scope", scope="   "))
    assert "scope_use_case_id" not in table.case_puts()[-1]


def test_scope_round_trips_through_the_data_blob(svc: BusinessCaseService):
    """`_from_item` reads ONLY `data`, so the promoted copy is a write-only duplicate.
    If the value did not also reach the blob, a read would lose it."""
    created = svc.create(_create_req("Round trip", scope=_UC))
    loaded = svc.get(created.business_case_id)
    assert loaded is not None
    assert loaded.scope_use_case_id == _UC


def test_the_promoted_copy_is_never_the_authority_on_read(
    svc: BusinessCaseService, table: FakeTable
):
    """Deliberately desynchronise the two copies: the blob wins. This pins that nobody
    "optimised" `_from_item` into reading the promoted attribute, which would make the
    index copy load-bearing and a stale one silently authoritative."""
    created = svc.create(_create_req("Desync", scope=_UC))
    key = (f"{BusinessCaseService.PK_PREFIX}{created.business_case_id}", "LATEST")
    table.items[key]["scope_use_case_id"] = _UC_OTHER

    loaded = svc.get(created.business_case_id)
    assert loaded is not None
    assert loaded.scope_use_case_id == _UC


def test_update_promotes_scope_to_top_level(svc: BusinessCaseService, table: FakeTable):
    created = svc.create(_create_req("To be scoped"))
    assert "scope_use_case_id" not in table.case_puts()[-1]

    updated = svc.update(created.business_case_id, BusinessCaseUpdate(scope_use_case_id=_UC))
    assert updated is not None
    assert updated.scope_use_case_id == _UC
    assert table.case_puts()[-1]["scope_use_case_id"] == _UC

    # And it survives a later unrelated update rather than being dropped on re-save.
    again = svc.update(created.business_case_id, BusinessCaseUpdate(description="note"))
    assert again is not None
    assert again.scope_use_case_id == _UC
    assert table.case_puts()[-1]["scope_use_case_id"] == _UC


def test_update_can_change_scope_but_cannot_clear_it(svc: BusinessCaseService):
    """Documents a real limitation rather than claiming a capability. `update()` applies
    `model_dump(exclude_none=True)`, so None means "not supplied", not "clear it".
    Clearing needs an explicit sentinel and is out of Phase 0 scope."""
    created = svc.create(_create_req("Rescope", scope=_UC))

    moved = svc.update(created.business_case_id, BusinessCaseUpdate(scope_use_case_id=_UC_OTHER))
    assert moved is not None
    assert moved.scope_use_case_id == _UC_OTHER

    attempted_clear = svc.update(
        created.business_case_id, BusinessCaseUpdate(scope_use_case_id=None)
    )
    assert attempted_clear is not None
    assert attempted_clear.scope_use_case_id == _UC_OTHER


def test_update_rejects_a_malformed_scope_before_touching_the_table(
    svc: BusinessCaseService, table: FakeTable
):
    created = svc.create(_create_req("Guarded", scope=_UC))
    puts_before = len(table.puts)
    with pytest.raises(ValidationError):
        svc.update(created.business_case_id, BusinessCaseUpdate(scope_use_case_id="uc-zzzz"))
    assert len(table.puts) == puts_before


# ===========================================================================
# 3. Legacy tolerance - the live records predate the field
# ===========================================================================


def _legacy_item(business_case_id: str, name: str) -> dict:
    """A row as written before `scope_use_case_id` existed: no top-level attribute and no
    key inside the `data` blob."""
    bc = BusinessCase(business_case_id=business_case_id, name=name)
    body = bc.model_dump(mode="json")
    body.pop("scope_use_case_id")
    assert "scope_use_case_id" not in body
    return {
        "pk": f"{BusinessCaseService.PK_PREFIX}{business_case_id}",
        "sk": "LATEST",
        "business_case_id": business_case_id,
        "name": name,
        "name_lc": name.strip().lower(),
        "status": bc.status.value,
        "created_at": body["created_at"],
        "updated_at": body["updated_at"],
        "data": json.dumps(body),
    }


def test_legacy_record_without_the_field_still_loads(monkeypatch: pytest.MonkeyPatch):
    legacy = FakeTable([_legacy_item("bc-1111111111", "Legacy one")])
    monkeypatch.setattr(bcs.boto3, "resource", lambda *a, **k: FakeDynamoResource(legacy))
    svc = BusinessCaseService(table_name=_TABLE, region="us-east-2")

    loaded = svc.get("bc-1111111111")
    assert loaded is not None
    assert loaded.name == "Legacy one"
    assert loaded.scope_use_case_id is None


def test_legacy_record_lists_and_survives_a_normal_update(monkeypatch: pytest.MonkeyPatch):
    """No migration script exists or should: a legacy row picks the attribute up the next
    time its normal update path re-puts it, and until then it reads as unattributed."""
    legacy = FakeTable([_legacy_item("bc-2222222222", "Legacy two")])
    monkeypatch.setattr(bcs.boto3, "resource", lambda *a, **k: FakeDynamoResource(legacy))
    svc = BusinessCaseService(table_name=_TABLE, region="us-east-2")

    listed = svc.list()
    assert [b.business_case_id for b in listed] == ["bc-2222222222"]
    assert listed[0].scope_use_case_id is None

    # An update that says nothing about scope must not invent one.
    touched = svc.update("bc-2222222222", BusinessCaseUpdate(description="touched"))
    assert touched is not None
    assert touched.scope_use_case_id is None
    assert "scope_use_case_id" not in legacy.case_puts()[-1]

    # ...and attributing it later works without a backfill.
    scoped = svc.update("bc-2222222222", BusinessCaseUpdate(scope_use_case_id=_UC))
    assert scoped is not None
    assert scoped.scope_use_case_id == _UC
    assert legacy.case_puts()[-1]["scope_use_case_id"] == _UC


# ===========================================================================
# 4. The name-uniqueness marker is undisturbed
# ===========================================================================


def test_duplicate_name_still_raises_name_taken(svc: BusinessCaseService):
    svc.create(_create_req("Shared Name", scope=_UC))
    with pytest.raises(NameTakenError):
        svc.create(_create_req("  shared name  ", scope=_UC_OTHER))


def test_duplicate_name_is_rejected_before_the_case_row_is_written(
    svc: BusinessCaseService, table: FakeTable
):
    svc.create(_create_req("Once Only"))
    case_puts_before = len(table.case_puts())
    with pytest.raises(NameTakenError):
        svc.create(_create_req("once only"))
    assert len(table.case_puts()) == case_puts_before


def test_the_marker_item_carries_no_scope_attribute(svc: BusinessCaseService, table: FakeTable):
    """The marker is a second item in the SAME table. If it carried the attribute it would
    land in a sparse scope index and be read back as a business case, where `_from_item`
    would crash on the missing `data` key."""
    svc.create(_create_req("Marker shape", scope=_UC))
    markers = table.marker_puts()
    assert len(markers) == 1
    assert markers[0] == {
        "pk": "BCNAME#marker shape",
        "sk": "REF",
        "business_case_id": markers[0]["business_case_id"],
    }
    assert "scope_use_case_id" not in markers[0]


def test_marker_is_invisible_to_list_even_though_it_shares_the_table(
    svc: BusinessCaseService, table: FakeTable
):
    svc.create(_create_req("Visible", scope=_UC))
    assert ("BCNAME#visible", "REF") in table.items
    assert [b.name for b in svc.list()] == ["Visible"]


def test_rename_moves_the_marker_and_keeps_the_scope(svc: BusinessCaseService, table: FakeTable):
    created = svc.create(_create_req("Old Name", scope=_UC))
    renamed = svc.update(created.business_case_id, BusinessCaseUpdate(name="New Name"))

    assert renamed is not None
    assert renamed.name == "New Name"
    assert renamed.scope_use_case_id == _UC
    assert table.case_puts()[-1]["scope_use_case_id"] == _UC
    assert ("BCNAME#new name", "REF") in table.items
    assert ("BCNAME#old name", "REF") not in table.items
    # The freed name is reusable, which is the point of releasing it.
    svc.create(_create_req("Old Name"))


def test_failed_case_write_releases_the_name(svc: BusinessCaseService, table: FakeTable):
    """`create` releases the claimed name if the case put fails. The scope promotion runs
    inside that same try block, so a bug there must not leak a permanent name claim."""

    def boom(*a, **k):
        raise RuntimeError("put failed")

    real_put = table.put_item
    calls = {"n": 0}

    def flaky(Item, ConditionExpression=None):  # noqa: N803
        if Item["pk"].startswith(BusinessCaseService.PK_PREFIX):
            calls["n"] += 1
            boom()
        return real_put(Item, ConditionExpression)

    table.put_item = flaky  # type: ignore[assignment]
    with pytest.raises(RuntimeError):
        svc.create(_create_req("Doomed", scope=_UC))
    table.put_item = real_put  # type: ignore[assignment]

    assert calls["n"] == 1
    assert ("BCNAME#doomed", "REF") not in table.items
    svc.create(_create_req("Doomed", scope=_UC))  # name is free again


# ===========================================================================
# 5. A minimal request stays unscoped
# ===========================================================================


def test_a_minimal_create_request_is_unscoped(svc: BusinessCaseService, table: FakeTable):
    """Empty cost/benefit models, nothing said about scope. The new field must not acquire
    a value from anywhere - no inference from the name, no default id."""
    req = BusinessCaseCreate(
        name="Bare",
        inputs=ProjectInputs(),
        costs=CostModel(),
        benefits=BenefitModel(),
        risk_scores=RiskScorecard(),
        risk_weights=RiskWeights(),
    )
    assert req.scope_use_case_id is None

    bc = svc.create(req)
    assert bc.scope_use_case_id is None
    assert "scope_use_case_id" not in table.case_puts()[-1]
    assert json.loads(table.case_puts()[-1]["data"])["scope_use_case_id"] is None
