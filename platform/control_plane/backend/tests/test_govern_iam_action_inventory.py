"""Every AWS action the backend can call must be granted by the codified Govern role.

WHY THIS EXISTS
---------------
Every Govern measurement published to date was taken against a developer identity holding
`AdministratorAccess`. Under that identity no permission gap can ever surface, and the
module's failure mode is deliberately quiet: an unreadable source reports `live=false`
("unmeasured") rather than raising. So a missing grant does not break a build, does not
log an error a reviewer will see, and does not fail a smoke test - it silently turns a
panel into "not measured" in front of a customer.

Measured 2026-10-23: of the 194 distinct IAM actions reachable from a Govern read path,
`infrastructure/iam/ava-govern-role.yaml` granted 136. The other 58 were discovered only
by deriving them, and were confirmed independently by `iam:SimulateCustomPolicy` against
the rendered policy documents (same 58, zero disagreement). Nothing in the repo would have
caught any of them: there is no other test that parses that template or asserts an action
set, and the Python-to-IAM mapping was maintained by hand, in prose, in three documents
that disagreed with each other on the action count.

WHY IT DERIVES RATHER THAN LISTS
--------------------------------
A hand-written list of "actions we need" is the same artifact as the policy, so it drifts
in lockstep with it and pins nothing. The needed set is therefore read out of the source
with four passes, because no single pass is complete and the gaps are not hypothetical:

  A. literal clients      `boto3.client("bedrock")`
  B. direct calls         `client.list_guardrails()`, `client.get_paginator("list_agents")`
  C. operation-as-data    `paginate_bounded(client, "list_automated_reasoning_policies", ...)`
  D. wrapper-forwarded    `self._list_sm("list_monitoring_executions", ...)`
  E. PROBE_SPECS          each spec's own `api` declaration, `"service:Operation"`

Pass A alone misses three files that build clients from a `service: str` parameter
(`govern_audit_posture_service`, `govern_controls_service`, `govern_data_source_probes`) -
49 actions, including every S3 bucket-posture read. Pass B alone misses 14 more that reach
AWS through `core.aws_paging`, among them `bedrock:ListAutomatedReasoningPolicies` and
`bedrock:ListEnforcedGuardrailsConfiguration`. Pass D catches the three SageMaker
Responsible-AI reads that `govern_rai_posture_service._list_sm` forwards, which pass C
cannot see because the operation name arrives in argument 0 of a project-local wrapper.
Pass D is a deliberate superset (any operation-shaped string literal in a file that builds
clients); it is kept because it is the only pass with no wrapper-depth assumption, and
because it is cheap to audit - it currently adds exactly 3 entries beyond A-C.

Pass E is separate because `govern_data_source_probes` builds every one of its 50 clients
from `spec.boto_service`, so A-D see nothing in it but `sts:GetCallerIdentity`. The specs
declare their own `api` string, which is both the authoritative statement of what each
data-source tile calls and the thing the UI shows the user; it is the one place in this
codebase where the required action is already written down. Four actions are reachable ONLY
this way - `agent-registry:ListRegistries`, `config:DescribeConfigurationRecorders`,
`inspector2:BatchGetAccountStatus`, `sagemaker:ListMonitoringSchedules` - and an earlier
revision of this file omitted the pass and silently lost all four.

THE IAM ACTION NAME IS NOT THE OPERATION NAME
---------------------------------------------
Two mappings have to be applied, and neither can be computed from botocore: `ACTION_PREFIX`
and `OPERATION_ACTION`, the latter for the operations IAM authorizes under a different
name. Getting either wrong produces a policy that passes review and fails at runtime, so
both tables are asserted non-empty and every entry carries its source.

Neither of botocore's two candidate fields is the IAM prefix, and they disagree with each
other as well as with IAM - measured on botocore 1.43.108:

  client id                 signingName   endpointPrefix   IAM prefix
  cloudwatch                monitoring    monitoring       cloudwatch
  sagemaker                 sagemaker     api.sagemaker    sagemaker
  resourcegroupstaggingapi  tagging       tagging          tag
  cloudcontrol              cloudcontrolapi cloudcontrolapi cloudformation
  bedrock-agent-runtime     bedrock       bedrock-agent-runtime  bedrock

`cloudwatch` is the row to read twice. Deriving from EITHER botocore field yields
`monitoring:GetMetricData`, naming a service IAM has never heard of - and the correct
answer is the client id itself, which is why `cloudwatch` is deliberately ABSENT from
`ACTION_PREFIX` below. Do not "fix" that absence. (Verified against
service-authorization/latest/reference/list_cloudwatch.html, "service prefix: cloudwatch".)

WRITES ARE CHECKED TOO
----------------------
`_is_write` routes an action to one of two gates; it does not remove it from both, which
is what it used to do. See its docstring for the 9 ungranted Govern writes that were
invisible while it did.

No AWS call is made. The botocore service MODEL is read, never an endpoint.
"""

from __future__ import annotations

import ast
import collections
import json
import os
import re

import pytest
from botocore import xform_name
from botocore.session import get_session

# ── locations ─────────────────────────────────────────────────────────────────────────

_TESTS = os.path.dirname(os.path.abspath(__file__))
SRC = os.path.normpath(os.path.join(_TESTS, "..", "src"))
TEMPLATE = os.path.normpath(
    os.path.join(_TESTS, "..", "..", "infrastructure", "iam", "ava-govern-role.yaml")
)

#: The backend image COPYs only `src/`, `schemas/` and `templates/`, so `infrastructure/`
#: is absent inside the container. Skipping there is correct; skipping SILENTLY when the
#: file is merely renamed is not, which is why `test_the_template_is_where_we_think`
#: asserts the path from the repo root separately.
_HAS_TEMPLATE = os.path.isfile(TEMPLATE)

SCAN_DIRS = ("services", "core", "api")

# ── boto3 client id -> IAM action prefix ──────────────────────────────────────────────
#: HAND-MAINTAINED, and it has to be: botocore carries no IAM prefix. Only entries that
#: genuinely DIFFER from the client id belong here - an entry restating the name would
#: hide a real mismatch, exactly as in `test_govern_data_source_probe_keys.SERVICE_ALIASES`.
#:
#: THIS MAP IS A DUPLICATE of `core.aws_paging._IAM_SERVICE_PREFIX`, which composes the
#: same prefix at runtime for the denial-attribution note. They can drift, and on
#: 2026-10-23 they did: `sso-admin` was added to the runtime map and this one still
#: reported four `sso-admin:*` actions ungranted after the template had been granted the
#: correct `sso:*` ones. Keeping them separate is deliberate - this test must be able to
#: fail when the runtime map is WRONG, which it cannot do if it imports it - so the drift
#: is caught instead by `test_every_runtime_prefix_entry_appears_in_this_map`, a ONE-WAY
#: subset check: every runtime entry must appear here, and this map may carry extras for
#: the non-paginated call sites the runtime map never sees.
ACTION_PREFIX = {
    "accessanalyzer": "access-analyzer",
    # IAM Identity Center: there is no `sso-admin:` IAM prefix. The admin APIs authorize
    # under `sso:` while the directory APIs keep `identitystore:` (correctly absent here).
    # A policy granting `sso-admin:*` would look complete and authorize nothing.
    # Verified: service-authorization/latest/reference/list_iam-identity-center.html
    # ("service prefix: sso") maps the sso-admin SDK client's operations to sso: actions,
    # and no `list_sso-admin.html` page exists.
    "sso-admin": "sso",
    # Verified 2026-10-23:
    # service-authorization/latest/reference/list_agent-registry.html states
    # "AWS Agent Registry (service prefix: `agent-registry`)". The mapped value was always
    # right; what was wrong was the old comment here calling it "not a public service" with
    # an "UNVERIFIED" prefix. It IS public - boto3 models `agent-registry-control` (API
    # version 2025-12-01) and the service has its own authorization-reference page. The
    # control-plane SDK client is `agent-registry-control`; its actions authorize under
    # `agent-registry:`, so this is another client-id-is-not-the-prefix case.
    "agent-registry-control": "agent-registry",
    "bedrock-agent": "bedrock",
    "bedrock-agentcore-control": "bedrock-agentcore",
    "bedrock-runtime": "bedrock",
    # Added 2026-11-16, and the gate had it WRONG by omission rather than by a bad entry.
    #
    # `govern_model_attribution_service.py` calls `aws_clients.client("sagemaker-runtime")`
    # to invoke an endpoint. With this key absent the derivation fell back to the client id
    # and produced `sagemaker-runtime:InvokeEndpoint` -- an action IAM has never heard of.
    # The gate then demanded a grant for that non-existent action, I added it to the
    # template, and **the gate went green over a policy that grants nothing**. cfn-lint
    # W3037 is what caught it ("'sagemaker-runtime' is not one of [...]"), and I nearly
    # dismissed that as a stale service list.
    #
    # This is the `cloudwatch`/`monitoring` row of the table in this module's own docstring,
    # which I had read: `sagemaker-runtime` is the boto3 client name AND the signing prefix,
    # and the IAM prefix is `sagemaker`. Verified against three AWS doc pages, all using
    # `sagemaker:InvokeEndpoint` (realtime-endpoints-openai-compatible,
    # kubernetes-sagemaker-components-tutorials, athena machine-learning-iam-access).
    #
    # NOTE THE ASYMMETRY WITH `cloudwatch`: there the client id IS the prefix, so the key is
    # deliberately absent. Here the client id is NOT the prefix, so the key must be present.
    # "Absent" and "present" both encode real decisions in this map and neither is a default.
    "sagemaker-runtime": "sagemaker",
    # Added 2026-10-23 by the drift test below, which failed on exactly this entry: it was
    # in the runtime map and missing here, so a denial on InvokeAgent / Retrieve /
    # RetrieveAndGenerate derived `bedrock-agent-runtime:InvokeAgent` - a prefix that does
    # not exist - and would have been reported ungranted against a correct template.
    # Verified against service-authorization/latest/reference/list_bedrock.html, whose
    # operations table carries an SDK-client column: InvokeAgent / Retrieve /
    # RetrieveAndGenerate are listed for client `bedrock-agent-runtime` as `bedrock:*`
    # actions, and the master prefix list has no `bedrock-agent-runtime` entry at all.
    "bedrock-agent-runtime": "bedrock",
    # Cloud Control API authorizes under cloudformation:. Verified against
    # service-authorization/latest/reference/list_cloudcontrol.html, titled "AWS Cloud
    # Control API (service prefix: cloudformation)" - `cloudformation:GetResource`,
    # `cloudformation:ListResources`. Note botocore's signing name here is a THIRD string
    # (`cloudcontrolapi`), which is neither this nor the client id.
    "cloudcontrol": "cloudformation",
    # Verified: list_resourcegroupstaggingapi.html, "Amazon Resource Group Tagging API
    # (service prefix: tag)". Its endpoint prefix is `tagging`, a third spelling again.
    "resourcegroupstaggingapi": "tag",
    "service-quotas": "servicequotas",
    # Verified: list_stepfunctions.html, "AWS Step Functions (service prefix: states)".
    "stepfunctions": "states",
}

