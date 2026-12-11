# Govern Module

> AI Governance, Risk & Compliance - one view.

The AI GRC hub your executives, auditors, and engineers share. Monitor trust, track compliance, manage risk, and control cost across every agent in your fleet.

## Overview

Govern is the governance layer of the Agentic Value Accelerator (AVA) platform. It provides comprehensive AI governance capabilities organized around three pillars: **See It** (visibility), **Govern It** (control), and **Show It** (accountability). The module integrates with AWS services for live data and provides illustrative mock data where integrations are pending.

---

## Data Provenance & Hardening

Govern holds itself to a strict **data-honesty** standard: a green `LiveDataBadge` should render only when
the data actually shown in that surface reports `live: true` from its AWS/AVA source; illustrative or
placeholder content carries a `MockDataBadge` (or an "Inferred"/"Demo" marker), and surfaces degrade to
honest empty states rather than fabricating values.

> **This is the standard, not yet the state of the module — read this before trusting a green pill.**
> `LiveDataBadge` gating is **opt-in, and the default is green**: `DataSourceIndicator.tsx:558-565`
> degrades to `MockDataBadge` only on an explicit `live === false`, so omitting the prop renders "Live".
> Measured 2026-09-04: of **278** call sites, **16** pass `live=` and **262 (94%) pass none**; `live={true}`
> appears **0** times, which makes grepping for it falsely reassuring. A module-wide sweep found **~150
> honesty defects across ~75 of 300 files (13 Critical)**, tracked as Batch 4. Because `GovernPageLayout`
> renders the page badge beside the `<h1>`, **an unbadged panel is not neutral — it inherits the header's
> claim.** When adding or reviewing a surface: pass `live={…}` explicitly, gate each surface on the flag
> belonging to the data *it* renders (never `a || b || c`), and keep the badge visible in `embedded` mode.

Module-wide invariants (added by the Wave-4 deep-audit remediation). These are the rules to test a number
against before trusting it:

- **`null` means unmeasured; `0` means measured zero.** The two are never conflated. An unmeasured metric
  emits `null` (`Optional[...]` on the Pydantic response model, `number | null` in `client.ts`) and renders
  as an em-dash with a tooltip — never `0`, never `$0.00`, and never a green "excellent" state. Guards are
  therefore written `x == null` / `is not None` and **never** as truthiness checks: `if (!x)` silently
  reclassifies a real measured `0` as unmeasured. Aggregates must not let a `null` coerce to `0` inside a
  `reduce`/`sum` that is displayed under a Live badge.
- **No estimate may masquerade as a measurement, including on a fallback path.** There is no "default"
  pricing rate, no `|| 1` denominator, and no error/catch branch that invents an inventory. A missing rate
  or a missing source yields `null` plus a `note` naming exactly what was unavailable.
- **Reachability is measured, never declared.** "Connected" is a claim about the customer's own account, so it
  requires a real AWS call — `DataSourceIndicator.tsx` used to hardcode 47 `status: 'live'` literals and render
  "47/50 connected" in emerald before any call was made. All 50 rows now come from
  `services/govern_data_source_probes.py`, one spec per source. The contract has **seven** statuses
  (`connected`, `connected_empty`, `degraded`, `access_denied`, `not_enabled`, `error`, `not_probed`) and
  deliberately **no boolean `live`**: only `connected` + `connected_empty` count toward the numerator, the
  denominator is `probed` (total − `not_probed`), and emerald requires every probed source connected *and* zero
  unprobed. A boolean cannot separate reachable-and-empty from reachable-but-disabled, and the old route's
  `'live': live if live is not None else True` is the fail-open that caused the overclaim. Full rationale:
  `platform/docs/architecture/govern-module.md`.
- **A service's `.live` flag is not a reachability signal.** Probes must not reuse it. 18 of the 50 services set
  `live=False` after a *successful* call that returned zero rows, and all of them swallow `ClientError` — four
  AVA endpoints return `200 []` for a table that does not exist. Both directions are wrong for connectivity.
- **Internal consistency is not evidence of correctness.** Making several views of a number agree can
  *remove* the discrepancy that would otherwise have exposed a shared fabrication. Reconcile against an
  independent source instead — as Developer AI Usage now does against `/invocation-safety/telemetry`.
- **A swallowed exception on a call feeding a badged number is a data-honesty bug**, not merely an
  error-handling one: `.catch(() => {})` or `except Exception: pass` renders "0" as if it were measured.
  Degrade explicitly with `live: false` plus a `note`.
- **Two client APIs are `async` in shape only — never badge their output Live.** An `await someApi.x()`
  is normally proof that a network call happened; for these two it is not, so the awaiting code reads as
  live-wired when it is not:
  - `guardrailValidationApi` (`api/client.ts`) resolves in-process fixtures and makes **no request at
    all** — there is no `guardrails/validation/*` backend route (its own comments say "would call").
  - `governComplianceEvidenceApi` reaches a real route, but `services/govern_compliance_evidence_service.py`
    builds no boto3 client: every collector either reads an in-process AVA module
    (`core/harness_killswitch.py`, `core/path_jail.py`, `core/rbac.py`) or returns an illustrative stub.
    `_collect_cloudtrail_evidence()` is the one AWS-shaped collector and is the stub that would need a
    client first.
  Both must render under a `MockDataBadge` until a real source is behind them. A `200` from the second one
  is not evidence of live data — check that the *collector* touches AWS, not that the route answered.
- **Read-only IAM tracks the routes.** The read-only Govern role gained **82** least-privilege actions across
  **27** new service prefixes that live routes were already calling, and dropped one
  (`bedrock:GetGuardrailPolicy`, which does not exist — `bedrock:GetGuardrail` already returns the policy
  configuration; see the comment at `ava-govern-role.yaml:306`) — 81 → **162** unique actions, 7 → 34 prefixes.
  **No wildcard actions** (0 of 162), `cfn-lint` clean.
  Three qualifications, because the short version overstates the guarantee:
  the template *does* declare write actions — `AVAGovernWriteActions` grants six
  (`bedrock:ApplyGuardrail`, `cloudwatch:PutDashboard`/`PutMetricAlarm`/`PutMetricData`/`DeleteAlarms`,
  `servicequotas:RequestServiceQuotaIncrease`) — but it is a separate policy behind the
  `EnableWriteActions` parameter, which **defaults to `'false'`**, so a default deployment attaches only the
  read-only statements. The 162 figure above is the read-only set; enabling the parameter adds those six.
  `Resource: '*'` *is* used, in 38 of 47 statements — unavoidable for Cost Explorer, Security Hub, Config and
  similar APIs that do not support resource-level permissions, **but `S3EvaluationOutputRead` grants
  `s3:GetObject` on `'*'`**, i.e. account-wide object read, which S3 *could* scope. Tighten that statement
  before deploying into an account holding sensitive buckets. And `logs:StartQuery`/`StopQuery` are
  write-shaped verbs retained because they are the required read path for Logs Insights.
  Action-by-action reference: `platform/control_plane/docs/ava-govern-iam-permissions.md`.

Recent hardening (govern-audit branch):

- **Resilience** — an app-wide `ErrorBoundary` (`src/components/ErrorBoundary.tsx`) plus a `path="*"`
  catch-all route: a single view error no longer white-screens the whole app, and the boundary resets on navigation.
- **Type safety** — `npm run typecheck` (`tsc -p tsconfig.app.json --noEmit`) added. The Vite build uses
  esbuild and does **not** type-check, so run `typecheck` in CI. All Govern module files are type-clean.
- **Command Center** — AI Quality is its own zone section (`ZoneHeader` + standard card), matching Health / Risk / AI Ops / Cost.
- **Reports landing** — shows a live cross-source summary (AgentCore, Guardrails, Deployments, Compliance,
  Security, Risk, Fleet) via `useReportsDataSummary`.
- **Cross-module baseline** — `useGovernanceAggregator` now derives its baseline from live sources
  (`governCommandCenterApi.getData()`, `complianceApi.getPosture()`, `governModelsApi.catalog()`, `maturityApi`)
  instead of hardcoded values; each has per-payload `live` gating with mock fallback. Incident summary,
  savings targets, and models-pending-review have no live source and remain mock.
- **Framework deep-dives** — six framework views (OWASP LLM Top 10, FINOS AIR, NAIC AI, CRI FS AI RMF,
  EU AI Act, OSFI E-23) overlay live control evaluation via `governControlsApi.evaluate()`
  (`useControlEvaluation`) with per-source `live` gating; NIST AI RMF and MITRE ATLAS remain static.
- **AI Ops** (`/govern/operations`, aliased `/govern/ai-ops`) — three PERSONA workspaces over 16 surfaces,
  not one URL with 16 tabs on it. See "AI Ops persona workspaces" below for the route map. Alert Center reads
  live CloudWatch alarms and fleet status via `governOperationsApi.*` (fleet status, active alarms, MTTR);
  Capacity Planning reads live AWS Service Quotas via `governCapacityApi`. Alert rules/mutations and the
  On-Call surface remain mock. **Incidents and SLAs are live from the Operations table**
  (`source: dynamodb`) — the Incidents line was corrected earlier; the SLA line is corrected here as of
  2026-11-24. See "SLA grading" below for what the numbers mean and the two ways they were being misread.
  The Assurance workspace gained two surfaces on 2026-10-26, both rendering measurements that already
  existed server-side with no consumer: **Guardrail Efficacy** (`operations/GuardrailEfficacy.tsx`, reads
  the stored `ApplyGuardrail` probe run from `GET /govern/controls/guardrail-efficacy`) and **Attribution**
  (`operations/AgentAttribution.tsx`, reads `GET /govern/inventory-gate/status`). Guardrail Efficacy keeps
  the MECHANISM verdict — a claim about AWS, measured against a disposable guardrail AVA created and
  deleted — in a separate panel with its own badge from the FLEET verdict, which is the claim about this
  estate; the two have the same shape and only one is evidence about the account. Both panels are honest
  about an empty store: as measured on 2026-10-26 no probe run of either scope is stored, so the surface
  renders "nothing measured" rather than a 0% pass rate.
- **Calculation correctness** — Chargeback is scoped to the AI/Bedrock footprint (not the whole AWS bill);
  AgentROI monthly savings = 4-year net ÷ 48; Token Economics aligns the token window to the month-to-date
  cost window; the exec scorecard reads live cost via `by_model`/`amount` and derives grounding/hallucination
  from the guardrail `ContextualGrounding` policy breakdown.
- **Invocation safety** — requires the Bedrock model-invocation CloudWatch log group to exist; surfaces an
  actionable note when logging is enabled but no records are captured.

Phase 2 live-data wave (all verified against the account):

- **RAG Evaluations** — Model Management → Evaluations → RAG surfaces real Bedrock RAG eval jobs (`governEvalsApi.jobs()`
  filtered to `RagEvaluation`) with S3-parsed per-metric mean scores (`scores()`); the per-query "studio" drill-down stays illustrative (Mock).
- **Knowledge Bases** — new Data Governance "Knowledge Bases" tab (`data/KnowledgeBaseGovernance.tsx`) over `governKnowledgeBasesApi.list()`.
- **Service Map** — AI Ops "Service Map" view (`operations/ServiceMap.tsx`) over `governXRayApi` (service graph, trace table, segment-tree detail). Was labelled "Traces (X-Ray)"; renamed because the tab was named after the AWS service rather than the question, and because it collided with the adjacent "Agent Telemetry" view to the point of needing a printed disclaimer.
- **Real AWS Budgets** — the Command Center budget card and `useGovernanceAggregator` source budget-vs-actual from live `governCostApi.budgets()` (`DescribeBudgets`), replacing the hardcoded `BU_BUDGETS` mock.
- **Availability & Routing** — new Model Management tab over `governModelsApi.inferenceProfiles()` / `.promptRouters()` plus a foundation-model availability summary from the catalog.
- **KMS + SCP governance** — a live KMS encryption-at-rest card (`governKmsApi.inventory()`) and a Service Control Policies "Preventive Controls" card (`governScpApi.policies()`) in the Compliance module, both honest about access limits.

Follow-up live-data wave (all verified against the account):

- **AWS Config Rules compliance** — a new "AWS Config Rules" card in Compliance Center's Security Hub tab (`AwsConfigRulesCard` over `governControlsApi.configRules()`, `GET /govern/controls/config-rules`, source `aws-config`) surfaces ~710 real Config rules with per-rule compliance (compliant / non-compliant / not-applicable / insufficient-data); honest note when Config is off or `config:Describe*` is denied.
- **Inspector2 vulnerability detail** — `risk/SecurityPostureCard.tsx` (rendered in Risk Dashboard + Real-Time Monitoring) adds an Inspector2 panel over `governSecurityApi.vulnerabilities()` (`GET /govern/security/vulnerabilities`, source `inspector2`): ~100 findings (5 CRITICAL / 33 HIGH), ~180 covered resources, real CVEs and fix-availability, complementing the existing Inspector "Vulnerabilities" posture dimension.
- **LLM Output Quality — now live (derived proxy)** — a new backend background producer (`core/llm_quality_producer.py`, started at app startup, interval `GOVERN_LLM_QUALITY_INTERVAL`, default 300s) publishes telemetry-DERIVED quality metrics to the `AVA/LLMQuality` CloudWatch namespace the AI Quality dashboard (`AIQualityMonitor`) already reads, flipping it from Mock to Live. Metrics are a governance-grade proxy DERIVED from guardrail + invocation telemetry + Bedrock evals — not a direct per-response measurement: harmful_rate (guardrail `ContentPolicy`), groundedness (guardrail `ContextualGrounding`, or Bedrock eval scores when present), refusal_rate + tokens_per_response (invocation-safety), latency from `AWS/Bedrock`. Eval-quality dimensions are skipped when completed jobs lack those metrics; a dimension is published only when its underlying signal is genuinely live that cycle.

Bug fixes / hardening (this wave):

- **Data Governance 500 fixed** — `GET /govern/data-catalog/summary` (and `/domains`, `/quality`, `/sensitivity`) returned 500 due to a `get_or_load` call-signature bug in the Glue/Macie data services; they now return live data.
- **Framework attestation 404 fixed** — `osfi-e23`, `naic-ai`, `colorado-ai-act`, `mitre-atlas`, and `nist-genai-profile` are now registered as backend framework ids, so attestation reads/writes no longer 404.
- **IAM Access Analyzer severity fixed** — switched to the v1 `ListFindings` API so the `isPublic` flag is available; public external-access findings are now correctly classified HIGH instead of always MEDIUM.

Latest wave (the control catalog stopped asserting verdicts — 759 seeded statuses cleared):

- **All 826 catalog control statuses are now `not-started`.** `COMPLIANCE_CENTER_FRAMEWORKS` in `mockData.ts` seeded **649 `pass`, 108 `in-progress` and 2 `fail`** literals. Nothing measured any of them. Measured the same day against the live backend, `GET /govern/compliance/posture` reported **50 of 826 controls assessed (6.1%)** with **6 passes** — while the Compliance Center rendered 649 rows labelled "Compliant" and a checklist tile reading **86%**. The per-row "Illustrative" basis chip and the page `MockDataBadge` disclosed the provenance correctly and were no match for the word "Compliant" repeated 649 times. `aws-rai-lens` (35) and `hkma-art` (20) had already been corrected individually; this applies the same correction to the remaining 13 frameworks. **Counts are unchanged and that is enforced**: 826 controls / 15 frameworks / 46 `autoDetectSource` declarations all survive, `generate-compliance-catalog --check` stays green (the generated artifact never carried statuses, so it is byte-identical), and framework ids are untouched so `FRAMEWORK_META` attestation writes still resolve.
- **It destroys no measurement, which is why it is safe.** The literal is only the pre-merge default; both merge points overwrite `status` — `useComplianceAttestations` (basis `attested`) and `useControlEvaluation.mergeControl` (basis `measured`). The 6 genuinely auto-detected `hkma-art` rows and the 8 seeded demo attestations render exactly as before. It also fixes a quieter defect: `mergeControl`'s no-verdict branch deliberately keeps the existing status when an evaluator runs and *cannot answer*, so a **failed AWS read on a probed control used to render as a seeded `pass`**. It now reads "Not Assessed".
- **The mirror defect was fixed at the same time: absence must not render as an alarming verdict either.** A coverage figure collapsing to a red `0%` because everything became unassessed is as misleading as the green wall it replaced, so every derived percentage became nullable rather than zero-defaulted:
  - `ChecklistTally.passPct` is now `number | null`, computed through the one shared `checklistCompletenessPct` instead of a second inline `: 0` fallback. The Compliance Center tile renders `—` plus "0 of 826 controls assessed — nothing to score. Not assessed is not the same as failing."
  - Six per-framework deep-dive views (`FinosAirView`, `MitreAtlasView`, `OwaspLlmView`, `CriAiRmfView`, `EuAiActView`, `Iso42001View`) each computed their own `passed / applicable` with an `: 0` guard. A `0%` was being painted **emerald** in one place and **rose** in another — two opposite fabricated verdicts about the same absence. All six now go `null` → `—` → slate.
  - `ComplianceSummaryEntry.status` gained a **third** value, `'not-assessed'`. With only `'on-track' | 'attention'`, `total === 0` fell through to `'attention'`, which paints **amber** on the Governance Command Center: fifteen amber bars reporting widespread non-compliance, invented out of an absence of data. The third bucket renders slate with no fill, and the Command Center's **live** arm had the identical defect (13 of 15 frameworks score 0 there) and got the same treatment.
  - `frameworksNotAssessable` in `useGovernanceAggregator` was hardcoded `0` on the mock arm, so `covered + attention + not-assessable == frameworksTotal` held only on the live arm. Both arms now balance.
- **A measured zero still renders `0`.** CRI FS AI RMF genuinely has 0 of 274 assessed and renders `—`; a framework fully assessed and wholly failing renders `0%` in rose. Pinned by paired tests, because conflating the two would destroy the most important thing a compliance view can say. `test_catalog_statuses_are_unassessed.test.ts` asserts both halves plus the three-bucket sums, and documents the JS traps (`null < 80` is **true**, `0 || 'x'` hides a real zero).
- **`auto_detected_count` no longer counts orphans.** `/posture` returned `auto_detected_count=52` against `total_assessed=50` — arithmetically impossible, and the surplus was exactly the **10 orphaned attestations** (3 `nist-ai-rmf` keyed by section string, 7 `finos-air` on retired `AIR-D-*`/`AIR-P-*` ids). Every other count in `get_framework_summary` already filtered them via `is_known_control`; this one ran over raw stored rows, overstating the machine-verified estate by 20% on the one number a reader uses to judge it. `get_compliance_posture` now asserts `assessed + not_assessed == total` and `auto_count <= total_assessed` in code, so the next version of the defect cannot reach a caller. The orphans remain visible on each framework's `orphaned_attestation_count` — `_apply_auto_detection` upserts without deleting, so a re-scan adds honest rows *alongside* them and filtering is the structural fix.

Latest wave (AI Estate Inventory + hardening, account-verified):

- **AI Estate Inventory** — the "AI Estate Inventory" page at `/govern/data/inventory` (`govern/data/AiEstateInventory.tsx`), reachable from the Data Governance landing (Lineage tab), over `governInventoryApi.resources()` (`GET /govern/governance/inventory`, source `resourcegroupstaggingapi:GetResources`) surfaces every tagged AWS resource supporting the AI estate, grouped by service, with an `ai_related` flag derived from the service namespace (bedrock/sagemaker/etc.) plus ai/genai/llm/agentcore tag heuristics (~500 resources incl. bedrock-agentcore/lambda/eks; account IDs masked server-side).
- **cost/by-model 422 fixed** — `useLiveMetrics` and `useLiveKPIs` called `governCostApi.byModel(30)`, but the endpoint caps `months` at 12 → 422 on the Command Center; both now request `byModel(12)`. **Superseded by the integration-audit wave below:** `byModel(12)` fixed the 422 but left the page rendering three different cost windows at once, so both call sites now use the shared `COMMAND_CENTER_COST_MONTHS` (= 3).
- **Canonical Bedrock model names in by-model cost (unblocks the Model Inventory cost join)** — `GovernCostService._model_from_usage_type` emitted two naming styles for one family (`Claude4.5Opus` next to `Claude Opus 4.8`) and could leak a metered-unit suffix (`-1h`, `-token-count`) as a model name. It now strips the metered unit whole (anchored on the required `-tokens`/`-token-count` marker so a real SKU fragment such as a `-1m` context window is preserved) and normalizes BOTH USAGE_TYPE formats to Bedrock's catalog display name, `<Family> <Tier> <Version>` — `Claude Opus 4.5`, `Claude Sonnet 4.6`, `Nova Pro`, `Nova 2 Lite`. That is byte-identical to the `govern_models` catalog `name`, so `LiveModelInventory`'s existing `normalizeKey` bridges cost rows to CloudWatch model ids with no extra normalizer: "Cost (3mo)" went from 4/10 to 9/10 in-use models joined against the live account (the tenth, `amazon.titan-embed-text-v2:0`, has genuinely $0 spend). Row count and window total are unchanged (28 rows / $24,873.52 over 6 months), so no SKU was merged or split; `cost/token-costs` still derives the cache and input-vs-output split from the raw usage type. `finops/TokenEconomics.tsx`'s `MODEL_COST_MAP` was updated to the canonical names (its `normKey` deletes separators and strips id date stamps, so date-stamped ids still need that explicit map).
- **Account-ID masking hardening** — the shared `mask_account_id` helper (`core/security_utils.py`) used a `\b` word boundary that missed 12-digit account IDs adjacent to `_` (e.g. inside resource names/ARNs); switched to digit lookarounds, and masking was extended to the IAM vendor-access ARNs/`resource_scope` and the Bedrock inference-profile/prompt-router ARNs. All govern live endpoints verified leak-clean.

Latest wave (integration-audit fixes — four joins and windows that could not hold):

- **Per-deployment guardrail binding in data lineage** — `data/useDataGovernance.ts` built every deployment's lineage graph from `guardrails.filter(g => g.status === 'active').forEach(...)`, i.e. it attached EVERY active guardrail to EVERY deployment. Two false claims followed: each flow showed an identical guardrail chain, and `protectionStatus.hasGuardrails` was true for every deployment in the account as soon as ONE guardrail existed anywhere in it. The lineage join now matches `deployment.parameters.GUARDRAIL_ID` against `guardrail.guardrail_id` — the same binding `DeploymentList.tsx` and `DeploymentDetail.tsx` already read to render Protected vs Unprotected. A deployment with no `GUARDRAIL_ID` gets **no** guardrail node and `hasGuardrails: false` (measured absence — the deploy record is the register of what was attached). A `GUARDRAIL_ID` matching no known template is surfaced as a **dangling reference** (`DataLineageFlow.danglingGuardrailId` plus a `status: 'error'` node) and leaves all three protection flags `null`, because something IS attached in AWS whose config is unreadable here and neither "protected" nor "unprotected" would be measured. **Was not fixed by this change, and now is:** the identical cartesian product in `agentProfiles` in the same file was left MockDataBadge-gated and referenced by name from `DataOntology.tsx`, `AgentDataProfiles.tsx` and `DataGovernanceLanding.tsx`. See the "guardrail binding reaches the agent profiles" wave below — the two call sites now share one resolver precisely so a correction cannot land on only one of them again.
- **Chargeback no longer joins two disjoint id namespaces** — `finops/Chargeback.tsx`'s computed path keyed its domain map on the REGISTERED use case id (`uc-<10hex>`) and looked it up with `spendRow.use_case_id`, which is the **Foundry slug** the money was billed under (`govern_cost_service`: "`use_case_id` / `foundry_slug` is the token the money was recorded under"). The namespaces are disjoint, so the lookup missed on every row, 100% of the dollars landed in `Unattributed`, and the header still badged the view `Computed`. `AwsUseCaseSpend` in `api/client.ts` was dropping the four scope fields the backend already emits; it now carries `foundry_slug` / `scope_use_case_id` / `scope_source` / `scope_note`, and the join runs on `scope_use_case_id` (set server-side only when exactly one registered use case claims the slug). Rows the server could not resolve still fall back to `Unattributed`, but the attribution rate is now stated next to the badge, the `Unattributed` group explains that bucket and its operator fix, and each unresolved line carries the server's own `scope_note` on hover.
- **Foundry slug no longer linked into the Agent Registry** — `FinOps.tsx`'s "Cost per Deployed Use Case" table linked each row to `/govern/agents?agent=<use_case_id>` with the tooltip "Open this deployed agent in the Agent Registry". `AgentRegistry.tsx` resolves `?agent=` against `allAgents.find(a => a.id === openAgent)`, and those ids are prefixed (`live-`, `frontier-`, `agentcore-`, `build-`), so a slug matched none and the link always landed on AgentDrawer's "No agent in the registry matches ..." state — which then blamed a stale link for a mismatch that is structural. The link is **removed**, not repointed: no route resolves either identifier on that row (the registry keys by agent id, and `scope_use_case_id` has no detail route — `/use-cases?record=` only selects a tab, nothing consumes the value). The cell is now plain monospace text whose tooltip names the namespace and the resolved anchor when there is one, and a card-level Agent Registry link (which makes no per-row claim) was added below the table.
- **One cost window on the Command Center** — `/govern/command-center` rendered three cost windows simultaneously, all badged Live: `GovernanceCommandCenter.tsx` `byModel(3)`, `metrics/useLiveMetrics.ts` `byModel(12)` and `useLiveKPIs.ts` `byModel(12)` — roughly a 4x discrepancy between two numbers on one screen. All three now use `COMMAND_CENTER_COST_MONTHS` (exported from `useAwsCost.ts`), which is **3** because the page's PRIMARY cost feed is the backend aggregator `govern_command_center.py` `fetch_cost`, hardcoded to `get_by_model(months=3)` — standardising on 12 would have left the page disagreeing with its own primary feed, and the API was out of scope. The tile now labels its period ("Total · trailing Nd", and "one month (illustrative)" on the non-live branch, which shows a different period entirely). The `COST_WINDOW_DAYS = 365` literal in the cost-per-task rate was replaced with `deriveCostWindowDays(period_start, period_end)` — the response's own span — and the metric now skips rather than publishes when the span cannot be derived; its source string names both windows (`Cost Explorer Nd ÷ CloudWatch 7d, each as a daily rate`). Cost and invocation windows are **still different by design** (7-day CloudWatch), so the daily-rate normalisation in `AIQualityMonitor.costPerInvocationDaily` and in `useLiveMetrics` remains load-bearing, and the "Cost per Invocation" tile description now names both periods.

Latest wave (data-governance module swept end to end, 17 components audited):

A read-only audit of every component and hook under `govern/data/` found that the
guardrail-binding fix from the previous wave had **landed on dead code**:
`useDataGovernance.lineageFlows` had zero consumers, while `/govern/data/lineage` renders
`useDataLineage`, which still carried the original cartesian product. The duplication is
now ended at the real seam - `useDataLineage` IMPORTS `resolveBoundGuardrail` /
`deriveProtectionStatus`, so the join exists once - and the rendered path is the tested
path (`test_guardrail_binding` 13 -> 21 cases, with `buildProtectionFlows`/`buildGraph`
exported). The original miss survived precisely because the only tested copy was the one
nothing rendered. **Lesson worth keeping: a fix is not verified until you have confirmed
the surface it fixes is the surface that renders.**

- **The lineage page now reads a real graph.** `GET /govern/sagemaker/lineage` was live and
  ignored: 14 artifacts, 2 contexts, 15 associations. 12 of those 15 associations
  reference an ARN that `ListArtifacts`+`ListContexts` never returns (SageMaker's trial
  components are not enumerated there), so a node is synthesised from the type the
  association record itself declares, flagged `referenceOnly` and counted separately.
  The old fabrication was worse than the audit said: `caller.call_count` NEVER exists
  (the field is `event_count`), so every caller got `floor(2341/4)` = 585 invocations;
  `caller.principal`/`service` are absent, so real identities were replaced by
  `Caller N`; and `by_model` is an ARRAY, so `Object.keys()` gave indices - the model
  node was labelled `0` with `[object Object] invocations`.
- **`RagSecurityControls` reported a failing assessment nobody had performed.** The
  landing page renders it with no `controlStates` prop, so state was `{}` every mount and
  it unconditionally showed "Critical Controls Missing · 0 of 8 · 0%" over a rose
  progress bar with **no badge at all**. It now has a first-class `not-assessed` state:
  no percentage and no progress bar exist until something is answered (`number | null`,
  never 0), and the footer says the answers live in this browser tab only.
- **`DataMetadata` swapped 12,500 invented documents for the real inventory.** Its badge
  already named Bedrock Knowledge Bases - an endpoint that existed and was wired
  elsewhere. Now live: 6 KBs, 11 data sources, 2 vector stores, 2 embedding models, and
  a note that Bedrock reports no per-document counts or confidence scores, so none are
  shown.
- **The readiness score scored sources it never read.** Three dimensions scored an
  invented 20 for an unfetched feed, a fourth published a hard 0/100 when AWS Config is
  simply not enabled, and the PII dimension divided 24 measured types by a hardcoded
  target of 20 - the single highest score in the ladder. Overall readiness moves
  **67/100 over 6 dimensions to 60/100 over 5**. Glue Data Quality reports itself NOT
  live with zero rules on this account, so it is correctly excluded and the callout names
  both exclusions.
- **Ontology and glossary wired, with three findings that changed the design.** Glue
  tables carry **no columns** through this API (`GlueTable` is `{name, table_type}` and
  drops `StorageDescriptor.Columns`), so Properties renders an em dash rather than an
  invented list. The glossary could NOT be seeded from domain descriptions as planned,
  because `govern_data_catalog_service.py` synthesises `f'Database: {db_name}'` when Glue
  has none - that would have manufactured a term whose definition is its own name. And
  the two catalog endpoints DISAGREE (`algo_data` vs `aws:cloudtrail`) purely because one
  reads `AWS_REGION` (us-east-2) and the other `GOVERN_AWS_REGION` (us-east-1) - the
  documented control-plane region trap, now disclosed in the UI.
- **`shortenModelArn` rendered 5 of 6 embedding models as the string `"0"`.** It fell back
  to the segment after the final `:` when there was no `/`, and `ListKnowledgeBases`
  returns BARE ids - so `amazon.titan-embed-text-v2:0` became `0`. Identical root cause
  to the backend `_ARN_TAIL` copies fixed earlier; it now delegates to `modelKey.bareModelId`,
  whose docstring calls the trap out. A model id is not splittable on `:` because the
  version suffix IS a `:` segment.
- **Three consumer sites adopted the new honesty flags.** `last24hEvents` is zero both
  when telemetry FAILED and when no guardrail exists to generate traffic, so
  `last24hEventsLive` / `last24hEventsStatus` now gate the tiles on
  `DataGovernanceLanding` and `AgentDataProfiles`; the landing page's
  `${readiness.overallScore}/100` gained a `== null` branch that would otherwise have
  rendered `null/100`.
- **Dead code removed, each verified with word-boundary greps rather than substring
  matches** (two substring hits were false positives - a doc comment, and
  `READINESS_OVERALL_TARGET`, a different constant in a different file): the unreachable
  Recent Protection Events panel plus its `recentDataEvents` export - unreachable because
  `recent_events` is hardcoded `[]` and `/govern/guardrails/telemetry` is a CloudWatch
  METRIC rollup with no per-request records - and seven orphaned seeded constants
  (`METADATA_EXTRACTION_STATS`, `READINESS_OVERALL`, `LINEAGE_FLOWS`,
  `PROVENANCE_RECORDS`, `ACCESS_MATRIX`, `AI_COST_DATA`, `RESPONSIBLE_AI_METRICS`),
  ~11KB. `DataTaxonomy`'s `hierarchyDepth` was `some(n => n.children?.length) ? 2 : 1` -
  structurally incapable of exceeding 2 while rendering as "levels deep" - now a real
  recursive depth. `DataMaturity` plotted unanswered radar dimensions as 0.
- Also: two no-op buttons removed (an "Add Term" that toggled a flag no JSX read, and two
  toast-only "Import" buttons), and a capability fabrication - the glossary asserted in
  the present tense that AVA "automatically injects relevant definitions into system
  prompts", for which no code exists.

Exemplary and left alone: `DataSensitivity` and `AiEstateInventory` (live/mock ternary,
honest not-live branch, live-and-empty treated as a real answer), and
`DataGovernanceLanding`'s "Data Protection Coverage" card, whose per-tile badges and
`total > 0 ? pct : null` pattern are the model the rest of this wave copied.

Latest wave (component lineage reaches the UI):

- **Component lineage on the agent drawer** — `GET /govern/fleet/{agent_id}/lineage` existed and had no consumer, which by this module's own standard is a dead backend. `AgentLineagePanel.tsx` now renders it inside `AgentDrawer` (mounted from `AgentRegistry.tsx`, so it is reached by clicking any row at `/govern/agents`, or directly via `?agent=<id>`). It addresses HKMA Annex C(b)'s "clear component lineage" for incident root-cause work: for an AgentCore runtime it shows the execution role, code artifact, workload identity, network mode, platform version, gateways and tool groups — **each labelled with the AWS API it was read from**, so an auditor can re-derive it. Registry ids are `live-<platform>-<id>`; the panel extracts the bare id and requests `agentcore-<id>`. Three design points worth keeping: (1) the `unmeasured` list gets its own block rather than a footnote, because the model (inside the code artifact), which gateways THIS agent calls (no AWS API maps a runtime to its gateways, so the listed gateways are account-level) and outbound third-party services are never readable, and a dependency graph presented as complete is worse for an incident reader than one that states its own edges; (2) `live: false` renders as "components unknown", explicitly **not** as "no dependencies"; (3) a classic Bedrock agent or a seeded row renders an honest "no equivalent dependency data" instead of firing a request that would fail, since the data comes from `GetAgentRuntime`. Two components carry a governance signal and are tinted amber: `network: PUBLIC` ("not VPC confined") and a gateway with no policy engine ("no policy evaluated"). Verified live against the account: 7-8 measured components and 3 named gaps per runtime, with the account ID masked inside the AgentCore build-bucket name.

Latest wave (Compliance Center: measured coverage split from the illustrative checklist):

- **The compliance posture score was mostly seeded literals under a Live badge; it is now two numbers that cannot be blended.** `/govern/compliance` (`ComplianceCenter.tsx`, routed from `App.tsx` as `<GovernWrapper><ComplianceCenter /></GovernWrapper>`) rendered one "Avg Framework Score" of 86%, computed as the fraction of non-`not-started` controls whose status literal read `pass` — **680 of 794 applicable, out of 826 controls total** in the TS constant `COMPLIANCE_CENTER_FRAMEWORKS`. Measured against the live backend, only **14** of those 826 statuses came from anywhere but `mockData.ts`. The page-level badge nonetheless claimed "Live attestations from the control-plane backend" whenever `apiLive`, which is true as soon as the backend holds *any* attestation. A new `basis` concept (`controlBasis.ts`) splits the two:
  - **Measured coverage** — numerator = controls with basis `measured` or `attested`; denominator = the frontend catalog's own count of the rows it is rendering (826). Carries `LiveDataBadge live={backed > 0}`. On the current catalog and account this reads **14 of 826 (1.7%)** on first paint and **24 of 826 (2.9%) — 12 measured, 12 attested** once the Frameworks/checklist view has run its evaluators. It is a *coverage* figure, so a measured `fail` counts exactly as a measured `pass`: the question is "did we look?", not "did we pass?".
  - **Framework checklist** — the seeded completeness figure, titled "Framework Checklist (illustrative)", carrying `MockDataBadge` and stating its own denominator inline ("680 of 794 applicable (826 total) marked compliant — reference data, not a measurement"). The 86% lived here and nowhere else. **SUPERSEDED by the "control catalog stopped asserting verdicts" wave above:** the seeded statuses this figure counted are all `not-started` now, so there is no denominator and the tile renders `—`. Confining the 86% to one labelled tile was the right first move; deleting the number it was computed from was the second.
- **`basis` is derived at the two merge points, never authored.** `measured` is stamped by `useControlEvaluation.mergeControl` (the only code that overwrites a status from a live AWS read); `attested` by the framework merge in `useComplianceAttestations` when a stored attestation resolves on `framework_id` + `ctrl.id`; `seeded` is the default that `basisOf()` returns for a control carrying no provenance. **Nothing was hand-annotated into `mockData.ts`** — only the `ComplianceControl` type gained the optional `ControlProvenance` fields, and `test_control_basis.test.ts` asserts that every control in `COMPLIANCE_CENTER_FRAMEWORKS` still tallies as `seeded`, so a literal `basis:` written into the catalog fails the suite.
- **Page badge is a counter, not a provenance claim.** It reads "N of 826 controls measured" beside a `MockDataBadge`. A page-level badge can never be Live under this module's own rule, because the page scope always includes the seeded remainder. Two further bespoke pills were removed for the same reason: the posture strip's header `LIVE`/`Demo` pill (which vouched for five tiles of mixed provenance at once) and the framework selector's pulsing green `LIVE` pill (which sat above fifteen seeded progress bars). Provenance is now **per tile**: `MockDataBadge` on Revalidation / Control Gaps / Framework Audit Dates (all arithmetic over seeded `dueDate` / `status` / `lastAudit` literals), `LiveDataBadge live={...}` on Measured Coverage and AWS Config Rules. The "Attestations" tile was renamed **Framework Audit Dates** because it counted `fw.lastAudit` literals and never counted an attestation.
- **Per-row `BasisChip`, and the status pill it qualifies.** Each control row carries one compact chip — `Measured` (emerald), `Attested` (blue), `Illustrative` (quiet slate, dashed) or `No verdict` (amber) — so a measured `pass` is distinguishable from a seeded one. One chip, not two: this is a dense two-up grid that already carries an id pill plus criticality and control-type badges, so a no-verdict row shows the amber chip *instead of* its basis chip and states in its tooltip that the status beside it is unmeasured. Both exports carry it too (`Status Basis` + `Basis Source` CSV columns with a header block stating the split; `measuredCoverage` and `checklistCompleteness` as separate JSON keys, replacing the single `compliancePercentage`) — an audit artifact whose status column has no provenance has the same defect as a page with one blended score.
- **An unreadable evaluator result is no longer silently a not-applicable marking.** `ControlEvaluation.status` in `api/client.ts` was typed `'pass' | 'fail' | 'in-progress' | 'not-evaluated'` — two values the backend never sends, and missing three it does. The real wire enum (`backend/src/models/govern_controls.py` `EvaluationStatus`) is `pass | fail | partial | unknown | error`, so `mapEvaluationStatus` had no case for `partial`, `unknown` or `error` and its `default` branch collapsed all three into `'not-started'`: an in-flight control, a source with no evaluator, and a thrown AWS error all rendered as a grey "N/A" that reads as a deliberate not-applicable marking. The replacement `resolveVerdict` (exported from `useControlEvaluation`) returns `{kind: 'no-verdict'}` for `unknown`/`error`, and `mergeControl` then **leaves `status` and `basis` untouched** and sets `basisUnreadable` — because the backend looked and could not tell us, which is neither a pass nor a fail nor a measurement. Confirmed live: the three catalog controls whose declared source has no backend evaluator (`LLM07-1`/secrets-manager, `LLM10-1`/api-gateway, `LLM10-2`/cost-explorer) return `{status: 'unknown', confidence: 0}`, and under the old code each also rendered a **green `LIVE` chip reading "(0% confidence)"** next to its auto-detect source, because that chip gated on `liveEvaluations.has(id)` rather than on an actual verdict. It now gates on the derived basis, and a declared-but-unevaluated source says "(not evaluated)".
- **The same mis-typed mapper existed in four framework deep-dive views** (`CriAiRmfView`, `EuAiActView`, `NistAiRmfView`, `OsfiE23View`), each with a private `liveControlStatus` copy that type-checked while returning the raw strings `'partial'`, `'unknown'` and `'error'` into a four-member control-status field — a value no `STATUS_CONFIG` entry exists for. All four now share `resolveVerdict` and keep the seeded status when there is no verdict. Widening the response type is what surfaced them; nothing else would have.
- **Two stale literals corrected.** The comment in `useComplianceAttestations.ts` read "24 of 806 controls are measured", which conflated two quantities and had both numbers wrong: 24 is the number of attestations **stored**, not controls measured (10 of them resolve to no control — the 3 nist-ai-rmf rows still send `section` values like "GOVERN 1.6", and 7 finos-air rows still use `AIR-D-###`/`AIR-P-###`, i.e. exactly the ids the comment claimed the 2026-09-14 re-key had fixed), and 806 was the pre-HKMA checklist total. The hook now exposes `catalogControlCount` / `storedAttestationCount` / `attestedControlCount` as **derived** values, and the Measured Coverage tooltip states the stored-vs-resolved gap rather than papering over it. Also fixed: `typeStats` in `ComplianceCenter.tsx` read `mergedFramework` but listed `[framework]` as its dependency, so the control-type stats panel never recomputed when evaluator verdicts arrived and reported seeded statuses beside measured rows.
- **The 826-vs-301 frontend/backend control-total mismatch is now FIXED, structurally.** It was previously deferred here as "deliberately NOT fixed — the ids genuinely do not align". There were two hand-maintained control catalogs: `COMPLIANCE_CENTER_FRAMEWORKS` (826 controls, with ids, labels and sections) and `FRAMEWORK_META` in `backend/src/api/routes/govern_compliance.py` (the same 15 framework ids, 301 controls, as integer literals). `total_controls` is the denominator of `/posture`'s `coverage_pct` and `assessed_pct`, so the module reported two estate sizes at once and which one a card showed moved with provenance rather than with the estate.
  - **The frontend catalog is the source of truth; the backend derives from it.** `complianceCatalogSource.ts` reduces `COMPLIANCE_CENTER_FRAMEWORKS` to the structural facts the backend needs (`id`, `label`, `section` per control; `id`, `name`, `short_name` per framework), `scripts/generate-compliance-catalog.mjs` writes that to `backend/src/data/compliance_catalog.json` by loading the real TS module through Vite, and `backend/src/core/compliance_catalog.py` reads it at import. `FRAMEWORK_META` is now a comprehension over that artifact — there are no integers left to edit.
  - **It carries no statuses, deliberately.** Every status in `mockData.ts` is a seeded literal; serving one from the backend would dress reference data as an assessment and leave the `measured | attested | seeded` basis nothing to discriminate. `status` / `evidence` / `owner` / `lastReviewed` / `dueDate` / `basis` are all excluded, and both drift tests assert their absence.
  - **Anti-drift is enforced on both sides.** `src/tests/test_compliance_catalog_drift.test.ts` re-runs the derivation and compares it byte-for-byte with the committed artifact, so editing `mockData.ts` without regenerating fails `npm test`. `backend/tests/test_govern_compliance_catalog.py` asserts `FRAMEWORK_META` is exactly the catalog plus the three alias ids, that no `total_controls` is a number which is not a real control count, that every framework id which previously passed the attestation write gate still does, that the 14 resolving stored attestation keys still resolve and the 10 orphans are still orphaned, and — for the first time — that every `control_id` the auto-detector writes exists in the catalog. `node scripts/generate-compliance-catalog.mjs --check` is the same gate for CI.
  - **What moved in the numbers:** `/posture` now reports **15 frameworks / 826 controls** (was 15 / 301). Ten per-framework totals grew (`cri-fs-ai-rmf` 45→274, `mitre-atlas` 14→74, `naic-ai` 16→74, `eu-ai-act` 19→65, `nist-ai-rmf` 15→62, `iso-42001` 16→61, `finos-air` 34→46, `sr26-2` 16→36, `osfi-e23` 15→26) and two shrank where the old literals over-counted (`data-sensitivity` 14→13, `owasp-llm-top10` 24→22). Nothing about the attestation store changed, so **assessed percentages FALL**: 24 stored attestations are 2.9% of 826 rather than 8.0% of 301. The lower figure is the honest one. Measured coverage is unchanged at **14 of 826** — the catalog unification neither orphaned a resolving attestation nor resolved a new one.
  - **`framework_name` is the catalog's short name.** It is rendered into a fixed 80px `truncate` box in `GovernanceCommandCenter`'s compliance bars and interpolated unguarded into `governProgram.ts`'s action labels, so a full instrument name silently clips there. The unambiguous name (`NAIC AI Systems Evaluation Tool`, `Colorado AI Act (SB 26-189)` — both fact-checked, both carried verbatim in the catalog) is served as `full_name` by `GET /govern/compliance/catalog`.
  - Every surface quoting 826 still sources it from the frontend catalog it is counting and still says so. The difference is that the backend now agrees with it.

- **The Agent Registry stops publishing two placeholder numbers** — `useAgentRegistry`'s live mapper has to invent ownership and incidents, because the agent-discovery APIs (ListAgents / ListAgentRuntimes) carry neither: it stamps `owner: 'AWS Account'` on every discovered agent and writes a literal `incidents: { count90d: 0, openCount: 0 }`. Both inventions read as reassuring measurements. The ownerless KPI therefore showed **0** against a fleet the server measures as **8**, because the mapper's placeholder owner meant the ownerless test could never fire for a live row; and the "High-Scope (L3+)" card's sub-line summed `incidents.openCount` to a structural **0** while the fleet reports **20** open. The fleet service measures both for real — ownership by joining the use-case declarations (HKMA Principle A.2), incidents by joining the Operations store — so a new `useFleetGovernanceFacts` hook reads `fleet/summary` and `fleet/exceptions` and the Registry uses those. The dead `openIncidents` derivation is **deleted**, not left unused, so the fabricated figure cannot drift back into a card. Three deliberate details: the hook is NOT gated on `awsConnected` (both responses carry their own `live` flag, and gating on an unrelated ListFoundationModels probe only added a race where a measured count briefly read "unmeasured"); `loading` is kept distinct from `null`, since "not yet known" is a different claim from "the server could not measure it"; and the `ownerless` chip/filter counts still come from the client-side test, which is correct for the chips because they must match the rows the table renders. The card keeps a `MockDataBadge` because its headline (autonomy scope) is still a mapper constant — only the sub-line became measured, and the badge now says exactly that.
- **Per-agent incident history on the agent drawer** — `AgentDrawer`'s Incident History said "No incident source is joined to individual agent ids". That was true when written and is now stale: the fleet service's `_apply_open_incidents` joins the Operations store per agent. The drawer takes an `openIncidents?: number | null` prop and renders **three** distinct states rather than collapsing to two — a count, a measured zero ("No open incidents"), and `undefined` meaning nobody checked. The join is by **name**, not id: the fleet service keys agents `bedrock-*`/`agentcore-*` while a registry row id is `live-<platform>-<id>`. Only the OPEN count is measured, so the panel states that the 90-day history is still unresolved per agent and claims no trend or last-incident date — otherwise the measured number would imply the unmeasured one. Verified live: `soctriage_soctriage` renders "1 open" under a Live badge, and the fleet totals (8 ownerless, 20 open) match the API.

Latest wave (the guardrail binding reaches the agent profiles — last fabrication cleared):

- **The guardrail-to-agent fabrication is gone from `agentProfiles`, the last place it lived.** `data/useDataGovernance.ts` still built every deployment's protection profile from `guardrails.filter(g => g.status === 'active').map(...)` under a comment reading `ILLUSTRATIVE APPROXIMATION` — EVERY active guardrail attached to EVERY deployment — and derived `piiEntitiesProtected` / `sensitiveRegexes` / `contentFiltersActive` from `guardrails.flatMap(...)` across the whole account while rendering them **per agent**. So per-agent coverage was identical across the fleet and the "PII types protected" on an agent card was an account-wide total. The join now matches `deployment.parameters.GUARDRAIL_ID` against `guardrail.guardrail_id`, and the PII/regex/filter sets are scoped to the bound guardrail only.
- **Both call sites share ONE resolver, which is the actual point.** The identical defect was fixed in `lineageFlows` a wave earlier and the `agentProfiles` copy survived, because the join was written twice. `resolveBoundGuardrail(deployment, guardrails)` and `deriveProtectionStatus(binding)` are now exported from the hook and used by `lineageFlows`, `agentProfiles` **and** the `summary` memo, so the next correction cannot land on a subset. `test_guardrail_binding.test.ts` (13 cases) pins the invariants, including the cartesian-product regression itself: two deployments bound to different guardrails must get different protection.
- **Three states, and `null` is not `false`.** `AgentDataProfile` gained `protectionStatus` (the same `boolean | null` tri-state contract `DataLineageFlow` already documented) and `danglingGuardrailId`, and `dataProtectionSummary`'s three fields are typed `string[] | null`. A deployment with **no** `GUARDRAIL_ID` gets an empty guardrail list and `false/false/false` — a measured absence, because the deploy record is the register of what was attached and it names nothing. A `GUARDRAIL_ID` matching **no** known template is a **dangling reference**: it is surfaced by name and leaves all three flags `null`, because something IS attached in AWS whose config is unreadable here, so neither "protected" nor "unprotected" is measured. Typing the summary `string[] | null` rather than defaulting to `[]` is load-bearing — `tsc` surfaced exactly the nine consumer sites that would otherwise have rendered an unknown as a measured zero, and nothing else would have found them.
- **The summary's guardrail counter never worked, for a separate reason.** `agentsWithGuardrails` came from `Object.keys(d.parameters).some(k => k.includes('guardrail'))` — a case-**sensitive** substring test against a parameter spelled `GUARDRAIL_ID`. It therefore never matched, so the counter was structurally 0, `agentsWithoutGuardrails` was the entire fleet, and the landing page's "Guardrail Coverage" tile would have rendered 0% for a fully guardrailed account. It also tested only for the key's PRESENCE, so a dangling id would have counted as protected. There are now three mutually exclusive buckets summing to `totalAgents`: `agentsWithGuardrails` / `agentsWithoutGuardrails` / `agentsWithUnresolvedGuardrails`.
- **Badges moved per value, not blanket-flipped.** Three components gated on this data being fake **by name**, and all three would now under-claim measured data:
  - `data/AgentDataProfiles.tsx` — page header, Guardrail Coverage donut and per-agent control bars go `MockDataBadge` → `LiveDataBadge`; `MockDataBadge` is no longer imported at all. The donut gained a third **Unmeasured** slice so a dangling reference has somewhere to go instead of being rounded into "Unprotected", the coverage percentage divides by the **measured** population only, and agents with an unreadable binding are omitted from the bar chart rather than drawn as a zero-height bar. The unconditional "Illustrative protection coverage" banner became a banner that renders *only* when something is actually unresolved.
  - `data/DataOntology.tsx` — "Agents Using Ontology" goes `MockDataBadge` → `LiveDataBadge` with the same `source` string as the sibling view, and the per-value `(illustrative)` suffixes on the Guardrails and PII chips are replaced by the real numbers. A dangling row renders "Guardrail: unresolved · PII unknown" in amber instead of a number.
  - `data/DataGovernanceLanding.tsx` — the one card-level `MockDataBadge` named two gaps at once ("Bedrock agent guardrail associations + PII coverage baseline"). Only the first is fixed, so provenance moved **per tile**: Guardrail Coverage and Active Guardrails are `LiveDataBadge`, while **PII Detection stays `MockDataBadge`** because its denominator is still `PII_COVERAGE_TARGET`, a hardcoded constant — a percentage whose denominator is invented is not a measurement, and the guardrail join does not touch that.
- **An empty denominator is not 0%.** The three coverage tiles rendered a rose `0%` when their denominator was zero. With no deployments there is nothing to be a percentage *of*, and a red 0% reads as measured failure rather than an empty estate, so `pct` is `number | null` and renders `—` with a tooltip saying why. The landing strip's Deployments sub-line also stopped claiming "no guardrail params" when there are no deployments at all.
- **Verified against the live account, and the honest answer is that nothing is bound yet.** `GET /api/v1/deployments` returns `[]`, and that is a genuinely empty table rather than the route's missing-table fallback (`list_deployments` returns `[]` on `ResourceNotFoundException`): `fsi-control-plane-deployments` is `ACTIVE` with 0 items in **us-east-2**. So **0 deployments carry a `GUARDRAIL_ID`, because there are 0 deployments** — every agent surface correctly shows its empty state, and an empty join result here is the right answer, not a bug in the join. The guardrail catalog is live and non-empty for contrast: 11 templates (7 `active`, 24 PII entity types) from `fsi-control-plane-guardrails` in **us-east-1** via `GUARDRAILS_TABLE_REGION`. Worth noting for when deployments do exist: the two stores are in **different regions**, so a `GUARDRAIL_ID` written by a deploy and the template it should match are not co-located, which makes the dangling-reference branch a realistic production state rather than a defensive one.

### Agentic observability: the Agent / Session / Trace / Span / Tool ladder (2026-10-30)

Driven by the AWS builder article *Multi-Tenant Observability on Amazon Bedrock and AgentCore*, whose finest attribution grain is **agent / session / trace / span / tool**. Every figure below was measured in us-east-1 on 2026-10-30, not inferred.

- **The spans were always richer than the reader.** `_TRACE_QUERY` fetched `@message` and parsed ids, timing and status out of it, but never the two attribute families that make agentic telemetry useful. Three `parse` lines now extract `gen_ai.usage.input_tokens`, `gen_ai.usage.output_tokens` and `gen_ai.request.model`, and `tool_name` is derived from the `execute_tool <name>` span name. **Cost: zero.** `parse` runs over an `@message` the query already fetched, so there are no extra API calls and no extra scanned bytes. Measured on 154 live spans: 30 tool spans (28 distinct tools), 56 carrying tokens and a model id.
- **Read `request_model`, never the span name.** Half the model spans are named just `chat` and carry the model id only in the attribute; the other half are named `chat <model>`. Parsing the name would have silently missed 50% of model attribution. The UI renders the id separately only when the span's own name does not already contain it, so nothing is printed twice.
- **The tool rung stops at the tool, deliberately.** `tool_name` is set only for `execute_tool <name>`. The ADOT botocore spans one level below it (`KMS.ListKeys`, `SecurityHub.GetFindings`, `Bedrock Agent Runtime.Retrieve`) are what the tool *did*, and labelling them as tools too would report one invocation as two and put an AWS API name in a field meant to hold a name the agent declared. They remain readable by `operation_name` and `span_kind`, and the explorer already categorises them as "Downstream API call".
- **`GET /govern/agentcore/sessions` adds the session rung and costs no AWS call.** It reads the TTL-cached span set `/traces` already returns and groups it by `session.id`, so the two views can never disagree about a window. Every honesty field (`live`, `source`, `note`, `coverage`, `window_queried`) is passed through rather than recomputed: a rollup of a partial read is a partial rollup. `truncated` is set when the span row limit was the binding constraint, under which every count and sum is a floor. Verified live: 10 sessions over 154 spans, `live: true`, `window_queried: true`, `truncated: false`, 0 spans without a session id.
- **TOKEN COUNTS NEST, so a naive sum triples them.** This is the sharpest trap in the whole feature and it is worth stating with the numbers. The framework span reports the whole-invocation total, and the INTERNAL `chat` wrapper duplicates the CLIENT span beneath it:

  ```
  invoke_agent Strands Agents   in=2202      <- the whole-invocation total
  |- chat              INTERNAL in=1467  --. the same model call,
  |  '- chat <model>   CLIENT   in=1467  --' reported twice
  '- chat              INTERNAL in=735   --.
     '- chat <model>   CLIENT   in=735   --'
  ```

  `SUM(input_tokens)` over all spans returned **111,648** across 10 live sessions for traffic that actually consumed **37,216** — exactly **3.00×**, and it would have rendered under a Live badge. So exactly one layer is summed (the CLIENT model calls, the requests that left the process) and the framework's own figure is carried separately as `framework_reported_input_tokens` with `token_totals_agree`, rather than being blended, averaged or hidden. **The two agreed on all 10 sessions**, which is the independent evidence that the CLIENT layer is the right one to sum. `spans_reporting_tokens` / `model_call_count` is the coverage: equal means the sum is complete, lower means it is a floor.

- **The documented session→log-stream join matched nothing.** `session.id` is byte-identical to the session segment of the runtime log stream name, which is the one genuinely non-inferential multi-hop join in this telemetry. But **two stream-naming formats coexist in the same log group**, and only the legacy one was documented here:

  ```
  runtime-logs-<session>                            <- modern, matches today
  <YYYY/MM/DD>/[runtime-logs-<session>]<uuid>       <- legacy, older streams
  ```

  A prefix built to the documented form returned **0 streams for all 10 live sessions**, while `runtime-logs-<session>` matched exactly 1 each. `log_stream_prefixes` is therefore a LIST, modern first, to be tried in order — and the bare session id is never offered, because it matches neither. Resolved against AWS across 3 runtimes to confirm.
- **Gates.** `test_govern_agentcore_trace_fidelity.py` grew from 121 to 140 tests. Thirteen mutations were applied and every one goes red, including the two that matter most: summing all layers (5 failed) and collapsing an absent token count to 0 (2 failed). One of the new tests was initially **unfailable** — it claimed to guard the `r` prefix on `_TRACE_QUERY`, but `"\."` and `r"\."` are the same string in Python and differ only by a warning, so dropping the `r` changed nothing. It was replaced by a source-level assertion that does fail, plus a separate test for the realistic regression (someone "fixing" the warning by writing `\\.`, which makes the regex match nothing).
- **Fleet prerequisite, done separately.** None of this is visible for an agent that emits no child spans. 9 of the 31 runtimes were uninstrumented, and fixing that turned out to be a rebuild rather than a config change — their S3 artifacts were 404 and **7 of the 9 had never called `app.run()`, so they had never bound a port or produced a single log event since deployment**, while reporting `status: READY` (which describes the endpoint, not the agent). All 9 now run and emit: 113 spans, 104 parented, 22 distinct tool spans, 43 carrying tokens. Code-based fleet instrumentation went 19/31 → 28/31; the 3 container-based runtimes carry the wrapper in their image CMD and cannot be confirmed from the API.

#### The session surface: `/govern/audit/sessions`

- **`AgentSessionExplorer.tsx`**, also mounted as the `sessions` tab of Audit & Incidents, first in the Assurance **Trail** group — before `traces`, because a session is the coarser rung and because the two share one cache entry, so opening sessions first makes the trace explorer free rather than the reverse costing twice.
- **Admission ledger ruling: EXCLUDED from the executive workspace.** Measured over HTTP against the rebuilt container on 2026-10-30: **11.117s cold, then 0.026s**. The cold figure IS the span query — the endpoint issues no AWS call of its own — and that is also why it cannot be configured cheap. Proven in the same run that the pair really share one entry: `traces` at the identical days+limit answered **0.023s** immediately after sessions filled it.
- **Verified in the running app, not just in tests.** Driven headless after the rebuild: 68 sessions from 332 spans over 7 days under a `Live (cloudwatch-logs-insights)` badge, 0 console errors. A representative row rendered `regulatory_qa · 1 trace · 11 spans · 11.08 s`, tokens `2,202 in / 542 out` with `2/2 model calls reported · framework 2,202 in`, cost `$0.00350 verified rate`, tools `2 / 2 distinct`, and a `Cross-checked` chip. The fleet tiles correctly read **"a FLOOR — 5 session(s) have partial coverage"**, so the honesty gating fires on real data rather than only on fixtures.

#### Cost: measured tokens, published rates, and three caveats that travel with the number

- **No new rate table.** Pricing goes through `core/model_pricing.py`, which is already the single rate table for the backend — there were once three disagreeing ones and a fourth here would have restarted that. The governed fleet's `us.amazon.nova-pro-v1:0` is **VERIFIED at $0.0008 / $0.0032 per 1K against the AWS Price List API**, so the arithmetic is checkable by hand: 2,202 in + 542 out = **$0.003496**, which is what the endpoint returns.
- **Priced per span, off that span's own model.** A session may call more than one model and the rates differ by up to 6x across the table, so one session-level model guess would misprice every span that did not use it. A model call that named no model is **not** guessed at — filling in the fleet's usual model is exactly the fabrication to avoid.
- **Three caveats, each its own field.** `cost_rate_provenance` is pessimistic: one unverifiable rate makes the whole total `best_known`, because a total is no more trustworthy than its weakest input (current-generation Claude models are Marketplace-billed and absent from the Price List API, so this is live rather than theoretical). `cost_is_floor` is true when a priced leg had no measured count — priced at $0.00, indistinguishable from a measured zero in the number alone. `unpriced_model_ids` names models with no rate, whose measured tokens contribute nothing, because a cost total that silently omits a model is worse than one that admits the gap.
- **`null` is not `$0.00`.** Nothing priceable renders as "— not priceable"; a measured zero renders as `$0.00`. And `formatUsd` keeps five decimals below a cent, because a session costs fractions of one and `toFixed(2)` would render the whole column as `$0.00`.
- **This is not billed spend, and the surface says so.** Cost Explorer reports per usage type per day and cannot be read per session at all. The column header is literally `Cost (tokens x rate)`.

#### Ceilings: `/govern/agentcore/token-ceilings`

- **Bedrock has no per-tenant or per-application hard cap.** Its native TPM/RPM quotas are per account, Region and model, so they cannot express "this agent may spend this much". Everything here is therefore an observation against a configured number, and `enforcement_available` is hardcoded **false** for the AgentCore fleet — not as a placeholder, but because no code path in this product can cap those agents' Bedrock spend. They call `bedrock-runtime` directly from inside the runtime, so no gateway sees the call. The LiteLLM gateway DOES enforce (alert at 80%, HTTP 429 at 100%, per-key RPM/TPM via `services/budget_enforcement.py`) but only for traffic routed through it, and the kill switch stops an *agent*, not its spend. The panel states this above the table, because a reader who skips it would read the rows as enforced limits.
- **THE ASYMMETRY, which is the point of the whole surface.** Measured usage is a FLOOR whenever token coverage is partial or the span query was truncated. A floor can **prove a breach** — the real figure can only be higher — but can **never prove compliance**, because the unmeasured remainder could be any size. So `ok` and `breached` are not symmetric verdicts, `*_claim_is_sound` carries that per row, and a floor-derived "Within" renders with an explicit `unproven` suffix. Nothing else in the module makes this distinction and it took a dedicated field to stop a green row reading as assurance.
- **There is deliberately NO default ceiling.** An invented number renders beside measured usage and acquires the same authority. An agent with no ceiling reports `unconfigured`, which is **not a pass**, and the panel says so in those words. Configured per day via `GOVERN_TOKEN_CEILING_DEFAULT` / `GOVERN_COST_CEILING_USD_DEFAULT` plus per-agent `GOVERN_TOKEN_CEILINGS` / `GOVERN_COST_CEILINGS_USD`; a malformed or non-positive entry is **dropped**, leaving the agent unconfigured, because a ceiling of 0 would make every agent permanently breached and read as a finding.
- **Graduated bands, not binary**: `ok` < 80% ≤ `warn` < 95% ≤ `critical` < 100% ≤ `breached`. Ceilings are configured per day and scaled to the requested window, with both the scaled figure and the window shown — comparing a 7-day total to a daily ceiling is the obvious way to get this wrong.
- **Verified live with ceilings set**: 9 agents, 3 in `warn` at 0.93–0.95 of a token ceiling, 6 `ok`, and 6 cost breaches against a deliberately tight $0.004/day — every verdict `sound` because the 1-day window measured completely. With no ceilings set, all 9 report `unconfigured` and the response names the exact env vars to set.

#### Gates for this work

`test_govern_agentcore_trace_fidelity.py` 121 → 152 tests, plus a new `test_token_ceilings.py` (33). **Twenty-eight mutations applied across the four phases, every one proven red.** Two of them initially came back GREEN and both were real findings about the tests rather than the code:

- A test claiming to guard the `r` prefix on `_TRACE_QUERY` was **unfailable** — `"\."` and `r"\."` are the same string in Python, differing only by a warning. Replaced with a source-level assertion plus a separate test for the realistic regression (over-escaping to `\\.`).
- `cost_is_floor`'s partial-coverage clause was **unguarded**: for a *priced* model, a span with no tokens already trips `unmeasured_priced_legs`, so the obvious test passed through the other clause. Only an *unpriced* model with no tokens crosses it, and that case now has its own test.

Worth recording as method: three mutations silently **no-opped** when applied through a bash heredoc, because backslash and `$` sequences do not survive the shell layering — and a no-opped mutation reads exactly like a weak test. Write mutations to a file and assert the anchor was found.

#### Coverage pass (2026-10-30, after the four phases)

Measured rather than asserted, and it found real gaps that review had not.

- **`core/token_ceilings.py` and `core/model_pricing.py` are at 100% statement AND branch coverage**; all 18 targeted functions across both plus the session/cost/ceiling code in `govern_agentcore_service.py` are fully covered. A whole-file percentage is meaningless for a 3,900-line service, so coverage is mapped per function (the missing-line list intersected with each function's own line range).
- **The two service methods I had added were entirely untested.** `get_sessions` and `get_token_ceilings` had **zero** coverage while the pure `roll_up_sessions` beneath them had full coverage — so the honesty-field passthrough, the `truncated` flag, the note composition, the per-agent bucketing and the **daily→window ceiling scaling** all had no gate. The scaling is the exact bug the code comments warn about (comparing a 7-day total to a daily ceiling) and nothing held it. Both now have dedicated classes, tested against a patched `get_traces`, which is the right unit boundary.
- **Span attribute coverage: AVA read 3 of 28 `gen_ai.*` attributes present on real spans.** Enumerated from 332 live span records rather than from the OTel spec. Three of the 25 unread ones were worth acting on, and measuring the impact **de-escalated two of them**:
  - **Cache tokens exist in four spellings** — `cache_read.input_tokens` / `cache_read_input_tokens` and `cache_creation.input_tokens` / `cache_write_input_tokens`, from different instrumentation versions. 13 of 332 spans carry them and **every value is zero**, so the cost was *not* understating anything; this is forward protection, not a bug fix. Now parsed (with the alternation both spellings require) and priced through two new functions in `model_pricing.py` — `price_cache_tokens` and `unpriced_cache_legs` — because the `cache_read`/`cache_write` rates had been in that table from the start with **nothing composing them**. A model with measured cache tokens and no cache rate now makes the cost a declared floor rather than being priced at zero.
  - **`gen_ai.tool.name` is a real attribute**, present on 30 spans, and it **agreed with the name parsed out of `execute_tool <name>` on all 30**. So the string-parsing was correct; the attribute is now preferred as better provenance, with the parse kept as the fallback for older spans that carry no attribute.
  - **Alternative token spellings (`prompt_tokens`/`completion_tokens`) affected 0 spans.** No missed data. Checked and dismissed rather than assumed either way.
- **Also measured: 5 of the 9 `AWS/Bedrock` CloudWatch metrics the guidance names are unread** — `InvocationThrottles`, `TimeToFirstToken`, `CacheReadInputTokens`, `CacheWriteInputTokens`, `EstimatedTPMQuotaUsage`. `InvocationThrottles` is the one that matters for "cap it" (it is the signal a quota is biting) and `gen_ai.server.time_to_first_token` is already available at span level. **Not implemented** — recorded here as the measured next increment rather than silently skipped.
#### Act stage: alarms, and the defect that made them worthless (2026-10-30)

The ceiling surface observed. This is the first thing in the chain that can **change the account** — and the prerequisite turned out to be a real defect.

- **`core/ai_alarm_scope.py` did not recognise AgentCore's own namespace.** Measured in us-east-1, **both** exist and carry different things: `AWS/Bedrock-AgentCore` (18 metrics — AWS platform series) and **`bedrock-agentcore` (14 metrics — what the AGENTS publish**, including `gen_ai.client.token.usage` and `strands.tool.call_count` / `error_count` / `success_count`). Only the first was allowlisted, so an alarm on the fleet's own token usage — exactly the Denial-of-Wallet alarm AIR-DET-009 asks for — classified as `is_ai_alarm=False` and counted for **nothing**. Fixed as an EXACT match, not a prefix, so it cannot creep. That module had **zero tests** despite existing specifically to stop a misclassification becoming a fabricated PASS, and despite two consumers; it now has 57 and is at 100% branch coverage, including an asserted invariant that every agentic alarm is also an AI alarm.
- **What CloudWatch can and cannot watch, measured — this shapes the whole feature.**

  | metric | agent dimension | token counts |
  |---|---|---|
  | `bedrock-agentcore/gen_ai.client.token.usage` | **no** | yes, per model |
  | `AWS/Bedrock/InputTokenCount` | no | yes, per `ModelId` |
  | `AWS/Bedrock-AgentCore/Invocations` | **yes** (`Name`, 25 agents) | no — a count |

  **No metric joins an agent dimension to token counts.** So a per-agent token alarm cannot be built by anyone from CloudWatch metrics, which independently confirms why `/token-ceilings` is span-derived and reports `enforcement_available: false`. Token alarms are per model; the one per-agent alarm available watches invocation count. Every proposed spec carries its own `limitation` string saying which.
- **`POST /govern/agentcore/ceiling-alarms` is DRY RUN BY DEFAULT**, matching the kill switch: with `apply=false` the only AWS call is the `describe_alarms` read needed to diff. ADMIN-gated, because `apply=true` writes. Verified against the live account — a dry run with 10 specs planned left it at **76 alarms, 0 AVA-owned**, i.e. nothing written. Creates and updates are reported separately (additive vs changing when an existing alarm fires), orphans are **named and never auto-deleted** (a subject can be absent because it was idle, and deleting its alarm removes the evidence exactly when it goes quiet), and an alarm created without an SNS topic gets `ActionsEnabled=false` with the response saying it will "notify nobody".
- **No default threshold anywhere in that path.** 27 subjects were skipped on the live account, each naming the variable that would configure it. Model and invocation ceilings are **separate variables** from the per-agent ones, because they are different quantities over a different window — reusing the per-agent-per-day figure as a per-model-per-hour one is the kind of silent substitution this module refuses elsewhere. All four are passed through `docker-compose.yaml`.
- **`EstimatedTPMQuotaUsage` is the only quota signal with data** (296,100 over 7 days); `InvocationThrottles` has **zero series**, i.e. this account has never been throttled, so an alarm there would sit in `INSUFFICIENT_DATA` forever. Quota specs are still returned **empty** unless a real TPM quota is supplied — the metric is already approximate by AWS's own documentation, and inventing its denominator would stack two guesses.
- **A bug my own test caught**: the existing-alarm read used `read_failed is None` as its sentinel, but `_err_code` returns `''` for any non-botocore exception — so a failed read blocked the write (correct) while suppressing the explanation (wrong). It failed safe but **silently**, which is the worst of the three outcomes. Now an explicit boolean, with the exception type as a fallback so the note can never be empty on a failure.

#### Attribution: why per-agent cost is pro-rata, and the only path that fixes it (2026-10-30)

Driven by the AWS cost-management guidance the builder article cites. This is the deepest finding of the sequence, and a previous author had already identified it in a code comment.

- **MEASURED: Govern is 76.9% observational** — 307 of 399 endpoints, with an act surface of **92 across 23 modules**, and **36 of 59 modules have zero actions**. The largest genuinely-zero-action ones are `aidlc` (15 endpoints), `sagemaker` (7), `models` (6) and `pagerduty` (6); `marketplace` is the most actionable at 15 actions.
- **CORRECTION, same day.** This was first measured and published as *89.2% / 43 actions / 43 zero-action modules*, including in commit `c9254e7b`. That understated the act surface by more than half, from two detector bugs. The first is worth remembering for any future audit of this repo: **`asyncio.to_thread(service.method, ...)` is invisible to a `.name(` regex**, because the method is passed as a reference — and this codebase deliberately uses that pattern to keep blocking botocore calls off the event loop, so `multicloud`'s six `configure/*` actions scored zero. The second: matching routes to handlers by `operationId` substring bound the wrong function, and reporting **0 unresolved** should have been the tell. The corrected detector resolves from the decorator (path + verb) and follows `to_thread` / `run_in_executor` / `submit`.
- **An `InvokeModel` call is not a tagged resource**, so Bedrock spend lands on the account with no agent attached. Measured: **$1,237.17** over 30 days, 100% of it in the empty-tag group under `agent`, `project` AND `agentcore:project-name`. So the per-agent cost this product publishes is a **pro-rata share**, and `cost_per_invocation` is withheld rather than published as the fleet rate wearing a per-agent label.
- **Projects — AWS's own recommended application-level method — do NOT support `bedrock-runtime`.** This fleet calls `bedrock-runtime`, so **application inference profiles are the only application-level attribution open to it.** That is a platform constraint, not a preference, and it settles the design.
- **`POST /govern/agentcore/inference-profiles`** plans one APPLICATION-type profile per measured (agent, model) pair, tagged `agent` / `model` / `ava:managed`. **Dry run by default**, ADMIN-gated. Verified live *at the time of this entry*: 16 profiles planned from real traffic, `applied: []`, and the account still held **0 APPLICATION profiles** (of 99 total — the rest are SYSTEM_DEFINED, and counting those would have reported the gap as closed). Quota is 1,000 per account, so the fleet is nowhere near it.
  - **SUPERSEDED 2026-10-31 — the apply happened.** The account now holds **16 APPLICATION profiles of 99 total**; see "The Act phase made real" below. This entry is kept because it is the dry-run verification, but **do not quote `0 APPLICATION` from here**: that count reached a customer-facing FinOps note as a hardcoded "(0 exist)" and was still rendering on 2026-11-02. No profile count belongs in a rendered string or a code comment — there is exactly one source, `GET /govern/agentcore/attribution-readiness`, which measures it.
- **Creating profiles buys NOTHING on its own, and the surface says so.** A profile nothing invokes produces no metrics and no tagged spend. `attribution_is_live` is evidenced by CloudWatch series *dimensioned by a profile* — never by how many profiles exist — so the half-built state ("12 profiles, 0 traffic") reports as not working rather than as progress. Making it true requires each agent to pass the profile ARN where it passes a model id, which is a change in the agent repository and a redeploy.
- **Profiles are never deleted.** One that spend has been billed through is the only record of that attribution, so there is no delete path — unwanted ones are reported as `orphaned` and left alone.
- **`GET /govern/agentcore/attribution-readiness`** names each prerequisite and its measured state instead of leaving "pro-rata" as a footnote. Live result *at the time of this entry*: gate 0 **met** (this is the payer account, so tags *can* be activated here), then three unmet — `agent`/`ava:managed` tags **absent entirely**, **0 CUR 2.0 exports**, **0 application profiles**. The verdict names only the FIRST blocker, because the gates are sequential and listing three wastes the reader's time. **The profile gate changed on 2026-10-31 (16 created) and the verdict still reads unmet**, because the blocker moved to the next gate: no CloudWatch series is dimensioned by a profile. Read the endpoint, not this line — the counts here are a snapshot.
- **An `unknown` gate blocks and never reads as met.** A gate AVA could not read is a fact about AVA's permissions; one it read and found unmet is a fact about the account. Collapsing them would report AVA's blindness as the account being configured — in the optimistic direction. An existing CUR export is deliberately `unknown` rather than `met`, because the export *count* is readable while whether one carries the caller-identity column is not.
- **"Automatic, no code change" is misleading about IAM-principal attribution** and the gates spell out why: activation is **payer-account only** (a member account is refused outright), tag activation is **not retroactive** and takes up to 24h, and an export created before identity attribution was enabled **never backfills**.

#### `cost`: the first action in 30 read-only endpoints (2026-10-30)

The first of the observation-only modules, and the audit's framing needed correcting before anything was built.

- **The reads were never the problem.** All 30 `/govern/cost/*` endpoints are GET, but they are thorough and honest: `budgets` already joins actual against limit and returns `pct_used`, `dashboard-summary` already reports `budgets_over_80_pct`, `budgets_over_100_pct` and `anomaly_count_30d`, and `FinOps.tsx` renders them. The gap the audit measured — **zero actions** — is the accurate one, and "deepen the data" would have been the wrong fix.
- **Measured, and it is a live finding**: `Demo-M-C-B` limit $5,000 / actual **$6,150.77** (breached), `Bedrock` limit $1,500 / actual $1,238.93 (83%, forecast 88%), **total $7,389.70 against $6,500 of limits — $889.70 over**. One anomaly monitor exists, `DIMENSIONAL` on SERVICE, watching every service equally rather than the AI spend that is growing. All of it visible and un-actionable from inside the product.
- **`POST /govern/cost/controls`** plans an AI-spend budget and a `CUSTOM` anomaly monitor scoped to Bedrock + SageMaker. Dry run by default, ADMIN-gated. Verified live *at the time of this entry*: 2 controls planned, `applied: []`, and the account untouched — still 2 budgets and 1 monitor, none AVA-owned.
  - **CORRECTED 2026-11-02, twice over.** First, **the anomaly monitor is impossible** and `ai_anomaly_monitor_spec` now always returns `None` — see bug 4 under "The Act phase made real" below, where AWS's own error is quoted. So this endpoint plans **one** control (the budget), not two, and the monitor appears in `skipped[]` with the verbatim API error. Second, **the route was dead until 2026-11-02**: its handler body called `_svc_for(_primary_region())`, two names that have never existed in `govern_cost.py`, so every ADMIN call returned a 500 `NameError` — and because Python resolves globals at call time, the app started and OpenAPI advertised the route as healthy. `governCostApi` also had no write method, so no surface could reach it even with the handler fixed, and `test_cost_controls.py` asserted only the pure spec builders in `core/cost_controls.py`, reporting **25 passed** against a route that could not execute. The planner itself was always sound. There is now a `CostControlsPanel` on the FinOps **Planning** tab (dry run by default; apply requires a limit, a recipient, and a dry run over those exact values) and a TestClient gate on the route.
- **A BUDGET ALERTS, IT DOES NOT CAP**, and every spec says so in an `enforcement` field. The only true spend cap is `budgets:CreateBudgetAction`, which can attach a **deny policy to an IAM principal** — deliberately not built and **not granted**, because it needs its own authorisation and blast-radius analysis. An anomaly monitor detects and cannot enforce either. Calling either one a cap would promise enforcement that does not exist.
- **No limit is invented.** Omit `limit_usd` and the budget is *skipped with its reason*, because the right number is what the organisation agreed to spend and a budget at a figure nobody chose produces notifications nobody trusts. Thresholds are graduated 80/95/100, with sub-100 watching ACTUAL and 100 watching FORECASTED — all-forecast would cry wolf, all-actual would only ever be retrospective.
- **The account's own controls are never touched.** `Bedrock`, `Demo-Monthly-Cost-Budget` and `Default-Services-Monitor` carry no AVA prefix, so they are reported as `foreign` for a reader's benefit and never updated, deleted or offered as orphaned. `budgets:ModifyBudget` and `DeleteBudget` are **not granted**, because a budget may be the only record of an agreed limit — and that guarantee is weaker if the grant exists.
- **A per-agent budget is reported impossible, with the reason.** Bedrock spend carries no resource tags, so a budget filtered on `agent` would match nothing and render an unattributable agent as one *comfortably under budget* — a false pass, which is worse than a missing one. It is blocked behind the inference-profile work, which joins this thread to the attribution one.
- **Two incidental fixes.** `govern_cost.py`'s docstring claimed "no CRUD", now stale and corrected. And rather than add a **fourth** private `_err_code` (three services already had one — the same drift `core/model_pricing.py` exists to end), `core/aws_errors.py` now holds one definition with an `err_label` that can never return empty; the three existing copies are named as migration targets but deliberately not refactored in a commit about cost controls.

#### The Act phase made real — 16 profiles APPLIED, and the four bugs only applying could find (2026-10-31)

Up to this point every planner stopped at dry run, so the act phase was *capable* rather than *exercised*. Applying it for real found four defects that no dry run could have caught, and one platform limit.

**What was applied, and what was held.** The split is now a stated principle: **apply what is derivable from measured state; hold anything needing a number nobody chose.** So the 16 inference profiles were applied (subject set derived from observed agent+model pairs; no threshold to invent) while the budget limit and every token/cost ceiling were **held** — those are policy decisions, and a control firing at an invented figure teaches people to ignore the channel.

- **16 APPLICATION inference profiles created and independently verified** — all `ACTIVE`, all carrying `agent` / `model` / `ava:managed` tags, 16 distinct agents. The account had 0 before.
- **The honesty property survived a real apply**: with 16 profiles live and 0 CloudWatch series dimensioned by one, `attribution_is_live` reports **false** and the readiness gate still reads **unmet**. Creating profiles attributes nothing until the agents invoke through the ARN, and the surface says so rather than counting profiles as progress.

**Four bugs, each invisible to a dry run:**

1. **`bedrock.list_inference_profiles` does NOT return APPLICATION profiles unless `typeEquals="APPLICATION"` is passed.** An unfiltered list returns SYSTEM_DEFINED only, so `[p for p in unfiltered if p["type"] == "APPLICATION"]` is *always* empty. That one line broke three things at once: the existence check, the plan's diff (every profile looked absent, so a re-plan would duplicate them), and a cleanup pass that reported "0 to remove" while six probe profiles were live. Measured: 6 present, 0 found unfiltered.
2. **`description` is max 200 chars with pattern `([0-9a-zA-Z:.][ _-]?)+`**, which means a separator may be followed only by content — so **`" - "` is rejected**. The first description was 211 chars *and* contained `" - "`, failing both rules, and all 16 creates returned `ValidationException` naming no field. There is now a `_safe_description` that enforces both.
3. **Cost Explorer has FOUR Bedrock/SageMaker service names**, not two: `Amazon Bedrock`, `Amazon Bedrock AgentCore`, `Amazon Bedrock Service`, `Amazon SageMaker`. The AI-spend budget filter held two and would have **silently missed AgentCore spend** — an AI-spend budget under-counting AI spend, which is worse than none because the gap reads as headroom.
4. **A service-scoped cost anomaly monitor is impossible.** AWS rejects a CUSTOM monitor naming a SERVICE dimension with *"Dimension not valid; must be scoped to 'LINKED_ACCOUNT'"*, and a DIMENSIONAL monitor takes a dimension *kind* rather than values. So anomaly detection on AI spend specifically is not available from Cost Explorer at all. `ai_anomaly_monitor_spec` now always returns None and `SERVICE_SCOPED_MONITOR_IMPOSSIBLE` carries the verbatim error — the function is kept precisely so the next reader does not repeat the attempt. The account's existing `Default-Services-Monitor` (DIMENSIONAL on SERVICE) already covers Bedrock.

**Process lesson, now a standing principle.** Six orphan profiles were created while isolating cause 2, and the cleanup was blind to them because of cause 1. So: **prove the verify read AND the cleanup read work before the first write.** A probe is a write; name probes with a marker and clean up in the same script that creates them. And "SUCCEEDED with no exception" is not proof a resource exists — read it back.

- **Nineteen further mutations** (47 across the whole body of work, all red). Three came back green first and all three were faults in the test or the mutation, not the code: a redundant `return None` in `price_cache_tokens` that `priced_any` already covered (deleted — two mechanisms for one rule is one more than can be tested); the cost-side window scaling, which was unguarded because only the token side had a test; and a mutation that hit the **explanatory comment** containing the same regex instead of the query line — the comment-satisfies-substring trap from `CLAUDE.md`, reproduced in a mutation rather than in a gate.

### Latent invoke capability — the DIFFERENCE, and the only set on this module published as a CEILING (2026-12-01)

**The question.** The authority pillar an auditor asks about is "do agents act only within their
permissions?". Answering it needs three things: the PERMITTED set, the ACTUAL set, and containment of the
second in the first. Govern reads the actual set well — `govern_invocations_service` turns `identity.arn`
in `/aws/bedrock/model-invocations` into who really called — and the model-enforcement plan reads a second
actual-ish set (the fleet's execution roles). It then **UNIONS** them, which is the right operator for
enforcement targeting: every principal either read finds is one a Deny must consider.

Nothing published the **difference**. `GET /govern/latent-capability/invoke-model` does: which IAM roles
hold an Allow covering `bedrock:InvokeModel` and were not seen exercising it inside a stated window.

| | model-enforcement plan | latent capability |
|---|---|---|
| operator | UNION of two reads | **DIFFERENCE** of two reads |
| bound | `principal_completeness: 'floor'` | **`bound: 'ceiling'`** |
| an empty result means | nothing — a floor of 0 proves nothing | **the set is empty, full stop** |
| a non-empty result means | at least this many are affected | **a review queue, not a finding** |
| act | an ADMIN `iam:PutRolePolicy` apply arm | **none, deliberately** |

**Two counts of IAM roles, erring in opposite directions**, which is why they are two surfaces at two
prefixes rather than two numbers on one card. A floor and a ceiling point at opposite remedies, and a
reader who mistakes one for the other revokes a grant that is in use.

#### Why it is a ceiling, and why the asymmetry is where the value is

The permitted half is a statement about *now*; the actual half can only ever be a **subset** of what a
principal has ever done, because it is read over a window. Subtracting a subset leaves a **superset**: every
truly-unexercised grant is in the list, and some members invoked before the window opened. So

- an **EMPTY** list is a strong result — it proves no role holds an unexercised grant;
- a **NON-EMPTY** list is a review queue. No sentence on the surface phrases a row as a defect, and there
  is no revoke control, because "revoke everything on this list" breaks the agent that last invoked the day
  before the window opened.

The verdict is therefore rendered against the **measurable** requirement — *"every role holding the grant
exercised it inside the stated window"* — and not against the interesting one ("holds authority it does not
need"), which no windowed read can establish. `RequirementVerdict` / `UnmeasurableKind` are reused from
`models/govern_use_case_gates.py` rather than re-invented. MET and UNMET are deliberately asymmetric in
what they demand: UNMET needs one decided role absent from the window (truncation and undecided roles can
only ADD members, so neither can make that observation wrong), while MET additionally needs the permitted
enumeration to be **complete** — an empty difference over a partial population is
`unmeasurable / partial-coverage`, not a pass. `all([])` being `True` is exactly how this class of claim
gets reported as a pass by accident.

#### The window travels with every figure, and it carries the log group's own start date

`hours` is the *request*. The evidence is bounded by whichever is shorter, the window or the invocation log
group's **lifetime** — so `window.data_available_from` is the measured `creationTime`,
`window.effective_hours` is the shorter number, and `window.window_exceeds_data` says when part of the
requested window predates the group entirely. Every row repeats its window in
`absent_from_window_hours`, because a row is the unit that gets pasted into a ticket and "this role has not
invoked" with no window attached is the claim the surface exists to avoid making.

**This closes a defect recorded in `CLAUDE.md`:** the group was destroyed and recreated on 2026-11-18, so a
120-day retention policy covers ~13 days of data, and *no field on any Govern surface carried the data's
start date*. The deletion was found by comparing `creationTime` against `retentionInDays` — by hand, not by
any badge or probe. This is the first surface where that comparison is on the wire.

A **wider** window gives a **tighter** ceiling (more roles get seen invoking), which is the opposite of the
usual intuition. The default is 168h so a figure here lines up with the cap on
`GET /govern/models/invocations`; the maximum is shared *by value* with the enforcement plan's own window
over the same group, so two surfaces querying one log group cannot claim different maxima.

#### If either half fails to read, the difference is UNMEASURABLE — not empty

`live` is about the **READ**, not the rows. A measured zero is `live: true, latent_count: 0`; an unreadable
store is `live: false, latent_count: null`. The arm that matters most is an unreadable **ACTUAL** set,
because `permitted \ {}` is the whole permitted set — a surface that fell through would publish every role
in the account as latent. That is a large, specific, confident, false finding, and it is indistinguishable
from a real one by inspection, so `assess_latent_capability` checks it **first**, before every other
condition, and the frontend gates its row table on `live` **and** a recognised ceiling **and** a non-null
count. Two independent guards is the right number for the one surface where a rendered table of role names
from a failed read would be a fabricated security finding.

**Expect `live: false` on this account today**, and that is the honest answer rather than a degradation:
the enforcement plan already publishes that `iam:GetAccountAuthorizationDetails` is absent from the IAM
read grant AVA runs with.

#### What the permitted read does and does not evaluate

One paginated `iam:GetAccountAuthorizationDetails(Filter=['Role'])`, decided in **two phases** — a managed
policy's document can arrive on a later page than the role that attaches it, so deciding roles as pages
arrive would turn a permitted role into an undecided one at random. Action matching uses IAM's own wildcard
grammar against the **full** action name: `bedrock:Invoke*` covers it, and
`bedrock:InvokeModelWithResponseStream` — a *different* action that every prefix or substring test counts —
does not. A blanket unconditional `Deny` wins; a *narrow* Deny does not, because it narrows a grant rather
than removing it, and honouring it would drop a permitted role and shrink the difference with no symptom.

Roles that cannot be **decided** are reported, never dropped: a conditional Allow, a permissions boundary,
or an unreadable policy document each produce an `undecided_principals` row with its reason.

**Every role and policy name is masked (`core.security_utils.mask_arn`) on all four paths that publish
one** — a latent row, its grant sources, an undecided row, and `invoking_roles_not_permitted`. Not
redundant with "we never publish an ARN": AWS bakes an account id into generated role NAMES routinely
(`AmazonSageMakerProvisioning-<account>` is one `mask_arn` records measuring live on this account), and
dropping an ARN segment does nothing about one sitting inside a name. The sibling enforcement surface masks
its role names for the same reason. **The set arithmetic runs on RAW names and the mask is applied last**,
because `mask_account_id` is length-preserving: `collide-111111111111` and `collide-222222222222` mask to
the same string, so subtracting masked names would let one role's invocation cancel a different role's
latency and the row would vanish with no symptom. `never_deny_reason`'s prefix match is on the raw name too.

It is a static
read of identity-based policy only — no SCPs, no resource-based policies, no session policies — and it
covers **roles**, so an IAM user holding the same grant is outside the population. The region asymmetry
(IAM is account-global, the invocation log is read in `GOVERN_AWS_REGION` only) is the first permanent entry
in `coverage_limits` on **every** response, including the degraded ones, because a role that invoked in
another region appears here as latent and that is the single largest reason a row can be wrong.

#### Files and gates

| | |
|---|---|
| model (pure) | `backend/src/models/govern_latent_capability.py` |
| service | `backend/src/services/govern_latent_capability_service.py` |
| route | `backend/src/api/routes/govern_latent_capability.py` (`SINGLE_REGION`, VIEWER, sync handler) |
| panel | `components/govern/enforce/LatentInvokeCapabilityPanel.tsx` (lazy, fetch-on-action, 0 `<p>`) |
| derive | `components/govern/enforce/latentCapabilityDerive.ts` |
| client | `governLatentCapabilityApi.invokeModel(hours?)` |
| gates | `backend/tests/test_govern_latent_capability.py`, `src/tests/test_latent_capability_derive.test.ts` |

`INVOKE_CAPABILITY_CENSUS` is **imported** from `models/govern_model_enforcement.py` and appended to the
published method exactly once — a fact that reaches one output twice keeps its own gate green after one copy
is deleted, which is the defect `NEVER_DENY_COMPLETENESS_NOTE` was written about next door. There is no
`SetBound.FLOOR` member, and its absence is load-bearing: a shared enum with both members would let a
copy-paste publish this difference with the bound that belongs to a union.

---

## Governance Assessment Banner

The `/govern` landing page features a **Governance Assessment Banner** that provides:
- **Getting Started**: Interactive assessment wizard covering 14 governance domains
- **Gap Analysis**: Identifies gaps across inventory, risk, compliance, safety, and FinOps
- **Role-Based Prompts**: Shows gap counts relevant to each stakeholder role (Executives, Risk Teams, Compliance, Security, Data Stewards, Safety/RAI, FinOps)
- **Auto-Populate**: Scans existing AVA modules to pre-fill assessment responses (with 5-second timeouts per API)

Complete the assessment to unlock contextual prompts throughout the Govern module.

---

## Govern Core: See It, Govern It, Show It

The foundational Core modules deliver ~75-80% coverage across 8 major AI governance frameworks (NIST AI RMF, EU AI Act, ISO 42001, OWASP LLM Top 10, MITRE ATLAS, OSFI E-23, NAIC AI Guidelines, FINOS AIR).

**There are ten, counted from `CoreBadge.CORE_MODULES` on 2026-11-24** (`use-case-portfolio` was added to it under the Govern It pillar). The tables below are a readable restatement of that map, not a second registry: the product derives `isCore` and `pillar` from `CORE_MODULES`, `src/tests/test_core_module_registry.test.ts` pins the membership and the pillar split, and a count written here can only ever be as fresh as the day it was typed. Re-read the map.

(That gate is a **cardinality pin**, which is the right device for a list with no independent population - but it means the map and the pin must move together. `CoreBadge.tsx:128` cites the gate as `coreBadgeRegistry.test.tsx`; no file of that name exists in the tree, checked 2026-11-24. The real one is the path above.)

### See It (Blue)
Visibility into your AI estate - what's deployed, how it's performing, what it costs.

| Module | Route | Purpose |
|--------|-------|---------|
| Command Center | `/govern/command-center` | Aggregated governance dashboard |
| Agent Registry | `/govern/agents` | Centralized agent inventory |
| Agentic Fleet | `/govern/fleet` | Fleet-wide governance KPIs |
| Model Management | `/govern/models` | Model registry and lifecycle |
| Cost & FinOps | `/govern/finops` | Budget tracking and optimization |

### Govern It (Violet)
Policy enforcement and compliance management.

| Module | Route | Purpose |
|--------|-------|---------|
| Compliance Center | `/govern/compliance` | Framework checklists and evidence |
| Prompt Governance | `/govern/prompt-governance` | Runtime prompt compliance |
| Use Case Portfolio | `/govern/use-case-portfolio` | Governed use-case lifecycle and its approval gates |

### Show It (Emerald)
Audit trails and evidence for regulators.

| Module | Route | Purpose |
|--------|-------|---------|
| Audit & Incidents | `/govern/audit` | Activity feed and incident management |
| Data Governance | `/govern/data` | Data quality, lineage, and access control |

---

## All Modules

### Use Case Portfolio Lifecycle

- **Purpose**: The governed lifecycle of every registered use case, idea to retirement, on a
  14-stage axis in three bands. The owner's declared disposition and the governed stage are shown
  side by side; what Plan planned and what Build built are joined onto each use case; and the joins
  that cannot be made are **named with a reason** rather than rendered as a zero.
- **Two axes, deliberately.** Plan's `UseCaseStatus` (six values - Concept, Active, Pilot,
  Production, Paused, Archived - with no transition table, no history, no required reason and no
  audit event; `prioritization_service.update()` is a blind `setattr` loop over the submitted
  fields, so any value can be set from any other and Concept straight to Production is accepted) is
  **left exactly as it is** and is read-only to this module. `LifecycleStage` is the
  Govern-owned governed position, added beside it. They disagree legitimately - a use case an owner
  calls "Production" may never have entered governance - and that disagreement is the single most
  useful thing on the screen. Publishing one number for both is how two axes become one wrong
  number. ~~Nothing in Plan changes.~~
  - **CORRECTED 2026-11-30: ONE THING IN PLAN CHANGED, and the rest of the sentence still
    holds.** `PrioritizationService.create` now establishes a Govern lifecycle record at
    Ideation (`_establish_entry_stage`). Everything else above is unchanged - `UseCaseStatus`
    is untouched, `update()` is still the blind `setattr` loop, and `models/prioritization.py`
    remains read-only to this module. The dependency runs Plan-service -> Govern-lifecycle-
    service and never the reverse, so the boundary this section is about is intact.
  - **WHY IT HAD TO CHANGE.** Measured 2026-11-30: creating a use case wrote no lifecycle
    record, the portfolio reports `stage=lc.stage if lc else None`, and the innovation funnel
    buckets on that stage. `new_lifecycle()` was reachable ONLY from
    `POST /{id}/transition`, whose UI callers are both Govern detail surfaces. So **nothing
    could enter the funnel by any route** - every use case created through Plan was invisible
    on the one surface built to show the pre-governance stages, while being counted in that
    surface's own denominator. Keeping "nothing in Plan changes" would have meant keeping a
    surface that could never show a newly submitted idea.
- **Tabs** (FOUR, as of 2026-11-30): **Pipeline** (default) - a drag-to-move stage board;
  **Approvals** - the gate report, i.e. what can advance and what is blocking the rest;
  **Portfolio** - the per-use-case table; **Funnel** - the three PRE-governance stages, which
  had no surface at all before 2026-11-30. Each tab states what it is *for* under its
  name, so an operator arriving cold knows which one answers their question. Approvals was
  deliberately absent until the requirement-gate engine existed: a tab that renders nothing is worse
  than an absent one, because it promises a surface that is not there.

#### What every gate requirement says at every stage - measured, 2026-11-30

**Nothing had ever been driven through the stage axis.** All 24 use cases in the live demo
account sat at Ideation, so the gate engine's behaviour PAST Ideation had only ever been seen
against fixtures. A synthetic probe use case was created, walked Ideation -> Prototype ->
Prove Value -> Submitted -> Risk Assessed -> Threat Modeled -> Evaluated -> Reviewed ->
Approved -> Onboarding -> Deployed -> Revalidated -> Decommissioned against the LIVE stores,
read at every stage, and deleted. The full matrix is regenerated by
`backend/.scratch_e2e_lifecycle_probe.py`.

| stage | gate applies | ready | met | unmet | unmeasurable | of |
|---|---|---|---|---|---|---|
| Ideation / Prototype / Prove Value | no | - | - | - | - | 0 |
| Submitted | yes | no | 1 | 5 | 0 | 6 |
| Risk Assessed | yes | no | 0 | 1 | 2 | 3 |
| Threat Modeled | yes | no | 0 | 3 | 0 | 3 |
| Evaluated | yes | no | 0 | 0 | **4** | 4 |
| Reviewed | yes | no | 0 | 1 | 2 | 3 |
| Approved | yes | no | 0 | 3 | 0 | 3 |
| Onboarding | yes | no | 0 | 1 | 4 | 5 |
| Deployed | yes | no | 1 | 0 | 3 | 4 |
| Revalidated / Decommissioned | no | - | - | - | - | 0 |

**Four structural facts this establishes, none of which was previously verified:**

1. **A clean traversal is impossible.** `ready` is false at all eight gated stages for a fresh
   use case, and ~~**six requirements can never be met at all**: REQ-09, REQ-15, REQ-18,
   REQ-19, REQ-28 and REQ-31 report `unmeasurable:no-signal` - AVA has no signal for them by
   design.~~ **FOUR, not six, as of 2026-11-30.** REQ-28 was wired by joining the revalidation
   anchor the tiering service already publishes to the per-use-case evaluation read
   REQ-13/14/16 already use, and REQ-18 by calling
   `GovernComplianceEvidenceService.use_case_evidence` - a read the compliance workstream had
   written AS REQ-18's entry point and which had no caller. **No new signal was built for
   either.** Both recorded blockers were half stale and half permanent, and separating the
   halves is what made them wireable: REQ-28's cited REQ-13's gap (closed days earlier) while
   its stage-index circularity stands and is obeyed; REQ-18's claimed the evidence store
   "carries no use-case field" (false - `EvidenceItem.scope_use_case_id` exists) while its
   warning against counting the account's whole corpus stands and is obeyed.
   The four remaining sit on **four different gates** (Risk Assessed, Evaluated, Reviewed,
   Deployed), which is why naive promotion enforcement would still make those four impassable,
   **and the argument does not weaken as the count climbs: three of the four can NEVER be
   wired** without converting an ungraded control into a permanent pass. REQ-15 would do
   exactly that, REQ-31 has no drift measurement to read, and REQ-09 has no record of anyone
   having identified the controls - though REQ-09's own recorded reason is wrong about WHY, for
   which see `platform/docs/architecture/govern-module.md`.
   **REQ-19 is the exception and 27 is NOT the ceiling** - an earlier draft of this line said
   it was. Its reason claims applicability needs REQ-08 "unmeasurable", and REQ-08 is wired, so
   only its TEST half is permanently unreadable. It can be partly wired into three arms, **none
   of them `met`**, the valuable one naming use cases genuinely subject to fair-lending law
   whose analysis AVA cannot evidence.
2. **Evaluated is the worst stage: 4 of 4 unmeasurable.** The gate cannot be assessed at all,
   rather than being assessed and failing.
3. **The gate table is a PARTITION** - every one of the 31 requirements appears at exactly one
   stage. No requirement is double-counted and none is orphaned.
4. **`Revalidated` has no gate and that is correct.** Only eight stages are gate SOURCES;
   `Deployed -> Revalidated` is the last one, so Revalidated is a destination. `Suspended` and
   `Decommissioned` are terminal with zero outgoing transitions, so one probe cannot observe
   both - this walk covers Decommissioned.

**`unmeasurable` IS NOT ONE THING, and reading the kind is the whole point.** The
`UnmeasurableKind` members separate a permanent platform gap from a transient one:
`no-signal` (AVA cannot measure it - real and permanent), `partial-coverage` (REQ-13/14/16/28:
the evaluations store answered but does not cover this use case), `no-population` (REQ-29:
nothing to verify yet; also REQ-28 when a use case has never been confirmed fit, so no
revalidation window exists), `not-requested` (REQ-23/24/25/26: the fleet join was not paid for
on this read), **`read-failed`** - omitted from this list until 2026-11-30 - and, added
2026-12-01, `not-applicable` (REQ-19's arm: the obligation does not attach) plus the REQ-07
pair, `not-tiered` (nobody has scored the ten risk factors) and `tier-unsigned` (a complete
proposal exists and nobody has signed it).

**`unscored-defaults` NO LONGER HAS A PRODUCER IN THE GATE ENGINE, and this list used to
attribute it to REQ-07.** That attribution was correct until 2026-12-01: REQ-07 was wired to
`SIGNAL_PLAN_SCORES` and the all-defaults guard was its only emitter. REQ-07 now reads the tier
store, so `grep -o 'UnmeasurableKind\.[A-Z_]*' src/services/govern_use_case_gate_service.py |
sort | uniq -c` returns **zero** `UNSCORED_DEFAULTS` (measured 2026-12-01; the kinds that do
appear are `read-failed` 58, `partial-coverage` 13, `no-signal` 10, `no-population` 5,
`not-requested` 4, `tier-unsigned` 2, `not-tiered` 1, `not-applicable` 1). The member is
deliberately **kept**: the evidence service still emits it three times, and it still carries a
promotion disposition, so deleting it would break the vocabulary both surfaces share. But do
not describe it as a gate verdict an operator can currently see.

**THE ATTRIBUTION FLOOR MUST NOT BE ASSUMED TO BE ZERO WHEN IT CANNOT BE READ (fixed
2026-11-30, latent until then).** Four requirements - REQ-13, REQ-14, REQ-16 via
`_latest_run`, and REQ-28 via `_eval_reval_eval` - decide between "a measured absence of
evaluation runs" and "a floor we cannot see past" by reading one number, and they read it
like this:

```python
coverage = getattr(evidence, "coverage", None)
unattributed = int(getattr(coverage, "unattributed", 0) or 0)
```

**The default was wrong-way-round.** A missing `coverage`, or a coverage object that had lost
`unattributed`, yields **0** - and 0 means "no blind spot", which is exactly the condition
that lets those four publish a confident `unmet`: *"this use case has never been evaluated"*,
*"this system was never re-evaluated"*. So the floor rule stopped applying in precisely the
circumstance that should have triggered it, and a governance finding was manufactured out of
an unreadable denominator.

**And the defence shared a trigger with the failure**, which is what made it worth fixing
while still latent: the `getattr` is there *because* the evaluations store belongs to another
workstream and its shape may move - so the shape change it guards against is the same event
that silences the floor.

It is now `_attribution_floor(evidence)`, returning `None` for unreadable and an `int`
otherwise, with both call sites reporting `read-failed` on `None`. **Not reachable from the
real store today** (`UseCaseEvalEvidence.coverage` carries a `default_factory`), so this was a
latent defect rather than a live one - fixed anyway, because UNKNOWN is the pessimistic answer
and an unreadable signal must cost a verdict rather than produce one, which is the same rule
`RevalidationStatus.UNKNOWN` states for a portfolio that cannot be read.

Gate: `backend/tests/test_govern_use_case_eval_floor_is_not_assumed.py`, parametrised over all
four requirements with the population DERIVED from `GATE_REQUIREMENTS` so a requirement that
starts reading the floor cannot escape it. **It was RED before the fix** - 12 failures across
the four - which is what makes its green meaningful. It also carries the control in the other
direction: a *readable* `unattributed == 0` must still produce a measured `unmet`, because a
fix that turned every zero floor into `unmeasurable` would delete the one actionable verdict
these four can produce. 8 of 8 mutations killed.

**Related, same commit: REQ-28 now discloses `attributed_incomplete`.** A revalidation
evaluation still *running* is not an evaluation that did not happen, and a bare `unmet` beside
one in flight invites a duplicate launch. It is a DISCLOSURE on the reason and never flips the
verdict: the count carries no dates so it cannot be scoped to the window, and it includes
FAILED runs - letting it reach `met` would pass the gate on an evaluation that demonstrably
did not finish.

**THE PROBE'S OWN MISCONFIGURATION ALMOST BECAME A PLATFORM FINDING, and the fix is recorded
because the trap is reusable.** Its first run set only two table env vars and let every other
store fall back to its code default - and the evaluations default
(`fsi-control-plane-evaluations`) DOES NOT EXIST in this account. REQ-13/14/16 came back
`read-failed`, one step from publishing "the evaluations store is broken in the deployed demo".
It was broken in the probe. The deployed task definition sets
`EVALUATIONS_TABLE_NAME=ava-cp-dev-110193-evaluations`, and the probe now mirrors all 19 TABLE
env vars **read from the live task definition** rather than typed. Every `read-failed` in the
matrix disappeared. A probe that measures its own misconfiguration and reports it as a platform
finding is worse than no probe, because the finding is specific, plausible and wrong.

**And the first two runs were worthless while looking correct.** Reads are `get_or_load`-cached
(`_TTL_LIFECYCLE = 30`) and the walk completes in seconds, so every readiness read was served
the snapshot from before the first transition: all 13 cells returned `current_stage: Ideation`,
`requirements_apply: false`, zero requirements - which is precisely what a correct
pre-governance answer looks like, complete with a well-written `not_applicable_reason`. The
transitions had all succeeded; the reader never saw them. The probe now clears the caches before
every read, and before its revert verification - which had reported "REVERT INCOMPLETE" for a
row that a direct uncached `get_item` proved was already gone.

#### The innovation funnel, and the entry point it did not have

**8 of 10 live use cases sat in Ideation, Prototype or Prove Value and appeared nowhere.** The
gate table starts at Submitted - correctly, because a prototype has nothing to attest - so
every one of them rendered "No gate applies" on the Approvals strip and was otherwise invisible.
That is a REPORTING gap, not a governance gap, and the funnel tab exists to close it.

**Three figures are available on every row and the funnel publishes only one of them.** The
refusals are documented in the component and worth knowing here: `risk_score` is `9` on every
live row with `scoring_is_default: true`, i.e. arithmetic over 26 untouched defaults, so the
card shows **whether** a use case was scored and never **what** the score is. A stage-to-stage
conversion rate is refused outright - every live record has exactly one history entry with
`from_stage: null`, so there are no exits to divide by and a rate would be computed over
survivors. `days_in_stage` **is** published, and the reason it is the one of the three that
survived is recorded in the component: it was believed to be age-since-record and reading the
store disproved that.

**SUBMIT AN IDEA (2026-11-30).** The funnel had **0 buttons and 0 handlers** - entirely
read-only - and the missing affordance was the symptom of the broken entry path above, not the
defect. `SubmitIdeaForm` is a deliberately light form: `UseCaseCreate` requires only `name`
(1 required field, 20 optional), so four fields are offered and three are optional.

| decision | why |
|---|---|
| NOT Plan's `UseCaseDrawer` | that is an eleven-field, 26-slider EVALUATION wizard ending in a go/no-go verdict. Asking for it to record an idea is why ideas do not get recorded - and scoring an idea nobody assessed is exactly what `scoring_is_default` exists to expose |
| **OPERATOR**, not ADMIN | broad capture is the point of a funnel, and the record created is unscored, ungoverned and subject to no gate - the least consequential write in the platform. Not VIEWER either: VIEWER is read-only by definition. `roleGate` fails closed on an unreadable role, on its own stated grounds that "unknown is not permission" |
| Ideation is set **server-side**, in the create path | not by the form issuing a second call. Two non-atomic writes is how an idea ends up existing with no stage, which is the state being fixed. It also covers EntityDetail's catalog-preseed path, which was equally broken |
| Ideation **always**, never from the claimed `status` | a submitter can claim Concept through Archived. Mapping those onto stages would let anyone skip the whole funnel by picking a dropdown value, manufacturing a governance journey nobody performed |
| a lifecycle failure does **not** fail the create | idea capture outranks stage bookkeeping. The consequence is not swallowed, though - see the stageless footnote below |

**EVERY ROW IS ACCOUNTED FOR, SHOWN OR NOT.** The header read `{total} of {rows.length}` while
`byStage` silently dropped anything outside the three stages, so a reader seeing "8 of 10" could
not tell whether the missing two were PAST the funnel (fine) or had **no stage at all** (a gap).
Two counts are published separately now, and they are opposite findings:

- **`beyond`** - at Submitted or later. Not a finding; the funnel working. Stated in the header.
- **`stageless`** - no lifecycle stage recorded. A gap in the record, in an amber panel that says
  so, and **the user-visible safety net for a failed entry-stage write on create** - that path
  logs for the operator and deliberately does not fail, so this footnote is how anybody else
  finds out. Conditional on `stageless > 0`, because an unconditional "0 use cases have no
  stage" is noise that trains the reader to ignore the real one.

The identity `total + stageless + beyond === rows.length` is asserted over the real predicates
in `test_funnel_submit_and_stageless.test.ts`, which is what makes a silent drop impossible
rather than merely absent today.

**WHAT IS STILL OPEN, and it is the bigger question.** Promotion through the pipeline is purely
TOPOLOGICAL: `is_lifecycle_transition_legal` checks only `attempted in
LIFECYCLE_TRANSITIONS[current]`, the lifecycle service holds **zero** gate-engine references,
and the transition route checks role, optimistic concurrency and topology - never readiness. So
a name-only, unscored, unowned idea can be pushed Ideation -> Prototype -> Prove Value ->
Submitted in three clicks. The gate engine computes a full verdict and nothing consults it.
- Enforcement cannot simply be switched on: of **31 requirements, 4 have no AVA signal at all**
  (**6 until 2026-11-30, when REQ-28 and REQ-18 were wired**), and they still sit on four of the
  eight gates (REQ-09 on Risk Assessed, REQ-15 on Evaluated, REQ-19 on Reviewed, REQ-31 on
  Deployed). Gating on a verdict that can never be `met` makes those four impassable.
  **The argument does not weaken as the count falls, and that is the point worth keeping.**
  **Three of the four remaining can never be `met` by any amount of wiring** — REQ-15 and
  REQ-31 deliberately, and REQ-09 because nothing records that a person identified the
  controls. So no further wiring makes those three gates passable, and a reader watching the
  number climb should not read it as approaching a state where naive enforcement becomes safe.
  **REQ-19 is the exception, so 27 is not a ceiling** — its reason's claim that applicability
  needs an unmeasurable REQ-08 is stale, and it can be partly wired without ever reporting
  `met`. That would make the count 28 while leaving the gate still impassable, which is the
  clearest possible illustration of why this number is not a readiness measure.
- The **first** gate is clean - `Submitted -> Risk Assessed`, 6 requirements, all wired - which
  is also the funnel-to-governance boundary. That asymmetry is the argument for a frictionless
  pre-governance funnel with one real requirement at the crossing, and advisory verdicts
  everywhere else. **Not built; no decision recorded.**

#### Following a use case from Plan: the lifecycle / business-case join (2026-11-30)

`GET /api/v1/prioritization/lifecycle-join` -> `UseCaseLifecycleJoinResponse`. Model
`backend/src/models/use_case_lifecycle_join.py` (the three enums, `JoinStoreRead`, the row and
response models, and the pure derivation `business_case_requirement_of`); producer
`PrioritizationService.lifecycle_join` with `_plan_population` / `_lifecycle_snapshot` /
`_business_case_snapshot`; route in `backend/src/api/routes/prioritization.py`; gate
`backend/tests/test_use_case_lifecycle_join.py`.

**The two holes it closes, measured before the work.** Reported by the coordinator on
2026-11-30 and re-verified here against the files: `frontend/src/components/Prioritization.tsx`
carried **0** references to the governed lifecycle stage - its columns are Rank, Use Case,
AI Type, Status, Composite, Risk, Readiness, Verdict, Actions - and **nothing** in Plan's
prioritization surfaces referenced a business case at all. So (1) a use case could not be
identified anywhere in its governed lifecycle from the surface it was submitted on, and (2)
nothing said whether a business case was attached or even needed. This is the Plan-side half
of the entry-stage work above: `_establish_entry_stage` puts ideas INTO the funnel, this says
where each one got to and what it still owes.

**`Status` AND THE GOVERNED STAGE ARE DIFFERENT AXES, and this is the first surface that puts
them one column apart.** Plan's `UseCaseStatus` is the owner's declared disposition (six
values, no transition table, no history, no required reason, no audit event). `LifecycleStage`
is the governed position on the 14-stage axis. They legitimately disagree, and the join never
derives one from the other in either direction - it carries the governed stage ALONGSIDE
Plan's own row rather than reconciling them. Publishing one number for both is how two axes
become one wrong number.

**WHY IT IS A SEPARATE RESPONSE AND NOT EXTRA FIELDS ON `UseCase`.** `models/prioritization.py`
is read by every Plan consumer - the scoring drawer, the catalog preseed, the detail view.
Hanging Govern fields off it would force those fields to carry SOMETHING on a failed Govern
read, and the only available somethings are `null` and `0`, both of which render as "no stage"
/ "no business case". That is the exact conflation this module exists to refuse. A separate
response is fetched ALONGSIDE `GET /prioritization` and joined on `use_case_id`, so one column
degrades to "not read" while every other column keeps working. The join reuses
`PrioritizationService.list()` rather than re-scanning, so the two populations cannot disagree
by a single row (same order, composite desc).

**THREE PER-ROW VERDICTS, AND EVERY ONE HAS A "COULD NOT BE READ" VALUE.** Read the left column
of each pair BEFORE the right one; a `null` on its own is ambiguous.

| field | values | why the third value is not optional |
|---|---|---|
| `stage_state` | `registered` / `not-registered` / `unreadable` | `governed_stage` is `null` for the last TWO, and only `stage_state` tells them apart. `not-registered` is an absence somebody closes by registering the use case - the normal state for anything created before the entry-stage path landed. `unreadable` is an outage nobody closes by doing governance work. Drawing the second as the first manufactures a governance finding out of a DynamoDB error |
| `business_case` | `attached` / `not-attached` / `unreadable` | Attribution is `BusinessCase.scope_use_case_id` and nothing else, and it is SPARSE - an unattributed case carries no key - so `not-attached` means "no case in the store names this use case", never "no business case was made for this work". `business_case_ids` is empty in BOTH the not-attached and unreadable cases, so it cannot be used to tell them apart |
| `business_case_requirement` | six values, below | A boolean cannot say "nobody could read this" and a four-valued version cannot separate work-in-flight from a skipped control. `requirement_note` is MANDATORY on every row, so no verdict reaches a screen without its reason |

`business_case_ids` is a LIST, not one id and not a boolean: nothing enforces one-to-one, and
publishing the first of two would report an undercount as a complete read.

**REQ-05 IS THE ONLY GATE THIS RESPONSE KNOWS ABOUT, AND IT IS NOT NEEDED BEFORE SUBMITTED.**
`models/govern_use_case_gates.py` puts REQ-05 "Business justification documented" on the
`Submitted -> Risk Assessed` gate - the funnel-to-governance crossing, which is also the one
clean gate named in the subsection above. The stage axis therefore decides the verdict:

| verdict | when | why it is its own value |
|---|---|---|
| `not-needed-yet` | the three pre-governance stages (Ideation, Prototype, Prove Value), and any row with no lifecycle record | **An idea without a business case is an idea, not a gap.** Reporting it as missing would train people to attach business cases to ideas nobody has evaluated, which is the opposite of what a funnel is for |
| `needed-to-advance` | at Submitted, nothing attached | Work in flight. This is the requirement standing between the use case and the next stage |
| `attached` | a case names it, AT ANY STAGE | What is measured is that the case EXISTS. Whether its justification is adequate is a human judgement nothing in AVA makes |
| `missing-past-gate` | past Submitted, nothing attached | A skipped control, not work in flight. See the dependency below - this is the only state on this axis that is a finding |
| `not-applicable` | the two terminal stages (Suspended, Decommissioned) | Deliberately distinct from `not-needed-yet`: "not yet" says the requirement is ahead of this use case, which is false for retired work. A use case that is not advancing has no gate for a business case to be needed for, and `missing-past-gate` here would fill the finding list with work nobody will act on |
| `unknown` | a store could not be read AND the verdict depends on it | Never a guess in either direction |

**TWO PRECEDENCE RULES THAT LOOK LIKE BUGS AND ARE NOT. Do not "fix" either.** Both are
mutation-proven in `test_use_case_lifecycle_join.py`:

1. **`attached` wins at every stage, including the three pre-governance ones.** A business case
   attributed to an idea is a fact worth stating, and "not needed yet" rendered over a use case
   that HAS one reads as though none exists.
2. **A pre-governance, not-registered or terminal stage decides the verdict BY ITSELF even when
   the business-case store is unreadable.** "No business case is needed at Ideation" is true
   whether or not the attachment could be read, so it is NOT downgraded to `unknown` - that
   would report an outage in a store the row does not depend on. The row's `business_case` field
   still says `unreadable`, so the two facts stay separable. `unknown` from an unreadable
   business-case store appears only for stages in the GOVERNANCE band, where the verdict
   genuinely depends on it. An unreadable LIFECYCLE store is `unknown` everywhere, because every
   verdict here is derived from a stage.

**`missing-past-gate` EXISTS ONLY BECAUSE PROMOTION IS NOT READINESS-ENFORCED, AND THAT
DEPENDENCY IS THE POINT OF THIS PARAGRAPH.** `is_lifecycle_transition_legal` checks only
`attempted in LIFECYCLE_TRANSITIONS[current]`; the lifecycle service holds zero gate-engine
references; the transition route checks role, optimistic concurrency and topology, never
readiness. So a use case can and does reach Deployed with REQ-05 unmet, which is what makes the
state reachable rather than theoretical. **If readiness enforcement is ever added at the
Submitted crossing, `missing-past-gate` should become unreachable for anything promoted after
that change** - and at that point it becomes a useful alarm rather than dead code: a state that
should be impossible and still renders is either a gap in the enforcement or a record that
pre-dates it, and both are worth finding. Re-point the test, do not delete it.

**ONE READ PER STORE FOR THE WHOLE RESPONSE: one Scan + one Query + one Scan.** Every row is
then a dictionary lookup. The call counts are asserted in tests because an N+1 is invisible to
a reader here, and because the adjacent code gets it right for a different reason:
`GovernUseCasePortfolioService._value_join` calls `business_case_service.list()` once per use
case, which is correct there (it builds one detail) and would be N scans here. **Do not call
this endpoint per row.**

**ONE UNREADABLE STORE DOES NOT POISON THE OTHER.** `plan`, `lifecycle` and `business_cases` are
independent `JoinStoreRead` blocks. Two properties of that block are load-bearing:

- **`rows_read` is NULL on a failed or unwired read and NEVER 0.** A zero asserts that the store
  answered and held nothing, which is the single most load-bearing distinction on this response.
  Do not render `rows_read ?? 0`.
- **`live` is about the READ, not the rows.** A successful read of an empty store is
  `live=true, rows_read=0`.

The `unavailable` arm of the lifecycle read DISCARDS the partial map on purpose:
`GovernUseCaseLifecycleService._load_all` returns whatever this process happened to hold in its
in-memory fallback, and merging that would report some rows as registered and the unread
remainder as never-registered - with a live-looking badge on the cached ones.

**RESPONSE-LEVEL `live` IS A CONJUNCTION, AND GATING STAGE RENDERING ON IT IS WRONG.** It is
`plan.live AND lifecycle.live AND business_cases.live`, so it answers "was everything read"
while the blocks answer "what failed". Expect `live: false` in any environment with no lifecycle
TABLE configured, because `all_lifecycles()` reports `source: 'memory'` there and the service
mirrors that as `live=false` rather than inventing a second definition of live - **yet the stage
IS known in that case and `stage_state` is `registered`.** So gate stage rendering on
`lifecycle.live` / `stage_state`, never on the response-level flag. The memory note says what
that costs: correct for this process, invisible to every other one, gone on restart, so
`registered` there is not a durable fact.

**THE LIMITS ARE PUBLISHED IN THE NOTES RATHER THAN FIXED, because fixing either changes a
different surface's contract.** `PrioritizationService.list()` swallows
`ResourceNotFoundException` and returns `[]`, so an absent or wrong-region prioritization table
reads exactly like an empty one - stated in `plan.note`, and the zero-row note says so in those
words rather than claiming a measured empty table. It is also ONE non-paginated Scan page.
`BusinessCaseService.list()` carries both limits and they are stated in `business_cases.note`.
Changing either would change what `GET /prioritization` itself returns. Separately,
`lifecycle.unparseable_rows` is published rather than swallowed: a use case whose only record is
an unparseable row reports `not-registered`, which UNDERSTATES governance, and that count is the
only place the gap is visible.

**THE TWO TABLE FAMILIES ARE DELIBERATE AND THE JOIN CROSSES THEM FINE. Do not "fix" this.**
Plan and Build read `ava-cp-dev-110193-*` (set by env var); the Govern stores default in code to
`fsi-control-plane-*`, and **no `ava-cp-*-govern-*` table exists**. The join's anchor is
`use_case_id`, which both families already key on, so crossing families costs nothing and
renaming a table to make the families match would be a migration with no reader asking for it.
Recorded here because the asymmetry looks like a misconfiguration to anybody who meets it
without this paragraph.

**THE STARTING STATE, AND ONE DISAGREEMENT NOBODY HAS SETTLED.** The coordinator reports
(2026-11-30, live demo account) **0 of 8 business cases carrying a `scope_use_case_id`** and
**0 of 63 deployments**, i.e. every row reads `not-attached` and `business_cases.attributed_rows`
is `0` against `rows_read: 8`. That is the state the `attributed == 0` note is written for: it
names the absence as a WIRING gap rather than as evidence that nobody wrote a business case, and
that note must be shown next to any "missing" count or the column accuses people of work they
did. **This figure was NOT re-derived here, and it disagrees with the reading already published
in `Documentation.tsx`** ("measured live after that landed, 7 business cases with exactly 1
attributed", following the business-case drawer in `65470b9a`). Both are dated readings of a
store that has since been written to, and the local-compose region and the deployed demo region
hold separate copies of these tables, so the two may be honest readings of different places.
Re-derive it before quoting either, and carry the region with the number.

#### The axis, its bands, and the movement rules

Derived by executing `backend/src/models/govern_use_case_lifecycle.py` on **2026-11-24**
(`len(LIFECYCLE_STAGES)`, `band_of`, `position_of`, `LIFECYCLE_TRANSITIONS`, `is_promotion`), not
read off a comment. Every grouping in that file is derived from the one ordered tuple, which is the
property that stops a stage being added to one list and forgotten in another.

**Provenance note for the whole section.** Every figure about *AVA* below was measured on 2026-11-24
and the predicate is stated with it. Every claim about the **AI Trust platform this was ported from**
(its nine unfailable checks, its six divergent stage lists, its unreachable terminal stages, the
`-1` stage index in its detail view) is quoted from the port's own docstrings in
`models/govern_use_case_lifecycle.py` and `models/govern_use_case_gates.py`, where each one names the
source symbol it came from. Those are **second-hand and not re-verified against that codebase here** -
cite them as what this port records about its source, not as something measured in this repo.

| Band | Stages | Positions | Movement |
|---|---|---|---|
| Pre-governance | Ideation, Prototype, Prove Value | 1-3 | **Freely, both directions**, plus the promotion jump |
| Governance | Submitted, Risk Assessed, Threat Modeled, Evaluated, Reviewed, Approved, Onboarding, Deployed, Revalidated | 4-12 | **One gate forward only, never backward** |
| Terminal | Suspended, Decommissioned | `null` | Reachable from every live stage; **no outgoing transition at all** |

- **Pre-governance moves freely because nothing has been attested.** No gate has been passed and no
  approver has signed anything, so an operator reclassifying an idea is normal work rather than a
  governance event being reversed. This file originally applied the no-backward rule to all twelve
  pipeline stages, which made the board read-only in practice for the three stages where moving
  things around is the entire point.
- **The governance band never moves backward because a passed gate is an attestation**, and an
  attestation must not be undoable by dragging a card. A use case that needs to go back is
  **suspended at the stage it failed**; walking it forward again from an earlier stage would erase
  that it had ever got further. Measured: `is_lifecycle_transition_legal(Deployed, Approved)` is
  `False`.
- **Promotion is the one legal jump.** `PROMOTION_TARGET` is Submitted, and **any** pre-governance
  stage can reach it, so an idea captured at Ideation is not walked through two stages it never
  occupied. `is_promotion` requires a pre-governance **origin**, so entering the lifecycle directly
  at Submitted is not a promotion - the flag answers "how many of our governed use cases started as
  ideas we triaged", and conflating the two makes that unanswerable. The board renders Promote as an
  explicit button as well as a drop target, because it is the one move that is a jump.
- **Terminal stages carry `position: null`, not 13 and 14.** An outcome is not the 13th step of a
  13-step funnel, and giving it a position would draw it as one. They have **no exit**: a
  decommissioned use case is not restarted, a new one is raised, so an abandoned use case stays in
  the portfolio's denominator forever. Both require a `reason`, and the Pipeline prompts for one
  rather than letting the server refuse with a 400 the operator then has to decode.
- **Revalidated -> Deployed is a cycle, not an exception.** Without it the last pipeline stage is a
  trap, every live use case eventually parks there, and "how many are in production" reads zero.
- **A no-op is illegal.** `current == attempted` is refused, because it would append a history entry
  claiming a change that did not happen - and time-in-stage is computed from those entries, so a
  no-op would reset the clock on a stage the use case never left.
- **The board never re-derives any of this.** `GET /stages` publishes `legal_next_stages` per stage
  from `LIFECYCLE_TRANSITIONS`, the same table the write path validates against, and the Pipeline
  highlights a column as a drop target only if it is in that list. The platform this was ported from
  redeclares its stage list in **six files at three different lengths**, and a detail view there
  computes a position of `-1` for any pre-governance use case as a direct result.

#### Reading the Pipeline board: the detail opens over it, next steps on the flow, narrow empty lanes

Three behaviours landed on `portfolio/UseCasePipeline.tsx` on **2026-12-02 / 12-03** so the board
answers "track this one THROUGH" rather than only "where is everything now". All three are gated by
`src/tests/test_use_case_portfolio_honesty.test.ts` (**111 tests**, re-run 2026-12-03), which for the
lane-width and universal-row work renders the real component with `renderToStaticMarkup` rather than
only asserting over source.

**Provenance for this subsection.** Every structural claim below (the class names, the derive, the
ladder order, the terminal-tray exclusion, which gate pins what) was read out of
`portfolio/UseCasePipeline.tsx`, `portfolio/UseCasePortfolio.tsx`, `portfolio/UseCaseDetail.tsx`,
`Drawer.tsx` and the gate file at HEAD on **2026-12-03**, and the test counts were re-run the same
day. **The pixel figures are first-hand as of 2026-12-03**: the backend came back up, so the board
was driven again in Playwright at 1440x900 against the live response (badge
`Live (prioritization+dynamodb)`, 14 rows, all at Ideation) both before and after the drawer change,
and the before/after table at the end of this subsection is DOM readings rather than arithmetic. Two
figures remain second-hand and are quoted from the component's own comments: the **790px**-laptop
panel offset and the reverted collapse's **61px** rails / **15x48px** rotated strips. The
**2306 / 1226 / 1080 / 6-of-12** reading is from the Playwright run of 2026-12-02, before the lane
widths changed, and was not reproducible afterwards by design.

**1. Clicking a card opens the detail in the shared MODAL DRAWER, over the board.** Clicking a
`PipelineCard` sets `selected`, and `<Drawer open width="xl">` renders
`<UseCaseDetail key={selected} useCaseId={selected} embedded />` with the use case's name as the
drawer title and its id as the subtitle. **No route change** - `/govern/use-case-portfolio/:useCaseId`
still exists and the drawer's own next-steps strip carries an "open full page" link to it, but
opening the drawer never navigates, so coming back is one Escape keypress rather than a round trip.

*This replaced a panel below the board on 2026-12-03, and the decision was arithmetic.* Driven in
Chrome at 1440x900 against the live backend: the inline panel opened at **y=765** with height
**578px**, so **443px of it was below a 900px fold**, and its body's own `scrollHeight` was
**9630px** inside the 540px cap. `scrollIntoView({ block: 'nearest' })` did nothing about that,
because the option is satisfied the moment the panel's TOP edge is visible. The chrome above the
board measured **400px** and the board itself **352px**, so deleting every removable piece of chrome
(the four stat tiles 111px + the orphan-records note 49px + the fleet toggle 35px = **195px**) would
still have left ~250px of the panel off screen. **A vertical stack cannot show the board and one use
case's detail together at 900px**, which is why this is a restructure and not a compression.

- **It is MODAL, and that is not talked around.** `Drawer.tsx` renders a 40% slate backdrop plus a
  `backdrop-blur-sm` over the whole viewport, so the lanes and their `next` badges are **not
  readable** while it is open. Do not claim the board stays visible behind it. That cost is what the
  next-steps strip (behaviour 2) pays for.
- **What the shared Drawer brings that the hand-rolled panel did not**, all verified by driving it:
  `role="dialog"`, `aria-modal="true"`, `aria-labelledby` pointing at the drawer's own `h2`, an
  Escape handler, a Tab focus trap, focus moved into the panel on open (the close button) and
  **restored to the card button** on close, a backdrop click to close, a body scroll lock, and a
  `flex-1 overflow-y-auto` body under a `flex-shrink-0` header. Six of those nine the panel had no
  answer for. 34 other files import this component, so none of it is new code.
- **No height cap, and that is the Drawer's doing.** The panel is `h-full` with a scrolling body
  (measured 889px tall, body 807px, content `scrollHeight` **10751px**), so the detail scrolls inside
  the drawer. The old `max-h-[60vh]` existed only to keep the board visible above the panel.
- **The card's title now announces `aria-haspopup="dialog"`, not `aria-expanded`.** The latter
  describes a DISCLOSURE - a region that expands in place - which is exactly what this no longer
  opens. The gate that pinned `aria-expanded={selected}` was MOVED rather than deleted: it counts
  `aria-haspopup="dialog"` at exactly 1 and `aria-expanded` at exactly 0 over comment-stripped
  source, so re-adding the disclosure attribute alongside the dialog one is red.
- **One at a time.** `selected` is a single `string | null`, `onClose` clears it, and the Drawer is
  one panel. **Note the consequence:** clearing `selected` on close also clears the card ring and the
  lane badges, so the badges are visible only while the drawer is open - behind the blur. They are
  kept because they answer a different question (which lanes on the flow), and because the strip
  inside the drawer is what the reader actually reads while it is open.
- **The title falls back to the ID when `name` is null, never to the word "null" and never to a
  stock label.** A nameless row is a real finding here, and the drawer's title is the element its
  `aria-labelledby` points at.
- **`key={selected}` is load-bearing.** Without it React keeps the mounted instance when the id
  changes and the detail's own fetch effects do not necessarily re-run, so selecting a second card
  can leave the first one's data under the second one's heading.
- **The dead `panelRef` and its `scrollIntoView` effect are gone**, along with the `useRef` and
  `useEffect` imports they needed - which is what makes the removal structural rather than cosmetic,
  since a stray `useRef` would still compile. Gated by a count, paired with the positives that prove
  the drawer replaced it.

**2. Next steps are marked on the flow itself.** Selecting a use case lights every lane it may
legally move into with a **next** badge on the lane header, so the moves read left to right along
the same axis as the lifecycle - the question and the picture have the same shape.

- **The set comes from the server's transition table, never from a local derive.**
  `nextStagesForSelected` calls the same `legalFor` helper the drop guard uses, which reads
  `legal_next_stages` off the `GET /stages` response. A "one stage forward" derive is **banned** by
  the gate (`PIPELINE_STAGES[i + 1]` and `indexOf(stage) + 1` are both asserted absent) because the
  real graph is not a line: Ideation reaches Prototype, Prove Value **and** Submitted, so any single
  "next" is wrong by construction. Verified in the browser on 2026-12-02 - selecting the Payment
  Fraud use case at Ideation lit exactly those three lanes and nothing else.
- **Suspended and Decommissioned are excluded.** They are legal from every live stage, so including
  them would light the same two targets for every selection and say nothing about this use case. They
  are also not lanes on this board - they are the terminal tray below it.
- **Drag state outranks selection state, and the order is gated.** Both highlight systems write a
  ring on the same lane element. While a card is in the air the lane must answer "can I drop here",
  which is a live constraint; the selected use case's path forward is reference information and can
  wait. The styling ladder therefore tests hover, then drop-target, then "something is being
  dragged" (which dims the lane), and only then `isNextForSelected`. The gate asserts the dimming arm
  appears **before** the selection arm, with both positives checked first so a deleted branch cannot
  satisfy the ordering by giving `indexOf` a `-1`.
- **It is quiet until asked.** `nextStagesForSelected` returns `[]` while nothing is selected, so no
  lane glows on arrival.
- Membership is tested with `nextStagesForSelected.includes(meta.stage)` rather than a third
  `legalFor(...).includes(...)` call, deliberately: a sibling gate pins that call count to **exactly
  2** - one for the drag highlight, one for the drop guard - after a deleted drop guard once hid
  behind a loose single-match assertion.
- **THE SAME LIST IS CARRIED INTO THE DRAWER, and that is the point of behaviour 1.** Because the
  Drawer is modal, the lane badges are behind a backdrop blur while it is open, so the top of the
  drawer body renders a compact strip (**33px**, measured): the use case's current stage, an arrow,
  then its legal next stages, reading left to right. Driven 2026-12-03 against the live board,
  a use case at **Ideation** opened with chips **Prototype / Prove Value / Submitted** - the server's
  `legal_next_stages` for Ideation less the two terminals, i.e. the same three lanes the board marks.
  It reads `nextStagesForSelected`, NOT a third `legalFor` call and NOT a local stage order, so the
  pinned count stays at 2 and the "one stage forward" ban still holds (the real graph is not a line).
- **Three absent states, three different sentences, because an empty strip reads as a rendering
  failure.** A row with no recorded stage says **entering is legal at any stage** - which is what
  `legalFor(null, ...)` actually returns, so the empty-list sentence would state the opposite of the
  rule. A stage the server publishes no non-terminal onward move for says **no onward move is legal
  from here**, which is a finding. And a `selected` id that is no longer in the board's response says
  its onward moves **could not be read**, which is a third thing again - an unread list, not an empty
  one. All three are gated, and the mutation sweep kills each.

**3. An empty lane renders narrow, in place, so the whole lifecycle fits on screen.**
`laneWidth = laneIsEmpty ? 'w-20' : 'w-52'`, where `laneIsEmpty` is `rows.length === 0` for that
lane's own rows. Derived from the content and **never hand-listed per stage**: a list of "the empty
ones" would be a fact about the estate on the day it was typed.

*The defect, measured 2026-12-02 by driving `/govern/use-case-portfolio` in Playwright at 1440x900
and reading the DOM.* Twelve `w-52` lanes gave the board an inner `scrollWidth` of **2306px** against
a scroller `clientWidth` of **1226px**, so **1080px sat offscreen**, only **6 of 12** lanes were
fully visible, and "Risk Assessed" / "Threat Modeled" / "Evaluated" were clipped mid-word. A lane
whose name you cannot read is not carrying its stage. The estate at the time had **exactly one
occupied lane** (Ideation, 14 rows); the other eleven rendered "none at this stage".

*The pixel basis is not the Tailwind default, and getting that wrong sizes this against the wrong
budget.* `src/index.css:46` sets `html { font-size: 14.4px }` - a deliberate 90% scale on the whole
app - so every rem-based utility is 90% of its documented value: `w-52` is 13rem = **187.2px** (not
208), `w-20` is 5rem = **72px** (not 80), `gap-1.5` is 0.375rem = **5.4px** (not 6). That basis is
what reconciles the reading: `12 x 187.2 + 11 x 5.4 = 2305.8px`, i.e. the 2306px measured, and
`1226 / 192.6 = 6.4`, i.e. the 6 fully-visible lanes. At 16px/rem the same board computes to 2562px
and 5 visible, matching neither number.

*After, for the one-occupied estate that exists today:* `187.2 + 11 x 72 + 11 x 5.4 = 1038.6px`
against the same 1226px scroller - it fits, with about 187px spare, and all twelve stage names are
legible.

**The board will scroll again as more lanes fill, and that is correct** - the width tracks the
content rather than hiding it. Three occupied lanes compute to
`3 x 187.2 + 9 x 72 + 11 x 5.4 = 1269.0px`, just past the 1226px scroller. So "it fits on screen" is
a statement about **this** estate, not a property of the board.

*What makes this different from the collapse that was reverted*, which is the whole point: every
lane **stays in its lifecycle position in the one horizontal sequence**. No side rail, no grouped
tray, no second row, no wrap, no rotated text. The earlier attempt collapsed empty stages into 61px
rails with the stage names rotated into 15x48px strips - legible to the DOM and not to a person - and
was reverted because the left-to-right progression the board exists to show became unreadable. The
narrow header keeps the name horizontal, truncates it on one line, and carries the untruncated stage
name on `title=` for a hover.

*What the two widths share, and what differs.* Both headers carry the stage name, the lane's own
count and the **next** badge; only the layout differs (the narrow arm drops the stage icon, because a
glyph plus a gap is a quarter of a 72px line, and stacks the count and badge under the name). An
empty lane still renders its own **0** and an explicit "none at this stage" - the zero is a finding,
and blank space reads as a rendering failure. An empty lane also stays a drop target.

*And an empty lane is SHORT as of 2026-12-03, which is a size change and not a content removal.*
The lane body carried `min-h-28` (7rem = **100.8px**) on both arms, so eleven empty lanes each stood
**101px** tall - measured - to say "none at this stage" eleven times, collectively the largest block
of ink on the board. The floor is now `laneIsEmpty ? 'min-h-10' : 'min-h-28'`: an occupied lane keeps
its 100.8px drop area, and an empty one gets 36px, which the two-line notice overruns to a measured
**40px** body. The notice's fixed `h-20` (72px) went with it - it was holding a two-line sentence
inside a 101px box - so `py-1` lets the text size itself. Whole lane: **142px -> 82px**, measured.
**What this does NOT do is shorten the board**, and claiming otherwise would be wrong: the board's
height is set by its TALLEST lane, which is an occupied one, so it is 352px before and after. What it
reclaims is the band of emptiness the eye crosses to read the flow.

*The width never looks at the selection.* It is a function of `rows.length` alone - not `selected`,
not `isNextForSelected`, not the drag - and `${laneWidth}` is interpolated **outside** the highlight
ladder so it cannot become one. A lane that resized when a card was selected would reflow the whole
board on every click, which is worse than a clipped label. The gate asserts this structurally: the
width statements may not mention any stage name, any selection or drag identifier, and the ladder's
arms may not contain `w-20` or `w-52`.

*The terminal tray is not a lane and was not touched.* Suspended and Decommissioned render
`flex-1` in their own row below the board, and the tray's renderer is asserted to contain neither
`laneWidth` nor `laneIsEmpty`. This is called out because a mutation harness was rejected by its own
preflight for anchoring on `isHover && isTarget`, which appears in **both** the lane and the tray
renderers - so every gate here names the tray by its own `terminalStages.map` call rather than by a
shared fragment.

**Browser verification is DONE as of 2026-12-03, and this paragraph said the opposite.** It read
that the backend had been reaped for host memory, that the app could only serve Demo-mode
placeholders, and that the `1038.6px` after-figure was arithmetic rather than a screen reading. The
backend is up; the board was re-driven at 1440x900 against the live response. **Measured, not
computed:** twelve lanes at `[187, 72 x 11]` px, `scrollWidth - clientWidth = -7px` (i.e. 7px of
slack rather than anything offscreen), **12 of 12** lanes fully visible, board **352px** tall, root
font `14.4px` confirmed by `getComputedStyle`, and every empty lane rendering its `0` and its notice.
The computed 1038.6px and the measured widths agree to the pixel, which is the point of having
computed it on the stated basis. The `renderToStaticMarkup` gate remains the thing that holds the
property between browsers - it exercises the occupied lane at two different axis positions (Ideation
at 1 and Deployed at 11), which is what kills a hand-list.

**The whole-page pixel budget, before and after, all DOM readings at 1440x900 on 2026-12-03.** The
rem basis is the app's `14.4px` root throughout.

| section | before | after |
|---|---|---|
| title + description | 56px at y=0 | 56px at y=0 |
| orphan-records note | 49px at y=70 | 49px at y=70 |
| four tab cards | 53px at y=134 | 53px at y=134 |
| the four figures | **111px** at y=201 (4 `StatCard`s) | **29px** at y=201 (one strip) |
| fleet-join toggle | 35px at y=326 | 35px at y=245 |
| universal-facts line | 15px at y=376 | 15px at y=295 |
| **board top** | **y=402** | **y=321** |
| board height | 352px | 352px (unchanged, and it should be) |
| empty lane / its body | 142px / 101px | **82px / 40px** |
| the detail | inline panel at y=765, 578px tall, **443px below the fold**, body capped 540px over 9630px | modal drawer, 922 x 889px `fixed`, **0px below the fold**, body 807px over 10751px |
| next steps while reading one | lane badges only, 765px above the panel | lane badges (blurred) **plus a 33px strip** at the top of the drawer |

Chrome above the board: **402px -> 321px**, i.e. **81px reclaimed**, which is the 111px tile block
less the 29px strip plus the one gap it no longer needs. The detail went from 443px off screen to
none.

#### The board-level "true of every card" row, and the six honesty defects it had

An adversarial review of the three behaviours above found six board-level honesty defects on
**2026-12-03**, all of one class: the new BOARD-LEVEL aggregation discarded a row-level
distinction that was still correct per row. The rows were re-checked and are fine - TierChip's
three absent states, RevalidationChip's two absence reasons and the card's three-way
`scoring_is_default` branch all hold. These are fixes to the aggregation.

The four module rules they violated are the acceptance criteria, and are worth restating
because every fix below is one of them applied:

- `live` is about the READ, not the rows. A measured zero and a failed lookup must never
  render the same.
- A surface may publish what it MEASURED and must not assert a CAUSE it cannot measure.
- A rate or count with no denominator is NULL, never zero.
- A fact appears in exactly one place: universal -> the header, discriminating -> the card,
  otherwise -> the detail panel.

**1. A tier-store outage rendered as the measured claim "none tiered", and the disclosure that
would have distinguished it was SUPPRESSED.** This is the worst of the six because the two
states became byte-identical. `_tier_snapshot` in `services/govern_use_case_portfolio_service.py`
returns `records = None` on three distinct failures - no tiering service wired, the read
raising, and an unrecognised response shape - and `_tier_row_fields` then writes
`risk_tier: None` on **every** row, with the prohibition in the coverage note itself:
*"This is NOT an untiered portfolio - do not render it as 'not tiered'."* `tierIsUniversal` was
`onBoard.every(r => r.risk_tier === null)`, so it was TRUE in that outage; the header asserted
"none tiered"; and `tierStatedInHeader` then deleted `TierChip`, whose `tier unknown` arm was
the only element on the screen that told the two apart. Fixed by requiring the read to have
succeeded - `tier_coverage !== null && tier_coverage.complete` on every row - before the claim
may be made. A **null** coverage is not success either: it says nothing about whether the read
worked. In an outage the header now says nothing and all fourteen cards keep `tier unknown`.

**2. A partial count rendered inside a line that introduces itself as universal, and the cards
did repeat it.** The scoring ladder ended in an unconditional
`else clauses.push(`${unscored} of ${n} unscored`)`, so three default-scored rows out of
fourteen produced *"True of every card on this board, so it is not repeated on them: 3 of 14
unscored"* - false twice, because it is true of three cards and each of those three also
renders its own `not assessed` chip. The code's own comment already stated the correct design
("A partial count stays off the header and on the cards, where it discriminates") and it was
implemented for TIER and not for SCORING. The partial arm is gone; the cards carry it.

**3. A null-blind numerator over the wrong denominator produced "all scored".**
`scoring_is_default` is `boolean | null` and the card has a dedicated null arm rendering
`risk unknown`, so counting only `=== true` folded every NULL into "scored". Failure input: all
fourteen rows null, i.e. a failed raw-score read, rendered **"all scored"** in the header while
every card beside it rendered **"risk unknown"** - a self-contradiction on one screen and a
failed read published as a measured fact. The denominator was independently wrong:
`${unscored} of ${n}` took `n` from the whole board while the numerator counted only
measured-true rows. The backend had already made this exact correction for `unscored_count`
("DENOMINATOR IS THE MEASURED SUBSET ... putting an unmeasured row in a denominator as if it
had been measured"), and the frontend now matches it: a three-way partition into
measured-scored / measured-default / UNREAD, nothing universal claimed unless the unread count
is **zero**, and `scoreMeasured.length` carried as the denominator.

That last point is pinned at SOURCE as well as by render, and the reason is a survivor: with
the `scoreUnread === 0` guard in place, `scoreMeasured.length` and `n` are equal by
construction, so swapping them changes no output and the mutation sweep scored it SURVIVED.
It is a LATENT defect rather than a harmless one - the day the guard is loosened, `n` is the
board again - so the gate asserts the published clauses interpolate the measured count and
never `${n}`.

**4. A normal in-flight load rendered as a failed read.** `UseCasePortfolio.tsx`'s Never
Scored figure guarded its VALUE with `loading ? NOT_MEASURED : ...` and did not guard its
CAPTION, so while loading `data` is null, `data?.unscored_count` is `undefined`, and it
read *"Whether these were scored could not be read"* on every first paint, and on a first read
that FAILED.

*Not "on every refresh", which is what this said until 2026-12-03 and is false.*
`useUseCasePortfolio` calls `setLoading(true)` on every refresh but calls `setData` ONLY in the
success arm (`useUseCasePortfolio.ts:64` against `:77`, one `setData` call site in the file), so
`data` still holds the PREVIOUS response while a refresh is in flight - and after one fails, since
`setError` does not clear it. The defect therefore needed `data` to have never been set at all. The
distinction is the difference between something every reader saw on arrival and something only a
cold failure reaches, which is a different severity.

The sibling figure beside it already had the right shape (`data ? ... : awaiting read`). The
caption is now a four-state ladder in `neverScoredSub`: loading, portfolio unreadable, scores
unreadable, measured - with `loading` tested FIRST, which is itself gated, because testing it
after the null arm reproduces the defect. The same tile also asserted a CAUSE it cannot
measure - *"risk figures are assessments"* - from a flag that only measures "not every one of
the 26 sub-scores is still the default of 3". That is evidence somebody touched the form, not
evidence an assessment happened, and it is gone.

**5. The ungoverned tray's card title was an INERT button, and two surfaces claimed
otherwise.** The intake tray mounted `PipelineCard` with no `onSelect` while the card's title
had just become `<button onClick={() => onSelect?.()} aria-expanded={...}>`. At HEAD that title
was a `<Link>` to the detail route, so clicking an ungoverned use case USED to work and then
did nothing at all - no expand, no navigation - and the board offered **no route to that use
case's detail by any path**. Meanwhile the board header rendered "Per-use-case detail is one
click away on any card" and the new `Documentation.tsx` prose said clicking a card opens the
detail surface; both were false for tray cards. The inert button also shipped
`aria-expanded="false"`, announcing a collapsible region that did not exist.

Fixed three ways rather than one, because a passed prop is a fix that can be un-passed:
`onSelect` and `selected` are **required** props now, so a card mounted without an expander is
a type error; the optional-call form `onSelect?.()` is gone, so an absent handler could not be
a silent no-op even if it recurred; and the tray mount passes both. The rendered claim was
rewritten to say what the control does, and then **rewritten again on 2026-12-03** when the detail
moved into the drawer: it read "Clicking a card's name expands that use case's detail below the
board", which went false for EVERY card the moment the panel below the board stopped existing - the
same defect one layer up from the version that was false only for the tray's cards. It now reads
"Clicking a card's name opens that use case's detail in a panel over the board", and both stale
wordings are pinned absent FROM THE RENDERED TEXT, where a comment cannot satisfy the check. The
board had THREE semantics for a use-case name - expands, inert, navigates - and has **two**: a
card's name is a button that opens the drawer, a terminal-tray row's name is a link that navigates.
The terminal tray keeps its `<Link>` deliberately - its rows are a list of outcomes rather than
cards, and a use case that has left the flow has no next step for the drawer's strip to carry - and
its own prose now says so, so the difference is declared where the control is rather than
discovered. (The reason given here used to be that expanding one "would open a panel ABOVE the
control that was clicked". True of the inline panel, NOT true of a drawer that covers the viewport
wherever it was opened from; the conclusion survives on the reason above it.) The gate's population
is DERIVED (`PIPELINE.split('<PipelineCard')`), not a list of the two known mounts, because the
mount a hand-list omits is the one that breaks, which is exactly what happened. Its cardinality pin
(`toBe(2)`) makes a THIRD mount red rather than silently covering it, which the gate's own comment
claimed it did until 2026-12-03 - safe direction, inaccurate description, and the description is
what changed.

**6. A null declared status rendered as a declared value.**
`new Set(onBoard.map(r => r.declared_status ?? 'no declared status'))` plus "the set has one
element" rendered `all 14 declared "no declared status"` - a self-contradictory sentence
reporting an unread or unset field as a declaration. The card's own status line was removed in
the same diff, so this was the board's ONLY statement about status. A universal declared status
is now claimed only when every row carries the same NON-NULL value.

**7. A consequence, not a separate fix.** `if (clauses.length === 0) return null;` was
UNREACHABLE, because the unscored ladder's unconditional `else` always pushed. Fixing 2 and 3
makes it reachable and correct - the universal-facts row must be able to fall silent when there
is nothing universal to say - and there is a gate that crosses it.

**8. Four stale or contradictory figures in the new comments.** Two comments sized the lane at
**208px** while the board comment insists `w-52` is **187.2px**; since `src/index.css:46` sets
`html { font-size: 14.4px }`, every rem utility is 90% of its documented value, so 187.2 is
right and the file contradicted itself about the number the whole change was sized on. The
empty-state notice was sized at "~47px of room" against a real box of
`72 - 10.8 - 7.2 = 54px` (the lane, less the body's `p-1.5` and the notice's own `px-1`). A
comment claimed "Four of the five chips showed the SAME value on every card"; checked against
`git show HEAD`, the card rendered THREE chips plus a text line, `agent_count` was never
rendered on a card at all, and `RevalidationChip` returned null for every row - so the constant
set was **3**, and the reason was kept while the figure was corrected. And a comment claimed
the duplicate-name key is "THE SAME IDENTITY THE BACKEND GUARD USES - casefold": the backend is
`" ".join((name or "").casefold().split())` (`prioritization_service.py:101`) and the frontend
is `.toLowerCase()`. The whitespace halves match and the case halves do not, because JS has no
casefold - measured both runtimes 2026-12-03, Python takes the sharp s to `U+0073 U+0073` and
both sigmas to `U+03C3` while `toLowerCase` leaves the sharp s and the final sigma unchanged.
The comment now states the mismatch and its DIRECTION (this chip can MISS a collision the
backend would refuse) and explicitly does **not** claim the reverse is impossible, because that
was not established. One further figure in the same file, pre-existing rather than new, was
corrected with them: "a 44px-wide card" was the Tailwind token `w-44` misread as a pixel count;
the real chip row is `187.2 - 10.8 - 14.4 = 162px`.

**9. ONE SCREEN, TWO VOCABULARIES FOR ONE FLAG. Found and fixed 2026-12-03.** The board's
universal-facts line rendered **"all 14 scored"** while the Never Scored figure ~150px above it
rendered **"None of the 14 still carries the default on every sub-score"**. Both read
`scoring_is_default`, and all that flag measures is whether every one of the 26 sub-scores is still
the model default of 3 - evidence somebody touched the form, never evidence an assessment happened.
So "scored" is the overstatement and the figure's precision wins: the two universal arms now read
`none of the N still carries the default on every sub-score` and
`all N carry only defaults, so every risk figure is arithmetic`, which is the same wording as the
figure's own four-state caption. Verified live the same day - `scoring_is_default` is false on all
14 rows - so the first arm is what renders in production right now, i.e. this was a live defect and
not a latent one. Gated on BOTH files, because fixing one of them is how it recurs.

**10. THE FOUR STAT TILES WERE THE LARGEST REMOVABLE BLOCK ON THE PAGE, measured at 111px.** They
sat at y=201 above a board that started at y=402, and three of their four figures are already drawn
on the board twenty pixels below: the registered count is its card count, the governed count is the
sum of its lane counts, and the scoring fact is in the universal-facts line. A tile is the right
shape for a figure a reader comes to the page FOR, and the wrong shape for one that is restated
immediately beneath it. They are one **29px** strip now (measured), and every fact was carried
across rather than compressed away:

- each of the four figures keeps its `loading ? NOT_MEASURED` guard - gated by a COUNT of 4, because
  the figure that loses its guard is the one that then publishes a zero before any read landed;
- **agents attributed** keeps its em dash AND its reason VISIBLE ("not measured - enable the build
  join below") rather than on a `title=`. The fleet is not read unless asked, so a 0 there is an
  unasked question published as a measurement - the defect this module exists to prevent - and a
  hover-only disclosure is one the reader never finds. The gate parses every `title=` in the strip
  and asserts none of them carries the disclosure, so moving it onto one is red;
- **never scored** keeps the whole of `neverScoredSub` visible, including the precision from item 9,
  because three of that ladder's four arms are themselves not-measured disclosures;
- the two sentences that are METHOD rather than disclosure (what the registry counts, what the
  governed count means) ride `title=`, which is where a method belongs once its figure is not in
  doubt;
- the "every one" TONE ladder moved from a `StatCard` `variant` to a text colour unchanged, and its
  gate was re-pointed rather than dropped: the worst tone is still unreachable unless
  `scoring.unread === 0`, and it may still never compare against `total_use_cases`.

A render test holds the in-flight state end to end, and it is a real one rather than a source
assertion: `useUseCasePortfolio` fetches in a `useEffect`, which SSR does not run, so a static
render of the whole surface sits exactly on the not-yet-read branch. It asserts the visible text is
`Registered -` / `In lifecycle - (awaiting read)` / `Never scored - Awaiting read` /
`Agents attributed - not measured - enable the build join below`, and that the strip contains **not
one digit** - every figure on it is a count, so any digit in that state is a number published before
the read that would justify it, including a 0.

**Gating, and what it is NOT.** The honesty gate's new block renders the real component with
`renderToStaticMarkup` over SYNTHETIC rows chosen to sit **on** each branch, because the whole
failure mode was that two different inputs produced the same output and a source assertion
cannot cross that boundary. Every negative is paired with the positive control that proves the
fixture reaches the code: an all-unreadable tier read beside an all-null read that SUCCEEDED,
an unreadable score read beside a read one, a partial count beside a universal one, a null
declared status beside a shared non-null one, and a fixture where nothing is universal at all
so the row must vanish. The comment claims in finding 8 are asserted over RAW source, not
`codeOnly`, because `codeOnly` strips comments and a `not.toContain` over it could never fail
for any of them; where the correction legitimately quotes the stale claim, the assertion is on
ORDER and on occurrence COUNT instead. 93 tests in the file, up from 69, and a **41-mutation
sweep with 41 killed** - the one survivor named above was closed by adding the source pin
rather than being written off as equivalent. **After the drawer restructure of 2026-12-03 the file
is 111 tests, with a further 24-mutation sweep at 24 killed / 0 survivors**, every mutation graded
on vitest's parsed summary line rather than an exit code and every source file restored and md5
compared. One of those 24 was rejected by the harness's own preflight for a non-unique anchor
(`aria-haspopup="dialog"` matches three times in RAW source, twice in comments) and was re-anchored
rather than skipped.

**Browser verification is DONE for the board, and PARTIAL for the gate file's own claims.** This
paragraph said the backend had been reaped and must not be restarted; it is up, and the board was
driven at 1440x900 against the live response on 2026-12-03 (see the budget table above, and the
drawer behaviours in subsection 1). What was confirmed by driving it: the dialog role, the modal
flag, the heading the dialog is labelled by, focus landing inside the panel on open and returning to
the card button on Escape, the page scroll lock, the backdrop wash and blur, the drawer's strip
reading `Ideation -> Prototype / Prove Value / Submitted`, and the selection clearing on close (zero
ringed cards, zero `next` badges). What is still held by the gate rather than by a browser: the
universal-row branches, which need SYNTHETIC rows to reach - the live estate sits on exactly one of
them - and the tray card's handler, which is held by the TYPE being required, since
`renderToStaticMarkup` attaches no events and there is no jsdom here to click in.

#### The approval-gate table: 31 requirements, and the verdict that is not a boolean

Re-derived against the `HEAD` blob of `models/govern_use_case_gates.py` on **2026-11-29**:
**8 gates, 31 requirements `REQ-01`..`REQ-31` (ids unique), 24 wired to a real AVA signal and
7 reporting `unmeasurable:no-ava-signal`, 14 rows carrying a recorded `source_defect`,
1 narrowed, 4 behind `needs_live_signals`.**

> **CARRY THIS PREDICATE, BECAUSE IT IS NOT THE SAME ONE THE PREVIOUS LINE USED.** These five
> are counts over the HEAD **source text**, not over an executed module:
> `grep -c 'id="REQ-'` = 31, `grep -c 'signal=SIGNAL_NONE'` = 7 (31 - 7 = 24 wired),
> `grep -c 'source_defect='` = 14, `grep -c 'needs_live_signals=True'` = 4, and
> `narrowed_from=` appears once at a spec. A grep and an `all_requirement_specs()` execution
> could in principle disagree (an alias, or a spec built in a loop), so **re-run the module
> before quoting these in front of a customer**; they are offered as a correction to a figure
> that had drifted, not as a replacement for executing it. Two things make them trustworthy
> enough to publish: the per-stage breakdown further down sums to **24** independently, and
> commit `65470b9a`'s own subject says **"23 of 31 to 24"**.

> **TWO OF THESE FIVE FIGURES REPLACE 2026-11-25 NUMBERS THAT WENT STALE WITHIN FOUR DAYS,
> WHICH IS THE SECOND TIME THIS EXACT LINE HAS DRIFTED.** It read *"Re-derived by executing
> `models/govern_use_case_gates.py` on **2026-11-25** … **23** wired … **8** reporting
> `unmeasurable:no-ava-signal`, **13** rows carrying a recorded `source_defect`"*. That reading
> was correct when taken. Commit **`65470b9a`** then wired **REQ-05** to the business-case join,
> moving `signal=SIGNAL_NONE` from 8 to 7 and `source_defect=` from 13 to 14 - verified by
> counting both predicates over `65470b9a^` and `HEAD` - and **no commit has touched that file
> since**, so the delta is attributable to exactly one change. `needs_live_signals` is still 4
> and `narrowed` still 1. The instruction at the end of the older note below was right and was
> not followed; it is repeated here because being right once is not a property that persists.

> **AND THE 2026-11-25 READING WAS ITSELF A CORRECTION OF A 2026-11-24 ONE - THREE OF ITS FIVE
> FIGURES REPLACED NUMBERS THAT HAD GONE STALE UNDER A DATED
> "derived by executing" LABEL, which is this file's own warning turned on itself.** That line read
> *"on 2026-11-24 … 6 wired and 25 reporting `unmeasurable:no-signal`, 12 … `source_defect`, 1
> narrowed, 2 behind `needs_live_signals`"*. Re-run against the same module on 2026-11-25, `wired`
> is **23** and `no-signal` is **8**; `needs_live_signals` is **4** and was already 4 at `HEAD`, so
> that one was stale independently of any wiring landing. Two spellings are also in play and the
> old line used the wrong one for this count: the `signal` field's sentinel is `SIGNAL_NONE ==
> "unmeasurable:no-ava-signal"`, while `"no-signal"` is the value of `UnmeasurableKind.NO_SIGNAL`,
> the *kind* a verdict carries. Count the sentinel on `signal`, not the kind. A date beside a
> figure records when somebody ran the command, not that the figure still holds - re-run it, do
> not quote it.

The wired/unmeasurable split moved **19 -> 23 on 2026-11-25** when REQ-10, REQ-11, REQ-12 and REQ-27
were wired to the governance artefact store (see that section below), and then **23 -> 24 in
`65470b9a`** when REQ-05 was wired to the business-case join - which is the same change that put a
use-case picker in `BusinessCaseDrawer.tsx`, so the gate and its UI writer landed together.
Nine governance stages, eight gates:
Revalidated has no row because it cycles rather than advancing, and that is published in
`STAGES_WITHOUT_A_GATE` with its reason rather than left as a dictionary miss.

| Gate | Approver | `auto_advance` | Reqs |
|---|---|---|---|
| Submitted -> Risk Assessed | *none required* | yes | 6 |
| Risk Assessed -> Threat Modeled | CRO | yes | 3 |
| Threat Modeled -> Evaluated | Security Team | no | 3 |
| Evaluated -> Reviewed | *none required* | yes | 4 |
| Reviewed -> Approved | MRM Committee | no | 3 |
| Approved -> Onboarding | AI Governance Committee | no | 3 |
| Onboarding -> Deployed | Platform Engineering | yes | 5 |
| Deployed -> Revalidated | MRM Committee | yes | 4 |

`auto_advance` is published as a **property of the gate, not as a promise**: nothing in AVA advances
a stage automatically. `POST /{id}/transition` is the only writer and it is OPERATOR-gated. A `null`
approver means none is required, which is why `auto_advance` is published beside it - it is not the
same claim as "unknown".

**The verdict is three-valued - `met` / `unmet` / `unmeasurable` - and `ready` requires that nothing
is unmeasurable.** That is the one behavioural difference from the platform this table was ported
from, and the reason the port is worth having. There, `passed` is a boolean and nine checks had no
code path that could return `False`. **The split is 4 + 4 + 1, counted from the nine
`source_defect` strings on the table on 2026-11-24** - not 4 + 5, which is how it is sometimes
restated:

- **Four unconditional** - `architecture` (REQ-11), `dependencies` (REQ-12), `iam_configured`
  (REQ-24), `cloudtrail_active` (REQ-26). Each is a bare `passed = True` with a comment beside it
  saying as much (`# Assumed if at this stage`, `# Assumed during onboarding`, `# Always on`).
- **Four circular** - `threat_model` (REQ-10, `STAGES.index(stage) >= 2`), `mrm_review` (REQ-17,
  `>= 4`), `service_approval` (REQ-22, `>= 5`), `guardrails_active` (REQ-23, `>= 6`). Each proves
  the requirement by assuming the stage whose gate it guards, so it can never be false at the point
  it is asked: a use case sitting at Onboarding satisfied "Bedrock guardrails configured" **because**
  it was at Onboarding.
- **One field misread** - `security_requirements` (REQ-09) is `bool(uc.get('risk'))` published under
  the name "Security requirements identified per risk tier". It is the only one of the nine that
  reads a real field; it just reports a different fact than the one it read, and the fact it reads is
  REQ-07's question asked one row earlier. That is what makes it the easiest of the nine to port by
  accident.

A boolean cannot express "nobody measured this", so the only value those nine could return was the
reassuring one. (The route docstring on `get_readiness` enumerates only eight of them - "four were
unconditional and four proved the requirement by assuming the stage" - while correctly saying nine;
the ninth is REQ-09.)

Of those nine, **seven are wired here and two report `unmeasurable` with a stated reason** - read
off each spec's own `signal` on **2026-11-25**. The previous version of this table said two and
seven, which had the ratio inverted:

| Source check | Here |
|---|---|
| `threat_model` (REQ-10) | **Wired** - `artefacts:ArtefactRecord.use_case_id -> ArtefactStore.get_artefacts(threat-model)`. Grades an **ATTESTATION**, not an inspection - see the store's stated limits below |
| `architecture` (REQ-11) | **Wired** - the same store, `get_artefacts(architecture)`. An attestation; nothing compares it against the fleet AVA can see by tag |
| `dependencies` (REQ-12) | **Wired** - the same store, `get_artefacts(dependency-map)`. Nothing reads or joins `/govern/model-dependencies`, which is still MODEL-scoped |
| `mrm_review` (REQ-17) | **Wired** - `approval-requests:scope_use_case_id -> GovernUseCaseApprovalService.get_approvals` |
| `guardrails_active` (REQ-23) | **Wired** - `fleet:GetAgent.guardrailConfiguration` per attributed agent, tri-state, behind `needs_live_signals` |
| `iam_configured` (REQ-24) | **Wired** - `fleet+iam+cloudwatch:per-use-case Build posture (agents via ava:use-case-id)`, behind `needs_live_signals`. Role **resolution** is what gets read; **least privilege** is not, and publishing the first as the second would be the same substitution with more steps |
| `cloudtrail_active` (REQ-26) | **Wired** - `cloudtrail:describe-trails` + `get-trail-status`, account/region scope, stated as such, behind `needs_live_signals` |
| `security_requirements` (REQ-09) | unmeasurable - AVA holds no per-tier security-requirement record |
| `service_approval` (REQ-22) | unmeasurable - `ServiceApprovalService` keys on a service slug, with no use-case field |

Three more rows carry a `source_defect` for the opposite shape - an **absence read as a pass**:
`fair_lending` (REQ-19) passes when **no** framework is mapped, `conditions_set` (REQ-21) passes for
any Low or Medium use case with no conditions documented, and `conditions_verified` (REQ-29) passes
for a use case with no recorded conditions (`all([])` is `True`). **Two of the three are wired now**
- REQ-21 and REQ-29 both read `govern-operations:USECASE_CONDITION` rows through
`GovernUseCaseConditionsService.get_conditions` - and REQ-19 alone still reports `unmeasurable`,
because both of its halves are unreadable: applicability needs REQ-08's framework mapping and the
test needs a bias measurement AVA does not produce. This paragraph read "All three report
`unmeasurable` here" until 2026-11-25 and had been wrong about two of them since the conditions
store landed.

A **thirteenth** row carries a `source_defect` as of 2026-11-25: `drift_baseline` (REQ-27) was
`bool(uc.get('deployed'))` - a deployment DATE read as a baseline having been captured. The two are
unrelated, so the source reported every deployed use case's drift baseline as set and could never
report an undeployed one's. REQ-27 is wired here, to the artefact store.

**`UnmeasurableKind` has ~~six~~ ~~NINE~~ ELEVEN members as of 2026-12-02, because they need eleven
different fixes**: `no-signal` (a product change), `not-requested` (a query parameter), `read-failed`
(a retry or an IAM grant), `unscored-defaults` (somebody has to score the use case),
`partial-coverage` (the part of the population that could not be read), `no-population` (the subject
of the question has to exist at all), `not-applicable` (**nothing** - the obligation does not attach,
added with REQ-19's wiring), `not-tiered` (somebody has to score the ten risk factors),
`tier-unsigned` (the approver named in the tier ladder has to sign a complete proposal),
`not-declared` (somebody has to answer the question - see below) and `not-durable` (a real store has
to be configured - see below). `not-tiered` and `tier-unsigned` arrived with REQ-07's rewiring off
`SIGNAL_PLAN_SCORES`, and they are two members rather than one because scoring and signing are
different asks of different people. `no-population` is the vacuous-truth arm: a use case with **no
attributed agent** has not satisfied "guardrails configured", it has nothing to configure one on.

**`not-declared` AND `not-durable` ARRIVED 2026-12-02, and each one exists because `read-failed` was
standing in for it.** Both are the same error shape the kind vocabulary exists to prevent: a label
that names the wrong remedy sends the wrong person to the wrong surface.

| kind | the read | the subject | who fixes it |
|---|---|---|---|
| `not-declared` | **succeeded** | an input was never declared | whoever owns the use-case record, by declaring it |
| `not-durable` | **succeeded** | every control IS satisfied, but the evidence sits in a process-memory fallback that dies on restart | whoever configures the store |
| `read-failed` | **failed** | unknown - the store could not answer | an engineer, with a retry or an IAM grant |

- **`not-declared` is an OMISSION and `no-population` is an ASSESSED "none apply". They must never
  collapse into one another, and this is the single most load-bearing distinction on this surface.**
  An assessed `['none-apply']` is a *completed* governance step - somebody looked and decided the
  obligation does not attach. Nobody answering is a *gap*. Letting an unanswered question render as a
  finished assessment is exactly the source platform's defect that `govern_use_case_gates` records as
  "the absence of the mapping is read as the absence of the obligation", and
  `test_nothing_declared_is_unmeasurable_and_blames_the_DECLARATION_not_the_store` refused that
  collapse when it was attempted on REQ-18. The attempt was made in good faith - REQ-19 measures the
  same field and reports `no-population` - which is why the test matters more than the reasoning did.
- **`not-declared` is also distinct from `read-failed`, and that is what the new kind actually buys.**
  REQ-18 used to grade an undeclared `regulatory_frameworks` as `read-failed`, whose rendered prose
  read "were not available to this read" - a claim about the READ that the evaluator had already ruled
  out one branch earlier. `read-failed` is the kind an engineer triages first *because* it says a
  store is broken, so the label sent somebody to investigate the compliance-evidence store when the
  action was to declare the frameworks. It also polluted the one signal that would surface a real
  integration defect: a census of `read-failed` across the estate returned exactly this row and
  concluded the opposite of the truth.
- **`not-durable` is NEVER `met`, which is the tempting answer since every control is satisfied.** A
  completeness verdict a reviewer cannot go back and check is not evidence of completeness. It is
  distinct from `read-failed` because the read worked perfectly; what failed is DURABILITY, so the
  remedy is to configure a real store rather than to retry.
- Both are dispositioned `ALLOW` in `DEFAULT_DISPOSITIONS`, like every other unmeasurable class - an
  unknown does not block a promotion, it refuses to be counted as a pass. The disposition table went
  **red naming both** the moment the enum grew, because `verdict_classes()` is derived from the enum
  rather than hand-listed. That red is the mechanism working.

**DO NOT QUOTE THE COUNT - derive it.** It has been 5, 6, 7, 9 and now 11 in this file's lifetime,
and the enum's docstring deliberately states no number at all, precisely because "a hardcoded count
in prose has no alarm on it". `len(list(UnmeasurableKind))` is the predicate; the eleven above was
derived with it on 2026-12-02 by importing the enum, not copied from a prior note - the figure in
this very paragraph went stale inside 24 hours the last time it moved. The stale "Five kinds"
this note used to report on `RequirementResult.unmeasurable_kind` is **fixed**: that field's
description now states no count either and records the rot as its reason
(`govern_use_case_gates.py:1133-1139`).

`readiness_pct` is `met / (met + unmet)` - **the measured subset only** - and is **null, never 0**,
when that subset is empty: a 0% over an empty denominator reads as total failure when it means total
ignorance. `readiness_denominator` and `readiness_basis` state the denominator on the wire so it
cannot be re-divided against the wrong total. Two accounting identities are asserted in the service:
`met + unmet + unmeasurable == total_requirements` per use case, and
`ready + blocked + not_applicable + ungoverned == total_use_cases` across the portfolio.
`not_applicable` and `ungoverned` are **separate from `blocked`** on purpose - a use case parked in
Ideation and a use case with no lifecycle record at all are different facts, and the source
platform's two-bucket summary would have called both of them blocked.

**Unmeasurable is rendered differently from unmet, and that is not cosmetic.** On the Approvals tab
an unmet requirement is a rose `x-circle` and an unmeasurable one is a slate `minus-circle`, never
red, because unmet names work somebody can do and unmeasurable names evidence the platform cannot
produce - the two go to different people. Drawing an unknown as a failure would send an operator
hunting for work that does not exist. Each row carries `observed` (what was actually read, so the
verdict is auditable rather than asserted) and, where it applies, the `unmeasurable_kind` and the
reason; `narrowed_from` is surfaced as a `(narrowed)` marker so a `met` verdict on a narrowed
requirement is not read as satisfying the wider claim. REQ-01 is the one narrowed row: the source
asks for "name and description", `DeclaredGovernance` carries `name` and not `description`, and the
claim is cut down to what is read rather than reported met on half the evidence.

#### What this surface refuses to render, and why

- **No risk score where nothing was scored.** Measured 2026-11-24 by a paginated `Scan` of
  `fsi-control-plane-prioritization` in **us-east-2**, filtered `pk begins_with USECASE#`, projecting
  `use_case_id` and `data`, and walking every numeric leaf of the `scores` subtree exactly as
  `_score_leaves` does: **10 use cases, 26 numeric leaves each, 10 of 10 still entirely at the model
  default of 3, `risk_score` 9 and `go_no_go` `CONDITIONAL GO` on all ten.** The scoring model
  computes `(6 - min(risk_governance)) * (6 - min(autonomous_decision_risk, model_reliability))`, so
  an entirely untouched form computes `3 x 3 = 9` and lands mid-scale. A portfolio showing "risk 9"
  for all ten would look like a risk-assessed portfolio. The board row and the Pipeline card both
  branch on `scoring_is_default` and render **"not assessed"**; `null` (scores unreadable) is a third
  state and renders as an em dash. The check is **exact**, not a heuristic on the computed value -
  inferring it from `risk_score == 9` would mislabel a genuinely scored use case as unassessed, which
  is the same error in the other direction.
- **The sub-criterion count: FIXED 2026-11-30, and this entry is why it was found.** The bullet
  above used to end with a parenthesis: *"(`Scores`'s own docstring in
  `backend/src/models/prioritization.py` says "all 25 sub-criterion scores"; the six dimension
  models declare 5+5+5+5+3+3 fields, and 26 is the measured leaf count.)"* The arithmetic was
  right and it was parked in the wrong place. A README parenthesis does not fix a docstring, and
  while it sat here the wrong count had also reached **the screen**:
  `components/prioritization/UseCaseDrawer.tsx` labelled its own scoring step **"Score 25
  sub-criteria"** over a form with 26 inputs. Four artefacts said 25 against nineteen saying 26,
  among them the gate requirement that acted on it (`_eval_risk_tier`, REQ-07). **Past tense as
  of 2026-12-01**: `_eval_risk_tier` no longer reads the prioritisation scores at all - REQ-07
  was rewired onto the tier store - so the sub-criterion count is no longer a gate input. The
  count still matters to Plan, and the derived-label fix below is what keeps it honest.
  - The source docstring is corrected, both restating comments are corrected, and the rendered
    label is now **derived** rather than typed: `SUB_CRITERION_COUNT` in
    `components/prioritization/types.ts` counts the leaves of `DEFAULT_SCORES`, so adding a
    sub-criterion moves the label with it. A hand-typed `26` would have been the same defect
    carrying a better value.
  - The two populations are independent and were cross-checked rather than assumed equal:
    `SUB_CRITERIA` (what the form iterates to render inputs) and `DEFAULT_SCORES` (what seeds
    drawer state and gets POSTed) both count **26**. A disagreement there would mean the form
    renders a criterion with no score behind it, or holds a score no input can reach.
- **No funnel drop-off.** `UseCaseStageBucket` deliberately has **no** `drop_from_previous` field.
  Its removal is recorded in the model's own comment: the field existed, was driven, and produced
  **`drop = -1` on two stages**, because `count[previous] - count[this]` over a position snapshot has
  no subtraction relationship - a stage count says where use cases are *now*, not how a cohort
  flowed, and it goes negative as soon as anything enters the lifecycle late, which is a supported
  operation here. Recomputing it from `ever_reached` does not fix it either, because direct entry
  breaks monotonicity there too, by design. Three numbers are published instead - **`count`** (where
  they are now), **`ever_reached`** (read out of `StageHistoryEntry`, the only honest funnel basis)
  and **`entered_directly`** (first history entry at this stage) - and the board renders all three
  per stage with the non-monotonicity explained in the `direct` tooltip.
- **No cycle time until the store has history.** `days_in_stage` is computed only from
  `StageHistoryEntry` and is `null` when no entry records the current stage - including for any
  record seeded or migrated without history, where substituting `created_at` would publish a
  time-in-stage that was never observed. Nullable all the way up, rendered as an em dash. The
  predecessor this replaces is still in the tree: `useGovernanceAggregator.ts:1533` returns
  `avgTimeToProduction: 18`, a literal, and the hook's own header declares it as one at `:93`.
  Grepped 2026-11-24 across `src/**/*.ts(x)`: **no file outside that hook consumes `pipeline` from
  it**, so the 18 renders nowhere. A real `null` is the honest predecessor to a real number; a
  plausible 18 is not. `test_use_case_portfolio_honesty.test.ts` asserts no portfolio component
  carries either `avgTimeToProduction` or a `days_in_stage ?? <number>` fallback.
- **No zero where the question was not asked.** The fleet join is behind `include_build` because the
  fleet read is ~66s cold (the figure the portfolio service's own docstring records, not re-measured
  here). When it is off every row reports `agent_count: 0`, the response note
  says that zero is a **NOT-ASKED**, the Agents column renders an em dash rather than `0`, and the
  "Agents Attributed" tile reads `Not Measured`. An unreadable tag is likewise never counted as an
  absent one: `scope_live` is tested **before** `scope_use_case_id`, because an agent whose tag read
  was denied also has a null id, and testing the id first files "we could not look" under "carries no
  tag". Any unreadable tag makes every count a **floor**, and the row marks it with a `+`.

#### The joins, and the state each one is in

| Join | Field | State - **each row carries its own date, because three of them moved after 2026-11-24** |
|---|---|---|
| **Build - agents** | `ava:use-case-id` resource tag | ~~The only join carrying real data. **30 of 38 agents in the governed region are tagged**~~ **BOTH HALVES ARE NOW FALSE.** Re-measured live in us-east-1 on **2026-11-29** by paginating `bedrock-agentcore-control:ListAgentRuntimes` and calling `ListTagsForResource` on every runtime: **55 runtimes, 0 carrying the tag, and 0 tag reads denied or errored.** The zero-error figure is what makes this a MEASURED ZERO rather than a gap in the read, so **these counts are NOT a floor** - every agent in the estate is honestly unattributed, which is a **shadow-AI finding rather than a gap in the join**. Corroborated independently by `backend/src/services/use_case_agent_join.py:225-243` at `HEAD`, which records the same answer on 2026-11-25 (55 agents, `scope_live` True on all 55, `scope_source` `tags-absent` on all 55) and whose comment explicitly instructs readers NOT to restate the old figure. The "only join carrying real data" half is now **doubly** wrong: this join holds none, and `BusinessCase.scope_use_case_id` holds some |
| **Plan - the use case itself** | the registry record | Live: name, declared status, owners, `risk_score`, `go_no_go` |
| **Build - deployments** | `Deployment.scope_use_case_id` | ~~Declared and validated; **no UI path can set it**~~ **THE UI HALF IS FALSE AND THE ROW-COUNT HALF SURVIVES WITH A DATE.** At `HEAD`, `frontend/src/components/DeploymentCreate.tsx` holds a use-case picker and `deploymentCreatePayload` adds `scope_use_case_id` to the POST body when one is chosen - pinned BY VALUE in `frontend/src/tests/test_deployment_use_case_attribution.test.ts`, which also asserts the key is omitted entirely when nothing was chosen. Landed in `b47695a6`. The table held **0 rows when last measured 2026-11-24** and was **NOT re-measured on 2026-11-29** (that correction was source work; no AWS call was made), so cite the row count with that date or re-read it. `StructurallyAbsent` was the right report for an unwritable field and is the wrong one now that a screen writes it |
| **Plan - business cases** | `BusinessCase.scope_use_case_id` | ~~**8 rows exist and 0 carry the field.** Backend-only writer; **no frontend writer exists**, so the product never populates it~~ **EVERY CLAUSE OF THAT IS NOW FALSE.** At `HEAD`, `frontend/src/components/business_cases/BusinessCaseDrawer.tsx` has a use-case picker that sends the anchor on **create AND update**, omitting the key entirely when nothing was chosen. Landed in `65470b9a`. Measured live after it landed: **7 business cases, exactly 1 attributed**, with the anchor **verified by re-reading it** rather than inferred from the create response. The response note's reason must no longer say the product cannot populate this field - it can, and once has |
| Maturity, Operating Model, Org Design | *none exists* | **Structurally absent**: no use-case field and no naming convention. These describe an organisation, not a use case |
| Per-use-case spend | - | Deliberately **not re-joined here**. `GET /govern/cost/by-use-case` already partitions attributed / unattributed / unknown; a second implementation would drift from the one FinOps renders |

**Method for the tag figure, because a count without its predicate is how a number acquires
authority it has not earned.** The CURRENT figure, measured live in us-east-1 on **2026-11-29**:
`bedrock-agentcore-control:ListAgentRuntimes` paginated in full, then `ListTagsForResource` on
**every** runtime - **55 runtimes, 0 carrying `ava:use-case-id`, 0 reads denied or errored.**
The error count is half the finding: with nothing unreadable, the zero is a measured property of
the estate and not the floor an incomplete read would force. So the honest statement is "0 of 55
agents are attributed", and the follow-on action is to tag them, not to widen the read.

> **THE PREVIOUS READING WAS REAL, IS NOT REPRODUCIBLE, AND ITS METHOD IS KEPT BELOW ON PURPOSE.**
> ~~**30 of 38 agents in the governed region are tagged**~~ was measured on **2026-11-24** two
> independent ways that agreed (below), and is simply **not reproducible in us-east-1 today**:
> the runtimes were recreated between the two reads. `backend/src/models/govern_use_case_portfolio.py:281-283`
> at `HEAD` records that drift verbatim, in the `UseCaseTagJoin` docstring - "when this module was
> specified the estate had 30 of 38 agents tagged; measured again days later it was 0 of 55". Two
> agreeing methods establish that a number was *read correctly*; they establish nothing about
> whether it still holds. **Do not restate `30 of 38` as current state anywhere** - that is the
> instruction `services/use_case_agent_join.py:225-243` gives in code, and
> `backend/tests/test_govern_use_case_build_posture.py:550` enforces it on the response note
> (`assert "30 of 38" not in note`).

The superseded 2026-11-24 method, retained because the *shape* of it is still the right way to
count this and the pagination trap it names is still live:

1. `bedrock-agentcore-control:ListAgentRuntimes` walked with a manual `nextToken` loop (never
   `--query`, which short-circuits the CLI's auto-pagination and reports the first page as the
   estate), then `ListTagsForResource` on each runtime ARN; plus `bedrock-agent:ListAgents` ->
   `GetAgent` -> `ListTagsForResource` for the classic agents. **us-east-1: 31 AgentCore runtimes,
   23 tagged, 8 untagged, 0 unreadable; 7 classic Bedrock agents, 7 of 7 tagged.** us-west-2: 0 of
   each. us-east-2: 0 runtimes and 1 classic agent, untagged.
2. `resourcegroupstaggingapi:GetResources --tag-filters Key=ava:use-case-id` in us-east-1:
   **30 resources - 23 `bedrock-agentcore:runtime` and 7 `bedrock:agent`.**

Both of those methods agreed with each other and with the figure
`backend/scripts/backfill_use_case_tags.py` recorded on 2026-10-26 (23 of 31 runtimes, 7 of 7 classic
agents) - **all three are readings of an estate that no longer exists.** A tag read that **raises**
is counted unreadable, never untagged, and that rule is what lets the 2026-11-29 zero be stated as a
fact rather than a floor. The eight untagged runtimes named in that script were
**unattributable, not pending** - four test/eval harnesses and probes, four with no corresponding
registered use case - and the standing instruction they earned outlives the count: do not "finish"
the backfill by assigning agents to the nearest-sounding use case. An untagged agent is a true
finding, a wrongly-tagged one is a false clean bill. At 0 of 55 that instruction binds on the whole
estate rather than on eight rows.

#### Live Data

- `useCasePortfolioApi.portfolio(includeBuild)` -> `GET /govern/use-case-portfolio` - the board and
  the funnel. Joins `UseCaseScopeResolver.governance_map()` (the Plan registry, **reused** rather
  than re-scanned - a second parser of one table is how two surfaces start disagreeing about how many
  use cases exist), `GovernUseCaseLifecycleService.all_lifecycles()`, and optionally the fleet's
  per-agent tag reading.
- `useCasePortfolioApi.stages()` -> `GET /govern/use-case-portfolio/stages` - the axis, bands,
  `legal_next_stages` and `requires_reason`. `source: static`, `live: true` always: the axis is code,
  not data. **Each stage also carries an `enforcement` block, added 2026-12-02**: `mode`,
  `has_stage_override`, `dispositions`, and the override's `authored_by` / `reason` /
  `authored_at`. `mode` is **derived** from `enforcement_mode_for`, never restated by the route -
  the first design hardcoded `ADVISORY` at the call site, so setting a DENY rendered "would
  block" and refused nothing, and restating the mode here would rebuild that split one layer
  out. A stage with no override publishes **nulls**, which is a measured absence: it inherits
  `DEFAULT_DISPOSITIONS`, so there is no stage-specific decision to attribute, and inventing an
  author there would be the fabrication defect this module's siblings were fixed for.
  - `STAGE_OVERRIDES` is a frozen `StageOverride` carrying **mandatory, non-blank**
    `authored_by` / `reason` / `authored_at`. **There are no defaults, and that is the
    mechanism**: a new override cannot be *constructed* without an author and a reason, so the
    next person to turn a gate on must say who they are and why for the module to import. A
    default of `"unknown"` would have made the field decorative - present, rendered everywhere,
    naming nobody. Blank is refused as well as absent, because `min_length=1` accepts `"  "`.
    `reason` has a 12-word floor: the complaint was that the *reasoning* was not a field, and
    `"deny unmet"` would satisfy a non-blank check while telling a reviewer exactly what they
    could already read off the table.
  - **A candidate policy passed to `replay_decisions` stays a bare mapping.** Nobody authored a
    hypothesis; demanding an author for a policy the operator is only *asking* about would
    attach a real name to something never adopted. Both shapes resolve through the same
    `disposition_for` lookup, which is what stops the counterfactual drifting from the live path.
  - **Runtime persistence is deliberately absent.** A runtime-editable policy *without*
    `status` / `version` / `supersedes` would be **less** accountable, not more - anyone holding
    the credential could flip a gate with no draft state, no approval path and no way to ask
    what the policy was when a past decision was recorded. Persistence belongs with that
    lifecycle, after it; until then the commit review is the approval path and `authored_at`
    records when it happened.
- `useCasePortfolioApi.detail(id)` -> `GET /govern/use-case-portfolio/{id}` - every join, each with
  its `JoinCoverage` (`source` / `complete` / `measured` / `unmeasured` / `note`, the note mandatory
  whenever `complete` is false).
- `useCasePortfolioApi.lifecycle(id)` -> `GET /govern/use-case-portfolio/{id}/lifecycle` - the full
  stage history. Deliberately a **200 with `governed: false`**, never a 404: "this use case has never
  been governed" is an answer, and the most important one on this surface.
- `useCasePortfolioApi.transition(id, body)` -> `POST /govern/use-case-portfolio/{id}/transition` -
  the only write. **OPERATOR**, where every read is VIEWER. The actor is taken from the authenticated
  request and overrides the body, because a client-supplied actor on an audited transition is a
  client-supplied audit trail - but only when it is a **real** identity: `audit_actor` falls back to
  the literal `"unknown"`, which is truthy, and `if actor` once overwrote a caller-supplied actor with
  it, producing a history entry reading "by unknown" on the first transition ever recorded.
- `useCasePortfolioApi.portfolioReadiness()` -> `GET /govern/use-case-portfolio/readiness` - the
  Approvals strip: `ready_count` / `blocked_count` / `not_applicable_count` / `ungoverned_count`,
  plus `top_blockers` as **data rather than a formatted string** with each chip's verdict beside it.
  The tab renders the four-bucket identity arithmetic on screen and says in red when it does not
  reconcile, because that is how a blocker disappears from a dashboard while every test stays green.
- `useCasePortfolioApi.readiness(id)` -> `GET /govern/use-case-portfolio/{id}/readiness` - one use
  case's 31 verdicts, each with the signal that answered it or the reason none can. Fetched **on
  expand, not up front**: each report evaluates real signals, so rendering a collapsed list of ten
  would pay for reads nobody asked to see. A report that fails to load is left absent rather than
  cached as an empty one, because an empty requirement list reads as nothing standing in the way.
  Both expensive signals (the fleet fan-out behind REQ-23, the posture read behind REQ-26) are behind
  `include_live_signals`, **off by default**, and report `unmeasurable: not-requested` until asked
  for - an UNKNOWN, not a measured absence. They still block `ready`, so a strip read without the
  flag **undercounts** what can advance rather than overcounting it.
- `useCasePortfolioApi.artefactKinds()` -> `GET /govern/use-case-portfolio/artefacts/kinds` - the
  four governance artefact kinds, each naming the approval-gate requirement it **answers**
  (REQ-10, REQ-11, REQ-12, REQ-27 - all four wired to this store since 2026-11-25) and quoting
  that requirement's `source_defect`, i.e. what the ported platform did instead. It used to quote
  the requirement's `unmeasurable_reason`; now that all four are wired the gate table records no
  blocker for any of them, so there was nothing left to quote and `source_defect` is the durable
  target. Also carries the three-rung evidence ladder, the content-digest claim, the supersession
  rule, and each kind's `what_a_record_does_not_prove`. Static, so always `live`; that says the
  READ happened and is **not** a claim that any artefact exists.
- `useCasePortfolioApi.artefacts(id)` -> `GET /govern/use-case-portfolio/{id}/artefacts` - always
  four signals whatever the verdicts, each three-valued (`recorded` / `absent` / `unknown`) and
  each carrying `claim` and `does_not_claim` from the server. One Query on one partition, cached
  30s; there is no `include_live_signals` flag because nothing behind it is slow.
- `useCasePortfolioApi.recordArtefact(id, body)` ->
  `POST /govern/use-case-portfolio/{id}/artefacts` [OPERATOR] - append-only. The id, the date,
  the evidence strength, the digest, `recorded_by` and `supersedes` are derived by the server and
  refused by name if a body carries them.
- `useCasePortfolioApi.conditions(id)` -> `GET /govern/use-case-portfolio/{id}/conditions` - the
  approval conditions, newest first, and **two separate verdicts**: `documented` (REQ-21) and
  `all_verified` (REQ-29), both `boolean | null`. They diverge in the case that matters:
  `live && total === 0` is `documented: false` **and** `all_verified: null`, because a use case with
  no conditions has not satisfied "all conditions verified" - there is nothing for the claim to
  range over. The backend model refuses to be constructed with `all_verified: true` and `total: 0`
  at all, which is the source platform's `all([]) is True` defect made unrepresentable. `live` is
  about the READ: `live: true, total: 0` is a measured absence, `live: false, total: 0` is
  ignorance, and the empty list cannot tell them apart.
- `useCasePortfolioApi.addCondition(id, body)` ->
  `POST /govern/use-case-portfolio/{id}/conditions` [OPERATOR, 201] - `text` only (plus an optional
  `source_approval_request_id`). There is **no `set_by` and no `state`**: the server stamps the
  actor and the instant, and a new condition is always `unverified`, because a condition that could
  be born verified would let one call both impose an obligation and discharge it. 422 under the
  12-character substance floor.
- `useCasePortfolioApi.verifyCondition(id, conditionId, body)` ->
  `POST /govern/use-case-portfolio/{id}/conditions/{condition_id}/verify` [OPERATOR] - optional
  `note`; the server stamps `verified_by`. **Four refusals, four codes, and a caller must not
  collapse them**: 400 malformed anchor, 404 no such condition, **409 already verified** (the first
  verifier and instant are kept - a second verification would overwrite the only evidence that
  anybody independent checked the obligation), **503 the store could not be read**, so the write was
  refused and nothing about the request is wrong. `conditionWriteRefusal` in
  `portfolio/UseCaseConditionsPanel.tsx` is the one place that maps them, and the 409/503 split is
  mutation-gated.
- `useCasePortfolioApi.approvals(id)` -> `GET /govern/use-case-portfolio/{id}/approvals` - the
  approval-queue rows attributed to this use case, `decision_recorded` (REQ-20), and
  **three figures that make a bare count wrong**: `decided_auto` (audit-only AUTO-approvals written
  at creation by the registry and deploy paths - real rows, and decisions nobody took),
  `unattributed_decided` (**STORE-WIDE** recorded decisions carrying no attribution, so any zero
  above is a FLOOR rather than a measurement) and `truncated` (which forces `decision_recorded` to
  null). `decided_review_bodies` is what keeps REQ-17 and REQ-20 from being the same question.
- **The attribution WRITE is on the other client.** `POST /api/v1/approval-requests/{id}/attribute`
  [OPERATOR] lives in `components/approvals/api.ts` as `approvalRequestsApi.attribute`, because that
  is the module that owns the queue. It is the load-bearing writer rather than the create field:
  `enqueue_approval` writes the row for seven registration routes plus the deploy path and none of
  those callers has a use case in hand, so an approval nobody can attribute after the fact is a gate
  signal that only ever covers rows somebody remembered to attribute at creation. It can SET or
  CORRECT and never CLEAR, appends to `attribute_history`, and reports
  `attribute_history_truncated` / `attribute_history_note` rather than applying the bound silently.
- **The anchor has ONE spelling on this side of the wire**: `UC_ANCHOR_RE` /
  `normalizeUcAnchor` in `components/approvals/api.ts`, `uc-` + 10 lowercase hex, trimmed and
  lowercased before the test. A census in
  `src/tests/test_use_case_conditions_honesty.test.ts` asserts it is the only definition under
  `src/`, because a duplicated predicate is a cost this repo has paid repeatedly.
- **WHAT THIS DOES NOT DO: the gate table is unchanged.** REQ-17, REQ-20, REQ-21 and REQ-29 still
  report `unmeasurable` in the readiness report, exactly as the table above says. These routes make
  the SIGNALS readable and writable; wiring `_EVALUATORS` is a separate change, which is why every
  response here carries its own `live` / `source` / `note` instead of a verdict. Reading "the store
  exists" as "the requirement is now measured" is the same substitution this module's IAM row warns
  about one table up.
- **Store regions.** All three stores this module reads are control-plane tables and resolve
  through `table_region(...)`, never the governed-region set: `PRIORITIZATION` and
  `GOVERN_OPERATIONS` (the lifecycle rows live under `pk = USECASE_LIFECYCLE` in the existing
  operations table, which already keys `pk` by entity type, with the tier rows under
  `USECASE_TIER` and the artefact rows under `USECASE_ARTEFACT` beside them). The fleet join is merged across governed regions by the fleet service
  **before** it reaches here, which is why the route declares `region_scope.ACCOUNT_PINNED` rather
  than `MULTI_REGION`. Measured 2026-11-24: `dynamodb:ListTables` in us-east-1 returns exactly one
  `fsi-control-plane-*` table (`fsi-control-plane-guardrails`), so both of this module's stores answer
  only in the control-plane region while the agents they join to live in us-east-1.

#### Current measured state of the lifecycle store

`dynamodb:Query` with `pk = USECASE_LIFECYCLE` on `fsi-control-plane-govern-operations` in us-east-2,
**2026-11-24: `Count` 0.** So **0 of the 10 registered use cases are governed**, every funnel bar is
empty, `ever_reached` and `entered_directly` are 0 for every stage, and `days_in_stage` is `null` on
every row. **That zero is a measurement, not a failed read** - the store answered and holds nothing -
which is why the board renders it as an explicit amber caption ("No use case has entered the governed
lifecycle yet, so every bar is empty... Open a use case below and record its stage to start the
history that time-in-stage is computed from") rather than as an em dash. A lifecycle row is created
**lazily, on the first transition**, so the absence of a record means "never governed", not "stage
Ideation", and `stage` is deliberately **not** defaulted to the axis head: entering the lifecycle is a
decision somebody records, and defaulting it would claim a decision nobody made.

#### Four refusals, four status codes

A transition can fail four ways and each gets its own code, because collapsing them sends the
operator to the wrong fix: **422** at the model boundary (malformed payload), **400** for an illegal
transition or a missing required reason, **409** when `expected_current_stage` does not match the
stored stage (somebody else moved the card - the move may be perfectly legal from where it actually
is), **503** when the store could not be read (nothing about the request is wrong; the same payload
would have been accepted a second earlier). The Pipeline applies a move optimistically, **springs the
card back** on failure, and surfaces the server's own message verbatim for exactly this reason.

#### Defect history

Every entry below except the last is read out of the fix's own comment in the source named with it -
these are this module's recorded history, not a re-audit. The **OPEN** entry is the exception: it was
found by reading `UseCasePortfolioDetail` against `UseCaseDetail.tsx` on 2026-11-24 and is still
present.

- **Orphan lifecycle rows are counted, never filtered.** A lifecycle record naming a use case the
  Plan registry does not list means a use case was deleted from Plan while its governance history
  remained. It is excluded from the rows and the funnel (a board row needs a use case to describe)
  and its count is published in the note, because that is the kind of finding a `.filter()` hides.
  `unparseable_lifecycle_rows` is published for the same reason: a corrupt row is a visible gap, not
  an outage, and a silent skip would make `governed_count` understate with no signal.
- **The unscored denominator was the whole board, and should have been the measured subset.** A row
  whose raw scores could not be read has `scoring_is_default is None`; counting it in the denominator
  reported "1 of 2 use cases have never been scored" when only one had actually been read. The
  denominator is now the measured subset and the excluded count is stated in the note - the same
  error as counting an ungraded SLA as a missed one.
- **A record with no `scores` subtree was published as an assessed one.** The unscored check was
  `out[uc_id] = bool(values) and set(values) == {default}`, which evaluates to `False` on an empty
  subtree - and `False` here means "has been scored" - directly under a comment saying such a record
  "stays unknown". The id is now omitted from the map, and a missing id reads as `None`. Caught by
  the test suite, not by inspection.
- **The build join read the wrong accessor and degraded honestly for it.** `get_inventory()` returns
  `by_model: List[InventoryRow]` - model breakdowns, not agents - so it carried no `scope_live` or
  `scope_use_case_id` and the join read `unparsed` for every use case. Caught by driving the detail
  page, which rendered "the fleet answered but in a shape this build does not recognise": the honest
  degrade worked, and it was degrading because the wrong method was called. `_fetch_all_agents()` is
  the only accessor that returns the per-agent dicts after the use-case tag has been resolved onto
  them.
- **`_agent_rows` returned `[]` for an unrecognised fleet shape, and the caller published that as
  complete coverage** (`measured=0, unmeasured=0, complete=True, note=None`) - a not-measured zero
  under full coverage, the exact defect class this module is organised against. It returns `None` now,
  which the caller can report as unknown. One shape-sniffer is shared with the gate service rather
  than copied, so the board and the readiness strip cannot come to disagree about how many agents
  exist.
- **The board fitted nothing on screen.** Twelve fixed 240px columns is ~2900px, so the Pipeline
  always overflowed and most of it was off-screen - and on this data eight of the twelve are empty,
  so the horizontal scroll was mostly spent on blank columns. Columns now share the width and an
  empty stage collapses to a 68px rail that **keeps its name and its zero**: "nothing has reached
  Evaluated yet" is a finding, so a collapsed column must not vanish.
- **OPEN as of 2026-11-24 - the detail page's Risk card has no unscored guard.**
  `UseCasePortfolioDetail.plan` carries `risk_score` and `go_no_go` but **no `scoring_is_default`**,
  and `UseCaseDetail.tsx` renders `detail.plan.risk_score` gated only on `detail.live`. So on the
  current estate the board row and the Pipeline card both read "not assessed" for all ten use cases
  while the detail page shows **9** for each of them - the same mid-scale number from an untouched
  form that the other two surfaces exist to suppress. `test_use_case_portfolio_honesty.test.ts`
  asserts the `scoring_is_default` branch over the board and the pipeline only; the detail file is
  not in that loop, which is why the gap is green. The fix is to carry `scoring_is_default` on the
  detail payload and branch on it exactly as the row does.

#### Approval conditions and attribution - which screen renders what

- `portfolio/UseCaseConditionsPanel.tsx` is mounted from `portfolio/UseCaseDetail.tsx`, between the
  artefact panel and the evidence package: the artefacts are what existed at design time, this is
  what an approval IMPOSED and whether anybody discharged it, and the package stays last because it
  is the auditor's rollup. Its two writes are role-gated inside the panel, independently of the
  transition control above it, and `gate` travels to the forms as a whole `RoleGate` so the blocker
  SENTENCE reaches the component that renders the dead button.
- **Four states, and no pair of them may collapse.** `ConditionsVerdictBlock` and
  `AttributedApprovalsBlock` are exported and PURE for exactly this reason: an SSR render never runs
  `useEffect`, so a gate reached only through the panel's own fetch would grade the loading line.
  `src/tests/test_use_case_conditions_honesty.test.ts` renders both at every state and asserts a
  4x4 identity - each state's marker appears in exactly one state's markup and in none of the other
  three - rather than four `toContain`s, which a component rendering one paragraph per state would
  satisfy.
- **Where the attribution is written from.** `approvals/ApprovalQueueLanding.tsx` (Operate ->
  Approval Queue) renders the anchor on every row UNCONDITIONALLY, as either the `uc-` chip or
  "Unattributed - not joined to a use case" with the reason, because the attribute is stored
  sparsely and a conditional render makes an unattributed row indistinguishable from one awaiting a
  lookup - the same defect `rowProvenance` exists to remove, one field over. `RequestAttribution`
  and `AttributionForm` are exported from that file so both halves can be graded by a render.
  Only the new attribution control is role-gated there; the pre-existing approve/deny buttons are
  deliberately untouched.

#### Route and pillar

- **Route**: `/govern/use-case-portfolio`, with the per-use-case detail at
  `/govern/use-case-portfolio/:useCaseId`. Both are declared in `App.tsx` with the static path
  **first**, so a bare `/govern/use-case-portfolio` is not swallowed by the `:useCaseId` param - the
  same declaration-order constraint `/stages` and `/readiness` have on the API side, where a static
  segment after a path parameter at the same depth is unreachable.
- **Core Pillar**: **Govern It (Core)**. Read out of `CoreBadge.CORE_MODULES` on 2026-11-24, which is
  the single source - `GovernLanding.GOV_ITEMS` derives `isCore` and `pillar` from it rather than
  restating them, and `CoreBadge` takes a `CoreModuleId`, so a non-core id does not compile. The
  entry's own comment states why the pillar is Govern It rather than See It: a See It surface reports
  what the estate **is**, while this one decides what may **advance** and withholds the advance until
  a gate passes. Do not restate the pillar from this line - re-read the registry, because a
  duplicated registry with no gate holding the two in agreement is the shape that produced the
  module's earlier false "Core" badges on three non-core routes.

#### The risk tier: a max, a qualifying predicate, and a record that IS the evidence

Landed 2026-11-24 (`3c0ca5d9`). Everything below was read out of
`backend/src/models/govern_use_case_tiering.py`, its service and its test file on
**2026-11-25** rather than off a summary. **Read "What is not wired yet" at the end of this
section first**: no tab renders this and `api/client.ts` has no method for it, so it is
backend capability and not a surface.

The operator's own four-tier methodology - **Tier 1 Low · Tier 2 Moderate · Tier 3 High ·
Tier 4 Critical** (`RiskTier`, an `IntEnum` so "higher tier" is an ordering rather than a
string compare). Ten factors set the tier; the tier sets five control dimensions - approver,
oversight, policies, testing, revalidation. Three properties matter more than the table, and
each is pinned by a named assertion rather than by a comment.

- **Rule 1 is a MAX over the factor scores, not a mean - and it is an IDENTITY, not a
  threshold table.** The factor scale is 1-3 and `tier_from_max_score` is
  `RiskTier(min(max(max_score, FACTOR_SCORE_MIN), FACTOR_SCORE_MAX))` (`:724`), so a factor
  scored 3 sets Tier 3 and nothing can drift between a score and the tier it sets
  (`test_tier_from_max_score_is_the_identity_over_the_scale`,
  `tests/test_govern_use_case_tiering.py:271-275`). **Neither of AVA's two existing numbers
  could be reused**: `computed.composite` is a weighted sum over six dimension subtotals
  (`models/prioritization.py:445-453`) and `computed.risk_score` is
  `max(1, min(25, likelihood * impact))` with both terms derived by inversion from the
  risk-governance sub-scores (`:456-458`). The rationale is stated rather than left implied:
  the control set has to cover the WORST thing the system does, not its average, because
  "averaging ten factors is how a use case that moves money lands in the same control band as
  one that drafts meeting notes". `driving_factors` is a LIST, since the max ties routinely
  and naming one of three as "the" driver would be a fabrication.
- **Rule 2, Tier 4, is a QUALIFYING PREDICATE and not a threshold, so Tier 4 is unreachable
  by scoring.** The operator's sentence is carried verbatim ("Tier 4: acts on money, credit or
  accounts, hard to undo, no approval per action", `:631-633`) and modelled as three conjoined
  conditions at `qualifying_score` 3 - `acts_on_money_credit_or_accounts`, `hard_to_undo`,
  `no_approval_per_action`. The conjunction is `all(...)` published as `conjunction: "ALL"`
  with the description "ALL, never ANY, never a count", and it is evaluated **before** the max
  (`:981`, score rule in the `elif` at `:995`), so a qualifying use case is Tier 4 whatever
  its scores say. The score path cannot reach Tier 4 at all: `TIERS_REACHABLE_BY_SCORE` holds
  tiers 1-3 and the function asserts its own result is in that set (`:725-728`), which makes
  the ceiling structural. Collapsing it into a cutoff would both over-tier a sensitive
  read-only assistant and under-tier a payment agent whose other nine factors are
  unremarkable. **Each condition is tri-state**: `Tier4ConditionResult.met` is
  `Optional[bool]` and "NULL is not False - an unscored condition means the predicate is
  UNDETERMINED", with `Tier4PredicateResult.undetermined` published beside `qualifies` so a
  `false` under that flag is not read as a measured negative.
- **POLICIES and TESTING are CUMULATIVE; approver, oversight and revalidation REPLACE.** The
  source table's leading `+` on tiers 2-4 is modelled as a union over tiers 1..N
  (`effective_controls`, `:774-807`) rather than copied into a display string, and every
  resolved control carries `introduced_at_tier` so a renderer can show inherited beside new.
  Effective sizes, pinned at `tests/test_govern_use_case_tiering.py:466` and `:482`: policies
  **1 / 4 / 8 / 11**, testing **1 / 3 / 4 / 5**. Tier 4 ADDS one test ("Rehearsed
  containment") and REQUIRES five, and "a non-cumulative reading would publish a critical use
  case as needing one test". Replacing is equally deliberate: Tier 4 revalidation is
  six-monthly INSTEAD of annually, and a cumulative reading would nonsensically require both
  cadences.

**The tier record is the clause 2.2 evidence artifact, not a view of one.** The operator's
evidence taxonomy requires, for the Risk domain, *"2.2 - Tier record with its ten factor
scores, approver and date"*, so `UseCaseTierRecord` carries all **ten** factor keys with
`null` for an unscored one (absence would be indistinguishable from a dropped field, and a
validator rejects a record with a key missing or extra), the derived tier, a required
non-blank `approver`, a `recorded_at` with **no default** stamped server-side, a separate
`recorded_by` because whoever signs a Tier 4 off is routinely not whoever types it in, and the
`factor_set_fingerprint` it was signed under - a `sha256(...)[:12]` over the factor ids AND
names AND scale anchors, so a recalibration that renames nothing but moves an anchor changes
what a "2" means and the fingerprint says so. **It is read back, never recomputed**:
`_from_item` rehydrates from the stored `data` blob alone and the promoted top-level
attributes are write-only, so a promoted copy cannot become a second, divergent source of
truth for the tier.

**`recorded_tier` and `computed_tier` are separate fields, and the disagreement is the
point.** `recorded_tier` is what a named person signed on a date; `computed_tier` is
arithmetic over that record's own scores under TODAY's rules and a factor set the operator has
not confirmed. They disagree when nobody has signed - which is every use case on this estate -
and can disagree after a signature once the factor set is recalibrated, which
`delta.factor_set_changed_since_signing` reports rather than papers over. `agree=None` is
explicitly not agreement. A use case never tiered is a **200 with `approved=false` and
`computed.tier=null`**, deliberately not a 404 and deliberately not Tier 1, for the same
reason `GET /{id}/lifecycle` answers 200 with `governed: false`; an unreadable store is a 200
with `live=false`, because "we cannot tell you" and "that has not been tiered" are different
answers.

**A client cannot supply a tier.** `TierAssignmentRequest` declares only `factor_scores` /
`approver` / `rationale` / `actor`, forbids extras, and a `mode="before"` validator refuses
`tier`, `risk_tier`, `tier_label`, `computed_tier` and `recorded_tier` **by name** with a
message saying why: naming the tier names the approver, the control set and the revalidation
cadence with it, since all three follow from it.

**Unscored is never zero, and a partial scoring is a floor rather than a refusal.** A factor
with no score is excluded from the max, never defaulted into it - `scores.get(fid, 0)` or a
fall back to the scale minimum "would hand an untouched form a confident Tier 1". Nothing
scored yields `tier=None`, `determined_by="unscored"` and no control set at all. A partial
scoring is recorded and marked `provisional`, with `unscored_factors` **naming** the missing
ids rather than counting them, and `rule_note` saying on the wire that the tier is a FLOOR:
because the rule is a max, scoring the rest can only raise it. Refusing the write instead
would push an assessor towards filling the gaps with a plausible number.

**The ten factors are PROVISIONAL and every response carries that.**
`confirmed_by_operator` is `false` and the status string is `"PROVISIONAL - needs operator
confirmation"`. Operator-confirmed: the four tiers and labels, the five dimensions and every
cell of the table, the cumulative pair, both rules, the calibration examples, and that a
record must carry ten scores, an approver and a date. **Not** confirmed: the ten factor names
and ids, the 1-3 scale and its per-factor anchors, the qualifying score chosen for each Tier 4
condition, and "that ten is the right NUMBER of factors". Three factor names are verbatim from
the operator's Tier 4 row (they are the three predicate components); the other seven are this
module's proposal and each cites a real field in this repo in its own `evidence` string. Two
further candidates are named as considered and NOT seeded, with reasons, because an
unexplained omission from a ten-item set is indistinguishable from an oversight.

> **The gate that keeps a citation from becoming a derivation, and why it exists.**
> `test_the_tiering_module_does_not_read_the_prioritization_scoring_model`
> (`tests/test_govern_use_case_tiering.py:290-322`) is an AST walk over the model's
> `ImportFrom` nodes asserting `"models.prioritization" not in imported_from` (`:310`) - the
> behavioural version "would pass for as long as nobody wired the two together, and would say
> nothing about the day somebody does". Its complement asserts at least five factors still
> cite `models/prioritization.py` as EVIDENCE, so the gate cannot be satisfied by severing the
> justification either. The reason is the measurement already recorded two sections above:
> **all 26 prioritization sub-scores on all 10 registered use cases still sit at the model
> default of 3** (measured 2026-11-24, recorded on `UseCasePortfolioRow.scoring_is_default`;
> not re-measured here, since it is a live store read). An engine that mapped those fields onto
> factors would hand every use case on the estate a confident tier derived from a form nobody
> has opened - the same defect `scoring_is_default` exists to suppress, one layer down.

#### Where the ten factors are actually scored: the Plan workflow's Score step

Landed 2026-12-01. Frontend:
`frontend/src/components/prioritization/TierFactorScoring.tsx`, mounted by
`prioritization/UseCaseDrawer.tsx` on its `score` step. Backend:
`POST /api/v1/govern/use-case-portfolio/{id}/tier/proposal` (OPERATOR) and its `GET`, with
`useCasePortfolioApi.proposeTier` / `.tierProposal` on the client.

**The gap this closes is a SEQUENCING gap, not a missing form.** The ten factors could only
be scored in `portfolio/UseCaseTierPanel.tsx`, which is reachable only after a use case is
promoted into the registry — so the assessment that selects the control set happened after
the decision it is supposed to inform, by a different person, or not at all. The route's own
docstring carries the measurement that motivated it: *"measured on this estate, NO use case
carries a tier record"* — quoted, not re-measured here, since it is a live store read. The
Plan Score step is the one place somebody actually sits down and assesses a use case, and it
offered six dimensions and 26 sub-criteria with **no tiering at all** (measured on the
pre-change file: `grep -cE "RiskTier|risk_tier|tiering|FACTOR"` over `UseCaseDrawer.tsx`
returned 0).

**TWO SCORING MODELS ON ONE SCREEN WITH INVERTED POLARITY, which is the whole design
problem.** The sub-criteria run 1-5 where **5 is good** (`risk_governance`'s
`data_privacy_security` help text, read at `prioritization/types.ts:53`, is
`'5 = no sensitive data · 1 = PII/PHI'`) and feed a weighted mean. The ten factors run 1-3
where **3 is the worst** and feed a MAX. An operator who has just dragged twenty sliders
rightwards has been trained, in the same scroll, that right means good. So: the tiering
section sits after the dimension cards and is never interleaved with them, it opens with a
bordered "this scale runs the other way" statement naming both directions, each level is
tinted by risk BAND (derived from the factor's own scale bounds, not from a hardcoded 1/2/3),
and every level renders its own `anchor` text rather than hiding it in a `title`. The anchors
are factor-specific on purpose — a shared low/moderate/high ladder is explicitly rejected by
the model — so the number alone is not enough to pick a level from.

**No tier is computed client-side, and not even a preview.** The rule is a max over the
scored factors PLUS a separate Tier 4 predicate of three conjoined conditions, both owned by
`compute_tier`. The section renders the tier that came back from `proposeTier` and nothing
tier-shaped before that. Note what is deliberately NOT on screen while scoring: the highest
score picked so far, which under rule 1 **is** the tier for tiers 1-3 and would be a
client-side derive wearing a different name.

**A PROPOSAL IS NOT AN ASSIGNMENT and the surface says so in the same breath as the tier.**
`TierProposalRequest` declares no `approver`, so adding one is a compile error rather than a
422 found in production, and the server refuses one by name. The outcome notice renders
`proposed_by` as *who did the scoring, not an approver*, states that the proposal is unsigned,
and names the fingerprint and `factor_set_status` it was recorded against.

**THE OFFLINE PATH IS THE ONE MOST LIKELY TO LIE, AND IT IS BRANCHED ON RATHER THAN HOPED
ABOUT.** `useCaseStore.create` falls back to localStorage and returns `source: 'local'`;
there is then no server record for a proposal to attach to, and the id it mints is ten base36
characters where the anchor validator wants ten hex. So `onSubmit` was widened from
`Promise<void>` to `Promise<UseCaseSaveResult>` (`{ use_case_id, source }` — see the type's
docstring for why the id alone is not enough), **no POST is issued** on the local path, and
the notice reads "Use case saved to THIS BROWSER ONLY … Tier proposal NOT recorded — …". A
refused POST reads the same way with the server's own `detail`. The two writes are rendered
as two lines because they fail independently, and a single success banner over either is the
defect. The drawer stays OPEN after a save that carried scores, because a partial outcome the
operator never sees is the same as not reporting one; the save button is then replaced by
`Done` plus a retry, since leaving "Create use case" live on a record that already exists is
how one assessment becomes two use cases.

**Partial scoring is accepted and what provisional MEANS is stated before the save, not only
after.** The section says, at the current score count, that an unscored factor is excluded
from the max rather than counted as the bottom of the scale, so the remaining ones can only
raise the tier. Scoring nothing proposes nothing at all — an untouched form is not an
assessment — and the button label changes to say so.

**Editing pre-fills from the existing proposal, and that is correctness rather than
convenience.** A proposal write replaces its predecessor, so a blank form over a complete
assessment would overwrite real scores with nulls and publish the result as a provisional
tier — a downgrade nobody chose, with no visible symptom. The `GET`'s null is NOT read as
"nobody proposed one" (it also covers a store that did not answer), so it seeds nothing and
claims nothing; a FAILED read is a third state and is said out loud, because blank cannot
express "unknown".

**No role gate in front of the POST, as an argument rather than an omission.** The proposal
route and `POST /prioritization` are both `Role.OPERATOR`, so anyone who just had a use case
saved to the server is already at the level this needs, and a VIEWER never reaches the call
because the save fails first. A refusal is still reported in full.

> **The gate: `src/tests/test_plan_tier_scoring_honesty.test.ts`** (29 tests). Its factor-id
> population is parsed out of `backend/src/models/govern_use_case_tiering.py`, with the
> extraction's cardinality pinned at ten — a regex that silently matched nothing would make
> every "no id is hand-typed" assertion vacuous. Every assertion runs over comment-stripped
> source, so the polarity statement cannot be satisfied by the comment explaining it. Two
> findings worth keeping: **the scan is scoped to the section file because `automation_scope`
> and `integration_depth` are BOTH factor ids and Plan use-case field names**, so a
> directory-wide scan would be red for two correct lines; and slicing the outcome union to
> `indexOf(';')` truncated it to one arm of three on the first run, because a union member
> carries its own semicolon — the trap already recorded in `CLAUDE.md`, hit again. Proved able
> to fail: two real mutations (a hand-typed factor id in rendered text, and the polarity
> headline reworded) turned exactly the two relevant tests red and nothing else, and five
> synthetic cases pin each detector's refusal in the repository rather than in a session.

#### The evidence package: three states, and 18 gaps that are two different kinds of gap

Landed 2026-11-24 (`d52dcb6c`), and read out of
`backend/src/models/govern_use_case_evidence.py`, its service and its test file on
**2026-11-25**. Also backend-only.

Six domains, each carrying the operator's clause references verbatim: **Purpose** 2.1 ·
**Risk** 2.2 · **Control** 2.3, 2.5-2.8, 2.11 · **Oversight** 2.3, 2.4, 2.12, 2.16 ·
**Resilience** 2.10, 2.11 · **Assurance** 2.9, 2.13-2.15. A range is deliberately NOT expanded
into its members, because "expanding '2.13-2.15' into three clauses would silently assert that
the policy has three separate obligations where it states one", and two clauses legitimately
appear in two domains each (2.3 in Control and Oversight, 2.11 in Control and Resilience).
**31 items** are catalogued, and the count is an accounting identity rather than a literal:
`report.total_count == len(all_evidence_specs())` is asserted
(`tests/test_govern_use_case_evidence.py:1099`).

**Every item is three-state, never two: `collected` / `collectable` / `not-collectable`.** Two
states is the defect this replaces. The platform this was ported from has only `Collected` /
`Collecting`, so "this platform cannot produce this" and "nobody has done this yet" are one
string - and the second reads as somebody's fault, which is the same error as drawing an
unmeasurable gate requirement in red. `collected` means a real artifact was read in this
process and `observed` says what and from where; `collectable` means AVA holds a signal that
can produce it and has not (not requested, denied, an empty population, or a join not built);
`not-collectable` means AVA holds no signal at all and `reason` names what is missing.

- **`status` is a DERIVED property of the gap kind**, not a field a collector sets.
  `status_for_kind` maps `None -> collected`, `NO_SIGNAL -> not-collectable`, everything else
  `-> collectable`, and it has exactly one call site, because "a collector that could choose
  its own status independently of its kind is a collector that can report a platform gap as
  outstanding work (or the reverse) by typo".
- **`EvidenceGapKind` mirrors the gate engine's `UnmeasurableKind` value-for-value and adds
  exactly one member**, `join-not-wired`, so the Approvals tab and this surface classify a gap
  the same way. The mirroring is asserted
  (`tests/test_govern_use_case_evidence.py:599-612`), and the assertion's reach is worth
  knowing before leaning on it: it compares VALUES, and checks only that
  `UnmeasurableKind - EvidenceGapKind` is empty plus that `join-not-wired` is absent from the
  gate set. **It does not bound the additions**, so a second undocumented member would pass.
  **"Exactly one member" is a statement about the ENUM, never about how many items carry it** -
  one extra kind is currently carried by **four** catalog items (see the split below), and the
  two figures have already been confused once in this file.

**13 wired, 4 join gaps, 14 with no signal - and the predicate matters, because three
different ones are in play and they answer 13, 17 and 14.** Counted over `static_gap_kind` on
the 31 specs, by reading each `EvidenceItemSpec` in `models/govern_use_case_evidence.py` and
taking the `static_gap_kind` between its `id=` and the next one.

> **THE `join-not-wired` COLUMN WAS `2` AND IS NOW `4`; `no-signal` WAS `16` AND IS NOW `14`.**
> The line read *"**13 wired, 2 join gaps, 16 with no signal** … they answer 13, 15 and 16"*,
> counted 2026-11-25. `EV-CTL-04` and `EV-OVS-03` were **reclassified from `no-signal` to
> `join-not-wired`** - see the per-item rows below for why each one's join is already built.
> **`13` did not move and the 18-gap total did not move** (it was 2 + 16, it is now 4 + 14),
> which is exactly why the split has to be cited rather than the total: two items changed which
> PERSON they belong to while the headline stayed identical. **This reclassification is an
> UNCOMMITTED working-tree change, not `HEAD`** - at `HEAD` both items still publish
> `source=SOURCE_NONE, static_gap_kind=NO_SIGNAL`, so a reader diffing against `HEAD` will see
> the old pair and should not "correct" this table back.

| Domain | Items | Wired collector | `join-not-wired` | `no-signal` |
|---|---:|---:|---:|---:|
| Purpose | 6 | 3 | 1 | 2 |
| Risk | 4 | **4** | 0 | 0 |
| Control | 5 | 1 | **1** | **3** |
| Oversight | 5 | **0** | **2** | **3** |
| Resilience | 5 | 2 | 0 | 3 |
| Assurance | 6 | 3 | 0 | 3 |
| **Total** | **31** | **13** | **4** | **14** |

**13** is `static_gap_kind is None` AND the tiering module importable - the taxonomy's
`readable_today` predicate, and the size of the explicit `_COLLECTORS` map. **17** is
`is_wired(spec)`, which counts a join gap as wired deliberately, since both of its sides are
readable and only the code joining them is missing (`is_wired` is literally
`spec.static_gap_kind is not EvidenceGapKind.NO_SIGNAL`, so it moves by exactly the two
reclassified items). **14** is the set that reads
`not-collectable` at every stage, i.e. exactly the `no-signal` items. So the commonly quoted
"18 gaps" is 4 + 14 and should not be cited without that split. A fourth number - the
`collected` vs `collectable` split inside the 17 - has **no static value at all**, because it
is a function of which reads ran, which is why the test floors it (`len(collected) >= 8`)
rather than pinning it. **Risk is the one complete domain** (all four items read the tier
record's ten scores, its approver and date, the registry risk score and the autonomy level),
and **Oversight has zero wired items**: all five are gaps.

**The specific reasons are the useful part.** Each is a named constant and reaches the wire
through one collector factory, so "the reason published on the wire is THE SAME STRING the
taxonomy endpoint publishes". Six worth carrying here:

| Item | Kind | Why |
|---|---|---|
| `EV-CTL-02` guardrail interventions | `no-signal` | CloudWatch `AWS/Bedrock/Guardrails` carries only `GuardrailArn` + `GuardrailVersion` (plus `GuardrailPolicyType` + `Operation` for the per-policy split), so an intervention cannot be attributed to a use case or even to an agent; the service never calls `list_tags_for_resource`, so not even the guardrail's own `ava:use-case-id` tag is read. The account-wide total IS measured and is deliberately not published here, because dividing one account's interventions across its use cases would let one use case's traffic evidence another's control |
| `EV-CTL-03` blocked-invocation count | `no-signal` | AWS publishes no blocked-invocation series, so the count does not exist to be read (measured 2026-11-01, us-east-1: 128 metrics across four names, none of them `InvocationsBlocked` - `models/govern_guardrails.py:50-60`). Deriving it by subtraction is explicitly forbidden and the prohibition carries its consequence: that arithmetic "reported a 98.3% refusal rate on an estate with no measured refusals at all" (`govern_guardrails.py:82-92`, on `total_blocked`) |
| `EV-CTL-04` approval record | **`join-not-wired`** (was `no-signal`) | ~~`/api/v1/approval-requests` and `services/approval_policy_engine.py` were grepped for `use_case`, `use-case`, `useCase` and `scope_use_case`: **zero hits in both**. A row keys on `request_id` and attributes to `resource_kind` plus an opaque per-kind `resource_id` … none of which is a use case~~ **THE APPROVAL JOIN WORKS, AND THE OLD REASON FAILS ON ITS OWN STATED METHOD.** At `HEAD`, `backend/src/api/routes/approval_requests.py` **declares** `scope_use_case_id` at `:208`, **requires** it on `POST /{id}/attribute` at `:246` (a validator raises if it coerces to `None`, so it is required rather than merely accepted), and **writes** it at `:816` / `:840`, keeping the prior value in `attribute_history`. The read half is `GovernUseCaseApprovalService.get_approvals` in `backend/src/services/govern_use_case_approval_service.py`. A grep of that route file for `use_case` cannot return zero hits, so "zero hits in both" was never reproducible on the route. **One clause of it survives and is now beside the point**: `services/approval_policy_engine.py` genuinely still has **0** `use_case` hits (verified at `HEAD`), because the attribution lives on the **request**, not on the rule that decided it - so grepping the policy engine answers a different question than the one asked. What is missing is a collector in `services/govern_use_case_evidence_service.py` that calls the existing read. Refusing `go_no_go` as a substitute still stands |
| `EV-OVS-03` batch evaluation results | **`join-not-wired`** (was `no-signal`) | ~~`EvalRun` keys on `deploymentId` and carries no use-case field, and the one bridging hop, `Deployment.scope_use_case_id`, has no UI writer and no rows~~ **EVERY CLAUSE OF THAT IS NOW FALSE, including the half this row used to concede was still true.** `EvalRun.scope_use_case_id` is declared **on `RunSummary`, the base class**, at `backend/src/models/evaluations.py:242` (class opened at `:186`) and inherited by `EvalRun` (`:247`) — it was on the `EvalRun` subclass at `:229` until 2026-11-30, and that placement was a live defect, because `api/routes/evaluations.py` projects a stored run through a pydantic FIELD WHITELIST (`RunSummary.model_fields`) and therefore stripped the anchor from `GET /evaluations/apps`, whose `lastRun` and `history` are both typed `RunSummary`, validated by the same `ScopeUseCaseId` coercion as `Incident`, has its write boundary at `RunCreateRequest.scope_use_case_id` (`:342`), is SET by a real operator control in `components/evaluation/EvaluationDetail.tsx`, and is read back per use case by `EvaluationStore.runs_for_use_case` at `backend/src/services/evaluation_service.py:370`, which returns a `UseCaseEvalEvidence` whose `UseCaseEvalCoverage` publishes the unattributed remainder. Verified at `HEAD` by predicate: `grep -c scope_use_case_id` over `models/evaluations.py` is **8** (re-derived 2026-11-30; it was **6** when this row was written, and the figure moved because the field's comment block moved with it — which is why the predicate is quoted rather than the number trusted), `grep -c 'def runs_for_use_case'` over `services/evaluation_service.py` is **1**. So "the scores exist in AVA; none of them is addressable from a use case" no longer holds: they are addressable. ~~The `Deployment.scope_use_case_id` half of the old reason IS still true~~ - **also false now**: a use-case picker in `components/DeploymentCreate.tsx` writes it (`b47695a6`). It remains *irrelevant* here for the original reason, which does survive: the attribution is recorded directly on the run rather than hopped through a deployment, because a deployment can serve several use cases and could never say which initiative a given run is evidence for. ~~**The `kind` above is not yet updated because the taxonomy constant and the gate table are owned by the wiring workstream, not by the signal**~~ **THAT CONDITION IS NOW SATISFIED and the `kind` has been updated.** The gate engine had ALREADY moved to the evaluation signal at `HEAD` (`models/govern_use_case_gates.py:518`); the taxonomy was the last place in the backend still publishing the retracted claim, and - unlike the gate table - **the taxonomy renders**. What is missing is a collector in `services/govern_use_case_evidence_service.py` that calls the existing read |
| `EV-OVS-01` traces | **`join-not-wired`** | X-Ray carries no agent identity at all (AgentCore runtimes emit no X-Ray segments); the traces that DO carry one are the AgentCore OTel spans, whose `agent_id` is `service.name.split('.')[0]` - the runtime NAME, not its id. Joining a name to the fleet's `agent_name` is what forced `govern_xray_service`'s own coverage read into substring matching, and a substring match on a name is not an identity: it would attribute one use case's traces to another whenever one runtime's name contains another's |
| `EV-PUR-05` default-deny attachment | **`join-not-wired`** | `iam:GetRolePolicy` for `AvaModelGovernanceDeny` is readable per role, but the enforcement service discovers its roles from Logs Insights and a fleet role sweep **without carrying the agent id alongside**, so there is no agent -> role edge to hop across |

The join rows are why that kind exists: a join gap is a local code change and a product
gap is not, so they go to different people and are counted apart rather than summed into one
"missing" number. No runtime collector ever emits `join-not-wired` - ~~both instances are
static~~ **all FOUR instances are static** - and a join gap resolves to `collectable`, never
`not-collectable`.

**The four split into two shapes, and the distinction is what to do next.** `EV-PUR-05` and
`EV-OVS-01` have both sides readable and **no join written anywhere**. `EV-CTL-04` and
`EV-OVS-03` have the join **already built and already read by another surface**, and what is
missing is only a collector in `services/govern_use_case_evidence_service.py` that calls it.
Same KIND for both shapes, deliberately: both are a local code change rather than a product
gap, which is the only distinction the kind is meant to carry.

**Why the reclassification was not cosmetic.** `NO_SIGNAL` is the **only** gap kind that maps
to `not-collectable` (`status_for_kind` maps `None -> collected`, `NO_SIGNAL ->
not-collectable`, everything else `-> collectable`). Publishing a working join under it told a
user **the platform cannot produce this at all, and no work on this use case will close it** -
a claim that was false for both items. `JOIN_NOT_WIRED` maps to `collectable` and is counted
apart from the product gaps because it goes to a different person. As of the same uncommitted
change: `EV-OVS-03` carries `source=SOURCE_EVAL_RUN_SCOPE` =
`"evaluations:EvalRun.scope_use_case_id -> EvaluationStore.runs_for_use_case"` with
`collector="evaluation-store"`, `EV-CTL-04` carries `source=SOURCE_APPROVAL_SCOPE` =
`"approval-requests:scope_use_case_id -> GovernUseCaseApprovalService.get_approvals"` with
`collector="govern-use-case-approval-service"`, and both gap-reason constants were renamed
(`_NO_EVAL_JOIN` -> `_EVAL_JOIN_NOT_COLLECTED`, `_NO_APPROVAL_JOIN` ->
`_APPROVAL_JOIN_NOT_COLLECTED`) so the name no longer asserts the absence of a join that
exists.

**Those two source strings are spelled IDENTICALLY to the gate engine's own signals** at
`models/govern_use_case_gates.py:518` (evals), `:578` (REQ-17) and `:639` (REQ-20) - verified
character-for-character at `HEAD` - deliberately, so two surfaces name one read with one
string. The gate engine got there FIRST: those three signals are already at `HEAD`, which
means the evidence taxonomy was the **last place in the backend still publishing the retracted
claim**, and it is the one that renders. The residue of the old story is still visible:
`_NO_APPROVALS_JOIN` sits at `govern_use_case_gates.py:259` **defined and unreferenced** (its
only other mentions repo-wide are prose - `models/govern_use_case_approvals.py:5` and a
comment in the evidence taxonomy itself), so do not read its continued existence as evidence
that the approval join is missing.

**Evidence is per lifecycle stage, and a pre-governance stage attests nothing.** Each item
carries `first_expected_at`, keyed to the imported axis and "never to a restated stage list or
an integer index". `StageExpectation` is three-valued: `expected`, `not-expected-yet` - "the
member that makes an empty evidence list at a pre-governance stage readable as 'nothing is
asked yet' instead of 'nothing done'" - and `expectation-unknown` for a terminal stage or no
lifecycle record. A pre-governance stage short-circuits BEFORE any position comparison, so the
answer does not depend on an index. The response says it again at package level:
`evidence_expected_at_stage` with a **mandatory** `no_evidence_expected_reason`, one of three
canned reasons keyed `pre-governance` / `terminal` / `ungoverned` - and the pre-governance one
names the ported defect, where a detail view computes a stage index against a nine-item list
so a pre-governance use case yields `-1` and every checklist row renders as not-done. That is
the same `-1` already recorded against that platform's stage list in the axis section above.
Read `gap_count` and `platform_gap_count` **as a pair, never summed**: the first counts items
expected and `collectable`, the only number here that means somebody has work to do; the
second counts items expected and `not-collectable`, which nobody closes by working harder.
Both exclude anything not yet expected, so at a pre-governance stage every gap count is zero
BY CONSTRUCTION rather than by luck.

**`content_sha256` is a real digest that explicitly REFUSES the tamper-evidence claim.** It is
SHA-256 over a canonical `json.dumps(..., sort_keys=True, separators=(",", ":"))` of eight
fields per item - id, status, provenance, collector, source, observed, scope, expectation - so
any reader can recompute it, and the test rebuilds that canonical blob independently and
asserts byte equality (`:993-1021`), with a second test asserting the digest moves when the
content does (`:1024-1039`). It is `None`, never a value, when no item resolved ("A real hash,
or nothing. Never a random one"). What it establishes is that the item list was not altered
between production and reading. What it does NOT establish is tamper-evidence, because the
digest travels inside the same unsigned document as the content it covers, so anyone who can
change the items can recompute it. **The reason that refusal is written down rather than
assumed**: the platform this was modelled on emits
`crypto.getRandomValues(new Uint8Array(32))` as `Integrity Hash (SHA-256): <64 hex chars>`
under the sentence "This document is tamper-evident. Any modification invalidates the
integrity hash." It is regenerated on every render, so the same document hashes differently
twice and a modified document hashes no differently than an unmodified one - the claim is
exactly inverted, and its presence invites a reader to stop looking for something that could
detect tampering. The refusal is itself gated:
`test_the_digest_field_description_refuses_the_tamper_evident_claim` (`:1052-1062`) requires
the description to contain both `NOT TAMPER-EVIDENCE` and `getRandomValues`, "or the next
author reintroduces it".

**THE PACKAGE IS NOW PERSISTABLE AS A DATED SNAPSHOT, AND PERSISTENCE DOES NOT CHANGE THE
PARAGRAPH ABOVE.** Added 2026-12-01: three routes on the same router
(`POST|GET /{id}/evidence/snapshots`, `GET /{id}/evidence/snapshots/{snapshot_id}`) and a
store on the Govern operations table under its own partition key
`USECASE_EVIDENCE_SNAPSHOT`. The question it answers is *"show me the evidence package as it
stood on 1 November"*, which had **no answer at all** before - the package was computed on
demand, never stored, and a cold read **exceeded 300s** in measurement, so it was not even
interactively obtainable at the moment somebody asked.

**Persistence buys ANSWERABILITY OVER TIME, not integrity, and a dated snapshot is still NOT
tamper-evidence.** Storing the digest does not seal it: it sits inside the same unsigned row
as the package it covers, so anyone who can edit the package can recompute it beside it.
Measured platform-wide the same day: there are **ZERO signing primitives** anywhere in
`backend/src` (no KMS `Sign`, no `generate_mac`, no `prev_hash`, no hash chain, no merkle),
and the nine AVA audit tables run point-in-time recovery **CORRECTED TWICE - this said 0/9,
then 1/9 on 2026-12-07, and the measured figure is 9/9 in us-east-1 as of 2026-12-08** (still
**0/9 in us-east-2**, so the figure needs its region; us-east-1 is the one the deployed app
reads, because `region_config.control_region()` resolves to `settings.AWS_REGION`). Method:
`dynamodb describe_continuous_backups` over the nine names `audit_evidence_table_names()`
returns, read fresh after the write rather than from the write's own response. **Deletion
protection moved the same day: 0/9 to 9/9 in us-east-1** (9 of 132 account-wide, from 0 of
132), by a fresh `describe_table` per table.

**NEITHER 9/9 MAKES THE SUBSTRATE TAMPER-EVIDENT, which is why this paragraph still stands.**
PITR protects **forward only** - earliest restorable is the instant of enablement
(`2026-12-08T08:52` on eight, `2026-12-04T11:46` on `fsi-control-plane-govern-operations`), so
nothing before those instants is recoverable, and **recoverability is not detection**: a
deletion that can be restored is still one nothing recorded. Deletion protection stops the
whole store vanishing and **never the row** - `DeleteTable` now fails while `DeleteItem` and
`UpdateItem` are untouched, and the principal AVA runs as can still bypass governance
retention. Encryption did **not** move and is **weaker than "no CMK" implies** -
`describe_table` returns no `SSEDescription` at all on any of the nine, i.e. AWS-OWNED default
encryption, a tier below the AWS-managed key. Terraform *declares* recovery enabled for **all
nine** and the live read now agrees on all nine, but **by hand rather than by an apply**, so
the declaration is still not the reason and the drift is now invisible rather than absent.
Every snapshot response carries that sentence as a FIELD VALUE (`integrity_note`, defaulted
from `PERSISTENCE_IS_NOT_TAMPER_EVIDENCE`) rather than only in prose, because a docstring is
read by the next author and a field reaches the screen - and the artefact names itself
**`"AVA Use-Case Evidence Snapshot v1 (unattested)"`**, matching the standard
`AuditIncidents.tsx` already set with `'AVA Audit Event Export v2 (unattested)'`.

**If a UI is built on this, the snapshot list and the snapshot viewer must render
`integrity_note` and must not add an integrity affordance of their own** - no lock icon, no
"verified" badge, no green tick beside the digest. A dated stored compliance document is
exactly the surface on which a reader supplies the integrity assumption themselves, which is
why the disclosure is on the wire rather than left to the renderer.

The stored package is an **opaque dict**, never re-validated, so a snapshot written today
still parses after the 31-item taxonomy changes - which is the whole point of keeping old
ones. Full write-up, including why a typed package would make every stored row vanish on the
first catalog change, is in `platform/docs/architecture/govern-module.md` under *Dated
evidence snapshots*. Gates: `backend/tests/test_govern_use_case_evidence_snapshot.py`.

**Seven of the 31 items sit behind `include_live_signals`, off by default** - the fleet
fan-out, the control-action feed that joins to it, the account posture probe, GuardDuty and
the AWS Artifact catalogue; Cost Explorer is never touched. With the flag off those items
report `collectable: not-requested`, which is an UNKNOWN and not a measured absence, so a
package read without it **understates** what has been collected rather than overstating it -
the same direction of error as the `include_live_signals` default on the readiness strip
above. A denied read is unmeasured for the same reason, and the IAM-versus-service
discriminator is applied locally, because this repo has already shipped the wrong `grant-iam`
remedy once against Security Lake for exactly that reason.

#### Three joins added 2026-11-25: the approver, the cadence, and the tier on the board

Landed as `2e8dc575`, `5eb25931`, `79159e39` and `a2f5728e`. The architecture doc
(`platform/docs/architecture/govern-module.md`, under **Use Case Risk Tiering & Evidence
Collection**) carries the full reasoning; this is the frontend-facing half.

**The effective approver** (`portfolio/UseCaseApprovals.tsx`, `ApproverLine`). Two approver
maps existed on different axes - the ported gate table per TRANSITION (competence: Security
Team reads a threat model) and the tiering methodology per TIER (seniority: a Tier 4 system
that moves money needs the committee and the CRO). `effective_approver` on the readiness
response is the more senior on a stated ladder with **both published**, and the component
renders four arms:

| Server state | Rendered |
|---|---|
| the tier escalated | the tier's body, with the stage's beside it and `required over` / `suggested over` |
| both agree, or only one named a body | one name, no reconciliation to explain |
| the two cannot be ranked | **both**, neither chosen, `not rankable` - an unranked body is not a junior one |
| `effective_approver` is **null** | `tier floor unread`. NOT "no approver": the tier store could not be read |

An escalation from an **unsigned** tier renders as a recommendation, never a requirement - it
rests on arithmetic rather than a decision somebody signed.

**The tier and revalidation chips** (`portfolio/UseCasePipeline.tsx`, `TierChip` and
`RevalidationChip`). `TierChip` has three absent states and they are not interchangeable:
`tier unknown` when `tier_coverage.complete` is false, `not tiered` when the store answered
and holds no record, and the tier itself with an `unsigned` marker when the record carries no
approver. **A null tier is never Tier 1** - that would hand an unassessed use case the
lightest control set on the strength of an empty form.

> **What the ABSENCE of the revalidation chip means is the design, and the first version of it
> was wrong.** It rendered nothing for both `current` and `unknown`, so empty space asserted
> "nothing to act on" for a use case whose state could not be determined - the same conflation
> the backend refuses three times over, reintroduced in the one place an operator looks.
> `unknown` now gets its own chip, suppressed **only** when the TierChip beside it already
> reads `not tiered`, which *is* the reason for the unknown. Absence now means exactly one of:
> current, or the tier chip has already said why we cannot tell.

**Control posture** (`portfolio/UseCaseControlPosturePanel.tsx`, mounted between the tier
panel and the evidence package). The other half of the tier: that panel says what Tier 4
requires, this says which of those obligations AVA can see and which are met.

> **THE COVERAGE FIGURE IS THE BIG NUMBER AND THE SCORE IS SMALL.** `pct_of_observed` is
> honest arithmetic - an unobservable control is excluded from both sides rather than counted
> as a failure - and that has a consequence: on a Tier 4 use case it reads **100.0** off a
> denominator of ONE out of sixteen. A "100%" chip beside a critical system with fifteen
> unobserved controls would be the worst thing this panel could render, so it leads with "6%
> of this tier's 16 cumulative controls can be observed at all".

The two blocks render side by side and **no element combines them** - sixteen accumulated
policy and testing obligations and three single-slot oversight dimensions share no
denominator, and the panel says so on screen rather than only in a comment. Not-observable is
slate and never rose, the same rule the approval-gate strip follows for `unmeasurable`. The
signal behind each observed verdict is rendered, not merely carried: a verdict with no visible
basis is indistinguishable from an assumption.

**The unscored guard on the detail page** (`portfolio/UseCaseDetail.tsx`). The board published
`scoring_is_default` and the detail did not, so the same use case read "not assessed" on its
pipeline card and a bold **9** with "Self-assessed CONDITIONAL GO" on its own page. Both came
from one service off one scan; one surface simply did not publish the qualifier. **One fact
published on one of two surfaces is worse than publishing it on neither**, because a reader
learns to trust the surface that is wrong. The guard covers the **verdict** too - `go_no_go`
comes from the same untouched form and is the sentence a reader actually believes.

The gate that should have caught it was green throughout, and why is the reusable part: it
enumerated two surfaces by hand and `UseCaseDetail.tsx` was the third. **A hand-maintained
gate list is not a gate - the surface it omits is the one that breaks.** The population in
`src/tests/test_use_case_portfolio_honesty.test.ts` is now DERIVED from the filesystem: every
file in `components/govern/portfolio/` that mentions `risk_score` is enrolled automatically,
with a non-empty check and a named-membership assertion beside it, because a glob matching
nothing would be vacuous in exactly the way the hand-written list was.

**Gates, measured 2026-11-25 with every exit code echoed.** Frontend from
`platform/control_plane/frontend` - **never the repo root**, where the default glob takes the
whole monorepo and fabricates failures: `TSC_EXIT=0` with 0 `error TS`, and
**179 files / 4968 tests / 0 failed** with `VITEST_EXIT=0`. Backend: **124** in
`test_govern_use_case_lifecycle.py`, **94** in `test_govern_use_case_tiering.py`, **84** in
`test_govern_use_case_gates.py`, **17** in `test_govern_use_case_approver.py` - 319 collected
across the four, all `PYTEST_EXIT=0`.

**Unlike the two engines below, these have harnesses in the tree**, so the scores are
reproducible rather than cited: `.scratch_mutate_approver_line.py` **10/10** and
`.scratch_mutate_pipeline_tier.py` **13/13** at this package root, plus **13/13**, **11/11**,
**18/18** and **14/14** on the backend - 0 survivors each, md5-verified. They are untracked
`.scratch_*` files per this repo's convention, so **re-run them rather than quoting these
numbers**; the difference from the engines below is only that the script exists.

> **Five of my own gates were defective and every one was found by mutation, not inspection.**
> Four were the same shape - an assertion satisfied by a **sibling occurrence** of the same
> text. `toContain('eff.stage_approver')` survived deleting the render because a guard above it
> reads the same field; a bare `risk_tier === null` match survived disabling TierChip's guard
> because RevalidationChip compares the same field. The fifth is worth knowing separately: **a
> source-text gate is blind to reachability.** Replacing a guard with an unconditional
> `return null` made a whole arm dead code while every string assertion still matched the
> now-unreachable JSX. Count matches, pin whole constructs, and pick a fixture that actually
> crosses the branch - the board cadence test used a Tier 3 record, whose cadence is the same
> 12 months as Tier 1, so hard-coding Tier 1 was undetectable until a Tier 4 row crossed it.

#### The governance artefact store: the four gate rows that had no store at all, now wired

Landed 2026-11-25. Everything below was read out of the source or measured by driving the
store on the day it was written.

**The four rows are WIRED, and this supersedes the sentence that used to sit here** - *"these
are SIGNALS a gate can read, and until that wiring lands REQ-10 / REQ-11 / REQ-12 / REQ-27 still
publish `unmeasurable`"*. That wiring landed the same day. Re-derived 2026-11-25 by importing
`GATE_REQUIREMENTS` and counting specs whose `signal` is not `unmeasurable:no-ava-signal`:
~~**23 of 31 wired, up from 19** - Submitted 5/6~~, Risk Assessed 2/3, **Threat Modeled 3/3**,
Evaluated 3/4, Reviewed 1/3, Approved 2/3, **Onboarding 5/5** (REQ-27 sits on that gate),
Deployed 2/4. **ONE ROW OF THAT BREAKDOWN HAS MOVED: it is 24 of 31 wired, and Submitted is
6/6.** Re-derived 2026-11-29 against the `HEAD` blob by locating each `signal=SIGNAL_NONE` to
the gate whose `StageGate(` block contains it: Submitted **6/6** (REQ-05 wired by `65470b9a`),
Risk Assessed 2/3 (REQ-09), Threat Modeled 3/3, Evaluated 3/4 (REQ-15), Reviewed 1/3 (REQ-18,
REQ-19), Approved 2/3 (REQ-22), Onboarding 5/5, Deployed 2/4 (REQ-28, REQ-31). The eight rows
sum to 24, and 31 - 7 `SIGNAL_NONE` is also 24, so the breakdown and the headline check each
other.
**AND IT HAS MOVED THREE TIMES MORE: 27 of 31, re-derived 2026-11-30.** Approved is **3/3**
(REQ-22), Deployed **3/4** (REQ-28) and Reviewed **2/3** (REQ-18), leaving Risk Assessed 2/3
(REQ-09), Evaluated 3/4 (REQ-15), Reviewed 2/3 (REQ-19) and Deployed 3/4 (REQ-31). The rows sum
to 27 and `31 - 4 SIGNAL_NONE` is 27, so the two still check each other.
**AND AGAIN: 28 of 31, re-derived 2026-12-01** by iterating `GATE_REQUIREMENTS` per stage
rather than adjusting the line above. **Reviewed is 3/3** (REQ-19 `fair_lending` wired),
leaving Risk Assessed 2/3 (REQ-09), Evaluated 3/4 (REQ-15) and Deployed 3/4 (REQ-31). Rows sum
to 28 and `31 - 3 SIGNAL_NONE` is 28, so the two still check each other - and the remainder is
now EXACTLY the permanent set, so the backlog interpretation of this number is finished.
**Seven restatements in seven days (19, 23, 24, 25, 26, 27, 28), every one correct when
written, is the argument for re-deriving rather than quoting.** The durable artefact is the
predicate, not the number: import `GATE_REQUIREMENTS` and count `signal != SIGNAL_NONE` per
`StageGate`.

**AND THE COUNT CANNOT SEE THE DEFECT IT LOOKS LIKE IT MEASURES.** REQ-07 was rewired
2026-12-01 off `SIGNAL_PLAN_SCORES` and onto the tier store; the total did not move, because it
was wired before and is wired now. It had spent its whole life counted as wired while answering
"Risk tier assigned" from a 1-25 PRIORITISATION composite over a 5-factor scale where 5 is GOOD
- never once reading the 10-factor, 1-3, max-not-mean tier store that actually selects the
control set. So "wired" means "has a signal", never "has the right signal", and those are
different questions. Do not read a rising count as rising fidelity.
**And 27 is NOT a ceiling - an earlier draft of this line claimed it was.** Three of the four
remaining (REQ-09, REQ-15, REQ-31) can never be `met` by any wiring, so a reader chasing 31 is
chasing a number that would require wiring a control which cannot fail. But **REQ-19 can be
partly wired** - its reason's claim that applicability needs an unmeasurable REQ-08 went stale
when REQ-08 was wired - which would take the count to 28 **while leaving its gate exactly as
impassable as before**, because none of its arms may report `met`. That is the sharpest
available demonstration that this count is a wiring measure and not a readiness one. Threat Modeled was the **last** stage with zero wired requirements, so every one of
the eight gates now carries at least one requirement an operator can act on - and Submitted is
now the first gate with **no** unmeasurable requirement at all.
`models/govern_use_case_gates.py` gained the four `signal` strings and nothing else from this
work: it is the serialization point several workstreams edit, so the store defines the signals and
the gate table decides what to do about them.

**Why these four needed a store rather than a join.** Every other unmeasurable requirement on
that table has two readable sides and wants the code joining them. These four had nothing to
join, and the blockers they used to record said so verbatim: *"No threat-model artefact store
keyed by use case exists in AVA"*, *"AVA holds no architecture document per use case and no field
that records one having been produced"*, *"the one dependency surface AVA has -
`/govern/model-dependencies` - is MODEL-scoped, not use-case-scoped"*, *"AVA holds no drift
baseline"*. The **Threat Modeled** stage gate was 0-wired, so a use case sitting there was blocked
with nothing an operator could act on.

**WHAT A WIRED ROW IS NOW WORTH, AND THE WORDS THAT ARE WRONG FOR IT.** These four grade an
**ATTESTATION**, not an inspection. A `recorded` verdict says a named person stated on a dated
record that the artefact exists - nothing more - so **"verified", "validated", "checked" and
"measured" are all false of these rows**, which is the exact over-claim this module exists to
refuse. Each kind carries the limit in a required `what_a_record_does_not_prove` field published
to the UI beside the tick:

| requirement | a `recorded` verdict does **not** prove |
|---|---|
| REQ-10 threat model | that it is complete, that it actually follows the lens named in `method`, that anyone reviewed it, or that it covers the system as currently deployed. `method`, `lens_reference` and `reviewed_by` are DECLARED by whoever recorded them and are checked against nothing — in particular nothing verifies that the threat model addresses the objectives of the referenced lens, so REQ-10 reports **provenance** and never **coverage** |
| REQ-11 architecture | that the document is accurate, current, or that it matches what is deployed. AVA can see the deployed fleet by resource tag and this record by its own store, and **nothing compares the two** - a record beside a fleet of five agents is not a statement that those five are the ones documented |
| REQ-12 dependency map | that the map is complete or current, and in particular **not** that it agrees with `/govern/model-dependencies`. That surface is MODEL-scoped and ~213s cold; nothing here reads it, joins it, or is placed on a path that would |
| REQ-27 drift baseline | that drift detection is **running**, that any comparison has been made against the baseline, or that the baseline's numbers are right. A baseline is an input to a control, not the control. Deployment status is read from nothing here - a use case can have a baseline and no deployment, or a deployment and no baseline, and those are two different findings |

**Deliberately NOT wired, and a green REQ-27 must not be read as closing it.** REQ-31 (drift within
threshold) stays `unmeasurable:no-ava-signal`: a captured baseline is an artefact somebody records,
and drift measured *against* it is a computation AVA does not perform. REQ-15 (`bias_score`) also
stays unwired - it is not the disparate-impact ratio the requirement asks for.

### REQ-10's threat-model LENS, and why the requirement was renamed

**The requirement was called "MAESTRO/STRIDE threat model completed" until 2026-11-30, and
nothing checked either methodology.** The same spec object said so in the next field
(`what_a_record_does_not_prove`: *"that it follows MAESTRO or STRIDE"*), so one object asserted
the lens in its name and disclaimed it two lines later. Renamed to **"Threat model recorded"**,
which is what the check proves.

**"Threat model recorded under a declared lens" was considered and rejected as the same defect
with a different claim.** `method` is optional, so a record with no lens would satisfy a name
promising one. A requirement name states what the check PROVES; the lens is provenance and
belongs in the published sentence.

**Three integration points, and only the first is wired.** Which lens a threat model used
determines what it can be expected to have found - MAESTRO and STRIDE are agent- and
application-level lenses, while an AWS or CSA control framework finds different things entirely.

| point | state |
|---|---|
| **A declared lens, published on the verdict** | **WIRED.** `method` carries it (free text, suggestions only), `lens_reference` says where that lens is published, and REQ-10's sentence names both |
| **Lightning Lane / the AWS framework set** | **PARTIAL.** `CCMv4_LightningLane.xlsx` is bundled in this repo under `service_approval/plugin`, and `map-parse-framework` already normalizes xlsx/json/md into `framework_objectives[]` for CCMv4 / NIST 800-53 / CIS / ISO 27001. That pipeline feeds **service approval** and **nothing joins it to the artefact store**. The frameworks are offered as `method_examples`; the parsed objectives are not read |
| **A customer's own lens** | **WIRED as provenance.** `method` is deliberately free text rather than an enum so an in-house methodology keeps its identity, and `lens_reference` is where that lens document lives. `map-parse-framework --framework-file=<path>` is the existing seam if coverage is ever wanted |

**`lens_reference` IS NOT A COVERAGE CHECK, and this is the limit most likely to be misread.**
Nothing reads the referenced lens, extracts its objectives, or confirms the threat model
addresses them. Recording the reference is the **prerequisite** for that join, not the join -
so REQ-10 reports **provenance** and never **coverage**. The verdict sentence says this inline,
because naming a standard beside a tick invites exactly the opposite reading.

**The lens never changes the verdict, deliberately.** A threat model with no declared lens stays
`met`. Downgrading it to unmeasurable would regress every record written before the field was
asked for, and this module's own argument applies: *an unmeasurable requirement is not a stronger
control than an attested one, it is an absent one.* A **mandatory** lens is a policy decision
(plausibly tier-conditional - Tier 1 requires MAESTRO or STRIDE, say) and belongs in the gate
table as its own requirement rather than smuggled in as a side effect of reporting.

**A missing lens is reported as a gap in the RECORD, never as no standard having been followed** -
the same measured-absence-versus-unread distinction the four verdicts make one level up, and
mutation 3 of `test_govern_use_case_artefact_gate_join.py`'s lens sweep is the gate on it.

**Two of the eleven lens mutations initially SURVIVED, and both were test defects worth
recording.** (1) An assertion on the bare word `"provenance"` passed with REQ-10's own clause
deleted, because `what_a_record_does_not_prove` - appended to every met verdict for all four
kinds - also contains it. Assertion-satisfied-by-a-nearby-string, re-anchored on wording only
this sentence carries. (2) A whitespace-lens test passed with the gate's `.strip()` removed,
because `ArtefactRecordRequest._blank_is_none` normalizes `method` at the REQUEST boundary - the
test was measuring the validator while claiming to measure the gate. Diagnosing it found the real
defect: **`lens_reference` had been added beside `method` and left OFF that validator**, so
`method="  "` became None while `lens_reference="  "` stored two spaces. The gate property is now
pinned by a record written past the validator, with the real stored shape.

**A RECORD IS NOT THE ARTEFACT, AND THAT IS THE WHOLE DESIGN.** "A threat model exists" is
weaker than "here is the threat model", and both are weaker than "it was reviewed and is
adequate". A store that collapses them publishes the strongest-sounding one. So every record
carries an `evidence_strength` on a three-rung ladder, **and the top rung is still not
verified**:

| rung | what the store holds | what it still does not claim |
|---|---|---|
| `asserted` | a document NAME, no locator | anyone outside the person who typed it can check it |
| `referenced` | a URL or `s3://` locator | **that anything is there.** AVA does not resolve it: the link can 404, the key can be absent |
| `held` | the artefact's text, in this store, with a recomputable SHA-256 | that the text is adequate, current, or what it says it is |

The strength is **derived** from `reference_kind` and the request model refuses a
caller-supplied one by name, along with the id, the date, the digest, `recorded_by` and
`supersedes`. It is deliberately **not** an `IntEnum`: comparing strengths with `>=` invites a
threshold ("referenced or better passes"), and that threshold is a policy decision belonging
to the gate table. `reference_kind` is also **required rather than inferred from the shape of
the string** - inferring it would promote a typed document name beginning `s3://` a rung up the
ladder by its spelling.

**The digest claims exactly one thing, and this repo has a scar here.** A `content_sha256` was
once published under the label *"Integrity Hash (SHA-256)"* with the claim *"this document is
tamper-evident"*, and the value was `crypto.getRandomValues()` - it authenticated nothing. The
digest here is a real SHA-256 over the stored text, recomputable by any reader from the same
response, and it establishes **only** that the text has not changed since recording. It is
**not** tamper-evidence: it travels in the same unsigned record as the content it covers. The
label on screen reads "Content SHA-256", never "integrity hash", and `CONTENT_DIGEST_CLAIM` is
a single constant the taxonomy route publishes verbatim so the two ends cannot drift. A pointer
record carries **no digest at all** - a digest beside a URL invites the reader to believe the
pointed-at document was hashed, when nothing was fetched.

**Supersession: append-only, and there is no retraction.** Recording a kind that already has a
record creates a NEW record superseding the previous one; the old one keeps its own author,
date and digest. There is no update route and no delete route. A gate reads the **current
record alone** - a use case whose threat model was replaced three times is not three times as
compliant. The consequence of having no retraction is stated rather than hidden: an artefact
recorded against the **wrong** use case cannot be withdrawn, so that use case's verdict stays
`recorded`, visibly and attributably. That is the deliberate trade - walking a governance
verdict backwards with no audit of why is worse than a visible mistake - and if the operator
wants retraction it is a second OPERATOR-gated write with its own reason field that publishes
the retraction rather than making a row vanish.

**Freshness is published, never judged.** `age_days` rides on every signal so a gate can apply
a staleness policy. The store defines none: *"a threat model older than N months no longer
counts"* is a policy with a number in it, and inventing the number here would hard-code a
review obligation nobody agreed to. A gate asserts that no `stale` / `fresh` / `expired` field
exists on the signal and that neither module declares a `MAX_AGE`-shaped constant.

**Three verdicts, and the third is why this is not a boolean.** `recorded` -> met, `absent` ->
UNMET (a measured absence), `unknown` -> UNMEASURABLE (the store could not be read, or the
anchor was malformed). Collapsing `unknown` into `absent` reports an outage as a use case with
no threat model - a control finding manufactured out of a DynamoDB error, and indistinguishable
from the real thing once published. On screen `unknown` gets `information-circle` and slate,
**not** `absent`'s amber warning triangle, and a gate pins the three icons as distinct values.
`recorded + absent + unknown == kind_count` is an accounting identity derived from the
`signals` list itself, so a kind cannot be dropped from the list and from a count together.

**Storage: the existing operations table, under `PK_USE_CASE_ARTEFACT`.** No new table, for the
reason the lifecycle and tier stores record at length. Two differences from those two:

- The sort key is `<uc-id>#<kind>#<artefact_id>` rather than the bare anchor, because this
  store is append-only - without the id in the key, a second recording would **overwrite** the
  first, which is the supersession-by-deletion the design refuses.
- **The merge is a UNION keyed on `artefact_id`, not the lifecycle store's merge-by-recency.**
  Copying that rule here silently deletes records: a fallback threat-model record and a stored
  architecture record for the same use case are both real, and "newer wins per use case" picks
  one. The property both rules exist to preserve is identical and is preserved - a failed
  durable write stays visible to the process that made it, so the next read cannot contradict
  the response the write just returned.

The promoted scope attribute comes from `core.use_case_scope.scope_item_attrs`, not a literal -
one definition of the sparse-write rule, and the `scope_use_case_id` name the
`scope-use-case-index` GSI is keyed on. A gate pins the item against the helper's own output
rather than against the string, so the two cannot be separately transcribed.

**The UI writer is mandatory, not optional.** A field with no frontend path that sets it is
never populated by the product - ~~`BusinessCase.scope_use_case_id` is validated, has a backend
writer, and no screen sets it, which is exactly why REQ-05 is unmeasurable today~~. **THAT
EXAMPLE IS NOW THE OPPOSITE OF ITSELF, AND THE PRINCIPLE IS WHY.** A screen does set it:
`components/business_cases/BusinessCaseDrawer.tsx` at `HEAD` carries a use-case picker that
sends the anchor on create AND update (omitting the key entirely when nothing was chosen), and
**REQ-05 is wired, not unmeasurable** - `models/govern_use_case_gates.py:373` at `HEAD` gives
it `signal="business-cases:BusinessCase.scope_use_case_id -> BusinessCaseStore.list()"` with no
`SIGNAL_NONE`. Both landed in `65470b9a`, which is the principle vindicated rather than
contradicted: the gate became measurable **because** the UI writer shipped. Measured live after
it landed: **7 business cases, exactly 1 attributed**, the anchor verified by re-reading it
rather than inferred from the create response. Keep the rule, replace the example. So
`portfolio/UseCaseArtefactPanel.tsx` shipped in the same change, mounted in `UseCaseDetail.tsx`
between the control-posture panel and the evidence package (posture and artefacts are the
operator's questions; the evidence package is the auditor's rollup and belongs last). It is
OPERATOR-gated through `roleGate`, every one of its nine controls is disabled when the gate
refuses, and the reason is on screen **before** the click. The four kinds and their
`what_a_record_does_not_prove` sentences are **fetched**, never written in the component - a
gate asserts the panel holds no kind literal and no kind label, because a component that
paraphrases a disclaimer is a component free to paraphrase it away.

**API surface** (role in brackets):

- `GET  /govern/use-case-portfolio/artefacts/kinds` [VIEWER] -> `ArtefactTaxonomyResponse` -
  the four kinds, each naming the requirement it answers and quoting that requirement's
  `source_defect` (what the ported platform did instead), plus the evidence ladder, the digest
  claim, the supersession rule and each kind's `what_a_record_does_not_prove`. The quote was
  re-pointed from `unmeasurable_reason` on 2026-11-25: all four requirements are wired, so the
  gate table records no blocker for any of them and there was nothing left to quote
- `GET  /govern/use-case-portfolio/{id}/artefacts` [VIEWER] -> `UseCaseArtefactsResponse` -
  always four signals, whatever the verdicts
- `POST /govern/use-case-portfolio/{id}/artefacts` [OPERATOR] -> `UseCaseArtefactsResponse`

No DELETE and no PUT, which is the append-only claim's structural half at the route layer -
and it also means the create/delete role inversion this repo gates for cannot arise here.
Nothing in the service or the route builder imports the model-dependencies service: that read
is ~213 seconds cold, and its MODEL scope was the recorded reason REQ-12 had no usable signal
before this store existed, so a gate asserts the absence of the import rather than trusting a
comment. **REQ-12 is wired now (2026-11-25) and the restraint still holds** - it reads the
artefact store, never the dependency surface. The two answer different questions: a use case's
dependencies are not the models its deployment chain touches, so joining that surface would
answer a question nobody asked AND put a four-minute read on an arrival path.

**Gates, every exit code echoed. Re-measured 2026-11-25 after the gate wiring.** From
`platform/control_plane/backend`:
`venv312/Scripts/python.exe -m pytest tests/test_govern_use_case_artefacts.py -p no:randomly`
gives **81 passed** with `PYTEST_EXIT=0`, and the join added that day,
`tests/test_govern_use_case_artefact_gate_join.py`, gives **14 passed** with `PYTEST_EXIT=0`.
From `platform/control_plane/frontend` (never the repo root):
`npx vitest run src/tests/test_use_case_artefact_honesty.test.ts` gives **38 passed** with
`VITEST_EXIT=0` - 37 until a gate was added for the re-pointed `gate_source_defect_quote`
field and its tooltip - and `npx tsc --noEmit -p tsconfig.app.json` gives `TSC_EXIT=0` with
**0** `error TS` lines counted over the log.

The join's ten mutations were all killed (`MUT_SUMMARY killed=10 survived=0`), and **two of
them survived the first sweep**: collapsing `unknown` into unmet, and grading a response that
had lost a kind. Both arms turned out to be unreachable through the real store - every path
yielding an `unknown` verdict also sets `live=False` on the response, which an earlier guard
catches - so they were ungraded rather than wrong. They are kept and now tested directly,
because the invariant that makes them unreachable belongs to the store's module and not to
the gate's.

> **Four defects in this work were found by its own tests or by driving it, not by review.**
> (1) `"nobody has recorded a architecture document"` reached a user-visible field - caught by
> driving the surface, fixed with an article helper whose crudeness is stated and whose four
> real inputs are each asserted. (2) The gate-table cross-check failed on all four kinds and
> looked like four stale quotes; it was **one broken normaliser** - collapsing whitespace is
> not enough against Python implicit string concatenation, which leaves a `" "` seam mid
> sentence. (3) The test fixture gave every service the same table name, and `_cache_key` is
> keyed on it, so a *failing* service read a *healthy* one's cached snapshot and reported
> `source="dynamodb"`; the same collision had quietly made the counts-partition test assert
> its identity against one snapshot four times instead of four. (4) The chain-order fixture
> fed records in an order where Python's **stable** sort produced the right answer without the
> id tiebreak, so deleting the tiebreak would have survived. All four are the same shape -
> a fixture that does not cross the branch - and none was visible by inspection.

#### Approval attribution and approval conditions: the signal half of four dead gate rows

Landed 2026-11-25. Everything below was read out of the source on the day it was written,
not off a summary.

> **~~until that wiring lands REQ-17 / REQ-20 / REQ-21 / REQ-29 still publish `unmeasurable`~~ -
> SUPERSEDED.** Re-derived 2026-11-25 from `GATE_REQUIREMENTS`: all four now carry a real
> `signal` - REQ-17 and REQ-20 read `approval-requests:scope_use_case_id ->
> GovernUseCaseApprovalService.get_approvals`, REQ-21 and REQ-29 read
> `govern-operations:USECASE_CONDITION rows -> GovernUseCaseConditionsService.get_conditions` -
> and none of the four records an `unmeasurable_reason` any more. The bullet is kept rather than
> deleted because the standing instruction in it survives: `models/govern_use_case_gates.py` is
> the serialization point several workstreams edit, so a signal landing here and the table being
> edited there are two separate changes, and the table is what a reader must re-derive from.

**The four requirements and the blocker each one used to record.** These blocker strings are
historical; the table no longer publishes them as `unmeasurable_reason` for these rows:

| id | requirement | blocker it used to record |
|---|---|---|
| REQ-17 | MRM committee review completed | "No approval record joins to a use case ... carry no use-case field (grepped: zero hits for `use_case`)" |
| REQ-20 | Approval decision recorded | the same string - one blocker, two rows |
| REQ-21 | Conditions documented | "AVA has no approval-conditions store" |
| REQ-29 | All conditions verified | the same string - one blocker, two rows |

Those four sit on three CONSECUTIVE governance stages (Reviewed, Approved, Deployed), every
one of which had **zero** wired requirements at the time, which is why this was worth doing
before any individual requirement elsewhere. Those three stages now read 1/3, 2/3 and 2/4
(re-derived against the `HEAD` blob 2026-11-29, see the per-stage breakdown above).

> **THE REQ-17 / REQ-20 BLOCKER IS QUOTED ABOVE VERBATIM AND IT FAILED ON ITS OWN STATED
> METHOD, which is worth more than the fact that it is retired.** "grepped: zero hits for
> `use_case`" cannot be reproduced against `api/routes/approval_requests.py`, where
> `scope_use_case_id` is declared at `:208`, required on `POST /{id}/attribute` at `:246` and
> written at `:816` / `:840`. The one place the grep *does* return zero is
> `services/approval_policy_engine.py` - still **0** hits at `HEAD` - and that is the wrong
> file to ask, because the attribution lives on the **request**, not on the rule that decided
> it. A method sentence is what makes a number checkable; it is also what makes a wrong number
> *falsifiable*, and this one was falsified by re-running it. Do not restate the quoted string
> as though it were an accurate reading that merely went out of date.

- **The approval join.** `scope_use_case_id` on the approval-request create payload, using
  the one platform type (`models/govern_operations.ScopeUseCaseId` - **NOT**
  `core.use_case_scope`, which does not define it; `models/govern_use_case_lifecycle.py:52-59`
  and `models/evaluations.py:14-27` both record that correction, having hit it before).
  Three outcomes, identical to `Incident.scope_use_case_id`: blank -> None, valid ->
  stripped+lowercased, **anything else -> 422**. A typo is refused rather than nulled,
  because "no use case" and "a broken reference to a use case" render identically downstream
  and only one is the operator's fault.
- **SPARSE, through one definition.** `core.use_case_scope.scope_item_attrs` is now the
  single statement of the rule, and `govern_operations_service._scope_attrs` and
  `evaluation_service._scope_attrs` DELEGATE to it rather than keeping their own copies -
  both documented themselves as "deliberately identical" and were maintained by hand, and
  this work would have made four. An unattributed row carries **no attribute at all**: not
  `""`, not NULL. A NULL is a stored value making a different claim, and once a GSI is keyed
  on the attribute it makes DynamoDB reject the whole PutItem.
- **`POST /approval-requests/{id}/attribute` is the load-bearing writer, not the create
  field.** The create field can only attribute rows created through that module, and those
  are the minority: `agent_registry_client.enqueue_approval` writes the queue row for seven
  registration routes plus the deploy path. Of those eight call sites **exactly one** passes
  a use case (`routes/deployments.py`, whose `DeploymentCreate` already carries the field);
  the other seven pass nothing deliberately, because a registry record is not a use case. A
  test counts that - `with_scope == ["deployments.py"]` - so a future call site that guesses
  an attribution fails rather than merging.
  - It is an `UpdateItem` **SET of exactly two attributes**, never a re-put. `enqueue_approval`
    writes ~20 attributes the approval module never models (`verdict_snapshot`,
    `policy_read_ok`, `registry_record_arn`, ...) and `test_approval_queue_records_why.py`
    exists to defend precisely those; a re-put assembled from `RequestCreate` would delete
    them silently.
  - `attribute_history` is APPENDED so a CORRECTION is auditable - re-attributing moves a
    decision on every downstream gate, and with only the current value stored the move leaves
    no trace. Bounded at 50 hops, newest kept, and the truncation is **reported in the
    response** rather than applied silently.
  - An **already-decided** row is still attributable. `_record_decision` refuses a second
    decision, rightly; attribution is bookkeeping about which use case a decision was ABOUT.
    Refusing decided rows would leave a gate reading only the pending queue, which is the
    opposite of what REQ-20 asks.
- **`provenance` on a stored decision entry, and it had to be STORED rather than inferred.**
  `enqueue_approval` writes an audit-only row with `status="approved"` and a synthetic
  decision entry whose `by` is the REQUESTER - a real address - so by shape it is identical
  to a decision an approver recorded, while its own stored `comment` can read
  *"AUTO-APPROVED WITHOUT CONSULTING THE APPROVAL POLICY ENGINE - no verdict was supplied on
  this path, so no rule was even looked for."* Anything counting "approval decisions
  recorded" counted that row. Three values (`recorded` / `auto` / `unknown`, the third for
  rows predating the field) in `core/model_decision_store.py`, which is the vocabulary module
  both writers import. Inference was considered and rejected: every available tell
  (`requested_by == by`, a machine-composed comment, `policy_evaluated is False`) is defeated
  by a legitimate case.
- **`review_body` is what keeps REQ-17 and REQ-20 from being ONE question.** The gate table
  puts REQ-17 on the Reviewed gate (`approver="MRM Committee"`) and REQ-20 on the Approved
  gate (`approver="AI Governance Committee"`). A signal that can only say "some approval
  decision exists" answers both identically - and the gate table names that exact shape as a
  defect one row earlier (REQ-09: "which is REQ-07's question, already asked one row above").
  Free text, not an enum: committee names are institution-specific, and refusing "Model Risk
  Committee" because the table says "MRM Committee" would make the field unusable at the only
  site that writes it. Published per use case as `decided_review_bodies`, drawn from
  `recorded` rows only - an auto-approval names no body that decided anything. De-duplicated
  case-insensitively, and the **most recently recorded spelling wins**, which is a rule rather
  than an accident of row order (the first draft used a bare `setdefault` over a newest-first
  list, so two reads of one store could disagree about a committee's rendered name).

**The conditions store.** `pk = USECASE_CONDITION` in the existing
`fsi-control-plane-govern-operations` table, `sk = <uc-id>#<condition-id>`. Not a new table,
for the measured constraint `govern_use_case_lifecycle_service.py` already records: the live
`fsi-control-plane-*` tables are declared inline in `infrastructure/environments/dev/main.tf`
with pk/sk and **no indexes**, while the `infrastructure/modules/dynamodb` module carrying the
`scope-use-case-index` GSIs is instantiated under a name prefix the backend does not read - so
a new table means a Terraform change and a deploy before one row can be written, and
provisioning it in that module produces a table the backend cannot see. The compound sort key
makes one use case's conditions a `begins_with` away.

- **THE SOURCE DEFECT, and how the shape prevents it rather than the prose.** The platform
  this came from shipped
  `all(c['status'] == 'Active' for c in conditions) if conditions else True`, so **a use case
  with no conditions recorded PASSED "All conditions verified"**. That is `all([]) == True`
  wearing a governance verdict. REQ-21's source check was wrong in the same direction for a
  different reason: `len(conditions) > 0 or risk in ['Low', 'Medium']`, so every Low or Medium
  use case satisfied "Conditions documented" with nothing documented.
  - `documented` and `all_verified` are **two separate `Optional[bool]` fields**, because
    REQ-21 and REQ-29 are two questions. They disagree in the case that matters:
    `total == 0, live` -> **`documented=False`, `all_verified=null`**. The absence is a
    measured FINDING for REQ-21 (somebody can record the conditions) and has **no verdict**
    for REQ-29 (nothing for "all" to range over).
  - A `model_validator` **refuses to construct** `all_verified=True` with `total == 0`, and
    its error message quotes the shipped defect. A future caller who computes the verdict with
    a bare `all()` gets a `ValidationError`, not a silent green. Three more refusals ride with
    it: no verdict over a dead read, `verified + unverified == total`, and the summary must
    agree with the counts beside it.
  - **Four states, four signatures**, asserted as a set so collapsing any pair fails:
    `(live, documented, all_verified)` is `(True, False, None)` measured-empty,
    `(True, True, False)` measured-with-an-outstanding-condition, `(True, True, True)`
    all-verified, `(False, None, None)` unreadable. The middle-two/last conflation is the one
    `prioritization_service.py` and `business_case_service.py` both still make - each swallows
    `ResourceNotFoundException` and returns empty.
- **Who, when, and a second actor.** A condition stores its text, `set_by` + `set_at`, and a
  `state` with `verified_by` + `verified_at`. The create payload declares **no** `set_by`,
  `set_at` or `state` and the verify payload declares **no** `verified_by` - the server stamps
  both from `audit_actor`, the same helper the Operations writes, the lifecycle transition and
  the tier assignment use. A condition that could be born verified would let one call both
  impose an obligation and discharge it. A `model_validator` enforces the invariant in **both**
  directions: `verified` requires an actor and an instant, `unverified` forbids both (a
  `verified_at` on an outstanding condition would be counted as a real discharge date).
- **A second verification is a 409, and the FIRST verifier survives.** Overwriting it would
  destroy the only evidence that anybody independent checked the obligation. The store-readable
  check runs **before** the lookup, so an unreadable store is a 503 and not a 404 - a
  lookup-first implementation yields an empty map and tells an operator their condition was
  deleted when the truth is that nobody can see it. Four refusals, four codes
  (400 / 404 / 409 / 503), asserted as a four-element set.
- **No cap on the conditions read, unlike the incident read's 1000 rows.** A truncated
  conditions read manufactures a **PASS**: a missing unverified condition flips `all_verified`
  from False to True. If that partition ever grows enough to matter, the cap must arrive with
  the verdict going null, never with a smaller count.

**Every per-use-case count travels with the floor under it.** `infrastructure/modules/dynamodb/main.tf`
states the rule this surface inherits - *"Rendering '0 incidents' for an initiative that has
sixteen is worse than rendering nothing"* - so `GET /{id}/approvals` publishes
`unattributed_decided` (store-wide recorded decisions with **no** attribution, any of which
could be about this use case), `decided_auto`, `decided_unknown`, `store_total` and
`truncated` beside the verdict. `decision_recorded` is forced to **null** on a dead OR a
truncated read, enforced by the response model: a short Scan LOWERS the attributed count,
which a gate reads as "no decision recorded" - a false UNMET.

**`GET /govern/use-case-portfolio/approvals/coverage` is the wiring measurement, and it exists
because of REQ-05.** ~~`BusinessCase.scope_use_case_id` is declared, validated, has a backend
writer and is populated by **no** frontend path - the gate table records that as REQ-05's
blocker.~~ **BOTH CLAUSES ARE FALSE AT `HEAD`**: `BusinessCaseDrawer.tsx` populates the field
from the UI, and the gate table records no blocker for REQ-05 at all - it carries a real
`signal` (`govern_use_case_gates.py:373`) and no `SIGNAL_NONE`. Both changed in `65470b9a`.
**The endpoint's reason for existing survives the correction intact**, and is the durable part:
from a gate's point of view a field that is declared and never populated is indistinguishable
from a field that does not exist, so the three zeros have to be kept apart -
`live=false` (unreadable, unknown), `store_total=0` (empty store, and `attribution_rate` is
**null** rather than 0% because a rate over an empty denominator is undefined), and
`attributed_total=0` with rows present - which is **the wiring gap**, and the note says so in
those words. That third zero is no longer the live reading: measured after `65470b9a` landed,
the store holds **7 business cases with exactly 1 attributed**, so the endpoint now reports a
partial rate rather than the wiring gap. The branch is still the right branch to have.

#### `policy_evidence` — did a POLICY decide each approval, or did nothing decide it?

Added to `ApprovalScopeCoverage` on 2026-12-02 and rendered by
`portfolio/PolicyEvidencePanel.tsx` on the portfolio's **approvals tab**. An approved row that
no policy decided is not an approval; it is an absence wearing one, and the store already
carried the evidence to tell them apart with nothing aggregating it.

**Two signals, two independent reconciliation identities, never merged.** The tri-state fields
(`fields_governed` / `fields_policy_gap` / `fields_wiring_gap` / `fields_absent`) and the legacy
evidence (`evidence_complete` / `evidence_absent` / `evidence_partial`, from `policy_id` +
`verdict_snapshot`) each partition `store_total` separately. Two identities rather than one
combined, because the signals are two readings of the **same** rows, so a single identity would
be satisfiable by an error in one offset by an error in the other. `fields_store_unreadable` is
an explicit **overlay, not a fifth bucket** - a row counted there is also counted in one of the
four, because "the policy store was unreadable" qualifies a verdict rather than replacing it.
A wiring gap (the engine was never consulted) and a policy gap (consulted, nothing matched)
have **different fixes**, which is why collapsing them would be the conflation `governed` was
introduced to break, committed one level up.

**Measured 2026-12-02** against the deployed store (89 rows, boto3, complete pagination):
`evidence_complete` 35, `evidence_absent` 54, `evidence_partial` 0, `approved_without_evidence`
**54**, `evidence_absent_rate` **0.6067**. The tri-state fields are absent on all 89 - and on
all 5 rows of the code-default store - so that signal is forward-looking with an empty
population rather than clean.

**THE RULE THAT MATTERS MOST, and a model validator is not enough for it.** The response model
refuses a `0.0` in `field_gap_rate` when no row carries the fields. That protects the response;
it does **not** protect the screen, where `(rate ?? 0) * 100` puts the null straight back and
renders `0.0%` - telling an operator there are no governance gaps over a signal that measured
nothing. The two zeros on this surface mean opposite things and both ends keep them apart:

| value | meaning | renders as |
|---|---|---|
| `evidence_absent_rate: 0.0` | a real measurement - rows exist, all carry evidence | `0.0%` |
| `field_gap_rate: null` | **not measured** - no row to derive it from | `not measured`, **with the reason** |

The reason is itself measurable and therefore stated rather than hedged: the writer sets those
fields on every row, so an all-absent population means no stored row came from it. A failed
read says *"unknown rather than empty"* and publishes no census at all; a pre-request state
renders **nothing** rather than a zeroed one.

**A SIDE PROPERTY WORTH KNOWING, because it is currently the only answer available.** Every
approval write path funnels through one `enqueue_approval`, which stores `policy_evaluated`
unconditionally - and that field entered the writer on 2026-11-16. So **an approval row lacking
`policy_evaluated` dates the code that wrote it** as older than that. The approval store is a
deployed-code freshness probe, which matters because the running image is tagged `latest` only
and the task definition references the repo untagged, so ECR cannot say which commit is
deployed. Gated by `backend/tests/test_approval_row_dates_the_deployed_code.py`, including a
cardinality pin on the seven callers: an eighth writer omitting the field would make pre-fix
and current rows indistinguishable and the probe would silently report "fresh" for stale code.

**API surface** (role in brackets; see the route docstrings for the refusal matrix):

- `GET  /govern/use-case-portfolio/{id}/conditions` [VIEWER] -> `UseCaseConditionsResponse`
- `POST /govern/use-case-portfolio/{id}/conditions` [OPERATOR, 201] -> `ApprovalCondition`
- `POST /govern/use-case-portfolio/{id}/conditions/{condition_id}/verify` [OPERATOR]
- `GET  /govern/use-case-portfolio/conditions/summary` [VIEWER] - one partition read for a board
- `GET  /govern/use-case-portfolio/{id}/approvals` [VIEWER] -> `UseCaseApprovalsResponse`
- `GET  /govern/use-case-portfolio/approvals/coverage` [VIEWER] -> `ApprovalScopeCoverage`
- `POST /api/v1/approval-requests/{id}/attribute` [OPERATOR] - and note this one is reached by
  `components/approvals/api.ts`, the **second** api client that bypasses `api/client.ts`. The
  repo's route censuses miss it; check both clients when counting what the UI can reach.

Both condition writes and the attribute write are **OPERATOR**, which
`test_govern_rbac_write_coverage.py` enforces as an accounting identity over every write in
the tree (a mutating VIEWER-gated write fails it, and the debt set has a shrink-only
cardinality pin, so a new one cannot be excused by listing it). They are deliberately not
ADMIN - the level approve/deny carry - because none of them decides anything.

> **One defect in this work was found by its own test, not by review, and is worth keeping in
> mind for any required field typed with the shared anchor.** `ApprovalCondition.use_case_id`
> is `ScopeUseCaseId`, which is `Annotated[Optional[str], BeforeValidator(...)]`, and that
> coercion maps `""` to `None` - correct on every other surface, where an unattributed record
> is a fact. `Field(...)` only requires the KEY to be present, and `None` is legal for an
> `Optional[str]`, so `ApprovalCondition(use_case_id="")` constructed successfully with
> `use_case_id=None`. It would then have been stored under `sk = "None#ucc-<hex>"` with
> `scope_use_case_id: None` promoted - a DynamoDB NULL, the single shape `scope_item_attrs`
> exists to prevent, in a row no `begins_with` query could ever find again. A `field_validator`
> now refuses it, and a paired positive control asserts the same blank is **still accepted** on
> `IncidentCreate` and `RequestCreate`, so the fix stays narrow.

#### What is not wired yet, and the figures not to quote

- **~~Five endpoints exist and the frontend calls none of them~~ - SUPERSEDED THE SAME DAY.**
  That bullet was measured on the morning of 2026-11-25 and was true then. **All five are now
  consumed.** Re-measured by counting the methods on the `useCasePortfolioApi` object itself -
  slice from its declaration to the closing `};`, then count `^  name: async`. A `grep` with a
  fixed line window truncates the object and under-counts, which it did to me once today:
  **12 methods**, the five added being `tieringMethodology`, `tier`, `recordTier`,
  `evidenceTaxonomy` and `evidence`. Two components render them -
  `portfolio/UseCaseTierPanel.tsx` and `portfolio/UseCaseEvidencePanel.tsx` - both mounted in
  `portfolio/UseCaseDetail.tsx`.
  - **Both figures have moved: SEVEN endpoints and 24 client methods, measured 2026-12-01 by
    the same brace-matched slice.** The router gained `POST /{id}/tier/proposal` (OPERATOR) and
    `GET /{id}/tier/proposal` (VIEWER) with REQ-07's rewiring, and the client gained
    `proposeTier` and `tierProposal`. A **third** consumer now renders them, and it is outside
    Govern: `components/prioritization/TierFactorScoring.tsx`, mounted by
    `prioritization/UseCaseDrawer.tsx` at `step === 'score'`. That is the point of the pair -
    Plan scores the ten factors, Govern keeps the signature. Re-derive rather than quoting
    either number; the method count has been 7, 12 and 24 inside a week.
  The original bullet is kept rather than deleted because the
  correction is the useful part: a doc that asserts an **absence** goes stale the moment
  somebody closes it, and an absence is exactly the sort of claim that gets quoted months
  later. The standing instruction survives unchanged - do not add an endpoint to the Live Data
  list above until a client method exists, because that list is what a reader uses to decide
  what a surface is showing.
- **Gates re-run on 2026-11-25**, not quoted from a report: from `platform/control_plane/backend`,
  `venv312/Scripts/python.exe -m pytest tests/test_govern_use_case_tiering.py tests/test_govern_use_case_evidence.py -p no:randomly`
  gives **166 passed** (79 tiering + 87 evidence collected) in 10.45s with `PYTEST_EXIT=0`
  **echoed** rather than read off a wrapper. The `def test_` counts are 61 and 78; the
  difference is `@pytest.mark.parametrize`, so cite the collected number or say which you mean.
- **The mutation scores for these two engines cannot be re-derived from the repository.**
  "Mutating max to mean killed 17 of 79 tests", "reducing Tier 4 to a score cutoff killed 24
  tests", "three mutations attacked [the client-supplied-tier refusal] and all three died",
  "six mutations attacked [the pre-governance distinction] and all six died" and "53 of 53
  mutations killed" are claims in the two feature commit messages (`3c0ca5d9`, `d52dcb6c`).
  **No harness for either engine is in the tree** - the only committed mutation script is
  `backend/scripts/mutate_scope_filter_gates.py`, which targets the Operations scope filter
  from the same commit - and `tests/test_govern_use_case_tiering.py:22-23` points a reader at
  "the harness report that accompanies this file", which does not exist in a clone. Cite them
  as reported by their commit, or re-run a harness and report your own number. The properties
  themselves are pinned by the named assertions cited throughout this section, which is the
  durable half.

### Command Center
- **Purpose**: Single pane of glass for executives showing trust scores, compliance posture, risk exposure, and real-time alerts across your entire AI fleet.
- **Key Features**:
  - Platform-wide trust score aggregation
  - Compliance posture strip with live metrics
  - Risk heatmap with severity distribution
  - Real-time alerts and notifications
- **Live Data**: AVA APIs (use cases, maturity, business cases), AWS CloudWatch metrics. The shared
  `useGovernanceAggregator` baseline is live via `governCostApi.budgets()` (live AWS Budgets `DescribeBudgets` —
  now the primary source for monthly spend and budget utilization and for the Command Center budget card, replacing
  the hardcoded `BU_BUDGETS` mock), `governCommandCenterApi.getData()` (anomalies, models-in-production, budget fallback),
  `complianceApi.getPosture()` (framework coverage, control counts, trust baseline), `governModelsApi.catalog()`
  (model count), and `maturityApi` — each per-payload `live`-gated with mock fallback.
- **Data-honesty fix (Wave-4)**: `risk_posture` was permanently `null` because the aggregator called
  `get_security_hub_findings()`, a method that does not exist on the security service. The resulting
  `AttributeError` was swallowed, so the risk panel rendered blank while the parallel
  `/govern/risk-posture/security-hub` route had been returning real findings the whole time — a swallowed
  exception, not a missing integration. Fixed: `live_sources` 4 → **5**, and `risk_posture` now reports
  `live: true` with source `security-hub`.
- **Route**: `/govern/command-center`
- **Core Pillar**: See It

### AI Ops persona workspaces (`OperationsLanding.tsx`)

The hub was 16 tabs on one URL, grouped `Ops` / `GRC` — a grouping by **AWS data source**
rather than by the question a reader arrived with. The symptoms were in the markup: a tab
named `Traces (X-Ray)` (the service, not the question), two adjacent tabs carrying a printed
reader-guard explaining they are not the same graph, and `OpsOverview` claiming "Real-time
visibility for Ops, SRE, and GRC leadership" — one page for three personas. "Fleet health" is
computed three different ways across the module (`/govern/fleet/summary`,
`/operations/fleet/status` → `pct_healthy`, `/operations/metrics/summary` → `fleet_health_pct`).

| Route | Persona | Views |
|---|---|---|
| `/govern/operations` | none — a zero-fetch chooser | three workspace cards, plus pointers to `/govern/finops`, `/govern/euc`, and a stated absence |
| `/govern/operations/operator` | "I run the fleet" | **Change** changes · capacity · **Run** fleet · observability · service-map · **Detect** alerts · incidents · sla · **Respond** oncall · runbooks |
| `/govern/operations/assurance` | "I have to evidence it" | compliance · evidence · guardrail-efficacy · attribution · investigations |
| `/govern/operations/executive` | "I need the state of it" | metrics · oncall · changes — **sub-second endpoints only** |

Load-bearing properties, each with a gate in `tests/test_ops_hub_defect_gates.test.ts`:

- **`TABS` is the registry and the only source of truth.** 16 entries. `?tab=` validation, the
  derived surface count in `GovernLanding` and `AiOpsZone`, and `hubHref(view)` all read it, so
  moving a view between workspaces cannot strand a deep link. Six legacy `/govern/*` redirects
  and six Command Center tiles route through `hubHref`.
- **The chooser fetches nothing.** `/govern/operations` previously defaulted to `OpsOverview`,
  which issues ~55 requests; inside that window `oncall/current` — a 0.04s endpoint — measured
  42.5s, because threadpool saturation rather than endpoint cost dominates here. Every
  persona-neutral entry point (sidebar, Govern landing card, `/govern/ai-ops`) lands on the
  chooser, so none of them pays for a persona's dashboard.
- **The executive workspace is capped at sub-second reads.** `capacity` (quotas 70.8s),
  `incidents` (43.6s), `fleet` (34.3s/24.2s) and `alerts` (27.5s) are not reachable from it at
  any depth, and a gate asserts their absence paired with the presence of the three that are.
- **No new aggregate.** The executive workspace mounts existing panels rather than a new tile
  deck. A tile rolling three reads into one number would need three liveness flags and a
  measured/attempted count, and over this account's data any single verdict it computed would
  fall through to "all clear". The hub file derives no number and renders no badge of its own.
- **The active view is DERIVED from `?tab=`, never held in state.** The `useState` + `[tabParam]`
  effect pattern (which `ReportsLanding` uses) is *broken* by these routes, silently:
  `/govern/operations/executive?tab=fleet` redirects to the operator workspace, React reuses the
  same `OpsWorkspace` instance so the initializer never re-runs, and `tabParam` never changed so
  the effect never fires. Verified with Playwright before the fix: wrapper rendered `metrics`,
  the tab row was the operator's ten, and **no** tab was highlighted, at a URL saying
  `?tab=fleet`. Deriving removes the class of bug, not just that instance.
- **A `?tab=` naming another workspace's view is re-routed, not swallowed.** A URL that asks for
  a specific panel either gets it or gets sent where it lives.
- **`OpsOverview` is retired** and no longer mounted. The file stays on disk because its source
  gates and its zero-unwired-badge entry in the badge ratchet both read it from the filesystem.
- **Accent colours are config, not a conditional**, written out as full Tailwind literals: operator
  keeps the Ops `border-indigo-600`, assurance keeps the GRC `border-emerald-600`, and executive
  takes a deliberate third accent `border-blue-600`. The one view recoloured is `metrics`.
  A verification harness should read the expected class off `WORKSPACES` rather than assume one.

Measured trap, not caused by this change but preserved by it: the **Agent Telemetry** view leaves
seven AgentCore XHRs in flight, which saturates the browser's six-connection HTTP/1.1 pool, so the
*next* view's lazy module request queues behind them for tens of seconds. Chaining tab clicks
through it therefore measures the connection pool, not the router.

#### AI Ops zone (`AiOpsZone.tsx`, Zone 3)

The zone was renamed "Operations" → "AI Ops" in `ec3813de` **without its content changing**, so it
rendered a Plan/Build/Secure inventory strip (use cases, agent catalogue, guardrails, deployments)
under an Ops heading, and not one link in it reached `/govern/operations`. Its only operational
element was a critical-incident pill gated on `summary.criticalIncidents`, which the aggregator sets
to `null` unconditionally — honest, and therefore permanently invisible. An executive seeing no
alarm concluded there were no incidents.

It now answers **five questions and only five**, over six `/govern/operations` endpoints:

| Block | Renders | Unmeasured state |
|---|---|---|
| Header census | `Mixed (n of 6 measured)` / `Live` / `Connected · 0 of 6` / Pending / Mock, plus `View AI Ops →` | Always a COUNT, never an OR. Pending (not Mock) while all six load — a Mock badge on first paint would flash "nothing is connected" at a connected stack |
| Attention strip | Critical alarms · critical open incidents · agents down · a confirmed on-call gap | Renders nothing. Every clause requires its own payload's `live` AND a strictly positive int, so a degraded source is structurally incapable of raising it |
| Fleet health | `pct_healthy` | `—` + "n of m agents report unknown health" + Not-measured chip. 0% would read as a total outage of a fleet nobody measured |
| Open alarms | `total`, `critical_count`, `high_count` | None by design — a `describe_alarms` count of 0 IS a measurement |
| Open incidents | rows with `status !== 'Resolved'` | None by design, but a zero is **slate, never emerald**: a store never written to is indistinguishable here from a clean estate |
| On-call now | Four arms off `shifts_defined`: covered · `Nobody` (rose) · `Not configured` (slate) · `—` uncountable | Only `shifts_defined > 0` with nobody covering earns rose. `=== 0` is "never configured", not a paging incident |
| SLA compliance | `overall_compliance_pct` | `—` + chip. 0% is the most alarming value in the range and 100% the most flattering; both are wrong for "nothing to comply with" |
| Measurement ledger | Six rows, ALWAYS, with the backend `note` verbatim + a prerequisite sentence | This block exists FOR the unmeasured state and never collapses |
| Reliability & change | `mttr_minutes`, `mttd_minutes`, `cfr_pct`, `change_count_30d` | Em dash + muted, plus an anti-vanishing footer naming what would populate each. MTTR/MTTD are **not graded** — no target for either exists anywhere in the platform, and inventing a band is a fabricated judgment |
| Guardrail & deployment posture | `activeCount` / `failedCount` (+ deployments) | `—` on error or while loading. The old `guardrailError ? 0 : count` painted an API failure as emerald "Active 0" and rose "Failed 0" — a clean bill of health manufactured by an outage |
| AgentCore runtimes | invocations, active/total, invocation-weighted latency, errors + rate, sessions | The mount gate is **gone**; five muted dashes plus the note verbatim. That note is the only thing distinguishing `source="no-data"` from `source="unavailable-fallback"` |

**THE IMPORT SPECIFIER IS LOAD-BEARING.** Every hook comes from `./operations/useOperationsApi`,
named explicitly, because hook names collide across files in that directory — `useSLAs` is defined
in both `useOperationsApi.ts` and `useSLAData.ts`, and `useOpsMetrics` in `useOperationsApi.ts`,
`useIncidents.ts` and `useOpsLiveData.ts`. Two implementations behind one name means the hook NAME
cannot tell you which one you got; the specifier can.

> **RE-MEASURED 2026-11-24, AND THREE OF THIS PARAGRAPH'S FOUR EXAMPLES WERE FALSE.** It read:
> "`useSLAs` in `useSLAData.ts` fabricates eight SLAs claiming 99.97% compliance, `useFleetStatus`
> in `useFleetHealth.ts` returns governance buckets under health field names, `useOpsMetrics` in
> `useIncidents.ts` counts ten hardcoded mock incidents, and 13 hooks in `useOpsLiveData.ts` are
> stubs that sleep and set an empty array without ever calling the API." Checked against the tree:
> `useSLAData.ts` no longer ships `MOCK_SLAS` (its own docstring says "used to ship"),
> `useIncidents.ts` no longer ships `RAW_MOCK_INCIDENTS` ("this file used to carry"),
> `useOpsLiveData.ts` imports and calls `governOperationsApi`, and **`useFleetHealth.ts` does not
> exist**. Every one of those seeded constants was deleted by the work the rest of this README
> documents, and the paragraph kept citing them as live hazards.
>
> The RULE survived the audit; its evidence did not. That asymmetry is the point: a warning whose
> examples have all been fixed reads as an urgent live problem, sends the next reader looking for
> files that are gone, and spends their trust when they find nothing. The collisions above are the
> ones that still exist, verified by grepping for the definitions rather than by remembering them.

**Arithmetic lives in `aiOpsDerive.ts`, not the component.** vitest here runs `src/**/*.test.ts`
with no jsdom and no RTL, so a component test is impossible — logic that cannot be tested where it
lives has to move. 36 property tests in `src/tests/test_ai_ops_derive.test.ts` pin the invariants,
including the two that matter most: `opsAlarm()` is false for every payload whose `live` flags are
all false, and appending any number of `invocations: 0` rows never changes
`weightedAvgLatencyMs()`. The backend half is pinned by
`backend/tests/test_govern_operations_ai_ops_census.py` (13 tests), which asserts each null
alongside its measured-zero twin — an all-UNKNOWN fleet gives `pct_healthy is None` while an
all-DOWN fleet gives a measured `0.0`.

**Latency was understated, not just unlabelled.** The old tile divided the sum of `avg_latency_ms`
by `by_agent.length`, counting idle runtimes. Measured on the live account: unweighted **9,471ms**
vs invocation-weighted **11,924ms** across 29 runtimes — a 26% understatement with every runtime
having traffic, and worse as idle ones accumulate (`list_metrics` surfaces a ~14-day existence
window while `get_metric_data` queries 7 days and defaults an empty result to `0.0`).

> **Corrected 2026-09-27.** An earlier revision of this paragraph said 14,373ms and 52%, and the
> commit message on the zone rebuild reports the error tile as "47 of 73 invocations failed (64%)".
> Both were computed from a **double-counted** feed. `AWS/Bedrock-AgentCore` publishes each runtime
> metric under two dimension sets — `Name|Operation|Resource` (29 series) and
> `ComputeType|Name|Operation|Resource` (16 series) — and the collector's filter only tested
> `"Name" not in dims`, so both passed and both were summed into the same runtime bucket. Verified
> against live CloudWatch: the true 7-day totals are **44 invocations / 31 errors (70.5%)**, and the
> weighted latency is 11,924ms. The unweighted figure is unaffected because dedup changes the
> invocation counts, not the runtime set.
>
> The more useful fact underneath it: `SystemErrors` is a **measured 0** and `UserErrors` is all 31,
> so every failure is caller-side. `1 - Errors/Invocations` must never be published as platform
> availability — it would blame AVA's infrastructure for an integration fault.

**Declared residual, not closed here.** `useGovernanceAggregator`'s `Promise.allSettled`
(`:474`) copies only fulfilled values and never reaches the `catch` that sets `error`, so a single
rejected `deploymentsApi.list()` still yields a measured-looking `0` rather than a dash in the
deployment tiles. Closing it needs per-source status in the aggregator itself.

**Deleted from this zone, with new homes:** the compact pill bar (three of its five counts restated
the card beneath from the identical expression; `totalAgents` summed a shipped deployable-agent
registry and double-counted deployments) → nowhere, the Activity zone's module map already routes
there. The External Agents card → `/govern/agents`, which owns the connector matrix; its
`awsAgentCell` printed a literal `12` whenever no multi-cloud connector was live — the normal
state at 0 of 6 connected — **discarding a live measured Bedrock count the component already held**.
The Trust Stack card → `/govern/trust-stack`, which stamps "derived" vs "baseline" under each
number; the Command Center copy read `.score` and discarded `.live`/`.basis`, rendering the
constants 80/85/65 as measured percentages with filled bars.

### Audit & Incidents persona workspaces (`AuditIncidents.tsx`)

Same shape as the AI Ops hub above, same accent vocabulary (operator indigo, assurance emerald,
executive blue), for the same reason: the page was ONE URL whose own view switcher sat at
**y=2640px** in a 4250px scroll container against a 1000px viewport, and 28 API requests fired
on a single arrival because four panels mounted unconditionally above the switcher.

| Route | Persona | Views |
|---|---|---|
| `/govern/audit` | none — a zero-fetch chooser | three workspace cards, the executive latency contract, and pointers to the adjacent AI Ops surfaces |
| `/govern/audit/operator` | "I work the trail" | **Record** trail · **Review** candidates · ai-activity · **Measure** metrics |
| `/govern/audit/assurance` | "I have to evidence it" | **Controls** posture · conformance · **Trail** traces · policy · **Coverage** evidence · ct-lake |
| `/govern/audit/executive` | "I need the state of it" | trail · readiness — **sub-second reads only** |

The three standalone AGENTSEC05 routes (`/govern/audit/posture`, `/conformance`, `/traces`) are
retained alongside their new homes as Assurance tabs, because they are linked from elsewhere.
Workspace paths are LITERAL in `App.tsx`, never `/govern/audit/:workspace`, which would shadow
those three.

**The executive workspace is an admission ledger, not a judgement call.** `EXECUTIVE_RULINGS`
carries ONE ROW PER SURFACE — admitted or not, each with a measured figure, the endpoint it is
about (`reads`, `null` for a zero-fetch view) and the method behind the figure. A gate pairs
`executiveAdmissions()` against `auditViewsOf('executive')` in both directions, so a surface
cannot be promoted onto the leadership page without a ruling that admits it, nor admitted
without being mounted. Measured 2026-10-27:

| Surface | Read | Measured | Ruling |
|---|---|---|---|
| Audit Trail | `govern/audit/events/feed` | 27ms – 516ms over 17 reads | **admitted** |
| Executive Readiness | *reads nothing* | no read at all | **admitted** |
| Incident Metrics | `govern/operations/incidents` | 4.180s cold, then 0.036s | excluded |
| Candidate Incidents / AI Service Activity | `govern/trail/ai-activity` | 4.405s worst of 3 cold reads | excluded |
| AGENTSEC05 Conformance | `govern/audit/conformance` | 4.395s worst of 5 reads | excluded |
| Agent Trace Explorer | `govern/agentcore/traces` | 7.797s then 5.803s | excluded |
| Policy Decisions | `policies/observability/events` | 11.450s, then 2.721s / 1.860s | excluded |
| Non-Repudiation Posture | `govern/audit/posture` | 11.914s cold, then 0.025s – 0.065s | excluded |
| Evidence | `govern/data-sources/status` | 56.8s and 93.9s in the pre-warmer's own log | excluded |
| Activity Denominators | `govern/ctlake/ai-activity` | 2.5s under sweep — and it is BILLED | excluded |

**THE SUBSTRATE CHANGED MID-MEASUREMENT.** The backend container was recreated at ~15:5x on
2026-10-27 with `_TTL_FLEET` raised 60s -> 600s (verified live in the container, not inferred
from the commit) — a TTL that had been shorter than its own 66.6s fill time, so
`operations/fleet/status` was permanently cold and was the dominant threadpool cost on every
Govern page. Several endpoints re-measured faster afterwards, so **every ruling carries both
readings and names the process it came from.** The one row the change invalidated is
`metrics` — 4.180s became 0.158s — and it is kept excluded on the STRUCTURAL ground, explicitly
not on the superseded number: a 30s TTL cannot be held hot by a 150s sweep, so it is cold on
most arrivals by design, and the surface makes two reads whose costs add. **Measuring its
post-change cold fill is the legitimate way to re-rule it; nobody has.** `traces` and `policy`
were re-measured after the recreate and are still multi-second on BOTH reads (3.286s / 2.756s
and 2.327s / 1.800s), so those exclusions depend on none of this.

Two rules decide almost every row, and both are worth stating because they overturned an
earlier reading of the same endpoints:

- **A pre-warmed read is not a sub-second read; it is a read that is USUALLY fast.** An
  external curl of `govern/audit/posture` answers in 25-50ms and reads as the cheapest surface
  in the module. That is an artefact of in-container pre-warming, and the pre-warmer is not
  winning its TTL race: on 2026-10-27 it logged `cycle 334s (sweep 184.1s + interval 150s) >=
  the 300s TTL floor` at ERROR ("cold for 34s of every cycle"), two further sweeps at `thin`
  (97% and 82%), and named `govern/audit/posture` its slowest member at 62.5s. A host curl then
  returned **11.914s** cold. Do NOT shorten the interval or any TTL to make a row qualify —
  that was rejected deliberately (≈50% more concurrent pressure on Bedrock / CloudWatch / Cost
  Explorer, and a real `ThrottlingException` has been seen on this account).
- **A cold figure is not automatically disqualifying either.** `audit/events/feed` is ABSENT
  from the pre-warm plan, so every observation of it is a true cold read with no warm entry to
  see through — which is exactly why it is the one surface that qualifies unconditionally.
  `govern/audit/conformance` shares posture's `audit:posture:measure` cache entry
  (`get_conformance()` calls `_measure()`), verified in the backend rather than inferred, so it
  is as warm as posture is and no warmer.

- **Three buckets, never two.** `executiveAdmissions()` returns `admittedReads` /
  `admittedNoRead` / `excluded`, and `admittedReads + admittedNoRead + excluded === total`. The
  first rendered version said "2 are admitted", which reads as "two surfaces are fast enough"
  when only ONE is — the other is the ledger, admitted because it fetches nothing. One number
  there inflated the honest answer by 100%.
- **The ledger is a TAB, not a notice about a missing page.** A previous version of this
  module stated the executive workspace's absence on the chooser and argued for it from the
  cold figures above. That verdict is gone; the ledger it was built around is now
  `/govern/audit/executive?tab=readiness`, where the reader who cares is standing. A gate
  forbids the retracted wording in the source — comments included — because a correction that
  lands in one place gets re-introduced from another.
- **The `readiness` view issues ZERO fetches**, and a gate reads the component body to hold
  that: no `useEffect`, no `fetch(`, no `Api.`. It is the only view on a workspace with a
  latency contract that is not measured against it, which is only sound while it reads nothing.
- **It renders NO liveness badge, deliberately.** The figures are real measurements but they
  are *recorded* ones, not a read taken at render time. `LiveDataBadge` would claim the page
  just measured them; `MockDataBadge` would call real measurements seeded; `PendingDataBadge`
  describes a read in flight and there is no read. So the view states its provenance and its
  date in prose — the same choice `EvidenceView` makes for its structurally-unmeasurable
  sections.
- **`trail` is mounted in TWO workspaces** (operator and executive) with ONE canonical home.
  `workspace: 'operator'` is the routing authority, so a bare `/govern/audit?tab=trail` lands
  on the operator workspace — the filterable, searchable, drill-into-a-row view is an
  operator's. Same pattern as AI Ops' `oncall` / `changes` / `attribution`. The dual-mount set
  is PINNED in the gate, so a view that silently acquires a second mount is still a failure.
- **Gates**: `tests/test_audit_workspaces_and_feed_verdict.test.ts` (46 tests). Eleven
  mutations were run against it and all eleven were killed, each with the mutation asserted
  applied by md5 before/after plus a positive marker check.

### Trust Stack
- **Purpose**: Deep dive into the 3-layer governance maturity model: Foundation, Production, Scale. Shows AWS services, key controls, and 3 Lines of Defense activities.
- **Key Features**:
  - Interactive layer exploration (Foundation/Production/Scale)
  - AWS service mapping per layer
  - 3 Lines of Defense activity tracking
  - Control coverage visualization
- **Live Data**: AWS Config compliance status
- **Route**: `/govern/trust-stack`

### Agent Registry
- **Purpose**: Centralized inventory of all AI agents, tools, MCP servers, capabilities, and permissions across AWS, Azure, GCP, and SaaS platforms.
- **Key Features**:
  - Multi-cloud agent discovery
  - Tool and MCP server inventory
  - Permission tracking per agent
  - Provider filtering (AWS Bedrock, Azure AI, GCP Vertex, ServiceNow, Salesforce)
- **Live Data**: AVA frontier agents API, AWS Bedrock agent inventory, resource-tag governance evidence
  (`GET /governance/resource-tags`), AWS Cost Explorer (AWS provider cost)
- **KPI scoping (Wave-4)**: demo and external agents are excluded from the 7 headline KPIs whenever live data
  is present, so the executive numbers no longer count seeded rows. The table below stays deliberately
  blended, with a per-row `Demo` marker, and the filter chips are computed over the rendered set separately so
  chip counts always match the rows they filter. Total Agents 53 → **36**, In Production 48 → **36**, Open
  Incidents 2 → **0**.
- **Governance status from real evidence (Wave-4)**: `governanceStatus` used to be forced to `review_needed`
  for every live agent, which made the column worthless. It is now derived from real resource-tag evidence on
  an explicit precedence — authored status, then open incident, then `governed && has_owner`, then `unknown` —
  and **33 of 36** agents join the tag scan. Compliant 6 → **10**, Unknown 41 → **3**. The 3 agents that do
  not join are absent from the tag scan entirely, so `unknown` is the honest status rather than a guess.
- **Provider cost (Wave-4)**: AWS provider cost is now measured from Cost Explorer instead of being summed
  from 6 demo rows: **$10,680/mo → $31,972/mo**. The other providers have no connector data and keep a
  `MockDataBadge`.
- **Deliberately absent, not measured**: per-agent cost attribution does **not** exist. Per-agent
  `avgCostPerDay` stays `0` and is badged, because Cost Explorer cannot attribute spend per agent; inventing a
  per-agent split would be exactly the failure mode this module forbids.
  **RETRACTED 2026-11-02 — "without an activated cost-allocation tag" was the stated reason here and it is
  wrong.** An `InvokeModel` call is not a tagged resource, so there is no tag to activate: 100% of 30 days of
  Bedrock spend lands in the *empty-tag* group under `agent`, under `project` and under
  `agentcore:project-name`, and the `agent` key is not present in `ListCostAllocationTags` at all. The real
  path is APPLICATION-type inference profiles **plus traffic flowing through their ARNs** — see "Attribution:
  why per-agent cost is pro-rata" below, and read
  `GET /govern/agentcore/attribution-readiness` for the measured state. Three further fields are now disclosed
  as *absent* rather than measured: the live mapper hardcodes
  `scopeLevel: 3`, `incidents: 0` and `owner: 'AWS Account'`, so "High-Scope 36/36", "0 open incidents" and
  "0 ownerless" are constants, not measurements. Per-agent enrichment is a Batch 3 item.
- **Real AWS agent descriptions wired in; the "guardrail is free" claim was wrong (2026-09-08)**: both
  discovery calls already return the agent's own description at no extra API cost
  (`ListAgents` → `agentSummaries[].description`, `ListAgentRuntimes` → `agentRuntimes[].description`), and
  `discoveredAgentToAgent` was discarding it in favour of a sentence the mapper wrote itself — every classic
  agent read **"AWS Bedrock Agent (live)"**, which describes the platform, not the agent, while looking like
  recorded metadata. `DiscoveredAgent.description` now carries it through verbatim; measured on the reference
  account **13 of 36** agents have one (5 of 7 Bedrock Agents, 8 of 29 AgentCore runtimes — of those 8, 5 are
  auto-generated `"AgentCore Runtime: <name>"`, passed through anyway because what AWS holds is the accurate
  answer). Agents with none now read "No description recorded on this …" rather than the invented sentence.
  **Correcting the deep-audit's #19**: it lists `guardrailConfiguration` as another free field from
  `ListAgents`. It is not returned at all — **0 of 7** summaries carried it when measured. An agent's
  guardrail binding needs a per-agent `GetAgent` call, so it is not zero-cost and is deliberately not
  surfaced. #19 is a duo, not a trio.
  Also corrected in the same mapper: `businessPurpose` was `"Discovered from Bedrock AgentCore in the
  connected account"` — provenance, not a purpose — and the drawer renders it under a **Business Purpose**
  heading, so it answered a question nobody had answered. It now states the absence; the provenance it
  carried is already on screen via the Live badge and the framework field.
- **The whole account's invocation total was shown on every agent row (2026-09-08)**:
  `modelMetricsByKeyword` carried a `map.set('bedrock', { invocations: total_invocations })` entry, commented
  as a "whole-fleet fallback for agents with no specific model". But every live discovered agent is mapped
  with `model: 'bedrock'` (`discoveredAgentToAgent`), so that fallback put the **entire account's**
  invocation count into the per-agent Invocations column of each one. With 36 discovered agents and only 3
  emitting real AgentCore telemetry, **33 rows all read 6,918** — the same figure repeated down a per-agent
  column, which reads as a measurement. The tooltip mislabelled it a second way, calling a cross-model fleet
  total "invocations for the bedrock model". The entry is removed, so those agents fall through to the
  "not measured" marker the cell already had (classic Bedrock Agents publish nothing to
  `AWS/Bedrock-AgentCore`), and the remaining model-level tooltip now says explicitly that it is not the
  agent's own figure. Verified on the running app: 0 rows show 6,918; the 3 agents with real telemetry show
  46 / 14 / 12 labelled `per-agent`; the rest show `—`. Per-keyword model entries are kept — those are a real
  model-level figure for an agent pinned to a specific model, and the cell labels them `~<model>`.
- **Hero KPI row layout (2026-09-08)**: the seven headline KPIs sat in a `lg:grid-cols-6` grid, so one card
  wrapped onto a second row, and each card's provenance badge shared the label row (`flex items-center
  gap-1.5`) — which forced "Total Agents", "In Production" and "Review Needed" to wrap mid-label. Now
  `lg:grid-cols-7` with the badge moved to the foot of the card under `mt-auto`, so badges bottom-align
  across the row even though the `sub` strings wrap to different heights. Same treatment applied to the two
  badge-carrying cards in the Providers tab, where the inline badge was breaking "AWS Monthly Cost" across
  two lines.
- **Agent 360 drawer was dead for every live agent (2026-09-08)**: `AgentDrawer` ignored the row it was
  opened from and re-looked-up the agent with `getAgentById(agentId)`, which searches the seeded
  `AGENT_REGISTRY` array only — not even `EXTERNAL_AGENTS`. Live ids are `live-`/`frontier-` prefixed and
  exist in no seeded array, so the lookup returned `undefined`, `open={!!agent}` was `false`, and clicking
  any of the **36 live rows out of 53** did nothing: no drawer, no error, no explanation. The 17 demo rows
  opened normally, which is why it read as working. The registry now resolves the row from `allAgents` (the
  same list the table renders) and passes it in, so anything clickable opens.
  Fixing only the lookup would have been worse than the dead click, because the live mappers fill what AWS
  cannot attribute per agent with placeholder constants that the panel rendered as fact: `scopeLevel: 3`
  became a prominent **L3 Supervised** autonomy classification, `approvalState: 'approved'` an emerald
  **Approved** governance chip, `rateLimit: { rpm: 100, tpm: 50000 }` an invented throttle, all-zero
  `metrics` a **0 invocations / 0% errors / 0ms / $0** agent — with `errorRate: 0` painted *emerald* by the
  `< 2%` tone rule — and `incidents: { count90d: 0 }` a verified-clean **"0 in last 90 days"**. Each is now
  gated on `isDemo === false` and renders `—` or a note saying what is missing and why.
  Three sections that were hidden when empty (Reliability, Alignment Drift, OWASP Agentic Threats) now render
  an explicit unmeasured note for live agents: a hidden reliability panel reads as an agent nobody has had
  trouble with. The threat profile is **suppressed rather than shown** for live agents because every input to
  `deriveAgentThreatProfile` — autonomy scope, tool inventory, data access, A2A edges, guardrail binding — is a
  placeholder or an empty array, so the derived profile would assess the placeholders, not the agent.
  A stale `?agent=` id now renders an explicit "Agent not found" panel instead of silently doing nothing.
  Verified in a browser on all three paths: a live row (all fields gated), a demo row (unchanged — L3
  Supervised, 45,200 invocations, 3 tools, A2A callee name, reliability and threats all still render, zero
  unmeasured notes leaked), and a nonexistent id.
- **Route**: `/govern/agents`
- **Core Pillar**: See It

### Agentic Fleet
- **Purpose**: Fleet-wide governance and KPIs across your entire agent ecosystem. Monitor health, performance, and compliance status for all deployed agents.
- **Key Features**:
  - Fleet health dashboard (agent count, healthy %, alerts)
  - Performance metrics by agent
  - Compliance status aggregation
  - Scale view for large fleets (10k+ agents)
- **Live Data**: AVA deployments API, AWS CloudWatch agent metrics, the resource-tag coverage scan
  (`GET /governance/resource-tags`), and live Bedrock guardrail telemetry
- **Posture pillars are real ratios (Wave-4)**: the `registry` and `access` maturity pillars were **saturated
  formulas** under a Live badge that named them — registry pinned at 90% for any fleet of 20 agents or more,
  access at 100% for 4 or more guardrails — so neither could move with the fleet no matter what changed. Both
  are now coverage ratios over the scanned AI estate: registry 90% → **49%** (29/59 resources carry a
  governance tag) and access 100% → **25%** (15/59 carry a scope tag). `security` was already a real ratio
  (implemented/total controls). The badge strings are derived from the pillar key sets rather than hardcoded,
  so the Live badge can only name pillars that are genuinely live and cannot desync from the lists after a
  change.
  - **Only three of the five pillars are measurements.** `visualization` and `interoperability` remain
    **boolean gates that emit arbitrary magic numbers** — `useCases.length > 0 ? 80 : 40` and
    `guardrailsActive > 0 ? 70 : 30`. The inputs are real counts, but 80/40 and 70/30 are invented scale
    points, so a change from 30 to 70 records only that a count crossed zero, not that interoperability
    improved by 40 points. Both are excluded from `livePillars` and declared through
    `illustrativePillars={['visualization', 'interoperability']}`, and the headline posture `score` is the
    real control ratio rather than an average across all five — so the arbitrary values never leak into a
    Live-badged figure. Converting them to genuine ratios needs a denominator neither currently has.
- **One guardrail vocabulary (Wave-4)**: the page used to report "0 guardrails" and "7 healthy" at the same
  time. `guardrailsApi.list()` returns AVA-managed guardrail *templates* (currently empty) while guardrail
  *telemetry* reports 7 READY Bedrock guardrails, and three surfaces read the wrong one — including
  `AgentChainVisualization`, which rendered chains as **"unprotected"** despite 7 live guardrails. Every
  user-facing "guardrails" figure now uses the telemetry count; the template list is relabelled
  "AVA-Managed Templates" and its counters "template calls", so the two are no longer mistaken for each other.
- **Route**: `/govern/fleet`
- **Core Pillar**: See It

### Model Management
- **Purpose**: Model registry, lifecycle management, evaluations, monitoring, and LLM-specific quality patterns. Track risk tiers, validation status, and cost per model.
- **Key Features**:
  - Live Bedrock model catalog
  - Model lifecycle stages (development, staging, production, deprecated)
  - Risk tier classification (1-4)
  - Model evaluations and benchmarks
  - Cost-per-model tracking
  - **LLM Monitoring Patterns** (NEW): Guidance for LLM output quality monitoring
  - **Model Lineage** (NEW): Live SageMaker ML Lineage graph (artifacts, contexts, associations) — ~31 entities from a seeded training->model->endpoint pipeline
  - **Data Quality Drift** (NEW): Live SageMaker Model Monitor DATA_QUALITY drift read from S3 via an on-demand analyzer (Model Monitor scheduling is in AWS maintenance mode)
  - **Availability & Routing** (NEW): Foundation-model availability plus live cross-region inference profiles and intelligent prompt routers
  - **RAG Evaluations** (NEW): Live Bedrock RAG (Knowledge Base) evaluation jobs with real per-metric mean scores from S3
- **Tabs**: Catalog, Operations (includes LLM Patterns sub-tab), Evaluations, Availability & Routing, Lifecycle, Cost
- **Live Data**: AWS Bedrock `ListFoundationModels`, CloudWatch model metrics, Cost Explorer, Bedrock Guardrails, SageMaker ML Lineage (`ListArtifacts`/`ListContexts`/`ListAssociations`, live source `sagemaker-lineage`, ~31 entities from a seeded pipeline); SageMaker Model Monitor data-quality drift (`governSageMakerApi.modelMonitor()`, `GET /govern/sagemaker/model-monitor`, on-demand analyzer reading baseline constraints + monitor-results from S3); Bedrock inference profiles (`governModelsApi.inferenceProfiles()`, `bedrock-list-inference-profiles`) and prompt routers (`governModelsApi.promptRouters()`, `bedrock-list-prompt-routers`); Bedrock RAG evaluation jobs and S3-parsed scores (`governEvalsApi.jobs()`/`scores()`)
- **Partial Live**: Model catalog, runtime metrics, guardrails, SageMaker lineage, inference profiles, and prompt routers are live; risk tiers and attestation are illustrative. RAG evaluations are live at the job + per-metric-mean level (real `ListEvaluationJobs` filtered to `RagEvaluation`, plus S3 scores), while the per-query RAG "studio" drill-down remains illustrative (Mock) because `scores()` returns aggregated means only; the `ModelEvaluations` embed is unchanged with its sample jobs relabeled illustrative. SageMaker Model Monitor **data-quality drift is now live** via an on-demand analyzer reading baseline vs monitor-results from S3 (Model Monitor *scheduling* is in AWS maintenance mode, so drift comes from the analyzer, not a live schedule); the other model KPIs (safety, hallucination) remain Mock. Clarify SHAP / LIME / Anchor attributions **stay Mock because SageMaker Clarify processing is in AWS maintenance mode** (unavailable to new customers) — a platform block, not a wiring gap; the illustrative SHAP carries an honest note. The previously fabricated ML-SBOM differential-privacy block (DP-SGD/PATE/epsilon-delta) has been removed.
- **Every unmatched catalog model was silently classified Tier 3 (2026-09-08)**: the live-catalog merge in
  `ModelRegistry`, `ModelComparison` and `ModelGovernance` filled governance metadata from a seeded `MODELS`
  match, with literal fallbacks behind an otherwise-correct `catalog?.live` gate — the pattern §9 calls
  "literal fallbacks behind correct gates", which survive review because the `.live` check above them is right.
  `tier: mockMatch?.tier ?? 'Tier 3'` assigned **41 of the 50** rendered models the *most permissive* tier in
  the scheme, rendered emerald and matching the Tier 3 filter as though someone had reviewed the model and
  judged it low risk. `evalScore: ?? 75` asserted an evaluation result for models never evaluated, and 75
  falls in the amber band of the tone rule, so it read as a real middling score. Both are now `null`,
  rendering an **Untiered** chip and `—`.
  The measurable consequence was in the KPI: *Avg Eval Score* divided by the whole catalog while counting each
  unevaluated model as 75, so it read **76** when 41 of the 50 inputs were the constant. It now averages only
  scored models and discloses the denominator: **82, "9 of 50 evaluated"**.
  `ModelComparison`'s **Recommendation** weights eval quality at 40%, so the constant was driving which model
  it recommended; it now ranks only models with a real score and states how many it excluded and why. Also
  fixed there: `status: ?? 'Production'` asserted a lifecycle state for a model that had only ever been listed
  in the catalog (`ModelRegistry` correctly derives that field from real invocation counts).
- **Deprecated-model exposure, and the module's first write action (2026-10-31)**: `models`
  was one of three core modules with **zero** act capability (measured: 6 GET, 0 write).
  It now has one, and it is the only planner in the codebase that needs no configured
  threshold.
  - **The gap the read closed.** `/continuity`'s `substitutability` limb already reported
    the catalog's lifecycle counts — "what has AWS deprecated" — but never looked at usage,
    so eight deprecated models nobody calls and one the fleet depends on produced the same
    `legacy: 8`-shaped answer. Only the second is an outage with a date on it. This repo has
    been bitten by exactly that twice: 13 AgentCore runtimes killed by an MMDSv2
    deprecation, and the whole fleet silently returning canned guidance because it pointed
    at an end-of-life model.
  - **New**: `GET /govern/models/lifecycle-exposure` (`governModelsApi.lifecycleExposure()`)
    joins `bedrock:ListFoundationModels` lifecycle to the `ModelId` dimensions carrying
    `AWS/Bedrock` `Invocations` series. Rendered by `ModelDeprecationExposure.tsx` in the
    **Availability & Routing** tab, directly under the *By Lifecycle* strip it gives meaning
    to.
  - **New**: `POST /govern/models/eol-alarms` (ADMIN, `apply=false` by default) plans one
    CloudWatch alarm per deprecated-and-invoked model. **Threshold is structurally zero** —
    any invocation of a non-ACTIVE model is the finding — so unlike the AI-spend budget, the
    token ceilings and quota pressure, there is no operator figure to hold for and nothing
    is invented.
  - **Measured 2026-10-31, us-east-1, driven live end to end** (`live: true`,
    `bedrock-list-foundation-models + cloudwatch-list-metrics`): catalog 124, **8 LEGACY**,
    5 distinct ModelId dimensions invoked, **0 deprecated-and-invoked**, 0 unresolved, 0
    lifecycle-unreported. The exposure set is genuinely EMPTY, and both denominators ship
    so `0` reads as "checked, nothing exposed" rather than "not checked". A failed catalog
    read returns `live: false` and *NOT ASSESSED*, never a zero — a path that was
    exercised for real when the host lost outbound HTTPS mid-session, and it degraded
    correctly ("exposure is NOT ASSESSED - it is not zero", planner refused to plan
    because the subject set was *unknown* rather than empty). Because production cannot
    reach the non-empty branch, `test_model_lifecycle.py` drives it with a fixture where a
    LEGACY model *is* invoked — 13/13 mutations killed, including "planner returns
    nothing, ever".
  - **AWS publishes real end-of-life DATES, and two are close.** All 8 LEGACY models carry
    one, which is what makes this a dated risk rather than a label. None is currently
    invoked, so exposure stays 0 — but these are the dates the alarm would be defending:

    | Model | End of life | Note |
    |---|---|---|
    | `ai21.jamba-1-5-large-v1:0` | **2026-11-26** | ~26 days out |
    | `ai21.jamba-1-5-mini-v1:0` | **2026-11-26** | ~26 days out |
    | `twelvelabs.marengo-embed-2-7-v1:0` | **2026-11-30** | ~30 days out |
    | `anthropic.claude-opus-4-1-20250805-v1:0` | 2027-01-08 | was a current model recently |
    | `writer.palmyra-x4-v1:0` | 2027-03-09 | |
    | `writer.palmyra-x5-v1:0` | 2027-03-21 | |
    | `twelvelabs.pegasus-1-2-v1:0` | 2027-03-22 | |
    | `anthropic.claude-sonnet-4-5-20250929-v1:0` | 2027-04-08 | was a current model recently |

    Two Anthropic models that were current this year are already LEGACY, which is the
    argument for this being a standing control rather than a one-off audit.
  - **All three dimension shapes resolved live**, which is the evidence the join actually
    ran rather than trivially matching: `arn-tail` for
    `arn:aws:bedrock:…::foundation-model/amazon.titan-embed-text-v2:0`, and
    `geo-prefix-stripped` for the four `us.`-prefixed cross-region profile ids
    (`us.amazon.nova-pro-v1:0`, `us.anthropic.claude-haiku-4-5-…`,
    `us.anthropic.claude-opus-4-8`, `us.anthropic.claude-sonnet-5`). Every row carries the
    rule that resolved it, because a wrong resolution is otherwise invisible in the result.
  - **Resolution is by catalog hit, never assumption.** A `ModelId` dimension arrives in
    three shapes (bare id, `us.`-prefixed cross-region profile, full ARN). Each candidate
    form is tried and the first to hit the catalog wins; a value that hits nothing is
    reported `unresolved` — **not** defaulted to ACTIVE. Alarms name the *metric* dimension,
    not the resolved catalog id, because CloudWatch matches dimension values exactly and an
    alarm on the catalog form would match no series at all.
  - **Deliberately NOT inferred**: "a newer generation exists, so upgrade". The account
    invokes `anthropic.claude-opus-4-8` while `claude-opus-5` and `claude-opus-5-5` sit in
    the same catalog, but AWS publishes no ordering contract over model ids, so ranking them
    means presenting a string comparator's opinion as AWS's. Model *currency* is policy with
    no measured answer; only *lifecycle*, which AWS states outright, is reported.
- **A missing lifecycle was fabricated as ACTIVE in four places (fixed 2026-10-31)**: the
  backend parse read `.get("status", "ACTIVE")` and then **counted that fabrication into the
  `active` figure published under `live: true`**, while
  `_continuity_substitutability` in the same service had it right ("silence is not health").
  The cross-region merge had the string form of the same bug —
  `(m.get("lifecycle") or "ACTIVE") != "ACTIVE"` ranked unknown *equal to* ACTIVE, so a
  region that reported nothing could not displace one that reported ACTIVE. Three frontend
  sites repeated it (`ModelManagement` histogram, `useSecurityHubAIInventory.awsStatus`,
  `LiveModelInventory` row), and in `LiveModelInventory` it rendered a **green "Active"
  badge** for a model whose status nobody had measured.
  `lifecycle` is now `Optional[str]` / `string | null`, with a third bucket
  `lifecycle_unreported` so `active + legacy + unreported == total` holds structurally. All
  three frontend sites route through one shared helper, `modelLifecycleStatus.ts`, which
  exposes `isDeprecated` **and** `isConfirmedActive` as separate predicates precisely
  because `!isDeprecated(x)` is true for an unknown status and using it to drive a green
  badge was the bug. **Live impact was zero** — every model in us-east-1 (124), us-east-2
  (97) and us-west-2 (121) publishes a status — so this was latent, not shipped; recorded
  that way so it is not re-told as a visible outage. Gated by
  `test_govern_models_catalog_honesty.py` (8/8 mutations killed, two of which restore the
  original defects verbatim) and `test_model_lifecycle_status.test.ts` (7/7 killed).
- **The Approve section could not approve, and six of seven sections dead-ended (fixed
  2026-11-04)**: two journey defects, both measured in the running app rather than inferred.
  - **The create path was reachable from no screen.** `ApproveTab` mounted
    `<ModelApprovalPanel />` **with no props**, and that panel scopes every verdict and every
    control to a canonical model id — so `canonicalId` was null, the per-action policy rows,
    the scoped queue and the "Open deploy approval request" control all took their null arms,
    and the page rendered **zero buttons matching `/open deploy approval/`**. The whole
    create / approve / deny path existed in `approvals/ModelApprovalPanel.tsx`, behind a
    two-step confirm, and nothing in the product could reach it: the one approval this estate
    carries was recorded by hand against the API. An assertion in `test_model_tab_ia` was
    **pinning the broken shape** (`toContain('<ModelApprovalPanel />')`), which is how it
    survived review.
  - **The fix reuses `?model=`**, the same URL param the Evaluate and Evidence sections'
    "Inspecting model" pill writes, read off the URL by `ModelWorkspace` and handed down
    **verbatim** (not the pill's `MODELS`-coerced value — a decision is recorded against a
    canonical catalog id). The panel renders the chooser itself over the rows **it already
    reads**, so the chooser costs no extra request, and preselects the model serving the most
    traffic with no approval on record. Measured live through the real derive: preselect
    `anthropic.claude-haiku-4-5-20251001-v1:0`, "**8 of 9 models serving traffic have no
    approval on record**", which equals the backend's own `funnel.in_use_unapproved` — and
    `agreesWithPublished` is returned rather than assumed, because the two are separate
    implementations of one question.
  - **A canonical id resolves EXACTLY** (`resolveSpineSelection`). `matchSpineRow` keys on the
    normalised display name too, and **9 display names are shared by more than one catalog
    row**, so `amazon.nova-pro-v1:0:300k` fuzzy-resolves to `amazon.nova-pro-v1:0` — a picker
    listing one variant and recording a decision against another. An id no row carries
    resolves to **nothing** and the chooser shows an explicit "Choose a model" placeholder,
    which is the `ActOnAgentLink` rule applied here: seeding `<select value>` with an id that
    is not in the option list renders a visually empty picker while everything downstream
    behaves as though a target were chosen.
  - **One onward step per section** (`NEXT_STEPS` in `ModelManagement.tsx`, rendered once by
    `NextStepLink` in the sub-route shell): inventory -> evaluate -> approve -> operate ->
    enforce -> evidence -> overview, in loop order, with the explanation in a `title=` and
    `runtime` the single `null` because it already carries `OverviewViewStrip`. Typed
    `Record<ModelRouteView, NextStep | null>` so a new route cannot be added without naming
    its step, and the target is a `TabTarget` so a sub-tab its tab does not own is a compile
    error. A step carries **no** `?model=`, deliberately: that param holds a canonical id on
    the Overview and the Approve chooser and a `MODELS` id on the Evaluate and Evidence pill,
    and three of the six hops cross between the two. Where a hop does carry one — the tab bar
    copies params — the pill now **says so** instead of silently rendering `MODELS[0]`.
  - **The jargon half of the prose gate was scanning six sub-directories and not the two
    surfaces a reader of this module actually uses.** `approvals/` and `ModelManagement.tsx`
    (a module-root file, so no directory matched it) were both rendering banned vocabulary:
    "List the models at this **rung**" on the Approve header, "across the onboarding
    **spine**" and "**Spine** note:" in the approval panel. Gate widened, strings fixed.
  - Gated by `test_model_journey.test.ts` (34 assertions over the wiring chain, the chooser's
    ordering and tri-states, the step table and the pill disclosure). **32 mutations run, 32
    killed.** Module `<p>` ceilings unchanged: `ModelLoopView` 19, `ModelManagement` 12,
    module total 31.
- **Route**: `/govern/models`
- **Sections** (seven, in lifecycle order, each a literal sub-route — supersedes the "Tabs"
  line above, which still named the pre-2026-11-03 bar): Overview (`/govern/models`, with
  Runtime & cost at `/govern/models/runtime`), Inventory, Evaluate, Approve, Operate,
  Enforce, Evidence. Every pre-rename `?tab=` id still resolves via `TAB_ALIASES`.
- **Core Pillar**: See It

### LLM Monitoring Patterns (Model Management sub-tab)
- **Purpose**: Guidance for monitoring LLM output quality. Traditional ML monitoring (Model Monitor) doesn't transfer to LLM use cases.
- **Key Features**:
  - 8 quality dimensions: groundedness, relevance, coherence, harmful_rate, refusal_rate, latency_p99, tokens_per_response, citation_accuracy
  - Live status from existing Bedrock Guardrails (7 READY in this account per live guardrail telemetry; the
    AVA-managed template list is a different, currently empty, source — see Agentic Fleet)
  - Current metric values from CloudWatch (AWS/Bedrock namespace)
  - CloudWatch dashboard deployment (one-click)
  - CloudWatch alarm creation for quality thresholds
  - Educational content: 5 tabs covering Overview, Metrics, CloudWatch Setup, Alarms, Best Practices
- **Live Data**: AWS Bedrock Guardrails, CloudWatch AWS/Bedrock metrics, live `AVA/LLMQuality` derived metrics
- **Custom Metrics Namespace**: `AVA/LLMQuality` — now populated **live** by a backend background producer (`core/llm_quality_producer.py`, started at app startup, interval `GOVERN_LLM_QUALITY_INTERVAL`, default 300s) that derives quality signals from live telemetry (guardrails + invocation logs + Bedrock evals) and publishes them, flipping the AI Quality dashboard (`AIQualityMonitor`) from Mock to Live. The metrics are a governance-grade **derived proxy**, not a direct per-response measurement: harmful_rate (guardrail `ContentPolicy`), groundedness (guardrail `ContextualGrounding` or Bedrock eval scores when present), refusal_rate + tokens_per_response (invocation-safety); latency is sourced by the read path from `AWS/Bedrock`. Eval-quality dimensions are skipped when completed jobs lack those metrics, and each dimension is published only when its underlying signal is genuinely live that cycle. Publish plumbing (`POST /govern/llm-quality/metrics`) is unchanged.
- **Route**: `/govern/models` → Operations tab → LLM Patterns sub-tab

### Shadow AI
- **Purpose**: Discover unapproved agents, models, tools, and API keys before they become incidents. Track governed-vs-shadow coverage.
- **Key Features**:
  - Unapproved user detection
  - Unknown tool discovery
  - Unapproved model detection
  - Coverage tracking (governed vs shadow)
  - Onboarding workflow for discovered assets
- **Live Data**: AVA developer AI API over AWS CloudTrail plus Bedrock model-invocation logs (source
  `cloudtrail+bedrock-invocation-logs`) — the same measured token/cost pipeline described under Developer AI
  Usage, so the two surfaces cannot disagree about what a shadow identity consumed
- **Top offenders are now actually the top offenders (Wave-4)**: `unapproved_users` was assembled in insertion
  order and then truncated at 20, so the heaviest identities were the ones most likely to be dropped from a
  list presented as "top offenders". The list is now weight-sorted **before** truncation.
- **Measured, not assumed (Wave-4)**: per-identity token counts come from Bedrock invocation logs (they were a
  hardcoded `+= 1000`) and per-model cost from measured tokens times per-model rates (it was a flat `$0.01`
  per call). An unrated model now returns `null` and is named in the response `note` instead of being priced
  at a neighbouring tier.
- **Route**: `/govern/shadow-ai`

### Risk Management
- **Purpose**: Complete risk register with heatmaps, assessments, controls library, and issue tracking. Aligned to NIST AI RMF and SR 26-2.
- **Key Features**:
  - Risk register with 10 categories
  - Interactive risk heatmap (likelihood x impact)
  - Controls library (25+ controls)
  - Issue tracking and remediation
  - Third-party risk management (TPRM tab)
  - HRAIS assessment integration
  - **Vendor IAM Access** (NEW): Real IAM permissions audit for AI vendors (`risk/VendorIAMAccess.tsx`)
  - **AWS Security Posture + Inspector2 Vulnerabilities** (NEW): live GuardDuty / Macie / Inspector / IAM Access Analyzer rollup with an Inspector2 CVE detail panel (`risk/SecurityPostureCard.tsx`, on the Dashboard + Real-Time Monitoring views)
- **Live Data**: AWS Security Hub findings, AVA use case risks, IAM + IAM Access Analyzer vendor access (`governIamApi.vendorAccess` → `GET /govern/iam/vendor-access/{vendor_id}`), AWS security posture + Inspector2 vulnerabilities (`governSecurityApi.posture()` / `governSecurityApi.vulnerabilities()` → `GET /govern/security/vulnerabilities`, source `inspector2`: ~100 findings [5 CRITICAL / 33 HIGH], ~180 covered resources, real CVEs + fix-availability)
- **Partial Live**: Security findings, vendor IAM access, and Inspector2 vulnerabilities are live; controls and issues are illustrative
- **Data-honesty fix**: IAM Access Analyzer severity now uses the v1 `ListFindings` API so the `isPublic` flag is available — public external-access findings are correctly classified HIGH instead of always MEDIUM
- **Concentration risk is per-model attribution (Wave-4)**: the concentration calculation assigned a provider's
  entire model footprint to *every* capability, multi-counting any vendor that spans capabilities and inflating
  every denominator. Attribution is now per model from the catalog's real `output_modalities`, which corrects
  the capability denominators: llm 128 → **91**, embeddings 48 → **15**. A fabricated `infrastructure` bucket
  was deleted — it reported Amazon at "83% critical" for a modality that does not exist. The single fake alert
  ("AWS 100%") became two real ones, the strongest being **Stability AI supplying 93% of image models
  (13 of 14)**, and a `MIN_POPULATION_FOR_SEVERITY = 10` floor stops a 6-of-6 demo row from scoring
  "100% critical" off a population too small to mean anything.
- **No invented inventory on the error path (Wave-4)**: when the model catalog call failed, the concentration
  card used to invent 5 models (`Anthropic: 3`, `Amazon: 2`) — the exact defect class this audit exists to
  remove, hiding in an error path where it would only ever be seen during an outage. It now renders an
  explicit "Model catalog unavailable" state.
- **Route**: `/govern/risk`

### AI Safety
- **Purpose**: Capability safety and assurance for autonomous AI. Organized on AWS's 8 Responsible-AI dimensions.
- **Key Features**:
  - RAI Coverage Rubric (8 dimensions: Fairness, Explainability, Privacy/Security, Safety, Controllability, Veracity/Robustness, Governance, Transparency)
  - Frontier capability thresholds
  - MAESTRO threat modeling
  - Safety cases documentation
  - Incident management
  - Red-team evaluation pipeline
- **Sub-routes**:
  - `/govern/safety/capabilities` - Frontier Thresholds
  - `/govern/safety/threat-modeling` - MAESTRO
  - `/govern/safety/safety-cases` - Safety Cases
  - `/govern/safety/incidents` - **retired**, redirects to `/govern/operations/operator?tab=incidents`. The Safety-local incident surface was a second incident domain model (its own `critical/high/medium/near-miss` severities and `detected→triaging→mitigating→resolved→reported` lifecycle, over fixtures rather than the operations store). One domain model now; the EU AI Act Article 73 obligation migrated with it to `govern/euAiActArticle73.ts` + `operations/IncidentManagement.tsx`'s `Article73Panel`.
  - `/govern/safety/evals` - Safety Evaluations
  - `/govern/safety/redteam-pipeline` - Red Team Pipeline
  - `/govern/safety/runtime` - Runtime Safety Controls
- **Live Data**: Agent registry guardrail coverage, incident counts
- **Route**: `/govern/safety`

### Prompt Governance
- **Purpose**: Full prompt compliance pipeline: pre-invocation analysis, guardrail enforcement, grounding verification, reasoning trace analysis, and policy violation mapping.
- **Key Features**:
  - Pre-invocation PII/PHI/PCI detection
  - Guardrail enforcement monitoring
  - Grounding verification (RAG hallucination detection)
  - Reasoning trace analysis
  - Policy violation mapping to frameworks
  - **Per-Invocation Telemetry** (NEW): Metadata-only per-invocation table (`LivePromptTelemetry.tsx`) rendered below the aggregates
- **Live Data**: AWS Bedrock Guardrails, CloudWatch guardrail metrics, Bedrock model-invocation logs via CloudWatch Logs Insights (`GET /govern/invocation-safety/invocations`, live source `bedrock-invocation-logs`)
- **Data Honesty**: The per-invocation feed returns metadata only (timestamp, model, operation, stop reason, token counts, guardrail action) and never prompt or response content, by design
- **An outage was labelled `source="mock"` (2026-09-08)**: the per-invocation path reported `source="mock"`
  on both of its degraded branches — invocation logging not enabled, and CloudWatch Logs unreachable or
  `logs:StartQuery` denied — but those responses carry **zero records**. Calling an empty payload "mock"
  claims there is illustrative data to look at when the truth is that nothing could be read; the aggregate
  path 15 lines above already used a reason-shaped `source="unavailable-fallback"` for the same class of
  condition. Now `logging-disabled` and `unavailable-fallback` respectively, with the merged route reporting
  `unavailable-fallback` instead of `mock` (per-region reasons stay in `note` / `regions`).
  Verified by driving both branches in-process: each returns `records=0`, which is what made "mock" wrong.
  The live path is unaffected — this account returns 100 records under
  `bedrock-invocation-logs (1 region(s))`.
  **Deliberately not changed**: `govern_aidlc_service`, `govern_iam_service` and `govern_policy_drift_service`
  also use `source="mock"`, but each returns a genuinely populated illustrative payload, so the label is
  accurate there. The distinction to preserve is *empty vs illustrative*, not *live vs not-live*.
- **Route**: `/govern/prompt-governance`
- **Core Pillar**: Govern It

### Citizen Developer AI (EUC)
- **Route**: `/govern/euc` — a real page (`EucLanding.tsx`), no longer a tab of the AI Ops hub.
  `/govern/agentic-endpoints` is a deprecated alias that redirects to it. Component
  `operations/AgenticEndpoints.tsx`; hook `useEucInventory` in `operations/useOperationsApi.ts`.
- **Why it left the AI Ops hub**: it governs a different POPULATION — employee laptops, VDI and
  phones, not Bedrock AgentCore runtimes — so nothing on it answers an operator, auditor or
  executive question about the agent fleet. Both routes previously `Navigate`d to
  `/govern/operations?tab=agentic-endpoints`: two URLs naming two different populations, one
  destination. There is no second surface (`AgenticEndpoints.tsx` is the only component either
  route has ever rendered, and `FleetHealth.tsx` contains zero occurrences of "endpoint"), so the
  fix collapses the pair onto the name that matches the population rather than inventing a page.
- **The component file deliberately stays in `operations/`**: the badge gate in
  `tests/test_ops_live_badges_are_wired.test.ts` enumerates that directory with `readdirSync`
  and lists this file in `ENFORCED_AT_ZERO`, i.e. zero tolerance for an unwired
  `LiveDataBadge`. Moving the file would drop it out of the directory scan and the enforcement
  would stop silently — the gate reports on files it *finds*, so an absent file is a pass.
  Re-homing a route does not require re-homing a file, and the gate is worth more than the
  tidier folder.
- **Purpose**: Govern agentic tooling in the hands of people who did not traditionally code —
  Amazon Quick on desktop, Claude Cowork, Copilot — now used for productivity work *and*
  coding assistance. Distinct from **Developer AI Usage** below, which governs engineers.
- **The governable fact**: not "a business user sent an email" but **real automation reaching
  real systems with no repo, no review, no SAST, no CI and no change record in the path**. That
  is a question `/govern/developer-ai` structurally cannot ask — its vocabulary assumes a repo
  exists and asks whether the commit was reviewed.
- **Risk model**: scored by **capability**, never by product name, over 12 capabilities in two
  groups. *Authoring* — `code_authoring`, `automation_authoring`, `agent_publishing`,
  `data_source_binding`. *Device* — `local_exec`, `local_file_read`, `temp_dir_access`,
  `remote_mcp`, `saas_connector`, `mail_send`, `scheduled_autonomy`, `knowledge_index`.
  `local_exec` carries the highest device weight: an arbitrary local process with
  caller-supplied environment variables, on the one path that emits no cloud audit record.
- **Headline metric**: `authoring_without_sdlc_control`. Counts `SdlcProvenance.NONE` **only**,
  kept separate from `unknown`, so a collection gap is never reported as a finding.
- **How the UI keeps `none` and `unknown` apart**: the capability strip renders the authoring
  group first, then device access. Below it the SDLC strip renders all four provenance buckets
  over the `authoring_agents` denominator (never `total_records`), split into a *Measured*
  group — `none` / `partial` / `governed`, solid borders, `none` ringed rose when non-zero —
  and a *Not measured* group holding `unknown` alone, dashed border and a `muted` tile. The
  headline tile shows `authoring_without_sdlc_control`; the uncollected count sits beside it as
  a deliberately non-severe tile. No code path in `AgenticEndpoints.tsx` sums the two.
- **Identity quality is first-class**: `federated` / `inferred` / `unattributable`. Amazon Quick
  yields both `unknown` and fully-federated identities in the same tenant, so attribution
  quality is a field rather than a footnote. `unattributable` records are counted, never folded
  into another user's totals.
- **Live Data**: none by default, **by design**. AVA ships no endpoint agent. The surface
  returns `live=false` with an empty inventory and a note naming what to connect until a
  collector (SSM, Intune, Jamf, EDR) posts to `POST /api/v1/govern/euc/ingest`. There are **no
  seeded rows** — zero agents means nothing was collected, not that the estate is clean.
- **Honesty invariants** (all asserted in `backend/tests/test_govern_euc.py`): `risk_score` is
  `None` not `0` when too little was collected; `pct` is `null` not `0%` when the denominator is
  unknown; `artifacts_authored` is `None` not `0` when uncounted; `PermissionState.UNKNOWN` is
  scored risk-bearing rather than as a denial.
- **Setup guidance**: [`docs/ava-govern-euc-endpoint-telemetry.md`](../../../../docs/ava-govern-euc-endpoint-telemetry.md)
  — tool-agnostic collection contract, SSM reference implementation, and the CloudWatch-agent
  pattern for streaming a redacted digest rather than raw config.

### Developer AI Usage
- **Purpose**: Monitor developer AI tool consumption (tokens, cost), detect spend anomalies and runaway loops, and identify shadow AI usage.
- **Key Features**:
  - Per-user token/cost tracking
  - Spend anomaly detection
  - Runaway loop identification
  - Shadow AI user detection
  - Tool breakdown (Claude Code, Copilot, etc.)
- **Live Data**: AVA developer AI API over AWS CloudTrail plus Bedrock model-invocation logs read with
  CloudWatch Logs Insights (source `cloudtrail+bedrock-invocation-logs`)
- **Measured tokens and cost (Wave-4)**: two fabrications were removed. Per-identity token counts were a
  hardcoded `+= 1000` per event; they now come from real Bedrock invocation-log Logs Insights queries, with the
  log group resolved dynamically from `GetModelInvocationLoggingConfiguration` rather than hardcoded, so the
  query follows the account's actual logging configuration. Per-model cost was a flat `$0.01` per call; it is
  now measured tokens times per-model per-1K rates. Live: 0 events / $0.00 → **2,280 events / $11.38**.
- **The `default` rate was deleted, on purpose (Wave-4)**: a fallback rate silently priced any unrated model at
  the Sonnet tier — `claude-fable-5-1` was mispriced at roughly $3.37 and now prices at **$11.24**. An unrated
  model now returns `null` for cost and is named in the `note`, because a plausible price is worse than an
  admitted gap: the plausible price gets budgeted against.
- **Reconciled against an independent source**: the token sums (input 80,509 / output 235,593) match the
  `/invocation-safety/telemetry` endpoint **exactly**. That endpoint derives its figures independently, so the
  agreement is evidence — unlike the earlier round of this fix, where making four cost views agree with each
  other simply hid that all four ran off the same fabricated token estimate.
- **AI Tool Provenance (`/govern/dev-tools` → Detection, `GET /govern/developer-ai/provenance`)**: defence in
  depth for agentic coding. Two independent classifications per observed caller/tool pair, from evidence only,
  each with an explicit unknown. Classification logic is pure and unit-tested in
  `backend/src/core/ai_tool_provenance.py` (41 tests, mutation-verified).
  - **`call_path`**: `bedrock` (proven by a CloudTrail Bedrock event) · `public_api` (proven by a DNS/proxy match
    on a provider domain) · `unknown`. **`public_api` is unreachable without Route 53 Resolver query logging** —
    the classifier takes DNS evidence as its only route to that value, so it cannot be inferred. The consequence
    is stated in the UI: with no query logging, a tool calling `api.anthropic.com` produces **no record at all**,
    so it is absent from the counts rather than counted as `unknown`. A zero there is not evidence of absence.
  - **`install_provenance`**: `managed` (host under endpoint management; where package inventory exists, the tool
    is in it) · `managed_runtime` (AWS-managed serverless environment — Lambda, Fargate, AgentCore) ·
    `self_installed` (inventory was read for that host and the tool is absent from it) · `unknown_host`.
    `unknown_host` is deliberately **not** `self_installed`: "we cannot see this host" and "hand-installed on a
    host we can see" are different facts. `managed_runtime` exists for the same reason in reverse — filing a
    Lambda under `unknown_host` counts governed infrastructure as a visibility gap.
  - **`tool_class`** separates `coding_tool` from `sdk_caller`. This fixed a live false positive: the previous
    detector took `user_agent.split("/")[0]` and surfaced a production workload's `Boto3/1.42.97` in the
    Local Agent Discovery panel as a **high-risk** local agent. It is now classed as an SDK caller in an AWS
    Lambda runtime and raises nothing.
  - **Coverage denominators ship with every count** and render *above* the findings: managed hosts / known hosts,
    VPCs with DNS logging / VPCs, calls classified / observed, managed hosts with package inventory / managed
    hosts. `pct` is `null` when the denominator is 0 and renders as "no denominator", never 0% — a failing
    control and nothing to control are opposite readings.
  - **`blind_spots` is backend prose rendered verbatim.** One of them defuses the most dangerous single reading
    in the response: a complete endpoint ratio printed beside an unattributed caller. That ratio counts EC2
    instances, and developer machines are not EC2, so 100% is not coverage of the hosts that made the calls.
  - **Measured on the live account**: 52 calls / 1 caller-tool pair over 7 days; `bedrock` 1, `public_api` 0,
    `unknown` 0; endpoint 2/2 hosts (100%), package inventory 2/2, **DNS 0/5 VPCs (0%)**. The `AWS:Application`
    inventory is real (Amazon Linux RPMs, captured same-day), so tool-level install provenance works today
    without new infrastructure — the two managed hosts are servers with no AI tooling on them.
  - **Not built, and deliberately so**: no network egress inference, and nothing that covers a developer laptop
    off the corporate network. That needs an endpoint agent or MDM, and the panel says so instead of implying
    coverage. Next capability jump is Route 53 Resolver query logging, which makes `public_api` real; that needs
    AWS resources created, so it belongs in the IAM template and Terraform, not clicked in.
- **Honest truncation**: CloudTrail lookups now paginate with a real `NextToken` (they were capped at the first
  50 events, which silently understated every per-identity total) under explicit page and time budgets, and
  emit a truncation note when a budget is hit rather than presenting a partial window as a complete one.
- **Route**: `/govern/developer-ai`

### Compliance Center
- **Purpose**: Interactive checklists for regulatory frameworks. Track control status, evidence, and gaps.
- **Key Features**:
  - 15 compliance frameworks / 826 controls — one catalog, reported identically by the rendered
    checklist and by `GET /govern/compliance/posture`, and served as a list by
    `GET /govern/compliance/catalog` (the Governance Assessment wizard's `REGULATORY_FRAMEWORKS` is
    a **different, 11-entry** inventory — only 7 ids appear in both)
  - Interactive control checklists with checkboxes
  - Evidence attachment and links
  - Notes per control
  - Progress tracking with visual indicators
  - Revalidation tracking
  - Attestation management
  - Governance Program Builder (6-phase wizard)
  - **Preventive Controls (SCPs)** (NEW): live AWS Organizations Service Control Policies card
  - **KMS Encryption-at-Rest Evidence** (NEW): live KMS key inventory in the AI Security Controls panel
  - **AWS Config Rules** (NEW): live per-rule AWS Config compliance card in the Security Hub tab (~710 rules)
- **Supported Frameworks**:
  - SR 26-2 (Revised Guidance on Model Risk Management — Federal Reserve, OCC and FDIC)
    <!-- Was "SR 26-2 (NY DFS AI Regulation)". A completely different instrument: the NY
         DFS AI regulation is a New York State insurance/financial-services circular and
         has nothing to do with this interagency federal supervisory letter. Verified
         against the letter; see `sr26Provenance.ts` for the full provenance. -->

  - NIST AI RMF
  - EU AI Act
  - CRI FS AI RMF
  - OSFI E-23
  - ISO 42001
  - OWASP LLM Top 10
  - MITRE ATLAS
  - NAIC AI Systems Evaluation Tool
  - FINOS AIR
  - And more...
- **Live Data**: AWS Config rule compliance; live control evaluation (`governControlsApi.evaluate()` via
  `useControlEvaluation`) overlaid on the framework deep-dive views for OWASP LLM Top 10, FINOS AIR, NAIC AI,
  CRI FS AI RMF, EU AI Act, and OSFI E-23. Controls with an `autoDetectSource` are auto-evaluated from their AWS
  source (per-source `live` gating + latency); NIST AI RMF and MITRE ATLAS remain static/attestation-only.
- **Governance Posture (NEW)**: live AWS Organizations Service Control Policies (`governScpApi.policies()`, `GET /govern/governance/scp`, source `organizations:...`) shown as a "Preventive Controls (SCPs)" card in `ComplianceCenter.tsx`, and a live KMS encryption-at-rest key inventory (`governKmsApi.inventory()`, `GET /govern/governance/kms`, source `kms:...`) in `compliance/AISecurityControlsPanel.tsx` (~20 keys: 10 customer-managed with rotation status, 10 AWS-managed). Both are honest about access limits — the SCP card shows a note when only the AWS-managed `FullAWSAccess` default exists or org access is denied, and the KMS card shows a note when `kms:ListKeys` is not granted.
- **AWS Config Rules (NEW)**: the Security Hub tab's `AwsConfigRulesCard` renders live per-rule AWS Config compliance via `governControlsApi.configRules()` (`GET /govern/controls/config-rules`, source `aws-config`) — ~710 real Config rules bucketed into compliant / non-compliant / not-applicable / insufficient-data with summary tiles; honest note + `MockDataBadge` when Config is off, `config:Describe*` is denied, or no rules exist.
- **Partial Live**: Config compliance (rules + auto-detected controls) is live; framework attestations remain manually managed (their read/write endpoints for `osfi-e23`, `naic-ai`, `colorado-ai-act`, `mitre-atlas`, and `nist-genai-profile` were 404ing and are now registered in the backend)
- **Embedded children dropped their badges (2026-09-08)**: twelve views ran `if (embedded) return body;`
  *before* their `GovernPageLayout badge={...}`, so the badge existed only on the standalone route —
  and for most of them, `ComplianceCenter` rendering them `embedded` is the *only* call site. Because
  `GovernPageLayout` stamps a page-level badge on every Govern page, an unbadged embedded child is not
  neutral: it inherits the header's claim, and `compliancePageBadge` reads
  "Live attestations from the control-plane backend" whenever `apiLive` is true. Each view now hoists its
  badge to a `const badge` and renders it in both modes. Fixed in `NistAiRmfView`, `CriAiRmfView`,
  `EuAiActView`, `FinosAirView`, `Iso42001View`, `MitreAtlasView`, `NaicAiView`, `OsfiE23View`,
  `OwaspLlmView`, `Sr26MappingView`, `ConformanceView`, and `compliance/UnfairDiscriminationTesting`.
  The last is the one that mattered most: its only badge sat in a hand-rolled standalone header, and
  `NaicAiView.tsx:560` renders it `embedded`, so its illustrative four-fifths disparate-impact ratios —
  which feed an **Export for Filing** NAIC submission — rendered under NAIC's live control-evaluation
  badge. All twelve were render-verified in a browser at their real call sites.
  Two views the audit listed were already correct and needed no change: `InvestigationQueue` renders its
  badge inside the `embedded` branch, and `ConformityAssessmentWorkflow` keeps its badge inside `content`.
- **`POST /govern/regions/govern` accepted any string as a region (2026-09-08)**: `regions: List[str]` had no
  validation, so whatever was posted was persisted straight to the governed-region config file. The cost is not
  a missing validation error — it is that **every merged Govern read then fans out to a region that cannot
  answer**. Those reads are wall-clock capped rather than hanging, but each one degrades, and the operator sees
  unreachable surfaces across the whole module with nothing pointing back to the typo that caused it. Region
  ids are now checked against the account's enabled regions (`ec2:DescribeRegions`, with the Bedrock-region
  fallback the discovery service already uses) and rejected with a 400 that lists both the unknown ids and the
  valid set.
  `mode` was a bare `str`, and `set_governed_regions` treats anything that is not exactly `'replace'` as
  `'add'`. So `"Replace"` silently **widened** governance when the operator meant to narrow it — the dangerous
  direction. It is now `Literal["add", "replace"]`, rejected with a 422.
  Verified against the running backend: typo region → 400 naming it plus the 17 enabled regions; `mode:
  "Replace"` → 422 "Input should be 'add' or 'replace'"; a valid call → 200; and the governed set was
  unchanged by the tests.
- **The guardrail sync check reported "in sync" while 4 rows pointed at nothing (2026-09-08)**:
  `GET /guardrails/aws-summary` computed drift in one direction only — `untracked = aws_ids - tracked_ids`,
  i.e. AWS guardrails with no template row — and set `in_sync` from that alone. The opposite direction, a
  template row whose guardrail no longer exists in AWS, was never computed. Measured on the reference account
  the response read **`aws_total: 7`, `tracked_total: 11`, `untracked_in_aws: 0`, `in_sync: true`** — the 7 and
  the 11 sitting in the same payload contradicting the flag.
  Four rows are stale, all still marked `status: active` (the same four the deep audit found). Their ids are
  not quoted here — they name live guardrails in the reference account, and the endpoint returns them as
  `orphaned_ids` at runtime, which is the only place an id stays accurate. Anything counting template rows therefore
  over-reports guardrail enforcement by four. The endpoint now returns `orphaned_templates`, `orphaned_ids` and
  a `drift_note`, and `in_sync` requires **both** directions clean → now `false`.
  Note also that the guardrails are in `us-east-1`
  (`GOVERN_AWS_REGION`) while `AWS_REGION` is `us-east-2`: a first probe against `AWS_REGION` returned zero
  guardrails and would have implied all 11 rows were orphans. Always reconcile against the governed region.
- **Orphan reconciliation, added 2026-09-09**: `POST /api/v1/guardrails/reconcile-orphans` closes the drift
  above. The four rows are now `status: deleted` and `/aws-summary` reports `aws_total: 7`, `tracked_total: 7`,
  `closed_rows: 4`, `orphaned_templates: 0`, `in_sync: true`.
  - **`dry_run` defaults to `true`** and `require_role(Role.ADMIN)` gates it. The dry run reports the exact rows
    it would touch and mutates nothing.
  - **It makes no AWS call other than `ListGuardrails`.** The obvious route, `delete_template`, calls
    `_delete_bedrock_guardrail()` — **a real Bedrock delete**. For an orphan that throws and leaves the row
    `FAILED`, and against a mistyped id it would delete a *live* guardrail. `reconcile_orphans` only appends a
    status history entry and puts the row back, so the blast radius is one DynamoDB row.
  - **It aborts if `ListGuardrails` returns nothing**, because an empty list is indistinguishable from a
    permission error or a wrong-region client — exactly the failure that would have marked all 11 rows orphaned.
  - `/aws-summary` **excludes `deleted` rows from the comparison**, matching the reconciler. Without that the
    drift never clears: a closed row still carries its `guardrail_id`, so counting it as tracked reported the
    same orphan forever and made the endpoint look ineffective. It was written this way first and the flag
    stayed `false` after a successful run, which is how the mismatch surfaced. `closed_rows` is returned so the
    gap between `tracked_total` and the raw row count is explained rather than puzzling.
- **The guardrail listing behind both of the above read one page (2026-09-14)**: `ListGuardrails` was called as
  `maxResults=50` in `/aws-summary` and `maxResults=100` in `reconcile_orphans`, with no paging, against an API
  maximum of **1000**. Both requests are legal, so nothing was clamped and nothing warned; the count just
  silently stopped at the page size. Two consequences, and the second is worse than a wrong number:
  - `/aws-summary` **fabricates orphans**. `orphaned = tracked_ids - aws_ids`, so every guardrail past the
    truncation point is missing from `aws_ids`, its live row is reported as pointing at nothing, `in_sync` flips
    to `false`, and `drift_note` explains at length that enforcement is over-reported. All of it manufactured by
    the page size.
  - `reconcile_orphans` **writes** that difference: with `dry_run=false` it marks each row `DELETED`. The abort
    guard only fired on an *empty* result, which is the one failure mode a truncated read never has: a
    truncated read comes back full.
  Both now page through `core.aws_paging.paginate_bounded`, and the abort covers incompleteness of any kind
  (`truncated`, `timed_out`, `failed`), not just emptiness. `/aws-summary` gained `aws_total_is_floor` and
  `listing_note`; `aws_total` is now `null` rather than `0` when the listing *failed*, and `orphaned_templates`
  and `in_sync` are `null` rather than `0`/`false` when the listing did not complete, because an unread tail is
  indistinguishable from a deleted guardrail. `listing_note` is `null` when the walk reached the end, so a
  caveat appearing at all means something. `discover_aws_guardrails` was **not** the same defect, because it
  already threaded `nextToken` to completion, so only its page size moved to 1000.
  Covered by `tests/test_guardrail_aws_summary_paging.py` and `tests/test_guardrail_reconcile_paging.py`, whose
  load-bearing tests are the negative ones: a bound landing exactly on the real total must not abort and must
  not emit a caveat.
- **A random 24-hour trend was returned as live telemetry (2026-09-08)**: `useFleetHealth`'s `useAgentDetail`
  manufactured 24 hourly points from `Math.random()` — latency, errors and invocations all scaled by a random
  multiplier — and returned them with `source: 'live'` whenever the agent was live. Three problems: the series
  changed on every render, so any shape a viewer read into it was noise; noise was labelled measured; and
  random variation is *more* convincing than a static mock precisely because it looks like real telemetry. No
  component consumes `useAgentDetail` today, so nothing rendered it — removed anyway, because leaving a
  fabricated series in the returned object is how it gets rendered by whoever wires this up next. The comment
  records the CloudWatch `GetMetricData` call that would populate it for real.
  Swept the rest of the module for `Math.random()`: the remaining uses are inside clearly-labelled mock
  generators (`MOCK_24H_TREND`, `generateHealthHistory`/`generateIncidents`/`generateSLAs` feeding
  `MOCK_AGENTS`, and OpsMetrics' `// ─── Mock Data Generators ───` block) whose consumers badge Demo and whose
  fallback paths set `source: 'demo'`. Those are a demo-reproducibility wrinkle — the same demo agent shows
  different history each load — not an honesty defect, so they were left alone. `ControlTrends` had already
  been converted to deterministic values.
- **A fifth `Array.isArray` liveness gate, missed in the earlier pass (2026-09-08)**: `OpsOverview`'s
  `TrendSection` had `hasTrend = Array.isArray(data?.trend24h)` with `trendData = data?.trend24h || MOCK_24H_TREND`.
  `Array.isArray([])` is true and `[]` is truthy, so a payload carrying `trend24h: []` rendered
  **`LiveDataBadge source="CloudWatch"` over an empty chart**. The four gates in `ComplianceRiskSection` were
  corrected earlier in the same file; this one sits in a different component and was missed. Now requires
  content. Verified by intercepting the endpoint with `trend24h: []` — the header reads "24-Hour Trend · Demo".
  The file now has no `Array.isArray(data?.…)` liveness gates left.
- **Half the graded posture score was invented (2026-09-08)**: `govern_posture_score_service` assigned an
  arbitrary score to any dimension that assessed nothing, then divided by the **full** weight of all six:
  `audit_completeness` → 50 (0.20 weight), `validation_coverage` → 50 (0.15), `killswitch_ready` → 40 on its
  **exception** path (0.15), and `incident_response` → **100** for "no candidate incidents detected". Measured
  on the reference account, three of those had `items_assessed: 0`, so **50% of an A–F graded score came from
  dimensions that measured nothing** — and the kill-switch 40 was awarded when the readiness check *threw*.
  The `incident_response` 100 was its own error: "no candidates detected" is also what a broken detector looks
  like, so an empty window earned a perfect score.
  `DimensionScore.score` is now `Optional`; all four fabricated defaults return `None`; the overall score is a
  weighted mean over **measured dimensions only, renormalised**; and `PostureScore` gains
  `measured_weight_pct` + `unmeasured_dimensions`. The recommendations path no longer projects from an
  unmeasured baseline (`current_score`/`projected_score` are null there, with the reasoning stated), and the
  projected-score aggregate renormalises the same way.
  Measured before → after: **56.8 grade F → 66.7 grade D at 50% measured weight**. The UI shows
  **"Graded on 50% of the model — 3 dimensions not scored"** beside the grade, and unscored dimensions render
  `—` on a neutral slate bar — never a rose bar at 0, which would read as a measured total failure.
  Note the audit's framing of this one ("guards on `result.calculated_at` rather than `result.live`") was
  wrong: that line is a cache-stamp presence check, not a liveness gate, and is merely redundant since
  `calculated_at` is always set. The real defect was the scoring, found by querying the live endpoint.
- **The Compliance Evidence Chain reported SOC 2 evidence it had not collected (2026-09-08)**: the worst
  finding in this module. `govern_compliance_evidence_service` has 12 evidence collectors; **11 return
  hardcoded worked examples**, each stamped with a plausible `source` (e.g. `artifact_count_30d: 156` behind a
  `# In production, this would query the audit artifact store`). Only `_collect_killswitch_evidence` reads a
  real source. Every item nonetheless defaulted to `EvidenceStatus.COLLECTED`, and both coverage computations
  used `if valid_items: covered += 1` — so a named SOC 2 control was reported as evidenced because a literal
  existed. Measured on the running backend: **SOC 2 read 7/7 collected, 100% coverage**.
  Fixes at the source rather than the display:
  - `EvidenceStatus` gains **`ILLUSTRATIVE`**, distinct from `COLLECTED` because "collected" is the claim an
    auditor relies on.
  - `EvidenceItem.provenance` (`measured` | `illustrative`) defaults to **`illustrative`** deliberately — a new
    collector must opt in to claiming it measured something rather than inheriting a claim it has not earned.
  - The 11 literal collectors declare themselves illustrative; the kill-switch one declares `measured`.
  - A control is `COLLECTED` only when at least one item is `measured`; illustrative-only controls count as
    pending and are **excluded from `coverage_percentage`** in both `get_framework_coverage` and
    `generate_report`.
  - `_collect_killswitch_evidence` also hardcoded `data["test_result"] = "functional"`. Reading the kill
    switch's status is not exercising it, and an auditor reads "functional" as a test outcome. Now records
    `status_read_at` and `tested: false`.
  Result, verified end-to-end in the UI: **100% → 14.3%**, 6 controls showing an `illustrative` chip in slate
  (never emerald) and 1 genuinely collected.
- **Two `DevToolsGovernance` tabs had no provenance badge (2026-09-08)**: contrary to the deep audit's "26
  fabricated panels", this file is now largely well badged — 23 badge usages, most correctly gated on
  `costData?.live`, plus a `NOT_MEASURED` constant and a page badge whose detail text already says "a Live
  badge here does not cover them". The real gap was two tabs with zero badges between their start and the next
  one: **Inventory** (627 lines, rows entirely from `CODING_TOOL_INSTANCES` in mockData) and **Compliance**
  (394 lines). `policy-drift` was a false positive — it delegates to `PolicyDriftContent`, which owns its badge.
  Both now carry a badge; the Compliance one names the split rather than claiming either side, because its
  framework catalogue and control mappings genuinely are live while evidence collection mostly is not.
- **Control-plane rows asserted that AWS Bedrock was live (2026-09-08, latent)**: `useGuardrailMetrics`
  reported `updateSource('aws-bedrock', { status: 'live' })` when
  `telemetryRes?.live || activeGuardrails.length > 0 || newMetricsMap.size > 0`. The last two derive from
  `guardrailsApi.list()`, which reads guardrail **templates** out of the control plane's own DynamoDB table
  (`/api/v1/guardrails`) — the file's own comment says so. So rows in our database flipped the shared
  `aws-bedrock` source to live, and that source is marked **`critical: true`** in `DataSourceContext`, feeding
  the platform-wide "N/M live sources" indicator and every page badge that reads it. With Bedrock unreachable,
  11 template rows would still have asserted it was live. Now gated on `telemetryRes?.live` alone.
  Every sibling call already did this correctly — `AgentCorePostureCard` (`d?.live`), `DevToolsGovernance`
  (`harnesses?.live`), `HallucinationDetection` (`d.live`), `GovernanceCommandCenter`
  (`data.eval_jobs.live`). This was the lone outlier. **Latent today**: guardrail telemetry genuinely is live
  (`bedrock-guardrails+cloudwatch`), so the indicator is unchanged — verified still "All Systems Live".
- **Every live model borrowed the first seeded model's governance record (2026-09-08)**: `ModelComparison`
  resolved `MODEL_DETAILS[id] ?? MODEL_DETAILS[MODELS[0]?.id]`, commented "Fallback to first model's details
  for live models". So any live model without its own record displayed **model zero's** risk profile,
  inherent/residual scores and tiers, controls, MRM compliance, eval history, context window, pricing and
  revalidation status as its own — several compared models therefore showed identical risk figures.
  Worse than the display: the **Recommendation** weights `residualScore` at 30% and `avgCompliance` at 20%, so
  a borrowed record helped decide which model this screen recommends. The fallback is removed; every derived
  field is now `null` when the record is absent, `hasGovernanceRecord` records the state, and the
  recommendation ranks only models with all three weighted inputs real (90% of the weight), saying how many it
  excluded and why. The radar omits an unmeasured axis rather than plotting `0`, which would collapse the hull
  to the centre and read as a measured worst case.
- **The Security Hub severity chart described 10 findings, not the estate (2026-09-08)**:
  `useSecurityHubCompliance` set `allFindings = raw.top_findings` — a top-N **sample**, ten items on the
  reference account — and then counted severities out of it. That fed "Findings by Severity" under a
  `LiveDataBadge`, and set `totalFindings` to the sample's length, understating the estate by an order of
  magnitude. The API already returns `by_severity` computed over everything it scanned, and the hook was
  discarding it. Measured: the chart showed a distribution over 10 findings where the real breakdown is
  **CRITICAL 0 / HIGH 4 / MEDIUM 83 / LOW 113** over 200 scanned.
  Now prefers the server-side breakdown, falls back to counting the sample only for the AI-only filter (where
  no server breakdown exists) and flags that with `countFromSample`. `totalFindings` uses `raw.total`.
  `SeverityBreakdown.aiRelatedCount` became `number | null` and renders only when it counts the same
  population as `count` — the AI subset is knowable only for the sample, so showing it beside a
  server-side count put two different denominators side by side.
  The chart also carries a **Floor** marker: `truncated: true` and the API note say *"Counted the first 200
  active findings (scan limit 200); Security Hub has more, so these counts are floors"*. An unqualified
  distribution reads as the complete shape of the estate's risk.
- **Realistic SSN literals in demo data (2026-09-08)**: `PromptGovernance`'s invocation log rendered
  a `promptPreview` containing a literal nine-digit SSN verbatim, and `mockData.ts` carried the same digits in
  an example PII-leak prompt. Both are now masked (`***-**-****`). Two reasons, and the first is the
  substantive one: **a compliance log that retained the raw SSN would itself be the privacy incident the
  guardrail exists to prevent.** Bedrock Guardrails masks PII, so the masked form is what a correctly governed
  system actually records — this is more accurate, not less. Second, a literal `nnn-nn-nnnn` in the bundle
  trips DLP and secret scanners and reads as real customer data in a screenshot. The records still show
  `type: SSN` / `action: BLOCKED`, so the detection remains legible. `example.com` is RFC 2606 reserved and
  needs no change. Verified: zero SSN-shaped literals remain in the module.
- **A failed artifact fetch fabricated audit evidence (2026-09-08, latent)**: `HarnessAuditViewer` contains
  both the right pattern and the wrong one, 26 lines apart. The run-list `.catch` sets an honest `offline`
  state with the comment *"do NOT present MOCK_RUNS under a Live badge"*. The artifact-fetch `catch`
  immediately below did exactly that — `setRunArtifacts(... MOCK_ARTIFACTS)` on any error. The consequence went
  further than the screen: `handleExport` bundles that same artifacts array into a downloadable **"AVA Harness
  Audit Bundle v1.0"**, so an unreachable artifact store produced fabricated evidence that could leave the
  browser as audit material. The catch now records the failure per run, the UI states that artifacts could not
  be read, and **export is disabled for that run** — an audit bundle whose evidence section is silently empty
  is worse than no bundle. `MOCK_RUNS` and `MOCK_ARTIFACTS` are deleted; that catch was their last consumer, so
  this view now holds no fixtures at all.
  **Latent today**: `GET /govern/harness-audit/runs` returns `[]`, so the view renders its `empty` state and
  there is no run to expand. Verified in a browser: no page errors, no fixture ids on screen.
- **The `operations/` stub-twin imports are debt, NOT a UI-honesty defect (2026-09-08)**: the deep audit flags
  `OnCallCenter.tsx:19` and `ChangeManagement.tsx:21` importing the `useOpsLiveData` stubs instead of the real
  `useOperationsApi`, and suggests repointing them "activates ~10 findings at once". Investigated and **do not
  do this as an honesty fix**:
  - All four stub hooks return `live: false` permanently — `useOnCall` is `live: !!data` where `data` is always
    `null`, and the other three are `length > 0` on arrays that are never filled. Both components gate their
    page badge on that flag, so they correctly render `MockDataBadge` today. There is no user-visible defect.
  - Repointing would not surface live data either: `GET /operations/oncall/current` returns all-nulls with
    `live:false, source:"memory"` and the note *"Configure PAGERDUTY_API_KEY"*, and `GET /operations/changes`
    returns `{changes: [], total: 0, live: false}`. The components would go from "mock, badged Demo" to "empty,
    badged Demo".
  - The return shapes differ (`UseOnCallResult` vs `UseApiResult<OnCallResponse>`), so it is a component
    rewrite, not an import swap.
  The real blocker is upstream configuration, not the import. Worth doing when PagerDuty is configured or
  change records exist; pointless churn before then.
- **Model token rates reconciled onto one backend source; a dead 3x-wrong estimator deleted (2026-09-09)**:
  three per-1K rate tables disagreed by up to 3x on the same model (`claude-opus-5` was 0.015/0.075 in
  `govern_cost_service` and 0.005/0.025 in `govern_developer_ai_service`). Investigating turned up worse than
  drift.
  - **`_BEDROCK_PRICING`'s key matcher could never match anything, so all 10 rows were dead.** It stripped
    hyphens from the dict key but not from the model string, so `"nova-pro"` became `"novapro"` and failed the
    substring test in both directions. Simulated against the 11 model names `_model_from_usage_type` actually
    produces: **11 of 11 fell through to `default`**, so every token estimate in the product used one Sonnet
    rate regardless of model. Cross-checked live: Opus 5 cache_read $169.21 → 564,027,571 tokens, which is
    exactly `169.21 / 0.0003 × 1000`, the `default` cache_read rate.
  - **Its one UI consumer was arithmetically circular.** `EnhancedTokenEconomicsCard` computed
    `$/1K = dollars / ((dollars / rate × 1000) / 1000)`, which reduces to `rate`. "Cost / 1K output" therefore
    displayed exactly **$0.0150 on every account** regardless of spend. The code comment claimed this replaced
    an earlier self-referential computation — the circularity had moved, not gone.
  - **Both deleted rather than repaired.** Real per-model token counts come from CloudWatch, so nothing needed
    to be inferred from spend. `TokenCost.tokens` is now `Optional[int]` and always `None`; the field is kept so
    clients do not break, documented as "not reported here". Dollars are untouched and still measured.
  - **New `backend/src/core/model_pricing.py`** is the single forward-pricing source (measured tokens →
    dollars). `MODEL_COSTS` now delegates to it. 17 regression assertions cover the behaviours that matter.
  - **Fixed a live 3x mispricing.** Opus 4.5 and 4.8 fell past `claude-opus-5` into a bare `claude-opus` family
    key holding Claude-3-Opus rates (0.015/0.075 = the verified $15/$75 per 1M Claude 3 rate). Published Opus
    4.5 is $5/$25 per 1M.
  - **Fixed a live 15x mispricing.** The generic `"titan": 0.0003/0.0004` row matched no published Titan price
    and caught `amazon.titan-embed-text-v2:0`, overstating input 15x ($0.00002 published) while inventing an
    output rate for a model that emits no output tokens. Now `titan-embed` at 0.00002 with `output=None`.
    Verified live: 2,781 tokens now price at $5.6e-05, was $0.000834.
  - **Bare family keys removed entirely.** They cannot match Claude 3 ids anyway (`claude-opus` is not a
    substring of `claude-3-opus`), so their only effect was to catch *current*-generation models missing a
    specific entry and price them at legacy rates — the exact bug above. Era models are now keyed explicitly
    (`claude-3-opus`, `claude-3-5-sonnet`, …) and an unlisted model returns `None` → "cost unavailable".
    Caught while testing: my first draft of the new table returned `None` for real Claude 3 ids.
  - **Provenance is part of the data.** Current-generation Claude models are Marketplace-billed and their rates
    are **not published in machine-readable form** — verified: across all 11,621 `usagetype` values under
    service code `AmazonBedrock`, the only Anthropic entries are Claude 2.0, 2.1, 3 Haiku, 3 Sonnet and Instant.
    Model cards defer to the pricing page; the pricing page renders per-model tables client-side. So each rate
    carries `provenance` (`VERIFIED` with a named AWS source, or `BEST_KNOWN`) and figures resting on a
    `BEST_KNOWN` rate must be presented as estimates.
  - **Cache multipliers are provider-specific, not universal.** Anthropic: write 1.25x input, read 0.10x.
    Amazon Nova: write **$0.00 (not charged)**, read 0.25x. Stated explicitly per model, never derived.
  - **`modelPricing.ts` claimed to be "the single canonical source … everywhere else follows".** It was not —
    neither backend table read it. Its scope is now stated honestly (forecasting and planning, keyed by short
    fleet ids, some illustrative like `opus-4-7` which is not in the account), its values are reconciled with
    the backend, and it carries the same provenance tagging.
  - **Not absorbed, deliberately:** `gateway/litellm-config-local.yaml` is per-*token* (1000x unit difference)
    and is the only surface whose rates price real production spend, since LiteLLM computes cost from it. The
    dead `/api/v1/gateway/*` router and its DynamoDB `MODEL_CATALOG` fallback are a separate cleanup.
- **FinOps: cached tokens surfaced, cache dollars separated (2026-09-09)**: the ask was "show cached tokens".
  Cache token support already existed end-to-end — CloudWatch `CacheReadInputTokenCount` /
  `CacheWriteInputTokenCount` → `govern_models_service` → `client.ts` → `finops/TokenEconomics.tsx`. It rendered
  nothing because of the **window**: the tab requests month-to-date (day-of-month), and this account's cache
  activity stops 2026-08-26. Measured live: **0 cache tokens at 7/9/14 days, 494.8M read / 39.8M write at 30 days**
  (98.9% hit rate). Because the MTD window always starts on the 1st, that data could never re-enter it.
  - **The MTD window was left alone.** It exists so token counts and Cost Explorer MTD dollars cover the same
    period, which is what makes blended $/1k correct (a previous fixed-7-day token window over MTD spend was off
    by 4-7x). Widening it would have re-broken that. Instead a dedicated **Prompt Caching** panel takes its own
    7/14/30-day lookback, defaults to 30, and states which window it used plus an explicit "do not divide the
    token counts here by the dollars above".
  - **Cache WRITE is now rendered.** `fleet.cacheWrite` was computed and used only in a denominator and a
    boolean — never displayed. It is the dimension billed **above** the standard input rate, so it is the one
    that can make caching a net loss. Shown beside cache read, in amber not emerald, with an explicit
    read:write ratio (12.5x on the live fleet).
  - **Cache dollars separated in Cost Explorer.** `govern_cost_service` folded `-cache-read` and `-cache-write`
    usage types into the `input` bucket, so cache spend was unrecoverable — which is why the UI had to estimate
    it. Now emits `fresh_input_total` / `cache_read_total` / `cache_write_total` (additive to `input_total`, which
    is unchanged for existing consumers). On the live account that revealed **$446.79 of $462.01 "input" dollars
    were cache**, with cache write alone $187.81 — roughly a third of total Bedrock spend, previously invisible.
  - **Deleted the fabricated savings figure.** `estimatedCacheSavings` was
    `(cacheRead / (inputTokens + cacheRead)) * totalSpend * 0.9` — a token ratio multiplied by a dollar total,
    with a hardcoded model-agnostic discount. A saving is a
    counterfactual nothing here measures; measured cache spend replaced it. The dead per-row `cacheSavings`
    (`cacheReadTokens * 0.9`, never read) went with it.
  - **`absent → 0` fixed.** `int(b.get("CacheReadInputTokenCount", 0))` made "caching never requested" identical
    to "measured 0% hit rate". CloudWatch returns an empty `Values` list for both, so the service now tracks
    which metrics actually returned datapoints and emits `Optional[int]`; the multi-region merge sums only over
    regions that measured, instead of `int(x or 0)` collapsing None to 0. The UI renders "not measured" — 4 of 9
    models on the live fleet, correctly including the embedding model.
  - **`_BEDROCK_PRICING` cache_read was 2.5x too high**: coded at 0.25x input, but the published Bedrock pricing
    page gives 0.10x (Claude 3.5 Sonnet v2: $6.00 input / $0.60 cache read). Because these rates back-derive
    token counts from dollars, an over-stated rate **under-states** the tokens reported. Corrected to 0.10x, with
    the unmodelled dimensions (1h vs 5m TTL, service tier, cross-region routing) documented as a known limit.
  - **CE and CloudWatch legitimately disagree about timing.** CE bills $446.79 of cache in the September period
    while CloudWatch reports zero cache tokens for Sept 1-9 — CE attributes by billing date, CloudWatch by usage
    date, and these Claude models are Marketplace-billed. Verified directly:
    `get-metric-statistics` on `global.anthropic.claude-opus-5` and `us.anthropic.claude-sonnet-4-6` has its last
    datapoint on 2026-08-26. The panel surfaces this as a named condition rather than reconciling it silently.
  - **Root cause of 0% caching today**: no `cachePoint` block exists anywhere in the backend or gateway, so the
    platform never requests prompt caching. The historical volume is other traffic. The empty state says this.
- **Readiness scoring rebuilt; the parallel trust-tier scale deleted (2026-09-09)**: `trustTier.ts` (379 lines,
  committed but never wired) defined a second four-point ladder, T1 Probation → T4 Autonomous, alongside the
  existing L1–L4 scope ladder. It was **deleted rather than surfaced**. Two four-point scales describing the same
  agent are ambiguous, and the collision was concrete: "Supervised" is L3, the second *highest* scope level, but
  would have been T2, the second *lowest* trust tier. Of its four distinctive mechanics, three were missing from
  the graduation model and were folded in; the fourth already existed.
  - **Weighted criteria** (`CRITERION_WEIGHTS`, sums to 1.00). `readiness` was `passed / len(criteria) * 100`, so
    "Active guardrail policy: none" — a blocking safety gate — moved the score exactly as much as an advisory rate
    marginally over. **An agent could display 86% readiness with a blocking safety gate shut.**
  - **Renormalise over known criteria.** An `insufficient` criterion stayed in the denominator as a non-pass, so
    NOT KNOWN scored identically to FAILED. Unknown criteria now leave the calculation, `coverage` travels with
    every score, and readiness is `null` below `MIN_CRITERION_COVERAGE` (0.60) or when any *blocking* criterion is
    unknown. `readiness: Optional[int]` / `number | null` — never 0.
  - **Hysteresis.** Earning a step needs the threshold plus a margin; holding one needs the bare threshold. The
    requirement string states the bar **as tested** (`≥ 92% to earn (90% to hold)`) — showing `≥ 90%` while
    testing 92% would fail an agent against a requirement it appears to meet.
  - **Delegation-chain minimum: already existed, deliberately not duplicated.** `models/govern_a2a_trust.py`
    computes the autonomy ceiling as `min(source.scope_level, target.scope_level, policy.max_delegated_autonomy)`
    with `max_chain_depth`. That is `effectiveChainTier` on the L-ladder.
  Three bugs found by testing the new code before shipping it:
  - **A relative 10% margin made L4 unreachable.** `minAgreement` 95 × 1.1 = 104.5%, so **no agent could ever be
    promoted to L4**, and L3's bar became 99%. Percentages bounded at 100 now use `PROMOTION_MARGIN_POINTS = 2.0`
    absolute, capped at 100 → 92% and 97%.
  - **Float epsilon.** 90 × 1.1 is 99.00000000000001, so an agent measured at exactly 99 failed a 99 bar.
  - **A fabricated pass.** The service hardcodes `error_rate = 0.0` with no feed; adding Error rate as a criterion
    scored that placeholder as passing `<= 2%` — a clean bill of health on a dimension nothing measures. Gated on
    a new `error_rate_measured` flag and rendered "not measured" instead.
  Also: `insufficient_evidence` is now a distinct verdict (it was `conditional`, i.e. "eligible for L3 with
  monitoring", for an agent with three logged decisions); `client.ts` no longer maps `insufficient → warning`,
  which had erased the unknown/failed distinction at the adapter; `_list_graduations_impl` sorts unscored agents
  LAST rather than crashing on `None`; `GraduationSummary` gained `unscored` and `mean_readiness_scored` (mean over
  scored agents only). An unweighted advisory *unknown* does not degrade the verdict — otherwise the absent error
  feed would pin every agent at `conditional` with no operator action able to clear it.
  Verified on the live roster: 3 ready / 3 not_ready, coverage 95%, mean readiness 86.
- **`ScoreDisclosure.tsx` — scores now state what they mean and what they are made of (2026-09-09)**: Govern
  renders several 0-100 numbers that are **not comparable**. `riskScore` is higher-is-worse (Critical 75-100);
  readiness and posture are higher-is-better. A bare "78" meant opposite things depending on the panel, and
  nothing on the page said which. The component makes polarity, method, inputs and coverage travel with the
  number: `ScoreValue` for table cells (em dash + reason when unscored, amber dot when coverage < 100%), and a
  "How this score works" disclosure listing definition, direction, calculation, data sources, coverage with the
  unevaluated criteria named, and live-vs-illustrative. Reusable for the other Govern scores.
- **Documentation.tsx described a different autonomy ladder than the product renders (2026-09-09)**: the
  "Autonomy Levels" table listed a five-level L0–L4 ladder (`Human-Directed`, `Human-on-the-Loop`,
  `Human-Delegated`, ...) while `AGENT_SCOPE_META` — what every badge, drawer and graduation row actually renders —
  is four levels (`No Agency`, `Prescribed Agency`, `Supervised`, `Full Agency`). A reader comparing the docs
  against the Agent Registry saw two ladders disagreeing about the same agent. Corrected to the canonical four.
- **Four dead files, 3,045 lines, zero importers — DELETED 2026-09-09**: `SLAManagement.tsx` (1,468),
  `OnCallDashboard.tsx` (897), `OperationalMetrics.tsx` (465), `ControlPlanePillars.tsx` (215). Each was
  superseded by an `operations/` equivalent. Originally left in place as a module-owner call; the owner
  chose deletion. `npx tsc --noEmit -p tsconfig.app.json` exits 0 after removal, confirming zero importers.
  Two doc comments that named `ControlPlanePillars` as a live caller were corrected at the same time
  (`FleetPostureSection.tsx`, `postureColor.ts`). Recover from git history if any of it is wanted back —
  `SLAManagement` in particular carried a module-scope `Math.random()` trend and three green-check audit
  assertions its own data falsified, so it needs that fixed before it is reusable.
- **The Generate Report modal offered sections no exporter produced (2026-09-08)**: it listed seven sections
  for every format. Measured against the exporters, it was worse than the audit reported — **three sections
  (`control-inventory`, `trend-analysis`, `auditor-notes`) are consumed by no exporter at all**, `evidence-package`
  is honoured by the PDF path only (`exportToWord` has no evidence section), and `exportToExcel` /
  `exportToJSON` never read `options.sections` — they emit a fixed payload, while the JSON echoes the requested
  section list into its metadata as though it had been applied. Ticking any of those changed nothing, and the
  reader of the resulting document never learned a section they asked for was absent.
  Fixed by driving the modal from a new exported `FORMAT_CAPABILITIES` map rather than implementing three
  unspecified report sections: each format now states what it produces, offers only the sections it honours,
  lists the rest as "not available in \<FORMAT\>" (disabled, explained — not hidden, so the absence is
  accounted for), and prunes the selection when the format changes so a stale tick cannot be submitted. CSV and
  JSON say section choice does not apply at all. Verified in the running app: PDF marks 3 unavailable, DOCX 4
  (correctly including Evidence Package), CSV shows the fixed-payload note.
  **`FORMAT_CAPABILITIES` must be kept in sync with the `options.sections.includes(...)` guards in
  `reportExport.ts`** — a section added to an exporter but not to the map will never be offered.
- **Recent Reports invented a report history (2026-09-08)**: the card seeded six reports with named authors
  ("Sarah Chen"), precise timestamps and precise file sizes ("2.4 MB"), rendered with no badge. Nothing
  persists generated reports — they download straight to the user's machine. The list now starts empty, is
  labelled "this session only", and explains why. `MOCK_GENERATED_REPORTS` is deleted.
  That also closed a second finding: re-downloading a historical row regenerated a fresh document but stamped
  it with **that row's** author and today's date, attributing a new artifact to someone who did not produce it.
  With only session-generated rows remaining, the author is the actual actor.
- **"Avg Compliance" hid its denominator (2026-09-08, latent)**: the rate divides by the *assessed* population
  (`total − not_started`, mirroring the server's `overall_coverage_pct`) while sitting beside a "Total Controls"
  card counting the full population, inviting the reader to take it as a share of that larger number. Both
  tiles now state the split (`N assessed · M not yet`), and a null rate renders an em-dash with "no control
  assessed yet" instead of `0%` — and never a success variant.
  > **SUPERSEDED 2026-09-14.** No longer latent, and no longer a frontend-only mitigation. Running
  > `POST /govern/compliance/auto-detect` produced 24 real attestations from AWS evidence, so
  > `isComplianceLive` is now true and the live branch renders. The denominator moved to the **server**:
  > `FrameworkSummary` gained `assessed_count`/`assessed_pct` and `CompliancePosture` gained
  > `total_assessed`/`total_not_assessed`/`overall_assessed_pct`, so the split now has one
  > authoritative definition instead of being invented per consumer. It is **not** true that every
  > consumer reads those fields: `useReportsLiveData.ts` still derives `assessedControls` and
  > `totalControls` itself, by summing the deduplicated framework list, so the figure holds whether or
  > not the server has already excluded the alias ids. The two definitions agree exactly
  > (`pass + in_progress + fail`), and that agreement is the thing to preserve if either side is
  > edited. `coverage_pct`'s own description now states it is a pass rate over
  > assessed controls, **not** coverage of the full control set. Same round fixed a framework
  > double-count: `FRAMEWORK_META` registered three frameworks under two id spellings each, inflating
  > `/posture`; aggregation now excludes the aliases → **15 / 826** rather than 18 / 932. (Those
  > figures read 17 / 318 and 14 / 281 when this was written, against the backend's own 301-control
  > catalog. That catalog is gone — see "the 826-vs-301 mismatch is now FIXED" above — so the counts
  > here are the post-unification ones.) The Reports header chip reads "100% of 24 assessed controls
  > pass (24 of 826 assessed, 24 auto-detected)". See `GOVERN_DATA_QUALITY.md` → "Resolved 2026-09-14"
  > for why the *excluded* alias side had to be the spelling the frontend never calls.
  > All 24 assessed controls are **existence probes**, not efficacy tests: a CloudTrail trail merely
  > existing marks NIST AI RMF MANAGE 3.1 PASS. `ReportsLanding` discloses this; the Command Center
  > and the aggregator's trust baseline do not — still open.
- **Framework report exports were unmarked, and contradicted themselves (2026-09-08)**: the reporting
  module's four exporters (`operations/reportExport.ts`) are reached only from `FrameworkReportsModule`, and
  both entry points feed `MOCK_FRAMEWORKS` — the seeded requirement/control/evidence tree. Yet each artifact
  titled itself **"Compliance Assessment Report"**, wrote `<CODE>-Compliance-Report-<date>.<ext>` to disk,
  footered every PDF page "Confidential", and contained no statement of what it was built from. The on-screen
  surfaces are badged, but a 9px amber pill does not travel with a downloaded file.
  `ExportOptions.dataProvenance` is now **required** — deliberately, so a new call site cannot emit an
  unmarked file by omission; it has to declare which kind of document it is producing. When `'illustrative'`:
  the PDF gets a red cover banner plus a page footer mark that **replaces** "Confidential" (a reader skimming
  footers must not see only a confidentiality marker on a sample), the DOCX the same, the CSV puts the
  disclaimer in rows 1-8 before any figure, the JSON gets `_WARNING` / `_isSampleData` before its payload, and
  all four get a `SAMPLE_NOT_FOR_FILING_` filename prefix. Wording is shared with
  `compliance/exportProvenance.ts` so the disclaimer cannot drift between formats.
  **Second bug, found by reading the artifacts**: `framework.overallScore` is a bare literal per framework
  (82/75/68/71/76) and the exporters printed it while the UI already derived its badges from the requirement
  tallies — so a document disagreed with its own arithmetic. The EU AI Act CSV read
  `"Overall Score","68%"` on row 15 and `"Total Requirements","5"` / `"Compliant","2"` on rows 16-17, i.e.
  40%, matching the on-screen card. Four of five frameworks disagreed (NIST 75 vs 67, EU 68 vs 40, ISO 71 vs
  67, CRI 76 vs 72). Every format now derives the score from the tallies it also prints.
  Verified by downloading the artifacts and reading their bytes: PDF cover `(SAMPLE)` + banner + footer mark
  with plain "Confidential" gone, DOCX the same, CSV rows 1-8, and `"Overall Score","40%"` now agreeing with
  its own tallies. **JSON was verified by code only** — no seeded Recent Reports row uses that format, so it
  is unreachable from that surface and only the Generate modal produces it.
- **Regulator-facing exports were unmarked (2026-09-08)**: three downloads left the browser titled as
  compliance documents with nothing in them saying the figures were illustrative — a `MockDataBadge` on
  screen does not travel with a file. `compliance/UnfairDiscriminationTesting`'s button read **"Export for
  Filing"** and produced a *NAIC UNFAIR DISCRIMINATION TESTING REPORT* closing with "Report generated for
  NAIC Model Bulletin compliance", while every disparate-impact ratio, sample size, confidence interval and
  proxy correlation in it is a module-level constant (the file makes no network calls at all).
  `compliance/GpaiModelCard` produced an *EU AI Act Article 53 Compliance Document* from `SAMPLE_MODEL_DATA`
  — one record served for every model with the name swapped — plus a **JSON** export that was a raw
  serialization with no marking whatsoever, which is the worse of the two because JSON is the shape
  something downstream would ingest as input.
  All three now carry a banner header, a closing restatement, and a `SAMPLE_NOT_FOR_FILING_` filename
  prefix; the JSON gets a `_WARNING` / `_isSampleData` envelope with the payload nested under `data`. The
  button is now "Export Sample Report". Wording is single-sourced in `compliance/exportProvenance.ts` so a
  regulatory disclaimer cannot drift between the artifacts it covers. **When one of these views is wired to
  measured data, drop the helper call rather than softening its text** — a partially-real report is still not
  a filing. Verified by downloading all three files and reading their contents, not by inspecting the source.
- **Three deep dives were unreachable (2026-09-08)**: `FRAMEWORK_DEEP_DIVE_MAP` was keyed `sr-26-2`,
  `owasp-llm-top-10` and `osfi-e-23`, but the real `COMPLIANCE_CENTER_FRAMEWORKS` ids are `sr26-2`,
  `owasp-llm-top10` and `osfi-e23`. A key miss falls through to a "Deep dive view not available"
  placeholder instead of failing loudly, so three fully built views were dead from their only entry
  point. Keys in that map MUST match the framework ids in `mockData.ts` exactly.
- **Route**: `/govern/compliance`
- **Core Pillar**: Govern It

### Cost & FinOps
- **Purpose**: Budget tracking, spend velocity, cost by model and BU, anomaly detection, capacity management, and optimization recommendations.

#### Caller Attribution — the attribution tier ladder (2026-11-17)

`finops/CallerAttribution.tsx` + `GET /govern/cost/attribution`. Every figure here was
measured on the reference account on 2026-11-17 by driving the running stack.

**AVA has three attribution paths and only one works on an unmodified estate.**

| tier | source | dollars | needs |
|---|---|---|---|
| T1 EXACT | Cost Explorer by application-inference-profile ARN, or a cost-allocation tag on a taggable caller | real, per use case | every caller edited to pass a profile ARN |
| T2 METERED | the LiteLLM gateway spend store (`/govern/cost/by-use-case`, the Chargeback tab) | real, recorded per request | traffic routed through the gateway |
| T3 DERIVED | **this tab** — identity + token counts from the Bedrock invocation log, apportioning the measured Cost Explorer total | apportioned | nothing |

T1 and T2 both returned **0 rows** against **$2,199.36** of real 30-day Bedrock spend.
T1 cannot be closed with tags at all: **an `InvokeModel` call is not a taggable
resource**, and 16 APPLICATION inference profiles exist and are `ACTIVE` with **0**
CloudWatch series dimensioned by one, because nothing passes a profile ARN where it
passes a model id. The documented remedy was also the wrong lever here — a Logs Insights
breakdown of all 25,439 invocations by `identity.arn` found **not one** AgentCore runtime,
so profile routing would have attributed approximately none of this bill.

**The tier is published on every row and the surface shows it.** A T3 figure is an
apportionment of a measured total, not a meter reading of one caller's bill. It
apportions **within each model-and-region scope**, never on a fleet blended rate, because
token prices differ by an order of magnitude between models.

**Two defects this found, both of which published a plausible wrong answer rather than
failing** — the shape this module keeps meeting:

1. **A single-region read reported 97% of the bill as unattributable**, with a note
   blaming absent invocation logging. `ce:GetCostAndUsage GroupBy=[USAGE_TYPE, REGION]`
   gives **us-west-2 $2,129.95 / us-east-1 $69.42**: 96.8% of the spend was in a region
   the identity read was not looking at, and a **46 MB** `/aws/bedrock/model-invocations`
   group exists there holding exactly the missing records. The calls *were* logged. The
   region is now **measured** from Cost Explorer rather than parsed from the `USW2-`
   usage-type prefix (the AWS billing prefixes are not safe to guess — `APS3` is
   `ap-south-1`, not `ap-southeast-3`), and it is part of the apportionment **key**, so a
   us-east-1 caller's tokens cannot draw down us-west-2's bill.
2. **The `global.` routing prefix.** Fixing the region alone still attributed only
   **3.0%**. us-west-2's log reports `modelId` as a full inference-profile ARN ending
   `/global.anthropic.claude-opus-5` (19,100 calls, 10.8M tokens), and the prefix set
   being stripped was `{us, eu, apac}`. The join is a **structural** match, not a
   similarity guess: CE's dotted SKU and the log's profile id carry the same
   `<vendor>.<family>-<tier>-<version>` stem, so both sides run through the one
   canonicaliser (`_model_from_usage_type`) instead of a second parser inventing a
   parallel name space. Versions stay distinct (`Claude Sonnet 5` vs `Claude Sonnet 5.5`),
   and an unrecognised id is returned **unchanged** so its spend lands in
   `unapportionable_usd` where it is named — guessing would charge a caller for a model
   they never called.

**Result: 3.0% → 99.8%.** $2,195.16 of $2,199.36 apportioned across 682 callers, $4.20
unapportionable, reconciling exactly, both regions read.

**And it surfaced a governance finding the other tabs could not see:** the top caller is
**`user/gs1`, a human IAM user** — 19,234 invocations, 11.0M tokens, **$2,129.81**, i.e.
96.8% of the entire Bedrock bill is one person's interactive Claude Opus 5 usage rather
than any governed agent.

**Honesty properties, each earned by a defect already shipped in this repo:**
- `apportioned_usd + unapportionable_usd == measured_usd` is an **accounting identity**,
  checked server-side (`reconciles`) and the surface **withholds the table** when it
  fails. Untagged CE groups were once `continue`d and $27,613 of real spend rendered as
  $0.00.
- `regions_with_spend` / `regions_read` / `regions_unread` — a partial read says **which**
  part. `live` means both AWS reads succeeded, never "rows came out".
- `cost_usd` is `null` until apportionment runs and `0.0` after it runs and the answer is
  zero. Collapsing them publishes "this caller is free".
- `unknown_count` (the rule source could not be read) is kept apart from `unmapped_count`
  (rules were read, nobody claimed the caller). **Unknown is not unattributed** — the
  service used to collapse these by returning `[]` on a failed
  `list_inference_profiles`, which made `MAP_UNREADABLE` unreachable; found by mutation.
- Two equally specific rules naming different use cases is `rule-conflict`, **refused**
  rather than resolved by list order.
- Rules bootstrap for free from AVA's own profile naming (`ava-<agent>-<model>`) at
  specificity 0, so any explicit customer rule beats them.

**Cost shape:** operator-triggered, never fetched on mount. One `ce:GetCostAndUsage` plus
one `logs:StartQuery` **per region with spend** (bounded by the customer's real
footprint), 12-15s warm. `CALLER_SPLIT_RECORD_LIMIT` bounds each region and
`total_is_floor` says when one hit it.

##### What KIND of principal is spending (2026-11-18)

**THE FINDING THAT REFRAMES THE TAB.** Attribution answered *who* spent the money and
then showed 677 of 682 callers as "unmapped", which reads as a backlog of 677 mapping
chores. It is not. Measured across both spend regions over 30 days:

| share | kind | callers | claimable by a use case? | basis |
|---|---|---|---|---|
| **97.1%** | **a HUMAN IAM user** | 1 | no | ARN structure |
| 2.2% | evaluation jobs | 46 | no | naming |
| 0.4% | AVA's own platform tooling | 3 | no | naming |
| 0.3% | Bedrock console / service role | 590 | no | naming |
| 0.1% | application workload | 2 | **yes** | naming |
| 0.0% | **agent runtimes — the governed fleet** | 13 | yes | naming |
| 0.0% | unrecognised | 27 | yes | unclassified |

**$1.65 of $2,273.82 — 0.1% — sits in a kind a use-case rule may legitimately claim.**
The rest is one developer's interactive usage plus the governance machinery itself. So a
rule-editing UI would govern $1.65 on this account; it is still right for a customer
estate with real workloads, and it will honestly show almost nothing here.

Two design properties carry the weight:

- **THE KIND IS INFERRED; THE DOLLARS ARE MEASURED.** Cost comes from Cost Explorer and
  tokens from the invocation log, but a principal's kind comes from reading its ARN. Each
  classification therefore carries its **basis**: `arn-structure` (AWS's ARN grammar says
  so, rename-proof), `naming-convention` (a name we or AWS chose, breaks silently on a
  rename), or `unclassified`. The surface renders the basis next to the kind on both the
  summary panel and every row, so an inference never wears a measurement's confidence.
- **AN UNRECOGNISED PRINCIPAL IS `unknown`, NEVER `workload`.** Defaulting the
  fall-through would have been one line and would inflate the single bucket a customer
  acts on with our own ignorance. The visible `unknown` bucket is what caller rules exist
  to shrink — hiding it removes the reason to build them.

**The session beats the role, because one role serves several kinds.**
`AVAGovernModelEvalRole` appears both as `creds-for-bedrock-client` (platform tooling) and
as `bedrock_evaluation_<id>` (46 eval jobs); a role-only classifier would file all 46 as
tooling. It works the other way too — the costliest eval row is a *console* role whose
session is `bedrock_evaluation_…`, correctly filed as an eval job rather than console use.

`by_kind` is an **accounting identity** over `rows`: every caller lands in exactly one
kind, so the two sums agree. Verified on live data in both directions ($2,273.82 and 682
callers each way), because a rollup that can disagree with the table beneath it is how one
screen ends up showing two different totals. `KIND_META` is **total** over the kinds, so a
new kind does not compile until someone writes down what it means and whether a use case
may claim it, and `CLAIMABLE_KINDS` is derived from it rather than retyped.

Gates: 16 tests in `test_principal_kind.py` plus 3 service-level ones, 60/60 backend
mutations and 25/25 frontend mutations killed.

##### Customer-editable caller rules (2026-11-18)

`GET/POST/DELETE /govern/cost/caller-rules` + `finops/CallerRulesPanel.tsx`, backed by
`core/caller_rule_store.py` and the Terraform-created
`fsi-control-plane-govern-caller-rules` (added to `aws_dynamodb_table.control_plane`, with
the env var read **from the resource** so the name the backend is told cannot drift from
the name Terraform made).

A rule is a regex over the **full** caller identity → a use-case id, so it can key on the
role, the STS session name, or both. Higher `specificity` wins; convention-derived rules
sit at **0** so any stored rule beats them; two rules of **equal** specificity naming
different use cases is a `rule-conflict` and is **refused**, never resolved by list order.

**Read the $1.65 figure above before building on this.** On this estate rules will govern
almost nothing, and the panel says so on screen rather than letting a rule editor under a
table of 677 "unmapped" callers imply otherwise. It is correct for a customer whose
Bedrock spend comes from application workloads.

**THE DISTINCTION THE STORE EXISTS TO PROTECT:**

| state | result | why |
|---|---|---|
| table does not exist | `[]` | Terraform has not applied. No rules **can** exist — a measurement |
| table exists, empty | `[]` | same answer, same confidence |
| read denied / transport failure | `None` | we could not look. Attribution is **UNKNOWN** |

`classify_caller` turns `None` into `MAP_UNREADABLE` and `[]` into `MAP_UNMAPPED`, and the
surface renders three different sentences. Collapsing them would publish "you have no
rules" over an estate we failed to read — the same defect as a denied tag read counted as
an untagged agent. **And if *either* rule source is unreadable the whole set is `None`**,
not partially known: a caller no derived rule claims might have been claimed by a stored
one, and a caller a derived rule does claim might have been overridden.

**Refusals, each with history behind it:**
- **A pattern that matches everything (`.*`, `.+`, `.`) is refused at write time.** It
  compiles, it is a legal regex, and it would claim the whole estate for one use case —
  including the human IAM user that is 97.1% of spend. A rule that cannot be wrong is not
  a rule.
- **`set_by` is never defaulted to a placeholder.** The route calls
  `audit_actor(..., default="")` instead of its usual `"unknown"`, and the store refuses an
  empty author — this repo has already shipped a write that stored `set_by: "unknown"` and
  produced a row nobody could correct.
- **A write over an unreadable existing set is refused** rather than appended blind.
- **The `MAX_RULES` cap is enforced on write, not read.** A reader that truncated would
  silently stop claiming callers it used to claim, with no symptom. Every pattern runs
  against every caller, so the count multiplies request cost.
- **One malformed stored row does not take the set down**, and is **named** in the note
  with its consequence — a row an operator believes is in force but which cannot compile is
  the dangerous case.
- **Deleting a rule that is not there reports "no longer present"**, not "deleted", so a
  no-op cannot read as a removal.

The write is **ADMIN** (`roleGate` → a real `disabled` attribute on all five controls, not
a tooltip) because a rule reassigns real money, and it is a POST with a body so it cannot
be reached by editing a URL. **A refusal is a 200 that changed nothing** — the surface
branches on `written`, never on the status code.

Gates: 39 tests in `test_caller_rule_store.py`, 5 service-level, 17 in
`test_caller_rules_panel.test.ts`. **16/16 store mutations and 17/17 panel mutations
killed.** Two panel holes were found by mutation and closed: a `roleBlocked`-occurrence
count of `>= 6` let an individual control lose its gate, so each of the five is now pinned
by its own expression; and the `BotoCoreError` arm of the store had no test at all, because
every fake raised `ClientError`.

##### Tier 1 (EXACT) attribution is LIVE for one path (2026-11-18)

**`attribution_is_live` in `core/inference_profiles.py` has said since it was written that
"the agents must pass the profile ARN where they currently pass a model id". Nothing did.**
Measured 2026-11-18: 16 ACTIVE AVA profiles, **0** CloudWatch metric series dimensioned by
one. The profiles existed and no caller used them, which is the whole reason per-agent
Bedrock cost was pro-rata.

`resolve_profile_arn` + `bare_model_id` (in `core/inference_profiles.py`) and
`judge_invocation_target` (in `services/evaluation_runner.py`) close the caller half.

**PROVEN END TO END, not merely created.** This module's own docstring warns that a created
profile which nothing invokes attributes nothing, so the proof is the log, not the create
response:

```
resolved target : arn:...:application-inference-profile/<id>   (via the shipped resolver)
invocation      : OK
logged modelId  : arn:aws:bedrock:us-east-1:<acct>:application-inference-profile/<id>
```

Cost Explorer can now group that spend exactly. **One path, not the estate** — this is the
evaluation judge.

**The safety property outranks the attribution.** A profile wraps ONE model, so passing its
ARN as `modelId` *changes which model serves the request*. A cost mislabel is a reporting
error; a wrong match here would answer a user with a different model. So:
- matching is **exact** on the bare model id, after stripping only a cross-region routing
  prefix (`us.`/`eu.`/`apac.`/`global.`/`us-gov.`);
- **`bare_model_id` is deliberately not a normaliser** — no version trimming, no family
  folding, no case folding. `claude-sonnet-4-6` and `claude-sonnet-5` are adjacent versions
  of one family and exactly the pair a well-meaning normaliser would collapse. Mutation
  confirms both: a prefix match and a version-trimming variant are each killed.
- **a non-AVA profile is never commandeered**, even when it wraps precisely the right
  model — that would attribute our spend to a customer's cost centre and depend on a
  resource we do not own;
- a non-`ACTIVE` profile is refused (passing one fails the call);
- when several AVA profiles wrap the model, the one naming the agent wins; otherwise the
  choice is **name-sorted** so it cannot drift with AWS's listing order, and using another
  agent's profile is reported as a **substitution**, never as an agent match.

**Two properties protect evaluations from this feature:**
- **An explicit `model_id` is passed through unchanged.** Only the default (`None`)
  resolves. A harness pinning a judge model must not be silently scored by another.
- **Any failure falls back to the bare model id**, with the reason logged once per process.
  Attribution is a reporting nicety; running the evaluation is the job.

**The gap this exposed, and the one profile that closed it.** The judge invokes
`us.anthropic.claude-sonnet-4-6`; the only AVA eval profile wrapped
`anthropic.claude-sonnet-5`. So wiring alone changed nothing and said so. One profile —
`ava-evaluation_judge-us-anthropic-claude-sonnet-4-6`, built with the module's own
`build_specs` so its name, tags and 93-char description match the existing 16 — made it
live. Remove with:
```
aws bedrock delete-inference-profile --region us-east-1 \
  --inference-profile-identifier ava-evaluation_judge-us-anthropic-claude-sonnet-4-6
```
`JUDGE_AGENT_ID` is gated, because `profile_name()` is a pure function of (agent, model):
renaming the constant orphans the profile and attribution silently stops.

**us-west-2 has 0 profiles, and provisioning them there would buy almost nothing —
a correction to an earlier recommendation in this file.** Measured 2026-11-18, the regions
split completely differently depending on the denominator, and quoting one without it is
how the wrong conclusion got drawn:

| denominator | us-east-1 | us-west-2 |
|---|---|---|
| **platform inference** (human excluded) | **99.8%** — 25,437 calls, 16.7M tokens | 0.2% — 15 calls |
| all inference, by tokens | 60.1% | 39.9% |
| all inference, by **dollars** | 3.2% | **96.8%** |

us-west-2's 96.8% of *dollars* is **one human IAM user's** 19,219 Claude Opus 5 calls.
Opus costs roughly 30× Nova per token, which is how 39.9% of tokens becomes 96.8% of the
bill. **A human is not a use case** (`claimable: false`), so an inference profile there
would attribute a developer's interactive usage to nothing anyone wants charged. AVA's own
inference is 99.8% us-east-1, which is exactly where the profile work landed.

So "follow the money into us-west-2" was the wrong read. The money there is not agent
traffic.

Gates: 22 tests in `test_profile_arn_resolution.py`, 9 in `test_judge_profile_routing.py`,
**13/13 mutations killed**.

##### Bedrock prompt/completion capture was turned ON (2026-11-18)

`textDataDeliveryEnabled` is now `true` in **us-east-1 and us-west-2** (it was `false` in
both, which is why the invocation log carried identities and token counts but no bodies).
Verified by a probe whose own prompt came back out of the log, with a clean before/after
boundary in the data: records from before the change have `inputBodyJson: null`, the probe
after it carries both prompt and completion.

**Both exposures this created are now CLOSED** (2026-11-18), by
`backend/scripts/harden_bedrock_invocation_logs.py`:

- **Retention.** `us-west-2` had **no policy at all**, so prompt bodies there would have
  been kept forever — and that is the region carrying a human developer's interactive
  traffic, the most sensitive content in either group. Both groups are **120 days** now,
  matching what us-east-1 already used. The script **re-measures the oldest event before
  applying and REFUSES a window that would delete data** unless `--allow-deletion` is
  passed; oldest events were 79 and 83 days old, so **nothing was deleted**.
- **KMS.** Neither group used a CMK. Both now use a per-region customer-managed key
  (`alias/ava-bedrock-invocation-logs`, ~$1/month each). **The key policy is the part that
  usually fails**: CloudWatch Logs encrypts on AVA's behalf, so the policy must grant
  `logs.<region>.amazonaws.com` and must be scoped by
  `kms:EncryptionContext:aws:logs:arn` — without the condition the key could encrypt or
  decrypt any log group in the account. Verified narrow in both regions.

**VERIFIED BY INGESTION, NOT BY THE API ACCEPTING THE ASSOCIATION.** A `kms=yes` read-back
only proves the call succeeded. A wrong key policy makes ingestion fail *silently*, and an
empty invocation log would take out cost attribution, the model-in-use predicate and the
EOL exposure read at once — each reporting an honest-looking zero. So a real Bedrock call
was made afterwards and its record was **read back out of the encrypted group**, which
proves decryption works too.

Associating a CMK encrypts data **from that point forward**; it does not re-encrypt what
was already stored. The ~95 MB written before 2026-11-18 remains under AWS-owned
encryption.

Revert is one command:
`backend/scripts/toggle_bedrock_text_capture.py --apply --disable`. That script reads the
current config and re-puts it with one field flipped, because
`put_model_invocation_logging_configuration` **replaces the whole object** — composing a
fresh one by hand silently drops the CloudWatch role, the S3 destination, or the other
three delivery flags.

Note for diagnosis: `ispresent(input.inputBodyJson)` in Logs Insights returns **0** even on
records that plainly carry the field, so it is the wrong instrument for "is the body
there". Read the raw `@message`.
- **Key Features**:
  - Live AWS spend from Cost Explorer
  - Budget vs actual tracking
  - Cost anomaly detection
  - Spend by model and service
  - 12-month forecast
  - Provider cost comparison (multi-cloud)
  - Unit economics calculator
  - Token economics analysis
  - Chargeback allocation
  - Optimization recommendations
  - **Capacity Management** (NEW): AWS Service Quotas monitoring for AI services
- **Tabs**: Dashboard, Planning, Capacity, ROI, Task Fit, Business Value, Unit Economics, Token Economics, Chargeback, Optimization, Cost Anomalies
- **Live Data**: AWS Cost Explorer, AWS Budgets (`DescribeBudgets` via `governCostApi.budgets()` — live budget-vs-actual, now the primary source across FinOps, the Command Center budget card, and `useGovernanceAggregator`, replacing the hardcoded `BU_BUDGETS` mock), AWS Service Quotas
- **AgentCore compute cost is now real (Wave-4)**: per-agent AgentCore compute was structurally `$0.00` because
  CPU and memory hours were never fetched — a zero that looked like a measured zero. It is now the real Cost
  Explorer "Amazon Bedrock AgentCore" service line, allocated across runtimes by metered CPU/memory hours, so
  the per-agent figures sum to the actual bill: **$0.3033** over a 30-day window, with `/cost/agent-costs`
  reporting `live: true` and source `cost-explorer+cloudwatch-agentcore`. The published list rate is used only
  as *relative weights* between the two metered dimensions while the total stays pinned to the billed line —
  window-matched, the list-rate estimate read $0.1227 against a real $0.3033 (about 2.5x low), which is
  precisely why it is not usable as a value.
- **"Value Creation Trend" is now "Monthly AWS Spend Trend" (Wave-4)**: the chart plots real Cost Explorer
  months (Apr $5,236 · May $5,933 · Jun $8,759 · Jul $10,967 · Aug $24,218 · Sep $1,596 MTD), and the savings
  series and the ROI line have been **removed** rather than re-sourced, because no realised-savings source
  exists anywhere in the platform. The partial current month is flagged four ways so the drop cannot be read as
  a real decline: an MTD label, a lighter fill, a legend entry, and a caption.
- **Selectable spend period**: the Cost Explorer panels are scoped by a five-preset control — month to date,
  last month, 3 months, 6 months, 1 year — defined once in `finops/spendWindow.ts` and threaded to the backend
  as `months` + `months_offset`. Two presets are the same *length*, so a bare `months` number cannot express
  them: month-to-date and last month are both one calendar month and differ only in where the window ends.
  Specifics worth knowing before touching this:
  - **The control renders as the FOOTER of the AWS Spend card**, not as its own card and not in the page header.
    In both of those earlier spots it read as a page-wide filter and was missed entirely.
  - **Changing the period does not blank the area.** The window-driven hooks (`useAwsCost`,
    `useAwsCostDetail`, `useAwsCostEnhanced`, `useTokenCosts`) split their phase in two: `loading` means
    "nothing to display yet" and is true only on first mount, while `refreshing` means a fetch is in flight over
    figures already on screen. Stale figures stay rendered, dimmed, under an "Updating…" pill — the pill is
    required, not decoration, because for a moment last period's numbers sit under the new period's label.
  - **`months_offset` must be in every cache key and every effect dep array.** MTD and last month are both
    `months=1`, so omitting it makes the two indistinguishable and switching between them silently no-ops.
  - **Some sources cannot honour a long window.** Trend, anomalies, per-use-case spend and AgentCore costs take
    `days` with a 90-day cap (by-resource, 14). Panels backed by those label the window they are *actually* on
    (`cappedLabel`) instead of inheriting the page heading — a 90-day series under a "1 year" heading is the
    mislabelling this module keeps removing.
  - **Going deeper than ~13 months needs CUR**, not more offsets: Cost Explorer's API retention ends there.
    `spendWindow.ts` documents the seam (add a `{ kind: 'range' }` variant). Note that enabling CUR does **not**
    backfill — history starts at first delivery.
- **Partial Live**: Spend, forecast, anomalies, by-model costs, budgets, capacity quotas, and per-agent
  AgentCore compute cost are live; chargeback and TCO models are illustrative, and realised savings / ROI have
  no measured source and are no longer charted. ROI-tab savings remain a declared projection (4-year net ÷ 48),
  not a measurement.
- **Route**: `/govern/finops`
- **Core Pillar**: See It

### Capacity Management (FinOps sub-tab)
- **Purpose**: Monitor AWS service quotas and limits to prevent capacity breaches that could halt AI workloads.
- **Key Features**:
  - Real-time quota usage monitoring
  - At-risk alerts (>80% used) and critical alerts (>90% used)
  - Quota increase request submission
  - Usage trend charts (7-day history)
  - AI services focus: Bedrock, SageMaker, Lambda, CloudWatch, IAM
- **Tracked Quotas**:
  - Bedrock: Model invocations/min, provisioned throughput, guardrails
  - SageMaker: Endpoint instances, training jobs, notebook instances
  - Lambda: Concurrent executions, function count
  - CloudWatch: Custom metrics, alarms, dashboards
  - IAM: Roles, policies per account
- **Live Data**: AWS Service Quotas API, CloudWatch usage metrics
- **Route**: `/govern/finops?tab=capacity`

### Audit & Incidents
- **Purpose**: Guardrail activity feed, incident management, audit logs, and compliance evidence. Full traceability for regulators.
- **Key Features**:
  - Real-time guardrail event stream
  - Incident register with lifecycle tracking
  - CloudTrail AI activity integration
  - Compliance evidence export
  - Event filtering and search
- **Live Data**: AWS CloudTrail, Bedrock ApplyGuardrail events
- **Partial Live**: CloudTrail events are live; incident lifecycle is illustrative
- **Route**: `/govern/audit`
- **Core Pillar**: Show It

### Data Governance
- **Purpose**: AI-ready data management: quality, lineage, provenance, domains, and access control.
- **Key Features**:
  - Data quality rules and validation
  - Data lineage visualization
  - Agent data profiles
  - Access control tracking
  - Knowledge architecture (GraphRAG, Ontology, Taxonomy, Glossary)
  - **Knowledge Bases** (NEW): live Bedrock Knowledge Base inventory (Knowledge Bases tab)
  - **AI Estate Inventory** (NEW): live tagged-resource inventory of the AI estate (`/govern/data/inventory`)
  - AI readiness assessment (7 dimensions)
  - Maturity journey roadmap
- **Knowledge Bases** (NEW): a "Knowledge Bases" tab (`data/KnowledgeBaseGovernance.tsx`) lists the account's Amazon Bedrock Knowledge Bases (name, status, storage type, embedding model, data sources) with summary tiles and breakdowns by storage type and embedding model.
- **AI Estate Inventory** (NEW): an "AI Estate Inventory" page (`/govern/data/inventory` → `govern/data/AiEstateInventory.tsx`) over `governInventoryApi.resources()` (`GET /govern/governance/inventory`, live source `resourcegroupstaggingapi:GetResources`) lists every tagged AWS resource supporting the AI estate, grouped by service (sorted by-service bar chart), with an `ai_related` flag derived from the service namespace (bedrock/sagemaker/etc.) plus ai/genai/llm/agentcore tag heuristics. Summary tiles cover total resources, AI-related count, distinct services, and distinct tag keys, with an AI-related-only filter. ~500 resources (incl. bedrock-agentcore/lambda/eks); account IDs are masked server-side; live-but-empty accounts show an honest empty state.
- **Sub-routes**:
  - `/govern/data/agents` - Agent Data Profiles
  - `/govern/data/lineage` - Data Lineage
  - `/govern/data/inventory` - AI Estate Inventory (live)
  - `/govern/data/access` - Access Control
  - `/govern/data/quality` - Data Quality
  - `/govern/data/graphrag` - GraphRAG
  - `/govern/data/ontology` - Data Ontology
  - `/govern/data/taxonomy` - Data Taxonomy
  - `/govern/data/glossary` - Business Glossary
  - `/govern/data/readiness` - AI Readiness Assessment
  - `/govern/data/maturity` - Maturity Journey
  - `/govern/data/metadata` - Metadata Management
- **One readiness ladder (Wave-4)**: two divergent 7-dimension readiness ladders coexisted, one on a 0-5 scale
  and one on a 0-100 scale, and they contradicted each other on the same screen — observed live before the fix,
  Access Governance read **40% vs 20/100** and Audit Trail **40% vs 95/100**. They are reconciled onto one
  scored ladder, and the Data Governance landing tile now reads 14% → **38/100** ("6 of 7 dimensions scored ·
  target 85").
- **Adoption is a separate ladder (Wave-4)**: the three adoption signals that had been mixed into readiness
  became their own "Adoption Maturity" ladder, moved into `dataReadinessEngine.ts` as a pure function over
  primitives so the engine keeps its no-fetch / no-UI property and stays unit-testable. A declared invariant
  forbids rescaling either ladder into the other — that rescaling is what produced the original contradiction.
- **Data Quality is unscored, and says so**: it is the one unscored dimension of the seven, because AWS Glue
  Data Quality returns `live: false` in this account. It contributes no points and is excluded from the scored
  count rather than being scored as a zero.
- **Live Data**: AWS Glue Data Catalog, AVA service approvals, Amazon Bedrock Knowledge Bases (`governKnowledgeBasesApi.list()`, live source `Bedrock Knowledge Bases`), AI estate tagged-resource inventory (`governInventoryApi.resources()`, live source `resourcegroupstaggingapi:GetResources`)
- **Route**: `/govern/data`
- **Core Pillar**: Show It

### Governance Playbook
- **Purpose**: Decision framework for autonomous agents. Configure autonomy levels, design HITL gates, and establish A2A trust policies.
- **Key Features**:
  - Autonomy ladder (4 levels: Assisted, Semi-autonomous, Supervised, Autonomous)
  - HITL gate design patterns
  - A2A trust evaluator
  - AWS integration patterns
- **Live Data**: Illustrative (framework guidance)
- **Route**: `/govern/playbook`

### Multi-Cloud Governance
- **Purpose**: Unified governance across AWS Bedrock, Azure AI Foundry, Google Vertex AI, and SaaS platforms.
- **Key Features**:
  - Dashboard: Fleet risk overview, KPIs, emergency controls, posture by provider
  - Inventory: Unified agent list with filtering by provider/status
  - Registry: Tools, MCP servers, permissions, human oversight, A2A trust
  - Providers: Cloud and SaaS provider cards with **connector configuration**
  - Analytics: Cost trends, performance metrics, migration planning
  - Policies: Cross-provider policy enforcement and compliance
- **Multi-Cloud Connectors** (Aug 2026):
  - AWS: Native (always connected)
  - Azure: Azure AD + Cost Management API (costs, AI Foundry agents)
  - GCP: Service Account + BigQuery (billing export, Vertex AI agents)
  - SaaS: ServiceNow (Now Assist / AI Agent Studio), Salesforce (Agentforce), Copilot Studio
    (Power Platform) — all OAuth2 client_credentials, agent inventory + license-based cost
  - Pega Infinity: OAuth2 client_credentials against the Constellation DX API. **Backend only
    — no UI row yet**; configure via `POST /api/v1/govern/multicloud/configure/pega`. Reads
    `GET /prweb/api/application/v2/ai-agents`, falling back to a customer-nominated list data
    view (`agent_data_view`). Requires the `PegaRULES:PegaAPI` and `PegaRULES:PegaAPIDX`
    access roles (not granted by default from Pega 25.1.2), rule `Status = API` on each data
    view, and egress allowlisting on the Pega side (Pega Cloud is deny-by-default inbound).
    `token_path` and `dx_api_path` are both overridable — set them for alias-routed,
    multitenant, or **Pega Launchpad** tenants (Launchpad is a separate product from
    Platform/Infinity with its own DX API docs; confirm the prefix, don't assume it)
- **Credentials**: Stored in AWS Secrets Manager (`ava/connectors/azure`, `ava/connectors/gcp`,
  `ava/connectors/servicenow`, `ava/connectors/salesforce`, `ava/connectors/copilot-studio`,
  `ava/connectors/pega`)
- **Connector envelope — counted, never ORed**: `multicloudApi.status()` returns `counts`
  (`total` / `configured` / `connected` / `unconfigured` / `rejected` / `unavailable` /
  `incomplete` / `unmeasured`) and a `note` naming which providers are in which bucket. Six of
  those fields partition the fleet and sum to `total`; `configured` sits outside the partition
  because it reports field presence only and overlaps every failure bucket. `live` used to be
  `any(connector.connected)`, so one working provider of six badged the whole surface live —
  it is now a floor meaning "at least one provider returned data" and is **not** what the
  header pill renders; `connectorFleetPill` renders `n of m connected` (emerald only when
  `n > 0`, slate at 0 — an unconfigured connector is idle, not broken). Measured 2026-09-26:
  **0 of 6 connected** — Azure and Copilot Studio hold credentials the provider rejects
  (HTTP 400), GCP / ServiceNow / Salesforce / Pega are unconfigured. One caveat the note
  states rather than hides: GCP's `connected` means the service account key loaded locally,
  not that Google answered. See `connector_fleet_provenance` in
  `services/multicloud_connector_service.py`, which follows `_store_provenance`'s shape.
- **Live Data**: `multicloudApi.status()`, `multicloudApi.allCosts()`, `multicloudApi.allAgents()`
- **Route**: `/govern/multi-cloud`

### Agentic Coding
- **Purpose**: Govern AI-powered coding assistants - Claude Code, Kiro, Copilot, Cursor.
- **Key Features**:
  - API routing compliance tracking
  - Code context exposure monitoring
  - Shadow usage detection
  - Tool-specific policies
  - **Harness governance**: Kill-switch, tool tiers, validation panels
  - **Path Jailing**: Block access to sensitive paths (secrets, credentials, SSH keys)
  - **Policy-Reality Drift Detection**: Compare declared policies vs actual behavior
- **Live Data**: AVA developer AI API, AWS CloudTrail
- **`claude_code` metrics are unmeasured, and say so**: the `claude_code` CloudWatch namespace has zero metrics
  in this account (us-east-1 and us-west-2 both checked), so `/agentic-coding` returns `live: false` with
  `tasks: 0` and a note stating that a 0 here is unmeasured, not a clean bill of health. The autonomous-on-prod
  calculation behind it was corrected in Wave-4 (keyed on the `(repo.org, repo.name, autonomy_level)` pair and
  summing only `level == full`, instead of every task on a production repo), but the corrected path cannot be
  exercised end to end until the namespace has data.
- **Route**: `/govern/dev-tools`
- **Sub-routes**:
  - `/govern/path-jail` - Path Jailing Rule Editor
  - `/govern/policy-drift` - Policy-Reality Drift Dashboard

### Path Jailing Rule Editor
- **Purpose**: Manage path access rules for AI coding assistants. Block access to sensitive files and directories.
- **Key Features**:
  - 18 default blocked patterns (secrets, .env, credentials, SSH keys, AWS config, etc.)
  - Custom rule creation with glob, regex, or exact match patterns
  - Enable/disable rules without deletion
  - Pattern testing tool (check if a path would be blocked)
  - Recent violations panel (empty — no recorder is wired; see below)
  - Harness-specific overrides (different rules per tool type)
- **The test tool matched nothing at all, and said so as "allowed"**: `_matches_pattern`'s glob arm built its
  regex with chained `str.replace` calls that rewrote each other's output — the escape loop double-escaped
  `\`, then `'*' → '[^/]*'` edited the `(?:.*/)?` the `'**/'` step had just produced, then `'?' → '[^/]'` broke
  that group's syntax. `**/.env` compiled to `^([^/]:.[^/]*/)[^/]\.env$`, so **every one of the 18 default
  patterns failed against the path it names**, and the endpoint answered *"Path is allowed - no blocking rules
  match"* for `.env`, for SSH keys, and for `../../etc/passwd` alike. Rewritten as a single-scan
  `_glob_to_regex`; `**/` is now zero-or-more path components, so `**/.env` matches a bare `.env` too. Two
  sibling defects fell out of the new tests: the REGEX arm normalised the **pattern's** backslashes to `/`,
  turning every `\.`/`\d`/`\w` in an operator's rule into something else, and there was no traversal or
  absolute-path pre-check, so structural refusals were reported as rule misses. Traversal detection now comes
  from `core.path_jail.check_traversal` — the enforcer's own function, not a second copy. 53 tests in
  `tests/test_govern_path_jail_matcher.py`, one per default pattern plus a both-implementations-agree pass.
- **Both fabricated verdicts removed from the UI.** `PatternTestTool` caught a failed request and synthesised
  a verdict from `path.includes('.env') || path.includes('secret')`, rendered in the same green *"Would be
  ALLOWED"* panel as a real answer — with the backend down, everything else was reported safe. It now shows
  "No verdict available". The Add Rule form previewed an unsaved rule with
  `path.includes(pattern.replace(/\*/g, ''))` — substring containment, ignoring `pattern_type` entirely — and
  now calls `POST /govern/path-jail/test-pattern`, so the preview runs the same matcher as enforcement.
  Failed toggle/delete/save no longer `catch {}` silently; they surface what did not happen.
- **The "violation audit log" was five hardcoded literals.** This entry previously claimed *"Live Data: Backend
  rule store, violation audit log"*. There is no audit log. `govern_path_jail.py` held five `PathJailViolation`
  literals under the comment `# Sample violations for demo` — invented operator identities
  (`developer@example.com`, `analyst@example.com`), fixed 2026-08-03 timestamps, and `matched_rule_id`s
  cross-referenced to real default rules so the detail panel would check out. `GET /violations` served them with
  no provenance field at all, which is why the page's own honesty gate could not catch it: there was no `live`
  flag to gate on, so five fabricated accusations rendered in the panel a reader uses as evidence. The list is
  now empty and the response carries the slice's `live` / `source` / `note` triple — `live=False`,
  `source="no-recorder"`, and a note stating that `core.path_jail` enforces at its call site but publishes
  nowhere, so the count is **unmeasured, not zero**. The violations tab and its two stat tiles now say that
  instead of *"Path jail is working correctly"*. A matching fabrication, `"violations_blocked_30d": 23` in
  `_collect_path_jail_evidence`, is deleted rather than corrected: the collector's `provenance="illustrative"`
  marking makes sense for the pattern and violation-type lists (they are the real shape of the config) but a
  bare integer has no shape — it reads as a measurement, and a reader who skips the provenance field walks
  away with a number they can quote.
- **Live Data**: Backend rule store (in-memory, resets on restart). **No** violation feed: the violations
  endpoint is honest-degraded to `live=False` with an empty list.
- **Route**: `/govern/path-jail`
- **API**: `POST /test` (path vs all rules, incl. structural refusals), `POST /test-pattern` (one pattern vs one
  path, for previewing a rule that does not exist yet — no structural checks, `matched` not `would_be_blocked`),
  `GET /violations` (empty + `live=False` + note until a harness reports violations here)

### Policy-Reality Drift Dashboard
- **Purpose**: Detect when actual AI assistant behavior deviates from declared governance policies.
- **Key Features**:
  - Drift KPIs: Total findings, compliance gap %, worst offender, time since last analysis
  - Drift-by-type visualization (donut chart): TIER_VIOLATION, PATH_VIOLATION, UNKNOWN_HARNESS
  - Sortable/filterable findings table with CloudTrail evidence
  - Bulk resolve capability for remediated drift
  - Worst offenders panel (top 5 users/harnesses by drift count)
  - 7-day trend chart (new findings vs resolved)
  - Policy comparison view (expected vs actual diff)
- **`approval_bypass` deleted, not implemented (Wave-4)**: a fourth drift type was evaluated and then
  `pass  # Don't flag yet`, while a live pie slice, a legend entry and a filter chip all pointed at that dead
  code path — so the chart read "no approval bypasses detected" when nothing had ever been detected against.
  No approval signal exists to detect with: the approval store is unprovisioned and returns 0 rows, and queue
  rows carry no CloudTrail correlation key. The type was therefore removed from the model, the donut, the
  legend and the filters rather than left as a permanently-empty category. The three surviving drift types
  (TIER_VIOLATION, PATH_VIOLATION, UNKNOWN_HARNESS) are unaffected.
- **Live Data**: AWS CloudTrail, policy store
- **Route**: `/govern/policy-drift`

### Third-Party Risk
- **Purpose**: Manage AI vendor risk with due diligence questionnaires, contract tracking, and exit strategies.
- **Key Features**:
  - Vendor DDQ management
  - Contract tracking
  - Concentration analysis (per-model attribution from the catalog's real `output_modalities`, with a
    minimum-population floor before a severity is assigned — see Risk Management)
  - Exit strategy planning
  - **Vendor IAM Access Review**: Real IAM roles/policies (`ListRoles`/`GetRole` + `RoleLastUsed`, attached and inline policy documents) correlated with IAM Access Analyzer findings (`ListAnalyzers`/`ListFindingsV2`, incl. unused-access); risk derived from external-access findings, wildcard permissions, and stale usage
- **Live Data**: `governIamApi.vendorAccess` (live source `iam+access-analyzer`, or `iam` when Access Analyzer is unreachable; honest mock fallback on missing permissions). DDQ, contract, and exit-strategy tracking remain illustrative (TPRM patterns).
- **Route**: `/govern/risk?tab=third-party`

### Operations
- **Purpose**: AIOps control room for the agent fleet — health, incidents, alerts, SLAs, changes, capacity, and GRC reporting.
- **Tabs**: Ops group (Overview, Fleet Health, Incidents, On-Call, Changes, Alerts, SLAs, Runbooks, Capacity) and GRC group (Compliance, Evidence, Metrics)
- **Live Data**:
  - `governOperationsApi.fleetStatus()` — fleet health (Overview, Fleet Health)
  - `governOperationsApi.activeAlerts()` — firing alerts mapped from CloudWatch Alarms in ALARM state (Overview, Alerts)
  - `governOperationsApi.opsMetrics()` — MTTR, CFR, and fleet health (Overview, Availability). Not uptime: see the Fleet Health note below.
  - `governCapacityApi.quotas()` / `.alerts()` — AWS Service Quotas usage and capacity-breach alerts (Capacity)
  - `governOperationsApi.ssmManagedInstances()` / `.ssmRunbooks()` / `.ssmCommandHistory()` — AWS Systems Manager Fleet Manager, read-only (Runbooks)
  - `governXRayApi.getServiceGraph()` / `.getTraceSummaries()` / `.getTraceDetails()` — live AWS X-Ray service map, recent trace summaries, and per-trace segment detail (Traces (X-Ray))
- **Systems Manager Fleet Manager** (NEW, read-only): The Runbooks tab surfaces managed instances (`describe_instance_information`), the document/runbook catalog (`list_documents`), and command history (`list_commands`) from SSM (live source `ssm`). Execution (`SendCommand`/`StartAutomationExecution`) is intentionally not wired — the Run control is disabled with the label "Read-only - execution not enabled in this build".
- **X-Ray Service Map** (NEW): a "Traces (X-Ray)" tab (`operations/ServiceMap.tsx`) renders the live service graph (`GET /govern/xray/service-graph` — node response time, error rate, throughput, downstream edges) and a recent-trace table (`GET /govern/xray/traces` — duration, HTTP status, fault/error/throttle/partial flags); clicking a trace loads `GET /govern/xray/traces/detail` into a segment-tree detail drawer. Badges gate on the graph/trace `live` flags with an honest empty state when tracing is not enabled.
- **MTTD reports "Not Measured" (Wave-4)**: mean time to detect used to render `0` styled emerald "Excellent" —
  the worst possible presentation of a missing number. `ttd_minutes` has zero writers repo-wide, so there was
  never a value behind it. The tile now says "Not Measured" and names what is missing:
  `DescribeAlarmHistory` works and carries usable onset timestamps, but 0 of the account's 85 alarms cover
  AI/Bedrock/AgentCore, so wiring real MTTD requires creating such an alarm first.
- **"Fleet Availability" was three wrong claims on one tile (2026-09-08)**: `OpsMetrics.tsx` `AvailabilityTab`
  rendered `summary.fleet_health_pct` as **Fleet Availability**, captioned
  `${measurement_period_days}-day measurement window`, in unconditional `text-emerald-600`. All three were
  false. The value is `FleetStatusSummary.pct_healthy` — a point-in-time share of agents reporting healthy —
  and nothing in the platform samples agent health over time, so no window applies to it. Worse, when every
  agent's health resolves to `UNKNOWN` (the current state: the CloudWatch health probe finds no datapoints),
  `pct_healthy` is a hard `0.0`, so the tile drew a **green 0.00% availability** for a fleet nobody measured.
  Fixes: `fleet_health_pct` is now `Optional[float] = None` on `OperationsMetricsSummary` and `number | null`
  in `client.ts`, the service returns `None` when `total == 0 or unknown >= total`, the tile is labelled
  **Fleet Health** with the caption "healthy agents, right now", and the unmeasured state renders `—` in
  slate with a tooltip. This is the same treatment `mttd_minutes` and `sla_compliance_pct` already carried —
  `fleet_health_pct` was the third field in that model with the defect and the last to be converted.
  Verified live: `GET /operations/metrics/summary` now returns `fleet_health_pct: null` where it sent `0.0`.
- **SLA detail claimed `live=true` for seeded data (2026-09-08)**: `get_sla_detail` ran its own DynamoDB
  query, fell back to `self._mem_slas` on a miss, then returned `live=True, source="computed"` **either
  way** — so a seeded SLA definition served the detail view under a green badge. It now reads through
  `_load_sla_targets`, the same loader `list_slas` uses, whose docstring already promised "every SLA read
  reports the same provenance". Seeded reads return `live=false, source="memory"` plus a note. Side effect,
  intentional: an SLA the list cannot show is no longer reachable via detail, so the two views can no longer
  disagree about where an SLA came from. Verified in-process — a memory-only SLA returns
  `live=False / source=memory / note="Seeded SLA definition …"`.
- **Partial Live**: Fleet status, CloudWatch alarms, ops metrics, Service Quotas, and SSM Fleet Manager reads are live (per-payload gated); alert rules/mutations and the On-Call tab remain mock. MTTD and fleet health are explicitly unmeasured (both `null`).
  - **CORRECTED 2026-11-24, twice over.** This line read "the Incidents, On-Call, and SLA tabs remain mock"
    and "the SLA current-values (99.95 / 150 / 0.1) are hardcoded targets, not measurements — a Batch 3
    item". Both halves are now false: Incidents and SLAs read the Operations table (`source: dynamodb`),
    and every SLA value on the page is a CloudWatch measurement. The hardcoded triple is gone.

#### SLA grading — what the numbers are, and the two ways they were misread

Each target is graded over its own `measurement_window` against CloudWatch, and the evaluator
**omits a target it cannot compute, with a reason**, rather than filling it with a plausible value:

| metric_type | measured from | aggregation |
|---|---|---|
| `latency` | per-runtime `AWS/Bedrock-AgentCore` `Latency` | **p99, worst member** of the cohort — percentiles do not average, so the mean of five p99s is not the p99 of the five populations |
| `error_rate` | `(UserErrors + SystemErrors) / Invocations` at Sum | **ratio of sums** across the cohort, which does aggregate correctly |
| `throughput` | `Invocations` at Sum / the denominator in `target_unit` | ratio of sums |
| `availability` | forwarded fleet health | `null` while every discovered agent resolves to UNKNOWN |

Only the narrow `Name|Operation|Resource` dimension set is queried. AgentCore publishes each runtime
metric twice — the other copy carries `ComputeType` and is a wider aggregate — and accepting both
double-counts the same runtime. It cannot move a max-of-p99, but it doubles the query cost and becomes a
real defect the moment the aggregation changes.

**Read the value in its declared unit, not as a percentage.** `current_value` and `target_value` come
back in the unit `target_unit` names, because the evaluator converts (`p99_ms * per_ms`), so a target
authored in seconds is answered in seconds. Until 2026-11-24 `SLACompliance` published neither
`metric_type` nor `target_unit`, and the UI therefore rendered every row as a percent: a 201,826.9ms p99
became `201826.90%`, the header published a mean of three millisecond values as `Overall Compliance
98147.13%`, and the compliance bar — width `min(value, 100)%`, colour `value >= 99.5 ? emerald` — drew
**every breached latency target as a full-width green bar beside a "Breached" badge**, since any
millisecond figure clears both thresholds. Never infer the unit from `metric_type`: labelling a
seconds-denominated target `ms` is a 1000× misstatement on the number a breach is read from.

**Read `agents` as declared scope, not measured coverage.** A target naming five runtimes where two have
published a series is graded on those two and still reports five. Closing that needs a measured-subset
field on all four evaluator arms; until then the list answers "which runtimes is this target about",
not "which were measured".

**An availability target can be arithmetically inexpressible, and the response says so.** A ratio is only
as fine as its denominator. Measured on the reference fleet for November 2026: **78 invocations
fleet-wide, 0 SystemErrors**, so the finest availability the sample can state is `100/78 = 1.28` points —
the only reachable values are 100% or ≤98.72%, and a 99.9% floor cannot be distinguished from a perfect
score. `sample_size`, `finest_resolvable_pct` and `precision_note` carry that as facts rather than prose,
and `precision_note` is set **only** when the target is tighter than the sample can express, so its
presence is the signal. The same reasoning is why the SLA templates kept their availability defaults
while their latency tiers were rewritten: availability targets are volume-dependent, not
workload-dependent, so lowering the default would overfit one sparse estate.

**The latency template tiers are agent-shaped: 15s / 30s / 45s / 60s.** They were 50 / 200 / 500 /
1000ms — web-service numbers against multi-turn LLM work. Measured across the reference fleet's runtimes
with real p99 data, **all four old ceilings passed zero runtimes**, including Dev/Test at 1000ms against
a fastest agent of 9.4 seconds, so a healthy fleet read BREACHED on every tier.
- **`Array.isArray` counted an empty live array as live (2026-09-08, latent)**: `OpsOverview`'s
  `ComplianceRiskSection` gated four sub-blocks on `Array.isArray(data?.x)`, which is `true` for `[]`. An empty
  array is also truthy, so the `|| MOCK_*` fallbacks below did not fire for it either. A payload carrying
  `riskTrend7d: []` would therefore have suppressed the Demo badge while leaving the block with no data, at
  which point `?? 74` / `?? 72` rendered a fabricated risk score of 74 — the top of the High band, painted
  rose — trending a fabricated +2 worse, under no badge. The gates now require content, not just a shape, and
  the literals are gone.
  **This was not reachable in the current build and the panel's rendering is unchanged** — verified by
  querying `GET /api/v1/govern/operations/metrics/summary`, which returns only `summary` / `live` / `source` /
  `note`. `data?.riskTrend7d` is always `undefined`, so all four blocks already fell to the badged mock. The
  fix is hardening against a shape the response type explicitly permits.
  Two related findings from tracing it: (a) `OpsMetricsSummaryResponse` in `api/client.ts` declares
  `frameworkCompliance`, `riskTrend7d`, `upcomingDeadlines` and `policyViolations` as optional top-level
  fields, but the endpoint nests everything under `summary` and never sends them — so **these four blocks can
  never go live as written**, and the type suggests otherwise; (b) the old `?? 74` / `?? 72` were copies of
  `MOCK_RISK_TREND_7D`'s last and first scores, which is why the fabricated values were indistinguishable
  from the mock on screen.
- **Remaining fallback-sweep findings closed (2026-09-08)**: the MEDIUM/LOW tail of the same sweep.
  - **SLA breaches**: `useSLABreaches` required `response.live && response.breaches.length > 0`, so a live
    response reporting **zero** breaches — the best possible result — was replaced by three fabricated
    breaches (INC-2847/INC-2846) and the badge flipped to demo. Now honours the live flag alone. `SLACenter`
    was also not reading the hook's `isLive`, so seeded rows drove the "Breaches This Month" count, its
    "N active" caption, and the four breach tiles; all now render `—` / "breach records not connected" when
    the store is not live. Same for **Avg Error Budget**, which showed a seeded `57.1%` and now gates on
    `budgetsLive`.
  - **EU AI Act Art. 73 obligations were derived from a substring match**: audit-derived incidents took
    `reportable: severity === 'critical' || 'high'` and `reportClockDays: 2 | 15`, where `severity` itself is
    inferred by substring-matching the event summary. That turns a text guess into a **statutory reporting
    deadline**. Those rows now carry `reportableAssessed: false` and render "classification pending" — not a
    clock badge, and not "not reportable", which is an equally strong claim. Their permanent `status:
    'detected'` is documented as the only honest reading of "an audit event exists" rather than a lifecycle.
  - **Data Quality composite**: this one was *already* disclosed — `ScorecardStrip` excludes it from its live
    count and shows "N/M live" — so the ten illustrative dimension scores were deliberately left in place
    rather than blanked. Only the tile's own `source` string was corrected, which described how the composite
    was computed but not what from.
- **On-call showed a staffed rotation during a coverage gap (2026-09-08)**: `OpsOverview`'s on-call card
  gated correctly on `onCallLive`, then *inside* that branch fell back to `MOCK_ON_CALL` field by field
  (`onCallData.primary?.name ?? MOCK_ON_CALL.primary`). The backend returns `live=true` with `primary=None`
  in two real rotation-gap states: PagerDuty reporting nobody on call
  (`govern_operations_service.py:1405`) and stored shifts existing while none covers `now` (`:1372-1381`,
  where `live=len(shifts) > 0`). Either one rendered **"Sarah Chen / Platform SRE / until 18:00 UTC /
  Backup: Marcus Williams"** beside the pulsing green live dot — so an uncovered rotation looked fully
  staffed and a responder would page someone who is not on it. The live path now renders **"No one on call"**
  in rose with a red card border; `MOCK_ON_CALL` is confined to the `!onCallLive` branch. Verified by
  intercepting the endpoint with `live:true, primary:null` — the card reads "No one on call / Rotation
  reported no active shift" with no mock names leaking.
  > **Superseded 2026-09-25 — this fix over-fired.** `onCallLive && !primary` is not a coverage gap. See
  > "Ops Overview: all six sources went live:true…" below.
- **Ops Overview: all six sources went live:true and the honesty gating stopped working (2026-09-25)**:
  every gate in `OpsOverview.tsx` was written when 4 of 6 operations sources reported `live:false`, so
  "did the source answer" and "does the answer contain a value" were the same question. The DynamoDB stores
  became reachable-but-empty, `_store_provenance` correctly started reporting a measured zero as
  `live=True`, and the whole gating layer inverted: `allLive` became true, the header showed a solid green
  **"Live (Operations APIs)"** pill, and `KpiSource` took its `if (live) return sub` branch for all six
  cards — **not one hero card carried any qualifier** while three rendered placeholder zeros as confident
  coloured numbers.
  - **Fleet Health `0.0%` in rose**: all 36 discovered agents resolve to `UNKNOWN` (the CloudWatch health
    probe finds no datapoints) and `pct_healthy` is a plain `float = 0.0` on the wire, so a fleet whose
    health was never determined read as a total outage. The frontend first derived measurability from the
    counts in the same payload, using the backend's own rule for this quantity
    (`_compute_metrics_summary`: `None if fleet.total == 0 or fleet.unknown >= fleet.total`).
    Renders `—` + "36 of 36 agents report unknown health".
    > **Completed 2026-09-26 — the rule moved to the backend.** `FleetStatusSummary.pct_healthy` (and
    > `avg_health_score`, which averaged an all-UNKNOWN fleet to a confident `0/100`) are now
    > `Optional[float] = None`, `_fetch_fleet_status` applies `total > 0 and unknown < total` at source and
    > attaches a note naming which of the two unmeasured states it is in, `_compute_metrics_summary`
    > forwards `pct_healthy` straight into `fleet_health_pct` instead of re-deriving the gate, and
    > `client.ts` types both as `number | null`. `OpsOverview` reads the null rather than recomputing it,
    > and the hero `measured` count for `fleet` is a `typeof === 'number'` test — never truthiness, since a
    > genuinely measured `0%` outage is falsy.
  - **SLA Compliance `0.0%` in rose**: zero SLA targets defined. The backend's own note for this state read
    *"NOT A MEASUREMENT: overall_compliance_pct=0.0 and the compliant / at_risk / breached counts of 0 below
    are placeholders required by the response schema, not findings"*. `slas.length` is the field that says
    whether any of it means anything — the same test `_compute_metrics_summary` applies before publishing
    `sla_compliance_pct`. Renders `—` + "No SLA target evaluated", trend dropped.
    > **Completed 2026-09-26.** `overall_compliance_pct` is now `Optional[float] = None` on **both**
    > `SLAListResponse` and `SLAComplianceReportResponse` (the report forwards the list's value verbatim, so
    > a non-Optional float there would have 500ed the report endpoint on the None), `_fetch_slas` computes
    > `None` when nothing was evaluated, and the note no longer has a placeholder number to excuse.
    > `slas.length` is kept as the frontend gate so a stale backend still cannot slip a `0` through.
  - **MTTR `0m` in EMERALD GREEN**: zero resolved incidents reading as "we resolve every incident
    instantly". `mttr_minutes` (and `cfr_pct`) are now `Optional[float]` on the backend and `number | null`
    in `client.ts`; joins `mttd_minutes`, `fleet_health_pct` and `sla_compliance_pct`, which were already
    nullable.
  - **Two fabricated targets were being printed on the LIVE path**: `MOCK_SLA_COMPLIANCE.target` (99.5%) and
    `MOCK_MTTR.targetMinutes` (15m), plus a 3-breach trend, all under the green badge. Nothing live defines
    either target, so the live sub-lines now state what the payload actually carries (`compliant/evaluated`
    SLAs; the MTTR measurement window) and the live SLA variant comes from the backend's own
    breached/at-risk tallies rather than a comparison against a target this system does not hold.
  - **`KpiSource` is three-state, not two**: live-and-measured (bare sub-line), live-but-unmeasured (slate
    *Not measured* chip), not-live (amber Demo badge). A Demo badge is the wrong label for an absent value —
    nothing seeded is on screen. Unmeasured values get `variant="muted"`, never `success` and never `danger`:
    an unmeasured value is neither good news nor bad news. The Fleet Health pulse also goes slate-and-still,
    since a pulse implies a live reading of something.
  - **The on-call card was the worst of them**: a red **"No one on call — rotation reported no active
    shift"** is a *confirmed coverage-gap alarm*, and it was firing on `onCallLive && !primary` — which an
    empty-but-reachable rota satisfies. So "PagerDuty was never configured and no shift has ever been
    defined" was paged out as "we have a hole in the rota right now", and the correctly-written
    "Not connected" branch was **dead code** because it gated on `!onCallLive`. The gate is now keyed on
    **`CurrentOnCallResponse.shifts_defined`** (`models/govern_operations.py:672`), an `Optional[int]` that
    exists precisely so the alarm does not have to be gated on free-text prose:

      - `shifts_defined === 0` — no rotation was EVER configured. **Not an incident**; neutral slate, and the
        copy asks the reader to connect a rotation. This is the live state today (`source="dynamodb"`,
        `shifts_defined: 0`, note naming `PAGERDUTY_API_KEY`).
      - `shifts_defined > 0` — rotations exist and none covers this hour. A **real coverage gap**, and the
        only arm that earns rose.
      - `shifts_defined === null` — the source cannot report a count (the PagerDuty path answers for the
        shift it found, not for the roster, so `govern_pagerduty.py` always returns null here). Renders as
        not-configured, because under-alarming an unconfigured integration is a smaller lie than asserting an
        unconfirmed gap, and the `note` is printed verbatim for the reader.

    Consumed in `OnCallCenter.tsx:432,457` and `OpsMetrics.tsx:1467`, typed and documented at
    `client.ts:7189`. An earlier draft of this section said the response "carries no shift count" and listed
    adding one as an open item — that was superseded within the same wave and is **not** an open item.
  - **The page pill counts MEASURED sources, not reachable ones** (still a count, never an OR): green Live
    only at 6/6 measured, amber "Mixed (N of 6 measured)" otherwise, and a new slate
    "Connected · 0 of 6 measured" for reachable-but-nothing-measured — which is not a Demo badge, because the
    integrations work. A measured zero *is* a measurement for a count (alerts, incidents), so those two are
    measured whenever reachable; a ratio with no denominator is not.
  - **Also corrected in the same file**: the Incident & Alert Feed badge read
    `source={alertsLive ? 'CloudWatch Alarms' : 'PagerDuty'}`, so whenever only the incident half was live it
    credited **PagerDuty** — unconfigured here; those rows come from the DynamoDB incident store. It now
    enumerates the live contributors, and the empty state counts them instead of asserting "the live feed is
    connected and currently clear" off one of two sources.
  - **Latent, not fixed**: `ComplianceRiskSection`'s framework rows compute
    `Math.round((fw.controlsPassed / fw.controlsTotal) * 100)` with no zero guard — `NaN%` if a live
    `frameworkCompliance` row ever arrives with `controlsTotal: 0`. Unreachable today (the backend never
    populates that field, so the rows are always the mock behind a Demo badge).
- **Capacity "Projected Runway" was a literal 90 for every live account (2026-09-08)**: `mapServiceQuota`
  set `growthRate: 0`, with the stated intent that runway/forecast "degrade to neutral values rather than
  fabricating a growth curve". `0` defeated that intent twice — it rendered as a measured `+0%/wk`, and
  because `daysUntilHit` returns `Infinity` for `growthRate <= 0`, **every** live quota was filtered out of
  the runway calculation, so `projectedRunway` fell through to its literal `90`. The tile therefore read
  "90d · until first quota hit" in neutral styling regardless of usage, and could never reach its own amber
  (<30) or red (<14) thresholds. `growthRate` and `daysUntilHit` are now nullable; the tile reads
  `—` / "growth history not available".
  Driving the fixed page surfaced two further defects that the literal `90` had been masking, both live
  under the `Live (AWS Service Quotas)` badge: AWS returns `0 / 0` for quotas whose limit is not published,
  and (a) `getUsagePercent(0, 0)` produced **`NaN`**, rendering "NaN% used" per card and **"AVG HEADROOM
  NaN%"** in the KPI row — the existing guard covered only the empty-array case, not a zero limit; (b)
  `daysUntilHit`'s `current >= limit` check treated `0 >= 0` as *saturated*, returning a 0-day runway that
  dragged the whole-account KPI to **"0d" in red**. Both fixed: such quotas now show `NO LIMIT` /
  "no limit published" and are excluded from the headroom average and runway.
  Measured on the running app: Projected Runway `90d → —`, Avg Headroom `NaN% → 100%`, 4 quotas showing
  `NO LIMIT`, 57 showing `growth n/a`, and no `NaN` anywhere on the page.
- **Agent risk tier was guessed from the agent's name (2026-09-08)**: `useReportsLiveData.inferRiskTier()`
  classified an agent's governance risk tier by substring-matching its **name** (`trading`/`credit` →
  critical, `customer`/`fraud` → high, `internal`/`support` → medium) and fell through to **`low`** — the
  most permissive tier — for everything else. The result rendered as a "Low" risk badge on live discovered
  agents in `AgentResourceInventory` (4 render sites) beside a `LiveDataBadge`, so an unreviewed production
  agent whose name matched no keyword read as *assessed low risk*. `inferRiskTier` is deleted and the
  `RiskTier` union gains an explicit **`unassessed`** member rendering "Not assessed" in dimmer slate than
  `low` — an absent assessment must not read as a passing one. The deployments path's placeholder
  `riskTier: 'medium'` is now `unassessed` too. Keeping it in the union (rather than making the field
  optional) keeps the `RISK_TIER_CONFIG` lookup total, so all four render sites report it with no extra
  branching.
- **A literal 25-minute MTTR was computed inside the live branch (2026-09-08)**:
  `metrics/auditMetrics.ts`'s `computeIncidentSummaryFromEvents` returned `mttrMin = resolved7d > 0 ? 25 :
  MTTR_TARGET_MIN`, and that value is rendered by `AuditMetricsPanel` as **"Incident Resolution (MTTR)"** — a
  board-tier KPI — under a `LiveDataBadge` reading "Metrics computed from N live events", with a RAG colour
  derived from it. An `AuditEvent` carries no resolution timestamp, so nothing there measures duration at
  all. The `resolved7d === 0` branch was the worse half: falling back to the *target* made an unmeasured
  metric read as exactly on target. Now `null`, which `computeVariance`/`ragForVariance` already handle as
  `rag: 'na'` per the metric contract's documented "null = not yet captured"; the tile renders `—` with
  "not measured — audit events carry no resolution time" (it would otherwise have printed the string
  `"null min"`).
- **`ControlPlanePillars.tsx` is dead code (2026-09-08)**: it carries `score: pd?.score ?? 75`, which would
  render a grade **C** and a 75%-wide score bar for a pillar with no data. It has **zero importers** — the only
  two mentions of it in the repo are comments (`FleetPostureSection.tsx:4`, `postureColor.ts:8`). Left
  unfixed deliberately and recorded here instead: it belongs with the other delete-rather-than-badge files,
  not on the honesty backlog.
- **Route**: `/govern/operations`

### Reports
- **Purpose**: Board-ready governance reporting aggregating live evidence across the platform.
- **Key Features**:
  - Landing cross-source summary (`useReportsDataSummary`) badged "N/M live sources" across AgentCore, Guardrails, Deployments, Compliance, Security, Risk, Fleet
  - Agent Resource Inventory (`useAgentResourceData`) — agents joined from AgentCore discovery + guardrail telemetry + AVA deployments
  - Framework Compliance (`useFrameworkCompliance`) — per-framework coverage from `complianceApi.getPosture()`
- **Live Data**: `useReportsDataSummary`, `useAgentResourceData`, `useFrameworkCompliance` (each source badged live/mock per payload; empty states instead of fabricated values)
- **Route**: `/govern/reports`

---

## Compliance Framework Coverage

The **Compliance Center** tracks 15 frameworks totalling **826 controls**. There is exactly one
catalog: it is authored as `COMPLIANCE_CENTER_FRAMEWORKS` in `mockData.ts`, projected to
`backend/src/data/compliance_catalog.json` by `scripts/generate-compliance-catalog.mjs`, and read
from there by `core/compliance_catalog.py` — so the counts below are simultaneously what the
checklist renders, what `GET /govern/compliance/posture` returns, and what
`GET /govern/compliance/catalog` lists. Verified against the live endpoint on 2026-10-22.

**These numbers changed on 2026-10-22 and the change was a correction, not growth.** The table used
to carry the backend's own hand-written totals (301 across the 15, with `cri-fs-ai-rmf` at 45 against
the checklist's 274) because `FRAMEWORK_META` was a second catalog. The `Controls` column is now
derived; `Was` records what the backend previously claimed, so a dashboard reader comparing against
an older report can see which side moved.

`Framework` is the `framework_name` the API returns — the catalog's short name, because it is
rendered into a fixed-width truncating label. `Instrument` is the `full_name` served by `/catalog`.

| Framework | Id | Instrument | Focus | Controls | Was |
|-----------|----|------------|-------|----------|-----|
| SR 26-2 | `sr26-2` | SR 26-2 — Model Risk Management | Interagency model risk management (FSI); AI scope is AVA's reading | 36 | 16 |
| NIST AI RMF | `nist-ai-rmf` | NIST AI RMF 1.0 | US federal AI risk management (GOVERN, MAP, MEASURE, MANAGE) | 62 | 15 |
| EU AI Act | `eu-ai-act` | EU AI Act (Regulation 2024/1689) | European AI regulation: risk classification, conformity | 65 | 19 |
| Data Sensitivity | `data-sensitivity` | Data Sensitivity — Pre-Deployment Checks | Data classification and handling | 13 | 14 |
| AWS RAI Lens | `aws-rai-lens` | AWS Well-Architected — Responsible AI Lens | AWS Responsible AI lens | 35 | 35 |
| CRI FS AI RMF | `cri-fs-ai-rmf` | CRI FS AI RMF — Financial Services AI Risk Management | Financial services AI risk, industry-specific | 274 | 45 |
| OSFI E-23 | `osfi-e23` | OSFI E-23 — Model Risk Management (2027) | Canadian model risk (FSI): governance, validation | 26 | 15 |
| ISO 42001 | `iso-42001` | ISO/IEC 42001:2023 — AI Management Systems | AI management system standard, certification-ready | 61 | 16 |
| OWASP LLM | `owasp-llm-top10` | OWASP Top 10 for LLM Applications (2025) | LLM security: prompt injection, data leakage | 22 | 24 |
| MITRE ATLAS | `mitre-atlas` | MITRE ATLAS — Adversarial Threat Landscape for AI Systems | Adversarial ML: threat modeling, mitigations | 74 | 14 |
| NAIC | `naic-ai` | NAIC AI Systems Evaluation Tool | Insurance AI guidance: fairness, governance | 74 | 16 |
| NIST GenAI | `nist-genai-profile` | NIST Generative AI Profile (AI 600-1) | Generative-AI profile of the AI RMF | 12 | 12 |
| Colorado AI | `colorado-ai-act` | Colorado AI Act (SB 26-189) | Colorado AI Act | 6 | 6 |
| FINOS AIR | `finos-air` | FINOS AI Governance Framework (AIGF) | Open-source AI readiness, FSI patterns | 46 | 34 |
| HKMA ART | `hkma-art` | HKMA ART — Responsible Adoption of Artificial Intelligence | Hong Kong responsible-AI guidance (FSI): Accountability, Resilience, Trust | 20 | 20 |

Three of these are also registered under a second id spelling (`osfi-e-23`, `naic-model-bulletin`,
`colorado-sb-205`) so older attestation calls do not 404. Each alias entry is a *copy* of its
canonical entry, so the two can no longer be given different display names — the invariant
`useReportsLiveData.ts`'s name-based dedupe depends on. Aggregation excludes the alias side, which is
why `/posture` reports 15 / 826 rather than 18 / 932.

Of the 826, **24 carry a stored attestation and 14 of those reach a control**. The other 10 are stale
rows held under a `control_id` the catalog does not contain, and
`GET /govern/compliance/catalog/reconciliation` names every one of them rather than leaving the gap
to a comment. They are not re-pointed automatically: three could be resolved from their section
citation (`"GOVERN 1.6"` → `NIST-GV-1.6`) and seven have no correct target at all, and resolving the
three would raise reported coverage without anyone deciding to.

**HKMA ART is the only entry whose controls are all `not-started` with no seeded evidence**, and
that is deliberate. It was transcribed from the primary source (circular B1/15C and Annex A,
15 October 2026) days after publication, and nothing has been attested; seeding `pass` on an
accountability framework would be the failure the framework is about. Its `owner` fields are
likewise empty because Principle A.2 requires the *institution* to name owners.

Its 20 controls are **16 binding + 4 non-binding**. The 16 come from Annex A's nine Principles
(A.1-3; R.4 plus its four lifecycle sub-controls; R.5 plus its three risk areas; R.6; T.7-9). The
other 4 are the concepts in **Annex C, "Concept Note on Governance of Agentic Artificial
Intelligence"**, which states in its own introduction that it *"does not constitute specific
supervisory requirements at this stage"* — a discussion paper is to follow. They sit in a separately
titled category and carry no `criticality`, so they cannot be read as obligations. Do not merge them
into the Annex A categories.

Two facts about this framework that are easy to get wrong, both verified against the PDFs rather
than against secondary summaries:

- **It supersedes the HKMA "High-level Principles on Artificial Intelligence" dated 1 November
  2019** — stated in Annex A's Purpose section. The BRDR repository's own "Superseded Document"
  metadata field is *empty*, so anything scraping that metadata will miss the supersession.
- **There is no data-residency, data-localisation or cross-border-inference requirement.** Verified
  by scanning all three published PDFs for residency / localisation / cross-border / jurisdiction /
  geographic / inferencing terms: zero hits. The relevant obligation is data *governance*
  (Principle R.5.1) — fit-for-purpose data within approved parameters, PDPO compliance, contractual
  bars on provider re-use for training, and masking or pseudonymisation. Do not add a residency
  control.

### AWS service alignment, and the two fields that carry it

HKMA ART controls populate two `ComplianceControl` fields that **no previous framework used**, and
both are now rendered in the checklist's expanded control detail (`ComplianceCenter.tsx`):

- **`notes` → "Requirement detail".** Declared on the type long ago but populated by zero of the 806
  pre-existing controls, so surfacing it changes no existing checklist. It carries the obligation's
  own detail as published — e.g. that the kill switch must prevent *further actions*, not merely
  revoke access.
- **`awsServices` → "AWS services that help satisfy this".** New optional field,
  `{ name, role }[]`, rendered as chips with `role` as the tooltip.

**`awsServices` is not `autoDetectSource`, and conflating them would be a correctness bug.**
`autoDetectSource` names a service AVA actually *calls* to evaluate the control, and only the eight
evaluators in `govern_controls_service.py` are valid values. `awsServices` is implementation
guidance; listing a service there asserts nothing about whether it is deployed or whether the
control is met. Seven HKMA controls carry an `autoDetectSource`; those probes are **generic per
source** — they ignore `control_id` — so a PASS evidences that the source's subject exists, not that
the HKMA control is satisfied.

The mapping, by pillar:

| Pillar | AWS service | Control(s) |
|---|---|---|
| Accountability | AWS IAM / IAM Identity Center | `HKMA-A-2`, `HKMA-R-4.3`, `HKMA-R-5.3`, `HKMA-C-A`, `HKMA-C-C`, `HKMA-C-D` |
| Accountability | Amazon Bedrock model invocation logging + AWS CloudTrail | `HKMA-R-4.4`, `HKMA-C-A` |
| Accountability | AWS Config + resource tagging | `HKMA-A-3`, `HKMA-C-B` |
| Accountability | Amazon Bedrock AgentCore | `HKMA-A-3`, `HKMA-R-4.2`, `HKMA-C-B`, `HKMA-C-C`, `HKMA-C-D` |
| Resilience | Amazon Bedrock Evaluations | `HKMA-R-4.1` |
| Resilience | Cross-region inference | `HKMA-R-4.3` |
| Trust | AWS Well-Architected Agentic AI Lens | `HKMA-T-8`, `HKMA-C-D` |
| Trust | Bedrock Guardrails — Automated Reasoning checks, contextual grounding | `HKMA-T-7` |
| Trust | Amazon Macie / Amazon Comprehend | `HKMA-R-5.1` |

Four placement decisions worth not re-litigating:

- **Audit logging sits on `HKMA-R-4.4`, not under Accountability**, even though accountability is why
  you want it. R.4's "Auditable records" bullet is the control that actually names sources, models,
  model *versions*, configurations, inputs and prompts, so that is where the evidence belongs. It is
  cross-listed on `HKMA-C-A` because intent-anchored accountability needs the same trace.
- **Macie and Comprehend sit on `HKMA-R-5.1` (Data governance), not Trust.** PII discovery and
  redaction is precisely R.5.1's "minimise personal-data exposure ... by masking or using
  pseudonymous identifiers" requirement; the Trust pillar's privacy language is about customer
  treatment, not detection tooling.
- **Cross-region inference is a resilience control here, and it is only available as one because the
  guidance imposes no inferencing-location restriction.** If a future HKMA document adds one, this
  row is the first thing to revisit.
- **The "AWS Well-Architected Agentic AI Lens" is NOT the `aws-rai-lens` framework** already tracked
  in this Compliance Center, and it is not the "AWS Well-Architected ML" name that an earlier version
  of the doc wrongly used for the RAI Lens. Three different artefacts; keep the names exact.

One caveat recorded deliberately rather than smoothed over: Bedrock AgentCore is listed for policy
controls and evaluations because the *service* provides them, which is what this field is about.
Whether AVA's own wiring exercises them is a separate question — see the Cedar policy-layer and
AgentCore-evaluations notes elsewhere in the engineering history before claiming conformance from
the presence of these chips.

**The Governance Assessment wizard is a different, 12-entry inventory** (`REGULATORY_FRAMEWORKS` in
`assessment/governanceAssessmentFramework.ts`): `NIST_AI_RMF`, `EU_AI_ACT`, `SR_26_2`, `SR_11_7`,
`ISO_42001`, `CRI_FS_AI_RMF`, `OSFI_E23`, `NAIC_AI_BULLETIN`, `MAS_FEAT`, `SG_AI_FRAMEWORK`,
`APRA_CPG235`, `HKMA_ART`. Only 8 ids appear in both lists — the wizard adds SR 11-7, MAS FEAT, the
Singapore Model AI Governance Framework and APRA CPG 235, and lacks the 7 the Compliance Center
carries. A "11 frameworks" figure elsewhere in the docs predates HKMA ART; a "12 frameworks" figure
is correct if and only if it is talking about the wizard.

HKMA ART is also wired into the wizard's `REGION_FRAMEWORK_MAP.apac` (`GovernanceAssessment.tsx`),
and the APAC region description was extended to name Hong Kong — without that, selecting APAC would
never surface it.

An earlier version of this table listed "Singapore MAS", "Hong Kong HKMA" and "AWS Well-Architected
ML". The first belongs to the wizard's list (as MAS FEAT), and the third was a wrong name for the
AWS RAI Lens. The second was correct to remove at the time — HKMA was then in neither inventory —
but **it is now in both**, as `hkma-art` in the Compliance Center and `HKMA_ART` in the wizard,
added 2026-10-21 when the HKMA published the ART Framework.

---

## Data Source Status

Govern displays a mix of live AWS data and illustrative mock data.

### Fully Live Data Sources
- Use cases, business cases, maturity assessments, operating models (AVA Plan APIs)
- Deployments, frontier agents (AVA Build APIs)
- Guardrails, service approvals (AVA Secure APIs)
- Guardrail metrics (Amazon Bedrock CloudWatch)
- Model runtime metrics - invocations, latency, tokens, errors (CloudWatch AWS/Bedrock)
- Config compliance (AWS Config `DescribeComplianceByConfigRule`)
- AWS Config rules + per-rule compliance (`governControlsApi.configRules()`, ~710 rules, source `aws-config`)
- Control evaluation for auto-detected controls in the framework deep-dives (`governControlsApi.evaluate()`)
- Security findings (AWS Security Hub)
- Inspector2 vulnerability findings — real CVEs + fix-availability (`governSecurityApi.vulnerabilities()`, source `inspector2`)
- AI activity trail (AWS CloudTrail)
- Fleet status, firing alerts (CloudWatch Alarms), and ops metrics/MTTR (Operations module; MTTD is **not**
  measured and reports "Not Measured")
- Resource-tag governance and scope coverage — the scan behind the Agentic Fleet registry/access pillars and the
  Agent Registry `governanceStatus` derivation (`GET /governance/resource-tags`, source
  `resourcegroupstaggingapi:GetResources`; 29/59 governance-tagged, 15/59 scope-tagged, 33/36 agents joined)
- Per-agent AgentCore compute cost — the Cost Explorer "Amazon Bedrock AgentCore" service line allocated across
  runtimes by metered CPU/memory hours (`/cost/agent-costs`, source `cost-explorer+cloudwatch-agentcore`)
- Per-identity token counts and per-model cost for Developer AI Usage / Shadow AI — Bedrock invocation logs via
  Logs Insights with the log group resolved from `GetModelInvocationLoggingConfiguration`, plus paginated
  CloudTrail (source `cloudtrail+bedrock-invocation-logs`; unrated models return `null`, never a default rate)
- Service Quotas usage and capacity alerts (AWS Service Quotas)
- SSM Fleet Manager reads — managed instances, runbook catalog, command history (AWS Systems Manager, read-only; source `ssm`)
- Vendor IAM access — IAM roles/policies + IAM Access Analyzer findings (source `iam+access-analyzer`)
- Per-invocation telemetry — Bedrock model-invocation logs via CloudWatch Logs Insights, metadata only (source `bedrock-invocation-logs`)
- SageMaker ML Lineage — artifacts, contexts, associations; ~31 entities from a seeded training->model->endpoint pipeline (source `sagemaker-lineage`; honest empty state when the account has none)
- SageMaker Model Monitor data-quality drift — baseline constraints vs monitor-results `constraint_violations.json` read from S3 via an on-demand analyzer (`governSageMakerApi.modelMonitor()`, `GET /govern/sagemaker/model-monitor`; Model Monitor scheduling is in AWS maintenance mode, so drift comes from the analyzer, not a live schedule)
- Bedrock inference profiles and prompt routers (sources `bedrock-list-inference-profiles` / `bedrock-list-prompt-routers`)
- Bedrock RAG evaluation jobs + S3-parsed per-metric mean scores (`governEvalsApi.jobs()` / `scores()`, sources `ListEvaluationJobs` / `S3 eval results`)
- Bedrock Knowledge Base inventory (`governKnowledgeBasesApi.list()`, source `Bedrock Knowledge Bases`)
- AI estate tagged-resource inventory — tagged AWS resources supporting the AI estate, grouped by service with an `ai_related` flag (`governInventoryApi.resources()`, source `resourcegroupstaggingapi:GetResources`; account IDs masked server-side)
- X-Ray service map, trace summaries, and trace detail (`governXRayApi.*`)
- AWS Budgets budget-vs-actual (`DescribeBudgets` via `governCostApi.budgets()`)
- KMS key + alias inventory — encryption-at-rest evidence (`governKmsApi.inventory()`, source `kms:...`)
- Organizations Service Control Policies — preventive controls (`governScpApi.policies()`, source `organizations:...`; honest note when only the AWS-managed default exists or org access is denied)
- LLM output-quality derived metrics — telemetry-derived governance proxy published to `AVA/LLMQuality` by `core/llm_quality_producer.py` (harmful_rate, groundedness, refusal_rate, tokens_per_response, plus eval-derived relevance/coherence/citation when present); a derived proxy, not a direct per-response measurement

### Partially Live Data Sources
| Data Source | Live Slice | Illustrative |
|-------------|------------|--------------|
| Model Inventory | Bedrock catalog + runtime + cost | Risk tiers, attestation metadata |
| Model Evaluations | Bedrock eval-job list + per-metric mean scores from S3 (Model + RAG) | Per-query RAG "studio" drill-down, published benchmarks |
| Cost & FinOps | Spend, forecast, anomalies, by-model, budgets, per-agent AgentCore compute | Chargeback, TCO models; realised savings / ROI have no source and are not charted |
| Agent Registry | Agent inventory, tag-derived `governanceStatus` (33/36 joined), AWS provider cost | Per-agent cost attribution, scope level, incident count, owner (hardcoded by the live mapper) |
| Agentic Fleet | Registry / access / security pillars (tag scan + controls), guardrail telemetry count | Visualization and interoperability pillars; per-agent scope, environment, model, and policy |
| Developer AI / Shadow AI | Per-identity tokens, per-model cost, anomalies (CloudTrail + invocation logs) | Per-harness `claude_code` metrics — the CloudWatch namespace is empty, so the route returns `live: false` |
| Data Governance readiness | 6 of 7 scored dimensions (38/100, target 85) | Data Quality — AWS Glue Data Quality returns `live: false`, so the dimension is unscored |
| Operations | Fleet status, CloudWatch alarms, MTTR, Service Quotas, SSM reads | MTTD (unmeasured), SLA current-values, incidents, on-call |
| Audit Trail | CloudTrail + guardrail events | Incident lifecycle |
| Compliance Status | AWS Config rules | Framework attestations |
| Risk Register | Security Hub + Inspector2 vulnerabilities + use case risks; per-model concentration attribution | Controls, issues |
| Model Lineage & Drift | SageMaker ML Lineage graph + Model Monitor data-quality drift (on-demand analyzer, S3) | Safety/hallucination drift KPIs, Clarify SHAP (blocked by AWS maintenance mode) |
| Third-Party Risk | Vendor IAM + Access Analyzer | DDQ, contracts, exit strategies |
| Prompt Governance | Guardrail telemetry + per-invocation metadata | Reasoning trace analysis |

---

## Technical Architecture

### Live Data Integration Pattern

```
Frontend Component
    |
    v
useHook (e.g., useAwsCost, useGovernModels)
    |
    v
API Client (src/api/client.ts)
    |
    v
Backend FastAPI (control_plane/backend)
    |
    v
AWS APIs (Bedrock, CloudWatch, Cost Explorer, Config, Security Hub, CloudTrail)
```

### Key Hooks
- `useGovernModels` - Bedrock model catalog and metrics
- `useAwsCost` - Cost Explorer data
- `useGovernanceAggregator` - Cross-module metrics
- `useLiveKPIs` - Real-time governance KPIs
- `useAgentRegistry` - Agent inventory
- `useControlEvaluation` - Config compliance
- `useGuardrailMetrics` - Guardrail templates + fleet telemetry (2 requests total, any fleet size)

### Region Coverage in the UI

A count from one region and a count merged from five look identical on screen, so region reach is treated as
part of provenance rather than a deployment detail. Full tier model in
[`platform/docs/architecture/govern-module.md`](../../../../../docs/architecture/govern-module.md#region-architecture).

- **`governRegionsApi.scope()`** (`GET /api/v1/govern/regions/scope`) returns every Govern surface's *declared*
  region reach, read from the backend registry each route module populates at import time. Measured 2026-09-04:
  55 surfaces — **10 `multi-region`**, 31 `single-region`, 3 `account-pinned`, 11 `control-plane`. Use it to label
  a panel with the reach its data actually has; **do not hard-code a list of which surfaces aggregate** — that
  drift is the reason the endpoint exists. `RegionDiscoveryPrompt.tsx` generates its confirmation message from
  this endpoint (it previously claimed "aggregates across all governed regions", false for 45 of 55 surfaces).
- **`AwsRegionProvenance`** (`regions` on a multi-region response): `queried` / `reachable` / `unreachable` /
  `degraded`. `degraded` is a **subset of `reachable`** — the region answered but with `live: false`, so it
  contributed no data. When `unreachable` is non-empty the rendered total is a **floor, not a count**, and the
  surface must say so. An absent `regions` block means single-region *by construction*; it does **not** mean
  every region succeeded.
- **`guardrailsApi.storeStatus()`** (`GET /api/v1/guardrails/store-status`) reports the control-plane table's
  `table_name` / `control_region` / `governed_region` / `reachable` / `note`. A control-plane table has exactly
  one home region; when it is unreachable the response names the table **and** the region, never an empty list.

**`RegionCoverageBadge.tsx`** is where a `regions` block becomes something a viewer can read. Pass `noun` so the
tooltip can name what is a floor ("Agent counts", "Finding counts"). Four branches, and two of them render
**nothing** on purpose:

| Provenance | Renders | Why |
|---|---|---|
| `regions` null/absent | *nothing* | Single-region **by construction**. A badge here would assert coverage nobody measured. |
| one region, complete | *nothing* | The ordinary case. "1 region" on every card trains people to ignore the badge that matters. |
| `degraded` non-empty | slate `N/M live` | The region answered honestly and contributed nothing. Not an error, but the total covers fewer regions than it queried. |
| `unreachable` non-empty | amber `N/M regions` | The total is a **floor**. Outranks `degraded` even when both are true. |

**`FloorCountBadge`** (same file) is the non-region case of the same idea: a scan that hit its limit returns a
real number that is not the answer. It renders nothing when `truncated` is falsy, so callers pass the flag
through unconditionally. Live example: `risk-posture/security-hub` at `scan=200` returns `total: 200,
scanned: 200, truncated: true`, so `LiveSecurityPosture` reads **"≥200 active findings"** plus the badge, and
`GovernanceCommandCenter`'s severity tiles carry it too — "0 Critical" out of a truncated scan is not "no
critical findings", and that is the executive view.

Mounted at (measured 2026-09-08, each verified rendering against a real 2-region governed set):

| Site | What the badge covers |
|---|---|
| `risk/LiveSecurityPosture.tsx` | Security Hub finding counts, beside the `≥`-prefixed total |
| `risk/SecurityPostureCard.tsx` | two badges — Security Hub findings, and Inspector2 vulnerabilities separately |
| `GovernanceCommandCenter.tsx` | Security Findings card; the executive view is where "0 Critical" is most likely to be read as fact |
| `FleetOverview.tsx` | the "(N from AWS)" discovery count, and the guardrail invocation/block line |
| `FleetScaleView.tsx` | gated on `server.summary` — over a client-side fallback the badge would claim coverage the fan-out never produced |
| `ModelManagement.tsx` | the Invocations KPI card, **not** the section header, which spans five different sources |
| `safety/LiveBedrockEvals.tsx` | evaluation job counts (gated on `live`) |
| `safety/LiveRuntimeSafety.tsx` | invocation counts, beside the intervention rate |
| `data/KnowledgeBaseGovernance.tsx` | knowledge base counts (gated on `isLive`) |
| `ModelLifecycle.tsx` | Bedrock catalog active/legacy/total — one badge, because a missing region moves all three |
| `LivePromptTelemetry.tsx` | the invocation record list; **no** `FloorCountBadge`, since "latest N" already says it is capped |
| `risk/ConcentrationRiskCard.tsx` | the model-share denominator |
| `FleetScaleView.tsx` | also the attention queue (`queueRegions`) and the model/provider breakdowns (`inventoryRegions`) |

`ModelManagement.tsx`'s Availability & Routing tab carries three more: model availability (a region that does not
answer hides models that only exist there, so this is not merely a smaller count), inference profiles, and prompt
routers.

### Coverage of the fan-out vs. availability per row

The badge answers "did the fan-out reach everywhere it claimed?". That is **not** the same question as "can I
actually invoke this from every region I govern?", and the Availability & Routing tab now answers both separately.
Three distinct region facts live on that tab:

| Surface | Question it answers | Source |
|---|---|---|
| `RegionCoverageBadge` in a card header | How much of the fan-out succeeded | the response's `regions` provenance block |
| **Routes To** column (profiles) | Where a profile sends inference traffic | `AwsInferenceProfile.regions` |
| **Listed In** column (profiles, routers) | Which governed regions returned the row at all | `available_regions` |

The profiles column was called `Regions` and was genuinely ambiguous against the badge; it is now **Routes To**,
with **Listed In** beside it, so the distinction is rendered rather than only described in a comment. A profile that
routes to five regions can still have been listed from one.

`ListedInCell` flags a row amber when its `available_regions` is smaller than the set of regions *any* row came back
from. That per-row denominator is derived from the rows, **not** from `regions.queried`: provenance says which
regions answered, and a region can answer while legitimately not offering the resource. Using `queried` would paint
every row amber the moment one region went unreachable — a coverage problem the header badge already reports.

Section A gained the same idea for the catalog: a **By Region** strip of how many models each region lists, plus an
amber line counting models not listed in every region. The headline "Models" tile is the **union** across regions, so
it is larger than what any single region can invoke; routing to a region that does not list a model fails at invoke
time. The strip is hidden when only one region answered, since every model is then trivially available in "all" of them.

### All mounts are render-verified (2026-09-08)

Every mount in the table above was driven in a browser against the live account with two governed regions
(`us-east-1`, `us-east-2`) and confirmed by its **tooltip**, not by its badge text. That distinction matters:

**The "complete" branch's tooltip omits the `noun`.** Only the amber (`unreachable`) and degraded branches
interpolate it. So two complete badges on one page both render the identical string `2 regions` and are
*indistinguishable* — you cannot prove which component read which response by scraping text. The reliable technique
is `page.route` interception of **one** endpoint, injecting `unreachable: ['eu-west-1']` into just its `regions`
block. That flips only that mount to amber, and the amber tooltip names the `noun`:

```
"2 of 3 governed regions answered. No response from eu-west-1, so Profile counts
 shown here are a floor, not a count."
```

Nothing but the response body is touched — no backend change, no AWS call, no governed-region change.

Two scraping traps cost real time here, both worth avoiding next drive:

- **`document.body.innerText` does not reliably surface `<th>` text**, and Tailwind `uppercase` means headers come
  back as `ROUTES TO` / `LISTED IN`. Use `$$eval('th', …)` and compare case-insensitively.
- **Sub-tabs render `role="tab"`, not `role="button"`** (`SubTabButton` in `ModelManagement.tsx`), and a bare
  `getByText('Compliance')` can hit the sidebar link and navigate away instead of switching tabs. Scope to
  `getByRole('tab', {name: …})`.

Gating paths, since three of these are several levels deep and read as "missing" otherwise:

| Mount | How to reach it |
|---|---|
| `ModelLifecycle` | `/govern/models` → tab **Compliance** → sub-tab **Lifecycle** |
| `ConcentrationRiskCard` | `/govern/risk` → tab **Third Party** → sub-tab **Analytics** |
| `FleetScaleView` breakdown (`inventoryRegions`) | `/govern/agents` → tab **Registry at Scale** → check **Use real registry data**. Only the `registry` variant renders it; the `/govern/fleet` Scale view does not. |
| `FleetScaleView` queue (`queueRegions`) | `/govern/fleet` → **Scale** |
| the three `ModelManagement` badges + `Routes To` / `Listed In` / `By Region` | `/govern/models` → tab **Availability & Routing** |

**A drive must widen the governed set to 2+ first.** At the single-region baseline `RegionCoverageBadge`, `Listed In`
and `By Region` all collapse to nothing by design, so an unwidened drive looks exactly like a broken one.

**Three of those are not on a landing page**, which is worth knowing before concluding a badge is missing: a drive
of `/govern/data` and `/govern/prompt-governance` found nothing because `KnowledgeBaseGovernance` sits behind the
**Knowledge Bases** tab, `LiveRuntimeSafety` behind the `/govern/safety/runtime` and `/govern/safety/evals` routes,
and `LiveBedrockEvals` behind `/govern/safety/evals` and `ModelManagement`'s `model-evals` sub-tab. Same class of
mistake as `FleetScaleView` being invisible until `fleetView === 'scale'`.

Provenance reaches components through the hooks that own the fetch: `useFleetScaleServer().regions`,
`useAgentRegistry().discoveredRegions`, `useGuardrailMetrics().regions`. All three are `AwsRegionProvenance | null`.

Verifying the amber/degraded branches does **not** require breaking the account. Intercept the surface's own
endpoint with Playwright `page.route`, mutate only the `regions` block, and leave everything else live — that is
how `LiveBedrockEvals` was distinguished from `LiveRuntimeSafety` on a page that renders both.

### Guardrail Telemetry: One Request, and the Window Matters

Three hooks used to loop `guardrailsApi.getMetrics(template_id)` — one HTTP call per guardrail, all of which
404'd while the template store was unreadable. They now share `guardrailTelemetryMetrics.ts`, which derives the
per-template map from a single `governGuardrailsApi.telemetry(days)` call. `guardrailsApi.getMetrics` is kept
**only** for single-guardrail detail views (`GuardrailObservability.tsx`); never loop it over a fleet.

- **Windows are deliberately different, and are not interchangeable.** `useGuardrailMetrics` requests **30 days**
  and returns `windowDays` — read it rather than hard-coding a label (`FleetOverview` tooltips are template
  literals over it). `useGovernanceAggregator` and `useDataGovernance` request **1 day** because they feed
  `guardrailEvents24h`, `recentGuardrailBlocks` and the "Events (24h)" cards. Widening those silently inflates a
  number whose label claims 24 hours.
- **`interventions` is not `blocked`.** An intervention includes PII masking that still returns a response;
  `blocked` counts refusals only, so `blocked <= interventions` always. Measured at 24h: 307 invocations,
  301 interventions, **0 blocked**.
- **`anonymized_count` is 0 per template on purpose.** CloudWatch has no per-guardrail masking metric. Use
  `anonymizedFromPolicies(telemetry)` for the real account-wide `SensitiveInformationPolicy` count (263 measured)
  and label it account-wide.
- **A template whose Bedrock guardrail was deleted is absent from the map**, not zero. Absent means *no
  measurement*; rendering it as `0` would report a quiet fleet where there is no fleet.

### Mock Fallback Behavior
When AWS integrations are unavailable, components fall back to mock data:
1. API call returns error or empty data
2. Component catches error in useEffect
3. Falls back to mock data from `mockData.ts`
4. Displays `MockDataBadge` indicator

### Data Source Indicators
- `LiveDataBadge` - Green indicator for live AWS data
- `MockDataBadge` - Amber dashed indicator for demo data

### Autonomy Levels
Autonomy levels use a single canonical source (`AGENT_SCOPE_META` in `autonomyLadder.ts`):
- Level 1: Assisted - Human approves every action
- Level 2: Semi-autonomous - Human approves high-risk actions
- Level 3: Supervised - AI acts, human monitors
- Level 4: Autonomous - AI acts independently within guardrails

See `AUTONOMY_LADDER_RECONCILIATION.md` for reconciliation details.

---

## Getting Started

### For New Users

1. **Start at the Landing Page** (`/govern`)
   - View every governance module as a card — **25 cards, counted from `GovernLanding.GOV_ITEMS` on
     2026-11-24** (this line read "all 17" until then, and was stale by eight). Count the array, not
     this sentence.
   - Use the "Core Only" filter to focus on the **10** Core modules (`CoreBadge.CORE_MODULES`, same
     date)
   - Check the Shadow AI alert banner for urgent issues

2. **Begin with Command Center** (`/govern/command-center`)
   - Get the executive view of your AI governance posture
   - See trust scores, compliance status, and risk exposure

3. **Explore by Pillar**
   - **See It**: Start with Agent Registry and Model Management to inventory your AI estate
   - **Govern It**: Use Compliance Center to assess your regulatory posture
   - **Show It**: Check Audit & Incidents for traceability

### For Administrators

1. **Connect AWS** - Use the Connection Wizard on the landing page
2. **Review Data Sources** - Expand the Data Sources panel to see integration status
3. **Configure Live Data** - Enable AWS integrations for real-time governance

### Module Guides

Each module includes inline help:
- **How to Use Guide** - Step-by-step usage instructions
- **Go Live Guide** - Instructions for enabling live AWS data
- **Setup Guidance** - Configuration requirements

### For Contributors: editing the compliance control catalog

`COMPLIANCE_CENTER_FRAMEWORKS` in `mockData.ts` is the single source of truth for the 826 compliance
controls. The backend derives its framework registry and every coverage denominator from a generated
projection of it, so **adding, removing or renaming a control or a framework requires regenerating
that artifact**:

```bash
cd platform/control_plane/frontend
node scripts/generate-compliance-catalog.mjs          # rewrite backend/src/data/compliance_catalog.json
node scripts/generate-compliance-catalog.mjs --check   # exit 1 if it is stale (for CI)
```

Forgetting is not silent. `npm test` fails on
`src/tests/test_compliance_catalog_drift.test.ts`, which re-derives the artifact and compares it
byte-for-byte, and names the regenerate command in the failure message.

Two things to know before editing:

- **A new framework id must appear in the catalog or its attestations 404.** `FRAMEWORK_META`
  membership is what the attestation PUT gates on, and it is now exactly the catalog's framework ids
  plus three legacy aliases. `backend/tests/test_govern_compliance_catalog.py` pins the ids that
  previously worked so none can lose its write gate.
- **A control's `id` is an attestation storage key, not a label.** Renaming one orphans every stored
  attestation under the old id — they stay in DynamoDB, keep being counted by `pass_count`, and
  resolve to no row on screen. The same test pins the 14 keys that currently resolve. If you must
  rename, migrate the stored rows in the same change.

The backend deliberately receives only `id`, `label` and `section` per control. Statuses stay on this
side because they are seeded literals; see `complianceCatalogSource.ts` for why shipping them would
break the `measured | attested | seeded` basis.

---

## Key Files

| File | Purpose |
|------|---------|
| `CoreBadge.tsx` | Core badge component, pillar legend, module registry |
| `GovernWrapper.tsx` | Shared layout wrapper for all Govern pages |
| `GovernPageLayout.tsx` | Standard page layout component |
| `DataSourceIndicator.tsx` | Live/Mock/Pending badge components + the "AWS Data Sources" panel, whose 50 rows are driven by measured probes (see below) |
| `ConnectionWizard.tsx` | Per-source setup guidance over the same probe results; imports the catalog from `DataSourceIndicator` rather than restating it |
| `CommandCenter.tsx` | Command Center module |
| `GovernanceCommandCenter.tsx` | Main command center / observability hub |
| `AgentRegistry.tsx` | Agent inventory and discovery |
| `FleetOverview.tsx` | Fleet-wide metrics and monitoring |
| `FleetIdentitySection.tsx` | AgentCore workload identities surface on the Fleet page |
| `ModelManagement.tsx` | Model catalog and governance |
| `FinOps.tsx` | Cost tracking and FinOps capabilities |
| `ComplianceCenter.tsx` | Framework compliance and attestations |
| `PromptGovernance.tsx` | Prompt guardrails and PII controls |
| `AuditIncidents.tsx` | Audit trail and incident management |
| `RiskManagement.tsx` | Risk register and controls |
| `ShadowAI.tsx` | Shadow AI detection |
| `TrustStackPage.tsx` | Trust Stack 3-layer model |
| `AgenticGovernancePlaybook.tsx` | Governance playbook |
| `MultiCloudGovernance.tsx` | Multi-cloud governance |
| `DevToolsGovernance.tsx` | Agentic coding governance |
| `DeveloperAiUsageView.tsx` | Developer AI usage tracking |
| `PathJailEditor.tsx` | Path jailing rule editor |
| `PolicyDriftDashboard.tsx` | Policy-reality drift detection |
| `LlmMonitoringPatterns.tsx` | LLM quality monitoring guidance |
| `autonomyLadder.ts` | Canonical autonomy level definitions |
| `mockData.ts` | Mock data definitions for fallback |

### Sub-module Directories

| Directory | Purpose |
|-----------|---------|
| `portfolio/` | Use Case Portfolio Lifecycle (board, pipeline, approvals, per-use-case detail) |
| `safety/` | AI Safety sub-modules (RAI dimensions, frontier, MAESTRO) |
| `data/` | Data Governance sub-modules (quality, lineage, GraphRAG) |
| `finops/` | FinOps sub-components (ROI, token economics, chargeback, capacity) |
| `risk/` | Risk sub-components (register, dashboard, TPRM) |
| `metrics/` | Metrics panels and scorecard components |

### New Files (Recent Additions)
| File | Purpose |
|------|---------|
| `portfolio/UseCasePortfolio.tsx` | The Use Case Portfolio shell: three tabs, the four headline tiles, the stage funnel with `now` / `ever` / `direct` and **no drop-off**, the per-use-case table, and the "what this board cannot join yet" card that names the structurally absent joins rather than drawing them as zeros |
| `portfolio/UseCasePipeline.tsx` | The drag-to-move stage board. **Twelve columns, not fourteen** - the terminal stages get a tray, because a column every card can be dropped into from anywhere is not a pipeline stage. Drop targets come from the server's `legal_next_stages`, never re-derived here; an empty stage collapses to a rail that keeps its name and its zero; a refused move springs the card back and shows the server's own message |
| `portfolio/UseCaseApprovals.tsx` | The gate report: the ready / blocked / no-gate-applies / not-in-lifecycle strip with its accounting identity printed on screen, the blocker chips, and the per-use-case requirement list fetched on expand. Unmeasurable renders slate, never rose |
| `portfolio/UseCaseDetail.tsx` | One use case: the two axes side by side, the transition form offering only moves the server will accept (plus `expected_current_stage`), the full stage history, and each join with its coverage note |
| `portfolio/useUseCasePortfolio.ts` | The board's data hook plus band labels, captions and stage icons. Derives **nothing** the backend did not send except `maxFunnelCount`, which is a rendering scale rather than a claim. `SOURCE_NOT_YET_READ` keeps "not tried yet" apart from `unavailable`, which asserts a read was tried and failed |
| `finops/CapacityManagement.tsx` | AWS Service Quotas monitoring for AI services |
| `PathJailEditor.tsx` | Path jailing rule CRUD and pattern testing |
| `PolicyDriftDashboard.tsx` | Policy vs reality drift detection and remediation |
| `LlmMonitoringPatterns.tsx` | LLM quality monitoring patterns and CloudWatch integration |
| `risk/VendorIAMAccess.tsx` | Real vendor IAM permissions audit (IAM + IAM Access Analyzer) |
| `LivePromptTelemetry.tsx` | Live guardrail aggregates + metadata-only per-invocation table |
| `ModelLineageViewer.tsx` / `useModelLineage.ts` | SageMaker ML Lineage graph viewer and hook |
| `operations/RunbookCenter.tsx` | Operations Runbooks tab incl. read-only SSM Fleet Manager |
| `data/KnowledgeBaseGovernance.tsx` | Live Bedrock Knowledge Base inventory (Data Governance → Knowledge Bases tab) |
| `operations/ServiceMap.tsx` | Live X-Ray service map, trace table, and segment-tree detail drawer (Operations → Traces (X-Ray) tab) |
| `AgentKillSwitchPanel.tsx` | The **real** agent kill switch (HKMA R.4.3), rendered by `EmergencyControls` on `/govern/fleet`. Per-agent picker over the discovered fleet, required `reason`, mandatory dry-run preview, then a live arm gated on a typed agent id. Attaches an inline IAM Deny (`AvaAgentKillSwitchDeny`) to the agent's execution role. Distinct from the fleet-action cards in the same panel, which are no longer simulated: the backend catalog (`GET /govern/agent-killswitch/fleet/catalog`) decides which of them have a real reversible AWS mechanism and are wired to one, and the rest render the specific thing that is missing. **No count appears here on purpose** — `achievable_count` and `total` are derived from the catalog rows, and the previous wording ("the eleven Cedar reference designs … remain simulated") was false in both halves by 2026-10-29 |
| `agentKillSwitchDerive.ts` | Every honesty gate behind the panel as pure functions — `armed === true` is the only input that renders as armed (`armed: null` is UNKNOWN, never "not armed"), all three limbs always render so an omitted one reads "did not report", a dry run can never be promoted to an enforcement, and a live run that applied nothing is named rather than passed off as success. Property-tested in `src/tests/test_agent_killswitch_derive.test.ts` |

---

## Core Module Implementation

Core badges appear on module cards and page headers via `CoreBadge.tsx`. Users can filter to "Core Only" view on the Govern landing page. All Core modules are wired to live AWS APIs with graceful mock fallback.

Module definitions in `CoreBadge.tsx`, copied verbatim on 2026-11-24:

```typescript
export const CORE_MODULES = {
  'command-center': { isCore: true, pillar: 'see' },
  'agents': { isCore: true, pillar: 'see' },
  'fleet': { isCore: true, pillar: 'see' },
  'models': { isCore: true, pillar: 'see' },
  'finops': { isCore: true, pillar: 'see' },
  'compliance': { isCore: true, pillar: 'govern' },
  'prompt-governance': { isCore: true, pillar: 'govern' },
  'use-case-portfolio': { isCore: true, pillar: 'govern' },
  'audit': { isCore: true, pillar: 'show' },
  'data': { isCore: true, pillar: 'show' },
} as const satisfies Record<string, { isCore: true; pillar: Pillar }>;
```

**The `as const satisfies` is load-bearing and this block previously got it wrong.** Until
2026-11-24 the snippet above was written as `export const CORE_MODULES: Record<string, { isCore:
true; pillar: 'see' | 'govern' | 'show' }> = { ... }`, which is not what the source says: a
`Record<string, ...>` **annotation widens the keys to `string`**, so `CoreModuleId` would become
`string`, a non-core id would compile, and the type-level gate would silently stop working. That is
proven by mutation and recorded in CLAUDE.md. A code block in a README is a copy with no gate on it,
so read the file rather than this snippet.

---

## Wave-4 Deep-Audit Remediation

A 122-finding deep audit of the Govern module drove this remediation. Batch 1 (correctness and honesty
gating, committed as `1f88cd33`) and Batch 2 (derived metrics) are landed, and their effects are folded into
the module sections above rather than kept in a separate changelog. The module-wide rules they established are
listed under [Data Provenance & Hardening](#data-provenance--hardening); the read-only IAM additions the live
routes depend on are enumerated in `platform/control_plane/docs/ava-govern-iam-permissions.md`.

### Still open (Batch 3, wire-live)

Each of these is currently rendered honestly (unmeasured, badged, or explicitly labelled a projection) and is
tracked to be wired to a real source:

- **Real fleet uptime.** The fleet surfaces a point-in-time healthy/total ratio, not uptime over a window.
- **Measured SLA current-values.** The SLA tab's current-values (99.95 / 150 / 0.1) are hardcoded targets.
- **Per-agent fleet enrichment.** Scope level, environment, model, and policy are hardcoded by the live
  mapper, so every fleet distribution built on them is synthesized rather than observed.
- **Per-agent cost attribution.** Cost Explorer cannot split Bedrock spend per agent, so per-agent
  `avgCostPerDay` stays `0` and badged rather than estimated. **RETRACTED 2026-11-02: this line said it
  "requires an activated cost-allocation tag", which is wrong** — an `InvokeModel` call is not a tagged
  resource and the `agent` key is not in `ListCostAllocationTags`, so there is nothing to activate. It needs
  APPLICATION inference profiles *and* agents invoking through their ARNs; see
  `GET /govern/agentcore/attribution-readiness`.
- **MTTD.** `DescribeAlarmHistory` supplies usable onset timestamps, but 0 of 85 alarms in the account cover
  AI/Bedrock/AgentCore, so an alarm has to exist before a detection time can be measured.
