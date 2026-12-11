"""Changing an attestation must leave an audit entry.

An attestation is the compliance record of record - the row a regulator asks for. Before
this, `PUT /govern/compliance/frameworks/{f}/controls/{c}` did a DynamoDB `put_item`
(falling back to a class-level dict on ClientError), returned 200, and wrote NOTHING
anywhere else. The evidence POST and `/bulk-update` were the same. The only attribution
that survived was the row's own `updated_by`, which the row overwrites on the next edit,
so the previous status and the person who changed it were unrecoverable.

`AuditEventBase` also had nowhere to put the subject: it carries `agent`, and the subject
of an attestation change is a control inside a framework. `control_id` and `framework_id`
were added for that, Optional so the six pre-existing categories are not stamped with a
placeholder.

What these tests pin:

  1. Each write path emits EXACTLY ONE event - including the evidence POST, which also
     has to create the attestation it attaches to.
  2. The event carries the real actor, resolved through `core.rbac.audit_actor`, and
     "unknown" when there genuinely is none. Never an invented name.
  3. The event records a before/after status, which is the half the row itself destroys.
  4. A failure to write the audit event does not swallow the attestation - the caller
     still gets its 200 and the gap is logged, not hidden.
  5. Caller-supplied text (an evidence URL) is masked before it reaches a stored record.
"""

from __future__ import annotations

import logging
from datetime import datetime
from typing import Dict, List, Optional

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from api.routes import govern_compliance as routes
from models.govern_audit import AuditCategory, AuditEventBase, AuditSeverity
from models.govern_compliance import (
    ControlAttestation,
    ControlAttestationUpdate,
    ControlStatus,
    Evidence,
    EvidenceType,
)

# Never a real account id in a test.
_FAKE_ACCOUNT = "123456789012"
_FRAMEWORK = "hkma-art"
_CONTROL = "HKMA-R-5.3"


class FakeComplianceService:
    """In-memory stand-in: only the four methods the write routes call."""

    def __init__(self):
        self.rows: Dict[str, ControlAttestation] = {}
        self.evidence: Dict[str, List[Evidence]] = {}
        self.bulk_calls: List[tuple] = []

    @staticmethod
    def _key(framework_id: str, control_id: str) -> str:
        return f"{framework_id}#{control_id}"

    def get_attestation(self, framework_id: str, control_id: str):
        return self.rows.get(self._key(framework_id, control_id))

    def upsert_attestation(self, framework_id, control_id, update, updated_by="user"):
        key = self._key(framework_id, control_id)
        existing = self.rows.get(key)
        row = ControlAttestation(
            control_id=control_id,
            framework_id=framework_id,
            status=update.status or (existing.status if existing else ControlStatus.NOT_STARTED),
            owner=update.owner or (existing.owner if existing else None),
            notes=update.notes or (existing.notes if existing else None),
            reviewed_by=update.reviewed_by,
            updated_at=datetime.utcnow(),
            updated_by=updated_by,
        )
        self.rows[key] = row
        return row

    def add_evidence(self, framework_id, control_id, evidence, uploaded_by):
        ev = Evidence(
            id="ev-001",
            type=evidence.type,
            name=evidence.name,
            description=evidence.description,
            url=evidence.url,
            uploaded_at=datetime.utcnow(),
            uploaded_by=uploaded_by,
        )
        self.evidence.setdefault(self._key(framework_id, control_id), []).append(ev)
        return ev

    def bulk_upsert(self, attestations, updated_by="system"):
        self.bulk_calls.append((attestations, updated_by))
        return len(attestations)


class FakeAudit:
    """Captures appended events. `raises` reproduces an unusable audit sink."""

    def __init__(self, raises: Optional[Exception] = None):
        self.events: List[tuple] = []
        self._raises = raises

    def append(self, req, created_by=None, ts=None):
        if self._raises is not None:
            raise self._raises
        self.events.append((req, created_by))
        return req


