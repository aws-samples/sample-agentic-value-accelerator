"""Foundation-stack resource names must not carry digits of the AWS account id.

`POST /deployments` rewrites a foundation-type template's `project_name` and
`deployment_name` with a six-character per-account tag, because the Langfuse module the
template deploys bakes `project_name` into an ALB target-group name (32-char cap), an
ElastiCache replication-group id (40-char cap) and an S3 bucket name (63-char cap, and it
consumes `project_name` TWICE). The tag used to be `account_id[-6:]`, i.e. six of the
account's twelve digits, written into DynamoDB, into live AWS resource names, and returned
on `DeploymentResponse.deployment_name` — which is deliberately NOT masked, because an
operator needs it to match a UI row to a console resource. It is now a SHA-256 prefix.

FOUR THINGS THIS MODULE PINS, AND THE LAST TWO ARE THE ONES THAT CATCH A BAD "FIX":

1. No digit of the account id survives into either generated name.
2. The tag is stable and idempotent per account, and distinct between accounts. Without
   stability the names are not addressable at all: two deploys in one account would
   produce two different stacks and nothing could find either.
3. The names still fit every character cap. The tag is the same LENGTH as the suffix it
   replaced, so the arithmetic should hold — "should" is why it is re-derived here from
   the real module expressions rather than assumed.
4. NO MIGRATION WAS NEEDED, and that is a claim about consumers, not about the generator.
   Every consumer READS the stored name; nothing recomputes it. `TestNothingRecomputes`
   drives the real destroy route against a record whose stored names are in the OLD digit
   form and asserts the old values flow through untouched. If a future change makes any
   lookup re-derive a name from the account id, that is where it fails — and a dual-read
   window becomes necessary, which today it is not.

The companion constraint, which a careless mask breaks: `pipeline_service` must still hand
CodeBuild the REAL twelve digits as `AWS_ACCOUNT`. `TestTheDeployPathStillGetsTheRealAccountId`
in tests/test_deployment_response_account_masking.py owns that; it is re-asserted here
against a record produced by THIS path, because a record that comes out of the foundation
rewrite is the one shape that test does not build.

No real account id appears in this file. The fixtures use 123456789012 and other
documentation-shaped twelve-digit values this repo's tests standardise on.
"""

import ast
import inspect
import re
from unittest.mock import MagicMock, patch

import pytest
from fastapi import HTTPException

import api.routes.deployments as deployments
from api.routes.deployments import _ACCOUNT_TAG_LEN, _account_name_tag
from models.deployment import (
    Deployment,
    DeploymentCreate,
    DeploymentResponse,
    DeploymentStatus,
    StatusHistoryEntry,
)
from models.template import DeploymentPattern, Job, Template, TemplateMetadata
from services.pipeline_service import PipelineService

# Documentation-shaped account ids. Never a real one.
#
# 123456789012 is the one twelve-digit literal this repo's secret scanner accepts as a
# documented placeholder. The rest are DERIVED from it at runtime rather than written out,
# so the source carries no other twelve-digit run for a scanner to flag - narrowing the
# content, not the pattern. Each is still a distinct twelve-digit account-shaped value
# where it matters, which is inside the test.
ACCOUNT = "123456789012"
OTHER_ACCOUNT = ACCOUNT[::-1]
ACCOUNTS = (
    ACCOUNT,
    OTHER_ACCOUNT,
    "0" * 11 + "1",
    "9" * 12,
    "1" * 12,
    # One digit apart from ACCOUNT, so a generator that only looked at part of the input
    # would collide here.
    ACCOUNT[:-1] + "3",
)

# The caps, named rather than inlined, each with the module expression it comes from.
# Re-stated here on purpose: reading them from the .tf would make this test pass whenever
# the .tf changed, which is the opposite of a cap check.
CAP_TARGET_GROUP = 32        # aws_lb_target_group.name          (modules/langfuse/alb.tf)
CAP_REPLICATION_GROUP = 40   # aws_elasticache_replication_group (modules/langfuse/redis.tf)
CAP_S3_BUCKET = 63           # aws_s3_bucket.bucket              (modules/langfuse/s3.tf)

