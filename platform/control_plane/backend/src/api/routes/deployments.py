"""Deployment CRUD API routes"""

from fastapi import APIRouter, HTTPException, Query, Request, UploadFile, File as FastAPIFile, Header
from pydantic import BaseModel
from typing import Optional, List, Dict, Any
import asyncio
import hashlib
import logging
import json
import time
import base64
import os
import subprocess
import glob as globmod
import uuid
import threading
from concurrent.futures import ThreadPoolExecutor

from botocore.config import Config
from botocore.exceptions import ClientError

from datetime import datetime
from models.deployment import (
    DeploymentCreate,
    DeploymentResponse,
    DeploymentStatus,
    ProvisioningEvidence,
    StatusHistoryEntry,
    classify_provisioning_evidence,
)
from services.deployment_service import DeploymentService
from services.s3_delivery_service import S3DeliveryService
from services.template_catalog import TemplateCatalog
from services.pipeline_service import PipelineService
from services.template_job_service import has_pipeline_jobs
from services.langfuse_provisioning import LangfuseProvisioningService
from core.config import settings
from fastapi import Depends as RBACDepends
from core.rbac import Role, audit_actor, require_role
from core import aws_clients
from core.security_utils import mask_aws_error
from core.deployment_outputs import mask_outputs

logger = logging.getLogger(__name__)
router = APIRouter(prefix="/deployments", tags=["deployments"])

_catalog = None

# In-memory store for async test results (safe for single-task ECS)
_test_results: dict[str, dict] = {}
_test_results_lock = threading.Lock()
_executor = ThreadPoolExecutor(max_workers=4)
_TEST_RESULT_TTL_SECONDS = 600  # 10 minutes


def _client_safe_error(summary: str, deployment_id: Optional[str] = None) -> str:
    """Log the exception under a correlation id and return the only text a caller may read.

    Must be called from inside an `except` block: `logger.exception` is what carries the
    traceback to the log, and the log is the only place the exception text goes.

    `str(e)` is not ours to hand out. Every call these routes wrap is a boto3 call, and
    botocore renders a `ClientError` with the service's own message copied verbatim, which
    for an AccessDenied is AWS's "User: <caller arn> is not authorized to perform:
    <action> on resource: <target arn>" - the account id, the ECS task role, and the
    bucket, state machine or log group. It used to reach the 500 body at ten sites in this
    file, and four of those also persisted it (see _fail_deployment).

    `summary` must stay a fixed literal, because it is interpolated before it reaches
    logging and a CR/LF in it would forge a log record. `deployment_id` is passed
    separately for that reason; it is safe to log because it is minted server-side
    (models/deployment.py, `default_factory=lambda: str(uuid.uuid4())`) and every caller
    below has already resolved it against DynamoDB, so it is a uuid rather than the
    caller's string by the time it gets here.
    """
    error_ref = uuid.uuid4().hex[:12]
    if deployment_id:
        logger.exception("%s [error_ref=%s deployment=%s]", summary, error_ref, deployment_id)
    else:
        logger.exception("%s [error_ref=%s]", summary, error_ref)
    return (
        f"{summary} (error_ref={error_ref}). The full traceback is in the backend logs "
        "under that error_ref."
    )


def _fail_deployment(svc: DeploymentService, deployment_id: str, summary: str) -> str:
    """Mark a deployment FAILED with a correlation id, and return the caller-safe text.

    `error_message` is not a private field. `GET /deployments/{id}/status` returns it
    verbatim and is gated at Role.VIEWER, so persisting `str(e)` there was the same
    disclosure as putting it in the 500 body, arriving one GET later and outliving the
    request. Both halves take the identical string from `_client_safe_error` so the
    stored record and the response cannot drift into disagreeing about what happened.

    A bookkeeping failure must never hide the real cause: if `update_status` itself raises
    - an invalid state transition, or a DynamoDB error - it is logged and swallowed and
    the caller still gets the original failure. One of the four call sites already did
    this with a nested try and the other three did not, so a failed transition there
    replaced a 500 naming the real problem with a ValueError from `update_status`. Having
    one owner for "record the failure" is what makes that consistent.
    """
    message = _client_safe_error(summary, deployment_id)
    try:
        svc.update_status(deployment_id, DeploymentStatus.FAILED, error_message=message)
    except Exception:
        logger.exception("Could not mark deployment %s FAILED", deployment_id)
    return message


def _no_destroy_path_refusal(deployment, template) -> "tuple[ProvisioningEvidence, str]":
    """The verdict and the 409 body for a destroy request against a template that has no
    destroy path. Both come back together so the log line and the response cannot end up
    describing two different classifications of the same record.

    WHY THIS IS NOT THE MIRROR OF THE CREATE GATE. `create_deployment` answers "no
    lifecycle jobs" by skipping the Step Functions pipeline, because a jobless template's
    deployment genuinely IS the S3 bundle delivery. There is no equivalent for destroy:
    packaging a bundle to S3 deletes nothing, so skipping the pipeline here would return
    200 and leave every resource the deployment created running and unowned. A silent
    non-deletion is far more dangerous than a loud failure, so this path keeps failing —
    it just stops failing opaquely. Before this, `start_destroy_pipeline` raised
    "Template '<id>' has no offboarding job defined" inside the try/except below, which
    turned it into a generic 500 "Destroy pipeline failed" AND marked the deployment
    FAILED, i.e. mutated the record on a request that did nothing.

    Three distinguishable outcomes, because "we cannot destroy this" and "there is nothing
    to destroy" are different facts and an operator acts differently on each. The third —
    "the record cannot tell us" — is deliberately NOT folded into the second: assuming the
    benign reading of an unmeasured input is how a live resource gets orphaned.

    Only two values are interpolated, and both have a constrained shape, so the string
    needs no masking and cannot forge a log record: `deployment_id` is minted server-side
    (`models/deployment.py`, `default_factory=lambda: str(uuid.uuid4())`) and
    `template.metadata.id` has passed `TemplateMetadata.validate_id` (alphanumeric plus
    hyphens). `deployment_name`, `error_message`, `failed_stage`, `s3_bucket`,
    `execution_arn` and `target_role_arn` are all deliberately absent — they are
    caller- or pipeline-supplied and two of them routinely hold an ARN.
    """
    verdict, reason = classify_provisioning_evidence(deployment)
    deployment_id = deployment.deployment_id
    template_id = template.metadata.id

    no_path = (
        f"template '{template_id}' declares no pipeline jobs, so there is no offboarding "
        "job for the destroy pipeline to run, and there is no S3-only destroy path"
    )

    if verdict is ProvisioningEvidence.NEVER_PROVISIONED:
        return verdict, (
            f"Nothing to destroy for deployment {deployment_id}: {no_path}. Its record "
            f"shows no infrastructure was ever provisioned ({reason}), so its deployment "
            "was the S3 bundle delivery alone and the bundle under its recorded s3_key is "
            "the only artifact. The record is left in its current status rather than "
            "reported as destroyed, because no teardown ran."
        )

    if verdict is ProvisioningEvidence.UNKNOWN:
        return verdict, (
            f"Cannot determine what deployment {deployment_id} provisioned, so refusing to "
            f"destroy it: {no_path}. Its record cannot say whether any infrastructure was "
            f"provisioned ({reason}), and unknown is not nothing. Confirm against the "
            "target account and region recorded on the deployment, remove any resources "
            "with the IaC under the template's deployment-pattern directory (terraform "
            "destroy / cdk destroy), then retire the record."
        )

    return verdict, (
        f"Cannot destroy deployment {deployment_id}: {no_path}. Its record shows "
        f"infrastructure was provisioned ({reason}), so reporting success here would "
        "leave those resources running and unowned. Remove them with the IaC under the "
        "template's deployment-pattern directory (terraform destroy / cdk destroy) "
        "against the account and region recorded on the deployment, then retire the "
        f"record. Giving template '{template_id}' an offboarding job is what would make "
        "this endpoint able to do it."
    )


