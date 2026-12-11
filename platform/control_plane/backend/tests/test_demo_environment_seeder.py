"""Gates on `scripts/demo/seed_demo_environment.py`.

WHY THESE FOUR PROPERTIES AND NOT A HAPPY-PATH TEST
    A demo seeder fails in ways that look like success, so each test here pins a
    failure that has already happened somewhere in this codebase:

      1. BOTH markers on every row. Six incidents once shipped badged
         `Live (dynamodb)` with `[DEMO]` buried in a clamped title. One marker is
         not enough - the classifier needs the token, and teardown needs the
         prefix, and a row carrying only one must classify as NOT ours.
      2. Idempotency on slug identity. The ids are server-generated, so the slug
         is the only stable handle. A second run that re-posts is a duplicate
         generator.
      3. Teardown removes everything the seeder adds. A seeder without a working
         teardown is a trap, and the marker fields differ per record type, so a
         teardown that matched on the wrong field would delete nothing and report
         success.
      4. An unresolvable control id is REJECTED, not written. The attestation
         route validates `framework_id` and NOT `control_id`, so an invented id
         is accepted, stored, returned by GET, and counted into
         `auto_detected_count` while rendering as no row anywhere. Ten of the 52
         stored attestations are exactly that. This is the gate the route does
         not have.

    Plus two the doctrine demands directly: a seeded attestation must never be
    written `auto_detected=True` (existence is not coverage), and the status
    spread must not be uniformly `pass`.

No AWS and no HTTP: the store is a dict-backed fake and the API is recorded
rather than called, so these run in the normal suite.
"""

from __future__ import annotations

import importlib.util
import json
import sys
from pathlib import Path

import pytest

BACKEND_SRC = Path(__file__).resolve().parents[1] / "src"
DEMO_DIR = Path(__file__).resolve().parents[2] / "scripts" / "demo"


@pytest.fixture(scope="module")
def seeder():
    """Import the seeder as a module.

    It lives outside the backend package and imports `seed_ai_ops_demo` from its
    own directory plus `core.*` from the backend, so both paths go on sys.path
    exactly as the script does for itself.
    """
    for p in (str(BACKEND_SRC), str(DEMO_DIR)):
        if p not in sys.path:
            sys.path.insert(0, p)
    spec = importlib.util.spec_from_file_location(
        "seed_demo_environment", DEMO_DIR / "seed_demo_environment.py"
    )
    module = importlib.util.module_from_spec(spec)
    # Registered BEFORE exec: the script uses `from __future__ import
    # annotations`, so @dataclass resolves its field annotations lazily through
    # `sys.modules[cls.__module__].__dict__`. An unregistered module makes that
    # lookup return None and every dataclass in the file raises at first use.
    sys.modules[spec.name] = module
    spec.loader.exec_module(module)
    return module


# ---------------------------------------------------------------------------
# Fakes
# ---------------------------------------------------------------------------
class FakeTable:
    """A DynamoDB Table stand-in over a {(pk, sk): item} dict.

    `query` ignores the KeyConditionExpression's structure and filters on the pk
    the fixture recorded, which is enough: every read in the seeder is a
    single-partition query.
    """

    def __init__(self):
        self.items: dict[tuple[str, str], dict] = {}
        self.deleted: list[tuple[str, str]] = []
        self._pk_filter = None

    # -- the seeder's read path --
    def query(self, **kwargs):
        cond = kwargs["KeyConditionExpression"]
        pk = cond._values[1]  # boto3 Key('pk').eq(<value>)
        rows = [v for (p, _s), v in sorted(self.items.items()) if p == pk]
        return {"Items": rows}

    def delete_item(self, Key):  # noqa: N803 - boto3 spelling
        key = (Key["pk"], Key["sk"])
        self.deleted.append(key)
        self.items.pop(key, None)

    # -- helpers the fake API uses to emulate a service write --
    def put_flat(self, pk: str, sk: str, record: dict):
        item = dict(record)
        item["pk"], item["sk"] = pk, sk
        self.items[(pk, sk)] = item

    def put_blob(self, pk: str, sk: str, record: dict):
        self.items[(pk, sk)] = {
            "pk": pk,
            "sk": sk,
            "id": record.get("id"),
            "data": json.dumps(record),
        }


