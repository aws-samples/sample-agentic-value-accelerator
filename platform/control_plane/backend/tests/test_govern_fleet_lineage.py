"""Agent component lineage (HKMA Annex C(b)) — masking and honest gaps.

Two properties, both learned the hard way during verification:

  1. No response leaks an account id. The first live call to this endpoint published
     one, because AgentCore's build buckets embed the account in the BUCKET NAME
     (`bedrock-agentcore-codebuild-sources-<account>-<region>`) and `mask_s3_bucket`
     only rewrites `s3://...` URIs, not bare names. The repo's masking rule covers API
     responses, so this is a defect and not a style point.

  2. The gaps are always reported. Annex C(b) wants lineage because interdependencies
     make an incident's root cause hard to establish - so a graph that silently omits
     the classes it cannot see is worse than useless to the person it is for.
"""

from __future__ import annotations

from botocore.exceptions import ClientError

from services.govern_fleet_service import GovernFleetService

# AWS's own documentation placeholder, not this estate's account. The real id was here
# in the first draft and the staged-secret scanner refused the commit - correctly. A test
# that asserts "no account id reaches the response" does not need a REAL account id to
# do it, and committing one to prove a masking fix would be the defect the fix is for.
_ACCOUNT = "123456789012"


class FakeAgentCore:
    """Returns the shape GetAgentRuntime actually returns on this estate."""

    def __init__(self, raise_code=None, gateways=None):
        self._raise_code = raise_code
        self._gateways = gateways if gateways is not None else [
            {"gatewayId": "gw-1", "policyEngineConfiguration": None},
        ]

    def get_agent_runtime(self, **kw):
        if self._raise_code:
            raise ClientError({"Error": {"Code": self._raise_code}}, "GetAgentRuntime")
        return {
            "agentRuntimeName": "universal_router",
            "roleArn": f"arn:aws:iam::{_ACCOUNT}:role/AgentCoreRuntime-abc",
            "platformVersion": "V2",
            "networkConfiguration": {"networkMode": "PUBLIC"},
            "workloadIdentityDetails": {
                "workloadIdentityArn": (
                    f"arn:aws:bedrock-agentcore:us-east-1:{_ACCOUNT}:"
                    "workload-identity-directory/default/workload-identity/ur-1"
                )
            },
            "environmentVariables": {
                "BEDROCK_AGENTCORE_MEMORY_ID": "universal_router_mem-Ozw",
                "BEDROCK_AGENTCORE_MEMORY_NAME": "universal_router_mem",
            },
            "agentRuntimeArtifact": {
                "codeConfiguration": {
                    "code": {"s3": {
                        # The real shape: the account id is IN the bucket name.
                        "bucket": f"bedrock-agentcore-codebuild-sources-{_ACCOUNT}-us-east-1",
                        "prefix": "universal_router/deployment.zip",
                    }},
                    "runtime": "PYTHON_3_11",
                    "entryPoint": ["opentelemetry-instrument", "router.py"],
                }
            },
        }

    def list_gateways(self):
        return {"items": self._gateways}

    def list_gateway_targets(self, **kw):
        return {"items": [{"name": "customer-care-tools"}]}


def _svc(monkeypatch, fake=None):
    svc = GovernFleetService(region="us-east-1")
    monkeypatch.setattr(svc, "_agentcore", lambda region=None: fake or FakeAgentCore())
    return svc


def test_the_lineage_response_leaks_no_account_id(monkeypatch):
    """The defect caught in verification: the account id reached the response through the
    S3 BUCKET NAME, which mask_s3_bucket does not touch."""
    svc = _svc(monkeypatch)
    blob = svc.get_agent_lineage("agentcore-ur-1").model_dump_json()

    assert _ACCOUNT not in blob, "the account id reached the lineage response"
    assert "arn:aws:iam::" not in blob
    assert "arn:aws:bedrock-agentcore:" not in blob
    # Masking must not make the component unidentifiable.
    assert "bedrock-agentcore-codebuild-sources" in blob
    assert "universal_router/deployment.zip" in blob


def test_the_measured_components_are_all_present(monkeypatch):
    svc = _svc(monkeypatch)
    resp = svc.get_agent_lineage("agentcore-ur-1")

    kinds = {c.kind for c in resp.components}
    assert {
        "execution-role", "memory", "code-artifact", "workload-identity",
        "network", "platform", "gateway", "tool-target",
    } <= kinds
    assert resp.live is True
    # Every component names the API it came from, so an auditor can re-derive it.
    assert all(c.source for c in resp.components)


def test_the_unreadable_component_classes_are_always_reported(monkeypatch):
    """The model and third-party services cannot be read. Omitting them would present
    this as a complete dependency graph, which is the thing C(b) says incident analysis
    depends on."""
    svc = _svc(monkeypatch)
    resp = svc.get_agent_lineage("agentcore-ur-1")

    joined = " ".join(resp.unmeasured).lower()
    assert "model" in joined
    assert "third-party" in joined
    assert "no aws api maps a runtime to its gateways" in joined
    assert resp.note and "not a complete dependency graph" in resp.note


def test_an_unattached_gateway_says_no_policy_is_evaluated(monkeypatch):
    """The gateway component carries the enforcement fact, because a tool list beside a
    gateway reads as a governed boundary when nothing is evaluating policy on it."""
    svc = _svc(monkeypatch)
    resp = svc.get_agent_lineage("agentcore-ur-1")
    gw = next(c for c in resp.components if c.kind == "gateway")
    assert "No policy engine attached" in gw.detail


def test_an_attached_gateway_says_calls_are_evaluated(monkeypatch):
    svc = _svc(monkeypatch, fake=FakeAgentCore(
        gateways=[{"gatewayId": "gw-1", "policyEngineConfiguration": {"arn": "x", "mode": "ENFORCE"}}]
    ))
    resp = svc.get_agent_lineage("agentcore-ur-1")
    gw = next(c for c in resp.components if c.kind == "gateway")
    assert "ATTACHED" in gw.detail


def test_an_unreadable_runtime_reports_live_false_not_an_empty_graph(monkeypatch):
    """An empty component list must mean UNKNOWN, not "this agent has no dependencies"."""
    svc = _svc(monkeypatch, fake=FakeAgentCore(raise_code="AccessDeniedException"))
    resp = svc.get_agent_lineage("agentcore-ur-1")

    assert resp.live is False
    assert resp.components == []
    assert resp.note and "UNKNOWN" in resp.note


def test_a_public_network_mode_is_called_out(monkeypatch):
    svc = _svc(monkeypatch)
    resp = svc.get_agent_lineage("agentcore-ur-1")
    net = next(c for c in resp.components if c.kind == "network")
    assert net.identifier == "PUBLIC"
    assert "not confined to a VPC" in net.detail
