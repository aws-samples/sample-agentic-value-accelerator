#!/usr/bin/env python
"""Migration 002: rewrite catalog use-case ids from `uc-` to `catuc-`.

WHY THIS EXISTS
---------------
Two id generators were minting the same shape into the same namespace:

  REGISTERED use case  `models/prioritization.py`
      use_case_id: default_factory=lambda: f"uc-{uuid.uuid4().hex[:10]}"
      stored in DynamoDB under pk="USECASE#<id>"

  CATALOG use case     `models/transformation_value_model.py` EntitySpec("use-cases")
      id_prefix was "uc", expanded by BOTH
      `services/transformation_value_model_service.create` and
      `services/seed_importer.import_document` as
      f"{spec.id_prefix}-{uuid.uuid4().hex[:10]}"
      stored in the SQL table `catalog_use_case`

`core/use_case_scope.py` defines the platform-wide scope anchor:

    UC_ID_RE = re.compile(r"^uc-[0-9a-f]{10}$")

Both generators produced ids that satisfy it. The shipped
`src/data/transformation_value_model/seed.json` carries 68 `use_case` entities and
`TRANSFORMATION_SEED_ON_STARTUP` defaults True, so a stock install holds 68 ids that
pass UC_ID_RE and have NO corresponding `USECASE#<id>` DynamoDB item. Any surface that
validated an id with `is_valid_uc_id()` and then treated it as a registered-use-case
anchor would have accepted all 68 - silently, because the two were byte-identical in
shape. The fix is a distinct prefix rather than a validation rule precisely because no
validation rule could have told them apart.

The generator now emits `catuc-<10hex>`, which fails UC_ID_RE on its first three
characters. This migration brings already-persisted rows into line.

WHY A RE-SEED IS NOT A SUBSTITUTE
---------------------------------
`seed_importer.import_document` is called with persist_source_ref=True and
idempotent=True for the shipped seed. Its first act per row is:

    existing = db.query(spec.orm).filter(spec.orm.source_ref == ref).first()
    if existing is not None:   # -> reuse existing.id, skip

`catalog_use_case` carries UniqueConstraint("source_ref"), so every seeded row is found
by its natural key and SKIPPED, keeping its original `uc-` id. A re-seed is therefore a
no-op on ids. Additionally, startup import is gated behind the `seed_applied` latch in
`catalog_meta`. This migration is mandatory; it is not an optimisation.

WHAT IS REWRITTEN (every column that holds a catalog use-case id)
-----------------------------------------------------------------
  catalog_use_case.id                                   primary key
  catalog_solution_use_case.use_case_id                 junction (SolutionUseCase)
  catalog_use_case_data_requirement.use_case_id         junction
  catalog_use_case_technology_requirement.use_case_id   junction
  catalog_version_history.entity_id                     WHERE entity_type='use-cases'
  catalog_version_history.snapshot -> JSON key "id"     WHERE entity_type='use-cases'

The junction columns are plain String with no DDL-level ForeignKey, so there is no
constraint-ordering hazard; everything still runs inside ONE transaction so a failure
anywhere leaves the database untouched.

The history `snapshot` is a JSON text blob that embeds the row's own id
(`{"id": "uc-04fda1c001", ...}`). It is rewritten key-wise after a `json.loads`, never
by a blind string replace - a global "uc-" -> "catuc-" substitution over free text would
corrupt any description that happens to contain those characters.

WHAT IS DELIBERATELY NOT TOUCHED
--------------------------------
`catalog_version_history.changed_fields` records {field: {from, to}} and `id` is never a
mutable field, so it cannot contain one.

The DynamoDB prioritization attribute `catalog_use_case_id` (see
`models/prioritization.py`) is a cross-store reference INTO this table and lives in
DynamoDB, not SQL, so it is out of this migration's scope. Per the long-standing note on
that field, live records have it empty. If any record ever sets it, that value needs the
same `uc-` -> `catuc-` rewrite; this script's `--report-only` output tells you the
suffixes to look for.

IDEMPOTENCY
-----------
Every statement is scoped by `LIKE 'uc-%'`. `LIKE` is anchored at the start, so a row
already rewritten to `catuc-...` does not match and a second run reports zero changes.
Re-running is safe.

HOW TO RUN
----------
From the backend package directory (`platform/control_plane/backend`):

    PYTHONPATH=src python migrations/002_catalog_use_case_id_prefix.py --dry-run
    PYTHONPATH=src python migrations/002_catalog_use_case_id_prefix.py

`--dry-run` executes every statement inside the transaction, prints the row counts it
would change, then rolls back. Run it first.

The target database is `settings.DATABASE_URL` (the same resolution the app uses, so it
honours `.env`), overridable with `--database-url`. Against the Docker stack, run it in
the backend container so it reaches the same database file/instance:

    docker compose exec backend python migrations/002_catalog_use_case_id_prefix.py

Exit status is 0 on success (including a no-op re-run) and 1 on any failure.
"""

