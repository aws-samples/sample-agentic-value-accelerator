"""A stored attestation whose control_id is not in the catalog must not be COUNTED.

`get_framework_summary` ran `pass_count` over every stored row for a framework regardless
of whether its `control_id` exists in the catalog. That made the CONTROL ID CONTRACT
violation documented in `govern_compliance_service` permanent rather than merely invisible.

Measured against the live table on 2026-10-23: all 24 stored auto-detected rows were PASS,
and NINE carried ids this codebase no longer writes and the frontend checklist cannot join
on - `AIR-D-001`, `AIR-D-003`, `AIR-P-001`, `AIR-P-002`, `AIR-P-003`, `AIR-P-005`, plus
three nist-ai-rmf rows keyed by SECTION STRING (`GOVERN 1.6`, `MANAGE 3.1`, `MEASURE 1.1`)
instead of by id.

Nothing renders those rows, so no human could see them - but they were counted, so they
inflated `pass_count` and `coverage_pct`. And because `_apply_auto_detection` upserts and
never deletes, re-running auto-detection under the corrected ids would have written honest
verdicts ALONGSIDE nine fabricated passes rather than replacing them. That is the specific
thing this exclusion prevents, and the reason it is done in code rather than by a one-off
data cleanup that would need repeating every time an id is corrected.

`_check_table()` is forced False so `list_attestations` reads the in-memory store, which is
the seam these tests drive. No AWS call is made and no real account id appears.
"""

import pytest

from models.govern_compliance import (
    AutoDetectedAttestationUpdate,
    ControlAttestation,
    ControlAttestationUpdate,
    ControlStatus,
)
from services.govern_compliance_service import GovernComplianceService

# Real catalog ids, verified present in src/data/compliance_catalog.json.
KNOWN = "AIR-SEC-010"
KNOWN_2 = "AIR-OP-005"
# The real orphans found in the live table. `AIR-P-001` is the pre-rename spelling of
# AIR-PREV-003; `GOVERN 1.6` is the SECTION of NIST-GV-1.6, not a control id.
ORPHAN = "AIR-P-001"
ORPHAN_SECTION = "GOVERN 1.6"


@pytest.fixture
def svc(monkeypatch):
    # table_name/region are required positionally; a bogus table name is safe because
    # _check_table is forced False below, so no DynamoDB client is ever used.
    s = GovernComplianceService(table_name="unit-test-no-such-table", region="us-east-1")
    monkeypatch.setattr(s, "_check_table", lambda: False)
    # Class attribute, so it is shared between instances - reset per test.
    GovernComplianceService._mem_attestations = {}
    return s


def _store(framework_id: str, control_id: str, status: ControlStatus) -> None:
    GovernComplianceService._mem_attestations[f"{framework_id}#{control_id}"] = (
        ControlAttestation(control_id=control_id, framework_id=framework_id, status=status)
    )


def _summary(svc, framework_id="finos-air", total=100):
    return svc.get_framework_summary(framework_id, framework_id, total)


def test_an_orphaned_pass_is_not_counted(svc):
    _store("finos-air", KNOWN, ControlStatus.PASS)
    _store("finos-air", ORPHAN, ControlStatus.PASS)

    s = _summary(svc)

    assert s.pass_count == 1                     # was 2
    assert s.assessed_count == 1
    assert s.orphaned_attestation_count == 1


def test_a_section_string_key_is_an_orphan(svc):
    """`GOVERN 1.6` is the section of NIST-GV-1.6. Three live rows were keyed this way."""
    _store("nist-ai-rmf", ORPHAN_SECTION, ControlStatus.PASS)

    s = _summary(svc, framework_id="nist-ai-rmf")

    assert s.pass_count == 0
    assert s.assessed_count == 0
    assert s.orphaned_attestation_count == 1


def test_a_framework_whose_every_row_is_orphaned_reports_zero_not_a_pass_rate(svc):
    _store("finos-air", ORPHAN, ControlStatus.PASS)
    _store("finos-air", "AIR-P-002", ControlStatus.PASS)

    s = _summary(svc)

    assert s.pass_count == 0
    assert s.assessed_count == 0
    # coverage_pct divides by assessed_count; with everything excluded it must be 0, not
    # 100 and not a ZeroDivisionError.
    assert s.coverage_pct == 0.0
    assert s.orphaned_attestation_count == 2


