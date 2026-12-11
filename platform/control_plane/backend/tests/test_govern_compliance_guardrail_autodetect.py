"""Auto-detection must not PERSIST a guardrail coverage pass from an existence check.

This is the surviving sibling of the defect fixed in `test_govern_guardrail_coverage.py`.
That one covered the read path (`GovernControlsService._evaluate_bedrock_guardrails`), which
recomputes its verdict on every request. This one covers
`GovernComplianceService.run_auto_detection`, which **writes its verdict down**: a non-empty
`bedrock:ListGuardrails` stamped `ControlStatus.PASS` at confidence 0.9 with the evidence
"N guardrails configured" onto five controls, into the attestation table, where it is read
back later as an attestation of record and counted in the reported posture.

Three of those five are prevention / firewalling controls - AIR-PREV-003 (User/App/Model
firewalling), AIR-PREV-017 (AI firewall implementation), LLM01-1 (prompt injection) - whose
entire claim is about ATTACHMENT. A guardrail can exist in an account with nothing attached
to it anywhere, which is exactly the reference estate: every classic agent whose
configuration can be read returns a null `guardrailConfiguration`.

What these tests pin:

  1. A PASS is written only for `GuardrailCoverage.fully_covered` - every fleet agent
     readable AND every one of them protected.
  2. Each non-passing shape is written as such, and none of them silently falls back to the
     existence answer: some unprotected, all unprotected, nothing unmeasurable, fleet
     unreadable.
  3. An account with no guardrails at all still fails, without consulting the fleet.
  4. The stored row's own notes say which question the numbers answered, in the same words
     the read path uses.
  5. A stale PASS left by the old existence probe is CORRECTED on the next run - the half
     that matters most, because a persisted verdict outlives the request that made it.
  6. A human's manual attestation is still never overwritten.
  7. An AWS error quoted into the stored evidence is masked.

`GovernComplianceService` takes the fleet aggregator by constructor injection and
`self.table = None` routes every write to the in-memory store, so the whole scan runs with
no AWS and no DynamoDB.
"""

from __future__ import annotations

import asyncio

import pytest
from botocore.exceptions import ClientError

from models.govern_compliance import ControlAttestation, ControlStatus
from models.govern_fleet import FleetSummary, FleetSummaryResponse
from models.govern_region_provenance import RegionProvenance
from services import govern_compliance_service as svc_module
from services.govern_compliance_service import GovernComplianceService

# Never a real account id in a test.
_FAKE_ACCOUNT = "123456789012"

# The five controls this probe asserts AT THE LADDER'S OWN VERDICT. Pinned here so adding a
# sixth has to be a deliberate edit to a test that explains what the evidence is.
_GUARDRAIL_CONTROLS = {
    ("finos-air", "AIR-SEC-010"),
    ("finos-air", "AIR-PREV-003"),
    ("finos-air", "AIR-PREV-017"),
    ("owasp-llm-top10", "LLM01-1"),
    ("owasp-llm-top10", "LLM02-1"),
}

# The two HKMA ART controls that take the SAME measurement but CANNOT inherit its verdict.
#
# Kept separate from the five rather than appended to them, because that separation is the
# behaviour under test: R.5.3's own text says institutions "should not rely solely on model
# instructions or filters", and T.7 conjoins the safeguard with a documented decision rule
# for withholding an output, so guardrail coverage is partial evidence for both. They are
# capped at IN_PROGRESS and at _HKMA_LAYERED_EVIDENCE_CAP, which is why the ladder's exact
# status/confidence assertions below iterate the five and these two are asserted explicitly.
_HKMA_GUARDRAIL_CONTROLS = {
    ("hkma-art", "HKMA-R-5.3"),
    ("hkma-art", "HKMA-T-7"),
}

# Every control the guardrail probe writes, under any verdict. The set equality assertions
# use this so a NEW control attached to this probe still fails a test rather than slipping in.
_ALL_GUARDRAIL_SOURCED_CONTROLS = _GUARDRAIL_CONTROLS | _HKMA_GUARDRAIL_CONTROLS


# ─────────────────── Doubles ───────────────────


class _FakePageIterator:
    def __init__(self, pages):
        self._pages = pages
        # Never truncated here: the fakes return one complete page, so `_count_phrase`
        # emits an exact count rather than an "at least N" hedge.
        self.resume_token = None

    def __iter__(self):
        return iter(self._pages)


