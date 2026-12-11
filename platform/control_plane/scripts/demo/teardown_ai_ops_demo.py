#!/usr/bin/env python3
"""Delete exactly and only the records seeded by seed_ai_ops_demo.py.

WHY THIS USES DynamoDB DIRECTLY
  There is no DELETE route for incidents, changes or SLA targets. The only DELETE
  in the operations router is /alerts/silences/{id}, which this script never
  touches. So teardown has to call delete_item with the exact pk/sk. The pk/sk it
  passes are read back off the row itself rather than reconstructed from the
  record body - a reconstructed sk that is off by one microsecond of isoformat
  would silently delete nothing and report success.

WHAT IT WILL TOUCH
  It DELETES from only these three partitions: INCIDENT, CHANGE, SLA.
  It additionally READS one more, ALERT_SILENCE, and only to count the rows in
  it. That read is deliberate: the count is printed before and after as evidence
  that the teardown stayed inside its own three partitions. The previous wording
  here - "never queries, reads or writes any other pk" - was false about this
  file's own behaviour on the "queries, reads" limb while being true on "writes".
  The distinction matters, because a reader who believed the strong claim and
  then found the Query would have no way to tell which of the two was the bug.

WHAT COUNTS AS DELETABLE
  A row is deleted only if BOTH hold:
    1. its human-visible name starts with "[DEMO] " (incident.title,
       change.title, sla.name), AND
    2. the literal token AVA-DEMO-SEED: appears in the marker field
       (incident tags / change notes / sla description).
  Anything failing either test is SKIPPED and counted, and the count is printed.
  Requiring both conditions is the conservative direction: a row satisfying only
  one is treated as somebody's real record and left alone.

CACHE CAVEAT
  This writes to DynamoDB from a process that is not the uvicorn worker, so the
  service's in-process TTL cache is not invalidated. After teardown the API can
  keep serving the pre-teardown numbers for up to its TTL - 30s for incidents,
  60s for changes, 300s for SLA and for metrics/summary. The DynamoDB counts this
  script prints are authoritative immediately; the API catches up when the TTL
  expires.

USAGE
  Dry run is the DEFAULT.
    docker compose exec -T backend python - < teardown_ai_ops_demo.py
    docker compose exec -T backend python - --yes < teardown_ai_ops_demo.py
  Safe to run twice: the second run finds nothing marked and deletes nothing.
"""

from __future__ import annotations

import argparse
import json
import sys

MARKER = "AVA-DEMO-SEED"
TITLE_PREFIX = "[DEMO] "

PK_INCIDENT = "INCIDENT"
PK_CHANGE = "CHANGE"
PK_SLA = "SLA"

# Partitions this script is allowed to look at, with the field carrying the
# human-visible name and the field(s) carrying the marker token.
IN_SCOPE = [
    (PK_INCIDENT, "title", ("tags",)),
    (PK_CHANGE, "title", ("notes",)),
    (PK_SLA, "name", ("description",)),
]

# Read-only, purely as evidence that teardown did not touch it.
WITNESS_PK = "ALERT_SILENCE"


# ---------------------------------------------------------------------------
# Marker helpers - kept byte-identical in intent to seed_ai_ops_demo.py. The two
# scripts are piped into the container over stdin separately, so neither can
# import a shared module.
# ---------------------------------------------------------------------------


def marked_slug(record: dict, name_field: str, marker_fields: tuple):
    name = record.get(name_field) or ""
    if not name.startswith(TITLE_PREFIX):
        return None
    haystack = []
    for field in marker_fields:
        value = record.get(field)
        if isinstance(value, list):
            haystack.extend(str(v) for v in value)
        elif value is not None:
            haystack.append(str(value))
    for candidate in haystack:
        idx = candidate.find(MARKER + ":")
        if idx == -1:
            continue
        slug = ""
        for ch in candidate[idx + len(MARKER) + 1 :]:
            if ch.isalnum() or ch in "-_":
                slug += ch
            else:
                break
        if slug:
            return slug
    return None


def resolve_store():
    """Table name and region from the backend's OWN settings, never hardcoded."""
    from core import region_config  # type: ignore
    from core.config import settings  # type: ignore

    return settings.GOVERN_OPERATIONS_TABLE_NAME, region_config.table_region("GOVERN_OPERATIONS")


def read_partition(table, pk: str):
    from boto3.dynamodb.conditions import Key  # type: ignore

    items, kwargs = [], {"KeyConditionExpression": Key("pk").eq(pk)}
    while True:
        resp = table.query(**kwargs)
        items.extend(resp.get("Items", []))
        if "LastEvaluatedKey" not in resp:
            return items
        kwargs["ExclusiveStartKey"] = resp["LastEvaluatedKey"]