def test_a_clean_framework_reports_no_orphans(svc):
    """The field must stay 0 in the normal case, or it reads as a standing defect."""
    _store("finos-air", KNOWN, ControlStatus.PASS)
    _store("finos-air", KNOWN_2, ControlStatus.IN_PROGRESS)

    s = _summary(svc)

    assert s.orphaned_attestation_count == 0
    assert s.pass_count == 1
    assert s.in_progress_count == 1
    assert s.assessed_count == 2


def test_exclusion_applies_to_every_status_not_just_pass(svc):
    """An orphaned IN_PROGRESS inflates assessed_count, which is coverage_pct's
    denominator - so excluding only PASS would move the percentage the other way."""
    _store("finos-air", KNOWN, ControlStatus.PASS)
    _store("finos-air", ORPHAN, ControlStatus.IN_PROGRESS)
    _store("finos-air", "AIR-P-003", ControlStatus.FAIL)

    s = _summary(svc)

    assert s.pass_count == 1
    assert s.in_progress_count == 0
    assert s.fail_count == 0
    assert s.assessed_count == 1
    assert s.coverage_pct == 100.0      # 1 of 1 assessed, and the 1 is real
    assert s.orphaned_attestation_count == 2


def test_total_controls_is_not_inflated_by_orphans(svc):
    """`effective_total = max(total_controls, len(attestations))` used to see the orphans.
    A framework of 2 controls with 5 orphaned rows must not report a 5-control estate."""
    _store("finos-air", KNOWN, ControlStatus.PASS)
    for cid in ("AIR-P-001", "AIR-P-002", "AIR-P-003", "AIR-P-005"):
        _store("finos-air", cid, ControlStatus.PASS)

    s = _summary(svc, total=2)

    assert s.total_controls == 2
    assert s.pass_count == 1
    assert s.orphaned_attestation_count == 4


# ---------------------------------------------------------------------------
# get_compliance_posture: auto_detected_count was the LAST figure still running
# over raw stored rows.
#
# Measured live 2026-10-26: the response carried auto_detected_count=52 against
# total_assessed=50. A control cannot be auto-detected without being assessed,
# so 52 > 50 is impossible for catalog-resident controls, and the surplus was
# exactly the 10 orphans (3 nist-ai-rmf keyed by section string, 7 finos-air on
# retired AIR-D-*/AIR-P-* ids). They were excluded from pass_count,
# assessed_count and every percentage, but still inflating the one number a
# reader uses to judge how much of the posture is machine-verified - by 20%.
# ---------------------------------------------------------------------------

#: `get_compliance_posture` takes the FRAMEWORK_META shape: id, name, total_controls.
FRAMEWORKS = [
    {"id": "finos-air", "name": "FINOS AIR", "total_controls": 46},
    {"id": "nist-ai-rmf", "name": "NIST AI RMF", "total_controls": 62},
]


def _auto(framework_id: str, control_id: str) -> None:
    """Store an AUTO-DETECTED pass, the shape `_apply_auto_detection` writes."""
    GovernComplianceService._mem_attestations[f"{framework_id}#{control_id}"] = (
        ControlAttestation(
            control_id=control_id,
            framework_id=framework_id,
            status=ControlStatus.PASS,
            auto_detected=True,
            auto_detection_source="bedrock-guardrails",
        )
    )


def test_auto_detected_count_excludes_orphans(svc):
    """The 52-vs-50 defect: one real auto-detected row, two orphaned ones."""
    _auto("finos-air", KNOWN)
    _auto("finos-air", ORPHAN)
    _auto("nist-ai-rmf", ORPHAN_SECTION)

    p = svc.get_compliance_posture(FRAMEWORKS)

    assert p.auto_detected_count == 1  # was 3
    assert p.total_assessed == 1
    # The invariant the service now asserts in code, restated here so a reader of the
    # test sees WHY the filter exists rather than only that it does.
    assert p.auto_detected_count <= p.total_assessed


