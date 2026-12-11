"""`DeploymentResponse.outputs` must not publish an ARN or an account id - and must not
stop working for the clients that address resources with it.

`outputs` was the last field at this boundary that could carry a twelve-digit AWS account
id. It gets there two ways: a key whose value IS an ARN (`runtime_arn` and ~50 other
`*_arn` outputs declared across the template IaC) and a key whose value merely CONTAINS
one (the pipeline persists a botocore `error` string, `deployment_instructions` is a block
of CLI text, and `account_id` / `primary_account_id` are terraform outputs that publish the
bare id by name).

It could not be fixed with a blanket mask, because clients ADDRESS resources with some of
these keys - `openFsiApp()` calls `window.open(outputs.ui_url)`, `Observability.tsx` uses
`outputs.langfuse_host` as an iframe src AND a fetch target, and a download button is gated
on `outputs.source_zip_key`. So the mask is per key; `core/deployment_outputs.py` holds the
classification.

BOTH HALVES OF THIS MODULE MATTER AND THE SECOND ONE IS THE LOAD-BEARING HALF. A test that
only asserts "no account id in the body" can be made to pass by masking the whole map,
which breaks every launch button, or by masking the stored record, which breaks the deploy.
`TestTheAddressingKeysStillWork` and `TestTheInternalRecordIsUntouched` are what stop both
of those "fixes".

No real account id appears in this file. The fixtures use 123456789012, the
documentation-example id this repo's tests standardise on. Where a value has to look like a
credential it is a stated non-secret.
"""

import re
from pathlib import Path
from types import SimpleNamespace

import pytest

import api.routes.deployments as deployments
from core.deployment_outputs import (
    ADDRESSING_OUTPUT_KEYS,
    CREDENTIAL_OUTPUT_KEYS,
    RUNTIME_ARN_OUTPUT_KEYS,
    SECRET_REDACTED,
    OutputKeyClass,
    classify_output_key,
    mask_outputs,
)
from models.deployment import (
    Deployment,
    DeploymentResponse,
    DeploymentStatus,
    StatusHistoryEntry,
)
from services.deployment_service import DeploymentService, _runtime_arn_for_tagging

# The same shape `core.security_utils._ACCOUNT_ID` masks. Re-stated rather than imported,
# so weakening the production pattern cannot also weaken this assertion.
TWELVE_DIGITS = re.compile(r"(?<!\d)\d{12}(?!\d)")

ACCOUNT = "123456789012"

# A key that is in no classification table, to prove the default is masking and to prove
# the gate below can fail. Named so it cannot collide with a real terraform output.
UNCLASSIFIED_KEY = "zz_output_key_no_one_has_classified"

#: What the fixture puts under a credential-shaped output key. Angle brackets and spaces,
#: so it reads as a placeholder rather than a value - and so `scan-staged-secrets.sh`'s
#: `secret-assignment` detector has nothing to match: it looks for a quoted run of 20+
#: characters drawn from [A-Za-z0-9/+=_-], and this is not one. The first draft of this
#: fixture used a hyphenated "not-a-real-password" string, which IS that shape and was
#: correctly BLOCKED. Narrowing the content is the rule; weakening the detector is not, and
#: the only thing these tests need is that the value is REPLACED.
CREDENTIAL_SHAPED_FIXTURE_VALUE = "<stand-in for a credential-shaped output value>"

RUNTIME_ARN = f"arn:aws:bedrock-agentcore:us-east-2:{ACCOUNT}:runtime/claims-1-abc"
LAMBDA_ARN = f"arn:aws:lambda:us-east-2:{ACCOUNT}:function:claims-tool"

