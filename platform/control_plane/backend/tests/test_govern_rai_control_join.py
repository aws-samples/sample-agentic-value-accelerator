"""AWS RAI Lens must be MEASURED by both auto-detect paths, identically, and never pass.

THE DEFECT
----------
`GET /api/v1/govern/compliance/posture` reported `aws-rai-lens` as
`total_controls: 35, pass_count: 0, assessed_count: 0, not_started_count: 35,
coverage_pct: 0.0, last_updated: null` - a responsible-AI framework with nothing assessed -
while `GET /govern/guardrails/rai-posture` published a measured verdict on all eight AWS
Responsible-AI dimensions over 9 of 9 live sources. Nothing joined the two: the string
"rai" appeared in `run_auto_detection` zero times, and not one of the 35 controls declared
an `autoDetectSource`, so the checklist path could not reach them either.

An earlier change the same day deleted 31 hardcoded `pass` literals from that framework,
which stopped the frontend asserting "31 of 35 passing" over a stored zero. Correct, and it
left the framework measuring nothing at all.

THE TRAP THIS FILE EXISTS FOR
-----------------------------
The obvious join - point each control at the posture and take the number - fails in three
specific ways, and each gets a section below.

  1. A CONTEXT SIGNAL IS NOT A MEASUREMENT OF THIS ESTATE. `bedrock-eval-safety-metrics`
     reads 23 of 23 on the reference account, because a model only enters that denominator
     by being evaluated at all. Deciding `RAI-ROB-1` ("adversarial testing conducted") from
     it would publish "every model is tested for harmful output" on an estate where 0 of 7
     readable agents have any guardrail attached. The registry therefore points only at
     GRADING signals, and `rai_control_verdict` REFUSES a context signal at the ladder
     rather than relying on the registry being right.
  2. A MEASURED 1 OF 1 IS NOT A PASS. `agent-killswitch-armable` measures 1 of 1 here, and
     a naive join would have made `RAI-CTRL-4` this framework's only green row. What the
     probe establishes is that `iam:PutRolePolicy` SIMULATES allowed against one agent
     execution-role family - not that the switch has been armed, not that a drill was
     recorded, and not that the other role families are covered.
     `test_no_input_can_pass_a_rai_control` sweeps every input that could plausibly reach a
     pass and proves none does, on either path.
  3. TWO PATHS, ONE SCREEN. The checklist POSTs `autoDetectSource` to
     `POST /govern/controls/evaluate` and renders the verdict; `run_auto_detection` PERSISTS
     one. A checklist nominating a source the scanner does not write renders a green PASS
     beside a stored FAIL - which is what happened to three HKMA controls. Both paths here
     run ONE derivation (`core/rai_control_verdicts.py`) and this file pins that they
     produce the same status, the same confidence AND the same evidence string.

WHAT ELSE IS PINNED
-------------------
  * THE CONTROL ID CONTRACT, dynamically. The AST extractor in
    `test_govern_compliance_catalog.py` reads string LITERALS out of `run_auto_detection`
    and cannot see ids that arrive from a registry, so the contract for these twelve is
    enforced here instead, against the generated catalog.
  * THE SIGNAL ID CONTRACT. A claim naming a signal the posture service no longer publishes
    is invisible at runtime except as a declined control, so the ids are checked against the
    posture service's own source.
  * AN UNMEASURED INPUT IS EXCLUDED, NEVER ZEROED, and the persisted path writes NOTHING
    where the deciding signal did not answer - so a control whose measurement failed stays
    genuinely not-assessed instead of being counted into `assessed_count` by a row that
    measured nothing.
  * NO EVIDENCE STRING CARRIES AN ACCOUNT ID OR AN ARN. These strings are returned by the
    POST and PERSISTED onto an attestation row.

The four joined services every OTHER probe in `run_auto_detection` uses are stubbed from
`test_govern_compliance_hkma_autodetect`'s own builders rather than re-declared: those
probes would otherwise reach AWS (each joined service builds its own boto3 client, which
patching `govern_compliance_service.boto3` does not intercept), and a second set of fixtures
describing one estate is the drift this whole design removes.
"""

from __future__ import annotations

import asyncio
import logging
import pathlib
import re

import pytest

from core import compliance_catalog
from core import rai_control_verdicts as ladder
from core.guardrail_coverage import (
    COVERAGE_OUTCOME_FAIL,
    COVERAGE_OUTCOME_PARTIAL,
    COVERAGE_OUTCOME_PASS,
)
from core.rai_control_verdicts import (
    RAI_AUTODETECT_SOURCE,
    RAI_CONTROL_CLAIMS,
    RAI_FRAMEWORK_ID,
    derive_rai_signals,
    rai_control_verdict,
    rai_evidence,
    rai_posture_region,
)
from models.govern_compliance import ControlStatus
from models.govern_controls import ControlEvaluationRequest, EvaluationStatus
from models.govern_rai_posture import (
    RaiDimensionOut,
    RaiPostureResponse,
    RaiScoreBasisOut,
    RaiSignalOut,
)
from services import govern_compliance_service as compliance_module
from services import govern_controls_service as controls_module
from services.govern_compliance_service import GovernComplianceService
from services.govern_controls_service import GovernControlsService
from tests.test_govern_compliance_hkma_autodetect import (
    FakeAuditPosture,
    FakeFleet,
    FakeMacie,
    FakePiiPosture,
    _audit_posture_response,
    _fleet_response,
    _macie_response,
    _pii_response,
)

