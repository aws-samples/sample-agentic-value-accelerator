"""The catalog and registered use-case id namespaces must stay disjoint.

THE COLLISION THIS GUARDS AGAINST
---------------------------------
Two independent generators used to mint the same id shape into the same namespace:

  REGISTERED use case  `models/prioritization.py`
      use_case_id: default_factory=lambda: f"uc-{uuid.uuid4().hex[:10]}"
      -> DynamoDB, pk="USECASE#<id>"

  CATALOG use case     `models/transformation_value_model.py` EntitySpec("use-cases")
      id_prefix was "uc", expanded as f"{spec.id_prefix}-{uuid.uuid4().hex[:10]}"
      -> SQL table `catalog_use_case`

`core/use_case_scope.py` UC_ID_RE (`^uc-[0-9a-f]{10}$`) is the platform-wide scope
anchor, derived from the first generator. The second satisfied it too, so the 68
`use_case` entities in the shipped seed were 68 ids that pass the registered-use-case
validator while no `USECASE#<id>` item exists for any of them. The failure mode was
silent by construction: both sides were `uc-` plus 10 lowercase hex, so no amount of
validation could tell a catalog template from a registered use case.

The catalog prefix is now `catuc`. These tests fail if the prefixes are ever reunified -
which is the only thing that could make the collision come back.

Run with:
  PYTHONPATH=src python -m pytest tests/test_catalog_use_case_id_namespace.py
"""

from __future__ import annotations

import pytest
from sqlalchemy import create_engine
from sqlalchemy.orm import sessionmaker

from core.config import settings
from core.database import Base
from core.use_case_scope import UC_ID_RE, is_valid_uc_id
import models.catalog_orm  # noqa: F401  (register tables)
from models.prioritization import UseCase
from models.transformation_value_model import ENTITY_REGISTRY
from services.seed_importer import run_seed_import
from services.transformation_value_model_service import CatalogService

CATALOG_PREFIX = "catuc-"
REGISTERED_PREFIX = "uc-"


@pytest.fixture()
def db():
    engine = create_engine("sqlite:///:memory:")
    Base.metadata.create_all(engine)
    session = sessionmaker(bind=engine)()
    try:
        yield session
    finally:
        session.close()


@pytest.fixture()
def svc():
    return CatalogService()


# ---------------------------------------------------------------------------
# The spec-level contract
# ---------------------------------------------------------------------------


def test_catalog_use_case_spec_prefix_is_catuc():
    """The single source both generators read."""
    assert ENTITY_REGISTRY["use-cases"].id_prefix == "catuc"


def test_no_catalog_entity_type_claims_the_registered_prefix():
    """No OTHER catalog entity type may claim `uc` either.

    The bug was not specific to use cases: any EntitySpec with id_prefix="uc" would
    mint ids that pass UC_ID_RE. This asserts the whole registry stays clear of it.
    """
    offenders = [
        slug for slug, spec in ENTITY_REGISTRY.items() if spec.id_prefix == "uc"
    ]
    assert offenders == [], f"these catalog entity types would collide: {offenders}"


# ---------------------------------------------------------------------------
# Generator A: the catalog service create path
# ---------------------------------------------------------------------------


def test_created_catalog_use_case_gets_catuc_id(db, svc):
    created = svc.create(
        db, "use-cases", {"name": "Namespace guard use case"}, actor="test"
    )
    entity_id = created["id"]

    assert entity_id.startswith(CATALOG_PREFIX), entity_id
    # The load-bearing assertion: a catalog id must NOT satisfy the registered-use-case
    # scope anchor. If this ever passes, the two namespaces have re-merged.
    assert not UC_ID_RE.match(entity_id), (
        f"catalog id {entity_id!r} satisfies UC_ID_RE - the namespaces have re-merged"
    )
    assert not is_valid_uc_id(entity_id)


def test_created_catalog_use_case_id_is_catuc_plus_10_hex(db, svc):
    """Shape is still prefix + 10 lowercase hex, only the prefix changed."""
    created = svc.create(db, "use-cases", {"name": "Shape check"}, actor="test")
    suffix = created["id"][len(CATALOG_PREFIX):]
    assert len(suffix) == 10, created["id"]
    assert all(c in "0123456789abcdef" for c in suffix), created["id"]