# Every value here is a shape this repo actually produces; the comment names the producer.
OUTPUTS = {
    # --- ARN-bearing keys. `_RUNTIME_ARN_OUTPUT_KEYS` is the authoritative enumeration.
    "runtime_arn": RUNTIME_ARN,
    "agentcore_runtime_arn": RUNTIME_ARN,
    "agent_runtime_arn": RUNTIME_ARN,
    # `guardrail_arn` is one of the 53 root-module terraform outputs ending in `_arn`;
    # `AgentRuntimeArn` is the CloudFormation logical id; `agentarn` is the same CDK output
    # after merchant-onboarding/deploy.sh lowercases it. All three reach the ARN class by
    # the NAME rule, not by enumeration.
    "guardrail_arn": f"arn:aws:bedrock:us-east-2:{ACCOUNT}:guardrail/gr-1",
    "AgentRuntimeArn": RUNTIME_ARN,
    "agentarn": LAMBDA_ARN,
    # --- bare account ids, published BY NAME by applications/fsi_foundry infra and by the
    # frontier devops/security templates.
    "account_id": ACCOUNT,
    "primary_account_id": ACCOUNT,
    # --- an account id inside a resource NAME rather than an ARN segment. AWS bakes one
    # into generated bucket names; `mask_arn`'s second pass exists for exactly this.
    "s3_data_bucket": f"sagemaker-us-east-2-{ACCOUNT}",
    # --- free text that quotes an ARN. The pipeline's failure branch stores `error`
    # (codebuild/buildspec.yml), and `deployment_instructions` is a terraform output whose
    # value is a block of CLI commands.
    "error": (
        f"User: arn:aws:sts::{ACCOUNT}:assumed-role/ava-ecs-task/sess-9 is not authorized "
        "to perform: bedrock-agentcore:TagResource"
    ),
    "deployment_instructions": (
        "=== Test the runtime ===\n"
        f"aws bedrock-agentcore invoke-agent-runtime --agent-runtime-arn {RUNTIME_ARN}"
    ),
    # --- a stored DynamoDB map, as it arrives after the model stringifies it. See
    # `test_a_nested_value_arrives_as_a_repr_string_and_is_still_masked`.
    "env_config": "{'region': 'us-east-2', 'role': '" + LAMBDA_ARN + "'}",
    # --- credentials. Real output keys: market-surveillance/deploy.sh writes the first
    # two, the auth-cognito template declares the third. No value below is a secret - two
    # are the stated placeholder and the third is an RFC 2606 reserved domain.
    "demo_user": "demo@example.invalid",
    "demo_password": CREDENTIAL_SHAPED_FIXTURE_VALUE,
    "service_client_secret": CREDENTIAL_SHAPED_FIXTURE_VALUE,
    # --- a key in no table at all.
    UNCLASSIFIED_KEY: LAMBDA_ARN,
}

# Values a client must receive BYTE-IDENTICAL, and the consumer that requires it. Separate
# from OUTPUTS so the "still works" half cannot be satisfied by the leak half's fixture.
ADDRESSING = {
    # window.open via openFsiApp()
    "ui_url": "https://d111111abcdef8.cloudfront.net/claims",
    "app_url": "https://app.example.invalid/claims",
    "AmplifyUrl": "https://main.d2abcdefghij.amplifyapp.com",
    "dashboard_url": "https://dash.example.invalid/claims",
    "cloudfront_url": "https://d222222abcdef8.cloudfront.net",
    "frontend_url": "https://front.example.invalid",
    # openOperatorApp() -> location.href, and POSTed back to /frontier-agents/federate
    "operator_app_url": "https://operator.example.invalid/sessions/new",
    "operatorappurl": "https://operator.example.invalid/lower",
    "OperatorAppUrl": "https://operator.example.invalid/camel",
    # href + iframe src + client-side fetch() probe in Observability.tsx
    "langfuse_host": "https://langfuse.example.invalid",
    # gates the Download Source button; the backend presigns it off the internal record
    "source_zip_key": "app-factory/d-1/source.zip",
}

# Keys a client gates a feature on, or renders as text, that are NOT in the verbatim class.
# They must survive the DISPLAY pass unchanged all the same - that pass only alters a value
# containing an ARN or an account id, and none of these does.
PRESENCE_AND_DISPLAY = {
    "gateway_id": "claims-gateway-7f3a21",
    "gateway_name": "claims-gateway",
    "gateway_url": "https://claims-gateway-7f3a21.gateway.bedrock-agentcore.us-east-2.amazonaws.com/mcp",
    "agentcore_log_group_name": "/aws/bedrock-agentcore/runtimes/claims-1-abc-DEFAULT",
    "agentcore_observability_enabled": "true",
    "use_case_id": "uc-0123456789",
    "about_markdown": "# Claims triage\n\nGenerated by App Factory.",
    "source_zip_bucket": "fsi-app-factory-claims-0101010101",
    "private_subnet_ids": "['subnet-0a1b2c3d', 'subnet-4e5f6a7b']",
}