@pytest.fixture
def wired(monkeypatch):
    """TestClient over just the compliance router, with both services faked.

    AUTHORIZATION IS STATED, NOT INHERITED. `core.rbac._extract_role` is the single
    function `require_role`'s checker consults, and it is looked up as a module global at
    call time, so patching it sits BELOW the dev-auth bypass, the Cognito JWKS path and the
    `x-user-role` header. Before this, these cases passed only because `USE_DEV_AUTH`'s
    Field default was True; when that default was removed on 2026-10-28 (a deployment that
    forgot the variable served an unauthenticated admin API) 13 cases here turned 401 and
    read as feature failures. The full reasoning is in the `_client` docstring of
    tests/test_govern_operations_write_path.py.

    THE ACTOR ASSERTIONS BELOW ARE NOT AFFECTED BY THIS, and that is worth stating because
    it is the one place the grant could have been load-bearing rather than incidental. The
    route resolves its actor through `core.rbac.audit_actor`, whose order is verified token
    claim -> `header_value` -> `"unknown"`. Step 2 is unconditional - unlike
    `authenticated_principal`, it does not consult `_is_dev_auth_allowed()` - so
    `event.actor == "alice@example.com"` is still a claim about `audit_actor` reading the
    `x-user-email` Header PARAMETER, exactly as it was, and not an artefact of the bypass
    honouring that header for authorization. Verified by reading core/rbac.py, not inferred
    from the test passing.
    """

    def _wire(audit: Optional[FakeAudit] = None):
        from core import rbac
        from core.rbac import Role

        monkeypatch.setattr(rbac, "_extract_role", lambda _request: Role.ADMIN)
        svc = FakeComplianceService()
        aud = audit or FakeAudit()
        monkeypatch.setattr(routes, "_get_service", lambda: svc)
        monkeypatch.setattr(routes, "_get_audit", lambda: aud)
        app = FastAPI()
        app.include_router(routes.router)
        return TestClient(app), svc, aud

    return _wire


# ─────────────────── 0. The model could not express the subject ───────────────────


def test_the_audit_event_can_name_a_control_and_a_framework():
    fields = AuditEventBase.model_fields
    assert "control_id" in fields
    assert "framework_id" in fields
    # Optional, so the six pre-existing categories are not forced to carry a placeholder.
    assert fields["control_id"].default is None
    assert fields["framework_id"].default is None


# ─────────────────── 1 + 2 + 3. The attestation PUT ───────────────────


def test_an_attestation_update_emits_exactly_one_audit_event(wired):
    client, svc, aud = wired()

    resp = client.put(
        f"/govern/compliance/frameworks/{_FRAMEWORK}/controls/{_CONTROL}",
        json={"status": "pass", "owner": "Security", "reviewed_by": "alice@example.com"},
        headers={"x-user-email": "alice@example.com"},
    )

    assert resp.status_code == 200
    assert len(aud.events) == 1
    event, created_by = aud.events[0]
    assert event.category is AuditCategory.CONFIG
    assert event.action == "attestation-update"
    assert event.control_id == _CONTROL
    assert event.framework_id == _FRAMEWORK
    assert event.actor == "alice@example.com"
    assert created_by == "alice@example.com"


def test_the_event_records_the_before_and_after_status(wired):
    """The row itself only ever holds the current value, so this is the half it destroys."""
    client, svc, aud = wired()
    url = f"/govern/compliance/frameworks/{_FRAMEWORK}/controls/{_CONTROL}"

    client.put(url, json={"status": "in-progress"})
    client.put(url, json={"status": "pass"})

    first, second = aud.events[0][0], aud.events[1][0]
    assert "none -> in-progress" in first.summary
    assert "in-progress -> pass" in second.summary
    # A status move is more consequential than an owner edit, and the severity says so.
    assert second.severity is AuditSeverity.MEDIUM


