"""Per-key handling for a deployment's free-form `outputs` map.

WHY THIS IS A PER-KEY PROBLEM AND NOT A BLANKET MASK
----------------------------------------------------
`DeploymentResponse.outputs` reaches clients on POST /deployments, GET /deployments,
GET /deployments/{id} and GET /deployments/{id}/status. It is the only field left at that
boundary that can publish a twelve-digit AWS account id, and it gets there two ways:

  * a key whose value IS a full ARN - `runtime_arn`, `agentcore_runtime_arn`,
    `agent_runtime_arn` and ~50 other `*_arn` outputs declared across the template IaC;
  * a key whose value merely CONTAINS one - the pipeline persists an `error` string from a
    failed deploy, `deployment_instructions` is a block of CLI text, and `account_id` /
    `primary_account_id` are terraform outputs that publish the bare id by name.

A blanket mask over the whole map is wrong, because clients ADDRESS resources with some of
these keys: `DeploymentDetail.tsx`, `MyApps.tsx`, `FSIFoundryCatalog.tsx`,
`ReferenceImplementations.tsx` and `TestDeploymentDrawer.tsx` all pass `outputs.ui_url` /
`app_url` / `AmplifyUrl` / `dashboard_url` / `cloudfront_url` / `frontend_url` to
`openFsiApp()`, which calls `window.open`; `operator_app_url` goes to `openOperatorApp()`
and is POSTed back for federation; `Observability.tsx` uses `langfuse_host` as an `href`,
an iframe `src` AND a client-side `fetch` probe target. Masking any of those turns a
working link into a broken one.

So the mask is applied PER KEY, and the three outcomes are below.

THE DEFAULT FOR AN UNRECOGNISED KEY IS TO MASK, AND THAT IS THE LOAD-BEARING DECISION
-------------------------------------------------------------------------------------
Both defaults fail in some direction, so the choice is which failure is SILENT:

  * pass an unknown key through unmasked, and the next output key that happens to carry an
    ARN publishes an account id with nothing to catch it;
  * mask an unknown key, and the next key a client needs verbatim stops working.

Masking wins here for three MEASURED reasons, not as a general preference:

 1. Every addressing consumer reads its key BY LITERAL NAME (see the list above). An
    unknown key therefore cannot be an addressing key by construction - it reaches only
    the generic `Object.entries(deployment.outputs)` render in `DeploymentDetail.tsx:344`,
    which prints key and value as text. So masking an unknown key degrades a DISPLAY, and
    the degraded display is visible on the page. The opposite default leaks silently and
    to every VIEWER.
 2. The key space is UNBOUNDED and partly out of this repo. `POST /applications/foundry/
    deploy-from-git` runs IaC from a git URL, and the CodeBuild merge step copies
    `terraform output -json` into the record verbatim, so an output name that exists in no
    file here can still land in the map. No gate can enumerate those in advance; only a
    default can cover them.
 3. The masking applied to an unknown key is VALUE-AWARE, so it is a no-op on exactly the
    values an addressing key holds. `mask_arn_in_text` rewrites a full ARN and
    `mask_account_id` masks a bare twelve-digit run; a value containing neither - every
    URL, bucket name, resource id and endpoint in the census - comes back byte-identical.
    The only unknown values it alters are the ones that were leaking.

`mask_arn` is likewise safe on a value it cannot classify: it returns non-ARN input
unchanged apart from an account-id pass, so a key matched by the `*_arn` NAME rule whose
value is not actually an ARN is not truncated.

THE GATE
--------
`tests/test_deployment_outputs_masking.py::test_every_produced_output_key_is_classified`
scans the repo for output keys that are PRODUCED - root-module `output "<name>"`
declarations in the IaC trees the deploy pipelines run `terraform output -json` in, plus
every `deployment.outputs["<key>"] = ...` write in the backend - and fails if
`classify_output_key` returns UNCLASSIFIED for any of them. That is what stops a new
output key from quietly inheriting a default nobody looked at.

DISPLAY and UNCLASSIFIED mask IDENTICALLY. The distinction is provenance, not behaviour:
DISPLAY means a human classified the key, UNCLASSIFIED means nobody has. Keeping them
separate is what gives the gate something to assert without changing what any client
receives.

The gate's blind spot, named rather than hidden: it does NOT scan the shell producers
(`applications/**/deploy.sh` heredocs that write `/tmp/outputs.json` and bypass
`merge_outputs.py`), the CDK `CfnOutput` logical ids, or the CloudFormation `Outputs:`
blocks, because none of those yields a reliable static key extraction. Keys from those
producers that the frontend or backend reads by name are classified explicitly below; the
rest fall to the UNCLASSIFIED default, which masks them exactly as DISPLAY would.

WHAT IS DELIBERATELY NOT MASKED ANYWHERE
----------------------------------------
The INTERNAL `Deployment.outputs` record. Nine backend readers take real values off it and
hand them to AWS: `deployments.py` presigns `source_zip_bucket`/`source_zip_key`, invokes
`agentcore_runtime_arn`, writes to `s3_data_bucket` and tails
`agentcore_log_group_name`; `deployment_service._provision_gateway` updates the runtime
named by `agentcore_runtime_id`; `_tag_runtime_with_use_case` tags the ARN. And
`resolve_dependencies` merges a foundation deployment's whole outputs map into the NEXT
deployment's terraform parameters (`deployments.py`, `applications.py`), which
`DeploymentCreate.tsx` also does client-side off GET /deployments/templates/{id}/
dependencies. A masked value on any of those paths fails inside CodeBuild or at the AWS
API, far from here. Hence: mask at the response boundary, never in the record and never on
that dependencies route.
"""

