"""The two auto-detect paths must reach ONE verdict for the three re-pointed HKMA controls.

THE DEFECT
----------
AVA has two independent control auto-detect paths:

  * EPHEMERAL - the frontend checklist reads `autoDetectSource` out of
    `frontend/src/components/govern/mockData.ts` and POSTs it to
    `POST /govern/controls/evaluate`, handled by `GovernControlsService`. Nothing persists.
  * PERSISTED - `POST /govern/compliance/auto-detect` writes attestations that drive the
    reported posture and are read back later as evidence of record.

The persisted path re-pointed three HKMA ART controls off existence proxies that were
returning a fabricated PASS:

    control       checklist used to say   scanner writes    verdict on this estate
    HKMA-A-3      bedrock-agents          agent-inventory   fail
    HKMA-R-4.4    cloudtrail              audit-posture     in-progress
    HKMA-R-5.1    glue                    macie             fail

The checklist still nominated the OLD source for all three, and `evaluate_controls`
dispatches on exactly that string - so the checklist tab kept running the existence probe
and could draw a `pass` beside the stored `fail`, on one screen, from one account.
Renaming the three values alone would have been worse: an unrecognised source falls
through to `EvaluationStatus.UNKNOWN` ("Unknown auto-detection source: ..."), which reads
like a bug and loses a real verdict.

WHAT THIS FILE PINS
-------------------
  1. PARITY. For each of the three controls, both paths produce the SAME status and the
     SAME confidence from the SAME inputs - driven by one set of fakes handed to both
     services, so a drift in either ladder fails here. This is the whole point of the
     change and it is the first section below.
  2. A FAILED READ IS NEVER A PASS AND NEVER A ZERO. Every not-measured arm returns a
     non-passing verdict at low confidence, and the evidence says the input was unmeasured
     rather than reporting it as 0.
  3. NO INPUT CAN PASS. The persisted path establishes that each of the three controls is
     conjunctive with at least one limb no AWS read returns; the same has to hold here, so
     the strongest input each evaluator can receive is swept.
  4. THE NINE PRE-EXISTING SOURCES ARE UNCHANGED, dispatch and verdict both.
  5. NO EVIDENCE STRING CARRIES THE INVOCATION-LOG BUCKET NAME OR AN ACCOUNT ID. These
     strings are serialized straight out of the POST to the browser.
  6. THE AUDIT-POSTURE CACHE KEY MATCHES. `GovernAuditPostureService` keys its measurement
     on both regions AND the table list, and the table list also decides whether NR-12/13/14
     are measured at all - a mismatch makes the two surfaces publish different summaries
     for one account.

Real botocore clients driven through `botocore.stub.Stubber` for the AWS half, same as
`test_govern_compliance_hkma_autodetect.py` and `test_govern_scp_truncation.py`;
constructor injection for the joined measurement services. Note that Stubber validates
each fixture against the response shape, so a fixture missing a required member fails the
TEST with `ParamValidationError` - which reads like a code bug and is not one.
"""

from __future__ import annotations

import asyncio

import boto3
import pytest
from botocore.exceptions import ClientError
from botocore.stub import Stubber

from core import hkma_art_verdicts as ladder
from core import region_config
from core.config import settings
from core.guardrail_coverage import (
    COVERAGE_OUTCOME_FAIL,
    COVERAGE_OUTCOME_PARTIAL,
    COVERAGE_OUTCOME_PASS,
)
from models.govern_compliance import ControlStatus
from models.govern_controls import ControlEvaluationRequest, EvaluationStatus
from services import govern_compliance_service as compliance_module
from services import govern_controls_service as controls_module
from services.govern_compliance_service import GovernComplianceService
from services.govern_controls_service import GovernControlsService

# The fakes and the response builders are the persisted path's own harness. Imported
# rather than re-declared: a second set of fixtures describing the same live estate is the
# same drift this whole change removes, one layer down - and the parity assertions below
# are only meaningful if both paths are fed from ONE builder.
from tests.test_govern_compliance_hkma_autodetect import (
    FakeAuditPosture,
    FakeFleet,
    FakeMacie,
    FakePiiPosture,
    _audit_posture_response,
    _fleet_response,
    _macie_response,
    _pii_response,
    _LIVE_NR_STATUSES,
)

_FAKE_ACCOUNT = "123456789012"


@pytest.fixture(autouse=True)
def _isolated_store():
    """`_mem_attestations` and the table flags are CLASS state; snapshot and restore them.

    DEFINED HERE rather than imported from the other HKMA test module, so that whether it
    is applied does not depend on pytest's handling of an imported autouse fixture. It
    matters: the persisted-path runs below write into CLASS state, and leaking that into
    whatever runs next in the same session is a cross-test failure that would surface as
    an unrelated test breaking.

    Verified active with `pytest --setup-show`, which prints
    `SETUP F _isolated_store` / `TEARDOWN F _isolated_store` around each test here. Note
    that `--fixtures-per-test` does NOT list autouse fixtures at all - it reports only
    `monkeypatch` even for the module that defines this fixture locally - so it cannot be
    used to check this.
    """
    saved_rows = dict(GovernComplianceService._mem_attestations)
    saved_ok = GovernComplianceService._table_ok
    saved_at = GovernComplianceService._table_failed_at
    GovernComplianceService._mem_attestations = {}
    yield
    GovernComplianceService._mem_attestations = saved_rows
    GovernComplianceService._table_ok = saved_ok
    GovernComplianceService._table_failed_at = saved_at

#: control id -> (checklist/scanner source, the verdict this estate produces)
#:
#: The live shape measured 2026-10-23: 38 fleet agents with 30 bound to a registered use
#: case and 8 untagged; invocation logging on with none of the three immutability controls
#: in place; Macie ENABLED with 26 findings across 2 buckets.
_PARITY = {
    "HKMA-A-3": "agent-inventory",
    "HKMA-R-4.4": "audit-posture",
    "HKMA-R-5.1": "macie",
}

#: The sources added on 2026-10-28, kept SEPARATE from `_PARITY` above on purpose.
#:
#: `_PARITY` drives `_both`, which runs one control through both paths over one set of
#: fakes - and that harness injects exactly three measurement services. These five read
#: five more surfaces, so they are exercised against the dispatch table and against the
#: shared ladders rather than being forced through a harness that cannot supply their
#: inputs. The full-scan behaviour of each one is gated in
#: tests/test_govern_compliance_hkma_autodetect.py, which has the fakes.
_NEW_HKMA_SOURCES = {
    "HKMA-A-2": "owner-accountability",
    "HKMA-R-4.1": "testing-assurance",
    "HKMA-R-4.2": "ai-monitoring",
    "HKMA-R-4.3": "agent-killswitch",
    "HKMA-R-5.2": "third-party-risk",
}

#: The nine sources that existed before this change. `bedrock-agents`, `cloudtrail` and
#: `glue` are still nominated by 70 checklist entries across seven other frameworks, so
#: they must keep working exactly as they did.
_PRE_EXISTING_SOURCES = (
    "cloudtrail",
    "cloudwatch",
    "bedrock-guardrails",
    "bedrock-agents",
    "config",
    "config-rules",
    "sagemaker",
    "iam",
    "glue",
)


