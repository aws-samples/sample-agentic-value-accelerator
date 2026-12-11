"""A deployment record's scope anchor: validation, sparse promotion, and no inference.

Three properties, each guarding a distinct way this join can go wrong.

1. `scope_use_case_id` only ever holds a `uc-<10 hex>` registered-use-case id. The
   interesting rejections are the ones that *look* plausible: a Foundry slug
   ("kyc_banking"), a template id ("foundry-kyc_banking"), a truncated id. All three are
   real tokens that live next to this field in the same request, and any of them stored
   here would produce a join key that matches nothing while reading as attributed.

2. The attribute is SPARSE in DynamoDB - present with a value, or absent. Never NULL and
   never "". `Deployment.dict()` emits None for an unset Optional and boto3 serialises
   that as a NULL, so this needs an explicit strip; once a GSI is keyed on the attribute
   a NULL key value makes DynamoDB reject the whole PutItem, which would turn an
   unrelated deploy into a 500. The strip lives in `_to_item` rather than at each
   put_item, because route code calls `svc._to_item(...)` directly at nine sites across
   four modules on top of the five put_item calls inside the service.

3. Nothing infers the anchor. `use_case_name`/`template_id` carry a Foundry slug, which is
   a different namespace with different cardinality - a slug can be claimed by zero or
   two registered use cases. Deriving an anchor from it would silently move this
   deployment's spend onto some other initiative's dashboard, so a caller that does not
   supply one gets None, and `parameters["USE_CASE_ID"]` (the slug plumbing that feeds
   LiteLLM's metadata attribution) is left exactly as it was.
"""

import asyncio
import inspect
from unittest.mock import MagicMock, patch

import pytest
from pydantic import ValidationError

import api.routes.applications as applications
import services.deployment_service as deployment_service
from models.deployment import (
    Deployment,
    DeploymentCreate,
    DeploymentResponse,
    DeploymentStatus,
    normalize_scope_use_case_id,
)

VALID_UC = "uc-a1b2c3d4e5"
OTHER_UC = "uc-f6a7b8c9d0"

# Tokens that are NOT a scope anchor but travel in the same request. Each one is a real
# value from a real field, not a made-up string: the slug from use_case_name, the
# template_id built from it, an id one char short, an id one char long, and a non-hex
# character in the hex run.
NOT_AN_ANCHOR = [
    "kyc_banking",
    "foundry-kyc_banking",
    "uc-a1b2c3d4e",
    "uc-a1b2c3d4e5f",
    "uc-a1b2c3d4g5",
    "uc-",
    "uc",
    "USECASE#uc-a1b2c3d4e5",
    "bc-a1b2c3d4e5",
]


# --- 1. validation ----------------------------------------------------------------------


@pytest.mark.parametrize("model", [Deployment, DeploymentCreate])
def test_valid_uc_id_is_accepted(model):
    kwargs = {"deployment_name": "d", "template_id": "t", "iac_type": "terraform"}
    assert model(scope_use_case_id=VALID_UC, **kwargs).scope_use_case_id == VALID_UC


@pytest.mark.parametrize("model", [Deployment, DeploymentCreate])
@pytest.mark.parametrize("raw", ["  uc-A1B2C3D4E5  ", "UC-A1B2C3D4E5", "uc-a1b2c3d4e5\n"])
def test_case_and_whitespace_are_normalised_not_rejected(model, raw):
    """A path param or a pasted id must arrive usable, and must be stored lowercase -
    `pk = USECASE#<id>` is an exact-match lookup."""
    kwargs = {"deployment_name": "d", "template_id": "t", "iac_type": "terraform"}
    assert model(scope_use_case_id=raw, **kwargs).scope_use_case_id == VALID_UC


@pytest.mark.parametrize("model", [Deployment, DeploymentCreate])
@pytest.mark.parametrize("blank", [None, "", "   ", "\t\n"])
def test_absent_or_blank_collapses_to_none(model, blank):
    kwargs = {"deployment_name": "d", "template_id": "t", "iac_type": "terraform"}
    assert model(scope_use_case_id=blank, **kwargs).scope_use_case_id is None