#: Length of the account-derived tag baked into foundation-stack resource names. Six is
#: not a preference — it is what the tightest name cap in the Langfuse module leaves once
#: the fixed `fdn-` prefix and the module's own suffixes are subtracted. The arithmetic is
#: re-derived in full in `create_deployment` below; this constant and that comment must
#: move together.
_ACCOUNT_TAG_LEN = 6


def _account_name_tag(account_id: str) -> str:
    """Six stable characters that tell one account's foundation stack from another's,
    without putting a digit of the account id into a resource name.

    The prefix of ``sha256(<twelve digits>)``. Three properties the call site depends on:

    * **Stable and idempotent per account.** Pure function of the account id, no salt, no
      clock, no randomness — so the same account yields the same tag on every deploy, which
      is what makes the generated names addressable at all. A per-call random value would
      give two deploys in one account two different names and nothing could find either.
    * **Inside the same six-character budget** as the digit suffix it replaces, so no name
      cap moves. Lowercase hex, which every sanitiser and name charset downstream already
      accepts (S3 bucket names are lowercase-only; `[a-f]` is as legal as `[0-9]` to the
      ALB target-group, ElastiCache replication-group and ECS/IAM/RDS name rules).
    * **No account digits.** Nothing in a response, a log, a screenshot, a shared dashboard
      or a regex sweep of any of those reveals a digit of the account id.

    WHAT THIS IS NOT, STATED RATHER THAN IMPLIED. It is not a secret and it is not a
    one-way function in any useful sense, because the input space is tiny: an account id is
    twelve digits, so 10**12 candidates, and enumerating 10**12 SHA-256 digests is minutes
    of commodity GPU work. A six-hex-character prefix therefore narrows the account id to
    roughly 10**12 / 16**6, about 6e4 candidates, for anyone who bothers to build the
    table. That is FEWER surviving candidates than the 10**6 the old six-digit suffix left
    — so this is not "strictly less disclosure by every measure". What it removes is the
    entire class of INCIDENTAL disclosure (a partial account id matched by eye, by a
    grep, or against a half-known account), and it removes the account id from the data
    itself, which is what makes the field safe to render. It does not withstand a
    deliberate preimage search.

    The only form that would is a keyed HMAC with an install-scoped salt. Deliberately not
    taken here: the salt becomes a piece of key material whose loss makes every already
    deployed stack unaddressable by the control plane, which is a key-management decision
    and not this function's to make.

    COLLISIONS. 16**6 = 16,777,216 tags. By the birthday bound, P(any two accounts sharing
    a tag) is about 1 - exp(-n(n-1)/(2 * 16**6)): ~0.03% at 100 accounts, ~3% at 1,000,
    near-certain at 10,000. A collision is COSMETIC, not harmful, and the reason is that
    the tag's whole job is to separate ACCOUNTS: every resource it names is scoped per
    account and region (ALB target group, ElastiCache replication group, ECS cluster, IAM
    role, RDS cluster identifier), so two accounts sharing a tag still occupy separate
    namespaces and neither deploy can see the other's names. The one globally-named
    resource in the module — `aws_s3_bucket.langfuse` — carries its own
    `random_string.suffix`, so it is disambiguated without reference to this tag. And for
    comparison the scheme this replaces had a 10**6 space, 16.8x smaller, so collision
    probability goes DOWN, not up.

    Raises:
        ValueError: if `account_id` is not the twelve-digit shape. An unmeasured input is
            EXCLUDED, never defaulted. Hashing a blank or truncated value would return six
            characters that look exactly as measured as a real tag — `sha256("")` begins
            `e3b0c4` — and would then be baked into live resource names. The caller treats
            this the same way it treats an STS failure: no tag, and a warning.
    """
    candidate = (account_id or "").strip()
    if len(candidate) != 12 or not candidate.isdigit():
        # The rejected value is NOT quoted. Only its length, which is the thing that
        # failed, and a length is not an identifier.
        raise ValueError(
            "cannot derive an account name tag: expected a twelve-digit account id, "
            f"got {len(candidate)} character(s) of a non-account shape"
        )
    return hashlib.sha256(candidate.encode("utf-8")).hexdigest()[:_ACCOUNT_TAG_LEN]


def get_catalog():
    global _catalog
    if _catalog is None:
        extra = [settings.REFERENCE_IMPLEMENTATIONS_DIR] if settings.REFERENCE_IMPLEMENTATIONS_DIR else []
        _catalog = TemplateCatalog(templates_dir=settings.TEMPLATES_DIR, extra_dirs=extra)
    return _catalog


def get_deploy_svc():
    def _build():
        return DeploymentService(
            table_name=settings.DEPLOYMENTS_TABLE_NAME,
            region=settings.AWS_REGION,
        )

    return aws_clients.process_cached("deployments:get_deploy_svc", _build)


def get_s3_svc():
    def _build():
        return S3DeliveryService(region=settings.AWS_REGION)

    return aws_clients.process_cached("deployments:get_s3_svc", _build)


def get_pipeline_svc():
    def _build():
        return PipelineService(
            state_machine_arn=settings.STATE_MACHINE_ARN,
            region=settings.AWS_REGION,
        )

    return aws_clients.process_cached("deployments:get_pipeline_svc", _build)