class FakeApi:
    """Records every call and emulates the service's own storage shape.

    Emulating the shape matters. The compliance service stores an attestation's
    fields FLAT on the item while the operations and audit services store the
    whole model as a JSON string in `data`. A fake that used one shape for both
    would let a teardown bug through.
    """

    def __init__(self, tables: dict):
        self.tables = tables
        self.calls: list[tuple[str, str, dict]] = []
        self._n = 0

    def _next_id(self, prefix: str) -> str:
        self._n += 1
        return f"{prefix}-{self._n:012d}"

    def put(self, path: str, body: dict):
        self.calls.append(("PUT", path, body))
        _, _, _, _, fw, _, ctl = path.split("/")
        record = dict(body)
        record.update({"control_id": ctl, "framework_id": fw,
                       "updated_by": "ava-demo-seeder@example.invalid"})
        record.setdefault("auto_detected", False)
        self.tables["GOVERN_COMPLIANCE"].put_flat(f"COMPLIANCE#{fw}", ctl, record)
        return record

    def post(self, path: str, body: dict):
        self.calls.append(("POST", path, body))
        record = dict(body)
        if path.endswith("/audit/events"):
            record["id"] = self._next_id("ae")
            record["ts"] = f"2026-10-26T12:00:{self._n:02d}"
            self.tables["GOVERN_AUDIT"].put_blob(
                "AUDIT", f"{record['ts']}#{record['id']}", record
            )
        elif path.endswith("/alerts/rules"):
            record["id"] = self._next_id("ar")
            self.tables["GOVERN_OPERATIONS"].put_blob(
                "ALERT_RULE", record["id"], record
            )
        else:  # pragma: no cover - the seeder posts nowhere else
            raise AssertionError(f"unexpected POST {path}")
        return record


@pytest.fixture
def ctx(seeder):
    """A write-mode Ctx wired to fakes, with no AWS and no HTTP anywhere."""
    tables = {k: FakeTable() for k in seeder.TABLE_KEYS}
    api = FakeApi(tables)
    c = seeder.Ctx(
        base_url="http://localhost:8000",
        user_email="ava-demo-seeder@example.invalid",
        write=True,
        tier1="us-east-2",
    )
    c._tables = tables
    c.api = lambda: api
    c.api_obj = api
    c.tables = tables
    return c


def _stages(seeder, ctx):
    return {
        "compliance": seeder.compliance_stage(ctx),
        "audit": seeder.audit_stage(ctx),
        "alerts": seeder.alerts_stage(ctx),
    }


# ---------------------------------------------------------------------------
# 1. BOTH markers on every seeded row
# ---------------------------------------------------------------------------
# (name field, marker fields, the table the rows land in, the pk)
MARKER_SHAPES = {
    "compliance": ("notes", ("notes", "owner"), "GOVERN_COMPLIANCE", "COMPLIANCE#hkma-art"),
    "audit": ("summary", ("evidence", "decision_context"), "GOVERN_AUDIT", "AUDIT"),
    "alerts": ("name", ("description",), "GOVERN_OPERATIONS", "ALERT_RULE"),
}


@pytest.mark.parametrize("stage_name", sorted(MARKER_SHAPES))
def test_every_seeded_row_carries_both_markers(seeder, ctx, stage_name):
    name_field, marker_fields, table_key, pk = MARKER_SHAPES[stage_name]
    stage = _stages(seeder, ctx)[stage_name]

    assert stage.impl(ctx, stage) == 0

    rows = seeder.read_partition(ctx.tables[table_key], pk)
    assert rows, "the stage wrote nothing, so the marker assertion proves nothing"
    assert len(rows) == len(stage.rows)

    seen_slugs = set()
    for item in rows:
        record = seeder.record_of(item)

        # PREFIX: present on the human-visible field.
        assert str(record[name_field]).startswith(seeder.TITLE_PREFIX), (
            f"{stage_name}: {name_field} does not start with {seeder.TITLE_PREFIX!r}"
        )

        # TOKEN: present in a marker field, carrying a slug.
        slug = seeder.marked_slug(record, name_field, marker_fields)
        assert slug, f"{stage_name}: no {seeder.MARKER} token found"
        seen_slugs.add(slug)

        # And BOTH are required, not either. Strip the prefix and the row must
        # stop classifying as ours even though the token is untouched.
        without_prefix = dict(record)
        without_prefix[name_field] = str(record[name_field])[len(seeder.TITLE_PREFIX):]
        assert seeder.marked_slug(without_prefix, name_field, marker_fields) is None, (
            f"{stage_name}: a row with the prefix edited away still classified as "
            "seeded - that is the defect where [DEMO] rows render under a Live badge"
        )

        # Remove the token and it must also stop classifying, prefix intact.
        without_token = dict(record)
        for f in marker_fields:
            if f in without_token and without_token[f] is not None:
                without_token[f] = str(without_token[f]).replace(seeder.MARKER, "REDACTED")
        assert seeder.marked_slug(without_token, name_field, marker_fields) is None

    assert seen_slugs == {s["slug"] for s in stage.rows}


