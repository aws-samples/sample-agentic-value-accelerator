"""Tests for the developer-AI posture composite, which must not publish a value
derived from a source it never read.

THE DEFECT UNDER TEST
---------------------
`GovernDeveloperAIService.get_posture` fetches two halves that degrade independently —
`assisted` (CloudWatch/OTel metrics) and `agentic` (CloudWatch, falling back to
CloudTrail) — and then publishes four cross-cutting fields derived from them, under one
top-level `live` flag that was:

    live = assisted.live or agentic.live

while `DeveloperAIPostureResponse.live` documented itself as "True when all sources are
live" and the route docstring repeated the claim. Code and contract disagreed, and the OR
let one readable half carry the whole payload.

Measured on the reference account, `GET /govern/developer-ai/posture?period=7d` returned:

    live: true, note: null, source: "cloudwatch-otel"
    total_ai_coding_hours: 0.0, agentic_ratio: 0.0
    governance_compliant: true, critical_risks: 0
    assisted.live: true   (source cloudwatch+cloudtrail)
    agentic.live:  FALSE  (source cloudtrail; its own note: "Commits, PRs and autonomy
                           level are not visible in CloudTrail, so governance risk is
                           unmeasured (reported as 0)")

Every one of those four numbers is derived from the half that was not read:
`total_ai_coding_hours` took a 0 from it (so the total could only understate),
`agentic_ratio` was 0.0 for the same reason and is indistinguishable from a measured "no
autonomous coding happened", and `governance_compliant: true` / `critical_risks: 0` are a
clean bill of health computed entirely off the unread source. `source` was a hardcoded
"cloudwatch-otel" that stayed put while the agentic half had fallen back to CloudTrail.

WHAT THESE TESTS ASSERT
-----------------------
The CONTRACT, per half, not any particular number:

  * `live` is an AND and `partial_live` carries the one-of-two case (the vocabulary
    `PostureScore` already established).
  * A cross-half field (`total_ai_coding_hours`, `agentic_ratio`) is None unless BOTH
    halves are live.
  * An agentic-only field (`governance_compliant`, `critical_risks`) is None unless the
    AGENTIC half is live — gating it on both would under-report a real measurement.
  * None is not zero and not False: the tests feed the agentic half values that would
    make a defect-era payload look clean, and assert null rather than asserting a number.

A test that pinned "live is True when assisted is live" would have passed against the
defect, which is why every assertion here is about the gate.
"""

import pytest

from models.govern_developer_ai import (
    AgenticCodingActivity,
    AgenticCodingGovernanceRisk,
    DeveloperUsageResponse,
    UnapprovedAgenticAction,
)
from services.govern_developer_ai_service import GovernDeveloperAIService


# ---------------------------------------------------------------------------
# Fixtures: the two halves, each with its own liveness
# ---------------------------------------------------------------------------

def _assisted(live: bool, sessions: int = 10, source: str = "cloudwatch-otel") -> DeveloperUsageResponse:
    """The assisted half. `total_sessions` is the only field the composite reads."""
    return DeveloperUsageResponse(
        total_sessions=sessions,
        period_start="2026-10-15",
        period_end="2026-10-22",
        live=live,
        source=source,
        note=None if live else "No OTel metrics available",
    )


def _agentic(
    live: bool,
    task_hours: float = 4.0,
    risk_level: str = "low",
    critical_actions: int = 0,
    source: str = "cloudtrail",
) -> AgenticCodingActivity:
    """The agentic half.

    The defaults are deliberately the defect-era shape: `risk_level="low"` and no
    critical actions, i.e. exactly the clean bill of health the old code published as a
    measurement. A correct implementation must report None for it when `live` is False,
    not pass the clean values through.
    """
    return AgenticCodingActivity(
        period="7d",
        total_task_hours=task_hours,
        governance_risk=AgenticCodingGovernanceRisk(risk_level=risk_level),
        unapproved_activity=[
            UnapprovedAgenticAction(
                user="dev@example.com",
                repo_org="example-org",
                repo_name="payments",
                action="commit",
                timestamp="2026-10-20T12:00:00Z",
                risk_level="critical",
            )
            for _ in range(critical_actions)
        ],
        live=live,
        source=source,
        note=None if live else (
            "Commits, PRs and autonomy level are not visible in CloudTrail, so "
            "governance risk is unmeasured (reported as 0)"
        ),
    )