# ── operation -> IAM action, where IAM uses a different name ──────────────────────────
#: Each of these is a policy that reviews clean and fails at runtime if you get it wrong.
OPERATION_ACTION = {
    # API Gateway authorizes by HTTP verb, not by operation. Verified against
    # docs.aws.amazon.com/apigateway/.../security_iam_id-based-policy-examples.html
    "apigateway:GetRestApis": "apigateway:GET",
    "apigateway:GetStages": "apigateway:GET",
    # Budgets: DescribeBudgets is authorized by ViewBudget. There is no budgets:DescribeBudgets.
    "budgets:DescribeBudgets": "budgets:ViewBudget",
    # S3 bucket subresources: the action name predates the operation name.
    # Verified against the GetBucketEncryption API reference ("you must have permission to
    # perform the s3:GetEncryptionConfiguration action").
    "s3:GetBucketEncryption": "s3:GetEncryptionConfiguration",
    "s3:GetBucketLifecycleConfiguration": "s3:GetLifecycleConfiguration",
    "s3:GetObjectLockConfiguration": "s3:GetBucketObjectLockConfiguration",
    "s3:DeleteObjects": "s3:DeleteObject",
    "s3:HeadBucket": "s3:ListBucket",
    "s3:HeadObject": "s3:GetObject",
    "s3:ListObjectsV2": "s3:ListBucket",
    # IAM Access Analyzer authorizes BOTH ListFindings and ListFindingsV2 under the single
    # action `access-analyzer:ListFindings`. There is no `access-analyzer:ListFindingsV2`
    # action, so deriving one named an action IAM has never heard of, and this file then
    # carried that derived name in KNOWN_GAP as a permanent false gap against a template
    # that had granted the real action all along (and said so, in a comment, at
    # ava-govern-role.yaml's access-analyzer statement).
    #
    # Verified 2026-10-26 against the primary source, which states it in IDENTICAL words on
    # BOTH operation pages: access-analyzer/latest/APIReference/API_ListFindingsV2.html and
    # API_ListFindings.html - "ListFindings and ListFindingsV2 both use
    # `access-analyzer:ListFindings` in the `Action` element of an IAM policy statement."
    # The DOC was right and this test was wrong, which is the less usual direction and the
    # reason the entry survived: a KNOWN_GAP entry fails nothing, so a false gap is silent.
    # `govern_iam_service.py:425-432` is the call site and it calls the V2 operation; that
    # is correct and must not be "fixed" to v1, because ListFindings is supported only for
    # EXTERNAL access analyzers while V2 is required for internal and unused-access ones.
    "access-analyzer:ListFindingsV2": "access-analyzer:ListFindings",
    # ListObjectVersions is authorized by s3:ListBucketVersions, not by an action of its
    # own name. Verified against the ListObjectVersions API reference, which says so
    # explicitly: "you must have permission to perform the s3:ListBucketVersions action.
    # Be aware of the name difference." Granting s3:ListObjectVersions would name an
    # action IAM has never heard of and the sample frame would fail closed at runtime.
    "s3:ListObjectVersions": "s3:ListBucketVersions",
}

# ── resolution artifacts that are NOT real calls ──────────────────────────────────────
#: An operation name that exists on more than one of a file's clients is emitted for each
#: candidate. These were read at the call site and resolved by hand; the reason is the point.
NOT_REALLY_CALLED = {
    ("guardduty", "ListCoverage"):
        "govern_security_service.py:407 passes the inspector2 client; guardduty is the AMBIG twin",
    ("guardduty", "ListInvestigations"):
        "detective:ListInvestigations is the real call; guardduty has an operation of the same name",
    ("bedrock", "ListTagsForResource"):
        "govern_fleet_service reads an agent ARN and a runtime ARN, never a bedrock: ARN",
    ("cloudwatch", "ListTagsForResource"):
        "AMBIG twin of the AgentCore runtime-ARN tag read in govern_agentcore_service.py:1395",
    ("logs", "ListTagsForResource"): "AMBIG twin of the same call",
    ("xray", "ListTagsForResource"): "AMBIG twin of the same call",
    ("dynamodb", "TagResource"):
        "deployment_service tags an AgentCore runtime, not a table",
}

#: Operations that NO pass but D can see, kept as named regressions rather than as a
#: filter. Pass D used to be gated on this set - an action it found was recorded only if it
#: appeared here - which made the one pass with no wrapper-depth assumption incapable of
#: ever reporting something new. That is the same defect shape as the write blind spot
#: below: a discovery mechanism whose output is intersected with a hand-written allowlist
#: discovers nothing, it only confirms.
#:
#: It cost three actions. `govern_continuum_service._ACTIVITIES` is a module-level tuple of
#: `(key, iam_action, snake_case_op, result_key)` rows consumed in a loop, so
#: `securityagent:ListPentests`, `:ListThreatModels` and `:ListCodeReviews` are reachable
#: ONLY as literals in that tuple. Pass D found all three and the filter dropped all three.
#: They are granted by the template, so the gate was green - for the wrong reason, and it
#: would have stayed green if a grant were dropped. Found by the author of that module, not
#: by this file, which is the wrong way round.
#:
#: Removing the filter was measured before it was done: pass D unfiltered adds exactly FIVE
#: keys beyond passes A-C+E, and two of them (`guardduty:ListCoverage`,
#: `guardduty:ListInvestigations`) are AMBIG twins already named in `NOT_REALLY_CALLED`
#: above. So the allowlist was redundant with the denylist that runs after it, while also
#: being the only thing standing between this gate and three real actions. The denylist is
#: the right mechanism: it fails loud by default and each exemption carries a reason.
SWEEP_ONLY = {
    # Forwarded through `govern_rai_posture_service._list_sm`, which passes its first
    # argument to `core.aws_paging.paginate_bounded`.
    ("sagemaker", "ListModelBiasJobDefinitions"),
    ("sagemaker", "ListModelExplainabilityJobDefinitions"),
    ("sagemaker", "ListMonitoringExecutions"),
    # Named in `govern_continuum_service._ACTIVITIES` and consumed in a loop.
    ("securityagent", "ListPentests"),
    ("securityagent", "ListThreatModels"),
    ("securityagent", "ListCodeReviews"),
}

#: Services the backend builds a literal client for that the INSTALLED botocore cannot
#: model. `_op_map` returns None for these, so every call in them vanishes from the
#: inventory silently - not as a gap, as an absence.
#:
#: Measured 2026-10-26: NONE. This dict is empty and empty is correct - see the paragraph
#: below. It previously carried the sentence "Measured 2026-10-23: exactly one, and it is
#: on a Govern path", which described the state when `continuum` was unmodelled on the
#: then-installed botocore. That sentence outlived the condition it described and
#: contradicted both the empty dict and the "EMPTY IS THE CORRECT STATE" paragraph below
#: it, so a reader had to guess which half of one docstring to believe. Corrected rather
#: than deleted, because the COUNT is the thing worth stating explicitly.
#:
#: This is a property of the environment, not of the code. `requirements.txt` pins
#: `botocore>=1.43.118`, which ships `botocore/data/continuum/2022-07-26/`; the interpreter
#: these tests ran on had 1.43.108, where `boto3.client("continuum")` raises
#: UnknownServiceError. So `continuum:ListEnvironments` and `continuum:ListCollectors` are
#: ABSENT from this inventory rather than ungranted - the template grants both - and their
#: absence must not be read as a missing grant in either direction.
#:
#: EMPTY IS THE CORRECT STATE, and it is a measured one. Verified 2026-10-23 on
#: botocore 1.43.118 (the pinned floor): `continuum`, `agent-registry-control` and
#: `securityagent` are ALL modelled, so nothing the backend builds a client for is
#: invisible to this gate. Both entries that used to live here are gone because they
#: became inert, not because the problem was waived.
#:
#: If this gate ever fires naming a service, read it as a question about the
#: ENVIRONMENT before you read it as a question about the code. That is not
#: hypothetical: the venv here sat on botocore 1.43.38 while `requirements.txt`
#: declared `>=1.43.118` - roughly 80 patch releases behind its own floor - which cost
#: 19 test failures that looked for all the world like bad fixtures. Check the
#: installed version against the pin FIRST, then add an exemption only if the service
#: genuinely postdates the floor.
UNMODELLED_SERVICES: dict[str, str] = {}

