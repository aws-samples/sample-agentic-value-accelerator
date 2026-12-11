"""Deployment service for managing deployments in DynamoDB"""

import boto3
import logging
import json
from typing import Dict, List, Optional
from datetime import datetime

from botocore.exceptions import BotoCoreError, ClientError

from core.security_utils import mask_arn, mask_arn_in_text
from core.deployment_outputs import RUNTIME_ARN_OUTPUT_KEYS

# THE tag key, imported and never spelled out here - not even in a comment, so that
# "this module contains no literal spelling of the key" is a one-line, checkable pin
# (tests/test_deployment_use_case_tag.py asserts exactly that). `core/use_case_scope.py`
# is the single definition and `models/govern_agentcore.py` imports the same constant as
# SCOPE_TAG_KEY. A SECOND spelling of this key, differing only by a suffix, was already a
# shipped bug on this branch: the two Govern surfaces read different keys, so a tag
# written to satisfy either was invisible to the other. A literal here would re-open it.
from core.use_case_scope import AGENT_USE_CASE_TAG
from core import aws_clients
from models.deployment import (
    Deployment, DeploymentCreate, DeploymentStatus, StatusHistoryEntry, VALID_TRANSITIONS
)

logger = logging.getLogger(__name__)

# Output keys that can carry an AgentCore runtime ARN.
#
# MOVED, not copied. The tuple and its full derivation now live in
# `core/deployment_outputs.py`, because `DeploymentResponse` has to mask these same keys at
# the response boundary and a model cannot import this service - `deployment_service`
# imports `models.deployment` above, so the dependency only runs one way. core/ imports
# nothing but `re`, so both sides can read one list. A second copy beside it would drift,
# and the drift would be invisible until a runtime went untagged.
#
# The local name is kept so the two readers below, and anything outside this module that
# already reads it, are unaffected.
_RUNTIME_ARN_OUTPUT_KEYS = RUNTIME_ARN_OUTPUT_KEYS

#: The only service whose resources this module's tag write is allowed to touch. The ARN
#: is read out of an untrusted-ish outputs map, and `bedrock-agentcore-control.tag_resource`
#: on something that is not an AgentCore resource is a mis-tag, not an error we would see.
_AGENTCORE_ARN_SERVICE = "bedrock-agentcore"


def _generate_bucket_name(template_id: str) -> str:
    """Generate a unique S3 bucket name: fsi-<template>-<timestamp>. Max 63 chars."""
    from datetime import datetime
    ts = datetime.utcnow().strftime("%m%d%H%M%S")
    safe_id = template_id.replace("_", "-").replace(":", "-").lower()
    prefix = f"fsi-{safe_id[:30]}-{ts}"
    return prefix[:63].rstrip("-")


def _get_current_account() -> str:
    # Region-agnostic: get_caller_identity answers from the credentials, not the endpoint,
    # so there is no region tier to preserve and None is correct. Routed because the only
    # caller (create_deployment) records this as the deployment's aws_account next to an
    # aws_clients S3 bucket create - under a scoped role the ambient account id would name
    # a different account than the one the bucket is actually created in.
    sts = aws_clients.client("sts", None)
    return sts.get_caller_identity()["Account"]


def _runtime_arn_for_tagging(outputs: Dict[str, str]) -> Optional[str]:
    """The AgentCore runtime ARN from a deployment's outputs, or None.

    Returns None rather than a best guess for every non-AgentCore shape: a deploy whose
    outputs carry only a `ui_url` has no runtime to tag, and that is a real state. The
    service field is checked because the value comes out of a free-form outputs map and
    tagging the wrong resource type is a silent mis-attribution, not a visible failure.
    """
    for key in _RUNTIME_ARN_OUTPUT_KEYS:
        candidate = str((outputs or {}).get(key) or "").strip()
        if not candidate.startswith("arn:"):
            continue
        parts = candidate.split(":")
        if len(parts) >= 6 and parts[2] == _AGENTCORE_ARN_SERVICE:
            return candidate
    return None