def test_field_defaults_to_none_when_not_supplied():
    assert DeploymentCreate(deployment_name="d", template_id="t", iac_type="terraform").scope_use_case_id is None
    assert Deployment().scope_use_case_id is None


@pytest.mark.parametrize("model", [Deployment, DeploymentCreate])
@pytest.mark.parametrize("bad", NOT_AN_ANCHOR)
def test_non_anchor_tokens_are_rejected_not_silently_dropped(model, bad):
    """Rejection, not coercion to None.

    Dropping a malformed anchor would make the record read as *unattributed* while the
    caller believed it was attributed - a claim about this deployment that nothing
    measured. A 422 is recoverable; a silently unscoped row is not detectable.
    """
    kwargs = {"deployment_name": "d", "template_id": "t", "iac_type": "terraform"}
    with pytest.raises(ValidationError):
        model(scope_use_case_id=bad, **kwargs)


@pytest.mark.parametrize("bad", [123, 4.5, True, ["uc-a1b2c3d4e5"], {"id": VALID_UC}])
def test_non_string_input_is_rejected(bad):
    with pytest.raises(ValidationError):
        DeploymentCreate(deployment_name="d", template_id="t", iac_type="terraform", scope_use_case_id=bad)


def test_normalizer_error_message_names_the_required_shape():
    """The operator has to be able to tell a typo from a slug-in-the-wrong-field."""
    with pytest.raises(ValueError) as exc:
        normalize_scope_use_case_id("kyc_banking")
    msg = str(exc.value)
    assert "uc-" in msg and "hex" in msg


@pytest.mark.parametrize("model", [applications.FoundryDeployRequest, applications.FoundryDeployFromGitRequest])
def test_foundry_request_models_validate_the_anchor_themselves(model):
    """DeploymentCreate is built *inside* the handler, so a malformed anchor that only the
    model caught would surface as an unhandled ValidationError (500). The request body has
    to reject it first, which is what turns it into a 422 naming the field."""
    kwargs = {"deployment_name": "d", "use_case_name": "kyc_banking", "codecommit_repo": "r"}
    kwargs = {k: v for k, v in kwargs.items() if k in model.model_fields}

    assert model(scope_use_case_id=VALID_UC, **kwargs).scope_use_case_id == VALID_UC
    assert model(**kwargs).scope_use_case_id is None
    with pytest.raises(ValidationError):
        model(scope_use_case_id="kyc_banking", **kwargs)


def test_response_model_echoes_the_anchor():
    """`DeploymentResponse(**deployment.dict())` is how every deploy route replies. If the
    response dropped the field, a caller could not confirm what scope was recorded."""
    resp = DeploymentResponse(
        **Deployment(deployment_name="d", template_id="t", iac_type="terraform",
                     scope_use_case_id=VALID_UC, created_by="system").dict()
    )
    assert resp.scope_use_case_id == VALID_UC