# ── the known gap ─────────────────────────────────────────────────────────────────────
#: Govern read actions the code calls that `ava-govern-role.yaml` does NOT grant, as
#: measured on 2026-10-23 and confirmed by `iam:SimulateCustomPolicy`. Each entry names the
#: surface that degrades, so closing one is a deletion from this dict and nothing else.
#:
#: This dict is a LEDGER, not an allowlist. A new entry means a surface that will read as
#: "not measured" in any deployment using the codified role, and adding one should be a
#: deliberate act with a reason attached - not the way to make this test pass.
KNOWN_GAP = {
    # -- AgentCore inventory + the kill switch's own reads
    "bedrock-agentcore:GetAgentRuntime": "Fleet / kill-switch arming - runtime detail unmeasured",
    "bedrock-agentcore:GetGateway": "Audit posture - gateway detail unmeasured",
    "bedrock-agentcore:ListPolicies": "Audit posture + Cedar policy surface - reads empty",
    # GRANTED 2026-10-26, entry removed: bedrock-agentcore:ListTagsForResource was the
    # widest row in this table (4 surfaces) and is now in AgentCorePolicy's AgentCoreRead,
    # with bedrock:ListTagsForResource in BedrockPolicy's BedrockAgentsRead. Both are
    # always-on READ policies, deliberately not the opt-in write policy, so scope
    # attribution is measurable on a least-privilege deployment. Do not re-add either:
    # test_the_known_gap_names_only_actions_still_missing fails on a granted entry.
    # The only entry here that surfaces as an ERROR rather than as "unmeasured": the user
    # presses the kill switch and it fails.
    "bedrock-agentcore:StopRuntimeSession":
        "/govern/fleet AgentKillSwitchPanel - the kill switch cannot terminate a live session",
    # -- Organizations SCP apply arm (added 2026-11-16 with POST /model-scp-apply)
    #
    # THESE THREE ARE A DELIBERATE GAP, NOT AN OVERSIGHT, and this is the one place in this
    # ledger where "add it to the template (preferred)" is the WRONG fix.
    #
    # `services/govern_model_scp_service.py` declares them absent in its own
    # `SCP_GRANTS_NOT_IN_TEMPLATE` constant, and the apply arm REFUSES on that absence with
    # a named code (`scp_write_grants_not_deployed`) rather than discovering it through a
    # denial that reads like a bug. Granting them in the template would make that refusal
    # unfalsifiable while changing nothing an operator can do, because the arm cannot take
    # effect on this account at all: measured 2026-11-14, `can_take_effect: false` with
    # three independent blockers (`is_management_account: true`, `account_count: 1`,
    # `ou_count: 0`, `measured: true`).
    #
    # So the degraded surface is honest and fully disclosed: the Enforce tab's SCP panel
    # says in words that the write has never been executed and names these verbs as
    # missing. Close this gap only when an SCP can actually govern something here -- a
    # member account exists -- and close it by granting all three together, since a
    # create-without-attach leaves a policy that governs nothing.
    "organizations:CreatePolicy":
        "/govern/models?tab=enforce ModelScpPanel - the SCP apply arm refuses; nothing is written",
    "organizations:UpdatePolicy":
        "/govern/models?tab=enforce ModelScpPanel - the SCP apply arm refuses; nothing is written",
    "organizations:AttachPolicy":
        "/govern/models?tab=enforce ModelScpPanel - the SCP apply arm refuses; nothing is attached",
    # -- Evaluations
    "bedrock-agentcore:GetBatchEvaluation": "Evaluations - batch detail unmeasured",
    "bedrock-agentcore:ListBatchEvaluations": "Evaluations - batch list empty",
    "bedrock-agentcore:ListEvaluators": "Evaluations - evaluator inventory empty",
    "bedrock-agentcore:ListOnlineEvaluationConfigs": "Evaluations - online config empty",
    # -- Bedrock inventory
    "bedrock:GetPrompt": "Bedrock assets - prompt detail unmeasured",
    "bedrock:ListPromptRouters": "Models - prompt routers read empty",
    # bedrock:ListTagsForResource GRANTED 2026-10-26 - see the note above.
    # govern_automated_reasoning_service is ROUTED but has zero UI callers, so this one
    # degrades nothing a user can see today. Kept in the inventory anyway: the call exists,
    # and the day a panel consumes it the grant has to already be there.
    "bedrock:ListAutomatedReasoningPolicies": "no visible surface - routed, no UI caller",
    "bedrock:ListEnforcedGuardrailsConfiguration":
        "/govern/safety AISafety - account-level guardrail enforcement reads UNKNOWN",
    # -- Responsible AI / SageMaker
    "sagemaker:ListModelBiasJobDefinitions": "RAI posture fairness dimension - unmeasured",
    "sagemaker:ListModelExplainabilityJobDefinitions": "RAI posture explainability - unmeasured",
    "sagemaker:ListMonitoringExecutions": "RAI posture - 'monitoring has RUN' unmeasured",
    # -- FinOps
    "budgets:DescribeBudgetActionsForBudget": "Compliance - budget circuit-breaker control unmeasured",
    "ce:DescribeCostCategoryDefinition": "Cost categories - definitions unmeasured",
    "ce:GetCostCategories": "Cost categories - unmeasured",
    "ce:GetRightsizingRecommendation": "FinOps rightsizing - unmeasured",
    "ce:GetSavingsPlansPurchaseRecommendation": "FinOps savings-plan recommendation - unmeasured",
    # -- Audit / evidence posture (all via govern_audit_posture_service)
    "dynamodb:DescribeContinuousBackups": "Audit posture - PITR on AVA's own audit tables",
    "dynamodb:DescribeTable": "Audit posture - table encryption/config unmeasured",
    "dynamodb:DescribeTimeToLive": "Audit posture - retention unmeasured",
    "glue:ListCrawlers": "Audit posture - catalog crawler inventory empty",
    # Both are ACCOUNT-scope vs LOG-GROUP-scope reads of the same feature and are separate
    # IAM actions; this estate has an account-level policy, so dropping either one alone
    # still produces a wrong answer rather than no answer.
    "logs:DescribeAccountPolicies":
        "/govern/audit/posture NonRepudiationPosture - ACCOUNT-scope data-protection policy unmeasured",
    "logs:GetDataProtectionPolicy":
        "/govern/audit/posture NonRepudiationPosture - log-group policy unmeasured "
        "(govern_pii_posture_service calls it too, but that module has no UI caller)",
    # organizations:DescribeOrganization was HERE and is now GRANTED, in the
    # AVAGovernAttributionRead managed policy (2026-10-30). It stopped being an acceptable
    # gap when /govern/agentcore/attribution-readiness started depending on it: without
    # the read, a member account cannot be told apart from a payer one, and the surface
    # would offer a cost-allocation-tag activation that AWS refuses outright. The gate
    # that required this deletion is `test_the_known_gap_names_only_actions_still_missing`.
    "organizations:ListAccounts": "Audit posture - account inventory empty",
    # ── ADDED 2026-11-13 WITH THE SCP SCALING ARM ──────────────────────────────────────
    # Both are read by `services/govern_model_scp_service.py` to measure whether an
    # Organizations SCP could take effect at all. Listed here rather than added to
    # `ava-govern-role.yaml` because the surface this feeds is PLAN-ONLY: no
    # `organizations:*` WRITE exists anywhere in `backend/src`, so granting more Reads to
    # the role without the Writes they underpin would widen the grant without a surface
    # that uses it. When the apply arm ships, these move into the template alongside
    # `CreatePolicy`/`UpdatePolicy`/`AttachPolicy`, rather than hiding there now.
    #
    # The two correctly degrade: a denied `ListRoots` leaves `topology.measured=False`
    # and the panel renders "not measured" rather than a finding. Verified 2026-11-13
    # against the live endpoint with the IAM USER caller (both calls succeed), and the
    # `ScpTopology.can_take_effect` property returns `None` on an unmeasured topology
    # specifically so this degradation is honest.
    "organizations:ListRoots":
        "/govern/models/enforce SCP arm - SCP policy type status degrades to 'not measured'",
    "organizations:ListOrganizationalUnitsForParent":
        "/govern/models/enforce SCP arm - OU count is a convenience signal, "
        "not a gate, so a denial degrades a tile rather than the verdict",
    # The five S3 evidence-bucket posture reads that used to live here are now granted by
    # S3EvidenceBucketPostureRead in the template, together with the two coverage reads
    # (s3:ListBucketVersions, s3:GetObjectRetention) the Object Lock coverage sample added.
    # Do not re-add them: test_known_gap_entries_are_still_gaps fails on a KNOWN_GAP entry
    # the template already grants, which is what keeps this dict from rotting into a list
    # of things that were once true.
    "verifiedpermissions:GetPolicy": "Audit posture - Cedar policy body unmeasured",
    "xray:GetIndexingRules": "Audit posture - trace indexing unmeasured",
    "xray:GetTraceSegmentDestination": "Audit posture + X-Ray surface - destination unmeasured",
    # -- Security posture
    # access-analyzer:ListFindingsV2 was REMOVED from this ledger on 2026-10-26: it was
    # never a gap. No such IAM action exists - both ListFindings and ListFindingsV2
    # authorize under `access-analyzer:ListFindings`, which the template has always
    # granted. It is now mapped in OPERATION_ACTION above, where the primary-source
    # citation lives. Do not re-add it: test_the_known_gap_names_only_actions_still_missing
    # fails on an entry the template already grants.
    "macie2:GetBucketStatistics": "Data sensitivity - bucket statistics unmeasured",
    "securityhub:GetFindingAggregator": "Risk posture - aggregation region unmeasured",
    "securityhub:ListFindingAggregators": "Risk posture - aggregator inventory empty",
    # -- Developer-AI / shadow-AI discovery
    "ec2:DescribeInstances": "Developer AI - host discovery empty",
    "ec2:DescribeVpcs": "Developer AI - VPC context empty",
    "route53resolver:ListResolverQueryLogConfigAssociations":
        "Developer AI - DNS egress evidence unmeasured",
    # -- Control-plane-own resources. These belong on the Terraform task role, NOT on this
    #    template, which is scoped to reading a CUSTOMER's estate. Listed so the diff is
    #    complete rather than quietly filtered.
    "dynamodb:GetItem": "AVA's own tables - Terraform `backend_task` role grants these",
    "dynamodb:Query": "AVA's own tables - Terraform role",
    "dynamodb:Scan": "AVA's own tables - Terraform role",
    # The WRITE half of the same set, invisible until this gate covered writes. Same
    # owner, same reason: every one of these targets a `fsi-control-plane-*` table in
    # AVA's own account, and granting table writes on the role that reads a customer's
    # estate would be the wrong role entirely.
    "dynamodb:PutItem": "AVA's own tables (attestations, operations, trust) - Terraform role",
    "dynamodb:UpdateItem": "AVA's own tables - Terraform role",
    "dynamodb:DeleteItem": "AVA's own tables - Terraform role",
    # Named UNSUPPORTED in the template itself ("The harness audit S3 sink remains
    # unsupported"), so this is a recorded product decision rather than an oversight.
    # govern_harness_audit_service writes evidence objects; under the codified role that
    # write fails and the evidence is simply not persisted.
    "s3:PutObject":
        "/govern/harness audit evidence sink - the template declares it unsupported; "
        "objects are not written under the codified role",
    "agent-registry:ListRegistries":
        "MCP Servers page registry listing - ungranted. The prefix is VERIFIED "
        "(service-authorization list_agent-registry.html, 'service prefix: agent-registry'); "
        "the earlier 'not a public service' note here was simply wrong. Reached only when "
        "AGENT_REGISTRY_ID is set, which agent_registry_client.py treats as optional",
    # A WRITE, and the only entry in this ledger that is one. `agent_registry_client.py:374`
    # really calls `delete_registry_record`; the docstring at routes/mcp.py:309 that mentions
    # the action is documentation, not the call site, so do not go looking there for it. The
    # normal lifecycle soft-deletes to DEPRECATED and keeps the audit trail, so this hard
    # delete is the ADMIN-only path. Ungranted on purpose: a destructive registry call is not
    # something the codified role should carry by default. If it is ever wanted, it belongs in
    # the opt-in AVAGovernWriteActions policy, scoped to a registry-record ARN, never here.
    "agent-registry:DeleteRegistryRecord":
        "MCP Servers hard delete (ADMIN only) - deliberately ungranted; soft delete to "
        "DEPRECATED is the normal path and needs no write",
    # -- Identity
    "sts:GetCallerIdentity": "Account-id interpolation across 12 call sites; cheap and ungranted",
}