def test_marker_fields_are_independent_of_each_other(seeder):
    """The prefix field and at least one token field must be separable.

    If both markers could only ever live in one field, "requires BOTH" would be
    one condition wearing two hats, and a single careless edit would clear the
    row's provenance entirely.
    """
    for stage_name, (name_field, marker_fields, _t, _pk) in MARKER_SHAPES.items():
        assert any(f != name_field for f in marker_fields), (
            f"{stage_name}: every marker field is the name field, so the two "
            "conditions are not independent"
        )


# ---------------------------------------------------------------------------
# 2. Idempotency on slug identity
# ---------------------------------------------------------------------------
@pytest.mark.parametrize("stage_name", sorted(MARKER_SHAPES))
def test_second_run_is_a_no_op_on_slug_identity(seeder, ctx, stage_name):
    _n, _m, table_key, pk = MARKER_SHAPES[stage_name]
    stage = _stages(seeder, ctx)[stage_name]

    assert stage.impl(ctx, stage) == 0
    after_first = len(seeder.read_partition(ctx.tables[table_key], pk))
    calls_after_first = len(ctx.api_obj.calls)
    assert after_first == len(stage.rows)

    # Second run, same ctx, same store.
    assert stage.impl(ctx, stage) == 0
    assert len(seeder.read_partition(ctx.tables[table_key], pk)) == after_first, (
        f"{stage_name}: a second run changed the row count - the slug is not "
        "being used as identity"
    )
    assert len(ctx.api_obj.calls) == calls_after_first, (
        f"{stage_name}: a second run issued more writes; the ids are "
        "server-generated so re-posting silently duplicates"
    )


# ---------------------------------------------------------------------------
# 3. Teardown removes everything the seeder adds - and nothing else
# ---------------------------------------------------------------------------
@pytest.mark.parametrize("stage_name", sorted(MARKER_SHAPES))
def test_teardown_removes_everything_the_seeder_adds(seeder, ctx, stage_name):
    _n, _m, table_key, pk = MARKER_SHAPES[stage_name]
    stage = _stages(seeder, ctx)[stage_name]
    table = ctx.tables[table_key]

    # A row that is NOT ours, in the same partition. Paired with the absence
    # assertion below: proving the marked rows left is only half the claim.
    if stage_name == "compliance":
        table.put_flat(pk, "HKMA-R-4.2", {
            "control_id": "HKMA-R-4.2", "framework_id": "hkma-art", "status": "fail",
            "notes": "Auto-detected from cloudwatch: no AI namespace alarm exists.",
            "owner": None, "auto_detected": True,
        })
    elif stage_name == "audit":
        table.put_blob(pk, "2026-01-01T00:00:00#ae-real", {
            "id": "ae-real", "category": "approval", "actor": "reviewer@bank.example",
            "summary": "Backfilled decision", "action": "approve",
            "evidence": None, "decision_context": "A real audit row.",
        })
    else:
        table.put_blob(pk, "ar-real", {
            "id": "ar-real", "name": "Operator authored rule",
            "description": "Not seeded by anything.",
        })
    foreign_keys = set(table.items)

    assert stage.impl(ctx, stage) == 0
    assert len(table.items) == len(stage.rows) + len(foreign_keys)

    assert stage.teardown(ctx, stage) == 0

    # PRESENCE: the unmarked row survived, by its exact key.
    assert set(table.items) == foreign_keys, (
        "teardown removed a row it did not write, or left one it did"
    )
    # ABSENCE: nothing demo-marked is left.
    remaining = [
        seeder.marked_slug(seeder.record_of(i), _n, _m)
        for i in seeder.read_partition(table, pk)
    ]
    assert not any(remaining), f"{stage_name}: marked rows survived teardown"

    # And teardown is safe to run twice.
    assert stage.teardown(ctx, stage) == 0
    assert set(table.items) == foreign_keys