# Never a real AWS account id in a test.
_FAKE_ACCOUNT = "123456789012"


# ─────────────────────────── harness ───────────────────────────


class FakeRaiPosture:
    """Returns a scripted RaiPostureResponse, or raises."""

    def __init__(self, response=None, raises=None):
        self._response = response
        self._raises = raises
        self.calls = 0

    def get_posture(self):
        self.calls += 1
        if self._raises is not None:
            raise self._raises
        return self._response


def _signal(
    sid: str,
    *,
    grading: bool = True,
    numerator=0,
    denominator=1,
    label=None,
    api="svc:Operation",
    detail=None,
    unmeasured_count: int = 0,
    unmeasured_reason=None,
) -> RaiSignalOut:
    """One posture signal.

    `measured` is DERIVED the way `RaiSignal.measured` derives it - both sides non-None and
    a denominator above zero - rather than passed in, so a fixture cannot describe a state
    the real service cannot produce (a "measured" signal with a null numerator, or a share
    over an empty population).
    """
    measured = numerator is not None and denominator is not None and denominator > 0
    return RaiSignalOut(
        id=sid,
        label=label or sid,
        api=api,
        grading=grading,
        measured=measured,
        numerator=numerator if measured else None,
        denominator=denominator if measured else None,
        share_pct=round(numerator / denominator * 100, 1) if measured else None,
        unmeasured_count=unmeasured_count,
        detail=detail or f"{sid} detail",
        unmeasured_reason=None if measured else (unmeasured_reason or "the read did not answer"),
    )


def _posture(signals, *, live: bool = True, note=None) -> RaiPostureResponse:
    """A posture response carrying `signals` in one dimension.

    The dimension split does not matter to this join - `derive_rai_signals` indexes every
    signal on the response by id, across dimensions, because one signal
    (`agent-guardrail-attachment`) is deliberately shared by four of them upstream.
    """
    return RaiPostureResponse(
        region="us-east-1",
        dimensions=[
            RaiDimensionOut(
                id="fairness",
                name="Fairness",
                measured=True,
                coverage_pct=0.0,
                grade="gap",
                signals=list(signals),
                grading_measured=1,
                grading_total=1,
                context_measured=0,
                context_total=0,
                verdict="dimension-no-measured-coverage",
                outcome=COVERAGE_OUTCOME_FAIL,
                confidence=0.85,
                evidence="fixture",
            )
        ],
        score_pct=0.0,
        basis=RaiScoreBasisOut(
            dimensions_measured=1, dimensions_total=8, measured_ids=["fairness"],
            excluded_ids=[], fabricated=False,
        ),
        live=live,
        sources_measured=9 if live else 0,
        sources_total=9,
        source="fixture",
        note=note,
    )


#: The live shape, measured 2026-10-23 against the reference account through
#: `GET /govern/guardrails/rai-posture` (region us-east-1, score 17.6% over 8 of 8 measured
#: dimensions, 9 of 9 sources live). Every signal the twelve claims read, with its real
#: numbers and its real grading flag, so the parity assertions below run over the estate
#: rather than over an invented one.
_LIVE_SIGNALS = (
    _signal("sagemaker-bias-monitoring", numerator=0, denominator=1),
    _signal("sagemaker-bias-job-definitions", grading=False, numerator=0, denominator=1),
    _signal("bedrock-eval-fairness-metrics", grading=False, numerator=17, denominator=23),
    _signal("sagemaker-explainability-monitoring", numerator=0, denominator=1),
    _signal(
        "sagemaker-explainability-job-definitions", grading=False, numerator=0, denominator=1
    ),
    _signal("bedrock-eval-explainability-metrics", grading=False, numerator=0, denominator=18),
    # 0 of 7 readable agents protected, 31 of 38 unreadable and excluded from BOTH sides.
    _signal("agent-guardrail-attachment", numerator=0, denominator=7, unmeasured_count=31),
    _signal("guardrail-harmful-content-filters", grading=False, numerator=7, denominator=7),
    _signal("bedrock-account-enforced-guardrails", numerator=0, denominator=1),
    _signal("logged-content-redaction", numerator=1, denominator=2),
    _signal("guardrail-pii-policy", grading=False, numerator=7, denominator=7),
    _signal("sagemaker-model-cards", numerator=0, denominator=1),
    # ListModelCards answers with zero rows, so there is no approval state to report. An
    # UNMEASURED context signal, which must be excluded from the evidence rather than zeroed.
    _signal(
        "model-card-approval-state", grading=False, numerator=None, denominator=0,
        unmeasured_reason=(
            "the population this share would be measured over is empty, so there is no "
            "share to grade - this is not 0% coverage"
        ),
    ),
    # 7 met of 18, with 3 indeterminate excluded from both sides.
    _signal("non-repudiation-controls", numerator=7, denominator=18, unmeasured_count=3),
    _signal("audit-object-lock", grading=False, numerator=0, denominator=1),
    _signal("agent-killswitch-armable", numerator=1, denominator=1),
    _signal("agent-ownership", numerator=30, denominator=38),
    _signal("use-case-inventory", grading=False, numerator=30, denominator=38),
)