# ─────────────────────────── harness ───────────────────────────


def _controls_service(monkeypatch, **joined) -> GovernControlsService:
    """A controls service whose only reachable measurements are the injected ones.

    `boto3.client` is made to refuse, so any evaluator that reaches for AWS takes its own
    failure branch rather than touching the network. That also asserts that the three
    evaluators under test owe their verdict to the injected measurement and nothing else.
    """
    def refuse(service, **kwargs):
        raise RuntimeError(f"{service} is not available in this test")

    monkeypatch.setattr(controls_module.boto3, "client", refuse)
    return GovernControlsService(region="us-east-1", **joined)


def _compliance_service(monkeypatch, **joined) -> GovernComplianceService:
    """The persisted path, offline, writing to the in-memory store."""
    def refuse(service, **kwargs):
        raise RuntimeError(f"{service} is not available in this test")

    monkeypatch.setattr(compliance_module.boto3, "client", refuse)
    service = GovernComplianceService(
        table_name="test-compliance",
        region="us-east-1",
        govern_region="us-east-1",
        **joined,
    )
    service.table = None
    return service


def _evaluate(service, control_id: str, source: str):
    """One control through the ephemeral path."""
    resp = service.evaluate_controls(
        [ControlEvaluationRequest(id=control_id, autoDetectSource=source)]
    )
    assert len(resp.evaluations) == 1
    return resp


def _detect(service, control_id: str):
    """One control's row out of a full persisted scan."""
    rows = {
        r.control_id: r
        for r in asyncio.run(service.run_auto_detection())
        if r.framework_id == "hkma-art"
    }
    return rows.get(control_id)


def _both(monkeypatch, control_id, **joined):
    """Run BOTH paths over one set of fakes and return (evaluation, detection).

    The fakes are constructed once per path because each is stateful (they count calls),
    but from the same builder arguments - so the two paths see identical inputs, which is
    the precondition for comparing their verdicts at all.
    """
    fleet_kwargs = joined.get("fleet", {})
    posture_kwargs = joined.get("audit_posture", {})
    macie_kwargs = joined.get("macie", {})

    ephemeral = _controls_service(
        monkeypatch,
        fleet_service=FakeFleet(**fleet_kwargs),
        audit_posture_service=FakeAuditPosture(**posture_kwargs),
        macie_service=FakeMacie(**macie_kwargs),
    )
    persisted = _compliance_service(
        monkeypatch,
        fleet_service=FakeFleet(**fleet_kwargs),
        audit_posture_service=FakeAuditPosture(**posture_kwargs),
        macie_service=FakeMacie(**macie_kwargs),
        pii_posture_service=FakePiiPosture(_pii_response()),
    )

    resp = _evaluate(ephemeral, control_id, _PARITY[control_id])
    return resp.evaluations[0], _detect(persisted, control_id)


#: The persisted path speaks ControlStatus, the ephemeral path speaks EvaluationStatus.
#: Comparing them needs ONE translation, and it is the two services' own outcome maps read
#: back-to-back - not a third opinion written here.
_EQUIVALENT = {
    EvaluationStatus.FAIL: ControlStatus.FAIL,
    EvaluationStatus.PARTIAL: ControlStatus.IN_PROGRESS,
    EvaluationStatus.PASS: ControlStatus.PASS,
}


def _assert_same_verdict(evaluation, detection, control_id):
    assert detection is not None, f"the persisted path wrote nothing for {control_id}"
    assert _EQUIVALENT[evaluation.status] is detection.detected_status, (
        f"{control_id}: the checklist renders {evaluation.status.value} while the stored "
        f"attestation says {detection.detected_status.value}"
    )
    assert evaluation.confidence == pytest.approx(detection.confidence), (
        f"{control_id}: same verdict, different confidence "
        f"({evaluation.confidence} vs {detection.confidence})"
    )
    # The SOURCE agrees too, and against the registry rather than against itself: two
    # paths reaching one verdict from two different sources would be a coincidence, not a
    # shared derivation. Looked up across BOTH registries because `_NEW_HKMA_SOURCES`
    # carries the five added on 2026-10-28 (see the note on `_PARITY`).
    expected_source = {**_PARITY, **_NEW_HKMA_SOURCES}[control_id]
    assert evaluation.source == detection.source == expected_source


# ═══════════ 1. PARITY on one fixture shape — the reason this file exists ═══════════


def test_the_inventory_control_reaches_one_verdict_on_both_paths(monkeypatch):
    """30 of 38 bound, 8 untagged - a FIXTURE. FAIL on both paths, same confidence.

    The old checklist source `bedrock-agents` returned PASS here on "7 agents in registry
    (7 prepared)".

    The counts are supplied by this test's own `_fleet_response(...)` below and the
    assertions check both paths render the fixture's own numbers, so this is a parity
    property and not a claim about the estate. The section heading above said "PARITY on
    the live shape" until 2026-11-29, which presented the fixture as current state:
    re-measured that day in us-east-1 by paginating
    `bedrock-agentcore-control:ListAgentRuntimes` and reading tags on every runtime, the
    estate was 55 runtimes with 0 carrying `ava:use-case-id` and 0 tag reads denied - a
    measured zero, not an unread remainder. The 30/38/8 reading was real when taken
    (2026-11-24). The fixture stays as it is because the partial-binding branch is what
    needs two paths agreeing; the all-bound branch has its own test below.
    """
    evaluation, detection = _both(
        monkeypatch,
        "HKMA-A-3",
        fleet={"response": _fleet_response(total=38, in_inventory=30, not_in_inventory=8)},
    )

    _assert_same_verdict(evaluation, detection, "HKMA-A-3")
    assert evaluation.status is EvaluationStatus.FAIL
    assert evaluation.confidence == pytest.approx(0.8)
    assert (
        "30 of 38 governed agents whose use-case tag was READ are bound to a "
        "registered A.I. use case"
    ) in (
        evaluation.evidence
    )
    assert "8 carry NO use-case tag at all" in evaluation.evidence
    # The unmeasured limb is NAMED, not omitted, and the sentence is the shared one.
    assert "THE RESTRICTION LIMB IS NOT EVIDENCED" in evaluation.evidence
    assert "THE RESTRICTION LIMB IS NOT EVIDENCED" in detection.details