def _record(outputs: dict | None = None) -> Deployment:
    return Deployment(
        deployment_id="d-1",
        deployment_name="claims-1",
        template_id="app-factory-claims",
        iac_type="terraform",
        aws_account=ACCOUNT,
        aws_region="us-east-2",
        s3_bucket="fsi-app-factory-claims-0101010101",
        s3_key="bundles/claims-1.zip",
        status=DeploymentStatus.DEPLOYED,
        status_history=[
            StatusHistoryEntry(status="pending", timestamp="2026-10-23T00:00:00", message="created"),
        ],
        outputs=outputs if outputs is not None else OUTPUTS,
        created_by="operator@example.invalid",
    )


class _FakeSvc:
    """Stands in for DeploymentService, returning the record UNMASKED as the real service
    does. The service layer is not where the mask belongs - nine backend readers take real
    values off it."""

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


def _assert_clean(payload: str, surface: str) -> None:
    digits = TWELVE_DIGITS.findall(payload)
    assert not digits, (
        f"{surface} published {len(digits)} twelve-digit run(s) in its outputs map. The "
        f"value is withheld here on purpose - drive the endpoint to see it."
    )
    assert "arn:aws" not in payload, (
        f"{surface} published a raw ARN in its outputs map. An ARN carries the account id "
        f"in its fifth segment, and an S3 ARN carries it inside the bucket name."
    )


# --- half one: nothing leaks, on all four surfaces ------------------------------------


