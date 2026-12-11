"""REQ-09: a gate that reads an ATTESTATION, not the demand it is supposed to attest to.

THE REQUIREMENT WAS CALLED UNWIREABLE AND IT WAS UNWIREABLE AS A WIRE. `effective_controls`
has always enumerated what a tier demands. Grading that would have made every Tier 2 use
case `met` for the same reason, which is the spec's own recorded trap:

    "What a tier DEMANDS is not evidence that somebody IDENTIFIED it, and grading the demand
     would pass every use case of that tier identically."

So the close needed an ARTEFACT. These tests pin the thing that makes the artefact worth
having: it can go STALE IN TWO INDEPENDENT WAYS, and both must invalidate it.

  1. The use case's TIER CHANGED. An attestation made at Tier 2 says nothing about what
     Tier 4 demands - and a Tier 4 use case carrying a Tier 2 attestation is WORSE than one
     carrying none, because it looks satisfied.
  2. What that tier DEMANDS CHANGED. The control set is methodology and methodology is
     revised. Nobody has confirmed the current set.

NO NEW `UnmeasurableKind`, WHICH IS THE DESIGN AND NOT A SAVING. Both failure states are
MEASURED, so both are `unmet`. An earlier sketch reached for `NOT_IDENTIFIED` and
`SUPERSEDED`; neither state is unknown. That is also what makes REQ-09 genuinely closed under
the standing rule - it reports `met` from real evidence AND `unmet` from a measured absence,
where "wiring something that can only ever abstain is not progress".
"""

from __future__ import annotations

from datetime import datetime
from typing import Dict, List, Optional

import pytest

from models.govern_use_case_gates import (
    RequirementVerdict,
    UnmeasurableKind,
    all_requirement_specs,
)
from models.govern_use_case_lifecycle import LifecycleStage
from models.govern_use_case_security_requirements import (
    SecurityRequirementsAttestation,
    SecurityRequirementsAttestationRequest,
    control_set_fingerprint,
)
from models.govern_use_case_tiering import RiskTier, effective_controls

from test_govern_use_case_gates import (  # reuse the harness rather than a second one
    UC,
    _FakeTiering,
    _FakeTierRecord,
    _of,
    _row,
    _svc,
)


def _attestation(
    tier: RiskTier,
    *,
    identified_by: str = "Security Lead",
    fingerprint: Optional[str] = None,
    confirmed: Optional[List[str]] = None,
) -> SecurityRequirementsAttestation:
    """A real attestation, built through the model so its validators apply.

    `fingerprint` defaults to the CURRENT control set for that tier, so a test only has to
    say when it wants a stale one.
    """
    cs = effective_controls(tier)
    return SecurityRequirementsAttestation(
        use_case_id=UC,
        tier_at_identification=tier,
        tier_label_at_identification=cs.tier_label,
        control_set_fingerprint=(
            fingerprint if fingerprint is not None else control_set_fingerprint(tier)
        ),
        controls_confirmed=list(confirmed or []),
        controls_demanded_at_identification=len(cs.policies or []),
        identified_by=identified_by,
        identified_at=datetime(2026, 12, 1, 12, 0, 0),
        recorded_by="probe@example.test",
    )


class _TieringWithAttestations(_FakeTiering):
    """`_FakeTiering` plus the REQ-09 partition. Subclassed so the tier arms stay identical.

    `no_attestation_support` is served by a separate class below, not a flag: the gate gates
    on `hasattr(svc, "all_security_requirements")`, so the only honest way to fake "the
    attribute is not there" is for it not to be there.
    """

    def __init__(self, *a, attestations=None, attestations_live: bool = True,
                 attestations_raise: bool = False, **kw):
        super().__init__(*a, **kw)
        self._atts = attestations if attestations is not None else {}
        self._atts_live = attestations_live
        self._atts_raise = attestations_raise
        self.attestation_calls = 0

    def all_security_requirements(self):
        self.attestation_calls += 1
        if self._atts_raise:
            raise RuntimeError("attestation store unreachable")

        class _Snap:
            def __init__(self, attestations, live):
                self.attestations = attestations
                self.live = live
                self.source = "dynamodb" if live else "unavailable"

        return _Snap(self._atts, self._atts_live)


