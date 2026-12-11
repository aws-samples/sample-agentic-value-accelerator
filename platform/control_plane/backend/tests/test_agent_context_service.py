"""Gates for `services/agent_context_service.py` - the nine-section per-agent context.

WHY THIS FILE EXISTS. That module is ~700 lines whose entire job is to keep four
distinctions apart (MEASURED vs DECLARED, AGENT vs GATEWAY scope, ABSENT vs UNREADABLE vs
ZERO, and no account id in a response) and it had ZERO tests. An audit ran seven mutations
against it and ALL SEVEN SURVIVED a 132-test run - the module's honesty rules were written
down in prose and defended by nothing:

  1. `_control` reporting `armed=False` when IAM could NOT be read. The module's own
     docstring calls a false all-clear here "the worst value in the whole payload".
  2. `cedar_statements` published verbatim, with the account id unmasked.
  3. `identity.record_arn` published unmasked.
  4. `code_bucket` published unmasked.
  5. `SECTION_IDS` gaining a tenth section.
  6. `_role_occupancy` dropping the partial-walk FLOOR note.
  7. Declared sections folded into unmeasured.

Each of the seven has a named gate below (see `TestMutation*`), and each gate was run
against the mutation to confirm it reddens - a gate nobody has seen fail is not a gate.

TESTED AT THE SHAPE BOUNDARY, NOT THROUGH HTTP. Every test calls a section builder or
`build_agent_context` directly with stubbed clients, so the gates hold regardless of auth
configuration, credentials, registry availability, or whether the backend container has
been rebuilt. No test here sends a byte to AWS: `aws_clients.client` is replaced by a
factory that returns a recording fake, and an AWS call the fixture did not declare raises
AssertionError rather than passing silently - so a NEW, unplanned AWS call fails too.

THE ACCOUNT ID IS SEEDED EVERYWHERE AWS REALLY PUTS ONE. The fixtures put the 12-digit id
into the record ARN, the createdBy principal ARN, the declared execution-role ARN, the
provenance runtime ARN, the workload-identity ARN, the S3 code bucket NAME, the Cedar
resource ARN and the IAM role NAME (a CDK bootstrap `cfn-exec-role` embeds the account id
in the name, which is why the name is masked and not only the ARN). `TestNoAccountIdLeaks`
then scans the WHOLE payload recursively rather than a field list, so a new field that
starts carrying one of those values fails without anyone remembering to extend this file.
`test_the_scanner_itself_can_fail` plants an id to prove the scanner is not vacuous.
"""

from __future__ import annotations

import logging
import re
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

import pytest
from botocore.exceptions import ClientError

from core import aws_clients, region_config
from services import agent_context_service as acs
from services import agent_registry_client as reg

# ─────────────────────────── fixture values ───────────────────────────

#: The canonical AWS documentation placeholder, not a real id. Also used by
#: test_model_id_normalization.py and the `security_utils` docstrings.
ACCOUNT = "123456789012"

REGION = "us-east-1"

RUNTIME_ID = "my-agent-ABC123XY"
AGENT_ID = f"agentcore-{RUNTIME_ID}"
RUNTIME_ARN = f"arn:aws:bedrock-agentcore:{REGION}:{ACCOUNT}:runtime/{RUNTIME_ID}"

RECORD_ID = "REC1"
REGISTRY_ARN = f"arn:aws:agent-registry:{REGION}:{ACCOUNT}:registry/REG1"
RECORD_ARN = f"{REGISTRY_ARN}/record/{RECORD_ID}"

#: An AWS-GENERATED role name that embeds the account id, verbatim from the CDK bootstrap
#: stack (`cdk-<qualifier>-cfn-exec-role-<account>-<region>`). A CDK-deployed agent can
#: legitimately run under one, and the context panel publishes the role NAME - so the name
#: needs the same mask the ARN gets. Using a name like `AvaAgentRuntime-foo` here would have
#: made the masking gate pass by construction.
ROLE_NAME = f"cdk-hnb659fds-cfn-exec-role-{ACCOUNT}-{REGION}"
ROLE_ARN = f"arn:aws:iam::{ACCOUNT}:role/{ROLE_NAME}"
OTHER_ROLE_ARN = f"arn:aws:iam::{ACCOUNT}:role/AvaAgentRuntime-other"

GATEWAY_ID = "ai-trust-platform-gateway-nb15y905zj"
GATEWAY_ARN = f"arn:aws:bedrock-agentcore:{REGION}:{ACCOUNT}:gateway/{GATEWAY_ID}"
ENGINE_ID = "PE1234567890"
ENGINE_ARN = f"arn:aws:bedrock-agentcore:{REGION}:{ACCOUNT}:policy-engine/{ENGINE_ID}"

#: Shaped like the live one: `principal` unconstrained, resource scoped to the gateway ARN -
#: which is exactly how the account id got into the first live response from this endpoint.
CEDAR_STMT = f'permit(principal, action, resource == AgentCore::Gateway::"{GATEWAY_ARN}");'

CREATED_AT = datetime(2026, 10, 1, 12, 0, 0, tzinfo=timezone.utc)
UPDATED_AT = datetime(2026, 10, 28, 9, 0, 0, tzinfo=timezone.utc)

_ACCOUNT_RE = re.compile(r"(?<!\d)\d{12}(?!\d)")


def _client_error(code: str, op: str) -> ClientError:
    return ClientError({"Error": {"Code": code, "Message": f"{code} on {op}"}}, op)


# ─────────────────────────── recording fake clients ───────────────────────────


class _Recorder:
    """Every AWS call the code made, in order, so a call COUNT can be asserted."""

    def __init__(self) -> None:
        self.calls: List[Tuple[str, str, Dict[str, Any]]] = []
        self.factory: List[Tuple[str, Optional[str]]] = []

    def count(self, service: str, op: str, **match: Any) -> int:
        return sum(
            1
            for svc, o, kw in self.calls
            if svc == service and o == op and all(kw.get(k) == v for k, v in match.items())
        )

    def ops(self, service: str) -> List[str]:
        return [o for svc, o, _ in self.calls if svc == service]


class _FakeClient:
    """A boto3-shaped stand-in. An undeclared operation is an AssertionError, not a mock."""

    def __init__(self, service: str, responses: Dict[str, Any], recorder: _Recorder) -> None:
        self._service = service
        self._responses = responses
        self._recorder = recorder

    def __getattr__(self, op: str):
        if op.startswith("_"):
            raise AttributeError(op)

        def _call(**kwargs: Any) -> Any:
            self._recorder.calls.append((self._service, op, kwargs))
            if op not in self._responses:
                raise AssertionError(
                    f"undeclared AWS call {self._service}.{op}({kwargs!r}). The fixture "
                    f"declares every call the code is expected to make, so a new or "
                    f"duplicated call fails here instead of passing silently."
                )
            value = self._responses[op]
            if callable(value):
                value = value(**kwargs)
            if isinstance(value, BaseException):
                raise value
            return value

        return _call


def _install_clients(monkeypatch, services: Dict[str, Dict[str, Any]]) -> _Recorder:
    rec = _Recorder()

    def _factory(service: str, region: Optional[str], **_: Any) -> _FakeClient:
        rec.factory.append((service, region))
        if service not in services:
            raise AssertionError(
                f"unexpected aws_clients.client({service!r}, {region!r}) - this test did "
                f"not declare that service"
            )
        return _FakeClient(service, services[service], rec)

    monkeypatch.setattr(aws_clients, "client", _factory)
    return rec


# ─────────────────────────── payload fixtures ───────────────────────────