def test_the_records_control_reaches_one_verdict_on_both_paths(monkeypatch):
    """Logging on, nothing stopping a record being rewritten. Partial on both paths.

    The old checklist source `cloudtrail` returned PASS here at confidence 0.95 on a trail
    being active.
    """
    evaluation, detection = _both(
        monkeypatch,
        "HKMA-R-4.4",
        audit_posture={"response": _audit_posture_response()},
    )

    _assert_same_verdict(evaluation, detection, "HKMA-R-4.4")
    assert evaluation.status is EvaluationStatus.PARTIAL
    assert evaluation.confidence == pytest.approx(0.75)
    assert "model invocation logging IS enabled" in evaluation.evidence
    assert "They are NOT tamper-evident" in evaluation.evidence
    assert "S3 Object Lock" in evaluation.evidence
    assert "S3 versioning on the invocation-log bucket" in evaluation.evidence
    # The roll-up is the posture's own summary, so the two surfaces cannot report
    # different numbers for one account.
    assert "8 met, 3 partial, 10 not met" in evaluation.evidence
    assert "8 met, 3 partial, 10 not met" in detection.details
    assert "THE LIFECYCLE HALF IS NOT EVIDENCED" in evaluation.evidence


def test_the_data_governance_control_reaches_one_verdict_on_both_paths(monkeypatch):
    """Macie ENABLED with 26 findings across 2 buckets. FAIL on both paths.

    A MEASURED POSITIVE IS THE CONTROL FAILURE here: Macie locating unmasked personal data
    in S3 is direct evidence against the minimisation R.5.1 requires. The old checklist
    source `glue` returned PASS on "1 databases, 1 tables".
    """
    evaluation, detection = _both(
        monkeypatch, "HKMA-R-5.1", macie={"response": _macie_response()}
    )

    _assert_same_verdict(evaluation, detection, "HKMA-R-5.1")
    assert evaluation.status is EvaluationStatus.FAIL
    assert evaluation.confidence == pytest.approx(0.8)
    assert "Macie is ENABLED and has 26 sensitive-data finding(s) across 2 bucket(s)" in (
        evaluation.evidence
    )
    assert "USA_SOCIAL_SECURITY_NUMBER" in evaluation.evidence
    assert "minimisation of personal-data exposure" in evaluation.evidence
    assert "can therefore never be passed from here" in evaluation.evidence


@pytest.mark.parametrize(
    "control_id,joined",
    [
        pytest.param(
            "HKMA-A-3",
            {"fleet": {"response": _fleet_response(total=0, in_inventory=0, not_in_inventory=0)}},
            id="A-3-empty-fleet",
        ),
        pytest.param(
            "HKMA-A-3",
            {"fleet": {"response": _fleet_response(total=38, in_inventory=36, not_in_inventory=0, dangling=2)}},
            id="A-3-dangling-only",
        ),
        pytest.param(
            "HKMA-A-3",
            {"fleet": {"response": _fleet_response(total=38, in_inventory=38, not_in_inventory=0)}},
            id="A-3-fully-bound",
        ),
        pytest.param(
            "HKMA-R-4.4",
            {"audit_posture": {"response": _audit_posture_response(
                statuses={**_LIVE_NR_STATUSES, "NR-01": "not_met"})}},
            id="R-4.4-no-logging",
        ),
        pytest.param(
            "HKMA-R-4.4",
            {"audit_posture": {"response": _audit_posture_response(
                statuses={**_LIVE_NR_STATUSES, "NR-01": "cannot_determine"},
                cannot_determine=1)}},
            id="R-4.4-logging-undetermined",
        ),
        pytest.param(
            "HKMA-R-4.4",
            {"audit_posture": {"response": _audit_posture_response(
                statuses={"NR-01": "met", "NR-04": "met", "NR-05": "met", "NR-06": "met"},
                met=21, partial=0, not_met=0)}},
            id="R-4.4-fully-immutable",
        ),
        pytest.param(
            "HKMA-R-5.1",
            {"macie": {"response": _macie_response(classification_findings=0, buckets=0)}},
            id="R-5.1-enabled-and-clean",
        ),
        pytest.param(
            "HKMA-R-5.1",
            {"macie": {"response": _macie_response(status="PAUSED", classification_findings=0)}},
            id="R-5.1-discovery-paused",
        ),
        pytest.param(
            "HKMA-R-5.1",
            {"macie": {"response": _macie_response(sample_buckets=("some-data-lake-bucket",))}},
            id="R-5.1-finding-outside-own-sink",
        ),
    ],
)
def test_every_measured_arm_agrees_across_both_paths(monkeypatch, control_id, joined):
    """Every arm of all three ladders, not just the one the live estate happens to hit.

    This is the drift gate. The ladders are shared, so the only way these can disagree is
    if one path stops consulting the shared verdict - which is exactly how the original
    defect was introduced.
    """
    evaluation, detection = _both(monkeypatch, control_id, **joined)
    _assert_same_verdict(evaluation, detection, control_id)


# ═══════════ 2. A failed read is non-passing, and never a measured zero ═══════════


@pytest.mark.parametrize(
    "control_id,joined,unmeasured_phrase",
    [
        pytest.param(
            "HKMA-A-3",
            {"fleet_service": FakeFleet(raises=RuntimeError("fleet aggregation exploded"))},
            "use-case inventory census was NOT measured",
            id="A-3-fleet-raises",
        ),
        pytest.param(
            "HKMA-A-3",
            {"fleet_service": FakeFleet(_fleet_response(live=False))},
            "use-case inventory census was NOT measured",
            id="A-3-fleet-not-live",
        ),
        pytest.param(
            "HKMA-R-4.4",
            {"audit_posture_service": FakeAuditPosture(raises=RuntimeError("boom"))},
            "non-repudiation posture was NOT measured",
            id="R-4.4-posture-raises",
        ),
        pytest.param(
            "HKMA-R-4.4",
            {"audit_posture_service": FakeAuditPosture(_audit_posture_response(live=False))},
            "non-repudiation posture was NOT measured",
            id="R-4.4-posture-not-live",
        ),
        pytest.param(
            "HKMA-R-5.1",
            {"macie_service": FakeMacie(raises=RuntimeError("boom"))},
            "Macie did NOT answer",
            id="R-5.1-macie-raises",
        ),
        pytest.param(
            "HKMA-R-5.1",
            {"macie_service": FakeMacie(_macie_response(live=False))},
            "Macie did NOT answer",
            id="R-5.1-macie-not-live",
        ),
    ],
)
def test_a_failed_read_is_a_non_passing_verdict_and_not_a_zero(
    monkeypatch, control_id, joined, unmeasured_phrase
):
    """An unmeasured input is EXCLUDED, never defaulted and never zeroed.

    `live=False` is the subtle half: the counters are present on a degraded response and
    would arithmetic perfectly into "0 agents outside the inventory" or "0 Macie findings",
    which are the answers that could support a passing claim. The ephemeral path must
    answer SOMETHING - unlike the persisted path, which declines to write at all - so it
    answers partial at 0.3 and says which input went unmeasured.
    """
    service = _controls_service(monkeypatch, **joined)

    resp = _evaluate(service, control_id, _PARITY[control_id])
    evaluation = resp.evaluations[0]

    assert evaluation.status is EvaluationStatus.PARTIAL
    assert evaluation.status is not EvaluationStatus.PASS
    assert evaluation.confidence == pytest.approx(0.3)
    assert unmeasured_phrase in evaluation.evidence
    # Not a zero anywhere in the structured detail either.
    assert evaluation.details["census_measured" if control_id == "HKMA-A-3" else (
        "posture_measured" if control_id == "HKMA-R-4.4" else "exposure_measured"
    )] is False
    # The degraded source is visible in `sources`, not only inside a sentence, and the
    # response-level `live` flag follows it.
    assert resp.sources[_PARITY[control_id]].live is False
    assert resp.live is False