# SYNC ON PURPOSE — the handlers below are `def`, not `async def`. They do blocking
# AWS / DynamoDB / database I/O, which on the single uvicorn event loop starves every
# other request in the process. FastAPI runs a plain `def` handler in its threadpool.
# Measurements and the regression gate: tests/test_api_route_handlers_are_sync.py.
@router.post("", status_code=201, response_model=DeploymentResponse)
def create_deployment(
    req: DeploymentCreate,
    request: Request,
    x_user_email: Optional[str] = Header(default=None, alias="x-user-email"),
    _=RBACDepends(require_role(Role.OPERATOR)),
):
    catalog = get_catalog()
    template = catalog.get_template(req.template_id)
    if not template:
        raise HTTPException(status_code=404, detail=f"Template not found: {req.template_id}")

    # Validate required parameters
    for param in template.metadata.parameters or []:
        if param.required and param.name not in req.parameters:
            raise HTTPException(status_code=400, detail=f"Required parameter missing: {param.name}")

    # Consult the Approval Policy engine BEFORE any state change so a
    # `deny` verdict blocks the deploy cleanly and an `auto_approve`
    # verdict creates an audit-only queue row. Failing this call is
    # non-fatal — a broken policy engine shouldn't take down deploys
    # (the resource_kind='application' + action='deploy' matches the
    # `AVA Default: Application deploy auto-approves` seed).
    try:
        from services import approval_policy_engine as _policy
        _deploy_verdict = _policy.evaluate(
            kind="application",
            resource_id=req.template_id,
            action="deploy",
        )
        if _deploy_verdict.mode == _policy.MODE_DENY:
            raise HTTPException(
                status_code=403,
                detail=(
                    f"Approval Policy denies deploying '{req.template_id}': "
                    f"{_deploy_verdict.reason or 'no reason given'}"
                ),
            )
    except HTTPException:
        raise
    except Exception as e:
        # Log and continue — deploy proceeds without a queue row rather
        # than fail on a policy-engine outage.
        logger.warning(f"Policy evaluate for deploy failed (continuing): {e}")
        _deploy_verdict = None

    # Auto-inject control plane VPC for foundation stack
    if template.metadata.type == "foundation" and settings.CONTROL_PLANE_VPC_ID:
        req.parameters.setdefault("existing_vpc_id", settings.CONTROL_PLANE_VPC_ID)

    # Auto-rewrite project_name for foundation-stack with a SHORT per-account tag.
    #
    # The langfuse module bakes its inputs into a chain of resources:
    #   var.name = "${var.project_name}-langfuse"        (root TF, main.tf)
    #   replication_group_id      = "${var.name}-langfuse-cache"  (redis.tf)  → 40-char cap
    #   aws_lb_target_group.name  = "${var.name}-langfuse"        (alb.tf)    → 32-char cap
    #   aws_s3_bucket.bucket      = "${var.name}-${var.name}-${random6}" (s3.tf) → 63-char
    #                               cap, and note it carries project_name TWICE
    #
    # The default project_name="foundation" (10 chars) fits all three. But every account
    # that deploys this stack would then create identically-named resources, so the name
    # carries a per-account tag.
    #
    # Strategy: replace the user-supplied project_name with `fdn-{6-char account tag}`
    # (10 chars total). `tttttt` below stands in for the tag; the arithmetic turns on its
    # LENGTH, which is `_ACCOUNT_TAG_LEN`, not on its content:
    #   ${project_name}-langfuse-langfuse       = "fdn-tttttt-langfuse-langfuse"       = 28 ✓ (≤32)
    #   ${project_name}-langfuse-langfuse-cache = "fdn-tttttt-langfuse-langfuse-cache" = 34 ✓ (≤40)
    #   bucket_prefix(=var.name)-var.name-rnd6  = 19 + 1 + 19 + 1 + 6                  = 46 ✓ (≤63)
    # Inverted, the caps allow project_name ≤ 14 (target group, the BINDING one), ≤ 16
    # (replication group) and ≤ 18 (bucket, which consumes it at 2x). 10 fits with 4 to
    # spare. Idempotent: skips if project_name is already "fdn-{tag}".
    #
    # THE ACCOUNT ID IS NO LONGER IN THESE NAMES. This block used to use
    # `account_id[-6:]`, putting six of the account's twelve digits into
    # `parameters["project_name"]` (stored in DynamoDB, baked into live resource names) and
    # into `deployment_name` (stored in DynamoDB and returned by every DeploymentResponse,
    # which deliberately does NOT mask it — see below). It now uses `_account_name_tag`,
    # a six-character SHA-256 prefix: same length, same stability and idempotence per
    # account, no account digits. Read that function's docstring before trusting the tag
    # with anything: it is NOT a secret, because a twelve-digit input space is enumerable,
    # and it says so in detail along with the collision arithmetic.
    #
    # NO MIGRATION, AND THAT WAS CHECKED RATHER THAN HOPED. A previous pass left generation
    # alone believing a backfill and a dual-read window were required. They are not, because
    # NOTHING RECOMPUTES EITHER NAME — every consumer READS the stored value:
    #   - destroy re-packages the bundle with the STORED `deployment.parameters`, so the
    #     tfvars terraform destroy sees carry the original project_name
    #     (s3_delivery_service._generate_tfvars writes `deploy.auto.tfvars.json` verbatim);
    #   - terraform state is keyed on `deployments/{deployment_id}/terraform.tfstate`, not
    #     on either name, in all three places that string is built;
    #   - no terraform, buildspec or shell code in the foundation path derives a name from
    #     `aws_caller_identity` / `$AWS_ACCOUNT`; the single apply-time account-id use in
    #     the module is an ECR registry hostname;
    #   - neither name is a DynamoDB key or a GSI key (pk is `DEPLOY#{deployment_id}`);
    #   - `project_name` never reaches the Step Functions input at all — PipelineInput emits
    #     a fixed key set that does not contain it;
    #   - the Secrets Manager id the old note named as the blocker does not in fact carry
    #     the tag: `llm_gateway_provisioning` truncates the synthetic id to `[:8]`, which is
    #     the head of the use-case name, and that path is gated on `template_id` starting
    #     with "foundry-" while this rewrite only fires for `type == "foundation"`
    #     (template id "foundation-stack"), so the two never meet.
    # So changing generation affects NEW deployments only; existing records keep their
    # stored names and keep resolving. One consequence is worth knowing rather than
    # discovering: the first foundation deploy in an account that already ran one under the
    # digit scheme will not collide with it, so it creates a SECOND parallel Langfuse stack
    # instead of failing on a duplicate name. That accidental duplicate-deploy guard is not
    # what the tag is for, and this template is documented "deploy once per account/region".
    #
    # THE API RESPONSE IS DELIBERATELY NOT MASKED. `deployment_name` in the response IS the
    # stored name and it is the only string an operator can use to match a row in the UI to
    # a resource in the AWS console; applications.py builds a synthetic id from a
    # CLIENT-SUPPLIED name, so a masked name in a response would produce a different id
    # than the server's. With no account digits in the name there is nothing left to mask.
    if template.metadata.type == "foundation":
        try:
            # Region-agnostic: get_caller_identity answers from the credentials, not the
            # endpoint, so there is no region tier to preserve. Routed so the account named
            # here is the identity that will actually create these resources.
            account_id = aws_clients.client("sts", None).get_caller_identity()["Account"]
            # Raises on anything that is not twelve digits, which the handler below treats
            # exactly like an STS failure: no tag rather than a fabricated one.
            account_tag = _account_name_tag(account_id)
            short_project = f"fdn-{account_tag}"
            current_project = req.parameters.get("project_name", "foundation")
            if current_project != short_project:
                req.parameters["project_name"] = short_project
            # deployment_name is the human-facing label (used in DDB), not baked into
            # resources. Keep it readable + distinct per account.
            if not req.deployment_name.endswith(account_tag):
                req.deployment_name = f"{req.deployment_name}-{account_tag}"
            # A LOG IS NOT EXEMPT, AND THE TAG IS STILL REDACTED HERE. The tag contains no
            # account digits, so this is no longer load-bearing for digit disclosure — it
            # is kept because the tag is a deterministic digest of an enumerable
            # twelve-digit space (see `_account_name_tag`), which makes it account-derived
            # data, and log sinks are shipped, searched and shared. Redaction is an exact
            # string substitution of the value just computed, not a pattern: six hex
            # characters are far too common a shape to mask generically, and a generic mask
            # would eat parts of the human-supplied name. Nothing reads this log back, so
            # redacting it costs nothing; the stored names and the response carry the real
            # tag, which is what operators correlate with.
            logger.info(
                "Foundation-stack deploy: deployment_name=%s project_name=%s "
                "(per-account name tag redacted in this log)",
                req.deployment_name.replace(account_tag, "******"),
                req.parameters["project_name"].replace(account_tag, "******"),
            )
        except Exception as e:
            # If the STS call fails — or returns something that is not a twelve-digit
            # account id — fall through with the original name. An unmeasured input is
            # EXCLUDED, never defaulted: no tag is appended, rather than a placeholder tag
            # that would be indistinguishable from a measured one in a resource name.
            # Better to let the deploy fail with a clear duplicate-name error than to
            # bake a fabricated tag into live infrastructure.
            #
            # The exception text is masked: a denied sts:GetCallerIdentity quotes the
            # caller's own assumed-role ARN and the full twelve-digit account id, which is
            # the whole identifier this block exists to keep out of resource names.
            logger.warning(
                "Could not derive the per-account name tag for foundation stack: %s",
                mask_aws_error(str(e)),
            )

    # Resolve foundation dependencies
    if template.metadata.dependencies:
        svc_check = get_deploy_svc()
        try:
            dep_outputs = svc_check.resolve_dependencies(template.metadata.dependencies)
            req.parameters.update(dep_outputs)
        except ValueError as e:
            raise HTTPException(status_code=400, detail=str(e))

        # Provision per-use-case Langfuse project if foundation stack provides it
        langfuse_host = dep_outputs.get("langfuse_host")
        langfuse_secret = dep_outputs.get("langfuse_secret_name")
        if langfuse_host and langfuse_secret:
            use_case_name = req.template_id.replace("foundry-", "") if req.template_id.startswith("foundry-") else req.deployment_name
            try:
                provisioner = LangfuseProvisioningService(
                    langfuse_host=langfuse_host,
                    langfuse_secret_name=langfuse_secret,
                    region=req.aws_region or settings.AWS_REGION,
                )
                project_info = provisioner.provision_project(use_case_name)
                req.parameters["ENABLE_TRACING"] = "true"
                req.parameters["LANGFUSE_HOST"] = langfuse_host
                req.parameters["LANGFUSE_SECRET_NAME"] = project_info["secret_name"]
                logger.info(f"Provisioned Langfuse project for {use_case_name}: {project_info['project_name']}")
            except Exception as e:
                logger.warning(f"Langfuse project provisioning failed: {e}. Using shared project.")
                req.parameters["ENABLE_TRACING"] = "true"
                req.parameters["LANGFUSE_HOST"] = langfuse_host
                req.parameters["LANGFUSE_SECRET_NAME"] = langfuse_secret

    svc = get_deploy_svc()
    deployment = svc.create_deployment(req)

    # Set cross-account fields from request
    if req.target_account_id:
        deployment.target_account_id = req.target_account_id
    if req.target_role_arn:
        deployment.target_role_arn = req.target_role_arn

    # Package template to S3
    try:
        s3_svc = get_s3_svc()
        pattern = template.get_deployment_pattern(req.iac_type)
        s3_key = s3_svc.deliver_template(
            template_path=template.path,
            template_id=req.template_id,
            deployment_id=deployment.deployment_id,
            iac_path=(pattern.path if pattern and pattern.path else "iac/terraform"),
            parameters=req.parameters,
            s3_bucket=deployment.s3_bucket,
        )
        deployment = svc.update_status(deployment.deployment_id, DeploymentStatus.PACKAGED, "Template packaged")
        deployment = svc.update_status(deployment.deployment_id, DeploymentStatus.DELIVERED, "Delivered to S3", s3_key=s3_key)
    except Exception:
        detail = _fail_deployment(svc, deployment.deployment_id, "Delivery failed")
        raise HTTPException(status_code=500, detail=detail)

    # Start the deployment pipeline (Step Functions) — only for templates that
    # declare lifecycle jobs.
    #
    # `start_pipeline` extracts the template's `onboarding` job and raises if there
    # isn't one. Calling it unconditionally therefore failed every deployment of a
    # jobless template at the last step, AFTER the template had already been
    # packaged and delivered to S3 — 22 of the 32 shipped templates declare no jobs.
    # A jobless template's deployment IS the S3 delivery above, which is why the
    # status has already advanced to DELIVERED. The destroy path uses the same gate to
    # REFUSE rather than to skip, because there is no S3-only destroy path; see
    # _no_destroy_path_refusal.
    if has_pipeline_jobs(template):
        try:
            pipeline_svc = get_pipeline_svc()
            execution_arn = pipeline_svc.start_pipeline(deployment, template)
            deployment.execution_arn = execution_arn
            svc.table.put_item(Item=svc._to_item(deployment))
        except Exception:
            # The "never let a bookkeeping failure hide the real cause" nested try that used to
            # be here now lives in _fail_deployment, so all four failure sites get it.
            detail = _fail_deployment(svc, deployment.deployment_id, "Pipeline start failed")
            raise HTTPException(status_code=500, detail=detail)
    else:
        logger.info(
            "Deployment %s: template '%s' declares no lifecycle jobs; "
            "delivered to S3 without a Step Functions execution.",
            deployment.deployment_id,
            req.template_id,
        )

    # Create an Approval Queue row for the deploy (audit trail).
    # * If policy said auto_approve → row starts APPROVED (no human
    #   blocking). The Queue's Approved tab gains an entry.
    # * If policy said require_approval → row starts pending (v2:
    #   deploy would block until an operator flips it; today we still
    #   let CodeBuild run because gating the pipeline mid-flight
    #   requires the Step Functions to consult the queue, which is a
    #   larger refactor). Flag: v2 gap.
    if _deploy_verdict is not None:
        try:
            from services import agent_registry_client as _reg
            # ONE DERIVATION. This compared the STRING LITERAL "auto_approve" rather than
            # `policy.MODE_AUTO_APPROVE`, so renaming the constant would have silently
            # matched nothing and landed every deploy `pending` with no error anywhere --
            # a fourth spelling of one decision across seven routes. See
            # `statuses_for_mode` in agent_registry_client.py for the whole story.
            _, _initial = _reg.statuses_for_mode(_deploy_verdict.mode)
            _reg.enqueue_approval(
                # We don't have a registry record for the deploy — pass a
                # synthetic dict so the queue row still carries useful
                # display info. The registry_record_id stays empty; the
                # queue's registry-status-flip hook will noop on it.
                record={
                    "recordId":    "",
                    "recordArn":   "",
                    "displayName": req.deployment_name,
                    "name":        req.template_id,
                },
                kind="application",
                requested_by=audit_actor(request, x_user_email),
                justification=(
                    f"Deploy '{req.template_id}' → deployment_id={deployment.deployment_id}"
                ),
                verdict=_deploy_verdict,
                initial_status=_initial,
                action="deploy",
                # THE ONE `enqueue_approval` CALL SITE THAT HAS A USE CASE. `DeploymentCreate`
                # already declares and validates `scope_use_case_id`, so the deploy decision
                # can be attributed without asking the operator a second time. Read off the
                # stored `deployment` rather than off `req`, so it is the value that was
                # actually persisted (both go through the same coercion; reading the record
                # means a future server-side default or correction travels here for free).
                # The other seven call sites pass nothing, deliberately: a registry record is
                # not a use case. Sparse at the far end - an unattributed deploy writes no
                # attribute at all.
                scope_use_case_id=deployment.scope_use_case_id,
            )
        except Exception as e:
            logger.warning(f"Approval queue row for deploy {deployment.deployment_id} failed: {e}")

    return DeploymentResponse(**deployment.dict())


