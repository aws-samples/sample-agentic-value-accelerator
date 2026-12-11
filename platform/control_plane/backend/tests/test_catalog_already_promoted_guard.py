"""One catalog use case may be promoted into the registry ONCE.

THE DEFECT THIS CLOSES IS LIVE IN THE ACCOUNT. Measured 2026-12-01: the deployed registry
holds **14 rows under 13 distinct names** - "AI use-case inventory, intake, and risk tiering"
exists as both `uc-40d7564253` and `uc-73db50680b`, the same catalog entity promoted twice 32
days apart. `GET /prioritization/preseed-from-catalog/{id}` has no idea whether it has already
been promoted, and `create` never asked.

WHY A DUPLICATE NAME IS A GOVERNANCE PROBLEM AND NOT UNTIDINESS. Every name-based join becomes
AMBIGUOUS: the deployment-anchor tool correctly refuses to join either id, and the human
mapping it defers to is then offered two candidates with the same label. It also skews that
tool's IDF denominator.

TWO CORRECTIONS, MEASURED 2026-12-02, AND THE FIRST ONE MEANT THIS SUITE WAS GREEN OVER A
GUARD THAT COULD NOT REFUSE THE ROWS IT CITES.

  1. Every test here supplied the SAME `catalog_use_case_id` for the stored row and the
     incoming promotion, so all of them exercised the id branch. The live rows do not look
     like that: they carry `uc-17e4657973` and `uc-b52d401fd9`, and the single catalog row of
     that name today is a third id, `uc-bc7d6e538f`. `catalog_use_case` holds exactly ONE row
     with that name and ZERO duplicate names over 68 rows, so they ARE one entity - but the
     catalog is re-seeded with fresh ids, so no two of the three agree and neither stored id
     exists in the catalog at all. An id-only guard would have permitted the 2026-10-23
     promotion and would permit a third today. The NAME is the stable identity; the id is not.

  2. "their only differing fields were artefacts of a non-deterministic relationship
     resolver" is false, and it understated the harm. SEVEN fields differ, and the
     substantive ones are real scoring divergence: `org_readiness.data_infrastructure` 4 vs
     3, `process_maturity` 4 vs 3, hence `readiness_score` 3.85 vs 3.40 and `composite` 3.60
     vs 3.5325. The two rows RANK DIFFERENTLY in the portfolio, so the duplicate was never a
     harmless copy and "delete either one" was never a safe instruction.

THE GUARD READS THROUGH `list()`, WHICH IS THE LOAD-BEARING DETAIL. `_from_item` rehydrates
from `data` and nothing else, so `list()` sees `catalog_use_case_id` on every row - including
the two live duplicates, which predate that field's promotion to a top-level DynamoDB
attribute and are therefore INVISIBLE to a FilterExpression. A guard that cannot see the rows
that prove it is needed is not a guard, so `test_the_guard_sees_a_row_whose_catalog_id_is_only
_inside_data` pins exactly that.
"""

from __future__ import annotations

import json
from typing import Dict, List, Optional

import pytest

from models.prioritization import UseCaseCreate
from services.prioritization_service import (
    CatalogAlreadyPromotedError,
    PrioritizationService,
)


class _FakeTable:
    """Minimal DynamoDB table. Records put_item so "nothing was written" reads a list."""

    def __init__(self, items: Optional[List[Dict]] = None):
        self.items: List[Dict] = list(items or [])
        self.puts: List[Dict] = []

    def put_item(self, Item):  # noqa: N803 - boto3 API shape
        self.puts.append(Item)
        self.items.append(Item)
        return {}

    def query(self, **_kw):
        return {"Items": list(self.items)}

    def scan(self, **_kw):
        return {"Items": list(self.items)}


def _service(table: _FakeTable) -> PrioritizationService:
    """A service whose table is the fake.

    `svc.table`, NOT `svc._table`, and the difference is not cosmetic. The first version of
    this helper set `_table` - which is correct for `GovernUseCaseLifecycleService` and wrong
    here: `PrioritizationService.__init__` assigns `self.table`, so `svc._table = fake`
    silently created an unused attribute and every call went to the REAL client.
    `conftest._DynamoDBWriteBlocked` refused the traffic and named the incident it exists for
    (251 rows reached the live govern-audit table on 2026-10-28, invisible because the audit
    path swallows exceptions).

    That is the hazard CLAUDE.md records as the most repeatable mistake in this repo: a patch
    aimed at a PLAUSIBLE name is a no-op that reads as a precaution. `setattr` with
    `raising=True` would have failed loudly; a bare assignment cannot.
    """
    svc = PrioritizationService(table_name="t")
    svc.table = table  # type: ignore[assignment]
    # The entry-stage write is a separate concern with its own broad except; stub it so a
    # failure there cannot be mistaken for the guard's behaviour.
    svc._establish_entry_stage = lambda *_a, **_k: True  # type: ignore[assignment]
    return svc