#: The verdict the live shape produces for each of the twelve, verified against the running
#: backend's own posture response on 2026-10-23 before the authorised write. Listed as DATA
#: so changing one has to be a deliberate edit to a table a reader can check.
_LIVE_VERDICTS = {
    "RAI-FAIR-1": (EvaluationStatus.FAIL, 0.7),
    "RAI-FAIR-3": (EvaluationStatus.FAIL, 0.6),
    "RAI-EXP-1": (EvaluationStatus.FAIL, 0.7),
    "RAI-EXP-2": (EvaluationStatus.PARTIAL, 0.5),
    "RAI-PRIV-1": (EvaluationStatus.PARTIAL, 0.5),
    "RAI-ROB-2": (EvaluationStatus.FAIL, 0.7),
    "RAI-ROB-3": (EvaluationStatus.PARTIAL, 0.4),
    "RAI-TRANS-1": (EvaluationStatus.FAIL, 0.75),
    "RAI-TRANS-4": (EvaluationStatus.PARTIAL, 0.6),
    "RAI-CTRL-4": (EvaluationStatus.PARTIAL, 0.5),
    "RAI-CTRL-2": (EvaluationStatus.PARTIAL, 0.4),
    "RAI-GOV-2": (EvaluationStatus.PARTIAL, 0.45),
}

#: The persisted path speaks ControlStatus and the ephemeral path EvaluationStatus.
#: Comparing them needs ONE translation, and it is the two services' own outcome maps read
#: back-to-back rather than a third opinion written here.
_EQUIVALENT = {
    EvaluationStatus.FAIL: ControlStatus.FAIL,
    EvaluationStatus.PARTIAL: ControlStatus.IN_PROGRESS,
    EvaluationStatus.PASS: ControlStatus.PASS,
}


@pytest.fixture(autouse=True)
def _isolated_store():
    """`_mem_attestations` and the table flags are CLASS state; snapshot and restore them.

    Defined locally rather than imported, so that whether it applies does not depend on
    pytest's handling of an imported autouse fixture - the persisted-path runs below write
    into class state, and leaking that would surface as an unrelated test failing.
    """
    saved_rows = dict(GovernComplianceService._mem_attestations)
    saved_ok = GovernComplianceService._table_ok
    saved_at = GovernComplianceService._table_failed_at
    GovernComplianceService._mem_attestations = {}
    yield
    GovernComplianceService._mem_attestations = saved_rows
    GovernComplianceService._table_ok = saved_ok
    GovernComplianceService._table_failed_at = saved_at


def _controls_service(monkeypatch, posture) -> GovernControlsService:
    """The ephemeral path, offline: boto3 refuses, so only the injected posture answers."""
    def refuse(service, **kwargs):
        raise RuntimeError(f"{service} is not available in this test")

    monkeypatch.setattr(controls_module.boto3, "client", refuse)
    return GovernControlsService(region="us-east-1", rai_posture_service=posture)


def _compliance_service(monkeypatch, posture) -> GovernComplianceService:
    """The persisted path, offline, writing to the in-memory store.

    Every other joined service is stubbed too. Not belt-and-braces: each of them builds its
    own boto3 client inside its own module, which patching this module's `boto3` does not
    intercept, so without these the other probes would make real AWS calls.
    """
    def refuse(service, **kwargs):
        raise RuntimeError(f"{service} is not available in this test")

    monkeypatch.setattr(compliance_module.boto3, "client", refuse)
    service = GovernComplianceService(
        table_name="test-compliance",
        region="us-east-1",
        govern_region="us-east-1",
        fleet_service=FakeFleet(_fleet_response()),
        audit_posture_service=FakeAuditPosture(_audit_posture_response()),
        macie_service=FakeMacie(_macie_response()),
        pii_posture_service=FakePiiPosture(_pii_response()),
        rai_posture_service=posture,
    )
    service.table = None
    return service


def _evaluate(monkeypatch, control_id: str, posture):
    """One control through the ephemeral path."""
    service = _controls_service(monkeypatch, posture)
    resp = service.evaluate_controls(
        [ControlEvaluationRequest(id=control_id, autoDetectSource=RAI_AUTODETECT_SOURCE)]
    )
    assert len(resp.evaluations) == 1
    return resp.evaluations[0]


def _detect_rows(monkeypatch, posture):
    """Every aws-rai-lens row out of a full persisted scan, keyed by control id."""
    service = _compliance_service(monkeypatch, posture)
    return {
        r.control_id: r
        for r in asyncio.run(service.run_auto_detection())
        if r.framework_id == RAI_FRAMEWORK_ID
    }


# ═══════════ 1. The id contracts ═══════════


