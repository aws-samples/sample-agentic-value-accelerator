"""The catalog's domain pick is authored and reproducible, not a lottery.

TWO DEFECTS, ONE SYMPTOM, and they have to be fixed together or neither shows.

  1. `catalog_solution_domain.is_primary` was authored, populated, exported and
     re-imported - and read by NOTHING. `_resolve_relationships` selected the remote id
     and dropped the column, so `_resolve_catalog_context` could not have honoured the
     flag even if it had tried. The route's docstring claimed "primary" for over a month.

  2. Catalog ids came from `uuid.uuid4()` at import, and relationships are resolved
     `ORDER BY id` with callers taking `[0]`. So the ordering was a shuffle with an
     ORDER BY in front of it. Measured 2026-12-07 over six fresh imports: the resolved
     `domains[0]` moved for 67 of 68 catalog use cases, 39-50 changing per trial against
     an exact expectation of 45.3.

WHY (2) MATTERS IN PRODUCTION AND NOT ONLY IN A TEST. The deployed task definition sets no
`DATABASE_URL`, so the relative default resolves against the container CWD, no image layer
carries a database there, and startup seeds a fresh one per task. Several tasks started at
different times held differently-shuffled catalogs, so two identical preseed requests could
resolve different business domains - and different composite scores, because the domain feeds
seven score sub-criteria in `score_preseed`.

FIXING ONLY (1) WOULD HAVE LOOKED LIKE A FIX AND LEFT THE SOLUTION PICK RANDOM, which is why
the determinism tests below are not optional extras: `is_primary` disambiguates domains WITHIN
a solution, and `solutions[0]` is still chosen by id order.
"""
from collections import Counter

import pytest
from sqlalchemy import create_engine
from sqlalchemy.orm import sessionmaker

from core.config import settings
from core.database import Base
import models.catalog_orm as orm  # noqa: F401  (register tables)
from services.seed_importer import run_seed_import, _seed_id_suffix
from services.transformation_value_model_service import CatalogService, pick_primary_domain as _pick_domain


def _fresh_seeded_db():
    """A brand-new in-memory catalog, seeded from the committed seed document.

    One of these stands in for one freshly-started container: same seed file, same
    code, independent database. That is the comparison the determinism tests need -
    reusing a single fixture would compare a database against itself and pass over
    both defects.
    """
    engine = create_engine("sqlite:///:memory:")
    Base.metadata.create_all(engine)
    session = sessionmaker(bind=engine)()
    run_seed_import(session, settings.TRANSFORMATION_SEED_PATH)
    return session


@pytest.fixture()
def two_imports():
    a, b = _fresh_seeded_db(), _fresh_seeded_db()
    try:
        yield a, b
    finally:
        a.close()
        b.close()


# ── determinism: the id is a function of the seed, not of the import ──────────────────

def test_the_suffix_is_a_pure_function_of_slug_and_ref():
    # Same inputs, same answer, across calls. The namespace constant is what makes this
    # hold across MACHINES too, which is the property the deployed fleet needs.
    assert _seed_id_suffix("solutions", "sol-x") == _seed_id_suffix("solutions", "sol-x")
    # The slug is part of the key, so the same ref under two entity types cannot collide.
    assert _seed_id_suffix("solutions", "x") != _seed_id_suffix("business-domains", "x")
    # Shape is unchanged - 10 hex characters, as `uuid4().hex[:10]` produced.
    suffix = _seed_id_suffix("solutions", "sol-x")
    assert len(suffix) == 10
    assert all(c in "0123456789abcdef" for c in suffix)


def test_the_namespace_and_derivation_are_pinned_to_exact_values():
    """A GOLDEN-VALUE PIN, and it is here because the determinism tests cannot catch this.

    They compare two imports running the SAME code, so moving `_SEED_ID_NAMESPACE` leaves
    both agreeing with each other while every id value changes. Mutation confirmed it:
    swapping the namespace constant passed 38 of 38. The property those tests prove is
    "two containers agree", which survives the change; what does not survive is "an id
    minted today still names the same entity tomorrow".

    THAT SECOND PROPERTY IS ABOUT TO BECOME LOAD-BEARING, which is why this is worth a
    gate rather than a comment. Registry rows in DynamoDB carry `catalog_use_case_id`
    pointers into this catalog. Measured 2026-12-07: 0 of 6 currently resolve, precisely
    because the ids were random - so nothing can break today. Once they do resolve,
    changing the namespace silently dangles every one of them again.

    There is no independent population to derive this from - a namespace UUID is an
    arbitrary constant by construction - so an exact pin is the only device available, and
    this repo's rule for that case is to pin the value so a change shows up in a diff.
    """
    import uuid as _uuid
    from services import seed_importer as si

    assert si._SEED_ID_NAMESPACE == _uuid.UUID("6f1a9c4e-5b23-4d7a-9e81-0c3f7a2b5d64")
    # And the DERIVATION, not just the constant: these two were computed from the namespace
    # above, so the pair fails if either the namespace or the key format moves. Pinning only
    # the constant would pass over a change from `f"{slug}:{ref}"` to `f"{ref}:{slug}"`.
    assert _seed_id_suffix("solutions", "sol-x") == "0f4200d2e2"
    assert _seed_id_suffix("business-domains", "bd-y") == "a64f89f38e"


def test_no_ref_degrades_to_random_rather_than_hashing_nothing():
    # A row with no `source_ref` has nothing stable to derive from. The honest degrade is
    # the old random behaviour, NOT a deterministic-looking id that is really a constant -
    # which would collide for every such row.
    assert _seed_id_suffix("solutions", None) != _seed_id_suffix("solutions", None)