def agentcore_record(**over: Any) -> Dict[str, Any]:
    """A registry record that DOES resolve to an AgentCore runtime, via provenance."""
    rec: Dict[str, Any] = {
        "recordId": RECORD_ID,
        "recordArn": RECORD_ARN,
        "registryArn": REGISTRY_ARN,
        "name": "my-agent-abc123xy",
        "displayName": "My Agent",
        "recordType": "AGENT",
        "recordVersion": "3",
        "status": "DRAFT",
        "createdAt": CREATED_AT,
        "updatedAt": UPDATED_AT,
        "createdBy": f"arn:aws:sts::{ACCOUNT}:assumed-role/AvaReconciler/reconcile",
        # Measured FALSE, not absent - must survive as False.
        "createdByAutoDetection": False,
        "customMetadataSchemaComplianceStatus": "COMPLIANT",
        "customMetadata": {
            "avaSchemaVersion": "1",
            "avaExecutionRoleArn": ROLE_ARN,
            # Measured FALSE in a DECLARED section - must survive as False.
            "avaExecutionRoleShared": False,
            "avaKillSwitch": "verified_available",
            "avaLastReconciledAt": "2026-10-28T09:00:00+00:00",
        },
        "provenance": [
            {"relation": "DETECTED_FROM", "sourceType": "AWS::Other::Thing", "sourceId": "x"},
            {
                "relation": "DETECTED_FROM",
                "sourceType": "AWS::BedrockAgentCore::Runtime",
                "sourceId": RUNTIME_ARN,
            },
        ],
    }
    rec.update(over)
    return rec


def classic_bedrock_record(**over: Any) -> Dict[str, Any]:
    """A record with NO runtime provenance - the not-applicable case for runtime/network."""
    rec = agentcore_record(
        provenance=[],
        descriptors={"custom": {"dataParsed": {"agent_id": "bedrock-AGENTXYZ123"}}},
    )
    rec.update(over)
    return rec


def runtime_response(**over: Any) -> Dict[str, Any]:
    """A GetAgentRuntime response shaped like the live ones.

    `platformVersion`, `failureReason`, `authorizerConfiguration`,
    `requestHeaderConfiguration` and `networkModeConfig` are DELIBERATELY ABSENT: 16 of 31
    live runtimes omit `platformVersion`, 0 of 31 carry an authorizer, and every PUBLIC
    runtime omits `networkModeConfig`. Absent must not become `V1`, `0` or `healthy`.
    """
    d: Dict[str, Any] = {
        "agentRuntimeId": RUNTIME_ID,
        "agentRuntimeArn": RUNTIME_ARN,
        "agentRuntimeVersion": "4",
        "status": "READY",
        "roleArn": ROLE_ARN,
        "createdAt": CREATED_AT,
        "lastUpdatedAt": UPDATED_AT,
        "agentRuntimeArtifact": {
            "codeConfiguration": {
                "code": {
                    "s3": {
                        # The account id rides inside the bucket NAME, which is the shape
                        # that defeated an ARN-segment-only mask before.
                        "bucket": f"ava-agent-code-{ACCOUNT}",
                        "prefix": "agents/my-agent/",
                    },
                    "entryPoint": ["app.py", "ignored.py"],
                }
            }
        },
        "workloadIdentityDetails": {
            "workloadIdentityArn": (
                f"arn:aws:bedrock-agentcore:{REGION}:{ACCOUNT}"
                f":workload-identity-directory/default/workload-identity/{RUNTIME_ID}"
            )
        },
        "networkConfiguration": {"networkMode": "PUBLIC"},
        "protocolConfiguration": {"serverProtocol": "HTTP"},
        "lifecycleConfiguration": {"idleRuntimeSessionTimeout": 900, "maxLifetime": 28800},
    }
    d.update(over)
    return d


def _get_agent_runtime(
    target: Any,
    fleet: Dict[str, str],
    unreadable: Tuple[str, ...] = (),
):
    """Dispatch GetAgentRuntime by id: the target, a fleet member, or a denial."""

    def _call(agentRuntimeId: Optional[str] = None, **_: Any) -> Any:
        if agentRuntimeId in unreadable:
            raise _client_error("AccessDeniedException", "GetAgentRuntime")
        if agentRuntimeId == RUNTIME_ID:
            if isinstance(target, BaseException):
                raise target
            return target
        if agentRuntimeId in fleet:
            return {"agentRuntimeId": agentRuntimeId, "roleArn": fleet[agentRuntimeId]}
        raise _client_error("ResourceNotFoundException", "GetAgentRuntime")

    return _call


def aws_services(
    *,
    target_runtime: Any = None,
    fleet_runtime_ids: Optional[List[str]] = None,
    unreadable_runtime_ids: Tuple[str, ...] = (),
    fleet_classic_ids: Optional[List[str]] = None,
    unreadable_classic_ids: Tuple[str, ...] = (),
    runtime_pages: Optional[List[Dict[str, Any]]] = None,
    iam_policy_names: Any = None,
    gateways: Any = None,
    gateway: Any = None,
    policies: Any = None,
) -> Dict[str, Dict[str, Any]]:
    """The declared AWS surface for one `build_agent_context` call.

    Every knob defaults to the fully-successful shape; a test overrides exactly the one
    thing it is about.
    """
    target = runtime_response() if target_runtime is None else target_runtime
    rt_ids = [RUNTIME_ID, "other-runtime-1"] if fleet_runtime_ids is None else fleet_runtime_ids
    classic_ids = ["AGENTXYZ123"] if fleet_classic_ids is None else fleet_classic_ids
    fleet = {i: OTHER_ROLE_ARN for i in rt_ids if i != RUNTIME_ID}

    if runtime_pages is None:
        runtime_pages = [{"agentRuntimes": [{"agentRuntimeId": i} for i in rt_ids]}]
    _page_state = {"n": 0}

    def _list_agent_runtimes(**_: Any) -> Dict[str, Any]:
        page = runtime_pages[min(_page_state["n"], len(runtime_pages) - 1)]
        _page_state["n"] += 1
        return page

    def _get_agent(agentId: Optional[str] = None, **_: Any) -> Dict[str, Any]:
        if agentId in unreadable_classic_ids:
            raise _client_error("AccessDeniedException", "GetAgent")
        return {"agent": {"agentId": agentId, "agentResourceRoleArn": OTHER_ROLE_ARN}}

    if gateways is None:
        gateways = {"items": [{"gatewayId": GATEWAY_ID}]}
    if gateway is None:
        gateway = {
            "gatewayId": GATEWAY_ID,
            "gatewayArn": GATEWAY_ARN,
            "authorizerType": "NONE",
            "policyEngineConfiguration": {"arn": ENGINE_ARN, "mode": "ENFORCE"},
        }
    if policies is None:
        policies = {
            "policies": [
                {"policyId": "P1", "name": "BaselinePermit", "enforcementMode": "ACTIVE"},
                {"policyId": "P2", "name": "DraftDeny", "enforcementMode": "DRAFT"},
            ]
        }

    def _get_policy(policyId: Optional[str] = None, **_: Any) -> Dict[str, Any]:
        if policyId == "P2":
            # A policy whose text cannot be read is SKIPPED, not published as empty.
            raise _client_error("AccessDeniedException", "GetPolicy")
        return {"definition": {"cedar": {"statement": CEDAR_STMT}}}

    names = ["AvaAgentKillSwitchDeny", "AvaBaseline"] if iam_policy_names is None else iam_policy_names

    return {
        "bedrock-agentcore-control": {
            "get_agent_runtime": _get_agent_runtime(target, fleet, unreadable_runtime_ids),
            "list_agent_runtimes": _list_agent_runtimes,
            "list_gateways": gateways,
            "get_gateway": gateway,
            "list_policy_engines": {
                "policyEngines": [{"policyEngineId": ENGINE_ID, "status": "ACTIVE"}]
            },
            "list_policies": policies,
            "get_policy": _get_policy,
        },
        "bedrock-agent": {
            "list_agents": {"agentSummaries": [{"agentId": i} for i in classic_ids]},
            "get_agent": _get_agent,
        },
        "iam": {
            "list_role_policies": (
                names
                if isinstance(names, BaseException)
                else {"PolicyNames": names}
            )
        },
    }


def _install_registry(monkeypatch, record: Any, auto_approval_rules: Any = None) -> None:
    """Stub the two registry entry points this module uses."""

    def _get_record(record_id: str) -> Dict[str, Any]:
        if isinstance(record, BaseException):
            raise record
        return record

    rules = [] if auto_approval_rules is None else auto_approval_rules

    class _Ctl:
        def get_registry(self, **_: Any) -> Dict[str, Any]:
            if isinstance(rules, BaseException):
                raise rules
            return {"approvalConfiguration": {"autoApprovalRules": rules}}

    monkeypatch.setattr(reg, "get_record", _get_record)
    monkeypatch.setattr(reg, "control_client", lambda: _Ctl())