def test_every_claim_names_a_real_catalog_control():
    """THE CONTROL ID CONTRACT, for ids the AST extractor cannot see.

    `test_govern_compliance_catalog.py` reads string literals out of `run_auto_detection`;
    these twelve ids arrive from a registry, so that extractor is blind to them. A control
    id the scanner invents is not a display bug: the write succeeds, the row is counted into
    the posture, and the UI's merge simply misses - so the control keeps its SEEDED status
    while the page has already flipped to LIVE because other attestations arrived.
    `get_framework_summary` now excludes such a row and surfaces
    `orphaned_attestation_count`, which makes it visible rather than harmless.
    """
    unknown = [
        c.control_id
        for c in RAI_CONTROL_CLAIMS
        if not compliance_catalog.is_known_control(RAI_FRAMEWORK_ID, c.control_id)
    ]
    assert unknown == [], (
        f"these claims would store an attestation under a control id the catalog does not "
        f"contain, so each is an orphan nothing can render: {unknown}"
    )


def test_the_framework_is_registered_with_its_full_control_set():
    """35 is the published size of the AWS Well-Architected Responsible AI Lens control set.

    Pinned because `assessed_count / total_controls` is what this change moves: a framework
    that shrank would improve the ratio without measuring anything.
    """
    meta = compliance_catalog.CATALOG_FRAMEWORK_META[RAI_FRAMEWORK_ID]
    assert meta["total_controls"] == 35


def test_no_control_is_claimed_twice():
    """One control, one deciding signal. Two claims for one control would make the verdict
    depend on registry order, and `CLAIMS_BY_CONTROL` would silently keep the last."""
    ids = [c.control_id for c in RAI_CONTROL_CLAIMS]
    assert len(ids) == len(set(ids))
    assert set(ids) == set(ladder.CLAIMS_BY_CONTROL)


def test_every_claim_names_a_signal_the_posture_service_publishes():
    """THE SIGNAL ID CONTRACT. A renamed signal id is invisible except as a declined control.

    Read from the posture service's SOURCE rather than by running it: executing it means a
    Bedrock and SageMaker fan-out, and the thing under test is which signal ids that module
    names.
    """
    source_path = (
        pathlib.Path(compliance_catalog.__file__).resolve().parents[1]
        / "services"
        / "govern_rai_posture_service.py"
    )
    text = source_path.read_text(encoding="utf-8")
    missing = sorted(
        {
            sid
            for c in RAI_CONTROL_CLAIMS
            for sid in (c.signal_id,) + c.context_signal_ids
            if f'"{sid}"' not in text
        }
    )
    assert missing == [], (
        f"these signal ids are not constructed anywhere in govern_rai_posture_service.py, "
        f"so the claims naming them would decline their controls at runtime: {missing}"
    )


def test_every_signal_the_claims_name_is_present_in_the_live_shape_fixture():
    """The fixture has to cover the registry, or the parity tests below prove nothing."""
    views, reason = derive_rai_signals(_posture(_LIVE_SIGNALS))
    assert reason is None
    missing = sorted(
        {
            sid
            for c in RAI_CONTROL_CLAIMS
            for sid in (c.signal_id,) + c.context_signal_ids
            if sid not in views
        }
    )
    assert missing == []


# ═══════════ 2. The grading-vs-context rule ═══════════


def test_no_claim_decides_a_control_from_a_context_signal():
    """The rule `core/rai_dimension_verdicts` owns, checked against the live shape.

    A context signal's denominator is not a population AVA enumerated - the clearest case
    being `bedrock-eval-safety-metrics` at 23 of 23, where a model enters the denominator
    only by having been evaluated. Deciding a control from one publishes a claim about the
    estate from a sample the customer selected.
    """
    views, _ = derive_rai_signals(_posture(_LIVE_SIGNALS))
    context_deciders = [
        (c.control_id, c.signal_id)
        for c in RAI_CONTROL_CLAIMS
        if not views[c.signal_id].grading
    ]
    assert context_deciders == []


def test_a_context_deciding_signal_is_refused_and_logged(monkeypatch, caplog):
    """Belt and braces at the LADDER, not only in the registry.

    The registry being correct today is not the same as the ladder refusing - and the
    ladder is what a future edit would route through.
    """
    claim = ladder.CLAIMS_BY_CONTROL["RAI-TRANS-1"]
    flipped = _signal(claim.signal_id, grading=False, numerator=1, denominator=1)
    views, _ = derive_rai_signals(_posture([flipped]))

    with caplog.at_level(logging.ERROR, logger="core.rai_control_verdicts"):
        verdict = rai_control_verdict(claim, views[claim.signal_id])

    assert verdict.outcome == COVERAGE_OUTCOME_PARTIAL
    assert verdict.kind == ladder.VERDICT_RAI_SIGNAL_NOT_GRADING
    assert verdict.confidence <= 0.2
    assert any("CONTEXT" in r.message or "context" in r.message for r in caplog.records)


def test_an_absent_signal_is_refused_and_logged(caplog):
    """A renamed signal upstream is a defect in AVA, not a finding about the account."""
    claim = ladder.CLAIMS_BY_CONTROL["RAI-FAIR-1"]
    with caplog.at_level(logging.ERROR, logger="core.rai_control_verdicts"):
        verdict = rai_control_verdict(claim, None)

    assert verdict.outcome == COVERAGE_OUTCOME_PARTIAL
    assert verdict.kind == ladder.VERDICT_RAI_SIGNAL_ABSENT
    assert verdict.confidence <= 0.2
    assert any("does not publish" in r.message for r in caplog.records)


