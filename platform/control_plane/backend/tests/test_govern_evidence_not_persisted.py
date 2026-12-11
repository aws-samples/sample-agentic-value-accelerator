"""The "Compliance Evidence Chain" is neither persisted nor a chain, and must say so.

`GovernComplianceEvidenceService._evidence_store` is a single class-level dict in process
memory. The comment above it said "would be DynamoDB in production", and nothing in any
response said anything at all - so a coverage figure, a compliance report and an
"auditor-ready" export were all served as though they had been retrieved from somewhere.
Three consequences a consumer could not see from the payload:

  * it does not survive a restart; every item is re-collected on the next request
  * with N worker processes there are N different stores, so two identical export
    requests can legitimately return different packages
  * there is no hash chain behind the name: no prev_hash, no digest, no signature,
    nothing append-only, no chain of custody

The fix is disclosure plus hygiene, NOT persistence, and explicitly NOT a hash chain - a
digest over state that dies on restart and differs per worker is tamper-evidence theatre.

What these tests pin:

  1. Every response that exposes the store carries `persisted: false` and a note saying
     what it actually is, and the export says it in the attestation STATEMENT too - the
     prose an auditor copies out.
  2. The refresh route no longer reaches into the private store; the service owns its own
     storage shape.
  3. No fake integrity fields were added.
  4. Coverage is still 0.0%, which is the HONEST number: it counts only
     `provenance="measured"` evidence and 11 of the 12 collectors return worked examples.
  5. AvaControl.KILLSWITCH is still out of the mappings. It is the service's only
     `measured` collector and re-mapping it would single-handedly mark five
     priority=critical controls as covered on the strength of a flag that suppresses one
     read-only endpoint.
"""

from __future__ import annotations

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from api.routes import govern_compliance_evidence as routes
from models.govern_compliance_evidence import (
    STORAGE_NOT_PERSISTED_NOTE,
    AvaControl,
    ComplianceFramework,
    EvidenceItem,
    EvidenceType,
)
from services.govern_compliance_evidence_service import (
    FRAMEWORK_MAPPINGS,
    GovernComplianceEvidenceService,
)


@pytest.fixture
def service():
    svc = GovernComplianceEvidenceService(region="us-east-1")
    # Class-level dict shared across instances - the very property under test. Clear it so
    # ordering between tests cannot decide an assertion.
    GovernComplianceEvidenceService._evidence_store.clear()
    yield svc
    GovernComplianceEvidenceService._evidence_store.clear()


@pytest.fixture
def client(monkeypatch, service):
    """TestClient over just the compliance-evidence router.

    AUTHORIZATION IS STATED, NOT INHERITED. `core.rbac._extract_role` is what
    `require_role`'s checker consults, looked up as a module global at call time, so
    patching it sits BELOW the dev-auth bypass, the JWKS path and `x-user-role`. These
    cases used to pass only because `USE_DEV_AUTH`'s Field default was True; that default
    was removed on 2026-10-28 and 7 cases here turned 401. Full reasoning in the `_client`
    docstring of tests/test_govern_operations_write_path.py.
    """
    from core import rbac
    from core.rbac import Role

    monkeypatch.setattr(rbac, "_extract_role", lambda _request: Role.ADMIN)
    monkeypatch.setattr(routes, "_service", service, raising=False)
    app = FastAPI()
    app.include_router(routes.router)
    return TestClient(app)


# ─────────────────── 1. Every exposed response discloses the storage ───────────────────


@pytest.mark.parametrize(
    "path",
    [
        "/govern/compliance-evidence/frameworks/soc2/coverage",
        "/govern/compliance-evidence/frameworks/soc2/report",
        "/govern/compliance-evidence/frameworks/soc2/export",
        "/govern/compliance-evidence/frameworks/soc2/evidence/CC6.1",
    ],
)
def test_the_response_says_it_is_not_persisted(client, path):
    resp = client.get(path)

    assert resp.status_code == 200
    body = resp.json()
    # A field, not only prose: a machine consumer has to be able to gate on it.
    assert body["persisted"] is False
    assert body["note"] == STORAGE_NOT_PERSISTED_NOTE
    assert "PROCESS MEMORY" in body["note"]
    assert "does not survive a restart" in body["note"]
    assert "each worker holds a different store" in body["note"]
    assert "no hash chain" in body["note"]