def test_teardown_takes_the_sort_key_off_the_row_not_from_the_body(seeder, ctx):
    """A reconstructed sk deletes nothing and reports success.

    The audit sk is `<ts>#<id>` and the ts is stamped by the service with
    microsecond precision, so a key rebuilt from the record body is the exact
    bug this guards. The fake stores a sk that does NOT match what a naive
    reconstruction from the body would produce, and teardown must still hit it.
    """
    stage = _stages(seeder, ctx)["audit"]
    table = ctx.tables["GOVERN_AUDIT"]
    assert stage.impl(ctx, stage) == 0

    real_keys = set(table.items)
    # Rewrite every row under a sort key that no reconstruction would guess.
    for (pk, sk), item in list(table.items.items()):
        table.items.pop((pk, sk))
        table.items[(pk, f"{sk}#RELOCATED-0.000001")] = {**item, "sk": f"{sk}#RELOCATED-0.000001"}
    assert set(table.items) != real_keys

    assert stage.teardown(ctx, stage) == 0
    assert table.items == {}, "teardown missed rows whose sk it had to read off the row"


# ---------------------------------------------------------------------------
# 4. An unresolvable control id is rejected rather than written
# ---------------------------------------------------------------------------
def test_unresolvable_control_id_is_rejected_and_nothing_is_written(seeder, ctx):
    stage = _stages(seeder, ctx)["compliance"]
    stage.rows = list(stage.rows) + [{
        "framework": "hkma-art",
        "control": "HKMA-NOT-A-CONTROL",
        "status": "pass",
        "slug": "invented-id",
        "basis": "Deliberately invalid, to prove the local gate fires.",
    }]

    rc = stage.impl(ctx, stage)

    assert rc != 0, "an unresolvable control id did not fail the stage"
    # The whole stage refuses, so not even the VALID rows are written. A partial
    # write would leave a half-seeded framework whose coverage number moved for
    # reasons nobody can reconstruct.
    assert ctx.api_obj.calls == [], "the stage wrote despite an unresolvable id"
    assert seeder.read_partition(ctx.tables["GOVERN_COMPLIANCE"], "COMPLIANCE#hkma-art") == []


def test_unresolvable_detector_matches_the_catalog_not_a_regex(seeder):
    """The gate must be catalog membership, not id shape.

    `HKMA-A-9` is correctly shaped and absent; `HKMA-R-4.3` contains a dot and
    is present. A shape heuristic gets both backwards.
    """
    bad = seeder.unresolvable_control_ids([
        {"framework": "hkma-art", "control": "HKMA-A-9"},
        {"framework": "hkma-art", "control": "HKMA-R-4.3"},
        {"framework": "hkma-art", "control": "HKMA-C-D"},
        {"framework": "no-such-framework", "control": "HKMA-A-1"},
    ])
    assert bad == [("hkma-art", "HKMA-A-9"), ("no-such-framework", "HKMA-A-1")]


def test_every_declared_control_id_resolves_against_the_catalog(seeder):
    """The committed row specs must stay resolvable as the catalog changes.

    This is the test that fails if someone regenerates the catalog and an id in
    COMPLIANCE_ROWS stops existing - which is better than the seeder quietly
    refusing a stage at demo time.
    """
    assert seeder.unresolvable_control_ids(seeder.COMPLIANCE_ROWS) == []