class _FakePaginator:
    def __init__(self, pages):
        self._pages = pages

    def paginate(self, **kwargs):
        return _FakePageIterator(self._pages)


class FakeBedrock:
    """Just the guardrail inventory, in the shape `paginate_bounded` consumes."""

    def __init__(self, guardrails, raises=None):
        self._pages = [{"guardrails": list(guardrails)}]
        self._raises = raises

    def can_paginate(self, op_name):
        return op_name == "list_guardrails"

    def get_paginator(self, op_name):
        assert op_name == "list_guardrails"
        if self._raises is not None:
            raise self._raises
        return _FakePaginator(self._pages)


class FakeFleet:
    """Returns a scripted FleetSummaryResponse, or raises."""

    def __init__(self, response=None, raises=None):
        self._response = response
        self._raises = raises
        self.calls = 0

    def get_summary(self):
        self.calls += 1
        if self._raises is not None:
            raise self._raises
        return self._response


def _fleet_response(
    *, total: int, unmeasured: int, unprotected, live: bool = True, note=None
) -> FleetSummaryResponse:
    return FleetSummaryResponse(
        summary=FleetSummary(
            total=total,
            policy_unmeasured=unmeasured,
            unprotected=unprotected,
            live=live,
        ),
        live=live,
        source="test-fleet",
        note=note,
        regions=RegionProvenance(queried=["us-east-1"], reachable=["us-east-1"]),
    )


@pytest.fixture(autouse=True)
def _isolated_store():
    """`_mem_attestations` and the table flags are CLASS state; snapshot and restore them."""
    saved_rows = dict(GovernComplianceService._mem_attestations)
    saved_ok = GovernComplianceService._table_ok
    saved_at = GovernComplianceService._table_failed_at
    GovernComplianceService._mem_attestations = {}
    yield
    GovernComplianceService._mem_attestations = saved_rows
    GovernComplianceService._table_ok = saved_ok
    GovernComplianceService._table_failed_at = saved_at


def _service(
    monkeypatch, *, guardrails=None, fleet=None, bedrock_raises=None
) -> GovernComplianceService:
    """A service whose only reachable AWS call is `bedrock:ListGuardrails`.

    Every other probe in the scan gets a client that refuses to be built, so each one takes
    its own `except Exception` branch. That both keeps the test offline and asserts that this
    arm's verdict owes nothing to the other eight.
    """
    if guardrails is None:
        guardrails = [{"id": "gr-1", "name": "fsi-pii", "status": "READY"}]
    bedrock = FakeBedrock(guardrails, raises=bedrock_raises)

    def fake_client(service, **kwargs):
        if service == "bedrock":
            return bedrock
        raise RuntimeError(f"{service} is not available in this test")

    monkeypatch.setattr(svc_module.boto3, "client", fake_client)

    service = GovernComplianceService(
        table_name="test-compliance",
        region="us-east-1",
        govern_region="us-east-1",
        fleet_service=fleet,
    )
    # Route every write to the in-memory store; see _check_table.
    service.table = None
    return service


def _run(service) -> dict:
    """Run the scan and return the guardrail results keyed by (framework, control)."""
    results = asyncio.run(service.run_auto_detection())
    return {
        (r.framework_id, r.control_id): r
        for r in results
        if r.source == "bedrock-guardrails"
    }


def _stored(service, framework_id: str, control_id: str) -> ControlAttestation:
    row = service.get_attestation(framework_id, control_id)
    assert row is not None, f"nothing was persisted for {framework_id}/{control_id}"
    return row


# ─────────────────── 1. What a persisted PASS costs ───────────────────