def _stored(use_case_id: str, catalog_id: Optional[str], name: str = "A use case") -> Dict:
    """A stored row in the shape `_from_item` rehydrates from.

    `catalog_use_case_id` is placed ONLY inside `data`, deliberately - that is the shape of
    the two live duplicates, which predate the write-time promotion of that field.
    """
    body = {
        "use_case_id": use_case_id,
        "name": name,
        "status": "Concept",
    }
    if catalog_id:
        body["catalog_use_case_id"] = catalog_id
    return {
        "pk": f"USECASE#{use_case_id}",
        "sk": "LATEST",
        "data": json.dumps(body),
    }


# ───────────────────── the guard refuses a second promotion ─────────────────────


def test_promoting_the_same_catalog_use_case_twice_is_REFUSED():
    table = _FakeTable([_stored("uc-0000000001", "catuc-abc")])
    svc = _service(table)

    with pytest.raises(CatalogAlreadyPromotedError) as exc:
        svc.create(UseCaseCreate(name="A use case", catalog_use_case_id="catuc-abc"))

    assert exc.value.catalog_use_case_id == "catuc-abc"
    assert exc.value.existing_ids == ["uc-0000000001"], (
        "the refusal must name WHICH row is already there; this guard exists because nobody "
        "could tell two promotions of one catalog entity apart"
    )
    assert "uc-0000000001" in str(exc.value)
    assert table.puts == [], "a refused promotion still wrote a row"


def test_the_guard_sees_a_row_whose_catalog_id_is_only_inside_data():
    """THE LOAD-BEARING DETAIL. The two live duplicates have this exact shape.

    They predate the promotion of `catalog_use_case_id` to a top-level attribute, so a
    DynamoDB FilterExpression cannot see them. Reading through `list()` - which rehydrates
    from `data` - is what lets the guard see the rows that prove it is needed.
    """
    row = _stored("uc-0000000002", "catuc-only-in-data")
    assert "catalog_use_case_id" not in row, (
        "the fixture must keep the id ONLY inside `data`, or it is not testing the shape "
        "the live duplicates have"
    )
    assert "catalog_use_case_id" in json.loads(row["data"])

    svc = _service(_FakeTable([row]))
    with pytest.raises(CatalogAlreadyPromotedError):
        svc.create(UseCaseCreate(name="x", catalog_use_case_id="catuc-only-in-data"))


def test_the_two_LIVE_duplicate_ids_would_now_be_refused():
    """The measured case, replayed. Either stored row must block a third promotion."""
    for existing in ("uc-40d7564253", "uc-73db50680b"):
        svc = _service(_FakeTable([_stored(existing, "catuc-harborpoint")]))
        with pytest.raises(CatalogAlreadyPromotedError) as exc:
            svc.create(
                UseCaseCreate(
                    name="AI use-case inventory, intake, and risk tiering",
                    catalog_use_case_id="catuc-harborpoint",
                )
            )
        assert exc.value.existing_ids == [existing]


def test_BOTH_existing_ids_are_reported_when_the_duplicate_already_happened():
    """The live state: two rows share one catalog id. The refusal must name both.

    Reporting one would send an operator to arbitrate between a row they can see and a row
    they cannot - which is the ambiguity this whole item is about.
    """
    table = _FakeTable([
        _stored("uc-40d7564253", "catuc-harborpoint"),
        _stored("uc-73db50680b", "catuc-harborpoint"),
    ])
    with pytest.raises(CatalogAlreadyPromotedError) as exc:
        _service(table).create(
            UseCaseCreate(name="x", catalog_use_case_id="catuc-harborpoint")
        )
    assert exc.value.existing_ids == ["uc-40d7564253", "uc-73db50680b"]


# ───────────────────── and what it must NOT refuse ─────────────────────


def test_a_DIFFERENT_catalog_use_case_is_permitted():
    """The discriminating case. Without it the guard could pass by refusing everything."""
    table = _FakeTable([_stored("uc-0000000001", "catuc-abc")])
    svc = _service(table)
    uc = svc.create(UseCaseCreate(name="Another", catalog_use_case_id="catuc-different"))
    assert uc.catalog_use_case_id == "catuc-different"
    assert len(table.puts) == 1