@router.get("", response_model=List[DeploymentResponse])
def list_deployments(
    _=RBACDepends(require_role(Role.VIEWER)),
    status: Optional[str] = Query(None),
    template_id: Optional[str] = Query(None),
):
    svc = get_deploy_svc()
    try:
        deployments = svc.list_deployments(status=status, template_id=template_id)
        return [DeploymentResponse(**d.dict()) for d in deployments]
    except ClientError as e:
        code = e.response.get("Error", {}).get("Code", "")
        if code == "ResourceNotFoundException":
            return []
        raise
    except Exception as e:
        if "ResourceNotFoundException" in type(e).__name__ or "ResourceNotFoundException" in str(e):
            return []
        raise


@router.get("/templates/{template_id}/dependencies")
def get_template_dependencies(template_id: str, _=RBACDepends(require_role(Role.VIEWER))):
    catalog = get_catalog()
    template = catalog.get_template(template_id)
    if not template:
        raise HTTPException(status_code=404, detail="Template not found")

    if not template.metadata.dependencies:
        return []

    svc = get_deploy_svc()
    result = []
    for dep_id in template.metadata.dependencies:
        dep_template = catalog.get_template(dep_id)
        deployments = svc.list_deployments(template_id=dep_id)
        active = [d for d in deployments if d.status in (
            "delivered", "deployed",
            DeploymentStatus.DELIVERED.value, DeploymentStatus.DEPLOYED.value,
        )]
        # NOT masked, and that is not an oversight - see get_deployment_status below for
        # the route that is. These values are INPUTS, not display: `DeploymentCreate.tsx`
        # copies every entry into `form.parameters` and POSTs them to /deployments, where
        # they become the terraform tfvars of the dependent deploy (the same merge
        # `resolve_dependencies` performs server-side). `foundation-stack` publishes
        # `vpc_id`, `private_subnet_ids`, `security_group_id`, `langfuse_host` and
        # `langfuse_secret_name` here precisely so a dependent template can be wired to
        # them. Masking any of those would hand terraform asterisks and the deploy would
        # fail inside CodeBuild. Anyone narrowing this must move the prefill server-side
        # first.
        outputs = {}
        if active:
            latest = sorted(active, key=lambda d: d.created_at, reverse=True)[0]
            outputs = latest.outputs or {}
        result.append({
            "template_id": dep_id,
            "name": dep_template.metadata.name if dep_template else dep_id,
            "has_active_deployment": len(active) > 0,
            "outputs": outputs,
        })
    return result