# THE RESPONSE MODEL IS THE THIRD DECLARATION AND IT DELIBERATELY DOES NOT VALIDATE.
#
# Asked again 2026-11-29 ("an unvalidated anchor is a latent join bug") and answered no,
# with a measurement behind each half. The division of labour is: the two INBOUND hops
# refuse a malformed anchor, and the OUTBOUND hop echoes. The tests below assert BOTH
# halves, because the statement is only safe if the inbound half really is total - a
# `DeploymentResponse` can only be reached with a value `Deployment` already accepted
# (`Deployment(**item)` is how a stored record is hydrated, so the read path is covered
# too), and all nine construction sites pass `deployment.dict()`.
#
# These live here rather than only in `frontend/src/tests/
# test_deployment_use_case_attribution.test.ts`, whose "validates the anchor on both
# INBOUND hops" case pins the validator count at exactly 2 and is the only place the
# decision was previously written down. A cross-language source-text assertion is a poor
# home for a design decision a Python reader needs: it is invisible from this file, and the
# reader who adds a third validator finds out from a vitest failure in another language.
#
# If the decision is ever overturned, this is what it costs: the two counts at
# `test_deployment_use_case_attribution.test.ts` ("validates the anchor on both INBOUND
# hops") go from 2 to 3 AND its comment has to be rewritten, these three tests invert, and
# the comment on the field in `models/deployment.py` has to come out. That is the price of
# the change - not six lines on the model.
#
# MUTATIONS PROVEN RED, 2026-11-29, baseline `87 passed, PYTEST_EXIT=0`. Both run, both
# killed, graded on the parsed summary line rather than on an exit code:
#   * a `@field_validator("scope_use_case_id")` ADDED to `DeploymentResponse` (the change
#     this pair refuses): `9 failed, 78 passed`, PYTEST_EXIT=1, all nine being
#     `test_the_response_model_echoes_rather_than_revalidating`.
#   * `Deployment._validate_scope_use_case_id` reduced to `return v` (the inbound half
#     removed): `26 failed, 61 passed`, PYTEST_EXIT=1, nine of them
#     `test_but_the_inbound_hops_refuse_every_one_of_them`.
# So the pair really does measure both halves, in opposite directions.

def _response_kwargs(**over):
    base = {
        "deployment_id": "dep-1", "deployment_name": "d", "template_id": "t",
        "iac_type": "terraform", "aws_region": "us-east-2", "s3_bucket": "b",
        "status": "PENDING", "created_by": "system",
        "created_at": "2026-11-29T00:00:00", "updated_at": "2026-11-29T00:00:00",
    }
    base.update(over)
    return base


@pytest.mark.parametrize("bad", NOT_AN_ANCHOR)
def test_the_response_model_echoes_rather_than_revalidating(bad):
    """MEASURED, and asserted as the decision it is: the outbound echo does not re-judge.

    Asserting the pass-through rather than just omitting a test is what makes the decision
    legible from Python. The hazard it leaves open is bounded and stated: a response built
    from something OTHER than a validated `Deployment` could publish an unjoinable id. No
    such site exists (all nine pass `deployment.dict()`), and
    `test_deployment_response_account_masking.py` already AST-asserts that the three
    /deployments routes return a `DeploymentResponse` construction.
    """
    assert DeploymentResponse(
        **_response_kwargs(scope_use_case_id=bad)
    ).scope_use_case_id == bad


@pytest.mark.parametrize("bad", NOT_AN_ANCHOR)
def test_but_the_inbound_hops_refuse_every_one_of_them(bad):
    """THE OTHER HALF, and the one that makes the half above safe rather than lax.

    `Deployment` is the model a stored item is hydrated through, so this closes the read
    path as well as the write path: a malformed anchor cannot reach a response without
    raising first. If this test ever goes red, the pass-through above stops being a
    deliberate echo and becomes an unguarded boundary.
    """
    with pytest.raises(ValidationError):
        Deployment(deployment_name="d", template_id="t", iac_type="terraform",
                   scope_use_case_id=bad)


def test_a_response_round_trip_is_stable():
    """pydantic re-validates whenever a response is reconstructed from its own dump -
    `DeploymentResponse(**once.model_dump())` is a real construction in
    test_deployment_outputs_masking.py, and FastAPI's own `serialize_response` dumps and
    re-validates every response too. With no validator on this field that is trivially
    stable; the test exists so the property is pinned if one is ever added, since the
    account and ARN masks beside it both document needing idempotence for this reason.
    """
    once = DeploymentResponse(**_response_kwargs(scope_use_case_id=VALID_UC))
    twice = DeploymentResponse(**once.model_dump())
    assert twice.scope_use_case_id == VALID_UC


# --- 2. sparse promotion to a top-level DynamoDB attribute ------------------------------


