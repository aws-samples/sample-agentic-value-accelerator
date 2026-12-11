"""The AgentCore posture envelope must count its sources, not OR them.

`_fetch_posture` runs six independent list APIs - gateways, gateway targets, memories,
workload identities, policy engines, Bedrock knowledge bases - and each one can be denied
on its own. The per-category `live` flag has always been right. The ENVELOPE was not: it
published `live = any(c.live for c in categories)` with `note=None` whenever that was
True, so one readable category out of six rendered a fully live panel and five denials
disappeared into the OR with nothing in the payload to say so.

This is the multi-source defect `ConnectorCensus` was written for in
multicloud_connector_service (`live = any(c.connected)` folded six providers into one bit).
The fix is the same shape: keep `live` as the honest FLOOR, and make the envelope carry
`categories_measured` / `categories_total` plus a note naming what went unread.

These tests drive real botocore clients through `Stubber` for the same reason as
test_govern_agentcore_paging.py - the behaviour under test rests on how botocore reports a
denial, which is the thing a fake client would get to decide for itself.

Note the call sequence: `gateways()` and `gateway_targets()` EACH call `list_gateways`, so
a six-category walk issues it twice. The stub order below depends on that and will be the
first thing to break if those readers are merged.
"""

from datetime import datetime, timezone

import boto3
from botocore.stub import Stubber

from services.govern_agentcore_service import GovernAgentCoreService

NOW = datetime(2026, 10, 22, tzinfo=timezone.utc)


def _client(service):
    return boto3.client(
        service,
        region_name="us-east-1",
        aws_access_key_id="testing",
        aws_secret_access_key="testing",
    )


def _service(bedrock=None, agentcore=None):
    svc = GovernAgentCoreService(region="us-east-1")
    if bedrock is not None:
        svc._bedrock_agent = lambda: bedrock
    if agentcore is not None:
        svc._agentcore = lambda: agentcore
    return svc


def _gateway(i=1):
    # `authorizerType` is required by the service model even though nothing here reads it.
    # Stubber validates the response against the shape, so omitting it fails the TEST with
    # ParamValidationError, which reads like a code bug and is not one.
    return {"gatewayId": f"GW{i}", "name": f"gw-{i}", "status": "READY",
            "createdAt": NOW, "updatedAt": NOW, "authorizerType": "CUSTOM_JWT"}


def _target(i=1):
    return {"targetId": f"TG{i}", "name": f"target-{i}", "status": "READY",
            "createdAt": NOW, "updatedAt": NOW}


def _memory(i=1):
    # `id` carries min length 12, enforced by botocore against the response shape.
    return {"id": f"mem-{i}".ljust(12, "0"), "status": "ACTIVE",
            "createdAt": NOW, "updatedAt": NOW}


def _engine(i=1):
    # policyEngineId has min length 12 and policyEngineArn min 76, both enforced by
    # botocore - 14 chars clears the ARN's own minimum behind the 63-char prefix.
    pe_id = f"PE{i}".ljust(14, "0")
    return {
        "policyEngineId": pe_id, "name": f"pe-{i}", "createdAt": NOW, "updatedAt": NOW,
        "policyEngineArn": (
            "arn:aws:bedrock-agentcore:us-east-1:123456789012:policy-engine/" + pe_id
        ),
        "status": "READY", "statusReasons": [],
    }


def _identity():
    # `name` and `workloadIdentityArn` are both REQUIRED by the service model, and name
    # carries min 3 / pattern [A-Za-z0-9_.-]+. Stubber validates the response shape, so a
    # fixture missing either raises ParamValidationError from the test, not the code.
    return {
        "name": "wi-1",
        "workloadIdentityArn": (
            "arn:aws:bedrock-agentcore:us-east-1:123456789012:workload-identity/wi-1"
        ),
    }


def _stub_all_readable(ac, ba):
    """Six categories, every list call answering. Order matters - see the module docstring."""
    ac.add_response("list_gateways", {"items": [_gateway()]})          # gateways()
    ac.add_response("list_gateways", {"items": [_gateway()]})          # gateway_targets()
    ac.add_response("list_gateway_targets", {"items": [_target()]})
    ac.add_response("list_memories", {"memories": [_memory()]})
    ac.add_response("list_workload_identities", {"workloadIdentities": [_identity()]})
    ac.add_response("list_policy_engines", {"policyEngines": [_engine()]})
    ba.add_response("list_knowledge_bases", {"knowledgeBaseSummaries": [
        {"knowledgeBaseId": "KB1", "name": "kb-1", "status": "ACTIVE", "updatedAt": NOW},
    ]})


def test_a_full_read_reports_full_coverage_and_no_note():
    ac = Stubber(a := _client("bedrock-agentcore-control"))
    ba = Stubber(b := _client("bedrock-agent"))
    _stub_all_readable(ac, ba)

    with ac, ba:
        # `_fetch_posture` rather than the public `get_posture`, which memoises through
        # get_or_load and would make this test order-dependent on the process cache.
        result = _service(bedrock=b, agentcore=a)._fetch_posture()

    assert result.live is True
    assert result.categories_total == 6
    assert result.categories_measured == 6
    assert result.note is None