@router.get("/{deployment_id}/status")
def get_deployment_status(deployment_id: str, _=RBACDepends(require_role(Role.VIEWER))):
    """Return current deployment status, history, outputs, and error info.

    Reads directly from DynamoDB for <500ms response time.

    `outputs` IS MASKED HERE TOO, and this route is the reason the mask had to be callable
    outside the model. It hand-builds its body, so `DeploymentResponse`'s validators never
    run on it - and it is not a minor path: `DeploymentDetail.tsx` polls it every 5s and
    OVERWRITES the outputs it already loaded from GET /deployments/{id} with whatever this
    returns. Masking only the model would have left the same map published masked on three
    routes and raw on the fourth, feeding the same component.

    Not applied to GET /deployments/templates/{id}/dependencies, deliberately: those
    outputs are not shown, they are turned into the NEXT deployment's terraform parameters
    (`DeploymentCreate.tsx` copies every entry into `form.parameters`, and
    `resolve_dependencies` does the same server-side). A masked `vpc_id` there would reach
    terraform as asterisks.
    """
    svc = get_deploy_svc()
    deployment = svc.get_deployment(deployment_id)
    if not deployment:
        raise HTTPException(status_code=404, detail="Deployment not found")

    return {
        "deployment_id": deployment.deployment_id,
        "status": deployment.status if isinstance(deployment.status, str) else deployment.status.value,
        "status_history": [entry.dict() for entry in deployment.status_history],
        "outputs": mask_outputs(deployment.outputs),
        "failed_stage": deployment.failed_stage,
        "error_message": deployment.error_message,
        "build_id": deployment.build_id,
    }


@router.get("/{deployment_id}/logs")
def get_deployment_logs(deployment_id: str, _=RBACDepends(require_role(Role.VIEWER))):
    """Retrieve CodeBuild execution logs for a deployment.

    Returns 404 if no build_id is associated with the deployment.
    """
    svc = get_deploy_svc()
    deployment = svc.get_deployment(deployment_id)
    if not deployment:
        raise HTTPException(status_code=404, detail="Deployment not found")

    if not deployment.build_id:
        raise HTTPException(status_code=404, detail="No build logs available for this deployment")

    try:
        pipeline_svc = get_pipeline_svc()
        logs = pipeline_svc.get_build_logs(deployment.build_id)
        return {"deployment_id": deployment_id, "build_id": deployment.build_id, "logs": logs}
    except Exception:
        detail = _client_safe_error("Failed to retrieve logs", deployment_id)
        raise HTTPException(status_code=500, detail=detail)


@router.get("/{deployment_id}/runtime-logs")
def get_runtime_logs(deployment_id: str, _=RBACDepends(require_role(Role.VIEWER))):
    """Tail AgentCore runtime APPLICATION_LOGS for a deployment.

    Requires the deployment to have been provisioned with
    enable_agentcore_observability=true (which sets agentcore_log_group_name in
    its outputs). Returns 404 if observability isn't enabled on the deployment.
    """
    svc = get_deploy_svc()
    deployment = svc.get_deployment(deployment_id)
    if not deployment:
        raise HTTPException(status_code=404, detail="Deployment not found")

    outputs = deployment.outputs or {}
    log_group = outputs.get("agentcore_log_group_name", "").strip()
    if not log_group:
        raise HTTPException(
            status_code=404,
            detail="AgentCore observability is not enabled for this deployment.",
        )

    try:
        pipeline_svc = get_pipeline_svc()
        logs = pipeline_svc.get_runtime_logs(log_group)
        return {
            "deployment_id": deployment_id,
            "log_group": log_group,
            "fleet_dashboard_url": outputs.get("fleet_dashboard_url", ""),
            "observability_console_url": outputs.get("agentcore_observability_console_url", ""),
            "logs": logs,
        }
    except Exception:
        detail = _client_safe_error("Failed to retrieve runtime logs", deployment_id)
        raise HTTPException(status_code=500, detail=detail)


