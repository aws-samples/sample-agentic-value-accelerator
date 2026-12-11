"""The twelve-digit AWS account id must not leave the control plane in a deployment body.

`DeploymentResponse.aws_account` published the full account id on three endpoints -
POST /deployments, GET /deployments and GET /deployments/{id} - and it could not be fixed
on the stored model, because `services/pipeline_service.py::_build_codebuild_env_vars`
passes `deployment.aws_account` to CodeBuild as the `AWS_ACCOUNT` environment variable.
Masking the stored field would have silently broken every deploy.

So the fix is a RESPONSE-BOUNDARY split: the internal `Deployment` record keeps the real
twelve digits, `DeploymentResponse` does not carry them.

BOTH HALVES OF THIS MODULE MATTER, AND THE SECOND HALF IS THE LOAD-BEARING ONE. A test
that only checks the response can be made to pass by masking the stored field - which is
the exact mistake that breaks deploys, and it would break them in CodeBuild, far from
here, as a terraform error about an account that is twelve asterisks.
`TestTheDeployPathStillGetsTheRealAccountId` is what stops that "fix".

No real account id appears in this file. The fixtures use 123456789012, which is the
documentation-example id this repo's tests standardise on.
"""

import ast
import inspect
import re

import pytest

import api.routes.deployments as deployments
from models.deployment import (
    Deployment,
    DeploymentResponse,
    DeploymentStatus,
    StatusHistoryEntry,
)
from services.pipeline_service import PipelineService

# The same shape `core.security_utils._ACCOUNT_ID` masks: a twelve-digit run that is not
# part of a longer number. Deliberately re-stated rather than imported, so weakening the
# production pattern cannot also weaken this assertion.
TWELVE_DIGITS = re.compile(r"(?<!\d)\d{12}(?!\d)")

ACCOUNT = "123456789012"
TARGET_ACCOUNT = "123456789012"

# Every field on the record that can hold account-derived data is populated, so a response
# that comes back clean is clean because it was masked and not because the fixture was
# empty. An all-None fixture would make this test vacuous.
EXECUTION_ARN = f"arn:aws:states:us-east-2:{ACCOUNT}:execution:ava-deploy:run-7"
TARGET_ROLE_ARN = f"arn:aws:iam::{TARGET_ACCOUNT}:role/ava-cross-account"


def _record() -> Deployment:
    return Deployment(
        deployment_id="d-1",
        deployment_name="claims-1",
        template_id="foundry-claims",
        iac_type="terraform",
        aws_account=ACCOUNT,
        aws_region="us-east-2",
        s3_bucket="fsi-foundry-claims-0101010101",
        s3_key="bundles/claims-1.zip",
        status=DeploymentStatus.DEPLOYED,
        status_history=[
            StatusHistoryEntry(status="pending", timestamp="2026-10-23T00:00:00", message="created"),
        ],
        execution_arn=EXECUTION_ARN,
        build_id="ava-deploy:abc-123",
        outputs={"ui_url": "https://app.example.invalid/claims"},
        target_account_id=TARGET_ACCOUNT,
        target_role_arn=TARGET_ROLE_ARN,
        created_by="operator@example.invalid",
    )


class _FakeSvc:
    """Stands in for DeploymentService. Returns the record above, unmasked, as the real
    service does - the service layer is not where the mask belongs."""

    def __init__(self, record: Deployment):
        self.record = record

    def get_deployment(self, deployment_id: str):
        return self.record

    def list_deployments(self, status=None, template_id=None):
        return [self.record]


@pytest.fixture()
def svc(monkeypatch) -> _FakeSvc:
    fake = _FakeSvc(_record())
    monkeypatch.setattr(deployments, "get_deploy_svc", lambda: fake)
    return fake


def _assert_no_account_id(payload: str, endpoint: str) -> None:
    found = TWELVE_DIGITS.findall(payload)
    assert not found, (
        f"{endpoint} published {len(found)} twelve-digit run(s). The value is withheld "
        f"here on purpose - run the endpoint to see it. Field(s) carrying it are in: "
        f"{payload[:400]}"
    )