class _TieringNoAttestationSupport(_FakeTiering):
    """A tiering service from before REQ-09. THE VERSION-SKEW ARM."""


def test_the_version_skew_fake_really_lacks_the_attribute():
    """Guards the fixture: the arm it tests is invisible if the fake is wrong."""
    assert not hasattr(_TieringNoAttestationSupport(), "all_security_requirements")
    assert hasattr(_TieringWithAttestations(), "all_security_requirements")


def _req09(tiering):
    report = _svc(
        [_row(stage=LifecycleStage.RISK_ASSESSED)], tiering=tiering
    ).get_readiness(UC)
    return _of(report, "REQ-09")


# ───────────────────────── the met arm ─────────────────────────


def test_a_current_signed_attestation_is_MET():
    """The positive arm. Without it the ladder could be an unconditional unmet."""
    req = _req09(
        _TieringWithAttestations(
            records={UC: _FakeTierRecord(tier=2, tier_label="Tier 2 Moderate")},
            attestations={UC: _attestation(RiskTier(2), identified_by="Jane Patel")},
        )
    )
    assert req.verdict is RequirementVerdict.MET
    assert "Jane Patel" in req.observed
    assert "Tier 2" in req.observed


def test_the_met_arm_names_the_identifier_and_the_control_set():
    """A `met` that said only 'identified' could not be audited.

    The point of the artefact is WHO confirmed WHAT, so both must reach `observed`.
    """
    req = _req09(
        _TieringWithAttestations(
            records={UC: _FakeTierRecord(tier=3, tier_label="Tier 3 High")},
            attestations={
                UC: _attestation(RiskTier(3), confirmed=["POL-1", "POL-2"])
            },
        )
    )
    assert req.verdict is RequirementVerdict.MET
    assert "Security Lead" in req.observed
    assert "2 control(s) confirmed" in req.observed
    assert control_set_fingerprint(RiskTier(3)) in req.observed


# ───────────── the two measured absences, which are UNMET not unmeasurable ─────────────


def test_no_attestation_is_UNMET_not_unmeasurable():
    """A MEASURED absence: both stores answered and nobody did the work.

    This is the arm that makes REQ-09 genuinely closed. A requirement that could only
    abstain here would not be wired in any useful sense.
    """
    req = _req09(
        _TieringWithAttestations(
            records={UC: _FakeTierRecord(tier=2, tier_label="Tier 2 Moderate")},
            attestations={},
        )
    )
    assert req.verdict is RequirementVerdict.UNMET
    assert req.unmeasurable_kind is None, "a measured absence carries no unmeasurable kind"
    assert "NOBODY HAS IDENTIFIED" in req.reason
    assert "MEASURED ABSENCE" in req.reason


def test_an_attestation_at_a_SUPERSEDED_TIER_is_UNMET_and_names_both():
    """STALENESS AXIS 1. Identified at Tier 2, use case is now Tier 4.

    Worse than no attestation, because the use case looks satisfied - which is why the
    reason says so rather than reporting a neutral mismatch.
    """
    req = _req09(
        _TieringWithAttestations(
            records={UC: _FakeTierRecord(tier=4, tier_label="Tier 4 Critical")},
            attestations={UC: _attestation(RiskTier(2))},
        )
    )
    assert req.verdict is RequirementVerdict.UNMET
    assert "Tier 2" in req.reason and "Tier 4" in req.reason
    assert "WORSE than none" in req.reason


def test_a_REVISED_CONTROL_SET_is_UNMET_even_though_the_tier_did_not_move():
    """STALENESS AXIS 2, and it is the one a simpler model would miss entirely.

    The tier is unchanged; what the tier DEMANDS has been revised. A stored `is_current`
    boolean could not know that, which is why the check compares fingerprints live.
    """
    req = _req09(
        _TieringWithAttestations(
            records={UC: _FakeTierRecord(tier=2, tier_label="Tier 2 Moderate")},
            attestations={
                UC: _attestation(RiskTier(2), fingerprint="deadbeef0000")
            },
        )
    )
    assert req.verdict is RequirementVerdict.UNMET
    assert "deadbeef0000" in req.reason
    assert control_set_fingerprint(RiskTier(2)) in req.reason
    assert "methodology has" in req.reason