from __future__ import annotations

import re
from enum import Enum
from typing import Any, Dict, Mapping

from core.security_utils import mask_account_id, mask_arn, mask_arn_in_text

# ---------------------------------------------------------------------------------------
# Output keys that can carry an AgentCore runtime ARN.
#
# THE AUTHORITATIVE ENUMERATION, and it lives here rather than in
# `services/deployment_service.py` (which imported `models.deployment`, so a model could
# not import it back without a cycle). `deployment_service` now imports this name; there is
# one list, not two.
#
# Derived from the IaC that WRITES them, not invented. The CodeBuild merge step
# (infrastructure/modules/codebuild/buildspec.yml:100-113) copies `terraform output -json`
# into the deployment record's `outputs` map verbatim, so the key is literally the
# terraform output name:
#
#   runtime_arn           - every Foundry template: templates/*/iac/terraform/outputs.tf
#                           declares `output "runtime_arn"`. This is the spelling the
#                           Foundry deploy path actually produces.
#   agentcore_runtime_arn - service_approval/runtime/outputs.tf and
#                           service_approval/infrastructure/outputs.tf, and the name the
#                           buildspec reads back for the UI stack (buildspec.yml:277).
#   agent_runtime_arn     - the alias `_auto_publish_as_agent` and
#                           api/routes/evaluations.py already accept.
#
# All three are read because all three exist in this repo; nothing new is invented. Note
# that `_auto_publish_as_agent` accepts only the last two, which is why a Foundry deploy
# (emitting `runtime_arn`) currently falls through its ARN branch entirely - reported, not
# changed here, because changing it would change publish behaviour.
RUNTIME_ARN_OUTPUT_KEYS = ("runtime_arn", "agentcore_runtime_arn", "agent_runtime_arn")

#: What replaces a CREDENTIAL value. Not an empty string and not a plausible-looking
#: placeholder: a client must be able to tell a withheld value from a measured one.
SECRET_REDACTED = "[SECRET-REDACTED]"