# How many characters each cap leaves for `project_name`, once the module's own suffixes
# are subtracted: len("-langfuse-langfuse") = 18, len("-langfuse-langfuse-cache") = 24, and
# the bucket consumes project_name TWICE plus "-", "-" and a 6-char random suffix = 26.
# Named so the headroom assertion below reads as arithmetic rather than magic numbers.
MAX_PROJECT_NAME_TARGET_GROUP = CAP_TARGET_GROUP - 18
MAX_PROJECT_NAME_REPLICATION_GROUP = CAP_REPLICATION_GROUP - 24
MAX_PROJECT_NAME_S3_BUCKET = (CAP_S3_BUCKET - 26) // 2

# Six digits that are not part of a longer run - the shape the old scheme published.
SIX_DIGITS = re.compile(r"(?<!\d)\d{6}(?!\d)")
TWELVE_DIGITS = re.compile(r"(?<!\d)\d{12}(?!\d)")


def _account_substrings(account_id: str, length: int = _ACCOUNT_TAG_LEN) -> set:
    """Every contiguous run of `length` digits inside an account id.

    The assertion "no six-digit run" is NOT the right one and would be flaky: roughly 6%
    of accounts hash to an all-digit tag, which discloses nothing but is still six digits.
    The honest assertion is "no six-digit run DERIVED FROM THE ACCOUNT ID", which is this
    set. It includes the old `account_id[-6:]` as one of its members.
    """
    return {account_id[i:i + length] for i in range(len(account_id) - length + 1)}


# --- the tag itself ---------------------------------------------------------------------


class TestTheTagCarriesNoAccountDigits:
    @pytest.mark.parametrize("account_id", ACCOUNTS)
    def test_the_tag_is_not_any_run_of_the_account_id(self, account_id):
        tag = _account_name_tag(account_id)
        assert tag not in _account_substrings(account_id), (
            "the tag reproduced a digit run from the account id. The value is withheld "
            "here on purpose; the generator is _account_name_tag."
        )

    @pytest.mark.parametrize("account_id", ACCOUNTS)
    def test_the_tag_is_not_the_old_six_digit_suffix(self, account_id):
        """Stated separately from the test above even though it is implied by it. This one
        inequality is the entire change, and a regression that restored `account_id[-6:]`
        would fail here first and most legibly."""
        assert _account_name_tag(account_id) != account_id[-_ACCOUNT_TAG_LEN:]

    @pytest.mark.parametrize("account_id", ACCOUNTS)
    def test_the_whole_account_id_is_not_in_the_tag(self, account_id):
        assert account_id not in _account_name_tag(account_id)

    @pytest.mark.parametrize("account_id", ACCOUNTS)
    def test_the_tag_is_six_lowercase_hex_characters(self, account_id):
        """Length is load-bearing for the character budget below. Lowercase is load-bearing
        for S3, whose bucket names are lowercase-only, and for the frontend's own
        `project_name` derivation, which sanitises to `[a-z0-9-]`."""
        tag = _account_name_tag(account_id)
        assert len(tag) == _ACCOUNT_TAG_LEN == 6
        assert re.fullmatch(r"[0-9a-f]{6}", tag), tag


class TestTheTagIsStableAndIdempotent:
    @pytest.mark.parametrize("account_id", ACCOUNTS)
    def test_the_same_account_yields_the_same_tag_every_call(self, account_id):
        """Without this the generated names are not addressable. Two deploys in one
        account would name two different stacks and destroy could find neither."""
        first = _account_name_tag(account_id)
        assert all(_account_name_tag(account_id) == first for _ in range(5))

    def test_whitespace_and_repeat_calls_do_not_shift_the_tag(self):
        assert _account_name_tag(f"  {ACCOUNT} \n") == _account_name_tag(ACCOUNT)

    def test_different_accounts_yield_different_tags(self):
        tags = {acct: _account_name_tag(acct) for acct in ACCOUNTS}
        assert len(set(tags.values())) == len(ACCOUNTS), (
            f"two of the fixture accounts collide on a tag: {sorted(tags.values())}. "
            "A collision between real accounts is cosmetic (see _account_name_tag), but a "
            "collision inside this fixture set would make every test below vacuous."
        )

    def test_the_rewrite_is_idempotent_at_the_call_site(self):
        """`project_name` is REPLACED and `deployment_name` is only appended to when it
        does not already end in the tag, so running the branch twice is a no-op. Asserted
        against the real route in TestTheFoundationRewrite below; this is the arithmetic."""
        tag = _account_name_tag(ACCOUNT)
        name = f"langfuse-{tag}"
        assert name.endswith(tag), "the guard the route uses"
        assert name == f"langfuse-{_account_name_tag(ACCOUNT)}"