# ═══════════ 3. PARITY — the reason this file exists ═══════════


@pytest.mark.parametrize("control_id", sorted(_LIVE_VERDICTS))
def test_the_live_shape_reaches_one_verdict_on_both_paths(monkeypatch, control_id):
    """Same status, same confidence, same source AND the same evidence string.

    The evidence is compared too, which the HKMA parity test deliberately does not do:
    there the two paths publish different-length prose on purpose. Here every clause is a
    fact about the control's text or a number off one response, so two different wordings
    would be two claims about one account.
    """
    evaluation = _evaluate(monkeypatch, control_id, FakeRaiPosture(_posture(_LIVE_SIGNALS)))
    detection = _detect_rows(monkeypatch, FakeRaiPosture(_posture(_LIVE_SIGNALS))).get(
        control_id
    )
    expected_status, expected_confidence = _LIVE_VERDICTS[control_id]

    assert detection is not None, f"the persisted path wrote nothing for {control_id}"
    assert evaluation.status is expected_status
    assert evaluation.confidence == pytest.approx(expected_confidence)
    assert _EQUIVALENT[evaluation.status] is detection.detected_status, (
        f"{control_id}: the checklist renders {evaluation.status.value} while the stored "
        f"attestation says {detection.detected_status.value}"
    )
    assert evaluation.confidence == pytest.approx(detection.confidence)
    assert evaluation.source == detection.source == RAI_AUTODETECT_SOURCE
    assert evaluation.evidence == detection.details


def test_the_persisted_scan_writes_exactly_the_twelve_claims(monkeypatch):
    """No thirteenth row, and no control written twice in one scan.

    A second write under one key inside a single scan is not hypothetical here: the
    aws-config and cloudwatch probes both wrote `AIR-D-002` until 2026-10-23, and the second
    silently overwrote the first.
    """
    rows = _detect_rows(monkeypatch, FakeRaiPosture(_posture(_LIVE_SIGNALS)))
    assert sorted(rows) == sorted(c.control_id for c in RAI_CONTROL_CLAIMS)


def test_the_two_paths_resolve_the_same_posture_region(monkeypatch):
    """One region string means one TTL cache entry and one measurement.

    The posture service caches on `govern:rai-posture:{region}`, and a path that resolved
    the region differently would read ANOTHER region's inventory - silently, because Bedrock
    and SageMaker answer the wrong region with that region's empty inventory rather than an
    error.
    """
    monkeypatch.setattr(
        ladder.region_config, "get_governed_regions", lambda: ["eu-west-2", "us-east-1"]
    )
    controls = GovernControlsService(region="us-east-1")
    compliance = GovernComplianceService(
        table_name="test-compliance", region="us-east-1", govern_region="us-east-1"
    )
    compliance.table = None
    assert controls._rai_posture().region == compliance._rai_posture().region == "eu-west-2"


def test_the_region_helper_falls_back_rather_than_raising(monkeypatch):
    """A region-config read that throws must not sink a scan."""
    def boom():
        raise OSError("config unreadable")

    monkeypatch.setattr(ladder.region_config, "get_governed_regions", boom)
    assert rai_posture_region("us-east-1") == "us-east-1"
    monkeypatch.setattr(ladder.region_config, "get_governed_regions", lambda: [])
    assert rai_posture_region("us-east-1") == "us-east-1"


# ═══════════ 4. NO INPUT CAN PASS ═══════════


@pytest.mark.parametrize("claim", RAI_CONTROL_CLAIMS, ids=lambda c: c.control_id)
def test_no_input_can_pass_a_rai_control(monkeypatch, claim):
    """Sweep every input that could plausibly reach a pass, on both paths.

    Full coverage of the deciding signal is the strongest input each claim can receive, and
    `RAI-CTRL-4` is in that state on the live estate (1 of 1 armable). None of the twelve
    may reach a PASS, and that is a conclusion rather than a policy: each has a limb named
    in its own `gap_note` that no AWS read returns.
    """
    for numerator, denominator in ((1, 1), (7, 7), (38, 38), (3, 4), (0, 1)):
        signals = [
            _signal(claim.signal_id, numerator=numerator, denominator=denominator)
        ] + [
            _signal(cid, grading=False, numerator=denominator, denominator=denominator)
            for cid in claim.context_signal_ids
        ]
        posture = _posture(signals)

        verdict = rai_control_verdict(claim, derive_rai_signals(posture)[0][claim.signal_id])
        assert verdict.outcome != COVERAGE_OUTCOME_PASS, (
            f"{claim.control_id} passed from {numerator}/{denominator}"
        )

        evaluation = _evaluate(monkeypatch, claim.control_id, FakeRaiPosture(posture))
        assert evaluation.status is not EvaluationStatus.PASS

        row = _detect_rows(monkeypatch, FakeRaiPosture(posture)).get(claim.control_id)
        assert row is not None
        assert row.detected_status is not ControlStatus.PASS