def test_the_export_repeats_the_caveat_inside_the_attestation_statement(client):
    """The statement is the prose an auditor reads and copies out. A disclosure that lives
    only in a sibling field does not travel with the claim."""
    body = client.get("/govern/compliance-evidence/frameworks/soc2/export").json()

    assert "STORAGE:" in body["attestation_statement"]
    assert "PROCESS MEMORY" in body["attestation_statement"]
    # And the nested report carries it independently.
    assert body["report"]["persisted"] is False


def test_the_evidence_really_does_vanish_when_the_store_is_dropped(client, service):
    """Not a claim about a hypothetical restart - the store is a dict, and this is it."""
    client.get("/govern/compliance-evidence/frameworks/soc2/evidence/CC6.1")
    assert service.has_collected_evidence(ComplianceFramework.SOC2, "CC6.1")

    GovernComplianceEvidenceService._evidence_store.clear()

    assert not service.has_collected_evidence(ComplianceFramework.SOC2, "CC6.1")


# ─────────────────── 2. The route no longer owns the storage shape ───────────────────


def test_the_refresh_route_goes_through_a_service_method(client, service, monkeypatch):
    """It used to be `del service._evidence_store[f"{fw.value}#{control_id}"]` - the route
    reaching past the service into a private attribute AND rebuilding the key format, so
    the storage shape had two owners."""
    seen = []
    original = service.discard_collected_evidence

    def spy(framework, control_id):
        seen.append((framework, control_id))
        return original(framework, control_id)

    monkeypatch.setattr(service, "discard_collected_evidence", spy)

    resp = client.post("/govern/compliance-evidence/frameworks/soc2/evidence/CC6.1/refresh")

    assert resp.status_code == 200
    assert seen == [(ComplianceFramework.SOC2, "CC6.1")]


def test_the_route_module_does_not_touch_the_private_store():
    """Strict on purpose: the name must not appear in the route module at all, so a future
    edit cannot quietly reach back in. The comment there describes the old access without
    spelling it."""
    import inspect

    source = inspect.getsource(routes)
    assert "_evidence_store" not in source


def test_discard_reports_whether_anything_was_there(service):
    assert service.discard_collected_evidence(ComplianceFramework.SOC2, "CC6.1") is False

    service.collect_evidence(ComplianceFramework.SOC2, "CC6.1")

    assert service.discard_collected_evidence(ComplianceFramework.SOC2, "CC6.1") is True
    assert service.discard_collected_evidence(ComplianceFramework.SOC2, "CC6.1") is False


def test_the_key_format_has_one_owner(service):
    assert service._control_key(ComplianceFramework.SOC2, "CC6.1") == "soc2#CC6.1"


# ─────────────────── 3. No fake integrity ───────────────────


def test_no_hash_chain_was_invented(service):
    """A digest over a dict that dies on restart would make the payload look more
    trustworthy without making it more trustworthy."""
    forbidden = {"prev_hash", "hash", "digest", "sha256", "signature", "chain_index", "sequence"}

    assert not forbidden & set(EvidenceItem.model_fields)

    report = service.generate_report(ComplianceFramework.SOC2)
    assert not forbidden & set(type(report).model_fields)
    export = service.export_evidence(ComplianceFramework.SOC2)
    assert not forbidden & set(type(export).model_fields)


# ─────────────────── 4. 0.0% is the honest number ───────────────────