def test_a_BLANK_identifier_is_UNMET_not_met():
    """Unreachable through the API, so a row from another writer. Reported, not trusted."""
    att = _attestation(RiskTier(2))
    object.__setattr__(att, "identified_by", "   ")
    req = _req09(
        _TieringWithAttestations(
            records={UC: _FakeTierRecord(tier=2, tier_label="Tier 2 Moderate")},
            attestations={UC: att},
        )
    )
    assert req.verdict is RequirementVerdict.UNMET
    assert "NO identifier" in req.reason


# ───────────── and what is genuinely UNMEASURABLE ─────────────


def test_no_tier_is_NOT_TIERED_rather_than_unmet():
    """"Per risk tier" has no referent without a tier, so this is not a failure to identify.

    REUSES `NOT_TIERED` rather than inventing a kind, and the reuse is the honest one: the
    remedy is REQ-07's remedy, which is to score the ten factors. Reporting UNMET here would
    tell an operator to do work that cannot be done yet.
    """
    req = _req09(_TieringWithAttestations(records={}, attestations={}))
    assert req.verdict is RequirementVerdict.UNMEASURABLE
    assert req.unmeasurable_kind is UnmeasurableKind.NOT_TIERED
    assert "cannot be done before the tier exists" in req.reason


def test_an_unreadable_TIER_store_is_READ_FAILED():
    req = _req09(_TieringWithAttestations(raises=True))
    assert req.verdict is RequirementVerdict.UNMEASURABLE
    assert req.unmeasurable_kind is UnmeasurableKind.READ_FAILED


def test_an_unreadable_ATTESTATION_store_is_READ_FAILED_not_unidentified():
    """The dangerous one: an unreadable store would otherwise make every use case unmet.

    That manufactures a large, scary, wrong finding out of a failed read - the inverse of
    the usual hazard and just as misleading.
    """
    req = _req09(
        _TieringWithAttestations(
            records={UC: _FakeTierRecord(tier=2, tier_label="Tier 2 Moderate")},
            attestations_raise=True,
        )
    )
    assert req.verdict is RequirementVerdict.UNMEASURABLE
    assert req.unmeasurable_kind is UnmeasurableKind.READ_FAILED
    assert "UNKNOWN" in req.reason


def test_a_service_without_attestation_support_says_VERSION_SKEW():
    req = _req09(
        _TieringNoAttestationSupport(
            records={UC: _FakeTierRecord(tier=2, tier_label="Tier 2 Moderate")}
        )
    )
    assert req.unmeasurable_kind is UnmeasurableKind.READ_FAILED
    assert "version skew" in req.reason


# ───────────── the control-set fingerprint actually discriminates ─────────────


def test_the_control_set_fingerprint_differs_per_tier():
    """If it did not, staleness axis 1 would be undetectable by fingerprint alone.

    Derived from `effective_controls`, which resolves the CUMULATIVE dimensions - so the
    counts rise with the tier and the digests must differ.
    """
    fps = {t: control_set_fingerprint(t) for t in RiskTier}
    assert len(set(fps.values())) == len(fps), f"fingerprints collide: {fps}"


def test_the_fingerprint_is_stable_across_calls():
    """A digest that moved per call would report every attestation as stale."""
    assert control_set_fingerprint(RiskTier(3)) == control_set_fingerprint(RiskTier(3))