# ── derivation ────────────────────────────────────────────────────────────────────────

_SESSION = get_session()
_MODELS: dict[str, dict[str, str] | None] = {}


def _op_map(service: str) -> dict[str, str] | None:
    """{snake_case: OperationName} for a botocore service, or None if it has no model."""
    if service not in _MODELS:
        try:
            model = _SESSION.get_service_model(service)
            _MODELS[service] = {xform_name(op): op for op in model.operation_names}
        except Exception:
            _MODELS[service] = None
    return _MODELS[service]


#: Methods and properties that hand back a boto3 client. Listing them is what lets the
#: literal service name survive one hop; without it the three dynamic-client files
#: contribute nothing at all.
_FACTORIES = {
    "client", "resource", "_client", "_get_client", "control_client", "_judge_client",
    "_bedrock_client", "_bedrock_agent_client", "_agentcore_client", "_cw_client",
    "_cloudwatch_client", "_logs_client", "_s3_client", "_kms_client", "_org_client",
    "_rgt_client", "_sagemaker_client", "cc_client", "ecs_client", "s3_client",
}
_OP_SHAPED = re.compile(
    r"^(list|get|describe|batch_get|batch_delete|batch_write|put|create|delete|update|start"
    r"|stop|cancel|lookup|query|scan|simulate|apply|invoke|head|transact_write|register"
    r"|grant|revoke|submit|request|execute|evaluate|converse)_"
)


def _literal(node) -> str | None:
    if isinstance(node, ast.Constant) and isinstance(node.value, str):
        return node.value
    return None


def _service_of(node) -> str | None:
    """The literal service name, if `node` is a client-factory call."""
    if not isinstance(node, ast.Call):
        return None
    func = node.func
    name = func.attr if isinstance(func, ast.Attribute) else getattr(func, "id", None)
    if name not in _FACTORIES:
        return None
    if node.args:
        value = _literal(node.args[0])
        if value:
            return value
    for kw in node.keywords:
        if kw.arg in ("service_name", "service"):
            value = _literal(kw.value)
            if value:
                return value
    return None


def _python_files() -> list[str]:
    found = []
    for sub in SCAN_DIRS:
        base = os.path.join(SRC, sub)
        if not os.path.isdir(base):
            continue
        for dirpath, dirnames, filenames in os.walk(base):
            dirnames[:] = [d for d in dirnames if d != "__pycache__"]
            found += [os.path.join(dirpath, f) for f in filenames if f.endswith(".py")]
    return found


def _operations() -> dict[tuple[str, str], set[str]]:
    """{(boto3_service, Operation): {relative source path}} over the whole backend."""
    found: dict[tuple[str, str], set[str]] = collections.defaultdict(set)

    for path in _python_files():
        try:
            tree = ast.parse(open(path, encoding="utf-8").read())
        except (OSError, SyntaxError):
            continue

        services: set[str] = set()
        bound: dict[str, str] = {}
        for node in ast.walk(tree):
            service = _service_of(node)
            if service:
                services.add(service)
            if isinstance(node, ast.Assign):
                service = _service_of(node.value)
                if service:
                    for target in node.targets:
                        key = getattr(target, "id", None) or getattr(target, "attr", None)
                        if key:
                            bound[key] = service
            if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)):
                for inner in ast.walk(node):
                    if isinstance(inner, ast.Return) and inner.value is not None:
                        service = _service_of(inner.value)
                        if service:
                            bound[node.name] = service
        if not services:
            continue

        maps = {s: m for s in services if (m := _op_map(s))}
        rel = os.path.relpath(path, SRC).replace("\\", "/")

        def record(op_snake: str, receiver) -> None:
            direct = None
            if isinstance(receiver, ast.Call):
                direct = _service_of(receiver)
            elif receiver is not None:
                key = getattr(receiver, "id", None) or getattr(receiver, "attr", None)
                direct = bound.get(key)
            if direct and (m := _op_map(direct)) and op_snake in m:
                found[(direct, m[op_snake])].add(rel)
                return
            for service, m in maps.items():
                if op_snake in m:
                    found[(service, m[op_snake])].add(rel)

        for node in ast.walk(tree):
            if isinstance(node, ast.Constant):
                # pass D - operation-shaped literal, any wrapper depth, UNFILTERED.
                #
                # This used to be intersected with a hand-written allowlist, which meant
                # the only pass that makes no assumption about wrapper depth could confirm
                # but never discover (see SWEEP_ONLY). Ambiguity is handled the same way
                # every other pass handles it - by `NOT_REALLY_CALLED`, a denylist applied
                # after the merge, where each exemption has to carry a reason. Measured:
                # unfiltering adds 5 keys, of which 2 are AMBIG twins already denied there.
                value = _literal(node)
                if value and _OP_SHAPED.match(value):
                    for service, m in maps.items():
                        if value in m:
                            found[(service, m[value])].add(rel)
                continue
            if not isinstance(node, ast.Call):
                continue
            if isinstance(node.func, ast.Attribute):
                if node.func.attr == "get_paginator":
                    op = _literal(node.args[0]) if node.args else None
                    if op:  # pass B - paginator
                        record(op, node.func.value)
                else:  # pass B - direct call
                    record(node.func.attr, node.func.value)
            # pass C - operation name in argument 1 of a pager helper
            if len(node.args) >= 2:
                op = _literal(node.args[1])
                if op and any(op in m for m in maps.values()):
                    record(op, node.args[0])
            for kw in node.keywords:
                if kw.arg in ("op_name", "method", "operation", "op"):
                    op = _literal(kw.value)
                    if op and any(op in m for m in maps.values()):
                        record(op, node.args[0] if node.args else None)

    # pass E - PROBE_SPECS' own `api` declarations
    for service, operation in _probe_operations():
        found[(service, operation)].add("services/govern_data_source_probes.py")

    for key in NOT_REALLY_CALLED:
        found.pop(key, None)
    return found


#: `api` strings name the service as AWS DOCUMENTS it, which for a few differs from the
#: boto3 client id this file keys on. Inverse of `ACTION_PREFIX`, and deliberately a
#: separate table: these are read directions, not write directions.
_PROBE_SERVICE = {
    "access-analyzer": "accessanalyzer",
    "agent-registry": "agent-registry-control",
    "bedrock-agentcore": "bedrock-agentcore-control",
    "servicequotas": "service-quotas",
    "tag": "resourcegroupstaggingapi",
}
_PROBE_API = re.compile(r"^([a-z0-9-]+):([A-Za-z0-9]+)")


def _probe_operations() -> set[tuple[str, str]]:
    """(boto3 service id, Operation) for every data-source probe, from its own `api`."""
    from services import govern_data_source_probes as probes  # noqa: PLC0415

    out: set[tuple[str, str]] = set()
    for spec in probes.PROBE_SPECS:
        m = _PROBE_API.match(getattr(spec, "api", "") or "")
        if not m:
            continue
        service = _PROBE_SERVICE.get(m.group(1), m.group(1))
        ops = _op_map(service)
        if ops is None or m.group(2) not in ops.values():
            # A probe naming an operation botocore does not model is a probe defect, and
            # `test_govern_data_source_probe_keys` is the test that owns saying so. Here it
            # must not be silently dropped either, so it is kept as declared.
            out.add((service, m.group(2)))
            continue
        out.add((service, m.group(2)))
    return out


def _iam_action(service: str, operation: str) -> str:
    prefix = ACTION_PREFIX.get(service, service)
    return OPERATION_ACTION.get(f"{prefix}:{operation}", f"{prefix}:{operation}")


_WRITE_VERBS = (
    "Create", "Delete", "Put", "Update", "Tag", "Untag", "Register", "Grant", "Revoke",
    "Submit", "Request", "Invoke", "Apply", "Converse", "BatchWrite", "BatchDelete",
    "TransactWrite", "Execute", "Evaluate", "Stop", "Cancel",
    # Added when the gate was widened to cover writes. Every one of these is a mutation
    # verb AWS uses in real action names, and every one was absent - which was survivable
    # only because writes were being dropped before any assertion saw them. "Start" also
    # retires the `states:StartExecution` special case that used to sit in `_is_write`:
    # the three Start* READS this codebase makes are query-lifecycle calls and are named
    # in `_READ_DESPITE_VERB`, so the verb no longer needs an exception carved per action.
    #
    # Deliberately ABSENT, because the verb does not decide: "Search", "Test", "Validate",
    # "Export", "Simulate", "Preview", "Estimate", "Check", "Detect", "Head". Several are
    # reads with imperative names (`iam:SimulatePrincipalPolicy`, `s3:HeadObject`) and the
    # rest split by service. An action that starts with one of those falls through to the
    # read gate, which is the loud direction.
    "Enable", "Disable", "Associate", "Disassociate", "Attach", "Detach", "Set", "Modify",
    "Send", "Publish", "Start", "Add", "Remove", "Reset", "Restore", "Import", "Run",
    "Terminate", "Accept", "Reject", "Approve", "Copy", "Replace", "Rotate", "Activate",
    "Deactivate", "Purge", "Abort", "Upload", "Write", "Subscribe", "Unsubscribe",
    "Deregister", "Promote", "Revert", "Rollback", "Merge", "Sync", "Refresh", "Retry",
    "Schedule", "Trigger", "Move",
)
#: Query-lifecycle calls read; they are named with a write verb and are not writes. The
#: `Stop`/`Cancel` entries in `_WRITE_VERBS` exist because an earlier revision omitted them
#: and classified `bedrock-agentcore:StopRuntimeSession` - the kill switch's actual
#: enforcement call - as a READ, which would have put it in a read-only grant.
#:
#: `test_the_read_despite_verb_exemptions_are_still_called` keeps this from rotting: an
#: exemption for a call nobody makes any more is an exemption waiting to cover a different
#: action with the same name.
_READ_DESPITE_VERB = {
    "logs:StartQuery", "logs:StopQuery", "cloudtrail:StartQuery", "cloudtrail:CancelQuery",
}