def test_catalog_id_is_not_merely_uc_with_extra_chars(db, svc):
    """`catuc-` must not be reachable by UC_ID_RE under any anchoring slip.

    A prefix like `uc2` would still start with `uc`; `catuc` deliberately does not, so
    even an unanchored search for the registered pattern finds nothing.
    """
    created = svc.create(db, "use-cases", {"name": "Anchoring check"}, actor="test")
    assert not created["id"].startswith(REGISTERED_PREFIX)
    assert UC_ID_RE.search(created["id"]) is None


# ---------------------------------------------------------------------------
# Generator B: the seed importer path (the one that shipped 68 colliding ids)
# ---------------------------------------------------------------------------


def test_seeded_catalog_use_cases_all_fail_uc_id_re(db, svc):
    """Every seeded use case - all 68 of them - must be outside the scope namespace."""
    run_seed_import(db, settings.TRANSFORMATION_SEED_PATH)
    items = svc.list(db, "use-cases", limit=1000)
    assert items, "seed produced no use cases; this test would be vacuous"

    colliding = [i["id"] for i in items if is_valid_uc_id(i["id"])]
    assert colliding == [], (
        f"{len(colliding)} seeded catalog ids satisfy UC_ID_RE, e.g. {colliding[:3]}"
    )
    assert all(i["id"].startswith(CATALOG_PREFIX) for i in items)


def test_seeded_junction_rows_point_at_catuc_ids(db):
    """The junctions the migration also had to rewrite.

    A junction still holding a `uc-` id would be both a dangling catalog reference and a
    fake registered-use-case id, so this covers the same invariant one hop out.
    """
    run_seed_import(db, settings.TRANSFORMATION_SEED_PATH)
    for junction, column in (
        (models.catalog_orm.SolutionUseCase, "use_case_id"),
        (models.catalog_orm.UseCaseDataRequirement, "use_case_id"),
        (models.catalog_orm.UseCaseTechnologyRequirement, "use_case_id"),
    ):
        rows = db.query(junction).all()
        assert rows, f"{junction.__tablename__} had no rows; test would be vacuous"
        bad = [
            getattr(r, column)
            for r in rows
            if not str(getattr(r, column)).startswith(CATALOG_PREFIX)
        ]
        assert bad == [], f"{junction.__tablename__}.{column} holds non-catalog ids: {bad[:3]}"


def test_seeded_version_history_points_at_catuc_ids(db):
    """History `entity_id` is a referencing column too, and the migration rewrites it."""
    run_seed_import(db, settings.TRANSFORMATION_SEED_PATH)
    rows = (
        db.query(models.catalog_orm.CatalogVersionHistory)
        .filter(models.catalog_orm.CatalogVersionHistory.entity_type == "use-cases")
        .all()
    )
    assert rows, "no use-case history rows; test would be vacuous"
    assert all(r.entity_id.startswith(CATALOG_PREFIX) for r in rows)
    assert not any(is_valid_uc_id(r.entity_id) for r in rows)


# ---------------------------------------------------------------------------
# The other side of the boundary: the registered generator must NOT drift
# ---------------------------------------------------------------------------


def test_registered_use_case_still_gets_uc_id():
    """The scope anchor is derived from this generator, so it must keep `uc-`.

    Asserted here rather than only in the prioritization tests because the invariant is
    a RELATIONSHIP between two generators: fixing the collision by changing this one
    would silently break every `uc-` scope key already stored in DynamoDB and tagged
    onto live AWS resources.
    """
    uc = UseCase(name="Registered use case")
    assert uc.use_case_id.startswith(REGISTERED_PREFIX)
    assert UC_ID_RE.match(uc.use_case_id), uc.use_case_id
    assert is_valid_uc_id(uc.use_case_id)


def test_the_two_generators_cannot_produce_the_same_id(db, svc):
    """The end-to-end property: disjoint, in both directions."""
    catalog_id = svc.create(db, "use-cases", {"name": "Disjointness"}, actor="test")["id"]
    registered_id = UseCase(name="Disjointness").use_case_id

    assert catalog_id != registered_id
    # A registered id is a valid scope anchor; a catalog id never is.
    assert is_valid_uc_id(registered_id)
    assert not is_valid_uc_id(catalog_id)
    # And neither prefix is a prefix of the other.
    assert not catalog_id.startswith(REGISTERED_PREFIX)
    assert not registered_id.startswith(CATALOG_PREFIX)