class TestNoAccountIdOrArnReachesAClient:
    """The three `DeploymentResponse` routes plus the hand-built status route."""

    def test_get_deployment_by_id(self, svc):
        resp = deployments.get_deployment("d-1")
        assert isinstance(resp, DeploymentResponse)
        _assert_clean(resp.model_dump_json(), "GET /deployments/{id}")

    def test_list_deployments(self, svc):
        resp = deployments.list_deployments()
        assert len(resp) == 1
        _assert_clean(resp[0].model_dump_json(), "GET /deployments")

    def test_the_create_response(self):
        """POST /deployments. Asserted against the model rather than by driving the
        handler, which consults the approval-policy engine, packages a bundle to S3 and
        starts a Step Functions execution first. `DeploymentResponse(**deployment.dict())`
        is the exact expression that handler returns;
        `test_deployment_response_account_masking.py::
        test_all_three_endpoints_return_through_the_masking_model` pins that it does."""
        resp = DeploymentResponse(**_record().dict())
        _assert_clean(resp.model_dump_json(), "POST /deployments")

    def test_the_status_route_that_hand_builds_its_body(self, svc):
        """GET /deployments/{id}/status does not go through the response model, and it is
        the route `DeploymentDetail.tsx` POLLS - it overwrites the outputs loaded from
        GET /deployments/{id} with whatever this returns every 5s. Masking only the model
        would have left the same map masked on three routes and raw on this one."""
        body = deployments.get_deployment_status("d-1")
        _assert_clean(repr(body["outputs"]), "GET /deployments/{id}/status")

    def test_each_arn_key_is_reduced_to_its_resource_tail(self, svc):
        """Positively, key by key: the field is present and masked, not dropped. A missing
        key and a masked one are different contracts - four frontend features gate on a
        key being present."""
        out = deployments.get_deployment("d-1").outputs
        for key in RUNTIME_ARN_OUTPUT_KEYS:
            assert out[key] == "claims-1-abc", key
        # The NAME rule, not the enumeration: neither spelling is in any list.
        assert out["guardrail_arn"] == "gr-1"
        assert out["AgentRuntimeArn"] == "claims-1-abc"
        assert out["agentarn"] == "claims-tool"

    def test_a_bare_account_id_output_is_masked(self, svc):
        out = deployments.get_deployment("d-1").outputs
        assert out["account_id"] == "************"
        assert out["primary_account_id"] == "************"

    def test_an_account_id_inside_a_resource_name_is_masked(self, svc):
        """The shape that defeated the old `\\d{12}` ARN pattern: S3 ARNs have an empty
        account segment, so the id rides through inside the bucket NAME."""
        out = deployments.get_deployment("d-1").outputs
        assert out["s3_data_bucket"] == "sagemaker-us-east-2-************"

    def test_an_arn_quoted_inside_free_text_is_rewritten(self, svc):
        """`error` and `deployment_instructions` are stored free text. The ARN has to be
        found INSIDE the string, which is `mask_arn_in_text`'s job, and it has to run
        before `mask_account_id` or the ARN regex stops matching and
        `assumed-role/<role>/<session>` survives."""
        out = deployments.get_deployment("d-1").outputs
        assert "assumed-role" not in out["error"]
        assert "[ARN:sess-9]" in out["error"]
        # The diagnosis an operator needs is intact.
        assert "bedrock-agentcore:TagResource" in out["error"]
        assert "[ARN:claims-1-abc]" in out["deployment_instructions"]
        assert out["deployment_instructions"].startswith("=== Test the runtime ===")

    def test_an_unclassified_key_is_masked_rather_than_passed_through(self, svc):
        """THE DEFAULT, asserted directly. A key in no table carries an ARN here; if the
        default were pass-through it would publish the account id with nothing to catch
        it, which is the failure this choice rules out."""
        assert classify_output_key(UNCLASSIFIED_KEY) is OutputKeyClass.UNCLASSIFIED
        out = deployments.get_deployment("d-1").outputs
        assert out[UNCLASSIFIED_KEY] == "[ARN:claims-tool]"

    def test_a_credential_output_is_replaced_not_masked(self, svc):
        """Starring the digits out of a password leaves a password. `demo_user` /
        `demo_password` are real output keys (market-surveillance/deploy.sh) that the UI
        already refuses to render - and that the API published to every VIEWER."""
        out = deployments.get_deployment("d-1").outputs
        for key in ("demo_user", "demo_password", "service_client_secret"):
            assert out[key] == SECRET_REDACTED, key
            assert OUTPUTS[key] not in out[key]

    def test_a_nested_value_arrives_as_a_repr_string_and_is_still_masked(self, svc):
        """Nesting is real in the STORED item - the CodeBuild post_build step hands the
        dict to a boto3 RESOURCE `update_item`, which serialises a dict to `M` - but it is
        NOT nested at this boundary: `_coerce_str_dict` applies `str(value)` per entry, so
        a map arrives as a Python repr string. The DISPLAY pass works on text, so the ARN
        inside it is still found."""
        out = deployments.get_deployment("d-1").outputs
        assert isinstance(out["env_config"], str)
        assert "arn:aws" not in out["env_config"]
        assert not TWELVE_DIGITS.search(out["env_config"])
        assert "us-east-2" in out["env_config"]

    def test_no_key_is_added_or_dropped(self, svc):
        """An absent output key is absent. The mask rewrites values; it must not invent a
        key, and it must not drop one that four features gate on being present."""
        out = deployments.get_deployment("d-1").outputs
        assert set(out) == set(OUTPUTS)

    def test_masking_is_idempotent_across_a_round_trip(self):
        """FastAPI re-validates a `response_model`, and pydantic re-validates a model built
        from its own dump. A non-idempotent mask would corrupt the second pass."""
        once = DeploymentResponse(**_record().dict())
        twice = DeploymentResponse(**once.model_dump())
        assert twice.outputs == once.outputs
        _assert_clean(twice.model_dump_json(), "a re-validated response")


# --- half two: the clients that address resources still work --------------------------