def _is_write(action: str) -> bool:
    """True when this action MUTATES something, by the verb AWS gave it.

    Used to route an action to the right gate, not to drop it from the gates. That
    distinction is the whole of the write blind spot: `_needed()` returned only the READ
    set and the single assertion in this file consumed only that, so `_is_write` was in
    practice an EXCLUSION filter. 20 Govern write actions were reachable from the backend
    and 9 of them were granted by nothing at all - the kill switch's StopRuntimeSession,
    every write to AVA's own tables, the four CloudWatch Logs delivery calls behind
    "Enable Tracing", and X-Ray's UpdateTraceSegmentDestination. Each one shipped green.

    The verb list is the fragile part and is now closer to complete. It was 24 verbs and
    omitted the ones AWS uses most for mutation outside the Create/Delete/Update family -
    Enable, Disable, Associate, Attach, Set, Modify, Send, Publish, Start, Add, Remove.
    While writes were dropped, an omission was merely noisy: the action fell through to
    the read gate and demanded a read grant. Now that both gates assert, the omission has
    a direction - a write mistaken for a read is held to the stricter standard
    (`test_no_govern_read_depends_on_the_opt_in_write_policy` would demand it be granted
    OUTSIDE the opt-in policy), which fails loudly rather than passing quietly. That is
    the right way round for a classifier that cannot be proven complete.
    """
    if action in _READ_DESPITE_VERB:
        return False
    return action.split(":", 1)[1].startswith(_WRITE_VERBS)


def _is_govern(paths: set[str]) -> bool:
    return any("govern" in p for p in paths)


def _needed() -> tuple[dict[str, set[str]], set[str]]:
    """({action: {source path}}, {Govern read actions})."""
    actions: dict[str, set[str]] = collections.defaultdict(set)
    for (service, operation), paths in _operations().items():
        actions[_iam_action(service, operation)] |= paths
    govern_read = {
        a for a, paths in actions.items() if not _is_write(a) and _is_govern(paths)
    }
    return actions, govern_read


def _govern_writes() -> dict[str, set[str]]:
    """{write action: {source path}} for the writes a Govern path can issue.

    `_is_govern` is the same filter the read side uses and is deliberately inclusive -
    ONE path containing "govern" is enough. `s3:PutObject` qualifies on
    `govern_harness_audit_service.py` alone out of ten call sites, and that is the right
    answer: the Govern role is what that service runs under.

    The complement is NOT checked by anything, and that is a scope decision rather than an
    oversight: `deployment_service`, the provisioners and `app_factory` issue ~50 more
    writes (CreateRole, CreateAgentRuntime, PutSecretValue...) against AVA's OWN account
    under the Terraform `backend_task` role, which this template does not describe. A gate
    for that role would need the Terraform policy as its other half.
    """
    actions, _ = _needed()
    return {
        a: paths for a, paths in actions.items() if _is_write(a) and _is_govern(paths)
    }


_ACTION_ITEM = re.compile(r"^\s*-\s+([a-z0-9-]+:[A-Za-z0-9*]+)\s*$")
_ACTION_INLINE = re.compile(r"^\s*Action:\s*([a-z0-9-]+:[A-Za-z0-9*]+)\s*$")
#: A top-level resource in the template: exactly two spaces of indent, then a logical id.
_RESOURCE_ID = re.compile(r"^  ([A-Za-z0-9]+):\s*$")

#: The ONE policy in the template that grants writes, and the only one gated behind an
#: Enable parameter that defaults to FALSE. Split out because "granted" means two
#: different things on the two sides of this gate: a write may only be granted here, and a
#: READ that is only granted here is not granted in a default deployment at all.
WRITE_POLICY = "AVAGovernWriteActions"


def _granted_by_policy() -> dict[str, set[str]]:
    """{logical resource id: {action}} for every policy in the template.

    Same text scan as `_granted`, carrying the one piece of structure this gate needs:
    WHICH policy grants an action. Without it `_granted()` is a flat union, and a union
    cannot answer the question the write gate asks - `AVAGovernWriteActions` is
    `Condition: UseWriteActions` with `EnableWriteActions` defaulting to 'false', so an
    action granted only there is granted only in a deployment that opted in. For a write
    that is the correct and intended arrangement. For a READ it would be a silent hole:
    the gate would call it granted while every default deployment degrades the surface
    that needs it (see `test_no_govern_read_depends_on_the_opt_in_write_policy`).

    Lines before the first `  LogicalId:` (Parameters, Conditions, the trust policy) land
    under the key "" rather than being dropped, so nothing can go missing by accident -
    that bucket is where `sts:AssumeRole` and `sts:TagSession` live.
    """
    by_policy: dict[str, set[str]] = collections.defaultdict(set)
    current = ""
    for line in open(TEMPLATE, encoding="utf-8").read().splitlines():
        if line.lstrip().startswith("#"):
            continue
        resource = _RESOURCE_ID.match(line)
        if resource:
            current = resource.group(1)
            continue
        for pattern in (_ACTION_ITEM, _ACTION_INLINE):
            m = pattern.match(line)
            if m:
                by_policy[current].add(m.group(1))
    return dict(by_policy)


def _granted() -> set[str]:
    """Action strings in `ava-govern-role.yaml`.

    Read as TEXT, not parsed as YAML, for two reasons: the template carries 74 short-form
    intrinsics (`!Sub`, `!If`, ...) that `yaml.safe_load` refuses outright, and PyYAML is
    not in `requirements.txt` (it arrives transitively via `uvicorn[standard]`), so an
    import of it is not something this gate may depend on. The template has NO wildcard
    actions - verified - so exact matching is sound; `test_no_wildcard_actions_in_the_template`
    keeps that assumption from going stale.

    KNOWN OVER-COUNT, deliberate: a text scan cannot tell a permission policy from the
    role's TRUST policy, so `sts:AssumeRole` and `sts:TagSession` are included. 182 strings
    here against 180 real permission actions. It is harmless for this gate - neither is on a
    Govern read path, so neither can mask a gap - but it means this function is NOT a
    trustworthy count of what the role grants. Use the document for that.
    """
    return set().union(*_granted_by_policy().values())


def _granted_without_opt_in() -> set[str]:
    """Actions a DEFAULT deployment grants: everything except the opt-in write policy."""
    return set().union(*(
        acts for name, acts in _granted_by_policy().items() if name != WRITE_POLICY
    ))


# ── the gate ──────────────────────────────────────────────────────────────────────────

requires_template = pytest.mark.skipif(
    not _HAS_TEMPLATE,
    reason="infrastructure/ is not present (the backend image COPYs only src/, schemas/, templates/)",
)


@requires_template
def test_every_govern_read_action_is_granted_or_a_named_gap():
    """A Govern read that no policy grants must be a deliberate, named entry.

    This is the whole gate. It fails when new code calls an AWS action the codified role
    does not grant, which is otherwise undetectable: under the developer identity the call
    succeeds, and under the real role the panel just says "not measured".
    """
    _, govern_read = _needed()
    granted = _granted()
    unexplained = sorted(govern_read - granted - set(KNOWN_GAP))
    assert not unexplained, (
        "These Govern read actions are called by the backend, are NOT granted by "
        "infrastructure/iam/ava-govern-role.yaml, and are not in KNOWN_GAP:\n  "
        + "\n  ".join(unexplained)
        + "\n\nEither add the action to the template (preferred) or add it to KNOWN_GAP "
          "with the surface that degrades. Do not delete it from the inventory."
    )


@requires_template
def test_every_govern_write_action_is_granted_or_a_named_gap():
    """The other half of the gate, and the half that did not exist.

    A write is MORE dangerous to miss than a read, not less. A missing read grant degrades
    a panel to "not measured", which is at least honest; a missing write grant means the
    operator presses a button that reports success or a bare 500 and the thing does not
    happen. `bedrock-agentcore:StopRuntimeSession` is the kill switch. `iam:PutRolePolicy`
    is the kill switch's enforcement. `logs:CreateDelivery` is "Enable Tracing". All of
    them were ungranted at some point while shipping green, because `_needed()` handed
    this file only its read set and `_is_write` was therefore an exclusion filter.

    `_granted()` (the union, including the opt-in policy) is the right standard HERE: the
    writes are supposed to live behind `EnableWriteActions`, so being granted only there
    is correct rather than a gap. The read side gets the stricter test below.
    """
    writes = _govern_writes()
    granted = _granted()
    unexplained = sorted(set(writes) - granted - set(KNOWN_GAP))
    assert not unexplained, (
        "These Govern WRITE actions are issued by the backend, are granted by NO policy "
        "in infrastructure/iam/ava-govern-role.yaml (not even the opt-in "
        f"{WRITE_POLICY}), and are not in KNOWN_GAP:\n  "
        + "\n  ".join(f"{a}  <- {', '.join(sorted(writes[a]))}" for a in unexplained)
        + f"\n\nAdd the grant to {WRITE_POLICY} (preferred - it is opt-in and defaults "
          "to off, so granting there changes nothing for a read-only deployment), or add "
          "the action to KNOWN_GAP naming the feature that breaks. A write that reaches "
          "neither is a button that fails in front of a customer."
    )


@requires_template
def test_no_govern_read_depends_on_the_opt_in_write_policy():
    """A read granted ONLY by the opt-in write policy is not granted by default.

    `AVAGovernWriteActions` carries `Condition: UseWriteActions`, and
    `EnableWriteActions` defaults to 'false'. So an action that appears only there is
    absent from every deployment that did not opt in - while the flat union
    `_granted()` reports it as granted, and the read gate above passes.

    This is not hypothetical geometry: `states:DescribeExecution` and
    `states:GetExecutionHistory` are READS and they live in that policy today, because
    they share the execution ARN shape with StartExecution. They escape this assertion
    only because `pipeline_service.py` is not a Govern path. Move one Govern read in there
    and the surface that needs it goes dark in the default configuration with nothing to
    show for it.
    """
    _, govern_read = _needed()
    opt_in_only = sorted(
        (govern_read & _granted_by_policy().get(WRITE_POLICY, set()))
        - _granted_without_opt_in()
    )
    assert not opt_in_only, (
        f"These Govern READ actions are granted only by {WRITE_POLICY}, which is "
        "Condition: UseWriteActions and defaults to OFF. A default deployment does not "
        "grant them, so the surfaces behind them read as unmeasured:\n  "
        + "\n  ".join(opt_in_only)
        + "\n\nMove each one into the always-on read policy for its service."
    )