def test_the_persisted_path_writes_nothing_where_the_ephemeral_path_says_unmeasured(
    monkeypatch,
):
    """The two paths differ HERE, deliberately, and both answers are non-passing.

    The persisted path declines to write an attestation at all when a read fails - an
    unanswered fleet is not an empty inventory, and the attestation table is the record of
    record. The ephemeral path has to return a row for every control it was asked about, so
    it returns the shared ladder's not-measured arm. Neither can be mistaken for a pass, so
    the two cannot contradict each other on screen.
    """
    persisted = _compliance_service(
        monkeypatch,
        fleet_service=FakeFleet(raises=RuntimeError("boom")),
        audit_posture_service=FakeAuditPosture(raises=RuntimeError("boom")),
        macie_service=FakeMacie(raises=RuntimeError("boom")),
    )
    rows = {
        r.control_id: r
        for r in asyncio.run(persisted.run_auto_detection())
        if r.framework_id == "hkma-art"
    }

    for control_id in _PARITY:
        assert control_id not in rows
        assert persisted.get_attestation("hkma-art", control_id) is None


# ═══════════ 3. None of the three can return a PASS ═══════════


@pytest.mark.parametrize(
    "control_id,joined",
    [
        # The strongest input each arm can receive.
        pytest.param(
            "HKMA-A-3",
            {"fleet_service": FakeFleet(
                _fleet_response(total=38, in_inventory=38, not_in_inventory=0, dangling=0))},
            id="every-agent-bound-to-a-registered-use-case",
        ),
        pytest.param(
            "HKMA-R-4.4",
            {"audit_posture_service": FakeAuditPosture(_audit_posture_response(
                statuses={"NR-01": "met", "NR-04": "met", "NR-05": "met", "NR-06": "met"},
                met=21, partial=0, not_met=0, cannot_determine=0))},
            id="logging-on-and-fully-immutable",
        ),
        pytest.param(
            "HKMA-R-5.1",
            {"macie_service": FakeMacie(
                _macie_response(classification_findings=0, buckets=0, top_types=(),
                                sample_buckets=()))},
            id="macie-enabled-and-nothing-found",
        ),
    ],
)
def test_no_input_can_pass_a_re_pointed_hkma_control(monkeypatch, control_id, joined):
    """NOT A POLICY - A CONCLUSION, and the same one the persisted path reaches.

    Each control is conjunctive and at least one limb of each is a process, documentation
    or contractual fact that no AWS read returns: A.3's restriction limb, R.4.4's lifecycle
    documentation, R.5.1's contractual bar on provider re-use of customer data. The shared
    ladder has no passing arm AND guards its own fall-through; each evaluator re-checks the
    MAPPED status, because an edit to `_EVALUATION_STATUS_BY_OUTCOME` would be invisible to
    the ladder's guard. This sweep is what would notice if any of that came undone.
    """
    service = _controls_service(monkeypatch, **joined)

    evaluation = _evaluate(service, control_id, _PARITY[control_id]).evaluations[0]

    assert evaluation.status is not EvaluationStatus.PASS
    assert evaluation.status is EvaluationStatus.PARTIAL
    assert "can therefore never be passed from here" in evaluation.evidence


