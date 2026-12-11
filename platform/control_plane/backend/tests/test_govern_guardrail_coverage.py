"""A guardrail COVERAGE control must not pass on an account-level existence check.

`GovernControlsService._evaluate_bedrock_guardrails` used to return PASS whenever
`bedrock:ListGuardrails` came back non-empty. One guardrail existing anywhere in the
account satisfied it, and that single verdict is stamped onto all 16 controls whose
`autoDetectSource` is `bedrock-guardrails` - among them "Prompt injection detection
enabled", "PII detection and redaction", "Output filtering for sensitive data" and "AI
firewall implementation and management", every one of which asks whether the guardrail is
applied to the agents.

The contradiction was internal to this backend, not hypothetical: `govern_fleet_service`
measures `bool(GetAgent.guardrailConfiguration)` per agent, and on the reference estate
every classic agent whose configuration could be read returns null. So the Compliance
Center reported `pass` for guardrail coverage on 16 controls while the fleet page
reported those same agents as unprotected, from the same account, in the same request
cycle.

The verdict now derives from the fleet's per-agent count. What these tests pin:

  1. Existence alone is NOT a pass - the bug, stated directly.
  2. An agent whose guardrail attachment cannot be read is counted as neither protected
     nor unprotected. Folding it into "protected" is the original defect; folding it into
     "unprotected" would invent a finding.
  3. PASS requires full MEASURED coverage: no unprotected agents AND nothing unmeasured.
  4. An unavailable fleet read yields a non-passing verdict with low confidence, never a
     fallback to the existence answer.
  5. The evidence string says which question each number answered, and an AWS error
     quoted into it is masked.

`GovernControlsService._clients` is a plain dict of lazily created boto3 clients and the
fleet aggregator is constructor-injectable, so both halves can be faked without patching.
"""

from __future__ import annotations

import pytest
from botocore.exceptions import ClientError

from models.govern_controls import EvaluationStatus
from models.govern_fleet import FleetSummary, FleetSummaryResponse
from models.govern_region_provenance import RegionProvenance
from services.govern_controls_service import GovernControlsService

# Never a real account id in a test.
_FAKE_ACCOUNT = "123456789012"


class FakeBedrock:
    """Minimal Bedrock double: just the guardrail inventory."""

    def __init__(self, guardrails):
        self._guardrails = guardrails
        self.calls = 0

    def list_guardrails(self, **kwargs):
        self.calls += 1
        return {"guardrails": self._guardrails}


class FakeCloudWatch:
    """No guardrail invocation metrics. Injected so the evaluator never touches AWS."""

    def get_metric_data(self, **kwargs):
        return {"MetricDataResults": []}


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


def _service(*, guardrails=None, fleet=None) -> GovernControlsService:
    if guardrails is None:
        guardrails = [{"id": "gr-1", "name": "fsi-pii", "status": "READY"}]
    svc = GovernControlsService(region="us-east-1", fleet_service=fleet)
    svc._clients["bedrock"] = FakeBedrock(guardrails)
    svc._clients["cloudwatch"] = FakeCloudWatch()
    return svc


# ─────────────────── 1. The defect ───────────────────


def test_existence_in_the_account_is_not_a_pass_for_per_agent_coverage():
    """THE regression. 4 guardrails exist; not one of the 7 readable agents has one."""
    fleet = FakeFleet(_fleet_response(total=38, unmeasured=31, unprotected=7))
    svc = _service(
        guardrails=[{"id": f"gr-{i}", "name": f"g{i}", "status": "READY"} for i in range(4)],
        fleet=fleet,
    )

    result = svc._evaluate_bedrock_guardrails("LLM01-1")

    assert result.status is not EvaluationStatus.PASS
    assert result.status is EvaluationStatus.FAIL
    assert result.controlId == "LLM01-1"
    # The existence half is still reported, and says WHERE the guardrails are.
    assert "4 guardrails exist in this account/region" in result.evidence
    # The coverage half is the verdict.
    assert "NO guardrail is attached to any of the 7 fleet agents" in result.evidence
    assert fleet.calls == 1


