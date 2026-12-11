"""HKMA ART must be joined to AVA's live measurements WITHOUT inheriting their proxies.

THE DEFECT
----------
`/govern/compliance/posture` reported `hkma-art` as `total_controls: 20, pass_count: 0,
assessed_count: 0, coverage_pct: 0.0, last_updated: null` - a regulator-facing framework
with nothing assessed - while SEVEN of its twenty controls already declared an
`autoDetectSource` in the frontend checklist and every one of those probes answered live.

The cause is that there are TWO independent auto-detect paths and only one reaches the
stored posture:

  * the UI checklist path POSTs /govern/controls/evaluate, whose verdicts are EPHEMERAL -
    `useControlEvaluation.ts` never persists one;
  * `GovernComplianceService.run_auto_detection` PERSISTS, and is what `assessed_count`
    counts. Its control -> source mapping is hand-written across its probes, and the
    string "hkma" appeared in it zero times.

THE TRAP THIS FILE EXISTS FOR
-----------------------------
The obvious fix - add the seven pairs the frontend already declares - would have been
worse than the gap. FIVE of those seven live verdicts were existence proxies returning
PASS, because the generic per-source evaluators behind /evaluate ignore `control_id`
entirely. Measured live before the change:

    HKMA-A-3     pass  bedrock-agents      "7 agents in registry (7 prepared)"
    HKMA-R-4.2   pass  cloudwatch          "76 CloudWatch alarms"
    HKMA-R-4.4   pass  cloudtrail          "trail active"
    HKMA-R-5.1   pass  glue                "1 databases, 1 tables"
    HKMA-T-9     pass  sagemaker           "1 models registered, 1 endpoints"

Persisting those five would have put unearned evidence of record into the attestation
table under a framework an auditor reads - the same defect class removed from eight other
probes, at a higher cost. So the tests here pin three things:

  1. WHAT EACH ARM MEASURES DECIDES. 0 of 76 alarms watching an AI namespace is a FAIL,
     not a pass on the raw count. 8 of 38 agents outside the inventory is a FAIL. Macie
     finding unmasked personal data is a FAIL - the rare case where the measured positive
     IS the control failure.
  2. NO HKMA ARM CAN WRITE A PASS, and not because a rule forbids it: each of the six is
     conjunctive and at least one limb of each is a process or contractual fact no AWS
     read returns. `test_no_input_combination_can_pass_an_hkma_control` sweeps the arms
     with every input that could plausibly reach a pass and proves none does.
  3. A FAILED READ WRITES NOTHING, and that rule extends to a JOINED SERVICE: a
     `live=False` response from the fleet, the audit posture or Macie is a failed read,
     not an empty account. An unmeasured input is EXCLUDED from the evidence rather than
     defaulted or zeroed - see
     `test_an_unreadable_guardrail_pii_census_is_omitted_not_zeroed`.

Real botocore clients driven through `botocore.stub.Stubber` for the AWS half, same as
test_govern_compliance_auto_detection_evidence.py; constructor injection for the three
joined services, same seam `fleet_service` already uses. Note that Stubber validates each
fixture against the response shape, so a fixture missing a required member fails the TEST
with ParamValidationError - which reads like a code bug and is not one.

`self.table = None` routes every write to the in-memory store, and any probe whose client
this file does not supply takes its own `except Exception` branch, so the whole scan runs
with no AWS and no DynamoDB.
"""

from __future__ import annotations

import asyncio
import pathlib
import re
from types import SimpleNamespace

import boto3
import pytest
from botocore.exceptions import ClientError
from botocore.stub import Stubber

from core import compliance_catalog
from models.govern_audit_posture import (
    NonRepudiationPostureResponse,
    PostureControl,
    PostureSummary,
)
from models.govern_compliance import ControlAttestation, ControlStatus
from models.govern_fleet import FleetSummary, FleetSummaryResponse
from models.govern_pii_posture import (
    ContentCaptureState,
    GuardrailPiiCensus,
    LoggedContentRedactionState,
    PiiControlPostureResponse,
)
from models.govern_region_provenance import RegionProvenance
from services import govern_compliance_service as svc_module
from services.govern_compliance_service import GovernComplianceService
from services.govern_macie_service import MacieDataSensitivityResponse, SampleFinding

# Never a real AWS account id in a test.
_FAKE_ACCOUNT = "123456789012"

#: Every HKMA control this scanner writes, and the arm that writes it. Listed as DATA so
#: adding an eleventh has to be a deliberate edit to a test that explains the evidence.
#:
#: SIX BECAME TEN ON 2026-10-28. The four added - R.4.1, R.4.3, A.2, R.5.2 - are a
#: different kind of change from the original six: those re-pointed controls off existence
#: proxies that were returning a fabricated PASS, while these four were measured by
#: surfaces this product already published and graded by NOTHING. Three of the four were
#: standing on a DEMO SEED (R.4.3 `pass`, A.2 `in-progress`, R.5.2 `fail`), which is why
#: the teardown has to run before the scan: `_apply_auto_detection` discards a verdict for
#: any row that is `auto_detected=False` and not NOT_STARTED, so the probe would return its
#: verdict in the HTTP response and persist nothing.
_HKMA_GUARDRAIL_CONTROLS = ("HKMA-R-5.3", "HKMA-T-7")
_HKMA_MONITORING_CONTROL = "HKMA-R-4.2"
_HKMA_INVENTORY_CONTROL = "HKMA-A-3"
_HKMA_RECORDS_CONTROL = "HKMA-R-4.4"
_HKMA_DATA_CONTROL = "HKMA-R-5.1"
_HKMA_TESTING_CONTROL = "HKMA-R-4.1"
_HKMA_KILLSWITCH_CONTROL = "HKMA-R-4.3"
_HKMA_ACCOUNTABILITY_CONTROL = "HKMA-A-2"
_HKMA_THIRD_PARTY_CONTROL = "HKMA-R-5.2"

_ALL_HKMA_AUTODETECTED = (
    _HKMA_GUARDRAIL_CONTROLS
    + (
        _HKMA_MONITORING_CONTROL,
        _HKMA_INVENTORY_CONTROL,
        _HKMA_RECORDS_CONTROL,
        _HKMA_DATA_CONTROL,
        _HKMA_TESTING_CONTROL,
        _HKMA_KILLSWITCH_CONTROL,
        _HKMA_ACCOUNTABILITY_CONTROL,
        _HKMA_THIRD_PARTY_CONTROL,
    )
)


# ─────────────────────────── harness ───────────────────────────


