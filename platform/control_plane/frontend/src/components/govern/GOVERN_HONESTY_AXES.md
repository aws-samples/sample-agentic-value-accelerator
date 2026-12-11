# Govern honesty axes — the three defect classes, measured 2026-11-20

Status header, because the other `GOVERN_*.md` docs in this directory earned the
convention: this file records **two whole-module censuses taken on 2026-11-20** and
distinguishes what is FIXED from what is still OPEN. It is TRACKED on purpose — the
previous backlog lived in `GOVERN_DEEP_AUDIT.md`, which `.gitignore:133` excludes, so it
does not exist in a fresh clone and was useless to anyone but the machine that wrote it.

Every number below carries its method. A figure without its method is not re-derivable,
and this repo's own record is that a remembered number goes stale and then gets restated
with the authority of a measurement.

---

## Why these three classes and not a longer list

All three are the same underlying failure: **a surface stating something it did not
measure.** They differ only in the mechanism.

| class | mechanism | the sentence the UI ends up asserting |
|---|---|---|
| 1. dead deep link | a link names a tab the destination never reads | "the named surface is empty" |
| 2. ungated number | a figure rendered from a payload whose `live` is false | "$0.00 was spent" / "nothing failed" |
| 3. dropped field | the backend publishes a caveat the TS interface omits | "this count is exact" |

Class 3 is the quietest and the most dangerous, because the backend *did* disclose the
caveat and the frontend *cannot* see it. Nothing is lying; the information is simply
unreachable.

---

## Class 1 — dead deep links. **CLOSED**, with a gate.

Fixed in `f6a5fe3b`. Gate: `src/tests/test_deep_links_resolve.test.ts`, 14/14 mutations
killed.

**Method.** Three derived populations, no hand-kept list: link shapes by regex over
`src/**` (three shapes, each asserted to match something), routes parsed out of
`App.tsx`, readers found by walking the destination's imports three hops for
`<binding>.get|has|getAll('<param>')`.

**Result: 11 (path, param) pairs linked; 9 destinations read their param, 7 links were
dead** (two destinations carried several).

The sharpest instance was `/govern/compliance`: five distinct `?tab=` values linked from
eight files, every token a VALID `TabId`, and the page never read the url. Nothing was
misspelled. Plus `?framework=euaiact`, where the catalog id is `eu-ai-act` — broken twice
over, and the second break would have survived fixing the first.

**The reusable finding is about the census, not the app.** My first four attempts were
each wrong in a way inspection would not have caught:

1. Taking the first component in a `<Route element>` resolved all 11 govern routes to
   `GovernWrapper` and reported **11 of 11 broken**. A 100% failure rate is the tell that
   the measurement is wrong, not that everything is.
2. Matching only `to=`/`href=` missed `governLink: { path: … }` and template literals —
   four of ten compliance links were invisible.
3. Requiring a LITERAL param value blinded every pattern to runtime-built links.
4. Assuming the binding is named `searchParams` produced two false positives, and
   requiring `.get(` produced a third (`params.has('record')` is a perfectly good read).
   **A gate that calls a working link broken trains the reader to dismiss it.**

---

## Class 2 — a number rendered from a failed read. **OPEN**, partially fixed.

`live` means **the read succeeded**. It is a statement about the READ, never about the row
count: a measured zero is `live: true, total: 0`. On a failed read the response still
carries well-typed ZEROS, and that is the whole trap.

`<LiveDataBadge live={false} />` correctly falls back to a Demo badge, so provenance is
labelled — and that is where the reasoning kept stopping. **A badge qualifies provenance;
it does not stop `$0.00` reading as "nothing was spent", `0` as "no containment failed",
`0%` as "total control failure", or `100` as "flawless".**

### Method and denominator

- 423 non-test `.ts`/`.tsx` under `components/govern/`; **215 import `api/client`**.
- `client.ts` parses to 782 exported interfaces, **178 carrying a top-level `live`**.
- Mechanical pass: 75 files, 106 payload variables, **511 numeric read sites**.
- **JSX actually read: 52 components, ~580 distinct rendered figures**, counting a colour
  ternary and a bar width as figures.
