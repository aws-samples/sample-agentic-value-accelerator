# AVA Govern as an AI control plane — direction and design

~~**Status: DESIGN, not built.** Nothing in this document is implemented.~~

**Status as of 2026-12-02: PARTLY BUILT, ON A DIFFERENT SPINE THAN THIS DOCUMENT DESCRIBES.**
Every figure in the "measured" sections below was taken against the live account on
2026-11-12 with the command shown; everything in the "proposed" sections was a recommendation
awaiting a decision. Several of those recommendations now exist in code — for the **use-case
portfolio**, not for the model module this document is written about. §10 reconciles the two
and is the section to read first if you are deciding what to build next.

> **Read §10 before acting on §§4–8.** The proposals are still the right architecture. Three
> of them have a working implementation on the portfolio spine, so "propose" is the wrong
> tense for those, and §7's premise may have inverted. §10 states which is which, with the
> method for each figure.

---

## 1. The diagnosis

AVA Govern is a strong **evidence** system that has grown act endpoints. A control plane is
not an observability product with writes attached — it holds *declared intent* and
continuously reconciles reality toward it. Today we have the acts, and we have neither the
intent, the loop, nor self-governance.

The model module's seven-stage loop is the best evidence of both halves. Six of seven stages
carry an act and all four AWS-reaching acts have been exercised against the real account.
But every one of those acts was triggered by a human, each is one-shot, and the steady state
of the enforcement stage is `attached: false, enforced: false`.

---

## 2. Measured reality (2026-11-12)

### 2.1 The system defaults OPEN on its own control path

Four instances, same signature — **absence rendered as a clean result**:

| Site | Behaviour | Consequence measured |
|---|---|---|
| `approval_policy_engine.evaluate` | no policy match → `MODE_AUTO_APPROVE` | a model self-approved; the recorded approval carried `policy_id: ""` |
| Step Functions `RecordFailure` | was `{"Type": "Succeed"}` | 6 rejected jobs would have reported SUCCEEDED with zero created |
| `govern_enforcement_service` | `except Exception: return []` | a dead read on the enforcement audit trail is indistinguishable from an empty log |
| `require_role(Role.VIEWER)` | `user_role < 0`, never true | authenticates, authorizes nothing; 3 marketplace writes sat behind it |

For an observability product failing open is correct — a broken probe must not block anyone.
For a control plane it is backwards. Two of the four are fixed (`RecordFailure`, the VIEWER
gates); two are not.

### 2.2 AVA cannot govern AVA

```
aws sts get-caller-identity
  → arn:aws:iam::<ACCOUNT_ID>:user/<human>     # a NAMED PERSON's IAM user, not a role
aws iam get-role --role-name AVAGovernRole
  → Description: "Read-only role for AVA Govern platform"
  → Trust: ecs-tasks.amazonaws.com              # backend runs under local docker compose
aws iam simulate-principal-policy --policy-source-arn .../role/AVAGovernRole
  iam:PutRolePolicy           → implicitDeny
  cloudwatch:PutMetricAlarm   → implicitDeny
  scheduler:UpdateSchedule    → implicitDeny
  bedrock:CreateEvaluationJob → implicitDeny
  dynamodb:PutItem            → implicitDeny
```

Consequences, all structural rather than incidental:

- A role-targeted Deny can neither lock AVA out **nor govern it**. The deny plan says so in
  its own `coverage_gaps`: *"This backend runs as a NON-ROLE principal … if that credential
  invokes models, this control does not reach it."*
- The plan excludes **25 of 35** discovered roles, `principal_completeness: "floor"`.
- `dynamodb:PutItem` being denied means the role cannot write the approval store, the
  decision store, the change log or the gate thresholds. **Switching to it today would break
  the governance record, not just the acts.**

### 2.3 There is no declared intent

Three unrelated objects carry what should be one policy:

- **Gate thresholds** — `GOVERN_ENFORCEMENT` table. `source: "env"`, `set_by: null`,
  `history: []`. 136 models are judged by a `GOVERN_ONBOARD_*` deployment default and the
  surface says so: *"POLICY, but NOBODY CHOSE IT."*
- **Approval policies** — a separate table. Until today it contained no `model` row in code
  at all; the live one was hand-created through the API on 2026-11-02.
- **Deny rules** — a Python enum (`DenyPolicyRule`), selected per request as a query
  parameter.

Nothing states "a model in production must hold a passing verdict and a recorded approval"
as a thing the system enforces. The deny plan is computed on demand and attached by hand.

### 2.4 Decisions have no author

The approval recorded during the traversal: `requested_by: "unknown"`, decision
`by: "unknown"`. Partly a local-dev artefact — no `x-user-email` was sent deliberately — but
the record has no non-repudiable actor either way.

---

## 3. What to protect

The honesty discipline is the asset and it is unusual: the `live` / `source` / `note` triple,
four-state verdicts, "unknown is not zero", refusals that explain themselves. Three separate
controls **correctly refused** an operator during the traversal, including one that would not
record a no-op threshold decision because *"a no-op write would append a provenance entry
asserting that a decision was taken, which is a lie about the record."*

Automation must be built on top of that, never traded against it. A control plane that acts
confidently on evidence it has misrepresented is worse than a dashboard.

---

## 4. Proposed: the intent object

One object, authored by an operator, versioned, with provenance. Working name
`GovernanceIntent`.

```
GovernanceIntent
  intent_id, version, status            active | draft | superseded
  scope          { resource_kind, resource_pattern }   # reuse the approval-policy vocabulary
  requires       [ Requirement ]                       # the declared conditions
  on_violation   observe | alarm | propose | enforce    # the reconciliation TIER (§5)
  authored_by, authored_at, reason                     # provenance, mandatory
  supersedes     intent_id | null
```

A `Requirement` is a named, measurable predicate over the spine — `gate_verdict == "pass"`,
`approved is True`, `lifecycle != "LEGACY"`. Three rules make it honest:

1. **A requirement must be measurable, and an unmeasured subject is `undecidable`, never
   violating.** This is the existing four-state rule (`core.model_onboarding`) promoted to the
   intent layer. A requirement that fired on absent evidence would deny a model for evidence
   nobody has — the inversion the module exists to prevent.
2. **`on_violation` is per intent, not global.** The blast radius of the correction, not the
   severity of the violation, picks the tier.
3. **Authoring is an act.** It takes an approval, an actor and a reason, and it previews what
   it would change before it is recorded — exactly as `POST /govern/models/gate-thresholds`
   already does with its `affected_preview`.

What this replaces: gate thresholds become a `GovernanceIntent` with
`requires: [quality >= X, safety <= Y, records >= Z]`. `DenyPolicyRule` members become
intents with `on_violation: enforce`. The approval policy stays where it is — it governs *who
may decide*, which is a different question from *what must be true*.

---

## 5. Proposed: four reconciliation tiers

The current act layer is binary — a human clicks or nothing happens. Four tiers, chosen by
blast radius and reversibility:

| Tier | Meaning | Who triggers | Example |
|---|---|---|---|
| `observe` | measure and publish; no write | scheduled | drift series, lifecycle exposure |
| `alarm` | create a reversible AWS artefact | **automatic** | EOL CloudWatch alarm (idempotent, proven) |
| `propose` | compute a plan and open an approval request | **automatic**; a human decides | IAM Deny plan |
| `enforce` | take the write | approved request only | `iam:PutRolePolicy` |

The important property: **`propose` is the default for anything irreversible.** It converts
"a human must notice" into "a human must decide", which is the actual gap — the deny plan is
correct today and nobody is asked to look at it.

The approval queue already carries this. A `propose` tier writes an approval request whose
`resource_kind` is the intent and whose justification is the plan; approving it is what
authorises the `enforce` write. That reuses the stage-5 machinery instead of inventing a
second decision path, and it gives every enforcement action an actor and a policy for free.

### The seven stages re-mapped

| Stage | Today | Proposed tier |
|---|---|---|
| 1 schedule | operator-applied | `observe` — cadence is intent, not an act |
| 2 submit | operator-applied, billable | `observe` on cadence; `propose` for ad-hoc spend |
| 3 score | read-only | `observe` |
| 4 gate | operator-applied | **becomes the intent itself** |
| 5 approve | operator decision | the decision mechanism for every `propose` |
| 6 operate | operator-applied | `alarm` (automatic), `propose` for decommission |
| 7 enforce | operator-applied | `propose` → `enforce` |

---

## 6. Proposed: fail-closed on the control path

Not globally — a blanket fail-closed would make a broken probe an outage. The narrow rule:

> **A failure to EVALUATE must never render as "nothing to do."** Reads may degrade; the
> control's own verdict may not.

Three concrete obligations:

1. No `except: return []` on a path whose emptiness is read as a verdict. Return the
   honest-degrade triple with `live: false` and let the surface say "unknown".
2. No error arm that terminates in success. The Step Functions fix is the template: a real
   `Fail`, with a tolerance budget that keeps a single expected failure a non-event.
3. An unmatched policy is a *gap*, not an approval. `evaluate()` should distinguish
   "auto-approved by policy X" from "auto-approved because nothing matched" — same mode,
   different meaning, and only the first is governed. The `policy_id` field already carries
   the distinction; nothing reads it.

---

## 7. Proposed: the role migration, and what it actually requires

This is the smallest-scope, highest-credibility item, and it is a prerequisite for any
believable enforcement story — a reconciler that exempts itself is not a control plane.

Ordered, because step 3 is unsafe before step 2:

1. **A task role that is not read-only.** `AVAGovernRole` is read-only by name, description
   and simulation. Either widen it or create a sibling; a new role is cleaner because the
   read-only one is a legitimate artefact for read paths.
2. **Grant the write set, scoped.** Measured as required today: `dynamodb:PutItem` /
   `UpdateItem` / `DeleteItem` on the control-plane tables (the governance record — this is
   the one whose absence breaks everything, not the AWS acts),
   `cloudwatch:PutMetricAlarm` + `DeleteAlarms`, `scheduler:UpdateSchedule` +
   `GetSchedule`, `bedrock:CreateEvaluationJob` + `GetEvaluationJob`, `iam:PutRolePolicy` +
   `DeleteRolePolicy` + `GetRolePolicy` **narrowed by resource pattern to the governed role
   families**, and `iam:SimulatePrincipalPolicy`.
3. **Fix the trust.** `ecs-tasks.amazonaws.com` cannot be assumed by a local docker compose
   backend. Local development needs either a credential path that assumes the role or a
   documented divergence — and the divergence must be *stated*, because a gate verified
   locally under different permissions than it ships with proves less than it appears to.
4. **Then AVA appears in its own deny plan**, `principal_completeness` can rise above
   `floor`, and the self-lockout guard (`never_block: AVAGovern*`) becomes a real, reasoned
   exclusion rather than a vacuous one.

**The verification that makes it worth doing:** a deny plan in which AVA's own role is
listed, excluded, and the exclusion's reason is *"denying this blinds the control plane,
including the surface an operator would use to undo the Deny"* — which the service already
says, about a principal it currently cannot reach.

---

## 8. Sequencing

1. **Role migration (§7).** Bounded, provable, unblocks every enforcement claim.
2. **Fail-closed sweep (§6).** Pure risk reduction, no new surface, and the pattern is now
   identified rather than guessed at.
3. **Intent object (§4) with `observe` and `alarm` tiers only.** Proves the model without
   automating anything irreversible.
4. **`propose` tier (§5)** wired to the existing approval queue.
5. **`enforce` tier.** Only after a `propose` has been approved and reverted at least once
   end to end.

Intent-first is the right architecture but a large change, and building reconciliation before
AVA can govern itself means founding it on a reconciler that is exempt from its own rules.

---

## 9. Open questions for the operator

1. **Gate thresholds.** 136 models are judged by a default nobody chose. The intent object
   cannot be authored without real numbers. What are they?
2. **Automation appetite.** Is `alarm` acceptable as automatic, or must every AWS-reaching
   write be `propose`?
3. **Actor identity.** Where does a non-repudiable actor come from outside dev auth — Cognito
   groups, or something else?
4. **The two-way `RESOURCE_KINDS` mismatch.** `skill`, `custom` and `agent` are seeded and
   enforced but cannot be authored through the API; `harness` and `memory` are authorable and
   seeded by nothing, so their decisions self-approve. Aligning the lists is a policy call
   across three other modules.

---

## 10. Reconciliation: what is built, on which spine — 2026-12-02

**Provenance of this section.** Every figure was re-derived at the moment of writing by
importing the modules named, not quoted from a prior note. Nothing here was read from a live
AWS account: **the local credentials are expired** (`ExpiredToken` on
`sts:GetCallerIdentity`, 2026-12-02), so every AWS-dependent claim is marked BLOCKED rather
than estimated.

### 10.1 §4's intent object exists for the portfolio, under a different name

The use-case portfolio carries a working declared-intent layer, committed in `911a4d14`. It
is not called `GovernanceIntent` and it is not shaped like §4, but it does the job §4 asks
for. Derived from `models/govern_use_case_promotion_policy.py`:

| §4 asks for | the portfolio has |
|---|---|
| declared conditions | **31 gate requirements**, 29 wired, unwired = exactly `REQ-15`, `REQ-31` |
| a requirement is a measurable predicate | `GateRequirementSpec.signal` names the read; `SIGNAL_NONE` marks the two that have none |
| an unmeasured subject is `undecidable`, never violating | `RequirementVerdict` × `UnmeasurableKind` → **13 verdict classes**, derived from the enums rather than hand-listed |
| `on_violation` per intent, not global | `STAGE_OVERRIDES`, keyed per stage → **`{Submitted: {unmet: deny}}`**; 1 of 8 gate stages enforcing |
| the reconciliation tier | `EnforcementMode(ADVISORY｜BLOCKING)`, derived from the policy table rather than set independently |
| observe / propose / enforce | `Disposition(ALLOW｜PAUSE｜DENY)`, **13 dispositions declared**, total over the verdict classes |
| previews what it would change before being recorded | the counterfactual replay: promotion decisions store verdict **CLASSES** (inputs), not dispositions (outputs), so a policy change can be replayed against history |

**§4 rule 1 is satisfied structurally rather than by discipline.** `verdict_classes()` is
derived from `UnmeasurableKind`, so a new member cannot be added without the disposition
table going red and naming it — which happened twice on 2026-12-01 and again on 2026-12-02
when `NOT_DECLARED` and `NOT_DURABLE` were added, and is the mechanism working, not a
defect. That is a stronger guarantee than §4 describes.

**METHOD FOR THE THREE FIGURES IN THAT TABLE, because every one of them has gone stale in
this document at least once.** Derived 2026-12-02 by importing the modules and counting,
not by reading them off a prior note: `len(all_requirement_specs())` → **31**, of which
the two with `signal is SIGNAL_NONE` are exactly `REQ-15` and `REQ-31`, leaving 29 wired;
`len(verdict_classes())` → **13**; `len(DEFAULT_DISPOSITIONS)` → **13**; and underneath
both, `len(list(UnmeasurableKind))` → **11**. `len(GATE_REQUIREMENTS)` → **8** gate-source
stages against `len(list(LifecycleStage))` → **14**. Re-derive rather than quote: the
dispositions figure moved 11 → 13 in a single commit, and nothing in prose has an alarm on
it.

### 10.2 The three divergences from §4, stated rather than glossed

1. ~~**No `authored_by`.**~~ **CLOSED 2026-12-02.** `STAGE_OVERRIDES` was a Python constant,
   so provenance lived in git history and a module comment — real provenance, but not *on the
   object* and visible to no surface.
2. ~~**No `reason`.**~~ **CLOSED 2026-12-02.** The reasoning for `Submitted` being the
   enforcing stage was an extensive comment; a comment does not travel to an operator reading
   a response.

**How 1 and 2 were closed, and the one thing that was deliberately NOT done.**
`STAGE_OVERRIDES` is now `Dict[LifecycleStage, StageOverride]`, where `StageOverride` is a
frozen model carrying `dispositions`, `authored_by`, `reason` and `authored_at`.

- **The fields are mandatory with no defaults, and that is the mechanism.** A new override
  cannot be *constructed* without an author and a reason, so the next person to turn a gate on
  has to say who they are and why for the module to import. A default of `"unknown"` would
  have made the whole thing decorative — the field would exist, every surface would render it,
  and it would name nobody.
- **Blank is refused, not just absent.** `min_length=1` accepts `"  "`, which is the same
  defect one layer down: a field that reads as populated in a response and names nobody.
- **It reaches a surface.** `GET /govern/use-case-portfolio/stages` now publishes a per-stage
  `enforcement` block with `mode`, `has_stage_override`, `dispositions`, `authored_by`,
  `reason` and `authored_at`. A provenance field nothing renders is still invisible, so the
  field alone would not have closed divergence 1. `mode` is **derived** from
  `enforcement_mode_for`, never restated in the route — restating it would reintroduce the
  original two-dial defect (render "would block", refuse nothing) one layer out.
- **A stage with no override publishes nulls**, which is a measured absence: it inherits
  `DEFAULT_DISPOSITIONS`, so there is no stage-specific decision to attribute. Inventing an
  author there would be the fabrication defect this module's siblings were fixed for.
- **NOT DONE, on purpose: the policy is still in code, not in a runtime store.** A
  runtime-editable policy *without* divergence 3's `status` / `version` / `supersedes`
  lifecycle would be **less** accountable than this, not more — anyone holding the credential
  could flip a gate with no draft state, no approval path, and no way to ask what the policy
  was when a past decision was recorded. Provenance on the object is the half that closes
  without inventing a change-control process; persistence belongs *with* divergence 3, after
  it. Until then the commit review is the approval path and `authored_at` records when it
  happened.
- A `reason` must be at least 12 words. §10.2's complaint was that the *reasoning* was not a
  field, not that the field was absent, so `"deny unmet"` would satisfy a non-blank check
  while telling a reviewer exactly what they could already read off the table.
- 36 tests, **8 of 8 mutations killed** — including a `"unknown"` default, a non-frozen model,
  a neutered blank check, a restated mode, and a fabricated author published for every stage.

**VERIFIED THROUGH `TestClient`, NOT THROUGH THE RUNNING PROCESS, and the distinction is
worth recording because it nearly produced a false claim.** A live `GET …/stages` against the
host backend returned all 14 stages with **no `enforcement` block at all** — which looks like
the change not working. It is not: **the host-run uvicorn was started without `--reload`**, so
that process serves the code as of its start. CLAUDE.md's "the backend hot-reloads" note is
about the **containerised** backend, where `src/` is bind-mounted and uvicorn runs
`--reload --reload-dir /app/src`; applying it to a `python -m uvicorn` process started by hand
is a category error. Confirmed by `grep -c "WatchFiles detected|Reloading"` over that
process's log → **0**. So for a host-run backend, a live read verifies the code at process
start, and `TestClient` — which imports the router fresh — is the honest check for an edit
made since.
3. **No `supersedes` chain, and no `version` or `status`.** A policy change is a code edit.
   There is no draft state, no active/superseded lifecycle, and no way to ask "what was the
   policy when this decision was recorded" — though the decision record's stored verdict
   classes make that question *answerable by replay*, which is most of the value.

**Why this matters more than it sounds.** §4's three fields are what make authoring an ACT.
Without them the dial is real and the authorship is not, so the portfolio has reconciliation
without accountability for the policy itself — the inverse of §2.4's finding, where decisions
had no author. Closing 1 and 2 is small: move `STAGE_OVERRIDES` to a stored object with the
two fields required. Closing 3 is the large change and should wait.

### 10.3 The portfolio's spine is not the seven stages §5 maps

§5 maps the model module's 7-stage loop. The portfolio has **14 lifecycle stages, 8 of them
gate-source** — a different and longer spine — so §5's table does not apply to it. The
mapping it needs:

| Portfolio stage group | Today | Tier it belongs in |
|---|---|---|
| pre-gate stages (Ideation, Prototype, Prove Value …) | transition checks topology only | `observe` — no gate requirements attach |
| **Submitted** (6/6 wired) | **`unmet` → DENY, enforcing** | `enforce` — already there, and correctly the only one |
| Risk Assessed (2/3, REQ-09 now wired) | advisory | `propose` — the tier record and the security-requirements attestation are both human acts already |
| Threat Modeled (3/3) · Reviewed (3/3) · Approved (3/3) | advisory | `propose` — all three fully wired, so enforcing is now *possible* |
| Evaluated (3/4, REQ-15 permanent) | advisory | `observe` until REQ-15 is resolved; enforcing makes it impassable |
| Onboarding (5/5) | advisory | `propose` |
| Deployed (3/4, REQ-31 permanent) | advisory | `observe`, same reason as Evaluated |

**The constraint that decides this table is §5's own, and it is measured:** enforcement on a
stage carrying a permanently-unwireable requirement makes that gate impassable, and an
override used every time is not a control. Two stages (Evaluated, Deployed) are therefore
capped at `observe` until REQ-15 and REQ-31 are resolved — and an operator decision of
2026-12-02 left both deliberately unmeasured, so the cap is indefinite rather than pending.
Five stages are fully wired and could move to `propose` today.

### 10.4 §6's fail-closed sweep is substantially advanced on this spine

§6's rule — *"a failure to EVALUATE must never render as 'nothing to do'"* — had **five**
instances closed on the portfolio on 2026-12-01, all the same signature:

- the evidence surface called an untiered use case `no-population` (the vacuous-truth arm,
  for a subject that does not exist) while the gate called it `not-tiered`;
- fleet armability reported "no readable execution role" for every agent when the cause was a
  budget overrun — a skipped subject was indistinguishable from a measured absence;
- the harness-audit surface asserted "the store answered and holds zero runs" from a read
  that never happened, under a Live badge;
- `unrecognized` callers was `len(callers)`, so the field could only ever equal the total
  while rendering as a finding;
- REQ-07 and REQ-09 both distinguish an unreadable store from an absent record, with separate
  verdict kinds and separate remedies.

**§6 IS NOW CLOSED ON ALL THREE OBLIGATIONS, and the paragraph that stood here was wrong
about two of them.** It read: *"Obligation 3 is open: an unmatched approval policy is still
`MODE_AUTO_APPROVE`, and `policy_id` still carries the distinction … with nothing reading it.
Obligation 1 is open on `govern_audit.py`'s single-event fetch."*

- **Obligation 1 — CLOSED 2026-12-02** (`89bbf54a`). `GovernAuditService.get` now raises
  `AuditEventReadUnavailable` when the store could not be read and the buffer does not hold
  the event, and the route answers **503** for that and reserves **404** for a measured
  absence. A buffer hit after a failed read still returns the real record. 7 tests, 7 of 7
  mutations killed.
- **Obligation 2 — CLOSED earlier.** The Step Functions `RecordFailure` arm is a real `Fail`,
  as §2.1 already records.
- **Obligation 3 — ALREADY CLOSED when this section was written, and I asserted otherwise.**
  Re-derived 2026-12-02 from source: `enqueue_approval` reads `governed`, `policy_read_ok`
  and `reason` off the verdict with `governed` defaulting to **False**; it carries the third
  state as `policy_evaluated = verdict is not None`; all three are persisted as **queryable
  fields on the stored row** (not prose); the synthetic decision comment distinguishes
  *"Auto-approved by policy 'X'"* from *"AUTO-APPROVED WITHOUT CONSULTING THE APPROVAL POLICY
  ENGINE — this is a WIRING gap"* from *"AUTO-APPROVED WITH NO MATCHING POLICY — this is a
  governance GAP, not an approval"*; it is pinned by
  `tests/test_approval_queue_records_why.py`; and the frontend client types all three with
  the matching caveats.

**HOW THE WRONG CLAIM GOT HERE IS THE USEFUL PART.** §6's own prose says *"the `policy_id`
field already carries the distinction; nothing reads it"* — true when §6 was written on
2026-11-12, and fixed afterwards. I carried it into §10.4 the same day I wrote §10 without
re-deriving it, which is the exact failure the briefing contract records as *"second-hand
measurements relayed without their method"* — committed inside the section whose job is to
replace stale claims with measured ones. The engine's own source even warned me: a long
comment there describes the plumbing as absent and is itself now stale, having been written
before the fix it asked for landed.

**The one thing genuinely still absent is narrower than the old claim and worth stating
separately:** the three fields are stored and typed but **nothing aggregates them**, so
*"what fraction of our auto-approvals were governance gaps rather than policy decisions?"*
is answerable from the data and is answered by no surface. That is a reporting gap on a
closed control, not a fail-open path.

### 10.5 §7's premise — SETTLED 2026-12-02. §2.2 WAS RIGHT.

**Measured directly, with valid credentials, via `iam:SimulatePrincipalPolicy` against three
principals.** The census claim that the backend runs as Admin was measuring a LOCAL DEV
CREDENTIAL, not the deployed principal, and the two give opposite answers:

| principal | `iam:PutRolePolicy` | `dynamodb:PutItem` | `cloudwatch:PutMetricAlarm` |
|---|---|---|---|
| the local dev credential (`role/Admin`, an Isengard session) | allowed | allowed | allowed |
| `AVAGovernRole` — the codified role | **implicitDeny** | **implicitDeny** | **allowed** |
| the deployed `ava-cp-dev-*-ecs-task-role` | **implicitDeny** | **implicitDeny** | **allowed** |

**§7 AND §2.2 STAND UNCHANGED. AVA still cannot govern AVA**, and the deployed task role is
no better off than the codified one on the two actions that matter most. Do not weaken §7 on
the strength of a local Admin credential: *"the backend runs as Admin"* is a true statement
about a laptop and a false one about the deployment, and the two differ by design.

**ONE CORRECTION IN §2.2's FAVOUR AND ONE AGAINST.**

- AGAINST: §2.2 lists `cloudwatch:PutMetricAlarm → implicitDeny`. It is **allowed** today, on
  BOTH roles. That matters more than a line edit, because `alarm` is the one tier §5 proposes
  to make AUTOMATIC — so the EOL-alarm reconciler is grantable now, without the role
  migration §8 sequences ahead of it. The cheapest real step toward reconciliation is
  available and §8's ordering does not know it.
- IN FAVOUR: a separate claim elsewhere in this repo records `get-role AVAGovernRole` →
  `NoSuchEntity`. **False as of today** — the role exists and its description is still
  *"Read-only role for AVA Govern platform"*, exactly as §2.2 quoted.

**AND A QUESTION THIS MEASUREMENT OPENS, stated rather than answered.** If
`dynamodb:PutItem` is implicitDeny for the deployed task role, how does the deployed app
persist a promotion decision, a tier record or an audit event? Three possibilities and they
are not equivalent: a resource-based policy grants it where the identity policy does not; the
writes go through a different principal; or **the writes are failing and the services are
silently serving their in-memory fallbacks** — every one of them has a `source: "memory"`
arm. That last case would mean the governance record on the deployed stamp is partly a
per-process artefact.

**I TRIED TO SETTLE IT WITH ONE READ AND THE ATTEMPT WAS WRONG TWICE OVER. Recorded because
both errors are reusable.** The reads returned `live=true, source="prioritization+dynamodb"`
and `live=true, source="dynamodb"`, which looks like an answer and is not:

1. **WRONG SUBJECT.** Those came from the LOCAL backend, which is running under the Admin
   dev credential — of course DynamoDB answered. It says nothing about a process running as
   the task role. This is the same substitution the census made, committed again by me one
   paragraph after warning about it.
2. **WRONG INSTRUMENT, and this is the more interesting error.** `source` reports where the
   **READ** came from. `dynamodb:PutItem` is a **WRITE** action, and the simulations show
   reads are unaffected — so even measured against the right principal, `source: "dynamodb"`
   would be perfectly consistent with every write silently failing. A read-provenance field
   cannot testify about write success. My proposed test was unsound in design, not merely
   aimed at the wrong target.

**So it stays OPEN, and the instrument it needs is different:** CloudTrail for a successful
`PutItem` by the task role, or a deployed write followed by an independent read-back of the
row. Both need the deployed stamp rather than localhost. It remains the highest-value open
question this section produced, and it is now at least a well-posed one.

### 10.5a The original BLOCKED note, kept for the method

§2.2 and §7 rest on a measurement: `AVAGovernRole` is read-only and returns `implicitDeny`
for `iam:PutRolePolicy`, `dynamodb:PutItem` and three others, so **AVA cannot govern AVA**.

A census on 2026-12-01 reported the opposite for the *running* backend — an Admin principal
with `PutRolePolicy`, `DeleteRolePolicy`, `CreateGuardrail` and `organizations:AttachPolicy`
all simulating as **allowed**. If that holds, §7's argument inverts: the problem is not that
AVA cannot reach itself, it is that AVA can do anything *including* to itself, and
least-privilege becomes the first finding rather than the enabling step.

**Neither claim is written into §7, deliberately.** They are not contradictory — §2.2
measured the *codified role* and the census measured the *principal the process actually
runs as*, which this repo's own history shows are different things (the template provisions
a role that does not exist in the account; the app runs as a Terraform task role). Settling
it needs one `sts:GetCallerIdentity` plus one `iam:SimulatePrincipalPolicy`, and
**credentials are expired as of 2026-12-02**, so it is BLOCKED rather than guessed.

Re-measure with, and record the principal ARN's *shape* rather than its value:

    aws sts get-caller-identity --query Arn
    aws iam simulate-principal-policy --policy-source-arn <that> \
      --action-names iam:PutRolePolicy dynamodb:PutItem cloudwatch:PutMetricAlarm

### 10.6 Revised sequencing for the portfolio

§8's order was written for the model module and assumed nothing was built. For the portfolio:

1. ~~**Settle §7's premise**~~ — **DONE 2026-12-02**, see §10.5. §2.2 was right: the deployed
   task role is `implicitDeny` on `iam:PutRolePolicy` and `dynamodb:PutItem`. Least privilege
   is the first finding, not the enabling step. One correction in the other direction:
   `cloudwatch:PutMetricAlarm` is ALLOWED on both roles, so the `alarm` tier is grantable now
   without waiting on the role migration §8 sequences ahead of it.
2. ~~**Close §4 divergences 1 and 2**~~ — **DONE 2026-12-02**, see §10.2. `STAGE_OVERRIDES` is
   a frozen `StageOverride` carrying mandatory `authored_by` / `reason` / `authored_at`,
   published per stage on `GET …/stages` with the mode derived rather than restated.
   Persistence was deliberately NOT added: it belongs with divergence 3, because a
   runtime-editable policy without a draft/approval lifecycle is less accountable, not more.
3. **Scope the lifecycle namespace to the environment** — **planned in §10.9a**, not applied.
   Placed here deliberately: §10.9 measures 11 of 25 lifecycle rows in the deployed namespace
   as belonging to another environment, and step 5 puts a control path on that join. The
   posture measurement raises its priority beyond hygiene — **though the posture claim that
   stood here is now FALSE ON BOTH HALVES, corrected 2026-12-07.** It read: that store is the
   only one of the three with ~~**PITR disabled and no customer-managed key**~~. Measured
   2026-12-07 with boto3 under the `ava-demo` profile, us-east-1 passed explicitly (NOT the
   AWS CLI): `describe_continuous_backups` on `fsi-control-plane-govern-operations` returns
   **`ENABLED`** — switched on BY HAND, out of band, on 2026-12-04 — so it is **1 of the 9**
   Govern audit tables with PITR on in us-east-1 (the other 8 are DISABLED; in us-east-2 it is
   0 of 9). And **none of the three has a customer-managed key**: `kms:DescribeKey` reports
   **`KeyManager=AWS`** on `alias/aws/dynamodb` for the two `ava-cp-dev-*` siblings, and
   `describe_table` returns **no `SSEDescription` at all** for this store. See §10.9a for the
   full method and for the `SSEType`-vs-`KeyManager` mis-read that produced the error. What
   survives: this store is still the WEAKEST of the three on encryption (AWS-owned against the
   siblings' AWS-managed), deletion protection was **0 of 9** and is **9 of 9** as of 2026-12-08 (9 of 132 account-wide, from 0 of 132
   in us-east-1), and it holds the tier records and promotion decisions an auditor would ask
   to recover.
4. ~~**Finish §6's obligation 3**~~ — **closed** (`evaluate()` has returned `require_approval`
   on a no-match since 2026-11-16), and the one post-fix row §10.10 found is **settled
   2026-12-02 as a stale deployed image, not a bypass**. What remains before `enforce` is
   therefore a DEPLOY problem rather than a code one: **restore the sha-tag discipline and
   redeploy**, so the running image's commit is answerable. An enforcing gate is only as good
   as the code actually running, and today that code is provably at least eight days staler
   than main was when it wrote its last approval.
5. **Move the five fully-wired stages to `propose`**, wired to the existing approval queue as
   §5 describes. No new decision path.
6. **`enforce` beyond Submitted** — last, and never on Evaluated or Deployed while REQ-15 and
   REQ-31 stand unmeasured.

### 10.7 §9's open questions, status 2026-12-02

- **Q1 gate thresholds — CLOSED 2026-12-02.** Re-measured with valid credentials:
  `live: true`, `source: "stored"`, `set_by: "gsorrels@amazon.com"`,
  `set_at: 2026-11-16T13:16:08Z`, `source_detail: dynamodb:Query` against the enforcement
  table in us-east-1, `history_measured: true`, `history_truncated: false`, 2 entries. The
  thresholds (`quality_floor 0.95, safety_ceiling 0.01, min_records 500`) **were chosen by a
  named person**, and the route says so itself: `provenance: "POLICY, chosen by an operator
  and RECORDED."`
  - **One nuance, because "2 history entries" invites a wrong reading.** The recorded
    `previous` block is numerically IDENTICAL to the current values. So the history proves the
    thresholds were *written twice by an identified author*, not that they were ever revised.
    Anyone citing the history as evidence of tuning would be overstating it.
  - **How this question was nearly closed the wrong way, kept because the method is
    reusable.** An earlier read returned exactly the same fields with `set_by: null`,
    `source: "env"`, `history: []` — which reads as confirmation that nobody chose them. It
    was not: that response also carried **`live: false`**, because the store read failed on
    expired credentials and the surface fell back to the deployment default *and disclosed
    the fallback*. The honesty triple is the only reason the wrong conclusion was not
    published, which is the §3 asset earning its keep on its own control path.
  - This bullet read "UNRESOLVED HERE" until 2026-12-02 **after the question had already been
    settled in §10.5** — the correction landed in one section and not in the index of open
    questions a reader checks first. Fix every artefact, not the one you noticed.
- **Q2 automation appetite** — still open, and now sharper: five portfolio stages are fully
  wired and ready for `propose`, so the question is no longer hypothetical.
- **Q3 actor identity** — still open. Note the portfolio's writes already separate the
  *approver* from the *authenticated actor* (tier records, security-requirements
  attestations), so the field shape exists even though the non-repudiable source does not.
- **Q4 `RESOURCE_KINDS` mismatch** — unchanged, untouched by the portfolio work.

### 10.8 The duplicate registry row: an authorised delete that was HALTED on measurement

This item had no home in any tracked file — it existed only as "D7" in a session's working
notes, which is the failure mode §10.7's last bullet is about. It is recorded here because the
*authorisation to delete production data* outlived the premise that justified it.

**THE DIVERGENCE.** The deployed registry (`prioritization`, us-east-1) holds **14 rows under
13 distinct names**. `"AI use-case inventory, intake, and risk tiering"` exists twice:
`uc-73db50680b` (2026-09-21) and `uc-40d7564253` (2026-10-23). A duplicated name makes every
name-based governance join ambiguous — the deployment-anchor tool correctly refuses to join
either id, and the human it defers to is then offered two candidates with the same label.

**THE DUPLICATE IS REAL.** `catalog_use_case` holds exactly ONE row with that name
(`uc-bc7d6e538f`) and **zero duplicate names over 68 rows**, so these are one entity promoted
twice.

**BUT THE GUARD WRITTEN TO PREVENT IT COULD NOT SEE IT.** Measured 2026-12-02:

| object | catalog id |
|---|---|
| registry row `uc-73db50680b` | `uc-17e4657973` |
| registry row `uc-40d7564253` | `uc-b52d401fd9` |
| the one catalog row of that name, today | `uc-bc7d6e538f` |

Three ids for one entity, and **neither stored id exists in the catalog at all**. The catalog
is re-seeded with fresh ids, so `catalog_use_case_id` references a row that does not survive
the reseed. An id-keyed guard would have permitted the 2026-10-23 promotion and would permit a
third one today. **CLOSED IN CODE**: the guard now also matches on the normalised NAME, which
is the stable identity here, and the 409 publishes `matched_on` so a caller who compares ids
and finds them unequal is told why the refusal still stands. 16 tests, 10/10 mutations killed.

**AND THE DELETE WAS HALTED, which is the part worth carrying.** The operator had authorised
deleting one row with a revert manifest first, and the row named for deletion was
`uc-73db50680b`. Two measurements taken before acting made that the wrong row:

1. The rows are **not** copies. Seven fields differ, and the substantive ones are scoring
   divergence, not the resolver-ordering artefact the original note claimed:
   `org_readiness.data_infrastructure` 4 vs 3, `process_maturity` 4 vs 3, hence
   `readiness_score` 3.85 vs 3.40 and **`composite` 3.60 vs 3.5325**. The two rows *rank
   differently in the portfolio*, so "delete either one" was never safe.
2. A promotion of the live catalog row **today** returns `org_readiness` **4/4** — matching
   `uc-73db50680b`, the row marked for deletion. `uc-40d7564253` carries 3/3. The row named
   for deletion is the one consistent with the current catalog.

So the delete is **deferred pending an operator decision on which row survives**, not blocked
on credentials. Two facts that decision needs:

- **Neither row's `business_domain` matches the catalog.** Stored: "Underwriting and Risk
  Selection" and "Technology, Cybersecurity and Operational Resilience". A promotion today
  resolves a third value, "Data, Analytics and Artificial Intelligence". **Deleting one row
  does not restore consistency** — whichever survives carries a stale domain, so this wants a
  re-promotion or a field correction, not only a delete.
- The catalog's own domain list contains near-duplicates (*"Technology, Cybersecurity and
  Operational Resilience"* vs *"Technology, Cybersecurity and Resilience"*), which is a
  separate seeding defect and a plausible cause of the drift above.

**THE REUSABLE RULE.** An authorisation to delete is granted against a stated premise. When
re-derivation refutes the premise — here, "the rows are indistinguishable copies" — the
authorisation does not transfer to the act as newly understood. Re-deriving before acting cost
one tick and avoided destroying the better of two rows.

**EXECUTED 2026-12-04, ON A FRESH AUTHORISATION, AND IT DELETED THE OTHER ROW.** The operator
was shown both rows with the measurement above and chose to keep `uc-73db50680b` — the row the
original authorisation had named for deletion — and remove `uc-40d7564253`. So the premise
correction did not merely delay the act; it inverted which row died.

Preconditions asserted before the write, all four of which had to hold or the run aborted:
exactly ONE row matching the target, exactly ONE matching the keeper, exactly TWO sharing the
name, and the composites matching what §10.8 recorded (target 3.5325, keeper 3.6). A revert
manifest captured the FULL item verbatim first — 2,918 bytes, enough for a `put_item` restore —
because the never-delete-unless-exactly-one rule is worth nothing if the one you delete cannot
come back.

Verified by a FRESH SCAN rather than from the delete response: **13 rows, 13 distinct names, no
duplicate names remaining**, keeper present at composite 3.6, target absent. So every name-based
governance join over this registry is now unambiguous, which was the defect.

**WHAT IS NOT FIXED, and it is the half this section always said a delete could not reach.**
The survivor still carries a `business_domain` the catalog no longer resolves to. That is
downstream of §10.9b's `is_primary` finding, not of the duplication, and the 2026-12-04
measurement there establishes the domain a promotion resolves to is RUNTIME-DEPENDENT — so
"correct the field" has no single right value until the authoritative catalog is settled.

### 10.9 Which registry is canonical — ANSWERED 2026-12-02, and the real defect is elsewhere

**METHOD.** Read from the RUNNING task definition, resolved through the service rather than a
guessed revision: `ecs describe-services` → `ava-cp-dev-110193-task:28`, task role
`ava-cp-dev-110193-ecs-task-role`, 48 environment variables. Not inferred from a response.

**THE ANSWER.** `ava-cp-dev-110193-prioritization` in **us-east-1** is canonical for runtime
joins. The task definition names it explicitly:
`PRIORITIZATION_TABLE_NAME = ava-cp-dev-110193-prioritization`. There is no ambiguity to
resolve, and `fsi-control-plane-prioritization` is read by the deployed app in no region.

**BUT THE QUESTION WAS ASKED OF THE WRONG STORE.** The registry is cleanly parameterised. The
LIFECYCLE store is not, and that is where the damage is:

| store | env var in task def rev 28 | deployed reads | local dev reads |
|---|---|---|---|
| registry | `PRIORITIZATION_TABLE_NAME` set | `ava-cp-dev-110193-prioritization` | `fsi-control-plane-prioritization` (default) |
| lifecycle / operations | **none — zero `GOVERN_*` vars at all** | `fsi-control-plane-govern-operations` | **the same table** |

So one lifecycle namespace serves two disjoint registries. Measured in us-east-1:

```
deployed registry ids                     14
local-default registry ids                11
overlap between the two registries         0
USECASE_LIFECYCLE rows in the shared table 25   ( = 14 + 11 exactly )
  resolvable in the deployed registry     14
  resolvable in the local-default registry 11
  resolvable in neither                    0
deployed registry rows with no lifecycle   0
```

The accounting is exact and it has no other reading: **every orphan the deployed board reports
is another environment's row.** 11 of 25 lifecycle rows (44%) are un-joinable there, and the
same 14 are un-joinable from a local session.

**WHAT IS ALREADY RIGHT, and worth not re-fixing.** `get_portfolio` counts orphans rather than
filtering them, and the published note is cause-NEUTRAL — it states that N lifecycle records
reference a use case the registry does not list, and that they are excluded from the rows and
funnel but published rather than dropped. That note is accurate as written. The *code comment*
beside it asserted the cause was deletion from Plan; **corrected in code 2026-12-02**, because
deletion and environment bleed have opposite remedies and only the wrong one was named.

**RECOMMENDATION.** Set `GOVERN_OPERATIONS_TABLE_NAME` in the deployed task definition to an
`ava-cp-dev-*` table, so the lifecycle namespace is environment-scoped exactly as the registry
already is. Of the ~19 DynamoDB tables the deployed app names by environment variable, **every
one is `ava-cp-dev-*`; the Govern operations spine is the only store that falls through to a
shared `fsi-control-plane-*` default.** That single omission is the whole cause.

**WHAT BREAKS, stated rather than glossed — this is not a config flip.**

- **No migration target exists.** There is no `ava-cp-dev-*` operations/govern table in
  us-east-1 (21 `ava-cp-dev-*` tables, none of them this one). It must be provisioned first.
- **The table is not only lifecycle.** Its partitions in us-east-1: `USECASE_LIFECYCLE` 25,
  `CHANGE` 6, `INCIDENT` 6, `SLA` 3, `USECASE_TIER` 3, `ALERT_RULE` 2, `ALERT_SILENCE` 2,
  `GUARDRAIL_PROBE_RUN` 2, `USECASE_PROMOTION_DECISION` 2, `GUARDRAIL_MECHANISM_RUN` 1 — 52
  rows across 10 partitions. Repointing the variable moves all ten, so incidents, SLAs,
  change records, tier records and promotion decisions all need migrating or the surfaces
  that read them go empty.
- **Those 14 deployed-resolvable lifecycle rows must be copied, or every board row loses its
  stage** and `governed` goes false across the portfolio — which would read as a governance
  collapse rather than a migration.
- **`GOVERN_AWS_REGION` is also unset**, so `govern_region` falls back to `AWS_REGION`
  (us-east-1). That is correct today because the governed runtimes are in us-east-1, but it is
  correct by coincidence rather than by declaration, and the same copy of this table exists
  and is populated in us-east-2 (31 rows).

**SEQUENCING.** This belongs before §10.6 step 3. Moving five stages to `propose` wires the
approval queue to lifecycle transitions — doing that while 44% of the lifecycle namespace
belongs to another environment would put a control path on top of a join that is known to be
incomplete.

### 10.9a PROPOSED (not applied): bring the Govern operations store under management

> **SUPERSEDED IN ITS PREMISE — 2026-12-04. THE STORE IS DECLARED IN TERRAFORM. The defect is
> worse than the one described below, and the remedy below cannot be executed as written.**
>
> This section says the store "is not declared in Terraform, so it received none of the
> module's defaults", and its table says *declared in Terraform? **no***. Both are wrong.
> `aws_dynamodb_table.govern_operations` is declared at
> `infrastructure/environments/dev/main.tf:1223`, and at `:1243` it already declares
> `point_in_time_recovery { enabled = true }` with a comment explaining why incident records
> cannot be re-derived after the fact.
>
> **THE LIVE TABLE REPORTS `PITR=DISABLED`.** So this is not a missing declaration. It is a
> DECLARED CONTROL THAT IS NOT IN EFFECT, which is a different defect with a different remedy
> — and it is the same shape already recorded for `ava-govern-role.yaml`, where the template
> declares an IAM action and that never proves the grant is deployed.
>
> **WHY NO EDIT TO THAT FILE CAN FIX IT, measured 2026-12-04.** The root uses
> `backend "local"` and contains **ZERO `.tfstate` files**. It was initialised (the lock file
> dates from Sep 14) and has no state, so it cannot be managing anything. It declares **12
> `fsi-control-plane-*` tables**; **17** such tables are live. An `apply` in this root would
> therefore attempt to CREATE tables that already exist and fail with `ResourceInUseException`
> — the declaration at `:1243` has never taken effect and will not start doing so because
> somebody adds another block beside it.
>
> **THE `SSE` COLUMN IS CORRECTED 2026-12-07: `KMS` IN IT NEVER MEANT A CMK, AND IT WAS READ
> AS ONE.** The column below read ~~`KMS`~~ for the two `ava-cp-dev-*` rows and that cell was
> quoted downstream as a customer-managed key. Measured 2026-12-07 via boto3 under the
> `ava-demo` profile with us-east-1 passed explicitly (NOT the AWS CLI): all **21** live
> `ava-cp-dev-*` tables report `SSEType=KMS`, `Status=ENABLED`, on alias
> **`alias/aws/dynamodb`**, and `kms:DescribeKey` on that key ARN reports
> **`KeyManager=AWS`**. **`SSEType=KMS` DOES NOT DISTINGUISH KEY OWNERSHIP — ONLY
> `KeyManager` DOES** (`AWS` = AWS-managed, `CUSTOMER` = customer-managed). Reading
> `SSEType=KMS` as "CMK" is the whole error, and that distinction is the durable part of this
> correction. So the column names the key MANAGER from here on. The first row's PITR cell is
> corrected in the same pass, to agree with the dated supersession note further down this
> blockquote rather than contradict it.
>
> | table | PITR | SSE key manager | managed by this root? |
> |---|---|---|---|
> | `fsi-control-plane-govern-operations` (52 items) | **ENABLED** since 2026-12-04, out of band — see below | **AWS-owned** (no `SSEDescription` at all) | declared, NOT in state |
> | `ava-cp-dev-…-prioritization` | ENABLED | **AWS-managed** (`KeyManager=AWS`, `alias/aws/dynamodb`) | no — different name entirely |
> | `ava-cp-dev-…-approval-requests` | ENABLED | **AWS-managed** (`KeyManager=AWS`, `alias/aws/dynamodb`) | no — different name entirely |
>
> **AND THE SENTENCE THAT FOLLOWED THIS TABLE IS WITHDRAWN — 2026-12-07. NO TABLE IN THIS
> PICTURE HAS A CUSTOMER-MANAGED KEY.** It read: ~~"The two tables that DO have point-in-time
> recovery and a customer-managed key are `ava-cp-dev-*`"~~. The two `ava-cp-dev-*` tables are
> on the AWS-MANAGED key; `fsi-control-plane-govern-operations` is a tier BELOW that, on
> AWS-OWNED default encryption. Encryption tiers, weakest first: **AWS-owned (no
> `SSEDescription`) < AWS-managed (`KeyManager=AWS`, `alias/aws/dynamodb`) < customer-managed
> (`KeyManager=CUSTOMER`)** — and nothing here reaches the third tier. **CARRY THE REGION:**
> the 21 `ava-cp-dev-*` tables exist in **us-east-1 only** (there are **0** in us-east-2), and
> the two regions also disagree on PITR for the Govern store (ENABLED in us-east-1, DISABLED
> in us-east-2). What survives unchanged: this root does not declare the `ava-cp-dev-*` tables
> at all, so the three tables were never siblings under one module; they are two populations,
> and only one of them is actually managed.
>
> **WITHDRAWN 2026-12-07 — THERE IS NO "CMK HALF", BECAUSE NEITHER SIDE DECLARES A CMK.** This
> paragraph read ~~"**THE CMK HALF SURVIVES, with a wider scope than stated.** … so no table
> it declares would get a CMK even if it were applied"~~, i.e. it framed the 0 blocks as a gap
> between this root and the module that manages the live siblings. The OBSERVATION is true and
> is kept: this root contains **0 `server_side_encryption` blocks across 13
> `aws_dynamodb_table` resources**. The INFERENCE does not hold. Measured 2026-12-07 by
> `grep -rn kms_key_arn --include=*.tf` over `platform/control_plane/infrastructure/`: **0
> hits anywhere in the tree.** And `modules/dynamodb/main.tf` DOES carry a bare
> `server_side_encryption { enabled = true }`, which with no `kms_key_arn` set selects
> `alias/aws/dynamodb` — the AWS-MANAGED key, not a customer-managed one. So the module could
> not have produced a CMK either, and **the `ava-cp-dev-*` tables' encryption is NOT evidence
> that the module grants something the Govern tables lack.** What remains a genuine code gap,
> stated at its true size: this root declares no encryption block at all, so a table it
> managed would not even reach the module's AWS-managed default — which is exactly what the
> live `fsi-control-plane-govern-operations` reports (no `SSEDescription`, AWS-owned).
>
> **WHAT THE DECISION ACTUALLY IS, and it is not the one offered below.** Not "add the table
> to the module" but "how should these 12 declared-and-unmanaged tables be managed at all" —
> import them into a root with real state, re-declare them where the live `ava-cp-dev-*`
> tables are managed, or delete the dead root so it stops reading as authoritative. Until one
> of those happens, `main.tf:1243` is a control that a reader will believe and the account
> does not have. The one-API-call option (enable PITR on the live table outside Terraform)
> buys the durability protection on the evidence store immediately and widens exactly this
> drift, so it is an operator trade rather than an obvious win.
>
> Everything below is retained because the posture MEASUREMENTS in it are correct and still
> useful — which partitions the store holds, and the store's encryption tier. **SHARPENED
> 2026-12-07, because the phrase that stood here understates the finding:** it read
> ~~"no CMK"~~, which is true and weak. Measured 2026-12-07 with boto3 under the `ava-demo`
> profile, us-east-1 passed explicitly: `describe_table` on all nine Govern audit tables
> returns **no `SSEDescription` at all** — that is AWS-OWNED encryption, one tier BELOW the
> AWS-managed key the two `ava-cp-dev-*` siblings use, and two tiers below a customer-managed
> key, which nothing in this picture has. Only the Terraform diagnosis and the remedy are
> superseded.
>
> **PITR IS NOW ENABLED, DELIBERATELY OUT OF BAND — 2026-12-04.** The operator chose the
> one-API-call option over waiting for the management question, on the grounds that 52 items of
> governance evidence with no continuous backup is a worse standing risk than a known Terraform
> drift. `update_continuous_backups` on `fsi-control-plane-govern-operations`, verified by a
> FRESH `describe_continuous_backups` rather than from the write response: `ENABLED`, item count
> 52 before and after, revert manifest written BEFORE the write with the exact
> `PointInTimeRecoveryEnabled=false` command to undo it.
>
> **IT PROTECTS FORWARD ONLY, which is the honest limit.** Earliest and latest restorable both
> read as the moment it was enabled, so the 52 existing items are covered from now and there is
> no recovery window behind that point. Anything lost before 2026-12-04 was already
> unrecoverable and still is.
>
> **AND THIS WIDENS THE DRIFT ON PURPOSE.** `main.tf:1243` declares PITR enabled and the account
> now agrees — but by an out-of-band call, not because the declaration took effect. The root
> still holds no state and still manages nothing, so the declaration is still not the reason.
> A future reader who finds the code and the account agreeing could reasonably conclude the
> Terraform works. It does not.
>
> **CORRECTED 2026-12-07 — THE LAST SENTENCE OF THIS NOTE WAS FALSE.** It read ~~"The CMK half
> remains open and is the remaining difference from the two managed siblings"~~. There is **no
> CMK difference between the two populations, because neither population has a CMK.** Measured
> 2026-12-07 with boto3 under the `ava-demo` profile, us-east-1 passed explicitly: the two
> `ava-cp-dev-*` siblings report `SSEType=KMS` with **`KeyManager=AWS`** on
> `alias/aws/dynamodb` (AWS-managed), and this store returns **no `SSEDescription`**
> (AWS-owned). The remaining difference is therefore **AWS-owned against AWS-managed
> encryption — a SMALLER gap than "CMK vs no CMK", with a different remedy**: not "set the
> `kms_key_arn` the siblings already have", because none exists anywhere in
> `platform/control_plane/infrastructure/` (**0** `kms_key_arn` hits), but either a bare
> `server_side_encryption { enabled = true }` to reach parity with the siblings, or a real
> customer-managed key for all three if an evidence store warrants one.