def test_an_edit_that_does_not_move_the_status_is_logged_at_lower_severity(wired):
    client, svc, aud = wired()
    url = f"/govern/compliance/frameworks/{_FRAMEWORK}/controls/{_CONTROL}"

    client.put(url, json={"status": "pass"})
    client.put(url, json={"notes": "added a reference"})

    assert aud.events[0][0].severity is AuditSeverity.MEDIUM
    assert aud.events[1][0].severity is AuditSeverity.LOW
    assert "pass -> pass" in aud.events[1][0].summary


def test_an_unattributable_write_records_unknown_rather_than_a_plausible_name(wired):
    """A falsifiable blank beats a name nobody can check - nobody goes looking for a gap
    that reads like a real person."""
    client, svc, aud = wired()

    client.put(
        f"/govern/compliance/frameworks/{_FRAMEWORK}/controls/{_CONTROL}",
        json={"status": "fail"},
    )

    assert aud.events[0][0].actor == "unknown"
    # And the stored row agrees - one resolution, not two.
    assert svc.rows[f"{_FRAMEWORK}#{_CONTROL}"].updated_by == "unknown"


def test_an_unregistered_framework_is_rejected_before_anything_is_written(wired):
    client, svc, aud = wired()

    resp = client.put(
        "/govern/compliance/frameworks/not-a-framework/controls/X-1",
        json={"status": "pass"},
    )

    assert resp.status_code == 404
    assert aud.events == []
    assert svc.rows == {}


# ─────────────────── 1. The evidence POST writes ONE event, not two ───────────────────


def test_an_evidence_post_that_also_creates_the_attestation_emits_one_event(wired):
    """The route calls upsert_attestation itself when the row is absent. Emitting from the
    service would have produced two events for one request."""
    client, svc, aud = wired()

    resp = client.post(
        f"/govern/compliance/frameworks/{_FRAMEWORK}/controls/{_CONTROL}/evidence",
        json={"type": "link", "name": "Guardrail config export"},
        headers={"x-user-email": "bob@example.com"},
    )

    assert resp.status_code == 200
    assert len(aud.events) == 1
    event, _ = aud.events[0]
    assert event.action == "evidence-add"
    assert event.control_id == _CONTROL
    assert event.framework_id == _FRAMEWORK
    assert event.actor == "bob@example.com"
    # Attaching evidence changes no assessed status.
    assert event.severity is AuditSeverity.LOW
    # The implicit creation is recorded in the one event rather than as a second one.
    assert "did not exist and was created" in event.decision_context


def test_evidence_added_to_an_existing_attestation_records_its_status(wired):
    client, svc, aud = wired()
    url = f"/govern/compliance/frameworks/{_FRAMEWORK}/controls/{_CONTROL}"
    client.put(url, json={"status": "in-progress"})
    aud.events.clear()

    client.post(url + "/evidence", json={"type": "document", "name": "Policy PDF"})

    assert len(aud.events) == 1
    assert "existing attestation in status in-progress" in aud.events[0][0].decision_context


# ─────────────────── 5. Caller-supplied text is masked ───────────────────


def test_an_account_id_in_an_evidence_url_is_masked_before_it_is_stored(wired):
    """The realistic leak on this path. `mask_s3_bucket` would NOT have caught it: it
    rewrites only `s3://` URIs, so an account id baked into a bare bucket NAME survives
    it - which is why mask_account_id runs over the whole string."""
    client, svc, aud = wired()

    client.post(
        f"/govern/compliance/frameworks/{_FRAMEWORK}/controls/{_CONTROL}/evidence",
        json={
            "type": "link",
            "name": "export",
            "url": f"https://ava-evidence-{_FAKE_ACCOUNT}.s3.amazonaws.com/report.json",
            "description": f"arn:aws:s3:::ava-evidence-{_FAKE_ACCOUNT}/report.json",
        },
    )

    event, _ = aud.events[0]
    blob = " ".join(
        str(x) for x in (event.summary, event.action, event.evidence, event.decision_context)
    )
    assert _FAKE_ACCOUNT not in blob


