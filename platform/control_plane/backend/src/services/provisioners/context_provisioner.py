"""Context Graph Provisioner — provisions an AWS Context graph with connections
to already-registered Knowledge sources (Data Lakes + Knowledge Bases).

Wire protocol
-------------
AWS Context has no public boto3 service model during preview. All Context
API calls go through ``ContextSigV4Client`` — a thin REST client against
``https://context.<region>.api.aws`` signed with SigV4 (service name
``context``). The wire shapes are derived from the AWS Context console HAR
capture and documented alongside each call site.

Idempotency
-----------
Role names, connection names, and the agent-context name are deterministic
from the registration_id, so a retry after a mid-provision crash picks up at
the step that failed. Each IAM sub-step tolerates ``EntityAlreadyExists``;
Context API calls carry a ``clientToken`` for de-duplication.
"""
from __future__ import annotations

import asyncio
import json
import logging
import uuid
from typing import Any

from botocore.exceptions import ClientError

from core import aws_clients
from core.config import settings
from services.knowledge_service import KnowledgeService
from services.provisioners.context_sigv4 import ContextApiError, ContextSigV4Client

logger = logging.getLogger(__name__)

RESOURCE_PREFIX = "ava-context"


class ContextProvisioner:
    """Create and tear down an AWS Context graph fronting one or more AVA
    Knowledge sources.

    The service object that owns this provisioner also holds the DynamoDB
    knowledge table; this class is the orchestration layer.
    """

    def __init__(self, knowledge_svc: KnowledgeService):
        self.svc = knowledge_svc
        self.iam = aws_clients.client("iam", settings.AWS_REGION)
        self.sts = aws_clients.client("sts", settings.AWS_REGION)
        self.lf = aws_clients.client("lakeformation", settings.AWS_REGION)
        self.account_id = self.sts.get_caller_identity()["Account"]
        # AWS Context has no public boto3 service model during preview, so we
        # call its REST endpoint (context.<region>.api.aws) directly with
        # SigV4 — the same wire shape the console uses, derived from console
        # HAR captures.
        self._ctx = ContextSigV4Client(region=settings.AWS_REGION)
        # AgentCore control plane is always available in this account's boto3 build
        # (it is the same client the KB/Data-Lake provisioners use), so eager is fine.
        self.agentcore = aws_clients.client("bedrock-agentcore-control", settings.AWS_REGION)

    # ------------------------------------------------------------------ names

    def _resource_name(self, registration_id: str) -> str:
        """Compact, deterministic name — same shape as sibling provisioners."""
        return f"{RESOURCE_PREFIX}-{registration_id[:8]}"

    # ---------------------------------------------------------------- source

    def _resolve_source(self, source_ref: dict) -> dict | None:
        """Turn a ContextSourceRef into {type, arn, source_registration}.

        Returns None (and logs) when the referenced registration is missing
        or not in a state that can be attached (must be ACTIVE and of a
        supported type).
        """
        src = self.svc.get(source_ref["registration_id"])
        if not src:
            logger.warning("Context source registration %s not found", source_ref["registration_id"])
            return None
        if src.status != "ACTIVE":
            logger.warning(
                "Context source %s is in status %s (needs ACTIVE); skipping",
                src.registration_id, src.status,
            )
            return None
        if src.type == "data_lake":
            # The data-lake registration carries the Glue database list; the
            # catalog is the account's default catalog for now. ARNs follow
            # the documented shape.
            return {
                "type": "data_lake",
                "source_type": "GLUE_DATA_CATALOG",
                "arn": f"arn:aws:glue:{settings.AWS_REGION}:{self.account_id}:catalog",
                "config": src.config,
                "source_registration": src,
            }
        if src.type == "knowledge_base":
            kb_id = src.config.get("knowledge_base_id")
            return {
                "type": "knowledge_base",
                "source_type": "BEDROCK_MANAGED_KB",
                "arn": f"arn:aws:bedrock:{settings.AWS_REGION}:{self.account_id}:knowledge-base/{kb_id}",
                "config": src.config,
                "source_registration": src,
            }
        logger.warning("Source %s has unsupported type %r for Context attach", src.registration_id, src.type)
        return None

    # ---------------------------------------------------- IAM role helpers

    def _role_arn(self, role_name: str) -> str:
        return f"arn:aws:iam::{self.account_id}:role/{role_name}"

    def _create_role(self, role_name: str, assume_doc: dict, inline_name: str, inline_doc: dict) -> str:
        """Create (or reuse) a role + attach an inline policy. Returns role ARN."""
        try:
            self.iam.create_role(
                RoleName=role_name,
                AssumeRolePolicyDocument=json.dumps(assume_doc),
                Description=f"Managed by AVA Context provisioner - {role_name}",
                Tags=[
                    {"Key": "ava:owner", "Value": "capabilities-context"},
                    {"Key": "ava:resource-prefix", "Value": RESOURCE_PREFIX},
                ],
            )
        except ClientError as e:
            if e.response["Error"]["Code"] != "EntityAlreadyExists":
                raise
        self.iam.put_role_policy(
            RoleName=role_name,
            PolicyName=inline_name,
            PolicyDocument=json.dumps(inline_doc),
        )
        return self._role_arn(role_name)

    def _ingestion_role(self, name: str, source: dict) -> str:
        """Trust the source service, grant it context:IngestContextGraph scoped
        to a specific source ARN — the confused-deputy pattern the docs ship.

        Role name carries a per-source suffix so attaching a second source
        does not overwrite the inline policy that the first source's role
        depends on.
        """
        source_service = (
            "glue.amazonaws.com" if source["type"] == "data_lake" else "bedrock.amazonaws.com"
        )
        # 12 hex chars (~48 bits of UUID entropy) makes a collision between
        # two sources on the same graph vanishingly unlikely. IAM role names
        # cap at 64 chars; ``ava-context-<8>-ingest-<12>`` is 39.
        src_suffix = source["source_registration"].registration_id[:12]
        role_name = f"{name}-ingest-{src_suffix}"
        trust = {
            "Version": "2012-10-17",
            "Statement": [
                {
                    "Effect": "Allow",
                    "Principal": {"Service": source_service},
                    "Action": "sts:AssumeRole",
                    "Condition": {
                        "StringEquals": {"aws:SourceAccount": self.account_id},
                        "ArnLike": {"aws:SourceArn": source["arn"]},
                    },
                }
            ],
        }
        # Context action set: the preview is renaming ``context-graph`` to
        # ``agent-context``; during the migration the ingestion role must
        # carry BOTH the legacy IngestContextGraph and the new
        # IngestAgentContext actions, per the Context team's rollout note
        # (2026-11-20).
        statements: list[dict] = [
            {
                "Sid": "ContextIngestion",
                "Effect": "Allow",
                "Action": [
                    "context:IngestContextGraph",
                    "context:IngestAgentContext",
                ],
                "Resource": "*",
                "Condition": {"ArnLike": {"context:SourceArn": source["arn"]}},
            }
        ]
        # Source-specific "send" permissions. Without these Glue / Bedrock
        # silently skip the role on ingestion and the graph never populates
        # (verified: this is the 0-entity-after-ACTIVE symptom).
        if source["type"] == "data_lake":
            statements.append({
                "Sid": "GlueSendMetadata",
                "Effect": "Allow",
                "Action": ["glue:SendMetadata"],
                "Resource": [
                    f"arn:aws:glue:{settings.AWS_REGION}:{self.account_id}:catalog",
                    f"arn:aws:glue:{settings.AWS_REGION}:{self.account_id}:catalog/*",
                ],
            })
        else:
            statements.append({
                "Sid": "BedrockSendKbEntities",
                "Effect": "Allow",
                "Action": ["bedrock:SendKnowledgeBaseEntities"],
                "Resource": [source["arn"]],
            })
        inline = {"Version": "2012-10-17", "Statement": statements}
        return self._create_role(role_name, trust, "ingest", inline)

    def _data_access_role(self, name: str, sources: list[dict]) -> str:
        """Trust context.amazonaws.com; grant Glue + Bedrock read as needed."""
        role_name = f"{name}-data"
        trust = {
            "Version": "2012-10-17",
            "Statement": [
                {
                    "Effect": "Allow",
                    "Principal": {"Service": "context.amazonaws.com"},
                    "Action": ["sts:AssumeRole", "sts:TagSession", "sts:SetSourceIdentity"],
                }
            ],
        }
        statements: list[dict] = []
        if any(s["type"] == "data_lake" for s in sources):
            # Scoped Glue reads on catalog + database + table wildcard.
            glue_resources = [f"arn:aws:glue:{settings.AWS_REGION}:{self.account_id}:catalog"]
            for s in sources:
                if s["type"] != "data_lake":
                    continue
                for db in s["config"].get("databases", []) or []:
                    glue_resources.append(
                        f"arn:aws:glue:{settings.AWS_REGION}:{self.account_id}:database/{db}"
                    )
                    glue_resources.append(
                        f"arn:aws:glue:{settings.AWS_REGION}:{self.account_id}:table/{db}/*"
                    )
            statements.append({
                "Sid": "ReadScopedGlueCatalogMetadata",
                "Effect": "Allow",
                "Action": [
                    "glue:GetDatabase", "glue:GetDatabases",
                    "glue:GetTable", "glue:GetTables",
                    "glue:GetPartition", "glue:GetPartitions",
                ],
                "Resource": glue_resources,
            })
            # Business-context metadata (glossaries, form types, assets). Match
            # the reference policy from a working Context account — without
            # these actions Context's initial scan finishes empty and no
            # entities land in the graph.
            statements.append({
                "Sid": "DiscoverCatalogAndBusinessContext",
                "Effect": "Allow",
                "Action": [
                    "glue:GetCatalog", "glue:GetCatalogs",
                    "glue:SearchTables",
                    "glue:GetAsset", "glue:SearchAssets",
                    "glue:GetFormType", "glue:ListFormTypes",
                    "glue:ListIterableForms", "glue:BatchGetIterableForms",
                    "glue:GetGlossary", "glue:ListGlossaries",
                    "glue:GetGlossaryTerm", "glue:ListGlossaryTerms",
                ],
                "Resource": "*",
            })
            # Lake Formation reads — strict-mode accounts also require LF
            # grants (see ``_grant_lf_for_source``); the IAM actions here
            # are the matching caller-side allow.
            statements.append({
                "Sid": "LakeFormationRead",
                "Effect": "Allow",
                "Action": [
                    "lakeformation:GetDataAccess",
                    "lakeformation:GetTemporaryGlueTableCredentials",
                ],
                "Resource": "*",
            })
            # Direct S3 reads on each table's underlying location. Context
            # sometimes reads data outside the LF credential vending path,
            # so a working account attaches these alongside LF grants.
            # Resolve per-table locations lazily from Glue; fall back to a
            # wildcard on any ``aws-context-*``/datalake bucket in the
            # account if the lookup fails.
            s3_resources = self._discover_s3_resources(sources)
            if s3_resources:
                statements.append({
                    "Sid": "ReadDataLakeObjects",
                    "Effect": "Allow",
                    "Action": ["s3:GetObject"],
                    "Resource": [f"{b}/*" for b in s3_resources],
                })
                statements.append({
                    "Sid": "ListDataLakePrefixes",
                    "Effect": "Allow",
                    "Action": ["s3:ListBucket", "s3:GetBucketLocation"],
                    "Resource": s3_resources,
                })
        if any(s["type"] == "knowledge_base" for s in sources):
            statements.append({
                "Sid": "BedrockKbRead",
                "Effect": "Allow",
                "Action": ["bedrock:Retrieve", "bedrock:GetDocumentContent"],
                "Resource": "*",
            })
        inline = {"Version": "2012-10-17", "Statement": statements}
        return self._create_role(role_name, trust, "data-access", inline)

    def _discover_s3_resources(self, sources: list[dict]) -> list[str]:
        """Collect distinct ``arn:aws:s3:::<bucket>`` ARNs backing the chosen
        data_lake sources' Glue tables. Used to scope S3 reads on the
        data-access role. Empty list if lookup fails (role still works via
        LF credential vending).
        """
        try:
            glue = aws_clients.client("glue", settings.AWS_REGION)
        except Exception:  # noqa: BLE001
            return []
        buckets: set[str] = set()
        for s in sources:
            if s["type"] != "data_lake":
                continue
            for db in s["config"].get("databases", []) or []:
                try:
                    paginator = glue.get_paginator("get_tables")
                    for page in paginator.paginate(DatabaseName=db):
                        for t in page.get("TableList", []) or []:
                            loc = (t.get("StorageDescriptor") or {}).get("Location") or ""
                            if loc.startswith("s3://"):
                                # s3://<bucket>/<key...> → <bucket>
                                b = loc[5:].split("/", 1)[0]
                                if b:
                                    buckets.add(f"arn:aws:s3:::{b}")
                except ClientError as e:
                    logger.warning("GetTables for %s failed: %s", db, e.response["Error"]["Code"])
        return sorted(buckets)

    def _grant_lf_for_source(self, role_arn: str, source: dict) -> None:
        """Grant Lake Formation DESCRIBE + SELECT to the data-access role.

        Needed because AVA accounts run Lake Formation in strict enforcement
        mode (no ``IAM_ALLOWED_PRINCIPALS`` default), so Context's internal
        validation of the data-access role fails with 403 even when the role
        has ``lakeformation:GetDataAccess`` in IAM — the role itself needs LF
        grants on the database(s) it will read.

        No-op for non-data-lake sources. Logs every grant attempt at INFO
        and raises on unexpected errors so the operator sees the real cause
        rather than a downstream Context 403.
        """
        if source["type"] != "data_lake":
            logger.info("LF grant skipped — source is %s, not data_lake", source.get("type"))
            return
        databases = source.get("config", {}).get("databases") or []
        if not databases:
            logger.warning("LF grant skipped — data_lake source has no databases: config=%r", source.get("config"))
            return
        logger.info("LF grants: principal=%s dbs=%s", role_arn, databases)
        # Catalog-level DESCRIBE first so Context's CreateConnection validation
        # (which lists the catalog before touching any database) does not 403
        # before it reaches the per-database grants.
        grants: list[tuple[str, dict]] = [
            ("catalog", {
                "Resource": {"Catalog": {}},
                "Permissions": ["DESCRIBE"],
            }),
        ]
        for db in databases:
            grants.append(("database", {
                "Resource": {"Database": {"CatalogId": self.account_id, "Name": db}},
                "Permissions": ["DESCRIBE"],
            }))
            grants.append(("table-wildcard", {
                "Resource": {
                    "Table": {
                        "CatalogId": self.account_id,
                        "DatabaseName": db,
                        "TableWildcard": {},
                    }
                },
                "Permissions": ["DESCRIBE", "SELECT"],
            }))

        import time as _time
        for label, perm_set in grants:
            target = (
                perm_set["Resource"].get("Database", {}).get("Name")
                or perm_set["Resource"].get("Table", {}).get("DatabaseName")
                or "catalog"
            )
            # Lake Formation resolves principal ARNs out of band from IAM, so
            # a role that was just created returns "InvalidInputException:
            # Invalid principal, arn" for several seconds. Retry with backoff.
            last_err: ClientError | None = None
            for attempt in range(6):
                try:
                    self.lf.grant_permissions(
                        Principal={"DataLakePrincipalIdentifier": role_arn},
                        **perm_set,
                    )
                    logger.info("LF grant OK %s on %s -> %s (attempt %d)", label, target, role_arn, attempt + 1)
                    last_err = None
                    break
                except ClientError as e:
                    last_err = e
                    code = e.response.get("Error", {}).get("Code", "")
                    msg = e.response.get("Error", {}).get("Message", "")
                    if code == "AlreadyExistsException":
                        logger.info("LF grant %s on %s already exists", label, target)
                        last_err = None
                        break
                    if code == "InvalidInputException" and "Invalid principal" in msg:
                        logger.info("LF principal not yet visible (attempt %d), sleeping", attempt + 1)
                        _time.sleep(2 * (attempt + 1))
                        continue
                    break
            if last_err is not None:
                code = last_err.response.get("Error", {}).get("Code", "")
                msg = last_err.response.get("Error", {}).get("Message", "")
                logger.error("LF grant %s on %s FAILED after retries: %s %s", label, target, code, msg)
                raise last_err

    def _gateway_role(self, name: str, graph_arn_pattern: str) -> str:
        """Role the AgentCore Gateway assumes to call Context on a tool invocation.

        Scoped to ``SearchContextGraph`` and ``TraverseContextGraph`` so even if
        the Gateway target is reconfigured to pass extra arguments, the gateway
        cannot escalate to mutating tools.
        """
        role_name = f"{name}-gw"
        trust = {
            "Version": "2012-10-17",
            "Statement": [{
                "Effect": "Allow",
                "Principal": {"Service": "bedrock-agentcore.amazonaws.com"},
                "Action": "sts:AssumeRole",
                "Condition": {"StringEquals": {"aws:SourceAccount": self.account_id}},
            }],
        }
        inline = {
            "Version": "2012-10-17",
            "Statement": [{
                "Sid": "ContextReadOnly",
                "Effect": "Allow",
                "Action": [
                    "context:SearchContextGraph",
                    "context:TraverseContextGraph",
                    "context-mcp:InvokeMcp",
                ],
                "Resource": [graph_arn_pattern],
            }],
        }
        return self._create_role(role_name, trust, "gw", inline)

    # ---------------------------------------------- Context service wrapper
    #
    # All calls go through context.<region>.api.aws over SigV4 (console wire
    # shapes, derived from the AWS Context console HAR capture). AWS Context
    # has no public boto3 service model during preview, so the boto3 path
    # would raise UnknownServiceError before the request even leaves the host.

    def _create_connection(
        self,
        name: str,
        source: dict,
        ingestion_role_arn: str,
        data_access_role_arn: str,
    ) -> tuple[str, str]:
        """Create one Context connection. Returns (connection_id, connection_arn)."""
        ds_type = "GLUE_DATA_CATALOG" if source["type"] == "data_lake" else "BEDROCK_KNOWLEDGE_BASE"
        body = {
            "name": name,
            "dataSource": {"type": ds_type, "location": {"arn": source["arn"]}},
            "scope": {"selectors": []},
            "accessConfig": {"iamRole": {"roleArn": data_access_role_arn}},
            "ingestionConfig": {"roleArn": ingestion_role_arn},
            "clientToken": str(uuid.uuid4()),
        }
        resp = self._ctx.post("/api/v1/connections", body)
        return resp.get("id", ""), resp.get("arn", "")

    _BUILT_IN_ONTOLOGIES = {
        "Data": "arn:aws:context:{region}::ontology/data",
        "Enterprise": "arn:aws:context:{region}::ontology/enterprise",
        "Business Process": "arn:aws:context:{region}::ontology/business-process",
    }

    def _ontology_arn(self, name: str) -> str:
        template = self._BUILT_IN_ONTOLOGIES.get(name) or self._BUILT_IN_ONTOLOGIES["Data"]
        return template.format(region=settings.AWS_REGION)

    def _create_graph(
        self,
        name: str,
        ontology_name: str,
        connection_ids: list[str],
        trace_analysis_role_arn: str,
        agentic_feedback_on: bool = True,
    ) -> str:
        """Create the agent-context (graph). Returns agentContextId (``ac-...``)."""
        ontology_arn = self._ontology_arn(ontology_name)
        body = {
            "name": name,
            "clientToken": str(uuid.uuid4()),
            "connectionMappings": [
                {
                    "connectionId": cid,
                    "ontologyMappings": [{"ontologyId": ontology_arn}],
                }
                for cid in connection_ids
            ],
            "traceAnalysisConfig": {
                "status": "ENABLED" if agentic_feedback_on else "DISABLED",
                "traceAnalysisRole": trace_analysis_role_arn,
                "includeContextAgentTraces": "ENABLED" if agentic_feedback_on else "DISABLED",
            },
        }
        resp = self._ctx.post("/api/v1/agent-contexts", body)
        return resp.get("id", "")

    # -------------------------------------------- AgentCore Gateway (V2)
    #
    # The gateway lets AVA-deployed agents call SearchContextGraph / Traverse
    # through the same MCP protocol they use for every other AVA tool, without
    # each agent needing direct context:*-scoped IAM. ``AgenticRetrieve`` is
    # NOT exposed here on purpose — it requires a per-caller identity, which
    # the shared gateway target cannot forward.

    def _ensure_agentcore_gateway(self, name: str, role_arn: str) -> tuple[str, str]:
        """Create or find the AgentCore gateway for this registration."""
        gateway_name = f"{name}-gw"
        try:
            resp = self.agentcore.create_gateway(
                name=gateway_name,
                description=f"AVA Context gateway for {name}",
                protocolType="MCP",
                authorizerType="NONE",
                roleArn=role_arn,
            )
            return resp["gatewayId"], resp.get("gatewayUrl", "")
        except ClientError as e:
            code = e.response.get("Error", {}).get("Code", "")
            if code != "ConflictException":
                raise
            # Reuse existing by name.
            paginator_args: dict[str, Any] = {}
            while True:
                resp = self.agentcore.list_gateways(**paginator_args)
                for gw in resp.get("items", resp.get("gateways", [])):
                    gw_name = gw.get("name", gw.get("gatewayName", ""))
                    if gw_name == gateway_name:
                        return (
                            gw.get("gatewayId", gw.get("gatewayIdentifier", "")),
                            gw.get("gatewayUrl", ""),
                        )
                next_token = resp.get("nextToken")
                if not next_token:
                    break
                paginator_args["nextToken"] = next_token
            raise RuntimeError(f"Gateway {gateway_name} exists but not found in list")

    def _ensure_gateway_target(self, gateway_id: str, name: str, context_endpoint: str) -> str:
        """Create a Gateway target that fronts the context-mcp endpoint.

        On ConflictException, look up the existing target by name and return
        its id so teardown can delete it later — returning an empty string
        would orphan the target and the gateway it is attached to.
        """
        target_name = f"{name}-ctx"
        try:
            resp = self.agentcore.create_gateway_target(
                gatewayIdentifier=gateway_id,
                name=target_name,
                targetConfiguration={
                    "mcp": {
                        "mcpServer": {
                            "endpoint": context_endpoint,
                            # Restrict the surface to the two tools that are
                            # safe under the shared gateway identity.
                            "allowedTools": ["SearchContextGraph", "TraverseContextGraph"],
                        }
                    }
                },
                credentialProviderConfigurations=[{
                    "credentialProviderType": "GATEWAY_IAM_ROLE",
                    "credentialProvider": {
                        "iamCredentialProvider": {
                            "service": "context",
                            "region": settings.AWS_REGION,
                        }
                    }
                }],
            )
            return resp.get("targetId", "")
        except ClientError as e:
            code = e.response.get("Error", {}).get("Code", "")
            if code != "ConflictException":
                raise
            # Reuse existing by name.
            paginator_args: dict[str, Any] = {"gatewayIdentifier": gateway_id}
            while True:
                lresp = self.agentcore.list_gateway_targets(**paginator_args)
                for tgt in lresp.get("items", lresp.get("targets", [])):
                    tname = tgt.get("name", tgt.get("targetName", ""))
                    if tname == target_name:
                        return tgt.get("targetId", tgt.get("id", ""))
                next_token = lresp.get("nextToken")
                if not next_token:
                    break
                paginator_args["nextToken"] = next_token
            raise RuntimeError(f"Gateway target {target_name} exists but not found in list")

    def _delete_agentcore_gateway(self, gateway_id: str, target_id: str) -> None:
        """Delete the target and gateway. Best-effort; errors are logged."""
        if target_id:
            try:
                self.agentcore.delete_gateway_target(
                    gatewayIdentifier=gateway_id, targetId=target_id,
                )
            except ClientError as e:
                logger.warning("delete_gateway_target %s: %s", target_id, e)
        if gateway_id:
            try:
                self.agentcore.delete_gateway(gatewayIdentifier=gateway_id)
            except ClientError as e:
                logger.warning("delete_gateway %s: %s", gateway_id, e)

    # ----------------------------------------------------- Lifecycle API

    def _opt_in_catalog_discovery(self) -> str:
        """Call Glue's ``PutCatalogDiscovery`` with ``OPTED_IN`` so Glue is
        allowed to write catalog metadata to AWS Context on this account.

        This is a one-time, account-level switch — without it Glue silently
        skips every ingestion role and Context graphs stay empty. The AWS
        Context team must separately enable the account for Context
        ingestion first; until they do, the call returns AccessDenied with
        "Account is not authorized to configure catalog discovery", which
        we log as an advisory (not a failure — the registration still
        succeeds; it just won't populate until AWS flips the switch).
        """
        try:
            glue = aws_clients.client("glue", settings.AWS_REGION)
            # The parameter is `Mode`, not `DiscoveryStatus`. Confirmed against the AWS
            # docs on 2026-12-10 ("Enabling auto-discovery in AWS Glue Data Catalog" ->
            # "AWS CLI" tab: `aws catalog put-catalog-discovery --mode OPTED_IN`), and
            # botocore's own ParamValidationError against this account spelled the
            # accepted shape out explicitly ("must be one of: Mode").
            glue.put_catalog_discovery(Mode="OPTED_IN")
            logger.info("Glue catalog discovery: OPTED_IN")
            return "opted-in"
        except ClientError as e:
            code = e.response.get("Error", {}).get("Code", "")
            msg = e.response.get("Error", {}).get("Message", "")
            if code == "AccessDeniedException" and "not authorized to configure catalog discovery" in msg.lower():
                logger.warning(
                    "Glue catalog discovery NOT ENABLED on this account. "
                    "Request enablement from the AWS Context team; until then "
                    "Glue sources will not ingest. Underlying error: %s", msg
                )
                return "account-not-enabled"
            # Other errors — real failure, but still not fatal to provisioning.
            logger.warning("Glue PutCatalogDiscovery failed: %s %s", code, msg)
            return f"error:{code}"
        except AttributeError:
            # boto3 build may predate ``put_catalog_discovery``. Log and move
            # on; this will get picked up on the next backend image bump.
            logger.warning("Glue PutCatalogDiscovery not in boto3; skipping")
            return "api-missing"

    async def provision(self, registration_id: str, config: dict) -> None:
        """Build the IAM roles, connections, graph, and default curation.

        Writes status + output back to DynamoDB at every milestone so the UI
        can show progress and so a mid-run failure lands in FAILED with a
        human-readable reason (never a raw boto3 traceback).
        """
        name = self._resource_name(registration_id)

        # Resolve sources up front — a bad reference fails the whole provision
        # fast rather than after IAM roles are created.
        source_refs = config.get("sources", [])
        resolved: list[dict] = []
        depth_by_ref: dict[str, str] = {}
        for ref in source_refs:
            got = self._resolve_source(ref)
            if not got:
                self.svc.update_status(
                    registration_id, "FAILED",
                    error_message=f"Source {ref.get('registration_id')} is missing or not ACTIVE",
                )
                return
            resolved.append(got)
            depth_by_ref[ref["registration_id"]] = ref.get("extraction_depth", "STANDARD")

        try:
            # IAM
            data_access_arn = self._data_access_role(name, resolved)
            # Lake Formation grants for Glue sources — strict-mode accounts
            # require explicit LF grants on top of IAM for Context's own
            # validation to pass. No-op in lax-mode accounts.
            for src in resolved:
                self._grant_lf_for_source(data_access_arn, src)
            # Account-level opt-in: without this, Glue silently refuses to
            # send catalog metadata to Context, no matter what IAM says.
            # Harmless on accounts that are already opted-in or not yet
            # enabled by AWS.
            discovery_state = "skipped"
            if any(s["type"] == "data_lake" for s in resolved):
                discovery_state = self._opt_in_catalog_discovery()
            # IAM trust-policy propagation delay: the data-access role was
            # just created, and Context's CreateConnection assumes it via
            # the ``context.amazonaws.com`` service principal. STS caches
            # "role does not trust this service" for up to ~30s after a
            # fresh role is created, which surfaces to the caller as a
            # 403 "Not authorized to read the Glue Data Catalog". Wait
            # past the typical propagation window before the first use.
            import time as _time
            _time.sleep(30)
            connection_ids: list[str] = []
            connection_arns: list[str] = []

            # Connections — one per source. Each gets its own ingestion role.
            for src in resolved:
                ing_arn = self._ingestion_role(name, src)
                conn_name = f"{name}-{src['source_registration'].registration_id[:6]}"
                cid, carn = self._create_connection(conn_name, src, ing_arn, data_access_arn)
                connection_ids.append(cid)
                connection_arns.append(carn)

            # Graph
            ontology_name = config.get("ontology", "Data")
            agentic_feedback_on = bool(config.get("agentic_retrieval_feedback", True))
            graph_id = self._create_graph(
                name=name,
                ontology_name=ontology_name,
                connection_ids=connection_ids,
                trace_analysis_role_arn=data_access_arn,
                agentic_feedback_on=agentic_feedback_on,
            )

            # NOTE: creating custom curation policies is console-only in V1
            # (API shape not yet captured). The service applies the default
            # ``cp-default-review-feedback`` policy on every new graph.

            # The context-mcp endpoint URL is deterministic in-region.
            endpoint = f"https://context-mcp.{settings.AWS_REGION}.api.aws/mcp"

            # Provision an AgentCore Gateway + target so AVA-deployed agents can
            # bind to SearchContextGraph / TraverseContextGraph without direct
            # context:* IAM. Failure here degrades to context-mcp-only access —
            # the registration stays ACTIVE with an advisory note; we do NOT
            # fail the whole provision.
            agentcore_block: dict[str, Any] = {}
            try:
                graph_arn = f"arn:aws:context:{settings.AWS_REGION}:{self.account_id}:agent-context/{graph_id}"
                gw_role_arn = self._gateway_role(name, graph_arn)
                gw_id, gw_url = self._ensure_agentcore_gateway(name, gw_role_arn)
                target_id = self._ensure_gateway_target(gw_id, name, endpoint)
                agentcore_block = {
                    "gateway_id": gw_id,
                    "gateway_url": gw_url,
                    "target_id": target_id,
                    "gateway_role_arn": gw_role_arn,
                    "tools": ["SearchContextGraph", "TraverseContextGraph"],
                }
            except Exception as gw_err:  # noqa: BLE001
                logger.warning("AgentCore gateway for Context %s not provisioned: %s", graph_id, gw_err)
                agentcore_block = {"error": f"{type(gw_err).__name__}: {gw_err}"}

            new_config = dict(config)
            new_config["agentcore_gateway"] = agentcore_block
            new_config["connection_arns"] = connection_arns
            new_config["ontology"] = ontology_name
            new_config["glue_catalog_discovery"] = discovery_state

            self.svc.update_status(
                registration_id, "ACTIVE",
                gateway_endpoint=endpoint,
                iam_role_arn=data_access_arn,
                runtime_id=graph_id,          # reusing field: agent-context id (ac-...)
                gateway_id=",".join(connection_ids),  # reusing field: connection ids
                target_id=ontology_name,
                config=new_config,
                error_message="",
            )
            logger.info("Context graph %s provisioned (%d connection(s))", graph_id, len(connection_ids))

        except ContextApiError as e:
            # The service's own error payload is usually readable — surface it.
            readable = f"Context API {e.method} {e.path} -> HTTP {e.status}: {e.body[:400]}"
            self.svc.update_status(registration_id, "FAILED", error_message=readable)
            logger.error("Context provisioning failed: %s", readable)
        except ClientError as e:
            code = e.response["Error"]["Code"]
            msg = e.response["Error"].get("Message", "")
            readable = f"{code}: {msg}"
            self.svc.update_status(registration_id, "FAILED", error_message=readable)
            logger.error("IAM/AgentCore error during Context provisioning: %s", readable)
        except Exception as e:  # noqa: BLE001
            self.svc.update_status(
                registration_id, "FAILED",
                error_message=f"Unexpected error: {type(e).__name__}: {e}",
            )
            logger.exception("Unexpected Context provisioning error")

    # --------------------------------------------- V2: attach / detach source
    #
    # Mutating an existing graph. Both methods persist the updated source list
    # back to the knowledge table so the UI reflects the change immediately,
    # even if the service-side call takes a moment to settle.

    async def attach_source(self, registration_id: str, source_ref: dict) -> None:
        """V1 limitation: the update-graph API shape is not yet captured.

        Attach/detach mutate the agent-context mapping — the console calls an
        update endpoint whose wire shape we have not yet observed. Until a
        HAR of that flow lands, this operation is unavailable from AVA and
        the UI points the user at the AWS Context console.
        """
        raise NotImplementedError(
            "Attaching sources after creation is not yet supported via the AVA API. "
            "Delete this Context registration and re-create it with the extra source, "
            "or edit the connection mapping in the AWS Context console."
        )

    async def detach_source(self, registration_id: str, source_registration_id: str) -> None:
        """V1 limitation: see ``attach_source``. Console-only for now."""
        raise NotImplementedError(
            "Detaching sources after creation is not yet supported via the AVA API. "
            "Edit the connection mapping in the AWS Context console."
        )

    # ------------------------------------------------------------ teardown

    async def teardown(self, registration_id: str, record: dict) -> None:
        """Delete the graph + its connections + its IAM roles. Idempotent."""
        name = self._resource_name(registration_id)
        graph_id = record.get("runtime_id", "")
        connection_ids = [c for c in (record.get("gateway_id") or "").split(",") if c]

        self.svc.update_status(registration_id, "DELETING")

        # Tear down the AgentCore gateway first — leaving it behind after the
        # underlying Context graph is gone creates a 404-loop every time an
        # agent binds to the target.
        agentcore = (record.get("config", {}) or {}).get("agentcore_gateway") or {}
        gw_id = agentcore.get("gateway_id", "")
        target_id = agentcore.get("target_id", "")
        if gw_id or target_id:
            self._delete_agentcore_gateway(gw_id, target_id)

        # Delete context resources next via SigV4. If these fail, the IAM
        # roles are still safe to leave behind (they only trust specific
        # service ARNs).
        if graph_id:
            try:
                self._ctx.delete(f"/api/v1/agent-contexts/{graph_id}")
            except ContextApiError as e:
                if e.status != 404:
                    logger.warning("delete agent-context %s: %s", graph_id, e)
        for cid in connection_ids:
            try:
                self._ctx.delete(f"/api/v1/connections/{cid}")
            except ContextApiError as e:
                if e.status != 404:
                    logger.warning("delete connection %s: %s", cid, e)

        # IAM roles — best effort. Delete the per-source ingestion roles
        # recorded in the saved config, plus the data-access and gateway roles.
        role_names: list[str] = [f"{name}-data", f"{name}-gw"]
        for src in record.get("config", {}).get("sources", []) or []:
            sid = (src.get("registration_id") or "")[:12]
            if sid:
                role_names.append(f"{name}-ingest-{sid}")
        for role_name in role_names:
            try:
                for p in self.iam.list_role_policies(RoleName=role_name).get("PolicyNames", []):
                    self.iam.delete_role_policy(RoleName=role_name, PolicyName=p)
                self.iam.delete_role(RoleName=role_name)
            except ClientError as e:
                if e.response["Error"]["Code"] != "NoSuchEntity":
                    logger.warning("delete_role %s: %s", role_name, e.response["Error"]["Code"])

        self.svc.delete(registration_id)
        logger.info("Context graph for registration %s deleted", registration_id)