@pytest.fixture
def svc():
    return GovernDeveloperAIService(region="us-east-1")


def _posture(svc, monkeypatch, assisted, agentic):
    """Run get_posture with both halves pinned. No AWS, no cache."""
    monkeypatch.setattr(
        GovernDeveloperAIService, "get_usage", lambda self, days=7: assisted, raising=True
    )
    monkeypatch.setattr(
        GovernDeveloperAIService, "get_agentic_coding", lambda self, period="7d": agentic,
        raising=True,
    )
    return svc.get_posture(period="7d")


# ---------------------------------------------------------------------------
# The flag itself: AND, not OR
# ---------------------------------------------------------------------------

@pytest.mark.parametrize(
    "assisted_live,agentic_live,expect_live,expect_partial",
    [
        (True, True, True, False),
        (True, False, False, True),
        (False, True, False, True),
        (False, False, False, False),
    ],
)
def test_live_is_an_and_and_partial_live_carries_the_rest(
    svc, monkeypatch, assisted_live, agentic_live, expect_live, expect_partial
):
    """The whole truth table. `live` was `or`, so rows 2 and 3 published True."""
    result = _posture(svc, monkeypatch, _assisted(assisted_live), _agentic(agentic_live))
    assert result.live is expect_live
    assert result.partial_live is expect_partial


def test_live_and_partial_live_are_never_both_true(svc, monkeypatch):
    """They are different claims: "everything was read" and "some of it was"."""
    for a in (True, False):
        for g in (True, False):
            result = _posture(svc, monkeypatch, _assisted(a), _agentic(g))
            assert not (result.live and result.partial_live)


def test_the_measured_reference_case_is_not_live(svc, monkeypatch):
    """The exact shape measured against the reference account: assisted live, agentic
    not. This is the request that shipped as `live: true, note: null`."""
    result = _posture(
        svc, monkeypatch,
        _assisted(True, sessions=0, source="cloudwatch+cloudtrail"),
        _agentic(False, task_hours=0.0),
    )
    assert result.live is False
    assert result.partial_live is True
    assert result.note is not None


# ---------------------------------------------------------------------------
# Cross-half derived fields: null unless BOTH halves were read
# ---------------------------------------------------------------------------

@pytest.mark.parametrize(
    "assisted_live,agentic_live",
    [(True, False), (False, True), (False, False)],
)
def test_cross_half_fields_are_null_when_either_half_is_unread(
    svc, monkeypatch, assisted_live, agentic_live
):
    """A sum is not a total while one of its terms is unread, and a ratio over both
    halves is not a ratio. The unread term contributed 0, so both could only understate
    — and 0.0 is indistinguishable from a measured zero."""
    result = _posture(
        svc, monkeypatch, _assisted(assisted_live), _agentic(agentic_live)
    )
    assert result.total_ai_coding_hours is None
    assert result.agentic_ratio is None


def test_cross_half_fields_are_computed_when_both_halves_are_read(svc, monkeypatch):
    """The gate must not be a blanket refusal. 10 sessions * 0.5 h = 5.0 assisted, plus
    4.0 agentic = 9.0 total, of which 4.0/9.0 is agentic."""
    result = _posture(
        svc, monkeypatch, _assisted(True, sessions=10), _agentic(True, task_hours=4.0)
    )
    assert result.total_ai_coding_hours == 9.0
    assert result.agentic_ratio == pytest.approx(0.444, abs=0.001)


def test_a_measured_zero_total_is_still_published(svc, monkeypatch):
    """Both halves read, both genuinely empty. 0.0 here is a finding, and it must be
    distinguishable from the None above — which is the whole point of the nullability."""
    result = _posture(
        svc, monkeypatch, _assisted(True, sessions=0), _agentic(True, task_hours=0.0)
    )
    assert result.total_ai_coding_hours == 0.0
    assert result.agentic_ratio == 0.0
    assert result.live is True


# ---------------------------------------------------------------------------
# Agentic-only derived fields: gated on the agentic half ALONE
# ---------------------------------------------------------------------------

def test_governance_compliant_is_null_on_an_unread_agentic_half(svc, monkeypatch):
    """The defect's worst field. `risk_level="low"` is fed in deliberately: the old code
    computed `!= "critical"` off it and published `governance_compliant: true` — a clean
    bill of health on a source nobody read."""
    result = _posture(svc, monkeypatch, _assisted(True), _agentic(False, risk_level="low"))
    assert result.governance_compliant is None
    assert result.governance_compliant is not True