# ---------------------------------------------------------------------------
# Doctrine: attested is not measured, and the spread is not uniform
# ---------------------------------------------------------------------------
def test_seeded_attestations_are_never_auto_detected(seeder, ctx):
    """EXISTENCE IS NOT COVERAGE.

    `auto_detected` is what `auto_detected_count` counts and it is the number standing in
    for measured. A seeded attestation raises `assessed_count` - it IS attested - and must
    leave the measured count alone.

    ASSERTED AS AN ABSENCE SINCE 2026-10-28, which is the stronger form. The seeder used
    to send `auto_detected: False` explicitly and this test read it back. Both provenance
    fields were then removed from the public `ControlAttestationUpdate`, so a request body
    CANNOT carry them - sending the flag would be a no-op that reads like a guarantee, and
    a seeded row is now non-measured by construction rather than by remembering to say so.
    The gate therefore asserts the field is absent from the payload AND that the stored
    row comes back non-measured.
    """
    from models.govern_compliance import ControlAttestation, ControlStatus

    stage = _stages(seeder, ctx)["compliance"]
    assert stage.impl(ctx, stage) == 0

    assert ctx.api_obj.calls, "nothing was written"
    for method, path, body in ctx.api_obj.calls:
        assert method == "PUT"
        assert "auto_detected" not in body, (
            f"{path} sends auto_detected; the field is gone from the public update model, "
            "so sending it is a no-op that reads like a guarantee"
        )
        assert "auto_detection_source" not in body, (
            "a seeded row must not name an auto-detection source it does not have"
        )

    # The property that actually matters, read off the MODEL the route parses the body
    # into rather than off the body: a row built from this payload is not measured.
    for _method, _path, body in ctx.api_obj.calls:
        parsed = ControlAttestation(
            control_id="X",
            framework_id="hkma-art",
            status=ControlStatus(body["status"]),
            **{
                k: v
                for k, v in body.items()
                if k in {"notes", "owner", "reviewed_by"}
            },
        )
        assert parsed.auto_detected is False
        assert parsed.auto_detection_source is None


def test_status_spread_is_mixed_and_includes_a_fail(seeder):
    """A demo with no failing control cannot show remediation.

    And one attested entirely to `pass` recreates the seeded-`pass` defect this
    codebase's doctrine forbids -- the 649 fabricated `pass` literals that the
    frontend control catalog carried until 2026-10-26, when all 826 statuses
    became `not-started`. These 8 seeded demo attestations and the 6
    auto-detected hkma-art rows are now the ONLY source of a non-`not-started`
    status anywhere in the Compliance Center, which makes this spread the whole
    of what a demo can show and raises the cost of getting it wrong.

    Both directions are failures of the same rule: no fall-through may land on a
    reassuring verdict OR an alarming one.
    """
    statuses = [r["status"] for r in seeder.COMPLIANCE_ROWS]

    assert "fail" in statuses, "no deliberate fail - the remediation story cannot render"
    assert "pass" in statuses, "no pass - the surface reads as a false crisis"
    assert "in-progress" in statuses, "no in-progress - only two buckets, never three"
    assert len(set(statuses)) >= 3
    assert statuses.count("pass") < len(statuses), "everything attested to pass"
    # A false all-clear is the specific failure mode worth pinning: passes must
    # not be the majority of a seeded estate.
    assert statuses.count("pass") <= len(statuses) / 2


def test_statuses_use_the_hyphenated_enum_the_route_accepts(seeder):
    """`in_progress` 422s. The row specs were first written with the underscore."""
    from models.govern_compliance import ControlStatus  # type: ignore

    allowed = {s.value for s in ControlStatus}
    assert "in-progress" in allowed and "in_progress" not in allowed
    for row in seeder.COMPLIANCE_ROWS:
        assert row["status"] in allowed, (
            f"{row['control']}: status {row['status']!r} is not in {sorted(allowed)}"
        )


def test_annex_c_rows_disclose_that_annex_c_is_not_a_requirement(seeder, ctx):
    """Annex C is a concept note.

    Attesting a `fail` against a non-binding instrument without saying so
    overstates the obligation, which is the mirror image of overstating
    compliance.
    """
    annex = [r for r in seeder.COMPLIANCE_ROWS if r.get("annex_c")]
    assert len(annex) == 4, "all four Annex C agentic controls should be covered"
    for row in annex:
        body = seeder.attestation_payload(row, "seeder@example.invalid")
        assert "not yet a requirement" in body["notes"].lower() or \
               "concept note" in body["notes"].lower()