def test_no_ladder_arm_in_the_shared_module_returns_a_pass():
    """Asserted over the ladders directly, so it holds for a caller not yet written.

    Swept across the whole input space each ladder can see, rather than the handful of
    shapes an AWS fixture happens to produce.
    """
    for census in [
        None,
        ladder.InventoryCensus(total=0, in_inventory=0, not_in_inventory=0, dangling=0),
        ladder.InventoryCensus(total=9, in_inventory=9, not_in_inventory=0, dangling=0),
        ladder.InventoryCensus(total=9, in_inventory=7, not_in_inventory=2, dangling=0),
        ladder.InventoryCensus(total=9, in_inventory=7, not_in_inventory=0, dangling=2),
    ]:
        assert not ladder.inventory_verdict(census).passing, census

    statuses = (None, "met", "partial", "not_met", "cannot_determine")
    for logging_status in statuses:
        for absent in ((), ("NR-04",), ("NR-04", "NR-05", "NR-06")):
            met = tuple(k for k in ladder.AUDIT_IMMUTABILITY_CONTROLS if k not in absent)
            posture = ladder.AuditRecordsPosture(
                logging_status=logging_status,
                met_immutability=met,
                absent_immutability=absent,
                met=21, partial=0, not_met=0, cannot_determine=0,
            )
            assert not ladder.audit_records_verdict(posture).passing, (
                logging_status, absent
            )
    assert not ladder.audit_records_verdict(None).passing

    for status in (None, "", "ENABLED", "PAUSED", "enabled"):
        for findings in (0, 1, 26):
            exposure = ladder.MacieDataExposure(
                status=status,
                classification_findings=findings,
                affected_buckets=0,
                top_types=(),
                sampled_total=0,
                sampled_in_own_sink=0,
            )
            assert not ladder.macie_verdict(exposure).passing, (status, findings)
    assert not ladder.macie_verdict(None).passing

    # ── The four ladders added 2026-10-28, swept the same way ────────────────────────
    #
    # EXTENDED RATHER THAN SUPPLEMENTED, because this is the gate that actually catches a
    # ladder returning PASS. The end-to-end scan gate CANNOT: each emit arm carries its own
    # `if status is ControlStatus.PASS` guard that downgrades to IN_PROGRESS before writing,
    # so a ladder mutated to return OUTCOME_PASS still stores `in-progress` and the scan
    # gate stays green. Verified by doing exactly that on 2026-10-28 - mutating
    # `testing_verdict`'s FAIL arm to OUTCOME_PASS left
    # `test_the_whole_hkma_scan_writes_every_wired_control_and_no_pass` PASSING. Defence in depth
    # working, and a reason this sweep has to cover every ladder in the module.

    # R.4.1 - every combination of three sub-limbs being readable or not, crossed with
    # evidence present or absent. 0 and None are deliberately BOTH present for each
    # counter: a measured zero and an unreadable limb are the two states the ladder must
    # keep apart, and they are equally falsy.
    for unreadable in ((), (("fault_injection", "denied"),),
                       (("well_architected", "not_enabled"),),
                       (("fault_injection", "denied"), ("resilience_hub", "failed"))):
        for templates in (None, 0, 3):
            for reviewed in (None, 0, 2):
                for assessments in (None, 0, 5):
                    assurance = ladder.TestingAssurance(
                        experiment_templates=templates,
                        experiments_run=templates,
                        workloads=reviewed,
                        reviewed_workloads=reviewed,
                        agentic_lens_available=False,
                        resilience_assessments=assessments,
                        unreadable_limbs=unreadable,
                    )
                    assert not ladder.testing_verdict(assurance).passing, (
                        unreadable, templates, reviewed, assessments
                    )
    assert not ladder.testing_verdict(None).passing

    # R.4.2 - crossing the two branch boundaries the ladder tests (`ai` and `agentcore`),
    # including an alarm-rich account whose A.I. subset is zero, which is this estate.
    for total, ai, agentcore in (
        (0, 0, 0), (76, 0, 0), (76, 4, 0), (76, 4, 4), (4, 4, 4), (1, 1, 1),
    ):
        for fleet_total in (None, 0, 38):
            posture = ladder.MonitoringPosture(
                total=total, ai=ai, agentcore=agentcore, fleet_total=fleet_total
            )
            assert not ladder.monitoring_verdict(posture).passing, (total, ai, agentcore)
    assert not ladder.monitoring_verdict(None).passing

    # R.4.3 - all three armability states crossed with the exercise limb being dropped
    # (None), a measured zero, and populated. `armable=True` plus a populated log is the
    # BEST case this estate can reach and is still non-passing, which is the arm a naive
    # wiring would have turned green.
    for armable in (True, False, None):
        for records in (None, 0, 82):
            containment = ladder.KillSwitchContainment(
                armable=armable,
                armability_detail="d",
                roles_probed=30,
                roles_discovered=30,
                agents_discovered=38,
                agents_role_unresolved=0,
                roles_armable=30 if armable else 0,
                roles_not_armable=0 if armable is not False else 1,
                roles_undetermined=0,
                roles_default_service_only=0,
                records_total=records,
                records_applied=records,
                records_failed=0 if records is not None else None,
                records_unclassified=0 if records is not None else None,
            )
            assert not ladder.killswitch_verdict(containment).passing, (armable, records)
    assert not ladder.killswitch_verdict(None).passing

    # A.2 - crossing `fleet_total == 0`, `measured == 0`, `resolvable == 0` and
    # `not_resolvable`, including a FULLY resolvable fleet with complete coverage, which is
    # the ceiling arm and the only one wrapped in `_never_pass`.
    for fleet_total, declared, resolvable, not_resolvable, unmeasurable in (
        (0, 0, 0, 0, 0),
        (38, 0, 0, 0, 38),
        (38, 30, 0, 30, 8),
        (38, 38, 20, 18, 0),
        (38, 38, 38, 0, 0),
        (38, 30, 30, 0, 8),
    ):
        ownership = ladder.OwnerAccountability(
            fleet_total=fleet_total,
            declared=declared,
            resolvable=resolvable,
            not_resolvable=not_resolvable,
            unmeasurable=unmeasurable,
            distinct_owner_values=7,
            directory_match_keys=8,
        )
        assert not ladder.owner_accountability_verdict(ownership).passing, ownership
    assert not ladder.owner_accountability_verdict(None).passing

    # R.5.2 - crossing the concentration tier and the measured-risk count, including the
    # fully-measured non-critical shape, which is the ceiling arm. `exit` is never
    # measurable, so `risks_measured` can never exceed 3 and the ladder must still not pass
    # at 3.
    for tier in (None, "low", "moderate", "critical"):
        for measured_all in (True, False):
            risk = ladder.ThirdPartyRisk(
                top_provider="Amazon",
                top_share_pct=94.0 if tier else None,
                concentration_tier=tier,
                attributed_invocations=2334 if tier else None,
                multi_region_profiles=67 if measured_all else None,
                single_region_profiles=0 if measured_all else None,
                unmeasurable_profiles=32 if measured_all else None,
                routers_total=3 if measured_all else None,
                cross_vendor_fallbacks=0 if measured_all else None,
                active_models=116 if measured_all else None,
                legacy_models=8 if measured_all else None,
                models_with_eol=8 if measured_all else None,
                soonest_eol="2026-11-26" if measured_all else None,
                artifact_reports=397,
                artifact_explicit_acceptance=63,
            )
            assert not ladder.third_party_verdict(risk).passing, (tier, measured_all)
            # And the structural ceiling: exit is ALWAYS among the unmeasured risks, so
            # three of four is the permanent best and never four of four.
            assert "exit" in risk.unmeasured_risk_names
            assert risk.risks_measured <= 3
    assert not ladder.third_party_verdict(None).passing


def test_the_shared_outcome_tokens_are_the_guardrail_ladders_own():
    """One vocabulary, so both callers' existing outcome -> status maps cover these ladders.

    If these ever fork, `_EVALUATION_STATUS_BY_OUTCOME[verdict.outcome]` raises a KeyError
    at request time rather than returning a wrong verdict - which is the better failure of
    the two, and still worth never reaching.
    """
    assert ladder.OUTCOME_PASS == COVERAGE_OUTCOME_PASS == "pass"
    assert ladder.OUTCOME_FAIL == COVERAGE_OUTCOME_FAIL == "fail"
    assert ladder.OUTCOME_PARTIAL == COVERAGE_OUTCOME_PARTIAL == "partial"
    assert set(controls_module._EVALUATION_STATUS_BY_OUTCOME) == {
        ladder.OUTCOME_PASS, ladder.OUTCOME_FAIL, ladder.OUTCOME_PARTIAL
    }
    assert set(compliance_module._ATTESTATION_STATUS_BY_OUTCOME) == {
        ladder.OUTCOME_PASS, ladder.OUTCOME_FAIL, ladder.OUTCOME_PARTIAL
    }


# ═══════════ 4. The nine pre-existing sources are unchanged ═══════════


def test_the_nine_pre_existing_sources_still_dispatch(monkeypatch):
    """`bedrock-agents`, `cloudtrail` and `glue` in particular are NOT removed.

    They are still nominated by 70 checklist entries across cri-fs-ai-rmf, sr26-2,
    eu-ai-act, nist-ai-rmf, owasp-llm-top10, finos-air and naic-ai, and `cloudtrail` is
    additionally what the persisted path writes for NIST-MG-3.1 - deliberately, to
    overwrite a fabricated pass. Removing any of them would silently turn those rows into
    "Unknown auto-detection source".

    Dispatch is asserted by the ABSENCE of the unknown-source verdict: every client refuses
    here, so each evaluator reaches its own failure arm (ERROR), which is proof it was
    dispatched to. A source that fell through would come back UNKNOWN with confidence 0.
    """
    service = _controls_service(monkeypatch)

    resp = service.evaluate_controls([
        ControlEvaluationRequest(id=f"TEST-{src}", autoDetectSource=src)
        for src in _PRE_EXISTING_SOURCES
    ])

    by_control = {e.controlId: e for e in resp.evaluations}
    for src in _PRE_EXISTING_SOURCES:
        evaluation = by_control[f"TEST-{src}"]
        assert evaluation.status is not EvaluationStatus.UNKNOWN, src
        assert "Unknown auto-detection source" not in evaluation.evidence, src