def test_critical_risks_is_null_not_zero_on_an_unread_agentic_half(svc, monkeypatch):
    """0 means "the activity list was read and held no critical entries". None means
    nobody looked. The old code could only ever say 0."""
    result = _posture(svc, monkeypatch, _assisted(True), _agentic(False))
    assert result.critical_risks is None


def test_agentic_only_fields_survive_an_unread_ASSISTED_half(svc, monkeypatch):
    """Deliberately NOT gated on both halves. These two read the agentic half alone, so
    suppressing them because CloudWatch metrics were unavailable would under-report a
    real, measured governance risk — the opposite failure, and just as dishonest."""
    result = _posture(
        svc, monkeypatch,
        _assisted(False),
        _agentic(True, risk_level="critical", critical_actions=2),
    )
    assert result.live is False
    assert result.partial_live is True
    # Cross-half fields still null...
    assert result.total_ai_coding_hours is None
    # ...but the agentic measurement is published, because it WAS measured.
    assert result.governance_compliant is False
    assert result.critical_risks == 2


def test_critical_risks_counts_only_critical_entries_when_live(svc, monkeypatch):
    result = _posture(
        svc, monkeypatch, _assisted(True), _agentic(True, critical_actions=3)
    )
    assert result.critical_risks == 3
    assert result.governance_compliant is True  # risk_level "low", measured


def test_governance_compliant_is_false_on_a_measured_critical_risk(svc, monkeypatch):
    result = _posture(
        svc, monkeypatch, _assisted(True), _agentic(True, risk_level="critical")
    )
    assert result.governance_compliant is False


# ---------------------------------------------------------------------------
# Provenance: source and note
# ---------------------------------------------------------------------------

def test_source_names_both_halves_rather_than_a_hardcoded_string(svc, monkeypatch):
    """`source` was the literal "cloudwatch-otel" regardless of where either half came
    from, so a CloudTrail-sourced agentic half was published as OTel."""
    result = _posture(
        svc, monkeypatch,
        _assisted(True, source="cloudwatch+cloudtrail"),
        _agentic(True, source="cloudtrail"),
    )
    assert "cloudwatch+cloudtrail" in result.source
    assert "cloudtrail" in result.source


def test_the_note_names_the_unread_half_and_the_fields_it_nulled(svc, monkeypatch):
    """"No developer AI metrics available" was the only note the old code could produce,
    and it was wrong in both partial cases: something WAS available."""
    result = _posture(svc, monkeypatch, _assisted(True), _agentic(False))
    assert result.note is not None
    assert "agentic" in result.note
    assert "governance_compliant" in result.note
    assert "critical_risks" in result.note


def test_a_fully_live_payload_still_discloses_the_assisted_estimate(svc, monkeypatch):
    """`total_ai_coding_hours` mixes a measured duration with 0.5 h per session, which is
    a convention and not a measurement. Being live does not make it a clean figure."""
    result = _posture(svc, monkeypatch, _assisted(True), _agentic(True))
    assert result.live is True
    assert result.note is not None
    assert "estimate" in result.note


def test_a_dead_backend_says_neither_half_is_live(svc, monkeypatch):
    result = _posture(svc, monkeypatch, _assisted(False), _agentic(False))
    assert result.live is False
    assert result.partial_live is False
    assert result.note is not None
    assert "Neither half is live" in result.note


# ---------------------------------------------------------------------------
# The halves themselves are untouched — a reader can still see everything
# ---------------------------------------------------------------------------

def test_both_halves_are_passed_through_with_their_own_triples(svc, monkeypatch):
    """Nulling the derived fields must not hide the inputs. The per-half `live` / `source`
    / `note` are what the UI badges, and they stay exactly as fetched."""
    result = _posture(svc, monkeypatch, _assisted(True), _agentic(False))
    assert result.assisted.live is True
    assert result.agentic.live is False
    assert result.agentic.source == "cloudtrail"
    assert "not visible in CloudTrail" in (result.agentic.note or "")
    # The raw agentic numbers are still readable; only the DERIVED claims are withheld.
    assert result.agentic.total_task_hours == 4.0
    assert result.agentic.governance_risk.risk_level == "low"