@pytest.fixture(autouse=True)
def _isolate(monkeypatch):
    """Pin the governed region and clear the 45s occupancy cache between tests.

    `_occupancy_cache` is a MODULE GLOBAL. Without this, the second test in a run reads the
    first test's fleet and asserts nothing about its own stubs - which is how a whole file
    of gates can pass while measuring one fixture.
    """
    monkeypatch.setattr(region_config, "get_governed_regions", lambda: [REGION])
    acs._occupancy_cache.update({"at": 0.0, "value": None})
    yield
    acs._occupancy_cache.update({"at": 0.0, "value": None})


def build(monkeypatch, *, record: Any = None, rules: Any = None, **svc: Any):
    """Install stubs and run the real envelope builder. Returns (envelope, recorder)."""
    _install_registry(monkeypatch, agentcore_record() if record is None else record, rules)
    rec = _install_clients(monkeypatch, aws_services(**svc))
    return acs.build_agent_context(RECORD_ID), rec


# ═══════════════════════════ the seven mutations ═══════════════════════════


class TestMutation1ArmedIsTriState:
    """`armed` must be ABSENT when IAM could not be read - never False.

    MUTATION: add `"armed": False` to the except-branch `out.update(...)` in `_control`.
    The module docstring calls this "the worst value in the whole payload", because an
    operator checking containment during an incident reads "not armed" as a measurement.
    """

    def test_armed_absent_when_iam_unreadable(self, monkeypatch):
        env, _ = build(
            monkeypatch,
            iam_policy_names=_client_error("AccessDeniedException", "ListRolePolicies"),
        )
        control = env["control"]
        assert "armed" not in control, (
            "armed was published when IAM could not be read. Absent renders UNKNOWN; "
            "False renders a false all-clear."
        )
        assert control["live"] is False
        assert control["note"].startswith(acs.NOT_MEASURED_PREFIX)
        # The degrade still says WHICH role and WHICH policy it would have looked for.
        assert control["policy_name"] == acs.KILLSWITCH_POLICY_NAME

    def test_armed_absent_when_no_role_resolved(self, monkeypatch):
        """No execution role is also not a statement that the kill switch is off."""
        section = acs._control(None)
        assert "armed" not in section
        assert section["live"] is False
        assert section["note"].startswith(acs.NOT_MEASURED_PREFIX)

    def test_armed_true_and_false_both_measured(self, monkeypatch):
        env, _ = build(monkeypatch, iam_policy_names=["AvaAgentKillSwitchDeny"])
        assert env["control"]["armed"] is True
        assert env["control"]["live"] is True

        acs._occupancy_cache.update({"at": 0.0, "value": None})
        env2, _ = build(monkeypatch, iam_policy_names=["SomethingElse"])
        assert env2["control"]["armed"] is False, "a measured False must survive as False"
        assert env2["control"]["live"] is True

    def test_deny_scope_caveat_is_published_with_a_measured_reading(self, monkeypatch):
        """The panel may not imply the deny is broader than five actions plus one wildcard."""
        env, _ = build(monkeypatch)
        caveat = env["control"]["deny_scope_caveat"]
        for action in (
            "InvokeFlow",
            "InvokeInlineAgent",
            "RetrieveAndGenerate",
            "InvokeModelWithBidirectionalStream",
        ):
            assert action in caveat, f"{action} dropped from the deny-scope caveat"


class TestMutation2CedarStatementsMasked:
    """Cedar text is published VERBATIM except for the account id.

    MUTATION: `out.append(stmt)` instead of `out.append(mask_account_id(stmt) or stmt)`.
    Measured: the first live response from this endpoint leaked the real account id in
    `cedar_statements[0]`, inside the `AgentCore::Gateway::"<arn>"` resource scope.
    """

    def test_account_id_is_masked_in_the_statement(self, monkeypatch):
        env, _ = build(monkeypatch)
        stmts = env["gateway_cedar"]["cedar_statements"]
        assert stmts and len(stmts) == 1, "the readable policy's text must be published"
        assert ACCOUNT not in stmts[0]
        assert not _ACCOUNT_RE.search(stmts[0])

    def test_the_cedar_structure_survives_masking(self, monkeypatch):
        """Masking the whole ARN would hide which resource the policy scopes to.

        The structure IS the argument - `principal` is visibly unconstrained, which is
        precisely why no policy can be attributed to one agent.
        """
        env, _ = build(monkeypatch)
        stmt = env["gateway_cedar"]["cedar_statements"][0]
        assert stmt.startswith("permit(principal, action, resource ==")
        assert 'AgentCore::Gateway::"' in stmt
        assert "arn:aws:bedrock-agentcore" in stmt
        assert "************" in stmt
        assert GATEWAY_ID in stmt, "the gateway the policy scopes to must stay readable"

    def test_unreadable_policy_text_is_skipped_not_fabricated(self, monkeypatch):
        """P2's GetPolicy is denied. Two policies are counted; one statement is published."""
        env, _ = build(monkeypatch)
        gc = env["gateway_cedar"]
        assert gc["policy_count"] == 2
        assert gc["enforcing_policy_count"] == 1
        assert len(gc["cedar_statements"]) == 1

    def test_no_engine_means_no_statements_not_an_empty_list(self, monkeypatch):
        """`None` is "no engine attached"; `[]` would read as "attached, zero policies"."""
        assert acs._cedar_statements(object(), None, [{"policyId": "P1"}]) is None


class TestMutation3RecordArnMasked:
    """`identity.record_arn` embeds the account id and must be reduced.

    MUTATION: `record.get("recordArn")` instead of `mask_arn(record.get("recordArn"))`.
    The sibling endpoint `/agents/list` published this id unmasked until 2026-10-28.
    """

    def test_record_arn_is_reduced_to_its_tail(self, monkeypatch):
        env, _ = build(monkeypatch)
        assert env["identity"]["record_arn"] == RECORD_ID
        assert env["identity"]["record_arn"] != RECORD_ARN
        assert ACCOUNT not in str(env["identity"]["record_arn"])

    def test_created_by_principal_has_no_account_id(self, monkeypatch):
        env, _ = build(monkeypatch)
        assert not _ACCOUNT_RE.search(str(env["identity"]["created_by"]))

    def test_identity_is_live_on_a_successful_record_read(self, monkeypatch):
        env, _ = build(monkeypatch)
        assert env["identity"]["live"] is True
        assert env["identity"]["source"] == "agent-registry-control:GetRegistryRecord"

    def test_created_by_auto_detection_is_tri_state(self, monkeypatch):
        """Absent means AWS did not report it, which is not False."""
        env, _ = build(monkeypatch)
        assert env["identity"]["created_by_auto_detection"] is False

        rec = agentcore_record()
        del rec["createdByAutoDetection"]
        acs._occupancy_cache.update({"at": 0.0, "value": None})
        env2, _ = build(monkeypatch, record=rec)
        assert env2["identity"]["created_by_auto_detection"] is None