def main() -> int:
    ap = argparse.ArgumentParser(
        description="Delete only the [DEMO]-marked AI Ops records seeded by seed_ai_ops_demo.py."
    )
    ap.add_argument("--yes", action="store_true", help="Actually delete. Default is dry-run.")
    ap.add_argument("--dry-run", action="store_true", help="Explicitly request the default.")
    args = ap.parse_args()

    delete = args.yes and not args.dry_run
    mode = "DELETE" if delete else "DRY-RUN"
    if args.dry_run and args.yes:
        print("--dry-run and --yes both given; --dry-run wins. Nothing will be deleted.")

    table_name, region = resolve_store()
    import boto3  # type: ignore

    table = boto3.resource("dynamodb", region_name=region).Table(table_name)

    print("=" * 78)
    print(f"AVA AI Ops demo teardown - mode {mode}")
    print("=" * 78)
    print(f"  ops table         : {table_name}")
    print(f"  region (resolved) : {region}   <- from region_config.table_region, not hardcoded")
    print(f"  in-scope pks      : {', '.join(pk for pk, _, _ in IN_SCOPE)}")
    print(f"  requires          : name starts '{TITLE_PREFIX.strip()}' AND token {MARKER}:<slug>")
    print()

    witness_before = len(read_partition(table, WITNESS_PK))
    print(f"witness: {WITNESS_PK} partition holds {witness_before} row(s) before teardown.")
    # This used to claim the script "never queries" this partition. It does - the line
    # directly above is a Query against it, and the count being printed is the proof. The
    # true and useful statement is the one about WRITES: ALERT_SILENCE is never written or
    # deleted, it is only counted, which is what makes it usable as a witness that the
    # teardown stayed inside its own three partitions.
    print("this script READS that partition (the count above is that read) but never")
    print("writes or deletes it; it is a witness, so re-run after teardown and the count")
    print("must be unchanged.")
    print()

    to_delete = []
    skipped_total = 0
    skipped_detail = {}

    for pk, name_field, marker_fields in IN_SCOPE:
        rows = read_partition(table, pk)
        marked, skipped = [], []
        for item in rows:
            try:
                record = json.loads(item["data"])
            except Exception:
                skipped.append((item.get("sk"), "<unparseable data blob>"))
                continue
            slug = marked_slug(record, name_field, marker_fields)
            if slug:
                marked.append((item["pk"], item["sk"], record.get("id"), slug, record.get(name_field)))
            else:
                skipped.append((item.get("sk"), record.get(name_field) or "<no name>"))
        skipped_total += len(skipped)
        skipped_detail[pk] = skipped
        to_delete.extend(marked)

        print(f"[{pk}] {len(rows)} row(s): {len(marked)} marked, {len(skipped)} NOT marked")
        for _pk, sk, rid, slug, name in marked:
            print(f"    DELETE pk={_pk!r} sk={sk!r}")
            print(f"           id={rid} slug={slug}")
            print(f"           name={name}")
        for sk, name in skipped:
            print(f"    SKIP   sk={sk!r}  (no demo marker)  name={name}")
        print()

    print("-" * 78)
    print(f"{len(to_delete)} row(s) to delete; {skipped_total} unmarked row(s) skipped "
          f"across the in-scope partitions.")
    for pk, skipped in skipped_detail.items():
        if skipped:
            print(f"  skipped in {pk}: {len(skipped)} - left untouched because they carry no "
                  f"{MARKER} marker.")
    print("-" * 78)
    print()

    if not to_delete:
        print("nothing marked - nothing to do. (This is also what a second run looks like.)")
        print(f"witness: {WITNESS_PK} still holds {len(read_partition(table, WITNESS_PK))} row(s).")
        return 0

    if not delete:
        print("DRY-RUN: nothing was deleted. Re-run with --yes to delete the rows listed above.")
        return 0

    deleted = 0
    for pk, sk, rid, slug, name in to_delete:
        table.delete_item(Key={"pk": pk, "sk": sk})
        deleted += 1
        print(f"deleted {pk}/{sk}  (id={rid}, slug={slug})")
    print()
    print(f"deleted {deleted} row(s).")
    print()

    print("verification (authoritative, straight from DynamoDB):")
    for pk, name_field, marker_fields in IN_SCOPE:
        rows = read_partition(table, pk)
        still = sum(
            1
            for it in rows
            if "data" in it and marked_slug(json.loads(it["data"]), name_field, marker_fields)
        )
        print(f"  {pk}: {len(rows)} row(s) remain, {still} still marked")
    witness_after = len(read_partition(table, WITNESS_PK))
    print(f"  {WITNESS_PK}: {witness_before} before -> {witness_after} after "
          f"({'UNCHANGED' if witness_before == witness_after else 'CHANGED - INVESTIGATE'})")
    print()
    print("NOTE: the API may serve pre-teardown numbers for up to 300s (metrics and SLA")
    print("caches). The counts above are the store, and they are current now.")
    return 0


if __name__ == "__main__":
    sys.exit(main())