def test_two_independent_imports_mint_identical_ids(two_imports):
    a, b = two_imports
    for model in (orm.Solution, orm.BusinessDomain, orm.CatalogUseCase, orm.ValueLever):
        ids_a = sorted(r.id for r in a.query(model).all())
        ids_b = sorted(r.id for r in b.query(model).all())
        # Non-vacuous: an empty seed would make the equality below trivially true, which is
        # how a determinism test passes while proving nothing.
        assert len(ids_a) > 0, f"{model.__name__} seeded nothing"
        assert ids_a == ids_b, f"{model.__name__} ids differ between two fresh imports"


def test_the_resolved_domain_is_identical_across_two_imports(two_imports):
    # THE END-TO-END PROPERTY, and the one that was false. This is the measurement that
    # returned "67 of 68 moved" before the fix: run the real resolver over two independent
    # imports and compare the domain each solution resolves to.
    a, b = two_imports
    svc = CatalogService()
    picks = []
    for db in (a, b):
        out = {}
        for sol in db.query(orm.Solution).all():
            rels = svc.get(db, "solutions", sol.id, with_relationships=True).get("relationships", {})
            domains = rels.get("domains", [])
            out[sol.id] = _pick_domain(domains)["name"] if domains else None
        picks.append(out)
    assert len(picks[0]) > 0
    assert picks[0] == picks[1]


# ── the flag is carried, and consulted ────────────────────────────────────────────────

def test_the_relationship_payload_carries_is_primary(two_imports):
    a, _ = two_imports
    svc = CatalogService()
    seen_key = 0
    cardinality = Counter()
    for sol in a.query(orm.Solution).all():
        rels = svc.get(a, "solutions", sol.id, with_relationships=True).get("relationships", {})
        domains = rels.get("domains", [])
        if not domains:
            continue
        # The key must be PRESENT on a junction that has the column. Its absence is the
        # defect this file exists for, and `.get()` returning None looks identical to
        # "not primary" - so presence is asserted, not just the value.
        for d in domains:
            assert "is_primary" in d, "the junction column was dropped again"
        seen_key += 1
        cardinality[sum(1 for d in domains if d.get("is_primary") is True)] += 1
    assert seen_key > 0, "no solution had any domain, so this test proved nothing"
    # EXACTLY ONE PRIMARY PER SOLUTION over the committed seed. This is what makes
    # `_pick_domain`'s first arm the whole live population; the other two arms are defence
    # against a seed that stops being true, since the column is nullable with no
    # uniqueness constraint and nothing enforces this.
    assert dict(cardinality) == {1: sum(cardinality.values())}, dict(cardinality)


def test_a_relationship_without_the_column_does_not_gain_the_key(two_imports):
    # SCOPED: `catalog_solution_use_case` has no `is_primary`, so a use case's solutions
    # must NOT carry the key. An unconditional key would mean "primary was not set" on a
    # relationship that has no notion of primary - a null that reads as a measurement.
    a, _ = two_imports
    svc = CatalogService()
    checked = 0
    for uc in a.query(orm.CatalogUseCase).all():
        rels = svc.get(a, "use-cases", uc.id, with_relationships=True).get("relationships", {})
        for sol in rels.get("solutions", []):
            assert "is_primary" not in sol
            checked += 1
    assert checked > 0, "no use case had any solution, so this test proved nothing"


# ── _pick_domain's three arms, the empty one being the trap ────────────────────────────

def test_the_primary_wins_over_id_order():
    # `b` sorts after `a`, so a plain `[0]` would take `a`. The flag must beat the order,
    # or nothing here has changed.
    picked = _pick_domain([
        {"id": "a", "name": "first by id", "is_primary": False},
        {"id": "b", "name": "the authored one", "is_primary": True},
    ])
    assert picked["name"] == "the authored one"


@pytest.mark.parametrize("domains", [
    [{"id": "a", "name": "A"}, {"id": "b", "name": "B"}],                      # key absent
    [{"id": "a", "name": "A", "is_primary": None}],                            # never set
    [{"id": "a", "name": "A", "is_primary": False},
     {"id": "b", "name": "B", "is_primary": False}],                           # all false
])
def test_no_primary_falls_back_instead_of_returning_none(domains):
    # THE TRAP THIS DEFENDS, stated because the obvious implementation has it: a filter
    # with no fallback leaves an empty list, `business_domain` becomes None, and that
    # SILENTLY neutralises the seven score sub-criteria `score_preseed` derives from the
    # domain - storing an empty string. A None degrade is WORSE than the arbitrary pick it
    # replaced, because an arbitrary domain still produces a scored row.
    picked = _pick_domain(domains)
    assert picked is not None
    assert picked["id"] == "a"


def test_two_primaries_resolve_deterministically_rather_than_raising():
    # Cannot happen on today's seed (asserted above as {1: n}) and the schema does not
    # prevent it: nullable, no default, no unique constraint. An exception here would turn
    # a seed-data defect into a 500 on a read path.
    picked = _pick_domain([
        {"id": "a", "name": "A", "is_primary": True},
        {"id": "b", "name": "B", "is_primary": True},
    ])
    assert picked["id"] == "a"


def test_only_a_real_true_counts_as_primary():
    # `is True`, not truthiness. A stray `1` or `"yes"` arriving from some other path is a
    # data defect, and treating it as an authored choice would launder it into one.
    picked = _pick_domain([
        {"id": "a", "name": "A", "is_primary": False},
        {"id": "b", "name": "B", "is_primary": 1},
    ])
    assert picked["id"] == "a"