Numbered `9a` because it is the remedy for §10.9 immediately above, not a new finding.
§10.9 framed this as namespace hygiene. Measuring the table's *posture* 2026-12-02 makes it
a durability and encryption finding as well, and the two are the same fact: the store is not
declared in Terraform, so it received none of the module's defaults.

**CORRECTED INLINE 2026-12-07, BECAUSE NOTHING ABOVE COVERS THIS TABLE'S `SSE` COLUMN.** The
blockquote at the head of §10.9a supersedes this table's *declared in Terraform?* column; it
never touched the two cells corrected here, so the correction has to be attached to the table
itself. The `SSE` column read ~~`CMK`~~ for the two module-managed rows, and the PITR cell on
the middle row read ~~`DISABLED`~~. Both are wrong. Measured 2026-12-07 via boto3 under the
`ava-demo` profile with us-east-1 passed explicitly (NOT the AWS CLI): the two `ava-cp-dev-*`
rows report `SSEType=KMS` with **`KeyManager=AWS`** on `alias/aws/dynamodb`, which is the
AWS-MANAGED key and not a CMK — **`SSEType=KMS` says nothing about who owns the key, only
`KeyManager` does** — and `describe_continuous_backups` on
`fsi-control-plane-govern-operations` returns **`ENABLED`**, switched on by hand out of band on
2026-12-04. Region matters to both cells: the `ava-cp-dev-*` tables exist in **us-east-1 only**
(0 in us-east-2), and the Govern store's PITR is ENABLED in us-east-1 but DISABLED in us-east-2.

| table | declared in Terraform? | PITR | SSE key manager | GSIs | items |
|---|---|---|---|---|---|
| `…-prioritization` | yes, `modules/dynamodb/main.tf` | **ENABLED** | **AWS-managed** | 2 | 14 |
| `fsi-control-plane-govern-operations` | **no** | **ENABLED** since 2026-12-04, out of band | **AWS-owned only** | none | 52 |
| `…-approval-requests` | yes, same module | ENABLED | **AWS-managed** | none | 89 |

**The store holding the ENTIRE Govern operations spine is still the weakest of the three on
encryption — AWS-OWNED, one tier below its two AWS-managed siblings — and it is 1 of only 9
Govern audit tables in us-east-1 carrying PITR at all (the other 8 are DISABLED; in us-east-2
it is 0 of 9), with deletion protection now 9 of 9 and 9 of 132 account-wide in us-east-1 as of 2026-12-08 - it was 0 and 0.**
**That sentence replaces, as of 2026-12-07, one that was false on both counts:** it read
~~"the only one of the three with no point-in-time recovery and no customer-managed key"~~.
PITR is on, and **no row of this table has a customer-managed key**, so a CMK is not the
difference between them. Its ten partitions include the
governance evidence: `USECASE_LIFECYCLE` 25, `CHANGE` 6, `INCIDENT` 6, `SLA` 3, `USECASE_TIER`
3, `ALERT_RULE` 2, `ALERT_SILENCE` 2, `GUARDRAIL_PROBE_RUN` 2, `USECASE_PROMOTION_DECISION` 2,
`GUARDRAIL_MECHANISM_RUN` 1. A tier record and a promotion decision are exactly the artefacts
an auditor would ask to recover, and **as of 2026-12-04 they can be — FORWARD ONLY, which is
the honest limit.** This clause read ~~"and today they cannot be recovered to a point in
time"~~; `describe_continuous_backups` returns `ENABLED` as of the 2026-12-07 re-measure, but
PITR protects from the moment it was switched on, so earliest and latest restorable both start
there and nothing lost before 2026-12-04 is recoverable.

One claim this measurement *refines* rather than confirms: CLAUDE.md records a table whose
Terraform declares `point_in_time_recovery { enabled = true }` while the live read returns
`DISABLED`. That is a real defect **and it is not this module** — both Terraform-managed
tables here read `ENABLED` live, so the declaration does take effect from
`modules/dynamodb/main.tf`. Do not generalise the earlier note to this file.

**WHERE IT BELONGS.** `platform/control_plane/infrastructure/modules/dynamodb/main.tf`,
alongside the 20 tables already there, following the `prioritization` template:
`name = "${var.name_prefix}-govern-operations"`, `PAY_PER_REQUEST`, `hash_key = "pk"`,
`range_key = "sk"`, `point_in_time_recovery { enabled = true }`,
`server_side_encryption { enabled = true }`, tags merged. **No GSI** — the live table has
none, and `govern_operations_service.py` already records that `scope-use-case-index` does not
exist on it and that *naming* an index before it exists turns every lookup into a permanent
`live=false`. Add `GOVERN_OPERATIONS_TABLE_NAME` to the ECS task definition's environment in
`modules/ecs`, beside the 19 table names already passed.

**ORDER OF OPERATIONS, and what each step breaks if interrupted.** This is write-then-cut-over,
never cut-over-then-copy.

| # | step | if interrupted here |
|---|---|---|
| 1 | Declare the table, `terraform apply`. Nothing reads it yet. | **Nothing breaks.** An empty unused table. |
| 2 | Snapshot the source: full scan of all 52 rows to a file, with a per-item digest. This is the revert manifest. | Nothing breaks; no write has happened. |
| 3 | Copy all 52 rows into the new table. Idempotent `put_item` keyed on `(pk, sk)`. | **Nothing breaks** — the deployed app still reads the old table. A partial copy is simply re-runnable. |
| 4 | Verify independently: re-scan the NEW table and diff against the step-2 snapshot by `(pk, sk)` and digest. **Not from the copier's own output.** | Nothing breaks. |
| 5 | Set `GOVERN_OPERATIONS_TABLE_NAME` in the task definition, deploy. | **THE DANGEROUS STEP.** A new task revision pointing at an incompletely-copied table makes every board row lose its stage and `governed` go false across the portfolio — which reads as a *governance collapse*, not a migration. Step 4 is the gate, and it is why step 4 exists as its own step. |
| 6 | Verify through the deployed API, not the table. | Nothing breaks. |
| 7 | Leave the old table in place, untouched, for a stated retention window. | — |

**THE OLD TABLE IS NOT DELETED, and that is deliberate.** It is also the local-dev store and
still holds 11 local-default registry rows' lifecycle history. Deleting it would destroy
another environment's data to tidy this one. Decommissioning is a separate decision for the
operator, after a retention window, with its own revert manifest.

**REVERT MANIFEST SHAPE**, per the standing rule that every AWS write records what it wrote
before the next write: one line per `put_item` carrying `table`, `pk`, `sk`, `digest`, and
`existed_before` (true/false). Revert for steps 3 and 5 is asymmetric — step 5 reverts by
re-deploying the previous task definition revision (`:28`), which is a single, fast,
well-understood action; step 3 reverts by deleting only the rows whose manifest line says
`existed_before=false`, never by emptying the table.

**WHAT MAKES THE CUT-OVER SAFE IS THAT BOTH TABLES EXIST AT ONCE.** The failure mode this
repo already recorded — writing to us-east-2 while the app read us-east-1, with *identical
item ids in both*, so a Scan of the wrong region returned rows that looked exactly like the
right answer — applies directly. Verify through the deployed API or read the task definition
first; never verify a write by reading it back from the place you wrote it.

**NOT APPLIED.** This is an infrastructure change with a cut-over that can present as a
governance collapse, so it is written for review rather than executed. Nothing in this section
has been run.

### 10.9b The catalog's business domains: the near-duplicate is cosmetic, the real instability is not

> **CLOSED 2026-12-07 — and the root cause was not the one this section names.** `is_primary` is
> honoured, and the instability it was blamed on turned out to be the **id generator**. Both
> halves are written up in §10.9f below; read that before acting on anything in this section,
> because the paragraph numbered 2 here identifies the symptom correctly and the cause wrongly.

Two separate things were conflated in the backlog. Measured 2026-12-02 against
`backend/src/control_plane.db` — the copy the running backend reads, because
`DATABASE_URL` defaults to `sqlite:///./control_plane.db` (**three** slashes, so relative to
the process CWD) and that process starts in `backend/src`.

**1. THE NEAR-DUPLICATE IS REFUTED AS A JOIN DEFECT.** Method: casefold, strip punctuation,
drop `and`/`the`/`of`/`or`, then flag any pair whose token sets are identical, in a strict
subset relation, or Jaccard ≥ 0.6. Over 25 domains (300 pairs) that finds **exactly one**:

> `Technology, Cybersecurity and Operational Resilience` ⊃ `Technology, Cybersecurity and Resilience`

Both are legitimately in use — 15 use cases reach the first, 4 reach the second — and the
**intersection is ZERO**. No use case is split across the pair, so it cannot make any join
ambiguous. It is a seeding wart worth tidying, not a defect worth sequencing. All three
database copies agree on the domain list (25 rows each, md5-identical over sorted names).

**2. THE REAL INSTABILITY WAS ALREADY RECORDED, and this corroborates it independently.**
`_resolve_catalog_context`'s own docstring (2026-12-01) states that the picks are
`solutions[0]` and `domains[0]`, that `is_primary` is **not** consulted and *cannot* be because
`_resolve_relationships` drops the junction column, and that the resolved domain decides
`data_infrastructure` and `process_maturity` through that domain's readiness bands — which is
how §10.8's two duplicate rows ended up with different domains **and different composite
scores**. Fresh measurement, same conclusion: **all 68 catalog use cases are multi-domain**,
linking to 2–6 distinct domains each (2→11, 3→32, 4→16, 5→4, 6→5). **Not one has a single
domain.** So `business_domain` on a promoted use case is not a fact about the use case; it is
one of several links, chosen by sort order.

**3. NEW, AND IT MAKES THE RECORDED "PRODUCT DECISION" TRACTABLE.** The docstring leaves
honouring `is_primary` open because it "would change which domain every preseed picks — and
therefore the scores". That is still true, but the change is **not** a lottery replaced by
another lottery:

> For **all 68 use cases**, the `solutions[0]` the resolver actually reads carries **exactly
> one** `is_primary=1` domain. Zero use cases have none; zero have more than one.

So honouring `is_primary` yields a single well-defined answer per use case. The decision is
"do we want the authored primary domain instead of the lowest domain id", not "can we even
express a preference". **Still not applied** — it changes every preseed's scores and the
previous session's choice to record rather than close it was deliberate.

**CONFIRMED 2026-12-04, AND I REFUTED IT WRONGLY FIRST. The claim above holds: scoped to the
`solutions[0]` the resolver actually reads, the primary count is `{1: 68}` — exactly one for
every use case, in ALL THREE database copies.** I first measured `{1: 58, 2: 9, 3: 1}` and
reported the premise as refuted. That distribution is the number of SOLUTIONS per use case,
not of primaries: my query joined `catalog_solution_domain` across every solution a use case
links to, where the resolver narrows to one. The paragraph immediately below this one warns
about precisely that — "counting links without applying the resolver's own narrowing would
have invented an obstacle" — so the trap was documented in advance and I walked into it
verbatim. Worth keeping as the clearest instance in this file of why a census is only as good
as its classifier.

**THE CHURN IS MEASURED, AND IT HAS THREE DIFFERENT VALUES BECAUSE THE CATALOG IS
RUNTIME-DEPENDENT.** Honouring `is_primary` would move the resolved domain for:

| runtime | `DATABASE_URL` | file read | use cases whose domain changes |
|---|---|---|---|
| local compose | `sqlite:////app/data/control_plane.db` (absolute) | `data/control_plane.db` | **46 of 68** |
| **deployed** | **not set at all** | `./control_plane.db` relative to the CWD | **42 of 68** |
| host-run | same default, CWD is `backend/src` | `src/control_plane.db` | **41 of 68** |

All three agree the answer is well-defined; they disagree on what it is. **The deployed task
definition sets no `DATABASE_URL`**, so it falls back to the three-slash RELATIVE default that
`core/config.py` itself documents as the trap — meaning the deployed backend reads a different
catalog from local compose, and neither matches the host-run one.

That is a larger finding than `is_primary` and it bears on §10.8 directly: if the catalog that
feeds promotion scoring is runtime-dependent, then two environments promoting the same use
case can legitimately produce different domains and different composites, which is exactly
what §10.8's duplicate pair looks like from the outside. **So "publish the diff, then apply"
needs one more answer first: which catalog is authoritative.** Applying against the wrong copy
would move 41, 42 or 46 use cases' scores toward a domain list that production does not have.

One correction to my own working hypothesis, made before asserting it: `uc-bc7d6e538f` shows
**two** `is_primary=1` links across its seven domain rows, which looked like a tie the remedy
could not break. It is not — those two sit on *different* solutions, and the resolver reads
only `solutions[0]`. Counting links without applying the resolver's own narrowing would have
invented an obstacle.

**4. NEW: THE THREE CATALOG COPIES DISAGREE ON LINKAGE, NOT ON NAMES.** The docstring says the
seed entity "resolved to THREE different domain picks across three catalog databases". As of
2026-12-02 the shape is different and sharper:

| copy | solution links for `uc-bc7d6e538f` | resolved domain |
|---|---|---|
| `backend/control_plane.db` | **0** | none |
| `backend/data/control_plane.db` | **0** | none |
| `backend/src/control_plane.db` | 2 | `Data, Analytics and Artificial Intelligence` |

So it is now **one pick and two absences**, not three picks. The consequence is the operational
one: **which database the backend reads depends on where the process was started**, and a
backend launched from `backend/` rather than `backend/src` would promote use cases with **no
business domain at all**. CLAUDE.md records the three-slash-vs-four-slash `DATABASE_URL`
hazard; this is that hazard with a measured consequence attached.

### 10.9c The docs gate caught the fix invalidating its own justification

The documentation sweep was meant to be clerical — add this session's work to the govern
README and to `Documentation.tsx`. Re-deriving first found four sites asserting a figure that
this session's own commits had falsified.

**MEASURED 2026-12-02, two independent ways that agree.** Requirements whose `signal is
SIGNAL_NONE`, and requirements carrying an explicit `unmeasurable_reason`. Both return the
same set:

> **2 of 31** requirements have no signal AVA can read — **REQ-15** and **REQ-31** — across
> **2** of the 8 gate-source stages: **Evaluated** and **Deployed**.

| artefact | claimed | measured |
|---|---|---|
| `govern_use_case_promotion_policy.py` module docstring | 4 of 31, across 4 of 8 stages | 2 of 31, across 2 |
| same file, `STAGE_OVERRIDES` comment | 4 of 31, "four gates impassable" | 2, two gates |
| same file, the shipped override's `reason` | "4 of 31 requirements" | 2 |
| `Documentation.tsx`, rendered to users | **six** of thirty-one, across **four** of eight | 2, across 2 |

**WHY IT WENT STALE IS THE INTERESTING PART: the fix invalidated its own justification.** The
figure was the argument for *not* enforcing — "gating on a verdict that can never be met would
make those gates impassable". Wiring REQ-07 and REQ-09 removed two requirements from that set,
so the count fell 4 → 2 **because** the objection was being addressed. Nothing re-read the
number afterwards, and the `reason` field on the shipped `StageOverride` — written this session
— carried the stale figure into a field designed to be authoritative.

**Two further claims in the same rendered paragraph were flatly false**, not merely stale:
*"nothing consults [the readiness verdict] at promotion time"* and *"an unscored, unowned idea
can reach Submitted in three clicks"*. `Submitted` has enforced `unmet: DENY` since
2026-12-01. A surface was telling users the entry gate does not refuse while the gate refuses.

**All four corrected, each carrying its method and the reason for the drift.** Backend
selection 1087 passed, frontend `TSC_EXIT=0` with 0 `error TS` and 195 files / 5415 tests
passed.

**THE REUSABLE RULE.** A number that exists to justify *not* doing something is the one most
likely to be invalidated by doing it. When a change removes items from a set, re-derive every
figure that cited that set's size — including figures inside the change's own new fields.

**AUDITED FOR MORE OF THE SAME CLASS 2026-12-02, and the sweep's own result is the finding.**
A scanner imported the real counts and regexed 722 files for `N of M` prose about those
populations. It produced **5 hits and all 5 were false positives**:

| site | figure | why it is correct |
|---|---|---|
| `govern_use_case_promotion_policy.py` | `6 of 6 requirements` | Submitted's own gate size |
| `govern_compliance_service.py` | `3 of 3 stages` | a comment *about* ambiguous claims |
| `loop/ModelLoopView.tsx`, `loop/stageActDerive.ts` | `6 of 7 stages` | the **model** module's seven-stage loop, not the portfolio's fourteen |
| this document, §10.9c | `4 of 8 stages` | the "claimed" column quoting the stale figure |

**So "4 of 31" was the only instance of the class, and a generic prose scanner is the wrong
instrument for it.** A figure can be perfectly correct about a population the regex cannot
see, so **`N of M` is not a checkable claim unless the population is named** — and a gate with
a 5-of-5 false-positive rate trains its reader to ignore it, which is worse than no gate.

**THE ANCHOR LIST THIS SWEEP USED IS NOT A CONSTANT, AND TWO ENTRIES OF IT EXPIRED LATER THE
SAME DAY.** It used to be written out here as *"11 verdict classes, 9 `UnmeasurableKind`
members"*; `NOT_DECLARED` and `NOT_DURABLE` landed hours afterwards and both figures moved.
Re-derived 2026-12-02 by importing the modules and counting — **31 gate requirements, 8
gate-source stages, 14 lifecycle stages, 13 verdict classes, 11 `UnmeasurableKind` members,
2 no-signal requirements (`REQ-15`, `REQ-31`)**. The list is quoted here only so a reader can
recognise the populations; **a re-run must import them**, which is what the scanner itself
did and what let it stay correct while this paragraph went stale. That is the §10.9c lesson
applied to §10.9c's own prose, one day later.

**CLOSED INSTEAD WITH A NARROW DERIVED GATE** where the class actually bit:
`backend/tests/test_policy_prose_figures_are_derived.py`. Every `N of M requirements` pair in
the policy module must be either the no-signal count over the whole set or one gate's own
size; the gate-source-stage figure must match the table at both ends; and the **shipped
override's `reason` field** is checked separately because it is published to operators by
`GET …/stages`. 4 tests, **6 of 6 mutations killed** — including a restoration of the exact
"4 of 31" that was live that morning.

One of those mutations exposed a defect in the gate's first draft, which is worth recording
because it is this repo's most repeated gate failure. The id check originally asked whether
each no-signal requirement appears *somewhere in the file*; rewriting the parenthetical from
`(REQ-15 and REQ-31)` to `(REQ-15 and REQ-32)` **survived**, because REQ-31 is mentioned in
other comments and nothing checked the converse. A membership test over a whole file is close
to unfailable. The population is now the REQ-id parentheticals themselves — verified, not
assumed: the file holds exactly two, both naming the no-signal set, while `REQ-07`, `REQ-09`
and `REQ-28` appear only in ordinary prose and never in that shape.

One mechanical note worth keeping: the first attempt at the `Documentation.tsx` edit produced
**43 typecheck errors from a pure prose change**, because the content sits inside a TS template
literal and a bare backtick terminates it (the file escapes inline code as `\``). Reverting and
re-writing the prose with **no backticks at all**, plus an assertion in the edit script that
refuses to write if one slipped in, was cheaper than threading the escape through two layers of
quoting.

### 10.9d The gate engine is fully wired — and has never run on real governed data

Two questions, asked because "close the remaining integration gaps" needs them answered
before anything is built. Measured 2026-12-02.

**1. ARE THERE CLOSABLE-BUT-UNWIRED REQUIREMENTS? NO — the bijection is exact.**

| set | count |
|---|---|
| requirements declared | **31** |
| wired (signal is not `SIGNAL_NONE`) | **29** |
| registered evaluators (`_EVALUATORS`) | **29** |
| distinct `source_check` keys over the wired set | **29** |
| wired requirements with no evaluator | **0** |
| evaluators with no requirement (dead code) | **0** |

The only unwired pair is **REQ-15** (`bias_score`) and **REQ-31** (`drift_ok`), both carrying
an explicit `unmeasurable_reason`: AVA measures a different quantity than REQ-15 asks, and no
drift measurement exists at all. So there is nothing left to wire that *can* be wired, and
`test_the_evaluator_set_is_exactly_the_wired_requirement_set` already gates it.

**2. BUT "29 WIRED" IS A STATEMENT ABOUT THE TABLE, NOT ABOUT WHETHER THE EVALUATORS CAN
READ.** All **14** use cases in the deployed registry sit at **Ideation**, where no
requirement applies — `get_readiness` correctly reports a zero denominator for every one of
them, with the basis spelling out "This is NOT a zero out of zero." **So the 29 evaluators had
never run against real deployed data at all.**

