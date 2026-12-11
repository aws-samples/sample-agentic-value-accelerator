"""`ResourceNotFoundException` from the guardrail template store must not render as zero.

THE FINDING THIS FILE EXISTS FOR, measured 2026-12-07 (second-hand here, and the credentials
to re-run it are expired, so it is NOT re-verified by this file): the DynamoDB table
`fsi-control-plane-guardrails` is DECLARED in the control-plane Terraform and returns
`ResourceNotFoundException` in all 12 probed regions, with zero endpoint failures - while
`GUARDRAILS_TABLE_REGION=us-east-1` points the running backend at it. So every read below is
the state the deployment is actually in, not a hypothetical.

WHAT WAS ALREADY RIGHT, stated so nobody "fixes" it again: the SERVICE already distinguishes
the two. `list_templates` catches `ClientError`, checks for exactly
`ResourceNotFoundException`, records the reason via `_record_store_failure`, logs at ERROR,
and still returns `[]` because its signature is `List[GuardrailTemplate]` and callers depend
on that. The defect was at the SEAMS: three handlers turned that `[]` into published numbers,
an `in_sync` verdict, and a 404 asserting the row is absent - the same shape as the
`_ava_profile_names` seam that made `MAP_UNREADABLE` unreachable from the service.

WHAT IS FAKED: only the boto3 seam, through `core.aws_clients.resource` and
`core.aws_clients.client`, which is literally what `GuardrailService.__init__` calls
(`services/guardrail_service.py:220-223`). The real service, the real route handlers and the
real exception handling all run. Nothing patches a guessed accessor name - there is no
`_table` / `_ddb` attribute on this service, and `monkeypatch` against a name that does not
exist is a no-op that reads as a precaution (see `tests/conftest.py`'s
`_DynamoDBWriteBlocked`, which exists because a suite once wrote 251 rows to a live table).

THE LOAD-BEARING NEGATIVE TESTS are the `_readable_` ones. A guard that withholds every
number unconditionally would satisfy every positive assertion here and be useless, so each
withholding is paired with a readable-store case that must still publish a definite figure.
"""

from __future__ import annotations

from datetime import datetime

import boto3
import pytest
from botocore.exceptions import ClientError
from botocore.stub import Stubber
from fastapi import HTTPException

import api.routes.guardrails as route
from core import aws_clients
from services.govern_guardrail_check_service import (
    GovernGuardrailCheckService,
    GuardrailNotReadyError,
)
from services.guardrail_service import GuardrailService

TABLE = "fsi-control-plane-guardrails"
REGION = "us-east-1"


# ───────────────────────────── the boto3 seam ─────────────────────────────


class _AbsentTable:
    """Every read raises what DynamoDB raises for a table that does not exist."""

    def __init__(self):
        self.calls = []

    def _boom(self, op: str):
        self.calls.append(op)
        raise ClientError(
            {
                "Error": {
                    "Code": "ResourceNotFoundException",
                    "Message": "Requested resource not found",
                }
            },
            op,
        )

    def scan(self, **_kw):
        self._boom("Scan")

    def get_item(self, **_kw):
        self._boom("GetItem")

    def put_item(self, **_kw):
        self._boom("PutItem")


class _PresentTable:
    """A table that answers. `items` may be empty - that is a MEASURED empty store."""

    def __init__(self, items=None):
        self.items = list(items or [])

    def scan(self, **_kw):
        return {"Items": self.items}

    def get_item(self, **_kw):
        return {"Item": self.items[0]} if self.items else {}

    def put_item(self, **_kw):
        return {}


def _bedrock():
    return boto3.client(
        "bedrock",
        region_name=REGION,
        aws_access_key_id="testing",
        aws_secret_access_key="testing",
    )


def _cloudwatch():
    return boto3.client(
        "cloudwatch",
        region_name=REGION,
        aws_access_key_id="testing",
        aws_secret_access_key="testing",
    )


def _service(monkeypatch, table) -> GuardrailService:
    """A REAL GuardrailService whose only fake is the boto3 seam it constructs."""

    class _Res:
        def Table(self, _name):  # noqa: N802 - boto3 resource API shape
            return table

    def _client(service, _region, **_kw):
        return _bedrock() if service == "bedrock" else _cloudwatch()

    # raising=True (the default) on purpose: these are the two names
    # GuardrailService.__init__ actually calls, so if either is renamed this file must
    # fail loudly rather than quietly stop faking anything.
    monkeypatch.setattr(aws_clients, "resource", lambda *_a, **_k: _Res())
    monkeypatch.setattr(aws_clients, "client", _client)
    return GuardrailService(table_name=TABLE, control_region=REGION, auto_sync=False)


def _row(gid: str) -> dict:
    """One stored template row, in the shape `_from_item` parses."""
    return {
        "pk": f"GUARDRAIL#t-{gid}",
        "sk": "META",
        "template_id": f"t-{gid}",
        "name": f"row-{gid}",
        "description": f"template row for {gid}",
        "guardrail_id": gid,
        "status": "active",
    }