def test_auto_detected_count_survives_when_every_row_is_an_orphan(svc):
    """Zero is the honest answer here, and it must not raise on the way to it."""
    _auto("finos-air", ORPHAN)
    _auto("nist-ai-rmf", ORPHAN_SECTION)

    p = svc.get_compliance_posture(FRAMEWORKS)

    assert p.auto_detected_count == 0
    assert p.total_assessed == 0
    # Three buckets still account for every control: nothing assessed means
    # everything not assessed, NOT a smaller estate.
    assert p.total_not_assessed == p.total_controls == 46 + 62


def test_the_three_buckets_sum_to_the_estate(svc):
    """assessed + not_assessed == total, with and without a measured row.

    This is the contract that stops a coverage percentage being published over a
    denominator that quietly excludes the controls nobody looked at.
    """
    p_empty = svc.get_compliance_posture(FRAMEWORKS)
    assert p_empty.total_assessed == 0
    assert p_empty.total_assessed + p_empty.total_not_assessed == p_empty.total_controls

    _store("finos-air", KNOWN, ControlStatus.PASS)
    _store("finos-air", KNOWN_2, ControlStatus.FAIL)
    p = svc.get_compliance_posture(FRAMEWORKS)

    assert p.total_assessed == 2
    assert p.total_assessed + p.total_not_assessed == p.total_controls
    assert p.total_not_assessed == 46 + 62 - 2


def test_a_genuine_measured_zero_is_reported_as_zero_not_as_absence(svc):
    """A MEASURED ZERO MUST SURVIVE. The mirror of the orphan defect.

    Two assessed controls, both FAIL. `total_pass` is a measured 0 and
    `overall_coverage_pct` is a measured 0.0 - a real finding, and the strongest
    statement this response can make. Excluding an unmeasured input must never
    suppress a measured zero; `cri-fs-ai-rmf` (0 of 274 assessed) is the other
    side of the same coin and reports 0 assessed rather than "unknown".
    """
    _store("finos-air", KNOWN, ControlStatus.FAIL)
    _store("finos-air", KNOWN_2, ControlStatus.FAIL)

    p = svc.get_compliance_posture(FRAMEWORKS)

    assert p.total_assessed == 2
    assert p.total_pass == 0
    assert p.total_gaps == 2
    # 0.0 because two controls were assessed and neither passed - distinguishable
    # from the empty case above only by the denominator travelling with it.
    assert p.overall_coverage_pct == 0.0
    assert p.total_assessed > 0


# ═══════════ Provenance cannot be claimed by a human (added 2026-10-28) ═══════════
#
# MEASURED DEFECT. `ControlAttestationUpdate` exposed `auto_detected` and
# `auto_detection_source` on the body of
# `PUT /govern/compliance/frameworks/{id}/controls/{id}/attestation`, and
# `upsert_attestation` applies only the fields a caller SET. Two ways that went wrong, and
# the second needed no cooperation from the caller at all:
#
#   1. A caller could SET them, stamping a human judgement with machine provenance.
#   2. A human PUT that changed nothing but `status` INHERITED the probe's provenance off
#      the existing row: `fail auto=True src=macie by=auto-detection` became
#      `pass auto=True src=macie by=someone@example.invalid`. That counts into
#      `auto_detected_count` and renders as "backend auto-detection (macie)".
#
# ON AN HKMA CONTROL THAT IS A STATE NO PROBE CAN PRODUCE. No HKMA arm can write a PASS by
# construction, so `pass` + `auto_detected=True` on an HKMA row is unreachable from any
# measurement - and it rendered as measured. Neither shape had a test.


def test_the_public_update_model_cannot_carry_provenance():
    """The fields are GONE from the public model, not merely ignored downstream.

    Asserted on the model rather than through the route because that is where the
    guarantee lives: pydantic drops unknown keys by default, so a body naming these fields
    is accepted and they simply do not exist on the parsed object. A `hasattr` check is the
    proof that nothing downstream can read them back off a request-authored update.
    """
    update = ControlAttestationUpdate(
        status=ControlStatus.PASS,
        **{"auto_detected": True, "auto_detection_source": "macie"},
    )

    assert not hasattr(update, "auto_detected")
    assert not hasattr(update, "auto_detection_source")
    assert set(update.model_dump(exclude_unset=True)) == {"status"}

    # And the scanner's own type DOES carry them, so the capability was moved rather than
    # deleted - otherwise auto-detection would silently stop recording its provenance,
    # which is a defect this file already has a test for in the other direction.
    machine = AutoDetectedAttestationUpdate(
        status=ControlStatus.FAIL, auto_detected=True, auto_detection_source="macie"
    )
    assert machine.auto_detected is True
    assert machine.auto_detection_source == "macie"


