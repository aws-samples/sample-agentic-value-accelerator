# Fleet controls in the AWS Agent Registry — reference implementation

**Status: live on AWS. Measured 2026-10-28, us-east-1.** Every number and verdict below was
produced by a command in this document, not estimated.

This describes how AVA joins its fleet controls to the AWS Agent Registry, and how the kill
switch is *proven* to stop a live agent rather than asserted to.

---

## What was missing

Fleet controls key an agent as `agentcore-{agentRuntimeId}`
(`govern_agent_killswitch_service.py`). Registry records key on `recordId`. Nothing
translated between them, so a registry record could not say which controls applied to the
agent it described, and no control recorded where it had been applied. The two were
separate universes.

---

## The three pieces

| Piece | File | What it does |
|---|---|---|
| Control-state schema | `backend/src/services/agent_registry_control_metadata.py` | The `customMetadata` contract, derived from `ActionOutcome` so it cannot drift from the code |
| Provisioner | `scripts/provision_agent_registry.py` | Creates the registry, declares the schema, proves AWS enforces it, enables auto-detection |
| Proof | `scripts/prove_fleet_control.py` | Drives arm/disarm through AVA's API and verifies the IAM result independently |
| Registration | `scripts/register_fleet_agent.py` | Registers a live fleet agent with measured blast radius |

### Bring-up

```bash
cd platform/control_plane

# 1. Create the registry and declare the AGENT metadata schema.
#    --region is MANDATORY and has no default; see "The region trap" below.
backend/venv312/Scripts/python.exe scripts/provision_agent_registry.py \
  --region us-east-1 --apply

# 2. Prove AWS actually enforces the schema, in both directions.
backend/venv312/Scripts/python.exe scripts/provision_agent_registry.py \
  --region us-east-1 --verify-schema --apply

# 3. Wire the id in. `.env` is NECESSARY BUT NOT SUFFICIENT - see "Compose" below.
#    AGENT_REGISTRY_ID=<12-16 alphanumerics>
#    AGENT_REGISTRY_REGION=us-east-1
docker compose build backend && docker compose up -d --force-recreate backend

# 4. Register a live agent.
backend/venv312/Scripts/python.exe scripts/register_fleet_agent.py \
  --region us-east-1 --agent agentcore-<name>-<suffix> --apply

# 5. Prove enforcement end to end and write the measurement back.
backend/venv312/Scripts/python.exe scripts/prove_fleet_control.py \
  --region us-east-1 --agent agentcore-<name>-<suffix> --apply
```

Every script defaults to a **dry run**. `--apply` is required to write anything.

---

## The measured result

Run against `hallucinator_guardian`, a live AgentCore runtime, 2026-10-28:

| Step | Result |
|---|---|
| Baseline invoke | `ANSWERED` |
| Preview (`dry_run=true`) | `armed=False`; `iam:ListRolePolicies` confirms **nothing written** |
| Arm (`dry_run=false`) via AVA API | `armed=True`, `access_revocation: applied` |
| Independent confirm | `AvaAgentKillSwitchDeny` **present** on the execution role |
| Invoke under the deny | **`DENIED`** — `AccessDeniedException` on `Converse`, at 9.5s |
| Disarm + confirm | policy **absent**; role left carrying only its own execution policy |
| Restored invoke | `ANSWERED` |

Registry record, read back from AWS:

```
AGENT / DRAFT · AWS verdict: COMPLIANT
  avaKillSwitch          = verified_available
  avaExecutionRoleArn    = ...SDKRuntime-us-east-1-<hash>
  avaExecutionRoleShared = False
  avaLastReconciledAt    = 2026-10-28T14:10:27Z
```

### Why `verified_available` and not `applied`

The proof arms **and disarms**, so the agent is not contained when the run finishes.
`applied` would be the most dangerous value in the payload — an operator reading it would
believe a live deny is in place. `verified_available` means *this control is demonstrated
to work on this agent and is not currently applied*, which is a different axis from "is it
on right now" and the single most useful thing the registry can carry about a control.

That value did not exist in the first schema. The live proof run exposed the gap: after
arm→disarm, no `ActionOutcome` value was honest and omitting the field would have denied
that anyone measured.

---

## Design constraints the API imposes

These are not preferences. Each one was learned by having AWS reject something.