@router.post("/{deployment_id}/destroy", status_code=200)
def destroy_deployment(deployment_id: str, _=RBACDepends(require_role(Role.OPERATOR))):
    """Initiate the offboarding/destroy pipeline for a DEPLOYED or FAILED deployment.

    Returns 409 Conflict in two cases, both of which leave the record untouched:

    * the deployment is in neither DEPLOYED nor FAILED status;
    * its template declares no lifecycle jobs, so there is no destroy path to run. The
      body then distinguishes "infrastructure was provisioned and must be removed another
      way", "nothing was ever provisioned" and "the record cannot say which" — see
      `_no_destroy_path_refusal`.
    """
    svc = get_deploy_svc()
    deployment = svc.get_deployment(deployment_id)
    if not deployment:
        raise HTTPException(status_code=404, detail="Deployment not found")

    current_status = DeploymentStatus(deployment.status)
    if current_status not in (DeploymentStatus.DEPLOYED, DeploymentStatus.FAILED):
        raise HTTPException(
            status_code=409,
            detail=f"Cannot destroy deployment in '{current_status.value}' status. Only DEPLOYED or FAILED deployments can be destroyed.",
        )

    # Foundry use cases use a synthetic template_id (foundry-<use_case>) that
    # doesn't resolve via the standard template catalog. Their deploys also
    # build the SFN input by hand (see applications.py). Match that here so
    # the UI Destroy button works for all 35 Foundry use cases — without this
    # branch, destroy silently fails at catalog.get_template() below.
    is_foundry = deployment.template_id and deployment.template_id.startswith("foundry-")

    if is_foundry:
        try:
            import json
            pipeline_svc = get_pipeline_svc()
            use_case_name = deployment.template_id.replace("foundry-", "")
            from services.pipeline_inputs import FoundryPipelineInput
            sf_input = {
                "deployment_id": deployment.deployment_id,
                "template_id": deployment.template_id,
                "deployment_name": deployment.deployment_name,
                "iac_type": deployment.iac_type or "terraform",
                "framework_id": deployment.framework_id,
                "aws_region": deployment.aws_region,
                "s3_bucket": deployment.s3_bucket,
                "s3_key": deployment.s3_key,
                "parameters": FoundryPipelineInput.from_dict(deployment.parameters or {}).to_sfn_parameters(),
                "target_account_id": None,
                "target_role_arn": None,
                "action": "destroy",
                "job": {
                    "name": "offboarding",
                    "incoming_event": f"{use_case_name}_offboarding_request",
                    "outgoing_event": f"{use_case_name}_offboarding_success",
                },
            }
            import time
            execution_name = f"destroy-{deployment.deployment_id}-{int(time.time())}"
            response = pipeline_svc.sfn_client.start_execution(
                stateMachineArn=pipeline_svc.state_machine_arn,
                name=execution_name,
                input=json.dumps(sf_input),
            )
            deployment = svc.update_status(deployment.deployment_id, DeploymentStatus.DESTROYING, "Destroy pipeline started")
            deployment.execution_arn = response["executionArn"]
            svc.table.put_item(Item=svc._to_item(deployment))
        except Exception:
            # Same summary as the standard-template path below on purpose: the traceback in
            # the log distinguishes which one ran, and the caller does not need to be told
            # which internal branch handled their destroy.
            detail = _fail_deployment(svc, deployment.deployment_id, "Destroy pipeline failed")
            raise HTTPException(status_code=500, detail=detail)
    else:
        # Standard template — look up via catalog, repackage, then run the
        # offboarding job via PipelineService.
        catalog = get_catalog()
        template = catalog.get_template(deployment.template_id)
        if not template:
            raise HTTPException(status_code=404, detail=f"Template not found: {deployment.template_id}")

        # No offboarding job means no destroy path at all. Checked HERE — before the
        # repackage below, which overwrites the deployment's bundle in S3 — so the
        # request fails cleanly instead of part-way through a teardown it cannot finish.
        # 22 of the 32 shipped templates declare no jobs; see _no_destroy_path_refusal for
        # why this refuses rather than mirroring create_deployment's skip-the-pipeline
        # gate, and for the three outcomes it distinguishes.
        if not has_pipeline_jobs(template):
            verdict, detail = _no_destroy_path_refusal(deployment, template)
            logger.warning(
                "Refusing destroy of deployment %s: template %s declares no pipeline jobs "
                "(provisioning evidence: %s)",
                deployment.deployment_id,
                template.metadata.id,
                verdict.value,
            )
            raise HTTPException(status_code=409, detail=detail)

        # Re-package template so destroy.sh is included in the zip
        try:
            s3_svc = get_s3_svc()
            pattern = template.get_deployment_pattern(deployment.iac_type)
            s3_key = s3_svc.deliver_template(
                template_path=template.path,
                template_id=deployment.template_id,
                deployment_id=deployment.deployment_id,
                iac_path=(pattern.path if pattern and pattern.path else "iac/terraform"),
                parameters=deployment.parameters,
                s3_bucket=deployment.s3_bucket,
            )
            deployment.s3_key = s3_key
        except Exception as e:
            logger.error(f"Destroy repackaging failed: {e}")

        try:
            pipeline_svc = get_pipeline_svc()
            execution_arn = pipeline_svc.start_destroy_pipeline(deployment, template)
            deployment = svc.update_status(deployment.deployment_id, DeploymentStatus.DESTROYING, "Destroy pipeline started")
            deployment.execution_arn = execution_arn
            svc.table.put_item(Item=svc._to_item(deployment))
        except Exception:
            detail = _fail_deployment(svc, deployment.deployment_id, "Destroy pipeline failed")
            raise HTTPException(status_code=500, detail=detail)

    # Best-effort: revoke the LLM Gateway virtual key + delete its Secrets
    # Manager secret. Only applies to Foundry deployments where Round 2 of
    # the gateway integration provisioned a per-deployment key. Failures
    # here never block destroy — the IaC teardown is what matters.
    if deployment.template_id and deployment.template_id.startswith("foundry-"):
        try:
            from services.llm_gateway_provisioning import LLMGatewayProvisioningService

            use_case_name = deployment.template_id.replace("foundry-", "")
            framework = (deployment.parameters or {}).get("FRAMEWORK") or deployment.framework_id or "strands"
            # Mirror the synthetic id used at deploy time so we hit the
            # same Secrets Manager name.
            synthetic_deployment_id = f"{use_case_name}-{framework}-{deployment.deployment_name}"
            gw_provisioner = LLMGatewayProvisioningService(
                region=deployment.aws_region or settings.AWS_REGION,
                deployments_table_name=settings.DEPLOYMENTS_TABLE_NAME,
            )
            gw_provisioner.revoke_virtual_key(
                use_case_name=use_case_name,
                framework=framework,
                deployment_id=synthetic_deployment_id,
            )
        except Exception as exc:
            logger.warning(f"LLM Gateway revoke failed (non-fatal): {exc}")

    return DeploymentResponse(**deployment.dict())


@router.post("/{deployment_id}/redeploy", status_code=200)
def redeploy_deployment(deployment_id: str, _=RBACDepends(require_role(Role.OPERATOR))):
    """Re-trigger the deployment pipeline for a DEPLOYED or FAILED deployment."""
    svc = get_deploy_svc()
    deployment = svc.get_deployment(deployment_id)
    if not deployment:
        raise HTTPException(status_code=404, detail="Deployment not found")

    current_status = DeploymentStatus(deployment.status)
    if current_status not in (DeploymentStatus.DEPLOYED, DeploymentStatus.FAILED):
        raise HTTPException(
            status_code=409,
            detail=f"Cannot redeploy from '{current_status.value}' status. Only DEPLOYED or FAILED deployments can be redeployed.",
        )

    catalog = get_catalog()
    template = catalog.get_template(deployment.template_id)
    if not template:
        raise HTTPException(status_code=404, detail=f"Template not found: {deployment.template_id}")

    # Re-package template to S3
    try:
        s3_svc = get_s3_svc()
        pattern = template.get_deployment_pattern(deployment.iac_type)
        s3_key = s3_svc.deliver_template(
            template_path=template.path,
            template_id=deployment.template_id,
            deployment_id=deployment.deployment_id,
            iac_path=(pattern.path if pattern and pattern.path else "iac/terraform"),
            parameters=deployment.parameters,
            s3_bucket=deployment.s3_bucket,
        )
        deployment.s3_key = s3_key
    except Exception:
        detail = _client_safe_error("Redeploy packaging failed", deployment_id)
        raise HTTPException(status_code=500, detail=detail)

    # Reset status to PENDING then advance through pipeline
    deployment.status = DeploymentStatus.PENDING
    deployment.error_message = None
    deployment.failed_stage = None
    deployment.outputs = {}
    deployment.status_history.append(
        StatusHistoryEntry(
            status=DeploymentStatus.PENDING.value,
            timestamp=datetime.utcnow().isoformat(),
            message="Redeployment initiated",
        )
    )
    svc.table.put_item(Item=svc._to_item(deployment))

    try:
        pipeline_svc = get_pipeline_svc()
        execution_arn = pipeline_svc.start_pipeline(deployment, template)
        deployment.execution_arn = execution_arn
        svc.table.put_item(Item=svc._to_item(deployment))
    except Exception:
        detail = _client_safe_error("Redeploy pipeline start failed", deployment_id)
        raise HTTPException(status_code=500, detail=detail)

    return DeploymentResponse(**deployment.dict())


class TestDeploymentRequest(BaseModel):
    payload: Dict[str, Any]


def _cleanup_stale_results() -> None:
    """Remove test results older than TTL to prevent memory leaks."""
    now = time.time()
    with _test_results_lock:
        stale_keys = [
            k for k, v in _test_results.items()
            if now - v.get("started_at_epoch", now) > _TEST_RESULT_TTL_SECONDS
        ]
        for k in stale_keys:
            del _test_results[k]