def test_full_measured_coverage_is_the_only_pass(monkeypatch):
    fleet = FakeFleet(_fleet_response(total=5, unmeasured=0, unprotected=0))
    service = _service(monkeypatch, fleet=fleet)

    detected = _run(service)

    assert set(detected) == _ALL_GUARDRAIL_SOURCED_CONTROLS
    for key in _GUARDRAIL_CONTROLS:
        result = detected[key]
        assert result.detected_status is ControlStatus.PASS, key
        assert result.confidence == pytest.approx(0.9)
        assert "all 5 fleet agents with readable configuration have one attached" in result.details
    assert _stored(service, "finos-air", "AIR-PREV-003").status is ControlStatus.PASS
    # FULL measured coverage, and the HKMA pair STILL does not pass. This is the assertion
    # that keeps a layered-security control from being satisfied by its filter layer alone.
    for key in _HKMA_GUARDRAIL_CONTROLS:
        result = detected[key]
        assert result.detected_status is ControlStatus.IN_PROGRESS, key
        assert result.confidence == pytest.approx(0.7)
        assert "should not rely solely on model instructions or filters" in result.details
        assert "can therefore never be passed from here" in result.details
        assert _stored(service, *key).status is ControlStatus.IN_PROGRESS
    # Two joins in one scan: this arm's coverage measurement, plus the HKMA-A-3 inventory
    # census in probe 10. Both read the same 120s-TTL-cached get_summary(), so in production
    # the second is free; the double here counts raw calls.
    assert fleet.calls == 2


def test_existence_alone_no_longer_writes_a_pass(monkeypatch):
    """THE regression. 4 guardrails exist; not one of the 7 readable agents has one."""
    fleet = FakeFleet(_fleet_response(total=38, unmeasured=31, unprotected=7))
    service = _service(
        monkeypatch,
        guardrails=[{"id": f"gr-{i}", "name": f"g{i}", "status": "READY"} for i in range(4)],
        fleet=fleet,
    )

    detected = _run(service)

    assert set(detected) == _ALL_GUARDRAIL_SOURCED_CONTROLS
    for key, result in detected.items():
        # The measured shortfall is a finding for every one of the seven, HKMA included: a
        # named layer being absent across the whole readable fleet is a gap under any
        # reading of the control.
        assert result.detected_status is ControlStatus.FAIL, key
        # The existence half survives, as the prerequisite it always was.
        assert "4 guardrails exist in this account/region" in result.details
        # The coverage half is the verdict.
        assert (
            "NO guardrail is attached to any of the 7 fleet agents whose configuration "
            "could be read" in result.details
        )
    for key in _GUARDRAIL_CONTROLS:
        assert detected[key].confidence == pytest.approx(0.85)
    # Same outcome, lower confidence: the ladder is 0.85 confident about the COVERAGE
    # claim, and this file is less confident about the CONTROL claim, because the control
    # spans layers the measurement never looked at.
    for key in _HKMA_GUARDRAIL_CONTROLS:
        assert detected[key].confidence == pytest.approx(0.7)
    for framework_id, control_id in _ALL_GUARDRAIL_SOURCED_CONTROLS:
        assert _stored(service, framework_id, control_id).status is ControlStatus.FAIL


def test_some_agents_unprotected_is_not_written_as_a_pass(monkeypatch):
    fleet = FakeFleet(_fleet_response(total=10, unmeasured=0, unprotected=3))
    service = _service(monkeypatch, fleet=fleet)

    detected = _run(service)

    for key, result in detected.items():
        assert result.detected_status is not ControlStatus.PASS, key
        assert result.detected_status is ControlStatus.IN_PROGRESS
        assert (
            "3 of 10 fleet agents with readable configuration have no guardrail attached"
            in result.details
        )
    assert _stored(service, "owasp-llm-top10", "LLM01-1").status is ControlStatus.IN_PROGRESS


def test_unmeasured_agents_block_the_pass(monkeypatch):
    """Every readable agent IS protected, and that is still not fleet-wide coverage.

    AgentCore publishes no guardrail field, so 31 runtimes are UNKNOWN. Folding them into
    "protected" is the defect; folding them into "unprotected" would invent a finding about
    them. `fully_covered` therefore requires unmeasured == 0.
    """
    fleet = FakeFleet(_fleet_response(total=38, unmeasured=31, unprotected=0))
    service = _service(monkeypatch, fleet=fleet)

    detected = _run(service)

    for key, result in detected.items():
        assert result.detected_status is not ControlStatus.PASS, key
        assert result.detected_status is ControlStatus.IN_PROGRESS
        assert result.confidence == pytest.approx(0.6)
        assert (
            "31 of 38 fleet agents expose no readable guardrail field, so their coverage is "
            "unknown rather than absent" in result.details
        )