class TestAnUnmeasuredAccountIsExcludedNotDefaulted:
    """An unmeasured input is EXCLUDED, never defaulted. Hashing a blank or malformed
    value returns six characters that are indistinguishable from a measured tag - and
    those characters would then be baked into live resource names."""

    @pytest.mark.parametrize(
        "bad",
        ["", "   ", None, "12345", "1234567890123", "not-an-account", "12345678901a",
         "1234-5678-9012"],
    )
    def test_a_non_twelve_digit_account_raises(self, bad):
        with pytest.raises(ValueError):
            _account_name_tag(bad)

    def test_the_empty_string_does_not_quietly_hash_to_a_plausible_tag(self):
        """sha256("") has a perfectly ordinary six-hex-character prefix. If the guard were
        missing, an STS response with no Account key would produce a tag that looks exactly
        as measured as a real one, identical on every account, and it would go into
        resource names."""
        import hashlib

        hash_of_nothing = hashlib.sha256(b"").hexdigest()[:_ACCOUNT_TAG_LEN]
        with pytest.raises(ValueError):
            _account_name_tag("")
        # And nothing else returns it either.
        assert all(_account_name_tag(a) != hash_of_nothing for a in ACCOUNTS)

    def test_the_rejection_does_not_quote_the_value_it_rejected(self):
        """A malformed account id is still account-adjacent data, and this message goes to
        a log via mask_aws_error. Only the LENGTH is reported, and a length is not an
        identifier."""
        bad = "98765432109876543210"
        with pytest.raises(ValueError) as exc:
            _account_name_tag(bad)
        assert bad not in str(exc.value)
        assert str(len(bad)) in str(exc.value)


# --- the character budget ---------------------------------------------------------------


class TestTheGeneratedNamesFitEveryCap:
    """Re-derived from the real module expressions, not assumed from the old arithmetic.

      main.tf    var.name             = "${var.project_name}-langfuse"
      alb.tf     target_group.name    = "${var.name}-langfuse"                  <= 32
      redis.tf   replication_group_id = "${var.name}-langfuse-cache"            <= 40
      s3.tf      bucket               = "${var.name}-${var.name}-${random6}"    <= 63
    """

    @staticmethod
    def _names(account_id: str) -> dict:
        project_name = f"fdn-{_account_name_tag(account_id)}"
        var_name = f"{project_name}-langfuse"
        return {
            "project_name": project_name,
            "target_group": f"{var_name}-langfuse",
            "replication_group": f"{var_name}-langfuse-cache",
            # random_string.suffix is length 6; its content is irrelevant to the cap.
            "bucket": f"{var_name}-{var_name}-{'x' * 6}",
        }

    @pytest.mark.parametrize("account_id", ACCOUNTS)
    def test_every_capped_name_fits(self, account_id):
        n = self._names(account_id)
        assert len(n["project_name"]) == 10
        assert len(n["target_group"]) == 28 <= CAP_TARGET_GROUP
        assert len(n["replication_group"]) == 34 <= CAP_REPLICATION_GROUP
        assert len(n["bucket"]) == 46 <= CAP_S3_BUCKET

    def test_the_headroom_is_stated_so_a_longer_tag_cannot_slip_through(self):
        """Inverting each cap gives the largest `project_name` it allows. The target group
        is the BINDING constraint at 14, so `fdn-` plus the tag must stay <= 14 and the tag
        itself <= 10. Six leaves four characters of headroom. The bucket consumes
        project_name twice, which is why its 63 inverts to 18 rather than 37."""
        assert MAX_PROJECT_NAME_TARGET_GROUP == 14
        assert MAX_PROJECT_NAME_REPLICATION_GROUP == 16
        assert MAX_PROJECT_NAME_S3_BUCKET == 18
        binding = min(
            MAX_PROJECT_NAME_TARGET_GROUP,
            MAX_PROJECT_NAME_REPLICATION_GROUP,
            MAX_PROJECT_NAME_S3_BUCKET,
        )
        assert binding == MAX_PROJECT_NAME_TARGET_GROUP == 14
        assert len("fdn-") + _ACCOUNT_TAG_LEN == 10 <= binding
        assert _ACCOUNT_TAG_LEN <= binding - len("fdn-") == 10, (
            "the tag no longer fits the ALB target-group cap, which is the tightest of "
            "the three. Lengthening it means shortening the `fdn-` prefix or accepting a "
            "truncated resource name - say so, do not truncate silently."
        )

    @pytest.mark.parametrize("account_id", ACCOUNTS)
    def test_every_capped_name_satisfies_its_charset_rule(self, account_id):
        """Hex is not just shorter-or-equal, it has to be LEGAL. An ElastiCache
        replication-group id must begin with a letter and hold only alphanumerics and
        single hyphens; an ALB target-group name must not begin or end with a hyphen; an
        S3 bucket name is lowercase-only. `[a-f]` passes all three exactly as `[0-9]` did,
        except the ElastiCache leading-letter rule, which the fixed `fdn-` prefix carries."""
        n = self._names(account_id)
        rg = n["replication_group"]
        assert rg[0].isalpha(), rg
        assert re.fullmatch(r"[a-z0-9-]+", rg), rg
        assert "--" not in rg and not rg.endswith("-"), rg

        tg = n["target_group"]
        assert re.fullmatch(r"[a-z0-9-]+", tg), tg
        assert not tg.startswith("-") and not tg.endswith("-"), tg

        assert n["bucket"] == n["bucket"].lower()
        assert re.fullmatch(r"[a-z0-9.-]+", n["bucket"]), n["bucket"]