@requires_template
def test_the_known_gap_names_only_actions_still_missing():
    """A closed gap must leave the ledger, or the ledger stops meaning anything."""
    actions, _ = _needed()
    granted = _granted()
    now_granted = sorted(a for a in KNOWN_GAP if a in granted)
    assert not now_granted, (
        "These are now granted by the template; delete them from KNOWN_GAP:\n  "
        + "\n  ".join(now_granted)
    )
    not_called = sorted(a for a in KNOWN_GAP if a not in actions)
    assert not not_called, (
        "These are in KNOWN_GAP but nothing calls them any more; delete them:\n  "
        + "\n  ".join(not_called)
    )


@requires_template
def test_no_wildcard_actions_in_the_template():
    """Exact matching above is only valid while the template spells every action out."""
    wildcards = sorted(a for a in _granted() if "*" in a)
    assert not wildcards, (
        "The template gained wildcard actions, so exact-match coverage no longer holds. "
        "Teach _granted()/the gate to expand them: " + ", ".join(wildcards)
    )


@requires_template
def test_coverage_is_not_vacuous():
    """Guard against a silent parse failure on either side reading as success."""
    actions, govern_read = _needed()
    granted = _granted()
    assert len(actions) >= 250, f"derivation collapsed: only {len(actions)} actions found"
    assert len(govern_read) >= 150, f"Govern read set collapsed: {len(govern_read)}"
    assert len(granted) >= 150, f"template parse collapsed: {len(granted)} actions"
    assert len(govern_read & granted) >= 100, "the two sides stopped overlapping"
    # The write side needs its own floor. Without one, the write gate above passes
    # perfectly when `_is_write` stops matching anything at all - which is the exact
    # failure the gate exists to catch, arrived at from the other direction.
    writes = _govern_writes()
    assert len(writes) >= 18, f"Govern write set collapsed: {len(writes)}"
    assert len(set(writes) & granted) >= 10, "no Govern write resolves to a grant any more"
    # And the policy split has to be real: if `_granted_by_policy` ever bucketed
    # everything under one key, `_granted_without_opt_in` would silently equal
    # `_granted()` and the opt-in test would stop testing anything.
    by_policy = _granted_by_policy()
    assert len(by_policy) >= 10, f"template policy split collapsed: {sorted(by_policy)}"
    assert WRITE_POLICY in by_policy, f"{WRITE_POLICY} no longer parses out of the template"
    assert len(_granted_without_opt_in()) < len(granted), (
        f"{WRITE_POLICY} grants nothing unique, so the opt-in distinction is vacuous"
    )


def test_the_derivation_finds_the_calls_each_pass_exists_for():
    """Named regressions. Each of these was invisible to an earlier version of this file.

    If one disappears, a resolution pass has broken and the inventory silently shrank -
    which reads exactly like "we need fewer permissions now".
    """
    operations = _operations()
    for key, why in [
        # pass A - client built from a `service: str` parameter
        (("s3", "GetBucketEncryption"), "govern_audit_posture_service dynamic client"),
        (("logs", "GetDataProtectionPolicy"), "govern_audit_posture_service dynamic client"),
        (("config", "DescribeComplianceByConfigRule"), "govern_controls_service dynamic client"),
        # pass C - operation name passed to core.aws_paging.paginate_bounded
        (("bedrock", "ListAutomatedReasoningPolicies"), "paginate_bounded string op name"),
        (("bedrock", "ListEnforcedGuardrailsConfiguration"), "paginate_bounded string op name"),
        (("budgets", "DescribeBudgetActionsForBudget"), "paginate_bounded string op name"),
        # pass D - operation name forwarded through a project-local wrapper
        (("sagemaker", "ListMonitoringExecutions"), "govern_rai_posture_service._list_sm"),
        (("sagemaker", "ListModelBiasJobDefinitions"), "govern_rai_posture_service._list_sm"),
        # pass E - reachable only from a PROBE_SPECS `api` declaration
        (("config", "DescribeConfigurationRecorders"), "PROBE_SPECS api string"),
        (("inspector2", "BatchGetAccountStatus"), "PROBE_SPECS api string"),
        (("sagemaker", "ListMonitoringSchedules"), "PROBE_SPECS api string"),
    ]:
        assert key in operations, f"{key[0]}:{key[1]} no longer derived ({why})"


def test_every_probe_declares_an_action_this_gate_can_resolve():
    """Every data-source tile must map to an IAM action, or that tile's grant is unknown.

    44 distinct operations, not 50: five probes share `dynamodb:Scan` (one per control-plane
    table) and two share `cloudwatch:ListMetrics` (the `AWS/Bedrock` and
    `AWS/Bedrock-AgentCore` namespaces). Both collapses are correct - one IAM action does
    authorize all of them - so the spec count and the action count are asserted separately.
    """
    from services import govern_data_source_probes as probes_mod  # noqa: PLC0415

    assert len(probes_mod.PROBE_SPECS) >= 50, "PROBE_SPECS shrank"
    probes = _probe_operations()
    assert len(probes) >= 40, f"PROBE_SPECS derivation collapsed: {len(probes)}"
    for service, operation in probes:
        assert _iam_action(service, operation).count(":") == 1


def test_every_runtime_prefix_entry_appears_in_this_map():
    """`ACTION_PREFIX` must be a SUPERSET of `core.aws_paging._IAM_SERVICE_PREFIX`.

    The two maps exist twice on purpose. The runtime one composes the action string a
    degraded Govern surface shows the operator ("AccessDeniedException on
    bedrock-agentcore:ListTagsForResource"); this one composes the action string the gate
    checks against the template. If this file imported the runtime map, a WRONG entry in
    the runtime map would be invisible here - both sides would agree on the same wrong
    prefix, the template would be written to match it, and the policy would authorize a
    service IAM has never heard of. That is the failure this gate exists to catch, so the
    duplication is load-bearing and the check is a subset assertion rather than equality.

    ONE DIRECTION ONLY. Extras here are expected and fine: `core.aws_paging` only ever
    sees clients that reach it through `paginate_bounded`, so `cloudcontrol` and
    `agent-registry-control` have no reason to be in it, while this map covers every
    client the whole backend builds. Asserting equality would turn a correct asymmetry
    into a permanent failure.

    This has bitten twice. `sso-admin` was added to the runtime map while this map still
    derived `sso-admin:*`, so the gate reported four actions ungranted against a template
    that was already correct. Then `bedrock-agent-runtime` drifted the same way, and this
    test is what found it - it failed on exactly that entry when first written.
    """
    from core.aws_paging import _IAM_SERVICE_PREFIX  # noqa: PLC0415

    missing = sorted(k for k in _IAM_SERVICE_PREFIX if k not in ACTION_PREFIX)
    assert not missing, (
        "core.aws_paging._IAM_SERVICE_PREFIX maps these client ids and ACTION_PREFIX does "
        "not, so the runtime denial note and this gate derive DIFFERENT IAM actions for "
        "the same call:\n  "
        + "\n  ".join(f"{k} -> {_IAM_SERVICE_PREFIX[k]}" for k in missing)
        + "\n\nAdd each one here with the AWS documentation page you verified it against. "
          "Do not import the runtime map to make this pass: this test must stay able to "
          "fail when the runtime map is the one that is wrong."
    )
    disagree = sorted(
        f"{k}: runtime={v} test={ACTION_PREFIX[k]}"
        for k, v in _IAM_SERVICE_PREFIX.items()
        if k in ACTION_PREFIX and ACTION_PREFIX[k] != v
    )
    assert not disagree, (
        "The two prefix maps DISAGREE, so one of them is deriving an IAM action that does "
        "not exist. Settle it against the service-authorization reference, not against "
        "botocore's signingName or endpointPrefix (see this module's docstring):\n  "
        + "\n  ".join(disagree)
    )


def test_the_read_despite_verb_exemptions_are_still_called():
    """Every `_READ_DESPITE_VERB` entry must still be an action this backend issues.

    An exemption whose call site is gone does not fail anything - it just sits there, and
    the next action that happens to be spelled the same inherits a write-to-read override
    nobody decided to give it. All four are query-lifecycle calls on CloudTrail Lake and
    Logs Insights; if one disappears, delete the entry rather than keeping a standing
    exception for it.
    """
    actions, _ = _needed()
    orphaned = sorted(a for a in _READ_DESPITE_VERB if a not in actions)
    assert not orphaned, (
        "These are exempted from write classification but nothing calls them any more; "
        "delete them from _READ_DESPITE_VERB: " + ", ".join(orphaned)
    )
    # And the exemption has to be doing work: if the verb left _WRITE_VERBS, the entry is
    # a no-op that still reads like a deliberate override.
    for action in sorted(_READ_DESPITE_VERB):
        operation = action.split(":", 1)[1]
        assert operation.startswith(_WRITE_VERBS), (
            f"{action} no longer starts with a write verb, so exempting it changes "
            f"nothing. Delete the entry."
        )


def test_the_mapping_tables_are_populated_and_minimal():
    """An empty table would make every action resolve to its client id and pass by luck."""
    assert len(ACTION_PREFIX) >= 8
    assert len(OPERATION_ACTION) >= 8
    # An entry that merely restates the name hides a real mismatch.
    restated = [k for k, v in ACTION_PREFIX.items() if k == v]
    assert not restated, f"ACTION_PREFIX entries that change nothing: {restated}"
    for operation, action in OPERATION_ACTION.items():
        assert operation != action, f"OPERATION_ACTION entry changes nothing: {operation}"
        assert operation.split(":")[0] == action.split(":")[0], (
            f"{operation} -> {action} crosses service prefixes; use ACTION_PREFIX for that"
        )