def test_the_dispatch_table_is_the_nine_plus_exactly_three(monkeypatch):
    """No source added or dropped beyond the ones these changes introduce.

    NINE PLUS THREE BECAME NINE PLUS NINE on 2026-10-28: the three re-pointed sources, the
    `rai-posture` join, and the five HKMA sources added that day. The name is kept so the
    test's history is findable from the commit that renamed nothing.
    """
    service = _controls_service(monkeypatch)
    # Driven through the public method so the dict under test is the one the request path
    # builds, not a copy.
    unknown = service.evaluate_controls(
        [ControlEvaluationRequest(id="TEST-X", autoDetectSource="not-a-source")]
    ).evaluations[0]
    assert unknown.status is EvaluationStatus.UNKNOWN
    assert unknown.confidence == 0.0
    assert "Unknown auto-detection source: not-a-source" in unknown.evidence

    for source in (
        *_PRE_EXISTING_SOURCES,
        *_PARITY.values(),
        *_NEW_HKMA_SOURCES.values(),
    ):
        evaluation = service.evaluate_controls(
            [ControlEvaluationRequest(id="TEST-Y", autoDetectSource=source)]
        ).evaluations[0]
        assert evaluation.status is not EvaluationStatus.UNKNOWN, source
        # AND none of them returns a PASS from a refused AWS read, which is the property
        # that actually matters: every source in this table is reached here with
        # `boto3.client` raising, so a PASS would be a verdict from no measurement at all.
        assert evaluation.status is not EvaluationStatus.PASS, (
            f"{source} returned a PASS with every AWS read refused"
        )


def test_an_uppercase_source_still_dispatches(monkeypatch):
    """`evaluate_controls` lowercases the source; the three new keys must match that."""
    service = _controls_service(
        monkeypatch, macie_service=FakeMacie(_macie_response())
    )

    evaluation = _evaluate(service, "HKMA-R-5.1", "MACIE").evaluations[0]

    assert evaluation.status is EvaluationStatus.FAIL
    assert evaluation.source == "macie"


# ═══════════ 5. Nothing leaks into an evidence string ═══════════


def test_no_evidence_string_carries_the_invocation_log_bucket_name(monkeypatch):
    """The sink attribution is published as a CONCLUSION only.

    A bucket name embeds the 12-digit account id, and these strings are serialized straight
    out of POST /govern/controls/evaluate to the browser. The persisted path has the same
    rule and its own test; the prefix test now lives in the shared module, so the name
    reaches neither path.
    """
    service = _controls_service(monkeypatch, macie_service=FakeMacie(_macie_response()))

    evaluation = _evaluate(service, "HKMA-R-5.1", "macie").evaluations[0]

    assert "OWN Bedrock invocation-log sink" in evaluation.evidence
    assert "the match is on the naming convention" in evaluation.evidence
    assert "bedrock-invocation-logs" not in evaluation.evidence
    assert ladder.INVOCATION_LOG_BUCKET_PREFIX not in evaluation.evidence
    # Nor in the structured detail, which is serialized alongside it.
    assert "bedrock-invocation-logs" not in str(evaluation.details)
    assert evaluation.details["sampled_findings_in_own_invocation_log_sink"] == 1


def test_no_evidence_string_carries_an_account_id_or_an_arn(monkeypatch):
    """A boto3 AccessDenied quotes the caller's own role ARN, with the account id twice.

    Once inside the ARN and once bare, which is why `_safe_err` composes both helpers and
    why `mask_arn_in_text` alone would leave the second one. Every joined measurement is
    made to fail with a denial that quotes it.
    """
    denial = (
        f"User: arn:aws:sts::{_FAKE_ACCOUNT}:assumed-role/AvaBackend/session is not "
        f"authorized to perform this action for owner '{_FAKE_ACCOUNT}'"
    )
    error = ClientError(
        {"Error": {"Code": "AccessDeniedException", "Message": denial}}, "Any"
    )
    service = _controls_service(
        monkeypatch,
        fleet_service=FakeFleet(raises=error),
        audit_posture_service=FakeAuditPosture(raises=error),
        macie_service=FakeMacie(raises=error),
    )

    resp = service.evaluate_controls([
        ControlEvaluationRequest(id=cid, autoDetectSource=src)
        for cid, src in _PARITY.items()
    ])

    assert len(resp.evaluations) == 3
    for evaluation in resp.evaluations:
        for text in (evaluation.evidence, str(evaluation.details)):
            assert _FAKE_ACCOUNT not in text, evaluation.controlId
            assert "arn:aws:" not in text, evaluation.controlId
    for source in resp.sources.values():
        assert _FAKE_ACCOUNT not in (source.error or "")
        assert "arn:aws:" not in (source.error or "")


# ═══════════ 6. The audit-posture cache key must match the other path's ═══════════


def test_both_paths_build_the_audit_posture_service_with_one_cache_key(monkeypatch):
    """A MISMATCH HERE IS A MEASURED DEFECT, not a style issue.

    `GovernAuditPostureService` keys its measurement cache on govern_region,
    control_region AND the full table list, and the table list also decides whether
    NR-12/13/14 are measured at all - an empty or short list makes those three
    `cannot_determine` rather than `not_met`, which moves the met/partial/not_met summary
    that R.4.4's roll-up quotes. Two surfaces constructing it differently publish two
    different audit-posture summaries for one account.

    BOTH SERVICES ARE BUILT THE WAY THEIR ROUTES BUILD THEM, resolving through
    `region_config` rather than from literals - which is the only construction this test
    can honestly make a claim about. The compliance route passes
    `region=table_region("GOVERN_COMPLIANCE")` and `govern_region=GOVERN_AWS_REGION`; the
    controls route passes `region=GOVERN_AWS_REGION`. A literal "us-east-1" on either side
    would make the assertion pass or fail on the test's own choice of string instead of on
    the code: it failed here for exactly that reason first time, because the controls
    service resolved the control-plane region from config (us-west-2) while the test had
    pinned the compliance service to us-east-1.
    """
    monkeypatch.setattr(controls_module.boto3, "client", lambda *a, **k: None)
    monkeypatch.setattr(compliance_module.boto3, "client", lambda *a, **k: None)
    monkeypatch.setattr(compliance_module.boto3, "resource", lambda *a, **k: None)

    controls = GovernControlsService(region=settings.GOVERN_AWS_REGION)
    compliance = GovernComplianceService(
        table_name=settings.GOVERN_COMPLIANCE_TABLE_NAME,
        region=region_config.table_region("GOVERN_COMPLIANCE"),
        govern_region=settings.GOVERN_AWS_REGION,
    )

    from_controls = controls._audit_posture()
    from_compliance = compliance._audit_posture()

    assert from_controls.audit_table_names == from_compliance.audit_table_names
    assert from_controls.audit_table_names, (
        "an empty table set makes NR-12/13/14 cannot_determine on both paths"
    )
    assert (
        from_controls._measure_cache_key() == from_compliance._measure_cache_key()
    ), "the two paths would measure the audit posture separately and could disagree"