def _svc() -> deployment_service.DeploymentService:
    """A DeploymentService whose client factory is mocked, so no AWS is touched.

    `aws_clients`, NOT `boto3`: the service builds its DynamoDB resource through
    core.aws_clients so it can run under the scoped least-privilege role. Patching
    `boto3` alone no longer isolates anything - it leaves this test constructing a real
    resource on real credentials, which happens to pass because boto3 is lazy.
    """
    with patch.object(deployment_service, "aws_clients", MagicMock()):
        return deployment_service.DeploymentService(table_name="t-deployments", region="us-east-2")


def test_anchor_is_promoted_to_a_top_level_attribute():
    item = _svc()._to_item(
        Deployment(deployment_name="d", template_id="foundry-kyc_banking",
                   iac_type="terraform", scope_use_case_id=VALID_UC)
    )
    assert item["scope_use_case_id"] == VALID_UC
    # Top level, not buried in parameters - a GSI can only key on a top-level attribute.
    assert "scope_use_case_id" not in item.get("parameters", {})


def test_unset_anchor_is_omitted_entirely_never_null():
    item = _svc()._to_item(
        Deployment(deployment_name="d", template_id="foundry-kyc_banking", iac_type="terraform")
    )
    assert "scope_use_case_id" not in item, (
        "present-with-None serialises as a DynamoDB NULL, which a GSI keyed on this "
        "attribute rejects with ValidationException, failing the whole PutItem"
    )


@pytest.mark.parametrize("empty", ["", "   "])
def test_blank_anchor_is_omitted_too(empty):
    """An empty-string key value is rejected by a GSI exactly like a NULL is."""
    item = _svc()._to_item(
        Deployment(deployment_name="d", template_id="t", iac_type="terraform", scope_use_case_id=empty)
    )
    assert "scope_use_case_id" not in item


def test_item_still_carries_everything_it_carried_before():
    """The strip must remove one key and nothing else."""
    d = Deployment(deployment_name="d", template_id="t", iac_type="terraform",
                   parameters={"USE_CASE_ID": "kyc_banking"}, s3_bucket="b")
    item = _svc()._to_item(d)
    assert item["pk"] == f"DEPLOY#{d.deployment_id}"
    assert item["sk"] == "META"
    assert item["parameters"] == {"USE_CASE_ID": "kyc_banking"}
    assert item["s3_bucket"] == "b"
    assert item["status"] == DeploymentStatus.PENDING
    assert isinstance(item["status_history"], list)


def test_legacy_item_without_the_attribute_hydrates_to_none():
    """The 0-record store will still meet items written before the field existed once
    other environments are considered; an absent attribute must not break the read path."""
    svc = _svc()
    item = svc._to_item(Deployment(deployment_name="d", template_id="t", iac_type="terraform"))
    assert "scope_use_case_id" not in item
    assert svc._from_item(dict(item)).scope_use_case_id is None


def test_round_trip_preserves_the_anchor():
    svc = _svc()
    item = svc._to_item(
        Deployment(deployment_name="d", template_id="t", iac_type="terraform", scope_use_case_id=OTHER_UC)
    )
    assert svc._from_item(dict(item)).scope_use_case_id == OTHER_UC


def test_out_of_shape_stored_value_fails_loudly_on_read():
    """Deliberate: an anchor that cannot join to anything must not hydrate into a row that
    then reports itself as unscoped. Nothing in this codebase can write such a value - the
    model validates on the way in and is the only source of the promoted attribute - so a
    value in this shape means the item was written from outside the app."""
    svc = _svc()
    item = svc._to_item(Deployment(deployment_name="d", template_id="t", iac_type="terraform"))
    item["scope_use_case_id"] = "kyc_banking"
    with pytest.raises(ValidationError):
        svc._from_item(item)


# --- 3. create_deployment carries it through, and infers nothing ------------------------