class OutputKeyClass(str, Enum):
    """How one output key's value is treated on its way to a client."""

    #: Published verbatim. A client opens, fetches or downloads using this exact value, so
    #: altering it breaks a feature. Adding a key here is a deliberate exposure decision.
    ADDRESSING = "addressing"
    #: The value is an ARN by construction. Reduced to its resource tail by `mask_arn`,
    #: the same treatment `execution_arn` and `target_role_arn` already get.
    ARN = "arn"
    #: The value is a secret. Replaced outright - masking an account id out of a password
    #: leaves a password.
    CREDENTIAL = "credential"
    #: Known key, read as text. ARNs and account ids inside the value are removed; any
    #: other value passes through byte-identical.
    DISPLAY = "display"
    #: Nobody has classified this key. Masked exactly as DISPLAY; the separate class is
    #: what the classification gate asserts against.
    UNCLASSIFIED = "unclassified"


# ---------------------------------------------------------------------------------------
# ADDRESSING - published verbatim, each with the consumer that requires it verbatim.
# ---------------------------------------------------------------------------------------
# Deliberately NARROW. A key belongs here only if a client needs the value BYTE-EXACT. A
# key that is merely displayed, or that only gates a button on presence, does NOT: the
# masking applied to those classes is length-preserving and never empties a non-empty
# value, so every presence check still fires. `gateway_id`, `source_zip_bucket`,
# `agentcore_log_group_name`, `agentcore_observability_enabled` and `use_case_id` are
# presence-or-display consumers and are classified DISPLAY for that reason - and because
# a bucket or log-group name is exactly the shape that can carry an account id (AWS bakes
# one into generated bucket names), which an ADDRESSING classification would publish.
ADDRESSING_OUTPUT_KEYS = frozenset({
    # window.open via openFsiApp(): DeploymentDetail.tsx, MyApps.tsx,
    # FSIFoundryCatalog.tsx, ReferenceImplementations.tsx, TestDeploymentDrawer.tsx.
    "ui_url", "app_url", "AmplifyUrl", "dashboard_url", "cloudfront_url", "frontend_url",
    # openOperatorApp() sets location.href; also POSTed back to /frontier-agents/federate.
    # The two casing variants have no producer in this repo - they are defensive reads in
    # four components - but a key that is read by name is classified, not left to default.
    "operator_app_url", "operatorappurl", "OperatorAppUrl",
    # Observability.tsx: href, iframe src, and a client-side fetch() reachability probe.
    "langfuse_host",
    # Gates the Download Source button (DeploymentDetail.tsx) and is the S3 Key the
    # presign is built from. An S3 object key under a deployment prefix; no account id.
    "source_zip_key",
})

# ---------------------------------------------------------------------------------------
# ARN - reduced to the resource tail.
# ---------------------------------------------------------------------------------------
#: Keys whose value is an ARN but whose NAME does not end in "arn". Empty today; kept as
#: the place such a key goes, so the suffix rule below stays a rule rather than growing
#: exceptions inside it.
ARN_OUTPUT_KEYS = frozenset(RUNTIME_ARN_OUTPUT_KEYS)

#: The NAME rule, case-insensitive. 53 of the 222 root-module terraform outputs in this
#: repo end in `_arn`, and the CDK stacks add `RuntimeArn`, `GatewayArn`, `EndpointArn`,
#: `OAuthProviderArn`, `AgentRuntimeArn` and more - while `merchant-onboarding/deploy.sh`
#: lowercases its CfnOutput ids, so the same key arrives as `agentarn`. Enumerating them
#: would go stale on the next template. A false positive is harmless: `mask_arn` only
#: truncates a value that actually starts with "arn:", and no ADDRESSING key above ends in
#: "arn".
_ARN_KEY_SUFFIX = re.compile(r"arn$", re.IGNORECASE)