- Large files were read in NAMED RANGES only, not whole: `ModelMonitoring.tsx` (`:450-760`,
  ~1000 lines unassessed), `FinOps.tsx` (4 blocks), `GovernanceCommandCenter.tsx` (4
  ranges), `DevToolsGovernance.tsx` (13 ranges), `ComplianceCenter.tsx` (5 ranges).

**A method correction that bounds what this proves:** "no `<var>.live` in the file ⇒ no
number can be gated" is UNSOUND and produced three false positives. `HealthEvents.tsx:104`
hoists the flag via `setLive(Boolean(result?.live))`; `RealTimeMonitoring.tsx:105` gates
inside a `classify()` helper; `ResilienceAssurancePanel.tsx:506` uses a
`services_measured > 0` identity that is byte-for-byte the backend's own `live` rule. A
regex over a variable name cannot see a flag that changes identifier, so a mechanical
negative is a CANDIDATE, never a proof.

### The worst shape: prose and green badges, not just numbers

Five sites do not merely under-warn — they actively assert the read succeeded.

| site | what it renders on a failed read | status |
|---|---|---|
| `finops/CallerAttribution.tsx:713` | "**The reads succeeded** and returned no callers. $0.00 of Bedrock spend was measured" | **FIXED** |
| `risk/PolicyAsCode.tsx:1909-1920` | "`ListPolicyEngines` **answered** and returned an empty roster, so this is a measured zero rather than a missing read" | open |
| `DevToolsGovernance.tsx:1230`, `:1244` | `$0.0K` + a green `0` under an **affirmative** `LiveDataBadge` | open |
| `operations/AgentAttribution.tsx:445-447` | "**No role read failed**" after a read in which nothing was read | open |
| `finops/CapacityManagement.tsx:748` | green check + "**All 0 assessed quotas within safe limits**" | open |

### FIXED: `CallerAttribution.tsx` — and it is the instructive one

`mayPublishAttribution` gated the whole measured block on `reconciles`, the identity
`apportioned + unapportionable === measured`. Verified in
`backend/src/core/caller_attribution.py` (`reconcile()`): a failed read publishes three
zeros, so `delta = |0 − (0 + 0)| = 0 < 0.01` and **`reconciles` is `true` on every failed
read.** Nine figures published, including the false prose above.

**An identity that holds vacuously over zeros cannot double as a liveness check.** This is
a row-count liveness proxy one level more subtle: the predicate was real and rigorous, it
was simply answering a different question. `live` and `reconciles` are now separate
predicates with separate failure arms — reporting a failed read as "does not reconcile"
sends an operator to debug arithmetic instead of IAM.

Two gate failures found by mutation while fixing it, both worth remembering:

- The **pre-existing** test's fixture had **no `live` field at all**, so no assertion in it
  could ever have noticed the predicate ignored `live`. That is why the defect survived.
- A new assertion `toContain('!attributionWasRead(data)')` **survived** disabling the arm
  with `{false && …}` — the substring stays present. Pin the whole opening expression.

### Severity order for the remainder

1. **Percentages and rates** — 0% and 100% are both strong claims. ~10 findings.
2. **Currency** — `$0.00` asserts no spend. 6 files.
3. **Safety and containment counts** — `0 failed` asserts everything worked. 8 groups.
   Includes the only finding that reports a real `iam:PutRolePolicy` outcome
   (`enforce/ModelDenyApplyArm.tsx:490`).
4. **Colour grading of an unmeasured value** — green or red is the same assertion by
   another means. 6 groups.
5. ~30 further sites, concentrated in `MarketplaceAdmin.tsx` (**0 of 13 numbers cleared**).

### One structural caveat that changes the fix, not the finding

For `PostureScoreResponse`, `live = all_live` across all six dimensions, so gating the
surface on `live` would also suppress a legitimately PARTIAL score. The pure placeholder is
`overall_score` **when `measured_weight_pct === 0`**; `measured_weight_pct` /
`live_weight_pct` / `unmeasured_dimensions` are always genuinely computed and are the
correct caveat. Per-dimension the gate is unambiguous: `dim.score != null && dim.live`,
which is the backend's own `scored` field.