def _region_from_arn(arn: str) -> Optional[str]:
    """The region field of an ARN, or None.

    The runtime is tagged in ITS OWN region, which is not necessarily the control plane's.
    `DeploymentService.region` is the region of the deployments TABLE, while a deploy can
    target `deployment.aws_region`; calling tag_resource in the wrong region returns
    ResourceNotFoundException, which this module swallows as a warning by design - i.e.
    the tag would silently never be written, which is the exact failure class being fixed.
    The ARN is self-describing, so it is the authority here.
    """
    parts = (arn or "").split(":")
    if len(parts) > 3 and parts[3]:
        return parts[3]
    return None


class DeploymentService:
    def __init__(self, table_name: str = "fsi-control-plane-deployments", region: str = "us-east-1"):
        self.table_name = table_name
        self.region = region
        self.dynamodb = aws_clients.resource("dynamodb", region)
        self.table = self.dynamodb.Table(table_name)

    def _to_item(self, deployment: Deployment) -> dict:
        item = {
            "pk": f"DEPLOY#{deployment.deployment_id}",
            "sk": "META",
            **deployment.dict(),
            "status_history": [e.dict() for e in deployment.status_history],
        }
        # Keep the scope anchor SPARSE. `.dict()` emits None for an unset Optional and
        # boto3 serialises that as a DynamoDB NULL, so the attribute would be present-
        # but-empty on every unattributed deployment. Two consequences, both bad: a
        # sparse GSI keyed on scope_use_case_id rejects the entire PutItem with
        # ValidationException for a NULL or "" key (an unrelated deploy starts failing),
        # and a NULL reads as a value rather than as "no attribution". Omission is the
        # only shape that is correct both before and after that index exists.
        #
        # The strip lives here, not at each call site, because _to_item is the single
        # place the item is built and route code calls it directly before its own
        # put_item at nine sites across four modules (api/routes/deployments.py x5,
        # applications.py x2, app_factory.py, frontier_agents.py) on top of the five
        # put_item calls in this file. A per-call-site strip would leave some of those
        # paths writing NULL, and the next one added would default to wrong.
        if not item.get("scope_use_case_id"):
            item.pop("scope_use_case_id", None)
        return item

    def _from_item(self, item: dict) -> Deployment:
        item.pop("pk", None)
        item.pop("sk", None)
        return Deployment(**item)

    def create_deployment(self, req: DeploymentCreate, created_by: str = "system") -> Deployment:
        bucket_name = _generate_bucket_name(req.template_id)
        account_id = _get_current_account()

        # Create the bucket in the same account
        s3 = aws_clients.client("s3", self.region)
        create_args = {"Bucket": bucket_name}
        if self.region != "us-east-1":
            create_args["CreateBucketConfiguration"] = {"LocationConstraint": self.region}
        s3.create_bucket(**create_args)

        deployment = Deployment(
            deployment_name=req.deployment_name,
            template_id=req.template_id,
            iac_type=req.iac_type,
            framework_id=req.framework_id,
            aws_account=account_id,
            aws_region=req.aws_region,
            s3_bucket=bucket_name,
            parameters=req.parameters,
            # Carried through verbatim. None stays None: this service does not resolve a
            # Foundry slug to a use case, so it has nothing to fall back to.
            scope_use_case_id=req.scope_use_case_id,
            created_by=created_by,
        )
        now = datetime.utcnow().isoformat()
        deployment.status_history.append(
            StatusHistoryEntry(status=DeploymentStatus.PENDING.value, timestamp=now, message="Deployment created")
        )
        self.table.put_item(Item=self._to_item(deployment))
        logger.info(f"Created deployment {deployment.deployment_id}")
        return deployment

    def get_deployment(self, deployment_id: str) -> Optional[Deployment]:
        resp = self.table.get_item(Key={"pk": f"DEPLOY#{deployment_id}", "sk": "META"})
        item = resp.get("Item")
        return self._from_item(item) if item else None

    def list_deployments(self, status: Optional[str] = None, template_id: Optional[str] = None) -> List[Deployment]:
        # Scan with optional filters (fine for control plane scale)
        filter_parts, attr_values = [], {}
        if status:
            filter_parts.append("status = :status")
            attr_values[":status"] = status
        if template_id:
            filter_parts.append("template_id = :tid")
            attr_values[":tid"] = template_id

        kwargs = {}
        if filter_parts:
            kwargs["FilterExpression"] = " AND ".join(filter_parts)
            kwargs["ExpressionAttributeValues"] = attr_values

        resp = self.table.scan(**kwargs)
        return [self._from_item(item) for item in resp.get("Items", []) if item.get("sk") == "META"]

    def update_status(self, deployment_id: str, new_status: DeploymentStatus,
                      message: Optional[str] = None, s3_key: Optional[str] = None,
                      error_message: Optional[str] = None,
                      outputs: Optional[Dict[str, str]] = None) -> Deployment:
        deployment = self.get_deployment(deployment_id)
        if not deployment:
            raise ValueError(f"Deployment not found: {deployment_id}")
        deployment.transition_to(new_status, message)
        if s3_key:
            deployment.s3_key = s3_key
        if error_message:
            deployment.error_message = error_message
        if outputs is not None and new_status == DeploymentStatus.DEPLOYED:
            deployment.outputs = outputs
        self.table.put_item(Item=self._to_item(deployment))
        logger.info(f"Updated deployment {deployment_id} to {new_status}")

        # Auto-provision a gateway when deployment succeeds
        if new_status == DeploymentStatus.DEPLOYED:
            self._provision_gateway(deployment)
            # Auto-publish the deployed app as an AGENT record in the AVA
            # registry (recordType=AGENT, tag Kind=agent + Source=foundry-deploy)
            # so it becomes discoverable in Registry → Agents. Best-effort —
            # registry outage doesn't block the deploy from being reported as
            # successful.
            self._auto_publish_as_agent(deployment)
            # Bind the deployed runtime to its registered use case AS AN AWS RESOURCE TAG.
            # Deliberately a sibling call with its own try/except rather than a block
            # inside _auto_publish_as_agent: the registry publish can fail on its own
            # (registry outage, policy-engine denial) and a tag write nested inside its
            # try would then be skipped - leaving the agent untagged, i.e. indistinguishable
            # from shadow A.I., because an unrelated service was down.
            self._tag_runtime_with_use_case(deployment)

        return deployment

    def _tag_runtime_with_use_case(self, deployment) -> None:
        """Best-effort: write the AGENT_USE_CASE_TAG tag onto the deployed AgentCore runtime.

        WHY A TAG AND NOT A SIDE TABLE
        ------------------------------
        AVA already knows this binding - `deployment.scope_use_case_id` is in the
        deployments table. Writing it again as a resource tag is not redundancy, it is the
        whole point: the tag lives ON THE RESOURCE, so AWS Config and the Resource Groups
        Tagging API can see it too. That is what makes HKMA Principle A.3 ("restrict the
        use of solutions not covered in the inventory") DETECTABLE WITHOUT CONSULTING AVA -
        an untagged AgentCore runtime IS the shadow-A.I. finding, and an auditor, a Config
        rule or an SCP can establish that from the AWS APIs alone. A side table can only
        ever say what AVA was told; a tag says what the account contains. It also survives
        AVA: if this control plane is turned off tomorrow, the attribution stays on the
        resource.

        Two Govern surfaces already READ this tag and nothing wrote it, which is why
        `FleetSummary.not_in_inventory` (the shadow-A.I. count) sat permanently equal to
        `total` under a Live badge - measured live at 0 of 38 agents in inventory. The
        readers are `govern_fleet_service._use_case_from_tags` and
        `govern_agentcore_service._read_scope_tag`; both match the key case-insensitively
        and both require the value to be a well-formed `uc-` id, which
        `Deployment.scope_use_case_id` already guarantees.

        IAM PREREQUISITE - GRANTED, AND THIS NOTE USED TO SAY OTHERWISE
        ---------------------------------------------------------------
        This needs `bedrock-agentcore:TagResource`. It IS granted, in three places, and
        the previous version of this paragraph asserted the opposite - which sent an
        operator looking for a missing grant that had already landed:

          * `infrastructure/modules/ecs/main.tf` - `ecs_task_bedrock_agentcore`
            ("bedrock-agentcore-access") and the dedicated `ecs_task_agent_tagging`
            policy (Sid `TagAgentResources`), which also covers `bedrock:TagResource`
            for classic agents and both `ListTagsForResource` reads.
          * `infrastructure/iam/ava-govern-role.yaml` - Sid `ScopeAttributionTagWrite`
            in the opt-in `AVAGovernWriteActions` managed policy, because this is a
            WRITE and must not sit in an always-on read policy. The matching READ is in
            `AgentCoreRead`/`BedrockAgentsRead` instead, so attribution stays measurable
            on a deployment that never opts into writes.

        So a failure here is now a real anomaly rather than the expected state - and the
        GRANT above is the whole reason for that, not any particular tag count. The gap
        this docstring was written for was never the write; it was the READ, which is what
        made every agent render as unattributed.

        THE TAG COUNT THAT USED TO CARRY THAT SENTENCE HAS MOVED TO ZERO, and the sentence
        does not depend on it. This read "Verified on the reference estate 2026-10-26: 23
        of 31 AgentCore runtimes and 7 of 7 classic agents already CARRY this tag, all
        resolving to registered use cases", which was a real reading on that date.
        RE-MEASURED 2026-11-29 in us-east-1 by paginating
        `bedrock-agentcore-control:ListAgentRuntimes` and calling `ListTagsForResource` on
        every runtime returned: 55 runtimes, 0 carrying the tag, 0 tag reads denied or
        errored. The zero-errors figure is what makes that a MEASURED ZERO rather than a
        gap in the read, so it is not a floor. Note the boundary: that predicate covers
        AgentCore runtimes only, so it says nothing about classic Bedrock agents.

        DO NOT READ THE ZERO AS EVIDENCE THIS WRITE IS BROKEN. The runtimes measured on
        2026-11-29 are not the ones measured on 2026-10-26 - they were recreated between
        the two reads - so most never passed through this code path and had no opportunity
        to be tagged by it. No cause beyond the recreation is asserted. If you need to know
        whether the write still works, tag a runtime and read it back, or run
        `tests/test_deployment_use_case_tag.py`; an untagged estate cannot answer it.

        A denial is still not an absent tag, and that distinction is modelled properly in
        `govern_agentcore_service._read_scope_tag` (SCOPE_TAGS_DENIED, scope_live=False).
        Note that `govern_fleet_service` does NOT yet make it: its tag read is a bare
        `except -> pass`, so a denied read is counted into `not_in_inventory` and renders
        as a red "shadow AI" number. Do not read that surface as evidence about tags.

        FAILURE CONTRACT
        ----------------
        Best-effort, exactly like `_auto_publish_as_agent`: a tagging failure logs a warning
        and never propagates, so it cannot turn a successful deploy into a failed one. A
        deployment with no declared use case, or with no AgentCore runtime in its outputs
        (a web-app deploy), is skipped quietly - that is a real state, not an error.
        `tag_resource` is additive and idempotent at the AWS level: it sets this one key and
        leaves every other tag on the runtime alone, so re-running it is safe and no
        ListTagsForResource read (the denied call) is needed first.
        """
        use_case_id = getattr(deployment, "scope_use_case_id", None)
        if not use_case_id:
            # No declared use case. Nothing to assert, and inventing one from the template
            # slug would attribute the runtime to an initiative nobody chose.
            logger.debug(
                "Deployment %s declares no scope_use_case_id; skipping %s tag.",
                getattr(deployment, "deployment_id", "?"), AGENT_USE_CASE_TAG,
            )
            return

        runtime_arn = _runtime_arn_for_tagging(getattr(deployment, "outputs", None) or {})
        if not runtime_arn:
            logger.debug(
                "Deployment %s has no AgentCore runtime ARN in outputs (keys checked: %s); "
                "skipping %s tag.",
                getattr(deployment, "deployment_id", "?"),
                ", ".join(_RUNTIME_ARN_OUTPUT_KEYS), AGENT_USE_CASE_TAG,
            )
            return

        region = (
            _region_from_arn(runtime_arn)
            or getattr(deployment, "aws_region", None)
            or self.region
        )
        try:
            client = aws_clients.client("bedrock-agentcore-control", region)
            client.tag_resource(
                resourceArn=runtime_arn,
                tags={AGENT_USE_CASE_TAG: use_case_id},
            )
        except (BotoCoreError, ClientError) as e:
            # The ARN is masked and so is the exception text: botocore's ClientError message
            # quotes AWS's own "User: <caller arn> is not authorized to perform ... on
            # resource: <target arn>", i.e. the account id and the task role, verbatim.
            # mask_arn_in_text keeps the error code, the operation and the resource tail -
            # which is what an operator needs to fix the IAM gap - without the account.
            logger.warning(
                "Use-case tagging failed for deployment %s (runtime %s in %s): %s. "
                "The deploy is unaffected; this runtime stays unattributed until "
                "bedrock-agentcore:TagResource is granted or the call is retried.",
                getattr(deployment, "deployment_id", "?"),
                mask_arn(runtime_arn), region, mask_arn_in_text(str(e)),
            )
        else:
            logger.info(
                "Tagged runtime %s in %s with %s=%s (deployment %s).",
                mask_arn(runtime_arn), region, AGENT_USE_CASE_TAG, use_case_id,
                getattr(deployment, "deployment_id", "?"),
            )

    def _auto_publish_as_agent(self, deployment):
        """Best-effort AGENT-record publication on successful deploy.

        Runtime_ref preference (in order):
          1. `ui_url` / `app_url` / `AmplifyUrl` / `dashboard_url`
             — user-facing URL, if the app has one.
          2. `agent_runtime_arn` — AgentCore Runtime ARN, if the deploy
             created one (any Foundry template that emits it).
          3. `agentcore_runtime_id` — bare id fallback.
          4. Deployment id — last-resort opaque handle.

        Runtime kind is derived from the outputs shape.
        """
        try:
            outputs = deployment.outputs or {}
            # Skip re-publishing if a prior deploy of the same template already
            # produced an agent record. We could dedupe by tag, but for v1 we
            # publish once per deployment_id and let the registry accumulate —
            # matches how MCP/A2A behave.
            frontend_url = (
                outputs.get("ui_url")
                or outputs.get("app_url")
                or outputs.get("AmplifyUrl")
                or outputs.get("dashboard_url")
                or ""
            )
            # PRE-EXISTING BUG, fixed. This read only two of the three spellings and
            # missed `runtime_arn` - the CANONICAL output name every Foundry template
            # declares in `iac/terraform/outputs.tf`, which the buildspec copies into the
            # record verbatim. So a Foundry deploy fell through the `elif runtime_arn`
            # branch below entirely and published as runtime="deployment" with the
            # deployment_id as its reference, instead of as an agent runtime with its ARN.
            # `_runtime_arn_for_tagging` checks all three in preference order and rejects
            # a non-AgentCore ARN. The same fix is applied in the
            # deployment_success_hook Lambda, which is the path that actually runs.
            runtime_arn = _runtime_arn_for_tagging(outputs) or ""
            runtime_id  = outputs.get("agentcore_runtime_id") or ""
            if frontend_url:
                runtime = "web-app"
                runtime_ref = frontend_url
            elif runtime_arn:
                runtime = "bedrock-agentcore-runtime"
                runtime_ref = runtime_arn
            elif runtime_id:
                runtime = "bedrock-agentcore-runtime"
                runtime_ref = runtime_id
            else:
                runtime = "deployment"
                runtime_ref = deployment.deployment_id

            display_name = getattr(deployment, "deployment_name", None) or deployment.template_id
            from services import agent_registry_client as _reg
            _reg.publish_deployed_app_as_agent(
                display_name=display_name,
                runtime=runtime,
                runtime_ref=runtime_ref,
                description=(
                    f"Auto-published on successful deploy of {deployment.template_id} "
                    f"(deployment_id={deployment.deployment_id})."
                ),
                capabilities=[],
                deployment_id=deployment.deployment_id,
                template_id=deployment.template_id,
                final_status="APPROVED",
            )
            logger.info(
                f"Auto-published agent record for deployment {deployment.deployment_id} "
                f"(runtime={runtime}, ref={runtime_ref[:60]}...)"
            )
        except Exception as e:
            # Registry may be unavailable / policy engine may deny — either
            # way this shouldn't fail the deploy status update.
            logger.warning(
                f"Auto-publish as agent failed for deployment {deployment.deployment_id}: {e}"
            )

    def _provision_gateway(self, deployment: Deployment):
        """Auto-create a dedicated gateway for the use case and point the runtime at it.

        Architecture:
        - The gateway is an MCP protocol endpoint with Cedar policy enforcement.
        - MCP tool servers (Lambda, etc.) are added as gateway targets.
        - The agent runtime connects TO the gateway (via GATEWAY_URL env var) to access tools.
        - Policies attached to the gateway control what the agent can do.

        This method:
        1. Creates a per-use-case gateway (or reuses existing)
        2. Waits for READY
        3. Updates the runtime's GATEWAY_URL env var to use this dedicated gateway
        """
        import time

        try:
            # Skip if deployment already has a gateway configured
            if deployment.outputs and deployment.outputs.get("gateway_id"):
                logger.info(f"Deployment {deployment.deployment_id} already has gateway")
                return

            # Derive use case name from template_id (e.g. "foundry-customer_service" -> "customer-service")
            use_case_name = deployment.template_id.replace("foundry-", "").replace("_", "-")
            gateway_name = f"{use_case_name}-gateway"

            agentcore = aws_clients.client("bedrock-agentcore-control", self.region)

            # Reuse the platform gateway's IAM role for per-use-case gateways.
            # (Previously hardcoded to a specific account's role ARN, which broke
            # in every other account and made per-use-case gateways un-attachable.)
            # Deriving it from the configured platform gateway keeps all gateways
            # on one role — the same role the ECS task is granted iam:PassRole for.
            from core.config import settings as _settings
            gateway_role_arn = None
            platform_gw_arn = _settings.GATEWAY_ARN or ""
            # Primary: read the platform gateway's actual role and reuse it.
            try:
                if platform_gw_arn:
                    platform_gw_id = platform_gw_arn.split("/")[-1]
                    plat = agentcore.get_gateway(gatewayIdentifier=platform_gw_id)
                    gateway_role_arn = plat.get("roleArn")
            except Exception as e:
                logger.warning(f"Could not read platform gateway role, will derive it: {e}")
            # Fallback: derive the PLATFORM gateway role name from the deploy's
            # name_prefix (gateway id looks like "<name_prefix>-gw-<suffix>"), so
            # per-use-case gateways still land on the real, PassRole-granted role.
            if not gateway_role_arn and platform_gw_arn:
                acct = platform_gw_arn.split(":")[4]
                gw_id = platform_gw_arn.split("/")[-1]           # <name_prefix>-gw-<suffix>
                name_prefix = gw_id.rsplit("-gw-", 1)[0]         # <name_prefix>
                gateway_role_arn = f"arn:aws:iam::{acct}:role/{name_prefix}-agentcore-gateway-role"
                logger.warning(f"Derived platform gateway role: {gateway_role_arn}")
            if not gateway_role_arn:
                # GATEWAY_ARN not configured — cannot safely create a gateway.
                # Fail loudly rather than create one with a bad role (which would
                # silently produce an un-attachable gateway).
                raise RuntimeError(
                    "Cannot provision use-case gateway: GATEWAY_ARN is not configured, "
                    "so the platform gateway role cannot be determined."
                )

            # Check if gateway already exists for this use case
            gateway_id = None
            gateway_url = ""
            existing = agentcore.list_gateways()
            for gw in existing.get("items", []):
                if gw.get("name") == gateway_name and gw.get("status") not in ("DELETING", "DELETE_FAILED"):
                    gateway_id = gw["gatewayId"]
                    gateway_url = gw.get("gatewayUrl", "")
                    logger.info(f"Gateway already exists for {use_case_name}: {gateway_id}")
                    break

            # Create gateway if it doesn't exist
            if not gateway_id:
                resp = agentcore.create_gateway(
                    name=gateway_name,
                    description=f"Dedicated gateway for {use_case_name} use case — Cedar policy enforcement",
                    roleArn=gateway_role_arn,
                    protocolType="MCP",
                    authorizerType="NONE",
                )
                gateway_id = resp["gatewayId"]
                gateway_url = resp.get("gatewayUrl", "")
                logger.info(f"Created gateway {gateway_id} for deployment {deployment.deployment_id}")

            # Wait for gateway to be READY
            start = time.time()
            timeout = 60
            while time.time() - start < timeout:
                gw_detail = agentcore.get_gateway(gatewayIdentifier=gateway_id)
                status = gw_detail.get("status", "")
                if status == "READY":
                    # Get the gateway URL from detail if not already set
                    if not gateway_url:
                        gateway_url = gw_detail.get("gatewayUrl", "")
                    break
                if status in ("FAILED", "DELETE_FAILED"):
                    logger.error(f"Gateway {gateway_id} failed: {gw_detail.get('statusReasons', [])}")
                    break
                time.sleep(3)

            # Get gateway URL (format: https://{id}.gateway.bedrock-agentcore.{region}.amazonaws.com/mcp)
            if not gateway_url:
                gateway_url = f"https://{gateway_id}.gateway.bedrock-agentcore.{self.region}.amazonaws.com/mcp"

            # Update the runtime's GATEWAY_URL env var to point to this dedicated gateway
            runtime_id = None
            if deployment.outputs:
                runtime_id = deployment.outputs.get("agentcore_runtime_id")
            if runtime_id:
                try:
                    # Get current runtime config (need all required fields for update)
                    runtime_detail = agentcore.get_agent_runtime(agentRuntimeId=runtime_id)
                    env_vars = runtime_detail.get("environmentVariables", {})
                    old_gateway = env_vars.get("GATEWAY_URL", "")

                    if old_gateway != gateway_url:
                        env_vars["GATEWAY_URL"] = gateway_url
                        # Read the three carry-over fields against what the API actually
                        # guarantees, because two of them are OPTIONAL on the GET and this
                        # code used to subscript all three. Measured on botocore 1.43.118:
                        #   GetAgentRuntime REQUIRED output: agentRuntimeArn, agentRuntimeId,
                        #     agentRuntimeName, agentRuntimeVersion, createdAt, lastUpdatedAt,
                        #     lifecycleConfiguration, roleArn, status
                        #   UpdateAgentRuntime REQUIRED input: agentRuntimeArtifact,
                        #     agentRuntimeId, roleArn
                        # So each field needs its own handling, not one blanket rule:
                        #  - roleArn is required on BOTH, so subscripting it is honest.
                        #  - networkConfiguration is optional on both: when the GET omits it,
                        #    OMIT it from the update rather than failing. Passing None would
                        #    be a different request from passing nothing.
                        #  - agentRuntimeArtifact is optional on the GET but REQUIRED on the
                        #    update, so its absence means the update is IMPOSSIBLE. That is a
                        #    hard stop, not something to default.
                        # Before this, a missing optional raised KeyError straight into the
                        # broad `except` below, which logged "Failed to update runtime
                        # GATEWAY_URL" - so the rewrite silently did not happen and the
                        # runtime kept pointing at the wrong gateway while the deployment
                        # reported success.
                        artifact = runtime_detail.get("agentRuntimeArtifact")
                        if artifact is None:
                            raise RuntimeError(
                                "GetAgentRuntime returned no agentRuntimeArtifact, which "
                                "UpdateAgentRuntime requires, so GATEWAY_URL cannot be "
                                "rewritten for this runtime"
                            )
                        update_kwargs = {
                            "agentRuntimeId": runtime_id,
                            "roleArn": runtime_detail["roleArn"],
                            "agentRuntimeArtifact": artifact,
                            "environmentVariables": env_vars,
                        }
                        network = runtime_detail.get("networkConfiguration")
                        if network is not None:
                            update_kwargs["networkConfiguration"] = network
                        agentcore.update_agent_runtime(**update_kwargs)
                        logger.info(f"Updated runtime {runtime_id} GATEWAY_URL: {old_gateway} -> {gateway_url}")
                    else:
                        logger.info(f"Runtime {runtime_id} already points to {gateway_url}")
                except Exception as re:
                    # The gateway is built but the runtime still points elsewhere, so this is
                    # a real functional failure and not a cosmetic one. Record it on the
                    # deployment so the caller is not told the wiring succeeded; the log alone
                    # was invisible to anyone reading the deployment. mask_arn_in_text first -
                    # masking the account id first breaks the ARN regex and leaves
                    # assumed-role/<role>/<session> exposed.
                    masked = mask_arn_in_text(str(re))
                    logger.error(f"Failed to update runtime GATEWAY_URL: {masked}")
                    deployment.outputs = deployment.outputs or {}
                    deployment.outputs["gateway_url_rewrite_error"] = masked

            # Store gateway info in deployment outputs
            deployment.outputs = deployment.outputs or {}
            deployment.outputs["gateway_id"] = gateway_id
            deployment.outputs["gateway_url"] = gateway_url
            deployment.outputs["gateway_name"] = gateway_name
            self.table.put_item(Item=self._to_item(deployment))

        except Exception as e:
            logger.error(f"Failed to provision gateway for deployment {deployment.deployment_id}: {e}")

    def store_outputs(self, deployment_id: str, outputs: Dict[str, str]) -> Deployment:
        """Store IaC outputs (endpoints, ARNs, resource IDs) in the deployment record."""
        deployment = self.get_deployment(deployment_id)
        if not deployment:
            raise ValueError(f"Deployment not found: {deployment_id}")
        deployment.outputs = outputs
        deployment.updated_at = datetime.utcnow().isoformat()
        self.table.put_item(Item=self._to_item(deployment))
        logger.info(f"Stored {len(outputs)} outputs for deployment {deployment_id}")
        return deployment

    def record_failure_stage(self, deployment_id: str, stage: str,
                             error_message: str) -> Deployment:
        """Record which pipeline stage failed and the error details.

        Transitions the deployment to FAILED status, sets the failed_stage
        and error_message fields, and persists to DynamoDB.
        """
        deployment = self.get_deployment(deployment_id)
        if not deployment:
            raise ValueError(f"Deployment not found: {deployment_id}")
        deployment.transition_to(DeploymentStatus.FAILED, message=f"Failed at {stage}: {error_message}")
        deployment.failed_stage = stage
        deployment.error_message = error_message
        self.table.put_item(Item=self._to_item(deployment))
        logger.info(f"Recorded failure at stage {stage} for deployment {deployment_id}")
        return deployment

    def resolve_dependencies(self, dependencies: list) -> Dict[str, str]:
        """Resolve foundation outputs for dependency template IDs.
        Returns merged outputs dict. Raises if any dependency not delivered."""
        merged = {}
        for dep_template_id in dependencies:
            # Find a delivered/deployed deployment for this template
            deps = self.list_deployments(template_id=dep_template_id)
            active = [d for d in deps if d.status in (
                DeploymentStatus.DELIVERED.value, DeploymentStatus.DELIVERED,
                DeploymentStatus.DEPLOYED.value, DeploymentStatus.DEPLOYED,
            )]
            if not active:
                raise ValueError(f"Required foundation '{dep_template_id}' has no active deployment")
            # Use the most recent one
            latest = sorted(active, key=lambda d: d.created_at, reverse=True)[0]
            # Merge IaC outputs (e.g. langfuse_host, langfuse_secret_name, vpc_id)
            if latest.outputs:
                merged.update(latest.outputs)
        return merged