# ---------------------------------------------------------------------------------------
# CREDENTIAL - replaced outright.
# ---------------------------------------------------------------------------------------
# These are real, shipped output keys, not hypotheticals: `demo_user` / `demo_password`
# are written by applications/reference_implementations/market-surveillance/deploy.sh and
# are already in `DeploymentDetail.tsx`'s `hiddenKeys` set, i.e. the UI deliberately does
# not show them - while the API published them to every VIEWER. `service_client_secret`
# and `cognito_user_pool_client_secret` are declared by the auth-cognito template and
# `external_id` by the frontier security template.
#
# Nothing reads any of them back: the UI hides two and never names the others, and the
# internal `Deployment.outputs` record is untouched, so `resolve_dependencies` still feeds
# the real values into a dependent deploy's terraform parameters.
CREDENTIAL_OUTPUT_KEYS = frozenset({
    "demo_user", "demo_password",
    "service_client_secret", "cognito_user_pool_client_secret",
    "external_id",
    "origin_verify_secret", "auth_username", "auth_password",
})

# ---------------------------------------------------------------------------------------
# DISPLAY - known keys, read as text. ARNs and account ids removed, everything else intact.
# ---------------------------------------------------------------------------------------
# This is the census, in code. Three groups, each from a named producer.

#: Written by the pipeline itself. `codebuild/buildspec.yml` merges
#: `terraform output -json`, then adds these; `deployment_id` and `status` are popped
#: before the DynamoDB write but the `deploy.sh` branch bypasses the merge step and writes
#: its JSON verbatim, so they are classified rather than assumed absent. `error` is the
#: failure branch's message and `iac_type` is never popped - both are stored output keys.
_PIPELINE_OUTPUT_KEYS = frozenset({
    "deployment_id", "status", "iac_type", "error",
})

#: Written by backend Python. These are the keys the classification gate scans for.
_BACKEND_OUTPUT_KEYS = frozenset({
    # deployment_service._provision_gateway
    "gateway_id", "gateway_url", "gateway_name", "gateway_url_rewrite_error",
    # routes/llm_gateway.py synthetic record
    "cluster_name", "service_name",
})

#: Written by an application deploy script, or declared as a CDK/CloudFormation output and
#: read back by name somewhere in this repo. The shell and CDK producers are the gate's
#: blind spot, so these are listed from the producer census rather than scanned.
_SCRIPT_AND_CDK_OUTPUT_KEYS = frozenset({
    # applications/app_factory/deploy.sh and its registry publisher
    "source_zip_bucket", "about_markdown", "registry_record_version",
    # reference-implementation deploy.sh writers
    "ui_bucket", "svc_gateway_url", "governance_ssm_prefix", "sagemaker_endpoint",
    "region", "cognito_client_id", "cognito_hosted_ui", "alb_dns", "s3_bucket",
    # CDK / CloudFormation logical ids that DeploymentDetail.tsx matches by name, plus the
    # CamelCase runtime spellings api/routes/evaluations.py handles explicitly.
    "RuntimeId", "LogGroupName", "AmplifyAppId", "StagingBucketName",
    "MainRuntimeId", "MemoryId", "GatewayUrl", "GatewayId", "GatewayTargetCount",
    "MachineClientId", "UserPoolId", "AgentRuntimeId", "AgentRuntimeName",
    "AgentId", "agentid", "FrontendUrl", "frontendurl",
})