### CLEARED — do not re-check these

Each verified clean with its gate named: `risk/SecurityPostureCard.tsx` (14/14, `vulnsLive`
`:108`→`:185`/`:229`); `ConfigGuardrailsSideBySide.tsx` (18/18); `BiasFairness.tsx` (13/13,
`: live ? (` at `:228`); **`ComplianceCenter.tsx` (18/18 across all four flagged ranges)** —
relevant because compliance is the next work area and this axis is already clean there;
`operations/HealthEvents.tsx` (11/11); `risk/RealTimeMonitoring.tsx` (17/17);
`ModelDeprecationExposure.tsx` (9/9 on this axis — but see class 3);
`loop/CadenceApplyArm.tsx` (5/5); `DeveloperAiUsageView.tsx` tiles (12/12);
`finops/Optimization.tsx` (18/19); `safety/LiveModelEvalLeaderboard.tsx`;
`operations/CapacityPlanning.tsx:1972`.

**Reference implementations** to copy rather than inventing a fourth pattern:
`GovernanceEvidenceStrip.tsx` (the `measured()` helper, three states),
`finops/CallerAttribution.tsx` (gate exported as a pure predicate so a test drives logic
instead of scanning JSX), `FleetOverview.tsx:3153-3168`, `ShadowAI.tsx:812-888`.

### No gate enumerates this axis yet — the real exposure

`src/tests/test_failed_read_vs_measured_zero.test.ts` guards exactly this property, for
**four** named surfaces, over extracted pure functions. `test_unmeasured_numerics.test.ts`
guards the adjacent `null`-vs-`0` axis for three fields. Of 169 test files, **none
enumerates a module-wide population for the `live` axis.** So every fix in this class is
currently unguarded against reintroduction, and the hand-kept-list hazard applies: a gate
listing its own offenders passes when an entry is deleted.

---

## Class 3 — a backend field the TS interface drops. **OPEN**, 2 of 45 fixed.

### Method and denominator

Joined by **ROUTE PATH, not class name** — a name-based first pass produced a confirmed
false positive (`EvidenceResponse` → TS `Evidence`, which is the evidence *item*). The join
binds `API_PREFIX + APIRouter(prefix=) + route path` to the `Promise<X>` preceding a
`client.<verb>('<path>')`, normalising `{id}`/`${id}` to `*`. Backend fields come from an
`ast.parse` walk of `AnnAssign` nodes with inherited fields resolved.

| | count |
|---|---|
| route declarations parsed (105 files) | 697 |
| carrying `response_model=` | 494 |
| route paths joined to a typed TS call site | **425** |
| **route paths with no TS call site — the coverage limit** | **64** |
| unique backend→TS pairs, real | **45** |
| backend→TS missing / TS-only extras | 39 / 11 |

**The positive control is why these numbers are trustworthy.** Run against the pre-fix blob
(`git show d4275b6c^:…/client.ts`) the census reports 93 route-findings and names exactly
`ControlActionFeed` missing `unclassified`; against the current tree, 92 and zero
`unclassified` findings. **Delta exactly 1** — it goes red on the known defect and green on
its fix. A census without a positive control is an assertion.

Known limits: the 64 unjoined routes are **uncompared, not clean**. One confirmed false
positive of the method (`AuditEvent` → `GovernAuditEvent`, a view model fed by a mapper);
`client.ts:2237` is the file's only `export interface *Dto`, so that class affects exactly
one pair. 18 route-findings were segregated as probable mis-joins and are NOT counted.

### FIXED

1. **`ControlActionFeed.unclassified`** (`d4275b6c`). `applied`/`refused`/`failed` arrived
   looking like exact counts when they are FLOORS, and the server's `note` saying so was
   rendered by nothing either — both disclosure paths closed at once. 6 of 82 rows in the
   demo audit table were written with the `str(enum)` repr; `_normalise_outcome` repairs
   that one known form, so the live count reconciles today, but any other unrecognised
   value still lands in `unclassified`.

### Tier 1 — a number on screen is overstated right now