def test_seeded_rows_disclose_that_they_are_seeded(seeder):
    """A reader of the row itself must be able to tell nobody measured this."""
    att = seeder.attestation_payload(seeder.COMPLIANCE_ROWS[0], "seeder@example.invalid")
    assert "SEEDED DEMO ATTESTATION" in att["notes"]
    assert "not a real control owner" in att["owner"]

    ev = seeder.audit_payload(seeder.AUDIT_ROWS[0], "seeder@example.invalid")
    assert "SEEDED DEMO AUDIT EVENT" in ev["decision_context"]
    # Never the graduation seeder's unmarked actor.
    assert ev["actor"] == "seeder@example.invalid"
    assert "reviewer@bank.example" not in json.dumps(ev)

    rule = seeder.alert_rule_payload(seeder.ALERT_RULE_ROWS[0])
    assert "SEEDED DEMO ALERT RULE" in rule["description"]


def test_audit_and_alert_payloads_use_only_valid_enum_values(seeder):
    from models.govern_audit import AuditCategory, AuditSeverity  # type: ignore
    from models.govern_operations import AlertSeverity  # type: ignore

    cats = {c.value for c in AuditCategory}
    sevs = {s.value for s in AuditSeverity}
    for row in seeder.AUDIT_ROWS:
        assert row["category"] in cats, f"{row['slug']}: bad category"
        assert row["severity"] in sevs, f"{row['slug']}: bad severity"

    alert_sevs = {s.value for s in AlertSeverity}
    for row in seeder.ALERT_RULE_ROWS:
        assert row["severity"] in alert_sevs, f"{row['slug']}: bad alert severity"


def test_payloads_validate_against_the_real_request_models(seeder):
    """The strongest available check short of an HTTP call.

    A field name typo or a wrong type would otherwise only surface as a 422 at
    demo time, after the region assertion had already passed and the operator
    had already typed --yes.
    """
    from models.govern_audit import AuditEventCreate  # type: ignore
    from models.govern_compliance import ControlAttestationUpdate  # type: ignore
    from models.govern_operations import AlertRuleCreate  # type: ignore

    for row in seeder.COMPLIANCE_ROWS:
        model = ControlAttestationUpdate(
            **seeder.attestation_payload(row, "seeder@example.invalid")
        )
        # NOT `model.auto_detected`: the field is gone from the public update model, so
        # reading it raises AttributeError. The guarantee moved from "the seeder sets this
        # flag" to "no request body can set it", which is asserted by its absence.
        assert not hasattr(model, "auto_detected")
        assert not hasattr(model, "auto_detection_source")
        # due_date only on the fails - it is what the remediation view sorts on.
        if row["status"] == "fail":
            assert model.due_date is not None, f"{row['control']}: a fail with no due date"
        else:
            assert model.due_date is None

    for row in seeder.AUDIT_ROWS:
        AuditEventCreate(**seeder.audit_payload(row, "seeder@example.invalid"))

    for row in seeder.ALERT_RULE_ROWS:
        AlertRuleCreate(**seeder.alert_rule_payload(row))


def test_slugs_are_unique_across_every_stage(seeder):
    """The slug is identity. A collision makes two rows one row to teardown."""
    all_rows = seeder.COMPLIANCE_ROWS + seeder.AUDIT_ROWS + seeder.ALERT_RULE_ROWS
    slugs = [r["slug"] for r in all_rows]
    assert len(slugs) == len(set(slugs)), "duplicate slug"
    # `marked_slug` stops at the first character outside [A-Za-z0-9-_], so a slug
    # containing anything else would be silently truncated on the way back.
    for slug in slugs:
        assert all(c.isalnum() or c in "-_" for c in slug), f"{slug!r} will not round-trip"
        assert seeder.marked_slug(
            {"n": seeder.TITLE_PREFIX + "x", "m": f"[{seeder.slug_tag(slug)}]"},
            "n", ("m",),
        ) == slug