def test_one_denied_category_is_disclosed_rather_than_absorbed_by_the_or():
    """The defect this file exists for, at its smallest: 5 of 6 readable used to publish
    live=True with note=None, which reads identically to a complete answer."""
    ac = Stubber(a := _client("bedrock-agentcore-control"))
    ba = Stubber(b := _client("bedrock-agent"))
    ac.add_response("list_gateways", {"items": [_gateway()]})
    ac.add_response("list_gateways", {"items": [_gateway()]})
    ac.add_response("list_gateway_targets", {"items": [_target()]})
    ac.add_response("list_memories", {"memories": [_memory()]})
    ac.add_response("list_workload_identities", {"workloadIdentities": [_identity()]})
    ac.add_client_error("list_policy_engines", service_error_code="AccessDeniedException")
    ba.add_response("list_knowledge_bases", {"knowledgeBaseSummaries": []})

    with ac, ba:
        result = _service(bedrock=b, agentcore=a)._fetch_posture()

    assert result.live is True                    # the floor is honest: five did answer
    assert result.categories_measured == 5
    assert result.categories_total == 6
    assert result.note is not None
    assert "1 of 6 categories could not be read" in result.note
    assert "Policy Engines" in result.note        # names the one, not just the count

    denied = next(c for c in result.categories if c.key == "policy-engines")
    assert denied.live is False
    # The category keeps total=0 on the wire because that is the field's type, but the
    # envelope's counts are what tell a consumer not to render it as a measurement. The
    # frontend card renders an em-dash on this arm, never the 0.
    assert denied.total == 0


def test_only_one_readable_category_is_not_a_live_posture_panel():
    """Five denials and one success is the case that motivated the counts. `live` alone
    cannot distinguish it from the full read in the first test."""
    ac = Stubber(a := _client("bedrock-agentcore-control"))
    ba = Stubber(b := _client("bedrock-agent"))
    ac.add_client_error("list_gateways", service_error_code="AccessDeniedException")
    ac.add_client_error("list_gateways", service_error_code="AccessDeniedException")
    ac.add_client_error("list_memories", service_error_code="AccessDeniedException")
    ac.add_response("list_workload_identities", {"workloadIdentities": [_identity()]})
    ac.add_client_error("list_policy_engines", service_error_code="AccessDeniedException")
    ba.add_client_error("list_knowledge_bases", service_error_code="AccessDeniedException")

    with ac, ba:
        result = _service(bedrock=b, agentcore=a)._fetch_posture()

    assert result.live is True
    assert result.categories_measured == 1
    assert result.categories_total == 6
    assert "5 of 6 categories could not be read" in result.note


def test_every_category_denied_is_not_an_empty_account():
    """live=False means nobody could look. The card used to headline this state
    "No AgentCore resources found", which is a measured zero about an inventory AVA was
    denied - so the note must say unavailable, and must not offer a count."""
    ac = Stubber(a := _client("bedrock-agentcore-control"))
    ba = Stubber(b := _client("bedrock-agent"))
    for _ in range(2):
        ac.add_client_error("list_gateways", service_error_code="AccessDeniedException")
    ac.add_client_error("list_memories", service_error_code="AccessDeniedException")
    ac.add_client_error("list_workload_identities", service_error_code="AccessDeniedException")
    ac.add_client_error("list_policy_engines", service_error_code="AccessDeniedException")
    ba.add_client_error("list_knowledge_bases", service_error_code="AccessDeniedException")

    with ac, ba:
        result = _service(bedrock=b, agentcore=a)._fetch_posture()

    assert result.live is False
    assert result.categories_measured == 0
    assert result.categories_total == 6
    assert "unavailable or not permitted" in result.note
    assert "could not be read" not in result.note  # not a partial; nothing was read


def test_a_measured_empty_account_is_distinguishable_from_a_denied_one():
    """Six successful reads that all return nothing is a MEASUREMENT. It must look
    different on the wire from the all-denied case above, or the UI cannot tell them
    apart - full coverage, live, no note, every total zero."""
    ac = Stubber(a := _client("bedrock-agentcore-control"))
    ba = Stubber(b := _client("bedrock-agent"))
    ac.add_response("list_gateways", {"items": []})
    ac.add_response("list_gateways", {"items": []})
    ac.add_response("list_memories", {"memories": []})
    ac.add_response("list_workload_identities", {"workloadIdentities": []})
    ac.add_response("list_policy_engines", {"policyEngines": []})
    ba.add_response("list_knowledge_bases", {"knowledgeBaseSummaries": []})

    with ac, ba:
        result = _service(bedrock=b, agentcore=a)._fetch_posture()

    assert result.live is True
    assert result.categories_measured == 6
    assert result.categories_total == 6
    assert result.note is None
    assert all(c.total == 0 for c in result.categories)
    assert all(c.live for c in result.categories)
