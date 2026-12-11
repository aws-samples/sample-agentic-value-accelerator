# AVA Govern — Model Management: the Enforce stage

**Status: IMPLEMENTED, APPROVED, AND THE WRITE HAS BEEN EXERCISED. All four phases of §5
are built. `iam:PutRolePolicy` was applied to nine roles on 2026-11-11, verified by reading
each policy back independently of the apply response, and then fully reverted — so nothing
is attached today because the write was UNDONE, not because the control refuses.**
**Written 2026-11-03. Status corrected 2026-11-11, and corrected again 2026-11-12 — see
"SUPERSEDED HEADER #2" below. Every measurement carries its command and its denominator.**

> **SUPERSEDED HEADER, 2026-11-11.** This block read: *"Status: DESIGN, PENDING HUMAN
> REVIEW. Nothing in this design is implemented as a write. … The enforcement act is **not
> built**: there is no apply path, no IAM policy was created or attached, and
> `models/govern_model_enforcement.py::apply_plan` raises `NotImplementedError`. Approve or
> amend this document before any of §3–§6 is implemented."*
>
> Every clause of that was false by 2026-11-11, and §5 had already been corrected while
> this header and §11 were not — so the document contradicted itself end to end, with the
> stale half in the position a reader reads first. The quote is kept rather than deleted
> because the review gate it describes was real and was satisfied; what changed is that
> §3–§6 were implemented, which is what it asked for.

> **SUPERSEDED HEADER #2, 2026-11-12 — the "control is REFUSING" claim.** The status block
> above read: *"The write has never been applied: as of 2026-11-11 nothing is attached and
> nothing is enforced, because the control is REFUSING — see below."* and the paragraph that
> closed this section read: *"So `iam:PutRolePolicy` from this module is **built but never
> exercised end to end against the account**, and cannot be without either making the plan
> complete or overriding a refusal that exists for good reason."*
>
> Both were true when written at 08:14 on 2026-11-11 and false by 13:05 the same day, when
> `d538cb32` landed. That commit did precisely the first of the two things this document
> named as prerequisites — it made the plan complete — and then drove the act to nine roles.
> The document was not updated, so for a day it told a reader the control cannot run, in the
> position a reader reads first.
>
> **This is the same failure the first superseded header describes, recurring one layer
> down**, and the pattern is itself the finding: a correction that lands in the code and not
> in the document gets restated *from* the document. `7302e281` swept four rendered strings
> for exactly this staleness a day later and did not reach this file.

