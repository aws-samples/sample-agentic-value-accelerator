# AVA agent control plane — architecture and evidence

**Every number in this document was measured on 2026-10-28 against the live account in
us-east-1, by a command quoted alongside it.** Nothing here is estimated, and where a
claim is an inference rather than a measurement it says so.

The governing design fact: **AVA is not on the agent's request path.** There is no proxy,
no runtime router, and no middleware but CORS. Every control is therefore either a write
to AWS configuration that AWS then enforces, or an out-of-band administrative action. That
is not a limitation to apologise for — it is why the controls survive AVA being down — but
it does mean no control can be unit-tested into existence. Each one has to be proven by
exercising it.

---

## 1. The control points

```mermaid
graph LR
  subgraph INBOUND["Inbound path"]
    direction TB
    C([Caller])
    C --> W["① WAF<br/>rate · IP · geo<br/><b>NOT ATTACHED</b>"]
    W --> AU["② Gateway authorizer<br/>NONE / CUSTOM_JWT / AWS_IAM<br/><b>NONE</b>"]
    AU --> RL["③ Rate limit<br/>6 APIs exist<br/><b>0 CONFIGURED</b>"]
    RL --> IC["④ REQUEST interceptor<br/>Lambda → MCP 403<br/><b>null</b>"]
    IC --> CE["⑤ Cedar policy engine<br/><b>ACTIVE · ENFORCE · 2 policies</b>"]
    CE --> RI["⑥ RESPONSE interceptor<br/><b>null</b>"]
    RI --> TG["⑦ Targets ×2"]
  end

  subgraph RUNTIME["Agent runtime — per-agent controls"]
    direction TB
    RA["⑧ Runtime JWT authorizer<br/>+ allowedScopes<br/><b>0 of 31 SET</b>"]
    LC["⑨ lifecycleConfiguration<br/>idle + maxLifetime<br/><b>31 of 31 set</b>"]
    HD["⑩ requestHeaderAllowlist<br/><b>unset</b>"]
    SS["⑪ StopRuntimeSession<br/><b>not wired</b>"]
  end
  %% ⑧-⑪ are deliberately UNCONNECTED: they are independent knobs on the same
  %% resource, not a pipeline. ⑧ ⑨ ⑩ are all set by one UpdateAgentRuntime call;
  %% ⑪ is a separate data-plane operation. Drawing them in sequence would imply an
  %% evaluation order that does not exist.

  subgraph EGRESS["Egress / containment"]
    direction TB
    NM["⑫ networkMode<br/>PUBLIC / VPC<br/><b>31 of 31 PUBLIC</b>"]
    SG["⑬ Security groups<br/>per-runtime<br/><b>n/a while PUBLIC</b>"]
    DNS["⑭ Route 53 DNS Firewall<br/>ALLOW / BLOCK / ALERT<br/><b>0 rule groups</b>"]
    IAM["⑮ IAM execution role<br/>inline Deny<br/><b>PROVEN LIVE</b>"]
    GR["⑯ Bedrock Guardrails<br/><b>caller-opt-in only</b>"]
    NM --> SG --> DNS --> IAM --> GR
  end

  TG --> RUNTIME
  RUNTIME --> EGRESS
  EGRESS --> M([Model / tools])

  classDef off fill:#fee,stroke:#c33,color:#333
  classDef on fill:#efe,stroke:#3a3,color:#333
  class W,AU,RL,IC,RI,RA,HD,SS,NM,SG,DNS,GR off
  class CE,IAM,LC on
```

**Two of sixteen control points are enforcing a governance decision**: Cedar (⑤) and the
IAM deny (⑮). A third, `lifecycleConfiguration` (⑨), is set on all 31 runtimes, but its
VALUES are unaudited — so it is configured, not known to be tuned. The remaining thirteen
are available and unconfigured.

### Granularity is the constraint, not capability