def _create(req: DeploymentCreate):
    """Run create_deployment against mocked STS/S3/DynamoDB; return (deployment, item)."""
    # Every client this path builds - S3, DynamoDB, and the STS call inside
    # _get_current_account - now goes through core.aws_clients, so that one patch covers
    # them all. `_get_current_account` stays patched as well because the account id is
    # asserted on; it is not a second credential seam.
    with patch.object(deployment_service, "aws_clients", MagicMock()), \
         patch.object(deployment_service, "_get_current_account", return_value="123456789012"):
        svc = deployment_service.DeploymentService(table_name="t-deployments", region="us-east-2")
        svc.table = MagicMock()
        deployment = svc.create_deployment(req)
        item = svc.table.put_item.call_args.kwargs["Item"]
    return deployment, item


def test_create_deployment_persists_a_supplied_anchor():
    deployment, item = _create(DeploymentCreate(
        deployment_name="kyc", template_id="foundry-kyc_banking", iac_type="terraform",
        parameters={"USE_CASE_ID": "kyc_banking"}, scope_use_case_id=VALID_UC,
    ))
    assert deployment.scope_use_case_id == VALID_UC
    assert item["scope_use_case_id"] == VALID_UC


def test_create_deployment_without_an_anchor_still_works_and_leaves_it_none():
    deployment, item = _create(DeploymentCreate(
        deployment_name="kyc", template_id="foundry-kyc_banking", iac_type="terraform",
        parameters={"USE_CASE_ID": "kyc_banking"},
    ))
    assert deployment.scope_use_case_id is None
    assert "scope_use_case_id" not in item
    assert deployment.status == DeploymentStatus.PENDING
    assert len(deployment.status_history) == 1


def test_create_deployment_does_not_infer_the_anchor_from_the_slug():
    """template_id is "foundry-<slug>" and parameters carries the same slug. Neither is a
    registered use case id, and a slug can be claimed by zero or two of them."""
    deployment, item = _create(DeploymentCreate(
        deployment_name="kyc", template_id="foundry-kyc_banking", iac_type="terraform",
        parameters={"USE_CASE_ID": "kyc_banking"},
    ))
    assert deployment.scope_use_case_id is None
    assert deployment.parameters["USE_CASE_ID"] == "kyc_banking"


def test_create_deployment_leaves_parameters_untouched():
    params = {"USE_CASE_ID": "kyc_banking", "FRAMEWORK": "langchain_langgraph", "ENABLE_TRACING": "true"}
    deployment, item = _create(DeploymentCreate(
        deployment_name="kyc", template_id="foundry-kyc_banking", iac_type="terraform",
        parameters=dict(params), scope_use_case_id=VALID_UC,
    ))
    assert deployment.parameters == params
    assert item["parameters"] == params


# --- 4. the Foundry deploy routes -------------------------------------------------------


class _Captured(Exception):
    """Raised by the fake service once it has recorded the DeploymentCreate, to stop the
    handler before it reaches S3 packaging / Step Functions. create_deployment is not
    inside a try/except in either handler, so this propagates untouched."""


class _FakeDeploySvc:
    def __init__(self):
        self.req = None
        self.table = MagicMock()

    def resolve_dependencies(self, dependencies):
        # Handler catches ValueError and proceeds with no foundation outputs, which also
        # skips the Langfuse provisioning branch.
        raise ValueError("no active foundation-stack deployment")

    def create_deployment(self, req, created_by="system"):
        self.req = req
        raise _Captured()


class _FakeUseCase:
    supported_frameworks = ["langchain_langgraph"]
    supported_patterns = ["agentcore"]


class _FakeCatalog:
    def get_use_case(self, name):
        return _FakeUseCase()


