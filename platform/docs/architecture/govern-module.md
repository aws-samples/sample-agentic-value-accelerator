# Govern Module

> AI Governance, Risk & Compliance - one view.

The Govern module is the AI GRC (Governance, Risk, Compliance) hub for the AVA platform. It provides visibility into your AI estate, control over what it can do, and evidence to demonstrate compliance to auditors and regulators.

> **How to read the numbers in this document.** Every figure here is either (a) re-derivable from a file in the
> repo, in which case the file is cited, or (b) a **dated point-in-time measurement** against a live AWS account,
> in which case the date is given and the figure must not be read as current. Those two are not interchangeable:
> a catalog count is auditable, an estate count is a snapshot. Where an earlier revision carried a figure that
> could not be traced to either, the figure has been withdrawn rather than carried forward, and the withdrawal is
> noted so an older report can still be reconciled against it.
>
> **Last reconciled against the code: 2026-10-26.** That pass re-measured the region-scope registry, the badge
> call-site census, the probe catalog size and the compliance catalog; corrected four `path:line` citations; and
> withdrew two counts that had no recorded method.
>
> **One category is knowingly left undated: the `~N` inventory figures.** Several descriptions below size the
> reference account with an approximate figure and no date — `~121` foundation models, `~71` inference profiles,
> `~710` AWS Config rules, `~100` Inspector2 findings and `~180` covered resources, `~20` KMS keys, `~500`
> tagged resources, `~31` SageMaker lineage entities. **Every one of these is an undated live-account snapshot
> and none was re-verified on 2026-10-26.** They are retained because they convey order of magnitude — the
> difference between a surface that returns a handful of rows and one that returns hundreds is architecturally
> relevant — but **none of them is a current count, and none should be quoted as one.** If you need a current
> figure, call the endpoint named beside it.

## Data Provenance Standard

Every Govern surface adheres to a **data-honesty** contract: a `LiveDataBadge` is shown only when the
rendered data reports `live: true` from its source; mock/illustrative/inferred content is explicitly
badged (`MockDataBadge` / "Inferred" / "Demo") and never presented as live. Where a live source returns
nothing, the surface shows an honest empty state instead of fabricated values.