class TestMutation4CodeBucketMasked:
    """The S3 bucket NAME can embed the account id even when an ARN segment cannot.

    MUTATION: `s3.get("bucket")` instead of `mask_account_id(s3.get("bucket"))`.
    AWS bakes the account id into generated bucket names routinely (SageMaker defaults,
    CDK/CloudFormation asset buckets), so the id rides through inside the NAME.
    """

    def test_code_bucket_is_masked(self, monkeypatch):
        env, _ = build(monkeypatch)
        assert env["runtime"]["code_bucket"] == "ava-agent-code-************"
        assert ACCOUNT not in str(env["runtime"]["code_bucket"])

    def test_workload_identity_arn_is_reduced(self, monkeypatch):
        env, _ = build(monkeypatch)
        assert env["runtime"]["workload_identity_arn"] == RUNTIME_ID

    def test_role_name_is_masked_even_though_it_is_not_an_arn(self, monkeypatch):
        """A CDK bootstrap exec role name carries the account id in the NAME.

        Both the control section and the occupancy section publish a role NAME rather than
        an ARN - correctly - but a name is not automatically safe.
        """
        env, _ = build(monkeypatch)
        assert not _ACCOUNT_RE.search(str(env["control"]["role_arn"]))
        assert not _ACCOUNT_RE.search(str(env["role_occupancy"]["role_name"]))
        # The role is still identifiable: only the digit run is substituted.
        assert "cdk-hnb659fds-cfn-exec-role-" in env["control"]["role_arn"]

    def test_the_iam_call_uses_the_real_role_name_not_the_masked_one(self, monkeypatch):
        """Masking at publication only. A masked RoleName would make the IAM read fail."""
        env, rec = build(monkeypatch)
        assert rec.count("iam", "list_role_policies", RoleName=ROLE_NAME) == 1
        assert env["control"]["armed"] is True


class TestMutation5SectionIdsAreClosed:
    """`SECTION_IDS` is a closed set of nine, in lockstep with the frontend.

    MUTATION: append a tenth id. The literal below fails, and so does
    `test_every_bucketed_section_exists_in_the_envelope` - a tenth id that nothing builds
    lands in a bucket while no section object exists for it, which is a lie about what was
    read rather than merely a mismatch.
    """

    EXPECTED = (
        "identity",
        "ava_control_metadata",
        "join",
        "runtime",
        "network",
        "control",
        "role_occupancy",
        "gateway_cedar",
        "discovery",
    )

    #: frontend/src/components/agents/agentContextDerive.ts, relative to this file.
    _TS_MODULE = (
        Path(__file__).resolve().parents[2]
        / "frontend"
        / "src"
        / "components"
        / "agents"
        / "agentContextDerive.ts"
    )

    def test_is_the_full_section_set_in_render_order(self):
        assert acs.SECTION_IDS == self.EXPECTED

    def test_matches_the_frontend_section_order(self):
        """The module docstring claims "a gate asserts they match". It did not exist.

        Skipped - loudly - when the frontend tree is absent, which is the case inside the
        backend container (its Dockerfile COPYs only backend/ and friends). The literal
        assertion above still runs there.
        """
        if not self._TS_MODULE.exists():
            pytest.skip(f"frontend tree absent at {self._TS_MODULE}")
        text = self._TS_MODULE.read_text(encoding="utf-8")
        m = re.search(
            r"export const SECTION_ORDER:\s*readonly SectionId\[\]\s*=\s*\[(.*?)\]",
            text,
            re.DOTALL,
        )
        assert m, "SECTION_ORDER not found in agentContextDerive.ts"
        ts_order = tuple(re.findall(r"'([a-z_]+)'", m.group(1)))
        assert ts_order == acs.SECTION_IDS

    def test_every_bucketed_section_exists_in_the_envelope(self, monkeypatch):
        env, _ = build(monkeypatch)
        buckets = (
            env["sections_measured"]
            + env["sections_declared"]
            + env["sections_unmeasured"]
            + env["sections_not_applicable"]
        )
        for key in buckets:
            assert isinstance(env.get(key), dict), (
                f"{key!r} is reported in a bucket but no section object was built for it"
            )

    def test_the_envelope_carries_exactly_the_nine_sections(self, monkeypatch):
        env, _ = build(monkeypatch)
        present = [k for k in acs.SECTION_IDS if k in env]
        assert present == list(acs.SECTION_IDS)

    def test_declared_sections_constant_is_not_the_classifier(self):
        """DECLARED_SECTIONS documents intent; the note prefix does the classifying.

        `join` cannot be classified by a static set - it is MEASURED on a provenance basis
        and DECLARED on a descriptor basis - so a name-keyed classifier would drift.
        """
        assert acs.DECLARED_SECTIONS == ("ava_control_metadata",)
        assert set(acs.DECLARED_SECTIONS) <= set(acs.SECTION_IDS)


class TestMutation6PartialWalkFloorNote:
    """A partial fleet walk is a FLOOR on blast radius, and must say so.

    MUTATION: delete the `if fleet["read"] < fleet["total"]:` block in `_role_occupancy`.
    Without it, "denying this role stops 1 agent" is published from a walk that could not
    read half the fleet - the one field an operator uses to decide whether a deny is safe.
    """

    def test_floor_note_present_when_the_walk_is_partial(self, monkeypatch):
        env, _ = build(
            monkeypatch,
            fleet_runtime_ids=[RUNTIME_ID, "other-runtime-1", "denied-runtime-2"],
            unreadable_runtime_ids=("denied-runtime-2",),
            fleet_classic_ids=["AGENTXYZ123", "DENIEDCLASSIC"],
            unreadable_classic_ids=("DENIEDCLASSIC",),
        )
        occ = env["role_occupancy"]
        assert occ["fleet_agents_read"] == 3
        assert occ["fleet_agents_total"] == 5
        assert occ["fleet_agents_read"] < occ["fleet_agents_total"]
        note = occ.get("note")
        assert note, "a partial walk published no note at all"
        assert "FLOOR" in note, f"the floor caveat is gone: {note!r}"
        assert "3 of 5" in note

    def test_the_floor_note_is_not_a_read_failure(self, monkeypatch):
        """A FLOOR is still a measurement. It must not land in sections_unmeasured."""
        env, _ = build(
            monkeypatch,
            fleet_runtime_ids=[RUNTIME_ID, "denied-runtime-2"],
            unreadable_runtime_ids=("denied-runtime-2",),
        )
        assert env["role_occupancy"]["live"] is True
        assert not env["role_occupancy"]["note"].startswith(acs.NOT_MEASURED_PREFIX)
        assert "role_occupancy" in env["sections_measured"]
        assert "role_occupancy" not in env["sections_unmeasured"]

    def test_no_floor_note_on_a_complete_walk(self, monkeypatch):
        env, _ = build(monkeypatch)
        occ = env["role_occupancy"]
        assert occ["fleet_agents_read"] == occ["fleet_agents_total"] == 3
        assert "note" not in occ

    def test_occupancy_counts_both_agent_types(self, monkeypatch):
        """Both AgentCore runtimes and classic Bedrock agents share one IAM namespace.

        An occupancy over runtimes alone under-reports the blast radius, so the walk must
        cover `bedrock-agent:ListAgents` too.
        """
        env, rec = build(monkeypatch)
        assert rec.count("bedrock-agent", "list_agents") >= 1
        assert rec.count("bedrock-agent", "get_agent") == 1
        assert env["role_occupancy"]["source"] == (
            "bedrock-agentcore-control:ListAgentRuntimes + bedrock-agent:ListAgents"
        )

    def test_dedicated_is_measured_not_assumed(self, monkeypatch):
        env, _ = build(monkeypatch)
        occ = env["role_occupancy"]
        assert occ["agents_on_this_role"] == 1
        assert occ["agent_ids"] == [AGENT_ID]
        assert occ["dedicated"] is True

    def test_shared_role_reports_every_occupant(self, monkeypatch):
        """Two agents on one role: a deny reaches both, and both ids are named."""
        env, _ = build(
            monkeypatch,
            fleet_runtime_ids=[RUNTIME_ID, "shared-runtime-9"],
            fleet_classic_ids=[],
        )
        # Put the sibling runtime on the SAME role as the target.
        acs._occupancy_cache.update({"at": 0.0, "value": None})
        svc = aws_services(fleet_runtime_ids=[RUNTIME_ID, "shared-runtime-9"], fleet_classic_ids=[])
        svc["bedrock-agentcore-control"]["get_agent_runtime"] = _get_agent_runtime(
            runtime_response(), {"shared-runtime-9": ROLE_ARN}
        )
        _install_registry(monkeypatch, agentcore_record(), None)
        _install_clients(monkeypatch, svc)
        env = acs.build_agent_context(RECORD_ID)
        occ = env["role_occupancy"]
        assert occ["agents_on_this_role"] == 2
        assert occ["agent_ids"] == sorted([AGENT_ID, "agentcore-shared-runtime-9"])
        assert occ["dedicated"] is False, "two occupants is not a dedicated role"

    def test_occupancy_unknown_is_not_one(self, monkeypatch):
        section = acs._role_occupancy(None, REGION)
        assert section["live"] is False
        assert "agents_on_this_role" not in section
        assert "Unknown is not 1" in section["note"]

    def test_the_fleet_walk_follows_every_page(self, monkeypatch):
        """A `--query`-style first-page read reported 10 runtimes where 31 existed.

        The same undercount in this walk would publish `dedicated: True` for an agent whose
        role co-tenants are all on page two.
        """
        env, rec = build(
            monkeypatch,
            fleet_runtime_ids=[RUNTIME_ID, "page2-runtime"],
            fleet_classic_ids=[],
            runtime_pages=[
                {"agentRuntimes": [{"agentRuntimeId": RUNTIME_ID}], "nextToken": "t1"},
                {"agentRuntimes": [{"agentRuntimeId": "page2-runtime"}]},
            ],
        )
        assert rec.count("bedrock-agentcore-control", "list_agent_runtimes") == 2
        assert env["role_occupancy"]["fleet_agents_total"] == 2