def test_a_human_status_change_clears_inherited_auto_detection_provenance(svc):
    """THE GATE FOR THE SHAPE THAT SHIPPED. A human PUT must not inherit `auto=True`.

    Crosses the boundary in both directions: the row starts machine-authored and
    `auto_detected=True`, and after a human PUT that names ONLY `status` it must be
    `auto_detected=False` with no source. Without the second half this would be
    satisfiable by a row that was never machine-authored to begin with.
    """

    # A probe writes the row, with its provenance.
    svc.upsert_attestation(
        framework_id="hkma-art",
        control_id="HKMA-R-5.1",
        update=AutoDetectedAttestationUpdate(
            status=ControlStatus.FAIL,
            notes="Auto-detected from macie: ...",
            auto_detected=True,
            auto_detection_source="macie",
        ),
        updated_by="auto-detection",
    )
    seeded = svc.get_attestation("hkma-art", "HKMA-R-5.1")
    assert seeded.auto_detected is True, "the fixture did not cross the boundary"
    assert seeded.auto_detection_source == "macie"

    # A PERSON now changes only the status.
    svc.upsert_attestation(
        framework_id="hkma-art",
        control_id="HKMA-R-5.1",
        update=ControlAttestationUpdate(status=ControlStatus.PASS),
        updated_by="reviewer@example.invalid",
    )

    after = svc.get_attestation("hkma-art", "HKMA-R-5.1")
    assert after.status is ControlStatus.PASS
    assert after.updated_by == "reviewer@example.invalid"
    assert after.auto_detected is False, (
        "a human-authored status inherited the probe's provenance and renders as measured"
    )
    assert after.auto_detection_source is None


def test_a_human_edit_that_is_not_a_status_change_leaves_provenance_alone(svc):
    """The other side of the same boundary, so the clearing is SCOPED rather than blanket.

    An owner, notes or due-date edit on a machine-measured row leaves the measured status
    standing, so the row is still measured and relabelling it would UNDER-report
    `auto_detected_count` - the mirror image of the bug being fixed.
    """
    svc.upsert_attestation(
        framework_id="hkma-art",
        control_id="HKMA-A-3",
        update=AutoDetectedAttestationUpdate(
            status=ControlStatus.FAIL,
            auto_detected=True,
            auto_detection_source="agent-inventory",
        ),
        updated_by="auto-detection",
    )

    svc.upsert_attestation(
        framework_id="hkma-art",
        control_id="HKMA-A-3",
        update=ControlAttestationUpdate(owner="risk-team"),
        updated_by="reviewer@example.invalid",
    )

    after = svc.get_attestation("hkma-art", "HKMA-A-3")
    assert after.owner == "risk-team"
    assert after.status is ControlStatus.FAIL, "the measured status was not preserved"
    assert after.auto_detected is True, (
        "an owner edit relabelled a measured row as human-authored"
    )
    assert after.auto_detection_source == "agent-inventory"


def test_a_brand_new_human_attestation_is_never_machine_attributed(svc):
    """The create branch, which names each field explicitly rather than merging.

    A different code path from the update branch above, and it was the one that silently
    dropped provenance in the opposite direction once before - so it needs its own gate.
    """
    svc.upsert_attestation(
        framework_id="hkma-art",
        control_id="HKMA-R-4.3",
        update=ControlAttestationUpdate(
            status=ControlStatus.PASS, reviewed_by="reviewer@example.invalid"
        ),
        updated_by="reviewer@example.invalid",
    )

    created = svc.get_attestation("hkma-art", "HKMA-R-4.3")
    assert created.status is ControlStatus.PASS
    assert created.auto_detected is False
    assert created.auto_detection_source is None