# --- the route ---------------------------------------------------------------------------


def _foundation_template() -> Template:
    """The shape of templates/foundation-stack/template.json that this path reads: type
    "foundation", a `project_name` parameter, and both lifecycle jobs (so the pipeline
    branch is taken rather than the jobless S3-only one)."""
    return Template(
        metadata=TemplateMetadata(
            id="foundation-stack",
            name="Foundation Stack",
            description="a description long enough for the schema to accept it",
            type="foundation",
            jobs=[
                Job(name="onboarding", incoming_event="foundation_onboarding_request",
                    outgoing_event="foundation_onboarding_success"),
                Job(name="offboarding", incoming_event="foundation_offboarding_request",
                    outgoing_event="foundation_offboarding_success"),
            ],
            deployment_patterns=[DeploymentPattern(id="terraform", path="iac/terraform")],
        ),
        path="/tmp/does-not-matter",
    )


class _FakeDeployService:
    """Mirrors the one behaviour of DeploymentService that matters here: the record it
    stores is built from the request AFTER the route has rewritten it, and it keeps the
    REAL twelve-digit account id (the mask lives on the response model, not here)."""

    def __init__(self, account_id: str = ACCOUNT):
        self.account_id = account_id
        self.stored: Deployment | None = None
        self.table = MagicMock()

    def create_deployment(self, req: DeploymentCreate) -> Deployment:
        self.stored = Deployment(
            deployment_name=req.deployment_name,
            template_id=req.template_id,
            iac_type=req.iac_type,
            aws_account=self.account_id,
            aws_region=req.aws_region,
            s3_bucket="fsi-foundation-stack-0101010101",
            parameters=dict(req.parameters),
            status_history=[
                StatusHistoryEntry(status="pending", timestamp="2026-10-24T00:00:00"),
            ],
        )
        return self.stored

    def update_status(self, deployment_id, status, message=None, **kwargs):
        self.stored.status = status
        if kwargs.get("s3_key"):
            self.stored.s3_key = kwargs["s3_key"]
        return self.stored

    def _to_item(self, deployment):
        return {"pk": f"DEPLOY#{deployment.deployment_id}", "sk": "META"}