class TestMutation7DeclaredIsNotUnmeasured:
    """A DECLARED section was read successfully. Folding it into unmeasured is a lie.

    MUTATION: `unmeasured = [k for k in SECTION_IDS if k not in measured]`. The first live
    response from this endpoint had exactly this bug: it reported `ava_control_metadata`
    and `join` as unmeasured when both had been read.
    """

    def test_nothing_is_unmeasured_on_a_fully_successful_read(self, monkeypatch):
        env, _ = build(monkeypatch)
        assert env["sections_unmeasured"] == []
        assert env.get("note") is None, (
            "a degrade note was published when nothing degraded"
        )

    def test_ava_control_metadata_is_declared_not_unmeasured(self, monkeypatch):
        env, _ = build(monkeypatch)
        assert env["sections_declared"] == ["ava_control_metadata"]
        assert "ava_control_metadata" not in env["sections_unmeasured"]
        assert "ava_control_metadata" not in env["sections_measured"]
        meta = env["ava_control_metadata"]
        assert meta["live"] is False, "a declared section claiming live=True claims AVA measured its own snapshot"
        assert meta["avaKillSwitch"] == "verified_available"

    def test_declared_metadata_carries_data_so_the_panel_can_tell_it_apart(self, monkeypatch):
        """The frontend discriminates declared from failed by "has keys beyond the triple"."""
        env, _ = build(monkeypatch)
        extra = set(env["ava_control_metadata"]) - {"live", "source", "note"}
        assert extra, "a declared section with no fields is indistinguishable from a failed read"

    def test_declared_false_survives_as_false(self, monkeypatch):
        env, _ = build(monkeypatch)
        assert env["ava_control_metadata"]["avaExecutionRoleShared"] is False

    def test_a_declared_section_whose_read_failed_is_unmeasured(self, monkeypatch):
        """The whole record read failing is the only way the declared section degrades."""
        env, _ = build(monkeypatch, record=_client_error("ThrottlingException", "GetRegistryRecord"))
        assert env["sections_unmeasured"] == list(acs.SECTION_IDS)
        assert env["sections_declared"] == []

    def test_join_is_measured_on_provenance_and_declared_on_a_descriptor(self, monkeypatch):
        """`join` is the reason the classifier cannot be a static section-name set."""
        env, _ = build(monkeypatch)
        assert env["join"]["join_basis"] == "provenance"
        assert env["join"]["live"] is True
        assert "join" in env["sections_measured"]

        acs._occupancy_cache.update({"at": 0.0, "value": None})
        rec = agentcore_record(
            provenance=[],
            descriptors={"custom": {"dataParsed": {"runtime_arn": RUNTIME_ARN}}},
        )
        env2, _ = build(monkeypatch, record=rec)
        assert env2["join"]["join_basis"] == "descriptor"
        assert env2["join"]["live"] is False
        assert "join" in env2["sections_declared"]
        assert "join" not in env2["sections_unmeasured"]

    def test_an_unjoinable_record_is_a_measured_absence(self, monkeypatch):
        """No provenance and no runtime ARN is a READING, not a failure."""
        rec = agentcore_record(provenance=[], descriptors={})
        env, _ = build(monkeypatch, record=rec)
        assert env["join"]["live"] is True
        assert env["join"]["join_basis"] == "unresolved"
        assert env["join"]["fleet_agent_id"] is None
        assert "Measured absence" in env["join"]["note"]
        assert "join" in env["sections_measured"]

    def test_the_envelope_names_the_degraded_sections(self, monkeypatch):
        env, _ = build(
            monkeypatch,
            iam_policy_names=_client_error("AccessDeniedException", "ListRolePolicies"),
        )
        assert env["sections_unmeasured"] == ["control"]
        assert "control" in env["note"]
        assert "do not badge a section from this envelope" in env["note"]


# ═══════════════════ the fourth bucket: NOT APPLICABLE ═══════════════════


class TestNotApplicableIsItsOwnBucket:
    """A record that is not an AgentCore runtime has no runtime section to read.

    THE DESIGN QUESTION, AND THE ANSWER. `sections_declared` was taking these two sections
    because the classifier was "not measured, and not a read failure, therefore declared".
    That is wrong three ways:

      * DECLARED means "an assertion AVA wrote" (see DECLARED_SECTIONS). AVA wrote nothing
        about a classic Bedrock agent's runtime configuration. Calling it declared
        attributes an AVA claim to the absence of an AWS field set.
      * UNMEASURED is worse. Its envelope sentence reads "a read did not answer; this is
        not a statement that the values are absent or zero" - but here the values ARE
        absent, permanently, and no read was attempted. It would put a retry-shaped label
        on a permanent fact.
      * The vocabulary already existed one level down. `agentContextDerive.ts` defines four
        field-level states and the fourth, `not-expressible`, is precisely "a field AWS has
        no concept of ... not a missing reading". The SECTION level was simply lagging the
        FIELD level by one state.

    So: a fourth bucket, `sections_not_applicable`, written by a single builder
    (`_not_applicable`) whose note prefix is a module constant - exactly the way
    `_unmeasured` is the single source of truth for "a read did not answer".

    FRONTEND IMPACT, STATED LOUDLY: `components/agents/api.ts` types only
    `sections_measured` and `sections_unmeasured`, and `sectionBadge` currently renders
    these two sections as `'unmeasured'` because `_triple` returns no data keys. So TODAY
    the envelope says one thing and the screen says another - byte-for-byte the defect
    documented at `agentContextDerive.ts:248`. This change fixes the backend half; the
    frontend needs `sections_not_applicable` in `api.ts` and a `'not-applicable'` badge
    class to fix the other half.
    """

    def test_runtime_and_network_are_not_applicable_for_a_classic_record(self, monkeypatch):
        env, _ = build(monkeypatch, record=classic_bedrock_record())
        assert env["sections_not_applicable"] == ["runtime", "network"]
        assert "runtime" not in env["sections_declared"]
        assert "network" not in env["sections_declared"]
        assert "runtime" not in env["sections_unmeasured"]
        assert "network" not in env["sections_unmeasured"]

    def test_the_not_applicable_note_is_distinguishable_from_a_read_failure(self, monkeypatch):
        env, _ = build(monkeypatch, record=classic_bedrock_record())
        note = env["runtime"]["note"]
        assert note.startswith(acs.NOT_APPLICABLE_PREFIX)
        assert not note.startswith(acs.NOT_MEASURED_PREFIX)
        assert "no equivalent field set" in note
        assert env["runtime"]["live"] is False

    def test_a_real_runtime_read_failure_is_unmeasured_not_not_applicable(self, monkeypatch):
        """The distinction the bucket exists for: can't-read vs nothing-to-read."""
        env, _ = build(
            monkeypatch,
            target_runtime=_client_error("AccessDeniedException", "GetAgentRuntime"),
        )
        assert set(env["sections_unmeasured"]) >= {"runtime", "network"}
        assert env["sections_not_applicable"] == []
        assert env["runtime"]["note"].startswith(acs.NOT_MEASURED_PREFIX)

    def test_the_two_prefixes_cannot_be_confused(self):
        a, b = acs.NOT_MEASURED_PREFIX, acs.NOT_APPLICABLE_PREFIX
        assert a != b
        assert not a.startswith(b) and not b.startswith(a)

    def test_the_four_buckets_partition_the_section_set(self, monkeypatch):
        for record in (agentcore_record(), classic_bedrock_record()):
            acs._occupancy_cache.update({"at": 0.0, "value": None})
            env, _ = build(
                monkeypatch,
                record=record,
                iam_policy_names=_client_error("AccessDeniedException", "ListRolePolicies"),
            )
            buckets = [
                env["sections_measured"],
                env["sections_declared"],
                env["sections_unmeasured"],
                env["sections_not_applicable"],
            ]
            flat = [k for b in buckets for k in b]
            assert len(flat) == len(set(flat)), f"a section is in two buckets: {flat}"
            assert set(flat) == set(acs.SECTION_IDS), (
                f"sections unaccounted for: {set(acs.SECTION_IDS) - set(flat)}"
            )

    def test_the_envelope_note_explains_a_not_applicable_section(self, monkeypatch):
        env, _ = build(monkeypatch, record=classic_bedrock_record())
        note = env.get("note") or ""
        assert "NOT APPLICABLE" in note
        assert "runtime, network" in note
        assert "measured and permanent rather than a failed read" in note

    def test_the_two_sentences_are_separate_when_both_apply(self, monkeypatch):
        """A classic record hits BOTH kinds of empty section, for unrelated reasons.

        `runtime`/`network` are NOT APPLICABLE - AWS has no such field set for this record
        type. `control`/`role_occupancy` are genuinely NOT MEASURED: a classic agent DOES
        have an execution role (`bedrock-agent:GetAgent` returns `agentResourceRoleArn`),
        AVA simply never looks it up for a non-AgentCore record. That is a gap in AVA, not
        an absence in AWS, and the two must not share a sentence.
        """
        env, _ = build(monkeypatch, record=classic_bedrock_record())
        assert env["sections_not_applicable"] == ["runtime", "network"]
        assert env["sections_unmeasured"] == ["control", "role_occupancy"]
        note = env["note"]
        assert note.index("NOT MEASURED") < note.index("NOT APPLICABLE")
        assert "no execution role resolved" in env["control"]["note"]

    def test_the_failed_record_read_sets_all_four_bucket_keys(self, monkeypatch):
        """Shape stability: a client reading `.length` must not meet `undefined`."""
        env, _ = build(monkeypatch, record=RuntimeError("boom"))
        for key in (
            "sections_measured",
            "sections_declared",
            "sections_unmeasured",
            "sections_not_applicable",
        ):
            assert isinstance(env[key], list), f"{key} missing on the total-failure path"