2. **`invocations_stopped_total_is_floor` — a NAME MISMATCH, worse than a plain omission
   because it reads as handled.** Backend
   `models/govern_model_enforcement.py:2046` sends `…_total_is_floor`; `client.ts:2713`
   declares `…_total_floor` — different name, optional-marked, so `tsc` is silent.
   `enforce/ModelDenyApplyArm.tsx:393` does
   `invocations_stopped_total_floor === true ? ' (floor)' : ''`, and `undefined === true`
   is always false, so **" (floor)" can never render.** The blast-radius total prints as
   exact under a tooltip saying "Every target answered" — which is true, and is precisely
   the state in which a target can answer WITH a floor.
   `test_model_deny_apply_arm.test.ts:175-178` looks like it covers this and asserts the
   per-TARGET flag, which exists — green over a phantom. 0 references in `frontend/src`.
3. ~~**`bedrock_total_measured` + `bedrock_untagged`**~~ **CLOSED, and then closed AGAIN one
   level down. Re-measured 2026-11-30.**
   - The original finding, kept because it is the incident that justifies the fields: the two
     fields exist to stop `$0` reading as "no spend", they could not reach the frontend
     (`AwsAgentCostResponse` omitted both, 0 references), and the surface rendered **"$0" over
     $26,870.92** of measured six-month Bedrock spend while `FinOps.tsx` substituted a
     hard-coded attributability sentence with no measured field behind it.
   - **The field-drop half is FIXED.** `client.ts` declares both, `FinOps.tsx` derives the
     sentence through `attributableBedrockUsd`, and
     `test_finops_degrade_withholds_numbers.test.ts` pins it with cardinality counts added
     after two mutation survivors.
   - **A SECOND COLLAPSE SURVIVED THAT FIX AND IS NOW ALSO CLOSED.** Both fields defaulted to
     `0.0`, and **two routes share `AgentCostResponse`**: `_fetch_agent_costs` computes them
     from Cost Explorer, while `_fetch_agentcore_costs` constructs the response at TWO sites
     and omitted them at both. So every `/agentcore-costs` response published
     `bedrock_total_measured: 0.0` - indistinguishable from "Cost Explorer returned no Bedrock
     spend". The fields that exist to stop two meanings collapsing had collapsed a third into
     the same zero: *this path does not measure these*. CLAUDE.md recorded it as "DECLARED BUT
     NOT MEASURABLE ... Backend change needed" and was right.
   - Both are `Optional[float] = None` now (`models/govern_cost.py:455`, `:464` - re-grep
     before quoting, these moved once already), the agentcore path states `None` EXPLICITLY at
     both sites rather than defaulting, and `attributableBedrockUsd` returns `number | null`
     because `Math.max(0, null - null)` is **0** in JavaScript and would have reported
     "$0 attributable" for a read that measured nothing.
   - **`tsc` found six call sites that were correct only by coercion** (`null > 0` is quietly
     `false`), none of which any test had flagged. That is the argument for a nullable contract
     over a sentinel: the type system enumerates the consumers for you.
   - The replaced gate was named
     `test_both_new_fields_default_to_zero_so_older_callers_keep_working` - three lines, no
     docstring, and **no older caller exists**: the fields were added 2026-11-17, the frontend
     changed in the same commit, and the whole consumer set is four files. The default's only
     beneficiary was the unguarded arithmetic above.
4. **`usage_truncated` + `usage_predicate`/`usage_window_hours`/`usage_source`/
   `unattributed_invocations`** (`models/govern_models.py:798-833`); `client.ts:4368` omits
   all five. `ModelLifecycle.tsx:328-332` **works around it** by re-declaring them locally,
   so that screen is fine — but `ModelDeprecationExposure.tsx:82` uses the CANONICAL type
   and renders `exposure_count` plus a clean-bill-of-health branch at `:171` under a
   `LiveDataBadge`, unable to say the usage read was truncated. Live value is 1 of 8
   invoked models, so the zero branch is reachable.

### Tier 2 — the disclosure path is closed

5. **`decommissions_measured` / `decisions_truncated` / `decision_store`**
   (`models/govern_model_onboarding.py:311`, `:329`, `:323`). TS declares
   `approvals_measured` and **not** `decommissions_measured`, and the backend description
   says verbatim: *"READ THIS FLAG; never infer retirement state from `approvals_measured`
   … that is an implementation fact, NOT a contract."* The frontend is structurally forced
   into exactly the substitution the backend forbids.