def _run_agentcore_test(test_id: str, runtime_arn: str, region: str, payload: dict, deployment_id: str) -> None:
    """Background worker that invokes AgentCore and stores the result."""
    start_time = time.time()
    try:
        # Configure extended timeout for long-running orchestrator operations (e.g., legacy_migration with "full" scope)
        agentcore_config = Config(
            read_timeout=600,  # 10 minutes - allows multi-agent parallel orchestrators to complete
            connect_timeout=10
        )
        agentcore_client = aws_clients.client("bedrock-agentcore", region, config=agentcore_config)
        payload_bytes = json.dumps(payload).encode("utf-8")

        response = agentcore_client.invoke_agent_runtime(
            agentRuntimeArn=runtime_arn,
            payload=payload_bytes,
        )

        result_text = ""
        for key in ("response", "body", "output"):
            if key in response:
                val = response[key]
                if hasattr(val, "read"):
                    result_text = val.read().decode("utf-8")
                    break
                elif isinstance(val, bytes):
                    result_text = val.decode("utf-8")
                    break
                elif isinstance(val, str):
                    result_text = val
                    break
                else:
                    result_text = json.dumps(val, default=str)
                    break

        if not result_text:
            resp_copy = {k: v for k, v in response.items() if k != "ResponseMetadata"}
            result_text = json.dumps(resp_copy, default=str)

        duration_ms = int((time.time() - start_time) * 1000)

        with _test_results_lock:
            _test_results[test_id].update({
                "status": "completed",
                "success": True,
                "response": result_text or "No response content",
                "duration_ms": duration_ms,
            })

    except Exception as e:
        duration_ms = int((time.time() - start_time) * 1000)
        error_msg = str(e)
        logger.error(f"AgentCore invocation failed for {deployment_id}: {error_msg}")

        with _test_results_lock:
            _test_results[test_id].update({
                "status": "completed",
                "success": False,
                "error": error_msg,
                "duration_ms": duration_ms,
            })


@router.post("/{deployment_id}/test", status_code=202)
def test_deployment(deployment_id: str, req: TestDeploymentRequest, _=RBACDepends(require_role(Role.OPERATOR))):
    """Start an async AgentCore runtime invocation and return a test_id for polling."""
    svc = get_deploy_svc()
    deployment = svc.get_deployment(deployment_id)
    if not deployment:
        raise HTTPException(status_code=404, detail="Deployment not found")

    current_status = deployment.status if isinstance(deployment.status, str) else deployment.status.value
    if current_status != "deployed":
        raise HTTPException(status_code=409, detail=f"Deployment is in '{current_status}' status. Only deployed runtimes can be tested.")

    outputs = deployment.outputs or {}
    runtime_arn = outputs.get("agentcore_runtime_arn") or outputs.get("runtime_arn")
    if not runtime_arn:
        raise HTTPException(status_code=400, detail="No runtime ARN found in deployment outputs. The deployment may not use AgentCore.")

    region = deployment.aws_region or settings.AWS_REGION

    _cleanup_stale_results()

    test_id = str(uuid.uuid4())
    with _test_results_lock:
        _test_results[test_id] = {
            "test_id": test_id,
            "status": "running",
            "started_at_epoch": time.time(),
        }

    _executor.submit(_run_agentcore_test, test_id, runtime_arn, region, req.payload, deployment_id)

    return {"test_id": test_id, "status": "running"}


@router.get("/{deployment_id}/test/{test_id}", status_code=200)
async def get_test_result(deployment_id: str, test_id: str, _=RBACDepends(require_role(Role.OPERATOR))):
    """Poll for the result of an async test invocation.

    OPERATOR, not VIEWER, and raised deliberately: every writer of `_test_results` is
    OPERATOR (`test_deployment`, `run_test_script`), so a VIEWER-gated read let the lowest
    role we have collect the output of an action it cannot take. What it collects is not
    innocuous - the AgentCore invoke path stores `str(e)` under "error" and the script path
    appends `str(e)` to raw subprocess stdout, so an AccessDenied there is AWS's "User:
    <caller arn> is not authorized to perform: ..." naming the account and the task role.

    Matching the reader to the writers is the fix rather than scrubbing those two strings,
    because an operator debugging why their own agent invocation failed is exactly who that
    text is for - "not authorized to perform bedrock-agentcore:InvokeAgentRuntime" IS the
    diagnosis. Redacting it would have cost the feature its point to close a hole that
    only existed because the role was wrong.
    """
    _cleanup_stale_results()

    with _test_results_lock:
        result = _test_results.get(test_id)

    if result is None:
        raise HTTPException(status_code=404, detail="Test result not found. It may have expired.")

    return result


@router.post("/{deployment_id}/upload-test-data", status_code=200)
async def upload_test_data(deployment_id: str, file: UploadFile = FastAPIFile(...), _=RBACDepends(require_role(Role.OPERATOR))):
    """Upload a test data file to the deployment's S3 data bucket.

    `async def` ON PURPOSE — the only async handler left in this module. `UploadFile.read`
    is genuinely awaitable, so this one cannot become a plain `def` like its neighbours.
    Everything else here is synchronous AWS work and is pushed to a thread explicitly:
    `get_deployment` is a DynamoDB read and `put_object` uploads the whole file body, so
    inline they would hold the single event loop for the length of the upload. Measured
    cost of that mistake elsewhere in this app: one 52.7s request made GET /ping time out.
    """
    svc = get_deploy_svc()
    deployment = await asyncio.to_thread(svc.get_deployment, deployment_id)
    if not deployment:
        raise HTTPException(status_code=404, detail="Deployment not found")

    outputs = deployment.outputs or {}
    bucket = outputs.get("s3_data_bucket") or outputs.get("s3_bucket") or deployment.s3_bucket
    if not bucket:
        raise HTTPException(status_code=400, detail="No S3 bucket found for this deployment.")

    s3_key = f"test-data/{deployment_id}/{file.filename}"

    try:
        contents = await file.read()

        def _put() -> None:
            s3_client = aws_clients.client("s3", deployment.aws_region or settings.AWS_REGION)
            s3_client.put_object(Bucket=bucket, Key=s3_key, Body=contents)

        await asyncio.to_thread(_put)
        logger.info(f"Uploaded test data to s3://{bucket}/{s3_key}")
        return {"s3_key": s3_key}
    except Exception:
        detail = _client_safe_error("Test data upload failed", deployment_id)
        raise HTTPException(status_code=500, detail=detail)


class RunScriptRequest(BaseModel):
    script_type: str = "agentcore"


def _run_test_script_bg(test_id: str, script_path: str, env: dict, cwd: str, deployment_id: str) -> None:
    """Background worker that runs a test script, streaming output incrementally."""
    start_time = time.time()
    accumulated_output = []
    try:
        proc = subprocess.Popen(
            ["bash", script_path],
            stdout=subprocess.PIPE,
            stderr=subprocess.STDOUT,
            text=True,
            env=env,
            cwd=cwd,
            bufsize=1,
        )
        for line in iter(proc.stdout.readline, ''):
            accumulated_output.append(line)
            with _test_results_lock:
                _test_results[test_id]["output"] = ''.join(accumulated_output)
        proc.stdout.close()
        proc.wait(timeout=300)
        duration_ms = int((time.time() - start_time) * 1000)
        with _test_results_lock:
            _test_results[test_id].update({
                "status": "completed",
                "success": proc.returncode == 0,
                "output": ''.join(accumulated_output),
                "exit_code": proc.returncode,
                "duration_ms": duration_ms,
            })
    except subprocess.TimeoutExpired:
        proc.kill()
        duration_ms = int((time.time() - start_time) * 1000)
        with _test_results_lock:
            _test_results[test_id].update({
                "status": "completed",
                "success": False,
                "output": ''.join(accumulated_output) + "\nScript execution timed out after 300 seconds.",
                "exit_code": -1,
                "duration_ms": duration_ms,
            })
    except Exception as e:
        duration_ms = int((time.time() - start_time) * 1000)
        logger.error(f"Script execution failed for {deployment_id}: {e}")
        with _test_results_lock:
            _test_results[test_id].update({
                "status": "completed",
                "success": False,
                "output": ''.join(accumulated_output) + f"\n{str(e)}",
                "exit_code": -1,
                "duration_ms": duration_ms,
            })


