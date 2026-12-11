"""The deploy path WRITES the agent-to-use-case resource tag.

WHY THIS FILE EXISTS
--------------------
Two Govern surfaces have always READ `ava:use-case-id` off a deployed agent -
`govern_fleet_service._use_case_from_tags` and
`govern_agentcore_service._classify_scope_tags` - and until this change nothing in the
platform wrote it. The observable consequence was not a missing feature but a WRONG
NUMBER under a Live badge: `FleetSummary.not_in_inventory` (the shadow-A.I. count) was
permanently equal to `total`, measured live at 0 of 38 agents in inventory. A reader with
no writer reports "no agent is in the inventory" with full confidence.

So the properties pinned here are the ones that would let that regress silently:

1. The tag IS written, with the key taken from the imported constant and the value taken
   from `deployment.scope_use_case_id`, for every output key that can actually carry an
   AgentCore runtime ARN.
2. The key is `core.use_case_scope.AGENT_USE_CASE_TAG` - asserted against the constant,
   never against a literal. A second spelling of this key was already a shipped bug on
   this branch: one surface read `ava:use-case` and the other `ava:use-case-id`, so a tag
   written to satisfy either was invisible to the other. A test that hardcoded the string
   would keep passing through exactly that divergence.
3. What is written is what the Govern readers resolve. This is the end-to-end property the
   whole change exists for, and it is cheap to assert because both readers are pure
   functions of a tag map.
4. It is SKIPPED, with no AWS call at all, when there is no declared use case or no
   AgentCore runtime to tag. Both are real states. In particular, nothing is invented from
   the template slug - a slug can be claimed by zero or two registered use cases.
5. A tagging failure NEVER fails the deploy. The deploy is already complete when this
   runs, so a tagging problem must not retroactively turn a successful deploy into a
   failed one. It has to be a warning, and the warning must not leak the account id.
   CORRECTED 2026-10-26: this used to say the grant was missing and that the failure
   path was "the path that will execute in production". Both halves are now wrong -
   `bedrock-agentcore:TagResource` is granted by `ecs_task_bedrock_agentcore` and
   `ecs_task_agent_tagging` in infrastructure/modules/ecs/main.tf, and by Sid
   `ScopeAttributionTagWrite` in the Govern role's opt-in write policy. The success path
   is the expected one, and the GRANT is the whole reason: a call that is permitted is
   the default branch. The failure branches below are still asserted, because they are
   still reachable (wrong region, deleted runtime, throttle) - just no longer the default.

   THE CORROBORATION THAT USED TO SIT BESIDE THAT SENTENCE IS WITHDRAWN, AND THE
   SENTENCE STILL STANDS. This read "The success path is the expected one; 30 of 38
   agents on the reference estate carry the tag". RE-MEASURED 2026-11-29 in us-east-1 by
   paginating `bedrock-agentcore-control:ListAgentRuntimes` and calling
   `ListTagsForResource` on every runtime: 55 runtimes, 0 carrying `ava:use-case-id`, 0
   tag reads denied or errored - a MEASURED ZERO rather than a gap in the read, so the
   count is not a floor. The 30-of-38 reading was real when taken (2026-10-26: 23 of 31
   AgentCore runtimes plus 7 of 7 classic Bedrock agents).

   READ THE TWO CLAUSES SEPARATELY, because collapsing them is how this gets re-broken.
   "The success path is the expected one" is a claim about the IAM GRANT, and it is
   verified against the three IaC sites named above. "30 of 38 carry the tag" was a claim
   about the ESTATE, and it was only ever corroboration. A 0-of-55 estate does NOT show
   the write path fails: the runtimes read on 2026-11-29 are not the ones read on
   2026-10-26 - they were recreated in between - and most were never deployed through
   this code path at all, so they had no opportunity to be tagged by it. If you want to
   know whether the write still works, assert it here (these tests do) or tag a runtime
   and read it back; an untagged estate cannot answer the question either way.
"""

import inspect
from unittest.mock import MagicMock, patch

import pytest
from botocore.exceptions import BotoCoreError, ClientError, UnknownServiceError

import services.deployment_service as deployment_service
from core.use_case_scope import AGENT_USE_CASE_TAG
from models.deployment import Deployment, DeploymentStatus

VALID_UC = "uc-a1b2c3d4e5"

# A real-shaped AgentCore runtime ARN. The account id is the AWS-documented example value
# and is used here precisely so the masking assertions have something to look for.
ACCOUNT = "123456789012"
RUNTIME_ARN = f"arn:aws:bedrock-agentcore:us-east-2:{ACCOUNT}:runtime/kyc_banking_lg-AbC123"