# ---------------------------------------------------------------------------
# Never overwrite an attestation this script did not write
# ---------------------------------------------------------------------------
def test_an_existing_measured_attestation_is_skipped_not_overwritten(seeder, ctx):
    """Six hkma-art controls hold real auto-detected rows in the live store.

    Overwriting one would replace a measurement with a seeded claim, and
    teardown would then delete evidence the seeder never created. So a control
    already holding a non-demo attestation is skipped.
    """
    stage = _stages(seeder, ctx)["compliance"]
    table = ctx.tables["GOVERN_COMPLIANCE"]
    victim = stage.rows[0]["control"]
    measured = {
        "control_id": victim, "framework_id": "hkma-art", "status": "fail",
        "notes": "Auto-detected from macie: 26 sensitive-data findings.",
        "owner": None, "auto_detected": True, "auto_detection_source": "macie",
    }
    table.put_flat("COMPLIANCE#hkma-art", victim, measured)

    assert stage.impl(ctx, stage) == 0

    # The measured row is byte-identical to what it was.
    stored = seeder.record_of(table.items[("COMPLIANCE#hkma-art", victim)])
    assert stored["status"] == "fail"
    assert stored["auto_detected"] is True
    assert stored["auto_detection_source"] == "macie"
    # And no PUT was aimed at it.
    assert not any(p.endswith(f"/controls/{victim}") for _m, p, _b in ctx.api_obj.calls)
    # The other rows still landed - a skip must not abort the stage.
    assert len(ctx.api_obj.calls) == len(stage.rows) - 1

    # Teardown leaves the measured row alone.
    assert stage.teardown(ctx, stage) == 0
    assert ("COMPLIANCE#hkma-art", victim) in table.items


# ---------------------------------------------------------------------------
# Refusals and region assertion stay in force
# ---------------------------------------------------------------------------
def test_the_two_unseedable_stores_are_still_refused(seeder):
    """`deployments` costs real money; `finops-spend` has no write route."""
    assert "deployments" in seeder.REFUSALS
    assert "finops-spend" in seeder.REFUSALS
    stage_names = {
        s.name for s in seeder.all_stages(None, [])
    }
    assert "deployments" not in stage_names
    assert "finops-spend" not in stage_names


def test_alert_silences_are_refused_with_a_reason(seeder, ctx):
    """A silence whose pattern matches a real alarm suppresses a real alarm.

    And one prefixed to satisfy the marker contract matches nothing, so it is a
    control that does not exist. Both are wrong, so the alerts stage seeds rules
    only.
    """
    assert "alert-silences" in seeder.REFUSALS
    stage = _stages(seeder, ctx)["alerts"]
    assert all("silence" not in r["slug"] for r in stage.rows)
    assert stage.impl(ctx, stage) == 0
    # Nothing was posted to the silences route, and no ALERT_SILENCE row exists.
    assert not any("silences" in p for _m, p, _b in ctx.api_obj.calls)
    assert seeder.read_partition(ctx.tables["GOVERN_OPERATIONS"], "ALERT_SILENCE") == []


def test_region_conflict_is_reported_and_names_each_target_table(seeder, monkeypatch):
    """A wrong tier does not raise - it reads an empty region and reports zero.

    So the conflict has to be returned loudly, per table, because `table_region`
    honours a per-table override ahead of the tier and one table can land
    elsewhere while the tier check passes.
    """
    monkeypatch.setattr(
        seeder, "resolve_store", lambda key: (f"tbl-{key.lower()}", "us-west-2")
    )
    conflicts = seeder.assert_regions("us-east-2", "us-east-2")

    assert conflicts, "a region disagreement produced no conflict"
    joined = " | ".join(conflicts)
    for key in seeder.TABLE_KEYS:
        assert key in joined, f"{key} was not named in the conflict report"


def test_no_stage_writes_without_the_explicit_flag(seeder, ctx):
    """Dry run is the default. Execution stays behind --yes."""
    ctx.write = False
    for name, stage in _stages(seeder, ctx).items():
        assert stage.impl(ctx, stage) == 0, name
    assert ctx.api_obj.calls == [], "a dry run issued a write"
    for table in ctx.tables.values():
        assert table.items == {}, "a dry run put a row in a store"
        assert table.deleted == []


def test_teardown_without_the_flag_deletes_nothing(seeder, ctx):
    stage = _stages(seeder, ctx)["alerts"]
    assert stage.impl(ctx, stage) == 0
    before = dict(ctx.tables["GOVERN_OPERATIONS"].items)

    ctx.write = False
    assert stage.teardown(ctx, stage) == 0
    assert ctx.tables["GOVERN_OPERATIONS"].items == before
    assert ctx.tables["GOVERN_OPERATIONS"].deleted == []