Graded all 31 against live stores for the first time, by substituting the gate lookup with a
synthetic gate carrying every requirement (read-only; a `.scratch_` probe, method recorded
here rather than kept):

```
verdicts      met 2 | unmet 14 | unmeasurable 15
unmeasurable  not-tiered 2 · partial-coverage 3 · no-signal 2
              read-failed 1 · no-population 3 · not-requested 4
```

**3. THE ONE APPARENT INTEGRATION DEFECT WAS A FALSE POSITIVE OF MY OWN PROBE'S CLASSIFIER,
and the existing test caught the "fix".** The probe flagged REQ-18's single `read-failed`
("Package indeterminate: scope-not-supplied") as an integration defect, reasoning that the
registry had been read fine and the frameworks were merely undeclared, so `read-failed`
asserted a cause the code had already ruled out. I changed it to `NO_POPULATION` to match
REQ-19, which measures the same field.

`test_nothing_declared_is_unmeasurable_and_blames_the_DECLARATION_not_the_store` went red, and
it is right:

> **NOT DECLARED is not NONE-APPLY, and the two must not land on the same verdict.** An
> assessed `['none-apply']` is a *completed* governance step and maps to `no-population`;
> nobody answering is an *omission*. Collapsing them is the defect
> `govern_use_case_gates.py` records about the source platform — "the absence of the mapping
> is read as the absence of the obligation".

My change made exactly that collapse, which would have let an unanswered question read as a
completed assessment. **Reverted.** The previous design accepts an imprecise *kind* label to
keep a load-bearing distinction, and puts the precision in the `reason`, which does point at
the declaration and ends "Not a statement about the evidence."

**THE REAL IMPROVEMENT, left as an operator decision.** A distinct kind — `NOT_DECLARED` —
would give both the separation and the precise cause, and the repo has added kinds before when
a distinct remedy existed (`NOT_TIERED`, `TIER_UNSIGNED`). It is a vocabulary change touching
`DEFAULT_DISPOSITIONS`, the totality gate and every surface that renders a kind, so it is not
mine to make unilaterally.

**THE OPERATOR AUTHORISED IT, AND TWO KINDS LANDED RATHER THAN ONE. 2026-12-02.** The
paragraph above is the proposal; this is the outcome. Everything in §3 stands as written —
the revert was correct, the test that forced it was right, and the fix was not to relabel
`NO_POPULATION` but to grow the vocabulary.

| kind | what it says | the remedy it points at |
|---|---|---|
| `not-declared` | the read SUCCEEDED and the input was never declared. Nobody answered the question; nothing is broken | declare the frameworks on the use-case record |
| `not-durable` | everything IS satisfied, and the evidence sits in a process-memory fallback that dies on restart | configure a real store |

`_EVIDENCE_BLOCKER_KIND` now maps `scope-not-supplied` → `NOT_DECLARED` and
`store-not-durable` → `NOT_DURABLE`, and `_evidence_blocker_reason`'s prose for the first
names the omission instead of claiming the read failed.

**`NOT_DURABLE` IS THE ONE THE CODE HAD ALREADY ASKED FOR IN WRITING, which makes it the
cheaper half of the pair to justify.** The blocker map's own comment called `READ_FAILED`
here *"the least-wrong of the six available kinds rather than a perfect fit"* and added that
*"inventing a seventh kind for it is a change to a model this module does not own"*. The
model is owned by this workstream, so the only thing standing between a known-imprecise
label and a precise one was the authorisation. A comment that states its own workaround and
names the condition under which it should be replaced is worth more than a `TODO`: it made
this a decision rather than a rediscovery.

**AND THE TOTALITY GATE WENT RED THE MOMENT THE ENUM GREW, NAMING BOTH MISSING
DISPOSITIONS.** That is the derived verdict-class axis in §10.1 doing exactly what it is for:
`verdict_classes()` is computed from `UnmeasurableKind`, so adding a member widens the
required domain of `DEFAULT_DISPOSITIONS` and the table cannot stay silently partial. It is
the third time this mechanism has fired: twice on 2026-12-01 per §10.1's own record, and once
here. Provenance, since the distinction matters in this document — the red itself is reported
by the session that grew the enum and is **not** independently re-verified here; what *is*
derived is the state it left behind, `len(verdict_classes()) == len(DEFAULT_DISPOSITIONS) ==
13`, so the table is total again rather than silently partial. Both new classes were dispositioned
`ALLOW`, consistent with every other unmeasurable class: an unknown does not block a
promotion, it just refuses to be counted as a pass.

**WHAT THE TWO KINDS MUST NEVER COLLAPSE INTO, stated here because §3 is the record of
somebody trying.** `NOT_DECLARED` stays distinct from `NO_POPULATION` — an omission against a
completed "none apply" assessment — and distinct from `READ_FAILED`, because `read-failed` is
the kind an engineer triages first on the grounds that a store is broken, and that is
precisely what sent somebody to the wrong surface. `NOT_DURABLE` stays distinct from `MET`
for the same reason it was never `MET`: a completeness verdict a reviewer cannot go back and
check is not evidence of completeness.

Re-derived after the change rather than assumed: `len(list(UnmeasurableKind))` → **11**,
`len(verdict_classes())` → **13**, `len(DEFAULT_DISPOSITIONS)` → **13**. Before the change
the same three predicates returned 9, 11 and 11.

**4. ONE GENUINE CONFIG FINDING, and the gate handles it honestly.**
`EVALUATIONS_TABLE_NAME` defaults to `fsi-control-plane-evaluations`, which **does not exist**
in us-east-1; the deployed task definition sets `ava-cp-dev-110193-evaluations` (69 items). So
any process that does not set the variable reads a table that is not there. This is §10.9's
family with the opposite failure mode — there the shared default *exists*, so you silently read
another environment's data; here it is absent, so you read nothing. **The gate does not
fabricate a zero**: REQ-13, REQ-14 and REQ-16 move from `partial-coverage` to `read-failed`
when the table is missing, which is the honest answer. Untidy, not a false measurement.

**THE PATTERN WORTH CARRYING, because it is now twice in one session.** This probe's classifier
produced 1 finding and it was wrong; the prose-figure scanner in §10.9c produced 5 and all 5
were wrong. **A census is only as good as its classifier, and a classifier I write in an hour
does not know the distinctions the domain spent months encoding.** Both times the repo's own
tests or the code's own comments held the knowledge my categories lacked — so when a new census
disagrees with an existing gate, the gate is the better prior.

### 10.9e Every piece of tiering and gate evidence in the store belongs to a use case that does not exist

RECORDED, NOT CLOSED. Measured 2026-12-03 by a read-only paginated `Scan` of both stores
through boto3 (not the CLI, and not a `--query`, which short-circuits auto-pagination), as
`ava-demo` in us-east-1. The probe was a `.scratch_` script, run once and deleted; the method
is here instead of the file.

**FIRST, A FIGURE THIS CORRECTS.** §10.9 records the lifecycle store as "14 deployed + 11
local-default = 25 rows, zero overlap". The **25 and the zero overlap are exactly right**; the
word *rows* is wrong. `fsi-control-plane-govern-operations` holds **52 items**. 30 of them
carry a `uc-` reference under `use_case_id`; the other 22 key on `id` and reference no use case
at all. So 25 is a count of **distinct use-case ids among the referencing rows**, not of the
table, and the table is a little over twice the size the figure implies. The drift is benign —
nothing was built on the row count — but it is the same shape as every other stale figure here:
a number measured for one purpose, restated as though it answered a wider one.

**THE JOIN, re-derived.**

| set | count |
|---|---|
| canonical registry (`ava-cp-dev-110193-prioritization`) | **14** items, 14 distinct ids |
| operations store, all items | **52** |
| operations rows carrying a `uc-` reference | **30** |
| referencing ids present in the registry | **14** |
| referencing ids absent from the registry | **11** |
| overlap between those two id sets | **0** |

**THE FINDING IS IN THE ROW SHAPES, WHICH THE ID COUNTS HIDE.** The 30 referencing rows do not
all mean the same thing, and they do not divide evenly:

| | rows | shape |
|---|---|---|
| the **14** registry use cases | 14 | stage record only (`stage`, `updated_at`) |
| the **11** orphan ids | 11 | stage record |
| | **3** | **tier attestation** (`approver`, `tier`, `factor_set_fingerprint`, `recorded_at`) |
| | **2** | **gate disposition** (`disposition`, `to_stage`, `would_block`) |

So the fourteen real use cases have a stage and **nothing else**: no tier attestation, no gate
disposition, anywhere in the store. Every tier attestation and every gate disposition that
exists in this estate belongs to a use case the registry does not list. Tiering and gating work
was genuinely done — on three and two use cases respectively — and all of it is unreachable.

**THIS EXPLAINS A MEASUREMENT TAKEN THE SAME DAY, which otherwise looks like a contradiction.**
The live portfolio response carries `tier_coverage.complete` **true on all 14 rows** while
`risk_tier` is **null on all 14**. Those are consistent, and now for a known reason: the tier
read succeeds, scans the store, and correctly finds no attestation for any registry use case —
because the only attestations present are orphaned. The board's "none tiered" is therefore
honest *and* complete, and the estate's only tiering evidence sits beside it unjoinable. A
surface can be perfectly truthful about a population and still leave the reader with the wrong
impression of the estate; that gap is not a rendering defect and cannot be closed by wording.

**WHY THIS IS RECORDED RATHER THAN FIXED.** Re-anchoring 16 rows onto the canonical registry is
a write to a store whose contents are evidence, and the ids do not resolve — so the standing
rule applies: never anchor, tag or delete unless **exactly one** record matches, and zero
matches means stop and report. It is also the D7 family, where the operator decision was
explicitly to delete nothing. Three dispositions are available and the choice is not the
implementer's: leave them and treat the tier/gate stores as empty for this estate, or seed
attestations for the fourteen real use cases so the gate engine has something to read. (A third
option read "migrate the orphan rows under §10.9a's management plan" and is WITHDRAWN as of
2026-12-04 — it assumed §10.9a had an executable plan, and the supersession block there
establishes that its Terraform root holds no state and manages nothing.) Seeding is the only
one that makes §10.9d's 29 wired evaluators observable on registry data, which is the argument
for doing it — and it is
still a write, so it waits.

### 10.9f `is_primary` is honoured, and the instability was the id generator — 2026-12-07

**CLOSES §10.9b, AND ANSWERS §10.8's `business_domain` ITEM BY REFUSING IT.** Both were recorded
as awaiting an operator decision. Neither needed one: one was a code defect and the other was a
write that should not happen.

#### What was actually wrong

`catalog_solution_domain.is_primary` has existed since the junction was written. It is populated
on **all 93 edges** of the committed seed (30 True / 63 False), it round-trips through export and
re-import, and it was read by **nothing** — `_resolve_relationships` selected the remote id and
dropped the column, so `_resolve_catalog_context` could not have honoured it had it tried. The
route's docstring claimed "primary" for over a month against a payload that made the claim
unhonourable. That half is now fixed: the column is carried through and consulted.

#### The cause §10.9b got wrong, which is the more useful half

§10.9b attributes the instability to three catalog database copies disagreeing, and
`_resolve_relationships`' own comment claims that ordering by id "makes it REPRODUCIBLE, which is
what stops a third variant being minted". **Both are wrong, and in the same way.** Catalog ids
are minted from `uuid.uuid4().hex[:10]` at import, and relationships are resolved `ORDER BY id`
with callers taking `[0]` — so the ordering is **a shuffle with an ORDER BY in front of it**.

| measurement | result | method |
|---|---|---|
| use cases whose `domains[0]` moved between fresh imports | **67 of 68** | six independent fresh seed imports, real importer + real resolver, 2026-12-07 |
| how many changed per trial | 39, 42, 42, 47, 47, 50 | same |
| exact analytic expectation | **45.3 changed** | `P(no change) = (1/n_sol)·Σ_s 1/n_dom_s` |
| the three on-disk copies | 42 / 46 / 41 changed | opened read-only |
| primaries on `solutions[0]` | **`{1: 68}`** in every trial and every copy | — |

So "three databases disagreeing" was **one generator drawing three times**. §10.9b's `{1: 68}` is
confirmed; its diagnosis is not. A number can be right and the story attached to it wrong, and
the story is what gets acted on.

#### Why this reached production rather than only tests

The deployed task definition sets **no `DATABASE_URL`**, so the default
`sqlite:///./control_plane.db` — three slashes, relative to the process CWD — resolves to
`/app/control_plane.db`. `WORKDIR` is `/app`, the `CMD` is relative, and **no `COPY` in the
Dockerfile places any `.db` there** (verified: `grep -nE "\.db" backend/Dockerfile` returns
nothing; the only database in the image lands at `/app/src/control_plane.db`). SQLite therefore
creates an empty file and startup reseeds it with fresh random ids, **per task**. The config
field's own description warns about exactly this — *"three is relative to the process CWD and
lands inside a container's ephemeral writable layer"* — so the code documented the defect the
deployment then shipped.

**Consequence, stated plainly: two identical preseed requests routed to different tasks could
resolve different business domains and different composite scores**, because the domain feeds
seven score sub-criteria in `score_preseed`.

#### What was changed

1. **`_resolve_relationships` carries `is_primary`** when the junction has the column — only
   `catalog_solution_domain` and `catalog_value_lever_kpi` do. The key is **absent** elsewhere
   rather than present-and-null, so "no notion of primary here" stays distinguishable from
   "primary was not set".
2. **`pick_primary_domain`** consults it, with three explicit arms. The empty arm is the trap: a
   filter with no fallback sets `business_domain` to `None`, which silently neutralises those
   seven sub-criteria and stores an empty string. **A None degrade is worse than the arbitrary
   pick it replaces**, so no-primary falls back to `domains[0]` and logs that the result is not
   an authored choice. It lives in the catalog service, not the route — importing a route module
   to unit-test pure list logic pulled in the whole app graph and produced a `RecursionError`
   during collection once the test selection was large enough.
3. **Seed ids are `uuid5(namespace, f"{slug}:{ref}")`**, so the id is a pure function of the seed
   document and the ordering is a property of the data rather than of the import. Falls back to
   `uuid4` when a row has no `source_ref` — the honest degrade, rather than a
   deterministic-looking id that is really a hash of nothing.

**Verified:** 39 tests over the new gate plus the existing catalog suite, `PYTEST_EXIT=0`; 264
passed across every catalog/prioritization/seed selection; **mutation 6 of 6 killed**, both files
restored md5-identical. The namespace constant needed a **golden-value pin** to become gateable —
the determinism tests compare two imports running the same code, so moving the namespace left
both agreeing while every id value changed, and that mutation passed 38 of 38 until the pin
existed.

#### What this does NOT fix

**A use case reaches its solutions through `catalog_solution_use_case`, which has no `is_primary`
column**, so `solutions[0]` is still a draw — now a reproducible one. Of 68 catalog use cases,
**58 are single-solution** and are fully determined; **10 are multi-solution** and narrow from
2-5 reachable domains to 2-3. The distinct-primary-count distribution per use case is
**`{1: 58, 2: 9, 3: 1}`**.

That figure is worth noting: it is the distribution a prior session measured and I wrongly called
a refutation of §10.9b. **Both numbers are correct and they answer different questions** —
`{1: 68}` is the primary count on `solutions[0]`, and `{1: 58, 2: 9, 3: 1}` is how many distinct
answers honouring `is_primary` can still produce. §10.9b is right about its own question and
understates the residual.

#### §10.8's `business_domain` item is REFUSED, not deferred

§10.8 records a remaining `business_domain` correction on the surviving registry row and
explicitly declines to name a target value. Measured 2026-12-07, there are **four independent
reasons not to write one**, any one sufficient:

1. **`business_domain` is not a DynamoDB attribute.** It lives inside `data`, a JSON string; 0 of
   13 rows carry it at top level. A naive `update_item` creating a top-level attribute is a
   **silent no-op to the application**, which rehydrates from `data` alone.
2. **No single correct value exists.** The resolver yields three different values across the three
   catalog copies; with the two stored values the candidate set is **five**.
3. **The target is not well-defined for the runtime**, per the ephemeral-catalog finding above.
4. **A write would make it worse.** `compute()` reads only `scores` and `weights`, so the scores
   derived from the old domain's readiness bands would survive the correction — trading a
   stale-domain inconsistency for a domain-versus-scores one.

The correct close is a **re-promotion** once the catalog is pinned, not a field edit. Everything
else in D7 re-verified clean: 13 rows, 13 distinct names, no duplicate, keeper at composite 3.6,
the deleted row absent, lifecycle at 51 with no orphan, and no synthetic row among the 13.

### 10.9g The estate is duplicated across two regions and managed by nothing — 2026-12-07

**SUPERSEDES §10.9a's SCOPE.** That section framed the problem as one declared-and-unmanaged
table in one Terraform root. Re-derived today: it is **two roots, 44 live tables, and a fully
duplicated two-region estate.** §10.9a's conclusion — *"adding declaration to a root that manages
nothing is not a fix"* — **survives**, and writing no Terraform was the right call. Its scope did
not.

#### Nothing manages these tables, verified two independent ways

| root | declares | backend | state | live |
|---|---|---|---|---|
| `infrastructure/` | 19 `ava-cp-dev-110193-*` via `modules/dynamodb` (+ lock, service-approval) | `backend "s3"` **commented out** | none | **21** |
| `infrastructure/environments/dev/` | 22 `fsi-control-plane-*` (12 literals + 10 `for_each`) | `backend "local"` | none | **23, in two regions** |

1. `find . -iname "*tfstate*"` repo-wide (excluding `node_modules`) returns **nothing**.
2. **All 123 `*.tfstate` objects in both of the account's state buckets were fetched and
   parsed**, with zero read failures: **zero hits** for `fsi-control-plane-*` or
   `ava-cp-dev-110193-*`. The 40 `aws_dynamodb_table` instances under management are 37
   `ava-*-ui-sessions-useast1`, 2 market-surveillance and 1 sales-recommend table. Every state
   key is a per-use-case CodeBuild deploy.

The `ava-cp-dev-110193-tf-lock` table holding 121 items looks like proof that real remote state
exists for these tables. **It is not** — the bucket and lock table are real and busy, and the
control plane's own two roots have never written to them. `import-existing.sh` is the intended
remedy and covers **4 of 19** `module.dynamodb` tables plus the lock, and nothing for
`environments/dev`'s 22.

#### THE NEW FINDING, and it is the largest standing risk in this section

**All 23 `fsi-control-plane-*` tables exist in BOTH us-east-1 and us-east-2** (`in us-east-1
only: []`, `in us-east-2 only: []`, `in BOTH: 23`), **and the copies have diverged:**

| table | us-east-1 | us-east-2 |
|---|---|---|
| `govern-operations` | **51** items | **31** |
| `business-cases` | **14** | **8** |
| `prioritization` | **11** | **10** |

Nothing reconciles them. This is the already-recorded "a wrong-region read does not reliably
come back empty" hazard in its worst form: not a populated *different* table but a populated
*duplicate*.

**THE TERRAFORM HALF OF THIS IS FIXED, and the paragraph that stood here is kept as a worked
example of a citation rotting in two ways at once.** It read: "`environments/dev/variables.tf:24`
defaults `aws_region` to **us-east-2**, while the deployed task definition reads **us-east-1** —
so an apply from that root would target the region the application does not read." By 2026-12-08
it was wrong **three** times over: the default is now `us-east-1`, the variable has moved to
`:59`, and this document's own decision row below already said so — so the section contradicted
itself. **A `file:line` citation is the first thing to rot and the last thing anyone re-checks**,
which is why the repo's standing rule is to re-grep a coordinate rather than trust it.

**WHICH REGION HOLDS THE FULLER COPY WAS MEASURED, AND THE ANSWER IS REASSURING.** us-east-1 —
the declared authority and the one the deployed app reads — holds the **larger** count on all
three diverged tables. So **no rows are hidden from the application**: this is a reconciliation
backlog, not an invisible-data incident. **By count only**, which is the limit worth stating:
equal or larger counts are not evidence of agreement, because nothing here compares contents.

**AND IT IS NOW DETECTABLE RATHER THAN INVISIBLE.** `backend/scripts/cross_region_divergence.py`
enumerates both regions (paginated `ListTables`, never `--query`, which short-circuits
pagination), compares name sets and counts, and exits non-zero on divergence — `1` DIVERGED,
`3` DUPLICATED, `2` INCONCLUSIVE, `0` CLEAN, with DIVERGED ranked first so a positive finding is
never buried behind a third region's outage. It is read-only **by construction**: a
four-operation allowlist enforced on the botocore `before-call` event, so a paginator cannot
slip past it the way it could past a hand-written chokepoint. Its pure diff half carries 58
tests with no boto3 import and no skips, and 13 of 13 mutations were killed.

**Running it found a limit nobody had briefed, and it is the sharpest thing in this section.**
With no `--profile`, the default credential chain reached a **different account** — 1 matching
table in us-east-1, 23 in us-east-2, zero overlap — and the probe honestly reported **CLEAN,
exit 0**. Same command, same regions, same prefix: *a green gate about the wrong estate.* That
is the "plausible, self-consistent, wrong" failure this whole section is about, one dimension
over. The probe now resolves `sts:GetCallerIdentity` per region, prints the account above the
verdict, refuses when the two regions resolve to different accounts, and accepts
`--expect-account` for gating. **A probe that cannot say which estate it measured can only ever
produce an unfalsifiable green.**

**Also measured, and it dates the substrate:** all 23 tables in **both** regions report a
`CreationDateTime` of **2026-11-18**. So `govern-audit`'s 105 items are at most 19 days of
history, not the platform's lifetime — the same destroy-and-recreate signature this repo already
records for the Bedrock invocation log group on that exact date.

#### Two declared tables exist nowhere

`fsi-control-plane-guardrails` (declared at `environments/dev/main.tf`) and
`fsi-control-plane-govern-caller-rules` return `ResourceNotFoundException` in **all 12 regions
probed**, with zero endpoint failures. `GUARDRAILS_TABLE_REGION=us-east-1` points the running
backend at the first of them. Two READMEs asserted it was live; those claims are corrected, and
the declaration and env var are deliberately **untouched** because removing them is a decision
about whether guardrail state is meant to persist at all.

#### What was done, and what is deliberately not

**DONE, zero risk:** a measured warning block at the top of `environments/dev/main.tf`, where
anyone contemplating an apply reads it first — because that file's own header promises "Single
`terraform apply` from zero to a working gateway", which is the claim that is now dangerous. Ten
stale figures corrected across code and docs, each carrying its method and date.
`terraform validate` passes and the diff is **comment-only** (verified: no `+`/`-` line outside a
comment).

#### Decision status — 2 of 4 resolved on 2026-12-08

| # | decision | status |
|---|---|---|
| 1 | PITR on the 8 audit tables still `DISABLED` | **DONE.** us-east-1 is now **9/9** |
| 2 | Pin the deployed catalog (`DATABASE_URL`) | **WITHDRAWN — the recommendation was wrong, and the defect is already closed in code.** See below |
| 3 | Which region is authoritative | **us-east-1, and the Terraform default is corrected.** Nothing deleted |
| 4 | How to manage 44 unmanaged tables | **STILL OPEN** — needs a reviewed plan; the warning block is the interim |
| 5 | Deletion protection on the nine | **DONE 2026-12-08, 0/9 → 9/9.** The objection to it was refuted |
| 6 | A CMK on the nine | **DECLINED, with reasons** |

#### 2. The `DATABASE_URL` pin is WITHDRAWN, and I had the premise wrong

I recommended pointing `DATABASE_URL` at `/app/src/control_plane.db`, *"which already exists
in the image"*. **That is false.** `backend/src/control_plane.db` is **gitignored**
(`backend/.gitignore:48`, `*.db`) and untracked. Docker `COPY` reads the build context on
**disk**, and the root `.dockerignore` does not exclude `*.db` — so the file lands in the image
only when the build ran on a machine that happened to have it. **The image's contents are
builder-dependent**, and pinning to that path would have made the deployed catalog depend on
who built the image: exactly the class of defect this section exists to remove.

**AND THE INSTABILITY IS ALREADY CLOSED, by §10.9f's deterministic ids rather than by any
deploy.** The chain: `TRANSFORMATION_SEED_PATH` auto-resolves to
`/app/src/data/transformation_value_model/seed.json`, which **is tracked** and therefore in
every image regardless of builder; `TRANSFORMATION_SEED_ON_STARTUP` defaults true; and ids are
now `uuid5(namespace, slug:ref)`, a pure function of that document. So every task seeds its own
database **and they all mint identical ids**, which makes `ORDER BY id` — and therefore
`solutions[0]` and `domains[0]` — identical across tasks. The property is pinned by
`test_two_independent_imports_mint_identical_ids`, which compares two independent fresh imports.