class TestTheAddressingKeysStillWork:
    """What stops someone "fixing" the leak by masking the whole map.

    A blanket mask passes every assertion above and breaks the launch buttons, the
    Observability iframe and the source download. These are the assertions it fails.
    """

    @pytest.fixture()
    def addressing_svc(self, monkeypatch):
        fake = _FakeSvc(_record({**ADDRESSING, **PRESENCE_AND_DISPLAY}))
        monkeypatch.setattr(deployments, "get_deploy_svc", lambda: fake)
        return fake

    def test_every_verbatim_key_is_byte_identical(self, addressing_svc):
        out = deployments.get_deployment("d-1").outputs
        for key, value in ADDRESSING.items():
            assert out[key] == value, (
                f"{key} was altered. A client opens or fetches this exact value - masking "
                f"it turns a working link into a broken one."
            )

    def test_the_verbatim_set_is_exactly_the_addressing_table(self):
        """Every key the fixture above covers, and no more: a key added to the verbatim
        class without a test here would be published unmasked and unexercised."""
        assert set(ADDRESSING) == set(ADDRESSING_OUTPUT_KEYS)

    def test_every_verbatim_key_has_a_frontend_consumer_that_names_it(self):
        """The verbatim class is a deliberate exposure, so it may not grow without a
        reader. Each key must appear by literal name in the frontend source - that is the
        evidence a client really does need the value unaltered."""
        src = Path(__file__).resolve().parents[4] / "platform" / "control_plane" / "frontend" / "src"
        if not src.is_dir():
            pytest.skip(f"frontend source not present at {src}; cannot verify consumers")
        blob = "\n".join(
            p.read_text(encoding="utf-8", errors="replace")
            for p in src.rglob("*.ts*")
        )
        unreferenced = sorted(k for k in ADDRESSING_OUTPUT_KEYS if k not in blob)
        assert not unreferenced, (
            "these keys are published verbatim but no frontend file names them, so the "
            f"exposure buys nothing: {unreferenced}"
        )

    def test_the_presence_gates_still_fire(self, addressing_svc):
        """Four features gate on a key being truthy rather than on its exact value:
        `hasGateway` (gateway_id), the observability card
        (agentcore_observability_enabled, compared against the strings 'true'/'1'), the
        log-group tile (agentcore_log_group_name) and the use-case tile (use_case_id).
        Every mask here is length-preserving, so a non-empty value stays non-empty."""
        out = deployments.get_deployment("d-1").outputs
        for key in ("gateway_id", "agentcore_log_group_name", "use_case_id"):
            assert out[key], key
        assert out["agentcore_observability_enabled"] == "true", (
            "the card is gated on a string comparison against 'true'/'True'/'TRUE'/'1', "
            "so any rewrite of this value hides the whole panel"
        )

    def test_the_source_download_gate_survives(self, addressing_svc):
        """`hasSourceZip` gates the button on `outputs.source_zip_key`; the presign itself
        reads the INTERNAL record, so the response only has to keep the gate truthy."""
        out = deployments.get_deployment("d-1").outputs
        assert out["source_zip_key"] == ADDRESSING["source_zip_key"]

    def test_the_displayed_keys_are_unchanged_too(self, addressing_svc):
        """The DISPLAY pass only alters a value that contains an ARN or an account id.
        None of these does, so every one comes back byte-identical - including the
        repr-stringified subnet list and the markdown blob."""
        out = deployments.get_deployment("d-1").outputs
        for key, value in PRESENCE_AND_DISPLAY.items():
            assert out[key] == value, key

    def test_the_dependencies_route_is_not_masked(self, addressing_svc, monkeypatch):
        """GET /deployments/templates/{id}/dependencies publishes outputs that are INPUTS,
        not display: `DeploymentCreate.tsx` copies every entry into `form.parameters` and
        POSTs them, where they become the dependent deploy's terraform tfvars. A masked
        `vpc_id` would reach terraform as asterisks and fail inside CodeBuild."""
        template = SimpleNamespace(metadata=SimpleNamespace(
            name="Claims", dependencies=["foundation-stack"],
        ))
        monkeypatch.setattr(
            deployments, "get_catalog", lambda: SimpleNamespace(get_template=lambda _: template)
        )
        rows = deployments.get_template_dependencies("app-factory-claims")

        assert len(rows) == 1 and rows[0]["has_active_deployment"]
        assert rows[0]["outputs"] == {**ADDRESSING, **PRESENCE_AND_DISPLAY}, (
            "dependency outputs were masked. They are terraform inputs; masking them "
            "breaks the dependent deploy rather than protecting anything."
        )


# --- half three: the internal record, and the readers that need real values ------------