def test_the_fingerprint_responds_to_the_CONTROL_CONTENT_not_just_the_tier_number(
    monkeypatch,
):
    """FOUND BY MUTATION, AND THE TEST ABOVE WAS THE WEAK ONE - not the code.

    Stripping `policies` and `testing` out of the digest SURVIVED the whole suite. The
    per-tier test could not see it, because the digest also mixes in `tier:{n}`, so four
    tiers produce four distinct values whether or not the control lists contribute anything
    at all. A fingerprint built from the tier number alone would satisfy it completely.

    That is precisely the recorded "fixture that does not cross the branch" defect: the
    assertion compared values that differ by construction. And it matters here more than
    most, because the digest exists for ONE job - detecting that what a tier DEMANDS has
    been revised while the tier itself did not move. A digest blind to the control lists is
    blind to exactly that, and REQ-09 would report `met` over a revised control set nobody
    had confirmed.

    So this test crosses the branch the other one could not: same tier, DIFFERENT controls.
    """
    import models.govern_use_case_security_requirements as mod

    tier = RiskTier(3)
    baseline = control_set_fingerprint(tier)
    real = effective_controls(tier)

    class _OneMorePolicy:
        """The real control set with a single extra policy. Same tier, same approver."""

        def __init__(self, src):
            self.tier = src.tier
            self.tier_label = src.tier_label
            self.approver = src.approver
            self.oversight = src.oversight
            self.revalidation = src.revalidation

            class _Item:
                id = "POL-NEW-FROM-A-REVISION"
                label = "A policy added by a later methodology revision"

            self.policies = list(src.policies or []) + [_Item()]
            self.testing = list(getattr(src, "testing", None) or [])

    monkeypatch.setattr(mod, "effective_controls", lambda t: _OneMorePolicy(real))
    revised = control_set_fingerprint(tier)

    assert revised != baseline, (
        "the control-set fingerprint did not change when a POLICY was added to the same "
        "tier, so a methodology revision is invisible to it and staleness axis 2 is blind - "
        "REQ-09 would report `met` over a control set nobody confirmed"
    )


# ───────────── the request model's refusals ─────────────


@pytest.mark.parametrize("blank", ["", "   ", "\t\n"])
def test_a_blank_identifier_is_refused_at_the_boundary(blank: str):
    """`min_length=1` IS NOT ENOUGH and that was found by probing, not by reading.

    It counts characters, so "  " passes it. A two-space identifier would have been stored
    as a signature and `is_current_for` would then call it current.
    """
    with pytest.raises(Exception):
        SecurityRequirementsAttestationRequest(identified_by=blank)


@pytest.mark.parametrize(
    "field", ["tier_at_identification", "control_set_fingerprint", "identified_at"]
)
def test_a_caller_cannot_supply_the_server_owned_fields(field: str):
    """Sharper than for a tier: a caller naming the CONTROL SET could attest to
    requirements that are not the ones their tier demands - wrong, and indistinguishable
    from correct."""
    with pytest.raises(Exception):
        SecurityRequirementsAttestationRequest(
            identified_by="x", **{field: "anything"}
        )


# ───────────── the spec itself ─────────────


def test_REQ09_declares_the_attestation_signal_and_is_no_longer_unwired():
    spec = [s for s in all_requirement_specs() if s.id == "REQ-09"]
    assert len(spec) == 1
    assert "USECASE_SECURITY_REQUIREMENTS" in spec[0].signal
    assert "USECASE_TIER" in spec[0].signal, (
        "the verdict depends on the use case's CURRENT tier, so the signal must name that "
        "store too - REQ-09 is downstream of REQ-07 by construction"
    )


def test_the_unwired_set_is_now_exactly_the_two_permanent_requirements():
    """DERIVED, so this moves when the code moves rather than when someone edits a count.

    REQ-15 wants a disparate-impact ratio and AVA measures an LLM-judge toxicity score;
    REQ-31 wants model drift and AVA measures latency and error rate. Both would publish a
    different quantity under the requirement's name, which is why they are permanent and
    REQ-09 was not.
    """
    from models.govern_use_case_gates import SIGNAL_NONE

    unwired = sorted(s.id for s in all_requirement_specs() if s.signal == SIGNAL_NONE)
    assert unwired == ["REQ-15", "REQ-31"], (
        f"expected exactly the two permanent requirements, got {unwired}"
    )