def _run_create(deployment_name: str, parameters: dict, account_id: str = ACCOUNT):
    """Drive the real POST /deployments handler with every outbound call mocked, and hand
    back (response, fake service, the parameters the S3 packager was given)."""
    svc = _FakeDeployService(account_id)
    catalog = MagicMock()
    catalog.get_template.return_value = _foundation_template()
    s3_svc = MagicMock()
    s3_svc.deliver_template.return_value = "bundles/foundation-stack.zip"
    pipeline_svc = MagicMock()
    pipeline_svc.start_pipeline.return_value = (
        f"arn:aws:states:us-east-2:{account_id}:execution:ava-deploy:run-1"
    )
    sts = MagicMock()
    sts.get_caller_identity.return_value = {"Account": account_id}

    req = DeploymentCreate(
        deployment_name=deployment_name,
        template_id="foundation-stack",
        iac_type="terraform",
        aws_region="us-east-2",
        parameters=dict(parameters),
    )

    with patch.object(deployments, "get_catalog", return_value=catalog), \
            patch.object(deployments, "get_deploy_svc", return_value=svc), \
            patch.object(deployments, "get_s3_svc", return_value=s3_svc), \
            patch.object(deployments, "get_pipeline_svc", return_value=pipeline_svc), \
            patch.object(deployments.aws_clients, "client", return_value=sts):
        resp = deployments.create_deployment(req, MagicMock())

    delivered = s3_svc.deliver_template.call_args.kwargs["parameters"]
    return resp, svc, delivered