# Every output key that can carry that ARN, each traced to the IaC that writes it:
#   runtime_arn           - templates/*/iac/terraform/outputs.tf (the Foundry deploy path)
#   agentcore_runtime_arn - service_approval/*/outputs.tf, and buildspec.yml:277
#   agent_runtime_arn     - the alias deployment_service._auto_publish_as_agent and
#                           api/routes/evaluations.py already accept
ARN_OUTPUT_KEYS = ["runtime_arn", "agentcore_runtime_arn", "agent_runtime_arn"]


# --- helpers ----------------------------------------------------------------------------


def _svc(region: str = "us-east-1") -> deployment_service.DeploymentService:
    """A DeploymentService whose boto3 resource/table are mocks, so no AWS is touched.

    `region` is deliberately NOT the region in RUNTIME_ARN: the control plane's table
    region and the deployed runtime's region are different facts, and conflating them is
    how a tag write lands in the wrong region and is swallowed as a warning.

    PATCHED ON `aws_clients`, NOT ON `boto3`. The service builds its clients through
    core.aws_clients so it can run under the scoped least-privilege role; patching
    `deployment_service.boto3` no longer intercepts anything, and the failure mode is
    nasty rather than loud - the mock simply never records a call while the REAL client
    is constructed and the real AWS call is attempted. Same reason as the note in
    tests/test_govern_agentcore_trace_fidelity.py.
    """
    with patch.object(deployment_service, "aws_clients", MagicMock()):
        return deployment_service.DeploymentService(table_name="t-deployments", region=region)


def _deployment(**kwargs) -> Deployment:
    base = {
        "deployment_name": "kyc-1",
        "template_id": "foundry-kyc_banking",
        "iac_type": "terraform",
        "aws_region": "us-east-2",
    }
    base.update(kwargs)
    return Deployment(**base)


def _run_tag(deployment, svc_region: str = "us-east-1", tag_error: Exception | None = None,
             client_error: Exception | None = None):
    """Call _tag_runtime_with_use_case with the client factory mocked.

    Returns (core.aws_clients mock, client mock). The factory is `aws_clients.client`,
    which takes the region POSITIONALLY - `aws_clients.client(service, region, ...)` -
    so the region assertions below read `call_args.args[1]`, not a `region_name` kwarg.
    That is not incidental: `region` is positional in that helper precisely so a caller
    cannot omit it, which is the one tier mistake core/region_config.py cannot detect
    after the fact.
    """
    svc = _svc(svc_region)
    fake_clients = MagicMock()
    client = fake_clients.client.return_value
    if tag_error is not None:
        client.tag_resource.side_effect = tag_error
    if client_error is not None:
        fake_clients.client.side_effect = client_error
    with patch.object(deployment_service, "aws_clients", fake_clients):
        svc._tag_runtime_with_use_case(deployment)
    return fake_clients, client


def _tags_written(client) -> dict:
    assert client.tag_resource.call_count == 1, (
        f"expected exactly one tag_resource call, got {client.tag_resource.call_count}"
    )
    return client.tag_resource.call_args.kwargs["tags"]


def _client_error(code: str = "AccessDeniedException") -> ClientError:
    """A ClientError shaped like the real one, account id and caller ARN included.

    botocore's message template copies AWS's own text verbatim, which for an AccessDenied
    on TagResource is "User: <caller arn> is not authorized to perform: ... on resource:
    <target arn>" - i.e. the account id twice. That is what the masking test looks for.
    """
    return ClientError(
        {
            "Error": {
                "Code": code,
                "Message": (
                    f"User: arn:aws:sts::{ACCOUNT}:assumed-role/fsi-control-plane-ecs-task/"
                    "abc is not authorized to perform: bedrock-agentcore:TagResource on "
                    f"resource: {RUNTIME_ARN}"
                ),
            }
        },
        "TagResource",
    )


# --- 1. the tag is written, with the right key and value --------------------------------


@pytest.mark.parametrize("arn_key", ARN_OUTPUT_KEYS)
def test_tag_is_written_for_every_real_arn_output_key(arn_key):
    """Each of these three spellings is produced by IaC in this repo. Reading only one of
    them would leave the deploys that emit the others untagged - and `runtime_arn`, the one
    every Foundry template emits, is exactly the spelling `_auto_publish_as_agent` misses."""
    _, client = _run_tag(_deployment(scope_use_case_id=VALID_UC, outputs={arn_key: RUNTIME_ARN}))
    assert client.tag_resource.call_args.kwargs["resourceArn"] == RUNTIME_ARN
    assert _tags_written(client) == {AGENT_USE_CASE_TAG: VALID_UC}