def test_the_evidence_names_the_question_that_was_actually_answered():
    fleet = FakeFleet(_fleet_response(total=38, unmeasured=31, unprotected=7))
    svc = _service(fleet=fleet)

    result = svc._evaluate_bedrock_guardrails("AIR-PREV-017")

    assert result.details["claim"] == (
        "guardrail existence in the account AND per-agent attachment across the governed fleet"
    )
    assert result.details["coverage_measured"] is True
    # The one thing the measurement cannot see, stated in the payload rather than only in
    # a code comment.
    assert result.details["attachment_visible_at_invocation_time"] is False
    assert "invocation time" in result.evidence


# ─────────────────── 2. Three buckets, never two ───────────────────


def test_an_unreadable_policy_is_neither_protected_nor_unprotected():
    """AgentCore publishes no guardrail field, so 31 runtimes are UNKNOWN, not unguarded.

    `unprotected=0` here is the fleet's measured statement about the 7 agents it could
    read. The old evaluator would have passed this; counting the 31 as unprotected would
    fabricate a finding about them instead.
    """
    fleet = FakeFleet(_fleet_response(total=38, unmeasured=31, unprotected=0))
    svc = _service(fleet=fleet)

    result = svc._evaluate_bedrock_guardrails("LLM02-1")

    assert result.details["agents_policy_measured"] == 7
    assert result.details["agents_with_guardrail"] == 7
    assert result.details["agents_without_guardrail"] == 0
    assert result.details["agents_policy_unmeasured"] == 31
    # Every measured agent is protected, but fleet-wide coverage is NOT established.
    assert result.status is EvaluationStatus.PARTIAL
    assert "31 of 38 expose no readable" in result.evidence


def test_no_agent_measurable_at_all_is_reported_as_unmeasured_not_as_clean():
    """`FleetSummary.unprotected` is None when no agent's policy could be read.

    0 would be a measured "every readable agent is protected". None is "nobody was
    readable", and the two must not produce the same verdict.
    """
    fleet = FakeFleet(_fleet_response(total=38, unmeasured=38, unprotected=None))
    svc = _service(fleet=fleet)

    result = svc._evaluate_bedrock_guardrails("HKMA-R-5.3")

    assert result.status is EvaluationStatus.PARTIAL
    assert result.details["agents_policy_measured"] == 0
    assert "0 of 38 fleet agents expose a readable guardrail attachment" in result.evidence
    assert result.confidence == pytest.approx(0.3)


# ─────────────────── 3. What a PASS costs ───────────────────


def test_full_measured_coverage_is_the_only_pass():
    fleet = FakeFleet(_fleet_response(total=5, unmeasured=0, unprotected=0))
    svc = _service(fleet=fleet)

    result = svc._evaluate_bedrock_guardrails("AIR-SEC-010")

    assert result.status is EvaluationStatus.PASS
    assert "all 5 fleet agents have a guardrail attached (per-agent, measured)" in result.evidence


def test_some_agents_unprotected_is_partial_not_pass():
    fleet = FakeFleet(_fleet_response(total=10, unmeasured=0, unprotected=3))
    svc = _service(fleet=fleet)

    result = svc._evaluate_bedrock_guardrails("AIR-OP-004")

    assert result.status is EvaluationStatus.PARTIAL
    assert result.details["agents_with_guardrail"] == 7
    assert result.details["agents_without_guardrail"] == 3
    assert "7 of 10 measured fleet agents have a guardrail attached, 3 have none" in result.evidence


# ─────────────────── 4. A missing measurement never falls back to PASS ───────────────────