def _client(service):
    return boto3.client(
        service,
        region_name="us-east-1",
        aws_access_key_id="testing",
        aws_secret_access_key="testing",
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


class FakeAuditPosture:
    def __init__(self, response=None, raises=None):
        self._response = response
        self._raises = raises
        self.calls = 0

    def get_posture(self):
        self.calls += 1
        if self._raises is not None:
            raise self._raises
        return self._response


class FakeMacie:
    def __init__(self, response=None, raises=None):
        self._response = response
        self._raises = raises
        self.calls = 0

    def get_data_sensitivity(self):
        self.calls += 1
        if self._raises is not None:
            raise self._raises
        return self._response


class FakePiiPosture:
    def __init__(self, response=None, raises=None):
        self._response = response
        self._raises = raises
        self.calls = 0

    def get_posture(self):
        self.calls += 1
        if self._raises is not None:
            raise self._raises
        return self._response


# ── The four measurement services the 2026-10-28 HKMA arms join ───────────────────────
#
# SimpleNamespace responses rather than the real pydantic models, deliberately. Every
# derivation in core/hkma_art_verdicts.py is duck-typed on its upstream response (that is
# what keeps `core/*` free of a `models/*` or `services/*` dependency), so a namespace
# exercises exactly the attribute reads the production code performs. A real model would
# additionally assert the model's own validation, which its own test module already does.


class FakeResilience:
    def __init__(self, response=None, raises=None):
        self._response = response
        self._raises = raises
        self.calls = 0

    def get_resilience_assurance(self):
        self.calls += 1
        if self._raises is not None:
            raise self._raises
        return self._response


class FakeIdentityCenter:
    def __init__(self, response=None, raises=None):
        self._response = response
        self._raises = raises
        self.calls = 0

    def get_accountability(self):
        self.calls += 1
        if self._raises is not None:
            raise self._raises
        return self._response


class FakeModels:
    def __init__(self, response=None, raises=None):
        self._response = response
        self._raises = raises
        self.calls = 0

    def get_model_continuity(self):
        self.calls += 1
        if self._raises is not None:
            raise self._raises
        return self._response


class FakeInvocations:
    def __init__(self, response=None, raises=None):
        self._response = response
        self._raises = raises
        self.calls = 0
        self.hours = None

    def get_invocation_aggregates(self, hours=24):
        self.calls += 1
        self.hours = hours
        if self._raises is not None:
            raise self._raises
        return self._response


class FakeControlAudit:
    def __init__(self, feed=None, raises=None):
        self._feed = feed
        self._raises = raises
        self.calls = 0
        self.limit = None

    def feed(self, limit=200):
        self.calls += 1
        self.limit = limit
        if self._raises is not None:
            raise self._raises
        return self._feed


def _resilience_response(
    *,
    live: bool = True,
    fault_injection_status: str = "measured",
    well_architected_status: str = "measured",
    resilience_hub_status: str = "measured",
    experiment_templates: int = 0,
    experiments_run: int = 0,
    workloads: int = 0,
    reviewed_workloads: int = 0,
    agentic_lens: bool = False,
    assessments: int = 0,
    artifact_status: str = "measured",
    artifact_reports: int = 397,
    artifact_explicit: int = 63,
):
    """A resilience-assurance response, defaulting to this estate's MEASURED ZEROS.

    The defaults are the live reference values read on 2026-10-28: FIS 0 templates / 0
    runs, 0 Well-Architected workloads with no agentic lens in the catalog, 0 Resilience
    Hub assessments, 397 AWS Artifact reports of which 63 need explicit acceptance.
    """
    return SimpleNamespace(
        live=live,
        note=None if live else "no limb measured",
        fault_injection=SimpleNamespace(
            status=fault_injection_status,
            experiment_templates=experiment_templates,
            experiments_run=experiments_run,
        ),
        well_architected=SimpleNamespace(
            status=well_architected_status,
            workloads=workloads,
            reviewed_workloads=reviewed_workloads,
            agentic_lens_available=agentic_lens,
        ),
        resilience_hub=SimpleNamespace(
            status=resilience_hub_status, assessments=assessments
        ),
        aws_artifact=SimpleNamespace(
            status=artifact_status,
            reports=artifact_reports,
            explicit_acceptance_reports=artifact_explicit,
        ),
    )


def _accountability_response(
    *,
    ownership_measured: bool = True,
    directory_measured: bool = True,
    fleet_total: int = 38,
    declared: int = 30,
    resolvable: int = 0,
    not_resolvable: int = 30,
    unmeasurable: int = 8,
    distinct: int = 7,
    match_keys: int = 8,
):
    """An accountability response, defaulting to the live reference measurement.

    30 of 38 agents declare a business owner, NOT ONE of those 30 resolves to an identity
    in the 8-key directory, and the 30 declarations draw on 7 distinct values.
    """
    return SimpleNamespace(
        ownership=SimpleNamespace(
            measured=ownership_measured,
            fleet_total=fleet_total,
            owner_declared=declared,
            owner_resolvable=resolvable,
            owner_not_resolvable=not_resolvable,
            owner_unmeasurable=unmeasurable,
            distinct_owner_values=distinct,
            technical_owner_declared=declared,
            technical_owner_resolvable=0,
            note="ownership note",
        ),
        directory=SimpleNamespace(
            measured=directory_measured,
            match_keys_available=match_keys,
            note="directory note",
        ),
    )


def _continuity_response(
    *,
    live: bool = True,
    serving_measured: bool = True,
    failover_measured: bool = True,
    substitutability_measured: bool = True,
    multi_region: int = 67,
    single_region: int = 0,
    unmeasurable: int = 32,
    routers: int = 3,
    cross_vendor: int = 0,
    active: int = 116,
    legacy: int = 8,
    with_eol: int = 8,
    soonest_eol: str = "2026-11-26",
):
    """A model-continuity response, defaulting to the live reference measurement."""
    return SimpleNamespace(
        live=live,
        serving=SimpleNamespace(
            measured=serving_measured,
            multi_region_profiles=multi_region,
            single_region_profiles=single_region,
            unmeasurable_profiles=unmeasurable,
        ),
        failover=SimpleNamespace(
            measured=failover_measured,
            routers_total=routers,
            cross_vendor_fallback=cross_vendor,
        ),
        substitutability=SimpleNamespace(
            measured=substitutability_measured,
            active=active,
            legacy=legacy,
            with_end_of_life_date=with_eol,
            soonest_end_of_life_at=soonest_eol,
        ),
    )


def _invocations_response(
    *,
    live: bool = True,
    rollup_measured: bool = True,
    top_provider: str = "Amazon",
    top_share_pct: float = 94.0,
    tier: str = "critical",
    attributed: int = 2334,
):
    """An invocations response carrying `usage_concentration`.

    Defaults are the live reference values: Amazon served 94.0% of 2,334 attributed
    invocations, which the concentration model tiers CRITICAL.
    """
    return SimpleNamespace(
        usage_concentration=SimpleNamespace(
            live=live,
            rollup_query_measured=rollup_measured,
            top_provider=top_provider,
            top_share_pct=top_share_pct,
            tier=tier,
            attributed_invocations=attributed,
        )
    )


def _control_action_feed(
    *,
    live: bool = True,
    total: int = 82,
    applied: int = 27,
    failed: int = 2,
    refused: int = 47,
    unclassified: int = 0,
    unverified_actor: int = 82,
):
    """A control-action feed. Defaults to the live store with its buckets CLOSED.

    The live store on 2026-10-28 had `unclassified=6` out of 82 - six rows written with
    the `str(enum)` repr form - which is why that parameter exists and why a separate test
    asserts the shortfall caps R.4.4's confidence instead of being silently absorbed.
    """
    return SimpleNamespace(
        live=live,
        total=total,
        applied=applied,
        failed=failed,
        refused=refused,
        unclassified=unclassified,
        unverified_actor=unverified_actor,
    )


def _armability_result(
    *,
    live: bool = True,
    armable=True,
    roles_probed: int = 30,
    roles_discovered: int = 30,
    agents_discovered: int = 38,
    agents_role_unresolved: int = 0,
    states=None,
):
    """A FleetArmabilityResult-shaped namespace.

    `states` is a list of `(RoleArmability.value, role_class)` pairs, defaulting to 30
    dedicated roles all PROVEN ARMABLE - the live reference shape after the role-isolation
    work. Duck-typed on `state.value` exactly as the derivation reads it, so this fixture
    cannot pass while the production attribute path is wrong.
    """
    if states is None:
        states = [("proven_armable", "dedicated")] * roles_probed
    return SimpleNamespace(
        live=live,
        armable=armable,
        roles_probed=roles_probed,
        roles_discovered=roles_discovered,
        agents_discovered=agents_discovered,
        agents_role_unresolved=agents_role_unresolved,
        detail="probe detail",
        note="probe note",
        roles=[
            SimpleNamespace(
                state=SimpleNamespace(value=state),
                role_class=role_class,
                agent_count=1,
                detail="role detail",
            )
            for state, role_class in states
        ],
    )


def _patch_armability(monkeypatch, result=None, raises=None):
    """Point the shared armability accessor at a fixture.

    Patched on the OWNING module rather than on the compliance service, because both HKMA
    arms import it function-locally from there - which is also what proves they read the
    one shared cache key rather than each probing IAM.
    """
    import services.govern_agent_killswitch_service as ks_module

    def _fake(region="us-east-1"):
        if raises is not None:
            raise raises
        if result is None:
            return None, "armability probe could not run"
        return result, None

    monkeypatch.setattr(
        ks_module, "cached_fleet_killswitch_armability", _fake, raising=True
    )


def _fleet_response(
    *,
    total: int = 38,
    unmeasured: int = 31,
    unprotected=7,
    in_inventory: int = 30,
    not_in_inventory: int = 8,
    dangling: int = 0,
    live: bool = True,
    note=None,
) -> FleetSummaryResponse:
    return FleetSummaryResponse(
        summary=FleetSummary(
            total=total,
            policy_unmeasured=unmeasured,
            unprotected=unprotected,
            in_inventory=in_inventory,
            not_in_inventory=not_in_inventory,
            dangling_use_case_refs=dangling,
            live=live,
        ),
        live=live,
        source="test-fleet",
        note=note,
        regions=RegionProvenance(queried=["us-east-1"], reachable=["us-east-1"]),
    )


def _posture_control(control_id, status, name="n/a"):
    return PostureControl(
        id=control_id,
        name=name,
        agentsec05_step="BP01-1",
        status=status,
        severity="high",
        evidence="measured in this test",
        evidence_source="aws test --fixture",
    )


#: The live shape on 2026-10-23: logging on, neither immutability control in place.
_LIVE_NR_STATUSES = {
    "NR-01": "met",
    "NR-04": "not_met",
    "NR-05": "not_met",
    "NR-06": "not_met",
}


def _audit_posture_response(
    *, statuses=None, met=8, partial=3, not_met=10, cannot_determine=0, live=True, note=None
) -> NonRepudiationPostureResponse:
    statuses = _LIVE_NR_STATUSES if statuses is None else statuses
    return NonRepudiationPostureResponse(
        controls=[_posture_control(k, v) for k, v in statuses.items()],
        summary=PostureSummary(
            met=met, partial=partial, not_met=not_met, cannot_determine=cannot_determine
        ),
        live=live,
        source="live-aws-config: test",
        note=note,
    )


def _macie_response(
    *,
    live: bool = True,
    status="ENABLED",
    classification_findings: int = 26,
    buckets: int = 2,
    top_types=("USA_SOCIAL_SECURITY_NUMBER",),
    sample_buckets=("bedrock-invocation-logs-************-us-east-1",),
    note=None,
) -> MacieDataSensitivityResponse:
    return MacieDataSensitivityResponse(
        live=live,
        source="macie2",
        note=note,
        macie_status=status,
        total_findings=classification_findings,
        classification_findings=classification_findings,
        policy_findings=0,
        affected_bucket_count=buckets,
        sample_findings=[
            SampleFinding(
                finding_id=f"finding-{i}",
                finding_type="SensitiveData:S3Object/Personal",
                category="CLASSIFICATION",
                bucket=bucket,
                sensitive_data_types=list(top_types),
            )
            for i, bucket in enumerate(sample_buckets)
        ],
        top_sensitive_types=list(top_types),
    )


def _pii_response(
    *, with_policy=7, measured=7, configured=31, available=31, census=True
) -> PiiControlPostureResponse:
    return PiiControlPostureResponse(
        guardrail_census=(
            GuardrailPiiCensus(
                total=measured,
                measured=measured,
                unmeasured=0,
                with_pii_policy=with_policy,
                without_pii_policy=measured - with_policy,
                action_block_only=1,
                action_anonymize_only=1,
                action_mixed=5,
                action_none_only=0,
                inert_count=0,
                entity_types_configured=configured,
                entity_types_available=available,
            )
            if census
            else None
        ),
        guardrails=[],
        content_capture=ContentCaptureState(measured=False),
        logged_content_redaction=LoggedContentRedactionState(measured=False),
        region="us-east-1",
        live=True,
        source="test-pii",
    )


def _service(
    monkeypatch,
    clients=None,
    *,
    fleet=None,
    audit_posture=None,
    macie=None,
    pii_posture=None,
    resilience=None,
    identity_center=None,
    models=None,
    invocations=None,
    control_audit=None,
) -> GovernComplianceService:
    """A service whose only reachable AWS clients are the ones in `clients`.

    Every other probe gets a client that refuses to be built, so each takes its own
    `except Exception` branch. That keeps the test offline AND asserts that the arm under
    test owes its verdict to nothing else in the scan.

    The three joined services are injected rather than patched, which is the same seam
    `fleet_service` already uses. A `None` here means the arm builds the real service,
    whose AWS calls then hit the refusing `fake_client` and degrade - which is itself a
    behaviour some tests below assert.
    """
    clients = clients or {}

    def fake_client(service, **kwargs):
        if service in clients:
            return clients[service]
        raise RuntimeError(f"{service} is not available in this test")

    monkeypatch.setattr(svc_module.boto3, "client", fake_client)
    service = GovernComplianceService(
        table_name="test-compliance",
        region="us-east-1",
        govern_region="us-east-1",
        fleet_service=fleet,
        audit_posture_service=audit_posture,
        macie_service=macie,
        pii_posture_service=pii_posture,
        resilience_service=resilience,
        identity_center_service=identity_center,
        models_service=models,
        invocations_service=invocations,
        control_audit_service=control_audit,
    )
    # Route every write to the in-memory store; see _check_table.
    service.table = None
    return service


def _run(service, control_id=None):
    """Run the scan; return the hkma-art results keyed by control_id."""
    results = asyncio.run(service.run_auto_detection())
    rows = {
        r.control_id: r
        for r in results
        if r.framework_id == "hkma-art" and (control_id is None or r.control_id == control_id)
    }
    return rows


def _stored(service, control_id) -> ControlAttestation:
    row = service.get_attestation("hkma-art", control_id)
    assert row is not None, f"nothing was persisted for hkma-art/{control_id}"
    return row


def _guardrail_client(guardrails=None, raises=None):
    """A real bedrock client whose ListGuardrails is stubbed."""
    client = _client("bedrock")
    stub = Stubber(client)
    if raises is not None:
        stub.add_client_error("list_guardrails", **raises)
    else:
        stub.add_response(
            "list_guardrails",
            {
                "guardrails": [
                    {
                        "id": f"gr-{i}",
                        "arn": f"arn:aws:bedrock:us-east-1:{_FAKE_ACCOUNT}:guardrail/gr-{i}",
                        "status": "READY",
                        "name": f"g{i}",
                        "version": "DRAFT",
                        "createdAt": "2026-01-01T00:00:00Z",
                        "updatedAt": "2026-01-01T00:00:00Z",
                    }
                    for i in range(guardrails if guardrails is not None else 7)
                ]
            },
        )
    stub.activate()
    return client


def _alarm_client(alarms, raises=None):
    client = _client("cloudwatch")
    stub = Stubber(client)
    if raises is not None:
        stub.add_client_error("describe_alarms", **raises)
    else:
        stub.add_response("describe_alarms", {"MetricAlarms": alarms})
    stub.activate()
    return client


def _alarm(namespace="AWS/EC2", metric="CPUUtilization", name="alarm"):
    return {"AlarmName": name, "Namespace": namespace, "MetricName": metric}


# ═══════════════════ 1. R.5.3 / T.7 - guardrail coverage, capped ═══════════════════


def test_incomplete_guardrail_coverage_fails_both_cyber_controls(monkeypatch):
    """The live shape: 7 guardrails exist, 0 of 7 readable agents has one attached."""
    service = _service(
        monkeypatch,
        {"bedrock": _guardrail_client()},
        fleet=FakeFleet(_fleet_response(total=38, unmeasured=31, unprotected=7)),
    )

    detected = _run(service)

    for control_id in _HKMA_GUARDRAIL_CONTROLS:
        result = detected[control_id]
        assert result.detected_status is ControlStatus.FAIL, control_id
        assert result.source == "bedrock-guardrails"
        # The shared ladder's own phrasing, not a second description of one measurement.
        assert "NO guardrail is attached to any of the 7 fleet agents" in result.details
        assert _stored(service, control_id).status is ControlStatus.FAIL


def test_full_guardrail_coverage_still_cannot_pass_a_layered_control(monkeypatch):
    """THE never-pass case for these two, and the reason the cap exists.

    Every fleet agent measured and every one protected - the shared ladder's only PASS -
    and these two controls still do not pass. HKMA ART says institutions "should not rely
    solely on model instructions or filters"; a guardrail IS a filter. T.7 additionally
    needs defined conditions for withholding or referring an output before it triggers an
    action, which is a documented decision rule no AWS read returns.
    """
    service = _service(
        monkeypatch,
        {"bedrock": _guardrail_client()},
        fleet=FakeFleet(_fleet_response(total=5, unmeasured=0, unprotected=0)),
    )

    detected = _run(service)

    for control_id in _HKMA_GUARDRAIL_CONTROLS:
        result = detected[control_id]
        assert result.detected_status is not ControlStatus.PASS, control_id
        assert result.detected_status is ControlStatus.IN_PROGRESS
        # Capped below the ladder's 0.9: that number is confidence in the COVERAGE claim,
        # this one is confidence in the CONTROL claim, and the second is the smaller.
        assert result.confidence == pytest.approx(0.7)
        assert "all 5 fleet agents with readable configuration have one attached" in result.details
        assert "should not rely solely on model instructions or filters" in result.details
        assert "can therefore never be passed from here" in result.details
        assert _stored(service, control_id).status is ControlStatus.IN_PROGRESS


def test_a_failed_guardrail_read_writes_neither_hkma_control(monkeypatch):
    """An empty item list after a throttle is an artifact, not an unprotected fleet."""
    service = _service(
        monkeypatch,
        {
            "bedrock": _guardrail_client(
                raises={"service_error_code": "ThrottlingException", "http_status_code": 400}
            )
        },
        fleet=FakeFleet(_fleet_response()),
    )

    detected = _run(service)

    for control_id in _HKMA_GUARDRAIL_CONTROLS:
        assert control_id not in detected
        assert service.get_attestation("hkma-art", control_id) is None


# ═══════════════════ 2. R.4.2 - on-going monitoring ═══════════════════


def test_alarms_on_unrelated_namespaces_fail_the_monitoring_control(monkeypatch):
    """THE live regression: 76 alarms, NONE on an AI namespace, and /evaluate passed it."""
    service = _service(
        monkeypatch,
        {"cloudwatch": _alarm_client([_alarm(name=f"a{i}") for i in range(76)])},
        fleet=FakeFleet(_fleet_response(total=38)),
    )

    result = _run(service)[_HKMA_MONITORING_CONTROL]

    assert result.detected_status is ControlStatus.FAIL
    # `ai-monitoring`, not `cloudwatch`. The source MOVED on 2026-10-28 so the generic
    # existence evaluator - which ignores control_id and passes on `total_alarms > 0` -
    # is no longer reachable for this control from the checklist path.
    assert result.source == "ai-monitoring"
    assert result.confidence == pytest.approx(0.8)
    assert (
        "NONE of 76 CloudWatch alarm(s) watches an A.I./agent namespace" in result.details
    )
    # The count is expressed as coverage over a measured estate, not as a bare zero.
    assert "The governed fleet holds 38 agent(s)" in result.details
    assert "INTERMEDIATE-STEP OVERSIGHT IS NOT EVIDENCED" in result.details
    assert _stored(service, _HKMA_MONITORING_CONTROL).status is ControlStatus.FAIL


def test_an_ai_alarm_without_an_agentcore_alarm_does_not_pass(monkeypatch):
    """Half of a conjunctive control. The agentic limb has no evidence at all."""
    service = _service(
        monkeypatch,
        {"cloudwatch": _alarm_client([_alarm(namespace="AWS/Bedrock", metric="Invocations")])},
        fleet=FakeFleet(_fleet_response(total=38)),
    )

    result = _run(service)[_HKMA_MONITORING_CONTROL]

    assert result.detected_status is ControlStatus.IN_PROGRESS
    assert result.confidence == pytest.approx(0.5)
    assert "NO alarm watches an AgentCore runtime namespace" in result.details
    assert "A.I. that TAKES ACTIONS" in result.details


def test_even_an_agentcore_alarm_cannot_pass_the_monitoring_control(monkeypatch):
    """An alarm fires on an aggregated series; an intermediate step is a span.

    This is the strongest input this arm can receive, and it still does not pass.
    """
    service = _service(
        monkeypatch,
        {
            "cloudwatch": _alarm_client(
                [_alarm(namespace="AWS/Bedrock-AgentCore", metric="Invocations")]
            )
        },
        fleet=FakeFleet(_fleet_response(total=38)),
    )

    result = _run(service)[_HKMA_MONITORING_CONTROL]

    assert result.detected_status is not ControlStatus.PASS
    assert result.detected_status is ControlStatus.IN_PROGRESS
    assert "1 of them watch an AgentCore runtime namespace" in result.details
    assert "an intermediate step is a span" in result.details


def test_a_failed_alarm_read_writes_nothing_for_the_monitoring_control(monkeypatch):
    service = _service(
        monkeypatch,
        {
            "cloudwatch": _alarm_client(
                [], raises={"service_error_code": "AccessDenied", "http_status_code": 403}
            )
        },
        fleet=FakeFleet(_fleet_response()),
    )

    detected = _run(service)

    assert _HKMA_MONITORING_CONTROL not in detected
    assert service.get_attestation("hkma-art", _HKMA_MONITORING_CONTROL) is None


def test_an_unmeasured_fleet_size_is_excluded_from_the_monitoring_evidence(monkeypatch):
    """EXCLUDED, not zeroed. "0 AI alarms over 0 agents" would be a fabricated denominator.

    The alarm measurement still decides the verdict - it is complete on its own - so the
    row is written, with the missing input named.
    """
    service = _service(
        monkeypatch,
        {"cloudwatch": _alarm_client([_alarm(name=f"a{i}") for i in range(76)])},
        fleet=FakeFleet(raises=RuntimeError("fleet aggregation exploded")),
    )

    result = _run(service)[_HKMA_MONITORING_CONTROL]

    assert result.detected_status is ControlStatus.FAIL
    assert "Fleet size was NOT measured" in result.details
    assert "The governed fleet holds" not in result.details
    assert "over a known estate" in result.details


# ═══════════════════ 3. A.3 - inventory, and the restriction limb ═══════════════════


def test_agents_outside_the_inventory_fail_the_inventory_control(monkeypatch):
    """A FIXTURE shape: 30 of 38 tagged to a use case, 8 running outside the inventory.

    The numbers come from this test's own `_fleet_response(...)` call below, and the
    assertions check that the service RENDERS the fixture's numbers. Nothing here is a
    claim about the estate, which is why the fixture is left alone when the estate moves.

    This docstring said "The live shape" until 2026-11-29, which read as current state and
    was wrong by then: re-measured that day in us-east-1 by paginating
    `bedrock-agentcore-control:ListAgentRuntimes` and reading tags on every runtime, the
    estate was 55 runtimes with 0 carrying `ava:use-case-id` and 0 tag reads denied - a
    measured zero. The 30/38/8 reading was real when taken (2026-11-24). Do not "fix" the
    fixture to 0 of 55: the branch under test is the PARTIAL one, and a zero-bound fixture
    exercises a different path (see the all-bound and empty-estate cases nearby).
    """
    service = _service(
        monkeypatch,
        fleet=FakeFleet(_fleet_response(total=38, in_inventory=30, not_in_inventory=8)),
    )

    result = _run(service)[_HKMA_INVENTORY_CONTROL]

    assert result.detected_status is ControlStatus.FAIL
    assert result.source == "agent-inventory"
    assert result.confidence == pytest.approx(0.8)
    assert (
        "30 of 38 governed agents whose use-case tag was READ are bound to a "
        "registered A.I. use case"
    ) in result.details
    assert "8 carry NO use-case tag at all" in result.details
    assert "shadow-A.I. condition" in result.details
    assert "THE RESTRICTION LIMB IS NOT EVIDENCED" in result.details
    assert _stored(service, _HKMA_INVENTORY_CONTROL).status is ControlStatus.FAIL


def test_a_complete_inventory_still_cannot_pass_without_the_restriction_limb(monkeypatch):
    """A.3 has TWO limbs. AVA measures the inventory and restricts nothing.

    A discovered gap and a prevented one are different claims, so even a fleet entirely
    inside the inventory leaves the control unsatisfied.
    """
    service = _service(
        monkeypatch,
        fleet=FakeFleet(_fleet_response(total=38, in_inventory=38, not_in_inventory=0)),
    )

    result = _run(service)[_HKMA_INVENTORY_CONTROL]

    assert result.detected_status is not ControlStatus.PASS
    assert result.detected_status is ControlStatus.IN_PROGRESS
    assert "All 38 governed agents are bound to a registered A.I. use case" in result.details
    assert "THE RESTRICTION LIMB IS NOT EVIDENCED" in result.details
    assert "never be passed from here" in result.details


def test_a_dangling_use_case_reference_is_counted_as_neither(monkeypatch):
    """THREE states, never two. A tag that resolves to nothing is its own finding.

    Folding it into `in_inventory` would credit a binding that does not exist; folding it
    into `not_in_inventory` would report an untagged agent that is in fact tagged.
    """
    service = _service(
        monkeypatch,
        fleet=FakeFleet(
            _fleet_response(total=38, in_inventory=36, not_in_inventory=0, dangling=2)
        ),
    )

    result = _run(service)[_HKMA_INVENTORY_CONTROL]

    assert result.detected_status is ControlStatus.FAIL
    assert "2 agent(s) carry a use-case tag that resolves to no registered use case" in (
        result.details
    )
    assert "neither inventoried nor untagged" in result.details


def test_an_empty_fleet_does_not_establish_an_inventory(monkeypatch):
    service = _service(
        monkeypatch,
        fleet=FakeFleet(_fleet_response(total=0, in_inventory=0, not_in_inventory=0)),
    )

    result = _run(service)[_HKMA_INVENTORY_CONTROL]

    assert result.detected_status is ControlStatus.IN_PROGRESS
    assert "zero agents" in result.details
    assert "not evidence that it covers a populated one" in result.details


@pytest.mark.parametrize(
    "fleet",
    [
        pytest.param(FakeFleet(raises=RuntimeError("boom")), id="raises"),
        pytest.param(FakeFleet(_fleet_response(live=False)), id="not-live"),
    ],
)
def test_a_fleet_that_did_not_answer_writes_no_inventory_verdict(monkeypatch, fleet):
    """A degraded fleet response is a FAILED READ, not an empty inventory.

    `live=False` is the subtle half: the counters are present and would arithmetic
    perfectly into "0 agents outside the inventory", which is the one answer that could
    support a passing claim.
    """
    service = _service(monkeypatch, fleet=fleet)

    detected = _run(service)

    assert _HKMA_INVENTORY_CONTROL not in detected
    assert service.get_attestation("hkma-art", _HKMA_INVENTORY_CONTROL) is None


# ═══════════════════ 4. R.4.4 - auditable records ═══════════════════


def test_records_that_are_not_tamper_evident_do_not_pass(monkeypatch):
    """The live shape: invocation logging IS on, and nothing stops a record being rewritten.

    This is what the CloudTrail existence probe used to call a PASS at confidence 0.95.
    """
    service = _service(
        monkeypatch, audit_posture=FakeAuditPosture(_audit_posture_response())
    )

    result = _run(service)[_HKMA_RECORDS_CONTROL]

    assert result.detected_status is ControlStatus.IN_PROGRESS
    assert result.source == "audit-posture"
    assert result.confidence == pytest.approx(0.75)
    assert "model invocation logging IS enabled" in result.details
    assert "They are NOT tamper-evident" in result.details
    assert "S3 Object Lock" in result.details
    assert "S3 versioning on the invocation-log bucket" in result.details
    # The roll-up comes from the audit posture's own summary, so the two surfaces cannot
    # report different numbers for one account.
    assert "8 met, 3 partial, 10 not met" in result.details
    assert "THE LIFECYCLE HALF IS NOT EVIDENCED" in result.details
    assert _stored(service, _HKMA_RECORDS_CONTROL).status is ControlStatus.IN_PROGRESS


def test_no_invocation_logging_at_all_is_a_fail(monkeypatch):
    service = _service(
        monkeypatch,
        audit_posture=FakeAuditPosture(
            _audit_posture_response(statuses={**_LIVE_NR_STATUSES, "NR-01": "not_met"})
        ),
    )

    result = _run(service)[_HKMA_RECORDS_CONTROL]

    assert result.detected_status is ControlStatus.FAIL
    assert "outcome tracing is impossible by construction" in result.details


def test_fully_immutable_records_still_cannot_pass_without_lifecycle_documentation(
    monkeypatch,
):
    """The strongest input this arm can receive: logging on, all three immutability
    controls met - and the control still does not pass, because its lifecycle half is
    documentation that no AWS read returns. The frontend checklist says the same thing in
    its own note on this control.
    """
    service = _service(
        monkeypatch,
        audit_posture=FakeAuditPosture(
            _audit_posture_response(
                statuses={
                    "NR-01": "met",
                    "NR-04": "met",
                    "NR-05": "met",
                    "NR-06": "met",
                },
                met=21,
                partial=0,
                not_met=0,
            )
        ),
    )

    result = _run(service)[_HKMA_RECORDS_CONTROL]

    assert result.detected_status is not ControlStatus.PASS
    assert result.detected_status is ControlStatus.IN_PROGRESS
    assert "3 of 3 immutability controls" in result.details
    assert "THE LIFECYCLE HALF IS NOT EVIDENCED" in result.details


def test_unreadable_invocation_logging_is_unestablished_not_absent(monkeypatch):
    """`cannot_determine` and `not_met` are different facts, and only the second is a gap."""
    service = _service(
        monkeypatch,
        audit_posture=FakeAuditPosture(
            _audit_posture_response(
                statuses={**_LIVE_NR_STATUSES, "NR-01": "cannot_determine"},
                cannot_determine=1,
            )
        ),
    )

    result = _run(service)[_HKMA_RECORDS_CONTROL]

    assert result.detected_status is ControlStatus.IN_PROGRESS
    assert result.confidence == pytest.approx(0.3)
    assert "could NOT be determined" in result.details
    assert "unestablished - not absent" in result.details


@pytest.mark.parametrize(
    "posture",
    [
        pytest.param(FakeAuditPosture(raises=RuntimeError("boom")), id="raises"),
        pytest.param(
            FakeAuditPosture(_audit_posture_response(live=False)), id="not-live"
        ),
    ],
)
def test_an_audit_posture_that_did_not_answer_writes_nothing(monkeypatch, posture):
    service = _service(monkeypatch, audit_posture=posture)

    detected = _run(service)

    assert _HKMA_RECORDS_CONTROL not in detected
    assert service.get_attestation("hkma-art", _HKMA_RECORDS_CONTROL) is None


# ═══════════════════ 5. R.5.1 - data governance ═══════════════════


def test_macie_findings_fail_the_data_governance_control(monkeypatch):
    """A MEASURED POSITIVE IS THE CONTROL FAILURE here, which is unusual in this file.

    R.5.1 requires minimisation of personal-data exposure through masking or pseudonymous
    identifiers. Macie locating unmasked personal data in S3 is direct evidence against
    that, so this arm reaches a FAIL on evidence rather than an in-progress on its absence.
    Replaces a Glue probe that passed on one database literally named `aws:cloudtrail`.
    """
    service = _service(
        monkeypatch,
        macie=FakeMacie(_macie_response()),
        pii_posture=FakePiiPosture(_pii_response()),
    )

    result = _run(service)[_HKMA_DATA_CONTROL]

    assert result.detected_status is ControlStatus.FAIL
    assert result.source == "macie"
    assert result.confidence == pytest.approx(0.8)
    assert "Macie is ENABLED and has 26 sensitive-data finding(s) across 2 bucket(s)" in (
        result.details
    )
    assert "USA_SOCIAL_SECURITY_NUMBER" in result.details
    assert "minimisation of personal-data exposure" in result.details
    assert _stored(service, _HKMA_DATA_CONTROL).status is ControlStatus.FAIL


def test_a_finding_in_the_platforms_own_invocation_log_is_called_out_without_naming_it(
    monkeypatch,
):
    """The exposure is in data A.I. use GENERATED, which is a stronger statement.

    The bucket NAME must never reach the evidence string - it is persisted and
    API-returned - so only the conclusion is published, and the convention match is
    hedged.
    """
    service = _service(monkeypatch, macie=FakeMacie(_macie_response()))

    result = _run(service)[_HKMA_DATA_CONTROL]

    assert "OWN Bedrock invocation-log sink" in result.details
    assert "the match is on the naming convention" in result.details
    assert "bedrock-invocation-logs" not in result.details


def test_a_finding_in_an_unrelated_bucket_makes_no_claim_about_the_own_sink(monkeypatch):
    service = _service(
        monkeypatch,
        macie=FakeMacie(_macie_response(sample_buckets=("some-data-lake-bucket",))),
    )

    result = _run(service)[_HKMA_DATA_CONTROL]

    assert result.detected_status is ControlStatus.FAIL
    assert "OWN Bedrock invocation-log sink" not in result.details


def test_macie_enabled_with_no_findings_still_cannot_pass(monkeypatch):
    """The absence of a finding is not evidence of data governance.

    R.5.1's other requirements - approved data types and purposes, assigned
    data-management responsibility, and the contractual bar on a provider re-using
    customer data for training - are contractual facts no AWS read returns.
    """
    service = _service(
        monkeypatch, macie=FakeMacie(_macie_response(classification_findings=0, buckets=0))
    )

    result = _run(service)[_HKMA_DATA_CONTROL]

    assert result.detected_status is not ControlStatus.PASS
    assert result.detected_status is ControlStatus.IN_PROGRESS
    assert "located no unmasked personal data in what it scanned" in result.details
    assert "the absence of a finding, not evidence of data governance" in result.details
    assert "never be passed from here" in result.details


def test_macie_not_enabled_means_unknown_rather_than_clean(monkeypatch):
    service = _service(
        monkeypatch,
        macie=FakeMacie(_macie_response(status="PAUSED", classification_findings=0)),
    )

    result = _run(service)[_HKMA_DATA_CONTROL]

    assert result.detected_status is ControlStatus.IN_PROGRESS
    assert "no sensitive-data discovery is running" in result.details
    assert "UNKNOWN rather than clean" in result.details


def test_the_guardrail_pii_census_enriches_the_evidence(monkeypatch):
    """Configured-but-not-reaching is the actionable statement, and it needs both halves."""
    service = _service(
        monkeypatch,
        macie=FakeMacie(_macie_response()),
        pii_posture=FakePiiPosture(_pii_response()),
    )

    result = _run(service)[_HKMA_DATA_CONTROL]

    assert "7 of 7 readable guardrails configure a PII policy" in result.details
    assert "31 of 31 entity types" in result.details
    assert "the configured masking is not reaching this data" in result.details


@pytest.mark.parametrize(
    "pii",
    [
        pytest.param(FakePiiPosture(raises=RuntimeError("boom")), id="raises"),
        pytest.param(FakePiiPosture(_pii_response(census=False)), id="no-census"),
    ],
)
def test_an_unreadable_guardrail_pii_census_is_omitted_not_zeroed(monkeypatch, pii):
    """An unmeasured input is EXCLUDED from the evidence, never defaulted.

    "0 of 0 guardrails configure a PII policy" would read as a measured absence of
    masking. The verdict is unchanged, because Macie is what decides this control and the
    census only enriches it.
    """
    service = _service(monkeypatch, macie=FakeMacie(_macie_response()), pii_posture=pii)

    result = _run(service)[_HKMA_DATA_CONTROL]

    assert result.detected_status is ControlStatus.FAIL
    assert result.confidence == pytest.approx(0.8)
    assert "readable guardrails configure a PII policy" not in result.details
    assert "0 of 0" not in result.details


@pytest.mark.parametrize(
    "macie",
    [
        pytest.param(FakeMacie(raises=RuntimeError("boom")), id="raises"),
        pytest.param(FakeMacie(_macie_response(live=False)), id="not-live"),
    ],
)
def test_a_macie_read_that_did_not_answer_writes_nothing(monkeypatch, macie):
    """Includes the `macie2-partial` case: a count from a partial read is not a fact."""
    service = _service(monkeypatch, macie=macie)

    detected = _run(service)

    assert _HKMA_DATA_CONTROL not in detected
    assert service.get_attestation("hkma-art", _HKMA_DATA_CONTROL) is None


# ═══════════════════ 6. Cross-cutting invariants ═══════════════════


def _everything_wired(monkeypatch, **overrides):
    """Every one of the ten HKMA arms reachable, with its live reference measurement.

    `_patch_armability` is applied here rather than passed as a service because the
    armability accessor is a MODULE FUNCTION shared with the two posture surfaces, not an
    injectable service - which is the point of it: one cache key, one measurement, no way
    for this control to disagree with the posture on the same screen.
    """
    kwargs = dict(
        fleet=FakeFleet(_fleet_response()),
        audit_posture=FakeAuditPosture(_audit_posture_response()),
        macie=FakeMacie(_macie_response()),
        pii_posture=FakePiiPosture(_pii_response()),
        resilience=FakeResilience(_resilience_response()),
        identity_center=FakeIdentityCenter(_accountability_response()),
        models=FakeModels(_continuity_response()),
        invocations=FakeInvocations(_invocations_response()),
        control_audit=FakeControlAudit(_control_action_feed()),
    )
    kwargs.update(overrides)
    _patch_armability(monkeypatch, _armability_result())
    clients = {
        "bedrock": _guardrail_client(),
        "cloudwatch": _alarm_client([_alarm(name=f"a{i}") for i in range(76)]),
    }
    return _service(monkeypatch, clients, **kwargs)


def test_every_hkma_control_id_written_exists_in_the_catalog(monkeypatch):
    """THE CONTROL ID CONTRACT, for this framework specifically.

    The UI merges on `framework_id + control_id`, so an invented id is not a display bug:
    the miss is indistinguishable from "not assessed", and the control keeps its SEEDED
    status while the page has already flipped to LIVE because other attestations arrived.
    `get_framework_summary` now excludes such a row from every count and reports it as
    `orphaned_attestation_count`, so a miss here would also under-report the posture.
    """
    detected = _run(_everything_wired(monkeypatch))

    assert set(detected) == set(_ALL_HKMA_AUTODETECTED), (
        "an HKMA arm stopped writing a control, or started writing a new one"
    )
    for control_id in detected:
        assert compliance_catalog.is_known_control("hkma-art", control_id), control_id


def test_the_whole_hkma_scan_writes_every_wired_control_and_no_pass(monkeypatch):
    """The live shape end to end: every wired arm assessed, zero passes.

    SIX BECAME TEN on 2026-10-28, and the count is pinned to `_ALL_HKMA_AUTODETECTED`
    rather than to a literal so the two cannot drift. Mutation-proven both ways: forcing
    any single ladder to return OUTCOME_PASS reddens the `passing == set()` assertion, and
    dropping an arm reddens the length assertion.
    """
    service = _everything_wired(monkeypatch)
    detected = _run(service)

    assert len(detected) == len(_ALL_HKMA_AUTODETECTED) == 10
    passing = {k for k, v in detected.items() if v.detected_status is ControlStatus.PASS}
    assert passing == set(), f"an HKMA control passed: {sorted(passing)}"
    # And the stored rows agree with the returned results.
    for control_id, result in detected.items():
        assert _stored(service, control_id).status is result.detected_status


@pytest.mark.parametrize(
    "overrides,clients",
    [
        pytest.param(
            {"fleet": FakeFleet(_fleet_response(total=5, unmeasured=0, unprotected=0))},
            None,
            id="full-guardrail-coverage-and-complete-inventory",
        ),
        pytest.param(
            {
                "audit_posture": FakeAuditPosture(
                    _audit_posture_response(
                        statuses={
                            "NR-01": "met",
                            "NR-04": "met",
                            "NR-05": "met",
                            "NR-06": "met",
                        },
                        met=21,
                        partial=0,
                        not_met=0,
                    )
                )
            },
            None,
            id="perfect-audit-posture",
        ),
        pytest.param(
            {"macie": FakeMacie(_macie_response(classification_findings=0, buckets=0))},
            None,
            id="macie-enabled-and-clean",
        ),
        pytest.param(
            {},
            {
                "bedrock": None,
                "cloudwatch": [
                    _alarm(namespace="AWS/Bedrock-AgentCore", metric="Invocations"),
                    _alarm(namespace="AWS/Bedrock", metric="InputTokenCount"),
                ],
            },
            id="agentcore-and-token-alarms-configured",
        ),
    ],
)
def test_no_input_combination_can_pass_an_hkma_control(monkeypatch, overrides, clients):
    """NO HKMA ARM MAY WRITE A PASS, swept rather than asserted once.

    Not a policy - a conclusion. Each of the six controls is conjunctive and at least one
    limb of each is a process, contractual or documentation fact that no AWS read returns:
    A.3's restriction limb, R.4.4's lifecycle documentation, R.5.1's contractual bar on
    provider re-use, R.4.2's intermediate-step oversight, R.5.3 and T.7's layers beyond a
    content filter. Each arm also carries a belt-and-braces guard that logs at error and
    downgrades if a future edit routes a PASS into it; this sweep is what would notice.
    """
    if clients is not None:
        wired = {
            "bedrock": _guardrail_client(),
            "cloudwatch": _alarm_client(clients["cloudwatch"]),
        }
        service = _service(
            monkeypatch,
            wired,
            fleet=FakeFleet(_fleet_response(total=5, unmeasured=0, unprotected=0)),
            audit_posture=FakeAuditPosture(_audit_posture_response()),
            macie=FakeMacie(_macie_response()),
            pii_posture=FakePiiPosture(_pii_response()),
        )
    else:
        service = _everything_wired(monkeypatch, **overrides)

    detected = _run(service)

    assert detected, "the sweep measured nothing, so it would pass without checking"
    passing = {k for k, v in detected.items() if v.detected_status is ControlStatus.PASS}
    assert passing == set(), f"an HKMA control passed: {sorted(passing)}"
    for control_id in detected:
        assert _stored(service, control_id).status is not ControlStatus.PASS


def test_no_hkma_evidence_string_carries_an_account_id_or_an_arn(monkeypatch):
    """`_emit` masks `details` as a last line of defence.

    These strings are returned verbatim by POST /govern/compliance/auto-detect AND stored
    on the attestation row, so an AWS error quoted into one persists the caller's own role
    ARN. Every joined service is made to fail with a denial that quotes it.
    """
    denial = (
        f"User: arn:aws:sts::{_FAKE_ACCOUNT}:assumed-role/AvaBackend/session is not "
        "authorized to perform this action"
    )
    error = ClientError(
        {"Error": {"Code": "AccessDeniedException", "Message": denial}}, "Any"
    )
    service = _everything_wired(
        monkeypatch,
        # The fleet failure is the one that reaches an evidence string: the monitoring arm
        # names it inline, while the other arms decline to write at all.
        fleet=FakeFleet(raises=error),
    )

    detected = _run(service)

    assert detected
    for control_id, result in detected.items():
        for text in (result.details or "", _stored(service, control_id).notes or ""):
            assert _FAKE_ACCOUNT not in text, control_id
            assert "arn:aws:" not in text, control_id


def test_a_manual_hkma_attestation_is_never_overwritten(monkeypatch):
    """`_apply_auto_detection` must not overwrite a human's judgement with a probe's."""
    service = _everything_wired(monkeypatch)
    service.upsert_attestation(
        framework_id="hkma-art",
        control_id=_HKMA_DATA_CONTROL,
        update=svc_module.ControlAttestationUpdate(
            status=ControlStatus.PASS,
            notes="Reviewed by the data protection officer; provider contract amended.",
        ),
        updated_by="a-human",
    )

    _run(service)

    row = _stored(service, _HKMA_DATA_CONTROL)
    assert row.status is ControlStatus.PASS
    assert row.auto_detected is False
    assert "data protection officer" in (row.notes or "")


# ═══════════════════ 7. The checklist side of the same fix ═══════════════════

_MOCK_DATA = (
    pathlib.Path(__file__).resolve().parents[2]
    / "frontend"
    / "src"
    / "components"
    / "govern"
    / "mockData.ts"
)

#: The HKMA controls that may declare an `autoDetectSource`, i.e. the ones whose
#: nominated AWS source this scanner actually measures something real from.
#:
#: The first, third and fourth were `bedrock-agents` / `cloudtrail` / `glue` until the
#: checklist was re-pointed to match this scanner. They now name the MEASUREMENT rather
#: than the AWS service, which is the point: `POST /govern/controls/evaluate` dispatches on
#: this exact string, so while they said `bedrock-agents` / `cloudtrail` / `glue` the
#: checklist tab ran the old existence probes and could render a green verdict beside the
#: non-passing attestation this scanner had already stored. Both paths now run one
#: derivation (core/hkma_art_verdicts.py) - see
#: tests/test_govern_controls_hkma_parity.py, which asserts the two reach the same status
#: and confidence from the same inputs.
_EXPECTED_HKMA_AUTODETECT_SOURCES = {
    "HKMA-A-2": "owner-accountability",
    "HKMA-A-3": "agent-inventory",
    "HKMA-R-4.1": "testing-assurance",
    # MOVED off `cloudwatch` on 2026-10-28, and the move is the fix rather than a rename.
    # While this control nominated `cloudwatch`, the checklist dispatched it to the generic
    # `_evaluate_cloudwatch`, which never reads `control_id` and returns PASS at 0.85
    # whenever `total_alarms > 0`. Measured live that day: a `pass` at 0.85 from
    # /govern/controls/evaluate beside this scanner's stored `fail`, on an account where
    # ZERO of 76 alarms watch an A.I. namespace. Re-pointing the source makes that
    # evaluator UNREACHABLE for this control rather than merely disagreed with.
    "HKMA-R-4.2": "ai-monitoring",
    "HKMA-R-4.3": "agent-killswitch",
    "HKMA-R-4.4": "audit-posture",
    "HKMA-R-5.1": "macie",
    "HKMA-R-5.2": "third-party-risk",
    "HKMA-R-5.3": "bedrock-guardrails",
    "HKMA-T-7": "bedrock-guardrails",
}


def _checklist_hkma_sources() -> dict:
    """Every `autoDetectSource` the frontend checklist declares on an HKMA control.

    Parsed out of the TS source rather than imported, because the frontend is the owner of
    that field and this is the only place Python can see it.
    """
    source = _MOCK_DATA.read_text(encoding="utf-8")
    hkma = source.split("id: 'hkma-art'", 1)
    assert len(hkma) == 2, "the hkma-art framework block moved; update this test"
    # Bounded at the end of the framework literal: COMPLIANCE_FRAMEWORKS is derived right
    # after it, so that marker is a stable terminator.
    block = hkma[1].split("Derived Compliance Summary", 1)[0]

    found = {}
    for match in re.finditer(r"\{\s*id: '(HKMA-[^']+)'(.*?)\n", block):
        control_id, rest = match.group(1), match.group(2)
        declared = re.search(r"autoDetectSource: '([^']+)'", rest)
        if declared:
            found[control_id] = declared.group(1)
    return found


def test_the_sagemaker_probe_is_gone_from_the_ethics_control():
    """HKMA-T-9 must declare NO autoDetectSource, and the other six are pinned as data.

    T.9 is bias monitoring, a customer-redress route, and disclosure of A.I. use to
    consumers. Its probe was `sagemaker`, an existence check that passed on "1 SageMaker
    model registered, 1 endpoint in service" - a non-sequitur for all three limbs. Nothing
    in AVA measures any of them, so NOT ASSESSED is the honest state and the probe was
    removed rather than re-pointed.

    This test is also the drift gate the backend scanner lacks: the two auto-detect paths
    are independent, so a source re-added here would start returning an ephemeral UI
    verdict with nothing on this side to contradict it.
    """
    found = _checklist_hkma_sources()

    assert "HKMA-T-9" not in found, (
        "HKMA-T-9 declares an autoDetectSource again. Nothing in AVA measures bias "
        "monitoring, customer redress or disclosure of A.I. use, so any source here is an "
        "existence proxy for a control that should read NOT ASSESSED."
    )
    assert found == _EXPECTED_HKMA_AUTODETECT_SOURCES, (
        "the HKMA autoDetectSource set changed; the backend scanner's arms are hand-written "
        "and will not follow it automatically"
    )
    # Re-stated as the property that matters, so a future reader cannot read the dict above
    # as a historical note: these three strings are the ones that used to diverge, and
    # `POST /govern/controls/evaluate` dispatches on them.
    assert found["HKMA-A-3"] == "agent-inventory"
    assert found["HKMA-R-4.4"] == "audit-posture"
    assert found["HKMA-R-5.1"] == "macie"


def test_the_checklist_nominates_exactly_the_source_this_scanner_writes(monkeypatch):
    """THE DIVERGENCE IS CLOSED. Both paths must name the same source per control.

    Each of the six controls this scanner writes also declares an `autoDetectSource` in
    the checklist, and the strings now MATCH. They did not: the scanner wrote
    `agent-inventory`, `audit-posture` and `macie` where the checklist still nominated
    `bedrock-agents`, `cloudtrail` and `glue`, so the checklist tab ran the three existence
    probes this side had deliberately abandoned and could draw a `pass` beside the stored
    `fail` on one screen, from one account.

    This is the gate on that staying closed, and it fails in BOTH directions - a scanner
    arm re-pointed without the checklist, or a checklist value changed without the scanner.
    It cannot see whether the two reach the same VERDICT, which is what
    tests/test_govern_controls_hkma_parity.py is for.
    """
    assert set(_EXPECTED_HKMA_AUTODETECT_SOURCES) == set(_ALL_HKMA_AUTODETECTED)

    # What this scanner actually emits, read off a full scan rather than restated as a
    # literal - a literal compared against a literal would assert nothing.
    written = {cid: r.source for cid, r in _run(_everything_wired(monkeypatch)).items()}
    assert written == _checklist_hkma_sources(), (
        "the checklist and this scanner nominate different sources for an HKMA control, "
        "so the checklist tab runs a different measurement from the one stored"
    )


# ═══════════ 8. The four arms added 2026-10-28: degrade behaviour ═══════════
#
# THE MOST IMPORTANT GATES IN THIS MODULE. Each new arm joins a surface that can fail in
# several distinguishable ways, and the rule is the one the whole module turns on: a
# FAILED READ WRITES NOTHING. Not a pass, and not a fail either - a confident adverse
# verdict manufactured from a permission error is the same defect as a fabricated pass,
# and on three of these four controls the adverse verdict is the one the arithmetic
# naturally produces from a degraded response's zeroed counters.
#
# Each case below is paired with a POSITIVE CONTROL in section 9: the same arm, with the
# read succeeding, writing a real verdict. Without that pair every assertion here would
# be satisfied by an arm that is simply unreachable - a typo'd source, a `return` left
# above the emit, a dispatch entry never added.


@pytest.mark.parametrize(
    "control_id,overrides,armability",
    [
        pytest.param(
            _HKMA_TESTING_CONTROL,
            {"resilience": FakeResilience(raises=RuntimeError("fis denied"))},
            None,
            id="R-4.1-resilience-raises",
        ),
        pytest.param(
            _HKMA_TESTING_CONTROL,
            {"resilience": FakeResilience(_resilience_response(live=False))},
            None,
            id="R-4.1-resilience-not-live",
        ),
        pytest.param(
            _HKMA_TESTING_CONTROL,
            {
                "resilience": FakeResilience(
                    _resilience_response(
                        fault_injection_status="denied",
                        well_architected_status="denied",
                        resilience_hub_status="denied",
                    )
                )
            },
            None,
            id="R-4.1-every-sub-limb-denied",
        ),
        pytest.param(
            _HKMA_KILLSWITCH_CONTROL, {}, "raises", id="R-4.3-armability-raises"
        ),
        pytest.param(
            _HKMA_KILLSWITCH_CONTROL, {}, "none", id="R-4.3-armability-unavailable"
        ),
        pytest.param(
            _HKMA_KILLSWITCH_CONTROL, {}, "not-live", id="R-4.3-probe-not-live"
        ),
        pytest.param(
            _HKMA_KILLSWITCH_CONTROL, {}, "zero-roles", id="R-4.3-no-role-simulated"
        ),
        pytest.param(
            _HKMA_ACCOUNTABILITY_CONTROL,
            {"identity_center": FakeIdentityCenter(raises=RuntimeError("sso denied"))},
            None,
            id="A-2-identity-center-raises",
        ),
        pytest.param(
            _HKMA_ACCOUNTABILITY_CONTROL,
            {
                "identity_center": FakeIdentityCenter(
                    _accountability_response(ownership_measured=False)
                )
            },
            None,
            id="A-2-fleet-ownership-unmeasured",
        ),
        pytest.param(
            _HKMA_ACCOUNTABILITY_CONTROL,
            {
                "identity_center": FakeIdentityCenter(
                    _accountability_response(directory_measured=False)
                )
            },
            None,
            id="A-2-directory-unmeasured",
        ),
        pytest.param(
            _HKMA_THIRD_PARTY_CONTROL,
            {
                "invocations": FakeInvocations(raises=RuntimeError("logs denied")),
                "models": FakeModels(raises=RuntimeError("bedrock denied")),
                "resilience": FakeResilience(raises=RuntimeError("artifact denied")),
            },
            None,
            id="R-5.2-all-three-surfaces-raise",
        ),
        pytest.param(
            _HKMA_THIRD_PARTY_CONTROL,
            {
                "invocations": FakeInvocations(_invocations_response(live=False)),
                "models": FakeModels(_continuity_response(live=False)),
                "resilience": FakeResilience(
                    _resilience_response(artifact_status="denied")
                ),
            },
            None,
            id="R-5.2-all-three-surfaces-degraded",
        ),
    ],
)
def test_a_failed_read_writes_nothing_and_never_a_pass(
    monkeypatch, control_id, overrides, armability
):
    """A read that did not answer leaves the row ABSENT. The headline honesty gate.

    Absent reads as `not-started` and sits OUTSIDE `assessed_count`, so the control is
    genuinely not assessed rather than counted as assessed by a row that measured nothing.

    ASSERTED TWO WAYS, because each catches a different way of getting it wrong: no result
    returned (the scan did not claim it) and no stored attestation (nothing was persisted).
    A `fail` here would be the mirror-image defect - 0 experiments, 0 resolvable owners and
    a 0% vendor share are all what a degraded response's zeroed counters arithmetic into -
    and it is excluded by the row being absent entirely, which is strictly stronger than
    asserting the status is not PASS.
    """
    kwargs = dict(
        fleet=FakeFleet(_fleet_response()),
        audit_posture=FakeAuditPosture(_audit_posture_response()),
        macie=FakeMacie(_macie_response()),
        pii_posture=FakePiiPosture(_pii_response()),
        resilience=FakeResilience(_resilience_response()),
        identity_center=FakeIdentityCenter(_accountability_response()),
        models=FakeModels(_continuity_response()),
        invocations=FakeInvocations(_invocations_response()),
        control_audit=FakeControlAudit(_control_action_feed()),
    )
    kwargs.update(overrides)

    if armability == "raises":
        _patch_armability(
            monkeypatch, raises=RuntimeError("SimulatePrincipalPolicy denied")
        )
    elif armability == "none":
        _patch_armability(monkeypatch, None)
    elif armability == "not-live":
        _patch_armability(monkeypatch, _armability_result(live=False))
    elif armability == "zero-roles":
        # The probe RAN and simulated nothing. Distinct from `armable is None` with partial
        # coverage, which IS a measurement and does write - see the coverage-unproven arm.
        _patch_armability(
            monkeypatch, _armability_result(roles_probed=0, states=[], armable=None)
        )
    else:
        _patch_armability(monkeypatch, _armability_result())

    clients = {
        "bedrock": _guardrail_client(),
        "cloudwatch": _alarm_client([_alarm(name=f"a{i}") for i in range(76)]),
    }
    service = _service(monkeypatch, clients, **kwargs)

    detected = _run(service)

    assert control_id not in detected, (
        f"{control_id} wrote a verdict from a read that did not answer"
    )
    assert service.get_attestation("hkma-art", control_id) is None, (
        f"{control_id} persisted an attestation from a read that did not answer"
    )


# ═══════════ 9. The positive controls for section 8 ═══════════


def test_each_new_arm_writes_and_persists_a_real_verdict_when_its_read_answers(
    monkeypatch,
):
    """THE POSITIVE CONTROL. Section 8 is meaningless without it.

    Asserts the other side of every "nothing was written": with each surface answering its
    live reference measurement, all four arms write, each with the status its own ladder's
    MEASURED arm produces.

    AND THAT IT REACHED THE STORE, which is a separate claim. `_emit` appends to `results`
    BEFORE calling `_apply_auto_detection`, so a verdict can be returned in the HTTP
    response and persisted nowhere - which is exactly what happens on a row a demo seed has
    locked. A probe in that state looks like it landed and changes nothing on screen.

    The expected statuses document the reference estate: R.4.1 fails on three measured
    zeros, R.4.3 is in-progress on armable-and-exercised, A.2 fails on 0 of 30 declared
    owners resolving, and R.5.2 fails on a critical-tier vendor concentration.
    """
    service = _everything_wired(monkeypatch)
    detected = _run(service)

    expected = {
        _HKMA_TESTING_CONTROL: ControlStatus.FAIL,
        _HKMA_KILLSWITCH_CONTROL: ControlStatus.IN_PROGRESS,
        _HKMA_ACCOUNTABILITY_CONTROL: ControlStatus.FAIL,
        _HKMA_THIRD_PARTY_CONTROL: ControlStatus.FAIL,
    }
    for control_id, status in expected.items():
        assert control_id in detected, f"{control_id} did not write at all"
        assert detected[control_id].detected_status is status, control_id

        stored = _stored(service, control_id)
        assert stored is not None, f"{control_id} returned a verdict and stored nothing"
        assert stored.status is status, control_id
        # Provenance travels with the write, so the row renders as MEASURED rather than as
        # a human judgement. This is also the half that silently broke once before.
        assert stored.auto_detected is True, control_id
        assert stored.auto_detection_source == detected[control_id].source, control_id


# ═══════════ 10. Could-not-measure is DISTINGUISHABLE from measured-zero ═══════════


def test_an_unreadable_sub_limb_and_a_measured_zero_are_different_verdicts(monkeypatch):
    """R.4.1: a denied Well-Architected read and a measured 0 workloads are OPPOSITE facts.

    The first is our IAM gap, the second is the institution's testing gap, and the values
    they produce are indistinguishable by truthiness - both arrive falsy on the same field.
    This is the branch boundary the derivation's `status != "measured"` check exists to
    cross, so a fixture supplying only measured limbs would never test it.
    """
    all_measured = _run(
        _everything_wired(monkeypatch, resilience=FakeResilience(_resilience_response()))
    )[_HKMA_TESTING_CONTROL]
    one_denied = _run(
        _everything_wired(
            monkeypatch,
            resilience=FakeResilience(
                _resilience_response(well_architected_status="denied")
            ),
        )
    )[_HKMA_TESTING_CONTROL]

    # Everything measured: a real FAIL on three measured zeros.
    assert all_measured.detected_status is ControlStatus.FAIL
    assert all_measured.confidence == pytest.approx(0.6)
    assert "ALL THREE are measured zeros" in all_measured.details

    # Partially readable: must NOT be that fail. Different status, different confidence,
    # and the unread limb named WITH its reason.
    assert one_denied.detected_status is ControlStatus.IN_PROGRESS
    assert one_denied.confidence == pytest.approx(0.35)
    assert "well_architected (denied)" in one_denied.details
    assert "are FLOORS" in one_denied.details
    assert "ALL THREE are measured zeros" not in one_denied.details


def test_an_unreadable_action_log_and_an_empty_one_are_different_sentences(monkeypatch):
    """R.4.3: "the log did not answer" must never render as "never armed".

    The single most consequential wrong answer available on this control - no record of a
    containment reads as nothing having gone wrong. Both land on the same non-passing
    STATUS by design, because the status reflects the capability, so the distinction lives
    entirely in the evidence and that is where this asserts it.
    """
    dropped = _run(
        _everything_wired(
            monkeypatch, control_audit=FakeControlAudit(raises=RuntimeError("ddb down"))
        )
    )[_HKMA_KILLSWITCH_CONTROL]
    measured_zero = _run(
        _everything_wired(
            monkeypatch,
            control_audit=FakeControlAudit(
                _control_action_feed(
                    total=0, applied=0, failed=0, refused=0, unverified_actor=0
                )
            ),
        )
    )[_HKMA_KILLSWITCH_CONTROL]
    populated = _run(_everything_wired(monkeypatch))[_HKMA_KILLSWITCH_CONTROL]

    assert "EXERCISE NOT MEASURED" in dropped.details
    assert "An unreadable log is not an unused switch" in dropped.details
    assert "never been exercised" not in dropped.details

    assert "Measured zero" in measured_zero.details
    assert "never been exercised on this deployment" in measured_zero.details
    assert "EXERCISE NOT MEASURED" not in measured_zero.details

    assert "82 containment action(s)" in populated.details
    assert "EXERCISE NOT MEASURED" not in populated.details
    assert "Measured zero" not in populated.details


def test_partial_armability_coverage_writes_a_verdict_and_is_not_armable_true(
    monkeypatch,
):
    """R.4.3: 28 proven armable + 1 undetermined is a MEASUREMENT, and it is not coverage.

    Three states have to stay apart here and two of them look alike:
      * nothing simulated      -> writes NOTHING (section 8)
      * some simulated, one unknown -> WRITES, armability UNKNOWN, partial coverage named
      * every role proven      -> writes, capability evidenced

    `iam:SimulatePrincipalPolicy` throttles at fleet concurrency, so the middle state is
    recurring on this estate rather than an edge case. Folding it into the first would
    throw away a real measurement; folding it into the third would be the extrapolation
    the probe exists to refuse.
    """
    _patch_armability(
        monkeypatch,
        _armability_result(
            armable=None,
            roles_probed=29,
            states=[("proven_armable", "dedicated")] * 28
            + [("undetermined", "dedicated")],
        ),
    )
    service = _service(
        monkeypatch,
        {
            "bedrock": _guardrail_client(),
            "cloudwatch": _alarm_client([_alarm(name=f"a{i}") for i in range(76)]),
        },
        fleet=FakeFleet(_fleet_response()),
        audit_posture=FakeAuditPosture(_audit_posture_response()),
        macie=FakeMacie(_macie_response()),
        pii_posture=FakePiiPosture(_pii_response()),
        resilience=FakeResilience(_resilience_response()),
        identity_center=FakeIdentityCenter(_accountability_response()),
        models=FakeModels(_continuity_response()),
        invocations=FakeInvocations(_invocations_response()),
        control_audit=FakeControlAudit(_control_action_feed()),
    )

    result = _run(service)[_HKMA_KILLSWITCH_CONTROL]

    assert result.detected_status is ControlStatus.IN_PROGRESS
    assert result.confidence == pytest.approx(0.3)
    assert "FLEET armability is UNKNOWN rather than true" in result.details
    assert "Partial coverage is not coverage" in result.details
    assert "28 dedicated role(s) proven armable" in result.details
    assert "1 proven NOT armable" not in result.details


def test_a_role_proven_not_armable_fails_the_control(monkeypatch):
    """R.4.3: an agent this deployment could NOT contain is the finding, not an average.

    The positive control for the FAIL direction. Without it the arm could be one that
    only ever reports in-progress, and "no pass" would be satisfied vacuously.
    """
    _patch_armability(
        monkeypatch,
        _armability_result(
            armable=False,
            roles_probed=30,
            states=[("proven_armable", "dedicated")] * 29
            + [("proven_not_armable", "dedicated")],
        ),
    )
    service = _service(
        monkeypatch,
        {
            "bedrock": _guardrail_client(),
            "cloudwatch": _alarm_client([_alarm(name=f"a{i}") for i in range(76)]),
        },
        fleet=FakeFleet(_fleet_response()),
        audit_posture=FakeAuditPosture(_audit_posture_response()),
        macie=FakeMacie(_macie_response()),
        pii_posture=FakePiiPosture(_pii_response()),
        resilience=FakeResilience(_resilience_response()),
        identity_center=FakeIdentityCenter(_accountability_response()),
        models=FakeModels(_continuity_response()),
        invocations=FakeInvocations(_invocations_response()),
        control_audit=FakeControlAudit(_control_action_feed()),
    )

    result = _run(service)[_HKMA_KILLSWITCH_CONTROL]

    assert result.detected_status is ControlStatus.FAIL
    assert result.confidence == pytest.approx(0.8)
    assert "PROVEN NOT armable" in result.details
    assert "could not contain during an incident" in result.details


def test_the_third_party_arm_names_exit_as_not_assessed_and_never_as_zero(monkeypatch):
    """R.5.2: exit risk is structurally unmeasurable, so it must read NOT ASSESSED.

    A zero would read as an absence of exit risk, which is the opposite of the finding.
    All four of the regulator's words are named every time, including the unmeasured one,
    because "3 of 4 limbs measured" is a number a reader cannot audit.
    """
    result = _run(_everything_wired(monkeypatch))[_HKMA_THIRD_PARTY_CONTROL]

    for word in ("CONCENTRATION", "CONTINUITY", "SUBSTITUTABILITY", "EXIT"):
        assert word in result.details, word
    assert "EXIT: NOT ASSESSED" in result.details
    assert "EXIT RISK IS NOT ASSESSED, AND CANNOT BE FROM AWS" in result.details
    # The share NEVER appears without its denominator, and the denominator is ATTRIBUTED
    # invocations rather than all invocations.
    assert "94.0% of the 2334 invocation(s) whose model id resolved" in result.details
    # The floors are disclosed: 32 profiles whose fan-out could not be read are excluded
    # from BOTH region counts.
    assert "EXCLUDED from both counts so both are floors" in result.details

    # One surface down drops ONE word and names it, rather than reporting it as benign.
    partial = _run(
        _everything_wired(
            monkeypatch,
            invocations=FakeInvocations(_invocations_response(rollup_measured=False)),
        )
    )[_HKMA_THIRD_PARTY_CONTROL]
    assert "CONCENTRATION: NOT ASSESSED" in partial.details
    assert partial.detected_status is ControlStatus.IN_PROGRESS
    assert partial.confidence == pytest.approx(0.4)


def test_the_accountability_arm_publishes_its_matching_method(monkeypatch):
    """A-2: "0 of 30 owners resolve" is uninterpretable without the matching method.

    Carry the method with the number. The measured zero is alarming and an examiner cannot
    judge it without knowing the match was EXACT across a named set of directory keys with
    no role-title heuristic - because the honest reading is "these are role titles", not
    "nobody is accountable".
    """
    result = _run(_everything_wired(monkeypatch))[_HKMA_ACCOUNTABILITY_CONTROL]

    assert result.detected_status is ControlStatus.FAIL
    assert "0 of 30 agent(s)" in result.details
    assert "Matched EXACTLY on username" in result.details
    assert "8 directory key(s)" in result.details
    assert "no heuristic links a role title to a person" in result.details
    # The granularity finding, which is what makes the zero legible.
    assert "7 distinct value(s) across 30 declaring agent(s)" in result.details
    # The excluded agents are named as excluded from BOTH sides, and the CAUSE is left
    # ambiguous on purpose because the upstream bucket conflates two causes.
    assert "excluded from the numerator AND the denominator" in result.details
    assert (
        "either declare no business owner at all or could not be read" in result.details
    )
    # Four of six limbs unmeasured, named rather than omitted.
    assert "AUTHORITY TO STOP" in result.details


def test_a_fully_resolvable_fleet_still_cannot_pass_a_2(monkeypatch):
    """A-2's ceiling arm, driven end to end. The positive control for its best case.

    Crosses the branch the live estate never reaches - every declared owner resolving -
    which is where a naive wiring would have produced this framework's only green row.
    Four of six limbs stay unmeasured, so the ceiling is in-progress at 0.5.
    """
    result = _run(
        _everything_wired(
            monkeypatch,
            identity_center=FakeIdentityCenter(
                _accountability_response(
                    declared=38,
                    resolvable=38,
                    not_resolvable=0,
                    unmeasurable=0,
                    distinct=38,
                )
            ),
        )
    )[_HKMA_ACCOUNTABILITY_CONTROL]

    assert result.detected_status is ControlStatus.IN_PROGRESS
    assert result.confidence == pytest.approx(0.5)
    assert "Every declared owner that was read resolves" in result.details
    assert "never be passed from here" in result.details


# ═══════════ 11. R.4.4's new governance-action limb ═══════════


def test_the_audit_arm_reads_the_durable_control_action_store(monkeypatch):
    """R.4.4 now reads the governance-action store as a SECOND limb.

    Its verdict used to rest on the non-repudiation posture alone, which answers whether an
    INVOCATION can be traced. The durable store answers a different part of the same
    control - whether governance actions on the estate have an attributable record.
    """
    result = _run(_everything_wired(monkeypatch))[_HKMA_RECORDS_CONTROL]

    assert "82 attributable governance action(s)" in result.details
    assert "2 failed" in result.details
    assert "82 of 82 record(s) name an actor that is NOT evidence" in result.details
    # An event log is not lifecycle documentation, and the evidence says so.
    assert "An event log is NOT the lifecycle documentation" in result.details


def test_a_bucket_shortfall_in_the_action_feed_caps_r44_confidence(monkeypatch):
    """THE GATE P0.3 EXISTS FOR. A feed whose buckets do not close must not be trusted.

    The live store held 6 of 82 records whose `outcome` matched none of the feed's buckets -
    written with the `str(enum)` repr form - so `applied + failed + refused` summed to 76
    against a total of 82, with `note: null` and nothing disclosing the gap. `failed` is the
    dangerous bucket: a FAILED containment inside that window read as zero failures.
    Wiring a compliance verdict to that count without disclosing the shortfall is the
    defect this whole exercise exists to remove.

    Crosses the boundary in BOTH directions, which is what makes it failable: a closed feed
    keeps the ladder's own confidence, and an open one is capped.
    """
    closed = _run(
        _everything_wired(
            monkeypatch, control_audit=FakeControlAudit(_control_action_feed(unclassified=0))
        )
    )[_HKMA_RECORDS_CONTROL]
    open_buckets = _run(
        _everything_wired(
            monkeypatch, control_audit=FakeControlAudit(_control_action_feed(unclassified=6))
        )
    )[_HKMA_RECORDS_CONTROL]

    # Same finding about the estate, so the same status - only the confidence in the
    # evidence behind it drops.
    assert closed.detected_status is open_buckets.detected_status
    assert closed.confidence > open_buckets.confidence
    assert open_buckets.confidence == pytest.approx(0.4)
    assert "are FLOORS" in open_buckets.details
    assert "would read here as zero failures" in open_buckets.details
    assert "6 of them carry an outcome the feed does not recognise" in open_buckets.details
    # And the clean case makes no such claim, so the phrase is not unconditional.
    assert "are FLOORS" not in closed.details


def test_an_unreadable_action_feed_does_not_zero_r44s_new_limb(monkeypatch):
    """R.4.4: a dropped governance-action limb is named, never counted as zero records."""
    dropped = _run(
        _everything_wired(
            monkeypatch, control_audit=FakeControlAudit(raises=RuntimeError("ddb down"))
        )
    )[_HKMA_RECORDS_CONTROL]
    measured_zero = _run(
        _everything_wired(
            monkeypatch,
            control_audit=FakeControlAudit(
                _control_action_feed(
                    total=0, applied=0, failed=0, refused=0, unverified_actor=0
                )
            ),
        )
    )[_HKMA_RECORDS_CONTROL]

    assert "GOVERNANCE-ACTION RECORDS NOT MEASURED" in dropped.details
    assert "An unreadable log is not an empty one" in dropped.details
    assert "Measured zero" not in dropped.details

    assert "Measured zero: the durable control-action store holds NO" in measured_zero.details
    assert "GOVERNANCE-ACTION RECORDS NOT MEASURED" not in measured_zero.details