6. **`DiscoveredAgentsResponse` — 8 fields, an entire second honesty triple plus a 4-way
   accounting identity** (`models/govern_agentcore.py:185-263` vs a ONE-LINE interface at
   `client.ts:5958`): `scope_tags_live/source/note` (a triple that degrades independently
   by design), `scope_attributed`/`scope_unattributed`/`scope_indeterminate` (whose
   docstring states they sum to `total` and that silently dropping the indeterminate ones
   "is a derived number under a Live badge"), and `scope_regions_measured/total`. Consumed
   live at `FleetOverview.tsx:1917` and `useFleetHealth.ts:42`; no local workaround.
   The `scope_measured` grep hits belong to a DIFFERENT interface (`client.ts:15544`) — do
   not read them as coverage.
7. **`DeveloperAiUsageResponse`** — `client.ts:8522`'s own docblock instructs the reader to
   use `usage_metrics_measured` / `usage_metrics_total` / `usage_metric_streams`, and the
   interface at `:8507` **declares none of them**. That sentence is their only non-test
   occurrence in the frontend.
8. **Compliance evidence: `persisted` + `note` missing on 4 interfaces**, including an
   auditor-facing export (`client.ts:10397`, `10415`, `10330`, `10377`). The suppressed
   note reads: *"Despite the 'Evidence Chain' name there is no hash chain, digest or chain
   of custody: nothing here is tamper-evident."* Live consumers include
   `AuditEvidence.tsx:1441-1455`, which carries an `attestation_statement`.
9. **`FrameworkSummaryResponse` — `live`/`source`/`note`/`orphaned_attestation_count`.**
   `ModelGovernance.tsx:200` works around it with a local intersection type;
   `CompliancePosture.frameworks` (`client.ts:8303`) and
   `useGovernanceAggregator.ts:242` use the bare type. The note they cannot see ends: *"Do
   not render any percentage derived from these counts."* **Relevant to the compliance
   work queued next.**
10. `attachment_note` (`ModelDenyPlanResponse`), `agent_scope_basis` (`SR26Mapping` — the
    provenance for the product's weakest claim, given SR 26-2's express carve-out),
    `AssessmentDetail` live/source/note/delegated_roles (latent, unreferenced).

### Tier 3 — TS declares fields the backend never sends (always `undefined`)

11. **`PolicyMetrics`** (`client.ts:968`) declares `blocked_count`, `warned_count`,
    `block_rate` as REQUIRED; the backend sends `enforced_count`, `logged_count`,
    `enforce_rate`. Latent — no component calls `policiesApi.getMetrics`.
12. **Four phantom REQUIRED totals on AgentCore — this class has already taken down a
    page.** `total_cpu_vcpu_hours`, `total_memory_gb_hours`, `total_invocations` (×2),
    `total_errors`. `FleetOverview.tsx:3133-3148` documents the incident: `.toFixed(1)` on
    `total_cpu_vcpu_hours` threw and the error boundary replaced the whole fleet view.
    Guarded with `??` now, but the interfaces still declare them non-optional.
13. `OpsMetricsSummaryResponse` 5 camelCase fields; `PendingApprovalsResponse`
    (`client.ts:12543`) serves **two unrelated** backend models.

---

## The rule all three classes point at

Derive the population; never hand-keep it. And check a cross-reference at **both ends** —
a link's path AND its destination's reader; a backend field AND its TS mirror; a number AND
the flag that licenses it. Every defect above passed one end while failing the other, which
is exactly why none of them was visible to inspection.

---

## Appendix, 2026-11-21 — a fourth axis, measured against the DEPLOYED demo

**This is deliberately not "Class 4".** The three classes above are about what a rendered
surface claims. This axis is about whether anyone can state **which code produced the
surface at all** — a property of the deployment, not of a component. It is recorded here
because it is the same failure the closing rule describes, one level out: a check that
passes at one end and is never closed at the other.