def test_the_key_is_the_imported_constant_not_a_literal():
    """Asserted against the constant, so a rename of AGENT_USE_CASE_TAG moves this test
    with it rather than leaving a test that passes while the writer and the readers have
    silently diverged. The readers import the same constant."""
    _, client = _run_tag(
        _deployment(scope_use_case_id=VALID_UC, outputs={"runtime_arn": RUNTIME_ARN})
    )
    written_key = next(iter(_tags_written(client)))
    assert written_key == AGENT_USE_CASE_TAG
    assert written_key is AGENT_USE_CASE_TAG


def test_the_writer_module_does_not_spell_the_key_out():
    """Structural, and it is the one that would have caught the original bug: the failure
    mode was a SECOND spelling of the key, not a missing one."""
    src = inspect.getsource(deployment_service)
    assert "ava:use-case" not in src, "the tag key must come from core.use_case_scope only"
    assert "from core.use_case_scope import AGENT_USE_CASE_TAG" in src


def test_the_constant_is_still_the_single_definition():
    """models/govern_agentcore.py re-exports it as SCOPE_TAG_KEY; govern_agentcore_service
    compares against that name. If the two ever become separate literals, a tag written
    here is invisible to one of the two readers - which is the bug this branch fixed."""
    from models.govern_agentcore import SCOPE_TAG_KEY

    assert SCOPE_TAG_KEY is AGENT_USE_CASE_TAG


# --- 2. what is written is what Govern reads --------------------------------------------


def test_the_written_tag_resolves_through_the_fleet_reader():
    """The fleet surface now reads through the SHARED classifier.

    `GovernFleetService._use_case_from_tags` is gone. It returned a bare
    `Optional[str]`, which is why this test could only ever assert the id: the shape had
    no room to say whether the read had happened at all, and that missing distinction is
    what let a DENIED tag read be counted as an untagged agent. The fleet service now
    stamps a full `ScopeTagReading` from `core.use_case_scope.classify_scope_tags`, so
    this asserts the reading the fleet actually stores.
    """
    from core.use_case_scope import classify_scope_tags

    _, client = _run_tag(
        _deployment(scope_use_case_id=VALID_UC, outputs={"runtime_arn": RUNTIME_ARN})
    )
    reading = classify_scope_tags(_tags_written(client))
    assert reading.use_case_id == VALID_UC
    assert reading.live is True


def test_the_written_tag_resolves_through_the_agentcore_reader():
    """Still asserted via the service's own name, which is now an ALIAS.

    The point of this test was that two independent readers agreed. They are now one
    function, so agreement is structural rather than tested - but the alias is asserted
    below so a future edit that re-forks them is caught here.
    """
    from services.govern_agentcore_service import _classify_scope_tags

    _, client = _run_tag(
        _deployment(scope_use_case_id=VALID_UC, outputs={"runtime_arn": RUNTIME_ARN})
    )
    reading = _classify_scope_tags(_tags_written(client))
    assert reading.use_case_id == VALID_UC
    assert reading.live is True


def test_both_surfaces_read_through_one_classifier():
    """The two readers this file was written to keep in step are now ONE.

    Pinned because the duplication was not harmless: the fleet copy could not express a
    failed read, so it reported a permission error as a measured absence. If either name
    stops resolving to `core.use_case_scope.classify_scope_tags`, the second
    implementation is back and so is the defect.
    """
    from core.use_case_scope import classify_scope_tags
    from services import govern_fleet_service
    from services.govern_agentcore_service import _classify_scope_tags

    assert _classify_scope_tags is classify_scope_tags
    # The fleet service reaches the same function by importing it directly.
    assert govern_fleet_service.classify_scope_tags is classify_scope_tags
    assert not hasattr(
        govern_fleet_service.GovernFleetService, "_use_case_from_tags"
    ), "the weaker Optional[str] reader must not come back"


def test_an_untagged_runtime_still_reads_as_unattributed_not_as_attributed():
    """The other half of the round trip: the readers must not start seeing attribution
    where none was written. Without this, a reader bug could make the writer look correct.

    Now also asserts `live is True` - the half the old `Optional[str]` reader could not
    express. An untagged runtime is a MEASURED absence, and it has to stay
    distinguishable from the denied read covered in test_govern_fleet_scope_buckets.py.
    """
    from core.use_case_scope import classify_scope_tags

    reading = classify_scope_tags({"team": "fsi"})
    assert reading.use_case_id is None
    assert reading.live is True


# --- 3. the client, the resource and the region -----------------------------------------