# MAPPED frameworks only, and the restriction is the point.
#
# This was `list(ComplianceFramework)` until 2026-11-30, when two MODELLED-BUT-UNMAPPED
# frameworks were added to the enum (`nist-sp-800-53-r5`, `cri-profile`). A framework with
# zero control mappings satisfies "coverage stays zero" BY CONSTRUCTION: there is no control
# to collect for, so the assertions below pass without exercising the property the test
# exists to pin - that a real control set, swept end to end, still reports 0% because every
# collector returns an illustrative example. Auto-enrolling them would have made this gate
# wider and weaker at the same time, and the suite would have gone green either way.
#
# Unmapped frameworks are covered instead by
# tests/test_govern_compliance_framework_accounting.py, which asserts the thing that IS true
# of them: that they declare themselves unmapped rather than reporting a measured 0%.
_MAPPED_FRAMEWORKS = [fw for fw, rows in FRAMEWORK_MAPPINGS.items() if rows]


def test_the_mapped_framework_population_is_not_empty():
    """Guards the parametrize above against becoming vacuous as a whole.

    If `FRAMEWORK_MAPPINGS` were ever emptied, `_MAPPED_FRAMEWORKS` would be `[]`, pytest
    would collect zero cases for the test below, and a suite with the central coverage
    property entirely absent would still report success.
    """
    assert len(_MAPPED_FRAMEWORKS) >= 6, (
        f"Only {len(_MAPPED_FRAMEWORKS)} frameworks carry control mappings. The coverage "
        "gate below is parametrized over this list, so a shrinking population silently "
        "shrinks the gate."
    )


@pytest.mark.parametrize("framework", _MAPPED_FRAMEWORKS, ids=lambda f: f.value)
def test_coverage_stays_zero_because_nothing_is_measured(service, framework):
    """Coverage counts only `provenance="measured"` evidence, and every referenced
    collector returns an illustrative worked example. Do not raise this by relabelling a
    collector - the number is correct and the collectors are what is missing."""
    # generate_report collects for every control it has not seen, so this is a full pass
    # over the framework rather than a read of an empty store.
    report = service.generate_report(framework)
    coverage = service.get_framework_coverage(framework)

    # The denominator must be real, or "0 covered" is arithmetic rather than a measurement.
    assert report.total_controls > 0
    assert coverage.total_controls > 0

    assert report.coverage_percentage == 0.0
    assert report.covered_controls == 0
    assert coverage.coverage_percentage == 0.0
    assert coverage.covered_controls == 0


def test_every_collected_item_declares_itself_illustrative(service):
    resp = service.collect_evidence(ComplianceFramework.SOC2, "CC6.1")

    assert resp.evidence_items
    assert all(item.provenance == "illustrative" for item in resp.evidence_items)


# ─────────────────── 5. KILLSWITCH stays unmapped ───────────────────


def test_the_killswitch_is_not_mapped_back_into_any_framework():
    """`_collect_killswitch_evidence` is the only `measured` collector in the service and
    coverage credits a control as soon as one measured item exists, so re-mapping it would
    mark SOC 2 CC6.6, NIST AI RMF MANAGE 2.1 and 4.1, ISO 42001 10.1 and GDPR Art. 22 as
    covered - five priority=critical controls that each require the ability to STOP an AI
    system - on the strength of a flag that suppresses one read-only endpoint. Its own
    docstring forbids the re-map until the mechanism can be read as state."""
    for framework, mappings in FRAMEWORK_MAPPINGS.items():
        for mapping in mappings:
            assert AvaControl.KILLSWITCH not in mapping.ava_controls, (
                f"{framework.value}#{mapping.control_id}"
            )
            assert EvidenceType.KILLSWITCH_STATUS not in mapping.evidence_types, (
                f"{framework.value}#{mapping.control_id}"
            )


def test_the_killswitch_collector_is_still_unreferenced_by_the_dispatcher(service):
    """Intentionally dead code, kept because it is a correct reading of a real source."""
    assert hasattr(service, "_collect_killswitch_evidence")
    assert service._collect_evidence_by_type(
        EvidenceType.KILLSWITCH_STATUS,
        FRAMEWORK_MAPPINGS[ComplianceFramework.SOC2][0],
    ) is not None  # the dispatcher still knows the type...
    # ...but nothing asks for it, which is what keeps it out of coverage.
    mapped_types = {
        t for mappings in FRAMEWORK_MAPPINGS.values() for m in mappings for t in m.evidence_types
    }
    assert EvidenceType.KILLSWITCH_STATUS not in mapped_types