@router.post("/{deployment_id}/run-script", status_code=202)
def run_test_script(deployment_id: str, req: RunScriptRequest, _=RBACDepends(require_role(Role.OPERATOR))):
    """Start async test script execution and return a test_id for polling."""
    svc = get_deploy_svc()
    deployment = svc.get_deployment(deployment_id)
    if not deployment:
        raise HTTPException(status_code=404, detail="Deployment not found")

    use_case_name = deployment.template_id.replace("foundry-", "")
    framework = deployment.framework_id or "langchain_langgraph"
    region = deployment.aws_region or settings.AWS_REGION
    outputs = deployment.outputs or {}
    runtime_arn = outputs.get("agentcore_runtime_arn") or outputs.get("runtime_arn", "")

    from pathlib import Path
    fsi_root = Path(settings.FOUNDRY_USE_CASES_PATH).parent

    script_name = f"test_{req.script_type}.sh"
    script_path = fsi_root / "scripts" / "use_cases" / use_case_name / "test" / script_name

    if not script_path.exists():
        raise HTTPException(status_code=404, detail=f"Test script not found: {script_path}")

    env = os.environ.copy()
    env["USE_CASE_ID"] = use_case_name
    env["FRAMEWORK"] = framework
    env["AWS_REGION"] = region
    env["RUNTIME_ARN"] = runtime_arn
    env["PROJECT_ROOT"] = str(fsi_root.parent)

    _cleanup_stale_results()
    test_id = str(uuid.uuid4())
    with _test_results_lock:
        _test_results[test_id] = {
            "test_id": test_id,
            "status": "running",
            "started_at_epoch": time.time(),
        }

    _executor.submit(_run_test_script_bg, test_id, str(script_path), env, str(fsi_root), deployment_id)

    return {"test_id": test_id, "status": "running"}


@router.get("/{deployment_id}/sample-data", status_code=200)
def get_sample_data(deployment_id: str, _=RBACDepends(require_role(Role.VIEWER))):
    """Return sample test data for the deployment's use case."""
    svc = get_deploy_svc()
    deployment = svc.get_deployment(deployment_id)
    if not deployment:
        raise HTTPException(status_code=404, detail="Deployment not found")

    use_case_name = deployment.template_id.replace("foundry-", "")

    from pathlib import Path
    fsi_root = Path(settings.FOUNDRY_USE_CASES_PATH).parent
    samples_dir = fsi_root / "data" / "samples" / use_case_name

    if not samples_dir.exists():
        raise HTTPException(status_code=404, detail=f"No sample data found for use case: {use_case_name}")

    json_files = sorted(globmod.glob(str(samples_dir / "**" / "*.json"), recursive=True))
    if not json_files:
        raise HTTPException(status_code=404, detail=f"No sample JSON files found for use case: {use_case_name}")

    try:
        with open(json_files[0], "r", encoding="utf-8") as f:
            data = json.load(f)
        return data
    except Exception:
        # Not a boto3 call - this one reads a file off the image, so `str(e)` would hand
        # back an absolute container path instead of an ARN. Same treatment: a path is
        # free reconnaissance and tells the operator nothing the traceback does not.
        detail = _client_safe_error("Failed to read sample data")
        raise HTTPException(status_code=500, detail=detail)


@router.post("/{deployment_id}/provision-gateway", status_code=200)
def provision_gateway(deployment_id: str, _=RBACDepends(require_role(Role.OPERATOR))):
    """Provision a dedicated gateway for a deployed use case and attach to its runtime."""
    svc = get_deploy_svc()
    deployment = svc.get_deployment(deployment_id)
    if not deployment:
        raise HTTPException(status_code=404, detail="Deployment not found")
    # Allow both "deployed" and "deploying" — CodeBuild post_build calls this while
    # status is still DEPLOYING (Step Function sets DEPLOYED after build completes)
    if deployment.status not in ("deployed", "deploying"):
        return {"status": "skipped", "reason": f"Not deployed (status={deployment.status})"}

    svc._provision_gateway(deployment)

    # Re-read to get updated outputs
    deployment = svc.get_deployment(deployment_id)
    outputs = deployment.outputs or {}
    return {
        "status": "ok",
        "gateway_id": outputs.get("gateway_id"),
        "gateway_url": outputs.get("gateway_url"),
        "gateway_name": outputs.get("gateway_name"),
    }


@router.get("/{deployment_id}", response_model=DeploymentResponse)
def get_deployment(deployment_id: str, _=RBACDepends(require_role(Role.VIEWER))):
    svc = get_deploy_svc()
    deployment = svc.get_deployment(deployment_id)
    if not deployment:
        raise HTTPException(status_code=404, detail="Deployment not found")
    return DeploymentResponse(**deployment.dict())


@router.get("/{deployment_id}/source-zip")
def get_deployment_source_zip(
    deployment_id: str,
    _=RBACDepends(require_role(Role.VIEWER)),
):
    """Return a presigned URL to download the generated source zip.

    Only available for app-factory deployments that completed successfully.
    """
    svc = get_deploy_svc()
    deployment = svc.get_deployment(deployment_id)
    if not deployment:
        raise HTTPException(status_code=404, detail="Deployment not found")

    if not (deployment.template_id or "").startswith("app-factory-"):
        raise HTTPException(
            status_code=404,
            detail="Source download is only available for App Factory deployments",
        )

    outputs = deployment.outputs or {}
    bucket = outputs.get("source_zip_bucket") or deployment.s3_bucket
    key = outputs.get("source_zip_key")
    if not key:
        raise HTTPException(
            status_code=404,
            detail="Generated source zip not found for this deployment",
        )

    try:
        # Measured BEFORE the client is built, so one `credentials()` read covers both.
        # `ExpiresIn=900` used to be a flat literal, which is a promise this endpoint
        # cannot keep under a scoped role: S3 stops honouring a presigned URL the moment
        # the credentials that signed it expire, so the real lifetime is
        # min(900, credential time remaining) - as little as ~600s just before a refresh.
        # The failure surfaces later, as a signature error at click time, where it reads
        # as a broken link rather than as an expiry. Raising the number would not extend
        # the credential; it would only widen the gap. See aws_clients.presign_lifetime.
        lifetime = aws_clients.presign_lifetime(900)
        s3 = aws_clients.client("s3", settings.AWS_REGION)
        url = s3.generate_presigned_url(
            "get_object",
            Params={"Bucket": bucket, "Key": key},
            ExpiresIn=lifetime.effective_s,
        )
    except Exception as e:
        logger.error(f"Failed to presign source zip for {deployment_id}: {e}")
        raise HTTPException(status_code=500, detail="Failed to generate download URL")

    return {
        "download_url": url,
        "s3_bucket": bucket,
        "s3_key": key,
        # The true lifetime, in the RESPONSE rather than in a comment: the caller holding
        # the URL is the one who finds out it stopped working. `expires_at` is null when
        # the signing credentials' expiry is not measurable (the ambient path) - a derived
        # `now + 900` there would be a fabricated expiry, and `note` says so instead.
        "expires_in_seconds": lifetime.effective_s,
        "expires_at": lifetime.expires_at.isoformat() if lifetime.expires_at else None,
        "note": lifetime.note,
    }