def _run_route(coro_fn, req):
    """Drive one Foundry deploy handler far enough to capture its DeploymentCreate."""
    fake = _FakeDeploySvc()
    # `aws_clients`, NOT `boto3`: this route's CodeCommit client is built through
    # core.aws_clients now. Patching `boto3` left the patch isolating NOTHING, and the
    # git-backed parametrization went on to make a REAL codecommit:GetRepository call -
    # which is worse than a failure, because the mock recorded nothing and the test still
    # reported green. Same trap as the one documented in `_svc` above.
    with patch.object(applications, "_foundry_catalog", _FakeCatalog()), \
         patch.object(applications, "get_deploy_svc", lambda: fake), \
         patch.object(applications, "aws_clients", MagicMock()), \
         patch.object(applications, "LangfuseProvisioningService", MagicMock()), \
         patch.object(applications, "LLMGatewayProvisioningService", MagicMock()):
        applications.LLMGatewayProvisioningService.return_value.provision_virtual_key.return_value = None
        with pytest.raises(_Captured):
            asyncio.run(coro_fn(req))
    assert fake.req is not None
    return fake.req


ROUTES = [
    (applications.deploy_foundry_use_case, applications.FoundryDeployRequest, {}),
    (applications.deploy_foundry_from_git, applications.FoundryDeployFromGitRequest,
     {"codecommit_repo": "kyc-repo"}),
]


@pytest.mark.parametrize("handler,request_model,extra", ROUTES)
def test_route_passes_a_supplied_anchor_into_the_deployment(handler, request_model, extra):
    deploy_req = _run_route(handler, request_model(
        deployment_name="kyc-1", use_case_name="kyc_banking", scope_use_case_id=VALID_UC, **extra
    ))
    assert deploy_req.scope_use_case_id == VALID_UC


@pytest.mark.parametrize("handler,request_model,extra", ROUTES)
def test_route_without_an_anchor_leaves_it_none(handler, request_model, extra):
    deploy_req = _run_route(handler, request_model(
        deployment_name="kyc-1", use_case_name="kyc_banking", **extra
    ))
    assert deploy_req.scope_use_case_id is None


@pytest.mark.parametrize("handler,request_model,extra", ROUTES)
@pytest.mark.parametrize("anchor", [VALID_UC, None])
def test_route_leaves_the_use_case_id_slug_plumbing_exactly_as_it_was(handler, request_model, extra, anchor):
    """`parameters["USE_CASE_ID"]` is the Foundry slug, and it feeds the LiteLLM
    virtual-key metadata["use_case"] attribution chain downstream. Adding a typed anchor
    must not replace, rename or shadow it - including when an anchor IS supplied."""
    deploy_req = _run_route(handler, request_model(
        deployment_name="kyc-1", use_case_name="kyc_banking", scope_use_case_id=anchor, **extra
    ))
    assert deploy_req.parameters["USE_CASE_ID"] == "kyc_banking"
    assert deploy_req.parameters["FRAMEWORK"] == "langchain_langgraph"
    assert deploy_req.parameters["DEPLOYMENT_PATTERN"] == "agentcore"
    assert deploy_req.template_id == "foundry-kyc_banking"


@pytest.mark.parametrize("handler", [applications.deploy_foundry_use_case, applications.deploy_foundry_from_git])
def test_handler_source_still_sets_use_case_id_from_the_slug(handler):
    """A structural pin on the line above, so a future edit that drops the slug key fails
    here rather than downstream in FinOps attribution, where the symptom is unattributed
    spend with no error anywhere."""
    assert '"USE_CASE_ID": req.use_case_name' in inspect.getsource(handler)


@pytest.mark.parametrize("handler", [applications.deploy_foundry_use_case, applications.deploy_foundry_from_git])
def test_handler_does_not_derive_the_anchor_from_the_slug(handler):
    """No slug-to-uc mapping in this module: the resolver can find zero or two claimants,
    and picking one here would attribute spend to the wrong initiative."""
    src = inspect.getsource(handler)
    assert "scope_use_case_id=req.scope_use_case_id" in src
    for forbidden in ("resolve_slug", "get_scope_resolver", "UseCaseScopeResolver"):
        assert forbidden not in src