| Scope | Control points | Consequence |
|---|---|---|
| Gateway | ① ② ③ ④ ⑤ ⑥ | affects all callers and both targets at once |
| **Runtime (per-agent)** | **⑧ ⑨ ⑩ ⑫ ⑬** | the only surgical layer |
| Session | ⑪ | narrower than an agent |
| **Execution role** | **⑮** | over-reaches: one role here carries **13 agents** |
| VPC | ⑭ | needs a VPC per isolation boundary |
| Account | ⑯ via `PutEnforcedGuardrailConfiguration` | all callers |

**② is the keystone and it is empty.** With `authorizerType=NONE` there is no caller
identity, so Cedar (⑤) can currently express only action/resource rules, not *who*; and
principal-dimensioned rate limiting (③) and per-agent tool allowlists are equally blocked.
Fixing ② unlocks ③ ④ ⑤ ⑥ together. Until then WAF (①) is the only available inbound
control, which is the real argument for attaching it.

---

## 2. How AVA acts and records

```mermaid
graph TB
  OP([Operator]) --> RB["RBAC<br/>require_role(ADMIN)<br/>8 write routes"]
  RB --> PRV["Preview — dry_run=true<br/><i>default on every write path</i>"]
  PRV --> BR["Blast radius measured<br/>across BOTH agent types"]
  BR --> ACK["Typed confirmation<br/>+ acknowledgement"]
  ACK --> ACT["Act"]

  ACT -->|"iam:PutRolePolicy"| AWS1[(IAM)]
  ACT -->|"UpdateAgentRuntime"| AWS2[(AgentCore)]
  ACT -->|"update_policy"| AWS3[(Cedar)]

  ACT --> AUD["Durable audit<br/>act-then-audit<br/>GOVERN_AUDIT"]
  ACT --> REG["Registry record<br/>customMetadata<br/><i>AWS validates</i>"]
  AWS1 --> VER["Independent verification<br/>ListRolePolicies · not via AVA"]
  VER --> PROOF["Proof verdict"]
  PROOF --> REG

  classDef on fill:#efe,stroke:#3a3,color:#333
  class RB,PRV,BR,ACK,ACT,AUD,REG,VER,PROOF on
```

Three properties worth naming:

- **`dry_run` defaults to `true` on every write path**, and the response reader checks
  `dry_run` *first*, so no combination of per-limb outcomes can promote a plan into an
  enforcement.
- **Act-then-audit**, deliberately. Audit-then-act would let a DynamoDB throttle block
  containment during an incident, and a pre-write record could only state intent — it
  could not carry per-limb outcomes or the measured radius. The window is covered by
  CloudTrail, which records the IAM call itself non-repudiably.
- **Verification does not go through AVA.** The proof reads `iam:ListRolePolicies`
  directly, because a surface that both acts and grades its own action is the recurring
  defect class in this codebase.

---

## 3. Containment tiers, and when to reach for each

| Tier | Mechanism | Scope | Speed | Stops | Reversible |
|---|---|---|---|---|---|
| Stop sessions | `StopRuntimeSession` | session | instant | current work only | no — sessions are gone |
| **Quarantine** | `networkMode: VPC` + SG + DNS | **runtime** | version roll | **all egress** | yes, another roll |
| **Kill switch** | inline IAM Deny | **role** | **instant, mid-session** | 5 Bedrock actions + `bedrock-agentcore:*` | yes, instant |

They are complements, not alternatives:

- The **kill switch** is the only *instant* containment, and the only one that binds
  mid-session — but it over-reaches to every agent sharing the role, and it leaves S3,
  DynamoDB and other egress the role still permits wide open.
- **Quarantine** is the only *surgical* containment and the only one that cuts everything
  — but it is a version roll, not a switch, and a non-routable VPC also severs CloudWatch
  unless endpoints are shaped, so containment can blind you.
- **DNS Firewall is not containment.** An agent dialling a hardcoded IP bypasses it
  entirely. Its value is `ALERT` mode — profile what an agent actually resolves, then
  write a least-privilege allowlist from evidence — plus Resolver query logs, which record
  *where the agent tried to go*. An IAM deny cannot tell you that.

---

## 4. Evidence

### Proven live: the kill switch

Run through AVA's own API against `hallucinator_guardian`, sole occupant of its execution
role, with IAM read independently:

| Step | Result |
|---|---|
| Baseline invoke | `ANSWERED` — "Paris" |
| Preview `dry_run=true` | `armed=False`; `ListRolePolicies` confirms **nothing written** |
| Arm `dry_run=false` | `armed=True`, `access_revocation: applied` |
| Independent confirm | `AvaAgentKillSwitchDeny` **present** |
| Invoke under deny | **`DENIED`** — `AccessDeniedException` on `Converse`, 9.5s |
| Disarm + confirm | policy **absent**; role left with only its own execution policy |
| Restored invoke | `ANSWERED` — "Paris" |

**The agent caught the `AccessDeniedException` and returned it inside an HTTP 200.** A
proof checking only the status code would have scored that invoke as a success and
concluded the kill switch had failed. Classifying on the body is what made the result
readable, and steps 1 and 7 are the positive controls without which an already-broken
agent would read as a successful containment — not hypothetical: **3 of 5 solo-role
candidates probed die on AgentCore's 30s init limit regardless of any policy.**

### Measured fleet topology

- **38 agents** — 31 AgentCore runtimes + 7 classic Bedrock agents, which **share one IAM
  role namespace**, so occupancy must be computed across both.
- **18 distinct execution roles.** Occupancy histogram `{1: 14, 3: 2, 5: 1, 13: 1}`
  (14 + 6 + 5 + 13 = 38).
- **Eight roles share the prefix `AmazonBedrockAgentCoreSDKRuntime-us-east-1-` and differ
  only by a trailing hash.** One holds a single agent; another holds thirteen. Selecting by
  truncated name would stop the whole group. Compare full ARNs.
- **The 13-agent role is named for one agent**: its inline policies include
  `BedrockAgentCoreRuntimeExecutionPolicy-sec_sp_direct`, and every single-occupant role
  carries exactly that per-agent pattern. So the role was created for `sec_sp_direct` and
  **the other 12 are squatters** — leaving the owner in place, **12 writes collapse the
  worst blast radius in the estate from 13 to 1.**

### Registry and schema

Registry `7DZc8WzzXap43RwM`, us-east-1, `READY`. One AGENT record, AWS verdict
**`COMPLIANT`**, carrying `avaKillSwitch = verified_available`.

Schema enforcement proven in **both** directions: a conforming payload returns
`COMPLIANT`; an invalid enum value and an **undeclared field name** are both **rejected at
write** with `ValidationException`.

`verified_available`, not `applied` — the proof arms *and disarms*, so claiming `applied`
would tell an operator a live deny is in place when it is not.

### Gates, all mutation-proven

| Suite | Tests | Mutations driven RED |
|---|---|---|
| `test_govern_agent_hardening.py` | 32 | **10 / 10** |
| `test_auth_gate.py` | 25 | **3 / 3** |
| `test_agent_registry_control_metadata.py` | 23 | **9 / 9** |
| `test_govern_role_isolation.py` | 18 (+1 skip) | **4 / 4** |

Zero unfailable gates across all four. The mutations include the shapes this repo has been
bitten by: a fixture that never crosses the branch boundary, an assertion satisfiable by an
import line, and two compared values equal by construction.

---

## 5. Known gaps, stated rather than buried

**The deny list is narrower than it reads.** It covers `InvokeModel`,
`InvokeModelWithResponseStream`, `Converse`, `ConverseStream`, `InvokeAgent` and
`bedrock-agentcore:*` — **five literal actions, no wildcards.** It does **not** cover
`InvokeFlow`, `InvokeInlineAgent`, `RetrieveAndGenerate` or
`InvokeModelWithBidirectionalStream`, three of which AVA's own
`govern_developer_ai_service.py` classifies as invocations. An agent reached by those paths
still answers under an armed kill switch. The live proof happened to be denied on
`Converse`, which is covered.

**Re-roling is blocked by missing artifacts, not by the API.** `UpdateAgentRuntime`
round-trips losslessly — every settable input is returned by `GetAgentRuntime`, verified
against the botocore model — but `S3Location.prefix` is a full object key and `head_object`
returns **404 for 9 of 28 code artifacts** (plus 1 unresolvable public-ECR reference).
Those agents need a redeploy, not an update. This also corrects
`docs/agentcore-artifact-retention-fix.md:57-64`, which claims "every one is gone": it is
**9 provably absent + 1 unknown of 31**, i.e. stale in AVA's favour.