Reliability & correctness invariants:
- **An honesty badge vouches for everything visually beneath it, so a page-level `LiveDataBadge` must never make a
  claim broader than its narrowest descendant.** Per-panel gating is defeated by any ancestor badge that overclaims:
  a header badge gated on one endpoint's `live` flag silently certifies every unbadged card on the page. Found on
  `DevToolsGovernance.tsx`, whose header read "Live team breakdown and usage data" while most cards were illustrative
  and no team dimension exists in any source. A page-level badge must either (a) name only the specific surfaces its
  endpoint feeds and explicitly disclaim the rest, or (b) not exist, leaving provenance to the panels. Corollary: an
  unbadged panel is not neutral — it inherits whatever the nearest ancestor badge claims.
  - **`LiveDataBadge` is opt-in and its default is green.** `DataSourceIndicator.tsx:558-563` degrades to
    `MockDataBadge` only on an explicit `live === false` (`LiveDataBadge` is declared at `:558`, the
    `if (live === false)` guard is `:562`, and it returns `<MockDataBadge>` at `:563`); omitting `live` renders
    the green Live pill. **Re-measured 2026-10-26** by a multiline regex over every `<LiveDataBadge …>` tag in
    `components/govern/**/*.tsx` — multiline so that props on continuation lines are counted, which a
    line-oriented `grep` misses: **417** tags across **137** files, **147** pass a `live` prop, **270 (64.7%)
    pass none**. `live={true}` appears **0** times, so grepping for it is falsely reassuring — the risk surface
    is the sites with no prop, which look innocuous in review. The 2026-09-04 figure was 278 tags / 16 with a
    prop / 262 (94%) without, so the un-gated share has fallen from 94% to 65% while the absolute number of
    un-gated tags barely moved (262 → 270): the module grew faster than the gating was applied, which is why
    the percentage improving is not the same as the exposure shrinking. **Always pass `live={…}` explicitly**,
    even when you believe the data is live; an un-gated badge is indistinguishable from a deliberate claim.
  - **Reachability is measured, never declared.** The "AWS Data Sources" panel
    (`DataSourceIndicator.tsx`, mounted on `GovernLanding.tsx:672`) previously defined 50 sources with a hardcoded
    `status`, 47 of them `'live'`, and rendered **"47/50 connected"** in emerald before any AWS call. It now holds only
    the static facts (id, name, API, description) and reads every status from
    `GET /api/v1/govern/data-sources/status`, which runs **one real AWS call per source** via
    `backend/src/services/govern_data_source_probes.py`. Seven statuses: `connected`, `connected_empty`, `degraded`,
    `access_denied`, `not_enabled`, `error`, `not_probed`. Counting rules — numerator = `connected` +
    `connected_empty`; denominator = `probed` = total − `not_probed`; emerald **only** when every probed source is
    connected and none are unprobeable; `—/— checking` while loading and "status unavailable" on fetch failure, never
    a number. A catalog id the backend does not probe renders `not_probed`, so there is no code path that turns a
    missing measurement into a green dot. **Do not add a `live: boolean` back to this contract** — the route used to
    send `'live': live if live is not None else True`, and coercing unknown to true is what produced the original
    overclaim; a boolean also cannot separate reachable-and-empty (counts) from reachable-but-disabled (does not).
    In the response, the numerator is `summary.reachable` and the per-status tallies are nested under
    `summary.by_status` (all seven keys always present, zeros included). **Keep those two namespaces apart.** A draft
    published them flat, so `summary.connected` held the numerator (43) beside a `summary.connected_empty` of 7 while
    only 36 rows carried `status == "connected"` — a caller adding the two flat fields got 50, the catalog size *at
    that time*, which is the exact overclaim this contract removes. **The catalog has since grown: 63 `ProbeSpec`
    entries, counted 2026-10-26 from the `PROBE_SPECS` tuple at `govern_data_source_probes.py:981`**, of which 4
    are billed (`billed_usd=0.01`) and 59 free. Two code comments still say "fifty probes" / "46 free"
    (`govern_data_source_probes.py:48`, `api/routes/govern_data_sources.py:67`) and are wrong at the source — do
    not re-derive this number from them. The last in-account probe run recorded here is **2026-09-14, against the
    50-source catalog**: `reachable` 47, `probed` 49, `not_probed` 1, `by_status.error` 0. Those four figures are a
    dated snapshot over a smaller denominator and **must not be read as current coverage** — a 63-source catalog
    cannot have `probed` 49. The response also echoes the region tiers it probed against.
    **Corrected 2026-12-08: this said `summary.regions = {govern: us-east-1, control: us-east-2, global:
    us-east-1}`.** On the DEPLOYED control plane the block reads
    `summary.regions = {govern: us-east-1, control: us-east-1, global: us-east-1}` — the control tier measured
    2026-12-07 from task definition `ava-cp-dev-110193-task:28` (all 4 running tasks on that revision set
    `AWS_REGION=us-east-1`), reported second-hand and **not independently re-verified here**. The old
    `control: us-east-2` is what LOCAL COMPOSE echoes, because `docker-compose.override.yaml` pins
    `AWS_REGION=us-east-2` there — which is the configuration in which the three tiers visibly differ. Either way
    the block is the cheapest way to see which tier a surface is actually talking to.
    See [Region Architecture](#region-architecture).
  - **A service's `.live` flag is not a reachability signal.** It answers "do I have rows to render". Many Govern
    services return `live=False` after a *successful* call that found nothing while also swallowing `ClientError`
    into an empty result, which makes the two indistinguishable at the boundary. (An earlier revision put a
    figure on this — "eighteen of the fifty Govern services". **Both numbers are withdrawn**: the denominator is
    now 75 `govern_*.py` service modules, counted 2026-10-26, and the numerator 18 was never recorded with the
    predicate that produced it, so it cannot be re-derived or trusted. The rule is what carries; the count was
    not auditable.) That fail-open used to be demonstrable on AVA's own control plane: four
    endpoints answered `200 []` because the table was not in the region the client had been built for and the
    `ResourceNotFoundException` was caught. **That instance no longer reproduces.** Every control-plane table now
    resolves its home through `table_region()`, so those four sources read `connected` / `connected_empty` instead
    of `error` — that is the `reachable` 43 → 47 move recorded above. The rule is unchanged, because the swallow is
    still in the services and the next misprovisioned table fails open the same way: the probes call AWS (or
    DynamoDB) directly and own their own `try/except`; forwarding `.live` would inherit the fail-open.
  - **The service-side counterpart is a reachability latch, not a row count.** A service can make the same
    distinction the probes make, and `GovernOperationsService._fetch_incidents` now does: it reads a `_table_ok`
    latch (set True after a successful query, False after a `ClientError`/`BotoCoreError`) instead of inferring
    "no store" from zero rows. So an empty-but-reachable table returns `live: true, source: "dynamodb"` with the
    note "No incidents recorded in the Operations store." — **a measured zero from a reachable store is live
    data** — while `source: "memory"` keeps its narrower meaning: a DynamoDB call failed earlier in this process
    and rows are NOT being persisted. The latch is a one-way, class-level flag shared by every DynamoDB operation
    on the service, so its note is hedged deliberately: it can say a call failed, not that the table is missing.
  - **Never compose liveness by OR-ing hooks.** `isLive = a || b || c` at page level is the dominant defect shape:
    one live signal paints a green pill over everything else. It also silently defeats deliberate downstream gates —
    `ComplianceCenter.tsx` gated its header on `apiLive || controlEvalsLive` while its data selector used `apiLive`
    alone, overriding the honesty gate `useComplianceAttestations.ts:156-187` was written specifically to enforce.
    (That gate is `setLive(allAttestations.size > 0)` at `:187`, with its reasoning recorded in the 30 lines
    above it — including why `size === 0` yields `false` rather than counting as a measured zero: a reachable
    store holding no attestations has measured nothing *about these controls*, so there is no zero to report and
    the page would otherwise be 826 seeded rows under a Live badge. That is a different thing from a store being
    asked for a quantity and honestly answering 0, which **is** live data.)
    Gate each surface on the flag belonging to the data it renders.
  - **A child that hides its badge in `embedded` mode is relying on its parent's.** Twelve framework views under
    `ComplianceCenter.tsx` do `if (embedded) return body;`, dropping provenance exactly where a page badge is most
    likely to overclaim. Render the badge in both modes.
- **App-wide `ErrorBoundary`** (`src/components/ErrorBoundary.tsx`) wraps all routes with a `path="*"`
  catch-all, so a component error degrades gracefully instead of white-screening the SPA.
- **Type gate** — `tsc -p tsconfig.app.json --noEmit` (`npm run typecheck`) is the source of truth; the
  esbuild-based Vite build does not type-check. The Govern module is kept type-clean.
- **Money math** — cost/chargeback reads are scoped to the AI/Bedrock service footprint; ROI is computed
  over the backend's 4-year horizon; token unit-economics windows are aligned to the cost-explorer window.
- **Account-ID masking** — account-bearing identifiers are masked server-side before they reach the frontend
  via the shared `mask_account_id` helper (`core/security_utils.py`), which uses digit lookarounds
  (`(?<!\d)(\d{12})(?!\d)`) so 12-digit account IDs are masked even when adjacent to `_` (as inside resource
  names / ARNs). It is applied across the security, IAM vendor-access, Bedrock inference-profile / prompt-router,
  governance (KMS / SCP), and AI-estate-inventory endpoints.
- **`null` means unmeasured; `0` means measured zero** — the two must never be conflated. A metric with no
  source emits `null` (typed `Optional[...]` in the Pydantic model, `number | null` in `client.ts`) and renders
  as an em-dash with a tooltip, never as `0`, `$0.00`, or a green "excellent" state. Consequently, guards use
  `x == null` / `is not None`, never truthiness — a truthiness check silently reclassifies a real measured `0`
  as unmeasured. Aggregates must not let a `null` coerce to `0` inside a `reduce`/`sum` under a Live badge.
- **Estimates never masquerade as measurements, and never as fallbacks** — there is no "default" pricing rate,
  no `|| 1` denominator, and no error-path that invents an inventory. When a rate or source is missing, the
  value is `null` and the response `note` says which basis was unavailable.
- **Internal consistency is not evidence of correctness** — making several views of a number agree with each
  other can *remove* the discrepancy that would have exposed a shared fabrication. Reconcile against an
  independent source instead (e.g. developer-AI token sums are checked against `/invocation-safety/telemetry`).
- **Swallowed exceptions are a data-honesty bug, not just an error-handling one** — a bare
  `.catch(() => {})` / `except Exception: pass` on a call that feeds a badged number renders "0" as if it were
  the measured answer. Degrade explicitly with `live: false` + a `note` instead.
- **A backend `T` → `Optional[T]` change is a breaking frontend change, and `tsc` will not catch it.** If the
  `client.ts` interface still declares the field non-nullable, the wire type is simply lying and the compiler
  stays silent while `null.toFixed()` / `null.toLocaleString()` throw at render. The Pydantic model, the
  `client.ts` DTO, and every consuming component's guard must land in the **same** commit. Worked example —
  `CostByModel.input_tokens`/`output_tokens`: the producer coerced with `(tok.input or 0) if tok else 0`, which
  flattened *two* distinct unmeasured cases (no invocation-log join at all; a model that emits no output-token
  field, e.g. embeddings) into the `0` a genuine measured zero produces. 7 of 11 real models read as "served
  1,531 requests, consumed zero tokens" under a Live badge. `or 0` on a measured field is the tell: it cannot
  tell absent from zero, which is the whole distinction.
- **Formatters own the null case.** Widen shared formatters to `(n: number | null | undefined)` and return the
  em-dash centrally rather than guarding N call sites; use explicit JSX guards only where a tooltip is needed.
  Formatters must also distinguish a real sub-threshold value from zero (`4e-06` renders `<$0.01`, not `$0.00`).
- **Never mutate an object returned from `get_or_load`.** The TTL cache hands back the cached instance itself, so
  `result.note = f"{result.note} - {stamp}"` accretes on every cache hit and the disclosure grows contradictory
  ("Cached 243s ago - Cached 263s ago"). Stamp via `model_copy(update=...)` so the cache entry is untouched.
- **`invalidate()` matches the key EXACTLY; a family of parameterized keys needs `invalidate_prefix()`.** Read
  paths cache under keys that embed their query parameters, so one logical resource occupies many entries
  (`ops:incidents:<table>:open:high:30:50:1`, plus one more per filter combination). A write has no way to
  enumerate them, and `invalidate()` is a `_store.pop`, so passing the bare stem matched **none** of them and
  every cached filter combination stayed stale until its TTL expired. `core/ttl_cache.invalidate_prefix(prefix)`
  drops every key with that prefix and returns how many it dropped.
- **Region coverage is part of provenance, not a deployment detail.** A count from one region and a count merged
  from five render as the same number in the same card, so every surface declares its reach and every fanned-out
  response names the regions it actually reached. See [Region Architecture](#region-architecture). Corollary:
  a surface stays `single-region` until its route really does fan out — the honest default is the narrowest claim.

### Recent live-data wiring

The latest wave extended live coverage across several surfaces, each still honoring the per-payload `live`
contract above:

- **Cross-module baseline** — `useGovernanceAggregator` sources its baseline live from
  `governCommandCenterApi.getData()`, `complianceApi.getPosture()`, `governModelsApi.catalog()`, and `maturityApi`
  (was hardcoded), with mock fallback. Incident summary, savings targets, and models-pending-review remain mock.
- **Framework deep-dives** — OWASP LLM Top 10, FINOS AIR, NAIC AI, CRI FS AI RMF, EU AI Act, and OSFI E-23 overlay
  live control evaluation via `governControlsApi.evaluate()` with per-source gating; NIST AI RMF and MITRE ATLAS stay static.
- **Operations** (`/govern/operations`) — fleet status, CloudWatch alarms, and ops metrics/MTTR are live via
  `governOperationsApi.*`; capacity is live via `governCapacityApi`. **Incidents now have a real control-plane
  store** (`fsi-control-plane-govern-operations`) and report `live: true, source: "dynamodb"` even when the
  partition is empty. Alert rules, SLAs, on-call and changes write to the same table but still derive `live` from
  the row count rather than from reachability, so an empty partition reports `live: false, source: "memory"`
  (measured 2026-09-14: `/alerts/rules`, `/sla`, `/oncall/*` and `/changes` all `total: 0`) and those tabs stay
  badged Mock.
- **Reports** (`/govern/reports`) — cross-source summary, agent resource inventory, and framework compliance are live
  via `useReportsLiveData` (`useReportsDataSummary` / `useAgentResourceData` / `useFrameworkCompliance`).
- **Vendor IAM, per-invocation telemetry, SageMaker lineage, SSM Fleet Manager** — the latest wave adds real vendor IAM
  access (IAM + IAM Access Analyzer, source `iam+access-analyzer`), metadata-only per-invocation telemetry from Bedrock
  model-invocation logs (source `bedrock-invocation-logs`, never prompt/response content), the live SageMaker ML Lineage
  graph (source `sagemaker-lineage`, honest empty state when the account has none), and a read-only SSM Fleet Manager
  view (source `ssm`, no execution wired). The fabricated ML-SBOM differential-privacy block was removed. A demo SageMaker
  estate later seeded in the account flipped two more surfaces live: the ML Lineage graph now returns ~31 real entities from a
  seeded training->model->endpoint pipeline, and SageMaker Model Monitor **data-quality drift is now live** via an on-demand
  analyzer reading baseline vs monitor-results from S3 (`governSageMakerApi.modelMonitor()`, `GET /govern/sagemaker/model-monitor`;
  Model Monitor *scheduling* is in AWS maintenance mode, so drift comes from the analyzer, not a live schedule). Clarify SHAP
  attributions stay Mock because SageMaker Clarify processing is in AWS maintenance mode (a platform block, not a wiring gap).
- **Phase 2 wave (all account-verified)** — six more surfaces went live: live Bedrock **RAG evaluations** (`governEvalsApi.jobs()`
  filtered to `RagEvaluation` + S3-parsed `scores()`; per-query studio stays Mock); a new **Knowledge Bases** view
  (`governKnowledgeBasesApi.list()`, source `Bedrock Knowledge Bases`); a new **X-Ray Service Map** (`governXRayApi.*`); **real AWS
  Budgets** (`governCostApi.budgets()`, `DescribeBudgets`) driving the Command Center budget card and `useGovernanceAggregator`
  in place of the hardcoded `BU_BUDGETS` mock; **Model Availability & Routing** (`governModelsApi.inferenceProfiles()` /
  `.promptRouters()`, sources `bedrock-list-inference-profiles` / `bedrock-list-prompt-routers`); and **KMS + SCP governance**
  (`governKmsApi.inventory()`, source `kms:...`, and `governScpApi.policies()`, source `organizations:...`, both honest about
  access limits). The illustrative per-case eval studios and other Mock surfaces are unchanged.
- **Follow-up wave (all account-verified)** — three more live capabilities plus three fixes. Live: **AWS Config Rules
  compliance** (`governControlsApi.configRules()`, `GET /govern/controls/config-rules`, source `aws-config`; ~710 real
  Config rules with per-rule compliance surfaced as an "AWS Config Rules" card in Compliance Center's Security Hub tab);
  **Inspector2 vulnerability detail** (`governSecurityApi.vulnerabilities()`, `GET /govern/security/vulnerabilities`, source
  `inspector2`; ~100 findings [5 CRITICAL / 33 HIGH], ~180 covered resources, real CVEs + fix-availability, in
  `risk/SecurityPostureCard.tsx` on the Risk Dashboard + Real-Time Monitoring); and **LLM Output Quality — now live** — a
  backend background producer (`core/llm_quality_producer.py`, started at app startup, interval `GOVERN_LLM_QUALITY_INTERVAL`,
  default 300s) publishes telemetry-DERIVED quality metrics to the `AVA/LLMQuality` CloudWatch namespace the AI Quality
  dashboard (`AIQualityMonitor`) already reads, flipping it from Mock to Live. The metrics are a governance-grade proxy
  derived from guardrail + invocation telemetry + Bedrock evals (not a direct per-response measurement): harmful_rate
  (guardrail `ContentPolicy`), groundedness (guardrail `ContextualGrounding` or Bedrock eval scores when present),
  refusal_rate + tokens_per_response (invocation-safety), latency from `AWS/Bedrock`; eval-quality dims are skipped when
  completed jobs lack those metrics, and each dimension is published only when its signal is genuinely live that cycle.
  Fixes: `GET /govern/data-catalog/summary` (and `/domains`, `/quality`, `/sensitivity`) 500 — a `get_or_load`
  call-signature bug in the Glue/Macie data services (now returns live data); framework attestation 404 for `osfi-e23`,
  `naic-ai`, `colorado-ai-act`, `mitre-atlas`, and `nist-genai-profile` (those frontend framework ids are now registered in
  the backend); and IAM Access Analyzer severity — switched to the v1 `ListFindings` API so the `isPublic` flag works, so
  public external-access findings are classified HIGH instead of always MEDIUM.
- **Latest wave (all account-verified)** — one new live capability plus two hardening fixes. Live: **AI Estate
  Inventory** (`governInventoryApi.resources()`, `GET /govern/governance/inventory`, source
  `resourcegroupstaggingapi:GetResources`) — the "AI Estate Inventory" page at `/govern/data/inventory`
  (`govern/data/AiEstateInventory.tsx`) listing every tagged AWS resource supporting the AI estate (~500 incl.
  bedrock-agentcore / lambda / eks), grouped by service with an `ai_related` flag derived from the service
  namespace (bedrock / sagemaker / etc.) plus ai / genai / llm / agentcore tag heuristics; account IDs are masked
  server-side. Fixes: **cost/by-model 422** — `useLiveMetrics` and `useLiveKPIs` passed `governCostApi.byModel(30)`
  but the endpoint caps months at 12 (→ 422 on the Command Center), now `byModel(12)`; and **account-ID masking
  hardening** — the shared `mask_account_id` helper (`core/security_utils.py`) switched from a `\b` word boundary
  (which missed account IDs adjacent to `_`) to digit lookarounds, with masking also applied to the IAM
  vendor-access ARNs / `resource_scope` and the Bedrock inference-profile / prompt-router ARNs; all govern live
  endpoints verified leak-clean.
- **Deep-audit remediation, Wave 4 (2026-09-04)** — a 122-finding audit of the whole module
  drove two remediation batches. This wave was mostly
  *subtractive*: its main product is the removal of numbers that looked measured and were not. Every magnitude
  below was re-measured against the live account, not inferred from the code.
  - **Batch 1 — correctness + honesty gating** (27 small fixes plus four "wrong number under a Live badge"
    rows): dead `:8001` API fallbacks, a permanently-404 endpoint path, field-name mismatches that rendered
    real 770ms latency as `0ms`, unweighted means presented as fleet rollups, and a Bedrock cost filter that
    omitted the service name carrying nearly all spend.
  - **Batch 2 — derived metrics** (15 findings). Newly live or newly honest:
    **AgentCore compute cost** — was structurally `$0.00`; now the real Cost Explorer "Amazon Bedrock AgentCore"
    service line allocated across runtimes by metered CPU/memory hours, so per-agent figures sum to the actual
    bill (`$0.3033` at 30d; `/cost/agent-costs` `live: true`, source `cost-explorer+cloudwatch-agentcore`).
    **Developer-AI tokens and cost** — a hardcoded `tokens += 1000` and flat `$0.01`/call became real Bedrock
    invocation-log tokens priced at per-model rates (0 events/`$0.00` → 2,280 events/`$11.38`), reconciled
    exactly against `/invocation-safety/telemetry`. **Agent Registry** — demo agents removed from headline KPIs
    (53 → 36 agents) and `governanceStatus` derived from real resource-tag evidence instead of being forced to
    `review_needed` (33 of 36 agents join; Unknown 41 → 3); provider cost for AWS now measured
    (`$10,680/mo` fabricated → `$31,972/mo`). **Command Center** — `risk_posture` was permanently `null`
    because the aggregator called a method that does not exist; `live_sources` 4 → 5. **Data governance** — two
    divergent 7-dimension readiness ladders reconciled onto one scored ladder (landing tile 14% → 38/100).
    **Fleet** — registry and access pillars were saturated formulas (pinned at 90% and 100% for any non-trivial
    fleet); now real ratios (49% tag coverage, 25% scope coverage), and the page no longer reports "0 guardrails"
    and "7 healthy" at the same time.
    Removed rather than fixed: the `approval_bypass` drift type (live UI over a dead code path with no detectable
    signal), a fabricated `infrastructure` capability bucket for a modality that does not exist, the savings and
    ROI series on the value-creation chart (no realised-savings source exists — relabelled "Monthly AWS Spend
    Trend"), and MTTD, which now reports "Not Measured" instead of `0` styled as excellent because nothing in
    the platform measures detection onset.
  - **IAM** — the read-only Govern role gained **82** least-privilege actions across **27** new service prefixes
    that live routes were already calling (81 → 163 unique actions, 7 → 34 prefixes, none removed). No wildcard
    **actions** (0 of 163) and no write actions. Two qualifications, because the short form overstates it:
    `Resource: '*'` *is* used in 38 of 47 statements — unavoidable for Cost Explorer, Security Hub, Config and
    peers that have no resource-level permissions, **except `S3EvaluationOutputRead`, which grants `s3:GetObject`
    on `'*'`** (account-wide object read) and *is* scopeable; and `logs:StartQuery`/`StopQuery` are write-shaped
    verbs kept because they are the required read path for Logs Insights.
    Running `cfn-lint` for the first time then surfaced two real bugs, both now fixed, template **exit 0**:
    - **`bedrock:GetGuardrailPolicy` does not exist.** Confirmed against two independent sources — absent from
      boto3's `bedrock` service model and rejected by `cfn-lint` — with zero backend callers. `GetGuardrail`
      already returns the policy configuration. Removed.
    - **`ComputeType: eks` was an allowed value with no trust-policy branch.** Every `!If` in
      `AssumeRolePolicyDocument` resolved to `AWS::NoValue`, producing an IAM role with an empty `Statement` list,
      which CloudFormation rejects — so a documented, selectable deployment target could not deploy at all. Added
      the EKS **Pod Identity** branch (`pods.eks.amazonaws.com` with `sts:AssumeRole` + `sts:TagSession`, verified
      against AWS documentation) rather than IRSA, so no OIDC-provider parameter is required.
    - **Lesson worth keeping:** the template had never been linted, and both defects were invisible to review —
      one was a plausible-looking action name, the other an absence. Lint IAM templates in CI.
  - **IAM tightening + single canonical role (2026-09-09)** — closes the two qualifications above.
    - **`S3EvaluationOutputRead` is now bounded twice.** `aws:ResourceAccount: ${AWS::AccountId}` is
      unconditional, so it can never read cross-account, and a new `EvaluationOutputBucketArns`
      CommaDelimitedList parameter narrows `Resource` to the exact ARNs supplied. The first attempt derived both
      ARNs per bucket with `!Split`/`!Select`/`!Sub` and **only covered the first bucket** — worse than the broad
      grant, since it looks scoped while dropping the rest. CloudFormation cannot map over a list, so the
      parameter takes full ARNs and the operator passes `arn:…:::b` and `arn:…:::b/*` per bucket.
    - **Write actions are now an opt-in policy, `EnableWriteActions` (default `false`).** Previously the role was
      described as having no write permissions while several features silently needed them. The single
      `AVAGovernWriteActions` policy is not created at all when the flag is false, so
      `aws iam list-role-policies` answers "can this role write?" in one call. Bounds: `bedrock:ApplyGuardrail`
      on `guardrail/*` in this account; `cloudwatch:PutMetricData` conditioned to the `AVA/LLMQuality` namespace;
      `cloudwatch:DeleteAlarms` scoped to `alarm:AVA-*` so it can only delete what it created;
      `PutDashboard`/`PutMetricAlarm` unbounded (both overwrite by name — the widest grant, documented as such);
      `servicequotas:RequestServiceQuotaIncrease`. **`s3:PutObject` is never granted, flag on or off.**
      Aggregate inline-policy size measured at ~9,100 chars read-only and ~9,860 with writes, against IAM's
      10,240 cap.
    - **Two duplicate role definitions deleted**, leaving `platform/control_plane/infrastructure/iam/ava-govern-role.yaml` as the only
      one. Framed initially as "adopt the parameterised pair, retire the old", which measurement showed was a
      **regression**: 88 actions each against 167, missing 116 including `bedrock:ListAgents` (referenced by 23
      backend services), `bedrock-agentcore:ListAgentRuntimes`, `bedrock:ListInferenceProfiles`,
      `bedrock:ListKnowledgeBases` and every `auditmanager` action. Strict subsets, not alternatives.
      `platform/control_plane/README.md` had live deploy commands pointing at both deleted paths.
  - **Token rates reconciled; a dead, 3x-wrong, circular estimator deleted (2026-09-09)** — three per-1K rate
    tables disagreed by up to 3x on the same model. What the investigation actually found was worse than drift:
    - **`govern_cost_service._BEDROCK_PRICING` was entirely dead.** Its key matcher stripped hyphens from the
      dict key but not the model string, so `"nova-pro"` -> `"novapro"` matched nothing. Simulated against the
      11 model names the code really produces: **11 of 11 fell through to `default`**, so every token estimate
      used one Sonnet rate. Confirmed live by reconciling the payload: Opus 5 cache_read $169.21 ->
      564,027,571 tokens = `169.21 / 0.0003 x 1000`, the default rate.
    - **Its one consumer was circular.** `$/1K = dollars / ((dollars / rate x 1000) / 1000)` reduces to `rate`,
      so "Cost / 1K output" showed exactly **$0.0150 on every account**. The comment claimed a prior fix for
      this; the circularity had only moved.
    - **Deleted, not repaired** - token counts are measured from CloudWatch, so nothing needs inferring from
      spend. `TokenCost.tokens` is now always `None` (field retained for client compatibility); dollars
      unchanged and still measured.
    - **New `core/model_pricing.py`** is the single forward-pricing source, with 17 regression assertions.
    - **Two live mispricings fixed**: Opus 4.5/4.8 were priced at Claude-3-Opus rates (0.015/0.075 vs published
      $5/$25 per 1M) via a bare `claude-opus` family key; and a generic `"titan"` row matching no published
      Titan price overstated Titan Embeddings V2 input **15x** while inventing an output rate for a model with
      no output tokens.
    - **Bare family keys removed.** They cannot match Claude 3 ids (`claude-opus` is not in `claude-3-opus`), so
      they only ever caught current-gen models and priced them at legacy rates. Era models are keyed explicitly;
      an unlisted model returns `None` -> "cost unavailable".
    - **Provenance is now part of the rate data**, because current-gen Claude rates are genuinely unverifiable:
      across all 11,621 `AmazonBedrock` usagetypes in the Price List API the only Anthropic entries are Claude
      2.0, 2.1, 3 Haiku, 3 Sonnet and Instant (Marketplace billing), and the pricing page renders per-model
      tables client-side. Each rate is `VERIFIED` with a named source or `BEST_KNOWN`.
    - **Cache multipliers are provider-specific**: Anthropic write 1.25x / read 0.10x; Nova write **$0.00** /
      read 0.25x. Stated per model, never derived from a single ratio.
    - `gateway/litellm-config-local.yaml` is deliberately left separate - per-token units, and it is the only
      surface whose rates price real production spend.
  - **Agentic coding: AI tool provenance with coverage denominators (2026-09-11)** — step 1 of the shadow-AI
    defence-in-depth design. `core/ai_tool_provenance.py` (pure, 41 tests, 5 mutations verified caught) plus
    `GET /govern/developer-ai/provenance` and a Detection-tab panel. No new AWS infrastructure.
    - **Two classifications, evidence only, each with an explicit unknown.** `call_path` is
      `bedrock | public_api | unknown`; `install_provenance` is
      `managed | managed_runtime | self_installed | unknown_host`.
    - **`public_api` is structurally unreachable without DNS logging.** The classifier accepts a resolver-log
      hostname as its ONLY route to that value, so it cannot be inferred from the absence of a Bedrock call. The
      consequence is stated rather than buried: with 0 of 5 VPCs logging, a tool calling a vendor endpoint
      produces **no record at all** — absent from the counts, not counted as `unknown`.
    - **Three-state install discipline, both directions.** `unknown_host` is not `self_installed` (no endpoint
      coverage ≠ hand-installed), and `managed_runtime` exists because filing a Lambda under `unknown_host`
      counts governed infrastructure as a visibility gap. `managed_hosts=None` (could not read) is kept distinct
      from `set()` (read, nothing managed) — same verdict, different evidence.
    - **Fixed a live false positive.** The prior detector took `user_agent.split("/")[0]` and listed a production
      workload's `Boto3/1.42.97` as a **high-risk local agent**. `tool_class` now separates `coding_tool` from
      `sdk_caller`, and `exec-env/AWS_Lambda_python3.12` in the same string resolves it to an AWS runtime. The
      neighbouring Local Agent Discovery badge also claimed source `CodeCommit` for CloudTrail-derived rows; it
      now reports the real source.
    - **Coverage renders above the findings**, because zero findings at zero visibility and zero findings at full
      visibility are the same number. `pct` is `null` at a zero denominator and shows "no denominator", never 0%.
      `blind_spots` is backend prose printed verbatim, including the one that defuses a complete endpoint ratio
      sitting beside an unattributed caller — that ratio counts EC2, and developer machines are not EC2.
    - **Live measurement**: 52 calls, 1 caller/tool pair over 7d; endpoint 2/2, package inventory 2/2, DNS 0/5.
      `AWS:Application` inventory turned out to be already collecting, so tool-level provenance works today.
    - **Next**: Route 53 Resolver query logging makes `public_api` real. It needs AWS resources created, so it
      belongs in the IAM template and Terraform. Off-corporate-network laptops stay out of scope for cloud
      telemetry and the UI says so.
  - **FinOps: spend period selectable, and the switch no longer flashes (2026-09-11)** — the Cost Explorer
    panels were pinned to a hardcoded 6 months. They now take a five-preset window (month to date, last month,
    3 / 6 / 12 months) defined once in `finops/spendWindow.ts` and sent as `months` + `months_offset`.
    - **A bare `months` number cannot express the set.** Month-to-date and last month are both one calendar
      month; they differ in where the window *ends*. Hence the offset — and it MUST appear in every backend
      cache key and every React effect dep array, or the two presets are indistinguishable and switching
      between them silently no-ops. Both bugs were live before they were caught.
    - **The control is the footer of the AWS Spend card.** As a page-header control and then as its own card
      above the graphic it read as a page-wide filter and was missed.
    - **Stale-while-revalidate, not a skeleton.** `useAwsCost`, `useAwsCostDetail`, `useAwsCostEnhanced` and
      `useTokenCosts` split `loading` ("nothing to display yet", first mount only) from `refreshing` ("fetch in
      flight over rendered figures"). Previous figures stay up, dimmed, with an **"Updating…"** pill. The pill
      is load-bearing: for a moment real numbers from the old period sit under the new period's label.
    - **Panel labels are derived, never literal.** Two `last 6 months` strings survived the first pass and had
      to be replaced with the selected window; capped sources (trend, anomalies, use-case spend, AgentCore at 90
      days; by-resource at 14) state the window they are *actually* on rather than inherit the heading.
    - **Verified live** at 1600x1200 against the running stack: one selector, positioned below the figures and
      43 px off the card bottom; 30 samples over 1.5 s with no blank or skeleton; total moved
      $58,459 (6 months) -> $24,218 (August, `2026-08-01 -> 2026-09-01`).
    - **Deeper than ~13 months needs CUR**, not more offsets — that is Cost Explorer's API retention limit.
      `spendWindow.ts` documents the seam. Enabling CUR does not backfill; history starts at first delivery.
  - **FinOps: cached tokens surfaced, cache dollars separated (2026-09-09)** — cache token support already
    existed end-to-end (CloudWatch `CacheReadInputTokenCount` / `CacheWriteInputTokenCount` through to
    `finops/TokenEconomics.tsx`) but rendered nothing, because the tab requests month-to-date and this account's
    cache activity stops 2026-08-26. Measured live: **0 at 7/9/14 days, 494.8M read / 39.8M write at 30 days**.
    - **The MTD window was preserved**, since it is what keeps token counts and Cost Explorer dollars on the same
      period and makes blended $/1k correct. A dedicated **Prompt Caching** panel takes its own 7/14/30-day
      lookback, states which window it used, and warns against dividing its counts by the MTD dollars.
    - **Cache write is now displayed.** It was computed but never rendered, despite being the dimension billed
      ABOVE the standard input rate — the one that can make caching a net loss. Shown with a read:write ratio.
    - **Cost Explorer cache dollars separated** into `fresh_input_total` / `cache_read_total` /
      `cache_write_total`, additive to an unchanged `input_total`. Both cache dimensions had been folded into
      `input`, making cache spend unrecoverable. On the live account: **$446.79 of $462.01 input dollars were
      cache**, cache write alone $187.81.
    - **Deleted a fabricated savings figure** that multiplied total spend by a token ratio and a hardcoded 0.9
      discount (an open audit finding). A saving is a counterfactual nothing measures; measured spend replaced it.
    - **`absent -> 0` fixed** on the cache metrics: CloudWatch returns an empty `Values` list both for "summed to
      zero" and "never published", which for cache tokens mean opposite things. Now `Optional[int]`, with the
      multi-region merge summing only over regions that measured. 4 of 9 live models correctly read "not measured".
    - **`_BEDROCK_PRICING` cache_read corrected** from 0.25x to the documented 0.10x of the input rate; since the
      rates back-derive counts from dollars, the over-stated rate had been under-stating cached token volume.
    - **Cost Explorer and CloudWatch attribute to different dates** (billing vs usage; these Claude models are
      Marketplace-billed), so the two can legitimately disagree about when cache activity happened. Surfaced as a
      named condition rather than reconciled silently.
    - Root cause of 0% caching today: no `cachePoint` block exists in the backend or gateway, so the platform
      never requests prompt caching. The empty state says so instead of showing a bare "No prompt caching".
  - **One autonomy ladder; readiness scoring rebuilt (2026-09-09)** — `trustTier.ts` defined a second four-point
    scale (T1 Probation → T4 Autonomous) beside the existing L1–L4 scope ladder. **Deleted before it ever reached
    the UI**: two four-point scales over the same agent are ambiguous, and the collision was concrete — "Supervised"
    is L3, the second *highest* scope level, but would have been T2, the second *lowest* trust tier. Three of its
    four mechanics were folded into the graduation model; the fourth, the delegation-chain minimum, already existed
    as the A2A autonomy ceiling `min(source, target, policy.max_delegated_autonomy)`.
    - **Weighted criteria.** `readiness` was `passed / len(criteria) * 100`, so a blocking safety gate moved the
      score exactly as much as an advisory rate: an agent could show **86% readiness with a blocking gate shut**.
    - **Unknown ≠ failed.** An `insufficient` criterion stayed in the denominator, so not-measured scored as
      failed. Unknown criteria now leave the calculation, coverage travels with every score, and readiness is
      `null` below 60% coverage or when a blocking criterion is unknown — never 0.
    - **Hysteresis**, with the bar shown as tested (`>= 92% to earn (90% to hold)`).
    - Three defects caught by testing before shipping: a *relative* margin made **L4 unreachable**
      (`minAgreement` 95 x 1.1 = 104.5%), so bounded percentages now use an absolute 2-point margin capped at 100;
      a float epsilon failed an agent measured at exactly 99 against a 99 bar; and adding an Error-rate criterion
      scored the service's hardcoded `error_rate = 0.0` placeholder as a **pass on a dimension with no feed**, now
      gated on `error_rate_measured`.
    - `insufficient_evidence` became a distinct verdict (previously `conditional`, i.e. "eligible with monitoring",
      for an agent with three logged decisions), and the `client.ts` adapter stopped mapping
      `insufficient -> warning`, which had erased the distinction again at the boundary.
  - **Score transparency: `ScoreDisclosure.tsx` (2026-09-09)** — Govern renders several 0-100 numbers that are not
    comparable: `riskScore` is higher-is-worse, readiness and posture are higher-is-better. A bare "78" meant
    opposite things depending on the panel. Polarity, method, inputs and coverage now travel with the number, via a
    "How this score works" disclosure that names the criteria which could not be evaluated and states whether the
    figures are live or illustrative. Also corrected `Documentation.tsx`, whose "Autonomy Levels" table documented a
    five-level L0–L4 ladder with different names than the four levels `AGENT_SCOPE_META` actually renders.
  - **Guardrail orphan reconciliation (2026-09-09)** — `POST /api/v1/guardrails/reconcile-orphans`, ADMIN-gated,
    `dry_run=true` by default. Four template rows referenced guardrails absent from AWS while still marked
    `active`, so every count derived from template rows over-reported enforcement by four; `/aws-summary` now
    reads `in_sync: true` with `closed_rows: 4`. Three deliberate constraints: it never calls Bedrock beyond
    `ListGuardrails` (the obvious route, `delete_template`, calls `_delete_bedrock_guardrail()` — a **real**
    delete, which would throw on an orphan and would destroy a live guardrail on a mistyped id); it **aborts if
    `ListGuardrails` returns nothing**, since empty is indistinguishable from a permission or wrong-region
    error; and `/aws-summary` excludes `deleted` rows from the comparison, without which a closed row still
    carries its `guardrail_id` and the drift flag never clears.
  - **Still open (Batch 3, wire-live):** real fleet uptime vs point-in-time health, measured SLA current-values,
    per-agent fleet enrichment (scope/environment/model/policy are still hardcoded), and per-agent cost
    attribution via an activated cost-allocation tag.
- **Region honesty + guardrail telemetry (2026-09-04, account-verified)** — see
  [Region Architecture](#region-architecture) for the tier model. Three changes worth carrying forward:
  - **Guardrail metrics: N requests → 1.** `useGuardrailMetrics`, `useGovernanceAggregator` and
    `useDataGovernance` each built their per-template metrics map by looping
    `guardrailsApi.getMetrics(template_id)` — one HTTP call per guardrail, and **every one of them a 404** while
    the template store was unreadable (7 × `404 /api/v1/guardrails/<id>/metrics?hours=24` on one Govern landing
    load). `GET /govern/guardrails/telemetry` already returns the same CloudWatch rollup for the whole account in
    a single request, so the fan-out bought nothing. Shared derivation in
    `govern/guardrailTelemetryMetrics.ts`. Verified by driving the app: `/govern`, `/govern/fleet` and
    `/govern/data` now make 37 / 44 / 31 API calls with **0 failures**, and the only remaining
    `guardrailsApi.getMetrics` caller is `components/guardrails/GuardrailObservability.tsx`, a single-guardrail
    detail view — which is what that method is for. Note the path: that file lives in the **Secure** module tree
    (`components/guardrails/`), not under `components/govern/`, so the last caller is deliberately outside this
    module.
  - **`InvocationsIntervened` is not `InvocationsBlocked`.** An *intervention* includes PII masking that still
    returns a response; only a *block* is a refusal, so `blocked <= interventions` always. Measured in-account at
    24h: 307 invocations, **301 interventions, 0 blocked** — of which 263 are `SensitiveInformationPolicy`
    (masking) and 18 `TopicPolicy`. Labelling interventions as blocks would have reported a 98% block rate on a
    fleet that refused nothing. Relatedly, **CloudWatch has no per-guardrail masking metric**: the old
    per-template endpoint never set `anonymized_count`, so the data-governance card was summing a constant `0`.
    It now reads the account-wide `SensitiveInformationPolicy` dimension (263) and is explicitly labelled
    account-wide, because attributing it to one guardrail would be a guess.
  - **Telemetry windows are load-bearing and deliberately differ.** The old endpoint took `hours=24`; telemetry
    takes `days`. `useGuardrailMetrics` uses **30 days** and reports it back as `windowDays` (`FleetOverview`
    tooltips are template literals reading that value, not the old hard-coded "24h" string); the aggregator and
    data-governance hooks use **1 day** because they feed `guardrailEvents24h`, `recentGuardrailBlocks` and the
    "Events (24h)" cards, whose rendered labels claim 24 hours. Widening those would have silently inflated them.
    Any hook feeding a window-labelled field must request the window its label claims.
  - **Known drift, not a bug in the above:** 11 templates carry a `guardrail_id` but only 7 guardrails exist in
    Bedrock. The four orphans are **absent from the metrics map**, not reported as zero traffic — absent means
    "no measurement", and callers must not read it as a measured zero. Their ids are not listed here because they
    name live guardrails in the reference account; `GET /guardrails/aws-summary` returns them as `orphaned_ids`.

## Region Architecture

"Multi-region" is three different questions in this codebase and only one of them is answered by fanning out.
Every boto3 client the backend builds belongs to exactly one tier; picking the wrong tier is how a
correctly-provisioned table renders as an empty list. Defined in `backend/src/core/region_config.py`.

| Tier | What it reads | Access | Region rule | Helper |
|---|---|---|---|---|
| **1 — Control plane** | AVA's own DynamoDB tables | read-**write** | One home region per table. **Never a union.** | `control_region()`, `table_region(key)` |
| **2 — Governed resources** | The customer's AI estate (Bedrock, AgentCore, SageMaker, and the CloudWatch metrics they emit) | read-**only** | Fan out over the governed set and merge | `get_governed_regions()`, `core.multiregion.run_over_regions` |
| **3 — Global / pinned** | Services with no meaningful per-region view | read-only | One endpoint, pinned in one place | `resolve_service_region(service, requested)` |

**Why tier 1 is not a union.** These tables are written, not just read. A union means an item edited in one region
stays stale in the other, the UI shows duplicate rows with no defined winner, and there is no tie-break to apply.
If a control-plane table genuinely needs to live in more than one region, the answer is DynamoDB **Global Tables**
(multi-active, streams, last-writer-wins) declared in Terraform — not an application-level merge.

**Tier 1 resolution is configured, never discovered.** `table_region(table_key)` resolves most-specific-first:
`<TABLE_KEY>_TABLE_REGION` env var (relocate one table) → `CONTROL_PLANE_TABLE_REGION` setting (relocate all) →
`AWS_REGION`. Probing candidate regions for a matching table name was considered and **rejected**: if the same
name exists in two regions, discovery silently picks one, and a control-plane table picked at random is a
split-brain write target.

| Knob | Scope | Default | Where |
|---|---|---|---|
| `<TABLE_KEY>_TABLE_REGION` | Relocates exactly one table | unset | read from the environment inside `table_region()` |
| `CONTROL_PLANE_TABLE_REGION` | Relocates **every** control-plane table at once | unset — falls through | `core/config.py` setting |
| `AWS_REGION` | The control-plane region itself; the final fallback | `us-east-1` | `core/config.py` setting |

`<TABLE_KEY>` is the settings prefix in front of `_TABLE_NAME`, so the knob name is derivable from the table it
moves: `GOVERN_OPERATIONS_TABLE_NAME` → `GOVERN_OPERATIONS_TABLE_REGION`, and likewise `GOVERN_COMPLIANCE`,
`FINOPS_SPEND`, `GUARDRAILS`, `DEPLOYMENTS`, `GOVERN_AUDIT`. Hyphens are normalized to underscores and the key is
upper-cased. Nothing outside `table_region()` may derive a control-plane table's region — a caller reading
`settings.AWS_REGION` directly is correct only until someone sets one of the two overrides, at which point it
writes to a different table than every other caller reads.

**Measured in the demo account (2026-09-14).** **Corrected 2026-12-08: this said `AWS_REGION=us-east-2` holds
the control-plane DynamoDB tables.** The DEPLOYED control plane reads **us-east-1** — measured 2026-12-07 from
task definition `ava-cp-dev-110193-task:28` (cluster `ava-cp-dev-110193-cluster`, service
`ava-cp-dev-110193-service`; all 4 running tasks on that revision set `AWS_REGION=us-east-1` and
`AWS_DEFAULT_REGION=us-east-1`), reported second-hand and **not independently re-verified here**. Both Terraform
roots agree: `variable "aws_region"` defaults to `us-east-1` in `infrastructure/variables.tf` **and** in
`infrastructure/environments/dev/variables.tf`, both read 2026-12-08. **us-east-2 is the LOCAL-COMPOSE region
only**, pinned in `docker-compose.override.yaml` (untracked by design, which is why no committed file shows it).
The 2026-09-14 date on this paragraph still governs the governed-fleet figures below; it does not make the
control-plane region current. **And the two regions are not interchangeable copies**: all 23
`fsi-control-plane-*` tables exist in BOTH us-east-1 and us-east-2 and the copies have DIVERGED, with nothing
reconciling them (`govern-operations` 51 items vs 31, `business-cases` 14 vs 8, `prioritization` 11 vs 10 —
measured 2026-12-07, second-hand, not re-verified here). A previous session wrote rows to us-east-2, confirmed
them with a Scan, and the deployed app went on serving the us-east-1 copy, whose item ids were IDENTICAL — so a
wrong-region read here does not come back empty, it comes back plausible and wrong.
`GOVERN_AWS_REGION=us-east-1` holds the governed fleet — `/govern/operations/fleet/status` reported
`source: "7 Bedrock | 29 AgentCore"` at that date — plus the 7 Bedrock guardrails and the CloudWatch alarms
behind `/govern/operations/alerts/active`. `GET /govern/data-sources/status` echoes the whole split back as
`summary.regions`, so the two tiers can be read off one response instead of inferred.

> **Fleet size as of 2026-10-26: 31 AgentCore runtimes + 7 Bedrock agents = 38.** Reported from a live read by
> two agents on 2026-10-26 and **not independently re-measured for this document** — the region split above is
> structural and verified in code; this figure is an estate snapshot and will move. The 2026-09-14 figure of 36
> is kept above because other dated measurements in this file reconcile against it.

#### Two endpoints give different counts for the same 38 agents, and both are right

This is the sharpest live example of "existence is not coverage" in the module, so it is worth stating where the
region model is defined rather than only at the fix site.

| Endpoint | Reports | What it is measuring |
|---|---|---|
| `GET /govern/inventory-gate/status` | 23 in-inventory / 8 absent / **7 unreadable** | Can I attribute this agent to a use case **from the data the fleet dashboard already read**? |
| `GET /govern/fleet/summary` | 30 / 8 / **0** | Same question, after paying one extra `GetAgent` per agent |

Both sum to 38. The 7-agent gap is **entirely** the classic `bedrock-agent` population:
`bedrock-agent:ListAgents` summaries carry no resource ARN, so those agents arrive with
`scope_source: "tags-no-arn"` and land in UNREADABLE — a **missing ARN, not an access denial**. The fleet service
reaches the tag by issuing a per-agent `GetAgent`, whose full response does include `agentArn`
(`services/govern_inventory_gate_service.py:26-31`, verified on the reference account 2026-10-23: all 7 do in
fact carry a valid `ava:use-case-id`).

Three things this is deliberately *not*:
- **Not a bug to be averaged away.** The gate shares `GovernAgentCoreService.get_agents()` with
  `/govern/agentcore/agents` on purpose (`govern_inventory_gate_service.py:6-16`), so the gate and the dashboard
  cannot disagree about an agent's membership. "The gate enforced against an agent the dashboard says is
  compliant" is the worst available failure of this control, and sharing the reader makes it impossible rather
  than unlikely.
- **Not two buckets.** `in_inventory` / `measured_absence` / `unreadable` is the three-bucket rule in its
  load-bearing form: an unread tag is not an absent tag, and the enforcement path **refuses** rather than
  enforcing when the unreadable/total split was not itself reported
  (`govern_inventory_gate_service.py:514-554`). The 7 unreadable are excluded from enforcement, which is the
  safe direction of the error.
- **Not free to close.** Closing it adds a per-agent call to a demo-visible cold endpoint, so it is reported as
  a finding rather than taken unilaterally (`govern_inventory_gate_service.py:33-37`).

The 23 / 8 / 7 and 30 / 8 / 0 figures are live reads reported 2026-10-26, not independently re-measured here.
The structural claim — that the two endpoints differ by exactly the `GetAgent` call and that the difference is
`tags-no-arn`, not permissions — is the part that is traceable to code.

**Two control-plane tables were added by this split**, both resolving their home through `table_region()`:

| Setting | Table | Holds | Was |
|---|---|---|---|
| `GOVERN_OPERATIONS_TABLE_NAME` | `fsi-control-plane-govern-operations` | incidents, alerts, SLAs, changes | `ava-operations-incidents`, which **never existed in any region**. Deliberately **not** aliased: nothing was ever written under it, so there is no data to migrate. |
| `GOVERN_COMPLIANCE_TABLE_NAME` | `fsi-control-plane-govern-compliance` | control attestations and evidence | hardcoded in the route as `ava-govern-compliance` in `us-east-1`, which existed in **neither** region, so every attestation lived in process memory and died on restart. |

An off-convention table name is not a cosmetic problem. `table_region()` derives the relocation knob from the
settings prefix, so a name outside the `fsi-control-plane-*` / `<KEY>_TABLE_NAME` convention had no provisioned
target **and** no way to be pointed at one.

`GovernComplianceService` now takes `region` as a **required** argument for the same reason. It used to default to
`"us-east-1"`, which is not where the table lives, and the failure was silent and sticky: one caller omitting the
kwarg latched the class-level `_table_ok` to `False`, after which every correctly-configured instance in the
process wrote attestations to a dict that dies on restart while still answering `200`.

#### A tier-1 read inside a tier-3 service needs its own region field

This is the pattern the tier split exists to make sayable. A service pinned to a global endpoint still has to read
AVA's own tables, and those two regions are unrelated. `GovernCostService` therefore carries **three**
(`govern_cost_service.py:1080`, `:1089`, `:1103`):

| Field | Tier | Resolved by | Reads |
|---|---|---|---|
| `region` | 3 | `resolve_service_region("ce", …)` → `us-east-1` | Cost Explorer, Budgets, STS |
| `spend_table_region` | 1 | `table_region("FINOPS_SPEND")` | the control-plane FinOps spend table |
| `govern_region` | 2 | `GOVERN_AWS_REGION` | CloudWatch `AWS/Bedrock*` and Service Quotas for the fleet |

**The resolution happens at the call site, not in the service** — `api/routes/govern_cost.py:72-81` passes all
three. `GovernCostService.__init__` (`govern_cost_service.py:1077-1079`) defaults `region="us-east-1"` and falls
the other two back to `region`, so a *second* constructor call that omits them silently collapses all three onto
`us-east-1` — the exact failure this table exists to prevent, one layer up from where the table describes it.
A new caller must pass the three explicitly.

Passing the Cost Explorer pin as the table region is exactly what made `/govern/cost/by-use-case` fail with
`ResourceNotFoundException` against a table that exists, one region over — and report it to the UI as "table not
provisioned". The cache key for that read is keyed on `spend_table_region`, **not** `region`: relocating the table
must invalidate the entry, and `region` is pinned and never changes.

**Collapsing two of these into one field fails SILENTLY, which is why it survives review.** An AWS read against
the wrong region does not raise. It succeeds and returns that region's inventory, which is usually smaller or
empty, so the wrong answer arrives well-formed and gets badged live. Three instances, each recorded at its fix
site:

- **Operations Hub fleet.** `GovernOperationsService` built its `bedrock-agent`, `bedrock-agentcore-control`,
  `cloudwatch` and `service-quotas` clients from the *incidents table's* region. `ListAgents` in `us-east-2`
  succeeded and returned the one agent that happens to live there instead of the fleet in `us-east-1`, so the Hub
  reported a **1-agent fleet under a Live badge** — and every CloudWatch health metric was read from a region with
  no datapoints and scored as healthy silence. The fleet clients and the fleet cache keys are now on
  `govern_region`.
- **Compliance auto-detection.** `GovernComplianceService` pointed all nine auto-detect scanners at the
  attestation table's region, where the governed fleet does not exist. Detections dropped from 25 to 11 and
  surfaced as a false "no evidence found" rather than an error.
- **Agent cost and forecast.** The `AWS/Bedrock*` and Service Quotas reads in `GovernCostService` inherited the
  Cost Explorer pin, which is correct only while `GOVERN_AWS_REGION` happens to equal `us-east-1`.

Rule: a boto3 client's region comes from the tier of the thing it reads, never from a neighbouring field that
happens to hold a region string.

> **Worked example — the region-split bug.** **Note added 2026-12-08: the `AWS_REGION=us-east-2` below is the
> HISTORICAL control-plane configuration that PRODUCED this bug, not a statement about the current deployment.**
> The deployed control plane now reads `AWS_REGION=us-east-1` — task definition `ava-cp-dev-110193-task:28`,
> measured 2026-12-07, second-hand and **not independently re-verified here** — and us-east-2 is the
> local-compose region, pinned in `docker-compose.override.yaml`. The swapped pair is kept verbatim because the
> swap is what makes the failure visible, and it is still reachable: a developer on local compose has control in
> us-east-2 and the governed fleet in us-east-1 today. With `AWS_REGION=us-east-2` (control) and
> `GOVERN_AWS_REGION=us-east-1` (governed), `GET /api/v1/guardrails` returned `200 []` while 11 real templates sat
> in `fsi-control-plane-guardrails`: the table was provisioned in `us-east-1`, the client was built in
> `us-east-2`, and the service swallowed the `ResourceNotFoundException` into an empty list. Fixed by
> `GUARDRAILS_TABLE_REGION=us-east-1` **plus** an honest failure path — `GuardrailService.store_status()`
> (`GET /api/v1/guardrails/store-status`) returns `{table_name, control_region, governed_region, reachable, note}`,
> and a miss names both the table **and** the region searched and tells the operator which env var to set.
> A miss must never be an empty list. The data-source probe for this row resolves through the same
> `table_region()` call (`ProbeSpec("ava-guardrails", …, table_key="GUARDRAILS")`), so the panel and the API can
> never disagree about where the table lives.

**Tier 3 has two sub-cases and they are not interchangeable.** Verified against botocore, not assumed:
- **botocore auto-pins**, so the region you pass is ignored — `ce` → `ce.us-east-1.amazonaws.com`,
  `budgets` → `budgets.amazonaws.com`, `organizations` → `organizations.us-east-1.amazonaws.com`,
  `iam` → `iam.amazonaws.com`. Passing a governed region is harmless but *misleading*: it implies a per-region
  call that cannot happen.
- **botocore does NOT auto-pin**, and the wrong region is a real failure — `health` in `us-east-2` resolves to
  `health.us-east-2.amazonaws.com` and `support` to `support.us-east-2.amazonaws.com`, neither of which serves
  the API. These need an explicit pin, which is why `govern_health_service` and `govern_trusted_advisor_service`
  overwrite any region handed to them.

Cost Explorer is tier 3: **per-region cost comes from CE's `REGION` dimension, never from a client fan-out.**

### Declared scope per surface

`core/region_scope.py` is a registry each route module populates at import time, next to the code it describes:

```python
REGION_SCOPE = region_scope.declare("govern_macie", region_scope.SINGLE_REGION, prefix="/govern/macie")
```

Import-time rather than call-time on purpose: every route module is imported when the app builds its router, so
the registry is complete before the first request. A lazily populated version would report "no single-region
surfaces" until someone happened to load the page that proves otherwise. The key is the route **module** name,
not the router prefix, because prefixes are **not unique** — `govern_models` / `govern_invocations` both mount
under `/govern/models`, `govern_cost` / `govern_cost_resource` under `/govern/cost`, and `govern_governance` /
`govern_resource_tags` under `/govern/governance`. Two modules sharing a prefix can have different scopes, and
collapsing them onto one key would let the wider claim silently overwrite the narrower one. An undeclared
surface defaults to `SINGLE_REGION` — the narrowest claim, because a surface that forgot to declare has almost
certainly not been fanned out.

`GET /api/v1/govern/regions/scope` serves the registry so the UI can label a panel with the reach its data
actually has. **Re-measured 2026-10-26** by parsing every non-comment `region_scope.declare(` call under
`backend/src/api/routes/`: **65 declarations across 62 route modules**, and **all 62 modules whose filename
starts with `govern` declare a scope** (zero omissions). No non-`govern*` route module declares one.

| Scope | Count | Meaning for a number on screen |
|---|---|---|
| `multi-region` | 10 | Aggregated across the governed regions; the response names the regions it reached and any it could not. |
| `single-region` | 39 | Reads `GOVERN_AWS_REGION` only. Matching resources in other governed regions are **not** in these counts. |
| `account-pinned` | 3 | One account-wide endpoint (Cost Explorer, Budgets, Organizations, IAM). Already covers every region; fanning out would re-ask the same endpoint and double-count. |
| `control-plane` | 13 | AVA's own state. Where that state is a DynamoDB table it has one home region; where it is in-process (`govern_path_jail`, `govern_harness_policy`), region has no meaning at all. |

**65 declarations over 62 modules is not an arithmetic slip** — three modules declare more than one surface, and
flattening the two counts is how an earlier revision of this table reported one figure (55) for both. The
multi-declarers are `govern_controls.py` (`govern_controls` at `:23` plus `govern_guardrail_efficacy` at `:41`)
and `govern_guardrails.py` (`govern_guardrails` at `:26`, `govern_guardrails_automated_reasoning` at `:36`,
`govern_guardrails_rai_posture` at `:58`). A raw `grep -c` returns 66 rather than 65 because one match is a
comment (`govern_controls.py:48`) — count declarations, not grep hits. The previous figures (55 modules /
10 / 31 / 3 / 11) were measured 2026-09-04; `multi-region` and `account-pinned` have not moved since.

The ten `multi-region` surfaces, re-verified id-for-id 2026-10-26: `govern_agentcore`
(`govern_agentcore.py:38`), `govern_evals` (`:24`), `govern_fleet` (`:27`), `govern_guardrails` (`:26`),
`govern_invocation_safety` (`:28`), `govern_knowledge_bases` (`:18`), `govern_models` (`:57`), `govern_regions`
(`:31`), `govern_risk_posture` (`:29`), `govern_security` (`:24`). No additions, no removals since 2026-09-04.
(`govern_regions` probes every *enabled* region, which is wider than the governed set.)

**Nothing in the registry changes behavior.** It is a description, and its only job is to be true.

#### `account-pinned` has the opposite coverage problem, and it is the one that costs money

The three `account-pinned` surfaces are usually treated as the boring case — one endpoint, no fan-out, no
provenance block to attach. But "already covers every region" cuts both ways: Cost Explorer sees spend in regions
the governed set does **not** include, and every other Govern dashboard aggregates over the governed set. So CE is
the one surface positioned to notice AI spend that nothing else in the module is watching.

`CostRegionBreakdown` therefore splits its own total rather than reporting one number:

| Field | Meaning |
|---|---|
| `total` | All AI spend CE reports, every region, governed or not |
| `governed_total` | The portion inside the governed set — the part the rest of Govern can see |
| `ungoverned_total` | The portion outside it. **Non-zero means Govern is not seeing all AI spend.** |
| `governed_regions` | The set the split was computed against, so the claim is auditable |
| `by_region[].governed` | Per-row membership, so an unwatched region can be marked where it appears |

Measured 2026-09-08 with the governed set at `["us-east-1"]`: **$3,443 of $57,685 (6%) was ungoverned** —
`us-east-2`, `us-west-2`, `global`, `sa-east-1`, `ap-south-1`, `ap-northeast-3`. That is not rounding error, and
before this split the Cost by Region panel drew those bars with nothing to distinguish them from watched spend.

Do **not** reach for `RegionCoverageBadge` here. That badge answers "did the fan-out reach everywhere it claimed?"
and is meaningless for a surface that never fanned out. This is the inverse failure: not too little coverage, but
more coverage than the dashboards have, with the surplus being the finding. A pinned surface carrying a
`RegionProvenance` block would be the actual bug.

### Per-region provenance

Any route that fans out attaches a `RegionProvenance` block (`models/govern_region_provenance.py`, built by
`core.multiregion.provenance()`): `queried`, `reachable`, `unreachable`, `degraded`. This is the data-source
probe contract one level up — a fleet count of 38 aggregated from one reachable region out of three reads
exactly like a complete fleet of 38.

- **`reachable` is not `live`.** `degraded` is a **subset of `reachable`**: the region answered, so it is not
  unreachable, but it returned a well-formed `live=False` fallback (service not enabled there, or the role lacks
  the read) and contributed no measured data. Without this distinction, an aggregate over three regions where
  two are dark reads as complete. `complete` therefore requires `not unreachable and not degraded` **and a
  non-empty `queried`** — `govern_region_provenance.py:58` is
  `bool(self.queried) and not self.unreachable and not self.degraded`. The third conjunct is the one that stops
  "nothing was asked" from certifying as "everything succeeded", which is the same absence-is-not-evidence
  failure as a defaulted zero.
- **`unreachable` makes a total a floor, not a count.** UIs rendering a fanned-out number must say so when it is
  non-empty.
- **Absence of the block means single-region by construction.** It does **not** mean "all regions succeeded".
- `summary()` returns `None` for the ordinary all-live single-region case, so responses are not decorated with
  "1 of 1 regions".
- `run_over_regions` degrades a failed region to `None` rather than raising, so one unreachable region cannot
  blank the whole response; with a single governed region it is a pass-through and behavior is byte-identical to
  the pre-fan-out code.
- **Liveness is read through an injectable `live_of`.** `provenance()` / `live_region_count()` default to reading
  a `live` field off the per-region result, which is right for every fan-out returning a response model. A
  fan-out returning something else **must** pass `live_of`. `GovernFleetService._fetch_region_agents` returns a
  tuple `(agents, live, sources)`; without `live_of` the default read found no `live` field, classified *every*
  region as `degraded`, and `/govern/fleet/summary` returned `live=True` with 36 real agents alongside
  `note: "no live data from us-east-1"` — the exact inversion of what the block exists to convey. `as_dict()`
  now logs a warning naming the offending type rather than absorbing it into `{}`.

**The fan-out is wall-clock bounded (`_FANOUT_TIMEOUT_S = 25.0` seconds, `core/multiregion.py:39`).** A region that has not answered inside the
budget is reported `unreachable`. This is not a theoretical guard: governing an opt-in region that is **not
enabled on the account** (`me-south-1`) does not fail fast — botocore cannot resolve a usable endpoint and works
through its full retry budget. Every Govern endpoint fanned out to it, the event-loop thread pool was exhausted,
and **the whole backend stopped answering**; recovery required rewriting the region config file inside the
container and restarting it. Two deliberate limits on the fix:

- The timeout applies **only when there is more than one region**, so it cannot change the timing of the ordinary
  single-region request.
- A timed-out worker is **abandoned, not killed** — Python cannot cancel a thread blocked in a socket call, and
  the executor is therefore *not* used as a context manager (`__exit__` joins every worker, re-introducing the
  hang). This bounds the request; thread growth is bounded only because callers are TTL-cached. The complete fix
  is a botocore connect/read timeout on the clients themselves.

**Merge rules that are not sums.** Counts add; these do not:
- **Latency cannot be summed or naively averaged.** Merge with invocation weighting, and only over regions that
  recorded *both* traffic and a latency — a region with zero traffic contributes no latency observation, and
  including its `null` or `0` drags the fleet figure toward zero.
- **Security Hub must not be fanned out when cross-region aggregation is on.** `GetFindings` in the aggregation
  region already includes every linked region, so a client-side fan-out double-counts findings.

### Region discovery and the governed set

The governed set is persisted to `GOVERN_REGIONS_CONFIG_PATH` (atomic temp-file + rename, mtime-cached) so
runtime "pull a region into governance" actions survive restarts; when the file is absent, empty, or unreadable
it falls back to `[GOVERN_AWS_REGION]`, preserving single-region behavior with zero configuration.
`RegionDiscoveryPrompt.tsx` scans enabled regions for governed-AI signals and offers a one-click pull-in.

One gap worth knowing: discovery scans *enabled* regions, but nothing stops `POST /govern/regions/govern` from
being handed a disabled one, which is how the hang above was produced. The 25s fan-out cap makes that survivable
rather than fatal; validating the incoming set against enabled regions would make it impossible.

**Its confirmation message is generated from `/govern/regions/scope`, not written by hand.** It previously read
"aggregates across all governed regions", which was false for 45 of the 55 surfaces declared at the time — and
is now false for **55 of 65**, which is the point: a hand-written claim here rots in the wrong direction every
time a single-region surface is added. It now states how many surfaces actually fan out and names them from the
endpoint. A hard-coded list here is exactly the drift the registry exists to prevent.

## Govern Core: See It, Govern It, Show It

Nine foundational modules organized into three pillars. They are the evidence surfaces behind the Compliance
Center's **15 frameworks / 826 controls** (measured 2026-10-22; see
[Compliance Framework Coverage](#compliance-framework-coverage)). The "~80% coverage across 8 major frameworks"
claim this line used to carry is not restated: neither number matched the inventory, and nothing in the platform
computes framework coverage as a percentage.

> **"Nine" is now stale by one, and the registry is the place to count. Read 2026-11-25** from
> `frontend/src/components/govern/CoreBadge.tsx`: `CORE_MODULES` holds **ten** entries, the tenth being
> `'use-case-portfolio': { isCore: true, pillar: 'govern' }` (`:143`), with its own comment stating why the
> pillar is Govern It rather than See It — "a See It surface reports what the estate IS; the portfolio decides
> what may advance". The registry is the single source (`GovernLanding.GOV_ITEMS` derives `isCore` and `pillar`
> from it, and `CoreBadge` takes a `CoreModuleId` so a non-core id does not compile), so **count it there rather
> than from this sentence.** The three pillar tables below are left at the nine they were written for and have
> not been re-cut; the Use Case Portfolio's own documentation is in
> `frontend/src/components/govern/README.md`, with its two unsurfaced engines at
> [Use Case Risk Tiering & Evidence Collection](#use-case-risk-tiering--evidence-collection). One stale internal
> copy of the old figure is recorded here rather than fixed from this document: `CoreBadge.tsx:120` still says
> keeping the literal keys "is what gives `CoreModuleId` its nine members", while the type alias at `:149`
> correctly says ten. `Documentation.tsx` was checked on 2026-11-25 and is **not** stale on this point — its
> Govern It pillar row already lists Use Case Portfolio (`:1303`) and it carries no module count to go stale.

### See It
*What AI do we have? What's it doing? What's it costing?*

| Module | Purpose | Live Data Sources |
|--------|---------|-------------------|
| **Command Center** | Aggregated governance view with trust scores, compliance posture, risk exposure, and real-time alerts | `useLiveKPIs` + `useGovernanceAggregator` baseline (`governCostApi.budgets()` for live budget-vs-actual, `governCommandCenterApi.getData()`, `complianceApi.getPosture()`, `governModelsApi.catalog()`, `maturityApi`), per-payload live-gated |
| **Agent Registry** | Centralized inventory of all AI agents, tools, MCP servers, capabilities, and permissions | `governAgentCoreApi.agents()`, `deploymentsApi`, `frontierAgentsApi` |
| **Agentic Fleet** | Fleet-wide governance KPIs, health monitoring, risk heatmap, emergency controls | `governAgentCoreApi.agents()`, computed risk scores |
| **Model Management** | Model registry, lifecycle management, evaluations, monitoring, risk tiers, lineage, availability & routing | `governModelsApi.catalog()`, `governModelsApi.runtimeMetrics()`, `governModelsApi.inferenceProfiles()`, `governModelsApi.promptRouters()`, `governCostApi.byModel()`, `governEvalsApi.jobs()` / `scores()`, `useModelLineage` (SageMaker ML Lineage), `governSageMakerApi.modelMonitor()` (Model Monitor data-quality drift) |
| **Cost & FinOps** | Budget tracking, spend velocity, cost by model/BU, anomaly detection, chargeback | `governCostApi.summary()`, `trend()`, `forecast()`, `byModel()`, `byTag()`, `anomalies()`, `budgets()` (live AWS Budgets) |

### Govern It
*Who can do what? What rules are enforced?*

| Module | Purpose | Live Data Sources |
|--------|---------|-------------------|
| **Compliance Center** | Interactive framework checklists, attestation management, policy observability, conformance tracking | `governPostureApi`, `governConformanceApi`, `complianceApi`, `policiesApi`, `governControlsApi.evaluate()` (framework deep-dives), `governControlsApi.configRules()` (AWS Config rules) |
| **Prompt Governance** | Bedrock guardrails, PII detection, content filtering, grounding verification, invocation safety | `guardrailsApi`, `governGuardrailsApi.telemetry()`, `governInvocationSafetyApi` |

### Show It
*What happened? Can we demonstrate compliance?*

| Module | Purpose | Live Data Sources |
|--------|---------|-------------------|
| **Audit & Incidents** | Guardrail activity feed, incident management, audit logs, compliance evidence | `governAuditApi.list()`, `governTrailApi.aiActivity()` |
| **Data Governance** | Data quality, lineage, provenance, domains, access control, knowledge source registry, Bedrock KB inventory, AI estate inventory | `governDataCatalogApi`, `governDataSourcesApi`, `knowledgeApi`, `governKnowledgeBasesApi.list()`, `governInventoryApi.resources()` |

---

## All Modules

### Command Center
**Route:** `/govern/command-center`

Single pane of glass for executives showing trust scores, compliance posture, risk exposure, and real-time alerts across the entire AI fleet.

**Features:**
- Aggregated KPIs from all Govern modules
- Trust score computation
- Compliance posture strip
- Risk exposure alerts
- Real-time data refresh (60s polling)

**Live Data:** Aggregates from `governAgentCoreApi`, `governGuardrailsApi`, `governSecurityApi`, `governCostApi`, `guardrailsApi`, `policiesApi`, `maturityApi`, `deploymentsApi`, `governAuditApi`

The budget card and the `useGovernanceAggregator` baseline now source monthly spend and budget-vs-actual from live AWS Budgets (`governCostApi.budgets()`, `DescribeBudgets`), replacing the hardcoded `BU_BUDGETS` mock (fallback: Budgets → `governCommandCenterApi.getData()` budgets → Cost Explorer spend → 0).

---

### Agent Registry
**Route:** `/govern/agents`

Centralized registry of all AI agents, tools, MCP servers, capabilities, and permissions across AWS, Azure, GCP, and SaaS platforms.

**Tabs:**
- Agents - Registry with capabilities, scope, owner, rate limits
- Fleet Scale - Registry at scale (10k+ agents)
- Attack Surface - Threat modeling view
- Tools - Tool inventory with risk levels
- MCP Servers - Server inventory with health status
- Permissions - Agent-to-tool authorization matrix
- Human Oversight - HITL gate configuration
- A2A Governance - Agent-to-agent trust policies
- Evaluations - AgentCore evaluation results
- Providers - Multi-cloud provider connectivity

**Live Data:** `governAgentCoreApi.agents()`, `deploymentsApi.list()`, `frontierAgentsApi.list()`

---

### Agentic Fleet
**Route:** `/govern/fleet`

Fleet-wide governance dashboard with KPIs, risk heatmap, emergency controls, and guardrail observability.

**Features:**
- 5-Pillar Control Plane posture (Registry, Access, Visualization, Interop, Security)
- Fleet Risk Posture aligned to AWS Scoping Matrix & OWASP Agentic AI Threats
- Emergency Controls (Kill, Throttle, LOG_ONLY, Restart)
- Guardrail observability with real-time metrics
- Use case risk heatmap

**Live Data:** `governAgentCoreApi.agents()`, computed risk heatmap from agent status/platform type

---

### Model Management
**Route:** `/govern/models`

Comprehensive model governance hub with registry, evaluations, explainability, compliance, and operations.

**Tabs:**
- Dashboard - Live data, KPIs, alerts
- Registry - Model inventory, risk dashboard
- Evaluations - Model evals, RAG evals, deployment gate
- Explainability - Attribution, bias & fairness
- Compliance - Governance, lifecycle, attestations
- Availability & Routing - Foundation-model availability, cross-region inference profiles, prompt routers
- Operations - Monitoring, ops, analysis tools

**Sub-features:** Hallucination detection, MRM Framework Explorer, Model Comparison, Risk Scoring Calculator, Dependency Graph, Model Lineage

**Model Lineage & Provenance:** The Model Lineage viewer (`ModelLineageViewer.tsx` via the `useModelLineage` hook) renders the live SageMaker ML Lineage graph — artifacts, contexts, and associations — from `GET /govern/sagemaker/lineage` (`ListArtifacts` / `ListContexts` / `ListAssociations`, live source `sagemaker-lineage`). A demo SageMaker estate is seeded in the account, so the graph shows ~31 real entities from a seeded training->model->endpoint pipeline (account IDs masked server-side). Accounts with no lineage entities show an honest empty state (still `live: true`). The previously fabricated ML-SBOM differential-privacy block (DP-SGD / PATE / epsilon-delta) has been removed; the ML-SBOM export no longer emits synthetic privacy data.

**Data Quality Drift (now live, on-demand analyzer):** The Data Quality Drift panel (`ModelMonitoring.tsx`) reads a real SageMaker Model Monitor **DATA_QUALITY** analysis from S3 via `governSageMakerApi.modelMonitor()` (`GET /govern/sagemaker/model-monitor`) — baseline constraints / statistics compared against the monitor-results `constraint_violations.json`, surfacing baseline feature count, drift-violation count, analyzer run status, and per-feature baseline-vs-current statistics with a `LiveDataBadge` gated on the payload `live` flag (honest pending / unreachable note otherwise). SageMaker Model Monitor *scheduling* is in AWS maintenance mode (unavailable to new customers), so drift is produced by an **on-demand analyzer processing job** and read from S3, not by a live schedule.

**Still illustrative (Mock):** The other model KPIs — safety and hallucination drift indicators — remain Mock (no live feed). Clarify SHAP / LIME / Anchor feature attributions stay Mock **because SageMaker Clarify processing is in AWS maintenance mode** (unavailable to new customers), so real SHAP cannot be produced in this account — a platform block, not a wiring gap; `ModelExplainability` keeps illustrative SHAP with an honest note, and the Clarify job-list read (`ListProcessingJobs`) remains wired.

**LLM Output Quality (now live, derived proxy):** The `AVA/LLMQuality` custom-metrics namespace is now populated by a backend background producer (`core/llm_quality_producer.py`, started at app startup, interval `GOVERN_LLM_QUALITY_INTERVAL`, default 300s), so the AI Quality dashboard (`AIQualityMonitor`) flips from Mock to Live with no read-path change. The metrics are a governance-grade proxy DERIVED from existing telemetry — not a direct per-response measurement: harmful_rate <- guardrail `ContentPolicy`; groundedness <- Bedrock eval scores when present, else guardrail `ContextualGrounding` (proxy); relevance / coherence / citation_accuracy <- Bedrock evaluation-job per-metric means (completed jobs only); refusal_rate + tokens_per_response <- invocation-safety; latency is sourced by the read path directly from `AWS/Bedrock`. A dimension is published only when its underlying signal is genuinely live that cycle, and eval-quality dims are skipped when completed jobs carry no such metrics. Publish plumbing (`POST /govern/llm-quality/metrics`) is unchanged.

**Availability & Routing (live):** The **Availability & Routing** tab has three live panels: **Foundation Model Availability** (reuses the Bedrock catalog, `ListFoundationModels`, ~121 FMs, by provider / modality / lifecycle), **Inference Profiles** (`governModelsApi.inferenceProfiles()`, `GET /govern/models/inference-profiles`, ~71 cross-region profiles with system/application split, source `bedrock-list-inference-profiles`), and **Prompt Routers** (`governModelsApi.promptRouters()`, `GET /govern/models/prompt-routers`, 3 routers with fallback model, source `bedrock-list-prompt-routers`).

**RAG Evaluations (live):** The Evaluations → RAG sub-tab (`RagEvaluations.tsx`) leads with a live panel over `governEvalsApi.jobs()` filtered to `application_type === "RagEvaluation"` (real `bedrock:ListEvaluationJobs`, source `ListEvaluationJobs`); clicking a completed job loads S3-parsed per-metric mean-score bars via `governEvalsApi.scores(jobName)` (source `S3 eval results`). The per-query RAG "studio" drill-down stays illustrative (Mock) because `scores()` returns aggregated means only; the `ModelEvaluations` embed is unchanged with its sample jobs relabeled illustrative.

**Live Data:** `governModelsApi.catalog()`, `governModelsApi.runtimeMetrics()`, `governModelsApi.inferenceProfiles()`, `governModelsApi.promptRouters()`, `governCostApi.byModel()`, `governEvalsApi.jobs()` / `governEvalsApi.scores()`, `useModelLineage` (`GET /govern/sagemaker/lineage`), `governSageMakerApi.modelMonitor()` (`GET /govern/sagemaker/model-monitor`)

---

### Cost & FinOps
**Route:** `/govern/finops`

AI cost management with budget tracking, spend velocity, anomaly detection, and optimization recommendations.

**Tabs:**
- Dashboard - Real-time spend, KPIs, trend charts
- Planning - Use case cost editor
- ROI - Agent ROI calculator
- Task Fit - Task assessment for AI suitability
- Business Metrics - Business value tracking
- Unit Economics - Per-invocation cost analysis
- Token Economics - Token usage patterns
- Chargeback - Cost allocation by tag/business unit
- Optimization - Savings recommendations

Budget-vs-actual is now sourced live from `governCostApi.budgets()` (`DescribeBudgets`, 1 real budget), replacing the hardcoded `BU_BUDGETS` mock; the same source feeds the Command Center budget card and `useGovernanceAggregator`.

**Live Data:** `governCostApi.summary()`, `trend()`, `forecast()`, `byModel()`, `byUseCase()`, `byTag()`, `tagKeys()`, `anomalies()`, `budgets()`

---

### Compliance Center
**Route:** `/govern/compliance`

Interactive compliance framework management with checklists, attestations, and policy observability.

**Features:**
- Compliance Posture Strip with live metrics
- Governance Program Builder (6-phase wizard)
- Interactive framework checklists
- Evidence attachment and links
- Attestation management
- Config Rules and Guardrails side-by-side view
- Policy Observability (Cedar ALLOW/DENY decisions)
- ISO 42001 Certification Tracker (7-phase certification journey with readiness tracking)
- Conformity Assessment Workflow (EU AI Act Article 43)
- FRIA Wizard (EU AI Act Article 27)

**ISO 42001 Certification Tracker:**
- 7 certification phases: Gap Analysis, Scope Definition, Risk Assessment, Policy Development, Implementation, Internal Audit, Certification Decision
- Collapsible card with circular progress gauge
- Per-phase tracking: status, dates, evidence links, notes
- Links to relevant Govern modules for each phase

**Conformity Assessment Workflow (EU AI Act Article 43):**
Located in the **Conformity** tab. A 6-step workflow for high-risk AI system conformity assessment:
- 6 steps: Risk Classification, Technical Documentation, QMS Verification, Post-Market Monitoring, Declaration of Conformity, CE Marking Readiness
- Per-step tracking: status, evidence checklist, responsible party, target dates, notes
- Visual workflow diagram with clickable nodes
- Progress tracker with overall completion percentage

**FRIA Wizard (EU AI Act Article 27):**
Located in the **FRIA** tab. Fundamental Rights Impact Assessment for high-risk AI systems:
- 8 fundamental rights areas: dignity, privacy, non-discrimination, equality, remedy, expression, administration, workers' rights
- Per-right assessment: impact level, mitigation measures, residual risk rating, evidence links
- Overall FRIA score calculation (0-100)
- High-risk AI systems view (Annex III categories)
- Export report capability, auto-save drafts

**GPAI Model Cards (EU AI Act Article 53):**
Located in the EU AI Act framework view. Transparency documentation for General-Purpose AI models:
- 8 documentation sections: Identity, Intended Use, Training Data, Capabilities, Evaluations, Compute, Mitigations, Known Issues
- Systemic Risk Assessment (Art. 51/55) for high-capability models
- Export capability for compliance-ready GPAI model card documents

**Compliance Gap Guidance:**
Located in the **Gap Guidance** tab. "Beyond the Platform" guidance for non-technical compliance gaps:
- Platform vs Organization split showing what the platform provides vs what the organization must do
- Interactive checklist with progress tracking for organizational gaps
- Framework-specific guidance for EU AI Act, ISO 42001, NAIC AI, and other frameworks
- Also integrated into framework-specific views (EU AI Act, ISO 42001, NAIC AI)

**NAIC AI: Unfair Discrimination Testing:**
Located in the NAIC AI framework view. Addresses NAIC Model Bulletin unfair discrimination requirements:
- 6 protected class tests with Disparate Impact Ratio (4/5ths rule)
- Proxy variable correlation analysis
- Use case selector (Underwriting, Claims, Pricing, Marketing)
- Pass/fail status with remediation guidance per protected class

**Governance Posture: Preventive Controls (SCPs) & KMS Encryption Evidence:**
Two new live posture surfaces. The `PreventiveControlsCard` in `ComplianceCenter.tsx` lists real AWS Organizations Service Control Policies via `governScpApi.policies()` (`GET /govern/governance/scp`, source `organizations:...`) — org-level guardrails that cap account permissions regardless of IAM; it shows an honest note when the account lacks org management / delegated-admin access or when the only policy is the AWS-managed `FullAWSAccess` default. The AI Security Controls panel (`compliance/AISecurityControlsPanel.tsx`) adds a live KMS key inventory via `governKmsApi.inventory()` (`GET /govern/governance/kms`, source `kms:...`): ~20 keys (10 customer-managed with automatic-rotation status, 10 AWS-managed) plus total aliases, complementing the Security-Hub-inferred encryption control (ai-sec-004) with direct `kms:ListKeys` evidence.

**AWS Config Rules (live):**
The Security Hub tab's `AwsConfigRulesCard` (in `ComplianceCenter.tsx`) renders live per-rule AWS Config compliance from `governControlsApi.configRules()` (`GET /govern/controls/config-rules`, source `aws-config`) — ~710 real Config rules bucketed into compliant / non-compliant / not-applicable / insufficient-data with summary tiles. All counts come straight from the live response; the card shows an honest note (and a `MockDataBadge`) when Config is not enabled, `config:Describe*` is not granted, or no rules exist. This complements the framework deep-dive control evaluation and the existing Config-vs-Guardrails side-by-side view.

**AWS Config conformance packs (live, backend reader — added 2026-11-30):**
`GET /govern/posture/config-conformance-packs` (`ConformancePacksResponse`, source
`aws-config`). Four paginated calls: `DescribeConformancePacks` (the pack population, and
the **only** call that sets `live`), `DescribeConformancePackStatus` (the CloudFormation
deployment state — a pack can be present while its stack is `CREATE_FAILED`),
`GetConformancePackComplianceSummary` (AWS's own per-pack roll-up, **chunked at 5 names**,
which is that operation's own service-model maximum and not the 25 `DescribeConformancePacks`
allows), and `DescribeConformancePackCompliance` per pack (rule-level verdicts).
This is **AWS Config** conformance, not the ISO/IEC 42001 AIMS conformance records at
`/govern/conformance` — same word, unrelated artifact.
- **Read `measured_zero`, not `total == 0`.** A successful read of an account with no packs
  is `live=true, total=0, measured_zero=true`; a refused read is `live=false, total=0,
  measured_zero=false`. `total` alone cannot tell them apart. Zero packs is **not** a
  compliance verdict — it is zero pack-based assurance.
- `pct_packs_compliant` is published only when **every** pack has a verdict
  (`packs_insufficient_data == 0`), with `total` as the denominator — a bare
  `compliant + non_compliant` zero-guard is not enough, because one COMPLIANT pack beside
  nine INSUFFICIENT_DATA ones gives a non-empty denominator and a confident 100%.
  `rules_insufficient_data` is its own bucket and is never folded into either verdict.
- `measured_zero` carries COMPLETENESS, not just success: a walk that ends with zero items
  and `timed_out` True is `live=true, total=0, measured_zero=false`. Found by a mutation
  survivor, not by inspection.
- No pack ARN, pack id or stack ARN is published (all three carry the account id, and
  `mask_arn` would reduce a pack ARN to a meaningless tail). The pack **name** is the only
  identifier.
- There is **no pack-level last-evaluation time** in any conformance-pack API on botocore
  1.43.118. The timestamps published are deployment times and are named as such;
  `last_evaluated_available` states the absence rather than leaving it to inference.
- **Measured on the demo account 2026-11-30 (us-east-1, read-only): 0 conformance packs**,
  from a successful read against a recorder that *is* recording, with 160 Config rules (147
  AWS-owned + 13 `CUSTOM_LAMBDA`). Data-source tile: `config-conformance-packs`.

**Security Hub CSPM standards + control posture (live, backend reader — added 2026-11-30):**
`GET /govern/posture/cspm-standards` (`CspmStandardsResponse`, source
`aws-securityhub-cspm`). `GetEnabledStandards` (the population, and the only call that sets
`live`), `DescribeStandards` (catalog, for names and the available-standards denominator),
`DescribeStandardsControls` per standard (the control population + each control's
ENABLED/DISABLED state), and `GetFindings` narrowed by `ComplianceAssociatedStandardsId`.
- **The API limit, published as `control_status_is_enablement_not_verdict`: no Security Hub
  CSPM API returns a control's pass/fail verdict.** `StandardsControl.ControlStatus`,
  `SecurityControl.SecurityControlStatus` and
  `StandardsControlAssociationSummary.AssociationStatus` are all `ENABLED | DISABLED`. The
  verdict lives only on `AwsSecurityFinding.Compliance.Status`. That is why enablement and
  verdict carry separate `*_measured` flags, and why `ListStandardsControlAssociations` /
  `BatchGetSecurityControls` were not used for the population — both take the control id as
  *input*, which is the thing being looked up.
- **Accounting identity:** `controls_passed + controls_failed + controls_unknown ==
  controls_enabled`. Every enabled control starts UNKNOWN and is moved only by evidence, so
  a findings read that returns nothing leaves every control unknown rather than passing.
  WARNING and NOT_AVAILABLE are UNKNOWN, never a pass; an unrecognised future status is
  UNKNOWN too.
- `pct_controls_passing` is published **only when every enabled control has a verdict**
  (`controls_unknown == 0`), the read completed, and the walk did not truncate. Its
  denominator is `controls_enabled`, not `passed + failed`. **A zero-guard alone is not
  enough and that was proven by driving this reader live**: the first version divided by
  `passed + failed` and guarded only the `== 0` case, and CRI Profile v2.2.0 came back with
  399 enabled controls, 1 PASSED, 0 FAILED, 398 UNKNOWN — and published **100.0**. The
  denominator was 1, not 0, so the guard never fired. `controls_evaluated` is published
  beside the split so any partial ratio has to be composed from a numerator and a
  denominator a reader can see. **Render `controls_unknown`.** The same rule was applied to
  `pct_packs_compliant` in the conformance-pack reader, which had the identical shape.
- Suppressed findings are excluded (`WorkflowStatus NOT_EQUALS SUPPRESSED`), matching
  Security Hub's own roll-up — counting a triaged suppression as a failure would turn an
  operator decision into a regression.
- Single account, single region. Nothing is claimed about organization-level configuration
  policies: a member account reading an org API gets a refusal indistinguishable from the
  IAM gap it is not.
- **Measured on the demo account 2026-11-30 (us-east-1, read-only) — and it moved three
  times inside one hour, so quote the reading WITH its clock time or not at all.** The
  account was actively subscribing standards while this was built. Readings, in order:
  **0 enabled standards** (the figure the briefing for this work carried, and it was
  already stale by the time the work started) → **1** (AWS Foundational Security Best
  Practices v1.0.0, `PENDING`, 366 controls all ENABLED, 85 with a verdict / 39 FAILED / 46
  PASSED, so 281 UNKNOWN) → **4** (`total_enabled: 4` of **15** in the catalog;
  `controls_enabled_total` 932 as a per-standard **sum**, which double-counts shared
  controls by design; `controls_failed_total` 81; `controls_unknown_total` **798**). Config
  rules moved 107 → 160 in the same window, because enabling a standard deploys Config
  rules. Re-derive before citing; do not restate any of these.
- Data-source tile: `securityhub-standards`, deliberately separate from the `securityhub`
  (`GetFindings`) tile because findings answer even when zero standards are enabled.

**Refusal classification (both readers):** `core.aws_errors.classify_refusal` sets
`refusal_kind` (`iam` / `service` / `unknown`) and `remediation` (`grant-iam` /
`enable-service` / `none`) from the message *shape*, because an `AccessDeniedException` does
not imply an IAM gap — an IAM denial names the principal and the action, a service refusal
talks about "your account". The measured precedent is `securitylake:ListDataLakes`, where an
`AdministratorAccess` principal received the identical denial. The function's docstring also
records a measured **false positive** (`securityhub:GetFindingStatisticsV2`, IAM-shaped and
denied to an Admin principal), so `iam` is the shape and not a proof of a missing grant.

**IAM:** declared in `infrastructure/iam/ava-govern-role.yaml` —
`config:DescribeConformancePacks` / `DescribeConformancePackStatus` /
`GetConformancePackComplianceSummary` / `DescribeConformancePackCompliance` and
`securityhub:GetEnabledStandards` / `DescribeStandards` / `DescribeStandardsControls`, both
in `SecurityServicesPolicy` (a managed policy, because the inline aggregate had no headroom
left). **Declared is not granted**: that template provisions `AVAGovernRole`, which does not
exist in the account, while the app runs as the Terraform-managed ECS task role.

**A conformance pack's NAME is not evidence about the instrument it names (measured
2026-11-30T14:31:34Z, us-east-1, read-only).** This is the single most important thing to know
before joining any pack result to a framework, and it was measured because the obvious join
looked available:

- The pack named `EU-AI-ACT` and the pack named `NIST-AI-RMF` resolve to **the same 258 base
  Config rules** — intersection 258 of 258, zero rules unique to either.
- **Zero** of those rules cites an EU AI Act article or annex. **Zero** cites a NIST AI RMF
  function (GOVERN / MAP / MEASURE / MANAGE). They are generic AWS infrastructure checks:
  `vpc-flow-logs-enabled`, `iam-root-access-key-check`,
  `ebs-snapshot-public-restorable-check`, `kms-cmk-not-scheduled-for-deletion`.
- So the pack name is a label an operator typed. Two packs carrying two instrument names and
  one identical rule set cannot both be a conformance measurement, and neither is. Joining
  `EU-AI-ACT` pack results to the catalog's `eu-ai-act` controls would publish an
  infrastructure-hygiene percentage as a regulatory conformance figure — measured-looking,
  server-authoritative, and false.
- The pack that **is** what its name says is `ava-agentic-ai-governance-baseline`: 5 rules,
  all AVA-authored and AgentCore-specific. A pack whose rules name their subject can be
  joined to the thing they name.
- The account churns. At 14:27:06Z and 14:30:26Z the packs were `EU-AI-ACT`, `NIST-AI-RMF`,
  `ava-agentic-ai-governance-baseline` — while `CRI-PROFILE-V2`, `ISO-42001-2023` and
  `NIST-SP-800-53-R5` had been present in a reading earlier the same hour and were gone.
  Security Hub at the same clock: FSBP `READY`; `ai-security-best-practices`,
  `aws-resource-tagging-standard` and `cri-profile/v/2.2.0` all **`INCOMPLETE` with
  `MAXIMUM_NUMBER_OF_CONFIG_RULES_EXCEEDED`**. Re-derive before citing any of it.

The constant carrying this is
`models.govern_compliance_evidence.CONFORMANCE_PACK_NAMES_ARE_NOT_INSTRUMENTS`.

**AWS baselines are control posture, not regulatory frameworks (decided 2026-11-30).** FSBP,
AWS "AI Security Best Practices" and the AWS Resource Tagging Standard are **not** in any
framework enum and deliberately stay out. The reasoning, which is the repo's own and not new:
`awsRaiProvenance.ts` already records the CATEGORY ERROR for an AWS instrument — vendor
guidance "is not a regulation, a standard or a supervisory instrument, so it has no effective
date, no compliance date and no enforcement date — there is no body that could set one" — and
`assessment/assessmentFrameworkCatalog.ts` already rules that `aws-rai-lens` is "a
Well-Architected lens … not a regulatory instrument". Three further reasons: the CSPM reader
already publishes the per-standard posture shape (enablement and verdict as two field groups
with separate `*_measured` flags) and deliberately did **not** map findings onto framework
controls; a catalog term becomes declarable use-case scope via
`core.use_case_declarations.REGULATORY_FRAMEWORKS`, and "this use case is in scope of the AWS
Resource Tagging Standard" is a category error; and two of the three have no identifier
anywhere in the repo. Note the one counter-precedent honestly: `aws-rai-lens` **is** in the
15-framework catalog, and the code that notices it calls the inclusion out rather than
endorsing it. Do not coin a new "control posture" concept either — that phrase already means
three different things here (use-case tier obligations, CSPM standards, PII posture).

**Compliance Evidence Chain frameworks — 8, two of them MODELLED BUT UNMAPPED (2026-11-30).**
Distinct from the 15-framework catalog below and much narrower: `ComplianceFramework` in
`models/govern_compliance_evidence.py` is the set of instruments the Evidence Chain holds
**AVA-control mappings** for, not AVA's regulatory vocabulary. `nist-sp-800-53-r5` and
`cri-profile` were added with **zero control mappings**, which is the honest state: a
`ControlMapping` asserts that a named framework control is satisfied by named AVA controls,
and neither instrument's control text has been read. A fabricated crosswalk inside a
compliance package is worse than a gap, because a gap is visible and a wrong crosswalk is not.

- Unmapped is a **declared** state, not an omission:
  `services.govern_compliance_evidence_service.UNMAPPED_FRAMEWORKS` carries the reason, and
  `tests/test_govern_compliance_framework_accounting.py` asserts the accounting identity —
  every member is in exactly one of {mapped, declared-unmapped} and carries a display name
  and a non-empty description either way. It is an identity rather than a `== 8` pin because
  a cardinality pin would freeze the count and still let a new member ship un-enrolled.
- Every surface says so rather than drawing a zero. `/frameworks` and `/coverage` carry
  `mapped` + `unmapped_reason`; the export's attestation statement switches to "NO COVERAGE
  IS ASSERTED OR DENIED" instead of "covering 0 of 0 controls … (0.0% coverage)"; the DevTools
  compliance tab replaces its four tiles with a "Modelled, not mapped" panel (previously it
  drew a **red 0% dial** and a "Coverage Gaps: 0" tile for an estate that does not exist); and
  `collect-all` reports `mapped` so a no-op stops reading as `success: true`.
- **`cri-profile` is NOT the catalog's `cri-fs-ai-rmf`.** The CRI Profile is the Cyber Risk
  Institute's cyber-security framework; CRI FS AI RMF is its separate Financial Services AI
  RMF. Conflating them is a recorded defect — a surface called the AI framework a "Risk
  Profile" and inherited a wrong organisation name and an invented cloud emphasis from it. The
  distinction lives in one place, `criFsAiRmfProvenance.ts`, and the display name carries it.
- **EU AI Act was deliberately NOT added here.** It is already the most centralised instrument
  in the repo: `eu-ai-act` is in the catalog with 65 controls, and its facts live in
  `euAiActProvenance.ts` plus the sibling `euAiActArticle73.ts`. A second, emptier home for it
  on another surface is the two-catalogs-disagreeing defect `core/compliance_catalog.py` exists
  to prevent. Risk tiers, annexes and article citations belong in those modules, imported and
  never restated.
- **AND THAT RULE WAS BEING BROKEN BY THE CATALOG'S OWN `Art.73` CONTROL LABEL, which
  published three wrong statutory facts until 2026-11-30.** The label read *"provider reports
  within 15 days general / 2 days death or serious harm / immediate for critical
  infrastructure"*. Every digit in it appears in Article 73, which is why it survived review —
  they were attached to the wrong limbs:
  - **Death is Art. 73(4) at TEN days, not two.**
  - **Critical infrastructure is Art. 73(3) at TWO days, not "immediate".** "Immediately" is a
    duty in *all three* operative paragraphs and is never the outer limit of any of them, so
    spending it on one limb misdescribed the structure as well as the number.
  - **"death or serious harm" bundled two limbs the Article separates.** Art. 73(4) covers the
    death of a person ONLY; serious harm to a person's health is an Art. 3(49)(a) consequence
    on the general Art. 73(2) 15-day limb. The old text therefore put serious-harm cases on a
    deadline **13 days shorter** than the one that governs them.
- **The fix is structural, not a corrected string, and that distinction is the point.** The
  label is now DERIVED by `art73CatalogLabel()` in `euAiActArticle73.ts` from
  `ART_73_DEADLINES`, and `mockData.ts` imports `ART_73_CATALOG_LABEL` instead of stating a
  deadline. Repairing the literal in place would have left three copies of the same statutory
  facts that merely *happened* to agree — this module, the catalog source, and the generated
  `backend/src/data/compliance_catalog.json` derived from it. Agreement reached by hand is a
  coincidence with a maintenance cost, not a property.
  - The builder GROUPS limbs on their `(days, paragraph)` pair, which is how "2 days critical
    infrastructure **or** widespread infringement Art. 73(3)" emerges from the data rather than
    from a hard-coded conflation — an amendment splitting those two triggers would regroup the
    label automatically. A gate feeds the builder a variant where they differ and requires it
    to split them, so the grouping is proven real rather than a string containing "or".
  - `catalogPhrase` lives ON each deadline record, with
    `(days === null) === (catalogPhrase === null)` asserted as an accounting identity. A
    separate limb-keyed lookup table would be the hand-kept-list shape this repo has
    repeatedly found unsafe: deleting an entry would drop that limb from a published list of
    statutory deadlines with nothing going red.
- **`ART_73_KNOWN_MISSTATEMENTS` is now VERIFIED against the files it names, in both
  directions.** It was two accurate accusations that nothing re-checked; flipping them to
  `status: 'fixed'` by hand would have swapped a true accusation for an unverified
  reassurance — strictly worse, because an accusation invites a check and a reassurance ends
  one. Each entry carries a machine-readable `file` (not the prose in `where`) plus
  `repairedBy`, and the gate reads the file: a `fixed` entry's wrong text must be ABSENT, an
  `open` entry's must be PRESENT, every literal-text site must state all three limb/paragraph
  pairings, and every imported-constant site must restate no deadline at all.
  - Gates: `frontend/src/tests/test_eu_ai_act_article_73.test.ts` (the register, the
    derivation, the identity) and `backend/tests/test_eu_ai_act_article_73_catalog_text.py`
    (the shipped artifact, pinned independently from the other side of the stack, because a
    statutory deadline a customer may act on should not depend on another stack's test runner
    for its only gate). **22 mutations, 0 survivors**, measured 2026-11-30 — including one
    that reverts `mockData.ts` to a *correct* literal and is still killed, which is what
    proves the gate defends the structure and not merely the wording.
  - The source/artifact pair is held together byte-for-byte by
    `test_compliance_catalog_drift.test.ts`, **verified 2026-11-30 to go red on a one-sided
    edit to EITHER file** rather than assumed to.

**The Evidence Chain now has TWO stores with DIFFERENT durability, and that asymmetry is a
decision (2026-11-30).** `GovernComplianceEvidenceService` holds:

| scope | key | store | `persisted` |
|---|---|---|---|
| account | `(framework, control_id)` | class-level process dict | **false**, and still true |
| one use case | `(uc-id, framework, control_id, evidence_id)` | `fsi-control-plane-govern-compliance`, `pk = USECASE_CHAIN_EVIDENCE` | **true** when the table answered |

- **The use-case anchor is what made the second store possible.** `EvidenceItem.scope_use_case_id`
  (the shared `ScopeUseCaseId` alias from `models/govern_operations.py`, imported not
  redeclared) closes the key half of the gap `govern_use_case_gates` REQ-18 and
  `govern_use_case_evidence` EV-ASR-06 both record in almost the same words — "keys every item
  on (framework, control id) and carries no use-case field". Read it with
  `use_case_evidence(uc_id, in_scope_frameworks=...)`.
- **`durable` is a property of the READ, not of the build.** It was a `STORE_IS_DURABLE: bool`
  constant while there was no table, which was correct then and wrong the moment there was
  one. It is now `snapshot.source in DURABLE_STORE_SOURCES`, over the tri-state `dynamodb` /
  `memory` / `unavailable`. **A `memory` read holding every required control's evidence still
  refuses `complete`** — a governance verdict that differs between two workers and is gone
  after a restart is worth less than an honest UNMEASURABLE.
- **`unavailable` is NOT relabelled `memory`**, which is the one thing deliberately not copied
  from `GovernUseCaseArtefactService._signal_from`. Reporting `memory` for a table that was
  configured and refused the read conflates an absent SETTING with an OUTAGE, and the two need
  different fixes. Both are `live=false` and both refuse `complete`.
- **Two regions, and conflating them is the worst mistake available here.** `region` is the
  GOVERNED fleet's; the table is control-plane infrastructure resolved through
  `region_config.table_region("GOVERN_COMPLIANCE")`. Local compose sets those to `us-east-1`
  and `us-east-2`, so a default of one to the other would read a different region's table of
  the same name — and a wrong-region DynamoDB read returns a plausible wrong answer rather
  than an error. The constructor **refuses** a `table_name` with no `table_region` instead of
  defaulting.
- **Append-only.** Four sort-key segments with the **anchor leading**, so `begins_with` narrows
  to one use case; a re-collection ADDS rows. The process dict it replaced did a REPLACE,
  which was tolerable while nothing survived a restart and is an unaudited deletion of
  evidence once rows are durable. `discard_collected_evidence` still only touches the ACCOUNT
  store, so its "there is no durable record to supersede" docstring stays true.
- **`EVIDENCE#...` would have been a COLLISION, not a convention.** `GovernComplianceService`
  already owns `COMPLIANCE#<framework>` and `EVIDENCE#<framework>#<control>` on this same
  table, and its framework ids come from the 15-framework **catalog** — which overlaps in
  spelling with `ComplianceFramework` for `nist-ai-rmf` and `iso-42001` while using a
  different control-id namespace. Hence the distinct literal partition.
- **WHY THE ACCOUNT STORE WAS DELIBERATELY LEFT IN MEMORY**, three reasons: `persisted: false`
  and `STORAGE_NOT_PERSISTED_NOTE` are *true* of it and pinned by 13 cases in
  `test_govern_evidence_not_persisted.py`; `generate_report` re-collects anything it does not
  find, so persisting would serve a month-old hardcoded literal as current evidence; and the
  discard docstring above stops being true.
- **REQ-18 IS STILL NOT WIRED AND `complete` IS STILL UNREACHED IN PRACTICE.** Durability
  closed one of the two blockers. The other is unchanged: **no collector reachable from any
  control mapping produces `provenance="measured"`** — `killswitch_status` is the only
  `EvidenceType` absent from every `evidence_types` list and `_collect_killswitch_evidence` is
  the only `measured` collector, so the two sets are disjoint. That is a PLATFORM gap, not the
  use-case owner's work, which is why REQ-18 stays `unmeasurable` rather than being wired to
  UNMET. Do not close it by relabelling a collector.
- Gates: `tests/test_govern_compliance_evidence_use_case_anchor.py`. Mutation harnesses are
  untracked `.scratch_req18_mutate*.py` at the backend root — **re-run them rather than
  quoting a score**.

**Frameworks — 15, 826 controls** (measured 2026-10-22; **re-read 2026-10-26** directly from
`backend/src/data/compliance_catalog.json`, whose self-declared `framework_count` is **15**,
`control_count` is **826**, and whose `frameworks` map holds **15** entries — so the figure is
current and is auditable from a file rather than from a report).
`COMPLIANCE_CENTER_FRAMEWORKS`
(`mockData.ts`) is the single source of truth; `FRAMEWORK_META`
(`api/routes/govern_compliance.py`) is a comprehension over that **generated** artifact, so the
two sides cannot carry different counts *provided the artifact is current*.

Regenerate it after editing the catalog:

```bash
cd platform/control_plane/frontend
node scripts/generate-compliance-catalog.mjs            # WRITES the artifact
node scripts/generate-compliance-catalog.mjs --check    # verifies only; exits 1 if stale
```

This paragraph used to say the artifact was "built by `… --check`". It is not:
`--check` **never writes** — it exits 1 instead, which is the opposite behaviour, so
anyone following that instruction would have verified a stale artifact and concluded it
was fresh.

**Nothing enforces regeneration.** The drift test that catches a stale artifact
(`frontend/src/tests/test_compliance_catalog_drift.test.ts`) runs under `npm test`, and
`npm test` is in no gate: there is no `.github/`, no `.gitlab-ci.yml`, no husky, and the
local `.git/hooks/pre-push` runs `tsc`, the Vite build, `py_compile` and the secret scan
— not vitest and not the generator. That hook is also untracked, so it is per-clone
rather than shared. Until `npm test` is wired into a real gate, the only thing keeping
the artifact current is someone remembering to run it.

One related trap, because it looks like the obvious fix and is not: the generator
**deliberately strips `autoDetectSource`**, and carrying it through would NOT let the
backend derive its probe mapping from the catalog. The scanner's control→source pairs in
`run_auto_detection` are per-control *verdict decisions*, not a lookup — several
deliberately point away from the checklist's nominated source so the stored row can
overwrite a verdict that would otherwise be a fabricated pass (`NIST-MG-3.1` and three of
the `hkma-art` arms do exactly this). A catalog-derived mapping would be wrong in both
directions.

`GET /api/v1/govern/compliance/posture` therefore reports `total_controls` **826** and
`overall_assessed_pct` **5.1** — a ratio over the inventory the rendered checklist
actually shows. Of the **52** stored auto-detected attestations, **42 resolve** against the
catalog; the 10 that do not are reported by `/catalog/reconciliation` rather than silently
dropped. (Measured 2026-10-23 from a live read; `last_sync` 2026-10-24T01:40:50Z. An
earlier revision of this paragraph read "2.9" and "Of the 24 stored attestations, 14
resolve" — the stored count has since grown from 24 to 52 while the orphan count stayed
at 10.)

> **Known cross-file inconsistency, 2026-10-26.** `useComplianceAttestations.ts` still carries the superseded
> **24 / 14** pair in two of its own comments — `:70` ("they are 24 and 14 on the live backend today") and
> `:172-175` ("10 of the 24 do not resolve. Measured against the live backend on 2026-10-21: 24 stored, 14
> resolved"). The hook's *behaviour* is correct — both counts are derived at runtime from
> `storedAttestationCount` / `attestedControlCount`, not from those literals — but the comments are now a
> second, older written answer sitting next to this one. A reader who verifies against the nearer artefact gets
> the stale number. Fixing the hook comment is outside this document's scope and is recorded here so the
> discrepancy is not mistaken for a measurement disagreement.

> **Superseded figures, kept for reconciling older reports:** this section previously
> read "14 frameworks, 281 controls", measured 2026-09-14 — before the 20 HKMA ART
> controls were added and before the two inventories were reconciled. At that point the
> frontend's own total was 806 against the backend's 281 and 11 of 14 per-framework
> counts disagreed (e.g. CRI FS AI RMF 45 backend vs 274 frontend), so `assessed_pct`
> was a ratio over the backend's private inventory and not the UI's. Any report quoting
> 281, 806, or an `assessed_pct` near 8.0% predates 2026-10-22.

`FRAMEWORK_META` itself holds **18** entries (15 catalog frameworks + 3 aliases), because `osfi-e23` / `naic-ai` /
`colorado-ai-act` are each also
registered under a legacy spelling (`osfi-e-23`, `naic-model-bulletin`, `colorado-sb-205`) that the `/summary`,
`/attestations` and attestation-PUT routes still gate on — removing them would 404 those ids again. It is no longer
a literal: it is a comprehension over `compliance_catalog.CATALOG_FRAMEWORK_META`, so the catalog and
`FRAMEWORK_META` cannot disagree on ids or counts by construction.
`FRAMEWORK_ALIAS_IDS` excludes the three unused spellings from **aggregation only**, so `/posture` reports the
distinct estate at 15 / 826 instead of double-counting to 18 / 932 (the three aliases carry 106 controls between
them: 26 + 74 + 6). Verified 2026-10-23 by importing `FRAMEWORK_META` directly. The excluded side is deliberately the one the
UI never calls: attestations are partitioned per framework id (`pk = COMPLIANCE#{framework_id}`), so aggregating
an unused spelling would read an empty partition and report a real framework as entirely unassessed.

**This is not the Governance Assessment wizard's list, and the two must not be merged.** The wizard has its own,
smaller `REGULATORY_FRAMEWORKS` (`govern/assessment/governanceAssessmentFramework.ts`) of **12**: NIST AI RMF,
EU AI Act, SR 26-2, SR 11-7, ISO 42001, CRI FS AI RMF, OSFI E-23, NAIC AI Bulletin, MAS FEAT, Singapore Model AI
Governance Framework, APRA CPG 235, HKMA ART. Only **8** overlap. The wizard carries 4 the Compliance Center does
not (SR 11-7, MAS FEAT, SG AI Framework, APRA CPG 235) and the Compliance Center carries 7 the wizard does not
(Data Sensitivity, AWS RAI Lens, OWASP LLM Top 10, FINOS AIR, Colorado AI Act, MITRE ATLAS, NIST GenAI Profile).
A bare "framework count" for Govern is therefore ambiguous — always say which inventory it is counting.
(Counted 2026-10-23 from the array itself: the figures above read 11 and 7 before HKMA ART was added to the wizard,
which put it in **both** inventories and so moved the overlap, not the wizard-only or Compliance-Center-only sets.)

**42 of the 826 controls are assessed, and all 42 are auto-detected** (`auto_detected_count: 52`, of which 10 are
orphans excluded from the count; measured 2026-10-23 from a live `/posture` read, `last_sync`
2026-10-24T01:40:50Z: AWS RAI Lens 12, FINOS AIR 11, OWASP LLM Top 10 8, HKMA ART 6, NIST AI RMF 3, SR 26-2 2,
and the other **nine** frameworks 0 — CRI FS AI RMF, MITRE ATLAS, NAIC AI, EU AI Act, ISO 42001, OSFI E-23,
Data Sensitivity, NIST GenAI Profile, Colorado AI Act). Those nine zeros are **measured** zeros: the attestation
store was read and holds no joinable row, which is not the same as an unmeasured framework.
`overall_assessed_pct` reads **5.1**. An older report would show 24 assessed / 2.9% against a 281-control
denominator; both the numerator and the denominator have moved since. Every
auto-detect rule is an **existence probe, not an efficacy test** — "a CloudTrail trail exists" is what marks
NIST AI RMF MANAGE 3.1 as PASS. It evidences that a control is *present*, never that it *works*, and that
distinction has to survive into anything built on top of it.

**Framework Deep-Dive Live Evaluation:**
Six framework views overlay live control evaluation via `governControlsApi.evaluate()` (through the `useControlEvaluation` hook): **OWASP LLM Top 10, FINOS AIR, NAIC AI, CRI FS AI RMF, EU AI Act, and OSFI E-23**. Controls that carry an `autoDetectSource` are auto-evaluated from their AWS source with per-source `live` gating and latency; controls without one keep their attestation status. **NIST AI RMF and MITRE ATLAS remain static/attestation-only.**

**Live Data:** `governPostureApi.configRuleDetail()`, `governConformanceApi`, `complianceApi`, `policiesApi.getObservability()`, `maturityApi`, `governControlsApi.evaluate()`, `governControlsApi.configRules()` (AWS Config rules + per-rule compliance, source `aws-config`), `governScpApi.policies()` (SCPs, `organizations:...`), `governKmsApi.inventory()` (KMS encryption evidence, `kms:...`)

---

### Prompt Governance
**Route:** `/govern/prompt-governance`

AWS-native prompt compliance and governance built on Bedrock Guardrails.

**4-Layer Defense Architecture:**
1. Real-Time Guardrails (<50ms) - Bedrock native filters
2. Contextual Evaluation (50-200ms) - Grounding & relevance checks
3. Async Observability - Athena queries, trend analysis
4. Formal Verification - Automated Reasoning proofs

**Views:**
- Live Guardrails - Active guardrail configurations
- Invocations - Per-invocation telemetry table (metadata only) plus aggregates
- Heatmap - Violation patterns
- Scorecard - Metrics summary
- AgentCore - Agent-specific metrics
- Analytics - Trend analysis

**Per-Invocation Telemetry (metadata only):** The Invocations view (`LivePromptTelemetry.tsx`) renders a per-invocation table below the aggregates from `governInvocationSafetyApi.invocations()` (`GET /govern/invocation-safety/invocations`, live source `bedrock-invocation-logs`). It reads Bedrock model-invocation CloudWatch logs via CloudWatch Logs Insights and, by design, surfaces metadata only — timestamp, model, operation, stop reason, input/output token counts, and guardrail action — never prompt or response content.

**Live Data:** `guardrailsApi.list()`, `governGuardrailsApi.telemetry()`, `governInvocationSafetyApi.telemetry()`, `governInvocationSafetyApi.invocations()`

---

### Audit & Incidents
**Route:** `/govern/audit`

Guardrail activity feed, incident management, audit logs, and compliance evidence.

**Views:**
- Metrics - Scorecard contribution (MTTR, open incidents, resolution rate)
- Audit Trail - Event log with filtering and export

**Features:**
- Live AI activity from CloudTrail
- Cedar policy decisions. **Whether a decision is an *enforcement* depends on attachment and the surface must say
  which it is.** A Cedar policy engine only affects a request outcome if a gateway references it; on a detached
  engine "the write is real but changes no request outcome. A mode change on a detached engine is not a control"
  (`services/govern_fleet_actions_service.py:1113-1121`, which carries both arms of the conditional as the note
  it returns to the caller). Do not render a Cedar decision count as evidence of enforcement without the
  attachment state beside it.
- Incident lifecycle management
- Trace viewer for debugging
- Evidence export for auditors

**Live Data:** `governAuditApi.list()`, `governTrailApi.aiActivity()`, `governTrailApi.aiCallers()`

#### Agent attribution: the denominator is the finding, not the attribution gap

This is the figure most likely to be misquoted out of this module, so the predicate travels with it.
`/aws/bedrock/model-invocations` records carry **no agent-id field in either schema shape**, so model-usage
shares are provider-level and must never be rendered as per-agent dependency
(`services/govern_invocations_service.py:195-221`).

Attribution is nevertheless **possible but partial**, and the detector matters:

- **The predicate is the STS *session name* beginning `BedrockAgentCore-`, not the role name.** A role predicate
  over-reports, because one role appears with both a fleet session and an AgentCore `snapstart-build` warm-up
  session. The response states the predicate on itself rather than leaving a reader to guess
  (`govern_invocations_service.py:520-522`).
- **Measured 2026-10-26, 30 days, us-east-1: 15 of 16,158 invocations are fleet-origin (0.093%).** The other
  99.9% were an application Lambda, the Bedrock console, an evaluation job, KB retrieval, or a human. **Scope any
  per-agent or shadow-AI figure to the fleet-origin count, never to the invocation total**
  (`govern_invocations_service.py:205-220`). `fleet_origin` is a **floor**, and `measured` is how a consumer
  knows that.
- The execution role in `identity.arn` **does** name the agent for CDK-created runtimes
  (`AgentCore-<app>-ApplicationAgent<Name>-<suffix>`); the roles behind those 15 calls name `soctriage` and
  `telemetry`.

> **A superseded claim, recorded so it is not reintroduced.** `AGENT_ATTRIBUTION_NOTE` used to read "0
> invocations are attributable to a named fleet agent". That did not follow from its own premise — the absence of
> a dedicated agent-id *field* is not the absence of attribution — and it was measurably false. It was corrected
> at the source on 2026-10-26 and a test now asserts the old string is absent
> (`backend/tests/test_invocation_fleet_origin.py:271-280`). Separately, a figure of the shape **"17 of 11,526
> invocations are attributable"** circulated in session narratives during this period. **It appears nowhere in
> this repository** (grepped 2026-10-26 across code, tests and docs) and has no traceable denominator; the
> measurable statement is the 15-of-16,158 fleet-origin split above.

---

### Data Governance
**Route:** `/govern/data`

Data quality, lineage, provenance, domains, and access control for AI-ready data.

**Tabs:**
- Dashboard - KPIs, charts, metrics
- Lineage - Data flow visualization
- Quality - Rule-based quality scoring
- Knowledge - Knowledge source registry (Glue, Bedrock KBs, Athena) with RAG Security Controls
- Knowledge Bases - Live Bedrock Knowledge Base inventory (name, status, storage type, embedding model, data sources)
- AI Estate Inventory - Live tagged-resource inventory of the AI estate (Resource Groups Tagging), grouped by service with an AI-related flag
- Assessment - Data maturity assessment

**RAG Security Controls (Knowledge Tab):**
- 8 OWASP LLM08-aligned security controls (5 critical, 3 standard)
- Interactive checklist with compliance status tracking
- Controls cover: input validation, output sanitization, access control, data classification, prompt injection prevention, logging, encryption, and version control

**Sub-routes:**
- `/govern/data/quality` - Data Quality rules and scores
- `/govern/data/metadata` - Metadata management
- `/govern/data/maturity` - Data maturity assessment
- `/govern/data/readiness` - AI readiness scoring
- `/govern/data/lineage` - Data lineage visualization
- `/govern/data/inventory` - AI estate inventory (tagged AWS resources, live)
- `/govern/data/agents` - Agent data profiles
- `/govern/data/access` - Access control policies
- `/govern/data/ontology` - Data ontology editor
- `/govern/data/taxonomy` - Data taxonomy management
- `/govern/data/glossary` - Business glossary
- `/govern/data/graphrag` - GraphRAG visualization

**Knowledge Bases (live):** A "Knowledge Bases" tab (`data/KnowledgeBaseGovernance.tsx`) lists the account's Amazon Bedrock Knowledge Bases via `governKnowledgeBasesApi.list()` (`GET /govern/knowledge-bases`, source `Bedrock Knowledge Bases`): per-KB name, status, storage type, embedding model, and data sources, with summary tiles (total / active / data sources) and breakdowns by storage type and embedding model. Live-but-empty accounts show an honest empty state.

**AI Estate Inventory (live):** The "AI Estate Inventory" page (`/govern/data/inventory` → `govern/data/AiEstateInventory.tsx`, linked from the Data Governance landing's Lineage tab) lists every tagged AWS resource supporting the AI estate via `governInventoryApi.resources()` (`GET /govern/governance/inventory`, source `resourcegroupstaggingapi:GetResources`). It reads AWS Resource Groups Tagging, groups resources by service (sorted by-service bar chart), and flags each row `ai_related` from its service namespace (bedrock, sagemaker, etc.) plus AI-oriented tag heuristics (ai / genai / llm / agentcore). Summary tiles cover total resources, AI-related count, distinct services, and distinct tag keys, with an AI-related-only filter. ~500 resources are returned (incl. bedrock-agentcore, lambda, eks) and account IDs are masked server-side; live-but-empty accounts show an honest empty state.

**Live Data:** `governDataCatalogApi`, `governDataSourcesApi`, `knowledgeApi.list()`, `knowledgeApi.listDatabases()`, `knowledgeApi.listKnowledgeBases()`, `governKnowledgeBasesApi.list()`, `governInventoryApi.resources()`

---

### Use Case Risk Tiering & Evidence Collection

Two backend engines behind the Use Case Portfolio, landed 2026-11-24 (`3c0ca5d9` tiering,
`d52dcb6c` evidence). The 14-stage lifecycle axis and the 31-requirement approval-gate table
these two sit beside are documented in `frontend/src/components/govern/README.md` under
**Use Case Portfolio Lifecycle**, which is also where the measured state of the stores lives;
this section covers the two engines, which are the pieces with no UI.

**Seven endpoints, all on the Use Case Portfolio router**
(`backend/src/api/routes/govern_use_case_portfolio.py`, prefix
`/api/v1/govern/use-case-portfolio`). **Five on 2026-11-24; the two proposal paths were added
2026-12-01 with REQ-07's rewiring** — see *REQ-07 reads the tier store, and the proposal that
feeds it* below:

| Method + path | Role | What it answers |
|---|---|---|
| `GET /tiering/methodology` | VIEWER | The whole methodology as data — ten factors with their anchors, four tiers with all five control dimensions **resolved**, both rules with what each is explicitly *not*, and the factor-set provenance |
| `GET /{id}/tier` | VIEWER | `recorded_tier`, `computed_tier`, `approved`, and the `delta` between them |
| `POST /{id}/tier` | **OPERATOR** | Records a tier assignment. The server derives the tier and stamps the date |
| `POST /{id}/tier/proposal` | **OPERATOR** | Records an UNSIGNED proposal: the ten factor scores and a rationale. The body model refuses `approver` and `tier` by name, so this call can never produce evidence of an approval |
| `GET /{id}/tier/proposal` | VIEWER | One use case's unsigned proposal, or `null`. `null` is ambiguous on purpose — "nobody proposed one" and "the store did not answer" are one value, and the tier panel only uses it to pre-fill |
| `GET /evidence/taxonomy` | VIEWER | The six evidence domains, their clause refs, and the platform's own gap register |
| `GET /{id}/evidence` | VIEWER | One use case's evidence package, every item in one of three states. **Computed on demand** |
| `POST /{id}/evidence/snapshots` | **OPERATOR** | Produces the package now and PERSISTS it with a server-stamped date. **Not tamper-evidence** — see *Dated evidence snapshots* below |
| `GET /{id}/evidence/snapshots` | VIEWER | The dated snapshots held for one use case, newest first, as summaries without their packages |
| `GET /{id}/evidence/snapshots/{snapshot_id}` | VIEWER | One dated package, served from the store exactly as written and **not recomputed** |

**~~Neither engine has a frontend consumer~~ — SUPERSEDED THE SAME DAY, 2026-11-25.** This
paragraph read *"Neither engine has a frontend consumer, and that is the first thing to know
about them … none of the five paths above appears anywhere in the frontend"*, and it was true
when measured that morning. **All five are now consumed.** Re-measured by grep over
`frontend/src`:

| | then (morning) | now |
|---|---|---|
| `useCasePortfolioApi` methods | 7 | **12** — the five added are `tieringMethodology`, `tier`, `recordTier`, `evidenceTaxonomy`, `evidence` |
| `tiering/methodology` in the client | 0 | 1 |
| `evidence/taxonomy` in the client | 0 | 1 |
| components rendering either engine | 0 | **2** — `portfolio/UseCaseTierPanel.tsx` and `portfolio/UseCaseEvidencePanel.tsx`, both mounted in `portfolio/UseCaseDetail.tsx` (`:320`, `:325`) |

Kept rather than deleted because the correction is the useful part: a doc that asserts an
absence goes stale the moment somebody closes it, and the absence is exactly the kind of claim
that gets quoted months later. Re-grep `useCasePortfolioApi\.` before citing any of this.

**Gates, re-run for this document on 2026-11-25**, from `platform/control_plane/backend` with
`venv312/Scripts/python.exe -m pytest tests/test_govern_use_case_tiering.py tests/test_govern_use_case_evidence.py -p no:randomly`:
**166 passed** (79 tiering + 87 evidence collected), 10.45s, `PYTEST_EXIT=0` **echoed** rather
than read off a wrapper.

> **The mutation scores quoted for these engines cannot be re-derived from this repository, so
> they are cited by their source rather than as measurements.** "Mutating max to mean killed 17
> of 79 tests", "reducing Tier 4 to a score cutoff killed 24 tests", "three mutations attacked
> [the client-supplied-tier refusal] and all three died", and "53 of 53 mutations killed" are
> claims in the two feature commit messages (`3c0ca5d9`, `d52dcb6c`). **No harness for either
> engine is in the tree**: the only mutation script committed is
> `backend/scripts/mutate_scope_filter_gates.py`, which targets the Operations scope filter from
> the same commit, and `backend/tests/test_govern_use_case_tiering.py:22-23` points a reader at
> "the harness report that accompanies this file", which does not exist in a clone. The
> properties those mutations defend are separately pinned by named, runnable assertions, and
> those are cited below — read one of them rather than quoting a score.

#### Risk tiering: a max, a predicate, and two tiers allowed to disagree

The operator's four-tier methodology — **Tier 1 Low / Tier 2 Moderate / Tier 3 High / Tier 4
Critical** (`RiskTier`, an `IntEnum` so "higher tier" is an ordering rather than a string
compare; `backend/src/models/govern_use_case_tiering.py:109-131`). Ten factors set the tier,
and the tier sets five control dimensions: `approver`, `oversight`, `policies`, `testing`,
`revalidation` (`ControlDimension`, `:156-163`).

**Rule 1 is a MAX over the factor scores, and AVA's two existing numbers are the reason it had
to be written rather than reused.** `prioritization.py` already computes `computed.composite`,
a weighted sum over six dimension subtotals (`backend/src/models/prioritization.py:445-453`),
and `computed.risk_score`, which is `max(1, min(25, likelihood * impact))` with both terms
derived by inversion from the risk-governance sub-scores (`:456-458`). Neither is this rule.
The factor scale is **1-3** (`FACTOR_SCORE_MIN` / `FACTOR_SCORE_MAX`,
`govern_use_case_tiering.py:149-150`), chosen so rule 1 is an *identity* rather than a
threshold table: `tier_from_max_score` is
`RiskTier(min(max(max_score, FACTOR_SCORE_MIN), FACTOR_SCORE_MAX))` (`:724`), so a factor
scored 3 sets Tier 3 and nothing can drift between a score and the tier it sets. Pinned by
`test_tier_from_max_score_is_the_identity_over_the_scale`
(`backend/tests/test_govern_use_case_tiering.py:271-275`). The stated reason for a max is that
the control set has to cover the **worst** thing the system does, not its average: "averaging
ten factors is how a use case that moves money lands in the same control band as one that
drafts meeting notes" (`:13-14`). `driving_factors` is a **list**, because the max ties
routinely and naming one of three as "the" driver would be a fabrication (`:984`).

**Rule 2, Tier 4, is a qualifying predicate and not a threshold — so Tier 4 is unreachable by
scoring.** The operator's sentence is carried verbatim as `TIER_4_PREDICATE_SOURCE`
(`:631-633`) and modelled as three conjoined conditions (`TIER_4_PREDICATE`, `:649-665`), each
a factor at `qualifying_score` 3: `acts_on_money_credit_or_accounts`, `hard_to_undo`,
`no_approval_per_action`. The conjunction is `all(...)` (`:927`) and is published as
`conjunction: "ALL"` with the description "All three conditions must hold. ALL, never ANY,
never a count." (`:1413-1416`). It is evaluated **before** the max (`:981`, with the score rule
in the `elif` at `:995`), so a qualifying use case is Tier 4 whatever its scores say — and
`tier_from_max_score` cannot return Tier 4 at all: `TIERS_REACHABLE_BY_SCORE` holds tiers 1-3
(`:140-142`) and the function asserts its own result is in that set (`:725-728`), which makes
the ceiling structural rather than a comment. Collapsing this into a cutoff would both
over-tier a sensitive read-only assistant and under-tier a payment agent whose other nine
factors are unremarkable.

- **Each condition is tri-state, and the predicate carries a fourth state because of it.**
  `Tier4ConditionResult.met` is `Optional[bool]` — "NULL is not False: an unscored condition
  means the predicate is UNDETERMINED, and rendering it as 'does not qualify' would publish an
  unasked question as a cleared one" (`:678-685`). `Tier4PredicateResult.undetermined` is
  `not qualifies and bool(unknown)` (`:929`), so `qualifies: false` with that flag set is **not
  a measured negative**. `ComputedTier.determined_by` names which rule decided —
  `tier-4-predicate` / `max-of-factors` / `unscored` (`:827-833`).

**POLICIES and TESTING are cumulative; APPROVER, OVERSIGHT and REVALIDATION replace.** The
source table's leading `+` on tiers 2-4 is modelled as a set union over tiers 1..N
(`effective_controls`, `:774-807`, the loop at `:785-795`) rather than copied into a display
string, and every resolved control carries `ControlItem.introduced_at_tier` (`:732-742`) so a
renderer can show inherited beside new. `CUMULATIVE_DIMENSIONS` (`:171-173`) is what makes the
pair data rather than prose. Effective-set sizes, read off `_POLICY_ADDITIONS` /
`_TESTING_ADDITIONS` (`:198-227`) and pinned at `test_govern_use_case_tiering.py:466` and
`:482`: policies **1 / 4 / 8 / 11**, testing **1 / 3 / 4 / 5**. Tier 4 *adds* one test
("Rehearsed containment") and *requires* five — "a non-cumulative reading would publish a
critical use case as needing one test" (`:218-221`).

| Tier | Approver (replaces) | Oversight (replaces) | Revalidation (replaces) | Policies | Testing |
|---|---|---|---|---:|---:|
| 1 Low | Business owner | A person reviews output | Owner, annually | 1 | 1 |
| 2 Moderate | AI risk (2nd line) | Approval of consequential actions | AI risk, annually | 4 | 3 |
| 3 High | AI governance committee | Named overseers can override or stop it | Independent, annually | 8 | 4 |
| 4 Critical | Committee, CRO signs off | Overseer on duty halts it live | Independent, 6-monthly | 11 | 5 |

(`_APPROVER` / `_OVERSIGHT` / `_REVALIDATION`, `:177-236`. The last two columns are the
**effective** set sizes at that tier, not what the tier adds.)

**The tier record is the clause 2.2 evidence artifact, not a view.** The operator's evidence
taxonomy requires, for the Risk domain, *"2.2 - Tier record with its ten factor scores,
approver and date"*, quoted at `:88-89` and again on the model at `:1043-1044`.
`UseCaseTierRecord` (`:1040-1142`) therefore carries all **ten** factor keys with `null` for an
unscored one — absence would be indistinguishable from a dropped field, and
`_carries_every_factor` (`:1126-1142`) rejects a record with a key missing or extra — plus the
derived tier, a required non-blank `approver` (`:1078-1081`, with its own validator because "a
whitespace approver passes `min_length` and is not an approver", `:1115-1124`), a `recorded_at`
with **no default** (`:1082-1084`, stamped server-side at
`backend/src/services/govern_use_case_tiering_service.py:519`), a separate `recorded_by` (the
person who types is routinely not the person who signs), and `factor_set_fingerprint` — a
`sha256(...)[:12]` over the factor ids **and** names **and** scale anchors (`:551-565`), so a
recalibration that renames nothing but moves an anchor changes what a "2" means and the
fingerprint says so. **The record is read back, never recomputed**: `_from_item` rehydrates
from the stored `data` blob alone (`govern_use_case_tiering_service.py:159-177`) and the
promoted top-level attributes are write-only, so "a promoted copy can never become a second,
divergent source of truth for the tier" (`:138-141`).

**`recorded_tier` and `computed_tier` are separate fields and must stay separate.**
`GET /{id}/tier` publishes both, plus `approved` and a `delta`
(`govern_use_case_tiering.py:1284-1304`): `recorded_tier` is what a named person signed on a
date, `computed_tier` is arithmetic over the record's own scores under *today's* rules and a
factor set the operator has not confirmed. They disagree when nobody has signed — which is
every use case on this estate — and can disagree after a signature if the factor set has since
been recalibrated, which `delta.factor_set_changed_since_signing` reports rather than papers
over (`_delta`, `govern_use_case_tiering_service.py:381-443`). `agree=None` is explicitly not
agreement (`:1254-1260`). "Collapsing them into one 'tier' field is how a computed number
acquires an approval it never had" (`:1277-1281`). A use case that has never been tiered is a
**200 with `approved=false` and `computed.tier=null`** — not a 404 and deliberately not Tier 1;
an unreadable store is a 200 with `live=false`, because "we cannot tell you" and "that has not
been tiered" are different answers (the `get_tier` route docstring,
`api/routes/govern_use_case_portfolio.py`).

**A client cannot supply a tier, and the refusal is by name.** `TierAssignmentRequest` declares
only `factor_scores` / `approver` / `rationale` / `actor`, sets `extra="forbid"`, and a
`mode="before"` validator rejects `tier`, `risk_tier`, `tier_label`, `computed_tier` and
`recorded_tier` with a message saying why (`CLIENT_SUPPLIED_TIER_KEYS`, `:1152-1158`;
`_refuse_a_client_supplied_tier`, `:1206-1218`). Naming the tier would name three other things
with it: the approver, the control set and the revalidation cadence all follow from it. Pinned
at `test_govern_use_case_tiering.py:822-846` and end-to-end as a 422 at `:1235-1244`.

**Unscored is never zero, and a partial scoring is a floor rather than a refusal.** A factor
with no score is excluded from the max, never defaulted into it — `scores.get(fid, 0)` or a
fall back to the scale minimum "would hand an untouched form a confident Tier 1" (`:971-974`).
Nothing scored yields `tier=None`, `determined_by="unscored"` and **no control set at all**
(`:1006-1013`, `:1033`). A partial scoring is recorded and marked `provisional`, with
`unscored_factors` **naming** the missing ids rather than counting them (`:846-855`), and
`rule_note` states on the wire that such a tier is a **FLOOR** — because the rule is a max,
scoring the rest can only raise it (`:1015-1020`).

**The ten factor names are provisional and every response says so.**
`FactorSetProvenance.confirmed_by_operator` is `False` (`:580-589`) and `FACTOR_SET_STATUS` is
`"PROVISIONAL - needs operator confirmation"` (`:573`); both travel with every tier. What *is*
the operator's: the four tiers and their labels, the five control dimensions and every cell of
the table, the cumulative pair, both rules, the calibration examples for all four tiers, and
the requirement that a record carry ten scores, an approver and a date — seven items, listed
at `:592-602`. What is **not**: the ten factor names and ids, the 1-3 scale and its per-factor
anchors, the qualifying score chosen for each Tier 4 condition, and "that ten is the right
NUMBER of factors" (`:603-610`). Three factor names are verbatim from the operator's own Tier 4
row — they are the three predicate components — and the other seven are this module's proposal,
each citing a real field in this repo in its own `evidence` string (`:49-66`). Two further
candidates are named as considered and **not** seeded, with reasons
(`FACTORS_CONSIDERED_AND_NOT_SEEDED`, `:526-548`), because an unexplained omission from a
ten-item set is indistinguishable from an oversight.

> **A citation justifies a dimension; it is not a derivation rule — and a gate asserts the
> engine cannot quietly become one.**
> `test_the_tiering_module_does_not_read_the_prioritization_scoring_model`
> (`test_govern_use_case_tiering.py:290-322`) is an **AST walk** over the model's `ImportFrom`
> nodes asserting `"models.prioritization" not in imported_from` (`:310`), chosen over a
> behavioural check because a behavioural version "would pass for as long as nobody wired the
> two together, and would say nothing about the day somebody does" (`:301-302`). Its complement
> asserts that at least five factors still cite `models/prioritization.py` as *evidence*
> (`:320-322`), so the gate cannot be satisfied by severing the justification too. **Why it
> exists:** on the reference estate all **26** prioritization sub-scores on all **10**
> registered use cases still sit at the model default of 3, every one reporting `risk_score 9,
> composite 3.0, CONDITIONAL GO` — measured 2026-11-24 and recorded on
> `UseCasePortfolioRow.scoring_is_default`, and **not re-measured for this document** (it is a
> live DynamoDB read, so it is an estate snapshot rather than a repository fact). An engine that
> mapped those fields onto factors would hand every use case on the estate a confident tier
> derived from a form nobody has opened.

#### REQ-07 reads the tier store, and the proposal that feeds it

**Landed 2026-12-01, operator-directed. The old wiring was the defect.** Gate requirement
REQ-07 was named *"Risk tier assigned (Critical/High/Medium/Low)"* and its `signal` was
`SIGNAL_PLAN_SCORES`, so it was satisfied by moving sliders in the Plan workflow and **never
consulted the tier store at all**. A use case could therefore report REQ-07 as `met` with no
ten factor scores, no approver and no date — which is precisely the three-part artefact the
operator's evidence taxonomy demands under *"2.2 - Tier record with its ten factor scores,
approver and date"*. The old name also used a **fourth** risk vocabulary, matching neither the
Plan 1-25 composite nor `RiskTier` 1-4; the spec now reads **"Risk tier assigned and signed
(ten factors, Tier 1-4)"** and its signal is `SIGNAL_TIER_RECORD`
(`backend/src/models/govern_use_case_gates.py:190-192`, which names **both** partitions because
the record and the proposal are two Queries).

**The root cause is two risk models with no join and INVERTED polarity, and that is why no
mapping was built.**

| | Plan `risk_governance` | Govern tiering |
|---|---|---|
| where | `frontend/src/components/prioritization/types.ts` | `backend/src/models/govern_use_case_tiering.py` |
| shape | 5 sub-criteria, scale **1-5**, weighted mean into a 1-25 composite | **10** factors, scale **1-3**, tier is the **MAX**, plus the Tier 4 qualifying predicate |
| polarity | **5 is GOOD** | **3 is HIGH RISK** |
| what it is for | a **prioritisation** input — "which use case first" | a **control** input — "which control set, which approver, which revalidation cadence" |

Any arithmetic bridge between the two would **silently invert risk**. So `_eval_risk_tier`
(`backend/src/services/govern_use_case_gate_service.py:2109`) reads the tier store and nothing
else, and the AST gate above (`test_the_tiering_module_does_not_read_the_prioritization_scoring_model`)
is what stops the bridge being added later.

**The ladder, and each rung is a different ask of a different person**
(`govern_use_case_gate_service.py:2136-2144`, with the arms at `:2180-2298`):

| state | verdict | the ask |
|---|---|---|
| store unreadable | `unmeasurable:read-failed` | retry or an IAM grant. "Unreadable" is not "untiered" |
| signed, all ten scored | **`met`** | nothing |
| signed, partial | `unmeasurable:partial-coverage` | finish scoring — the signed tier is a **FLOOR**, because the rule is a max and an unscored factor can only raise it |
| complete proposal | `unmeasurable:tier-unsigned` | get the approver named in the tier ladder to sign |
| partial proposal | `unmeasurable:partial-coverage` | finish scoring **before** asking anyone to sign |
| neither | `unmeasurable:not-tiered` | score the ten factors |

**Records are consulted before proposals and the ordering is load-bearing.** A proposal
*survives* the signing that supersedes it — deliberately, it is the provenance of the signature
— so an implementation that checked proposals first would downgrade every signed tier that had
been proposed in Plan to `tier-unsigned`: a `met` turning into a gap on the strength of a row
whose whole purpose is to support it.

**The proposal artefact.** `TierProposalRequest` / `UseCaseTierProposal` /
`TierProposalStoreSnapshot` (`govern_use_case_tiering.py:1313`, `:1396`, `:1729`) exist so the
Plan workflow's Score step can score the **real ten factors**, with Govern retaining the
signature. Three properties are the whole design:

- **A proposal is NOT an assignment, and REQ-07 does not pass on one.** It carries two of the
  evidence taxonomy's three parts (the scores and a date) and deliberately lacks the third.
  `proposed_by` is **who SCORED it, never an approver**, and the field description says so
  (`:1429-1434`). `TierProposalRequest` refuses an `approver` key **by name** with a message
  pointing the caller at `POST /{id}/tier` (`:1372-1378`), and refuses a client-supplied tier
  for the same reason the assignment does.
- **A SEPARATE DynamoDB partition.** `PK_USE_CASE_TIER_PROPOSAL = "USECASE_TIER_PROPOSAL"`
  beside `PK_USE_CASE_TIER` (`backend/src/services/govern_use_case_tiering_service.py:107`,
  `:111`), in the same existing operations table. Separate so the **signed-record Query cannot
  see proposals** — one partition with a flag is how an unsigned row ends up rendered as an
  approval.
- **`is_complete` is a property, not a stored field** (`:1461-1470`), because a stored copy
  could disagree with `factor_scores`. It is what tells `partial-coverage` (finish scoring)
  from `tier-unsigned` (get it signed).

**THE PLAN-SIDE CONSUMER NOW EXISTS, landed 2026-12-01 — so "the Score step can score the real
ten factors" is a shipped fact rather than the purpose the artefact was built for.**
`frontend/src/components/prioritization/TierFactorScoring.tsx`, mounted by
`prioritization/UseCaseDrawer.tsx` on its `score` step, fetches `GET /tiering/methodology`,
pre-fills from `GET /{id}/tier/proposal` and POSTs `/{id}/tier/proposal` after the use case
itself saves. That takes the "components rendering either engine" count in the table above
from **2 to 3** (that table's figures are dated 2026-11-25 and are left as measured). Three
things are worth carrying into any change here, because each is a property of the SURFACE
rather than of the engine:

- **The two scoring models on that screen have inverted polarity** — 26 sub-criteria at 1-5
  where 5 is good, feeding a weighted mean, directly above ten factors at 1-3 where 3 is the
  worst, feeding a max. The section states the direction in rendered text and tints each level
  by risk band; the drawer's footer metric was relabelled **"Plan risk"** for the same reason,
  since `computed.risk_score` is `likelihood * impact` clamped to 1-25 and is not a tier.
- **No tier is derived client-side, not even a preview.** The surface renders what
  `proposeTier` returned, or nothing. The highest score picked so far is deliberately not
  displayed, because under rule 1 it IS the tier for tiers 1-3.
- **Two writes, reported separately.** `useCaseStore.create` has an offline localStorage
  fallback; on that path no POST is issued at all and the UI says the proposal was not
  recorded. `onSubmit` was widened to return `{ use_case_id, source }` precisely so the caller
  can tell a server record from a browser-local one.

The UI-level detail (what renders, how the offline and refusal paths read, and the gate that
pins all of it) is in `frontend/src/components/govern/README.md` under *Where the ten factors
are actually scored: the Plan workflow's Score step*.

**The duty separation is PROCEDURAL, not enforced by RBAC, and that must be stated rather than
implied.** AVA has exactly three roles (VIEWER / OPERATOR / ADMIN), so there is no lesser write
role to put a proposer at: **both propose and sign are OPERATOR**. An earlier draft of the
route docstring claimed a `CONTRIBUTOR` role; **no such role exists**, and describing one would
have claimed a segregation of duties the code does not enforce. What *is* enforced is the
**artefact** — scoring the ten factors cannot by itself produce evidence of an approval,
because the body model cannot carry an approver and `tier_is_signed` is
`bool(approver.strip())`. The procedural separation it supports is the methodology's per-tier
approver ladder, where Tier 4 reads *"Committee, CRO signs off"*; the control is that an
unsigned tier is **visibly unsigned on the gate**, not that the API refuses the signer.

**Two new verdict kinds, mirrored into the evidence vocabulary, both ALLOW in policy.**
`UnmeasurableKind.NOT_TIERED` and `UnmeasurableKind.TIER_UNSIGNED`
(`govern_use_case_gates.py:146-170`) are mirrored value-for-value into `EvidenceGapKind`
(`govern_use_case_evidence.py:187-200`), and both are `Disposition.ALLOW` in
`DEFAULT_DISPOSITIONS` (`backend/src/models/govern_use_case_promotion_policy.py:132-152`). They
are two members rather than one because the remedy differs — `NOT_TIERED` needs somebody to
**score**, `TIER_UNSIGNED` needs the right authority to **SIGN** — which is also what makes a
future `PAUSE` on one and `DENY` on the other expressible. `NOT_TIERED` is noted there as the
class most likely to be the first an operator sets to DENY, and as the one it would be
**retroactive** to set today.

**A side effect worth recording: `unscored-defaults` now has NO producer in the gate engine.**
REQ-07's all-defaults guard was its only emitter, so with REQ-07 reading the tier store
`grep -o 'UnmeasurableKind\.[A-Z_]*' backend/src/services/govern_use_case_gate_service.py | sort | uniq -c`
returns zero `UNSCORED_DEFAULTS` — measured 2026-12-01, against `read-failed` 58,
`partial-coverage` 13, `no-signal` 10, `no-population` 5, `not-requested` 4, `tier-unsigned` 2,
`not-tiered` 1, `not-applicable` 1. The member is deliberately **kept**: the evidence service
still emits it (three sites) and it still carries a promotion disposition, so deleting it would
break the vocabulary the two surfaces share. Do not describe it as a gate verdict an operator
can currently see.

**The strict reading was the operator's choice, and its consequence is stated plainly: REQ-07
now reports unmeasurable across the whole estate until tiers are actually scored.** No use case
in this account has a tier record, because until this change **there was no surface that could
score the ten factors** — the Govern tier panel is reachable only after promotion, and Plan's
Score step offered 6 dimensions and 26 sub-criteria of prioritisation input and no tiering at
all. This is not a regression: a gate reporting `met` for all of them was the thing worth
fixing, and the estate-wide `unmeasurable` is the honest state of an assessment nobody has
made yet. REQ-07 sits on the **Risk Assessed** gate, which is *not* the one gate where
promotion enforcement is on, so nothing is newly blocked by it today.

#### Evidence collection: three states, six domains, and a gap register that is the point

Six domains, each carrying the operator's clause references verbatim (`EvidenceDomain` and
`DOMAIN_CLAUSES`, `backend/src/models/govern_use_case_evidence.py:248-283`): **Purpose** 2.1 ·
**Risk** 2.2 · **Control** 2.3, 2.5-2.8, 2.11 · **Oversight** 2.3, 2.4, 2.12, 2.16 ·
**Resilience** 2.10, 2.11 · **Assurance** 2.9, 2.13-2.15. A range is deliberately **not**
expanded into its members — "expanding '2.13-2.15' into three clauses would silently assert
that the policy has three separate obligations where it states one" (`:271-275`) — and two
clauses legitimately appear in two domains each (2.3 in Control and Oversight, 2.11 in Control
and Resilience). **31 items** are catalogued (`EVIDENCE_CATALOG`, `:649-1135`), and the count
is an identity rather than a literal:
`report.total_count == len(all_evidence_specs())` is asserted at
`backend/tests/test_govern_use_case_evidence.py:1099`.

**Every item is three-state, never two: `collected` / `collectable` / `not-collectable`**
(`EvidenceStatus`, `:116-132`, whose docstring says "The three states an evidence item can be
in. NEVER two."). Two states is the defect: the platform this was ported from has only
`Collected` / `Collecting`, so "this platform cannot produce this" and "nobody has done this
yet" are one string — and the second reads as somebody's fault, which sends an operator hunting
for work that does not exist. Here `collected` means a real artifact was read in this process
and `observed` says what and from where; `collectable` means AVA holds a signal that can
produce it and has not (the read was not requested, or was denied, or found an empty
population, or the join between two readable signals has not been built); `not-collectable`
means AVA holds no signal at all and `reason` names what is missing.

**`status` is a derived property of the gap kind, not an independent field.** `status_for_kind`
(`:174-186`) maps `None → collected`, `NO_SIGNAL → not-collectable`, everything else →
`collectable`, and it has exactly one call site
(`backend/src/services/govern_use_case_evidence_service.py:1857`). The stated reason: "a
collector that could choose its own status independently of its kind is a collector that can
report a platform gap as outstanding work (or the reverse) by typo" (`:178-180`). Pinned at
`test_govern_use_case_evidence.py:615-625`.

**`EvidenceGapKind` mirrors the gate engine's `UnmeasurableKind` value-for-value and adds
exactly one member.** ~~Six shared~~ — **NINE shared as of 2026-12-01**: `no-signal`,
`not-requested`, `read-failed`, `unscored-defaults`, `partial-coverage`, `no-population`, then
`not-applicable` (added with REQ-19's wiring) and `not-tiered` / `tier-unsigned` (added with
REQ-07's rewiring) — `govern_use_case_evidence.py:156-200`, against
`backend/src/models/govern_use_case_gates.py:111-170` — plus **`join-not-wired`**, which is
still the one member that is this surface's alone. So the enum is **10** members here against
**9** there; `len(list(UnmeasurableKind))` is the predicate, and the figure has moved three
times in a week, so derive it rather than quoting this sentence. **All three of the new members
are vocabulary parity and nothing more today: no collector emits any of them.** Verified
2026-12-01 by enumerating `EvidenceGapKind.*` in
`backend/src/services/govern_use_case_evidence_service.py` — the kinds actually emitted are
`read-failed` (26), `no-population` (15), `partial-coverage` (14), `no-signal` (8),
`unscored-defaults` (3), `not-requested` (2) and `join-not-wired` (1). The Risk domain's clause
2.2 items (`EV-RSK-01` / `EV-RSK-02`) still report an absent tier record as `no-population`
(`:1008`), so the gate surface distinguishes "nobody scored it" from "nobody signed it" and the
evidence surface does **not yet**. That is a real divergence between two surfaces describing
one gap, and it is the reason the mirroring gate demands the members exist before a collector
needs them. The
mirroring is asserted rather than assumed (`test_govern_use_case_evidence.py:599-612`), but
read the assertion's reach before relying on it: it compares **values**, and it checks only
that `UnmeasurableKind - EvidenceGapKind` is empty plus that `join-not-wired` is absent from
the gate set. **It does not bound the additions**, so a second, undocumented member on
`EvidenceGapKind` would pass. One mislocated pointer found while documenting this and left to
its owner: the model docstring at `:41` says "The gates test asserts the mirroring", and it does
not — `backend/tests/test_govern_use_case_gates.py` contains **zero** references to
`EvidenceGapKind` (checked 2026-11-25); the assertion lives in the evidence test file, which
imports `UnmeasurableKind` across.

**13 wired, 2 join gaps, 16 with no signal — and the predicate matters, because three different
ones are in play and they answer 13, 15 and 16.** Counted 2026-11-25 over `static_gap_kind` on
the 31 specs:

| Domain | Items | Wired collector | `join-not-wired` | `no-signal` |
|---|---:|---:|---:|---:|
| Purpose | 6 | 3 | 1 | 2 |
| Risk | 4 | **4** | 0 | 0 |
| Control | 5 | 1 | 0 | 4 |
| Oversight | 5 | **0** | 1 | 4 |
| Resilience | 5 | 2 | 0 | 3 |
| Assurance | 6 | 3 | 0 | 3 |
| **Total** | **31** | **13** | **2** | **16** |

- **13** is `spec.static_gap_kind is None` *and* the tiering module importable — the taxonomy's
  `readable_today` predicate (`govern_use_case_evidence_service.py:1643-1645`), and the size of
  the explicit `_COLLECTORS` map at `:1503-1517`. The commonly quoted "18 gaps" is its
  complement, and it is two different kinds of gap summed (2 + 16).
- **15** is `is_wired(spec)` (`govern_use_case_evidence.py:1568-1575`), which counts a
  `join-not-wired` item as wired **deliberately**: both of its sides are readable and only the
  code joining them is missing.
- **16** is the set that is `not-collectable` at every stage — exactly the `NO_SIGNAL` items,
  since status is derived from the kind.

A fourth number, the `collected` vs `collectable` split inside the 15, has **no static value at
all**: it is a function of which reads ran, which is why the test floors it rather than pinning
it (`assert len(collected) >= 8`, `test_govern_use_case_evidence.py:727`). **Risk is the one
complete domain** — all four items read the tier record's ten factor scores, its approver and
date, the registry risk score and the autonomy level — and **Oversight has zero wired items**:
every one of its five is a gap.

**The reasons are the useful part, and they are specific.** Each lives as a named constant in
`govern_use_case_evidence.py:388-599` and reaches the wire through one collector factory
(`_c_static_gap`, `govern_use_case_evidence_service.py:1475-1495`) so "the reason published on
the wire is THE SAME STRING the taxonomy endpoint publishes". Six worth carrying here:

| Item | Kind | Why |
|---|---|---|
| `EV-CTL-02` guardrail interventions | `no-signal` | CloudWatch `AWS/Bedrock/Guardrails` carries only `GuardrailArn` + `GuardrailVersion` (plus `GuardrailPolicyType` + `Operation` for the per-policy split). No agent dimension, no use-case dimension, and the service never calls `list_tags_for_resource`, so not even the guardrail resource's own `ava:use-case-id` tag is read. The account-wide intervention total **is** measured and is deliberately not published here: dividing one account's interventions across its use cases would let one use case's traffic evidence another's control (`:424-434`) |
| `EV-CTL-03` blocked-invocation count | `no-signal` | AWS publishes no blocked-invocation series, so the count does not exist to be read — measured 2026-11-01, us-east-1: 128 metrics across four metric names, none of them `InvocationsBlocked` (`backend/src/models/govern_guardrails.py:50-60`). Deriving it by subtraction is explicitly forbidden, and the prohibition carries its consequence: that arithmetic "reported a 98.3% refusal rate on an estate with no measured refusals at all" (`govern_guardrails.py:82-92`, on `total_blocked`) |
| `EV-CTL-04` approval record | **`join-not-wired`** (was `no-signal`) | The original reason still describes the estate: `/api/v1/approval-requests` and `services/approval_policy_engine.py` were grepped for `use_case`, `use-case`, `useCase` and `scope_use_case` with **zero hits in both**, and an approval row keys on `request_id` and attributes to `resource_kind` plus an opaque per-kind `resource_id` (application / harness / memory / mcp / a2a / identity), none of which is a use case. **But the KIND in this row was stale, corrected 2026-11-30 by reading the code:** the spec carries `static_gap_kind=EvidenceGapKind.JOIN_NOT_WIRED` with `gap_reason=_APPROVAL_JOIN_NOT_COLLECTED`, and its own comment records that the `NO_SIGNAL` + `_NO_APPROVAL_JOIN` triple this row quotes is what it USED to be. Both sides are readable; the collector is what is missing. |
| `EV-OVS-03` batch evaluation results | **`join-not-wired`** (was `no-signal`) | ~~`EvalRun` keys on `deploymentId` and carries no use-case field, and the one hop that could bridge it — `Deployment.scope_use_case_id` — has 0 frontend writers and 0 rows. "The scores exist in AVA; none of them is addressable from a use case"~~ **STALE, CORRECTED 2026-11-30, and this file was the last place still publishing it.** Every clause was false: the anchor is declared **on `RunSummary`** at `backend/src/models/evaluations.py:242` (class opened at `:186`), inherited by `EvalRun` (`:247`), validated by the same `ScopeUseCaseId` coercion as `Incident`, with its write boundary at `RunCreateRequest.scope_use_case_id` (`:342`), set by a real operator control in `components/evaluation/EvaluationDetail.tsx`, and read back per use case by `EvaluationStore.runs_for_use_case` (`services/evaluation_service.py`). `Deployment.scope_use_case_id` also has a UI writer as of `b47695a6`. Re-derived at HEAD: `grep -c scope_use_case_id` over `models/evaluations.py` is **8**, `grep -c 'def runs_for_use_case'` is **1**. The correction had been written up in `components/govern/README.md` and never reached this table — the rule-4 failure CLAUDE.md's briefing contract is about, found in the wild. What remains genuinely unwired is a **collector** in `services/govern_use_case_evidence_service.py` calling the existing read, which is why the kind is `join-not-wired` and not `wired`. |
| `EV-OVS-01` traces | **`join-not-wired`** | Both halves exist and the plausible join is identity-unsafe. X-Ray carries **no agent identity at all** (AgentCore runtimes emit no X-Ray segments); the traces that do carry one are the AgentCore OTel spans, whose `agent_id` is `service.name.split('.')[0]` — the runtime **name**, not its id. Joining a name to the fleet's `agent_name` is what forced `govern_xray_service`'s own coverage read into substring matching, and a substring match on a name is not an identity: it would attribute one use case's traces to another whenever one runtime's name contains another's (`:572-584`) |
| `EV-PUR-05` default-deny attachment | **`join-not-wired`** | `iam:GetRolePolicy` for `AvaModelGovernanceDeny` is readable per role, but the enforcement service discovers its roles from Logs Insights and a fleet role sweep **without carrying the agent id alongside**, so there is no agent → role edge to hop across (`:559-570`) |

The `join-not-wired` rows are the whole reason that kind exists: a join gap is a local code
change and a product gap is not, so they go to different people and are counted apart rather
than summed into one "missing" number (the `get_evidence_taxonomy` route docstring,
`api/routes/govern_use_case_portfolio.py`). Note that no runtime collector ever emits
`join-not-wired` — every instance is static — and that a join gap resolves to
**`collectable`**, never `not-collectable`.

**THERE ARE FOUR, AND THIS SENTENCE SAID TWO UNTIL 2026-11-30.** Measured by walking
`models/govern_use_case_evidence.py` and taking the nearest enclosing spec id for each
`static_gap_kind=EvidenceGapKind.JOIN_NOT_WIRED`: **`EV-PUR-05`, `EV-CTL-04`, `EV-OVS-01`,
`EV-OVS-03`**. Two of the four were being published in the table above as `no-signal`, which
is the more pessimistic kind and sends the work to the wrong person — a product gap nobody
can close rather than a collector somebody can write. The code comment at `:383` ("Named for
the four JOIN_NOT_WIRED items") had been right the whole time; this prose and two table rows
had not. Re-derive the list rather than quoting it: the count is exactly the kind of figure
CLAUDE.md's briefing contract says goes stale with no alarm on it.

**Evidence is per lifecycle stage, and a pre-governance stage attests nothing.** Each spec
carries `first_expected_at: LifecycleStage`, keyed to the imported axis and "never to a
restated stage list or an integer index" (`:625-628`, importing `LIFECYCLE_STAGES` /
`PRE_GOVERNANCE_STAGES` / `TERMINAL_STAGES` / `position_of` from
`models/govern_use_case_lifecycle.py`). `StageExpectation` is three-valued (`:223-242`):
`expected`, `not-expected-yet` — "the member that makes an empty evidence list at a
pre-governance stage readable as 'nothing is asked yet' instead of 'nothing done'" — and
`expectation-unknown` for a terminal stage or no lifecycle record. A pre-governance stage
short-circuits **before** any position comparison (`expectation_for`, `:1174-1205`), so the
answer does not depend on an index. At response level the same distinction is published again:
`evidence_expected_at_stage` with a **mandatory** `no_evidence_expected_reason`
(`:1427-1437`), one of three canned reasons keyed `pre-governance` / `terminal` / `ungoverned`
(`:1143-1166`) — and the pre-governance one names the ported defect, where a detail view
computes a stage index against a nine-item list so a pre-governance use case yields `-1` and
every checklist row renders as not-done. Read `gap_count` and `platform_gap_count` **as a pair,
never summed**: the first counts items expected and `collectable`, the only number here that
means somebody has work to do; the second counts items expected and `not-collectable`, which
nobody closes by working harder (`govern_use_case_evidence_service.py:1936-1939`). Both exclude
anything not yet expected at the current stage, so at a pre-governance stage every gap count is
zero **by construction** rather than by luck.

**`content_sha256` is a real digest that explicitly refuses the tamper-evidence claim, and the
refusal is the load-bearing part.** `content_digest` (`:1225-1260`) hashes a canonical
`json.dumps(..., sort_keys=True, separators=(",", ":"))` over eight fields per item — id,
status, provenance, collector, source, observed, scope, expectation — so any reader can
recompute it; `test_govern_use_case_evidence.py:993-1021` rebuilds that canonical blob
independently and asserts byte equality, and `:1024-1039` asserts the digest moves when the
content does. It is `None`, never a value, when no item resolved
(`govern_use_case_evidence_service.py:1821`, "A real hash, or nothing. Never a random one").
What it establishes is that the item list was not altered between production and reading. What
it does **not** establish is tamper-evidence, because "the digest travels inside the same
unsigned document as the content it covers, so anyone who can change the items can recompute
it" (`:1240-1244`, repeated on the field description at `:1452-1458` and in the route
docstring). **Why the refusal is written down rather than assumed:** the platform this surface
was modelled on emits `crypto.getRandomValues(new Uint8Array(32))` as
`Integrity Hash (SHA-256): <64 hex chars>` under the sentence "This document is tamper-evident.
Any modification invalidates the integrity hash." It is regenerated on every render, so the
same document hashes differently twice and a modified document hashes no differently than an
unmodified one — the claim is exactly inverted, and its presence invites a reader to stop
looking for something that could detect tampering (`:61-78`). The refusal is itself gated:
`test_the_digest_field_description_refuses_the_tamper_evident_claim` (`:1052-1062`) requires
the description to contain both `NOT TAMPER-EVIDENCE` and `getRandomValues`, "or the next
author reintroduces it".

**Seven of the 31 items sit behind `include_live_signals`, off by default** — the fleet
fan-out, the control-action feed that joins to it, the account posture probe, GuardDuty, and
the AWS Artifact catalogue; Cost Explorer is never touched. With the flag off those items
report `collectable: not-requested`, which is an **unknown and not a measured absence**, so a
package read without it **understates** what has been collected rather than overstating it
(the `include_live_signals` query description on `get_evidence`,
`api/routes/govern_use_case_portfolio.py`). A denied read is unmeasured for the same
reason, and the IAM-versus-service discriminator is applied locally — this repo has already
shipped the wrong `grant-iam` remedy once, against Security Lake, for exactly that reason.

#### Dated evidence snapshots: answerability over time, and emphatically not integrity

Landed 2026-12-01. `GET /{id}/evidence` is computed on demand and, until this store, was
**never persisted** — so the question an auditor actually opens a file to ask, *"show me the
evidence package as it stood on 1 November"*, had **no answer**. There was no dated artefact to
produce, and a cold read **exceeded 300s** in measurement that day, so the package was not even
interactively obtainable at the moment somebody asked for it.

Three routes on the same router (so no `main.py` registration — a new router has **three**
registration sites there and missing the third is silent), a new model module
`backend/src/models/govern_use_case_evidence_snapshot.py`, and the store on
`GovernUseCaseEvidenceService` under its own partition key `USECASE_EVIDENCE_SNAPSHOT`.

> ### A PERSISTED SNAPSHOT IS NOT TAMPER-EVIDENCE
>
> **Persistence buys ANSWERABILITY OVER TIME, not integrity.** Three reasons, each measured
> platform-wide on 2026-12-01:
>
> 1. **There are ZERO signing primitives in `backend/src`** — no KMS `Sign`, no
>    `generate_mac`, no `prev_hash`, no hash chain, no merkle tree. The one SHA-256 in the
>    audit stack has zero callers. Nothing in this platform can attest that a stored row is
>    the row that was written.
> 2. **`content_sha256` travels inside the same UNSIGNED document as the content it covers**,
>    so anyone who can edit the stored package can recompute it. That is the concession
>    `govern_use_case_evidence.UseCaseEvidenceResponse.content_sha256` already makes about
>    itself, in the same words, and persisting the digest does not change it.
> 3. **The substrate can be altered or deleted without trace.** **CORRECTED 2026-12-07 — this
>    said point-in-time recovery 0/9.** Re-measured with `dynamodb describe_continuous_backups`
>    (boto3, region passed explicitly) over the nine names `audit_evidence_table_names()`
>    returns in `services/govern_audit_posture_service.py`: the nine AVA audit tables run
>    point-in-time recovery **1/9 in us-east-1** and **0/9 in us-east-2**, so this figure is
>    meaningless without its region — and us-east-1 is the one that matters here, because
>    `region_config.control_region()` resolves to `settings.AWS_REGION`, which the deployed
>    task definition sets to `us-east-1`. The one ENABLED table is
>    `fsi-control-plane-govern-operations`, switched on by hand out of band on 2026-12-04.
>    Deletion protection was 0/9 and is **9/9 as of 2026-12-08** (9 of 132 tables account-wide, from 0 of 132, in
>    us-east-1). Encryption is **weaker than "no CMK" implies**: `describe_table` returns no
>    `SSEDescription` at all on any of the nine, i.e. AWS-OWNED default encryption, a tier
>    below the AWS-managed key — and `grep -rn kms_key_arn --include=*.tf` over
>    `infrastructure/` returns 0 hits, so no table in the tree declares a CMK either.
>    `infrastructure/environments/dev/main.tf` *declares* `point_in_time_recovery { enabled =
>    true }` for **all nine**, not only the durable evidence table, while the live read
>    returns `DISABLED` on **eight** — and the ninth agrees with its declaration only because
>    an operator ran the API by hand, not because an apply reconciled anything.
>
>    **THIS IS THE DEFECT THE SURFACE WAS BUILT TO CATCH, CAUGHT IN ITSELF.**
>    `govern_audit_posture_service` measures PITR live from `describe_continuous_backups` and
>    so reported `1/9` correctly, while the hardcoded `0/9` strings above and in five other
>    files were served to the UI beside it — one app publishing two numbers for one fact.
>    Prefer the measured read; never restate a posture figure as a literal.
>
> The statement lives in **five places as a VALUE, not only as prose**: the module docstring,
> the `EvidenceSnapshot` class docstring, the service's store-section header, all three route
> docstrings, and — the one that matters — `integrity_note` on every response, defaulted from
> `PERSISTENCE_IS_NOT_TAMPER_EVIDENCE`. A docstring is read by the next author; a field reaches
> the screen. The artefact also names itself
> **`"AVA Use-Case Evidence Snapshot v1 (unattested)"`**, matching the standard the platform
> already set with `AuditIncidents.tsx`'s `'AVA Audit Event Export v2 (unattested)'` — the word
> is in the NAME so the limitation survives being copied into a filename or a screenshot.
>
> Gated three ways rather than asserted once: every occurrence of a forbidden claim
> (`tamper-evident`, `tamper-proof`, `immutable evidence`, `cryptographically signed`,
> `chain of custody`, `non-repudiable`, `legally admissible`, …) in the shipped source must
> carry a negation **within 60 characters** — one clause, not one paragraph, because a
> 240-character window is satisfied by any unrelated "not" nearby and would be unfailable; the
> occurrence COUNT per file is cardinality-pinned so a new sentence about tamper-evidence shows
> up in a diff; and `test_the_negation_check_can_actually_fail` drives both the honest and the
> lying shape, plus the wide-window defect, so the gate is proven failable.

**The storage shape, and why it tolerates the 31-item taxonomy changing.** The whole point of
the store is reading an **old** snapshot, so the one failure it may not have is a row that
stops parsing because the catalog moved. `EvidenceSnapshot.package` is therefore
`Dict[str, Any]` — the package exactly as serialized, **never re-validated**. A typed
`package: UseCaseEvidenceResponse` would look tidier and is the trap: that model nests **six**
`str`-Enums (`EvidenceDomain`, `EvidenceStatus`, `EvidenceGapKind`, `EvidenceScope`,
`StageExpectation`, `LifecycleStage`), and pydantic rejects an enum value it does not know — so
renaming one domain would make every stored row fail validation, `_from_snapshot_item` would
return `None`, and the rows would **vanish** from the list while being logged as "unparseable".
The surface would then answer "no snapshots exist" for a use case with a year of them, which is
the worst available shape: a believable wrong answer on the one surface whose entire purpose is
reading old artefacts.

That hazard is not hypothetical here. It is the one `UseCaseTierProposal`'s own comment records
(the strict validator *"was written, it broke a test that was RIGHT"*), and it is **live today**
on `UseCaseTierRecord`, whose `_carries_every_factor` validator means adding an eleventh factor
would make every stored tier record unparseable.

Five properties follow, and each is gated:

| property | why | gate |
|---|---|---|
| `package` is an opaque dict; no enum, item id or domain name is validated on read | a renamed domain must not empty the store | `test_a_snapshot_round_trips_after_the_taxonomy_changes`, **11 mutations** |
| no validator asserts an item count, a domain count or any item id | the strict-validator hazard above | `test_no_validator_asserts_an_item_count_a_domain_count_or_any_item_id` — an **AST walk** asserting `_not_blank` is the only validator on the class |
| the list view reads the snapshot's own flat scalar counts, never the package body | a list spanning three catalog generations renders without parsing any of them | `test_the_summary_is_built_from_the_snapshots_own_counts_and_never_from_the_package`, driven with a package that is not a package |
| `taxonomy_item_count` / `taxonomy_domain_count` / `taxonomy_fingerprint` are recorded **as captured** and are **published, never enforced** | a validator that refuses the row cannot let anyone read the fingerprint that explains it | `test_a_snapshot_from_an_older_catalog_loads_and_is_flagged_rather_than_refused` |
| `_from_snapshot_item` returns `None`, and the caller **counts** what it could not parse and publishes that count | if the tolerance is ever defeated anyway, the loss is a number rather than an empty list | `test_an_unparseable_row_is_COUNTED_and_published_and_the_good_rows_still_load` |

The 11 taxonomy mutations are applied to a **genuinely valid package body produced by the real
engine**, not to a hand-written dict, and that is load-bearing: against a minimal dict the
"the response model refuses this" half of each case passes for the wrong reason — the model
raises about a missing required field (`clauses`, `definition`, `coverage_note`) and never
reaches the mutation. The first draft of the test file did exactly that and **four of its seven
cases were vacuous**. Each case now records *where* the response model refuses it
(`domains.0.items.0.gap_kind`, `current_stage`, …) and asserts that field path appears in the
`ValidationError`; the four shapes `UseCaseEvidenceResponse` **also** tolerates (a new item id,
an extra top-level field, a changed count, a dropped domain — it has no `extra="forbid"` and no
count validator) are marked as such rather than credited with proving enum tolerance.

**The rest of the shape.** Its own partition key, asserted distinct from
`USECASE_TIER` / `USECASE_TIER_PROPOSAL` / `USECASE_ARTEFACT` / `USECASE_LIFECYCLE` — a
snapshot carries a whole evidence package and **no approver** (no `approver`, `approved`,
`signature` or `attestation` field exists on it), so a type confusion would render an unsigned
unattested document where one of those artefacts was expected. Sort key
`<uc-id>#<snapshot_id>`, so a `begins_with` Query narrows to one use case's history; the **date
is deliberately NOT in the key**, because the key is the one copy `_from_snapshot_item` cannot
ignore and a second source of truth for the date is the wrong trade on an artefact whose entire
value is its date — ordering is done in Python over `(captured_at, snapshot_id)` descending,
and the id tiebreak is load-bearing so a rendered "latest" cannot flap between page loads.
Promoted attributes are **write-only** (`_from_snapshot_item` rehydrates from `data` alone,
proven by *lying* in the promoted `captured_at` by 73 years and asserting the parse takes
`data`'s). **Append-only**, so the fallback merge is a **union** and not a replace — merging by
recency per use case would DELETE dated artefacts, which is the one thing this store may never
do. Tri-state `source` (`dynamodb` / `memory` / `unavailable`) with `live` True only for
`dynamodb` and `should_cache=lambda r: r.live`, so an unreadable read is never cached.

**`live` is about the READ, not the rows**, and on this surface the wrong reading tells an
auditor that nothing was ever captured. An empty list with `live=true` is a measured absence;
with `live=false` it is UNKNOWN. The per-snapshot fetch returns **404 only when the store
answered** — gated on `result.live`, not on `result.snapshot is None` — because a 404 on a
dated evidence artefact reads as the artefact having been **deleted**.

`earliest_captured_at` is published beside `snapshot_count` because the count cannot answer the
question the store exists for: a store holding twelve snapshots all taken this week cannot
answer "show me 1 November", and only the earliest date says so.

**One refusal on the write.** A package that resolved **zero items** is NOT stored. That is the
shape the engine returns when the registry itself was unreadable, and a dated row whose
`total_count` and `gap_count` are both 0 would sit beside real snapshots and read as an
all-clear. A **non-live but populated** package *is* stored, with `package_live=false` recorded
and said in the note — hiding it would lose the dated record of what was readable that day.
`package_live` and the response's `live` are separate claims: a durable snapshot of an
unreadable estate is a live read of a non-live package, and the 2×2 is asserted so neither can
become a copy of the other.

Everything carrying provenance is **server-stamped and refused on the body by name** — the
date, the actor, the id, the digest, the taxonomy fingerprint and the package itself
(`CLIENT_SUPPLIED_PROVENANCE_KEYS`, eight entries, cardinality-pinned and each asserted to be a
real field on the stored artefact). `include_live_signals` is recorded on the row because it
changes what the package **means**, not merely what it cost: with it off, the items behind the
five slow reads report `not-requested`, so such a snapshot **understates** what had been
collected and comparing it against one taken with the flag would read a different question as a
change in the estate.

**Gates:** `backend/tests/test_govern_use_case_evidence_snapshot.py` — **117 passed**,
`PYTEST_EXIT=0` echoed. Mutation harness at
`platform/control_plane/.scratch_mutate_evidence_snapshot.py` (gitignored, so not in a clone):
grades on the parsed pytest summary line rather than a return code, treats a missing anchor as a
**SURVIVOR**, asserts exactly-once anchors in `preflight()` before writing anything, and
restores in a `finally` with binary I/O and an md5 compare.

#### The effective approver: the tier sets seniority, the stage sets competence

Landed 2026-11-25 (`2e8dc575`). **Two approver maps existed in this module on different axes
and nothing reconciled them**, which is the whole reason this is a module of its own
(`backend/src/models/govern_use_case_approver.py`):

* the ported gate table names an approver **per TRANSITION** — CRO at Risk Assessed, Security
  Team at Threat Modeled, MRM Committee at Reviewed *and* Deployed, AI Governance Committee at
  Approved, Platform Engineering at Onboarding, and `None` on the other two. It encodes
  **competence**: Security Team signs a threat model because they are the people who can read
  one.
* the tiering methodology names one **per TIER** — Business owner at Tier 1 up to "Committee,
  CRO signs off" at Tier 4. It encodes **seniority**: how consequential the system is.

Both obvious resolutions are wrong. Replace the stage's with the tier's and Security Team
stops signing threat models; keep the stage's and a Tier 4 payment agent is signed off by
Platform Engineering at Onboarding, because that is what the ported table happened to say. So
`resolve_approver` takes **the more senior on a stated ladder, publishes both, and says which
map won and why**. `APPROVER_SENIORITY` is a module-level tuple rather than logic because the
operator's own note asks for calibration ("calibrate factors, tiers and controls to your risk
appetite and policy"), and who outranks whom is part of that.

Four refusals carry the honesty, each with a runnable assertion in
`backend/tests/test_govern_use_case_approver.py`:

| Refusal | Why | Pinned by |
|---|---|---|
| An unranked body is **not** a junior one — `_rank` returns `None`, never 0 | A renamed committee would otherwise be quietly outranked by "Business owner" and the escalation would run backwards | `test_an_unrankable_body_is_ambiguous_and_never_silently_outranked` |
| No approver is ever defaulted to a name | Four of the eight transitions auto-advance and name none; an approver invented to fill a field is a signature nobody gave | `test_neither_map_naming_an_approver_yields_none_not_a_default` |
| Case-folding only through an explicit map, never a blanket `.lower()` | "AI Governance Committee" and "AI governance committee" are one body; "MRM Committee" is a different one at a similar level, and merging them makes one signature stand in for another | `test_canonicalisation_folds_only_the_named_collision` |
| An **unsigned** tier escalates only as `advisory` | A computed tier is a prediction; a recorded one is a decision somebody signed. The platform may suggest a more senior sign-off but must not manufacture the obligation | `test_an_escalation_from_an_UNSIGNED_tier_is_advisory` |

**`test_every_body_either_map_names_is_on_the_ladder` is the accounting identity**, and it
earned its place immediately: it caught `CRO` missing from the ladder, which would have made
every transition out of Risk Assessed resolve as AMBIGUOUS with no approver chosen. That is
the ambiguous arm working as designed — an unranked body is deliberately not treated as a
junior one — so the omission surfaced as a refusal to choose rather than a silent demotion.

**At the seam** (`govern_use_case_gate_service.py`, published as `effective_approver` on
`UseCaseReadinessResponse`): the **computed tier is deliberately not used**. Every use case in
this estate carries default factor scores, which is why `_eval_risk_tier` already refuses to
read `risk_score` 9 as an assigned tier; escalating a sign-off off a default form would
manufacture a committee obligation from data nobody entered. An untiered use case therefore
resolves to the stage's approver **with a stated reason**, and `effective_approver` is null
**only** when the tier store could not be read — a different answer from "no tier is
recorded", and one that must not collapse into it. An unrecognised snapshot shape is likewise
an unknown, never an empty store. The store is read **once per request** via
`all_tier_records()`.

Rendered on `portfolio/UseCaseApprovals.tsx` (`ApproverLine`), where an advisory escalation
reads as a recommendation and an unreadable tier store says so rather than showing the stage's
answer as the reconciled one.

#### The revalidation cadence: when the tier says to look again

Landed 2026-11-25 (`5eb25931`). The methodology says the tier sets the revalidation cadence,
and the tier table carried it as a **phrase** — "Owner, annually", "Independent, 6-monthly". A
phrase cannot answer the question a cadence exists to answer, so nothing could say whether a
live, tiered system was overdue.

`_REVALIDATION_PARTS` is now `(reviewer, interval_months)` and **the operator's prose is
derived from it**, not stored beside it. The obvious alternative — a parallel dict of
intervals — is the duplicated-registry shape this document records elsewhere: two copies with
nothing making them agree, so a calibration edit to one leaves the other stating a different
cadence. `test_the_derived_prose_is_byte_identical_to_the_operators_table` pins all four
strings verbatim, because a derivation that **rewords** the table is its own defect — the
operator must read the same words on their methodology and on screen.

`revalidation` on the tier response joins the cadence to the lifecycle history:

* **The anchor is the most recent entry into Revalidated, else the FIRST entry into
  Deployed.** Deployed ↔ Revalidated is a cycle, so a use case round the loop three times
  measures from the third pass. With no revalidation yet the clock starts when the system went
  live — and from the *first* Deployed entry, because a later one is not a revalidation and
  measuring from it would silently grant a fresh full interval.
* **`add_months` is calendar arithmetic, not `timedelta(days=months * 30)`.** A 30-day month
  puts a 12-month cadence five days early every year, quietly turning an annual control into a
  360-day one and making a use case read overdue before it is. The day is clamped to the
  target month's length: 31 August plus six months has no 31 February, and a naive
  `replace(month=...)` raises on exactly the dates most likely to be a real deployment date.
* **Every unknown is named and none defaults to `current`.** An untiered use case, one never
  deployed, an unreadable lifecycle store, an absent lifecycle service and an invalid anchor
  give five *different* reasons, because the causes need different fixes — and a governance
  dashboard reporting a portfolio as up to date because it could not read anything is worse
  than one reporting nothing. `days_remaining` is null rather than 0 on every unknown arm; 0
  reads as "due today".
* **Only the recorded tier sets a cadence**, for the same reason the approver resolution
  refuses the computed one.

**REQ-28 IS NOW WIRED, AND THIS BLOCK IS HALF OF HOW — corrected 2026-11-30.** This passage
read "This is deliberately not wired into REQ-28", and the distinction it drew is still exactly
right while the conclusion is no longer: the *schedule* is not the requirement, and reading the
history's entry into Revalidated to answer it would indeed be circular, since that is the
outcome the gate is deciding.

What changed is that REQ-28's other recorded blocker — "the EVALUATION is still unaddressable
from a use case, for the reason REQ-13 gives" — went stale when REQ-13 was wired.
`EvalRun.scope_use_case_id` exists and `EvaluationStore.runs_for_use_case` reads it, so the
evaluation is addressable. The evaluator joins the two:

* `revalidation.anchored_at` from this block supplies the **clock origin** — the last
  confirmation of fitness, which `revalidation_anchor` takes from the most recent entry into
  Revalidated else the FIRST entry into Deployed.
* an evaluation run's own date supplies the **evidence**, from a different store.

**That is not the circularity the old sentence forbade, and the distinction is the whole
judgement.** REQ-28 to REQ-31 sit on the **Deployed** gate (see `STAGES_WITHOUT_A_GATE`:
Revalidated is a cycle with no gate of its own), so the gate is evaluated while the use case is
still at Deployed and the decision is whether it may enter Revalidated. The anchor is therefore
necessarily a *past* confirmation. It is used as a clock origin, never as a verdict — a gate
that read the Revalidated entry would pass because somebody had already moved the stage it
exists to authorise, which is the `source_defect` REQ-28 records about the platform this table
came from.

A schedule says when a re-check is **due**; REQ-28 says whether one **happened**. Both are
published and neither substitutes for the other.

#### The tier on the board, and the two numbers that are not the same number

Landed 2026-11-25 (`79159e39`). `UseCasePortfolioRow` gains `risk_tier`, `risk_tier_label`,
`tier_is_signed`, `revalidation_status`, `revalidation_due_at` and `tier_coverage`, from **one
cached read for the whole board** rather than one per row — `all_tier_records()` returns every
record in a single query, and a per-row `get_tier` would additionally *compute* a tier per row,
which this surface refuses.

**The two numbers on one row are the only real hazard here.** `risk_score` is Plan's 1-25
arithmetic over 26 sub-scores and reads 9 for every use case in this estate because nothing has
been scored. `risk_tier` is Govern's 1-4 assignment under the operator's methodology and exists
only when somebody **recorded** one. A surface rendering them as two views of one judgement is
wrong; "risk 9 / Tier 1" is wrong twice, because the 9 is a default and the Tier 1 would be
invented. A null tier is **never** coerced to Tier 1 — an unassessed use case is not a low-risk
one, and defaulting it hands it the lightest control set on the strength of an empty form.

**Three absent states, not two**, and the middle pair is the one that matters:

| State | `risk_tier` | `revalidation_status` | What it means |
|---|---|---|---|
| store unreadable / unwired / unrecognised | null | **null** — nothing was computed | `tier_coverage.complete` is false and its note says which |
| store answered, no record | null | `unknown` (a real answer) | Genuinely not tiered |
| record exists | 1-4 | `current` / `due-soon` / `overdue` / `unknown` | The full answer |

Both of the first two render as an empty tier cell, and conflating them turns an outage into a
claim that nobody has tiered anything.

**What the absence of a revalidation chip means is the design, and the first version got it
wrong.** `portfolio/UseCasePipeline.tsx` rendered nothing for both `current` and `unknown`, so
empty space asserted "nothing to act on" for a use case whose state could not be determined —
the same conflation the backend refuses three times over, reintroduced in the one place an
operator looks. `unknown` now gets its own chip, suppressed only when the tier chip beside it
already reads "not tiered", which *is* the reason for the unknown. Absence now means exactly
one thing.

Two defects fixed alongside, both worth recording as shapes:

* **A tier written to the in-memory fallback was invisible to the very next read in the same
  process.** `get_tier` short-circuited on `source == "unavailable"` and discarded the record
  it had fetched one line earlier, so POST returned `recorded_tier: 3` and the immediate GET
  returned null while `snapshot.records` held the row the whole time. This is precisely what
  `_load_all`'s merge comment says it exists to prevent; the merge was working and the
  short-circuit threw its result away. The arm now serves the held record with `live=False` and
  a note saying it is **real** and **not durable**.
* **`UseCasePlanJoin` carried no `scoring_is_default`**, so the board published the unscored
  qualifier and the detail page did not — the same use case read "not assessed" on its pipeline
  card and a bold 9 with "Self-assessed CONDITIONAL GO" on its own page. One fact published on
  one of two surfaces is worse than publishing it on neither, because a reader learns to trust
  the surface that is wrong. The guard covers the **verdict** too: `go_no_go` comes from the
  same untouched form, and it is the sentence a reader actually believes.
  `test_the_board_and_the_detail_agree_about_whether_a_use_case_was_scored` is the identity
  that should have caught it at source.

#### Control posture: are the tier's required controls actually there

Landed 2026-11-25 (`41539303` engine, `9802865e` panel) as
`GET /{id}/control-posture`, rendered by `portfolio/UseCaseControlPosturePanel.tsx`. The
tiering engine answered "what controls does this tier require"; nothing answered "are they
there".

**THE ARITHMETIC IS THE DELIVERABLE, NOT THE SIGNALS**, because the platform this methodology
came from already answered this question with a `securityPct` that **reached 300%**. The
mechanism is easy to reproduce: it summed a CUMULATIVE set against a REPLACE set and divided
by a denominator belonging to neither. This methodology's two kinds of dimension are not
commensurable - a Tier 4 use case owes **sixteen** separate accumulated policy and testing
items, and exactly **one** approver, one oversight model and one cadence. So:

| Property | How it is enforced |
|---|---|
| The two kinds are never summed | Separate `ControlBlock`s; **no combined field exists** on the response, and `NO_COMBINED_PERCENTAGE` documents the absence so the next author does not add one |
| Percentages are over the OBSERVED subset | `in_place / (in_place + not_in_place)`; an unobservable control is excluded from **both** sides, as `readiness_pct` excludes unmeasurable requirements |
| Nothing observable publishes NULL, never 0% | A model validator refuses a percentage over an empty denominator - 0 of 0 is not 0% |
| The counts partition the observations | A model validator: `in_place + not_in_place + not_observable == total` per block, plus a check that the two blocks share no item, since any consumer that adds them would double-count |
| An observed verdict owes its signal | A model validator, so no observer can skip it. An `IN_PLACE` with no named signal is indistinguishable from an assumption |

**A COVERAGE FIGURE IS REQUIRED BESIDE THE SCORE, and finding out why was the most useful
thing in the build.** `pct_of_observed` reads **100.0** on a Tier 4 use case off a denominator
of ONE out of sixteen. That is honest and it is a catastrophic chip: "100%" beside a critical
system with fifteen unobserved obligations is the worst thing this surface could render.
`coverage_pct` is therefore not optional, the `basis` prose leads with it, and the panel makes
coverage the large number and the score the small one.

**Three of nineteen obligations are observable today, and that is the headline rather than a
footnote** - the revalidation cadence, the approver's seniority against the tier's floor, and
whether an approval was recorded at all. Two judgement calls inside those three:

- `due-soon` is **IN_PLACE**, not a failure. The control IS the cadence, so a review that has
  not yet fallen due is compliance; treating the warning band as a breach would fail every
  use case for a month a year.
- The approver control compares **SENIORITY**, not equality, on the same `APPROVER_SENIORITY`
  ladder the effective-approver resolution uses. A Tier 3 use case signed by the CRO satisfies
  its requirement, because the requirement is a FLOOR - an equality test would invert the
  control.

The catalogue is **TOTAL over `effective_controls` in both directions**
(`test_the_catalogue_is_total_over_every_tier`), so an item the operator adds to the tier
table and nobody adds here fails a test rather than vanishing from the posture. Each
unobservable control carries `(why, remedy)` as **data** rather than prose: eleven have a
stated route to observability, and five are honestly marked `remedy=None`, meaning nothing in
AWS would answer them because they are organisational. `applies=false` arrives with **NULL
blocks, never empty ones** - an empty block reads as "this tier requires no controls", false
for every tier, and the control set is never defaulted to Tier 1's for an untiered use case.

**Gates:** 25 passed in the new suite, 520 across it plus tiering/gates/evidence/approver/
lifecycle and the census, threadpool, app-start and sync-handler gates, `PYTEST_EXIT=0`;
**28/28** mutations on the engine and **15/15** on the panel, 0 survivors, md5 verified. The
route census moved 675/732 -> **676/733**, re-measured independently by an AST walk before
the prose was edited, with all four of `threadpool.py`'s sub-figures updated - they sit
outside that gate's phrase match and have gone stale twice before for exactly that reason.

> **A REGEX THAT CANNOT FIRE READS EXACTLY LIKE A DEFENCE**, and this was the sharpest gate
> defect of the day. `/cumulative\.in_place\s*\+\s*\w*replace/`, meant to forbid a combined
> figure, survived a real combined figure - `\w` does not cross the `.` in `posture.replace`,
> so it could never have matched. Rebuilt with `new RegExp` inside a template literal it then
> threw `Invalid regular expression: Nothing to repeat`, the backslashes having been consumed
> by the interpolation layer. Both versions looked like they were checking something. The
> assertion now strips whitespace and does plain substring checks, which no escaping layer can
> eat - plus a check that the stripping happened, since otherwise it is vacuous. Beside it, the
> sibling-occurrence hole appeared **five times today** across these commits: an assertion on
> a field name satisfied by a second read of that field elsewhere in the file. Count the
> matches.

**Gates for all three, measured 2026-11-25 with every exit code echoed.** Backend from
`platform/control_plane/backend` with `venv312/Scripts/python.exe -m pytest … -p no:randomly`:
**124** passed in `test_govern_use_case_lifecycle.py`, **94** in `test_govern_use_case_tiering.py`,
**84** in `test_govern_use_case_gates.py`, **17** in `test_govern_use_case_approver.py`, all
`PYTEST_EXIT=0`. Frontend from `platform/control_plane/frontend` — **never the repo root**, where
the default glob takes the whole monorepo and fabricates failures: `TSC_EXIT=0` with 0
`error TS`, and `179 files / 4968 tests / 0 failed` with `VITEST_EXIT=0`.

**Unlike the two engines above, these have harnesses in the tree** and the scores are
reproducible rather than cited: `.scratch_mutate_approver.py` **13/13**,
`.scratch_mutate_gate_approver_wiring.py` **11/11**, `.scratch_mutate_revalidation.py`
**18/18**, `.scratch_mutate_board_tier.py` **14/14**, and in the frontend
`.scratch_mutate_approver_line.py` **10/10** and `.scratch_mutate_pipeline_tier.py` **13/13** —
0 survivors each, md5-verified with no residue. They are untracked `.scratch_*` files per this
repo's convention, so **re-run them rather than quoting these numbers**; that is the same
caveat the engines above carry, with the difference that here the script exists.

> **Five of my own gates were defective and every one was found by mutation, not inspection.**
> Four were the same shape — an assertion satisfied by a **sibling occurrence** of the same
> text: `toContain('eff.stage_approver')` survived deleting the render because a guard above it
> reads the same field, and `/row\.risk_tier === null/` survived disabling the tier guard
> because a second component compares the same field. The fifth is worse and worth knowing
> separately: **a source-text gate is blind to reachability.** Replacing a guard with an
> unconditional `return null` made a whole arm dead code while every string assertion still
> matched the now-unreachable JSX. Count matches, pin whole constructs, and choose a fixture
> that actually crosses the branch — the board's own cadence test used a Tier 3 record, whose
> cadence is the same 12 months as Tier 1, so hard-coding Tier 1's cadence was undetectable
> until a Tier 4 row crossed it.

#### The governance artefact store: a record, and what a record is worth

Landed 2026-11-25. The third store on the Use Case Portfolio router, beside the lifecycle
(`pk = USECASE_LIFECYCLE`) and tier (`USECASE_TIER`) rows in the same existing operations
table, under `PK_USE_CASE_ARTEFACT`. No new table, for the reason those two record at length:
the live `fsi-control-plane-*` tables are declared inline with pk/sk and no indexes, while the
Terraform module carrying the scope GSIs is instantiated under a name prefix the backend does
not read, so a new table means a Terraform change and a deploy before one row can be written.

**It exists because four approval-gate requirements had nothing to join.** Every other
unmeasurable row on that 31-requirement table has two readable sides; REQ-10 (threat model),
REQ-11 (architecture documented), REQ-12 (dependencies mapped) and REQ-27 (drift baseline set)
had none, and the blockers they used to record said so — *"No threat-model artefact store keyed
by use case exists in AVA"*, *"AVA holds no drift baseline"*. The **Threat Modeled** stage gate
was 0-wired, so a use case parked there was blocked with nothing actionable.

**All four are now wired to this store, and Threat Modeled was the last 0-wired stage.**
Re-derived 2026-11-25 by importing `GATE_REQUIREMENTS` and counting specs whose `signal` is not
`unmeasurable:no-ava-signal`: ~~**23 of 31 wired, up from 19** — Submitted 5/6, Risk Assessed
2/3, **Threat Modeled 3/3**, Evaluated 3/4, Reviewed 1/3, Approved 2/3, **Onboarding 5/5**
(REQ-27 sits on that gate), Deployed 2/4~~ — superseded. ~~**RE-DERIVED 2026-11-30 by the same
method: 27 of 31 wired.** Submitted 6/6, Risk Assessed 2/3 (REQ-09), **Threat Modeled 3/3**,
Evaluated 3/4 (REQ-15), Reviewed 2/3 (REQ-19), **Approved 3/3**, **Onboarding 5/5**,
Deployed 3/4 (REQ-31). Four rows moved since the 23: Submitted on REQ-05, Approved on REQ-22,
Deployed on REQ-28, Reviewed on REQ-18.~~ — **superseded again. RE-DERIVED 2026-12-01 by the
same method, iterating `GATE_REQUIREMENTS` per stage rather than adjusting the previous line
arithmetically: 28 of 31 wired.** Submitted 6/6, Risk Assessed 2/3 (REQ-09),
**Threat Modeled 3/3**, Evaluated 3/4 (REQ-15), **Reviewed 3/3**, **Approved 3/3**,
**Onboarding 5/5**, Deployed 3/4 (REQ-31). One row moved since the 27: **Reviewed, on REQ-19
`fair_lending`**. So every one of the eight gates carries at least one requirement an operator
can act on, and **six of the eight are fully wired**.

**NOTE WHAT DID *NOT* MOVE THE COUNT, because it is the more significant change of the two.**
REQ-07 was rewired on 2026-12-01 from `SIGNAL_PLAN_SCORES` to the tier store, and the total is
unaffected — it was wired before and it is wired now. The count measures whether a requirement
has *a* signal, never whether it has the RIGHT one, and REQ-07 is the proof that those are
different questions: a requirement named "Risk tier assigned" spent its whole life counted as
wired while reading a 1-25 prioritisation composite and never consulting the tier store at all.
**So this metric cannot detect the defect class it most looks like it is measuring.** See the
REQ-07 subsection below.

**Do not quote that line either — re-derive it.** The count has been restated at 19, 23, 24, 25,
26, 27 and 28 inside seven days, and each restatement was correct when written. The predicate is
the durable thing:

```
python -c "import sys; sys.path.insert(0,'src')
from models.govern_use_case_gates import GATE_REQUIREMENTS, SIGNAL_NONE
for stage, gate in GATE_REQUIREMENTS.items():
    reqs = gate.requirements
    print(stage.value, sum(1 for s in reqs if s.signal != SIGNAL_NONE), '/', len(reqs))"
```

**Three of the four remaining are MEANT to stay unwired** — REQ-15 `bias_score` (measures bias
absence on 0-100 and cannot answer a disparate-impact ratio; its 0.2 threshold passes every
possible value, so wiring it converts an ungraded control into a permanent pass), REQ-19
`fair_lending` and REQ-31 `drift_ok` (no drift measurement exists; the SLA engine measures
latency and error rate, neither of which is model drift).

**REQ-19's reason here was HALF STALE and is corrected 2026-12-01.** This read "blocked by
REQ-15 and by an unmeasurable framework mapping". The framework-mapping half is **false**:
REQ-08 is wired (confirm by the predicate above — the unwired set is exactly REQ-09, REQ-15,
REQ-19, REQ-31), so **applicability IS determinable** and only the TEST half, which needs
REQ-15, is permanently unreadable. It can still never be `met`, so the stay-unwired conclusion
holds — but the reason given for it was wrong, and the wrong reason is the more dangerous
artefact, because it argues that a *determinable* fact is unmeasurable. REQ-19 is partially
wireable into three distinguishable arms, **none of them `met`**, and the valuable arm is
"subject to fair-lending law and AVA cannot evidence the analysis". **Wiring it is an open
operator decision, not a defect** — it changes what the platform says about a regulatory
obligation.

**The five open operator decisions in this area are consolidated in
[`govern-use-case-portfolio-open-decisions.md`](./govern-use-case-portfolio-open-decisions.md)**
— promotion readiness enforcement, REQ-19's three-arm wiring, runtime tagging, the
deployment-to-use-case mapping, and the stale `origin/main` sha in `CLAUDE.md`. Each carries
its measured argument and the predicate that derives it. That file also separates the three
items that need an operator **action** (a credential refresh, a redeploy) from the ones that
need a **decision**, because conflating the two makes the list look more contentious than it
is.

### A wired spec's declared threshold must be the one its evaluator enforces

`test_a_wired_specs_declared_threshold_is_the_one_its_evaluator_enforces` holds a structural
invariant worth knowing about before you add a requirement: a spec's `threshold` is PUBLISHED
on the readiness response, so an evaluator that enforces a different number makes the platform
state one control and apply another with nothing saying so. The gate requires every wired
threshold-declaring spec to either compare against `spec.threshold` or carry an argued
exemption, and it checks the exemption list in both directions so a waiver cannot outlive its
reason.

Two exemptions exist today, both argued rather than waived. **REQ-18 `evidence_complete`,
threshold=5** — the source platform's `anchored_item_count >= 5` is deliberately refused,
because five of anything satisfies it and the five wrong things satisfy it identically;
COMPLETE means every control of every in-scope framework carries anchored, unexpired, measured
evidence. **REQ-30 `no_incidents`, threshold=0** — enforced equivalently rather than read, via
`if active: return _unmet(...)`.

The detector asks whether the threshold is **compared against**, not whether it is mentioned.
That distinction is the gate, not a detail: `_eval_eval_score` interpolates `spec.threshold`
into its operator-facing observed string, so a mention check scores a hardcoded comparison as
enforcement — which is precisely the REQ-14 defect this gate exists to catch. The first version
of the gate had that blind spot and a mutation found it.

**The fourth, REQ-09, is also not honestly closable — and its recorded reason was WRONG about
why, which is now CORRECTED (2026-11-30).** The reason claimed "nothing in AVA enumerates the
controls a tier demands for one use case". `effective_controls(tier) → TierControlSet` does
exactly that, cumulatively, and this very gate engine already calls it for approver resolution.
What genuinely does not exist is a RECORD that somebody identified those controls for a given
use case: `GovernUseCaseControlPostureService.get_posture` derives on every read and persists
nothing (measured: zero `put_item`, zero `update_item`).

**So the tempting wiring reproduces REQ-09's own `source_defect` one step removed** — the source
checked `bool(uc.get('risk'))` ("identified because a tier exists"); wiring to
`effective_controls` would be "identified because the tier table has rows", which passes every
Tier 3 use case identically, forever, including one nobody has looked at. It is harder to spot
than the original precisely because `TierControlSet` is a real structured answer rather than a
bare boolean — and the spec's own note that REQ-09 "is the only one of the nine that reads a
real field, which is what makes it the easiest to port by accident" applies to that port too.
**Pinned** by `assert "security_requirements" not in wired` with that reason, in the same shape
as REQ-15's long-standing pin.

~~**So 27 of 31 is where the count stands, and THREE of the four remaining can never be wired
without converting an ungraded control into a permanent pass.**~~ **28 of 31 as of 2026-12-01
(REQ-19 wired), and ALL THREE remaining are the permanent ones** — REQ-09, REQ-15, REQ-31. A
reader watching this number should not read it as approaching a state where naive promotion
enforcement becomes safe: the remainder is no longer a backlog, it is the set that cannot be
closed without converting an ungraded control into a permanent pass.

**The ceiling is NOT 27, and an earlier draft of this paragraph said it was.** REQ-19's own
reason claims "both halves are unreadable: applicability needs the framework mapping (REQ-08,
unmeasurable) and the test needs a bias measurement (REQ-15, unmeasurable)" — and **REQ-08 is
wired**, so applicability IS determinable. Only the TEST half is permanently unreadable. REQ-19
can therefore be partly wired, to distinguish three states it currently collapses into one
blanket `unmeasurable`:

* frameworks not declared → UNMET, nobody answered
* declared, none of them fair-lending → `not-requested`, no analysis is required
* declared, including ECOA/FCRA/FHA/HMDA → `no-signal`, the analysis **IS required** and AVA
  has no bias measurement that can evidence it

That third arm is the valuable one — it names the use cases genuinely subject to fair-lending
law whose analysis AVA cannot evidence, which today are indistinguishable from the ones that are
not subject to it. **It must never report `met`:** "not applicable" as a pass is precisely the
arm REQ-19's `source_defect` condemns, and getting it wrong means telling a lender its model
needs no fair-lending analysis. So both non-applicable arms stay `unmeasurable` with different
KINDS.

This was the fourth `unmeasurable_reason` found stale in four iterations, and it was found by
scoping the gate meant to catch that class. **Its stale clause is now corrected and the gate is
built** — see below.

### `unmeasurable_reason` is a PUBLISHED claim, and four of them went stale in four days

| requirement | the clause | why it was false |
|---|---|---|
| REQ-28 | "…for the reason **REQ-13** gives" | REQ-13 had been wired |
| REQ-18 | "…carries no use-case field" | `EvidenceItem.scope_use_case_id` exists |
| REQ-09 | "**Nothing** in AVA enumerates the controls a tier demands" | `effective_controls` does |
| REQ-19 | "…(**REQ-08**, unmeasurable)" | REQ-08 had been wired |

**These are not comments — they are published** on the readiness response as the reason a
requirement cannot be measured, so an operator reads them as the platform's current state. And
they are self-fulfilling: a reason saying "there is nothing to read" is exactly what stops the
next author looking. REQ-28 sat unwired behind a sentence that had been false for days.

The structural cause is that a reason naming another requirement has a **dependency** and
nothing linked the two. When REQ-13 was wired, nothing asked which other requirements cited
REQ-13's gap as their blocker.

A general staleness detector is not buildable — most of these clauses are prose about stores and
fields. **The REQ-id citation is the one machine-checkable case, and it covers two of the four.**
`test_no_unmeasurable_reason_cites_a_WIRED_requirement_as_its_blocker` was written RED against
REQ-19's live claim. Three properties make it more than a spot check:

* **It is scoped to `unmeasurable_reason`, deliberately not `source_defect`.** Two
  `source_defect`s cite siblings (REQ-09→REQ-07, REQ-12→REQ-11) as permanent structural
  statements about the source platform's bug, not dependencies. Widening the rule produces two
  false positives on day one and gets the test deleted — which is how a correct rule dies of
  over-reach. That scoping is itself mutation-tested.
* **A supporting invariant makes it non-vacuous**: wired ⟺ no reason, unwired ⟺ has reason
  (measured true for all 31). Without it, "no wired requirement is cited" could be satisfied by
  wired requirements simply having no reasons.
* **The extraction is ONE shared helper.** The pattern was originally written out twice, and a
  mutation breaking the gate's copy survived because the guard checked its own intact copy. A
  guard that does not share its population with the thing it guards is not a guard. `govern_use_case_gates.py` holds the four `signal` strings
and nothing else from this work: it is the serialization point several workstreams edit, so the
store defines the signals and the gate table decides what to do about them.

**WHAT A `recorded` VERDICT IS WORTH, because these four grade an ATTESTATION and not an
inspection.** `recorded` means a named person stated on a dated record that the artefact exists.
It does **not** mean the threat model is complete, that it follows MAESTRO or STRIDE, that anyone
reviewed it, or that it covers the system as currently deployed; it does **not** mean the
architecture document is accurate, current, or that it matches what is deployed — AVA can see
the deployed fleet by resource tag and this record by its own store, and **nothing compares the
two**; it does **not** mean the dependency map is complete or that it agrees with
`/govern/model-dependencies`, which is MODEL-scoped and which nothing here reads or joins; and it
does **not** mean drift detection is running or that any comparison has been made against the
baseline — a baseline is an input to a control, not the control. Each kind carries that sentence
in a required `what_a_record_does_not_prove` field published beside the tick, so **"verified",
"validated", "checked" and "measured" are all the wrong words for these four rows.** `method` and
`reviewed_by` are DECLARED by whoever typed them and are checked against nothing.

**Deliberately still not wired, and not closed by the above.** REQ-31 (drift within threshold) —
a captured baseline is an artefact somebody records; drift measured *against* it is a computation
AVA does not perform, so a green REQ-27 beside an unmeasurable REQ-31 is the correct reading, not
an inconsistency. REQ-15 (`bias_score`) also stays unwired: it is not the disparate-impact ratio
the requirement asks for.

**Three endpoints** (`backend/src/api/routes/govern_use_case_portfolio.py`, prefix
`/api/v1/govern/use-case-portfolio`):

| Method + path | Role | What it answers |
|---|---|---|
| `GET /artefacts/kinds` | VIEWER | The four kinds, each naming the requirement it answers and quoting that requirement's `source_defect` — what the ported platform did instead — plus the evidence ladder, the digest claim and the supersession rule. It used to quote the requirement's `unmeasurable_reason`; all four are wired now, so the gate table records no blocker left to quote, and `source_defect` is the durable target because it stays true permanently |
| `GET /{id}/artefacts` | VIEWER | Always four signals, each `recorded` / `absent` / `unknown`, each with `claim` and `does_not_claim`. The gate grades `recorded` **met**, `absent` **UNMET** (a measured absence somebody has to close) and `unknown` **UNMEASURABLE** (the store could not be read, or the anchor was malformed) — never collapsed, because collapsing them would report a use case as having no threat model whenever the store is unreadable |
| `POST /{id}/artefacts` | **OPERATOR** | Records one artefact. Append-only; the server derives the id, date, strength, digest and `supersedes` |

No DELETE and no PUT — the append-only rule's structural half at the route layer.

**A RECORD IS NOT THE ARTEFACT.** `evidence_strength` is a three-rung ladder derived from
`reference_kind`, and the top rung is still not "verified": `asserted` is a document name with
no locator, `referenced` is a URL or `s3://` locator **AVA has not resolved**, `held` means the
text is in the store with a recomputable SHA-256. Nothing claims the artefact is adequate,
follows MAESTRO or STRIDE, was reviewed, or describes the system as deployed — `method` and
`reviewed_by` are published as DECLARED. `reference_kind` is required rather than inferred,
because inferring it would promote a typed document name beginning `s3://` a rung up the ladder
by its spelling.

**The digest makes one narrow claim, and the narrowness is the point.** A real SHA-256 over the
stored text, recomputable by any reader from the same response, establishing **only** that the
text has not changed since recording. **Not** tamper-evidence: it travels in the same unsigned
record as the content. The screen label is "Content SHA-256", never "integrity hash" — this
platform once published `crypto.getRandomValues()` under *"Integrity Hash (SHA-256)"* with the
claim *"this document is tamper-evident"*, and that value authenticated nothing. A pointer
record carries no digest at all, since nothing was fetched to hash.

**Supersession, stated as a decision.** Append-only: re-recording a kind creates a new record
superseding the previous one, which keeps its author, date and digest. A gate reads the
**current** record alone, so superseding does not accumulate credit, and it can never make a met
requirement unmet. There is **no retraction path** — an artefact recorded against the wrong use
case stays `recorded`, visibly and attributably. That trade is deliberate: an unaudited vanish
is worse than a visible mistake. Freshness is **published, not judged** — `age_days` rides on
every signal so a gate can apply a staleness policy, and the store defines none, because the
threshold is a policy number.

**The merge rule differs from its two siblings and had to.** They hold one row per use case and
merge by recency; this one is append-only, so a union keyed on `artefact_id` is correct and
recency-per-use-case would **delete** records (a fallback threat model and a stored architecture
record for one use case are both real). The property both rules preserve is the same: a failed
durable write stays visible to the process that made it.

**The UI writer shipped in the same change, and that is not optional.**
`portfolio/UseCaseArtefactPanel.tsx`, mounted in `UseCaseDetail.tsx` between the control-posture
panel and the evidence package, OPERATOR-gated through `roleGate`. A field with no frontend path
that sets it is never populated by the product: `BusinessCase.scope_use_case_id` is validated,
has a backend writer, and no screen sets it — which is precisely why REQ-05 is unmeasurable.

**Gates, exit codes echoed:** `tests/test_govern_use_case_artefacts.py` **81 passed**,
`PYTEST_EXIT=0`; `src/tests/test_use_case_artefact_honesty.test.ts` **37 passed**,
`VITEST_EXIT=0`; `tsc` `TSC_EXIT=0` with 0 `error TS` lines counted.

---

## Additional Modules (Add-ons)

### Risk Management
**Route:** `/govern/risk`

Enterprise risk register with heatmaps, assessments, controls library, and issue tracking aligned to NIST AI RMF.

**Tabs:** Dashboard, Risk Register, Assessments, Controls, Issues, Third-Party Risk, HRAIS, Outcomes

**Outcome Monitoring Dashboard (Outcomes Tab):**
- Post-deployment AI impact tracking with decision distribution analysis
- Demographic parity metrics across protected classes
- Appeal rate monitoring and outcomes tracking
- Drift detection for model and outcome shifts over time
- Consumer harm indicators aligned to CRI FS AI RMF harm categories

**Third-Party Concentration Risk (Third-Party Risk Tab):**
- Vendor dependency breakdown showing % of agents and models per provider
- Single-vendor exposure alerts: Critical (>70% concentration), High (>50%)
- Exit strategy status tracking for concentrated vendor dependencies
- Helps address CRI FS AI RMF and OSFI E-23 third-party risk requirements

**Vendor IAM Access (Third-Party Risk Tab):**
- Real IAM permissions audit (`risk/VendorIAMAccess.tsx`) via `governIamApi.vendorAccess()` (`GET /govern/iam/vendor-access/{vendor_id}`)
- IAM roles/policies (`ListRoles` / `GetRole` with `RoleLastUsed`, attached and inline policy documents) correlated with IAM Access Analyzer findings (`ListAnalyzers` / `ListFindingsV2`, incl. unused-access)
- Risk derived from real signals: external-access findings, wildcard permissions, and stale usage
- Live source `iam+access-analyzer` (falls back to `iam` when Access Analyzer is unreachable); honest mock fallback on missing permissions
- **Fix (this wave):** severity classification switched to the v1 `ListFindings` API so the `isPublic` flag is available — public external-access findings are now classified HIGH instead of always MEDIUM

**AWS Security Posture & Inspector2 Vulnerabilities (Dashboard + Real-Time Monitoring):**
The `SecurityPostureCard` (`risk/SecurityPostureCard.tsx`) rolls up GuardDuty, Macie, Inspector, and IAM Access Analyzer, each pulled from its own API with per-source live badges. It adds an Inspector2 vulnerability detail panel from `governSecurityApi.vulnerabilities()` (`GET /govern/security/vulnerabilities`, source `inspector2`): real CVEs on EC2 / ECR images / Lambda with severity tiles (critical / high / medium / low), fix-availability, and covered-resource counts (~100 findings [5 CRITICAL / 33 HIGH], ~180 covered resources). It complements the existing Inspector "Vulnerabilities" posture dimension with finding-level detail, and shows an honest empty / not-enabled state when Inspector2 is off or not permitted.

**Live Data:** `governIamApi.vendorAccess()` (IAM + IAM Access Analyzer), `governSecurityApi.posture()`, `governSecurityApi.vulnerabilities()` (`GET /govern/security/vulnerabilities`, source `inspector2`), AWS Security Hub findings, computed use-case risk

### AI Safety
**Route:** `/govern/safety`

Capability safety and assurance organized on AWS's 8 Responsible-AI dimensions.

**Sub-routes** (verified against `App.tsx` 2026-10-26; line numbers in parentheses):
- `/govern/safety/evals` - Safety evaluations (`:246`)
- `/govern/safety/redteam-pipeline` - Red team testing (`:247`)
- `/govern/safety/capabilities` - Frontier capability thresholds (`:251`)
- `/govern/safety/safety-cases` - Safety case documentation (`:252`)
- `/govern/safety/playbooks` - Incident playbooks (`:267`)
- `/govern/safety/runtime` - Runtime safety controls (`:268`)
- `/govern/safety/incidents` - **a redirect, not a page.** `<Navigate to="/govern/operations/operator?tab=incidents" replace />` (`:266`). The former `safety/IncidentManagement.tsx` was retired because it was a second incident domain model with its own severity vocabulary and lifecycle that read no store; the EU AI Act Article 73 reporting clocks moved to the Operations incident surface (`govern/euAiActArticle73.ts`).
- MAESTRO threat modeling is mounted **twice**, at `/govern/threat-modeling` (`:249`) and `/govern/safety/threat-modeling` (`:250`). Both render the same `ThreatModeling` component, imported once at `App.tsx:100`. The second is described in the code as a "redirect-friendly alias" but is **not** a redirect — it is a second live mount, so the top-level route never actually left. See [AI Safety Module Design](./ai-safety-module-design.md).

### Shadow AI
**Route:** `/govern/shadow-ai`

Discover unapproved agents, models, tools, and API keys before they become incidents.

**Live Data:** `governDeveloperAiApi.usage()` - `shadow_ai` detection

### Developer AI Usage
**Route:** `/govern/developer-ai`

Monitor developer AI tool consumption (tokens, cost), detect anomalies and shadow usage.

**Live Data:** `governDeveloperAiApi.usage()` - teams, users, anomalies

### Governance Playbook
**Route:** `/govern/playbook`

Decision framework for autonomous agents with autonomy levels, HITL gates, and A2A trust policies.

### Multi-Cloud
**Route:** `/govern/multi-cloud`

Unified governance across AWS Bedrock, Azure AI Foundry, Google Vertex AI, and SaaS platforms.

**Live Data:** `governCostApi.providerConnectors()`

### Agentic Coding
**Route:** `/govern/dev-tools`

Governance for AI-powered coding assistants (Claude Code, Kiro, Copilot, Cursor).

**Live Data:** `governDeveloperAiApi.usage()` - developer tool metrics

### Operations
**Routes:** `/govern/operations` (persona chooser, issues no API calls), plus
`/govern/operations/operator`, `/govern/operations/assurance`, `/govern/operations/executive`.

AIOps control room for the agent fleet, split into three **persona workspaces** rather than
16 tabs on one URL. The previous grouping (`Ops` / `GRC`) was by AWS data source rather than by
the question a reader arrived with, and `OpsOverview` served all three personas from one page.

- **Operator** — grouped by lifecycle: **Change** (changes, capacity), **Run** (fleet health,
  agent telemetry, service map), **Detect** (alerts, incidents, SLAs), **Respond** (on-call,
  runbooks).
- **Assurance** — compliance, evidence, investigations.
- **Executive** — metrics, on-call, changes, restricted to **sub-second endpoints only**. The
  measured-slow reads (`capacity/quotas` 70.8s, `incidents` 43.6s, `fleet/agents` 34.3s,
  `alerts/active` 27.5s, `fleet/status` 24.2s) are not reachable from it at any depth.

Citizen Developer AI left this hub for `/govern/euc` (route verified at `App.tsx:304`); `OpsOverview` is
retired. `TABS` in `OperationsLanding.tsx` is the registry and `hubHref(view)` is the single mapping
from a view to its URL, which the legacy `/govern/*` redirects and the `AiOpsZone`
Command Center tiles all route through. **The surface count is deliberately not stated here** — read it from
`TABS`. A hard-coded count in this document goes stale the first time a surface is added, and the registry
exists precisely so there is one place to count. The active view is derived from `?tab=` rather than held
in state — see `components/govern/README.md` for the measured reason, which is a silent
wrong-panel bug the state-plus-effect pattern produces on these routes.

**Live Data:** `governOperationsApi.fleetStatus()` (fleet health), `governOperationsApi.activeAlerts()` (firing alerts mapped from CloudWatch Alarms in ALARM state), `governOperationsApi.opsMetrics()` (MTTR, availability), `governCapacityApi.quotas()` / `.alerts()` (AWS Service Quotas + capacity alerts), `governXRayApi.getServiceGraph()` / `.getTraceSummaries()` / `.getTraceDetails()` (X-Ray service map + traces). Each surface is badged live only when its payload reports `live: true`.

**Systems Manager Fleet Manager (operator → Respond → Runbooks, read-only):** `governOperationsApi.ssmManagedInstances()` / `.ssmRunbooks()` / `.ssmCommandHistory()` back a "Systems Manager Fleet Manager" section (`operations/RunbookCenter.tsx`) — managed instances (`describe_instance_information`), document/runbook catalog (`list_documents`), and command history (`list_commands`), live source `ssm`. Execution is intentionally not wired: no `SendCommand` or `StartAutomationExecution` is issued, and the Run control is disabled with the label "Read-only - execution not enabled in this build".

**Service map (operator → Run → "Service Map", formerly the "Traces (X-Ray)" tab):** `operations/ServiceMap.tsx` renders two live X-Ray views via `governXRayApi`: the service graph (`getServiceGraph()`, `GET /govern/xray/service-graph` — node response time, error rate, throughput, downstream edges) and recent trace summaries (`getTraceSummaries()`, `GET /govern/xray/traces` — duration, HTTP status, fault/error/throttle/partial flags), with a segment-tree detail drawer on row click (`getTraceDetails()`, `GET /govern/xray/traces/detail`). Badges gate on the graph/trace `live` flags with an honest empty state when tracing is not enabled.

**Control-plane store:** one DynamoDB table named by `GOVERN_OPERATIONS_TABLE_NAME` (default
`fsi-control-plane-govern-operations`), in the region resolved by
`region_config.table_region("GOVERN_OPERATIONS")`, partitioned by record type (`INCIDENT`, `ALERT_RULE`,
`ALERT_SILENCE`, `SLA`, `SLA_BREACH`, `ONCALL`, `ONCALL_POLICY`, `CHANGE`). Renamed from
`ava-operations-incidents`, which never existed in any region; the old name is not aliased because nothing was
ever written under it. Incidents, alert rules, silences, SLAs, SLA breaches and changes have write paths; the two
`ONCALL*` partitions are **read-only in this build** — nothing writes a shift or an escalation policy, so they can
only be populated out of band. The fleet, alarm and capacity reads on this service use `govern_region`
(`GOVERN_AWS_REGION`), not the table's region — see
[Region Architecture](#a-tier-1-read-inside-a-tier-3-service-needs-its-own-region-field).

**Live vs Mock, measured 2026-09-14:**
- **Incidents are live.** `GET /govern/operations/incidents` reports `live: true, source: "dynamodb"` with
  `total: 0` and the note "No incidents recorded in the Operations store." — a measured zero from a reachable
  store, distinguished from an unreachable one by the `_table_ok` latch rather than by row count.
- **Alert rules, SLAs, on-call and changes still badge Mock.** They read the same table but derive `live` from the
  row count, so an empty-but-reachable partition reports `live: false, source: "memory"` (`/alerts/rules`, `/sla`,
  `/oncall/current`, `/oncall/schedule`, `/oncall/policies`, `/changes` — all `total: 0`). Note the mismatch with
  the honest-degrade contract: elsewhere `source: "memory"` means persistence has failed. Applying the incidents
  `_table_ok` treatment to these four is the remaining work.
- On-call additionally supports live PagerDuty (`PAGERDUTY_API_KEY`); unset in this account, and the response says
  so in its `note`.
- Alert **mutations** (acknowledge, silence) are not written to CloudWatch; acknowledgement is returned on the
  in-flight object only.

### Reports
**Route:** `/govern/reports`

Board-ready governance reporting that aggregates live evidence across the platform.

**Live Data:** `useReportsDataSummary` (cross-source roll-up across AgentCore, Guardrails, Deployments, Compliance, Security, Risk, Fleet — badged "N/M live sources"), `useAgentResourceData` (agents joined from `governAgentCoreApi.agents()` + `governGuardrailsApi.telemetry()` + `deploymentsApi.list()`), `useFrameworkCompliance` (`complianceApi.getPosture()`).

---

## Compliance Framework Coverage

The Compliance Center's inventory is **15 frameworks / 826 controls**.

### Where each column comes from

A column whose meaning is unstated is how four incompatible numbers for one framework came
to coexist, so each is named with its source:

- **`Controls`** — derived from
  `platform/control_plane/backend/src/data/compliance_catalog.json`, not hand-entered. That
  file is a generated artifact: regenerate it with
  `cd platform/control_plane/frontend && node scripts/generate-compliance-catalog.mjs`
  (`--check` verifies without writing and exits 1 if stale), and its source of truth is
  `COMPLIANCE_CENTER_FRAMEWORKS` in `mockData.ts`. The catalog self-declares
  `framework_count` and `control_count`, and `core/compliance_catalog.py` re-counts and
  refuses the import on a mismatch — so this column is auditable rather than asserted.
  Re-derived 2026-10-23: the recount matched the declared 826.
- **`Was`** — the pre-expansion catalog size. **Historical, not current.** Kept only so a
  reader meeting an old figure elsewhere can place it.
- **`Assessed`** — a *different thing from `Controls`*, and not derivable from the catalog
  at all. It counts **stored attestation rows** for that framework whose status is one of
  PASS / IN PROGRESS / FAIL **and** whose `control_id` resolves against the catalog
  (`services/govern_compliance_service.py`: `assessed_count = pass_count +
  in_progress_count + fail_count`, over rows filtered by `is_known_control`). It therefore
  needs a live read and cannot be rebuilt from any file in the repo. Measured here by
  `GET /api/v1/govern/compliance/posture` at **2026-10-24T01:40:50Z** (`last_sync`).
- **`Not assessed`** — `total_controls - assessed_count`. Printed rather than left implied,
  so the three buckets are visible and add up: **42 assessed + 784 not assessed = 826**.

A `0` in `Assessed` is a **measured zero**, not a missing input: the attestation store was
read and holds no joinable row for that framework. The two states are not the same and the
table would be dishonest if it conflated them.

Every `Assessed` value on this table is an **auto-detected existence probe**, so a PASS
evidences that a control is **present**, not that it is effective. Across the estate the
scanner has stored **52** auto-detected rows, of which **10 are orphans** whose `control_id`
matches no catalog control; those are excluded from every count and surfaced separately as
`orphaned_attestation_count`. 52 − 10 = the 42 assessed above.

> **Control-level reconciliation against the source instruments has NOT been done for most
> of these frameworks, and that is the honest answer rather than an omission.** There are
> now **two** exceptions.
>
> **HKMA ART** has a verified control-level map: 16 binding controls (Accountability 3,
> Resilience 10, Trust 3) plus 4 non-binding Annex C agentic items = 20.
>
> **CRI FS AI RMF** was reconciled id-for-id on 2026-10-24 against CRI's published Risk and
> Control Matrix v1.0 (downloaded from the Cyber Risk Institute — the landing page's
> registration form turns out not to gate the artifacts). Its 274 **splits**, and the two
> halves must not be blended:
>
> | | Count | Whose figure |
> |---|---:|---|
> | Published CRI control objectives, carried id-for-id | 230 | **CRI's** — stated three times on CRI's framework page and independently counted from the matrix's `Level=CO` rows |
> | AVA extension rows, under AVA's own MD/VT/DM/TP/CP families | 44 | **AVA's** — these families match no CRI Function |
> | `Controls` as this table reports it | **274** | **AVA's** |
>
> So 274 − 230 = 44 is now an explained delta rather than an unexplained one, and the
> published 230 is a figure this repo can be checked against. CRI's own hierarchy is 4
> Functions (GV, MP, MS, MG) / 19 Categories / 72 Sub-Categories / 230 Control Objectives,
> with ids shaped `GV-1.1.1`. Two single-row disagreements with the published 230 were found
> and repaired in that pass — one id AVA carried that CRI does not publish, and one
> published objective AVA was missing. **They cancelled, so `Controls` stayed 274 and the
> estate total stayed 826**; that is exactly why no count gate had ever caught them, and it
> is why the gate added for this is about ids and shapes rather than totals
> (`frontend/src/tests/test_cri_fs_ai_rmf_control_ids.test.ts`).
>
> **Row labels were the larger half of that finding, and they are now repaired too
> (2026-10-24).** AVA's row text used to be its own operational restatement sitting beside a
> real CRI id while describing a *different* control objective — normally the right
> sub-category, shifted by one position inside it. All **230** published rows now carry CRI's
> published Control Objective name **verbatim**, parsed from the matrix's
> `View 1-Ctrl Obj Only` sheet (each `Level=CO` cell is `Name: Description` with exactly one
> colon, so the split is unambiguous rather than a judgement call). Re-measured
> independently: **0 of the 230 labels were already CRI's wording**, and on a repeat of the
> token-overlap subject screen **33 read on the published subject and 197 did not** — the
> earlier "32 of 229" was measured before `MS-4.3.3` was added and reproduces. Nothing was
> left unresolved. The 44 AVA extension rows keep their own labels and stay attributed to
> AVA. What is *still* AVA's on those rows is the seeded `evidence` / `owner` /
> `criticality` text, which was authored against the old labels and is left in place and
> disclosed rather than rewritten — inventing 197 fresh evidence strings to match CRI's names
> would fabricate evidence. The names are pinned id-for-id in
> `CRI_FS_AI_RMF_PUBLISHED_CONTROL_OBJECTIVE_NAMES` and the test asserts equality for all
> 230, so a paraphrase now fails a gate. See `components/govern/criFsAiRmfProvenance.ts`.
>
> For every other row, `Controls` is the count of controls **in AVA's catalog**, which is
> AVA's decomposition of the instrument — it is not a claim that the instrument itself
> publishes that many controls, and the two should not be read as the same number. SR 26-2
> is the worked example of how far apart they can drift: 36 is the attestable catalog, 16
> was the pre-expansion size, 11 counted demo report rows rather than controls, and 47 was
> unsourced and lived in a file nothing imports. See `components/govern/sr26Provenance.ts`
> and `components/govern/osfiE23Provenance.ts` for the two instruments whose provenance has
> been established against the primary source, and
> `components/govern/criFsAiRmfProvenance.ts` for the one whose control ids have.

| Framework | Controls | Was | Assessed | Not assessed | Key Modules |
|-----------|---------:|----:|---------:|-------------:|-------------|
| **CRI FS AI RMF** | 274 | 45 | 0 | 274 | All Core modules, Risk Management |
| **MITRE ATLAS** | 74 | 14 | 0 | 74 | Command Center, Risk Management |
| **NAIC AI** | 74 | 16 | 0 | 74 | Agent Registry, Model Management, Unfair Discrimination Testing |
| **EU AI Act** | 65 | 19 | 0 | 65 | Compliance Center (Conformity Assessment, FRIA Wizard, GPAI Model Cards), Audit |
| **NIST AI RMF** | 62 | 15 | 3 | 59 | Dedicated compliance view |
| **ISO 42001** | 61 | 16 | 0 | 61 | Model Management, Audit, Compliance Center (Certification Tracker) |
| **FINOS AIR** | 46 | 34 | 11 | 35 | Command Center, Prompt Governance |
| **SR 26-2** | 36 | 16 | 2 | 34 | Dedicated compliance view |
| **AWS RAI Lens** | 35 | 35 | 12 | 23 | Compliance Center (checklist + attestations), AI Safety (AWS's 8 RAI dimensions) |
| **OSFI E-23** | 26 | 15 | 0 | 26 | Model Management, Audit, Risk Management |
| **OWASP LLM Top 10** | 22 | 24 | 8 | 14 | Prompt Governance, Cost & FinOps, Audit, Data Governance (RAG Security) |
| **HKMA ART** | 20 | — | 6 | 14 | Compliance Center (checklist + attestations), Agentic A.I. (Annex C) |
| **Data Sensitivity** | 13 | 14 | 0 | 13 | Compliance Center (checklist + attestations), Data Governance (Macie sensitivity) |
| **NIST GenAI Profile** | 12 | 12 | 0 | 12 | Compliance Center (checklist + attestations) |
| **Colorado AI Act** | 6 | 6 | 0 | 6 | Compliance Center (checklist + attestations) |
| **Total** | **826** | 281 | **42** | **784** | |

`Was` is blank for HKMA ART because it did not exist pre-expansion — blank, not `0`, which
would read as a framework that once had no controls. Note that two rows **shrank**:
OWASP LLM Top 10 24 → 22 and Data Sensitivity 14 → 13. The expansion was not uniformly
upward, and an earlier note on this table listed only the understatements.

Six of the 15 additionally overlay **live** control evaluation — see
[Framework Deep-Dive Live Evaluation](#compliance-center); the rest are attestation-only.

An earlier version of this table listed 10 of the then-14 frameworks and carried a `Coverage` column of `~65%`–`~80%`
figures with **SR 26-2 and NIST AI RMF marked "Full"**. Those percentages had no source anywhere in the platform,
and the two "Full" rows were contradicted by the very endpoint they described (2 of 36 and 3 of 62 controls
assessed, on the figures above). Removed rather than re-estimated: measured control and attestation counts are what
the platform can actually evidence. Framework *coverage* — how much of a framework's intent the module addresses —
is a judgement no code in this repo computes, so it is not asserted here.

The version before this one was **dated rather than rewritten**: every `Controls` cell held
a pre-expansion count under a table that presented as current, and a note said so instead
of correcting it, on the reasoning that fixing `Controls` while leaving `Assessed` stale
would produce a table that looked current and was not. That was the right call at the time.
It is now finished properly: `Controls` is derived from the catalog, `Assessed` and
`Not assessed` come from a timestamped live `/posture` read, and all three columns name
their source above.

---

## Data Integration Architecture

### Live Data Pattern

All Govern modules follow a cascading fallback pattern:

```
Live AWS API → Computed from Live → Mock Fallback
```

1. **Live** - Real data from AWS APIs (Cost Explorer, Bedrock, CloudTrail, etc.)
2. **Computed** - Derived from live data (e.g., risk scores from agent status)
3. **Mock** - Illustrative data when backend is disconnected

Visual indicators:
- `<LiveDataBadge />` - Showing real AWS data
- `<MockDataBadge />` - Showing illustrative data

### Key Hooks

All verified to exist 2026-10-26; paths are relative to `frontend/src/components/`.

| Hook | Defined in | Purpose |
|------|------------|---------|
| `useAwsCost()` (+ `useAwsCostDetail`, `useAwsCostEnhanced`, `useTokenCosts`) | `govern/useAwsCost.ts:119` | Cost Explorer data with caching |
| `useGovernModels()` | `govern/useGovernModels.ts:35` | Bedrock model catalog + metrics |
| `useModelLineage()` | `govern/useModelLineage.ts:403` | SageMaker ML Lineage graph (`GET /govern/sagemaker/lineage`) |
| `useAgentRegistry()` | `govern/useAgentRegistry.ts:494` | Agent discovery with live fallback |
| `useGuardrailMetrics()` | `govern/useGuardrailMetrics.ts:130` | Guardrail telemetry |
| `useControlEvaluation()` | `govern/useControlEvaluation.ts:112` | Live control evaluation for framework deep-dives (`governControlsApi.evaluate()`) |
| `useLiveKPIs()` | `govern/useLiveKPIs.ts:186` | Aggregated KPIs for Command Center |
| `useLiveMetrics()` | `govern/metrics/useLiveMetrics.ts:94` | Metric-contract feed behind the board scorecard |
| `useGovernanceAggregator()` | `govern/useGovernanceAggregator.ts:658` | Cross-module baseline (cost, compliance, models, maturity) with per-payload live gating |
| `useOperationsApi` (`useFleetStatus`, `useActiveAlerts`, `useOpsMetrics`, `useCapacityQuotas`, ...) | `govern/operations/useOperationsApi.ts` (`:186`, `:334`, `:606`, `:638`) | Operations live data (fleet, CloudWatch alarms, MTTR, Service Quotas) |
| `useReportsLiveData` (`useReportsDataSummary`, `useAgentResourceData`, `useFrameworkCompliance`) | `govern/operations/useReportsLiveData.ts` (`:680`, `:415`, `:585`) | Reports cross-source roll-up, agent inventory, framework coverage |
| `useAuditEvents()` | `govern/auditLog.ts:218` — **not** a `use*`-named file | Audit log with live/mock detection |
| `useDataGovernance()` | `govern/data/useDataGovernance.ts:498` | Data catalog integration |
| `useDataReadiness()` | `govern/data/useDataReadiness.ts:235` | AI-readiness scoring |
| `useComplianceAttestations()` | `govern/useComplianceAttestations.ts:123` | Attestations + the compliance honesty gate (see below) |

**Three of these names are ambiguous and must always be imported with their path.** Measured 2026-10-26:
- `useFleetStatus` has **two** definitions with *different return types* — `govern/useFleetHealth.ts:402`
  (`UseFleetStatusResult`) and `govern/operations/useOperationsApi.ts:186`
  (`UseApiResult<FleetStatusResponse>`).
- `useActiveAlerts` has **two** — `govern/operations/useAlerts.ts:321` and
  `govern/operations/useOperationsApi.ts:334`.
- `useOpsMetrics` has **three** — `govern/operations/useIncidents.ts:795`,
  `govern/operations/useOperationsApi.ts:606`, `govern/operations/useOpsLiveData.ts:2125`.

A bare hook name in a review comment or a doc therefore does not identify a data source, and two surfaces can
both be "on `useFleetStatus`" while reading different payloads with different `live` semantics. This is the
hook-level form of the same ambiguity the region registry solves by keying on the route **module** rather than
the prefix.

### Backend APIs

All govern APIs are defined in `src/api/client.ts`:

- `governCostApi` - Cost Explorer integration
- `governModelsApi` - Bedrock model catalog, runtime metrics, inference profiles, prompt routers
- `governSageMakerApi` - SageMaker models, endpoints, model registry, model cards, Clarify jobs (`ListProcessingJobs`), and Model Monitor data-quality drift (`modelMonitor()`, `GET /govern/sagemaker/model-monitor`, on-demand analyzer from S3); ML Lineage is read via the `useModelLineage` hook (`GET /govern/sagemaker/lineage`)
- `governAgentCoreApi` - AgentCore discovery
- `governGuardrailsApi` - Guardrail telemetry
- `governInvocationSafetyApi` - Invocation safety metrics + per-invocation metadata records (`bedrock-invocation-logs`)
- `governIamApi` - Vendor IAM access (IAM roles/policies + IAM Access Analyzer findings)
- `governAuditApi` - Audit event log
- `governTrailApi` - CloudTrail AI activity
- `governSecurityApi` - Security Hub findings (`posture()`) + Inspector2 vulnerability detail (`vulnerabilities()`, `GET /govern/security/vulnerabilities`, source `inspector2`)
- `governPostureApi` - Config rule compliance
- `governConformanceApi` - Conformance tracking
- `governDeveloperAiApi` - Developer AI usage
- `governDataCatalogApi` - Glue Data Catalog + Macie (`summary()` / `domains()` / `quality()` / `sensitivity()`; the prior 500 from a `get_or_load` call-signature bug is fixed)
- `governEvalsApi` - Bedrock evaluation jobs (`jobs()`) + S3-parsed per-metric scores (`scores()`); Model + RAG
- `governControlsApi` - Live control evaluation for framework deep-dives (`evaluate()`) + AWS Config rules & per-rule compliance (`configRules()`, `GET /govern/controls/config-rules`, source `aws-config`)
- `governCommandCenterApi` - Server-side command center aggregate (cost, budgets, anomalies, runtime metrics)
- `governOperationsApi` - Fleet status, CloudWatch alarms, incidents, SLAs, capacity, ops metrics, SSM Fleet Manager (read-only)
- `governCapacityApi` - Service Quotas usage and capacity alerts
- `governFleetApi` - Server-side fleet aggregation for 10k+ scale
- `governKnowledgeBasesApi` - Bedrock Knowledge Base inventory (source `Bedrock Knowledge Bases`)
- `governXRayApi` - X-Ray service graph, trace summaries, and trace detail
- `governKmsApi` - KMS key + alias inventory (encryption-at-rest evidence, `kms:...`)
- `governScpApi` - Organizations Service Control Policies (preventive controls, `organizations:...`)
- `governInventoryApi` - AI estate inventory: tagged AWS resources supporting the AI estate, grouped by service with an `ai_related` flag (`GET /govern/governance/inventory`, source `resourcegroupstaggingapi:GetResources`)
- `governLatentCapabilityApi` - **latent invoke capability**: which IAM roles hold an Allow covering `bedrock:InvokeModel` and were not seen exercising it inside a stated window (`invokeModel(hours?)`, `GET /govern/latent-capability/invoke-model`, sources `iam:GetAccountAuthorizationDetails` + Logs Insights over `/aws/bedrock/model-invocations`). See the section below — this is the only Govern set published as a **ceiling**.

### Latent invoke capability: the DIFFERENCE, and the only set published as a CEILING

The authority question is "do agents act only within their permissions?", which needs the
PERMITTED set, the ACTUAL set, and containment. Govern already read the actual set two ways
(the invocation log and the fleet's execution roles) and **unioned** them for enforcement
targeting. `GET /govern/latent-capability/invoke-model` **subtracts** them instead.

**Read the bound before the number.** The model-enforcement plan's affected principals are a
FLOOR (`principal_completeness: 'floor'`); this difference is a CEILING (`bound: 'ceiling'`).
The permitted half is a statement about now; the actual half is read over a WINDOW and can
only be a subset of what a principal has ever done, so subtracting it leaves a superset. An
**empty** list therefore proves no role holds an unexercised grant; a **non-empty** list is a
review queue, because a member may have invoked the day before the window opened. There is
deliberately **no act** on this surface for that reason — revoking on a ceiling breaks
working agents. `SetBound` has no `FLOOR` member so a copy-paste cannot publish this
difference with the union's bound.

**The verdict is rendered against the measurable claim**, `LATENT_REQUIREMENT` ("every role
holding the grant exercised it inside the stated window"), reusing `RequirementVerdict` /
`UnmeasurableKind` from `models/govern_use_case_gates.py`. MET and UNMET are asymmetric:
UNMET needs one decided role absent from the window (truncation and undecided roles can only
ADD members), while MET additionally needs a COMPLETE enumeration — an empty difference over
a partial population is `unmeasurable / partial-coverage`, not a pass.

**The window travels with every figure, and carries the log group's start date.**
`window.data_available_from` is the measured `creationTime`, `window.effective_hours` is the
shorter of the request and the group's lifetime, and `window.window_exceeds_data` fires when
part of the window predates the group. Every row repeats `absent_from_window_hours`. This is
the first Govern field that can reveal the recorded 2026-11-18 destroy-and-recreate of
`/aws/bedrock/model-invocations`, where a 120-day retention policy covers ~13 days of data.

**If either half fails to read, the difference is UNMEASURABLE — not empty.** `live` is about
the READ: a measured zero is `live: true, latent_count: 0`; a failed read is
`live: false, latent_count: null`. The arm that matters most is an unreadable ACTUAL set,
because `permitted \ {}` is the whole permitted set — falling through would publish every
role in the account as latent, a fabricated finding indistinguishable from a real one. It is
checked first, and the panel gates its row table on `live` AND a recognised ceiling AND a
non-null count. Expect `live: false` today: `iam:GetAccountAuthorizationDetails` is absent
from the IAM read grant AVA runs with, which the enforcement plan already publishes.

**Masking.** Every role and policy name is masked (`core.security_utils.mask_arn`) on all four publishing
paths — latent row, grant sources, undecided row, `invoking_roles_not_permitted`. That is not redundant
with "never an ARN": AWS bakes an account id into generated role NAMES routinely. The set arithmetic runs
on RAW names with the mask applied LAST, because the mask is length-preserving and two distinct roles can
collapse onto one string — subtracting masked names would cancel the wrong pair and drop a real row.

Files: `models/govern_latent_capability.py`, `services/govern_latent_capability_service.py`,
`api/routes/govern_latent_capability.py` (SINGLE_REGION, VIEWER, sync handler),
`components/govern/enforce/LatentInvokeCapabilityPanel.tsx` + `latentCapabilityDerive.ts`.
Gates: `tests/test_govern_latent_capability.py`, `src/tests/test_latent_capability_derive.test.ts`.

---

## Getting Started

### For Users

1. Navigate to **Govern** from the AVA home page
2. Start with **Command Center** for the executive overview
3. Use the **Core Only** filter to focus on foundational modules
4. Each module shows `Live` or `Mock` badges indicating data source

### For Administrators

1. Connect AWS account via the Connection Wizard on the Govern landing page
2. Enable Cost Explorer, CloudTrail, and Security Hub integrations
3. Deploy Bedrock Guardrails for prompt governance
4. Configure Cedar policies for agent authorization

### For Developers

Key files:
- `src/components/GovernLanding.tsx` - Hub page with module cards
- `src/components/govern/CoreBadge.tsx` - Core module indicator
- `src/components/govern/useGovernanceAggregator.ts` - Cross-module data aggregation
- `src/components/govern/metrics/` - Shared metric contract
- `src/api/client.ts` - All backend API definitions

---

## Related Documentation

- [Platform Architecture](./platform-architecture.md) - Overall AVA architecture
- [Govern Metrics Integration](./govern-metrics-integration.md) - Shared metric contract
- [AI Safety Module Design](./ai-safety-module-design.md) - Safety module architecture