def test_full_coverage_is_reported_as_fully_covered_and_still_not_passed():
    """The honest reading of a conjunctive control whose measurable limb is satisfied.

    Reported as a non-passing PARTIAL with its own kind rather than as a PASS the guard then
    downgrades, so `_never_pass` stays UNREACHABLE - `agent-killswitch-armable` is 1 of 1 on
    this deployment, and a guard that logs an error on every healthy read stops meaning
    anything.
    """
    claim = ladder.CLAIMS_BY_CONTROL["RAI-CTRL-4"]
    view = _signal(claim.signal_id, numerator=1, denominator=1)
    verdict = rai_control_verdict(claim, derive_rai_signals(_posture([view]))[0][claim.signal_id])
    assert verdict.kind == ladder.VERDICT_RAI_FULL
    assert verdict.outcome == COVERAGE_OUTCOME_PARTIAL


def test_the_never_pass_guard_still_downgrades_if_an_arm_ever_returns_a_pass(caplog):
    """The guard is unreachable and must still work. Called directly, since nothing reaches it."""
    claim = RAI_CONTROL_CLAIMS[0]
    passing = ladder.RaiControlVerdict("invented-arm", COVERAGE_OUTCOME_PASS, 0.9)
    with caplog.at_level(logging.ERROR, logger="core.rai_control_verdicts"):
        downgraded = ladder._never_pass(passing, claim, "numerator=1/1")
    assert downgraded.outcome == COVERAGE_OUTCOME_PARTIAL
    assert any("Refusing to return a PASS" in r.message for r in caplog.records)


def test_no_ladder_arm_returns_a_pass_for_any_input():
    """Exhaustive over the ladder's own inputs, not only over the twelve claims."""
    for claim in RAI_CONTROL_CLAIMS:
        for view in (
            None,
            _signal(claim.signal_id, grading=False, numerator=1, denominator=1),
            _signal(claim.signal_id, numerator=None, denominator=0),
            _signal(claim.signal_id, numerator=0, denominator=5),
            _signal(claim.signal_id, numerator=5, denominator=5),
            _signal(claim.signal_id, numerator=2, denominator=5),
        ):
            assert rai_control_verdict(claim, view).outcome != COVERAGE_OUTCOME_PASS


@pytest.mark.parametrize("claim", RAI_CONTROL_CLAIMS, ids=lambda c: c.control_id)
def test_confidence_never_exceeds_the_per_control_cap(claim):
    """Confidence in the CONTROL claim is smaller than confidence in the measurement."""
    for view in (
        None,
        _signal(claim.signal_id, numerator=None, denominator=0),
        _signal(claim.signal_id, numerator=0, denominator=3),
        _signal(claim.signal_id, numerator=1, denominator=3),
        _signal(claim.signal_id, numerator=3, denominator=3),
    ):
        assert rai_control_verdict(claim, view).confidence <= claim.confidence_cap


# ═══════════ 5. A measured zero, and an absence of measurement ═══════════


def test_a_measured_zero_fails_a_dispositive_claim_and_not_the_others():
    """The one thing `dispositive` decides.

    "0 of 1 endpoints has ever run bias monitoring" is an observed absence over the
    population the control is about, so RAI-FAIR-1 FAILS. "0 of 2 log destinations carry a
    redaction mechanism" would not establish that no data minimisation exists anywhere, so
    RAI-PRIV-1 is recorded as unevidenced instead.
    """
    for claim in RAI_CONTROL_CLAIMS:
        view = _signal(claim.signal_id, numerator=0, denominator=4)
        verdict = rai_control_verdict(claim, view)
        assert verdict.kind == ladder.VERDICT_RAI_MEASURED_ZERO
        expected = COVERAGE_OUTCOME_FAIL if claim.dispositive else COVERAGE_OUTCOME_PARTIAL
        assert verdict.outcome == expected, claim.control_id


def test_an_empty_population_is_unmeasured_rather_than_zero_percent():
    """`0/0` is undefined - not 0, and not 100.

    An account with no SageMaker endpoint has no bias-monitoring percentage, and a fixture
    with a zero denominator must therefore land on the not-measured arm rather than on the
    measured-zero arm that FAILS a dispositive control.
    """
    claim = ladder.CLAIMS_BY_CONTROL["RAI-FAIR-1"]
    assert claim.dispositive
    view = _signal(claim.signal_id, numerator=None, denominator=0)
    verdict = rai_control_verdict(claim, view)
    assert verdict.kind == ladder.VERDICT_RAI_NOT_MEASURED
    assert verdict.outcome == COVERAGE_OUTCOME_PARTIAL
    assert verdict.confidence <= 0.3


def test_the_persisted_path_writes_nothing_when_the_posture_is_not_live(monkeypatch):
    """A failed read writes NOTHING - an unanswered posture is not an unprotected estate.

    The ephemeral path still has to answer, so it returns a non-passing verdict naming the
    absence. Both are non-passing, so the two never contradict each other on screen.
    """
    dead = _posture(_LIVE_SIGNALS, live=False, note="no source answered in this region")
    assert _detect_rows(monkeypatch, FakeRaiPosture(dead)) == {}

    evaluation = _evaluate(monkeypatch, "RAI-FAIR-1", FakeRaiPosture(dead))
    assert evaluation.status is EvaluationStatus.PARTIAL
    assert evaluation.confidence <= 0.2
    assert "did not answer" in evaluation.evidence
    assert "0 of" not in evaluation.evidence