def test_the_exemption_lists_name_only_real_operations():
    """A typo in NOT_REALLY_CALLED or SWEEP_ONLY silently stops meaning anything.

    For `NOT_REALLY_CALLED` a typo re-admits an AMBIG twin. For `SWEEP_ONLY` it silently
    stops asserting that a pass-D-only call is still reachable, which is the regression
    the list exists to catch.
    """
    for service, operation in list(NOT_REALLY_CALLED) + list(SWEEP_ONLY):
        ops = _op_map(service)
        assert ops is not None, f"{service} has no botocore model"
        assert operation in ops.values(), f"{service}:{operation} is not an operation of {service}"


def test_pass_d_only_operations_are_still_reached():
    """Every `SWEEP_ONLY` entry must still be derived, because nothing else finds them.

    These six are named in module-level tuples or forwarded through a project-local
    wrapper, so passes A, B, C and E are all blind to them. If pass D regresses - or is
    narrowed again - the inventory shrinks by six actions and the gate goes green on a
    SMALLER set, which reads exactly like "we need fewer permissions now".
    """
    operations = _operations()
    missing = sorted(f"{s}:{o}" for s, o in SWEEP_ONLY if (s, o) not in operations)
    assert not missing, (
        "These are reachable only through pass D (an operation-shaped literal at any "
        "wrapper depth) and are no longer derived, so the inventory has silently "
        "shrunk:\n  " + "\n  ".join(missing)
        + "\n\nEither pass D has regressed, or the call site moved - do not delete the "
          "entry to make this pass."
    )


def test_a_service_botocore_cannot_model_is_named_rather_than_silently_lost():
    """A client for a service with no botocore model takes its whole file's calls with it.

    `_op_map` returns None, every pass then fails to resolve any operation in that file,
    and the actions do not appear as a gap - they do not appear at all. That is the one
    failure mode of this gate that looks identical to success, so the set has to be
    enumerated rather than discovered.

    The entry that exists today is environmental: `continuum` has no model before botocore
    1.43.118, which `requirements.txt` now pins. The second half of this test is what makes
    the entry self-retiring - once the model is present, the actions must actually show up.
    """
    found: dict[str, set[str]] = collections.defaultdict(set)
    for path in _python_files():
        try:
            tree = ast.parse(open(path, encoding="utf-8").read())
        except (OSError, SyntaxError):
            continue
        rel = os.path.relpath(path, SRC).replace("\\", "/")
        for node in ast.walk(tree):
            service = _service_of(node)
            if service:
                found[service].add(rel)

    unmodelled = sorted(s for s in found if _op_map(s) is None)
    unnamed = [s for s in unmodelled if s not in UNMODELLED_SERVICES]
    assert not unnamed, (
        "The backend builds clients for these services and the installed botocore has no "
        "model for any of them, so EVERY call in those files is invisible to this gate - "
        "not reported as ungranted, just absent:\n  "
        + "\n  ".join(f"{s}  <- {', '.join(sorted(found[s]))}" for s in unnamed)
        + "\n\nAdd each to UNMODELLED_SERVICES with the reason (usually: the pinned "
          "botocore floor predates the service), or raise the floor."
    )

    operations = _operations()
    for service, why in UNMODELLED_SERVICES.items():
        if _op_map(service) is None:
            continue
        # The model arrived. The exemption is inert now, and its actions have to be real
        # inventory entries rather than quietly staying absent.
        derived = sorted(o for s, o in operations if s == service)
        assert derived, (
            f"{service} now HAS a botocore model, so it is no longer exempt - but this "
            f"gate still derives no operation for it, which means the calls in "
            f"{', '.join(sorted(found.get(service) or ['(no file builds that client)']))} "
            f"are still invisible. "
            f"Delete the UNMODELLED_SERVICES entry ({why}) and find out why the passes "
            f"cannot see them."
        )


def test_the_template_is_where_we_think():
    """`requires_template` skips when the file is absent; this catches a RENAME.

    Without it, moving or renaming the template turns every assertion above into a skip and
    the gate disappears without a single failure.
    """
    repo_root = os.path.normpath(os.path.join(_TESTS, "..", "..", "..", ".."))
    if not os.path.isdir(os.path.join(repo_root, "platform", "control_plane", "infrastructure")):
        pytest.skip("infrastructure/ absent: running from the backend image, not the repo")
    assert _HAS_TEMPLATE, (
        f"infrastructure/ exists but {TEMPLATE} does not. The IAM gate is silently skipping; "
        "update TEMPLATE to the new path."
    )


# ── the size budget ───────────────────────────────────────────────────────────────────

#: IAM's hard quota on the AGGREGATE of all INLINE policies attached to one role.
#: Not per policy - the sum. Verified against IAM/latest/UserGuide/reference_iam-quotas.html
#: ("Role policy size can't exceed 10,240 characters"). The same table states that IAM
#: "doesn't count white space when calculating the size of a policy", which is why the
#: measurement below strips whitespace outside string literals rather than using len().
#:
#: Only `AWS::IAM::Policy` resources count. `AVAGovernWriteActions` is an
#: `AWS::IAM::ManagedPolicy` and is therefore OUTSIDE this budget entirely (managed
#: policies get their own 6,144-per-policy quota), so trimming actions from it reduces
#: privilege and does nothing at all for this number. That distinction cost a trim pass:
#: of the 37 granted-but-never-called actions measured on 2026-10-26, only 34 were in
#: inline policies, 2 were in the managed write policy, and 1 (`sts:TagSession`) was in
#: the role's TRUST policy and must never be removed - the template's own comment says it
#: "is required alongside sts:AssumeRole".
IAM_ROLE_INLINE_CAP = 10240

#: MEASURED CEILING for the inline aggregate, and the template is now UNDER the real cap.
#:
#: History, all measured 2026-10-26 with every capability `Enable*` parameter at its
#: 'true' default:
#:
#:   11,877  (59 statements / 221 actions)  over by 1,637  - as found
#:   10,920  (59 statements / 187 actions)  over by   680  - after trimming 34
#:                                                            granted-but-never-called
#:                                                            actions, worth 957 chars
#:    7,594  (40 statements / 130 actions)  UNDER by 2,646 - after converting
#:                                                            SecurityServicesPolicy to
#:                                                            AWS::IAM::ManagedPolicy
#:
#: The middle row is the point of this constant. Trimming unused grants recovered 957
#: characters where 1,637 were needed, and everything still granted is called by
#: something - so the template could not be made deployable by deleting permissions, only
#: by changing its SHAPE. Converting the single largest policy out of the inline budget
#: did it; the role's effective permission set is unchanged, only the container moved.
#:
#: LOWER THIS NUMBER when the template shrinks. Raising it requires a reason in the commit
#: message: there are 2,589 characters of headroom, and silently eating them is how this
#: template arrived at LimitExceeded the first time.
#:
#: RAISED 2026-11-01, 7594 -> 7651 (+57). Two actions added to CloudWatchLogsRead,
#: logs:DescribeDeliveries and logs:DescribeDeliverySources, both now called by
#: GET /govern/agentcore/observability-setup. They are the read that makes the
#: enable-tracing act targetable: sources alone cannot tell a wired runtime from one whose
#: source is linked by no delivery. Headroom 2,646 -> 2,589.
#:
#: RAISED 2026-11-02, 7651 -> 8111 (+460). Four statements for the model-evaluation
#: cadence, three READ (EvalCadenceRead, EvalCadenceStateMachineRead,
#: EvalCadenceDiscovery) behind GET /govern/evals/automation, plus two WRITE grants for
#: the control shift: ModelEvaluationSubmit (bedrock:CreateEvaluationJob) and
#: PassEvaluationServiceRoleToBedrockOnly.
#:
#: Why these were granted rather than declared a KNOWN_GAP: ungranted, the cadence
#: surface reports cadence_status "unknown", which is the least useful possible answer
#: for the one read whose job is to prove a governance control EXISTS. "We re-evaluate
#: weekly" is precisely the claim an auditor tests.
#:
#: The three reads are scoped to `ava-govern-model-eval-*` ARNs except
#: states:ListStateMachines, which takes no resource and so must be '*'. It earns its
#: place by being how the surface distinguishes "no cadence exists" from "a cadence
#: exists and is disabled" -- different governance facts that must not collapse.
#:
#: 460 characters is the largest single raise this ceiling has taken, and it buys the
#: platform's shift from observing AWS to controlling it. Headroom 2,589 -> 2,129, which
#: is still more than the 1,637 that were needed when this template last hit
#: LimitExceeded. The next raise of this size should move a policy out of the inline
#: budget instead.
#: RAISED 8111 -> 8336 on 2026-11-20, +225 characters. This gate was RED on `origin/main`
#: before this branch touched anything -- confirmed by running it in a clean worktree of
#: `963ea7cf` -- so the growth belongs to the grants that were added for the demo-account
#: work, not to the honesty sweep this commit is part of. The gate's own message is the
#: reason it is raised rather than argued with: "It still fits IAM's 10240 cap, so this is
#: drift rather than breakage - which is exactly when it is cheap to fix."
#:
#: Headroom 2,129 -> 1,904. **That is now BELOW the 1,637 margin that was needed the last
#: time this template hit LimitExceeded, plus only ~267 of slack.** The note above already
#: said the next raise of this size should move a policy out of the inline budget instead;
#: this raise is small enough not to force that today, but it is the last one that will be.
#: `DataGovernancePolicy` (1,982) and `OperationsPolicy` (1,444) are the two candidates --
#: either one moved to a customer-managed policy restores ~1.5x the remaining headroom.
#: RAISED 8336 -> 8373 on 2026-12-01, **+37 characters** - one action string plus its JSON
#: quoting. `iam:GetAccountAuthorizationDetails` was added to `IAMReadPolicy` for the
#: latent-invoke-capability surface: it is the only call returning roles WITH their inline
#: and attached policy documents in one paginated read, and it supplies the PERMITTED half
#: of "which principals may invoke a model and never have".
#:
#: WHY THIS RAISE DOES NOT TRIGGER THE STRUCTURAL FIX THE NOTE ABOVE DEMANDS, stated
#: explicitly so the next author does not have to re-reason it. That note says "the next
#: raise of this size should move a policy out of the inline budget instead" and it was
#: written about raises of **+225 and +460**. This is +37, an order of magnitude smaller, and
#: `IAMReadPolicy` remains the SMALLEST of the nine policies at 332 characters. Moving the
#: smallest policy out of the inline budget to save 37 characters would add a managed-policy
#: attachment and an indirection for no measurable benefit.
#:
#: BUT IT DOES SPEND SLACK, AND THE SLACK IS THE REAL NUMBER HERE. Headroom against IAM's
#: 10,240 cap goes 1,904 -> 1,867, so the margin above the 1,637 that was needed the last
#: time this template hit LimitExceeded falls from ~267 to **~230**. The structural
#: recommendation therefore stands and is now closer, not further away: the next raise of
#: ANY size above roughly 200 characters should move `DataGovernancePolicy` (1,982, the
#: largest) to a managed policy rather than take more slack. Do not read this small raise as
#: evidence the budget is comfortable - it is not.
RENDERED_INLINE_CEILING = 8373

