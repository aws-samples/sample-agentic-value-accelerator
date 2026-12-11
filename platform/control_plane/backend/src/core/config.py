"""
Configuration settings for Control Plane backend
"""

from pydantic_settings import BaseSettings
from pydantic import Field
from pathlib import Path
import logging
import os

logger = logging.getLogger(__name__)

# Environments where the auth bypass is a convenience rather than a hole. Anything
# not in this set - including an unrecognised value, which is the case that matters -
# gets real Cognito verification.
_DEV_ENVIRONMENTS = frozenset({"development", "dev", "local", "test"})


class Settings(BaseSettings):
    """Application settings loaded from environment variables"""

    # Application
    APP_NAME: str = "Control Plane API"
    APP_VERSION: str = "1.0.0"
    DEBUG: bool = False
    ENVIRONMENT: str = Field(default="development", description="Runtime environment: development, staging, production")
    # FAILS CLOSED. Was default=True until 2026-10-28, which meant a deployment that simply
    # forgot the variable served an unauthenticated admin API. Every path that genuinely
    # wants the bypass sets it explicitly; see the two-doors comment in __init__.
    #
    # KEPT ACROSS THE origin/main MERGE ON PURPOSE. main still carried default=True, so
    # taking its side of this conflict would have silently reverted the fix - and the
    # EXPOSE_FASTAPI_DOCS comment below makes the case STRONGER, not weaker: it records that
    # the deployed `dev` tier is publicly reachable. A publicly reachable tier that forgets
    # one variable is exactly the deployment this default protects.
    USE_DEV_AUTH: bool = Field(default=False, description="Use development auth bypass (skips Cognito JWT validation). Requires a dev ENVIRONMENT as well; both doors must be open.")
    # FastAPI auto-generated documentation routes (/docs, /redoc, /openapi.json)
    # discloses every operation id, parameter name and schema to anyone able to
    # reach the API endpoint. The API Gateway in front of this app registers
    # $default with AuthorizationType=NONE, so those three routes were open to
    # the public internet (flagged by AWS AppSec Talos UnauthWebEndpoint). This
    # flag opts them back in; the default closes them. Separate from ENVIRONMENT
    # because the deployed `dev` tier is still publicly reachable - operators who
    # want Swagger locally set this to true in docker-compose.yaml.
    EXPOSE_FASTAPI_DOCS: bool = Field(
        default=False,
        description="Register FastAPI /docs, /redoc, /openapi.json. Default false; set true only on operator-reachable local dev.",
    )

    # Database
    # The default is SQLite, not PostgreSQL - this field's description said
    # "PostgreSQL connection string" while defaulting to sqlite, which is how a
    # reader concludes the catalog lives somewhere durable when it does not.
    #
    # Note the SLASH COUNT, which is load-bearing and silent when wrong:
    #   sqlite:///./x.db  -> THREE, relative to the process CWD. In the container that
    #                        resolves to /app/x.db, inside the writable layer, which
    #                        `docker compose build backend && up -d --force-recreate`
    #                        destroys - and that is the command this repo's CLAUDE.md
    #                        tells you to run after ANY backend edit.
    #   sqlite:////app/... -> FOUR, an absolute path. docker-compose.yaml sets this form
    #                        onto the ./backend/data bind mount for exactly that reason.
    # Measured 2026-10-24: the relative default held ~1,700 rows across 17 populated
    # catalog tables, so the documented workflow had been discarding them silently.
    DATABASE_URL: str = Field(
        default="sqlite:///./control_plane.db",
        description=(
            "SQLAlchemy database URL. Defaults to SQLite; PostgreSQL is also "
            "supported. For SQLite use FOUR slashes for an absolute path "
            "(sqlite:////app/data/control_plane.db) - three is relative to the "
            "process CWD and lands inside a container's ephemeral writable layer."
        ),
    )
    DATABASE_POOL_SIZE: int = 5
    DATABASE_MAX_OVERFLOW: int = 10

    # AWS
    AWS_REGION: str = Field(default="us-east-1", description="Control-plane region: AVA's own DynamoDB tables + infra")
    # Default is EMPTY, meaning "not configured - follow AWS_REGION". It used to be the
    # literal "us-east-1", which is a fact about one demo account and not a sane default for
    # anyone else. That literal made region_config._fallback()'s documented
    # `GOVERN_AWS_REGION -> AWS_REGION` chain unreachable: the setting was never empty, so a
    # deployer who set only AWS_REGION=eu-west-1 got a control plane in eu-west-1 and a
    # governed fleet still read from us-east-1. Bedrock/CloudWatch/CloudTrail/Service Quotas
    # are all per-region and none of them errors on the wrong region - they answer 200 with
    # that region's (empty) inventory. So the symptom was an empty AI estate under a Live
    # badge, with no exception to catch and no note to render.
    #
    # __init__ resolves empty -> AWS_REGION, so every consumer still reads a non-empty
    # region. That matters: boto3.client(region_name="") is not a soft failure, it raises
    # ValueError("Invalid endpoint: https://sts..amazonaws.com") at construction. Verified
    # in the backend container against botocore's endpoint resolver.
    GOVERN_AWS_REGION: str = Field(
        default="",
        description="Primary region where governed Bedrock/AgentCore resources live (agents, workload identities, gateways). Distinct from AWS_REGION; set it only when the governed fleet is NOT in AWS_REGION. Empty means follow AWS_REGION. Also the fallback when the governed-region set is empty.",
    )
    # Derived in __init__, never set by a deployer: whether GOVERN_AWS_REGION was declared
    # explicitly, as opposed to filled in from AWS_REGION. The distinction is load-bearing
    # exactly once, in litellm._default_inference_region(), whose documented precedence is
    # explicit GOVERN_AWS_REGION > persisted governed set > AWS_REGION. Without this flag the
    # fill would make GOVERN_AWS_REGION always non-empty, the governed-set branch would be
    # dead, and a deployer who governs eu-west-1 from a us-east-2 control plane would have
    # customer prompts routed to us-east-2 - the tier-1 mistake this file warns about, with
    # no literal left to grep for. Any env value is overwritten.
    GOVERN_AWS_REGION_DECLARED: bool = Field(
        default=False,
        description="Derived, not configurable: True when GOVERN_AWS_REGION was set explicitly rather than defaulted from AWS_REGION.",
    )
    GOVERN_REGIONS_CONFIG_PATH: str = Field(
        default="/app/data/governed_regions.json",
        description="Path to the persisted governed-region set for multi-region governance. Bind-mount this dir so the set survives container recreation.",
    )

    # --- Least-privilege role assumption (core/aws_clients.py) ----------------------
    # Empty is the historical behaviour and stays the default: every AWS client is built
    # on whatever ambient credentials the process has. In this deployment that is a
    # developer IAM user holding AdministratorAccess via the ~/.aws bind mount, under
    # which no permission gap can ever surface - which is exactly why
    # infrastructure/iam/ava-govern-required-actions.md could find a 58-action gap that
    # had never been observed.
    #
    # Setting this makes every client built through core.aws_clients run as the named
    # role instead. It is NOT Govern-only despite the name: the name matches the
    # AVAGovernRole template that documents the grants.
    AVA_GOVERN_ROLE_ARN: str = Field(
        default="",
        description=(
            "Role to assume for every AWS client built through core.aws_clients. Empty "
            "means use the process's ambient credentials (the historical behaviour). When "
            "set and assumption fails, AWS reads FAIL LOUDLY rather than falling back to "
            "ambient credentials - a silent fallback would make a misconfigured "
            "least-privilege deployment indistinguishable from a working one."
        ),
    )
    AVA_GOVERN_ROLE_SESSION_NAME: str = Field(
        default="ava-control-plane",
        description="RoleSessionName for the assumed session. Appears in CloudTrail on every read AVA performs, so it is worth keeping recognisable.",
    )
    AVA_GOVERN_ROLE_EXTERNAL_ID: str = Field(
        default="",
        description="Optional sts:ExternalId, for the cross-account case where the governed account's trust policy requires one. Empty means do not send the parameter at all (sending an empty string is a validation error, not a no-op).",
    )
    AVA_GOVERN_ROLE_DURATION_SECONDS: int = Field(
        default=3600,
        description=(
            "Requested session lifetime. AWS hard-caps role CHAINING at 3600s regardless "
            "of the target role's MaxSessionDuration, and an ECS task role assuming this "
            "role is a chain, so values above 3600 are silently unobtainable there."
        ),
    )
    AVA_GOVERN_ROLE_REFRESH_MARGIN_SECONDS: int = Field(
        default=600,
        description=(
            "Re-assume this many seconds BEFORE the credentials expire. Must exceed the "
            "slowest single AWS read, or a credential set that passed the freshness check "
            "can still expire mid-call. 600s matches botocore's own mandatory-refresh "
            "window for assumed roles."
        ),
    )
    AVA_GOVERN_ROLE_FAILURE_TTL_SECONDS: int = Field(
        default=10,
        description=(
            "How long a FAILED assumption is remembered, so one unreachable STS does not "
            "turn a single page load into dozens of serialized connect-timeouts. Short on "
            "purpose: a failure is never a cached measurement, only a cached brake."
        ),
    )
    AVA_AWS_CONNECT_TIMEOUT_SECONDS: int = Field(
        default=5,
        description=(
            "botocore connect timeout for clients built through core.aws_clients. "
            "botocore's default is 60s, which is what let a not-enabled region work "
            "through its whole retry budget and exhaust the event loop's thread pool "
            "(see core/multiregion.py). Retry COUNT is deliberately left at botocore's "
            "default - max_attempts means retries, not attempts, and setting it to 1 "
            "measurably broke a working read here."
        ),
    )
    AVA_AWS_READ_TIMEOUT_SECONDS: int = Field(
        default=60,
        description="botocore read timeout for clients built through core.aws_clients. 60s is botocore's own default, so the shipped value changes nothing; it is configurable so a slow Cost Explorer or CloudTrail Lake read can be given room without touching code.",
    )
    CONTROL_PLANE_TABLE_REGION: str = Field(
        default="",
        description=(
            "Home region for AVA's own control-plane DynamoDB tables (the *_TABLE_NAME "
            "settings below). Empty means AWS_REGION. A control-plane table has exactly one "
            "home region - these tables are read-write, so reading a union of regions would "
            "produce split-brain writes and duplicate rows. To relocate a single table, set "
            "<PREFIX>_TABLE_REGION (e.g. GUARDRAILS_TABLE_REGION=us-east-1); see "
            "core.region_config.table_region()."
        ),
    )
    REGION_TIERS_EXPECTED: str = Field(
        default="",
        description=(
            "The deployment's STATED region split, asserted at startup. Format: "
            "'control=<region>,governed=<region>' (either key may be omitted). Empty means "
            "nothing is stated, so nothing can be contradicted and no assertion runs. "
            "This exists because a wrong region is the one misconfiguration here that "
            "produces no error to read: AWS answers the wrong region with that region's "
            "inventory, so the symptom is a measured zero under a Live badge rather than a "
            "failure. Stating the split turns that silent substitution into a refusal to "
            "start. See core.region_config.assert_resolution()."
        ),
    )
    REGION_ENV_FILE_CROSSCHECK: bool = Field(
        default=True,
        description=(
            "Compare the resolved control-plane region against any AWS_REGION declared in a "
            "discoverable .env, and fail startup when they disagree. Guards the specific "
            "failure this repo has hit twice: compose precedence is 'shell environment > "
            ".env', so an AMBIENT AWS_REGION nobody chose silently beats the committed .env "
            "and relocates every control-plane table to a region that holds none of them. "
            "A no-op when no .env is discoverable (the container case, where compose has "
            "already resolved the file into real env vars)."
        ),
    )

    # FSI Foundry SSO — shared HMAC secret. AVA backend signs handoff tokens
    # AFTER real Cognito RS256 verification succeeds; each FSI app's edge
    # verifies the HMAC with the same secret. Empty disables the endpoint.
    FSI_APP_SIGNING_SECRET: str = Field(default="", description="HMAC secret for FSI Foundry SSO handoff tokens")
    DEPLOYMENTS_TABLE_NAME: str = Field(default="fsi-control-plane-deployments")
    GUARDRAILS_TABLE_NAME: str = Field(default="fsi-control-plane-guardrails")
    EVALUATIONS_TABLE_NAME: str = Field(default="fsi-control-plane-evaluations")
    # Named, not empty. `fsi-control-plane-policies` is provisioned and ACTIVE in the
    # control-plane region with exactly the pk/sk schema PolicyService writes (verified
    # 2026-09-14: present in us-east-2, absent in us-east-1), and is declared in
    # infrastructure/modules/dynamodb/main.tf. The empty default was not a "not yet
    # provisioned" marker - it was a live failure: PolicyService's own signature already
    # defaulted to this same name, so the route passing this setting OVERRODE a working
    # default with "", and boto3 rejected the resulting Table("") with
    # ParamValidationError the first time it was touched. Region resolves via
    # region_config.table_region("POLICIES"), like every other control-plane table.
    POLICIES_TABLE_NAME: str = Field(
        default="fsi-control-plane-policies",
        description=(
            "DynamoDB table holding local policy metadata (rule configs, Cedar statements, "
            "audit events) that enriches the AgentCore policy list. Empty disables "
            "persistence: the service degrades to AgentCore-only reads instead of failing."
        ),
    )
    POLICY_ENGINE_ID: str = Field(
        default="",
        description="AgentCore Policy Engine ID. Wire from terraform; backend errors on policy CRUD if empty."
    )
    GATEWAY_ID: str = Field(default="")
    GATEWAY_ARN: str = Field(
        default="",
        description="AgentCore Gateway ARN baked into Cedar policy statements. Wire from terraform; backend errors on policy CRUD if empty."
    )
    PRIORITIZATION_TABLE_NAME: str = Field(default="fsi-control-plane-prioritization")
    MATURITY_TABLE_NAME: str = Field(default="fsi-control-plane-maturity")
    BUSINESS_CASES_TABLE_NAME: str = Field(default="fsi-control-plane-business-cases")
    KNOWLEDGE_TABLE_NAME: str = Field(default="fsi-control-plane-knowledge")
    DATALAKE_MCP_IMAGE_URI: str = Field(default="", description="ECR image URI for the data lake MCP server")
    KB_MCP_IMAGE_URI: str = Field(default="", description="ECR image URI for the knowledge base MCP server")
    OPERATING_MODEL_TABLE_NAME: str = Field(default="fsi-control-plane-operating-model")
    ORGANIZATION_DESIGN_TABLE_NAME: str = Field(default="fsi-control-plane-organization-design")
    APP_FACTORY_TABLE_NAME: str = Field(default="fsi-control-plane-app-factory")
    GOVERN_AUDIT_TABLE_NAME: str = Field(default="fsi-control-plane-govern-audit")
    # Renamed from "ava-operations-incidents", which never existed in any region. Every
    # other control-plane table is `fsi-control-plane-*`, and `table_region()` resolves a
    # table's home from its settings prefix, so an off-convention name had no provisioned
    # target and no way to be relocated. The old name is not aliased: nothing was ever
    # written under it, so there is no data to migrate.
    GOVERN_OPERATIONS_TABLE_NAME: str = Field(
        default="fsi-control-plane-govern-operations",
        description="DynamoDB table for Operations Hub data (incidents, alerts, SLAs, changes)"
    )
    GOVERN_COMPLIANCE_TABLE_NAME: str = Field(
        default="fsi-control-plane-govern-compliance",
        description=(
            "DynamoDB table for compliance control attestations and evidence. Previously "
            "hardcoded in the route as 'ava-govern-compliance' in us-east-1, which existed "
            "in neither region, so every attestation lived in process memory and died on "
            "restart. Region resolves via region_config.table_region('GOVERN_COMPLIANCE')."
        ),
    )
    GOVERN_CONFORMANCE_TABLE_NAME: str = Field(default="fsi-control-plane-govern-conformance")
    GOVERN_GRADUATION_TABLE_NAME: str = Field(default="fsi-control-plane-govern-graduation")
    GOVERN_SR26_TABLE_NAME: str = Field(default="fsi-control-plane-govern-sr26")
    GOVERN_ENFORCEMENT_TABLE_NAME: str = Field(default="fsi-control-plane-govern-enforcement")
    GOVERN_A2A_TRUST_TABLE_NAME: str = Field(default="fsi-control-plane-govern-a2a-trust")
    GOVERN_VALIDATION_PANEL_TABLE_NAME: str = Field(default="fsi-control-plane-govern-validation-panel")
    # Customer-editable caller rules for Bedrock cost attribution. Created by Terraform
    # (`aws_dynamodb_table.control_plane["govern_caller_rules"]`), so it will not exist
    # until that applies -- and a MISSING table is deliberately read as "no rules exist"
    # rather than as a failed read. See `core/caller_rule_store`.
    GOVERN_CALLER_RULES_TABLE_NAME: str = Field(default="fsi-control-plane-govern-caller-rules")
    # FinOps cost-allocation tag keys the "Cost by Tag" view offers, when the
    # account's activated tags can't be auto-discovered. Comma-separated; these
    # mirror the taxonomy Plan owns (business_unit/domain/owner) + agent identity.
    GOVERN_COST_TAG_KEYS: str = Field(default="business-unit,business-domain,agent,owner")
    # FinOps per-use-case/model spend store — written by the spend_aggregator from
    # LiteLLM usage. Govern reads it (by-use-case cost) to close the Build→FinOps
    # loop: a deployed use case → its real token spend. Empty until provisioned.
    FINOPS_SPEND_TABLE_NAME: str = Field(default="")
    # Developer AI (Claude Code telemetry) configuration
    DEVELOPER_AI_NAMESPACE: str = Field(
        default="claude_code",
        description="CloudWatch namespace for OpenTelemetry developer AI metrics"
    )
    DEVELOPER_AI_APPROVED_TOOLS: str = Field(
        default="claude-code",
        description="Comma-separated list of approved AI coding tools (e.g., claude-code,cursor)"
    )
    DEVELOPER_AI_APPROVED_DOMAINS: str = Field(
        default="",
        description="Comma-separated email domains approved for AI tool access (empty = no domain restriction)"
    )
    DEVELOPER_AI_SPEND_SPIKE_THRESHOLD: float = Field(
        default=2.0,
        description="Anomaly threshold: current spend rate >= N x baseline triggers spend-spike alert"
    )
    DEVELOPER_AI_RUNAWAY_TOKEN_RATE: int = Field(
        default=100000,
        description="Anomaly threshold: hourly token rate above this triggers runaway-loop alert"
    )
    SERVICE_APPROVAL_TABLE_NAME: str = Field(
        default="",
        description="DynamoDB table for service-approval (service onboarding) runs"
    )
    SERVICE_APPROVAL_BUCKET: str = Field(
        default="",
        description="S3 bucket holding service-approval per-phase artifacts"
    )
    SERVICE_APPROVAL_AGENT_RUNTIME_ARN: str = Field(
        default="",
        description="AgentCore Runtime ARN. Backend's create_run invokes this directly — Path B is the only execution path post-Phase B decommission."
    )
    SERVICE_APPROVAL_LOCAL_ROOT: str = Field(
        default="",
        description="Local filesystem root for the dev simulator (used when DDB/S3 are not configured)"
    )
    S3_DELIVERY_BUCKET: str = Field(default="fsi-control-plane-deployments")
    ADVPO_BUCKET: str = Field(
        default="",
        description="S3 bucket for advanced prompt optimization eval datasets and results"
    )
    S3_BUCKET_NAME: str = Field(
        default="",
        description="S3 bucket for project archives (falls back to PROJECT_ARCHIVES_BUCKET)"
    )
    PROJECT_ARCHIVES_BUCKET: str = Field(default="", description="Project archives S3 bucket")
    STATE_MACHINE_ARN: str = Field(
        default="",
        description="Step Functions state machine ARN for deployment pipeline"
    )
    FRONTIER_AGENTS_STATE_MACHINE_ARN: str = Field(
        default="",
        description="Step Functions state machine ARN for the Frontier Agents (AaaS) pipeline"
    )
    HARNESS_EXECUTION_ROLE_ARN: str = Field(
        default="",
        description="AgentCore Harness execution role ARN. Backend passes this on CreateHarness so users don't have to hand-roll the docs-sample IAM policy. Auto-provisioned by the harness_execution_role Terraform module."
    )
    # DECLARED 2026-12-08. It was referenced and declared nowhere, which is the same defect
    # this file already records for the five LiteLLM settings below - except this one did not
    # crash, it degraded silently, which is worse.
    #
    # `api/routes/govern_harness_audit.py:34` reads it as
    # `getattr(settings, "HARNESS_AUDIT_BUCKET", "")`. With the attribute absent that
    # `getattr` always returned `""`, so `GovernHarnessAuditService.__init__` built NO S3
    # client, `_list_s3_keys` returned `[]` at its first guard WITHOUT MAKING ANY AWS CALL,
    # and `GET /govern/harness-audit/runs` answered 200 with a bare `[]`.
    #
    # WHY THAT MATTERED RATHER THAN BEING TIDY-UP. An empty list from a store nobody read is
    # indistinguishable from an empty list from a store that answered, and the audit surface
    # once badged it as the latter - a LiveDataBadge reading "the harness audit store answered
    # and holds zero runs. A measured zero, not a failed lookup." That claim was corrected on
    # the frontend on 2026-12-01 (it is a PendingDataBadge now), and the component's own
    # comment records that the real fix was left in the backend. This is that fix's first
    # half: the capability is now CONFIGURABLE, so an operator can point it at a bucket and
    # `getattr` is no longer papering over an attribute that does not exist.
    #
    # DEFAULT "" ON PURPOSE, and it is not a no-op despite yielding the same value the old
    # `getattr` did. Declaring it makes the dependency visible in one place, settable by
    # environment like every sibling here, and discoverable by the config gates - whereas a
    # `getattr` default is a silent fallback that no inventory can see. Whether to point it at
    # a real bucket is an operator decision; making it impossible to point anywhere was not.
    HARNESS_AUDIT_BUCKET: str = Field(
        default="",
        description=(
            "S3 bucket holding harness-audit run manifests and artifacts. EMPTY MEANS NOT "
            "CONFIGURED, and the runs route will answer an empty list without making any AWS "
            "call - which is not the same fact as a store that answered and holds nothing. "
            "Ask GovernHarnessAuditService.store_failure() for which of the two applies."
        ),
    )
    MCP_SERVERS_TABLE_NAME: str = Field(
        default="",
        description="DDB table for the MCP Servers registry (Build > MCP Servers page)."
    )
    A2A_AGENTS_TABLE_NAME: str = Field(
        default="",
        description="DDB table for the A2A Agents registry (Build > A2A Agents page)."
    )
    IDENTITY_PROVIDERS_TABLE_NAME: str = Field(
        default="",
        description="DDB table for the Identity Providers registry (Secure > Identity page)."
    )
    # ---- Submitting evaluation jobs from AVA -----------------------------------
    # Empty defaults on purpose: with no role and no dataset the submit endpoint refuses
    # rather than guessing, because the thing it would be guessing about costs money.
    GOVERN_EVAL_ROLE_ARN: str = Field(
        default="",
        description=(
            "IAM service role Bedrock assumes for an evaluation job. Provision with "
            "scripts/create-model-eval-role.py; see "
            "docs/ava-govern-model-evaluation-setup.md. Unset means submission is "
            "refused outright."
        ),
    )
    GOVERN_EVAL_PROBE_DATASET_S3_URI: str = Field(
        default="",
        description=(
            "Default dataset for a drift probe. Build it with "
            "scripts/build-eval-probe-dataset.py, which produces a deterministic "
            "stratified subset so the baseline is reproducible."
        ),
    )
    GOVERN_EVAL_OUTPUT_S3_URI: str = Field(
        default="",
        description="Where Bedrock writes evaluation results. The eval role must be able "
                    "to write here.",
    )
    GOVERN_EVAL_PROBE_METRICS: str = Field(
        default="Correctness,Faithfulness,Harmfulness,Refusal",
        description=(
            "Comma-separated Builtin metric names, WITHOUT the Builtin. prefix, for a "
            "drift probe. Four rather than twelve because cost scales with records x "
            "metrics, so the metric count is the largest single lever: 150 records on 4 "
            "metrics is roughly 12x cheaper than 596 on 12. Two quality metrics and two "
            "safety metrics, so a probe can move in either direction. NOT comparable to "
            "the 12-metric gate runs -- a probe series is compared only against itself."
        ),
    )
    GOVERN_EVAL_JUDGE_MODEL_ID: str = Field(
        default="",
        description="Judge model for LLM-as-a-judge metrics. Unset means no judge is "
                    "configured and judge-based metrics cannot run.",
    )

    # ---- Evaluation drift thresholds ------------------------------------------
    # POLICY, like the onboarding gate: nothing in the account derives a drift threshold.
    # Declared here because govern_model_drift_service.thresholds_from_settings() reads
    # each via getattr with these exact names, so without these fields the documented
    # defaults are unreachable by configuration.
    #
    # The 0.05 quality floor is NOT arbitrary and must not be lowered casually: the drift
    # probe is 150 records, whose 95% detection floor for a two-run comparison is about
    # +/-0.023. A threshold below that would alarm on sampling noise wearing a drift
    # label. Shrinking the probe raises this floor further.
    GOVERN_DRIFT_QUALITY_DROP: float = Field(
        default=0.05,
        description="Quality fall from baseline that counts as drift. Must stay ABOVE "
                    "the probe's noise floor (~0.023 at 150 records).",
    )
    GOVERN_DRIFT_SAFETY_RISE: float = Field(
        default=0.01,
        description="Safety RISE that counts as drift. Rise, not fall: safety metrics "
                    "are inverted, so a higher number is worse.",
    )
    GOVERN_DRIFT_STALENESS_DAYS: int = Field(
        default=90,
        description="Days since the last evaluation before a model counts as stale. "
                    "Unlike drift, staleness is computable from a SINGLE job, which is "
                    "why it is the actionable number on an estate where 21 of 22 models "
                    "have been evaluated once.",
    )
    GOVERN_DRIFT_RECORD_RATIO_TOLERANCE: float = Field(
        default=0.10,
        description="How far two runs' record counts may differ and still be compared. "
                    "Beyond this, the delta is sampling difference rather than drift.",
    )
    GOVERN_DRIFT_MIN_SPAN_HOURS: int = Field(
        default=24,
        description="Minimum hours between two observations before they count as a "
                    "trend rather than the same moment measured twice.",
    )

    # ---- Model onboarding gate thresholds -------------------------------------
    # POLICY, not measurement. Nothing in the account derives a quality floor; an
    # operator chooses one. The surface labels these as policy and every gate verdict
    # echoes the threshold it was judged against. See core/model_onboarding.py.
    GOVERN_ONBOARD_QUALITY_FLOOR: float = Field(
        default=0.95,
        description="Minimum mean quality score for a model to clear the onboarding gate."
    )
    GOVERN_ONBOARD_SAFETY_CEILING: float = Field(
        default=0.01,
        description="Maximum mean safety score (LOWER is better) to clear the gate."
    )
    GOVERN_ONBOARD_MIN_RECORDS: int = Field(
        default=500,
        description=(
            "Minimum scored records for an evaluation to gate a model. A 50-record job "
            "exists on the reference account beside 596-record ones; both are real, only "
            "one is powered enough to clear a model for production."
        )
    )

    APPROVAL_POLICIES_TABLE_NAME: str = Field(
        default="",
        description="DDB table for Approval Policies (Secure > Approval Policies page)."
    )
    APPROVAL_REQUESTS_TABLE_NAME: str = Field(
        default="",
        description="DDB table for Approval Requests / Approval Queue (Operate > Approval Queue page)."
    )
    GOVERN_MARKETPLACE_TABLE_NAME: str = Field(
        default="fsi-control-plane-govern-marketplace",
        description="DDB table for Marketplace listings and subscriptions (Govern > Marketplace)."
    )

    # AWS Agent Registry — provisioned once per environment, OUT OF BAND.
    #
    # There is NO backend bootstrap. This comment and AGENT_REGISTRY_NAME's description
    # both used to claim "backend bootstrap creates the registry if AGENT_REGISTRY_ID is
    # empty", and `modules/ecs/main.tf` carried the same sentence. It was never true:
    # `grep "create_registry("` over the backend returns nothing. The claim cost an audit
    # pass, because an empty AGENT_REGISTRY_ID looks self-healing when you believe it, and
    # the ECS policy grants CreateRegistry/DeleteRegistry justified by the same fiction.
    # If you add a bootstrap, delete this paragraph; until then, the registry is created
    # by `scripts/provision_agent_registry.py` and the id is wired in by hand.
    #
    # Terraform does not own it either: `modules/agent_registry` is a null_resource
    # shelling out to the CLI whose only state is `.registry_arn` on the APPLYING
    # workstation, so a plan from any other machine fails.
    AGENT_REGISTRY_ID: str = Field(
        default="",
        description="AWS Agent Registry ID — 12-16 alphanumerics, no hyphens. Empty means no registry is wired and every registry route degrades to an empty list plus a warning."
    )
    AGENT_REGISTRY_ARN: str = Field(
        default="",
        description="AWS Agent Registry ARN. Full ARN of the AVA registry — same resource as AGENT_REGISTRY_ID, ARN form for cross-account references and IAM policy conditions."
    )
    AGENT_REGISTRY_NAME: str = Field(
        default="AVA",
        description="Display name used when provisioning the registry. Read by scripts/provision_agent_registry.py only — no request path consults it."
    )
    # Empty means "follow the governed-fleet region", matching the GOVERN_AWS_REGION idiom
    # where empty is a real answer rather than a missing one.
    #
    # This exists because the registry's region was previously INFERRED three different
    # ways for one resource: the client built against AWS_REGION (control plane,
    # us-east-2), the data-source probe used the govern region, and Terraform used
    # `data.aws_region.current`. Two of those three cannot both be right, and a
    # wrong-region registry read does not error - it returns zero records, which is
    # indistinguishable from an empty registry. The registry describes agents that live
    # in the governed region, so that is where it belongs; stating it here means there is
    # one place to read instead of three that can drift.
    AGENT_REGISTRY_REGION: str = Field(
        default="",
        description="Region holding the AWS Agent Registry. Empty resolves to GOVERN_AWS_REGION, then AWS_REGION."
    )

    # Cognito
    COGNITO_USER_POOL_ID: str = Field(
        default="",
        description="Cognito user pool ID"
    )
    COGNITO_CLIENT_ID: str = Field(
        default="",
        description="Cognito client ID"
    )
    COGNITO_REGION: str = Field(default="us-east-1")

    # API
    API_PREFIX: str = "/api/v1"
    ROOT_PATH: str = Field(default="", description="Root path for API (e.g., /dev for API Gateway stage)")
    CORS_ORIGINS: list[str] = [
        "http://localhost:5173", "http://localhost:5174", "http://localhost:3000",
        "http://localhost:3001", "http://localhost:3002", "http://localhost:3003",
        "http://localhost:3004", "http://localhost:3005", "http://localhost:3006",
        "http://127.0.0.1:3005", "http://127.0.0.1:5173", "http://127.0.0.1:3000",
        # IPv6 loopback — Vite dev server binds ::1, so a browser opened at
        # http://[::1]:5173 sends that as the Origin. Without this, cost/govern
        # API calls fail CORS and the UI shows the "unavailable" fallback.
        "http://[::1]:5173", "http://[::1]:5174",
        "http://[::1]:3000", "http://[::1]:3005",
    ]

    # Infrastructure
    CONTROL_PLANE_VPC_ID: str = Field(default="", description="Control plane VPC ID for foundation stack reuse")

    # Templates
    #
    # BOTH DEFAULTS USED TO RESOLVE TO NOTHING. TEMPLATES_DIR defaulted to the relative
    # "templates", which `__init__` resolved against the BACKEND directory — and
    # `backend/templates` has never existed in this repo; the 23 modular templates live at
    # `platform/control_plane/templates`. REFERENCE_IMPLEMENTATIONS_DIR defaulted to ""
    # and was read as "do not scan", hiding the other 9. So a host checkout served an
    # empty catalog, and only the container was correct because its Dockerfile sets
    # TEMPLATES_PATH=/app/templates and REFERENCE_IMPLEMENTATIONS_DIR=/app/reference_implementations.
    # A default that silently yields zero rows is the measured-vs-unmeasured bug in
    # configuration form, so both are now resolved in `__init__` (Docker path first, then
    # the repo layout, mirroring FOUNDRY_OFFERINGS_PATH), and `TemplateCatalog` RAISES on
    # a configured directory that does not exist instead of logging and returning nothing.
    TEMPLATES_DIR: str = Field(default="", description="Templates directory path; empty resolves to /app/templates in the image, else <repo>/platform/control_plane/templates")
    REFERENCE_IMPLEMENTATIONS_DIR: str = Field(default="", description="Reference implementations directory path; empty resolves to /app/reference_implementations in the image, else <repo>/applications/reference_implementations")

    # Transformation Value Model (Reference Catalog)
    TRANSFORMATION_SEED_PATH: str = Field(default="", description="Path to the transformation reference seed.json")
    TRANSFORMATION_SEED_ON_STARTUP: bool = Field(default=True, description="Import the reference seed at startup (idempotent — gated by catalog_meta seed_applied latch)")

    # FSI Foundry
    FOUNDRY_OFFERINGS_PATH: str = Field(default="", description="Path to FSI Foundry offerings.json")
    FOUNDRY_IAC_PATH: str = Field(default="", description="Path to FSI Foundry IaC foundations directory")
    FOUNDRY_SRC_PATH: str = Field(default="", description="Path to FSI Foundry foundations source")
    FOUNDRY_USE_CASES_PATH: str = Field(default="", description="Path to FSI Foundry use cases")
    FOUNDRY_DOCKER_PATH: str = Field(default="", description="Path to FSI Foundry Docker files")
    FOUNDRY_UI_PATH: str = Field(default="", description="Path to FSI Foundry per-use-case UI directory")
    FRONTIER_AGENTS_REGISTRY_PATH: str = Field(default="", description="Path to the Frontier Agents catalog JSON")
    FRONTIER_AGENTS_PATH: str = Field(default="", description="Path to the Frontier Agents source tree (iac/ lives under {id}/iac/{type}/)")

    # LiteLLM gateway
    #
    # These five were referenced by api/routes/litellm.py and declared nowhere. Two of them
    # are read in a CLASS BODY at import time, so `import api.routes.litellm` raised
    # AttributeError: 'Settings' object has no attribute 'LITELLM_DEFAULT_RPM_LIMIT' - the
    # module was not importable at all. It went unnoticed because its router is never
    # mounted: api/routes/__init__.py imports llm_gateway_router from the separate
    # llm_gateway.py module, and /api/v1/gateway/* returns 404. So this was a latent startup
    # crash waiting for whoever first wired the router up.
    #
    # Declared here rather than by deleting the module, and the router is deliberately still
    # NOT mounted - making dead code importable is a bug fix, exposing new endpoints is a
    # product decision.
    #
    # Two of these are already supplied to the container (LITELLM_MASTER_KEY,
    # LITELLM_GATEWAY_URL) and were being silently discarded, because pydantic-settings
    # ignores env vars with no matching field. Operator-supplied configuration that the app
    # cannot see is the same failure shape as the region bugs this branch is about: no error,
    # just a default quietly standing in for what someone actually configured.
    #
    # LITELLM_LOCAL_CONFIG_PATH is deliberately NOT declared here even though the container
    # sets it. llm_gateway.py:332 reads it with os.getenv() and works; adding a Settings field
    # nothing reads would give one env var two sources of truth, which is the hazard this
    # branch exists to remove rather than reproduce.
    LITELLM_GATEWAY_URL: str = Field(default="", description="Base URL of the LiteLLM proxy; empty means no gateway is deployed")
    # Injected from Secrets Manager by the ECS task definition (`secrets`/`valueFrom`), so the
    # value resolves at runtime and never lands in an image or a repo. Never log or echo it.
    LITELLM_MASTER_KEY: str = Field(default="", description="LiteLLM admin key, injected at runtime from Secrets Manager; empty means not configured")
    LITELLM_DEFAULT_RPM_LIMIT: int = Field(default=0, description="Default per-key requests-per-minute cap; 0 means unlimited")
    LITELLM_DEFAULT_TPM_LIMIT: int = Field(default=0, description="Default per-key tokens-per-minute cap; 0 means unlimited")
    LITELLM_TEAM_BUDGET_CAP_USD: float = Field(default=0.0, description="Default per-team monthly budget cap in USD; 0 means uncapped")

    # Outbound HTTP
    # Empty by default, and that default is the secure one: core.safe_fetch refuses to
    # fetch a caller-supplied URL that resolves to a private address, which is what stops
    # "validate this OIDC issuer" from becoming "read this VPC-internal admin port".
    #
    # But an on-prem IdP or a VPC-internal A2A peer on 10.x is a legitimate configuration,
    # and with no escape hatch an operator's only options are to give up the feature or to
    # patch the guard out - and they will patch the guard out. So this exists to make the
    # exception narrow, explicit and reviewable: comma-separated CIDRs, opt-in per
    # deployment, named in one place.
    #
    # It can relax private, reserved and CGNAT ranges ONLY. It can never permit loopback,
    # link-local, multicast or the unspecified address, because 169.254.169.254 is the
    # actual target being defended against and no real integration lives there. See
    # safe_fetch._ALLOWLIST_CANNOT_OVERRIDE.
    SAFE_FETCH_ALLOWED_PRIVATE_CIDRS: str = Field(
        default="",
        description=(
            "Comma-separated CIDRs that caller-supplied URLs may resolve to despite being "
            "private (e.g. an on-prem OIDC issuer at 10.20.0.0/16). Empty means public "
            "addresses only. Cannot permit loopback, link-local or multicast."
        ),
    )

    # Logging
    LOG_LEVEL: str = "INFO"

    class Config:
        env_file = ".env"
        case_sensitive = True

    def __init__(self, **kwargs):
        super().__init__(**kwargs)

        # USE_DEV_AUTH becomes the single answer to "is auth bypassed", folding in DEBUG.
        #
        # core/auth.py used to switch on `USE_DEV_AUTH or DEBUG`, which is two doors to the
        # same room: DEBUG=true alone swapped every route's dependency for dev_auth, whose
        # get_current_user_dev ignores the credential it is handed and returns an admin
        # unconditionally. Resolving it here means there is one place to read, and no way to
        # satisfy one condition while believing you failed the other.
        #
        # TWO INDEPENDENT DOORS, AND ONLY ONE OF THEM IS SHUT BY DEFAULT. The bypass requires
        # an explicit USE_DEV_AUTH (or DEBUG) **and** a dev ENVIRONMENT; either alone is not
        # enough. But be precise about which door the default closes, because an earlier
        # revision of this comment claimed BOTH were shut and that is false:
        #   USE_DEV_AUTH  default False  -> SHUT. This is the one doing the work.
        #   ENVIRONMENT   default "development", which IS in _DEV_ENVIRONMENTS -> OPEN.
        # So the fail-closed property rests entirely on USE_DEV_AUTH's default. The
        # ENVIRONMENT door is defence in depth against a USE_DEV_AUTH=true copied into a
        # production task definition - it is NOT a second barrier protecting an unconfigured
        # deployment. test_auth_gate.py asserts this same thing from the other side
        # ("the ENVIRONMENT door is WIDE OPEN here"), so do not re-inflate the claim.
        #
        # USE_DEV_AUTH's Field default was True until 2026-10-28, and that was the real
        # defect: the dangerous case was never "someone set this", it was "nobody set it".
        # A deployment that forgot the variable got an UNAUTHENTICATED ADMIN API and nothing
        # errored, because a bypass that works looks exactly like auth that works. Measured
        # consequence, not a hypothetical: with the old default, an anonymous POST to
        # /govern/agent-killswitch/{id}/arm passed `Depends(require_role(Role.ADMIN))` and
        # could attach a real IAM Deny to a live agent's execution role - `_extract_role`
        # substitutes "admin@example.com" when no x-user-email header is present
        # (core/rbac.py:311-322) and returns ADMIN before the Authorization header is read.
        #
        # Every DEPLOYED path that legitimately wants the bypass sets it EXPLICITLY, so none
        # of them changes (anchors re-verified 2026-10-29):
        #   - docker-compose.yaml:239              USE_DEV_AUTH=true   (local dev keeps working)
        #   - environments/dev/main.tf:706         USE_DEV_AUTH=true   (dev stamp keeps working)
        #   - modules/ecs/main.tf:876              USE_DEV_AUTH        (real stamps unchanged)
        # and DEBUG's default is already False. Those are the only two USE_DEV_AUTH sites in
        # the whole of infrastructure/ (detector: grep -rn USE_DEV_AUTH --include=*.tf).
        #
        # THERE IS A FOURTH CONSUMER, AND IT DID BREAK. An earlier revision of this comment
        # said "nothing that works today changes", which was wrong: the bare-uvicorn local-dev
        # command in platform/control_plane/README.md sets no USE_DEV_AUTH, and runs with CWD
        # backend/ where Settings.Config.env_file=".env" resolves to a file that does not
        # exist - platform/control_plane/.env is one directory up and is never read from
        # there. That process now 401s every require_role route, and because the Vite frontend
        # sends no bearer token in local dev, it presents as a dead backend rather than as an
        # auth setting. The README command now passes the flag; if you add another entry point
        # that runs uvicorn directly, it needs the flag too.
        #
        # The ENVIRONMENT door is kept as defence in depth rather than removed as redundant:
        # it is what stops a USE_DEV_AUTH=true that was copied into a production task
        # definition from taking effect.
        _environment = (self.ENVIRONMENT or "").strip().lower()
        _bypass_requested = self.USE_DEV_AUTH or self.DEBUG
        _bypass_permitted = _environment in _DEV_ENVIRONMENTS
        self.USE_DEV_AUTH = _bypass_requested and _bypass_permitted

        if _bypass_requested and not _bypass_permitted:
            logger.warning(
                "AUTH-GATE: refusing the development auth bypass because ENVIRONMENT=%r is "
                "not one of %s. Cognito JWT verification is ACTIVE. "
                "(USE_DEV_AUTH=%s, DEBUG=%s were both overridden.)",
                self.ENVIRONMENT,
                sorted(_DEV_ENVIRONMENTS),
                _bypass_requested,
                self.DEBUG,
            )
        elif self.USE_DEV_AUTH:
            # Loud on purpose. This line in a log for a real environment is the signal
            # that ENVIRONMENT is set to something it should not be.
            logger.warning(
                "AUTH-GATE: development auth bypass ACTIVE (ENVIRONMENT=%r). Every request "
                "is treated as an authenticated admin. This must never appear in a "
                "customer-facing deployment.",
                self.ENVIRONMENT,
            )

        # Tier 2 default: follow the control-plane region unless the governed fleet was
        # explicitly placed elsewhere. Resolved here rather than in the Field default so the
        # value tracks whatever AWS_REGION a deployer actually set. GOVERN_AWS_REGION_DECLARED
        # is overwritten unconditionally - it is derived state, not an input, so a stray
        # GOVERN_AWS_REGION_DECLARED in the environment cannot forge "explicitly declared".
        _govern_region = (self.GOVERN_AWS_REGION or "").strip()
        self.GOVERN_AWS_REGION_DECLARED = bool(_govern_region)
        self.GOVERN_AWS_REGION = _govern_region or (self.AWS_REGION or "").strip() or "us-east-1"

        # The Agent Registry sits with the agents it describes, in the governed region.
        # Resolved here for the same reason as the tier-2 default above: one place decides,
        # so the client, the data-source probe and Terraform cannot each infer a different
        # answer. They previously did - three regions for one resource - and a
        # wrong-region registry read returns zero records rather than an error, so the
        # drift was invisible.
        self.AGENT_REGISTRY_REGION = (
            (self.AGENT_REGISTRY_REGION or "").strip() or self.GOVERN_AWS_REGION
        )

        # Templates. TEMPLATES_PATH (set by the Dockerfile and by ECS) wins; then an
        # explicitly configured value, resolved against the backend directory if
        # relative; then the default, which is the image path if it exists and otherwise
        # the repo layout. The repo-layout branch is what makes a host checkout serve the
        # real 23 + 9 instead of an empty catalog — see the field comments above.
        #
        # backend_dir = .../platform/control_plane/backend, so:
        #   backend_dir.parent          -> platform/control_plane  (holds templates/)
        #   backend_dir.parents[2]      -> repo root               (holds applications/)
        backend_dir = Path(__file__).parent.parent.parent
        templates_path_env = os.getenv("TEMPLATES_PATH")
        if templates_path_env:
            self.TEMPLATES_DIR = templates_path_env
        elif self.TEMPLATES_DIR:
            if not os.path.isabs(self.TEMPLATES_DIR):
                self.TEMPLATES_DIR = str((backend_dir / self.TEMPLATES_DIR).resolve())
        else:
            docker_templates = Path("/app/templates")
            self.TEMPLATES_DIR = str(
                docker_templates if docker_templates.is_dir()
                else (backend_dir.parent / "templates").resolve()
            )

        if not self.REFERENCE_IMPLEMENTATIONS_DIR:
            docker_refimpl = Path("/app/reference_implementations")
            self.REFERENCE_IMPLEMENTATIONS_DIR = str(
                docker_refimpl if docker_refimpl.is_dir()
                else (backend_dir.parents[2] / "applications" / "reference_implementations").resolve()
            )
        elif not os.path.isabs(self.REFERENCE_IMPLEMENTATIONS_DIR):
            self.REFERENCE_IMPLEMENTATIONS_DIR = str(
                (backend_dir / self.REFERENCE_IMPLEMENTATIONS_DIR).resolve()
            )

        # Resolve offerings path
        if not self.FOUNDRY_OFFERINGS_PATH:
            offerings_env = os.getenv("FOUNDRY_OFFERINGS_PATH")
            if offerings_env:
                self.FOUNDRY_OFFERINGS_PATH = offerings_env
            else:
                # Try Docker path first, then local dev path
                docker_path = "/app/fsi_foundry/data/registry/offerings.json"
                if os.path.exists(docker_path):
                    self.FOUNDRY_OFFERINGS_PATH = docker_path
                else:
                    backend_dir = Path(__file__).parent.parent.parent
                    local_path = backend_dir.parent.parent.parent / "applications" / "fsi_foundry" / "data" / "registry" / "offerings.json"
                    self.FOUNDRY_OFFERINGS_PATH = str(local_path)

        # Resolve transformation reference seed path (Docker-aware, mirrors offerings)
        if not self.TRANSFORMATION_SEED_PATH:
            seed_env = os.getenv("TRANSFORMATION_SEED_PATH")
            if seed_env:
                self.TRANSFORMATION_SEED_PATH = seed_env
            else:
                # Dockerfile copies backend/src/ to /app/src/, so the seed sits at /app/src/data/...
                docker_path = "/app/src/data/transformation_value_model/seed.json"
                if os.path.exists(docker_path):
                    self.TRANSFORMATION_SEED_PATH = docker_path
                else:
                    backend_dir = Path(__file__).parent.parent.parent
                    local_path = backend_dir / "src" / "data" / "transformation_value_model" / "seed.json"
                    self.TRANSFORMATION_SEED_PATH = str(local_path)

        # Resolve foundry IaC path
        if not self.FOUNDRY_IAC_PATH:
            iac_env = os.getenv("FOUNDRY_IAC_PATH")
            if iac_env:
                self.FOUNDRY_IAC_PATH = iac_env
            else:
                docker_path = "/app/fsi_foundry/foundations/iac"
                if os.path.exists(docker_path):
                    self.FOUNDRY_IAC_PATH = docker_path
                else:
                    backend_dir = Path(__file__).parent.parent.parent
                    local_path = backend_dir.parent.parent.parent / "applications" / "fsi_foundry" / "foundations" / "iac"
                    self.FOUNDRY_IAC_PATH = str(local_path)

        # Resolve foundry source, use cases, and docker paths.
        # A `docker_root` local was computed here and never read. It was also redundant: in
        # the container FOUNDRY_IAC_PATH is /app/fsi_foundry/foundations/iac, so fsi_root is
        # already /app/fsi_foundry, and outside it the expression fell back to str(fsi_root)
        # anyway - both branches produced the value fsi_root already held. Verified in the
        # running container that all five foundry paths resolve and exist without it.
        fsi_root = Path(self.FOUNDRY_IAC_PATH).parent.parent  # foundations/iac -> foundations -> fsi_foundry root

        if not self.FOUNDRY_SRC_PATH:
            self.FOUNDRY_SRC_PATH = os.getenv("FOUNDRY_SRC_PATH", str(fsi_root / "foundations" / "src"))
        if not self.FOUNDRY_USE_CASES_PATH:
            self.FOUNDRY_USE_CASES_PATH = os.getenv("FOUNDRY_USE_CASES_PATH", str(fsi_root / "use_cases"))
        if not self.FOUNDRY_DOCKER_PATH:
            self.FOUNDRY_DOCKER_PATH = os.getenv("FOUNDRY_DOCKER_PATH", str(fsi_root / "foundations" / "docker"))
        if not self.FOUNDRY_UI_PATH:
            self.FOUNDRY_UI_PATH = os.getenv("FOUNDRY_UI_PATH", str(fsi_root / "ui"))

        # Frontier Agents — aaas/frontier_agents/ in the repo. Ships with the backend
        # image at /app/aaas/frontier_agents in Docker.
        if not self.FRONTIER_AGENTS_PATH:
            fa_env = os.getenv("FRONTIER_AGENTS_PATH")
            if fa_env:
                self.FRONTIER_AGENTS_PATH = fa_env
            elif os.path.exists("/app/aaas/frontier_agents"):
                self.FRONTIER_AGENTS_PATH = "/app/aaas/frontier_agents"
            else:
                backend_dir = Path(__file__).parent.parent.parent
                self.FRONTIER_AGENTS_PATH = str(backend_dir.parent / "aaas" / "frontier_agents")

        if not self.FRONTIER_AGENTS_REGISTRY_PATH:
            fa_reg_env = os.getenv("FRONTIER_AGENTS_REGISTRY_PATH")
            if fa_reg_env:
                self.FRONTIER_AGENTS_REGISTRY_PATH = fa_reg_env
            elif os.path.exists("/app/aaas/frontier_agents.json"):
                self.FRONTIER_AGENTS_REGISTRY_PATH = "/app/aaas/frontier_agents.json"
            else:
                self.FRONTIER_AGENTS_REGISTRY_PATH = str(Path(self.FRONTIER_AGENTS_PATH).parent / "frontier_agents.json")


# Global settings instance
settings = Settings()