def test_a_raising_posture_service_writes_nothing_and_does_not_sink_the_scan(monkeypatch):
    """The other twelve probes are unaffected by this one throwing."""
    boom = FakeRaiPosture(raises=RuntimeError("AccessDenied on ListGuardrails"))
    service = _compliance_service(monkeypatch, boom)
    rows = asyncio.run(service.run_auto_detection())
    assert [r for r in rows if r.framework_id == RAI_FRAMEWORK_ID] == []
    # The HKMA arms, fed by the injected fakes, still wrote.
    assert any(r.framework_id == "hkma-art" for r in rows)


def test_the_persisted_path_writes_nothing_where_the_deciding_signal_is_unmeasured(
    monkeypatch,
):
    """An unmeasured deciding signal is a failed read FOR THAT CONTROL.

    Writing the ladder's not-measured arm would count the control into `assessed_count`
    from a row that measured nothing, which is the opposite of the number this change
    exists to make honest. The ephemeral path still answers, non-passing, and says the
    input was unmeasured rather than reporting it as zero.
    """
    unmeasured = [
        _signal(s.id, grading=s.grading, numerator=None, denominator=0)
        for s in _LIVE_SIGNALS
    ]
    assert _detect_rows(monkeypatch, FakeRaiPosture(_posture(unmeasured))) == {}

    evaluation = _evaluate(
        monkeypatch, "RAI-TRANS-1", FakeRaiPosture(_posture(unmeasured))
    )
    assert evaluation.status is EvaluationStatus.PARTIAL
    assert evaluation.confidence <= 0.3
    assert "NOT MEASURED" in evaluation.evidence
    assert evaluation.details["numerator"] is None
    assert evaluation.details["denominator"] is None


def test_unmeasured_context_is_excluded_from_the_evidence_rather_than_zeroed():
    """`model-card-approval-state` is unmeasured on the live estate (zero cards exist).

    It must be named as unavailable, never rendered as "0 of 0" - the share and the absence
    of a share support different conclusions.
    """
    claim = ladder.CLAIMS_BY_CONTROL["RAI-TRANS-1"]
    views, _ = derive_rai_signals(_posture(_LIVE_SIGNALS))
    view = views[claim.signal_id]
    contexts = [views[cid] for cid in claim.context_signal_ids]
    evidence = rai_evidence(claim, view, contexts, rai_control_verdict(claim, view))

    assert "CONTEXT not available (model-card-approval-state)" in evidence
    assert "0 of 0" not in evidence
    assert "excluded rather than counted as zero" in evidence


# ═══════════ 6. The evidence is honest about what it did not see ═══════════


@pytest.mark.parametrize("claim", RAI_CONTROL_CLAIMS, ids=lambda c: c.control_id)
def test_every_evidence_string_names_the_unevidenced_limb(claim):
    """The limb no AWS read returns is stated, not implied by omission."""
    views, _ = derive_rai_signals(_posture(_LIVE_SIGNALS))
    view = views[claim.signal_id]
    contexts = [views.get(cid) for cid in claim.context_signal_ids]
    evidence = rai_evidence(claim, view, contexts, rai_control_verdict(claim, view))
    assert claim.gap_note.strip() in evidence
    assert "can never be passed from here" in evidence or "never be passed" in evidence


@pytest.mark.parametrize("control_id", sorted(_LIVE_VERDICTS))
def test_no_evidence_string_carries_an_account_id_or_an_arn(monkeypatch, control_id):
    """These strings are serialized to the browser AND persisted onto an attestation row.

    A boto3 AccessDenied quotes the caller's own role ARN, which embeds the account id
    twice - once inside the ARN and once bare - so the signal `detail` is the realistic
    carrier and is what this poisons.
    """
    poisoned = [
        _signal(
            s.id,
            grading=s.grading,
            numerator=s.numerator if s.measured else None,
            denominator=s.denominator if s.measured else 0,
            detail=(
                f"User: arn:aws:sts::{_FAKE_ACCOUNT}:assumed-role/ava-backend/session is "
                f"not authorized; account {_FAKE_ACCOUNT}"
            ),
        )
        for s in _LIVE_SIGNALS
    ]
    posture = _posture(poisoned, note=f"arn:aws:iam::{_FAKE_ACCOUNT}:role/ava")

    evaluation = _evaluate(monkeypatch, control_id, FakeRaiPosture(posture))
    row = _detect_rows(monkeypatch, FakeRaiPosture(posture)).get(control_id)

    for text in (evaluation.evidence, row.details if row else ""):
        assert _FAKE_ACCOUNT not in text, f"{control_id} leaked an account id"
        assert not re.search(r"\b\d{12}\b", text), f"{control_id} leaked a 12-digit id"
        assert "arn:aws:" not in text, f"{control_id} leaked an ARN"