def test_a_failed_fleet_read_does_not_restore_the_existence_verdict():
    fleet = FakeFleet(raises=RuntimeError("fleet aggregation exploded"))
    svc = _service(fleet=fleet)

    result = svc._evaluate_bedrock_guardrails("LLM09-1")

    assert result.status is EvaluationStatus.PARTIAL
    assert result.confidence == pytest.approx(0.3)
    assert result.details["coverage_measured"] is False
    assert "per-agent coverage NOT measured" in result.evidence
    # And the degrade is visible through the honest envelope, not only in prose.
    assert svc._source_status["fleet-guardrail-coverage"].live is False
    assert svc._source_status["fleet-guardrail-coverage"].error
    # The guardrail source itself DID answer, and still says so.
    assert svc._source_status["bedrock-guardrails"].live is True


def test_a_non_live_fleet_response_is_treated_as_no_measurement():
    """live=False means the fleet served a fallback; its counters describe nothing."""
    fleet = FakeFleet(
        _fleet_response(total=0, unmeasured=0, unprotected=None, live=False, note="all regions unreachable")
    )
    svc = _service(fleet=fleet)

    result = svc._evaluate_bedrock_guardrails("CRI-MG-3.2.1")

    assert result.status is EvaluationStatus.PARTIAL
    assert result.details["coverage_measured"] is False
    assert "all regions unreachable" in result.evidence


def test_an_aws_error_quoted_into_the_evidence_is_masked():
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
    svc = _service(fleet=fleet)

    result = svc._evaluate_bedrock_guardrails("AIR-RC-001")

    assert _FAKE_ACCOUNT not in result.evidence
    assert "arn:aws:sts::" not in result.evidence
    assert _FAKE_ACCOUNT not in (svc._source_status["fleet-guardrail-coverage"].error or "")


# ─────────────────── 5. The unchanged arm ───────────────────


def test_the_batch_response_does_not_claim_live_while_a_source_is_dark():
    """`EvaluateControlsResponse.live` says "all evaluations used live data". It used to be
    derived from evaluation STATUS alone, which was consistent only because every
    non-live source also produced an ERROR verdict. A PARTIAL over a degraded join is the
    case that breaks it.

    Called directly, not through `asyncio.run`: `evaluate_controls` is deliberately
    SYNCHRONOUS. It was `async def` with no `await` in it, so awaiting it ran nine
    blocking boto3 walks on the single event loop - see the comment on the method."""
    from models.govern_controls import ControlEvaluationRequest

    svc = _service(fleet=FakeFleet(raises=RuntimeError("fleet down")))
    resp = svc.evaluate_controls(
        [ControlEvaluationRequest(id="LLM01-1", autoDetectSource="bedrock-guardrails")]
    )

    assert resp.evaluations[0].status is EvaluationStatus.PARTIAL
    assert resp.live is False
    assert resp.sources["fleet-guardrail-coverage"].live is False


def test_a_fully_measured_batch_is_still_reported_live():
    """The other half: tightening `live` must not make it unreachable."""
    from models.govern_controls import ControlEvaluationRequest

    svc = _service(fleet=FakeFleet(_fleet_response(total=5, unmeasured=0, unprotected=0)))
    resp = svc.evaluate_controls(
        [ControlEvaluationRequest(id="AIR-SEC-010", autoDetectSource="bedrock-guardrails")]
    )

    assert resp.evaluations[0].status is EvaluationStatus.PASS
    assert resp.live is True


def test_no_guardrails_anywhere_still_fails_without_consulting_the_fleet():
    """An empty account is answerable from one call; the join is not needed to fail it."""
    fleet = FakeFleet(_fleet_response(total=5, unmeasured=0, unprotected=0))
    svc = _service(guardrails=[], fleet=fleet)

    result = svc._evaluate_bedrock_guardrails("LLM02-3")

    assert result.status is EvaluationStatus.FAIL
    assert "No Bedrock guardrails configured" in result.evidence
    assert fleet.calls == 0