**Only four field shapes exist.** Text `{"type":"string"}`, Enum
`{"type":"string","enum":[…]}`, URL `{"type":"string","format":"uri"}`, Boolean
`{"type":"boolean"}`. **No nesting, no arrays, no integers**, and no other keywords —
`description`, `additionalProperties`, `minimum`, `pattern`, `$schema` are all rejected.
The first schema used an array of per-control objects and an integer count; `CreateRegistry`
returned a meta-schema `oneOf` failure that named nothing:

```
ValidationException: Schema for record type 'AGENT': Schema does not conform to the
allowed structure: must be valid to one and only one schema, but 0 are valid
```

`test_schema_uses_only_api_allowed_constructs` now encodes those rules so the next addition
fails in milliseconds instead of against a live registry.

**The schema is append-only.** You may add a field and add an enum value. You may **never**
rename, remove, retype or un-require a field, and a registry can never drop its schema
("Once a registry has a schema, it keeps one"). Consequences, both deliberate:

- **Nothing is `required`.** A required field cannot be relaxed later, and an agent
  registered before its controls were assessed would be permanently `NON_COMPLIANT` for a
  reason about AVA's rollout rather than the agent. Absence means **not assessed**.
- **Achievability is not stored per record.** Whether AWS offers a mechanism is a property
  of the API surface, not of this agent; storing it would be 38 copies of one fact the
  fleet-action catalog already holds.

**`coTenantCount` had to become a boolean.** Integers are not an allowed type, so blast
radius is `avaExecutionRoleShared`. **Absence means unmeasured, not `False`.**

**`customMetadata` is wrapped on update, bare on create.** `UpdateRegistryRecord` wants
`customMetadata={"optionalValue": {...}}`; `CreateRegistryRecord` wants it bare. Omitting
the wrapper yields a `ParamValidationError` listing every key as unknown, which reads like
a schema fault and is not one. Same wrapper applies to `UpdateRegistry`'s configuration
fields.

**Schema enforcement is real — verified in both directions.** `--verify-schema` writes a
conforming record (must be `COMPLIANT`), a record with an invalid enum value, and a record
with an undeclared field name. Measured 2026-10-28: the conforming record returned
`COMPLIANT`; **both** the invalid enum value and the undeclared field were **rejected at
write** with `ValidationException`. A typo'd governance field therefore fails loudly rather
than being silently stored.

---

## Provenance: what we have, and what we do not

`provenance[]` — `{relation: DETECTED_FROM, sourceId: <resource ARN>, sourceType:
AWS::BedrockAgentCore::Runtime}` — is the AWS-maintained link from a record to the live
resource it describes. It is the right join key, and it comes back on the cheap
`ListRegistryRecords` call via `provenanceSummaryList`, so a fleet-wide governance read
costs one list rather than N gets.

**It cannot be written by a caller.** `CreateRegistryRecord` rejects it outright:

```
ValidationException: provenance cannot be set by the caller
```

It is populated **only** by organization auto-detection, which creates its own records
named `aws-autodetected-<accountId>-<region>-<resourceId>`.

### What this deployment uses instead

A manually registered record carries the runtime ARN in
`descriptors.custom.data.runtime_arn`, and is located by a deterministic record name
(`record_name_for_agent`). `ListRegistryRecords` returns `name` but **not** `descriptors`,
which is why the name is the lookup key and the ARN is the confirmation.

**Read this as the weaker thing it is.** It is an AVA convention, not a service-owned link:
AWS does not refresh it when the runtime changes and does not remove the record when the
runtime is deleted — both of which real provenance does. It *locates* a resource; it does
not *prove* the record describes it. Reconciliation is AVA's problem, not the service's.

### Why auto-detection produced nothing here

Auto-detection is enabled and **ACTIVE** in this account:

```
autoDetection       = {"scope": "ORGANIZATION", "enabled": true}
autoDetection.status = ACTIVE
```

Preconditions were met and verified: management account, org feature set `ALL`, trusted
access enabled for `agent-registry.amazonaws.com`, service-linked role
`AWSServiceRoleForAgentRegistry` present.

It still discovered **zero** resources, 40+ minutes after activation against a documented
20-minute ceiling for pre-existing resources. CloudTrail for
`EventSource=agent-registry.amazonaws.com` over the following two hours shows **only
operator-initiated calls** — no service-initiated record creation at all.

**Inference, labelled as such rather than asserted:** every statement in the AWS
documentation scopes discovery to "**member** accounts", and this organization contains
exactly one account — the management account — holding all 31 AgentCore runtimes. The docs
do not explicitly say the management account's own resources are excluded, so this is not
proven; but `ACTIVE` + zero records + zero service activity is consistent with it and with
nothing else we could find. There is also **no detect/connect/account operation** in either
`agent-registry-control` or `bedrock-agentcore-control`, so the "connect specific accounts"
flow described in the AWS launch blog is console-only or unshipped.