# ═══════════ 7. The dispatch table, and the one evaluator that reads control_id ═══════════


#: Every source that could be dispatched before this change. `bedrock-agents`, `cloudtrail`
#: and `glue` are still nominated by 70 checklist entries across seven other frameworks, so
#: they must keep working exactly as they did.
_PRE_EXISTING_SOURCES = (
    "cloudtrail", "cloudwatch", "bedrock-guardrails", "bedrock-agents", "config",
    "config-rules", "sagemaker", "iam", "glue", "agent-inventory", "audit-posture", "macie",
)


def test_the_dispatch_table_gained_exactly_one_source(monkeypatch):
    """`rai-posture` is dispatchable, every pre-existing source still is, and nothing else.

    The dict is local to `evaluate_controls`, so this is read back through behaviour: a
    source with no evaluator produces the one message that names it ("Unknown
    auto-detection source: ..."), and a dispatched source cannot produce that message even
    when its AWS read is refused.
    """
    def refuse(service, **kwargs):
        raise RuntimeError(f"{service} is not available in this test")

    monkeypatch.setattr(controls_module.boto3, "client", refuse)
    service = GovernControlsService(
        region="us-east-1", rai_posture_service=FakeRaiPosture(_posture(_LIVE_SIGNALS))
    )

    def evidence_for(source: str, control_id: str = "RAI-FAIR-1") -> str:
        resp = service.evaluate_controls(
            [ControlEvaluationRequest(id=control_id, autoDetectSource=source)]
        )
        return resp.evaluations[0].evidence

    assert "Unknown auto-detection source: not-a-source" in evidence_for("not-a-source")
    for source in _PRE_EXISTING_SOURCES:
        assert "Unknown auto-detection source" not in evidence_for(source), source
    assert "Unknown auto-detection source" not in evidence_for(RAI_AUTODETECT_SOURCE)


def test_an_unregistered_control_gets_no_verdict_and_makes_no_aws_call(monkeypatch):
    """THE DIFFERENCE FROM EVERY OTHER EVALUATOR IN THAT FILE.

    The other eleven answer a SOURCE: one read, one verdict, stamped onto whichever control
    named it - which is how "7 agents in registry" came to pass three unrelated controls.
    This one resolves the control first and declines, without reading anything, so declaring
    the source on a thirteenth control is inert rather than misleading.
    """
    posture = FakeRaiPosture(_posture(_LIVE_SIGNALS))
    evaluation = _evaluate(monkeypatch, "RAI-GOV-1", posture)

    assert evaluation.status is EvaluationStatus.UNKNOWN
    assert evaluation.confidence == 0.0
    assert evaluation.source == RAI_AUTODETECT_SOURCE
    assert posture.calls == 0, "declining a control must not cost a posture read"
    assert "no measurement for RAI-GOV-1" in evaluation.evidence
    assert sorted(evaluation.details["controls_evaluable"]) == sorted(
        c.control_id for c in RAI_CONTROL_CLAIMS
    )


def test_an_uppercase_source_still_dispatches(monkeypatch):
    """`evaluate_controls` lowercases the source; the constant must survive that."""
    evaluation = _evaluate(monkeypatch, "RAI-FAIR-1", FakeRaiPosture(_posture(_LIVE_SIGNALS)))
    assert evaluation.status is EvaluationStatus.FAIL

    def refuse(service, **kwargs):
        raise RuntimeError(f"{service} is not available in this test")

    monkeypatch.setattr(controls_module.boto3, "client", refuse)
    service = GovernControlsService(
        region="us-east-1", rai_posture_service=FakeRaiPosture(_posture(_LIVE_SIGNALS))
    )
    resp = service.evaluate_controls(
        [ControlEvaluationRequest(id="RAI-FAIR-1", autoDetectSource="RAI-POSTURE")]
    )
    assert resp.evaluations[0].status is EvaluationStatus.FAIL


def test_the_shared_outcome_tokens_are_the_guardrail_ladders_own():
    """Every ladder in this codebase must land in one vocabulary.

    Forking the tokens would mean each caller needs a second outcome -> status map, which is
    how two paths come to disagree about what a PASS costs.
    """
    assert ladder.OUTCOME_PASS is COVERAGE_OUTCOME_PASS
    assert ladder.OUTCOME_FAIL is COVERAGE_OUTCOME_FAIL
    assert ladder.OUTCOME_PARTIAL is COVERAGE_OUTCOME_PARTIAL


def test_a_disagreeing_duplicate_signal_keeps_the_first_and_logs(caplog):
    """`agent-guardrail-attachment` appears in four dimensions upstream, identically.

    Two copies that DISAGREED would be an upstream defect, so it is logged rather than
    silently resolved in either direction.
    """
    first = _signal("agent-guardrail-attachment", numerator=0, denominator=7)
    second = _signal("agent-guardrail-attachment", numerator=7, denominator=7)
    with caplog.at_level(logging.WARNING, logger="core.rai_control_verdicts"):
        views, _ = derive_rai_signals(_posture([first, second]))
    assert views["agent-guardrail-attachment"].numerator == 0
    assert any("two different versions" in r.message for r in caplog.records)