class TestTheFoundationRewrite:
    def test_the_stored_names_carry_the_tag_and_no_account_digits(self):
        resp, svc, delivered = _run_create("langfuse", {"project_name": "my-stack"})
        tag = _account_name_tag(ACCOUNT)

        assert svc.stored.parameters["project_name"] == f"fdn-{tag}"
        assert svc.stored.deployment_name == f"langfuse-{tag}"
        # The client-supplied project_name is replaced outright, not appended to.
        assert "my-stack" not in svc.stored.parameters["project_name"]

        for value in (svc.stored.parameters["project_name"], svc.stored.deployment_name):
            assert not (_account_substrings(ACCOUNT) & {
                value[i:i + _ACCOUNT_TAG_LEN] for i in range(len(value) - _ACCOUNT_TAG_LEN + 1)
            }), f"a digit run from the account id survived into {value!r}"
            assert not TWELVE_DIGITS.search(value)
        assert isinstance(resp, DeploymentResponse)

    def test_the_tfvars_the_packager_writes_carry_the_tag(self):
        """`project_name` reaches terraform ONLY through `deploy.auto.tfvars.json`, which
        `s3_delivery_service._generate_tfvars` builds by `json.dumps`-ing exactly this
        dict. It is not in the Step Functions key set and it is not a `TF_VAR_*` env var,
        so this call is the whole plumbing path."""
        _resp, _svc, delivered = _run_create("langfuse", {"project_name": "foundation"})
        assert delivered["project_name"] == f"fdn-{_account_name_tag(ACCOUNT)}"

    def test_the_response_publishes_the_tag_unmasked_and_still_no_account_digits(self):
        """`deployment_name` is deliberately not masked - it is the only string an operator
        can use to match a UI row to a console resource. That is only safe because the name
        no longer contains account digits, which is what this asserts."""
        resp, _svc, _delivered = _run_create("langfuse", {"project_name": "foundation"})
        body = resp.model_dump_json()

        assert resp.deployment_name == f"langfuse-{_account_name_tag(ACCOUNT)}"
        assert not TWELVE_DIGITS.search(body)
        for run in SIX_DIGITS.findall(body):
            assert run not in _account_substrings(ACCOUNT), (
                "the response published a six-digit run taken from the account id"
            )

    def test_running_the_branch_twice_appends_nothing(self):
        """Idempotence, at the route rather than in the arithmetic. A caller that submits
        an already-tagged name - which is what the UI shows them - must not get a second
        tag."""
        tag = _account_name_tag(ACCOUNT)
        _resp, svc, _d = _run_create(f"langfuse-{tag}", {"project_name": f"fdn-{tag}"})
        assert svc.stored.deployment_name == f"langfuse-{tag}"
        assert svc.stored.deployment_name.count(tag) == 1

    def test_two_accounts_get_two_different_stacks(self):
        _r1, svc1, _d1 = _run_create("langfuse", {}, account_id=ACCOUNT)
        _r2, svc2, _d2 = _run_create("langfuse", {}, account_id=OTHER_ACCOUNT)
        assert svc1.stored.parameters["project_name"] != svc2.stored.parameters["project_name"]

    def test_a_non_foundation_template_is_not_rewritten(self):
        """The rewrite is gated on `type == "foundation"`, which exactly one shipped
        template declares. Everything else keeps the name its caller chose."""
        svc = _FakeDeployService()
        template = _foundation_template()
        template.metadata.type = "usecase"
        catalog = MagicMock()
        catalog.get_template.return_value = template
        s3_svc = MagicMock()
        s3_svc.deliver_template.return_value = "k"
        sts = MagicMock()
        sts.get_caller_identity.return_value = {"Account": ACCOUNT}
        req = DeploymentCreate(
            deployment_name="langfuse", template_id="foundation-stack",
            iac_type="terraform", aws_region="us-east-2", parameters={},
        )

        with patch.object(deployments, "get_catalog", return_value=catalog), \
                patch.object(deployments, "get_deploy_svc", return_value=svc), \
                patch.object(deployments, "get_s3_svc", return_value=s3_svc), \
                patch.object(deployments, "get_pipeline_svc", return_value=MagicMock()), \
                patch.object(deployments.aws_clients, "client", return_value=sts):
            deployments.create_deployment(req, MagicMock())

        assert svc.stored.deployment_name == "langfuse"
        assert "project_name" not in svc.stored.parameters

    def test_an_sts_failure_appends_no_tag_rather_than_a_placeholder(self):
        """An unmeasured input is EXCLUDED. The deploy proceeds with the caller's own name,
        so it fails later on a duplicate resource name if one exists - which is loud -
        instead of baking a fabricated tag into live infrastructure."""
        svc = _FakeDeployService()
        catalog = MagicMock()
        catalog.get_template.return_value = _foundation_template()
        s3_svc = MagicMock()
        s3_svc.deliver_template.return_value = "k"
        sts = MagicMock()
        sts.get_caller_identity.side_effect = RuntimeError(
            f"AccessDenied: arn:aws:sts::{ACCOUNT}:assumed-role/ava/session is not authorized"
        )
        req = DeploymentCreate(
            deployment_name="langfuse", template_id="foundation-stack",
            iac_type="terraform", aws_region="us-east-2",
            parameters={"project_name": "foundation"},
        )

        with patch.object(deployments, "get_catalog", return_value=catalog), \
                patch.object(deployments, "get_deploy_svc", return_value=svc), \
                patch.object(deployments, "get_s3_svc", return_value=s3_svc), \
                patch.object(deployments, "get_pipeline_svc", return_value=MagicMock()), \
                patch.object(deployments.aws_clients, "client", return_value=sts):
            deployments.create_deployment(req, MagicMock())

        assert svc.stored.deployment_name == "langfuse"
        assert svc.stored.parameters["project_name"] == "foundation"

    def test_the_sts_failure_log_masks_the_account_id_in_the_error(self, caplog):
        """A denied GetCallerIdentity quotes the caller's own role ARN and the full twelve
        digits. `mask_aws_error` is what keeps that out of the log line."""
        svc = _FakeDeployService()
        catalog = MagicMock()
        catalog.get_template.return_value = _foundation_template()
        s3_svc = MagicMock()
        s3_svc.deliver_template.return_value = "k"
        sts = MagicMock()
        sts.get_caller_identity.side_effect = RuntimeError(
            f"AccessDenied: arn:aws:sts::{ACCOUNT}:assumed-role/ava-deploy/sess-1 denied"
        )
        req = DeploymentCreate(
            deployment_name="langfuse", template_id="foundation-stack",
            iac_type="terraform", aws_region="us-east-2", parameters={},
        )

        with caplog.at_level("WARNING"), \
                patch.object(deployments, "get_catalog", return_value=catalog), \
                patch.object(deployments, "get_deploy_svc", return_value=svc), \
                patch.object(deployments, "get_s3_svc", return_value=s3_svc), \
                patch.object(deployments, "get_pipeline_svc", return_value=MagicMock()), \
                patch.object(deployments.aws_clients, "client", return_value=sts):
            deployments.create_deployment(req, MagicMock())

        text = caplog.text
        assert "per-account name tag" in text
        assert not TWELVE_DIGITS.search(text)
        assert "assumed-role/ava-deploy/sess-1" not in text

    def test_the_log_line_redacts_the_tag_and_stays_lazy(self, caplog):
        """The tag holds no account digits, so this is no longer load-bearing for digit
        disclosure - it is kept because the tag is a deterministic digest of an enumerable
        twelve-digit space, which still makes it account-derived data in a shipped log."""
        tag = _account_name_tag(ACCOUNT)
        with caplog.at_level("INFO"):
            _run_create("langfuse", {"project_name": "foundation"})

        line = next(r for r in caplog.records if "Foundation-stack deploy" in r.getMessage())
        assert tag not in line.getMessage()
        assert "******" in line.getMessage()
        # Lazy %s formatting, not an f-string: the record keeps its args unrendered.
        assert line.args, "the log line was pre-formatted; use lazy %s logging"