### The multi-account path (not implemented here)

To obtain genuine provenance, auto-detection needs at least one **member** account holding
a supported resource. That topology is also what AWS recommends, and it removes a deviation
this deployment is forced into (see below).

```bash
# In the MANAGEMENT account.
aws organizations enable-aws-service-access \
  --service-principal agent-registry.amazonaws.com
aws iam create-service-linked-role \
  --aws-service-name agent-registry.amazonaws.com

# Register the member account that will OWN the registry. AWS recommends a delegated
# administrator and explicitly does not recommend the management account.
aws organizations register-delegated-administrator \
  --account-id <member-account-id> \
  --service-principal agent-registry.amazonaws.com

# Then, IN THE DELEGATED ADMIN, create the org-scoped registry with auto-detection on.
aws agent-registry-control create-registry \
  --name "AVA" \
  --auto-detection-configuration '{"scope":"ORGANIZATION","enabled":true}' \
  --region us-east-1
```

Notes that matter when doing this:

- Only **one** org-scoped registry can be active **per Region**. Auto-detection runs in the
  current Region only; other Regions need their own registry.
- `AWSServiceRoleForAgentRegistry` must exist in the **management** account before an
  org-scoped registry can be created, *even when the delegated admin creates it*.
- Organizations state propagates asynchronously. `UpdateRegistry` fails with *"The caller's
  AWS Organization is not onboarded to auto-detection"* for a while after
  `EnableAWSServiceAccess` — a message naming the step you just completed, so it reads as a
  failure rather than a race. The provisioner retries for 7 minutes.
- `enabled: true` is documented as **necessary but not sufficient**.
  `autoDetectionConfiguration.enabled` is what you request;
  `autoDetection.status` (`ACTIVE`/`INACTIVE`) is what is in effect. Check the status.
- Auto-detected records are AWS-shaped, not AVA-shaped: always `recordType=AGENT`, named
  `aws-autodetected-…`, and **enriched** via `UpdateRegistryRecord` rather than created by
  AVA. Source-derived fields (descriptor, provenance) are refreshed by the service;
  operator-set fields (`name`, `description`, `recordVersion`) are preserved.

### Deviation from AWS guidance, stated deliberately

AWS recommends a delegated administrator own the org-scoped registry and explicitly does
**not** recommend the management account. This organization has exactly one account, so
there is nothing to delegate to and management-account ownership is forced. In a
multi-account estate, use the commands above instead. This is recorded here and in
`provision_agent_registry.py` rather than left for a reader to discover.

---

## Operational traps