def _summary(i: int) -> dict:
    return {
        "id": f"gr{i}",
        "arn": f"arn:aws:bedrock:{REGION}:000000000000:guardrail/gr{i}",
        "status": "READY",
        "name": f"guardrail-{i}",
        "version": "DRAFT",
        "createdAt": datetime(2026, 1, 1),
        "updatedAt": datetime(2026, 1, 1),
    }


def _stub(client, pages):
    s = Stubber(client)
    for page in pages:
        s.add_response("list_guardrails", page)
    s.activate()
    return s


# ─────────────── 1. the service: [] AND a reason, never [] alone ───────────────


def test_the_service_records_a_reason_and_does_not_merely_return_empty():
    """Positive control for the whole file: the RNFE really does reach the handler.

    If the fake seam were wired wrong, every assertion below about withheld numbers would
    pass for the wrong reason - the store would simply be empty. This pins that the note
    exists and NAMES the table and region, which only the real `_record_store_failure`
    produces.
    """
    with pytest.MonkeyPatch.context() as mp:
        absent = _AbsentTable()
        svc = _service(mp, absent)
        rows = svc.list_templates(auto_sync=False)
        note = svc.store_failure()
        status = svc.store_status()

    assert absent.calls == ["Scan"], "the Scan was never attempted; the fake is not wired"
    assert rows == []
    assert note, "an unreadable store returned [] with NO reason - the whole defect"
    assert TABLE in note and REGION in note, (
        f"the note must name the table and the region that was searched, got {note!r}"
    )
    assert status["reachable"] is False
    assert status["note"] == note


def test_a_readable_but_empty_store_reports_no_failure():
    """The other half of the distinction: a MEASURED zero carries no note."""
    with pytest.MonkeyPatch.context() as mp:
        svc = _service(mp, _PresentTable([]))
        rows = svc.list_templates(auto_sync=False)

        assert rows == []
        assert svc.store_failure() is None, (
            "an empty-but-readable store reported a failure; that would make every "
            "withholding below unconditional and therefore meaningless"
        )
        assert svc.store_status()["reachable"] is True


# ─────────── 2. GET /guardrails/aws-summary: no count, no verdict ───────────


def test_aws_summary_withholds_every_store_derived_number():
    """The sharpest instance: 2 real guardrails, an absent table, and no claim about rows.

    Before the fix this returned `tracked_total: 0`, `untracked_in_aws: 2`,
    `orphaned_templates: 0`, `in_sync: false` and a drift_note stating that 2 guardrails
    "exist in AWS with no template row" - a measured-looking statement about a control-plane
    store that exists in no region.
    """
    with pytest.MonkeyPatch.context() as mp:
        svc = _service(mp, _AbsentTable())
        mp.setattr(route, "get_service", lambda: svc)
        with _stub(svc.bedrock_client, [{"guardrails": [_summary(1), _summary(2)]}]):
            body = route.get_aws_guardrails_summary(_=None)

    assert body["store_reachable"] is False
    assert TABLE in (body["store_note"] or "")

    # The AWS side was read and is still published: this is a withheld COMPARISON, not a
    # blanket refusal to answer.
    assert body["aws_total"] == 2

    for field in (
        "tracked_total",
        "tracked_with_bedrock_id",
        "closed_rows",
        "untracked_in_aws",
        "orphaned_templates",
        "in_sync",
    ):
        assert body[field] is None, (
            f"{field} is {body[field]!r}; a store that could not be read must not produce "
            f"a number or a verdict about template rows"
        )

    assert body["orphaned_ids"] == []
    assert body["untracked_ids"] == []
    assert "withheld" in body["drift_note"]
    assert all(g["tracked"] is None for g in body["aws_guardrails"]), (
        "every guardrail reported tracked=false, which asserts per row that the platform "
        "does not govern it - the same invention one row at a time"
    )


def test_aws_summary_still_reports_drift_from_a_readable_store():
    """LOAD-BEARING NEGATIVE. A readable store must still produce definite numbers.

    gr1 has a row, gr2 does not. That is real drift and must be reported as such, or the
    fix above has simply switched the endpoint off.
    """
    with pytest.MonkeyPatch.context() as mp:
        svc = _service(mp, _PresentTable([_row("gr1")]))
        mp.setattr(route, "get_service", lambda: svc)
        with _stub(svc.bedrock_client, [{"guardrails": [_summary(1), _summary(2)]}]):
            body = route.get_aws_guardrails_summary(_=None)

    assert body["store_reachable"] is True
    assert body["store_note"] is None
    assert body["tracked_total"] == 1
    assert body["tracked_with_bedrock_id"] == 1
    assert body["untracked_in_aws"] == 1
    assert body["untracked_ids"] == ["gr2"]
    assert body["orphaned_templates"] == 0
    assert body["in_sync"] is False
    assert {g["id"]: g["tracked"] for g in body["aws_guardrails"]} == {
        "gr1": True,
        "gr2": False,
    }