# ═══════════════════════════ the envelope contract ═══════════════════════════


class TestFailedRecordRead:
    """A failed registry read returns the bare triple and NO section keys."""

    def test_no_section_keys_at_all(self, monkeypatch):
        env, _ = build(monkeypatch, record=_client_error("ThrottlingException", "GetRegistryRecord"))
        for key in acs.SECTION_IDS:
            assert key not in env, f"{key} was published after the record read failed"

    def test_the_envelope_is_the_triple_plus_the_buckets(self, monkeypatch):
        env, _ = build(monkeypatch, record=RuntimeError("boom"))
        assert set(env) == {
            "record_id",
            "read_at",
            "live",
            "source",
            "note",
            "sections_measured",
            "sections_declared",
            "sections_unmeasured",
            "sections_not_applicable",
        }
        assert env["live"] is False
        assert env["record_id"] == RECORD_ID
        assert env["sections_unmeasured"] == list(acs.SECTION_IDS)
        assert env["sections_measured"] == []
        assert "not a statement about the agent" in env["note"]

    def test_no_aws_call_is_made_when_the_record_cannot_be_read(self, monkeypatch):
        _install_registry(monkeypatch, RuntimeError("boom"))
        rec = _install_clients(monkeypatch, {})
        acs.build_agent_context(RECORD_ID)
        assert rec.factory == [], "AWS was called for a record that could not be read"

    def test_a_failed_read_does_not_claim_a_fleet_agent_id(self, monkeypatch):
        env, _ = build(monkeypatch, record=RuntimeError("boom"))
        assert "fleet_agent_id" not in env
        assert "platform" not in env


class TestPlatformClassification:
    def test_agentcore_record(self, monkeypatch):
        env, _ = build(monkeypatch)
        assert env["fleet_agent_id"] == AGENT_ID
        assert env["platform"] == "agentcore-runtime"

    def test_classic_record(self, monkeypatch):
        env, _ = build(monkeypatch, record=classic_bedrock_record())
        assert env["fleet_agent_id"] == "bedrock-AGENTXYZ123"
        assert env["platform"] == "bedrock-agent"

    def test_unjoinable_record_has_no_platform(self, monkeypatch):
        env, _ = build(monkeypatch, record=agentcore_record(provenance=[], descriptors={}))
        assert env["fleet_agent_id"] is None
        assert env["platform"] is None, "an unjoined record must not be guessed into a platform"


# ═══════════════════════ absent is not zero, zero is real ═══════════════════════


def _assert_measured_int(value: Any, expected: int) -> None:
    """`0 == False` in Python, so a measured count needs its TYPE checked too."""
    assert value is not None, "a measured count came back absent"
    assert isinstance(value, int) and not isinstance(value, bool)
    assert value == expected


class TestAbsentIsNotZero:
    def test_platform_version_absent_never_defaults_to_v1(self, monkeypatch):
        """Absent on 16 of 31 live runtimes. `V1` would be a fabricated reading."""
        env, _ = build(monkeypatch)
        assert "platform_version" in env["runtime"], "the field must be present as None"
        assert env["runtime"]["platform_version"] is None
        assert "V1" not in str(env["runtime"])

    def test_platform_version_present_survives_verbatim(self, monkeypatch):
        env, _ = build(monkeypatch, target_runtime=runtime_response(platformVersion="V2"))
        assert env["runtime"]["platform_version"] == "V2"

    def test_failure_reason_absent_is_not_healthy(self, monkeypatch):
        env, _ = build(monkeypatch)
        assert env["runtime"]["failure_reason"] is None

    def test_network_mode_config_absent_on_a_public_runtime(self, monkeypatch):
        """Absent on every PUBLIC runtime. Not a gap, and not "0 subnets"."""
        env, _ = build(monkeypatch)
        assert env["network"]["network_mode"] == "PUBLIC"
        assert env["network"]["network_mode_config"] is None

    def test_network_mode_config_is_counted_when_present(self, monkeypatch):
        env, _ = build(
            monkeypatch,
            target_runtime=runtime_response(
                networkConfiguration={
                    "networkMode": "VPC",
                    "networkModeConfig": {
                        "subnets": ["s-1", "s-2"],
                        "securityGroups": ["sg-1"],
                    },
                }
            ),
        )
        assert env["network"]["network_mode_config"] == "subnets=2, securityGroups=1"

    def test_request_header_allowlist_absent_is_none(self, monkeypatch):
        env, _ = build(monkeypatch)
        assert env["network"]["request_header_allowlist"] is None

    def test_iso_helper_keeps_absence(self):
        assert acs._iso(None) is None
        assert acs._iso(CREATED_AT) == CREATED_AT.isoformat()
        assert acs._iso("2026-10-01T12:00:00+00:00") == "2026-10-01T12:00:00+00:00"