# --- the claim that no migration is needed ----------------------------------------------


class TestNothingRecomputes:
    """Every consumer READS the stored name. These tests feed the destroy paths a record
    whose stored names are in the OLD digit form - the shape an existing DynamoDB row
    has - and assert the old values flow through untouched. That is what makes "no
    backfill, no dual-read window" a measured claim rather than a hope."""

    OLD_TAG = ACCOUNT[-6:]

    def _old_form_record(self, template_id: str) -> Deployment:
        return Deployment(
            deployment_id="11111111-2222-3333-4444-555555555555",
            deployment_name=f"langfuse-{self.OLD_TAG}",
            template_id=template_id,
            iac_type="terraform",
            aws_account=ACCOUNT,
            aws_region="us-east-2",
            s3_bucket="fsi-foundation-stack-0101010101",
            s3_key="bundles/foundation-stack.zip",
            parameters={"project_name": f"fdn-{self.OLD_TAG}"},
            status=DeploymentStatus.DEPLOYED,
            status_history=[
                StatusHistoryEntry(status="deployed", timestamp="2026-10-24T00:00:00"),
            ],
        )

    def test_destroying_a_pre_change_foundation_record_repackages_its_stored_name(self):
        """The foundation destroy path. Terraform destroy sees the tfvars inside the
        re-packaged bundle, so the parameters handed to `deliver_template` ARE what
        addresses the already-deployed resources. They must be the stored ones."""
        record = self._old_form_record("foundation-stack")
        svc = MagicMock()
        svc.get_deployment.return_value = record
        svc.update_status.return_value = record
        catalog = MagicMock()
        catalog.get_template.return_value = _foundation_template()
        s3_svc = MagicMock()
        s3_svc.deliver_template.return_value = "bundles/foundation-stack.zip"
        pipeline_svc = MagicMock()
        pipeline_svc.start_destroy_pipeline.return_value = (
            f"arn:aws:states:us-east-2:{ACCOUNT}:execution:ava-deploy:destroy-1"
        )

        with patch.object(deployments, "get_deploy_svc", return_value=svc), \
                patch.object(deployments, "get_catalog", return_value=catalog), \
                patch.object(deployments, "get_s3_svc", return_value=s3_svc), \
                patch.object(deployments, "get_pipeline_svc", return_value=pipeline_svc):
            deployments.destroy_deployment(record.deployment_id)

        params = s3_svc.deliver_template.call_args.kwargs["parameters"]
        assert params["project_name"] == f"fdn-{self.OLD_TAG}", (
            "destroy re-derived the project name instead of reading the stored one. That "
            "is the recompute this change would need a dual-read window for."
        )
        # And the generator is not consulted on this path at all.
        assert params["project_name"] != f"fdn-{_account_name_tag(ACCOUNT)}"

    def test_the_destroy_pipeline_input_carries_the_stored_deployment_name(self):
        record = self._old_form_record("foundation-stack")
        svc = PipelineService.__new__(PipelineService)  # no __init__: it builds a boto3 client
        job = {"name": "offboarding", "incoming_event": None, "outgoing_event": None}

        sfn_input = svc._build_execution_input(record, job, action="destroy")

        assert sfn_input["deployment_name"] == f"langfuse-{self.OLD_TAG}"
        # `project_name` is not in the SFN key set at all - PipelineInput emits a fixed
        # list - which is itself part of why nothing downstream can recompute it.
        assert "project_name" not in sfn_input["parameters"]
        assert "PROJECT_NAME" not in sfn_input["parameters"]

    def test_the_secrets_manager_lookup_uses_the_stored_name_verbatim(self):
        """The lookup the old residual-exposure note named as the migration blocker. Two
        facts about it: it reads the STORED name (so it tracks whatever DynamoDB holds),
        and it is gated on a `foundry-` template id while the rewrite fires only for
        `type == "foundation"` - so it never sees a tagged name in the first place."""
        record = self._old_form_record("foundry-claims")
        record.parameters = {"FRAMEWORK": "strands"}
        svc = MagicMock()
        svc.get_deployment.return_value = record
        svc.update_status.return_value = record
        pipeline_svc = MagicMock()
        pipeline_svc.sfn_client.start_execution.return_value = {
            "executionArn": f"arn:aws:states:us-east-2:{ACCOUNT}:execution:ava:destroy-1"
        }
        provisioner = MagicMock()

        import services.llm_gateway_provisioning as gw

        with patch.object(deployments, "get_deploy_svc", return_value=svc), \
                patch.object(deployments, "get_pipeline_svc", return_value=pipeline_svc), \
                patch.object(gw, "LLMGatewayProvisioningService", return_value=provisioner):
            deployments.destroy_deployment(record.deployment_id)

        kwargs = provisioner.revoke_virtual_key.call_args.kwargs
        assert kwargs["deployment_id"] == f"claims-strands-langfuse-{self.OLD_TAG}", (
            "the synthetic id was rebuilt from something other than the stored name"
        )

    def test_no_consumer_rederives_a_name_from_the_account_id(self):
        """The structural floor under everything above. Walks the route module and fails on
        any slice of an account-ish name - `account_id[-6:]`, `aws_account[:6]` and
        friends. If this fires, a dual-read window really is needed and the residual note
        at the generation site is wrong."""
        tree = ast.parse(inspect.getsource(deployments))
        offenders = []
        for node in ast.walk(tree):
            if not isinstance(node, ast.Subscript) or not isinstance(node.slice, ast.Slice):
                continue
            target = node.value
            name = getattr(target, "id", None) or getattr(target, "attr", None)
            if name and "account" in name.lower():
                offenders.append(f"{name}[...] at line {node.lineno}")
        assert not offenders, (
            "an account id is being sliced in api/routes/deployments.py: "
            f"{offenders}. Six digits of an account id is account-derived data on a "
            "viewer-visible field; use _account_name_tag."
        )