def test_a_use_case_with_NO_catalog_id_is_never_refused():
    """A hand-created use case has no catalog entity, so the guard has nothing to compare.

    It must not be refused for sharing `None` with every other hand-created row - which is
    what a guard written as `if existing.catalog_use_case_id == uc.catalog_use_case_id`
    without the outer truthiness check would do.
    """
    table = _FakeTable([
        _stored("uc-0000000001", None),
        _stored("uc-0000000002", None),
    ])
    svc = _service(table)
    uc = svc.create(UseCaseCreate(name="Hand made"))
    assert uc.catalog_use_case_id is None
    assert len(table.puts) == 1


def test_the_ROUTE_maps_the_refusal_to_409_with_the_existing_ids_in_the_body():
    """FOUND BY MUTATION: changing the route's 409 to 400 survived everything above.

    The tests above drive the SERVICE, so none of them could see the status code. A 400 would
    send the caller to check a payload that is perfectly well formed - the resource simply
    already exists - and this is the third time today that a fix with no test at the right
    layer turned out to be a fix that could silently revert.

    ALSO ASSERTS THE BODY. The refusal must name WHICH row is already there, because this
    whole guard exists because nobody could tell two promotions of one catalog entity apart.
    A message-only 409 repeats that in miniature.
    """
    from fastapi import FastAPI
    from fastapi.testclient import TestClient

    from api.routes import prioritization as routes
    from core import rbac
    from core.rbac import Role

    table = _FakeTable([_stored("uc-40d7564253", "catuc-harborpoint")])
    with pytest.MonkeyPatch.context() as mp:
        mp.setattr(rbac, "_extract_role", lambda _request: Role.ADMIN)
        mp.setattr(routes, "get_service", lambda: _service(table))
        app = FastAPI(title="t")
        app.include_router(routes.router, prefix="/api/v1")
        resp = TestClient(app).post(
            "/api/v1/prioritization",
            json={"name": "x", "catalog_use_case_id": "catuc-harborpoint"},
        )

    assert resp.status_code == 409, (
        f"expected 409 (the resource already exists), got {resp.status_code}: {resp.text}"
    )
    detail = resp.json()["detail"]
    assert detail["refused_by"] == "catalog-already-promoted"
    assert detail["existing_use_case_ids"] == ["uc-40d7564253"], (
        "the body must name the existing row, or the caller has to go and find it"
    )
    assert detail["catalog_use_case_id"] == "catuc-harborpoint"
    assert table.puts == [], "the refused request still wrote a row"


def test_an_EMPTY_STRING_catalog_id_is_treated_as_absent():
    """`""` is not a catalog entity. Falsy, so the guard skips - same branch as None."""
    table = _FakeTable([_stored("uc-0000000001", None)])
    svc = _service(table)
    uc = svc.create(UseCaseCreate(name="x", catalog_use_case_id=""))
    assert len(table.puts) == 1
    assert not uc.catalog_use_case_id


# ───────────── the reseed case: same entity, DIFFERENT catalog id ─────────────
#
# This is the shape the live duplicates actually have, and the shape every test above
# missed. The id branch cannot see it.


_LIVE_NAME = "AI use-case inventory, intake, and risk tiering"


def test_a_RESEEDED_catalog_id_is_REFUSED_because_the_NAME_still_matches():
    """THE MEASURED CASE, and the one the original guard permitted.

    Stored row carries `uc-17e4657973`; the promotion arriving today carries
    `uc-bc7d6e538f`. The ids differ - the catalog was re-seeded - so an id comparison says
    "not promoted" and writes a second row under the same name.
    """
    table = _FakeTable([_stored("uc-73db50680b", "uc-17e4657973", name=_LIVE_NAME)])
    svc = _service(table)

    with pytest.raises(CatalogAlreadyPromotedError) as exc:
        svc.create(UseCaseCreate(name=_LIVE_NAME, catalog_use_case_id="uc-bc7d6e538f"))

    assert exc.value.existing_ids == ["uc-73db50680b"]
    assert exc.value.matched_on == CatalogAlreadyPromotedError.MATCHED_ON_NAME
    assert table.puts == [], "the reseeded promotion still wrote a second row"


def test_the_refusal_SAYS_the_ids_differ_so_the_caller_does_not_retry():
    """A caller who compares ids, finds them unequal and is told "already promoted" will
    conclude the refusal is wrong. The message has to explain the disagreement."""
    table = _FakeTable([_stored("uc-73db50680b", "uc-17e4657973", name=_LIVE_NAME)])
    with pytest.raises(CatalogAlreadyPromotedError) as exc:
        _service(table).create(
            UseCaseCreate(name=_LIVE_NAME, catalog_use_case_id="uc-bc7d6e538f")
        )
    msg = str(exc.value)
    assert "DIFFERENT catalog id" in msg
    assert "re-seeded" in msg