#: Root-module `output "<name>"` declarations in the IaC trees the deploy pipelines run
#: `terraform output -json` in - platform/control_plane/templates, .../service_approval,
#: .../aaas/frontier_agents, applications/fsi_foundry/foundations/iac and
#: applications/reference_implementations - minus the names already classified above and
#: minus the 53 that the `*arn` name rule covers. Measured, not hand-listed: 222 distinct
#: root outputs, of which these 161 are text.
#:
#: `account_id` and `primary_account_id` are in here, and they are the reason this class
#: masks rather than passes through. They are terraform outputs that publish the bare
#: twelve-digit id by name, and they were reaching clients verbatim.
_TERRAFORM_OUTPUT_KEYS = frozenset({
    "ac_gateway_id", "ac_gateway_name", "ac_gateway_url", "account_id", "admin_ui_url",
    "agent_name", "agent_space_id", "agent_space_name", "agentcore_code_bucket",
    "agentcore_code_interpreter_id", "agentcore_ecr_repository",
    "agentcore_ecr_repository_name", "agentcore_log_group_name", "agentcore_logs_delivery_id",
    "agentcore_observability_console_url", "agentcore_observability_enabled",
    "agentcore_runtime_endpoint", "agentcore_runtime_id", "agentcore_runtime_name",
    "agentcore_security_group_id", "agentcore_traces_delivery_id", "alb_dns_name",
    "alb_https_enabled", "alb_security_group_id", "alert_conversations_table_name",
    "alert_summaries_table_name", "api_endpoint", "api_gateway_endpoint", "api_gateway_id",
    "api_id", "app_id", "application_domain", "application_id", "audit_log_group_name",
    "availability_zones", "aws_region", "bastion_cloudwatch_log_group", "bastion_instance_id",
    "bastion_private_ip", "cases_table", "certificate_domain_name", "certificate_status",
    "certificate_validation_records", "cloudfront_distribution_id", "cloudfront_domain",
    "cognito_discovery_url", "cognito_hosted_ui_url", "cognito_token_endpoint",
    "cognito_user_pool_client_id", "cognito_user_pool_id", "cognito_web_app_client_id",
    "cognito_web_client_id", "collection_endpoint", "config_parameter_name", "connections_url",
    "custom_domain_url", "data_bucket", "data_source_id", "database_endpoint",
    "database_subnet_group_name", "database_subnet_ids", "db_seeder_lambda_name",
    "ddb_table_name", "default_domain", "deployment_instructions", "deployment_mode", "domain",
    "ecr_image_digest", "ecr_image_uri", "ecr_repository_url", "ecs_cluster_name",
    # ui_image_uri arrived from origin/main with the sales-recommend image work and was
    # produced but classified nowhere, which the gate in test_deployment_outputs_masking
    # caught on the merge. It is an ECR URI, so it sits with ecr_image_uri. Note the
    # default was already SAFE: an unclassified key masks identically to a DISPLAY one,
    # so this closes a REVIEW gap, not a leak - the gate exists to force a human
    # decision on every new key rather than to catch an exposure.
    "ecs_service_name", "ui_image_uri", "eice_dns_name", "eice_id", "eks_cluster_name", "env_config",
    "environment", "fleet_dashboard_url", "gateway_endpoint", "guardrail_id",
    "guardrail_version", "hosted_ui_url", "iam_role_name", "identity_pool_id",
    "internet_gateway_id", "knowledge_base_data_bucket", "knowledge_base_id",
    "lambda_alert_api_name", "lambda_function_name", "lambda_security_group_id",
    "langfuse_alb_dns", "langfuse_cloudfront_domain", "langfuse_load_balancer_dns",
    "langfuse_secret_name", "langfuse_url", "leads_table_name", "log_group_name",
    "manual_deploy_instructions", "memory_id", "memory_name", "model_list_endpoint",
    "nat_gateway_ids", "primary_account_association_id", "primary_account_id",
    "private_app_subnet_ids", "private_data_subnet_ids", "private_subnet_ids",
    "private_subnet_security_group_id", "project_name", "project_name_with_suffix",
    "public_subnet_ids", "public_subnet_security_group_id", "rds_db_address",
    "rds_db_endpoint", "rds_db_name", "rds_db_port", "rds_db_secret_name",
    "rds_security_group_id", "redis_endpoint", "resource_prefix", "resource_server_identifier",
    "resource_server_scope_identifiers", "runtime_id", "runtime_log_group_name",
    "s3_agent_configs_bucket", "s3_bucket_name", "s3_data_bucket", "s3_schema_config_key",
    "sars_table", "secondary_account_association_id", "security_group_id",
    "security_group_ids", "service_client_id", "ssm_gateway_url_parameter_name",
    "stage_invoke_url", "stage_name", "strategy_id", "token_endpoint", "transactions_table",
    "ui_bucket_name", "ui_ecr_repo_url", "usage_instructions", "use_case_id",
    "user_pool_client_id", "user_pool_endpoint", "user_pool_id", "vpc_cidr", "vpc_flow_log_id",
    "vpc_id", "vpc_name", "web_client_id", "webapp_autoscaling_group_name",
    "webapp_ec2_security_group_id", "webapp_ecr_repository_url", "websocket_url",
    "wiki_generator_project", "wiki_generator_repos_bucket", "wiki_generator_repos_key",
    "wiki_generator_source_bucket", "wiki_generator_source_key", "workspace_name",
})