class TestMeasuredZeroSurvives:
    """`authorizer_configured=False` across 0 of 31 runtimes is the finding, not a gap."""

    def test_authorizer_configured_is_a_measured_false(self, monkeypatch):
        env, _ = build(monkeypatch)
        assert env["network"]["authorizer_configured"] is False
        assert env["network"]["live"] is True, "a measured False still deserves a Live badge"

    def test_authorizer_configured_true_when_one_exists(self, monkeypatch):
        env, _ = build(
            monkeypatch,
            target_runtime=runtime_response(
                authorizerConfiguration={"customJWTAuthorizer": {"discoveryUrl": "https://x"}}
            ),
        )
        assert env["network"]["authorizer_configured"] is True

    def test_zero_inline_policies_is_measured(self, monkeypatch):
        env, _ = build(monkeypatch, iam_policy_names=[])
        _assert_measured_int(env["control"]["inline_policy_count"], 0)
        assert env["control"]["armed"] is False
        assert env["control"]["live"] is True

    def test_zero_auto_approval_rules_is_measured(self, monkeypatch):
        """`[]` today, which is WHY every record is DRAFT. Absent would hide the cause."""
        env, _ = build(monkeypatch, rules=[])
        _assert_measured_int(env["discovery"]["auto_approval_rules"], 0)
        assert env["discovery"]["discoverable"] is False
        assert "DRAFT" in env["discovery"]["reason"]
        assert env["discovery"]["live"] is True

    def test_zero_policies_is_measured_and_statements_stay_absent(self, monkeypatch):
        env, _ = build(monkeypatch, policies={"policies": []})
        gc = env["gateway_cedar"]
        _assert_measured_int(gc["policy_count"], 0)
        _assert_measured_int(gc["enforcing_policy_count"], 0)
        assert gc["cedar_statements"] is None

    def test_zero_occupants_is_measured(self, monkeypatch):
        """The target's own runtime missing from the fleet list means 0 found, not 1."""
        env, _ = build(monkeypatch, fleet_runtime_ids=["other-runtime-1"], fleet_classic_ids=[])
        occ = env["role_occupancy"]
        _assert_measured_int(occ["agents_on_this_role"], 0)
        assert occ["dedicated"] is False
        assert occ["agent_ids"] == []

    def test_discovery_approved_record_has_no_invented_reason(self, monkeypatch):
        env, _ = build(monkeypatch, record=agentcore_record(status="APPROVED"))
        assert env["discovery"]["discoverable"] is True
        assert env["discovery"]["reason"] is None


# ═══════════════════════════ scope honesty ═══════════════════════════


class TestGatewayScopeIsNeverAgentScope:
    """Cedar attaches to a GATEWAY. Rendering it as a property of one agent fabricates."""

    def test_per_agent_attributable_is_false_with_a_reason(self, monkeypatch):
        env, _ = build(monkeypatch)
        gc = env["gateway_cedar"]
        assert gc["per_agent_attributable"] is False
        assert "bind to the gateway, not to an agent" in gc["per_agent_reason"]
        assert "Gateway-wide, not specific to this agent" in gc["note"]

    def test_the_authorizer_type_is_published_because_it_is_the_reason(self, monkeypatch):
        env, _ = build(monkeypatch)
        assert env["gateway_cedar"]["authorizer_type"] == "NONE"
        assert "'NONE'" in env["gateway_cedar"]["note"]

    def test_attachment_measured_requires_get_gateway(self, monkeypatch):
        """ListGateways items do not carry policyEngineConfiguration at all.

        A truthiness test on a list item would publish a fabricated "no Cedar attached"
        under live=True, so the code must call GetGateway.
        """
        env, rec = build(monkeypatch)
        assert rec.count("bedrock-agentcore-control", "get_gateway") == 1
        assert env["gateway_cedar"]["attachment_measured"] is True
        assert env["gateway_cedar"]["mode"] == "ENFORCE"
        assert env["gateway_cedar"]["engine_status"] == "ACTIVE"

    def test_no_gateway_is_a_measured_absence(self, monkeypatch):
        env, _ = build(monkeypatch, gateways={"items": []})
        gc = env["gateway_cedar"]
        assert gc["live"] is True
        assert "no gateway exists in this region" in gc["note"]
        assert gc["per_agent_attributable"] is False
        assert "cedar_statements" not in gc, "no gateway means no policy facts at all"

    def test_an_unreadable_gateway_degrades_rather_than_denying_cedar(self, monkeypatch):
        env, _ = build(monkeypatch, gateway=_client_error("AccessDeniedException", "GetGateway"))
        gc = env["gateway_cedar"]
        assert gc["live"] is False
        assert gc["note"].startswith(acs.NOT_MEASURED_PREFIX)
        assert "AccessDeniedException" in gc["note"]
        assert "policy_count" not in gc, "a failed read must not publish partial data"
        assert "gateway_cedar" in env["sections_unmeasured"]

    def test_fleet_total_is_carried_from_the_measured_walk(self, monkeypatch):
        env, _ = build(monkeypatch)
        assert env["gateway_cedar"]["fleet_agents_total"] == 3


class TestPerSectionDegradeIsIndependent:
    """One unreadable section must not take the other eight down with it."""

    def test_cedar_failure_leaves_network_live(self, monkeypatch):
        env, _ = build(monkeypatch, gateway=_client_error("AccessDeniedException", "GetGateway"))
        assert env["network"]["live"] is True
        assert env["runtime"]["live"] is True
        assert env["live"] is True, "the envelope describes the RECORD read only"

    def test_iam_failure_leaves_occupancy_live(self, monkeypatch):
        env, _ = build(
            monkeypatch,
            iam_policy_names=_client_error("AccessDeniedException", "ListRolePolicies"),
        )
        assert env["control"]["live"] is False
        assert env["role_occupancy"]["live"] is True

    def test_runtime_failure_still_reads_the_registry_sections(self, monkeypatch):
        env, _ = build(
            monkeypatch,
            target_runtime=_client_error("ValidationException", "GetAgentRuntime"),
        )
        assert env["identity"]["live"] is True
        assert env["join"]["live"] is True
        assert env["discovery"]["live"] is True
        # No role could be resolved, so control and occupancy degrade for a DIFFERENT
        # reason than the runtime read did - and say so.
        assert "no execution role resolved" in env["control"]["note"]

    def test_a_failed_read_returns_no_partial_fields(self, monkeypatch):
        env, _ = build(
            monkeypatch,
            target_runtime=_client_error("AccessDeniedException", "GetAgentRuntime"),
        )
        assert set(env["runtime"]) == {"live", "source", "note"}
        assert set(env["network"]) == {"live", "source", "note"}

    def test_the_unmeasured_note_refuses_the_zero_reading(self, monkeypatch):
        env, _ = build(monkeypatch, rules=_client_error("AccessDeniedException", "GetRegistry"))
        note = env["discovery"]["note"]
        assert note.startswith(acs.NOT_MEASURED_PREFIX)
        assert "NOT a statement that the underlying value is absent or zero" in note
        # The status came from the record, which WAS read, so it survives the degrade.
        assert env["discovery"]["status"] == "DRAFT"
        assert "auto_approval_rules" not in env["discovery"]


# ═══════════════════════════ no account id anywhere ═══════════════════════════


def _twelve_digit_hits(node: Any, path: str = "$") -> List[Tuple[str, str]]:
    """Every 12-digit run in a payload, with the JSON path that carries it.

    Payload-WIDE on purpose. A field list would need extending every time the module grows
    a field, and the field nobody remembered is the one that leaks.
    """
    hits: List[Tuple[str, str]] = []
    if isinstance(node, str):
        hits += [(path, m.group(0)) for m in _ACCOUNT_RE.finditer(node)]
    elif isinstance(node, bool):
        pass
    elif isinstance(node, (int, float)):
        hits += [(path, m.group(0)) for m in _ACCOUNT_RE.finditer(str(node))]
    elif isinstance(node, dict):
        for k, v in node.items():
            hits += _twelve_digit_hits(v, f"{path}.{k}")
    elif isinstance(node, (list, tuple)):
        for i, v in enumerate(node):
            hits += _twelve_digit_hits(v, f"{path}[{i}]")
    return hits