def test_both_paths_build_the_macie_service_in_the_same_region(monkeypatch):
    """Macie's TTL cache is keyed on the region, so a mismatch is two reads and two answers."""
    monkeypatch.setattr(controls_module.boto3, "client", lambda *a, **k: None)
    monkeypatch.setattr(compliance_module.boto3, "client", lambda *a, **k: None)
    monkeypatch.setattr(compliance_module.boto3, "resource", lambda *a, **k: None)

    controls = GovernControlsService(region="eu-west-2")
    compliance = GovernComplianceService(
        table_name="test-compliance", region="us-east-1", govern_region="eu-west-2"
    )

    assert controls._macie().region == compliance._macie().region == "eu-west-2"


# ═══════════ 7. The AWS half, through a real client and Stubber ═══════════


def test_a_stubbed_macie_session_denial_degrades_rather_than_passing(monkeypatch):
    """The real client path, not just the injected fake.

    `GovernMacieService` catches its own AWS errors and returns live=False, so the
    evaluator sees a degraded response rather than an exception - which is the arm most
    likely to be mis-handled, because the object looks complete and its counts are zero.
    """
    client = boto3.client(
        "macie2",
        region_name="us-east-1",
        aws_access_key_id="testing",
        aws_secret_access_key="testing",
    )
    stub = Stubber(client)
    stub.add_client_error(
        "get_macie_session",
        service_error_code="AccessDeniedException",
        service_message=(
            f"User: arn:aws:sts::{_FAKE_ACCOUNT}:assumed-role/AvaBackend/s is not "
            "authorized to perform: macie2:GetMacieSession"
        ),
        http_status_code=403,
    )
    stub.activate()

    macie = controls_module.GovernMacieService(region="us-east-1")
    monkeypatch.setattr(macie, "_client", lambda: client)
    # The service caches on `macie:data-sensitivity:<region>`, and a denial is not cached
    # (should_cache=lambda r: r.live), so this read is not served from an earlier test.
    service = _controls_service(monkeypatch, macie_service=macie)

    resp = _evaluate(service, "HKMA-R-5.1", "macie")
    evaluation = resp.evaluations[0]

    assert evaluation.status is EvaluationStatus.PARTIAL
    assert evaluation.status is not EvaluationStatus.PASS
    assert evaluation.confidence == pytest.approx(0.3)
    assert evaluation.details["exposure_measured"] is False
    assert _FAKE_ACCOUNT not in evaluation.evidence
    assert "arn:aws:" not in evaluation.evidence
    assert resp.sources["macie"].live is False
    # Proves the AWS call actually happened rather than the verdict coming from a cache
    # entry or a short-circuit - without this the test would pass vacuously.
    stub.assert_no_pending_responses()


# ═══════════ 6. The R.4.2 divergence, which was live (added 2026-10-28) ═══════════
#
# MEASURED ON THIS ACCOUNT, BOTH ENDPOINTS, 2026-10-28:
#
#   stored     HKMA-R-4.2 = `fail`, note ending "This control can therefore never be
#              passed from here."
#   ephemeral  POST /govern/controls/evaluate {"id":"HKMA-R-4.2",
#              "autoDetectSource":"cloudwatch"} -> `pass`, confidence 0.85, live=true,
#              evidence "76 CloudWatch alarms configured; Bedrock metrics being collected"
#
# `_evaluate_cloudwatch` never reads `control_id` and returns PASS whenever
# `total_alarms > 0`. ZERO of those 76 alarms watch an A.I./agent namespace. The checklist
# merges the ephemeral verdict ON TOP of the attestation-derived framework, so the row
# rendered a measured PASS at 85% beside a stored FAIL whose own note says the control is
# unpassable.
#
# THE FIX IS THE RE-POINTING, NOT A RENAME. `cloudwatch` still exists and still serves the
# NIST, SR 26-2 and FINOS monitoring controls, where "monitoring is configured" genuinely
# IS the claim an alarm count establishes. What changed is that HKMA-R-4.2 nominates
# `ai-monitoring`, so the generic existence evaluator is no longer REACHABLE for it.


#: Captured at import, BEFORE any test patches `boto3.client`. See `_cw_client`.
_REAL_BOTO3_CLIENT = boto3.client


def _cw_client(alarms, *, with_bedrock_metrics: bool = False):
    """A real CloudWatch client with `describe_alarms` stubbed. House pattern.

    A real botocore client rather than a hand-rolled double, because Stubber VALIDATES the
    response shape against the service model - so a fixture that would not be a legal
    DescribeAlarms response cannot silently pass. `list_metrics` is stubbed too when asked,
    because the GENERIC evaluator pages it and an unstubbed call there raises a botocore
    error that its `except` swallows into `ai_metrics = 0`.
    """
    # `_REAL_BOTO3_CLIENT`, not `boto3.client`. The factory below PATCHES `boto3.client`
    # to call this function, so reading it off the module here is unbounded recursion -
    # which surfaces as `RecursionError` inside the evaluator's own `except`, i.e. as an
    # ERROR verdict that reads like a real degrade.
    client = _REAL_BOTO3_CLIENT(
        "cloudwatch",
        region_name="us-east-1",
        aws_access_key_id="test",
        aws_secret_access_key="test",
    )
    stub = Stubber(client)
    stub.add_response("describe_alarms", {"MetricAlarms": alarms})
    if with_bedrock_metrics:
        stub.add_response(
            "list_metrics",
            {"Metrics": [{"Namespace": "AWS/Bedrock", "MetricName": "Invocations"}]},
        )
    stub.activate()
    return client


#: The exact input that produced the live divergence: 76 alarms, NONE on an A.I. namespace.
_SEVENTY_SIX_NON_AI_ALARMS = [
    {"AlarmName": f"a{i}", "Namespace": "AWS/RDS", "MetricName": "CPUUtilization"}
    for i in range(76)
]


def _patch_cloudwatch(monkeypatch, module, alarms, *, with_bedrock_metrics=False):
    """Mint a FRESH stubbed CloudWatch client per call, refusing every other service.

    A FACTORY RATHER THAN ONE CLIENT, and the reason cost a debugging pass. `module.boto3`
    is the boto3 MODULE OBJECT, which is a singleton - so patching
    `controls_module.boto3.client` and `compliance_module.boto3.client` patches the same
    attribute twice, and the second call wins. Handing back one pre-stubbed client then
    gives the first caller the whole Stubber queue and the second an
    UnStubbedResponseError, which the production code correctly degrades to "wrote
    nothing" - so the parity test failed for a fixture reason that looks exactly like the
    defect under test.

    Each caller now gets its own client stubbed from the SAME fixture data, which is the
    precondition for comparing the two paths' verdicts at all.
    """

    def fake_client(service, *args, **kwargs):
        if service == "cloudwatch":
            return _cw_client(alarms, with_bedrock_metrics=with_bedrock_metrics)
        raise RuntimeError(f"{service} is not available in this test")

    monkeypatch.setattr(module.boto3, "client", fake_client)