The plan-only read described in [§7](#7-what-is-implemented-the-plan-only-read) is built and
gated, and so is the act. **MEASURED 2026-11-11, re-verified against source 2026-11-12:**

- `POST /govern/enforcement/model-deny-apply` is declared in
  `api/routes/govern_model_enforcement.py:213` and is live in the running app's
  `openapi.json`. It is **ADMIN**-gated — not OPERATOR, deliberately, see §5 — `dry_run`
  defaults **TRUE**, and it reaches `iam:PutRolePolicy` at
  `services/govern_model_enforcement_service.py:1329`, attaching inline policy
  `AvaModelGovernanceDeny`.
  **That line read `:1247` in this document until 2026-11-12 and was wrong.** Measured by
  `grep -n "put_role_policy(" ` over that file, which returns exactly two hits: `:1055`
  (`_simulate_put_role_policy`, a read via `iam:SimulatePrincipalPolicy`) and `:1329` (the
  write). `CLAUDE.md:111` carries the same stale `:1247`. The claim it supported was always
  true; only the coordinate had drifted, which is why a citation needs re-grepping rather
  than trusting.
- `apply_plan` **no longer exists**. `grep -rn "def apply_plan" backend/src/` returns only
  a comment in the route file that quotes the old name; there is no definition.
- **THE ACT HAS RUN.** Measured 2026-11-11 (`d538cb32`), narrow rule `gate_verdict_fail`,
  **2 of 136 models denied, 0 of the 2 in use**:
  - `dry_run=true` → 10 outcomes = 9 `would_write` + 1 `skipped`, sole refusal
    `dry_run_not_disabled`.
  - `dry_run=false` → `enforced: true`, `roles_written: 9`, `roles_failed: 0`,
    `refusals: []`.
  - Verified **independently of the apply response**, which is what makes it evidence rather
    than a success message: `aws iam get-role-policy --policy-name AvaModelGovernanceDeny`
    on all nine returned `Effect: Deny` over exactly the two model ARNs, 9 of 9 present, and
    confirmed ABSENT on the excluded role.
  - **Then reverted**: 9 removed, 0 left, each re-confirmed by reading it back. The account
    is in its prior state.
  - Removal was proven BEFORE the write, on a throwaway policy denying a non-existent
    model: put → get (read the `Sid` back) → delete → confirmed `NoSuchEntity`. A write
    whose removal is unproven is not reversible.
- **Nothing is attached TODAY, and the reason is the revert — not a refusal, and not an
  absence.** `GET /govern/enforcement/model-deny-plan` reports `attached: false`,
  `enforced: false`. A reader who takes that pair as evidence that nothing *can* be attached
  would be wrong, which is the distinction [§11](#11-confirmation) exists to preserve.
- **RE-MEASURED LIVE 2026-11-12**, by driving the running container
  (`GET /api/v1/govern/enforcement/model-deny-plan?rule=gate_verdict_fail`, HTTP 200,
  `live: true`). This supersedes the apply-time figures in the bullet above **as a statement
  about now**, while those remain the correct record of what the act actually did:

  | field | live 2026-11-12 | at the apply, 2026-11-11 |
  |---|---|---|
  | models denied / total | **1 of 134** (`anthropic.claude-opus-5`, gate verdict `fail`) | 2 of 136 |
  | denied models in use | **0** | 0 |
  | `plan_complete` | **true**, `plan_incomplete_reasons: []` | true |
  | `idempotency_key` | **issued** (`mdp-8cd00cef…`) | issued |
  | `coverage_gaps` | **2** | 2 |
  | principals in plan / excluded | **10 / 25** | 10 / 25 |
  | `principal_completeness` | **floor** | floor |
  | `models_undecidable` | **0** | — |
  | `attached` / `enforced` | **false / false** | true during the apply, then reverted |

  **The models figure moved and the roles figure did not**, which is the useful part: the
  catalog is live and shrank by two while the fleet's role topology is stable. `plan_complete`
  being `true` with an **empty** `plan_incomplete_reasons` is the §4.5 fix verified against
  the account rather than against the commit that made it.

  > **AND THIS ENTRY EXISTS BECAUSE THE AUTHOR MADE THE MISTAKE THIS DOCUMENT WARNS ABOUT,
  > an hour after writing the warning.** The bullet above originally gave "2 of 136 denied"
  > with no date qualifier, taken from `d538cb32`'s commit message rather than from the
  > wire. It was a true statement about 2026-11-11 presented as a statement about the
  > control. Quoting a measurement out of a commit message is still quoting a report rather
  > than reading the thing — the repo's briefing contract names exactly that, and the rule
  > it earns is the one now at the top of §0: **a number is not durable because it was
  > measured once; it is durable only when re-derived at the moment of use.**
  >
  > `retirements_measured` is also `true` here where §10 records `false`. That is not drift:
  > §10 was measured from a HOST process, which cannot reach the decision store, and this
  > was measured inside the container. Same code, different reachability — the kind of
  > difference a figure without its context silently hides.
- **The two guards that made the act unreachable are gone, and neither was narrowed by
  weakening a safety property.** See §4.3 and §4.5:
  - **measured COVERAGE was being counted as a missing INPUT**, so `plan_complete` could
    never be true in a real account — a service principal invoking Bedrock is normal and
    permanent. Coverage now rides a separate `coverage_gaps` field
    (`services/govern_model_enforcement_service.py:600-612`); read failures and truncation
    still refuse. After: `plan_complete: true`, key issued, `coverage_gaps: 2`,
    `principal_completeness: floor` unchanged.
  - **one role that must not be denied was VETOING nine that can.**
    `AmazonBedrockExecutionRoleForAgents_Governance` can create evaluation jobs, so denying
    `bedrock:InvokeModel` on it is self-sealing — but that was a PLAN-level refusal, so it
    spoke for every other role. It is an **exclusion** now: skipped, NAMED, and reported as
    a `skipped` outcome so the outcome count still reconciles with the plan's target count
    (a role that vanishes between plan and result is how a partial apply reads as a complete
    one). Excluded roles are stripped from `target_roles` before `apply_refusals` runs
    (`service:1240-1243`), which is why the apply reached nine. `unknown` is deliberately
    NOT excluded and still refuses the whole apply.

So `iam:PutRolePolicy` from this module is **built, reachable, exercised against this
account, and reverted**. That is the honest state; do not describe the stage as "not built",
as "refusing", or as "enforcing". The accurate phrasing is *built and proven, with nothing
currently attached*.

---

## 0. Provenance of every claim in this document

Per the repo's subagent context contract, each class of claim is labelled with how it was
obtained. Treat anything unlabelled as a bug in this document.

| Label | Meaning |
|---|---|
| **MEASURED 2026-11-03** | A read-only AWS call or a file read made today, with the command stated inline. |
| **FILE** | Read directly out of this repository at the cited path and line. |
| **AWS DOC** | Verified against AWS documentation today; the page is cited. |
| **DESIGN** | A proposal. Not a measurement. This is what the review is for. |

**No mutating AWS call was made in producing this document.** Every call was `sts
get-caller-identity`, `logs describe-log-groups` / `filter-log-events` / `start-query` /
`get-query-results`, `iam get-*` / `list-*` / `get-account-authorization-details`,
`organizations describe-organization` / `list-*`, `bedrock
get-model-invocation-logging-configuration` / `list-inference-profiles` /
`list-provisioned-model-throughputs`.

A note on the measurement environment, because it changes how to read the numbers. All
reads below were made with credentials that resolve to an IAM **user** holding
`AdministratorAccess`. Nothing was inaccessible. **A less-privileged operator running the
same design would see less, and the absence of a single AccessDenied in this sweep is
itself a finding** — see [§4.4](#44-the-control-plane-runs-as-an-iam-user-with-administratoraccess).

---

## 1. Why this stage exists, and what the product already says

**FILE** `frontend/src/components/govern/loop/modelLoopDerive.ts:349-367` defines
`ENFORCE_GAP`, rendered at `ModelLoopView.tsx:569-576`. It states:

> Enforcement needs a PREVENTIVE control on the principals that invoke: an IAM Deny on
> `bedrock:InvokeModel` attached to the invoking roles, or an Organizations SCP if this
> account sits in an organization. Neither is wired to an approval decision, and adding
> one is a change to the callers rather than to this module.

**This design is consistent with that text and corrects one thing about it.** The IAM Deny
limb is right and is what §3 specifies. The SCP limb is now measurably unavailable, not
merely unwired — see [§3.2](#32-scp-is-not-available-here-and-this-corrects-the-brief).
`ENFORCE_GAP.why` is carefully hedged ("*if* this account sits in an organization"), so it
is not wrong; it is now answerable, and the answer is no. **The frontend string needs no
change** — a `why` that names two candidate mechanisms remains true. What would be wrong is
a future edit promising SCPs as the eventual answer.

The `enforceStage()` function deliberately takes no arguments and returns `count: null`,
`health: 'broken'`. **The plan-only read in §7 must not change that.** A plan is not a
control, and a loop drawn as closed asserts something that does not exist. The plan
endpoint therefore returns `enforced: false` as a literal constant and lives on the
`/govern/enforcement` surface, not inside the loop's stage derivation.

---

## 2. Extend or build new: the enforcement router

**Decision: extend the existing `/govern/enforcement` surface, as a second route module at
the same prefix.**

**FILE** `src/api/routes/govern_enforcement.py` is 104 lines and already owns "what is
allowed to happen and what is not": `GET /gate` (the autonomy ladder), `POST /evaluate`
(the PDP), `GET /decisions`, and policy CRUD. It is registered in `main.py:372` and
`main.py:482`. A reader asking whether a *model* may be invoked should not have to know
that models live on a different surface from agents, so the **URL prefix is identical and
no new surface appears in the API**.

It is a separate **file** for one reason, and the reason is a correctness constraint rather
than a preference:

**FILE** `govern_enforcement.py:32` declares `REGION_SCOPE =
region_scope.CONTROL_PLANE`, and that declaration is **true of it** — the autonomy gate is
a pure in-process dict and the decision store is AVA's own DynamoDB table. The model plan
is not: it reads the governed account's invocation log group, the governed fleet's
execution roles, and the onboarding spine. Putting those under a `CONTROL_PLANE`
declaration would make it false, and **FILE** `core/region_scope.py:1-41` exists precisely
so a surface's claim about what its numbers cover is a fact the API can state.

That module's own docstring names this arrangement as supported:

> The surface key is the route MODULE name, not the router prefix, because prefixes are not
> unique — `govern_models.py` and `govern_invocations.py` both mount under `/govern/models`
> […] Two modules sharing a prefix can have different scopes.

So: **two modules, one prefix, two honest scopes.** New module declares `SINGLE_REGION`.

### 2.1 Why `SINGLE_REGION` and not `ACCOUNT_PINNED`

The two halves of the read have genuinely different coverage. IAM role names are
account-wide; the model and invocation evidence is one region. `region_scope` has no
"mixed" member, and its own rule is that a surface takes the narrowest claim rather than
the widest. So `SINGLE_REGION`, with the asymmetry stated in the response's `scope_note`
rather than hidden.

### 2.2 What was considered and rejected

| Option | Why not |
|---|---|
| A new `/govern/model-enforcement` router | Two surfaces answering "may this be invoked", split by subject. The brief's instruction against an unjustified new router is right. |
| Extend `govern_enforcement.py` in place | Would falsify its `CONTROL_PLANE` region-scope declaration, which `GET /govern/regions/scope` publishes. |
| Reuse `POST /evaluate` with a model-shaped request | `EnforcementRequest` is keyed on `agent_id` + `scope_level` + `action_type`, and the autonomy gate is a scope×action×risk matrix with no model axis. Models would have to be smuggled in through the free-text `tool` field, and the resulting decision would be an *advisory record*, not a plan. Different artifact, different lifecycle. |
| Extend `/govern/agent-killswitch` | Nearest relative and genuinely tempting (see §3.3). Rejected because the kill switch stops an **agent** during an incident and this stops a **model** that failed governance. They have different subjects, different rollback owners, and different approval paths. They do share mechanism, and §3.3 reuses it. |

---

## 3. The mechanism: IAM Deny, decided

### 3.1 The decision

**DESIGN.** A **customer-managed inline `Effect: Deny` policy, written with
`iam:PutRolePolicy` under a fixed name onto the invoking role**, denying
`bedrock:InvokeModel`, `InvokeModelWithResponseStream`, `Converse` and `ConverseStream` on
the specific foundation-model ARNs selected by a stated rule.

This mirrors the kill switch exactly (**FILE**
`services/govern_agent_killswitch_service.py:104-137`), which is the point: the mechanism
is already proven in this codebase, including the four-state armability probe and the
masking rules. A fixed policy name makes a re-apply overwrite rather than accumulate, which
is idempotency at the AWS level.

The rendered document, for the default rule on this account:

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Sid": "AvaModelGovernanceDenyUnapprovedModelInvocation",
      "Effect": "Deny",
      "Action": [
        "bedrock:InvokeModel",
        "bedrock:InvokeModelWithResponseStream",
        "bedrock:Converse",
        "bedrock:ConverseStream"
      ],
      "Resource": ["arn:aws:bedrock:*::foundation-model/<model-id>"]
    }
  ]
}
```

**The omissions are the design.** `bedrock:InvokeAgent` and `bedrock-agentcore:*` are in
the kill switch's list and are deliberately absent here: they stop the *agent*, not the
model, and folding them in would let a model-governance finding silently take an agent
offline. `iam:*` and `sts:*` are absent for the reason the kill switch records — denying
them can strand a role in ways that break recovery.

**The document carries no account id, by construction.** **AWS DOC** A foundation-model ARN
is `arn:aws:bedrock:<region>::foundation-model/<id>` — the account segment is *empty*
(`bedrock/latest/userguide/custom-model-job-access-security.html`,
`elemental-inference/latest/userguide/functions-prerequisites-access-role.html`). That is
why the plan endpoint can render the document verbatim for a reviewer instead of masking it
into something un-reviewable. An inference-profile ARN *does* carry an account id, which is
why no inference profile ever appears in this document.

### 3.1.1 The region segment is a wildcard, and that is load-bearing

**AWS DOC.** A cross-Region inference profile requires `bedrock:InvokeModel` on the
foundation-model ARN in **every** Region the profile can route to, not just the source
Region: *"grant both the inference-profile ARN and the foundation-model ARNs in each of the
Regions that the profile spans. This is an Amazon Bedrock requirement."* Since Deny beats
Allow and authorization requires all of those resources, **a Deny on the foundation-model
ARN denies the profile call too.**

Two consequences:

1. The Deny must be region-wildcarded, or a model denied in `us-east-1` stays invocable in
   `us-east-2`. **MEASURED 2026-11-03**: the governed region set is more than one region.
2. **The document deliberately reaches further than the evidence behind it.** The evidence
   is `SINGLE_REGION`; the Deny is all-Region. The mismatch is in the safe direction, but it
   is a mismatch and the plan's `scope_note` states it. A reviewer who assumed the Deny was
   scoped to the region the evidence came from would be wrong.

### 3.1.2 Three `modelId` shapes co-exist, and this is the subtlest correctness point

**MEASURED 2026-11-03**, log group `/aws/bedrock/model-invocations`, region **us-east-1**,
pinned window `1791158000 → 1793750000` (2026-10-04T23:53:20Z → 2026-11-03T23:53:20Z,
720h), boto3 `start_query`/`get_query_results`, `limit=10000`. **20,277 real invocations**
(a 20,278th record is a control message whose body is `Permissions are correctly set for
Amazon Bedrock logs.` and which carries neither `identity.arn` nor `modelId`). Query:
``filter ispresent(`identity.arn`) and ispresent(modelId) | stats count(*) as n by
`identity.arn`, modelId``; 726 groups returned under the 10,000 limit, so complete; the
cross-tab sums to 20,277 exactly.

`modelId` arrives in **three shapes**, 14 distinct values:

| shape | example | note |
|---|---|---|
| bare id | `amazon.nova-pro-v1:0` | 4,770 |
| cross-region prefixed | `us.amazon.nova-pro-v1:0` | 12,147 |
| full ARN | `arn:…::foundation-model/amazon.titan-embed-text-v2:0`, `arn:…:inference-profile/us.anthropic.claude-haiku-4-5-…` | 681 + 611 |

`us.amazon.nova-pro-v1:0` and `amazon.nova-pro-v1:0` are the **same model reached two
ways**, 16,917 invocations combined — **83% of all traffic**.

> **A Deny written against the `modelId` STRING would match one shape and miss the other
> two.** This design never does that: it canonicalises every shape to one foundation-model
> ARN via **FILE** `core/model_id.py::canonical_model_id`, and renders an ARN. IAM
> evaluates all three call shapes against that ARN (§3.1.1), so one resource covers them.

### 3.2 SCP is not available here, and this corrects the brief

The brief said: *"if we were running aws organizations we would use an SCP […] but until
then it would need to be IAM policies"*, and asked what changes when Organizations arrives.

**MEASURED 2026-11-03: Organizations has already arrived, and SCPs still cannot be the
mechanism — for four independent reasons.**

| read | result |
|---|---|
| `organizations describe-organization` | org `o-nqueycow33`, `FeatureSet: ALL`, and `MasterAccountId` **equals our own account id** — we are the **management account** |
| `organizations list-accounts` (boto3 paginator) | **1 account**, ACTIVE, `JoinedMethod: INVITED` |
| `organizations list-roots` | **`PolicyTypes: []`** — SCPs are **not enabled at the root** |
| `organizations list-policies --filter SERVICE_CONTROL_POLICY` | callable, no AccessDenied; **1** policy, `p-FullAWSAccess`, AWS-managed |
| `organizations list-policies-for-target <account>` | **`[]`** — no SCP attached |

1. **SCPs never apply to the management account**, and the management account is the only
   account here. This alone is fatal.
2. SCPs are not enabled at the root.
3. There is no member account to govern.
4. `describe-organization` reports `AvailablePolicyTypes: [SERVICE_CONTROL_POLICY:
   ENABLED]`, which **contradicts** `list_roots`. That field is the deprecated one and
   reports *availability*, not *activation*. **Trust the per-root `PolicyTypes`.** Anyone
   re-checking this will hit the same trap.

**So: IAM identity-based policy is not the near-term answer pending Organizations. It is
the only answer available in this account, now and after any Organizations change that does
not add member accounts.**

**DESIGN — what the SCP design *would* be, if member accounts appear.** An SCP is strictly
better where it applies, because it cannot be removed by a principal inside the member
account, which closes the "the denied role's owner just deletes the inline policy" hole
that §6.3 has to handle procedurally. The shape:

```json
{
  "Version": "2012-10-17",
  "Statement": [{
    "Sid": "DenyUnapprovedFoundationModels",
    "Effect": "Deny",
    "Action": ["bedrock:InvokeModel", "bedrock:InvokeModelWithResponseStream",
               "bedrock:Converse", "bedrock:ConverseStream"],
    "Resource": ["arn:aws:bedrock:*::foundation-model/<denied-id>"]
  }]
}
```

Attached to an OU, never to the root — an SCP on the root with a Deny is the classic
whole-organization outage. And note the trap already recorded in AWS's own guidance: *"If
your SCPs restrict Bedrock to specific Regions, then cross-region inference profiles can
fail with an AccessDeniedException."* The region wildcard of §3.1.1 is what avoids that.

**Changes when Organizations arrives in a usable form:** enable `SERVICE_CONTROL_POLICY` at
the root; move the Deny from per-role inline policies to an OU-scoped SCP; keep the IAM
layer for the management account, which the SCP can never reach. The plan endpoint's model
half is unchanged; its principal half becomes largely irrelevant, which is the main benefit
— an SCP needs no principal enumeration and so is immune to the two completeness ceilings
in §4.5.

### 3.3 What to reuse, and the Cedar question

**Reuse the kill switch's mechanism, not its control.** **FILE**
`govern_agent_killswitch_service.py` already contains: `_killswitch_policy_document()`
(:126), `_role_name_from_arn()` (:140), `_safe_role_label()` (:192),
`classify_execution_role()` (:317), the four-state `RoleArmability` enum (:308) where
*undetermined is explicitly not "not armable"*, `_simulate_put_role_policy()` (:426) —
which is a **read-only** `iam:SimulatePrincipalPolicy` — and `_discover_fleet_roles()`
(:528), a paginated, budget-bounded enumerator across both AgentCore and classic Bedrock
agents. The plan endpoint already reuses the last three; an apply path should reuse the
rest rather than growing a second copy.

Its docstring also records why: the **first** version of that enumeration probed one
synthetic role name and **missed 7 of 15 real execution roles**. Inheriting the corrected
one is the whole argument.

**Cedar: not the mechanism.** The repo's memory says the Cedar layer "enforces NOTHING".
**FILE** `infrastructure/iam/ava-govern-role.yaml:1647-1649` contradicts that in one
specific place: *"the gateway carries `policyEngineConfiguration` with mode ENFORCE, so
Cedar IS on a request path here and moving a policy to LOG_ONLY stops it denying."* So the
blanket claim is stale and should not be repeated. It does not change the decision:
Cedar gates **gateway tool invocation**, not `bedrock:InvokeModel`, and the recorded
measurement that attaching it took a gateway from 9 tools to 0 is a reason for caution
regardless. Model invocation is an IAM-authorized action and IAM is where it is denied.

### 3.4 The honest limits of an IAM Deny

**MEASURED 2026-11-03**, read-only IAM across all 16 roles that invoked:

- All 16 hold `bedrock:InvokeModel` + `InvokeModelWithResponseStream`, and **not one
  carries a Condition key** on those statements. There is no existing conditional structure
  to hook into.
- **0 of 360 roles have any existing `Effect: Deny` touching Bedrock invoke.** There is no
  precedent and no backstop in this account today. This Deny would be the first.
- **MEASURED** `iam:SimulatePrincipalPolicy` is granted (**FILE** `ava-govern-role.yaml`,
  `AVAGovernIAMRead`), so an apply path can pre-flight. But the kill switch's own docstring
  states the limit: a simulation proves the *caller's grant*, not that the write will
  succeed — it does not evaluate resource control policies, and AWS states its results can
  differ from the live environment.

### 3.5 Inference profiles and provisioned throughput as an alternative choke point

**MEASURED 2026-11-03**, us-east-1, all manually paginated via `nextToken`:

| read | result |
|---|---|
| `list_inference_profiles()` unfiltered | **99** |
| `list_inference_profiles(typeEquals="SYSTEM_DEFINED")` | **99** |
| `list_inference_profiles(typeEquals="APPLICATION")` | **16** |
| `list_provisioned_model_throughputs()` | **0** (a true measured empty — the call succeeded) |

Unfiltered **equals** SYSTEM_DEFINED exactly, so **the 16 application profiles are
invisible without the filter.** This reproduces the known trap and **supersedes the memory
entry "0 of 99 profiles are APPLICATION"** — there are now 16, all `ACTIVE`, all named
`ava-<agent>-<model>`.

And the decisive measurement, which is a genuine empty rather than an absence of data:

- `filter modelId like /application-inference-profile/ | stats count(*)` → **0**
- `filter modelId like /inference-profile/ | stats count(*)` → **611**

**All 611 inference-profile invocations go through *system-defined* cross-region profiles,
and not one of the 20,277 invocations traverses an application inference profile.** So the
16 taggable, denyable resources exist and carry **zero** traffic: denying them today would
be a no-op. Provisioned throughput is likewise not a choke point (0 exist).

**DESIGN.** Application inference profiles remain the better *long-term* choke point — they
are a real ARN with a real account segment, they are taggable, and a Deny on one is scoped
to an application rather than to a model globally. But they buy nothing until agents
actually invoke through the ARN. That is a migration, not an enforcement design, and it is
out of scope here.

---

## 4. Which principals, measured

### 4.1 The 17 identities that actually invoked

**MEASURED 2026-11-03**, same pinned window and query as §3.1.2. **719 distinct
`identity.arn` values collapse to 17 distinct principals** — the 719 is an artefact of the
per-session suffix and must not be read as a principal count.

**Schema verified against a raw record, not assumed** (`filter_log_events`, `limit=3`,
fields walked): the identity field is **`identity.arn` and it is the only one — there is no
`userId` field**. `accountId` and `requestId` exist but are not principal identity.
**20,277 of 20,277** real records carry `identity.arn`.

| invocations | principal | what it is |
|---|---|---|
| 9,563 (47%) | `role/ai-trust-platform-api-lambda-role` | **eval-bearing.** `AmazonBedrockFullAccess` (`bedrock:*` on `*`) + inline `model-eval-automation`, `hallucination-eval-permissions`. Trust: **unconditioned** `lambda.amazonaws.com` — any Lambda in the account can assume it. |
| 5,368 (26%) | `role/Amazon-Bedrock-IAM-Role-20260209T092837` | **eval-bearing.** IAM description: *"Bedrock IAM role created for Model Evaluation."* Trust conditioned to `evaluation-job/*`. **Sole source of the bare-id shape.** |
| 4,559 | `role/AVAGovernModelEvalRole` | The eval probe role. Fans across **7** models deliberately. |
| 600 | `role/AmazonBedrockExecutionRoleForKnowledgeBase_w5q2c` | Narrowest grant found: `InvokeModel` on exactly `titan-embed-text-v2:0`. |
| 81 | `role/AmazonBedrockExecutionRoleForKnowledgeBase_j9qt9` | Same, plus `bedrock:InvokeDataAutomationAsync`. |
| **48** | **`user/gs1`** | **An IAM USER with `AdministratorAccess`.** See §4.4. |
| 13, 12, 9, 6, 4, 2, 2, 1 | 8 × `role/AmazonBedrockAgentCoreSDKRuntime-us-east-1-*` | Uniform inline grant on `foundation-model/*`, `inference-profile/*` **and `arn:aws:bedrock:us-east-1:<acct>:*`** — that third resource is a region-wide wildcard. **`-eddbd7097c` additionally trusts `lambda.amazonaws.com` unconditionally**, a second assume path the others lack. |
| 6, 2 | 2 × `role/AgentCore-agenticdetectiv-ApplicationAgentTelemetry-*` | Trust: `bedrock-agentcore.amazonaws.com`, **unconditioned**. |
| 1 | `role/AvaAgentRuntime-ava_strands_eval` | IAM description states the intent: *"One role per agent so an IAM Deny contains this agent only."* |

### 4.2 The 9 in-production models map onto these principals

The brief asked for the principals behind the 9 in-production models rather than an
assumption. The spine's `in_use` predicate is the `modelId` field of this same log group, so
the cross-tab in §3.1.2 *is* that mapping. The load-bearing rows:

- `ai-trust-platform-api-lambda-role`: 8,963 × `us.amazon.nova-pro-v1:0` + 600 via the
  haiku-4-5 **inference-profile ARN**
- `Amazon-Bedrock-IAM-Role-20260209T092837`: 4,770 × bare `amazon.nova-pro-v1:0` + 597 ×
  `claude-haiku-5-5` + 1 × `amazon.nova-2-5-sonic`
- `AVAGovernModelEvalRole`: 3,158 nova-pro + 752 haiku-4-5 + ~151 each of opus-4-8 /
  haiku-5-5 / sonnet-4-5 / sonnet-5 + 45 sonnet-5-5
- both KnowledgeBase roles: 100% `titan-embed-text-v2:0` via a full foundation-model ARN

### 4.3 The self-sealing deadlock — the defect this analysis found

**Three of the 17 principals are eval-bearing, and the design's original never-deny list
protected only one of them.**

A model denied for "no passing gate verdict" can only acquire a verdict from an evaluation.
If the Deny lands on a role that runs evaluations, **the model can never become approved and
the deny is permanent** — and the deadlock is invisible from the Deny itself. The
`AVAGovernModelEval` entry existed for exactly this. But **MEASURED**:

- `ai-trust-platform-api-lambda-role` carries inline `model-eval-automation` and
  `hallucination-eval-permissions`
- `Amazon-Bedrock-IAM-Role-20260209T092837`'s own IAM description says it was *created for
  Model Evaluation*

**Neither name carries any marker a prefix rule could match, and together they are 73.6% of
30-day traffic.** The deadlock was reachable through two unprotected roles.

Both are now in `NEVER_DENY_ROLE_PREFIXES` by measured name with provenance
(**FILE** `models/govern_model_enforcement.py`), and a gate asserts it (mutation M18).

> **OPEN ITEM FOR REVIEW — the durable fix.** Eval-bearing is a property of a role's
> **policy** (`bedrock:CreateEvaluationJob`), not of its name. A name list is a floor that
> happens to cover today's account. **Any apply path must read each candidate role's
> attached and inline policies and refuse a target that can create an evaluation job** —
> `iam:ListAttachedRolePolicies`, `ListRolePolicies`, `GetPolicy`, `GetPolicyVersion`,
> `GetRolePolicy` are all already granted in `AVAGovernIAMRead`, so this needs no new
> permission. It is not implemented because it belongs to the apply path.

### 4.4 The control plane runs as an IAM user with AdministratorAccess

**MEASURED 2026-11-03 — the headline self-lockout finding, and it is not the one expected.**

- **FILE** `platform/control_plane/docker-compose.yaml:96` (and `:411`) mounts
  `~/.aws:/root/.aws:ro`, with `AWS_PROFILE` / `AWS_ACCESS_KEY_ID` /
  `AWS_SECRET_ACCESS_KEY` all defaulting to empty. The container therefore resolves the
  **default shared-credentials profile**.
- **MEASURED** That profile is `user/gs1` — `aws configure list` shows
  `access_key … shared-credentials-file` with no profile set, and `get-caller-identity`
  returns a **user** ARN, not a role.
- **FILE** The backend genuinely calls Bedrock at runtime: `client.converse(...)` at
  `services/evaluation_enrollment.py:133`, `evaluation_pairwise.py:44`,
  `evaluation_runner.py:214` and `:794`, with
  `aws_clients.client("bedrock-runtime", region)` at `evaluation_runner.py:354`.
- **MEASURED** `user/gs1` holds `AdministratorAccess` (`Allow "*"` on `"*"`) and made **48
  invocations** in the window. Its only Deny is `AWSRevokeOlderSessions`, gated by
  `DateLessThan`, which does not restrict current sessions.

**So one identity is simultaneously the control plane's Bedrock caller, the operator's
rollback credential, and a measured invoking principal. And it is an IAM USER, so no
role-name rule can ever match it.**

This cuts both ways and the surface must say both halves:

| | |
|---|---|
| **GOOD** | A role-targeted Deny **cannot lock this control plane out**. `iam:PutRolePolicy` cannot touch a user, so the §6 rollback credential is structurally safe from the §3 act. |
| **BAD** | For the same reason the control **cannot govern it**. A principal with `AdministratorAccess` that invokes models is outside this control entirely, and it is the one credential whose compromise is unbounded. |

**MEASURED, how the code handles it.** `_caller_role_name`
(`services/govern_model_enforcement_service.py`) parses only `:assumed-role/` and `:role/`
and returns `None` for a user ARN; `never_deny_reason(None)` then returns a protective
reason, so **a user ARN fails safe into NEVER_DENY**. Two caveats, both now addressed in
code: the reason was *mislabelled* as "AVA's own control-plane role family" when the
principal is actually an admin user, and the guard is only as good as that `None` path — a
future change that resolved users to names would silently make `gs1` deniable. The
non-role case is now reported explicitly, with both halves, and gated (mutations M15, M19).

> **OPEN ITEM FOR REVIEW.** This is the single most valuable fix available and it is not an
> enforcement change: **give the control plane its own least-privilege role instead of a
> mounted admin user.** Until then, §6's rollback is only as contained as a shared admin
> credential is, and the §3 act's blast radius is bounded by luck rather than by design.

### 4.5 `AVAGovernTaskRole` does not exist, and nor does the write grant

Two assumptions in this repo's own documentation are false against the live account.
**MEASURED 2026-11-03.**

1. **`AVAGovernTaskRole`** — named throughout `docs/ava-govern-iam-permissions.md` as the
   control-plane role — **does not exist.** A paginated `list_roles` over **360 roles**
   returns only `AVABedrockInvocationLoggingRole`, `AVAGovernEvalAutomationRole`,
   `AVAGovernEvalSchedulerRole`, `AVAGovernModelEvalRole` and 12 `AvaAgentRuntime-*`. The
   `AVAGovern` never-deny prefix does incidentally cover the three that exist.
2. **`AVAGovernWriteActions` does not exist in IAM.** A paginated
   `iam:ListPolicies(Scope='Local')` over **143** customer-managed policies found **zero**
   matching `/ava|govern|write|control/i`. (A first attempt used `aws iam list-policies
   --scope Local` through a pipe — unpaginated, and it would have returned a false empty.
   The 143 is the boto3 paginator.) **So `iam:PutRolePolicy` is not granted to anything
   today, and the write seam is template-only, not deployed.**

The practical consequence for §7: `OUTSIDE_WRITE_GRANT` is a statement about the grant **as
declared** in `ava-govern-role.yaml:1630-1640`, and on this account **every** role is
outside it because it does not exist. The plan says so rather than implying reach it does
not have.

### 4.6 The two completeness ceilings

**Neither can be closed by the reads in §7, and both are published on the surface.**

1. **`iam:PassRole` is invisible.** **FILE** `ava-govern-role.yaml:1557-1561`: *"PassRole is
   the permission the IAM inventory gate CANNOT see, because boto3 never issues it as an API
   call — it is checked implicitly when Bedrock is handed a service role."* A principal that
   merely *passes* an invoking role to a service is undiscoverable by any call-site census
   or any log read.
2. **Latent capability dwarfs observed traffic.** **MEASURED** via one paginated
   `iam:GetAccountAuthorizationDetails` (Filter User+Role+LocalManagedPolicy+AWSManagedPolicy
   → 360 roles, 1 user, 301 policies): **124 of 360 roles hold an `Allow` covering
   `bedrock:InvokeModel`** (direct `bedrock:Invoke*`, `bedrock:*`, or `*`; only 6 get it
   solely via a bare `Action: "*"`). **Only 17 invoked anything in 30 days — so ~107 roles
   carry invoke capability no traffic-derived or fleet-derived list can see.** Families: 36
   `AmazonSageMakerBedrockModel*`, 12 `AmazonBedrockAgentCoreSDKRuntime-*`, 12
   `AvaAgentRuntime-*`, 6 `AgentCore-*`, 5 `BedrockKB*`, 4
   `AmazonBedrockExecutionRoleForKnowledgeBase_*`, ~30 `Amazon-Bedrock-IAM-Role-<timestamp>`
   one-offs, plus `Admin`, `AWSReservedSSO_AdministratorAccess_*`,
   `IsengardRole-DO-NOT-DELETE`, `gsautomation`, two `cdk-*-cfn-exec-role`s,
   `soc-agent-bedrock-role`, `DDQ-Agent-One-Role`, `AIOpsRole-*`.

> **OPEN ITEM FOR REVIEW.** Closing ceiling 2 needs an IAM capability enumeration, which
> needs `iam:GetAccountAuthorizationDetails` — **absent from `AVAGovernIAMRead`**. Adding it
> is a read-only grant and would turn the principal list from a traffic floor into a
> capability census. Deliberately **not** done here: it is a new grant and belongs to the
> review, not to a plan endpoint.

### 4.7 Region coverage of the evidence

**MEASURED 2026-11-03.** Bedrock invocation logging is enabled in **both us-east-1 and
us-west-2, writing to log groups of the identical name** `/aws/bedrock/model-invocations`
(us-east-1: 48,288,137 stored bytes, 120-day retention; us-west-2: 43,960,334 bytes, **no
retention**). Both configs name the same delivery role `AVABedrockInvocationLoggingRole`.
**us-west-2 is an actively-fed parallel substrate, not a stale leftover** — which sharpens
the region trap already in `CLAUDE.md`: a wrong-region read there returns plausible,
self-consistent, wrong numbers. Whether those bytes are distinct traffic or duplicates is
**UNKNOWN** and was not queried, per the no-us-west-2-numbers rule.

**us-east-2 has NO invocation logging at all.** `bedrock
get-model-invocation-logging-configuration --region us-east-2` returned **exit 0 with an
empty body** — a successful call reporting no configuration, **not** an AccessDenied. **Any
Bedrock invocation in us-east-2 is invisible to the evidence half of this design.** The
region-wildcarded Deny of §3.1.1 would still reach it; the measurement never would. That
asymmetry is in the safe direction and is stated in the plan's `scope_note`.

All three regions report `textDataDeliveryEnabled: false`, consistent with the 2026-10-24
content-capture change.

---

## 5. Plan → estimate → confirm → apply

**ALL FOUR PHASES ARE NOW BUILT.** This table read "Only the PLAN half is implemented",
with `estimate`, `confirm` and `apply` each marked **NOT BUILT**, until two commits in
November 2026: `ebae48c3` built the confirm/apply arm (and retired the
`apply_plan` → `NotImplementedError` stub the last column named), and the **2026-11-09**
stopped-traffic work built the last missing half of `estimate`. The state column is
corrected below rather than the row text, so what was designed is still legible next to
what was built.

| phase | what it does | state |
|---|---|---|
| **plan** | `GET /govern/enforcement/model-deny-plan?rule=…`. Read-only. Returns the denied models, the affected principals, the rendered document, and a deterministic `idempotency_key`. | **BUILT** (§7) |
| **estimate** | For each target role: a read-only `iam:SimulatePrincipalPolicy` for `iam:PutRolePolicy` on that role ARN (reusing `_simulate_put_role_policy`), producing the kill switch's four-state verdict per role — with **undetermined explicitly not meaning "not armable"**. Plus the measured live-traffic cost: how many invocations/day the Deny would stop, per model, from the same log read. | **BUILT.** `GET /govern/enforcement/model-deny-estimate`. The simulation half landed with `ebae48c3`; the live-traffic half 2026-11-09 — see §5.3 |
| **confirm** | Caller re-submits the `idempotency_key` from a plan it was shown, plus a non-trivial `reason` (the kill switch already enforces a reason, `govern_agent_killswitch.py` tests at :385). The server **recomputes the plan** and refuses if the key no longer matches — the estate changed under the plan. The kill switch's `_reconfirm_role_refusal` (:1024) is the existing precedent for exactly this. | **BUILT.** `apply()` recomputes the plan and compares the submitted key; a mismatch is `IDEMPOTENCY_MISMATCH` |
| **apply** | `iam:PutRolePolicy` per target role, best-effort per limb, partial results reported rather than rolled back. **`dry_run` defaults TRUE.** | **BUILT.** `POST /govern/enforcement/model-deny-apply`; `dry_run` defaults TRUE and is itself one of the nine refusals |

### 5.1 The idempotency key

**BUILT.** `plan_idempotency_key(rule, denied_model_ids, target_roles, policy_document)`
→ `"mdp-" + sha256(...)[:32]`, over a JSON payload with `sort_keys=True` and the inputs
**sorted and deduplicated**. The policy name is in the hash: two plans that deny the same
models under the same rule but write different inline policy names are different acts.

Sorting is load-bearing, not tidiness: the discovery reads run in a thread pool and arrive
in whatever order they finish, so hashing them unsorted would mint a new key for an
identical plan and defeat the purpose (mutation M9).

**The key is withheld entirely — `null` — whenever `plan_complete` is false.** It is the
handle an apply would key on, and an incomplete plan must not hand out one that looks ready
to use (mutation M8).

### 5.2 Why `apply` is absent rather than present-and-defaulted-off

The repo's convention for billable or irreversible acts is `apply: bool = False`
(**FILE** `govern_models.py:882-921`, the EOL-alarm planner). That is right for creating a
CloudWatch alarm. It is **not** right here, for the reason the user named: this act is
privilege-escalation adjacent, and the design is under review. A parameter that defaults to
false is still a working write path one query-string edit away. There is no parameter and no
path.

> **SUPERSEDED by `ebae48c3`.** The last two sentences — "There is no parameter and no
> path" — were true when written and are not now: `POST /govern/enforcement/model-deny-apply`
> exists and `ModelDenyApplyRequest.dry_run` is that parameter. What replaced the
> absence-as-safety argument is `apply_refusals`: nine conditions, each a REFUSAL rather
> than a warning, with `dry_run=True` among them so forgetting the flag cannot attach
> anything. The reasoning above is kept because it is why the default is TRUE here while
> the EOL-alarm planner's is FALSE.

### 5.3 The stopped-traffic estimate, and why it cost no new AWS call

**BUILT 2026-11-09.** `ApplyTargetEstimate.invocations_stopped` and
`ApplyEstimateResponse.invocations_stopped_total` were `None` on every target. The note
beside them said the count was *"not retained"* and that re-reading it would fire a second
billable Logs Insights query on a surface a reviewer is meant to open freely.

**The first half of that was wrong, and it is the whole reason this was cheap.**
`_PRINCIPAL_QUERY` has always been
`stats count(*) as cnt by modelId, identity.arn as caller` — the count was in every row
already, and the row loop in `_discover_from_logs` parsed `caller` and `modelId` and
dropped `cnt` on the floor. Retaining it added **no AWS call and no second query**. The
conclusion the stale note was defending still holds; only its premise was false.

The number is summed over the **denied** models only, not over everything a role invoked:
a role that called a denied model 100 times and a cleared model 5,000 times has 100
invocations stopped.

**Three honesty properties, each mutation-proven (20 mutations, 20 killed):**

| property | why | if violated |
|---|---|---|
| `null` means NOT MEASURED and **never** 0 | a role measured at **zero** invocations is the SAFEST role to apply to; a role whose log read failed is UNKNOWN | collapsing them publishes the safest possible verdict about a role that was never read |
| the **total is withheld** when ANY target is unknown | a sum over a partial read under-reports by an unknown amount *while looking complete* | an operator sizing the act reads a partial sum as the whole cost |
| a truncated or unnameable-model read is a **FLOOR** | the real number is `>=` the measured one | an exact-looking figure on a read that dropped rows |

`cnt` arrives as a **string**; an absent, non-numeric, negative, fractional or boolean cell
is UNKNOWN, not 0. `govern_invocations_service._to_int` returns **0** for those — correct
for a throughput total, exactly wrong for this — so this module parses its own, and a gate
asserts the contrast so a future "reuse the existing helper" fails loudly.

**MEASURED 2026-11-09, driving the shipped `_discover_from_logs` + `_partition_principals`
in-process against us-east-1, read-only:** 659 grouped rows → 13 roles, 20 (role, model)
pairs, **14,778 invocations retained**, 0 unparseable cells, not truncated (659 of a
1,000-row cap). Under the WIDEST possible deny set — every model observed — **8 of the 13
principals are `in_plan` and they account for 49 invocations between them.** The four
heaviest roles (9,540 / 4,559 / 600 / 29 = **99.7% of all measured traffic**) are all
EXCLUDED, which is consistent with §4.5: the write grant is not deployed, so most roles
report `OUTSIDE_WRITE_GRANT`.

> **This is the finding the field exists to surface.** The Deny, as plannable today, would
> stop ~0.3% of measured invocations. That is not an argument against the control; it is
> the blast radius being small *because enforcement cannot reach the principals that matter
> yet*. Before this field existed, the surface could not say either way.

**A gate hole this work found and closed, worth recording because it is the shape CLAUDE.md
warns about.** `truncated = len(rows) >= _START_QUERY_LIMIT` was pinned by **nothing**:
the only truncation test fed `truncated=True` *into the stubbed* `_discover_from_logs`, so
it proved what the plan DOES with truncation and never that truncation is noticed. Setting
that line to a flat `False` passed all 232 tests while silently disabling every floor flag,
the null-on-absence rule and the incompleteness reason. It is now parametrised **across**
the boundary (999 / 1,000 / 1,001), because `>=` vs `>` is a one-character error a single
1,000-row fixture cannot distinguish from correct.

---

## 6. Blast radius and rollback

### 6.1 What breaks

**Corrected 2026-12-08 — the tier-1 region in the invocation below is recorded as run, and
must NOT be copied for a re-run.** This measurement was driven with `AWS_REGION=us-east-2`,
which was believed at the time to be the control-plane region. It is not. **The deployed
control plane reads `us-east-1`** — measured 2026-12-07 from task definition
`ava-cp-dev-110193-task:28` (all 4 running tasks on that revision set `AWS_REGION=us-east-1`
and `AWS_DEFAULT_REGION=us-east-1`), second-hand here and **not independently re-verified**.
`us-east-2` is the local-compose region, pinned in `docker-compose.override.yaml`. Tier 2
(`GOVERN_AWS_REGION=us-east-1`) is unchanged and correct.

**What the wrong tier-1 value does and does not reach, verified by me 2026-12-08 by reading
the code rather than inferring it.** The service takes `settings.GOVERN_AWS_REGION or
settings.AWS_REGION` (`api/routes/govern_model_enforcement.py:157`), so with tier 2 set to
`us-east-1` its IAM and invocation-log reads resolved **us-east-1** regardless — the figures
in the table below are not a wrong-region artefact. A control-plane **table**, however,
resolves through `region_config.table_region()`, whose terminal fallback is `AWS_REGION`, so
any such read in this run would have hit the **us-east-2** copy — and the copies are
diverged: all 23 `fsi-control-plane-*` tables exist in both regions, `govern-operations` at
**51 items in us-east-1 against 31 in us-east-2** (measured 2026-12-07, also not re-verified
here). Re-run with `AWS_REGION=us-east-1` so both halves read what the deployed app reads.

**MEASURED BY ME 2026-11-03**, driving `build_plan` in-process against the live account with
`AWS_REGION=us-east-2 GOVERN_AWS_REGION=us-east-1` (read the correction above before copying
that pair):

| rule | denied | undecidable | denominator |
|---|---|---|---|
| `gate_verdict_fail` (default) | **1** (`anthropic.claude-opus-5`) | 0 | 133 spine rows |
| `no_recorded_approval` | **0** | **133** | 133 spine rows |

> **Two provenance corrections, because both of these are easy to restate wrongly.**
> (1) The figure "**134** models, 0 ever approved, `approvals_measured: true`" was
> **reported to me in the task brief as measured via `GET
> /api/v1/govern/models/onboarding`** (i.e. in the container). I did **not** independently
> reproduce it. My own in-process run measures **133** rows. The two differ by one and I
> have not established why — a sibling agent was concurrently changing the spine, so this
> may be a timing artefact rather than a disagreement. Do not treat either number as
> settled.
> (2) My run reports `approvals_measured: **false**`, not true, because a host process has
> no `APPROVAL_REQUESTS_TABLE_NAME` configured. **That is why `no_recorded_approval`
> returned 0 denied and 133 undecidable rather than denying the catalog** — and it is the
> single most important honesty property on this surface working live: the rule refused to
> deny 133 models on an approval store it could not read. In the container, where the store
> answers, this rule would select the unapproved set.

That contrast is also why the plan endpoint's **default rule is the narrowest**: a rendered
document is something a reader can copy, and a default that denied the catalog would be a
footgun.

**Plus, under every rule, the enforced-retirement arm** (§7.1.1). That arm's blast radius is
bounded by `funnel.decommissioned_in_use` and is the one part of the deny set where stopping
live traffic is the *intended* outcome rather than a cost: the traffic contradicts a recorded
decision to retire.

Per affected principal, in descending measured impact:

| if denied | what stops |
|---|---|
| `ai-trust-platform-api-lambda-role` | 9,563 invocations / 30d (47%). Also eval automation and hallucination eval. **Protected — never-deny.** |
| `Amazon-Bedrock-IAM-Role-20260209T092837` | 5,368 / 30d (26%). All model evaluation jobs. **Protected — never-deny.** |
| `AVAGovernModelEvalRole` | 4,559 / 30d. The gate itself. **Protected — never-deny.** |
| KnowledgeBase roles | 681 / 30d of `titan-embed-text-v2:0`. RAG retrieval stops; **embedding failures surface as empty retrieval, not as an error**, which is the slowest possible way to notice. |
| AgentCore runtime roles | 1–13 each. One role per agent in most cases, so containment is per-agent — which `AvaAgentRuntime-ava_strands_eval`'s own IAM description says is the intent. |

### 6.2 How you would know within minutes

**DESIGN.** Ordered by latency, fastest first:

1. **The Deny's own audit trail.** The kill switch already writes to the Govern audit log
   on every limb. An apply path must do the same, with the `idempotency_key` as the
   correlation id.
2. **CloudTrail `AccessDenied` on `InvokeModel`** — this is the direct signal and it is
   near-real-time. **MEASURED**: there are **0** existing Bedrock-invoke Denies in this
   account, so *any* `AccessDenied` with `errorCode: AccessDenied` on `bedrock:InvokeModel`
   after an apply is attributable to the apply with no baseline subtraction needed. That is
   a one-off property of being first, and it should be used while it holds.
3. **A drop in `/aws/bedrock/model-invocations` volume.** The baseline is measured: ~20,277
   / 30d, with 83% on one model family. A per-principal volume alarm is the honest detector;
   it needs the SNS topic the EOL-alarm planner already asks for.
4. **`/health/threadpool` and `/ping`** — not for the Deny, but because a Deny on the
   control plane's own path would present as a dead-looking backend, and `CLAUDE.md` records
   that `/ping` 200 + `/health` timeout means busy, not down.

### 6.3 The rollback sequence

**DESIGN. The ordering constraint is the whole point.**

> **A rollback that depends on the same credentials you may have just denied is not a
> rollback.** The undo is `iam:DeleteRolePolicy`. That is an **IAM** action, not a
> `bedrock` action, and it is granted in the *same statement* as `iam:PutRolePolicy`
> (**FILE** `ava-govern-role.yaml:1630-1634`). **So the undo survives any model Deny this
> design can write, by construction** — the Deny covers only four `bedrock:*` actions
> (§3.1) and deliberately excludes `iam:*` and `sts:*`.

The sequence, to be executed in order:

1. **Record the plan.** Keep the `idempotency_key` and the rendered document. Without the
   policy *name* the undo is a search; with it, it is one call per role. The name is fixed
   (`AvaModelGovernanceDeny`) precisely so this step cannot be got wrong.
2. **Verify the undo credential BEFORE applying, not after.** A read-only
   `iam:SimulatePrincipalPolicy` for `iam:DeleteRolePolicy` on every target role ARN. If any
   target simulates anything other than `allowed`, **do not apply to that role.** This is
   the step that makes the rest of the sequence a rollback rather than a hope, and it costs
   one read per role.
3. **Undo:** `iam:DeleteRolePolicy(RoleName=<role>, PolicyName="AvaModelGovernanceDeny")`
   per role. Idempotent in practice — the kill switch already *"treats an already absent
   policy as success"* (`test_disarm_treats_an_already_absent_policy_as_success`), and that
   behaviour should be reused rather than re-derived.
4. **Confirm removal by reading, not by assuming.** `iam:GetRolePolicy` for the fixed name
   on each role; `NoSuchEntity` is the success condition. A successful `DeleteRolePolicy`
   response is not evidence the effective permission returned.
5. **Confirm traffic resumed.** The same invocation read. **IAM is eventually consistent**,
   so an immediate retry failing is not evidence the rollback failed.

**The hole this leaves, stated plainly.** An inline policy on a role can be deleted by
anyone with `iam:DeleteRolePolicy` on that role — including the role's owner, who may not
be the governance team. **An IAM Deny is therefore a control the governed party can remove.**
That is not fixable within IAM in a single account; it is exactly what an SCP would fix
(§3.2), and it is the strongest argument for member accounts. In the meantime it is a
procedural control, and the design should not claim otherwise.

### 6.4 Pre-apply refusal conditions

**DESIGN.** An apply path must refuse, not warn, when any of these hold:

- `plan_complete` is false for any reason (§7.3)
- the `idempotency_key` does not match a freshly recomputed plan
- any target role fails the step-2 `DeleteRolePolicy` simulation
- any target role's policies grant `bedrock:CreateEvaluationJob` (§4.3 open item)
- any target role is the resolved `sts:GetCallerIdentity` principal
- `reason` is absent or trivial

---

## 7. What is implemented: the plan-only read

> **THE HEADING IS STALE, and the direction it is stale in matters.** This section was
> written when the plan was the ONLY thing implemented, so a reader trusting its title
> would conclude the surface cannot act. It can: since `ebae48c3` the service has
> `estimate_apply` and `apply`, and it *contains a write* (`iam:PutRolePolicy`).
>
> **The two file-table rows that said otherwise are now CORRECTED (2026-11-11)** — they
> claimed `apply_plan` raises and that the service has "no public method but `build_plan`",
> and both are quoted in place above the fixed table. This warning previously pointed at
> those rows as the stale thing; it now points only at the heading, which is kept because
> the plan read described below is still accurate on its own terms. See §5 for the
> four-phase state and §5.3 for the stopped-traffic estimate.

`GET /api/v1/govern/enforcement/model-deny-plan?rule=<rule>` — **VIEWER**, read-only.

VIEWER rather than OPERATOR deliberately: this is the artifact a reviewer needs *before*
deciding whether the act should exist, and gating it behind OPERATOR would keep it from the
people who most need the blast radius.

**Files:**

**CORRECTED 2026-11-11.** This table survived the header correction above with two false
cells, which is the same end-to-end contradiction that correction was written to fix. It
said `apply_plan` raises (it does not exist) and that the service has "No public method but
`build_plan`" (it has `estimate_apply` and `apply`). Quoted here rather than silently
rewritten, because this table is what a reader scans to learn what the module can do.

| path | role |
|---|---|
| `src/models/govern_model_enforcement.py` | Response models + the pure policy-document, rule and refusal logic. `apply_plan` no longer exists. |
| `src/services/govern_model_enforcement_service.py` | Discovery and composition. `build_plan` and `estimate_apply` are reads; `apply` is the one write, reaching `iam:PutRolePolicy`. |
| `src/api/routes/govern_model_enforcement.py` | The routes. `SINGLE_REGION`, same prefix as `govern_enforcement.py`. Two GETs plus the ADMIN-gated `POST /model-deny-apply`. |
| `tests/test_govern_model_enforcement_plan.py` | The plan and statement gates. |
| `tests/test_govern_model_enforcement_apply.py` | The refusal and apply gates. |

### 7.1 The rules

There is deliberately **no "all models" rule**. Each member tests a **measured** property.

| rule | selects | note |
|---|---|---|
| `gate_verdict_fail` **(default)** | `gate_verdict == "fail"` | Narrowest. `undecidable` and `not_evaluated` are **absences** of evidence, not adverse findings — a rule denying on them would fire hardest where least is known. |
| `no_recorded_approval` | `approved is False` | The approval store **answered** and holds nothing. Widest on this account. |
| `no_approval_or_gate_fail` | the union | |

`approved is None` means the approval read did not answer and is **never** a denial. **FILE**
`govern_model_onboarding_service.py:420` sets `approved = approvals.get(cid, False) if
approvals_measured else None`, which is exactly what makes a denial on `False` defensible
and a denial on `None` a fabrication.

### 7.1.1 Retired models (tombstones): the deny set is a UNION, not a filter

**FILE** `models/govern_model_onboarding.py:160-197`, verified directly. A
**DECOMMISSIONED** row is a model *we* deliberately retired, recorded in the decision store
with an actor, a date, a reason and an optional successor. The spine **retains** it as a row
so the population does not silently shrink when the model leaves the catalog, and it is
deliberately **out of `funnel.total`** — `population_rows == total + decommissioned` is
published and asserted there.

**The problem.** A tombstone carries `gate_verdict="not_evaluated"` and `approved`
False-or-None, so **every rule in §7.1 selects it**, and would attribute the denial to "no
recorded approval" when the truth is "we retired it on purpose, months ago". That conflates
two populations with opposite meanings inside one `models_denied` count and inflates the
apparent blast radius — the one number a reviewer anchors on when deciding whether to
approve this design.

**The decision: partition, do not filter.** Neither "exclude all tombstones" nor "include
them with a different label" is right, because of a case that must not be dropped: the
spine's new top-arm `blocking_reason` is **"DECOMMISSIONED BUT STILL IN PRODUCTION USE"** —
*a retirement nobody enforced*. That is the **single strongest enforcement case on this
account**: a recorded human decision to retire, measured live traffic contradicting it, and
no control in between. Excluding it to keep the deny set small would delete the best
argument for building this stage at all.

So the deny set is the **union of two arms**, published in `selection_describe` rather than
left to be discovered from the rows, and every row carries `selected_by` so the two
populations can never conflate:

| arm | fires when | `selected_by` |
|---|---|---|
| the stated rule | §7.1 | `rule` |
| **enforced retirement**, *unconditional* | `decommissioned is True` **AND** `in_use is True` | `enforced_retirement` |

**Why arm 2 overrides the rule rather than obeying it.** A retirement is a recorded
governance *decision*, with an actor and a date, in the decision store. That is strictly
stronger evidence than any evaluation verdict, so a rule *about evaluation evidence* has no
business suppressing it — under the narrow default `gate_verdict_fail` a tombstone's
`not_evaluated` verdict correctly clears, and the retirement must still be enforced. It
fires only when **both** limbs are measured `True`, so it can never deny on an unread field.

**Both driving fields are tri-state, so there are five outcomes and three of them are "we
cannot tell".** `retirement_disposition(decommissioned, in_use)`:

| `decommissioned` | `in_use` | disposition | effect |
|---|---|---|---|
| `True` | `True` | `DENY_STILL_IN_USE` | **DENIED**, own reason naming the date and actor |
| `True` | `False` | `EXCLUDED_NOT_IN_USE` | excluded, **reported** in `models_retired_excluded` |
| `True` | `None` | `EXCLUDED_USE_UNKNOWN` | excluded, reported, **and `plan_complete: false`** |
| `None` | any | `RETIREMENT_UNKNOWN` | rule applies on its own evidence; row flagged `retirement_status_unknown`, plan incomplete |
| `False` | any | `NOT_RETIRED` | rule applies normally |

> **`is True` / `is False`, never truthiness, and the bug runs in both directions.**
> Treating `decommissioned is None` as False would quietly put un-checked models in the
> deny set; treating it as True would quietly *remove* them, which is worse because it is
> invisible — a model vanishes from the blast radius with no row to notice. The same applies
> to `in_use`: a tombstone whose usage could not be read is **not** "retired and quiet", it
> is the one case that might be a live unenforced breach, so it gets its own member rather
> than being folded into either neighbour. Mutations **M22** and **M23** replace each
> tri-state read with a truthiness test; both go RED.

**Excluded tombstones are reported, not filtered** (mutation M25). A count of
retired-and-excluded models with the retirement evidence attached is what lets a reviewer see
the deny set is the *smallest correct* one rather than an unexplained subset — and the
`EXCLUDED_USE_UNKNOWN` rows are the ones they most need, because an unreadable usage field
is the only thing between them and a live unenforced retirement.

**New response fields:** `selection_describe`, `models_denied_by_rule`,
`models_denied_retired_in_use` (`null`, never 0, when either limb was unmeasured),
`models_retired_excluded[]`, `retirements_measured`, and `DeniedModel.selected_by` /
`.retirement_status_unknown` / `.decommissioned_at`.

**One denominator subtlety, published rather than left to collide.** `models_total` here is
the **whole population including tombstones**, which is *not* the spine's `funnel.total`.
The two differ by exactly the retired count. The field description says so.

### 7.2 What it publishes

- `enforced: false`, `attached: false`, and a `statement` — all **literal constants**, not
  computed. There is no input that can flip them (mutation M16).
- `models_denied[]` with the evidence that selected each one, `resource_arn`, and
  `denied_in_production`.
- `models_undecidable[]` — the rows the rule **could not judge**. This bucket is why a zero
  denial count is readable at all.
- `selection_describe`, `models_denied_by_rule`, `models_denied_retired_in_use`,
  `models_retired_excluded[]`, `retirements_measured`, and per row `selected_by` /
  `retirement_status_unknown` / `decommissioned_at` — the tombstone partition of §7.1.1.
- `models_total` — the denominator. `null`, never 0, when the spine did not answer.
- `models_in_use_denied` — the live-traffic blast radius. `null`, never 0, when the
  invocation read did not answer.
- `undenyable[]` — selected but not expressible as a foundation-model ARN, so **the document
  does not cover them**. Listed rather than dropped.
- `affected_principals[]` — each with `in_plan`, `exclusion_reason`, `exclusion_detail`,
  `within_write_grant`, `discovered_via`, and the models it was seen invoking. **An excluded
  principal is still returned**: "we found nothing there" and "we found something and left
  it out" is the difference a reviewer most needs (mutation M11).
- `principal_completeness: "floor"` and `principal_discovery_method` carrying both ceilings
  of §4.6 with their denominators.
- `policy_document` — the exact document, rendered verbatim, carrying no account id.
- `scope_note` — where the document's reach and the evidence's reach differ (§3.1.1,
  §3.1.2, §4.7).
- `plan_complete`, `plan_incomplete_reasons[]`, `idempotency_key`, `never_block[]`, and the
  `live` / `source` / `note` triple.

### 7.3 How it degrades

| failure | result |
|---|---|
| **Both discovery reads fail** | `affected_principals: null` — **UNKNOWN, never `[]`**. `[]` would read as "nothing would be affected", i.e. safe to apply. This is the single most dangerous fabrication available to this surface. |
| **Both answer, find nothing** | `affected_principals: []`. A real, measured finding, and distinguishable from the row above. The gate for this comes in a **pair** that crosses that branch. |
| **One half fails** | A list is returned, `plan_complete: false`, and the failing half is named. |
| Spine fails | every model number `null`; `models_measured: false` |
| Approval read fails | rows land in `models_undecidable`; nothing is denied on unmeasured evidence |
| Invocation read fails | `models_in_use_denied: null` |
| Principal query truncated at the 1,000-row `start_query` cap | `plan_complete: false`. A truncated list is **shorter** than reality, which **understates** the blast radius — the dangerous direction. **FILE** `govern_invocations_service.py:347-354` records this happening for real on this account: KB retrieval sessions are unique per call, and a `modelId × identity.arn` cross-tab is *more* exposed than either dimension alone. |
| Non-role callers seen | counted and reported as a coverage gap this control cannot close (§4.4) |
| Own identity unresolvable | `plan_complete: false` — it can no longer prove no target is its own |
| **Decision store did not answer** | `retirements_measured: false`; every denied row flagged `retirement_status_unknown`; `plan_complete: false`. The denials stand on their own measured evidence, but the **reasons** may be the wrong ones (§7.1.1) |
| **Tombstone with unreadable usage** | excluded, reported, `plan_complete: false`, and `models_denied_retired_in_use: null` — a 0 there would read as "no unenforced retirements" at the moment the surface lost the ability to see one |

**`plan_complete` aggregates all of the above, and `idempotency_key` is `null` whenever it
is false.**

### 7.4 Reuse, and the coupling it creates

The service calls two private helpers in sibling services:
`GovernInvocationsService._run_insights` (the backend's only Logs Insights poller) and
`govern_agent_killswitch_service._discover_fleet_roles` (its only paginated, budget-bounded
fleet enumerator). Re-implementing either would put a second throttle and retry policy on
the same log group and a second pagination loop on the same fleet APIs — and §3.3 records
why inheriting the *corrected* enumerator matters. The coupling is covered by
`test_the_reused_sibling_helpers_still_exist`, including a parity assertion on
`_START_QUERY_LIMIT`, so a rename or a cap change breaks a test rather than this surface.

---

## 8. What enforcement must never block

Rendered on the surface in `never_block[]`, derived from the code that actually excludes
principals rather than re-typed, so the two cannot drift.

1. **AVA's own reads.** A Deny on the control plane blinds every Govern surface that reads
   Bedrock — including the one that would show the operator what the Deny did. Note the
   measured nuance of §4.4: today this is structurally safe for the wrong reason.
2. **The eval probe path.** `AVAGovernModelEvalRole`, plus the two measured eval-bearing
   roles of §4.3. Denying any of them makes the control **self-sealing**.
3. **The undo path.** `iam:DeleteRolePolicy` must never require a credential the Deny could
   have affected. It does not (§6.3).
4. **AWS default service and service-linked roles.** AWS hands the same role to any future
   resource of that kind, so a Deny on one is a trap for a later deployment rather than a
   contained action — the same reasoning the kill switch records for
   `ARMABLE_ONLY_VIA_DEFAULT_SERVICE_ROLE`.

---

## 9. Mutation evidence

31 mutations applied one at a time, each with the gate re-run and the file restored. **29
RED. 2 GREEN, both explained and both covered by a third mutation.** Baseline and restored
tree both green at 110 tests.

| # | mutation | verdict |
|---|---|---|
| M1 | failed discovery returns `[]` instead of `None` | RED |
| M2 | an **unmeasured** approval is treated as a denial | RED |
| M3a | the redundant `"*" in mid` guard removed | **GREEN** — the char class still catches it |
| M3b | `_FM_ID_CHARS` widened to admit `*` | **GREEN** — the explicit guard still catches it |
| M3c | **both** wildcard guards removed together | RED — proves the gate is failable and the redundancy real |
| M4 | the write grant widened to `role/*` | RED |
| M5 | shortest never-deny prefix wins instead of longest | RED |
| M6 | `models_in_use_denied` computed even when unmeasured | RED |
| M7 | `denied_in_production` treats unmeasured as in production | RED |
| M8 | the idempotency key is minted for an incomplete plan | RED |
| M9 | the idempotency key hashes unsorted inputs | RED |
| M10 | truncation no longer marks the plan incomplete | RED |
| M11 | excluded principals dropped from the response | RED |
| M12 | a real `iam:PutRolePolicy` call added to the plan service | RED |
| M13 | `models_total` published as 0 from a failed spine | RED |
| M14 | the grant matcher uses `fnmatch` semantics | RED |
| M15 | a non-role caller identity returned instead of declined | RED |
| M16 | `enforced` defaults to `True` | RED |
| M17 | an unrenderable selection silently dropped from `undenyable` | RED |
| M18 | the two measured eval-bearing roles dropped from never-deny | RED |
| M19 | a non-role control-plane identity silently skipped | RED |
| M20 | the latent-capability ceiling dropped from the published method | RED |
| M21 | the census re-typed into a second string | RED |
| M22 | `decommissioned` read by truthiness, so `None` becomes not-retired | RED |
| M23 | `in_use` read by truthiness, so a tombstone with UNKNOWN usage reads as quiet | RED |
| M24 | tombstones dropped wholesale (the naive `continue`) | RED |
| M25 | excluded tombstones silently filtered instead of reported | RED |
| M26 | the retirement arm obeys the rule instead of overriding it | RED |
| M27 | a retirement denial attributed to the rule arm | RED |
| M28 | `models_denied_retired_in_use` computed from unmeasured reads | RED |
| M29 | an unknown tombstone status not flagged on the denied row | RED |

**M3a/M3b are the correct outcome, not a failure.** A wildcard is blocked by two
independent guards, each sufficient alone, so no single-line mutation can make the gate
fail — and M3c proves it fails when both go. The comment on `_FM_ID_CHARS` records all
three results, because an earlier version of that comment claimed one of the two guards was
"the line that stops a wildcard", which was half the truth.

**Two gates were genuinely unfailable when first written, and both were found only by
mutation:**

- `test_a_literal_bracket_in_a_role_name_is_not_treated_as_a_character_class` asserted
  against `within_write_grant`, where the five real patterns contain no brackets — so
  `fnmatch` and the correct matcher are indistinguishable and **M14 came back GREEN**.
  Rewritten to exercise `_pattern_matches` against a bracket-bearing *pattern*, which is the
  only place the behaviours differ.
- `test_the_latent_capability_ceiling_is_published` did a substring match for `"124"`, and
  **M20 came back GREEN twice** — first because a second hand-typed copy of the number
  lived in `NEVER_DENY_COMPLETENESS_NOTE`, then because the composed output still carried
  the census twice via two paths. The real fix was not a better assertion: it was
  **deduplicating the fact into `INVOKE_CAPABILITY_CENSUS` and asserting the count, not the
  membership.** A restated measurement makes its own gate unfailable. Two new gates now
  enforce the single-source property, and the first of them failed on its very first run by
  catching a third copy in a comment.

**One weak mutation was also caught and retargeted.** M29's first form added `exclude=True`
to the pydantic field rather than changing the logic, so it only affected serialisation
while the gate read the attribute directly — a mutation that goes GREEN because it does not
touch the branch is not evidence either way. Retargeted at the service's assignment, it goes
RED.

### 9.0 The stopped-traffic run, 2026-11-09 — 20 applied, 20 RED

Separate run for the §5.3 work. Baseline and restored tree both green; the driver reports a
mutation whose search string is not found exactly once as **NO-OP** rather than skipping it,
because a mutation that never applied looks identical to a surviving one.

| # | mutation | verdict |
|---|---|---|
| M1 | a failed log read coalesced to `0` instead of `None` | RED |
| M2 | a role **absent from a truncated read** coalesced to `0` | RED |
| M3 | an unparseable `cnt` for a **denied** model read as `0` | RED |
| M4 | `cnt ?? 0` in the row loop (the literal coalesce) | RED |
| M5 | a non-numeric `cnt` parsed as `0` | RED — 9 tests |
| M6 | the `bool` arm removed, so `True` becomes 1 invocation | RED |
| M7 | a negative `cnt` accepted | RED |
| M8 | **the total summed while one target is UNKNOWN** | RED — 4 tests |
| M9 | the estimate drops the plan's per-role count | RED |
| M10 | the estimate drops the computed total | RED |
| M11 | the per-role floor flag forced `False` | RED |
| M12 | the total floor flag forced `False` | RED |
| M13 | `invocations_floor` dropped off the principal response | RED |
| M14 | `invocations_stopped_is_floor` dropped off the estimate target | RED |
| M15 | the truncation FLOOR prose dropped from `plan_incomplete_reasons` | RED |
| M16 | **truncation detection removed entirely** (`truncated = False`) | **GREEN on the first run — see below**, RED after the gate was added |
| M17 | the unnameable-model collection dropped | RED |
| M18 | the count summed over ALL models, not just denied ones | RED |
| M19 | the superseded "not retained" claim restated in the live note | RED |
| M20 | the supersession marker deleted, the stale quote left behind | RED |

**M16 is the one worth reading.** It survived the first full run at 232 passing tests, and
it is the exact shape CLAUDE.md records: the only truncation test fed `truncated=True`
*into the stub*, so it gated what the plan DOES with truncation and never that truncation is
detected. Flattening the predicate silently disabled every floor flag, the
null-on-absence rule and the incompleteness reason at once — the gates for all three stayed
green because their fixtures injected the flag they were supposed to be proving. Closed with
a parametrised boundary pair at 999 / 1,000 / 1,001, since `>=` vs `>` is a one-character
error a single 1,000-row fixture cannot tell from correct.

M19 and M20 are the pair the house rule on corrections requires. A stale claim living in a
**comment** cannot be gated by absence — the fix must quote what it supersedes — so M20 is
caught by an **order** assertion (`index(marker) < index(stale)`), while M19, which lives in
a **rendered** response string, is caught by plain absence.

### 9.1 A shared gate this work broke, and the honest accounting

`tests/test_route_handler_census_is_current.py` pins a route-handler census written into
**five** files, and its own rule is explicit: *"Correcting the digits by hand is not a fix;
re-running the measurement is."* Adding the plan endpoint moved it.

**Re-derived with the gate's own predicate, 2026-11-03: `630 of 687` (was `627 of 684`).**
**My contribution is exactly +1** (one plain-`def` handler, measured by attributing the
census per file). The other **+2 are a sibling agent's** concurrent decommission-record
routes in `govern_models.py` and `approval_requests.py`.

All five sites were updated and the gate is green. **But this is a tree-global artefact that
three agents were editing concurrently, so it must be re-derived immediately before any
commit** — if another route lands between now and then, the number is stale and the gate
will be red again. Re-run `tests/test_route_handler_census_is_current.py`; its failure
message states both the stated and the measured pair.

---

## 10. Open items for review

| # | item | why it is not done here |
|---|---|---|
| 1 | **Give the control plane its own least-privilege role** instead of a mounted admin IAM user (§4.4). | Highest-value fix available, and not an enforcement change. |
| 2 | **Refuse any target whose policies grant `bedrock:CreateEvaluationJob`** instead of matching names (§4.3). | Belongs to the apply path. Needs no new permission. |
| 3 | **Add `iam:GetAccountAuthorizationDetails` to `AVAGovernIAMRead`** to turn the principal floor into a capability census (§4.6). | A new grant. The review should decide. |
| 4 | **Add an `Effect: Deny` backstop on `iam:PutRolePolicy` for `role/AVAGovern*`** to the CloudFormation template. **MEASURED**: the template contains **zero** `Effect: Deny` statements, so the self-lockout defence is an allow-list with no backstop — widening the Resource list to `role/*` to clear some future finding would silently remove it. A gate now fails if a Deny appears, which is the signal to update this row. | An infrastructure change outside the backend. |
| 5 | **Enable Bedrock invocation logging in us-east-2** (§4.7). | A governed-account configuration change. |
| 6 | **Decide what to do about the actively-fed us-west-2 log group** with no retention (§4.7). | Needs a human decision about whether that traffic is in scope. |
| 7 | **Migrate agents onto application inference profiles** so there is a taggable, per-application choke point (§3.5). | A migration, not an enforcement design. 0 of 20,277 invocations use one today. |
| 8 | Confirm the **default rule** should be `gate_verdict_fail` (§6.1). | A policy choice. |
| 9 | Confirm the **enforced-retirement arm should be unconditional** (§7.1.1) — it fires under every rule, so `rule` alone does not describe the deny set. The alternative is a fourth rule, which would hide the strongest case behind a non-default call. | A policy choice, and the one most worth a second opinion. |
| 10 | Decide whether a **retired-and-NOT-in-use** model should also have its grant withdrawn as hygiene (§7.1.1). Today it is excluded, because enforcement prevents and there is nothing to prevent. | A policy choice; a separate, lower-urgency action if wanted. |

---

## 10.1 Driven against the live account, read-only

**Corrected 2026-12-08 — same tier-1 correction as §6.1, and for the same reason.** The pair
below is recorded as run, not as the pair to re-use: tier 1 was set to `us-east-2`, and **the
deployed control plane reads `us-east-1`** (measured 2026-12-07 from task definition
`ava-cp-dev-110193-task:28`, all 4 running tasks on that revision setting
`AWS_REGION=us-east-1`; second-hand here and **not independently re-verified**). `us-east-2`
is the local-compose region, pinned in `docker-compose.override.yaml`. Tier 2 is unchanged.
Note what this does and does not touch: the 31 principals below come from IAM and the
invocation log, both of which this service resolves from `GOVERN_AWS_REGION or AWS_REGION`
(`api/routes/govern_model_enforcement.py:157`, read by me 2026-12-08) — i.e. `us-east-1`
here — so those counts are not a wrong-region artefact. The explicit-tiers guard being
described still works exactly as stated; it was simply asserting the wrong tier-1 value.

**MEASURED BY ME 2026-11-03.** `build_plan` run in-process with the region tiers set
explicitly (`AWS_REGION=us-east-2 GOVERN_AWS_REGION=us-east-1`), which the driver refuses to
run without — a `us-west-2` resolution exits 2 rather than producing plausible wrong numbers.

**31 principals discovered. 8 in plan, 23 excluded.** Every in-plan principal is an
`AmazonBedrockAgentCoreSDKRuntime-us-east-1-*` role, all with `within_write_grant: true`.
The exclusions break down as:

| exclusion | count | examples |
|---|---|---|
| `never_deny` | **3** | `AVAGovernModelEvalRole`, `Amazon-Bedrock-IAM-Role-20260209T092837`, `ai-trust-platform-api-lambda-role` |
| `outside_write_grant` | 19 | 11 × `AvaAgentRuntime-*`, 6 × `AgentCore-*`, 2 × `AmazonBedrockExecutionRoleForKnowledgeBase_*` |
| `default_service_role` | 1 | `AmazonBedrockAgentCoreHarnessDefaultServiceRole-pq9yn` (`within_write_grant: true` — excluded by **class**, not by reach) |

**All three eval-bearing roles of §4.3 are correctly excluded live.** That is the §4.3 fix
verified against the account rather than against a fixture, and it is the result that
matters most: before it, two of those three would have been in the plan.

Other live results, each the designed behaviour:

- `enforced: false`, `attached: false`, `idempotency_key: null`, `plan_complete: false`.
  **This row is a MEASUREMENT TAKEN BEFORE `d538cb32`, kept as such rather than restated.**
  `plan_complete: false` was the behaviour of the pre-fix guard, which counted measured
  coverage as a missing input; after the fix the same rule reports `plan_complete: true`
  with `coverage_gaps: 2`, and an `idempotency_key` **is** issued. `enforced`/`attached`
  read `false` both before the apply and after the revert, so those two are unchanged by
  the fix and are not evidence either way — see §11.
- `retirements_measured: false` — the decision store did not answer from a host process, so
  all 133 rows are flagged and the attribution caveat is published (§7.1.1).
- **8 invocation callers are not IAM roles** and are reported as a coverage gap a
  role-targeted Deny cannot reach. Note this is more than the single user of §4.4; the
  remainder are service principals.
- The rendered document for the default rule contains exactly one resource,
  `arn:aws:bedrock:*::foundation-model/anthropic.claude-opus-5`.
- **Zero 12-digit sequences in either response**, checked by regex over the serialised JSON.
  Masking holds against a live estate, including the `AmazonSageMaker…-<account>` shape that
  the masker's own docstring records having leaked before.

> **The `AvaAgentRuntime-*` result is worth a reviewer's attention.** Eleven agent roles
> whose own IAM descriptions say *"One role per agent so an IAM Deny contains this agent
> only"* are all `outside_write_grant` — the grant that would make that containment possible
> is the one §4.5 measured as **not deployed**. The design intent and the deployed reality
> disagree, and the plan surfaces it rather than implying reach it does not have.

---

## 11. Confirmation

**ALL THREE ORIGINAL BULLETS ARE NOW SUPERSEDED, and the first two were the dangerous ones
— a "Confirmation" section asserting that nothing was ever written, in a document a
reviewer reads as the audit record. Corrected 2026-11-12. The current state is: the write
HAS been performed, on nine roles, and then fully reverted. Nothing is attached now; that
is the outcome of a revert, not of abstention.**

The three superseded bullets are kept verbatim below rather than deleted, because each one
was true when written and the sequence is the evidence that this document's claims track
the code — which is exactly what failed between 2026-11-11 and today.

- ~~**No IAM policy, role policy, or SCP was created, attached, modified or deleted.**
  **Re-verified 2026-11-11**: the live plan reports `attached: false`, `enforced: false`.~~
  **SUPERSEDED 2026-11-12 — this is now FALSE as a historical statement.** On 2026-11-11
  (`d538cb32`) inline policy `AvaModelGovernanceDeny` was **created on nine IAM roles** via
  `iam:PutRolePolicy` and subsequently **deleted from all nine** via `iam:DeleteRolePolicy`.
  A throwaway policy denying a non-existent model was also created and deleted beforehand,
  to prove removal worked before the real write. The live plan still reports
  `attached: false`, `enforced: false` — and that remains accurate — but it is now the
  result of the revert, so it can no longer be cited as evidence that no write occurred.
  **Read the two clauses separately: "nothing is attached" is TRUE; "nothing was ever
  created" is FALSE.** Conflating them is what made this bullet wrong.
- ~~**No mutating AWS API was called** — the complete list of calls made is in §0.~~
  **SUPERSEDED 2026-11-12 — also FALSE now.** Two mutating APIs have been called from this
  module: `iam:PutRolePolicy` (`services/govern_model_enforcement_service.py:1329`) and
  `iam:DeleteRolePolicy` (the revert). §0's call list describes the **plan-only read** and
  is still correct for that path; it is not a statement about the apply path.
- ~~**No working apply path exists.** `apply_plan` raises `NotImplementedError` naming this
  document; the plan service has exactly one public method, `build_plan`, asserted by a
  gate; and a source-level gate fails on any mutating call form appearing in the three owned
  files (mutation M12).~~
  **SUPERSEDED 2026-11-11.** A working apply path exists:
  `POST /govern/enforcement/model-deny-apply` → `iam:PutRolePolicy` at
  `services/govern_model_enforcement_service.py:1329`. `apply_plan` was retired rather than
  implemented — `grep -rn "def apply_plan" backend/src/` finds no definition — so the
  `NotImplementedError` sentinel this bullet relied on is gone, and with it the
  single-public-method and no-mutating-call-form gates it cites.
  **AMENDED 2026-11-12:** this bullet's own correction then said *"The reason nothing is
  attached is now a REFUSAL, not an absence: `plan_complete` is false, so no
  `idempotency_key` is issued and the route refuses on `plan_incomplete`."* That held for
  about five hours. `d538cb32` split measured coverage out of `plan_complete`
  (`service:600-612`) and turned the self-sealing-role veto into a per-role exclusion
  (`service:1240-1243`), after which the plan completed, a key was issued, and the apply
  ran. So the sentence a reader needs is neither "absence" nor "refusal": **the control is
  built, proven, and currently unattached by choice.**

> **WHY THIS SECTION HAS BEEN WRONG TWICE, stated so the next author does not make it a
> third time.** Both failures were the same mechanism: a correction landed in the code and
> in one part of this file, and the part a reader reads first was left alone. The first time
> it was the §5 fix against this header; the second time it was `d538cb32` against these
> bullets. The lesson that generalises — and that this repo's briefing contract already
> states as rule 4 — is that **a status claim must be re-derived from the code, never
> carried forward.** Every assertion in this section now names the command or the
> `file:line` that produces it, so re-deriving it is a grep rather than a judgement.