from __future__ import annotations

import argparse
import json
import logging
import os
import sys

from sqlalchemy import create_engine, inspect, text

logger = logging.getLogger("migration.002")

OLD_PREFIX = "uc-"
NEW_PREFIX = "catuc-"

#: The entity_type slug the catalog registry uses for use cases, used to scope the
#: shared `catalog_version_history` table so no other entity type is touched.
HISTORY_ENTITY_TYPE = "use-cases"

#: (table, id-bearing column) for every plain id column. `catalog_use_case.id` is the
#: primary key; the rest are junction columns. Order is irrelevant (no DDL FKs) but is
#: kept primary-key-first so the printed report reads top-down.
ID_COLUMNS = [
    ("catalog_use_case", "id"),
    ("catalog_solution_use_case", "use_case_id"),
    ("catalog_use_case_data_requirement", "use_case_id"),
    ("catalog_use_case_technology_requirement", "use_case_id"),
]


def _resolve_database_url(explicit: str | None) -> str:
    if explicit:
        return explicit
    # Import lazily: this lets `--database-url` work even where the app settings cannot
    # be constructed (missing .env), which is the common case for a one-off migration.
    sys.path.insert(0, os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "src"))
    from core.config import settings  # noqa: PLC0415

    return settings.DATABASE_URL


def _check_collisions(conn) -> list[str]:
    """Return ids that cannot be rewritten because the target id already exists.

    uuid4 makes this essentially impossible, but a bare IntegrityError on a primary key
    is a terrible thing to hand an operator mid-migration, so it is detected up front
    with a message that names the offending rows.
    """
    rows = conn.execute(
        text(
            "SELECT id FROM catalog_use_case WHERE id LIKE :old "
            "AND (:new_prefix || substr(id, :cut)) IN (SELECT id FROM catalog_use_case)"
        ),
        {"old": OLD_PREFIX + "%", "new_prefix": NEW_PREFIX, "cut": len(OLD_PREFIX) + 1},
    ).fetchall()
    return [r[0] for r in rows]


def _rewrite_id_column(conn, table: str, column: str) -> int:
    """`uc-<suffix>` -> `catuc-<suffix>`, preserving the hex suffix.

    Preserving the suffix is what keeps the junctions consistent with the primary key
    without needing a mapping table: a junction row pointing at `uc-X` becomes
    `catuc-X`, which is exactly what that row's primary key became.
    """
    result = conn.execute(
        text(
            f"UPDATE {table} SET {column} = :new_prefix || substr({column}, :cut) "  # noqa: S608
            f"WHERE {column} LIKE :old"
        ),
        {"new_prefix": NEW_PREFIX, "cut": len(OLD_PREFIX) + 1, "old": OLD_PREFIX + "%"},
    )
    return result.rowcount or 0


def _rewrite_history_entity_id(conn) -> int:
    result = conn.execute(
        text(
            "UPDATE catalog_version_history "
            "SET entity_id = :new_prefix || substr(entity_id, :cut) "
            "WHERE entity_type = :etype AND entity_id LIKE :old"
        ),
        {
            "new_prefix": NEW_PREFIX,
            "cut": len(OLD_PREFIX) + 1,
            "etype": HISTORY_ENTITY_TYPE,
            "old": OLD_PREFIX + "%",
        },
    )
    return result.rowcount or 0