def test_no_agent_measurable_at_all_is_not_written_as_a_pass(monkeypatch):
    """`unprotected=None` is "nobody was readable", not a measured zero."""
    fleet = FakeFleet(_fleet_response(total=38, unmeasured=38, unprotected=None))
    service = _service(monkeypatch, fleet=fleet)

    detected = _run(service)

    for key, result in detected.items():
        assert result.detected_status is not ControlStatus.PASS, key
        assert result.confidence == pytest.approx(0.3)
        assert "no fleet agent's guardrail configuration could be read" in result.details


# ─────────────────── 2. A missing measurement never falls back to PASS ───────────────────


def test_coverage_unreadable_is_not_written_as_a_pass(monkeypatch):
    fleet = FakeFleet(raises=RuntimeError("fleet aggregation exploded"))
    service = _service(monkeypatch, fleet=fleet)

    detected = _run(service)

    assert set(detected) == _ALL_GUARDRAIL_SOURCED_CONTROLS
    for key, result in detected.items():
        assert result.detected_status is not ControlStatus.PASS, key
        assert result.detected_status is ControlStatus.IN_PROGRESS
        # Lower than any measured verdict, and far below the 0.9 the existence check claimed.
        # The HKMA cap is a ceiling, not a floor, so it leaves 0.3 alone.
        assert result.confidence == pytest.approx(0.3)
        assert "per-agent coverage was NOT measured" in result.details
        assert "establishes no agent as protected" in result.details


def test_a_non_live_fleet_response_is_treated_as_no_measurement(monkeypatch):
    """live=False means the fleet served a fallback; its counters describe nothing."""
    fleet = FakeFleet(
        _fleet_response(
            total=0, unmeasured=0, unprotected=None, live=False, note="all regions unreachable"
        )
    )
    service = _service(monkeypatch, fleet=fleet)

    detected = _run(service)

    for key, result in detected.items():
        assert result.detected_status is not ControlStatus.PASS, key
        assert "all regions unreachable" in result.details


def test_an_aws_error_quoted_into_the_stored_evidence_is_masked(monkeypatch):
    """An AccessDenied message quotes the caller's own role ARN and account id."""
    fleet = FakeFleet(
        raises=ClientError(
            {
                "Error": {
                    "Code": "AccessDeniedException",
                    "Message": (
                        f"User: arn:aws:sts::{_FAKE_ACCOUNT}:assumed-role/AvaBackend/session "
                        "is not authorized to perform: bedrock:ListAgents"
                    ),
                }
            },
            "ListAgents",
        )
    )
    service = _service(monkeypatch, fleet=fleet)

    detected = _run(service)

    for result in detected.values():
        assert _FAKE_ACCOUNT not in result.details
        assert "arn:aws:sts::" not in result.details
    # And in the row that gets read back later, which is the copy that outlives the request.
    notes = _stored(service, "finos-air", "AIR-SEC-010").notes or ""
    assert _FAKE_ACCOUNT not in notes
    assert "arn:aws:sts::" not in notes


# ─────────────────── 3. An empty account ───────────────────


def test_no_guardrails_at_all_still_fails_without_consulting_the_fleet(monkeypatch):
    fleet = FakeFleet(_fleet_response(total=5, unmeasured=0, unprotected=0))
    service = _service(monkeypatch, guardrails=[], fleet=fleet)

    detected = _run(service)

    assert set(detected) == _ALL_GUARDRAIL_SOURCED_CONTROLS
    for key, result in detected.items():
        assert result.detected_status is ControlStatus.FAIL, key
        assert "No Bedrock guardrails exist in this account/region" in result.details
    for key in _GUARDRAIL_CONTROLS:
        assert detected[key].confidence == pytest.approx(0.95)
    for key in _HKMA_GUARDRAIL_CONTROLS:
        assert detected[key].confidence == pytest.approx(0.7)
    # THIS ARM is answerable from one call: nothing exists that COULD be attached, so it
    # must not join the fleet at all. The single call recorded here belongs to the
    # HKMA-A-3 inventory census in probe 10, which is proved by its own stored row - the
    # guardrail arm's evidence says in words that it did not consult coverage.
    assert fleet.calls == 1
    for key in _ALL_GUARDRAIL_SOURCED_CONTROLS:
        assert "Per-agent coverage was not consulted" in detected[key].details
    assert _stored(service, "hkma-art", "HKMA-A-3") is not None
    assert _stored(service, "owasp-llm-top10", "LLM02-1").status is ControlStatus.FAIL