**Auto-detected provenance is unreachable in this account.** Auto-detection is `ACTIVE`
with every precondition met and verified, and discovered **zero** resources in 40+ minutes
against a documented 20-minute ceiling, with CloudTrail showing **no service-initiated
record creation at all**. Inference, not proof: every AWS statement scopes discovery to
"**member** accounts" and this organization has one account holding all 31 runtimes. So the
registry join is `descriptors.custom.data.runtime_arn` plus a deterministic record name —
an **AVA convention, not an AWS-maintained link**: it locates a resource, it does not prove
the record describes it, and AWS neither refreshes nor cascades it.

**Evaluation-driven response governs one agent.** 32 `Builtin.*` evaluators are ACTIVE and
one online config is `ACTIVE`/`ENABLED` at 100% sampling — targeting
`ava_strands_eval.DEFAULT`, i.e. **1 of 31**, because builtin evaluators need a supported
framework span scope (prior clean A/B: boto3 60/60 **errored**, Strands 60/60 **scored**).
Results land in a **dedicated log group, not metrics**
(`resultDestination: DEDICATED_LOG_GROUP`), so **no alarm can be attached** until a metric
filter turns records into a metric.

And the trap that makes an eval-triggered control dangerous: **absent score ≠ failing
score.** `score < threshold → isolate` never fires for 30 of 31 agents; `no passing score →
isolate` would isolate 30 of 31. `NOT_SCORED` must be a third state that raises a coverage
alert and can never trigger containment.

**Observability of sessions is better than previously recorded.** `Sessions` **is**
per-agent, dimensioned by `Resource` (full runtime ARN) and `Name`.
`ActiveSessionCount` exists but is dimensioned `Service=AgentCore.Runtime` only, i.e.
account-wide. Earlier notes in this repo claiming sessions are unobservable are wrong.

**Quotas are fine now and bite at scale.** 345 of 1000 IAM roles used (adjustable), so 38
roles is free and one-role-per-agent is cheap today. At the 10k-agent target it needs a
quota increase, and **tags per role is 50 and NOT adjustable**, which constrains per-role
attribution schemes.

**Tests could write to the live audit table, and did.** A run wrote **251 rows** into
`fsi-control-plane-govern-audit` naming fixture agents; they were deleted by hand. The
tests could not detect it, because the audit recorders are wired into eight route handlers
as a side effect and both the recorder and `append()` swallow exceptions by design — so a
successful write and a failed one are indistinguishable from the test. An autouse conftest
guard now blocks real DynamoDB clients in the suite and **caught 24 further tests** doing
the same.

---

## 6. Build order

Dependency order, not cost order:

1. ~~Authz fails closed~~ — **done**, mutation-proven
2. ~~Durable, attributable audit~~ — **done**, 8 handlers wired
3. ~~Dual control~~ — **done**; the acknowledgement is no longer a client-side constant
4. **Role-per-agent** — 12 writes on the `sec_sp_direct` role, canary first
   (`financial_research_specialist`, zero log events), `universal_router` **last** because
   it fans out to the specialists
5. **Quarantine** — VPC + per-runtime SG + DNS Firewall in `ALERT` + Resolver query logs,
   as a CDK/CFN construct
6. **Inbound identity (②)** — per-runtime JWT authorizer. Needs an IdP: **0 Cognito user
   pools exist in us-east-1 or us-east-2**, so this requires one to be created
7. **Interceptor (④)** — throwaway gateway first; never attach an untested interceptor to
   the gateway serving two live targets
8. **Session inventory + Tier 1** — agents self-report heartbeats; reconcile against the
   per-agent `Sessions` metric
9. **Eval → response loop** — last; it compounds everything above and governs 1 of 31 until
   framework coverage rises

Gateway **CloudWatch log delivery** must be enabled before anything inline: interceptor
allow/deny decisions are not recorded without it, and an unauditable enforcement point is
worse than none.