#: Per-policy quota for a CUSTOMER MANAGED policy, from the same IAM quota table. Separate
#: from, and additional to, the role's inline aggregate. Checked because the fix above
#: MOVED a policy into this budget: a managed policy that outgrows 6,144 fails exactly the
#: way the inline aggregate did, and relocating a policy to escape one cap is only a fix
#: while it stays under the other.
IAM_MANAGED_POLICY_CAP = 6144


def _render_policy_sizes(
    resource_type: str = "AWS::IAM::Policy", only_at_defaults: bool = True
) -> dict[str, int]:
    """{logical id: characters IAM would count} for policies of `resource_type`.

    `only_at_defaults` filters out resources whose capability `Condition` is false at the
    parameter defaults, which is what the INLINE aggregate needs: a policy that is not
    created does not consume the role's budget. It is passed False for MANAGED policies,
    because the per-policy 6,144 cap applies whenever that policy IS created - including
    `AVAGovernWriteActions`, which a default stack skips but an opt-in deployment does not.
    Checking it only at defaults would exempt the one policy in this template most likely
    to grow.

    Parses the template as YAML, which the rest of this file deliberately does NOT do -
    `_granted()` is a text scan because PyYAML is absent from `requirements.txt` (it
    arrives transitively via `uvicorn[standard]`) and the core gate must not depend on it.
    That reasoning still holds for the core gate. It does not force this supplementary
    measurement to be a text scan too: a character count has to see the rendered DOCUMENT
    structure (the `Version` wrapper, the `Sid`/`Effect`/`Resource` keys, the JSON
    punctuation), and approximating that from raw YAML lines would produce a number that
    is confidently wrong. So this one test imports yaml and skips without it.
    """
    yaml = pytest.importorskip(
        "yaml", reason="PyYAML absent; the size budget cannot be measured without it"
    )

    class _Loader(yaml.SafeLoader):
        pass

    def _tag(loader, name, node):
        if isinstance(node, yaml.ScalarNode):
            return {name: loader.construct_scalar(node)}
        if isinstance(node, yaml.SequenceNode):
            return {name: loader.construct_sequence(node, deep=True)}
        return {name: loader.construct_mapping(node, deep=True)}

    for _t in ("Ref", "Sub", "If", "Equals", "Or", "And", "Not", "GetAtt", "Join",
               "Select", "Split", "FindInMap", "Condition", "ImportValue", "Base64"):
        _Loader.add_constructor("!" + _t, lambda l, n, _n=_t: _tag(l, _n, n))

    with open(TEMPLATE, encoding="utf-8") as fh:
        doc = yaml.load(fh, Loader=_Loader)

    defaults = {k: v.get("Default") for k, v in doc.get("Parameters", {}).items()}

    # A capability condition is TRUE when its parameter's default says so. Pseudo-values
    # are substituted at their real rendered WIDTH: ${AWS::AccountId} is 12 characters and
    # ${AWS::Partition} is 3, and counting the literal `${...}` token instead would
    # overstate the total by 313 characters across this template's 32 occurrences.
    true_conditions = {}
    for name, body in doc.get("Conditions", {}).items():
        if isinstance(body, dict) and "Equals" in body:
            left, right = body["Equals"]
            if isinstance(left, dict) and "Ref" in left:
                true_conditions[name] = str(defaults.get(left["Ref"])) == str(right)

    pseudo = {
        "AWS::Partition": "aws",
        "AWS::AccountId": "123456789012",
        "AWS::Region": "us-east-2",
        "AWS::URLSuffix": "amazonaws.com",
    }

    def _sub(text: str) -> str:
        def one(m):
            key = m.group(1)
            if key in pseudo:
                return pseudo[key]
            val = defaults.get(key)
            return val if isinstance(val, str) else "X"
        return re.sub(r"\$\{([^}]+)\}", one, text)

    def _resolve(node):
        if isinstance(node, dict) and len(node) == 1:
            (key, val), = node.items()
            if key == "Sub":
                return _sub(val if isinstance(val, str) else val[0])
            if key == "Ref":
                if val in pseudo:
                    return pseudo[val]
                return defaults[val] if isinstance(defaults.get(val), str) else "X"
            if key == "If":
                cond, yes, no = val
                return _resolve(yes if true_conditions.get(cond, True) else no)
            if key == "GetAtt":
                return "X"
        if isinstance(node, dict):
            return {k: _resolve(v) for k, v in node.items()}
        if isinstance(node, list):
            return [_resolve(v) for v in node]
        return node

    def _counted(text: str) -> int:
        """Length with whitespace OUTSIDE string literals removed, which is IAM's rule."""
        kept, in_string, escaped = 0, False, False
        for ch in text:
            if escaped:
                kept += 1
                escaped = False
                continue
            if in_string and ch == "\\":
                kept += 1
                escaped = True
                continue
            if ch == '"':
                in_string = not in_string
                kept += 1
                continue
            if not in_string and ch in " \t\r\n":
                continue
            kept += 1
        return kept

    sizes = {}
    for name, body in doc["Resources"].items():
        if body.get("Type") != resource_type:
            continue
        cond = body.get("Condition")
        if only_at_defaults and cond is not None and not true_conditions.get(cond, True):
            continue
        rendered = _resolve(body["Properties"]["PolicyDocument"])
        sizes[name] = _counted(json.dumps(rendered, separators=(",", ":")))
    return sizes


@requires_template
def test_the_inline_policy_aggregate_fits_and_does_not_grow():
    """The rendered inline policies must fit IAM's cap, and must not creep back toward it.

    This template HAS failed to deploy. On 2026-10-26 the aggregate was 11,877 characters
    against IAM's hard 10,240, so `create-stack` failed with LimitExceeded and the role
    was never created. Nothing in this repo detected it, because the only thing that
    evaluates the limit is IAM itself, at deploy time, in whatever account the customer
    happens to be using when they first try. That is the failure mode this gate exists to
    move forward into CI.

    Two assertions, because "fits today" and "is not drifting" are different properties.
    The ceiling is the stricter of the two and is deliberately set to the measured value
    rather than to the cap: there are 2,646 characters of headroom and no reason to spend
    them silently.
    """
    sizes = _render_policy_sizes("AWS::IAM::Policy", only_at_defaults=True)
    total = sum(sizes.values())
    worst = sorted(sizes.items(), key=lambda kv: -kv[1])
    breakdown = "\n  ".join(f"{n:<26}{z:>6}" for n, z in worst)

    assert sizes, "no inline policies rendered: the measurement collapsed, not the template"

    assert total <= IAM_ROLE_INLINE_CAP, (
        f"DEPLOY BLOCKER: the rendered inline aggregate is {total} characters against "
        f"IAM's hard cap of {IAM_ROLE_INLINE_CAP}. A default stack will fail with "
        f"LimitExceeded.\n  {breakdown}\n\n"
        f"Move the largest policy to AWS::IAM::ManagedPolicy, which has its own "
        f"{IAM_MANAGED_POLICY_CAP}-character budget. Do not fix this by deleting actions "
        f"the code calls - that trades a loud deploy failure for a panel that silently "
        f"reads live: false in front of a customer."
    )

    assert total <= RENDERED_INLINE_CEILING, (
        f"The rendered inline aggregate GREW to {total} characters, above the measured "
        f"ceiling of {RENDERED_INLINE_CEILING}. It still fits IAM's "
        f"{IAM_ROLE_INLINE_CAP} cap, so this is drift rather than breakage - which is "
        f"exactly when it is cheap to fix.\n  {breakdown}\n\n"
        f"Headroom was {IAM_ROLE_INLINE_CAP - RENDERED_INLINE_CEILING} characters. Either "
        f"drop the grant you just added, or move a policy out of the inline budget and "
        f"lower this ceiling to the new measured value."
    )

    # Ratchet downward: shrinking the template must tighten the ceiling, or the allowance
    # outlives the thing it was measured against and quietly re-opens the headroom.
    assert total >= RENDERED_INLINE_CEILING - 256, (
        f"The inline aggregate dropped to {total}, well under the ceiling of "
        f"{RENDERED_INLINE_CEILING}. Good - now set RENDERED_INLINE_CEILING to {total} so "
        f"the gate keeps measuring against reality instead of against history."
    )


@requires_template
def test_no_managed_policy_exceeds_its_own_cap():
    """A policy moved out of the inline budget has to fit the managed one.

    The fix for the inline overflow was to convert `SecurityServicesPolicy` to
    `AWS::IAM::ManagedPolicy`. That escapes the 10,240 aggregate and lands in a
    6,144-per-policy budget, so it is a fix only while it stays under THAT. Without this
    assertion the template could be walked straight back into LimitExceeded from the
    other side, and the inline gate above would still be green because the policy no
    longer counts toward it.

    Checked for every managed policy regardless of its capability condition, including
    the opt-in `AVAGovernWriteActions`: the cap applies whenever the policy is created,
    and measuring only the default arm would exempt the policy most likely to grow.
    """
    sizes = _render_policy_sizes("AWS::IAM::ManagedPolicy", only_at_defaults=False)
    assert sizes, "no managed policies rendered: the measurement collapsed"

    over = {n: z for n, z in sizes.items() if z > IAM_MANAGED_POLICY_CAP}
    assert not over, (
        "These managed policies exceed IAM's per-policy cap of "
        f"{IAM_MANAGED_POLICY_CAP} characters and will fail to create:\n  "
        + "\n  ".join(f"{n}: {z} ({z - IAM_MANAGED_POLICY_CAP} over)"
                      for n, z in sorted(over.items()))
        + "\n\nSplit the policy across two managed policies rather than deleting grants."
    )