**THE RESIDUAL IS REAL AND DIFFERENT, so do not read this as "the catalog is fine".** The
database is still per-task and ephemeral, so a catalog WRITE made through the API at runtime
lands in one task's container and is lost on restart. That is a durability gap in the authoring
path, not a resolution gap in the read path, and the right fix for it is shared or baked
storage — not a `DATABASE_URL` pointing at a gitignored file.

#### 5. Deletion protection: 0/9 → 9/9, and the objection to it was refuted

Offered on 2026-12-07 and **not** recommended, because the repo turned deletion protection off
deliberately to keep `terraform destroy` working for dev teardown. **That trade is void for
these nine: nothing manages them in Terraform.** Verified two ways — no `.tfstate` anywhere in
the repo, and all 123 state objects in both of the account's state buckets parsed with zero hits
for `fsi-control-plane-*`. A destroy cannot delete a resource it has no state for, so this costs
nothing anybody actually has. The argument that blocked it was sound and its premise was not,
which is the second time in this section a correct piece of reasoning rested on a false fact.

**Scoped to the nine evidence tables deliberately.** The other fourteen `fsi-control-plane-*`
tables stay disposable: they are caches and working stores that can be re-derived, and a blanket
23-table change would remove a teardown path that does work for them. Protect what cannot be
re-derived, and only that. Account-wide this moves **0 of 132 → 9 of 132**.

**What it does NOT buy, because 9/9 reads like more than it is:** `DeleteTable` now fails;
`DeleteItem` and `UpdateItem` are untouched, and the principal AVA runs as can still bypass
governance retention. It closes the whole-store-vanishes case — the one the 2026-11-18 creation
date says has already happened once — and nothing about per-item tampering.

Manifest written and flushed before the first write, prior state from a fresh `describe_table`,
each result confirmed by a second fresh read, and the run aborts before any write if a table is
absent. Revert is `--no-deletion-protection-enabled` per table, nine calls in the manifest.

#### 6. A CMK is DECLINED rather than deferred, and the money is not the reason

~$1/month plus KMS request charges is immaterial. **The failure mode is: if the key policy does
not grant the ECS task role `kms:Decrypt` and `GenerateDataKey`, every read and write to the
governance spine fails — a hard outage, not a degrade.** Doing it safely means creating the key,
proving the grant with `simulate-principal-policy`, applying to one table, proving a real read
and write still work, and only then the rest. That is a sequenced change with a live rollback
plan, not a flag flip, and it is the wrong thing to attempt in the same pass as nine other
writes. The honest state is: **three documents claimed a CMK that does not exist, those claims
are now corrected, and the control itself is not in place.**

**1. PITR IS DONE, and the caveat matters more than the figure.** Enabled on the eight tables
measured `DISABLED`, verified by a **fresh** `describe_continuous_backups` per table after the
write rather than from the write's own response. The revert manifest was written and flushed
**before** the first call, recording all eight prior states and a one-command revert each. The
nine names came from executing `audit_evidence_table_names()`, never a name pattern, and the
run would have aborted before any write had a table been absent or in an unexpected state.

**PITR PROTECTS FORWARD ONLY, which is the whole limit of what this bought.** Measured earliest
restorable times: **2026-12-08T08:52:06-06:00** on the eight — the instant of the write — and
`2026-12-04T11:46:48-06:00` on `govern-operations` from its earlier hand-enable. So **nothing
before today is recoverable on the eight.** 9/9 states that a backup now exists; it never states
that history does. And **recoverability is not detection**: a deletion that can be restored is
still one that nothing recorded, so the tamper-evidence position is narrowed, not closed.

Still unchanged, and the good news must not bleed into them: **us-east-2 is 0/9**, deletion
protection is **9/9** as of 2026-12-08 (9 of 132 account-wide, from 0 of 132), and there is still **no CMK** — the nine carry
no `SSEDescription` at all, i.e. AWS-*owned* encryption.

**AND THE FIGURE THIS INVALIDATED WAS ONE DAY OLD.** The `0/9 → 1/9` correction landed
2026-12-07 across ten sites, measured, dated, carrying its method — and the very next action
made it `9/9`. That is this document's own rule firing on itself: **a number that justifies not
doing something is the one most likely to be invalidated by doing it.** All ten sites were moved
again, and the test that pins the digits has now been re-pointed twice in two days. Its sibling,
which asserts the *shape* of the disclosure rather than the digits, needed no edit for any of the
three moves — which is the argument for writing gates that way where a population allows it.

**3. THE REGION DEFAULT WAS CORRECTED, AND ITS OWN COMMENT CONDEMNED IT.**
`environments/dev/variables.tf` defaulted `aws_region` to **us-east-2**, justified in a paragraph
arguing that "a default that is wrong but always overridden in practice is a trap set for the
first person who does not override it, and the failure it produces is silent." **The reasoning is
right and the premise was false** — it claimed us-east-2 was "the demo account's control-plane
region", when task definition `:28` sets `AWS_REGION=us-east-1` on all four running tasks and
us-east-2 is the *local compose* region. So the default was exactly the trap its own comment
describes. Now `us-east-1`, with the measurement and the superseded value recorded in place.

**Given no default was the other candidate and was rejected**, deliberately: `govern_aws_region`
has no default because a governed-fleet region genuinely varies per customer with no right answer
to default to, whereas this root's control plane is somewhere specific and knowable. **The fix for
a default whose premise was false is a true premise, not the absence of one.** Nothing was
deleted in either region.

**Deletion protection and a CMK were offered and remain NOT recommended.** Deletion protection
breaks the deliberate dev-teardown path, and a CMK whose key policy misses the ECS task role is a
hard outage on the governance spine rather than a degrade. Both stay open rather than refused.

### 10.9h The tracked deploy script cannot deploy, which explains the provenance regression

**Measured 2026-12-08, and it closes a question this MR has been carrying open.** The repo
records that the backend sha-tag discipline "held for exactly one deploy, then was dropped",
and blames the fact that `.scratch_deploy_after_merge.sh` is **untracked** — so the tagging step
survives only on one machine. That diagnosis is right and incomplete. **The tracked script
targets resources that do not exist**, which is *why* an untracked one was reached for.

`platform/control_plane/scripts/deploy.sh`, `deploy_aws()`:

| the script targets | measured in us-east-1 |
|---|---|
| `ECS_CLUSTER="ava-litellm-test"` (`:287`) | **does not exist.** The six live clusters are `ava-cp-dev-110193-cluster`, `llm-gateway-litellm-dfe2`, `fdn-110193-langfuse`, `ai-eval-platform-observability`, `sales-recommend-e4078c6a-prod-cluster`, `default` |
| services `ava-control-plane-frontend` **and** `ava-control-plane-backend` (`:402`) | **neither exists.** The live cluster runs **one** service, `ava-cp-dev-110193-service` |
| ECR repos `ava-control-plane-{frontend,backend}` (`:387`, `:396`) | the deployed image is `…/ava-cp-dev-110193-backend` |

Method: `ecs:ListClusters` + `ecs:DescribeClusters` + `ecs:ListServices`, boto3, region passed
explicitly, 2026-12-08. The image URI came from `ecs:DescribeTaskDefinition` on `:28`.

**AND THE SHAPE IS WRONG, NOT JUST THE NAMES.** The script assumes **two ECS services**; the
deployment has one ECS service for the backend and serves the frontend as a **static bundle**
(this repo separately records S3 object metadata and CloudFront invalidation for it). So a
rename would not repair this path — the frontend half has no ECS service to update at all.

**NOT FIXED, deliberately, and this is a scope judgement rather than reluctance.** Correcting it
means deciding the intended topology and then proving the result by running a deploy, which is a
production action. Guessing the names right and leaving the two-service shape wrong would produce
a script that *looks* repaired and fails later — worse than one that fails immediately on a
cluster that is plainly absent.

**It is also not gateable offline**, which is worth stating so nobody looks for the test: the
correct values are AWS facts, so any check is either a live API call or a hand-copied constant
that rots exactly like the ones above. The honest options are a deploy pipeline that owns these
names, or a pre-flight assertion inside the script itself that the cluster and services exist
before it pushes anything — the second being cheap, and the one that would have surfaced this on
first use rather than months later.

### 10.9i The harness-audit store was unconfigurable, and answered empty without asking

**CLOSES THE BACKEND HALF of a defect whose frontend half was fixed on 2026-12-01**, and which
that component's own comment recorded as deferred: *"THE PROPER FIX IS IN THE BACKEND and is NOT
done here."*

`HARNESS_AUDIT_BUCKET` was read as `getattr(settings, "HARNESS_AUDIT_BUCKET", "")` for an
attribute with **zero occurrences in `core/config.py`**. So the default always won: no S3 client
was built, `_list_s3_keys` returned `[]` at its first guard **without making any AWS call**, and
`GET /govern/harness-audit/runs` answered 200 with a bare `[]`.

**FOUR FACTS COLLAPSED INTO THAT ONE `[]`** — no client, unconfigured bucket, a prior S3 failure,
this call failing — **plus a bucket that genuinely holds nothing. Only the last is a
measurement**, and the live answer was always the unconfigured arm. The audit surface published it
as the measurement: a `LiveDataBadge` reading *"the harness audit store answered and holds zero
runs. A measured zero, not a failed lookup."* Nothing answered.

**A `getattr` DEFAULT OVER A SETTINGS OBJECT IS THE TRANSFERABLE PART.** It is a silent fallback
no config inventory can see, and it converts a missing declaration into a permanent wrong answer
instead of the `AttributeError` that would have surfaced it on the first request. The repo already
records the sibling failure — five LiteLLM settings referenced and declared nowhere — but that one
*crashed*, which is why it was found. This one degraded, which is worse.