def _rewrite_history_snapshots(conn) -> int:
    """Rewrite the `id` key inside each use-case history snapshot.

    JSON-aware on purpose. The snapshot is the full row state as text, so a blind
    substring replace would also hit the characters "uc-" anywhere in a name or
    description. Only the top-level "id" key is touched, and only when it still carries
    the old prefix - which is also what makes this idempotent.
    """
    rows = conn.execute(
        text(
            "SELECT id, snapshot FROM catalog_version_history "
            "WHERE entity_type = :etype AND snapshot IS NOT NULL"
        ),
        {"etype": HISTORY_ENTITY_TYPE},
    ).fetchall()

    changed = 0
    for history_id, snapshot_text in rows:
        try:
            snapshot = json.loads(snapshot_text)
        except (TypeError, ValueError):
            logger.warning(
                "history row %s has an unparseable snapshot; left untouched", history_id
            )
            continue
        if not isinstance(snapshot, dict):
            continue
        current = snapshot.get("id")
        if not isinstance(current, str) or not current.startswith(OLD_PREFIX):
            continue
        snapshot["id"] = NEW_PREFIX + current[len(OLD_PREFIX):]
        conn.execute(
            text("UPDATE catalog_version_history SET snapshot = :snap WHERE id = :hid"),
            {"snap": json.dumps(snapshot, default=str), "hid": history_id},
        )
        changed += 1
    return changed


def run(database_url: str, *, dry_run: bool = False) -> int:
    """Apply the migration in one transaction. Returns the total rows changed."""
    engine = create_engine(database_url)
    inspector = inspect(engine)

    present = {t for t, _ in ID_COLUMNS if inspector.has_table(t)}
    if "catalog_use_case" not in present:
        logger.info(
            "catalog_use_case does not exist in %s - nothing to migrate "
            "(a fresh database will be created with catuc- ids).",
            engine.url.render_as_string(hide_password=True),
        )
        return 0

    total = 0
    # ONE transaction: engine.begin() commits on clean exit, rolls back on any raise.
    with engine.begin() as conn:
        collisions = _check_collisions(conn)
        if collisions:
            raise RuntimeError(
                "refusing to migrate: rewriting would collide with existing ids: "
                + ", ".join(collisions)
            )

        for table, column in ID_COLUMNS:
            if table not in present:
                logger.info("%-46s (table absent, skipped)", f"{table}.{column}")
                continue
            n = _rewrite_id_column(conn, table, column)
            total += n
            logger.info("%-46s %5d rows", f"{table}.{column}", n)

        if inspector.has_table("catalog_version_history"):
            n = _rewrite_history_entity_id(conn)
            total += n
            logger.info("%-46s %5d rows", "catalog_version_history.entity_id", n)
            n = _rewrite_history_snapshots(conn)
            total += n
            logger.info("%-46s %5d rows", "catalog_version_history.snapshot[id]", n)

        if dry_run:
            # Raising is the only way to roll back an engine.begin() block, so use a
            # sentinel and swallow it below.
            raise _DryRun(total)

    return total


class _DryRun(Exception):
    def __init__(self, total: int):
        super().__init__(total)
        self.total = total


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        description="Rewrite catalog use-case ids from uc- to catuc-.",
    )
    parser.add_argument(
        "--dry-run",
        action="store_true",
        help="run every statement, print the counts, then roll back",
    )
    parser.add_argument(
        "--database-url",
        default=None,
        help="override settings.DATABASE_URL",
    )
    args = parser.parse_args(argv)

    logging.basicConfig(level=logging.INFO, format="%(message)s")

    try:
        url = _resolve_database_url(args.database_url)
    except Exception as exc:  # pragma: no cover - config failure path
        logger.error("could not resolve DATABASE_URL: %s", exc)
        logger.error("pass --database-url explicitly")
        return 1

    safe_url = create_engine(url).url.render_as_string(hide_password=True)
    logger.info("migration 002: uc- -> catuc- on %s", safe_url)
    logger.info("mode: %s", "DRY RUN (rolled back)" if args.dry_run else "APPLY")
    logger.info("-" * 60)

    try:
        total = run(url, dry_run=args.dry_run)
    except _DryRun as dr:
        logger.info("-" * 60)
        logger.info("dry run complete: %d rows WOULD change. Rolled back.", dr.total)
        return 0
    except Exception as exc:
        logger.error("-" * 60)
        logger.error("migration FAILED, transaction rolled back: %s", exc)
        return 1

    logger.info("-" * 60)
    if total == 0:
        logger.info("nothing to do - already migrated (safe to re-run).")
    else:
        logger.info("migration complete: %d rows changed.", total)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