DISPLAY_OUTPUT_KEYS = frozenset(
    _PIPELINE_OUTPUT_KEYS
    | _BACKEND_OUTPUT_KEYS
    | _SCRIPT_AND_CDK_OUTPUT_KEYS
    | _TERRAFORM_OUTPUT_KEYS
)


def classify_output_key(key: str) -> OutputKeyClass:
    """How this output key's value is treated on its way to a client.

    Resolution order is deliberate: the explicit ADDRESSING and CREDENTIAL tables win over
    the `*arn` NAME rule, so a key that must be published verbatim cannot be captured by a
    pattern, and a secret cannot be reduced to a "tail" that is still a secret.

    Never returns None. An unknown key is UNCLASSIFIED, which masks exactly as DISPLAY
    does - the class exists so the gate can tell "looked at" from "not looked at".
    """
    if key in ADDRESSING_OUTPUT_KEYS:
        return OutputKeyClass.ADDRESSING
    if key in CREDENTIAL_OUTPUT_KEYS:
        return OutputKeyClass.CREDENTIAL
    if key in ARN_OUTPUT_KEYS or _ARN_KEY_SUFFIX.search(key):
        return OutputKeyClass.ARN
    if key in DISPLAY_OUTPUT_KEYS:
        return OutputKeyClass.DISPLAY
    return OutputKeyClass.UNCLASSIFIED


def mask_output_value(key: str, value: Any) -> str:
    """Mask one output value according to its key's class.

    Idempotent for every class, which matters because FastAPI re-validates a
    `response_model` and pydantic re-validates a model constructed from its own dump:

      * ADDRESSING is unchanged by definition;
      * `mask_arn` on an already-reduced tail finds no "arn:" prefix and no account id;
      * `SECRET_REDACTED` contains neither an ARN nor a twelve-digit run;
      * `[ARN:tail]` does not match the ARN pattern (it has no `arn:aws` prefix) and
        `************` has no digits, so a second DISPLAY pass is a no-op.
    """
    text = value if isinstance(value, str) else str(value)
    cls = classify_output_key(key)

    if cls is OutputKeyClass.ADDRESSING:
        return text
    if cls is OutputKeyClass.CREDENTIAL:
        # Not masked, replaced. A password with its digits starred is still a password.
        return SECRET_REDACTED if text else text
    if cls is OutputKeyClass.ARN:
        return mask_arn(text) or ""
    # DISPLAY and UNCLASSIFIED. ARNs FIRST, then bare account ids - the order is
    # load-bearing and only works this way round. Masking the id first turns an ARN's
    # account segment into asterisks; the ARN pattern then has to tolerate that to still
    # match, and `assumed-role/<role>/<session>` survives into the output. See
    # core.security_utils._ARN.
    return mask_account_id(mask_arn_in_text(text)) or ""


def mask_outputs(outputs: Mapping[str, Any] | None) -> Dict[str, str]:
    """Mask a whole outputs map for publication. Keys are preserved exactly.

    The KEY NAMES are not masked and are not dropped. A client that gates a feature on a
    key's presence - four do - must still see the key, and the name itself is a terraform
    output identifier, not account-derived data. An absent key stays absent: nothing here
    adds a key, so a map that never carried `ui_url` does not gain an empty one.
    """
    if not outputs:
        return {}
    return {key: mask_output_value(key, value) for key, value in outputs.items()}