**The region trap.** This host exports `AWS_REGION=us-west-2`, which is **not** one of this
project's three region tiers. **Corrected 2026-12-08: that parenthetical read "control plane
us-east-2, governed fleet us-east-1".** The control-plane half was wrong. **Tier 1, the
control plane, is `us-east-1`** on the deployed stack — measured 2026-12-07 from task
definition `ava-cp-dev-110193-task:28` (all 4 running tasks on that revision set
`AWS_REGION=us-east-1`), second-hand here and **not independently re-verified**; tier 2, the
governed fleet, is `us-east-1` and is unchanged. `us-east-2` is the **local-compose** region,
pinned in `docker-compose.override.yaml` — a separate deployment context, not a tier (tier 3
is global and pinned services; see
[`infrastructure/README.md`](../infrastructure/README.md#region-model-three-tiers-do-not-collapse-them)).
`settings.AGENT_REGISTRY_REGION` evaluates to us-west-2 from a host shell and us-east-1
inside the container, *from the same code*. A wrong-region registry read returns an **empty
list, not an error**, so the mistake is invisible. Every script therefore **requires
`--region` with no default** and refuses to run when an ambient `AWS_REGION` disagrees
unless `--ignore-ambient-region` is passed.

**Compose: `.env` is necessary but not sufficient.** Compose's `.env` feeds *interpolation*
of `docker-compose.yaml`; a container only receives a variable listed under `environment:`.
`AGENT_REGISTRY_*` was referenced nowhere in that file, so the container saw an empty id
while `.env` plainly showed one — and the route's degrade message (`"AGENT_REGISTRY_ID is
empty; registry not configured"`) reads identically whether the registry does not exist or
merely was not plumbed. `docker compose config | grep AGENT_REGISTRY` is the only honest
check.

**There is no backend bootstrap.** `core/config.py` and `infrastructure/modules/ecs/main.tf`
both claimed for weeks that "backend bootstrap will create the registry on first startup".
Nothing did — `grep "create_registry("` over the backend returns nothing, and
`AGENT_REGISTRY_NAME` was read by no code at all. Both comments are corrected. Terraform
does not own the registry either: `modules/agent_registry` is a `null_resource` shelling
out to the CLI whose only state is `.registry_arn` on the applying workstation, so a plan
from any other machine fails.

**`recordId` is not the record name.** It must match
`(arn:…:registry/<id>/record/)?[a-zA-Z0-9]{12}`. `CreateRegistryRecord` returns only
`{recordArn, status}` — there is no `recordId` in the response — so carry the ARN, which is
an accepted form on read and delete.

**A new record is briefly `CREATING`** and a delete then fails with `ConflictException`,
orphaning throwaway probe records. The provisioner retries.

**Registry status is `READY`, not `ACTIVE`.** The enum is
`CREATING | READY | UPDATING | CREATE_FAILED | UPDATE_FAILED | DELETING | DELETE_FAILED`.
Guessing `ACTIVE` cost one run. Separately, `ListRegistries` returns a **non-null
`nextToken` alongside an empty list** on page 1 of an empty account, so a `while token:`
reader loops on nothing and a reader that stops at the first empty page misses page 2.

**boto3 names Organizations calls asymmetrically**: `enable_aws_service_access` /
`disable_aws_service_access`, but `list_aws_service_access_for_organization`.

---

## Gates

`backend/tests/test_agent_registry_control_metadata.py` — 23 tests, **all nine mutations
driven red** (2026-10-28): disallowed keyword, integer type, nested property, a field
marked required, a smuggled enum value, writing `False` for an unmeasured shared role,
accepting a bare id as a provenance `sourceId`, dropping the name prefix for opaque Bedrock
ids, and an illegal `format` value. Zero unfailable gates.

The proof script carries its own controls. Steps 1 and 8 — the agent answering *before* any
control is applied and *after* disarm — are positive controls, and without them an agent
that was already broken would read as a successful containment. That is not hypothetical:
of five solo-role candidates probed, **three die on AgentCore's 30s init limit** regardless
of any policy.

**"Fails for the right reason" is the load-bearing check.** A denied agent and a
cold-starting agent both look like a failed invoke. The classifier reports `ANSWERED`,
`DENIED` or `OTHER`, and `OTHER` is reported as **INCONCLUSIVE, never as success**. This
earned its place immediately: the agent **caught** the `AccessDeniedException` and returned
it inside an **HTTP 200** body, so a proof checking only the status code would have scored
that invoke as a success and concluded the kill switch had failed.

---

## Choosing an agent to act on

The kill switch writes to the **execution role**, not the agent. Measured across the whole
fleet 2026-10-28 — both AgentCore runtimes and classic Bedrock agents, which share one IAM
role namespace:

**38 agents on 18 distinct roles**, occupancy histogram `{1: 14, 3: 2, 5: 1, 13: 1}`.

So 14 agents are alone on their role, and **one role carries 13 agents**. Arming against
that role stops all thirteen.

**The role names are a dangerous confusable.** Eight roles share the prefix
`AmazonBedrockAgentCoreSDKRuntime-us-east-1-` and differ **only by a trailing hash**. One
holds a single agent; another holds thirteen. Selecting by a truncated name would have
stopped the whole group. Always compare **full ARNs**, and compute occupancy across both
agent types — an AgentCore runtime that looks solo among runtimes can still share its role
with a classic Bedrock agent.

`prove_fleet_control.py` refuses to proceed on a shared role unless
`--acknowledge-shared-role` is passed, and `register_fleet_agent.py` prints every
co-occupant.

---

## Known gap

The deny policy covers five literal Bedrock actions plus `bedrock-agentcore:*`:
`InvokeModel`, `InvokeModelWithResponseStream`, `Converse`, `ConverseStream`, `InvokeAgent`.
It does **not** cover `InvokeFlow`, `InvokeInlineAgent`, `RetrieveAndGenerate` or
`InvokeModelWithBidirectionalStream` — three of which AVA's own
`govern_developer_ai_service.py` classifies as invocations. An agent reached by those paths
would still answer under an armed kill switch. The live proof happened to be denied on
`Converse`, which is covered; this is a real limitation, not a theoretical one.