class TestTheInternalRecordIsUntouched:
    """The other "fix" that passes half one and breaks production: masking the record.

    Nine backend readers take real values off `Deployment.outputs` and hand them to AWS.
    A masked value there fails at the AWS API or inside CodeBuild, far from here.
    """

    def test_the_stored_record_keeps_the_real_values(self):
        record = _record()
        assert record.outputs["runtime_arn"] == RUNTIME_ARN
        assert record.outputs["account_id"] == ACCOUNT
        assert TWELVE_DIGITS.search(record.outputs["runtime_arn"])

    def test_the_use_case_tag_write_still_gets_a_full_arn(self):
        """`_tag_runtime_with_use_case` tags the runtime named by these keys. A tail is not
        a resourceArn - `tag_resource` would fail, and this module swallows that as a
        warning, so the tag would silently never be written."""
        arn = _runtime_arn_for_tagging(_record().outputs)
        assert arn == RUNTIME_ARN

    def test_dependency_resolution_merges_unmasked_values(self):
        """`resolve_dependencies` merges a foundation deployment's whole outputs map into
        the next deployment's terraform parameters. It reads the record, so it must see
        real values."""
        svc = DeploymentService.__new__(DeploymentService)  # no __init__: it builds clients
        record = _record({"vpc_id": "vpc-0abc", "langfuse_host": "https://lf.example.invalid"})
        svc.list_deployments = lambda status=None, template_id=None: [record]

        merged = svc.resolve_dependencies(["foundation-stack"])

        assert merged == {"vpc_id": "vpc-0abc", "langfuse_host": "https://lf.example.invalid"}

    def test_the_response_and_the_record_disagree_and_that_is_the_design(self):
        """The whole change is this one inequality. A refactor that makes the response echo
        the record - in either direction - either re-publishes the account id or breaks the
        deploy."""
        record = _record()
        resp = DeploymentResponse(**record.dict())

        assert resp.outputs != record.outputs
        assert TWELVE_DIGITS.search(record.outputs["account_id"])
        assert not TWELVE_DIGITS.search(repr(resp.outputs))


# --- half four: the gate ---------------------------------------------------------------

#: Root-module `output "<name>"` declarations here are copied into a deployment record
#: verbatim: the CodeBuild merge step runs `terraform output -json` in these trees and the
#: key IS the terraform output name. Child modules are excluded - only root-module outputs
#: appear in `terraform output -json`, and a re-exported one is named again at the root.
_IAC_SCAN_ROOTS = (
    "platform/control_plane/templates",
    "platform/control_plane/service_approval",
    "platform/control_plane/aaas",
    "applications/fsi_foundry/foundations/iac",
    "applications/reference_implementations",
)

_TF_OUTPUT = re.compile(r'^output\s+"([^"]+)"', re.MULTILINE)
_PY_OUTPUT_WRITE = re.compile(r"""outputs\[["']([^"']+)["']\]\s*=""")


def _repo_root() -> Path:
    return Path(__file__).resolve().parents[4]


def _scan_produced_output_keys() -> tuple[set, list]:
    """Every output key this repo is statically known to produce, and the roots scanned."""
    root = _repo_root()
    keys: set = set()
    scanned: list = []

    for rel in _IAC_SCAN_ROOTS:
        tree = root / rel
        if not tree.is_dir():
            continue
        scanned.append(rel)
        for path in tree.rglob("outputs.tf"):
            if "modules" in path.parts:
                continue
            keys |= set(_TF_OUTPUT.findall(path.read_text(encoding="utf-8", errors="replace")))

    backend_src = Path(__file__).resolve().parents[1] / "src"
    if backend_src.is_dir():
        scanned.append("platform/control_plane/backend/src")
        for path in backend_src.rglob("*.py"):
            keys |= set(_PY_OUTPUT_WRITE.findall(path.read_text(encoding="utf-8", errors="replace")))

    # `outputs["<key>"] = ...` appears inside prose in core/deployment_outputs.py, which is
    # the regex describing itself rather than a produced key.
    return {k for k in keys if not (k.startswith("<") and k.endswith(">"))}, scanned


def _unclassified(keys) -> list:
    """The gate's verdict. A separate function so the test below can prove it can fail."""
    return sorted(k for k in keys if classify_output_key(k) is OutputKeyClass.UNCLASSIFIED)