def test_a_failed_guardrail_read_attests_nothing_at_all(monkeypatch):
    """An empty item list after a failed call is an artifact, not an empty account.

    `PageResult` says so explicitly, and the distinction decides whether a throttle gets
    written down as "no guardrails exist". Nothing is written, in either direction.
    """
    fleet = FakeFleet(_fleet_response(total=5, unmeasured=0, unprotected=0))
    service = _service(
        monkeypatch,
        fleet=fleet,
        bedrock_raises=ClientError(
            {"Error": {"Code": "ThrottlingException", "Message": "Rate exceeded"}},
            "ListGuardrails",
        ),
    )

    detected = _run(service)

    assert detected == {}
    for framework_id, control_id in _ALL_GUARDRAIL_SOURCED_CONTROLS:
        assert service.get_attestation(framework_id, control_id) is None
    # THIS ARM made no join - it returned before reaching the fleet. The one recorded call
    # is the HKMA-A-3 inventory census in probe 10, which is a different measurement of a
    # different control and is unaffected by a ListGuardrails throttle. Its row proves
    # which caller spent the call.
    assert fleet.calls == 1
    assert service.get_attestation("hkma-art", "HKMA-A-3") is not None


# ─────────────────── 4. The written row is the thing that matters ───────────────────


def test_a_stale_pass_from_the_old_existence_probe_is_corrected(monkeypatch):
    """The reason this path was the dangerous half: its verdict is stored.

    A row the old probe wrote keeps claiming PASS until something overwrites it. Re-running
    the scan has to flip it, not skip it.
    """
    fleet = FakeFleet(_fleet_response(total=38, unmeasured=31, unprotected=7))
    service = _service(monkeypatch, fleet=fleet)
    GovernComplianceService._mem_attestations["finos-air#AIR-PREV-017"] = ControlAttestation(
        control_id="AIR-PREV-017",
        framework_id="finos-air",
        status=ControlStatus.PASS,
        notes="Auto-detected from bedrock-guardrails: 4 guardrails configured",
        auto_detected=True,
        auto_detection_source="bedrock-guardrails",
    )

    _run(service)

    row = _stored(service, "finos-air", "AIR-PREV-017")
    assert row.status is ControlStatus.FAIL
    assert "guardrails configured" not in (row.notes or "")
    assert "NO guardrail is attached" in (row.notes or "")


def test_the_stored_note_says_which_question_was_answered(monkeypatch):
    fleet = FakeFleet(_fleet_response(total=38, unmeasured=31, unprotected=7))
    service = _service(monkeypatch, fleet=fleet)

    _run(service)

    row = _stored(service, "finos-air", "AIR-PREV-003")
    assert row.auto_detected is True
    assert row.auto_detection_source == "bedrock-guardrails"
    notes = row.notes or ""
    # The caveat the measurement cannot remove travels with the verdict.
    assert (
        "A guardrail passed per request at invocation time leaves no trace on the agent "
        "resource and is not visible to this check." in notes
    )


def test_a_manual_attestation_is_still_never_overwritten(monkeypatch):
    """A human's verdict outranks the scanner's, in both directions."""
    fleet = FakeFleet(_fleet_response(total=5, unmeasured=0, unprotected=0))
    service = _service(monkeypatch, fleet=fleet)
    GovernComplianceService._mem_attestations["owasp-llm-top10#LLM02-1"] = ControlAttestation(
        control_id="LLM02-1",
        framework_id="owasp-llm-top10",
        status=ControlStatus.FAIL,
        notes="Reviewed by the second line: output filtering is not enabled on the broker bot",
        auto_detected=False,
        updated_by="risk@example.com",
    )

    _run(service)

    row = _stored(service, "owasp-llm-top10", "LLM02-1")
    assert row.status is ControlStatus.FAIL
    assert row.updated_by == "risk@example.com"
    # The other four still took the measured verdict.
    assert _stored(service, "finos-air", "AIR-SEC-010").status is ControlStatus.PASS
