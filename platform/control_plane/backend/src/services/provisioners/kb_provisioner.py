"""Knowledge Base Provisioner — deploys KB MCP server to AgentCore Runtime + Gateway.

Idempotent: safe to retry on failure.
"""

import asyncio
import json
import logging
import time

import boto3
from botocore.exceptions import ClientError

from typing import Optional

from core.aws_paging import paginate_bounded
from core.config import settings
from core import aws_clients
from core.use_case_scope import scope_tags
from services.knowledge_service import KnowledgeService

logger = logging.getLogger(__name__)

RESOURCE_PREFIX = "ava-knowledge"


class KBProvisioner:
    """Provisions and tears down Knowledge Base MCP server infrastructure."""

    def __init__(self, knowledge_svc: KnowledgeService):
        self.svc = knowledge_svc
        self.iam = aws_clients.client("iam", settings.AWS_REGION)
        self.agentcore = aws_clients.client("bedrock-agentcore-control", settings.AWS_REGION)
        self.sts = aws_clients.client("sts", settings.AWS_REGION)
        self.account_id = self.sts.get_caller_identity()["Account"]

    def _resource_name(self, registration_id: str) -> str:
        return f"{RESOURCE_PREFIX}-{registration_id[:8]}"

    # -------------------------------------------------------------------------
    # Provision
    # -------------------------------------------------------------------------

    async def provision(self, registration_id: str, config: dict) -> None:
        name = self._resource_name(registration_id)
        knowledge_base_id = config["knowledge_base_id"]
        model_id = config.get("model_id", "us.anthropic.claude-sonnet-4-20250514-v2:0")

        try:
            # Step 1: IAM Role
            logger.info(f"[{registration_id}] Step 1: Ensuring IAM role")
            role_arn = self._ensure_iam_role(name, knowledge_base_id)
            self.svc.update_status(registration_id, "PROVISIONING", iam_role_arn=role_arn)

            await asyncio.sleep(10)  # IAM propagation

            # Step 2: AgentCore Runtime
            logger.info(f"[{registration_id}] Step 2: Ensuring AgentCore Runtime")
            runtime_id, runtime_arn = self._ensure_runtime(
                name, role_arn, knowledge_base_id, model_id,
                scope_use_case_id=config.get("scope_use_case_id"),
            )
            self.svc.update_status(registration_id, "PROVISIONING", runtime_id=runtime_id)

            self._wait_for_runtime(runtime_id)

            # Step 3: AgentCore Gateway
            logger.info(f"[{registration_id}] Step 3: Ensuring AgentCore Gateway")
            gateway_id, gateway_url = self._ensure_gateway(name, role_arn)
            self.svc.update_status(registration_id, "PROVISIONING", gateway_id=gateway_id)

            self._wait_for_gateway(gateway_id)

            # Step 4: Gateway Target
            logger.info(f"[{registration_id}] Step 4: Ensuring Gateway Target")
            target_id = self._ensure_gateway_target(gateway_id, name, runtime_arn)
            self.svc.update_status(registration_id, "PROVISIONING", target_id=target_id)

            # Done
            logger.info(f"[{registration_id}] Provisioning complete: {gateway_url}")
            self.svc.update_status(registration_id, "ACTIVE", gateway_endpoint=gateway_url)

        except Exception as e:
            logger.error(f"[{registration_id}] Provisioning failed: {e}")
            self.svc.update_status(registration_id, "FAILED", error_message=str(e))

    # -------------------------------------------------------------------------
    # Teardown
    # -------------------------------------------------------------------------

    async def teardown(self, registration_id: str, reg_data: dict) -> None:
        name = self._resource_name(registration_id)
        runtime_id = reg_data.get("runtime_id", "")
        gateway_id = reg_data.get("gateway_id", "")
        target_id = reg_data.get("target_id", "")

        try:
            self.svc.update_status(registration_id, "DELETING")

            logger.info(f"[{registration_id}] Teardown: removing gateway target")
            self._delete_gateway_target(gateway_id, target_id)

            await asyncio.sleep(15)

            logger.info(f"[{registration_id}] Teardown: removing gateway")
            self._delete_gateway(gateway_id)

            logger.info(f"[{registration_id}] Teardown: removing runtime")
            self._delete_runtime(runtime_id)

            logger.info(f"[{registration_id}] Teardown: removing IAM role")
            self._delete_iam_role(name)

            self.svc.update_status(registration_id, "DELETED")
            logger.info(f"[{registration_id}] Teardown complete")

        except Exception as e:
            logger.error(f"[{registration_id}] Teardown failed: {e}")
            self.svc.update_status(registration_id, "FAILED", error_message=f"Teardown failed: {e}")

    # -------------------------------------------------------------------------
    # Step 1: IAM Role
    # -------------------------------------------------------------------------

    def _ensure_iam_role(self, name: str, knowledge_base_id: str) -> str:
        role_name = f"{name}-role"

        try:
            resp = self.iam.get_role(RoleName=role_name)
            return resp["Role"]["Arn"]
        except self.iam.exceptions.NoSuchEntityException:
            pass

        trust_policy = {
            "Version": "2012-10-17",
            "Statement": [{
                "Effect": "Allow",
                "Principal": {"Service": "bedrock-agentcore.amazonaws.com"},
                "Action": "sts:AssumeRole",
                "Condition": {"StringEquals": {"aws:SourceAccount": self.account_id}},
            }],
        }

        resp = self.iam.create_role(
            RoleName=role_name,
            AssumeRolePolicyDocument=json.dumps(trust_policy),
            Description=f"MCP server role for knowledge base: {name}",
        )
        role_arn = resp["Role"]["Arn"]

        policy = {
            "Version": "2012-10-17",
            "Statement": [
                {
                    "Sid": "BedrockRetrieve",
                    "Effect": "Allow",
                    "Action": [
                        "bedrock:Retrieve",
                        "bedrock:RetrieveAndGenerate",
                        "bedrock:InvokeModel",
                        "bedrock:GetInferenceProfile",
                        "bedrock:InvokeModelWithResponseStream",
                    ],
                    "Resource": ["*"],
                },
                {
                    "Sid": "BedrockAgent",
                    "Effect": "Allow",
                    "Action": [
                        "bedrock:GetKnowledgeBase",
                        "bedrock:ListDataSources",
                        "bedrock:StartIngestionJob",
                        "bedrock:GetIngestionJob",
                    ],
                    "Resource": [f"arn:aws:bedrock:{settings.AWS_REGION}:{self.account_id}:knowledge-base/{knowledge_base_id}"],
                },
                {
                    "Sid": "ECRPull",
                    "Effect": "Allow",
                    "Action": ["ecr:GetAuthorizationToken"],
                    "Resource": ["*"],
                },
                {
                    "Sid": "ECRImage",
                    "Effect": "Allow",
                    "Action": ["ecr:BatchGetImage", "ecr:GetDownloadUrlForLayer"],
                    "Resource": [f"arn:aws:ecr:{settings.AWS_REGION}:{self.account_id}:repository/*"],
                },
                {
                    "Sid": "AgentCoreInvoke",
                    "Effect": "Allow",
                    "Action": ["bedrock-agentcore:InvokeAgentRuntime"],
                    "Resource": [f"arn:aws:bedrock-agentcore:{settings.AWS_REGION}:{self.account_id}:runtime/*"],
                },
            ],
        }

        self.iam.put_role_policy(RoleName=role_name, PolicyName="kb-access", PolicyDocument=json.dumps(policy))
        return role_arn

    def _delete_iam_role(self, name: str) -> None:
        role_name = f"{name}-role"
        try:
            self.iam.delete_role_policy(RoleName=role_name, PolicyName="kb-access")
        except ClientError:
            pass
        try:
            self.iam.delete_role(RoleName=role_name)
        except ClientError:
            pass

    # -------------------------------------------------------------------------
    # Step 2: AgentCore Runtime
    # -------------------------------------------------------------------------

    def _ensure_runtime(self, name: str, role_arn: str, knowledge_base_id: str, model_id: str,
                        scope_use_case_id: Optional[str] = None) -> tuple[str, str]:
        runtime_name = name.replace("-", "_") + "_runtime"

        # Scope attribution AT CREATION, not in a follow-up tag_resource. This is a
        # CreateAgentRuntime call site, so it mints a runtime that the Govern fleet read
        # will discover; without the tag it is reported as shadow A.I. (no
        # `ava:use-case-id`), which is correct but avoidable when the registration
        # declared a use case. Empty map when none was declared - `scope_tags` refuses to
        # invent one, and the API rejects `tags={}`, hence the conditional splat.
        tags = scope_tags(scope_use_case_id)

        try:
            resp = self.agentcore.create_agent_runtime(
                agentRuntimeName=runtime_name,
                description=f"Knowledge Base MCP server: {name}",
                roleArn=role_arn,
                agentRuntimeArtifact={
                    "containerConfiguration": {
                        "containerUri": settings.KB_MCP_IMAGE_URI,
                    }
                },
                networkConfiguration={"networkMode": "PUBLIC"},
                protocolConfiguration={"serverProtocol": "MCP"},
                environmentVariables={
                    "KNOWLEDGE_BASE_ID": knowledge_base_id,
                    "MODEL_ID": model_id,
                    "AWS_REGION": settings.AWS_REGION,
                },
                **({"tags": tags} if tags else {}),
            )
            return resp["agentRuntimeId"], resp["agentRuntimeArn"]
        except ClientError as e:
            if "ConflictException" in str(e) or "already exists" in str(e).lower():
                # PAGINATED. AWS has just told us this runtime EXISTS, so "not found in
                # the list" can only mean our list was incomplete. The replaced code was a
                # bare `list_agent_runtimes()` -- one default-size page, measured at **10**
                # against this account on 2026-11-12 where the true count is **31** -- so a
                # runtime on page 2 or 3 raised "exists but not found in list" and failed
                # the provision. The sibling `_ensure_gateway` in this same file threads
                # `nextToken` correctly for the identical pattern, which is the tell that
                # this was an oversight rather than a decision.
                page = paginate_bounded(
                    self.agentcore, "list_agent_runtimes", "agentRuntimes"
                )
                for rt in page.items:
                    if rt.get("agentRuntimeName") == runtime_name:
                        return rt["agentRuntimeId"], rt["agentRuntimeArn"]
                # Distinguish "we looked at everything and it is genuinely absent" from
                # "we could not finish looking". Both are errors, but only the first is a
                # statement about AWS, and conflating them sends the reader hunting for a
                # phantom runtime instead of a read failure.
                if page.failed or page.truncated or page.timed_out:
                    raise RuntimeError(
                        f"Runtime {runtime_name} exists per AWS, but the runtime list could not be "
                        f"read completely (failed={page.failed} truncated={page.truncated} "
                        f"timed_out={page.timed_out}, {len(page.items)} seen): {page.error or 'bounded walk'}"
                    )
                raise RuntimeError(
                    f"Runtime {runtime_name} exists per AWS, but was absent from a complete "
                    f"list of {len(page.items)} runtimes"
                )
            raise

    def _wait_for_runtime(self, runtime_id: str, timeout: int = 600) -> None:
        # AgentCore Runtime first-pull cold start measured at ~3m against this account on
        # 2026-12-10 (b24ffc6b: 183s, 38372510: 183s, c4691683: 198s). 120s was failing the
        # provision on every retry despite the runtime ultimately reaching READY. 600s
        # gives 3x headroom over the observed p100 - three datapoints from one deploy do
        # not pin variance, so a cold ECR pull or busy fleet host could push a minute
        # further. The caller runs on a background thread (routes/knowledge.py), so an
        # extra few minutes of patience costs nothing; a missed READY re-fails the record.
        start = time.time()
        while time.time() - start < timeout:
            resp = self.agentcore.get_agent_runtime(agentRuntimeId=runtime_id)
            status = resp.get("status", "")
            if status == "READY":
                return
            if status == "CREATE_FAILED":
                reason = resp.get("failureReason", "Unknown")
                raise RuntimeError(f"Runtime creation failed: {reason}")
            time.sleep(5)
        raise RuntimeError(f"Runtime did not become READY within {timeout}s")

    def _delete_runtime(self, runtime_id: str) -> None:
        if not runtime_id:
            return
        try:
            self.agentcore.delete_agent_runtime(agentRuntimeId=runtime_id)
        except ClientError:
            pass

    # -------------------------------------------------------------------------
    # Step 3: AgentCore Gateway
    # -------------------------------------------------------------------------

    def _ensure_gateway(self, name: str, role_arn: str) -> tuple[str, str]:
        gateway_name = f"{name}-gateway"

        try:
            resp = self.agentcore.create_gateway(
                name=gateway_name,
                description=f"MCP Gateway for knowledge base: {name}",
                protocolType="MCP",
                authorizerType="NONE",
                roleArn=role_arn,
            )
            return resp["gatewayId"], resp.get("gatewayUrl", "")
        except ClientError as e:
            if "ConflictException" in str(e) or "already exists" in str(e).lower():
                paginator_args = {}
                while True:
                    resp = self.agentcore.list_gateways(**paginator_args)
                    for gw in resp.get("items", resp.get("gateways", [])):
                        gw_name = gw.get("name", gw.get("gatewayName", ""))
                        if gw_name == gateway_name:
                            gw_id = gw.get("gatewayId", gw.get("gatewayIdentifier", ""))
                            return gw_id, gw.get("gatewayUrl", "")
                    next_token = resp.get("nextToken")
                    if not next_token:
                        break
                    paginator_args["nextToken"] = next_token
                raise RuntimeError(f"Gateway {gateway_name} exists but not found in list")
            raise

    def _wait_for_gateway(self, gateway_id: str, timeout: int = 60) -> None:
        start = time.time()
        while time.time() - start < timeout:
            resp = self.agentcore.get_gateway(gatewayIdentifier=gateway_id)
            status = resp.get("status", "")
            if status == "READY":
                return
            if status == "FAILED":
                reasons = resp.get("statusReasons", ["Unknown"])
                raise RuntimeError(f"Gateway creation failed: {reasons}")
            time.sleep(3)
        raise RuntimeError(f"Gateway did not become READY within {timeout}s")

    def _delete_gateway(self, gateway_id: str) -> None:
        if not gateway_id:
            return
        try:
            self.agentcore.delete_gateway(gatewayIdentifier=gateway_id)
        except ClientError as e:
            logger.warning(f"Gateway delete failed: {e}")

    # -------------------------------------------------------------------------
    # Step 4: Gateway Target
    # -------------------------------------------------------------------------

    def _ensure_gateway_target(self, gateway_id: str, name: str, runtime_arn: str) -> str:
        target_name = f"{name}-target"
        encoded_arn = runtime_arn.replace(":", "%3A").replace("/", "%2F")
        endpoint_url = f"https://bedrock-agentcore.{settings.AWS_REGION}.amazonaws.com/runtimes/{encoded_arn}/invocations?qualifier=DEFAULT"

        try:
            resp = self.agentcore.create_gateway_target(
                gatewayIdentifier=gateway_id,
                name=target_name,
                targetConfiguration={
                    "mcp": {
                        "mcpServer": {
                            "endpoint": endpoint_url,
                        }
                    }
                },
                credentialProviderConfigurations=[{
                    "credentialProviderType": "GATEWAY_IAM_ROLE",
                    "credentialProvider": {
                        "iamCredentialProvider": {
                            "service": "bedrock-agentcore",
                            "region": settings.AWS_REGION,
                        }
                    }
                }],
            )
            return resp["targetId"]
        except ClientError as e:
            if "ConflictException" in str(e) or "already exists" in str(e).lower():
                return ""
            raise

    def _delete_gateway_target(self, gateway_id: str, target_id: str) -> None:
        if not gateway_id or not target_id:
            return
        try:
            self.agentcore.delete_gateway_target(gatewayIdentifier=gateway_id, targetId=target_id)
        except ClientError as e:
            logger.warning(f"Gateway target delete failed: {e}")