class TestEveryProducedKeyIsClassified:
    """The gate. Without it, the next output key added to a template inherits a default
    nobody looked at - and "the default is safe" is only true because someone chose it.

    The gate's blind spot, named rather than hidden: it does not scan
    `applications/**/deploy.sh` heredocs, CDK `CfnOutput` logical ids, CloudFormation
    `Outputs:` blocks, or a Python dict literal passed as `outputs=`. None of those yields
    a reliable static key extraction. Keys from those producers that any code here reads by
    name are classified explicitly in `core/deployment_outputs.py` from the producer
    census; the rest fall to the UNCLASSIFIED default, which masks exactly as DISPLAY does.
    """

    def test_the_scan_is_not_vacuous(self):
        keys, scanned = _scan_produced_output_keys()
        assert scanned, (
            "no producer tree was found, so this gate measured nothing. Expected at least "
            f"one of {_IAC_SCAN_ROOTS} under {_repo_root()}."
        )
        assert len(keys) > 200, (
            f"only {len(keys)} produced output keys found across {scanned}; the scan was "
            "measured at 222 terraform outputs plus 4 backend writes, so this is a broken "
            "scan rather than a shrinking repo"
        )

    def test_every_produced_output_key_is_classified(self):
        keys, _ = _scan_produced_output_keys()
        missing = _unclassified(keys)
        assert not missing, (
            f"{len(missing)} output key(s) are produced in this repo and classified "
            f"nowhere: {missing}\n\n"
            "Add each to core/deployment_outputs.py. ADDRESSING only if a client needs the "
            "value byte-exact (and then add it to ADDRESSING in "
            "tests/test_deployment_outputs_masking.py too); CREDENTIAL if it is a secret; "
            "DISPLAY otherwise. A key ending in 'arn' is classified by the name rule and "
            "needs no entry. Leaving it unclassified is not a failure of safety - the "
            "default masks it - it is a failure to have looked."
        )

    def test_the_gate_fails_for_an_unclassified_key(self):
        """The gate proved able to fail. A classification gate that cannot fail is the
        same as no gate, and that is not a hypothetical in this repo: a typecheck step
        here was checking zero files and so could never have failed either."""
        keys, _ = _scan_produced_output_keys()
        assert _unclassified(keys) == []

        synthetic = keys | {UNCLASSIFIED_KEY}
        assert _unclassified(synthetic) == [UNCLASSIFIED_KEY]

        with pytest.raises(AssertionError):
            assert not _unclassified(synthetic)

    def test_the_classifier_is_total(self):
        """Never returns None, for any string, including the empty one - a key space this
        unbounded (an out-of-repo template's output name can land in the map) cannot be
        allowed to produce a missing class."""
        for key in ("", " ", "ui_url", "ARN", "arn", UNCLASSIFIED_KEY, "Ünïcödé"):
            assert isinstance(classify_output_key(key), OutputKeyClass), key

    def test_the_tables_do_not_overlap(self):
        """An ADDRESSING key that is also CREDENTIAL would be published verbatim, because
        ADDRESSING is resolved first. Stated as an assertion rather than trusted to review."""
        assert not (ADDRESSING_OUTPUT_KEYS & CREDENTIAL_OUTPUT_KEYS)
        assert not any(k.lower().endswith("arn") for k in ADDRESSING_OUTPUT_KEYS), (
            "an ADDRESSING key whose name ends in 'arn' would be published as a full ARN"
        )

    def test_the_runtime_arn_key_list_has_exactly_one_definition(self):
        """`services/deployment_service` used to define this tuple itself. It now imports
        the one in core/, because `DeploymentResponse` masks the same keys and a model
        cannot import a service. Two copies would drift, and the drift would be invisible
        until a deployed runtime went untagged."""
        import services.deployment_service as svc_mod

        assert svc_mod._RUNTIME_ARN_OUTPUT_KEYS is RUNTIME_ARN_OUTPUT_KEYS

    def test_mask_outputs_handles_an_absent_map(self):
        """An absent map is an empty map, not a map of empty strings."""
        assert mask_outputs(None) == {}
        assert mask_outputs({}) == {}