# --- the three responses ---------------------------------------------------------------


def test_get_deployment_by_id_publishes_no_account_id(svc):
    """GET /deployments/{id}."""
    resp = deployments.get_deployment("d-1")

    assert isinstance(resp, DeploymentResponse)
    _assert_no_account_id(resp.model_dump_json(), "GET /deployments/{id}")
    # Positively: the field is present and masked, not quietly dropped. A missing field
    # and a masked one are different contracts and the frontend renders them differently.
    assert resp.aws_account == "************"


def test_list_deployments_publishes_no_account_id(svc):
    """GET /deployments. The list path is separate code (`[DeploymentResponse(**d.dict())
    for d in ...]`), so it gets its own assertion rather than being assumed from the
    single-record path."""
    resp = deployments.list_deployments()

    assert len(resp) == 1
    body = "".join(r.model_dump_json() for r in resp)
    _assert_no_account_id(body, "GET /deployments")
    assert resp[0].aws_account == "************"


def test_the_create_response_publishes_no_account_id():
    """POST /deployments.

    Asserted against the model rather than by driving the handler: POST /deployments
    consults the approval-policy engine, packages a bundle to S3 and starts a Step
    Functions execution before it returns, and stubbing all of that would test the stubs.
    What it returns is `DeploymentResponse(**deployment.dict())` - this is that exact
    expression, applied to a record holding a real-shaped account id. The companion test
    below pins that the three handlers really do all return through this model, which is
    what makes this substitution honest rather than convenient.
    """
    resp = DeploymentResponse(**_record().dict())

    _assert_no_account_id(resp.model_dump_json(), "POST /deployments")
    assert resp.aws_account == "************"


def test_all_three_endpoints_return_through_the_masking_model():
    """The floor under the test above, and the guard against a fourth endpoint.

    Walks the route module's AST and requires that every handler decorated with one of the
    three routes returns a `DeploymentResponse(...)` construction. If someone adds a route
    that assembles a dict by hand - the way `GET /deployments/{id}/status` already does -
    the mask does not apply to it and this fails.
    """
    tree = ast.parse(inspect.getsource(deployments))
    wanted = {
        ("post", ""): None,
        ("get", ""): None,
        ("get", "/{deployment_id}"): None,
    }

    for node in ast.walk(tree):
        if not isinstance(node, ast.FunctionDef):
            continue
        for dec in node.decorator_list:
            if not (isinstance(dec, ast.Call) and isinstance(dec.func, ast.Attribute)):
                continue
            if not (isinstance(dec.func.value, ast.Name) and dec.func.value.id == "router"):
                continue
            method = dec.func.attr
            path = dec.args[0].value if dec.args and isinstance(dec.args[0], ast.Constant) else None
            if (method, path) in wanted:
                wanted[(method, path)] = node

    missing = [k for k, v in wanted.items() if v is None]
    assert not missing, f"route(s) not found in the module - renamed or moved? {missing}"

    for key, func in wanted.items():
        returns = [
            n for n in ast.walk(func)
            if isinstance(n, ast.Return) and n.value is not None
        ]
        constructs = [
            n for n in returns
            if _mentions_deployment_response(n)
        ]
        assert constructs, (
            f"{key[0].upper()} /deployments{key[1]} does not return a DeploymentResponse. "
            "If it now returns a hand-built dict, the response-boundary mask does not "
            "apply to it and the account id is published again."
        )


def _mentions_deployment_response(node: ast.AST) -> bool:
    return any(
        isinstance(n, ast.Name) and n.id == "DeploymentResponse"
        for n in ast.walk(node)
    )


# --- the sibling fields at the same boundary -------------------------------------------