class TestTheDeployPathStillGetsTheRealAccountId:
    """The half that stops a "fix" that breaks deploys, re-asserted against a record that
    came out of the foundation rewrite. `pipeline_service._build_codebuild_env_vars` hands
    CodeBuild `AWS_ACCOUNT`; a masked or hashed value there fails inside the build, far
    from here, as a terraform error about an account of six hex characters."""

    def test_codebuild_receives_the_twelve_digits_not_the_tag(self):
        _resp, svc, _delivered = _run_create("langfuse", {"project_name": "foundation"})
        env = {e["name"]: e["value"] for e in PipelineService._build_codebuild_env_vars(svc.stored)}

        assert env["AWS_ACCOUNT"] == ACCOUNT
        assert TWELVE_DIGITS.fullmatch(env["AWS_ACCOUNT"])
        assert env["AWS_ACCOUNT"] != _account_name_tag(ACCOUNT)
        assert "*" not in env["AWS_ACCOUNT"]

    def test_the_tagged_project_name_also_reaches_codebuild_as_a_parameter(self):
        """Every stored parameter is looped into `EnvironmentVariablesOverride`, so the
        tag travels there too. Asserted so a reader can see that both values coexist: the
        real account id under AWS_ACCOUNT, the tag under project_name, neither confused
        for the other."""
        _resp, svc, _delivered = _run_create("langfuse", {"project_name": "foundation"})
        env = {e["name"]: e["value"] for e in PipelineService._build_codebuild_env_vars(svc.stored)}

        assert env["project_name"] == f"fdn-{_account_name_tag(ACCOUNT)}"

    def test_the_stored_record_and_the_response_disagree_on_the_account_id(self):
        _resp, svc, _delivered = _run_create("langfuse", {"project_name": "foundation"})
        resp = DeploymentResponse(**svc.stored.dict())

        assert svc.stored.aws_account == ACCOUNT
        assert resp.aws_account == "************"
        # ...and they AGREE on the name, which is the deliberate asymmetry.
        assert resp.deployment_name == svc.stored.deployment_name