def test_the_call_targets_bedrock_agentcore_control():
    """The same API the two readers use. A different client would write a tag nothing reads."""
    fake_boto3, client = _run_tag(
        _deployment(scope_use_case_id=VALID_UC, outputs={"runtime_arn": RUNTIME_ARN})
    )
    assert fake_boto3.client.call_args.args[0] == "bedrock-agentcore-control"
    assert client.tag_resource.call_args.kwargs["resourceArn"] == RUNTIME_ARN


def test_the_region_comes_from_the_arn_not_from_the_control_plane():
    """RUNTIME_ARN is in us-east-2 while the service was built for us-east-1. Tagging in the
    control plane's region would raise ResourceNotFoundException, which this code swallows
    as a warning by design - so the tag would silently never be written."""
    fake_boto3, _ = _run_tag(
        _deployment(scope_use_case_id=VALID_UC, outputs={"runtime_arn": RUNTIME_ARN}),
        svc_region="us-east-1",
    )
    assert fake_boto3.client.call_args.args[1] == "us-east-2"


def test_a_regionless_arn_falls_back_to_the_deployments_region():
    arn = f"arn:aws:bedrock-agentcore::{ACCOUNT}:runtime/x-1"
    fake_boto3, _ = _run_tag(
        _deployment(scope_use_case_id=VALID_UC, aws_region="eu-west-1", outputs={"runtime_arn": arn}),
        svc_region="us-east-1",
    )
    assert fake_boto3.client.call_args.args[1] == "eu-west-1"


# --- 4. skipped, silently, when there is nothing to assert ------------------------------


def test_no_aws_call_at_all_when_there_is_no_declared_use_case():
    """A deployment with no declared use case is a real state, not an error - and nothing
    may be inferred from template_id="foundry-<slug>", because a slug can be claimed by
    zero or two registered use cases."""
    fake_boto3, client = _run_tag(_deployment(outputs={"runtime_arn": RUNTIME_ARN}))
    assert fake_boto3.client.call_count == 0
    assert client.tag_resource.call_count == 0


@pytest.mark.parametrize("outputs", [
    {},                                        # nothing captured
    {"ui_url": "https://example.net/app"},     # a web-app deploy: no runtime exists
    {"runtime_arn": ""},                       # key present, empty
    {"runtime_arn": "   "},
    {"runtime_arn": "kyc_banking_lg-AbC123"},  # a bare id, not an ARN
    {"runtime_id": "kyc_banking_lg-AbC123"},   # the id output, not the ARN output
])
def test_no_aws_call_when_there_is_no_runtime_arn_to_tag(outputs):
    fake_boto3, client = _run_tag(_deployment(scope_use_case_id=VALID_UC, outputs=outputs))
    assert fake_boto3.client.call_count == 0
    assert client.tag_resource.call_count == 0


@pytest.mark.parametrize("arn", [
    f"arn:aws:lambda:us-east-2:{ACCOUNT}:function:kyc-handler",
    f"arn:aws:bedrock:us-east-2:{ACCOUNT}:agent/ABCDEFGHIJ",
    f"arn:aws:states:us-east-2:{ACCOUNT}:stateMachine:deploy",
])
def test_an_arn_from_another_service_is_never_tagged(arn):
    """The ARN comes out of a free-form outputs map. Tagging a resource of another service
    with bedrock-agentcore-control is a silent mis-attribution, not a visible failure."""
    fake_boto3, client = _run_tag(_deployment(scope_use_case_id=VALID_UC, outputs={"runtime_arn": arn}))
    assert fake_boto3.client.call_count == 0
    assert client.tag_resource.call_count == 0


# --- 5. best effort: nothing here may fail a deploy -------------------------------------


@pytest.mark.parametrize("error", [
    _client_error("AccessDeniedException"),
    _client_error("ResourceNotFoundException"),
    _client_error("ThrottlingException"),
    _client_error("ValidationException"),
    BotoCoreError(),
])
def test_a_tagging_failure_does_not_propagate(error):
    """Each of these is reachable even though TagResource IS granted (see the module
    docstring): ResourceNotFoundException when the ARN's region is not the runtime's,
    ThrottlingException under a fan-out, ValidationException on a malformed ARN, and
    AccessDenied on a deployment that has not opted into the write policy."""
    _run_tag(_deployment(scope_use_case_id=VALID_UC, outputs={"runtime_arn": RUNTIME_ARN}),
             tag_error=error)


def test_a_client_construction_failure_does_not_propagate():
    """boto3.client() is inside the try for a reason: an older botocore in the image raises
    UnknownServiceError (a BotoCoreError) for a preview namespace before any call is made."""
    _run_tag(
        _deployment(scope_use_case_id=VALID_UC, outputs={"runtime_arn": RUNTIME_ARN}),
        client_error=UnknownServiceError(
            service_name="bedrock-agentcore-control", known_service_names="bedrock"
        ),
    )