class TestNoAccountIdLeaks:
    """The whole payload, every path, for every fixture shape.

    The fixtures seed the account id into every place AWS actually puts one - the record
    ARN, the createdBy principal, the declared role ARN, the provenance runtime ARN, the
    workload-identity ARN, the S3 bucket NAME, the Cedar resource ARN and the IAM role NAME
    - so this is not a scan over a payload that never had one to lose.
    """

    def test_the_scanner_itself_can_fail(self):
        """A gate nobody has seen fail is not a gate."""
        planted = {"a": [{"b": f"arn:aws:iam::{ACCOUNT}:role/x"}], "c": int(ACCOUNT)}
        hits = _twelve_digit_hits(planted)
        assert sorted(p for p, _ in hits) == ["$.a[0].b", "$.c"]
        assert _twelve_digit_hits({"ok": "************", "n": 42, "t": True}) == []

    def test_fully_successful_agentcore_payload_is_clean(self, monkeypatch):
        env, _ = build(monkeypatch)
        assert _twelve_digit_hits(env) == []

    def test_classic_record_payload_is_clean(self, monkeypatch):
        env, _ = build(monkeypatch, record=classic_bedrock_record())
        assert _twelve_digit_hits(env) == []

    def test_approved_shared_role_vpc_payload_is_clean(self, monkeypatch):
        env, _ = build(
            monkeypatch,
            record=agentcore_record(status="APPROVED"),
            target_runtime=runtime_response(
                platformVersion="V2",
                failureReason=f"could not assume {ROLE_ARN}",
                networkConfiguration={
                    "networkMode": "VPC",
                    "networkModeConfig": {"subnets": ["s-1"], "securityGroups": ["sg-1"]},
                },
                requestHeaderConfiguration={"requestHeaderAllowlist": ["X-Amzn-Trace-Id"]},
            ),
            rules=[{"ruleName": "auto"}],
        )
        assert _twelve_digit_hits(env) == []
        # `failure_reason` is the one field whose text AWS composes rather than AVA, and it
        # composes it out of identifiers. It must stay DIAGNOSTIC while losing them: the
        # role is still named, the account id and the ARN form are gone.
        reason = env["runtime"]["failure_reason"]
        assert "could not assume" in reason
        assert "cdk-hnb659fds-cfn-exec-role-" in reason
        assert "arn:aws:iam::" not in reason

    def test_the_degrade_note_publishes_the_code_and_not_the_message(self, monkeypatch):
        """`_unmeasured` reads `Error.Code`, never `Error.Message`, and that is load-bearing.

        A botocore Message routinely quotes the caller's full assumed-role ARN and the
        resource ARN; a Code never does. Publishing the message would be more informative
        and would leak, which is why the degrade is deliberately code-only.
        """
        env, _ = build(
            monkeypatch,
            target_runtime=ClientError(
                {
                    "Error": {
                        "Code": "AccessDeniedException",
                        "Message": (
                            f"User: arn:aws:sts::{ACCOUNT}:assumed-role/Ava/session is not "
                            f"authorized to perform: bedrock-agentcore:GetAgentRuntime"
                        ),
                    }
                },
                "GetAgentRuntime",
            ),
        )
        note = env["runtime"]["note"]
        assert "AccessDeniedException" in note
        assert "assumed-role" not in note
        assert not _ACCOUNT_RE.search(note)
        assert _twelve_digit_hits(env) == []

    def test_every_degraded_shape_is_clean(self, monkeypatch):
        """Every degrade path, with an identifier-bearing error code at the boundary."""
        denied = _client_error("AccessDeniedException", "Op")
        for kwargs in (
            {"target_runtime": denied},
            {"iam_policy_names": denied},
            {"gateway": denied},
            {"rules": denied},
            {"record": denied},
        ):
            acs._occupancy_cache.update({"at": 0.0, "value": None})
            env, _ = build(monkeypatch, **kwargs)
            assert _twelve_digit_hits(env) == [], f"leak under {sorted(kwargs)}: {env}"

    def test_the_error_log_line_carries_no_account_id(self, monkeypatch, caplog):
        """A log is not exempt. botocore quotes the caller's full ARN in the message."""
        caplog.set_level(logging.INFO, logger=acs.__name__)
        build(
            monkeypatch,
            target_runtime=_client_error(
                f"AccessDenied on arn:aws:iam::{ACCOUNT}:role/Ava", "GetAgentRuntime"
            ),
        )
        logged = "\n".join(r.getMessage() for r in caplog.records)
        assert "runtime read failed" in logged, "the degrade was not logged at all"
        assert not _ACCOUNT_RE.search(logged), f"account id in a log line: {logged!r}"


# ═══════════════════════════ call efficiency ═══════════════════════════


class TestGetAgentRuntimeIsNotIssuedTwice:
    """`build_agent_context` re-read the same runtime solely to pick up `roleArn`.

    `GetAgentRuntime` already returns it - the response round-trips every settable input -
    so the second call bought nothing and doubled the latency of the one section an
    operator opens first. It also had a worse property than cost: the two reads could
    disagree, and the second one silently won for `control` and `role_occupancy` while the
    first one's values were what the runtime section published.
    """

    def test_exactly_one_call_for_the_target_runtime(self, monkeypatch):
        """Fleet walk empty, so the only reads are the ones under test."""
        env, rec = build(monkeypatch, fleet_runtime_ids=[], fleet_classic_ids=[])
        assert rec.count(
            "bedrock-agentcore-control", "get_agent_runtime", agentRuntimeId=RUNTIME_ID
        ) == 1
        # And the role still reached both sections that need it.
        assert env["control"]["live"] is True
        assert env["role_occupancy"]["live"] is True

    def test_two_calls_when_the_target_is_also_a_fleet_member(self, monkeypatch):
        """One for the runtime section, one as a member of the occupancy walk.

        It was THREE before 2026-10-29. The walk's call is a different question (which
        role does every agent hold) and is not deduplicated here on purpose - the walk is
        cached for 45s and the section read is not.
        """
        _, rec = build(monkeypatch)
        assert rec.count(
            "bedrock-agentcore-control", "get_agent_runtime", agentRuntimeId=RUNTIME_ID
        ) == 2

    def test_no_runtime_call_at_all_for_a_classic_record(self, monkeypatch):
        """A classic record has nothing to read, so it must not probe and degrade."""
        _, rec = build(monkeypatch, record=classic_bedrock_record(), fleet_runtime_ids=[])
        assert rec.count(
            "bedrock-agentcore-control", "get_agent_runtime", agentRuntimeId=RUNTIME_ID
        ) == 0

    def test_the_occupancy_walk_is_cached_across_calls(self, monkeypatch):
        """45s ceiling, deliberately short: a stale blast radius is worse than none."""
        _install_registry(monkeypatch, agentcore_record(), None)
        rec = _install_clients(monkeypatch, aws_services())
        acs.build_agent_context(RECORD_ID)
        first = rec.count("bedrock-agentcore-control", "list_agent_runtimes")
        acs.build_agent_context(RECORD_ID)
        assert rec.count("bedrock-agentcore-control", "list_agent_runtimes") == first

    def test_the_cache_ceiling_is_short_enough_to_age(self):
        assert acs._OCCUPANCY_TTL_S <= 60, (
            "role occupancy is the most volatile field in the panel - 11 agents changed "
            "execution role in one day. A long ceiling publishes a stale blast radius "
            "under a Live badge."
        )

    def test_measured_at_is_returned_so_the_frontend_can_age_it(self, monkeypatch):
        env, _ = build(monkeypatch)
        assert env["role_occupancy"]["measured_at"]
        assert env["read_at"]


class TestRegionIsTheGovernedRegion:
    """A wrong-region read returns plausible WRONG data, not an error."""

    def test_every_fleet_client_is_built_in_the_governed_region(self, monkeypatch):
        monkeypatch.setattr(region_config, "get_governed_regions", lambda: ["eu-west-1"])
        _install_registry(monkeypatch, agentcore_record(), None)
        rec = _install_clients(monkeypatch, aws_services())
        acs.build_agent_context(RECORD_ID)
        for service, region in rec.factory:
            if service == "iam":
                # IAM is global; the module pins us-east-1 deliberately.
                assert region == "us-east-1"
            else:
                assert region == "eu-west-1", f"{service} was built in {region!r}"