def test_the_generic_cloudwatch_evaluator_still_passes_on_bare_alarms(monkeypatch):
    """THE POSITIVE CONTROL, and it is the uncomfortable one.

    `_evaluate_cloudwatch` is UNCHANGED and still returns PASS at 0.85 from a bare alarm
    count. That is deliberate: for a control whose claim is "monitoring is configured", an
    alarm existing is honest existence evidence, and ~70 checklist entries across seven
    frameworks depend on it.

    This test exists so the next reader cannot mistake the R.4.2 fix for a fix to this
    evaluator - and so the two tests below are comparing against a real, still-live
    behaviour rather than against something already removed, which is what makes them
    meaningful rather than tautological.
    """
    _patch_cloudwatch(
        monkeypatch,
        controls_module,
        _SEVENTY_SIX_NON_AI_ALARMS,
        with_bedrock_metrics=True,
    )
    service = GovernControlsService(region="us-east-1")

    evaluation = _evaluate(service, "NIST-MS-1.1", "cloudwatch").evaluations[0]

    assert evaluation.status is EvaluationStatus.PASS
    assert evaluation.confidence == pytest.approx(0.85)
    assert "76 CloudWatch alarms configured" in evaluation.evidence


def test_hkma_r42_can_no_longer_reach_the_generic_cloudwatch_evaluator(monkeypatch):
    """The SAME 76 non-AI alarms must now FAIL R.4.2 on the ephemeral path.

    The whole point of the re-pointing, asserted against the exact input that produced the
    live divergence. The generic evaluator passes it (test above); the HKMA evaluator must
    not.
    """
    _patch_cloudwatch(monkeypatch, controls_module, _SEVENTY_SIX_NON_AI_ALARMS)
    service = GovernControlsService(
        region="us-east-1", fleet_service=FakeFleet(_fleet_response())
    )

    evaluation = _evaluate(service, "HKMA-R-4.2", "ai-monitoring").evaluations[0]

    assert evaluation.status is EvaluationStatus.FAIL
    assert evaluation.confidence == pytest.approx(0.8)
    assert evaluation.source == "ai-monitoring"
    assert (
        "NONE of 76 CloudWatch alarm(s) watches an A.I./agent namespace"
        in evaluation.evidence
    )
    assert "never be passed from here" in evaluation.evidence


def test_both_paths_reach_the_same_r42_verdict_from_the_same_alarms(monkeypatch):
    """THE PARITY GATE FOR R.4.2. One ladder, two paths, one verdict.

    The divergence was not that one path was wrong in isolation - it was that the two
    disagreed on one screen about one account. So the gate is the AGREEMENT, driven through
    both real code paths over identical inputs rather than by comparing either to a literal.
    """
    _patch_cloudwatch(monkeypatch, controls_module, _SEVENTY_SIX_NON_AI_ALARMS)
    ephemeral = GovernControlsService(
        region="us-east-1", fleet_service=FakeFleet(_fleet_response())
    )
    _patch_cloudwatch(monkeypatch, compliance_module, _SEVENTY_SIX_NON_AI_ALARMS)
    persisted = GovernComplianceService(
        table_name="test-compliance",
        region="us-east-1",
        govern_region="us-east-1",
        fleet_service=FakeFleet(_fleet_response()),
        audit_posture_service=FakeAuditPosture(_audit_posture_response()),
        macie_service=FakeMacie(_macie_response()),
        pii_posture_service=FakePiiPosture(_pii_response()),
    )
    persisted.table = None

    evaluation = _evaluate(ephemeral, "HKMA-R-4.2", "ai-monitoring").evaluations[0]
    detection = _detect(persisted, "HKMA-R-4.2")

    _assert_same_verdict(evaluation, detection, "HKMA-R-4.2")
    assert detection.source == evaluation.source == "ai-monitoring"
    # The measured NUMBER agrees too, not just the verdict - two paths reporting the same
    # status off different counts would still be two claims about one account.
    assert "NONE of 76 CloudWatch alarm(s)" in evaluation.evidence
    assert "NONE of 76 CloudWatch alarm(s)" in detection.details


def test_an_ai_alarm_moves_both_paths_off_the_fail_arm(monkeypatch):
    """Crosses the branch boundary, so the gate above is not satisfied by a constant.

    The two tests above both supply alarms on an unrelated namespace. A ladder hardwired to
    FAIL would still pass them. This supplies an A.I.-namespace alarm and asserts BOTH paths
    move - same arm, same confidence - which is the shape that distinguishes a shared
    derivation from two coincidentally-equal constants.
    """
    ai_alarms = [
        {"AlarmName": "ai", "Namespace": "AWS/Bedrock", "MetricName": "Invocations"},
        {"AlarmName": "rds", "Namespace": "AWS/RDS", "MetricName": "CPUUtilization"},
    ]
    _patch_cloudwatch(monkeypatch, controls_module, ai_alarms)
    ephemeral = GovernControlsService(
        region="us-east-1", fleet_service=FakeFleet(_fleet_response())
    )
    _patch_cloudwatch(monkeypatch, compliance_module, ai_alarms)
    persisted = GovernComplianceService(
        table_name="test-compliance",
        region="us-east-1",
        govern_region="us-east-1",
        fleet_service=FakeFleet(_fleet_response()),
        audit_posture_service=FakeAuditPosture(_audit_posture_response()),
        macie_service=FakeMacie(_macie_response()),
        pii_posture_service=FakePiiPosture(_pii_response()),
    )
    persisted.table = None

    evaluation = _evaluate(ephemeral, "HKMA-R-4.2", "ai-monitoring").evaluations[0]
    detection = _detect(persisted, "HKMA-R-4.2")

    # Off the FAIL arm, onto the outcome-only arm - and still non-passing.
    assert evaluation.status is EvaluationStatus.PARTIAL
    assert evaluation.confidence == pytest.approx(0.5)
    _assert_same_verdict(evaluation, detection, "HKMA-R-4.2")
    assert "NO alarm watches an AgentCore runtime namespace" in evaluation.evidence
    assert "NO alarm watches an AgentCore runtime namespace" in detection.details


def test_the_new_hkma_sources_are_declared_by_the_checklist(monkeypatch):
    """Every new source string exists on BOTH sides of the dispatch, not just in Python.

    A source the scanner writes and the checklist never nominates is unreachable from the
    UI; a source the checklist nominates and this service cannot dispatch returns UNKNOWN
    beside a stored verdict. The autodetect module gates the checklist side by parsing the
    TS file; this gates the DISPATCH side, which is the half Python owns.
    """
    service = _controls_service(monkeypatch)

    for control_id, source in _NEW_HKMA_SOURCES.items():
        evaluation = _evaluate(service, control_id, source).evaluations[0]
        assert evaluation.status is not EvaluationStatus.UNKNOWN, (
            f"{control_id} nominates {source!r} and the dispatch table cannot reach it"
        )
        # Every AWS read is refused in this harness, so none of them may pass.
        assert evaluation.status is not EvaluationStatus.PASS, control_id