def test_the_failure_warning_names_the_cause_without_leaking_the_account(caplog):
    with caplog.at_level("WARNING"):
        _run_tag(_deployment(scope_use_case_id=VALID_UC, outputs={"runtime_arn": RUNTIME_ARN}),
                 tag_error=_client_error("AccessDeniedException"))
    text = caplog.text
    assert "AccessDeniedException" in text, "the operator has to be able to tell IAM from a typo"
    assert "TagResource" in text
    assert ACCOUNT not in text, "the repo's masking rule: no account id, in responses or logs"
    assert RUNTIME_ARN not in text


# --- 6. wired into the DEPLOYED transition ----------------------------------------------


def _update_to_deployed(deployment, tag_error=None):
    """Drive update_status(DEPLOYED) with everything but the tag write stubbed out.

    _provision_gateway and _auto_publish_as_agent are patched rather than left to run
    against mocks: _provision_gateway polls get_gateway for 60s against a MagicMock status
    that is never READY, and _auto_publish_as_agent reaches the registry client.
    """
    svc = _svc("us-east-1")
    svc.table = MagicMock()
    # `aws_clients`, not `boto3` - see _svc. Patching the wrong one here recorded nothing
    # on the mock AND let the real TagResource call fire against the live account.
    fake_clients = MagicMock()
    client = fake_clients.client.return_value
    if tag_error is not None:
        client.tag_resource.side_effect = tag_error
    with patch.object(deployment_service, "aws_clients", fake_clients), \
         patch.object(svc, "get_deployment", return_value=deployment), \
         patch.object(svc, "_provision_gateway", MagicMock()), \
         patch.object(svc, "_auto_publish_as_agent", MagicMock()):
        result = svc.update_status(
            deployment.deployment_id, DeploymentStatus.DEPLOYED, "ok",
            outputs={"runtime_arn": RUNTIME_ARN},
        )
    return result, svc, client


def test_the_deployed_transition_writes_the_tag():
    deployment = _deployment(scope_use_case_id=VALID_UC, status=DeploymentStatus.VERIFYING)
    result, svc, client = _update_to_deployed(deployment)
    assert _tags_written(client) == {AGENT_USE_CASE_TAG: VALID_UC}
    assert result.status == DeploymentStatus.DEPLOYED
    assert svc.table.put_item.call_count == 1


def test_a_tagging_failure_leaves_the_deployment_reported_as_deployed():
    """The deploy is already finished when this runs. A swallowed tag failure must leave the
    record, the status history and the persisted item exactly as a successful deploy's."""
    deployment = _deployment(scope_use_case_id=VALID_UC, status=DeploymentStatus.VERIFYING)
    result, svc, _ = _update_to_deployed(deployment, tag_error=_client_error())
    assert result.status == DeploymentStatus.DEPLOYED
    assert result.error_message is None
    assert result.failed_stage is None
    assert svc.table.put_item.call_count == 1
    assert svc.table.put_item.call_args.kwargs["Item"]["status"] == DeploymentStatus.DEPLOYED


def test_the_tag_write_is_a_sibling_of_the_registry_publish_not_nested_in_it():
    """Structural, and load-bearing. If the tag write lived inside
    _auto_publish_as_agent's try block, a registry outage or a policy-engine denial would
    skip it - leaving the agent untagged, i.e. indistinguishable from shadow A.I., because
    an unrelated service was down."""
    src = inspect.getsource(deployment_service.DeploymentService.update_status)
    assert "self._tag_runtime_with_use_case(deployment)" in src
    publish_src = inspect.getsource(deployment_service.DeploymentService._auto_publish_as_agent)
    assert "_tag_runtime_with_use_case" not in publish_src


def test_the_non_deployed_transitions_do_not_tag():
    """Only a DEPLOYED transition has a runtime to attribute. Tagging on FAILED would
    attribute a use case to a resource that may not exist."""
    deployment = _deployment(scope_use_case_id=VALID_UC, status=DeploymentStatus.VERIFYING,
                             outputs={"runtime_arn": RUNTIME_ARN})
    svc = _svc("us-east-1")
    svc.table = MagicMock()
    fake_clients = MagicMock()
    with patch.object(deployment_service, "aws_clients", fake_clients), \
         patch.object(svc, "get_deployment", return_value=deployment):
        svc.update_status(deployment.deployment_id, DeploymentStatus.FAILED, "boom")
    assert fake_clients.client.return_value.tag_resource.call_count == 0