def test_an_over_long_control_id_does_not_break_the_write(wired):
    """control_id is a path parameter, so it is caller-controlled and unbounded.
    AuditEventBase caps it at 240; an unclipped value would raise ValidationError inside
    the audit call and turn a successful attestation into a 500."""
    client, svc, aud = wired()
    long_control = "C" * 900

    resp = client.post(
        f"/govern/compliance/frameworks/{_FRAMEWORK}/controls/{long_control}/evidence",
        json={"type": "link", "name": "x"},
    )

    assert resp.status_code == 200
    assert len(aud.events) == 1
    assert len(aud.events[0][0].control_id) == 240
    assert len(aud.events[0][0].summary) <= 500


# ─────────────────── 4. An audit failure does not swallow the write ───────────────────


def test_an_unusable_audit_sink_still_returns_the_attestation(wired, caplog):
    client, svc, aud = wired(FakeAudit(raises=RuntimeError("audit table unaddressable")))

    with caplog.at_level(logging.WARNING):
        resp = client.put(
            f"/govern/compliance/frameworks/{_FRAMEWORK}/controls/{_CONTROL}",
            json={"status": "pass"},
        )

    assert resp.status_code == 200
    assert resp.json()["status"] == "pass"
    # The attestation really was written; it is the RECORD of who wrote it that is missing.
    assert svc.rows[f"{_FRAMEWORK}#{_CONTROL}"].status is ControlStatus.PASS
    # Not silent: the gap is logged with its subject so it can be reconstructed.
    messages = [r.getMessage() for r in caplog.records]
    assert any("has NO audit entry" in m for m in messages)
    assert any("attestation-update" in m for m in messages)


def test_an_unusable_audit_sink_still_returns_the_evidence(wired, caplog):
    client, svc, aud = wired(FakeAudit(raises=RuntimeError("audit table unaddressable")))

    with caplog.at_level(logging.WARNING):
        resp = client.post(
            f"/govern/compliance/frameworks/{_FRAMEWORK}/controls/{_CONTROL}/evidence",
            json={"type": "link", "name": "Guardrail config export"},
        )

    assert resp.status_code == 200
    assert resp.json()["name"] == "Guardrail config export"
    assert any("has NO audit entry" in r.getMessage() for r in caplog.records)


# ─────────────────── /bulk-update ───────────────────


def test_a_bulk_update_emits_one_event_for_the_call_not_one_per_row(wired):
    """281 near-identical events would bury the feed an examiner reads without adding a
    decision to it. The decision was 'run this import'."""
    client, svc, aud = wired()
    rows = [
        {"framework_id": _FRAMEWORK, "control_id": f"HKMA-A-{i}", "status": "pass"}
        for i in range(1, 6)
    ]

    resp = client.post("/govern/compliance/bulk-update", json=rows)

    assert resp.status_code == 200
    assert resp.json() == {"updated": 5}
    assert len(aud.events) == 1
    event, _ = aud.events[0]
    assert event.action == "attestation-bulk-update"
    assert "5 of 5 rows written" in event.summary
    # One framework named, so the subject is unambiguous and is recorded.
    assert event.framework_id == _FRAMEWORK
    # Many subjects, so no single control is claimed.
    assert event.control_id is None


def test_a_bulk_update_spanning_frameworks_claims_no_single_framework(wired):
    client, svc, aud = wired()
    rows = [
        {"framework_id": _FRAMEWORK, "control_id": "HKMA-A-1", "status": "pass"},
        {"framework_id": "iso-42001", "control_id": "ISO-1", "status": "fail"},
    ]

    client.post("/govern/compliance/bulk-update", json=rows)

    event, _ = aud.events[0]
    assert event.framework_id is None
    assert "2 framework(s)" in event.summary
    assert "hkma-art" in event.decision_context and "iso-42001" in event.decision_context