def test_the_other_account_derived_fields_are_masked_too(svc):
    """`execution_arn`, `target_account_id` and `target_role_arn` sit in the same body and
    carry the same twelve digits. Masking only `aws_account` would have left the response
    leaking and would have made the assertions above pass for the wrong reason."""
    resp = deployments.get_deployment("d-1")

    assert resp.target_account_id == "************"
    # `mask_arn` reduces to the resource tail. Non-empty is the contract the two known
    # consumers depend on: both test presence only (`execution_arn != null` in
    # DeploymentDetail.tsx, `if (result.execution_arn)` in DeploymentCreate.tsx).
    assert resp.execution_arn == "run-7"
    assert resp.target_role_arn == "ava-cross-account"
    assert "arn:aws" not in resp.model_dump_json()


def test_an_unresolved_account_is_null_not_a_placeholder():
    """An unmeasured input is EXCLUDED, never defaulted. `Deployment.aws_account` defaults
    to the literal "unknown"; the response reports `None`. A placeholder that reads like a
    real account - or a zero-filled one - is worse than an absent field, because a client
    cannot tell it apart from a measured value."""
    record = Deployment(
        deployment_name="n", template_id="t", iac_type="terraform", aws_region="us-east-2",
    )
    assert record.aws_account == "unknown", "the stored default moved; update this test"

    resp = DeploymentResponse(**record.dict())
    assert resp.aws_account is None
    assert resp.target_account_id is None
    assert resp.execution_arn is None


def test_masking_is_idempotent_across_a_round_trip():
    """A response re-validated from its own dump must not be masked twice. `mask_account_id`
    is length-preserving, so a second pass over `************` is a no-op - pinned because
    FastAPI re-validates a `response_model` and a non-idempotent mask would corrupt it."""
    once = DeploymentResponse(**_record().dict())
    twice = DeploymentResponse(**once.model_dump())

    assert twice.aws_account == once.aws_account == "************"
    assert twice.execution_arn == once.execution_arn == "run-7"


# --- the half that stops a "fix" that breaks deploys -----------------------------------


class TestTheDeployPathStillGetsTheRealAccountId:
    """The internal record is NOT masked, and the deploy path reads the internal record.

    This is the constraint that forced the mask to live on the response model. If these
    fail, deploys are broken even though the leak test above still passes.
    """

    def test_the_stored_record_keeps_the_full_account_id(self):
        record = _record()
        assert record.aws_account == ACCOUNT
        assert TWELVE_DIGITS.search(record.aws_account)

    def test_codebuild_receives_the_real_account_id(self):
        """`pipeline_service.py::_build_codebuild_env_vars` - the caller named in the
        finding. The value it hands CodeBuild must be the twelve digits, not the mask."""
        env = PipelineService._build_codebuild_env_vars(_record())
        env_map = {e["name"]: e["value"] for e in env}

        assert env_map["AWS_ACCOUNT"] == ACCOUNT
        assert "*" not in env_map["AWS_ACCOUNT"], (
            "CodeBuild was handed a masked account id. Terraform would fail in the build, "
            "not here, with an error about an account of twelve asterisks."
        )
        assert env_map["AWS_REGION"] == "us-east-2"

    def test_the_step_functions_input_keeps_the_cross_account_target(self):
        """The other two masked fields have an internal reader as well:
        `target_account_id` and `target_role_arn` go into the execution input and from
        there to `sts assume-role` in the cross-account deploy script."""
        svc = PipelineService.__new__(PipelineService)  # no __init__: it builds a boto3 client
        job = {"name": "onboarding", "incoming_event": None, "outgoing_event": None}

        sfn_input = svc._build_execution_input(_record(), job, action="deploy")

        assert sfn_input["target_account_id"] == TARGET_ACCOUNT
        assert sfn_input["target_role_arn"] == TARGET_ROLE_ARN

    def test_the_response_and_the_record_disagree_and_that_is_the_design(self):
        """Stated as its own assertion because the whole change is this one inequality. A
        future refactor that makes the response echo the record - in either direction -
        either re-publishes the account id or breaks the build."""
        record = _record()
        resp = DeploymentResponse(**record.dict())

        assert resp.aws_account != record.aws_account
        assert TWELVE_DIGITS.search(record.aws_account)
        assert not TWELVE_DIGITS.search(resp.model_dump_json())