### Deployed data-source reality: 59 of 63 reachable

Measured by running the shipped probe registry (`run_all_probes()`) under the ECS **task
role's own credentials** and the live task definition's environment — i.e. the deployed
app's real authorization — rather than by driving the route:

| status | count |
|---|---|
| `connected` | 55 |
| `connected_empty` | 4 |
| `degraded` | **0** |
| `not_enabled` | 3 |
| `access_denied` | 1 |

Sweep 25.2s; billed $0.04, all of it the four Cost Explorer probes at $0.01 each.

**The `degraded` arm is now empty and `ai-service-census` is plain `connected`** — all 13
sub-calls reach, where 10 of 13 did on 2026-11-03. **This is improvement by MEASUREMENT,
not by code**, which matters for two reasons: it can reopen the moment a sub-call starts
failing, and the response still would not name *which* sub-call failed. The
method-not-published gap is latent, not fixed.

The shift from the 2026-11-03 figures (`45/13/1/3/1`) is real AWS-side change and that was
**checked, not assumed**: `govern_data_source_probes.py` differs from `origin/main` only
additively (`closed_to_new_accounts`; no status logic touched), and `STATUS_DEGRADED` is
reachable and identical in both (3 occurrences each). Ten sources moved
`connected_empty` → `connected` because the account accumulated real resources.

**All four** non-connected sources are account facts, not defects: `aws-health` and
`trusted-advisor` both `SubscriptionRequiredException`, `controltower-landing-zones`
reachable with no landing zones, and `security-lake` denied at the **service** level.

**`security-lake` is this document's own axis applied to a remediation hint, and the hint
is the defect.** The probe publishes `remediation: grant-iam`; measured 2026-11-21, an
`AdministratorAccess` principal gets the *identical* `AccessDeniedException` with the
*identical* message, and an Admin principal cannot be missing an IAM action — so **no IAM
change can fix it.** The correct value is `enable-service`, which `fms-policies` and
`controltower-landing-zones` already carry. The hint is worse than a missing one: it sends
an operator to write a policy that changes nothing, after which the natural suspicion falls
on the policy rather than on the hint. Fix in `govern_data_source_probes.py`; full writeup
in `infrastructure/iam/ava-govern-required-actions.md` §2.

Two reusable rules fall out. **`AccessDeniedException` does not imply an IAM gap** —
discriminate on message shape, because an IAM denial names the principal and the action
while a service-level denial talks about "your account". And **re-run the failing call as
an Admin principal: if Admin is denied too, it is not IAM.** One API call, and it replaces
a plausible wrong fix.

The three `closed_to_new_accounts` disclosures work as intended: `bedrock-agents`,
`cloudtrail-lake` and `sagemaker-monitor` each explain their zero as **permanent** rather
than as something an operator should go configure. That is this document's own axis applied
to a zero — the number is honest because the reason travels with it.

### The frontend cannot say which commit it is serving

The backend can: its ECR digest carries a commit sha tag alongside `latest`, added after a
stale image with a fresh timestamp served pre-fix code while every status check read
healthy. **The frontend has the identical hole and it is still open.** Measured 2026-11-21:
S3 object metadata on the served bundle is empty, and the bundle contains no build stamp
(`__COMMIT__`, `VITE_COMMIT`, `buildSha`, `__BUILD_SHA__` — all absent).

**A content-hashed filename (`assets/index-<hash>.js`) looks like provenance and is not.**
It identifies the bytes; it says nothing about the commit that produced them. So the hash
changing proves a rebuild happened, never that the rebuild contained the fix — which is
precisely the one-ended check the closing rule warns about.

Cache coherence *is* verified separately and should not be confused with provenance: the
bundle CloudFront serves matches the S3 object, with the invalidation completing seconds
after the sync. A stale cache is ruled out; a stale *build* is not.

Cheap close: `--metadata commit=<sha>` on the `s3 sync`, or a build-time define. Until then
the only available check is indirect — grep the served bundle for strings the new code must
contain, which is what the deploy script does.

---

# Axis 4 — claims that measurement REFUTED, 2026-12-01