def test_matched_on_DISTINGUISHES_the_two_identities():
    """Both branches refuse; they must not be indistinguishable to the caller.

    Without this a single constant would satisfy every other assertion in the file.
    """
    by_id = _FakeTable([_stored("uc-1", "catuc-same", name="Whatever")])
    with pytest.raises(CatalogAlreadyPromotedError) as e1:
        _service(by_id).create(UseCaseCreate(name="Other", catalog_use_case_id="catuc-same"))
    assert e1.value.matched_on == CatalogAlreadyPromotedError.MATCHED_ON_CATALOG_ID

    by_name = _FakeTable([_stored("uc-2", "catuc-old", name="Shared label")])
    with pytest.raises(CatalogAlreadyPromotedError) as e2:
        _service(by_name).create(
            UseCaseCreate(name="Shared label", catalog_use_case_id="catuc-new")
        )
    assert e2.value.matched_on == CatalogAlreadyPromotedError.MATCHED_ON_NAME
    assert e1.value.matched_on != e2.value.matched_on


def test_the_name_match_tolerates_CASE_and_WHITESPACE_drift():
    """A re-seeded label differing only in case or spacing is the same entity.

    Both are realistic: the catalog's own seed text is edited by hand between reseeds.
    """
    for variant in (_LIVE_NAME.upper(), f"  {_LIVE_NAME}  ", _LIVE_NAME.replace(" ", "  ")):
        table = _FakeTable([_stored("uc-73db50680b", "uc-17e4657973", name=_LIVE_NAME)])
        with pytest.raises(CatalogAlreadyPromotedError):
            _service(table).create(
                UseCaseCreate(name=variant, catalog_use_case_id="uc-bc7d6e538f")
            )
        assert table.puts == [], f"variant {variant!r} wrote a duplicate row"


def test_promotion_identity_does_NOT_overnormalise():
    """THE OTHER DIRECTION, and it guards a write-refusing value.

    Over-normalising would start merging genuinely different use cases - and the consequence
    is a REFUSED write, not a cosmetic mismatch. Punctuation and words must be preserved.
    """
    from services.prioritization_service import promotion_identity

    assert promotion_identity("A use case") == promotion_identity("  a   USE case ")
    assert promotion_identity("Credit memo drafting") != promotion_identity("Credit memo draft")
    assert promotion_identity("GRC: AI Output Assurance") != promotion_identity(
        "GRC AI Output Assurance"
    ), "stripping punctuation would merge two distinct catalog rows"
    assert promotion_identity(None) == ""


def test_a_HAND_CREATED_use_case_may_reuse_a_name():
    """THE DISCRIMINATING CASE for the name branch, and the reason it is scoped.

    Without this the fix could be "refuse any duplicate name", which would silently change
    the standalone create path - where an operator types a name freely - into one that can
    refuse. The name check runs ONLY for a promotion.
    """
    table = _FakeTable([_stored("uc-0000000001", None, name="Shared label")])
    svc = _service(table)
    uc = svc.create(UseCaseCreate(name="Shared label"))
    assert uc.catalog_use_case_id is None
    assert len(table.puts) == 1, "a hand-created use case was refused for reusing a name"


def test_a_promotion_with_a_GENUINELY_NEW_name_is_permitted():
    """The guard must not refuse everything once the name branch exists."""
    table = _FakeTable([_stored("uc-0000000001", "catuc-abc", name="An existing use case")])
    svc = _service(table)
    uc = svc.create(
        UseCaseCreate(name="A brand new use case", catalog_use_case_id="catuc-different")
    )
    assert uc.catalog_use_case_id == "catuc-different"
    assert len(table.puts) == 1


def test_the_ROUTE_publishes_matched_on():
    """Only a route test can see the body, and `matched_on` is the field a caller acts on."""
    from fastapi import FastAPI
    from fastapi.testclient import TestClient

    from api.routes import prioritization as routes
    from core import rbac
    from core.rbac import Role

    table = _FakeTable([_stored("uc-73db50680b", "uc-17e4657973", name=_LIVE_NAME)])
    with pytest.MonkeyPatch.context() as mp:
        mp.setattr(rbac, "_extract_role", lambda _request: Role.ADMIN)
        mp.setattr(routes, "get_service", lambda: _service(table))
        app = FastAPI(title="t")
        app.include_router(routes.router, prefix="/api/v1")
        resp = TestClient(app).post(
            "/api/v1/prioritization",
            json={"name": _LIVE_NAME, "catalog_use_case_id": "uc-bc7d6e538f"},
        )

    assert resp.status_code == 409, resp.text
    detail = resp.json()["detail"]
    assert detail["matched_on"] == "name", (
        "a caller comparing catalog ids would find them unequal; the body must say the match "
        "was on the name"
    )
    assert detail["existing_use_case_ids"] == ["uc-73db50680b"]
    assert table.puts == []