# ─────────── 3. GET /guardrails/{id}: 503 "could not look", not 404 ───────────


def test_a_single_template_read_does_not_report_not_found_over_an_absent_table():
    with pytest.MonkeyPatch.context() as mp:
        svc = _service(mp, _AbsentTable())
        mp.setattr(route, "get_service", lambda: svc)
        with pytest.raises(HTTPException) as exc:
            route.get_guardrail("t-whatever", _=None)

    assert exc.value.status_code == 503, (
        "404 'Guardrail template not found' is a measured claim that the row is absent; "
        "an absent TABLE makes every id in the account 404 identically"
    )
    assert TABLE in exc.value.detail


def test_a_readable_store_still_reports_a_genuinely_missing_row_as_404():
    """LOAD-BEARING NEGATIVE: 404 must survive for a real miss."""
    with pytest.MonkeyPatch.context() as mp:
        svc = _service(mp, _PresentTable([]))
        mp.setattr(route, "get_service", lambda: svc)
        with pytest.raises(HTTPException) as exc:
            route.get_guardrail("t-whatever", _=None)

    assert exc.value.status_code == 404


def test_metrics_read_gets_the_same_treatment():
    with pytest.MonkeyPatch.context() as mp:
        svc = _service(mp, _AbsentTable())
        mp.setattr(route, "get_service", lambda: svc)
        with pytest.raises(HTTPException) as exc:
            route.get_guardrail_metrics("t-whatever", hours=24, _=None)

    assert exc.value.status_code == 503
    assert TABLE in exc.value.detail


# ─────────── 4. reconcile_orphans: abort, never "no drift found" ───────────


def test_reconcile_aborts_rather_than_reporting_zero_orphans():
    """The one place a believable zero would drive a WRITE rather than a number.

    dry_run defaults True so nothing is at risk here, but `orphans: []` with
    `aborted: false` is still the claim "the rows were compared and none is stale".
    """
    with pytest.MonkeyPatch.context() as mp:
        svc = _service(mp, _AbsentTable())
        # No bedrock stub on purpose: the abort must happen BEFORE the listing, so any
        # list_guardrails call here would fail the test by raising instead of asserting.
        result = svc.reconcile_orphans(dry_run=True)

    assert result["aborted"] is True
    assert result["orphans"] == []
    assert result["updated"] == []
    assert "not a measurement" in result["reason"].lower()
    assert TABLE in result["reason"]
    assert "tracked_active_rows" not in result, (
        "a count of tracked rows was published for a store that could not be read"
    )


def test_reconcile_still_runs_against_a_readable_store():
    """LOAD-BEARING NEGATIVE: the abort must not fire when the store answered."""
    with pytest.MonkeyPatch.context() as mp:
        svc = _service(mp, _PresentTable([_row("gr1")]))
        with _stub(svc.bedrock_client, [{"guardrails": [_summary(1)]}]):
            result = svc.reconcile_orphans(dry_run=True)

    assert result["aborted"] is False
    assert result["tracked_active_rows"] == 1
    assert result["orphans"] == []


# ─────── 5. the guardrail check: do not assert a cause you cannot measure ───────


def test_the_live_check_does_not_claim_the_guardrail_is_unpublished():
    """"has no published Bedrock guardrail_id" names a CAUSE an unreadable store cannot."""
    with pytest.MonkeyPatch.context() as mp:
        svc = _service(mp, _AbsentTable())

        class _Audit:
            def append(self, *_a, **_k):  # pragma: no cover - never reached
                raise AssertionError("no audit event may be written on this path")

        mp.setattr(aws_clients, "client", lambda *_a, **_k: object())
        check = GovernGuardrailCheckService(
            audit_service=_Audit(), guardrail_service=svc, region=REGION
        )
        with pytest.raises(GuardrailNotReadyError) as exc:
            check.check(template_id="t-whatever", text="hello")

    message = str(exc.value)
    assert "UNKNOWN" in message
    assert TABLE in message
    assert "has no published" not in message, (
        "the error still asserts the template is unpublished, which is a claim about a "
        "row nobody could read"
    )


def test_the_live_check_still_reports_a_real_unpublished_template():
    """LOAD-BEARING NEGATIVE: a row that exists with no guardrail_id is still unpublished."""
    row = _row("gr1")
    row["guardrail_id"] = None
    with pytest.MonkeyPatch.context() as mp:
        svc = _service(mp, _PresentTable([row]))

        class _Audit:
            def append(self, *_a, **_k):  # pragma: no cover - never reached
                raise AssertionError("no audit event may be written on this path")

        mp.setattr(aws_clients, "client", lambda *_a, **_k: object())
        check = GovernGuardrailCheckService(
            audit_service=_Audit(), guardrail_service=svc, region=REGION
        )
        with pytest.raises(GuardrailNotReadyError) as exc:
            check.check(template_id="t-gr1", text="hello")

    assert "has no published" in str(exc.value)
    assert "UNKNOWN" not in str(exc.value)