**WHY THIS SECTION IS IN A TRACKED FILE.** Each entry below corrects a claim that was
recorded in `CLAUDE.md`, and **`CLAUDE.md` is gitignored** (`.gitignore:75`,
`**/CLAUDE.md`). A correction written only there lives on one machine: every other clone
keeps reading the refuted version, and the briefing contract's own rule — *write corrections
back to the artefact that gets read next* — is defeated by the artefact being machine-local.
So the refutations are duplicated here, where they survive a clone.

Three independent censuses produced these, each using read-only AWS calls against the
non-production demo account in us-east-1. **Re-derive before acting on any of them**; that
instruction is the point of the whole document.

| the recorded claim | measured 2026-12-01 |
|---|---|
| Bedrock prompt/completion capture is ON in us-east-1 and us-west-2 | **OFF.** All four data-delivery toggles false in us-east-1; **no logging configuration object at all** in us-west-2 |
| Both invocation log groups use a per-region CMK (`alias/ava-bedrock-invocation-logs`) | **No CMK.** `kmsKeyId: null`, **0 `AssociateKmsKey` events** over 2026-11-01→12-01, and **the alias does not exist** in either region |
| ~95 MB was written before 2026-11-18 and stays under AWS-owned encryption | **~223 KiB**, and the group's `creationTime` **is** 2026-11-18 — it was **destroyed and recreated**, so no pre-cutoff data is in it |
| Object Lock in GOVERNANCE mode was adopted (decision of 2026-10-24) | **0 of 254 buckets** have Object Lock enabled, 0 unmeasured. 13 sampled object versions carry no retain-until date |
| 46 of 15,728 invocations were fleet-origin over 30 days (also 38/2,467 @168h, 66/25,324 @100d) | **Unreproducible at any window.** 668 invocations at both 30d and 120d — identical, which proves a data floor. Fleet *share* inverts: 0.29% claimed vs **33.2% measured** |
| `iam:PutRolePolicy` reached nine roles on 2026-11-11 and was reverted | **Uncorroborated in this account.** 0 matching Put/DeleteRolePolicy events among 6,050 sampled that day; the named canary role returns `NoSuchEntity`. *"Nothing is attached now"* is independently TRUE across all 400 roles |
| `ispresent(input.inputBodyJson)` returns 0 even on records carrying the field | **Refuted.** It returns 0 while `ispresent(input.inputTokenCount)` returns 663 at the same nesting depth over the same n=668. A **true zero** — the field is absent |
| Two fabricated-evidence defects in `AuditIncidents.tsx`, incl. a random number labelled SHA-256 | **FIXED**, verified at HEAD. Introduced `7623c21f`, removed `903256da`; zero `getRandomValues` in `frontend/src`. Replaced by an export format named **`(unattested)`** which states the capability does not exist |

## The two that generalise beyond their own entries

**A WHOLE LOG GROUP WAS DESTROYED AND RECREATED AND NO GOVERN SURFACE NOTICED.** It was
found by comparing `creationTime` against `retentionInDays` — not by an alarm, a badge or a
probe. The evidence substrate can vanish entirely while the platform built to watch it keeps
reporting an honest-looking figure over whatever survived. Worse, `window_is_floor` pointed
readers at the 120-day retention policy: the right conclusion for the wrong and more
reassuring reason, because **no field carried the data's start date**. The latent-capability
surface added 2026-12-01 is the first to publish `data_available_from` from the group's own
`creationTime`, which closes this for one surface and not for the rest.

**A DECISION TAKEN IS NOT A CONTROL IN FORCE, and the mode mattered more than the decision.**
Object Lock was decided and never applied. Even had it been, `simulate-principal-policy` on
the role AVA runs as returns **allowed** for `s3:BypassGovernanceRetention`,
`PutObjectRetention`, `DeleteObjectVersion` and `PutObjectLegalHold`, with no bucket policy
denying them. GOVERNANCE mode is reversible by a privileged principal, and here that
principal holds the evidence — so COMPLIANCE mode, or a principal that cannot bypass, was
the control actually wanted.

## Related measured state, same date