Fixed in three parts, backend only: the setting is **declared** (default `""`, documented as "not
configured, and the route will answer empty without making any AWS call"); the route reads it as a
**plain attribute**, so removing the declaration now fails loudly; and
`GovernHarnessAuditService.store_failure()` names which arm produced an empty list, following
`GuardrailService.store_failure()` rather than inventing a shape.

**DELIBERATELY NOT the wire shape.** `GET /runs` still returns a bare
`List[HarnessRunManifest]` with no `live`/`source`/`note` triple, because changing it has a
frontend half — and shipping one side of a seam is the defect class this entry is about. The
distinction exists in-process now, so the consumer change has something real to consume.

**Gated with the mirror, which is the half that matters.** A fix that always reported
"unreadable" would satisfy every one-directional assertion and destroy the ability to say "we
looked and there is nothing" — a real governance answer. So the gate asserts both directions, all
four arms are asserted **distinguishable as a set** (per-arm tests pass while two arms share a
message), and a stale reason must be cleared by a later success. **Mutation 5 of 5 killed,
including the always-unreadable mutation**, with all three files restored md5-identical.

### 10.10 The governance-gap rate: the planned aggregate had no data, and the real answer is 60.7%

**THE PLANNED WORK WAS BUILT ON A FALSE PREMISE, caught by measuring first.** The backlog item
read: *"`governed` / `policy_evaluated` / `policy_read_ok` are stored as queryable fields on
every approval row and nothing aggregates them, so 'what fraction of our auto-approvals were
governance gaps rather than policy decisions' is answerable from the data and answered by no
surface."* The second half is true. The first half is false.

**MEASURED 2026-12-02** via boto3 (not the AWS CLI — see the encoding note below), complete
pagination, against both candidate stores in us-east-1:

| store | rows | `governed` | `policy_evaluated` | `policy_read_ok` |
|---|---|---|---|---|
| `ava-cp-dev-*-approval-requests` (**deployed**, per task def rev 28) | 89 | absent ×89 | absent ×89 | absent ×89 |
| `fsi-control-plane-approval-requests` (code default) | 5 | absent ×5 | absent ×5 | absent ×5 |

All 89 deployed rows share a uniform 20-attribute schema and none of the three fields is in
it. `provenance` and `decided` are absent on all 89 too. **So an aggregate over those fields
would have reported nothing over a population of 94 rows** — and if written the obvious way
(counting `False` and `None` together, or dividing by the rows that carry the field) it would
have published *"0 governance gaps"* over a store that contains 54. That is the fabrication
shape this module's siblings keep being fixed for, and building it blind would have created a
new instance of it.

**WHY THE FIELDS ARE EMPTY, and this is the reassuring half.** The current writer
(`agent_registry_client.py`) sets all three on every row and already distinguishes the three
states correctly — `verdict is None` → the engine was never consulted (a WIRING gap),
`governed=False` → consulted and nothing matched (a POLICY gap), `governed=True` → a real
match — and it refuses to fabricate the attribution, emitting *"AUTO-APPROVED WITHOUT
CONSULTING THE APPROVAL POLICY ENGINE"* or *"AUTO-APPROVED WITH NO MATCHING POLICY"* rather
than naming a policy that did not decide. **The code is right; no stored row was written by
it.** The fields are a forward-looking instrument with an empty population, not a defect.

**THE QUESTION IS STILL ANSWERABLE TODAY — from different fields.** `policy_id` and
`verdict_snapshot` are present on all 89 rows and co-vary perfectly:

| `policy_id` | `verdict_snapshot` | rows |
|---|---|---|
| absent | absent | **54** |
| present | present | 35 |

Zero mixed cells, so they are one signal. The 54 are **all `status: approved`**, all
`resource_kind: registry_record:agent`, and all carry
`policy_name: "AVA Default: Application deploy auto-approves"` with no policy id and no
snapshot. The 35 that did match split 22 approved / 13 pending and are all
`required_role: OPERATOR`.

> **So the measured governance-gap rate is 54 of 89 = 60.7% of the deployed approval history
> approved with no evidence that any policy was consulted** — and the three rows of
> `registry_record:agent` that *did* match a policy carry *"Agent register requires
> OPERATOR"*. The unmatched path did not merely fail open; it recorded the name of a
> permissive application-deploy policy over an agent registration that the applicable policy
> would have routed to an operator.

**ONE OF THE 54 POSTDATES THE FAIL-CLOSED FIX, and it is the live item.** §6 obligation 3 is
genuinely closed — `evaluate()` has returned `require_approval` on a no-match since
2026-11-16, with a measured coverage table showing 7 reachable `(kind, action)` pairs and 0
uncovered. Splitting the 54 on that date: **53 on or before it, 1 after** —
`created_at 2026-11-24T15:25:23`, `request_id ebc7eb54-…`, approved,
`resource_kind registry_record:agent`, `action publish`, `requested_by system`. Zero *matched*
rows were created after the fix, so the only post-fix row in the store is the unmatched one.

Its own stored evidence names the path: `decisions[0].comment` begins *"Auto-approved by AVA
policy (Foundry deploy hook…"* and `justification` reads *"Auto-published from Foundry
deploy (template=…)"*. **That wording exists nowhere in the current tree** — the three comments
the current writer can emit are all different — and `action: publish` is not among the seven
`(kind, action)` pairs the engine's coverage table enumerates. So a writer reached this table
on 2026-11-24, stamped a policy NAME with no policy id and no verdict snapshot, and recorded a
decision comment *claiming a policy approved it*.

**SETTLED 2026-12-02: A STALE DEPLOYED IMAGE, not a second write path — and it was settled
from the repository, without CloudTrail.** Three measurements, in order:

1. **There is exactly one writer, and it always stores the field.** Seven files call
   `enqueue_approval` (`a2a`, `agents`, `custom_resources`, `deployments`,
   `identity_providers`, `mcp`, `skills` — enumerated by an AST walk, not a grep, because
   `approval_policy_engine.py` *quotes* the call in several comments). All seven reach the
   single `enqueue_approval`, which writes `"policy_evaluated"` into the item unconditionally.
2. **That field entered the writer on 2026-11-16** (`ee7e2fd9`) and reached main on
   **2026-11-18** (`92455ac3`) — six days before the row.
3. **The row carries two independent pre-fix signals.** It lacks `policy_evaluated`, *and* its
   decision comment uses the *"Auto-approved by AVA policy"* wording that dates from
   `9420791d` (**2026-08-08**). The current writer cannot emit that string at all.

So the code that wrote that row predates 2026-11-16. No bypass is required to explain it, and
none is implied.

**THE REUSABLE ASSET, which is worth more than the single row.** Because every write path
stores the field, **an approval row lacking `policy_evaluated` dates the code that wrote it.**
That makes the approval store an independent **deployed-code freshness probe** — and it is
currently the *only* answer available, since CLAUDE.md records the sha-tag discipline holding
for exactly one deploy before being dropped, leaving the running image tagged `latest` only
and the task definition referencing the repo untagged. ECR cannot say which commit is
deployed; the governance data can say it is older than a given date.

Gated by `tests/test_approval_row_dates_the_deployed_code.py` — a cardinality pin on the seven
callers (an eighth writer that omitted the field would make pre-fix and current rows
indistinguishable and the probe would silently report "fresh" for stale code, which is the
reassuring and therefore dangerous direction), plus assertions that the field is a stored KEY
rather than only a computed local and that it is still derived from `verdict is not None`
rather than a literal. 4 tests, 4 of 4 mutations killed.

**AND A CORRECTION TO THIS SECTION'S OWN EVIDENCE.** It originally offered *"`action: publish`
is not among the seven `(kind, action)` pairs the engine's coverage table enumerates"* as
support for the bypass hypothesis. **That inference is invalid.** `agents.py:285` evaluates
with `action="register"` while the stored row records `action="publish"` — the stored value is
the *registry's* label, not the evaluated action. Measured: **14 of the 35 rows that DID match
a policy store `publish`**, which is only possible if a stored `publish` is compatible with
the engine having been consulted on `register`. A stored action is therefore never evidence
about what the engine was asked; reconciling a row against the coverage table requires the
route's literal. Pinned in the same test file so the mistake is not re-made.

**THE AGGREGATE IS BUILT — CLOSED 2026-12-02.** `ApprovalScopeCoverage.policy_evidence`
carries a `PolicyEvidenceCensus`, counted during the SAME scan (counts, not rows — the read
object keeps only the *attributed* rows, so a store-wide question cannot be answered from it
after the fact). Extended the existing endpoint, so the route count stays at **746**.

Two signals, two independent reconciliation identities, neither merged:

| | buckets (each partitions `store_total`) | today |
|---|---|---|
| the tri-state fields | `fields_governed` / `fields_policy_gap` / `fields_wiring_gap` / `fields_absent` | 0 / 0 / 0 / **89** |
| the legacy evidence | `evidence_complete` / `evidence_absent` / `evidence_partial` | 35 / **54** / 0 |

plus `fields_store_unreadable` as an explicit **overlay, not a fifth bucket** (a row can be
counted there *and* in one of the four, because "the policy store was unreadable" qualifies a
verdict rather than replacing it), and `approved_without_evidence` = **54**, asserted to be a
subset of `evidence_absent`.

Rates, and the asymmetry between them is the point:
- `evidence_absent_rate` = **0.6067** — the headline.
- `fields_coverage_rate` = **0.0**, which is CORRECT and not an inconsistency: its denominator
  is `store_total`, so 0.0 means "rows exist and none carries the fields" — a measurement.
- `field_gap_rate` = **None**, because its denominator is `fields_present` = 0. 0/0 is
  undefined and 0.0 would report *"no governance gaps"* for a signal that measured nothing.
  The model refuses the 0.0 combination outright rather than trusting the service to remember.

**TWO CLASSIFIER TRAPS THE MEASUREMENT CAUGHT, both of which would have inverted the
headline rather than merely blurring it.**
1. **`if not item.get("policy_evaluated")` merges ABSENT with False.** The field is
   `Optional[bool]` and all three states are facts. Against the deployed store that mistake
   reports **89 WIRING gaps** — each one an instruction to go and wire an engine into a path
   that is already wired — where the honest answer is 89 *unmeasured* rows. The classifier
   tests `is True` / `is False` against an explicit sentinel, never truthiness.
2. **`"verdict_snapshot" in item` is True for every row in the store.** The 54 rows with no
   policy carry the KEY holding an EMPTY map, so a membership test scores 89 of 89 as having
   evidence and publishes a gap rate of zero — the exact opposite of 60.7%. Emptiness is
   checked, not presence.

Verified two independent ways: driving `coverage()` against the live deployed table reproduces
the boto3 census exactly (35 / 54 / 0, `approved_without_evidence` 54, rate 0.6067,
`field_gap_rate` None). 95 tests in the file, **9 of 9 mutations killed** — including both
traps above, a wiring/policy swap, a 0.0 gap rate, pending rows counted as approvals, and the
census never being carried off the scan.

The census also NARRATES: a rate with no sentence beside it gets read as a score, so the note
says in words that N rows are approved while carrying neither a policy id nor a verdict
snapshot, and that this is a governance gap rather than an approval.

**AND IT NOW REACHES A SCREEN — 2026-12-02.** Re-deriving first turned up something worse than
"the census is not rendered": `approvals/coverage` was **not in `api/client.ts` at all**, so the
whole endpoint was unreachable from the UI and the census had been built onto an endpoint no
component called. Closed by `PolicyEvidencePanel`, mounted on the portfolio's **approvals tab
above** `<UseCaseApprovals />`.

- **Store-wide figures sit on a store-wide surface.** Not inside the per-use-case panel —
  restating a one-read figure beside a single use case invites a reader to believe that row
  was measured independently, which is the stated reason the backend keeps
  `ApprovalScopeCoverage` separate from `UseCaseApprovalsResponse`.
- **Fetched OUTSIDE the board's `Promise.all`.** Inside it, one failing read rejects the whole
  chain and blanks the board, so an approval-store outage would present as *"the portfolio
  could not be read"* — a claim about the wrong thing. It carries its own honesty triple,
  because the two are different reads of different tables.
- **`field_gap_rate: null` renders as "not measured", never `0%`.** The model already refuses
  a 0.0 in the response; that protects the response and not the screen, where
  `(rate ?? 0) * 100` puts the null straight back. The two zeros on this surface mean opposite
  things and the panel keeps them apart: `evidence_absent_rate` of 0.0 is a real measurement
  and renders as a number, while a null gap rate renders as a hedge **and says why** — the
  writer sets those fields on every row, so an all-absent population means no stored row came
  from it.
- A failed read says *"unknown rather than empty"*; a pre-request state renders **nothing**
  rather than a zeroed census.

11 rendered tests via `renderToStaticMarkup` (no jsdom, no new dependency — the pattern
`test_rbac_role_affordance_rendered.test.ts` established), **6 of 6 mutations killed**,
including the `(rate ?? 0)` regression and an every-rate-hedges inversion. Full frontend gate:
`TSC_EXIT=0` with 0 `error TS`, **195 files / 5415 tests passed**.

**METHOD NOTE, because it cost a wrong-looking result.** `aws dynamodb scan --output json`
redirected to a file **died mid-write** with
`'charmap' codec can't encode character '→'` — a `→` in a `justification` field against
Windows cp1252 stdout — leaving a TRUNCATED JSON file whose first parse error was at line 842.
The scan itself had succeeded (`--select COUNT` returns 89). `PYTHONIOENCODING=utf-8` did not
fix it. Read DynamoDB through **boto3** for anything that may carry non-ASCII text; a
half-written scan file is the dangerous shape, because a line-oriented reader would have
silently under-counted instead of failing.

## 11. Action plan — 2026-12-03

Written here rather than left in a session transcript, because this file is TRACKED and
`CLAUDE.md` is not: a plan that exists only in one machine's chat history is invisible to
anyone who clones the repo, which is the same failure as a correction that lands only in a
reply. Ordered by risk, not by size.

### 11.1 Land the finished work — the largest risk in the list, and nearly the smallest task

**Nothing is committed.** Roughly 3,900 added lines across 11 files, both suites green
(backend 10,167 passed / 6 skipped; frontend 195 files / 5,481 tests), typecheck clean.

The risk is not that the work is wrong, it is that it is UNCOMMITTED. `30d82074` is in this
repository's history because a file changed mid-staging and the commit captured a live
`# MUTATION` plus a typecheck error. A long-lived dirty tree is how that happens, and this
tree has been dirty for a full working session across two trees.

  * Branch from `main`. The local tip is behind it and fully contained in it.
  * Split by story, not by file: the portfolio layout and honesty work; the AWS client cache;
    the §10.9e measurement. Three different arguments that should be reviewable apart.
  * `scripts/scan-staged-secrets.sh && scripts/check-staged-imports.sh` ahead of each commit.
    The second one asks whether the STAGED TREE imports, which no test in the repo can.
  * The MR description has to be pasted by a human: `glab` here is configured for gitlab.com,
    not `gitlab.aws.dev`, and its token 401s.

### 11.2 Two defects left, both small and both understood

  * **CLOSED 2026-12-03 — the within-test monkeypatch hole.** A client cached before a
    `boto3.client` patch was installed defeated the patch: reproduced both orders, then fixed
    by putting the constructor identities in the cache token, so a replaced constructor is an
    ordinary miss. 4 of 4 mutations killed. The surviving first attempt is the useful part of
    the record: dropping the SCOPED half of the identity left all 41 tests green, so half the
    fix was shipped untested until a test for `Session.client` was added.
  * **CLOSED 2026-12-03 — the derived kind-map gate, proven in place.** The frontend
    `UNMEASURABLE_KIND` map is derived from the Python enum instead of a hand-kept list of
    eleven strings. Proven by adding a twelfth member (`NOT_YET_MIRRORED`) to the real model
    file and running the frontend gate: 12 passed before, **1 failed / 11 passed** after, with
    exactly one test failing rather than collateral - so the gate, and only the gate, noticed.
    Model restored md5-identical.

    The old pin stated this hole in its own comment: it went red if the map SHRANK and
    "cannot notice a TWELFTH kind added to the backend enum" - which is the direction that
    actually happens, and did, five times across 2026-12-01 and 12-02. Only the frontend gate
    was graded here on purpose: growing the enum turns BACKEND gates red too (the totality
    gate over verdict classes exists so a new kind cannot inherit a disposition silently), and
    running both would have conflated two different claims.

### 11.3 Decisions that are the operator's, and that block real progress

  * **§10.9e is the one that matters.** Every tier attestation and every gate disposition in
    the estate belongs to a use case the registry does not list; the fourteen real ones carry
    a stage and nothing else. Two dispositions remain live: treat the tier and gate stores as
    empty for this estate, or SEED attestations for the fourteen. Only the second makes
    §10.9d's 29 wired evaluators observable on registry data, which is the whole purpose of
    the gate engine.
    **AND SEEDING IS NOT A DATA MIGRATION, which is why it is listed here rather than done.**
    A tier attestation carries an `approver`, a `tier` and a `recorded_at`. Writing one
    asserts that somebody approved a tier, so seeding without a real approver and a real
    decision is MANUFACTURING GOVERNANCE EVIDENCE - the same class as the random number this
    platform once rendered as a SHA-256 hash. It needs a name and a decision, not a script.
    **The third disposition is withdrawn**: "migrate the orphan rows under §10.9a" assumed
    §10.9a had an executable management plan, and the 2026-12-04 supersession at the top of
    that section establishes it does not - its root holds no state and manages nothing.
  * D7's row choice (§10.8) and the catalog `is_primary` change remain deferred exactly as
    recorded. Do not apply either unasked. D7 additionally carries a REFUTED authorisation:
    the row named for deletion is the one consistent with the catalog, so the authorisation
    does not transfer and a fresh decision is needed on which row survives.
  * **§10.9a is no longer "apply the planned migration".** Its premise did not survive
    measurement. The live decision is how 12 declared-and-unmanaged tables should be managed
    at all - import them into a root with real state, re-declare them where the live
    `ava-cp-dev-*` tables are managed, or delete the dead root so it stops reading as
    authoritative. See the supersession block in §10.9a.
  * **CLOSED 2026-12-04: `cryptography` is pinned** at `==49.0.0`, verified against all five
    declaring floors with `pip check` clean. Deliberately not downgraded to align the two
    co-resident OpenSSL versions; the reasoning is in §11.4 and in `requirements.txt`.

### 11.4 Structural items that have each already caused an incident

  * **Deploy provenance, backend.** The sha-tag discipline held for exactly one deploy and was
    dropped the next, because the script that applies it is UNTRACKED. Land the tagging step
    in a tracked script or pipeline, or pin the task definition to an immutable tag so an
    untagged push cannot be deployed at all. A one-deploy fix is not a fix.
  * **Deploy provenance, frontend.** Served-bundle metadata is empty and the bundle carries no
    build stamp, so "which commit is the frontend serving" has no answer. A content-hashed
    filename identifies BYTES, never a commit.
  * **The segfault is LOCATED, NOT ROOT-CAUSED — 2026-12-04.** `faulthandler` caught one, and
    the trace is the first hard evidence: `Windows fatal exception: access violation`, with
    the faulting thread in `ssl.py do_handshake` reached through
    `urllib3 ssl_wrap_socket` -> `botocore httpsession.send`. 36 threads dumped, 41 frames
    inside `ssl_wrap_socket`, one in `do_handshake`.

    THE DRIVER IS NOT REQUEST COUNT. This death served TWO requests; the earlier one served
    828. What they share is many threads establishing TLS at once - `cache_prewarm` fan-out at
    startup here, aggregator fan-out under load there. `cloudtrail_paging` is the loudest frame
    in the trace and is NOT the breadth: it is capped at `CT_MAX_WORKERS = 2` and accounts for
    4 of 36 threads. The breadth is `_WARM_CONCURRENCY = 4` warmers each spawning their own
    nested executor, which is the tokens-times-fan-out multiplication recorded above.

    ONE CONFIRMED LATENT HAZARD, worth fixing on its own merits whether or not it caused this:
    **TWO MAJOR VERSIONS OF OpenSSL LIVE IN ONE PROCESS.** CPython's `_ssl` links OpenSSL
    3.0.15 (3 Sep 2024); `cryptography` 49.0.0 bundles OpenSSL 4.0.1 (9 Jun 2026). Two
    runtimes, each with its own error queues, thread-local state and provider config, in one
    address space. Aligning them means pinning `cryptography` to a build against 3.x, which is
    a dependency decision with its own risk and is therefore an operator call.

    FOUR REPRODUCTION ATTEMPTS, ALL NEGATIVE, recorded with their parameters so nobody repeats
    them. (1) Isolated concurrent handshakes, fresh context per connection as urllib3 does:
    168 handshakes, waves to 64 concurrent - no fault. (2) BOTH OpenSSL runtimes exercised
    simultaneously, handshakes plus RSA signing, to 128 threads - no fault. (3) The fatal
    request profile against a live process - INVALID, and the tell is in the timings: after the
    first wave every response came from the TTL cache (0.2s against 14.4s cold), so it
    exercised almost no handshaking. (4) Six startup trials, three with prewarm ON and three
    with it OFF - **0 of 3 faulted in each arm**, so prewarm is not reliably causal either.

    SO IT IS INTERMITTENT AND CANNOT BE TRIGGERED ON DEMAND, and that is the blocker rather
    than a missing idea: a fix that cannot be tested against a reproduction is a guess. The
    highest-value next step is therefore DETECTION, not a fix - set `PYTHONFAULTHANDLER=1` in
    the backend image so the next fault writes a traceback into the container logs instead of
    producing a bare exit 139. The env var works for any invocation, which matters because the
    Dockerfile `CMD` calls the `uvicorn` console script and so cannot take `-X faulthandler`.

    **DONE 2026-12-04: `ENV PYTHONFAULTHANDLER=1` is in `backend/Dockerfile`**, with the cost,
    the benefit and the disclosure judgement stated beside it and gated by
    `tests/test_backend_image_arms_faulthandler.py` (which also pins the console-script premise
    the ENV choice rests on, so the reasoning cannot outlive its facts). The handlers cover the
    fatal signals only and are inert until one arrives - no sampling, no polling, no measurable
    runtime cost. A dump carries file paths, function names, line numbers and thread ids and NO
    argument values or locals, so it cannot disclose a credential, an account id or an ARN; the
    `/app/src/...` paths it does reveal are already in every application traceback the app logs.

    **BUT IT ARMS THE IMAGE, AND ALL FOUR DEATHS WERE THE HOST-RUN BACKEND.** Found by an
    adversarial read rather than by the change's own author, and it is the kind of gap that
    otherwise reads as "faulthandler is armed, we are covered". Nothing in the repository arms
    it for the host path: a grep of `platform/` and `infrastructure/` finds the Dockerfile and
    its own test as the only mentions, and no tracked script starts uvicorn on the host at all
    (`env-drift.sh` names `venv312` but does not run the server). The host-run invocation is
    ad-hoc on one machine, so there is no tracked artefact to fix - which is the same root cause
    as the sha-tag regression recorded above, where the discipline lived in an untracked script
    and survived exactly one deploy.

    So: the next fault IN A CONTAINER writes a traceback; the next fault in the configuration
    that has actually faulted four times still produces a bare exit 139. Until a host runner is
    tracked, that path needs `PYTHONFAULTHANDLER=1` set by whoever starts it - which is how the
    one trace that exists was captured.

  * **A MEASURED SCALING DEFECT ON THE FAULTING PATH, FIXED 2026-12-04 - and it is NOT a claimed
    fix for the fault.** `max_pool_connections` was set NOWHERE in the codebase, so every client
    built through `core/aws_clients.py` took botocore's default of **10** while the process's own
    declared ceiling on concurrent blocking handlers is **40**. Since 2026-12-03 one client is
    SHARED process-wide per (service, region, config, kwargs, credential set), so that single
    pool is what every thread borrows from. Measured over the real network against one shared
    cached client, 2026-12-04 (reported by the session that found the defect; the mechanism and
    the arithmetic below were re-derived independently, the network run was not repeated):

    | concurrent calls | TLS handshakes | urllib3 "pool is full, discarding" warnings |
    |---|---|---|
    | 5 | 5 | 0 |
    | 10 | 5 | 0 |
    | 20 | 8 | 8 |
    | 40 | 17 | 17 |

    Handshakes track overflow 1:1, and the mechanism is in urllib3's source rather than in a
    guess: `HTTPConnectionPool._put_conn` does not queue a return into a full pool, it closes
    the connection and logs that warning, so the next caller must negotiate TLS again. **The
    system manufactured handshakes in proportion to how far concurrency exceeded 10 - and
    handshake is the frame that faulted.** Re-derived deterministically with no network in
    `tests/test_aws_client_pool_sizing.py` (urllib3's real pool, `_new_conn` counted rather than
    dialled): at `maxsize=10` and 40 simultaneous borrowers the warm wave re-handshakes 30
    times; at the derived ceiling it re-handshakes 0. **The simulated figures are LARGER than the
    network ones and that is expected rather than a contradiction** - 17 of a possible 30, 8 of a
    possible 10 - because real calls overlap only partially while the deterministic version
    borrows all N before returning any, i.e. it measures the worst case the live run approached.
    The 1:1 relation between an excess borrower and a fresh handshake is identical in both.

    **The number is DERIVED, not chosen.** `default_config()` now sets
    `max_pool_connections = max(resolve_total_tokens(), botocore's MAX_POOL_CONNECTIONS)` - the
    first term from `core/threadpool.py`, the single source for `BACKEND_THREADPOOL_SIZE` and
    anyio's default of 40, and the second as a floor so lowering the handler ceiling (the
    resolver accepts 4) cannot make reuse worse than the shipped default. A hardcoded literal
    beside a configurable limiter is the stale-figure pattern this repo keeps paying for. Three
    consequences worth stating because each is easy to get wrong:

      * **A pool is a RETENTION ceiling, not a preallocation.** urllib3 fills it with `maxsize`
        None placeholders, so raising it costs no socket, no descriptor and no memory until the
        concurrency is actually present. Verified on a constructed client, not assumed.
      * **Only the DEFAULT config gains it.** `client()` promises a caller's config is "used
        verbatim" and seven distinct profiles exist in `services/`, three with retry settings the
        code documents as load-bearing. Both directions are gated.
      * **It bounds the per-client case and does not make the system unbounded-safe.** The 30
        nested `ThreadPoolExecutor` sites still multiply past the token count; a fan-out wider
        than the pool degrades exactly as before, which is slow rather than wrong.

  * **THE OpenSSL SKEW, ASSESSED 2026-12-04 - and the assessment changes the risk picture.**
    Both runtimes really are resident in one address space, measured rather than inferred: a
    process that imports nothing but `src/main` maps `libssl-3.dll` + `libcrypto-3.dll`
    (CPython's `_ssl`, OpenSSL 3.0.15) **and** `cryptography/hazmat/bindings/_rust.pyd`
    (OpenSSL 4.0.1), with `jose` in `sys.modules` - so it arrives through `core/security.py`'s
    JWT path at import time, not lazily under load. Enumerated with `EnumProcessModules` against
    the process's own module list.

    **`cryptography` 49.0.0 STATICALLY links its OpenSSL.** `_rust.pyd` is 9.9 MB, imports no
    `libssl`/`libcrypto` DLL at all (only Windows system DLLs), and carries both the literal
    `OpenSSL 4.0.1 9 Jun 2026` and OpenSSL's own internal error-string tables inside the binary.
    No OpenSSL DLL ships anywhere in the venv. That matters: the two runtimes cannot alias each
    other's symbols the way two DLLs of the same name would, which removes the sharpest version
    of this hazard. What remains is two independent copies of OpenSSL's global state (error
    queues, thread-locals, provider config) in one process - a real hazard, but one that only
    bites code that crosses between them, and nothing in `src/` does: `_ssl` serves botocore's
    transport and `cryptography` serves token verification.

    **Cost of pinning, now known rather than guessed.** Five installed distributions declare
    `cryptography` and four of the five only under an EXTRA: `PyJWT 2.8.0` (`>=3.4.0`, extras
    `crypto`/`dev`), `python-jose 3.3.0` (`>=3.4.0`, extra `cryptography`), `dnspython 2.8.0`
    (`>=45`, extra `dnssec`), `passlib 1.7.4` (unpinned, extra `totp`), and `moto 5.0.0`
    (`>=3.3.1`, unconditional - a test dependency installed into the image because one
    `requirements.txt` serves both). `requirements.txt` pins `python-jose[cryptography]==3.3.0`
    and `PyJWT[crypto]==2.8.0`, so every floor is `>=` and **any 3.x-linked `cryptography`
    satisfies all five**. `dnspython`'s `>=45` is the highest floor and is extra-gated.

    **TWO LIMITS ON THIS MEASUREMENT, STATED BECAUSE THE SECOND IS ITSELF A FINDING.** (1) It
    was taken on the HOST venv (Python 3.12.8); the image is `python:3.11-slim`, whose `_ssl`
    links Debian's OpenSSL, and the Docker daemon was down, so the image's own pair is
    unmeasured. (2) **`cryptography` is NOT PINNED anywhere.** `requirements.txt` declares it
    only through `python-jose[cryptography]` and `PyJWT[crypto]`, both `>=`, so the version
    installed at image build is whatever PyPI served that day - the component carrying its own
    statically-linked TLS stack is the one dependency in the file whose version nobody has
    recorded, and it changes silently on every rebuild. That is the same unattributable-build
    shape as the sha-tag item at the top of this section, one layer down.

    **RECOMMENDATION: do not pin, and do not treat this as the fault's cause.** Reasons, with
    the tradeoff stated: the skew is NOT implicated by any evidence (reproduction attempt 2
    exercised both runtimes together to 128 threads with no fault); static linking removes
    symbol collision; pinning `cryptography` back to a 3.x build moves the AUTH STACK's
    transitive dependency - a change whose failure mode is "tokens stop verifying" - and
    forfeits ~20 months of OpenSSL security fixes to mitigate a hazard nothing has yet
    attributed a failure to. The cheap half is available and is what should be taken first: the
    two surfaces are already separate, so if a future fault trace shows frames from BOTH
    runtimes, pin then. This is an operator decision either way and no dependency was changed.

    **THE ONE CHANGE WORTH MAKING IS NOT A DOWNGRADE, IT IS A PIN AT THE CURRENT VERSION.**
    Adding `cryptography==49.0.0` (or whatever a fresh image resolves) to `requirements.txt`
    costs nothing functionally, satisfies every one of the five `>=` floors, and converts "the
    TLS stack under suspicion is whatever PyPI served on build day" into a recorded fact that a
    future fault trace can be compared against. It is still a dependency edit and so still the
    operator's call, but it is the one with no behavioural risk in either direction.

  * **The fleet limiter.** One uvicorn worker, a 40-token threadpool, and **30**
    `ThreadPoolExecutor` sites nested inside it - so real pressure is tokens multiplied by
    fan-out, not tokens. Driving the dashboard headlessly reaches that ceiling.

    (The count read 31 until 2026-12-04 and that was a GREP figure: an AST walk of `src/` finds
    **30 construction sites across 27 files**, every one passing an explicit `max_workers`,
    while `grep -rn "ThreadPoolExecutor("` returns 31 because the 31st hit is prose inside
    `core/threadpool.py`'s own docstring. The same grep-versus-AST gap is already recorded in
    `core/aws_clients.py` for client-construction sites, where five grep hits were comments.
    Nothing about the limiter argument changes; the figure does.)

    **WORKER COUNT, RECOMMENDED 2026-12-04 AND NOT CHANGED: stay at 1 here, and make it 2 only
    once the host is not the constraint.** The conventional production answer is more workers -
    each process gets its own OpenSSL state, its own connection pools and its own share of the
    thread pressure, which is exactly the pressure the one captured trace was under. The cost is
    that every in-process cache multiplies per worker, and this app is cache-heavy by design:
    the client cache (bounded at 256 entries, ~246 KiB each, so ~30 MiB at the expected 122),
    every `core.ttl_cache` entry, and the pre-warmer's whole sweep - which would run N times
    over, N-way duplicating its AWS reads against an account that has already produced
    `ThrottlingException` at `_WARM_CONCURRENCY = 4`. **And there is no copy-on-write relief to
    hope for**: uvicorn 0.27.0 spawns workers with `multiprocessing.get_context("spawn")`
    (`uvicorn/_subprocess.py`), so each worker is a fresh interpreter that re-imports the whole
    app rather than forking a warmed parent - N workers cost N times the import, not N times a
    delta. Measured floor: importing `src/main` with
    no startup hook, no warm cache and no request served is **170 MB RSS** (host venv, Python
    3.12, read with `GetProcessMemoryInfo` on the process itself; the image is 3.11-slim, so
    treat this as an order rather than as the container's number). A live worker with warm
    Govern caches is materially more than that, and is **UNMEASURED** - checked at 2026-12-04
    09:00 and there was no live worker to sample: nothing was listening on 127.0.0.1:8000
    (`netstat` shows no :8000 at all) and the Docker daemon was down, so neither the host
    process nor the container could be read. Note what that means on its own: the backend that
    was running is gone, and a native fault and an ordinary stop leave the same evidence. This
    host is
    at **18.6% free of 31.4 GB** with the harness having stopped background processes three
    times in one day for memory pressure. So a second worker costs at least another 170 MB and
    plausibly 300-500 MB once its caches warm, plus a duplicated prewarm sweep against a
    throttling-prone account, for a latency benefit nobody has measured a need for - the pool
    sweep in
    `core/threadpool.py` found no pool size between 16 and 120 distinguishable through run-to-run
    noise, because this workload is bound by AWS latency and not by threads. Conditions that
    would change the recommendation, in order: a second native fault AFTER this change (process
    isolation then buys crash containment, which is worth real memory); sustained
    `queue_depth > 0` on `GET /health/threadpool`; or deployment onto a host where RSS is not
    the binding constraint. If workers are ever added, `core/threadpool.py`'s arithmetic becomes
    `N x tokens` and its own docstring says the per-process number should come DOWN, not stay -
    and the pool size derived in `aws_clients.default_config()` follows that number
    automatically, which is the point of deriving it.

### 11.5 The audit with the best measured yield

Four gates were repaired on 2026-12-03, all the same shape: a bare pattern silently measuring
a SMALLER population than its own comment claims. The `legalFor(...).includes(` count was 2 of
4 real calls, because `[^)]*` cannot cross the paren in `stageOf(dragging)`. A `useEffect`
ban guarding a property its comment calls "the one thing a pre-fill must never do" could not
match any realistic effect, for the same reason. An `indexOf(stage) + 1` ban was evadable by
writing `indexOf(stageOf(row)) + 1`. And a kind map hand-listed eleven strings beside a
readable enum.

This class is already documented in the repo at a known scale - 29 unsafe lists across 19
files, mutation-confirmed, of which five are fixed - and it has produced a real finding on
every single pass anyone has made at it. The reason it recurs is that the pattern READS
careful. Two rules worth applying to the remaining 24:

  * A NEGATIVE assertion that cannot match is strictly worse than a positive one, because a
    positive that cannot match fails LOUDLY (a false alarm) while a ban that cannot match is a
    prohibition nobody is subject to.
  * Prefer a derived population over a corrected list. Where none exists in the obvious place,
    look one tree over before settling for a cardinality pin - the kind-map pin argued no
    population existed in the frontend, and the enum was readable from the backend all along.

### 11.6 The portfolio board's remaining UI items — 2026-12-07

**STATUS: ALL FIVE CLOSED 2026-12-07.** Items 1, 3 and 4 in one commit, then 2 and 5 in a second
once the app was up and the remaining two could be measured rather than argued about. Items 2 and
5 are the ones to read if you only read one thing: **item 2's recorded obstacle was real and its
conclusion was right, and it still took three simultaneous changes to fix - each of which
measured useless on its own.**

**WRITTEN HERE BECAUSE FOUR OF THESE FIVE EXISTED IN NO TRACKED FILE.** Only the first was
recorded, in commit `e84bd9f4`'s message - findable by `git log` but not where anyone looks for
a backlog. The other four lived in a session transcript, which is the same failure this document
keeps correcting in other artefacts: a finding that is not written down is re-discovered rather
than resolved.

**PROVENANCE, PER FIGURE, because a blanket claim about it went false the moment this section
grew.** This paragraph read "Every figure below is a Chrome reading at 1756x906 against the live
response", and that was true of the five items AS FIRST WRITTEN. It is not true of the closures
added underneath them: those carry arithmetic on the 14.4px root (`src/index.css:46`), which is
derivation rather than observation. **Every pixel figure below now says which it is**, and the
closures state plainly that the rendered outcome has not been re-measured - the app was not up
when they landed. Treat an unlabelled number here as a defect in this section.

**1. CLOSED 2026-12-07. THE OCCUPIED LANE'S SHARE IS A CONSTANT, so it does not track how many
cards it holds.** `flex-[5]` against `flex-[1]` was the same mistake as the fixed widths it
replaced, one level up: the right share depends on the content.

`laneGrow = laneIsEmpty ? 1 : 1 + rows.length`, applied as
`style={{ flexGrow: laneGrow, flexShrink: 1, flexBasis: 0 }}`. **It had to be an inline style and
that is not a style preference** - Tailwind resolves arbitrary values by a STATIC SCAN of the
source, so `flex-[5]` works because the literal is there to find and `flex-[${n}]` emits no CSS
whatsoever. A proportional share is not expressible as a class. The gate asserts the style form
for exactly this reason, so nobody "tidies" it back into Tailwind.

The `1 +` is deliberate: a 1-card lane must still out-grow an empty one, and `rows.length` alone
would tie them at the bottom of the scale. Empty lanes keep their `min-w-[4.5rem]` floor and
occupied ones `min-w-[11.5rem]`, so the floors - not `min-w-max` on the container - are what
produce a horizontal scroll when twelve lanes cannot fit.

**VERIFIED: `TSC_EXIT=0` / 0 `error TS`, the honesty gate at 116 tests, the full frontend suite
195 files / 5483 tests / `VITEST_EXIT=0`, and a 5-of-5 mutation sweep** that separately kills a
constant share, an ignored derive, a dropped `flexBasis`, and each of items 3 and 4 below.
**NOT VERIFIED: the rendered pixel outcome.** The projection on this line used to read "roughly
740px and three card columns at ~590px tall"; that was arithmetic on the 14.4px root, the app was
not up when the change landed, and **no figure in this paragraph is a browser reading** - the
previous 461px / two columns / 885px was. Treat the pixel claim as open until someone drives it.

**AND THE PREDICTION ABOUT WHICH GATE WOULD RESIST WAS WRONG, which is the transferable part.**
This line said the work "needs the honesty gate's `laneWidth` ternary parser reworked a third
time". The parser needed nothing - the width ternary survived intact. What broke was `LANE_TAG`,
a regex requiring `class` to be the FIRST attribute: adding `style` before `className` made it
match **0 of 12** lanes and report "expected 0 to be 12", a failure that reads as the lanes having
vanished rather than as the scanner having gone blind. Fixed with `<div [^>]*class="...`. Three
further gates in that file had to be re-pointed from pinned literals to the properties they
defend. That is now **four** gates in one file failing on a legitimate change for pinning an
implementation instead of a rule, and it is the file's dominant failure mode.

**2. CLOSED 2026-12-07. THE STAGE HEADERS SCROLL AWAY, which partly undoes the left-to-right
board.** All twelve now hold position while their cards scroll.

**THE RECORDED OBSTACLE WAS CORRECT, and it is worth restating because it is the reason this
needed three changes rather than one.** `overflow-x: auto` with `overflow-y: visible` is not
something CSS permits - a box cannot be clipped on one axis and visible on the other - so
`overflow-y` computes to `auto` and the board becomes a scroll **container** whether or not it
ever scrolls. `position: sticky` resolves against the nearest ancestor scroll container, so a
header inside a lane pins to the board's box. With no height cap that box's `scrollHeight`
always equals its `clientHeight` (**measured: 436 === 436**), so it never scrolls and a header
pinned to it cannot move. Sticky alone really does buy nothing.

**ONE CORRECTION TO THE OBSTACLE'S WORDING:** it said the header would pin to the board "rather
than to the page's scroll container". The page is not the scroll container either - **the
vertical scroll belongs to the app shell's `<main class="flex-1 overflow-y-auto">`**, and
`documentElement.scrollHeight === clientHeight` at every viewport tested. The conclusion is
unaffected; the named culprit was wrong.

**THE DEFECT IS VIEWPORT-DEPENDENT, NOT DATA-DEPENDENT, and that is why it outlived a board that
had stopped being tall.** At 1756x906 nothing scrolls and the headers are never lost - so a
single measurement at that size says "fixed" and is worthless. At **1756x620**: `<main>` scrolled
382px and the header row went from y=266 to **y=-117 - 12 of 12 stage headers off screen, with
the cards they label still on it.** An earlier pass of mine concluded item 1 had dissolved this;
that was measured at 906px only and was wrong.

**THE FIX IS THREE THINGS, each of which measures useless alone:**

| change | why it alone is not enough |
|---|---|
| `sticky top-0 z-10` on the header wrapper | pins to a container that never scrolls |
| `max-h-[calc(100vh-22rem)]` on the board | gives that container a real scrollport |
| `items-start` → `items-stretch` on the lane row | sticky is bounded by its containing block |

The third is the one that is easy to miss, and it was caught only by measuring after the first
two: an empty lane was 84px against 429px for the fullest, so scrolling 133px carried the six
empty lanes out of the scrollport entirely, header and all. **Sticky plus the cap fixed 6 of 12
and left `headersLost: 6` - the six being exactly the empty ones**, which rendered as six pinned
headers beside six columns of unlabelled blank space. Stretching gives every header a block tall
enough to hold in, and **does not make the board taller**: `stretch` raises the short lanes to
the tallest, and the tallest set the height under `items-start` too.

**MEASURED AFTER ALL THREE, at 1756x620:** board scrolled 133px, `main.scrollTop` stayed **0**,
all twelve headers pinned at **y=260**, `headersLost: 0`, one distinct lane height (429px).
**And no behaviour change at 1756x906:** the cap computes to 589.6px against a 436px board, so it
does not bind - no scrollbar, no nested scroll region, lane widths unchanged at
232/174/174/174/166/166/65x6.

`max-h` rather than `h` is what buys that: it applies only when it is needed. **This is also not
the `max-h-[22rem]` that was deleted** - that cap was on each lane BODY, so twelve lanes scrolled
independently and a card could hide inside a column. This is one cap on the whole board, which is
the standard column-board arrangement. The thing that made the old cap wrong was its scope.

**AND THIS ITEM'S OLD RATIO IS GONE RATHER THAN UPDATED.** It read "the occupied lane is 885px
against empty lanes at 77px - an 11.5x ratio", measured at the constant share item 1 replaced.
`items-stretch` makes that ratio **1:1 by construction**, so the figure is not merely stale - the
quantity it described no longer varies. That is the third figure in this section invalidated by a
change to the thing it measured; see item 3's 54px for the one that had a gate holding it in
place.

**3. CLOSED 2026-12-07. THE EMPTY-LANE NOTICE IS 9px AT ROUGHLY 2.6:1 CONTRAST.**
`text-[9px] text-slate-400` against a near-white lane, flagged by an adversarial review on
2026-12-03. Both notices are `text-[10px] text-slate-500` now - the size that was already the
norm for every sibling caption on this surface, so this aligns rather than invents.

**TWO ELEMENTS CARRIED THE IDENTICAL PAIR AND THE FIRST FIX WENT TO THE WRONG ONE.** This item
names the empty-lane filler ("none at this stage"); the terminal tray's "requires a reason"
carried the same `text-[9px] text-slate-400`, was found first by grepping for the pair, and was
fixed while the item's own element was left faint. Caught only by re-reading this paragraph
against the diff before writing it closed. **Grepping the symptom finds every instance except
the one the backlog describes, because the backlog describes it in prose.** The gate now asserts
the pair is absent from BOTH, so a single-element fix cannot pass again.

**The ratio is COMPUTED FROM TAILWIND TOKEN VALUES, never browser-measured**, and that still
holds - the direction of the change needs no measurement, but its effect on wrapped height does
and has not had one. 9px is below most legibility floors whatever the contrast. The text is
load-bearing: it is the entire reason an empty lane reads as a stage nothing has reached rather
than as a rendering failure.

**AND THE GATE ON THIS ELEMENT WAS ENFORCING A STALE FIGURE, which is the most useful thing
here.** `test_use_case_portfolio_honesty` asserted `toContain('in 54px of room')` and
`'72 - 10.8 - 7.2 = 54px'` over the component's own comment. That budget derives from
`w-20` = 72px - a class that had not been on the element since the lanes went proportional. The
empty arm's floor is `min-w-[4.5rem]` = 64.8px, so the real budget had been **46.8px** for as
long as the gate insisted on 54, and the gate would have gone red on anyone correcting it. It
computes the budget from named inputs now and cross-checks the floor against the code, so the
premise cannot move silently. **A gate over a derived figure must pin the derivation's inputs,
not just its result** - otherwise it outlives the premise and defends the error.

**4. CLOSED 2026-12-07. NARROW-HEADER TRUNCATION IS HOVER-ONLY.** A clipped stage name carried
its full value in `title=` alone, so keyboard and touch users got `Risk Asse...`. The name is
`break-words` now: it wraps, so the full value is on screen at the 4.5rem floor, and `title=`
survives as a convenience rather than as the only route to the text.

This was **measured moot** when it was written - 0 truncated headers at 92-138px lane widths -
and item 1 is what un-mooted it, by pushing empty lanes down to their 64.8px floor where every
multi-word stage name would have clipped. That is why 1 and 4 are one commit: **shipping the
share alone would have reintroduced a defect that measured clean.** The cost is a line of header
height on narrow lanes, which is unmeasured.

The gate that guarded this is the fourth in the file to have pinned an implementation rather than
a rule: it asserted `toContain('truncate')` plus the `title=`, and **that pair is itself the
mouse-only defect** - so the gate required the thing the item asked to remove. It asserts
`break-words`, the absence of `truncate`, and the retained `title=` now.

**5. CLOSED 2026-12-07. 302px OF CHROME ABOVE THE BOARD.** Re-measured at 1756x906 before
touching it: **311px**, of which the stats strip was 29px at y=218 and the fleet-join toggle a
second CARD of 35px at y=261, with a 14px gap between them. The toggle is folded into the strip
and the board now starts at **y=260 - 51px reclaimed**, confirmed in Chrome rather than derived.

**THE PIXELS ARE THE WEAKER HALF OF THE ARGUMENT and the item is closed on the other half.** The
board measured 439px in a 906px viewport with nothing scrolling, so it was not short of room -
this section's own "recorded for completeness rather than urgency" was right about the layout.
What was actually wrong is that the AGENTS ATTRIBUTED caption read **"not measured — enable the
build join below"**: a direction to go looking, for the control that governs the number it is
printed beside. The control now sits three segments to its right on the same line, the caption
names something on screen, and the readable/floor disclosure that lived in the toggle's card sits
with the count it qualifies. That is true at any viewport.

**THE COST FIGURE STAYS RENDERED, not folded into the tooltip with the method**, because the
component's own comment establishes it is not a method note - a label claiming a minute of
latency is a label telling the operator not to click, so an absent or overstated cost suppresses
a real capability as effectively as a bug. Shortened to "a ~15s fleet-wide read, off by default";
the full measurement, its 4.5x correction and its date ride the label's `title=`.

**AND THE OTHER 49px THIS ITEM NAMED DOES NOT EXIST.** It cited "the orphan-records note" as the
second block to fold. `grep -n orphan` over `UseCasePortfolio.tsx` returns **nothing**, and the
66px band at y=70 is the never-scored notice, a different element. Either it never lived on this
surface or it went when the orphan it described was cleared on 2026-12-04. **A backlog item
naming an element that does not exist is the fourth stale figure found in this section** - and
the only one that would have sent someone hunting for a thing rather than correcting a number.

**WHAT IS NOT ON THIS LIST, because it is done:** no lane's content escapes its own bounds (0 of
12, after a grid applied to both arms overflowed all eleven empty lanes by ~59px); the nested
scroll inside a lane is gone; cards carry the five fields that actually discriminate across the
estate and none of the fourteen that do not.

**"The board fits one screen" is now DERIVED rather than measured, and it is worth writing out
because the derivation also names the point where it stops being true.** The Chrome reading that
used to sit here - content 1038px in a 1226px scroller, 12 of 12 lanes visible - was taken at the
constant share. With the proportional share the lanes have no intrinsic width at all
(`flexBasis: 0`), so the board's minimum is the sum of the floors plus the gaps: eleven empty
lanes at 64.8px, one occupied at 165.6px, eleven `gap-1.5` at 5.4px =
**712.8 + 165.6 + 59.4 = 937.8px** against the same 1226px scroller. It fits, with 288px left for
`flexGrow` to distribute - which is why the occupied lane gets wider rather than the board
getting a scrollbar.

**The fallback is designed, not accidental:** were all twelve stages occupied, the minimum would
be 12 x 165.6 + 59.4 = **2,046.6px**, which exceeds the scroller and produces the horizontal
scroll the `overflow-x-auto` is there for. So the floors - not a `min-w-max` on the container,
which was deliberately removed - are what decide between "fits" and "scrolls".

**AND THE "CARDS IN ONE STAGE" CLAUSE THAT USED TO END THIS PARAGRAPH IS ALREADY STALE.** It said
"today's estate has cards in one stage, so the first case holds". Measured in Chrome 2026-12-07:
**11 use cases across SIX occupied stages** - Ideation 3, Prototype 2, Prove Value 2, Submitted 2,
Risk Assessed 1, Threat Modeled 1 - with six empty. That is the promotion work done during this
MR moving rows along the lifecycle, so the number was invalidated by the thing it described,
again. The conclusion survives: six occupied lanes floor at 6 x 165.6 + 6 x 64.8 + 59.4 =
**1,441.8px**, still inside the 1,541px scroller measured at 1756x906, and `scrollWidth ===
clientWidth` confirms no horizontal scroll today.

**THE VERTICAL DIMENSION IS NOW CAPPED TOO, which is new as of item 2.** The board carries
`max-h-[calc(100vh-22rem)]`, so "fits one screen" is no longer only a width property: when the
lanes are taller than the remaining viewport the board scrolls itself with its stage headers
pinned, rather than letting the app shell's `<main>` scroll the headers off the top. At 1756x906
the cap computes to 589.6px against a 436px board and does not bind at all; at 1756x620 it
computes to 303.2px, binds, and 12 of 12 headers hold. **Both halves are measured, not derived** -
unlike the width arithmetic above, which is still arithmetic on the 14.4px root.

## 12. Audit and incident live data: what the telemetry substrate actually holds — 2026-12-08

**MEASURED BEFORE ANY FEATURE WAS DESIGNED, and the measurement changed the design.** Four
independent read-only censuses plus an adversarial reconcile, all against live AWS with the
region passed explicitly on every call. No AWS write was made.

### 12.1 The finding that flips the approach

**The richest agent telemetry in this account is CloudTrail, not the Bedrock invocation log
the module already reads.**

| source | records | attributable to a live agent | window | floor |
|---|---|---|---|---|
| CloudTrail model-invoking events | **8,968** | **975** | 90d | **~2026-09-15** (the account's age) |
| Bedrock invocation log | 685 | 234 | 120d policy | **2026-11-18T22:08:01Z** |

So CloudTrail carries **4.7x the window and 4.2x the attributable records**. Measured by fully
paginated `cloudtrail:lookup_events`, us-east-1, 2026-12-08: ConverseStream 4,528, Converse
3,347, InvokeModelWithResponseStream 979, InvokeModel 114.

**AND ONE AGENT GOT THIS BACKWARDS IN A WAY WORTH RECORDING.** It read
`cloudtrail:get_event_selectors`, saw `DataResources: []`, and concluded that Bedrock
invocations are logged nowhere. The read was correct and the INFERENCE was false:
`Converse`/`InvokeModel` are **management** events, which an empty data-event selector does
not suppress. `InvokeAgentRuntime` *is* a data event, and that is the one true 0.
**A CONFIGURATION FLAG WAS READ AS IF IT WERE THE RECORD** - the same defect class this
document already carries for a template that declares an IAM action proving nothing about the
deployed grant. The records settle it; the flag cannot.

### 12.2 Capture: metadata YES, bodies NO, and the prior framing was too coarse

Earlier entries in this repo say "capture is OFF". More precisely, measured
2026-12-08T18:35Z by `bedrock:GetModelInvocationLoggingConfiguration`:

* **us-east-1** has a `loggingConfig` with a live `cloudWatchConfig` pointing at
  `/aws/bedrock/model-invocations`. All four `*DataDeliveryEnabled` flags are **False**, and
  `s3Config` is **ABSENT**.
* **us-east-2 and us-west-2** have **no `loggingConfig` object at all**.
* **Delivery is HEALTHY**, so the empty-body result is a true zero rather than a broken pipe:
  `ModelInvocationLogsCloudWatchDeliverySuccess` matches `Invocations` on 4 of the 5 days with
  data.
* Settled on the RECORDS, not the flags: `input.inputBodyJson` **0/685** and
  `output.outputBodyJson` **0/685**, against `input.inputTokenCount` **680/685** at the same
  nesting depth. Metadata flows; content does not.

So **metadata capture is on and working**; only bodies are off. That distinction decides
whether a feature is buildable, and the coarser framing would have had us enabling something
that is already enabled.

### 12.3 Three different data floors, each established by query

A retention POLICY is a ceiling. The floor is the creation date and the oldest record.

* **Invocation log — floor 2026-11-18T22:08:01Z**, i.e. ~20 days under a 120-day policy.
  Established three ways that agree: `DescribeLogStreams.firstEventTimestamp`; the oldest
  record by Logs Insights; and `count(*)` returning **685 at 30d and 685 at 120d** -
  identical, which proves a floor rather than a window effect. The group's `creationTime` is
  2026-11-18T16:24:29Z, so it was destroyed and recreated.
  **Last record 2026-12-04T22:35:18Z**, and the ~4-day silence is a real absence of
  invocations, corroborated by three independent stores agreeing on that timestamp.
* **CloudWatch metrics — floor 2026-10-09**, about **40 days EARLIER** than the log's.
* **CloudTrail — floor ~2026-09-15, which is the account's age, not the API limit.** 2-day
  probe slices return events at 85 days ago and **zero** at 88, 89, 90, 91 and 100.
  Corroborated by the oldest IAM role `CreateDate` (2026-09-15) and the oldest log group
  (2026-09-15).

**THE CLOCK, AND IT IS THE MOST TIME-SENSITIVE THING IN THIS SECTION.** Ninety days before
2026-12-08 is 2026-09-09, which is before the account existed - so today the CloudTrail floor
is the estate, not the window. **From ~2026-12-14 the 90-day `LookupEvents` limit starts
destroying real history**, and `cloudtrail:list_event_data_stores` returns **0**, so no Lake
retains it. Any 12-month or annual-attestation figure built on CloudTrail after that date
would be fabricated.

### 12.4 The join: YES on AWS telemetry, NO on AVA's own stores

**These are two different answers and conflating them is the trap.**

**The key that works - the AgentCore execution role ARN.** `list_agent_runtimes` paginated =
**55 runtimes** in us-east-1 (us-east-2 and us-west-2 both 0); `bedrock-agent:list_agents` =
**0**, and the paginator completed without raising, so that is a measured absence rather than
an unread store. `get_agent_runtime` returns a `roleArn` for **55/55 with 0 errors**, and the
55 role-name segments are **55/55 distinct** - a genuine 1:1. Joined against
`userIdentity.sessionContext.sessionIssuer.userName`, **0 of 8,968 events lack the key**.

**DO NOT STRING-MATCH THE ROLE NAME TO THE AGENT NAME.** It is a lossy truncation -
`AgentCoreRuntime-ava-portfoli-8dc56e-strands-useast1` for
`ava_portfolio_intelligence_workbench_strands` - so a name join mis-attributes or drops
agents. Join on the ARN.

**The key that does not exist - AVA's own audit and incident stores.** Measured on
`fsi-control-plane-govern-audit`, n=105: **6 rows carry any agent reference** (5 distinct
values) and **0 of 5 resolve** to a live runtime, by name, by id or by substring either
direction. Two of the five are the same agent in two vocabularies in one column.
`control_action.agent_id` is non-null on **2 of 82**. And **`AuditEvent` has no correlation
field of any kind** - the exhaustive inner-`data` key list is
`action, actor, agent, category, control_action, control_id, created_by, decision_context,
evidence, framework_id, id, severity, summary, ts`. No `trace_id`, no `session_id`, no
`request_id`, no ARN. There is no path from an audit event to a trace and **none can be
computed from what is stored**. All 6 incidents are `[DEMO]` seeds and 0 of 21
`affected_agents` references resolve.

**Consequence: per-agent audit evidence is buildable today from AWS telemetry and NOT from
AVA's own stores at any coverage.** No dashboard work changes that - the identifier was never
written. The structural fix is to stamp the runtime ARN at WRITE time, keeping the free-text
name as a display label; it back-fills nothing, which is the argument for doing it sooner.

### 12.5 A majority of the fleet will be empty, and that is the finding

At most **11 of 55** agents have CloudTrail evidence; **6 of 55** have an AgentCore metric
datapoint in 60 days; **3 of 55** have Application Signals series. Build with **55** as the
denominator and the empties labelled, or do not build it. And the four largest "AI callers"
in the account are **not agents** (`llm-gateway-litellm-dfe2-ecs-task` 3,128,
`ava-demo-bedrock-eval` 2,510, `ava-cp-dev-110193-ecs-task-role` 1,245,
`ava-cp-dev-110193-codebuild-role` 994) - so any "agent activity" headline that omits the
denominator is inflated roughly 9x.

**Two inventory corrections.** The fleet is **55 runtimes, not the 31 this repo records** -
that figure is superseded, and anything phrased "of 62 agents" or "of 38 agents" is now an
invention. And **7 of 55 carry `ava:use-case-id`**, which refutes the recorded "0 of 55,
2026-11-29". Separately, **43 of 58 log groups** under `/aws/bedrock-agentcore/runtimes/`
name a runtime that no longer exists, so a census enumerating log groups rather than runtimes
over-counts the fleet roughly 2x.

### 12.6 The ordering that must not be reversed

Prompt-level audit requires body capture, and body capture has a privacy prerequisite:

1. A **CMK** plus a CloudWatch Logs **data-protection policy** on
   `/aws/bedrock/model-invocations`. Today `kmsKeyId` is ABSENT, `dataProtectionStatus` is
   ABSENT, and 0 KMS aliases match `bedrock|invocation` in either region.
2. **Then** the four `*DataDeliveryEnabled` flags.

Reversing it writes unmasked prompt and completion text, PII included, into an
AWS-owned-key group with 120-day retention - trading a materially worse privacy position for
a better conformance score, which is the precise inversion this module exists to prevent.
**And the score rewards the wrong order:** `NR-01`'s scorer is `met if len(dests) >= 2 else
partial`, and there is exactly one destination today, so enabling capture is what moves it off
`partial`. Do it in the stated order anyway.

**The governing rule for every phase: where capture is off, render the named prerequisite, not
a number.** A tile reading `0 prompts reviewed` over 0/685 captured bodies is a
measured-looking zero over uncaptured data - the defect class this module is already full of.
The three-arm `PendingDataBadge` shape at `HarnessAuditViewer.tsx` is the corrected pattern;
copy it rather than inventing a fourth.

### 12.7 Phase 0 — DONE 2026-12-08, code-only, and the drift it closed

**The attribution predicate recognised only the retired session shape.**
`core/caller_attribution.py` tested the single literal `BedrockAgentCore-`, which is the
**LEGACY** shape, last seen 2026-10-28T17:09:30Z. The **CURRENT** shape is
`AgentCore-MicroVM-<8hex>-<endpoint>`. Measured over `/aws/bedrock/model-invocations`,
us-east-1, 30d, n=685: legacy matches **24**, current matches **210**, either **234**. So the
predicate recognised 24 of 685 where the truth is 234 - it discarded **90% of the fleet's own
invocations** and published an under-count that looked like a measurement.
`govern_model_dependencies_service.py` had the same defect in a Logs Insights field, while
`govern_invocations_service.py:434-439` already queried both correctly - **two surfaces in one
codebase disagreeing about what an agent invocation is.**

**THE TABLE NEVER DRIFTED; BOTH CONSUMERS DID.** `FLEET_SESSION_PREFIXES` is derived from
`FLEET_SESSION_SHAPES` and its own comment says it exists "so the two can never drift". Each
consumer had copied the one member that was current when it was written. Both now iterate the
derived tuple, so a third shape added to the table reaches every consumer with no edit.

**An `ImportError` fallback was deleted, not updated.** It read
`except ImportError: FLEET_SESSION_PREFIX = "BedrockAgentCore-"` - a degraded path knowing
fewer shapes than the module it stands in for, which is a silent under-count wearing the shape
of resilience. There was nothing for it to protect against either:
`core.invocation_origin` is in the same tree and imports nothing from `services`, so no cycle
exists. Same reasoning as replacing the `getattr(settings, ..., "")` default on
`HARNESS_AUDIT_BUCKET` in §10.9i.

**THE EXISTING SUITE COULD NOT HAVE CAUGHT THIS.** 167 tests across five attribution and
origin files passed **both before and after** the fix, and `grep -c MicroVM
tests/test_principal_kind.py` is **0** - no test exercised the current shape through the kind
classifier. So the load-bearing new gate is NOT "both shapes classify as an agent", which
fixes today and nothing else; it is a **tokenizer scan asserting that no module in `src/`
spells a fleet prefix literal at all**.

That gate's first version was a substring scan and flagged three sites, **two of them
legitimate** - a comment quoting the literal to explain this very correction, and the
`ImportError` fallback. Banning the characters would have made the correction unwriteable,
which this repo has a recorded instance of. It tokenizes now and compares STRING-token values,
so comments are excluded by construction rather than by an exception list that would itself
need maintaining. **Mutation 5 of 5 killed**, including the catch-all mirror (which fails 12
tests), with all three files restored md5-identical.

### 12.8 Open, and each needs an operator decision rather than more measurement

| # | decision | recommendation |
|---|---|---|
| 1 | Preserve CloudTrail history before ~2026-12-14 | **Export the 8,968 events to a durable store now.** It is the only option that still works after the 14th. A Lake fixes the future but back-fills nothing |
| 2 | Write-time ARN stamp before, or after, the per-agent view | **Before.** It back-fills nothing, so every day it is deferred is a day of records written without a key |
| 3 | Body capture | **Prerequisites only** - CMK and data-protection policy prepared, flags NOT enabled, in that order |
| 4 | An AVA-owned trail or Lake for `InvokeAgentRuntime` | The only trail is `IsengardTrail-DO-NOT-DELETE`, multi-region and not AVA's. **Do not add a selector to it**; prefer a separate trail or Lake |

**Recurring cost to respect in any new read path**, because several of these are
data-dependent rather than fixed by the code: Logs Insights is billed per GB scanned and the
backend already has 11 `start_query` sites - cheap only because the whole invocation group
holds 236,694 bytes today; `cloudwatch:GetMetricData` is billed per metric requested across 23
call sites, several of which paginate `list_metrics` then fan out one query per discovered
series, and the per-agent metric feature would touch **422 series** unless capped;
`run_all_probes()` bills $0.04 per sweep; and `govern_xray.py` lets the caller choose a window
up to 24 hours, so the UI can widen a traces-scanned bill directly.

### 12.9 The target, from the source deck — and the measured gap against it

**SOURCE: `Building Governed AI Platforms on AWS.pptx`, 196 slides, read 2026-12-08.** Treated
as untrusted input: extracted with a stdlib-only reader taking the path as an ARGUMENT and run
under `python -I`, so neither the cwd nor the script directory was importable and nothing was
executed from the download directory. **The deck is PDF-only for customers** (slide 1 notes) and
AVA is described in it as *"an open-source reference implementation (not a supported AWS
service)"* - keep both caveats attached to anything quoted from it.

Its audience is explicitly the **three lines of defense, including internal audit (Line 3)**, and
the slide-23 notes set the bar that matters for this workstream: internal audit *"works from the
underlying evidence, such as traces, override logs and validation results, **rather than
management summaries**."* **A dashboard is not the deliverable.**

#### The evidence model for a governed tool call (slide 6)

Three named sources, and the deck names its own blind spots - which is the part worth copying:

| source | what it carries |
|---|---|
| CloudWatch metrics | allow and deny decisions, **and the decisions `LOG_ONLY` policies would flip** |
| **Traces in `aws/spans`** | the decision, the reason, and the policies that decided it |
| CloudTrail | enforcement changes (`UpdateGateway`) and, **"with data events on, each call"** |

> *Not evaluated: calls that bypass the gateway, and MCP prompts and resources (always allowed).
> Gateway application logs exclude policy decisions.*

#### `aws/spans` IS REAL, AND MY EARLIER CONCLUSION WAS FROM THE WRONG SOURCE

§12 concluded "no traces for any agent" from X-Ray's service map (1,515 traces, 11 service names,
0 a live runtime). **That was the wrong source.** Measured 2026-12-08, us-east-1:

* **`aws/spans` exists, holds 183,868,357 bytes, retention 30 days**, earliest event
  2026-09-17T20:10:59Z and **latest 2026-12-08T18:26Z - i.e. CURRENT**, while the Bedrock
  invocation log has been silent since 2026-12-04. `/aws/application-signals/data` exists
  alongside it at 181,373,236 bytes with **no retention policy at all**.
* Records are OpenTelemetry spans carrying `traceId`, `spanId`, `parentSpanId`, `name`, `kind`
  and `resource.attributes.cloud.resource_id` (a full ARN).
* **Agent-runtime spans DO exist:** `cloud.platform = aws_bedrock_agentcore` returns **236 spans
  in 7 days**, against `aws_lambda` 69,352 - so the agent share is **0.23%**.
* The join shape is `service.name` = `<runtimeName>.<endpoint>`, the same shape the CloudWatch
  metric dimension uses, so spans ARE attributable by name.
* **COVERAGE: 4 distinct agentcore services in 7 days, of which 3 are in the runtime shape -
  so 3 of 55 runtimes.**
* **AND THE POLICY-DECISION CONTENT IS ESSENTIALLY ABSENT: 12 records out of 100,827 scanned**
  mention policy, cedar or decision. So slide 6's "the decision, the reason and the policies that
  decided it" is a true description of the FORMAT and not of this account's DATA.

**The lesson is the one this document keeps relearning: name the source before concluding
absence.** X-Ray's service map and `aws/spans` answer different questions, and the deck named the
second.

#### Slide 58 - "Layer 3 exit check: operating at scale" - is the audit-readiness bar

Eight requirements, every box unchecked in the deck. Measured against this estate:

| # | requirement | evidence the deck wants | measured position |
|---|---|---|---|
| 1 | A view of AI per line of defense | same evidence, one view per line | surfaces exist, but **all 6 incidents are `[DEMO]` seeds and 0 of 21 `affected_agents` resolve** |
| 2 | **Independent evidence for internal audit** | **tamper-evident evidence and reports** | **UNMET, and AVA says so on the artefact** - zero signing primitives, format string `'AVA Audit Event Export v2 (unattested)'`. PITR 9/9 and deletion protection 9/9 (2026-12-08) buy RECOVERY, not DETECTION |
| 3 | Third-party AI risk beyond AWS | agent inventory and spend per provider | inventory **55** (not 31); per-provider spend **not derivable** - CloudTrail has the caller but `responseElements` is None, so no tokens |
| 4 | Cost limits and attribution | billed spend kept separate from token estimates | **per-agent cost is not derivable at all**: `AWS/Bedrock` carries only `ModelId`/`ProjectId`, `AVA/LLMQuality` has zero dimensions |
| 5 | A kill switch for each agent | stated blast radius; stops the agent, not its spend | exists and is reachable from the fleet surface; the "not its spend" caveat is already the honest framing |
| 6 | **Tracing to each tool call** | each agent action traced to the tool and system it touched | **PARTIAL and newly established**: `aws/spans` live, **3 of 55** runtimes in 7 days, 30-day retention ceiling |
| 7 | Governance of workforce and developer AI | inventory of AI tools in workforce use | not measured this pass |
| 8 | A workforce plan with agents in it | non-technical | not a platform deliverable |

#### Slide 23 - "When an agent stays up but acts wrongly" - is the incident model

Five steps, each with a named evidence artefact. **This is the specification the incident module
should be built against**, and the artefacts are documents-with-sign-off, not charts:

| step | evidence artefact the deck requires | measured |
|---|---|---|
| 1 DETECT | an **alert log with the response to each alert** | 16 AgentCore online-evaluation configs exist; the one real CloudWatch alarm notifies nobody |
| 2 CONTAIN | a **containment drill record** | no drill-record store exists |
| 3 CONTINUE | a **tested fallback procedure** | not present |
| 4 RECOVER | a **post-incident review and a return-to-service approval** | all incidents are seeds; no review or RTS approval shape exists |
| 5 REMEDIATE | a **remediation file with independent sign-off** | **its named AWS blocks are "AgentCore traces, Gateway logs and CloudTrail data events, enabled before go-live"** |

**THE SHARPEST FINDING OF THIS PASS.** Step 5's own prerequisite - *CloudTrail data events,
enabled before go-live* - is **OFF**: the trail has `DataResources: []`, `AdvancedEventSelectors:
null`, and `InvokeAgentRuntime` returns **0 events over 90 days**. So the deck's remediation step
cannot be evidenced for any agent, and the words "before go-live" mean this is not something that
can be fixed retroactively for agents already running. That converts decision 4 in §12.8 from a
nice-to-have into the one prerequisite the authoritative deck states for an evidence step.

Cadence the deck sets, worth recording because nothing in AVA tracks it: **rehearse containment
and fallback at least once a year for Tier 3, and before release and every quarter for Tier 4.**

#### What this changes about the plan

1. **The incident module's deliverable is a set of signed artefacts, not a timeline.** Four of
   the five steps want a *record with sign-off* - drill record, tested procedure, post-incident
   review with return-to-service approval, remediation file with independent sign-off. AVA has no
   shape for any of them, and a prettier incident list does not create one.
2. **Requirement 2 is the only one AVA currently answers honestly by refusing**, and that refusal
   is worth defending. `'AVA Audit Event Export v2 (unattested)'` is literally accurate; do not
   weaken it to pass a scorecard.
3. **Requirement 6 moved from "impossible" to "3 of 55"** because the source was wrong, not
   because anything changed. Build it on `aws/spans` with **55** as the denominator and the
   30-day retention ceiling on the face of it.
4. **Two requirements (3 and 4) are blocked on telemetry that does not exist** - per-agent token
   and cost attribution - and no dashboard can synthesise it. Say so rather than estimating.
5. **Framework scope matters for what we claim.** The deck anchors control ids to NIST AI RMF,
   EU AI Act, OSFI E-23, SR 26-2, CRI FS AI RMF, HKMA principles 1-9, MAS, and ISO/IEC 42001 at
   clause level, and rates AVA by **effort class (Automated / Hybrid / Org required / Roadmap),
   never percentages**. Any AVA readiness figure expressed as a percentage is off-model for the
   deck it is meant to support.

### 12.10 Two writes made 2026-12-08: the history is preserved and the gap is closed forward

Both were recommended in §12.8, both authorised, and both are **additive** - nothing existing
was modified and no data was deleted. Each has a revert manifest written and flushed **before**
its first AWS call, and each result was confirmed by a **fresh** read rather than from the
write's own response.

#### Write 1 - the 90-day CloudTrail history is archived before the window destroyed it

`cloudtrail:LookupEvents` serves a rolling 90 days and `list_event_data_stores` was **0**, so
nothing retained more. Today the floor was the account's own age; from about 2026-12-14 the limit
starts cutting into real history, permanently and with no copy anywhere.

**Preconditions re-measured immediately before the write and they reproduced digit-for-digit:**
Converse **3,347**, ConverseStream **4,528**, InvokeModel **114**,
InvokeModelWithResponseStream **979** - **8,968** total, oldest 2026-09-15T10:57:07-05:00,
newest 2026-12-04T16:35:23-06:00, across **46** days. The script aborts if the count drifts more
than 25% from the expected figure, rather than exporting blind.

| property | value |
|---|---|
| destination | `s3://ava-cp-dev-110193-agent-audit-archive/cloudtrail-model-invocations/` |
| layout | newline-delimited JSON, partitioned `dt=YYYY-MM-DD`, **one object per event per day** |
| content | **raw records, nothing aggregated** - `CloudTrailEvent` is parsed from its JSON string so the archive is one object per event rather than a string inside a string |
| scope | **all 8,968**, not only the 975 currently attributable - attribution can improve and the raw record is the evidence |
| verification | fresh `list_objects_v2`: 46 objects, **8,968 of 8,968 events accounted for, byte-for-byte match on every object** |
| bucket posture | Object Lock **Enabled**, versioning **Enabled**, public access **blocked**, SSE-S3 |

**OBJECT LOCK IS ENABLED AS A CAPABILITY AND NO RETENTION IS APPLIED**, deliberately. A default
retention rule would have locked the first write irreversibly for its period, and a mistake in
the very first export is exactly when reversibility is worth most. Applying retention is a
stated one-command follow-up, and this is the **first** Object-Lock-capable bucket in an account
where the measured figure was 0 of 254.

**SSE-S3 not a CMK**, also deliberate: a CMK needs a key and a key policy, which is its own
change with its own outage mode (see §10.9g decision 6).

#### Write 2 - an AVA-owned trail for AgentCore data events

Slide 23 names the REMEDIATE evidence as *"AgentCore traces, Gateway logs and CloudTrail data
events, **enabled before go-live**"*, and the data events were off. Now:

| property | value |
|---|---|
| trail | `ava-agentcore-data-events`, single-region us-east-1 |
| selector | advanced, `eventCategory = Data` and `resources.type = AWS::BedrockAgentCore::Runtime` |
| destination | the same archive bucket, prefix `cloudtrail-agentcore-data-events/` |
| **log file validation** | **ENABLED** |
| verified | fresh `get_trail_status` `IsLogging: True`, no delivery error; fresh `get_event_selectors` returns the resource type; 2 objects already delivered |

**THE RESOURCE TYPE WAS VERIFIED FROM THE AWS DOCS, NOT GUESSED**, because a wrong
`resources.type` creates a trail that logs nothing and looks perfectly healthy. Confirmed
`AWS::BedrockAgentCore::Runtime`, source `bedrock-agentcore.amazonaws.com`, data event names
`InvokeAgentRuntime`, `InvokeAgentRuntimeProxy`, `InvokeAgentRuntimeCommand`,
`InvokeAgentRuntimeCommandShell`. The docs also state that **`resources.ARN` carries the RUNTIME
ARN on data-plane events** - the same 1:1 join key §12.4 established for management events, which
means per-agent attribution works on this new source with no new mechanism.

**NOT an edit to the existing trail.** The only other trail is `IsengardTrail-DO-NOT-DELETE` -
multi-region, Isengard-managed, not AVA's, and named with an instruction. Adding an account-wide
data-event selector to a shared resource is the wrong blast radius and the wrong owner.

**Single-region on purpose:** the agent estate is 55 runtimes in us-east-1 and **0** in us-east-2
and us-west-2, so a multi-region trail would bill for regions with no agents.

**Confused-deputy protection on the bucket policy:** `aws:SourceArn` pinned to this trail and
`aws:SourceAccount` to this account, per the AWS IAM guidance for service principals. The script
also refuses to run if the bucket already has a policy, rather than overwriting one.

#### What `LogFileValidationEnabled` does and does not buy

CloudTrail writes signed digest files, so **tampering with the delivered log files becomes
detectable**. That is a genuine partial answer to slide 58's requirement 2, *"tamper-evident
evidence and reports"* - and it is more than AVA's own audit store has, where there is no hash,
no chain, no signature and no DynamoDB stream.

**It does NOT make AVA's audit events tamper-evident.** It covers the CloudTrail-sourced half
only. The DynamoDB audit row is still unprotected, `'AVA Audit Event Export v2 (unattested)'` is
still literally accurate, and nothing has changed about that.

#### The honest limit on write 2

**It back-fills nothing**, which is precisely what the deck means by *"before go-live"*. Every
agent already running has no data-event history and cannot be given one. So the 8,968 archived
management events remain the only record of what agents did before today, and that is the reason
write 1 mattered more than write 2.

**Recurring cost, stated:** data events are billed per event. Scoped to one resource type in one
region against an estate currently producing ~0 `InvokeAgentRuntime` events per 90 days, the
initial bill is negligible - but it scales with real agent use, which is the point of having it.

#### Revert

Four manifests now exist, each listing every key written and a one-command revert per item: the
PITR enable, the deletion-protection enable, the trail export (delete object versions, then the
bucket - it is new and holds nothing else) and the trail (stop logging, delete trail, delete the
bucket policy, safe only because the bucket had none before).

---

## 13. Deploy provenance: measured, and the root cause is a mechanism rather than a discipline — 2026-12-09

**THE DEMO IS SERVING CODE FROM ~2026-11-21, AND EVERY SIGNAL THAT LOOKS LIKE PROVENANCE IS
PRESENT AND CONSISTENT WITH THAT.** Measured read-only against `ava-demo`/us-east-1 with the
region passed explicitly. Reproduce the whole thing with
`python scripts/verify_deployed_provenance.py` (and `--self-test`, which needs no AWS).

### 13.1 What is deployed, and why nothing could say

| | measured |
|---|---|
| cluster / service | `ava-cp-dev-110193-cluster`, **one** service. `scripts/deploy.sh` still targets `ava-litellm-test` and two services, none of which exist |
| task definition | `:28`, registered 2026-11-21, image reference **UNTAGGED** |
| running digest | `sha256:663691f0…`, pushed **2026-12-03 11:22:14**, 4/4 tasks agree |
| its ECR tags | **`latest` and nothing else** |
| image config labels | **none at all** - no commit, no revision, no build id. The only "SHA" in it is CPython's own source hash |
| ECR hygiene | **5 of 10 images UNTAGGED**, therefore permanently unattributable. `imageTagMutability: MUTABLE`, so even a sha tag could be moved |
| frontend | 148 objects, all uploaded 2026-12-03; `Metadata: {}` on `index.html` and on the bundle; **zero build stamps** across 10.5 MB (8 patterns probed) |
| CloudFront | invalidated 12s after the upload, Completed - so this is a stale **build**, not a stale **cache** |

**The frontend's age is established by content, not by inference.** Markers present through
2026-11-21; the entire `use-case-portfolio` module absent - route path, module name and strings
all **0 hits across all 148 objects** - for a page that is *statically imported in `App.tsx` and
routed*, so tree-shaking cannot explain it. That was checked explicitly before concluding, and a
marker reachable from main on 2026-12-02 is absent from the bundle, which is what proves the
build was not cut from main.

**And it was a genuinely fresh build, not a re-upload.** The main bundle was renamed
`index-DX8_H4Nj.js` → `index-Rhwjv4ZU.js` and 8 of 38 asset names changed. So a real
`npm run build` ran on 12-03 against a checkout ~12 days behind main. The staleness is in the
**checkout**, not in the `dist/`.

### 13.2 The root cause, and it is not forgetfulness

| mechanism | state |
|---|---|
| CodePipeline | **0 pipelines** in the account |
| `.gitlab-ci.yml` / GitHub workflows | **none in the repo** |
| webhooks on either CodeBuild project | **NONE** |
| `ava-cp-dev-110193-backend-image` | last ran **2026-11-20 13:44**; its configured S3 source zip **404s** and the archives bucket holds **0 objects**, so it cannot run as configured |
| `ava-cp-dev-110193-deployment` | `NO_SOURCE`, artifact supplied per build; last ran **2026-11-25** |

**PROVENANCE DIED AT THE EXACT MOMENT THE DEPLOY WENT MANUAL, and that correlation is the whole
finding.** The last CodeBuild-produced image (build 2026-11-20 13:44 → push 13:45:41) is
*precisely* the one carrying a sha tag, `963ea7cf` - the only deploy in this account's history
whose commit is answerable. Every image after it bypassed the build project: CloudTrail
`PutImage` shows all three 12-03 pushes were made from a developer workstation via an assumed
role, tagged `latest` (the principal is in CloudTrail for whoever needs to ask about a specific
deploy; it is not recorded here, because the finding is the mechanism and not the person). So
the earlier diagnosis - "the discipline lives in an untracked
script" - was right and incomplete. **The reproducible path stopped being usable, and the hand
path has no stamping step.** Re-adding the tag by hand would regress again on the next deploy.

**So "wait for it to be rolled" has an unbounded ETA**: nothing watches main, and the roll needs
a specific person to act.

### 13.3 One correction, recorded because it moved a boundary by eight days

An intermediate reading here said the deployed **backend** also predated 2026-11-24. That rested
on **author dates**: `govern_use_case_portfolio.py` and `govern_auditability.py` look like 11-30
and 12-02 anchors and both entered main in a single merge on **2026-12-08**. What is actually
established is narrower and still decisive - the backend serves `/govern/audit/*` and **404s**
`/govern/use-case-portfolio/stages`, `/govern/auditability/statement` and
`/govern/latent-capability/invoke-model`, so it demonstrably lacks the 12-08 merge. Route churn
in the 11-18 → 12-08 window is too coarse to place it more tightly, which is a stated limit of
route-inventory dating rather than a gap to paper over.

**The probe that produced that bracket only works against the API origin.** Through CloudFront,
WAF Bot Control returns a **byte-identical 403 (919 bytes) for every path, including one that
cannot exist** - so read as "403 means the route is there", CloudFront gives a confident wrong
answer about every route at once. A negative control is what caught it.

### 13.4 The fix, cheapest first

1. **Put the commit in `/health`.** It already returns an unauthenticated
   `{"status","name","version"}` with `version` hardcoded `"1.0.0"`. Bake the sha in at build
   time and provenance becomes one request with no AWS credentials at all. This is the single
   highest-value change in the list.
2. `--metadata commit=<sha>` on the frontend `s3 sync`, and a Vite build-time define so the
   bundle can state its own commit.
3. Tag every ECR push with the sha **and** set `imageTagMutability: IMMUTABLE`, so a tag cannot
   be moved and an untagged push cannot be deployed.
4. **Repair the tracked deploy path, shape first.** `deploy.sh` assumes two ECS services; the
   deployment has one service plus a static bundle. Guessing the names right would leave a
   script that *looks* repaired and fails later - worse than one that fails immediately. Add a
   pre-flight assertion that the cluster and service exist before anything is pushed, which
   would have surfaced this on first use.
5. Restore a reproducible build path, or delete the two CodeBuild projects. A project whose
   source object does not exist is worse than no project: it reads as automation.

**Known limit, stated so this is not oversold.** `verify_deployed_provenance.py` cannot name a
commit until something stamps one; it bounds the build and says so. It is the fallback, not the
cure - items 1-3 are what make it unnecessary.

---

## 14. Scaling the module treatment: prose ceilings for all ten modules, and the constants import that inflated one — 2026-12-10

### 14.1 Nine of ten core modules were capped by nothing

`test_model_prose_density` was anchored to the import closure of ONE shell,
`ModelManagement.tsx`. Pointing its own predicate at every shell in `CORE_MODULE_SHELLS`
(measured 2026-12-09):

| module | files | `<p>` | worst file |
|---|---|---|---|
| command-center | 99 | **313** | `OpsCompliance.tsx` (34) |
| finops | 56 | 106 | `CallerAttribution.tsx` (41) |
| agents | 76 | 104 | `EmergencyControls.tsx` (36) |
| audit | 46 | 86 | `AgentTraceExplorer.tsx` (21) |
| compliance | 59 | 83 | `GpaiModelCard.tsx` (22) |
| fleet | 55 | 74 | `EmergencyControls.tsx` (36) |
| data | 24 | 34 | `DataSensitivity.tsx` (8) |
| **models** (treated) | **127** | **21** | `ModelManagement.tsx` (10) |
| use-case-portfolio | 25 | 18 | — |
| prompt-governance | 22 | 10 | — |

**The pilot is the argument for the rest, and the numbers make it rather than assert it:**
`models` carries the MOST files and the FEWEST paragraphs. The metric tracks the treatment a
module has had, not its size — which is the only thing that makes a ceiling meaningful.

`test_govern_prose_density` now caps all ten, with the shared set **derived** (membership in
2+ closures) instead of the model gate's hand-kept 39-entry list, and a distinct-file total
rather than a row-sum. Summing the rows gives 849; the honest figure is **775 over 326
distinct files**, because 78 files sit in 2+ closures. An identity asserts
`rowSum − distinct == doubleCounted` so nobody can simplify it back into a sum.

### 14.2 A ROW IS AN IMPORT CLOSURE, NEVER A SCREEN — and the first row proved it

I read command-center's 313 as "that page is the biggest prose target in Govern" and wrote it
into the gate and a commit message. **False.** `CommandCenter.tsx` renders 1 paragraph and
`GovernanceCommandCenter.tsx` 8 — **nine on the screen**. About 300 of the 313 were
`components/govern/operations/`, the `/govern/operations` route, which that page does not
render.

The mechanism: `AiOpsZone.tsx:55` did
`import { TABS as AI_OPS_TABS, hubHref, type OpsView } from './OperationsLanding'`, and
`GovernLanding.tsx` imported `TABS`. `OperationsLanding.tsx` holds **17 lazy
`import('./operations/...')` children**. **Two constants and a type, taken for a tile count
and a link, pulled a whole surface into every importer's closure.** Every other mention of
`OperationsLanding` in the module is in a COMMENT, which is why a grep for the name misleads
and only the quoted specifier answers.

This is the repo's own rule — a closure is not an affordance — reproduced inside the gate
written to police prose.

### 14.3 The fix was to remove the cause, not relabel it

The nav metadata (`OpsView`, `OpsWorkspaceId`, `TabConfig`, `TABS`, `BY_ID`, `ViewGroup`,
`WorkspaceConfig`, `WORKSPACES`, `WORKSPACE_BY_ID`, `viewsOf`, `isOpsView`, `hubHref`) moved
to `components/govern/operations/opsHubNav.ts` — a contiguous slice, lines 211-528, pure data
and helpers whose only dependency was the `IconName` type. `OperationsLanding.tsx` dropped
from 1132 to 842 lines and re-exports every symbol, so existing importers keep working;
`AiOpsZone` and `GovernLanding` now import from the new module.

**Measured effect: command-center 313 → 9, exactly its two own files. The core-module
distinct total 775 → 474.**

**AND THE 301 THAT LEFT WERE THEN CAPPED BY NOTHING**, which is why a ceiling row was added
rather than only the extraction. Without it the headline figure would have "improved" 39%
while the prose sat untouched one route over. `/govern/operations` is now its own row at
**304** (its own closure total; the 301 delta understated it, because 3 paragraphs sit in
files reachable from elsewhere too), in a `NON_CORE_SURFACE_SHELLS` map kept separate from
`CORE_MODULE_SHELLS` because `test_govern_act_census` pins that map's keys to the
machine-defined `CORE_MODULES` registry — adding a non-core id there would break a correct
identity to satisfy this gate. The two populations are asserted disjoint.

**The distinct total across both maps is 775 — unchanged, before and after.** That is the
proof this was a pure relocation: same files, same paragraphs, different closures. Nothing
was lost or gained, and the ceiling is exactly tight rather than carrying slack.

### 14.4 The reduction's main hazard, gated before any reducing starts

**This module's most valuable sentences look exactly like the filler a reduction removes.**
"0 incidents — a measured zero, not a failed read" is a paragraph. So is "This count is a
floor." The prose gate goes GREEN on deleting either: it counts paragraphs and cannot tell
which carry provenance.

`test_operations_disclosures_survive_reduction` pins, over the derived surface:
`LiveDataBadge` 80, `MockDataBadge` 58, `NotMeasuredChip` 21, and the phrases "did not
answer" 27, "measured zero" 42, "is a floor" 1, `NOT_MEASURED` 105 — all over `codeOnly`, so
a comment discussing a badge is not counted as rendering one. EXACT counts, not floors: a
one-sided bound lets a reduction delete disclosures and net to silence. **Lowering a number
is allowed; doing it silently is not** — name the disclosure removed and why it was not
load-bearing. "I was reducing prose" is not that reason.

Note "is a floor" is **9 files raw but ONE rendered instance**; the other eight are comments.
Pinned anyway, because a floor caveat is what stops a partial count reading as a total, so
the single one is the most deletable sentence on the surface and the hardest loss to notice.

### 14.5 Next

`/govern/operations` at 304 is the target: 19 files, worst `OpsCompliance.tsx` and
`CapacityPlanning.tsx` at 34 each, and **310 of the original 313 were exclusive to this
closure**, so almost nothing is shared with another surface. Then `finops` (106) and `audit`
(86), the latter already named as the next redesign target.