- **No signing primitives exist in `backend/src`** — no KMS `Sign`, no `generate_mac`, no
  `prev_hash`, no hash chain, no merkle — and the one SHA-256 in the audit stack has zero
  callers. So nothing in AVA's own stores is tamper-evident, and `AuditIncidents.tsx`'s
  disclaimer saying exactly that is literally accurate.
- **CORRECTED TWICE — this read "All nine audit tables: PITR 0/9", then "1/9" on 2026-12-07,
  and as of 2026-12-08 us-east-1 is PITR 9/9 AND deletion protection 9/9.** Re-measured with
  `dynamodb describe_continuous_backups` + `describe_table` (boto3, region passed explicitly,
  read-only, read fresh after the write rather than from the write's response) over the nine
  names `audit_evidence_table_names()` returns when **executed**: **PITR 9/9, deletion
  protection 9/9, `SSEDescription` absent 9/9, 0 tables absent — us-east-1. us-east-2 is still
  0/9 on both.** The figure is meaningless without its region, and us-east-1 is the one the
  deployed app reports from, because `region_config.control_region()` resolves to
  `settings.AWS_REGION`.
  - **NEITHER 9/9 CLOSES THE HONESTY GAP, and the distinction is the point.** PITR protects
    **forward only** — earliest restorable is the instant of enablement (`2026-12-08T08:52` on
    eight, `2026-12-04T11:46` on `fsi-control-plane-govern-operations`), so nothing before
    those instants is recoverable — and **recoverability is not detection**: a deletion that
    can be restored is still one nothing recorded. Deletion protection stops the whole store
    vanishing and **never the row**: `DeleteTable` fails, `DeleteItem` and `UpdateItem` are
    untouched, and the principal AVA runs as can still bypass governance retention.
  - **A NUMBER THAT JUSTIFIES NOT DOING SOMETHING IS THE ONE MOST LIKELY TO BE INVALIDATED BY
    DOING IT.** The `0/9 → 1/9` correction was measured, dated and carried its method, and it
    went stale in a DAY because the next action taken was to enable PITR on the eight tables
    the figure existed to describe. The deletion-protection half went stale in HOURS — and the
    version of this line in `CLAUDE.md` had been armoured with "do not 'correct' that one",
    so a well-earned guard rail spent a day instructing every session to preserve a false
    claim. **Never pair a measured figure with a prohibition on re-measuring it**; pin the
    method, not the digits.
  - Encryption did **not** move and is **weaker than "no CMK" said**: `describe_table` returns
    no `SSEDescription` at all on any of the nine, i.e. AWS-OWNED default encryption, a tier
    below the AWS-managed key — and `grep -rn kms_key_arn --include=*.tf` over
    `infrastructure/` returns 0 hits, so nothing in the tree declares a CMK either.
  - **The declared-control defect survives, inverted.**
    `infrastructure/environments/dev/main.tf` **declares** PITR enabled for **all nine**, and
    the account now agrees on all nine — but not one of them is enabled *because* of that
    declaration: eight were written by hand on 2026-12-08, the ninth on 2026-12-04, while the
    root holds zero `.tfstate` files. Agreement by coincidence is worse than visible
    disagreement, because the drift is now invisible.
  - **This belongs on the honesty axes as its own instance, because the platform caught
    itself and still published the wrong number.** `govern_audit_posture_service` measures
    PITR live and reported 1/9 correctly, while hardcoded `0/9` strings in six other files
    were served to the UI beside it. One app, two numbers for one fact. The rule it earns:
    a posture figure must be read from the probe, never restated as a literal — and if it
    must be restated in prose, it carries its method, its date AND its region.
- **Bedrock invocations are not in CloudTrail**: `get-event-selectors` on the only trail
  returns `DataResources: []`, and `InvokeModel`/`Converse` are data events. Zero
  `InvokeModel` in 400 events across 7 days, on a screen titled "Recent AI-Service Activity".
- **The backend runs as account Admin.** `PutRolePolicy`, `DeleteRolePolicy`,
  `CreateGuardrail` and `organizations:AttachPolicy` all simulate as allowed. An
  AI-governance control plane running as Admin is the first least-privilege finding an
  auditor writes, and it is why every "can apply" on these surfaces is a live capability
  rather than a theoretical one.
