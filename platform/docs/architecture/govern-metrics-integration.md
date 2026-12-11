# Enterprise Metrics — Cross-Module Metric Contract

> **Purpose:** Align the "AWS Agentic AI Enterprise Metrics" framework with the AVA
> platform so the same metric means the same thing whether a user is in **Plan** or
> **Govern**, and navigation between them carries context.
>
> **Status:** BUILT inside Govern, **not yet shared with Plan.** The contract is
> implemented at `frontend/src/components/govern/metrics/metricContract.ts` with five
> module feeds and a board-tier roll-up (§4). Read §5 before assuming a number is shared.
>
> **Correction, 2026-10-26 — the scope claim this block used to make was false.** It read
> "verified: no file outside `components/govern/metrics/` imports `metricContract`". There
> are four such importers:
> `components/govern/finopsHonestyDerive.ts:51` (`import type { RagStatus }` — a sibling
> under `components/govern/`, outside `metrics/`), plus three tests
> (`src/tests/test_board_verdict_basis_and_target_header.test.ts:38`,
> `test_board_verdict_failure_path.test.ts:41`, `test_fleet_headline_and_audit_metrics.test.ts:74`).
> The **conclusion** of §5 survives — nothing in Plan imports the contract, and nothing in
> Plan has been modified — but the **evidence** offered for it was wrong, and it was offered
> under the word "verified". A boundary is only as good as the grep that proves it; the
> correct statement is the narrower one: *no Plan code imports `metricContract`*.

---

## 1. The core principle

The metrics framework spans the whole AI program lifecycle (assessment → plan →
business case → **actuals vs plan**). It should **not** live in one module.
Instead:

- **One module OWNS and computes each metric** (the source of truth).
- **Other modules READ it** through a shared contract — never recompute it.
- Metrics join on the **entity IDs the modules already share** (`use_case_id`,
  `business_case_id`, `agent_id`), which is what lets a Plan metric and a Govern
  metric refer to the same subject and deep-link to each other.

This is why the same number (e.g. Aggregate Risk Score) can appear on the Plan
scorecard, in Govern's Risk Management, and on the Govern Command Center strip
and be **guaranteed identical** — it is computed once by its owner.

---

## 2. Sheet → owning module map

| Workbook sheet | Owning module | Rationale |
|---|---|---|
| CXO Briefing, Executive Dashboard | **Plan / Reporting** | The composite scorecard and narrative — Plan's lifecycle closing on itself |
| Financial Metrics (NPV, IRR, BCR, payback, DCF) | **Plan** | Investment-appraisal / business-case model |
| Financial Metrics (**operational subset**: cost reduction %, AI ROI, orchestration cost ratio, cost/task, investment-as-%-revenue) | **Govern · FinOps** | Operational cost & efficiency — FinOps already owns ROI, TCO, chargeback, unit economics |
| Maturity Progression, People & Adoption, Process Efficiency | **Plan** | Maturity dimensions & adoption — Plan's assessment model |
| **Risk & Governance** (likelihood×impact, residual, control eff., risk velocity, leading indicators, RAG, aggregate risk score) | **Govern · Risk Management** | Govern already owns the risk register with inherent/residual likelihood×severity + controls |
| **Data & AI Quality** (accuracy, completeness, freshness, consistency, lineage, catalog, PII, governance compliance) | **Govern · Data Governance** | Govern's Data Governance module already tracks all of these |
| Data & AI Quality (**model rows**: model accuracy, drift, bias, versioning) | **Govern · Model Management** | These are model-governance, not data-quality — land them with their true owner |
| Operational "Incident Resolution Time"; Feedback Loop "Critic Agent Audit Log" | **Govern · Audit & Incidents** | Two distinct things: MTTR/open-incidents are metrics; the audit log is the *evidence trail* (see §3a) |
| Sensitivity & Scenarios, Value Driver Tree, Causal Measurement | **Plan** | Financial modeling methodology |
| Feedback Loop, RACI, Maturity Gates, 4-Phase escalation | **Shared / Plan** (governance gates reference Govern's autonomy ladder) | Gate logic touches Govern; composite display is Plan |

**Boundary that matters:** FinOps takes the *operational* cost metrics; Plan
keeps the *investment-appraisal* financials (NPV/IRR/DCF). This avoids two teams
both owning "the financials."

---

## 3. The shared metric contract

Defined once, used by all modules. (Implemented: `metricContract.ts`.)

Transcribed from `metricContract.ts` on 2026-10-26 (`Metric` at `:64-85`, `ComputedMetric` at `:88-92`).
**The nullability below is not decoration** — it is this repo's honesty-gating rule expressed in the type, so a
transcription that drops it changes the contract's meaning:

```ts
type RagStatus = 'green' | 'amber' | 'red' | 'na';            // :46 — 'na' is the no-data arm
type OwningModule = 'plan' | 'risk' | 'data' | 'model' | 'finops' | 'audit';   // :31-37

interface Metric {
  id: string;                 // 'risk.aggregate-score', 'data.pii', ...
  label: string;
  tier: 'board' | 'management' | 'diagnostic';   // :40 — workbook 12 → 30 → 167
  owningModule: OwningModule;                    // SIX members, incl. 'audit'
  cadence: 'daily' | 'weekly' | 'monthly' | 'quarterly' | 'annual';   // :43
  polarity: 'higher-is-better' | 'lower-is-better';                   // :53
  unit?: string;
  expected: number | null; actual: number | null; target: number | null;  // :74-76, "null = not yet captured"
  subject?: { useCaseId?; businessCaseId?; agentId? };   // :58-62 — cross-module join key
  owner?: string; source?: string; asOf?: string;
  note?: string;              // :84
}
// computed ONCE, read everywhere:
interface ComputedMetric extends Metric {
  variance: number | null; variancePct: number | null; rag: RagStatus;   // :89-91
}
```

Two corrections against the earlier transcription of this block, both material:

- **`owningModule` has six members, not five — the omitted one was `'audit'`.** That contradicted this
  document's own §3a and §4, which both treat Audit & Incidents as a contributor, and `audit` is in fact the
  largest feed (5 of 20 metrics). A stale type list in a doc is how a reader concludes a real feed is
  unsupported.
- **`expected` / `actual` / `target` / `variance` / `variancePct` are `number | null`, and `rag` has a fourth
  value `'na'`.** Writing them as bare `number` with a three-state RAG erases exactly the distinction this
  platform's data-honesty contract is built on: an unmeasured input is **excluded**, never defaulted to zero.
  `'na'` is the arm that renders "no data" instead of a green pill over nothing.

Shared rules (from the workbook's Configuration & Lookups sheet, defined in one
place so banding is identical everywhere — `metricContract.ts:95-96`: "Change them HERE only"):

- **RAG on variance:** `RAG_THRESHOLDS = { green: 0.05, amber: 0.15 }` (`:99`). Green ≤5%, Amber ≤15%, else Red,
  polarity-aware via a signed shortfall —
  `shortfall = polarity === 'higher-is-better' ? -variancePct : variancePct` (`ragForVariance`, `:116-126`).
  **Returns `'na'` when `variancePct` is null** (`:120`), which is the fourth arm above in use.
- **Residual risk:** `rawScore × (1 − controlEffectiveness)` (`residualRisk`, `:140-143`), with
  `controlEffectiveness` **clamped to [0,1]** and the result rounded to 2 dp. Both are omitted from the one-line
  form, and the clamp is what stops an out-of-range effectiveness input producing a negative residual.
- **Risk RAG:** Green ≤ 0.6×threshold, Amber ≤ threshold, else Red (`ragForResidualRisk`, `:132-136`); `'na'`
  when `threshold <= 0`.

**One known duplication of these rules.** `metrics/agenticRiskCatalog.ts:32-34` defines its own `residualOf()`
with the identical formula rather than importing `residualRisk`. That is a second copy of a constant the
contract says lives in one place, and it is precisely the drift this section exists to prevent.

Each module exposes a `MetricContribution { owningModule, generatedAt, metrics }` (`metricContract.ts:193-197`,
exact field names).
Plan / Command Center aggregate these **without recomputing**.

---

### 3a. Metrics vs. evidence (Audit & Incidents)

Not everything in the workbook is a *metric*. The "Critic Agent Audit Log" row
(execution trace ID, finding, policy violated, resolution status) is an audit
**trail** — the append-only examiner evidence that risk signals and incident
KPIs are computed *from*. It is deliberately **not** modeled as a
`ComputedMetric`. Audit & Incidents therefore contributes:

- **Metrics** → Incident Resolution Time (MTTR), Open Incidents, Resolution Rate
  — these feed the scorecard like any other module.
- **Evidence** → the audit-event feed, exposed as its own accessor and rendered
  as a log, not a KPI.

This mirrors the platform's backend: the Govern audit log is already the
system-of-record that enforcement, A2A, and risk write to. The metrics sit on
top of that evidence; they don't replace it.

## 4. What is implemented (Govern side)

Verified by grepping actual importers, 2026-10-26. **Only the last row is a direct import** — every other feed
reaches its renderer through a Panel component, and naming the Panel matters because that is the file you edit
to change what a module shows:

| Feed | File | Panel | Rendered by |
|---|---|---|---|
| Risk metrics (+ Aggregate Risk Score = Go/No-Go gate feed) | `metrics/riskMetrics.ts` | `metrics/RiskMetricsPanel.tsx:11` | `risk/RiskDashboard.tsx:65` |
| FinOps operational-cost metrics (+ Cost Reduction headline) | `metrics/finopsMetrics.ts` | `metrics/FinopsMetricsPanel.tsx:65` | `FinOps.tsx:38` |
| Audit & Incidents metrics (MTTR/open/resolution) + audit-trail evidence feed | `metrics/auditMetrics.ts` | `metrics/AuditMetricsPanel.tsx:53` | `AuditIncidents.tsx:13` |
| Model-governance metrics (accuracy, drift, bias, versioning) | `metrics/modelMetrics.ts` | `metrics/ModelMetricsPanel.tsx:11` | `ModelGovernance.tsx:17` |
| Data-quality metrics (+ Data Quality Health composite) | `metrics/dataMetrics.ts` | `metrics/DataQualityMetricsPanel.tsx:11` — **orphaned, zero importers** | **Nothing directly** — see below |
| Board-tier roll-up with deep-links | `metrics/ScorecardStrip.tsx` | — (direct) | `GovernanceCommandCenter.tsx:31` |

All read through the contract, so the Command Center tile and the module panel show the
same value. Deep-links use the existing `?tab=` pattern.

**Full directory contents, so nothing in it is invisible.** `components/govern/metrics/` holds 15 files. Beyond
the six feeds and the contract, the rest are: the five Panels above, `MetricsTable.tsx` (the shared table they
render), `useLiveMetrics.ts`, and `agenticRiskCatalog.ts` (the independent 12-category risk set — see
[AI Safety Module Design](./ai-safety-module-design.md) §7, which is where it is documented).

**Data-quality is the one incomplete row.** `metrics/DataQualityMetricsPanel.tsx` has **zero importers
repo-wide** (re-confirmed 2026-10-26) — the intended Data Governance → Data Quality surface never mounted it — so
`dataMetrics.ts` reaches a user only indirectly, via `useLiveMetrics.ts:31` importing
`{ dataQualityRows, dataQualityComposite }`, which `ScorecardStrip.tsx:19` consumes and
`GovernanceCommandCenter.tsx:31` renders. Mount the panel (or delete it) rather than assuming the Data
Quality page is already on the contract.

---

## 5. Boundary: the contract is Govern-local

Everything above is scoped to `components/govern/metrics/`, with the four outside importers listed in the Status
block. **Plan does not emit or consume `ComputedMetric`**, so the guarantee in §1 — one owner computes, everyone
else reads — currently holds *within* Govern only. A number that appears in both Plan and Govern today
is computed twice and is not guaranteed to agree.

> **How small "Plan" actually is, because this section reads as though it were Govern's peer.** Measured
> 2026-10-26: **there is no Plan directory.** Plan is one file, `components/PlanLanding.tsx`, routed at
> `App.tsx:153`, and it imports nothing metric-related or govern-related. **No file in the repository carries
> `owningModule: 'plan'`** — the distribution across `metrics/*.ts` is 5 `audit`, 5 `risk`, 4 `data`,
> 3 `finops`, 3 `model`, **0 `plan`**. So steps 2 and 3 below presuppose Plan-owned metrics (NPV, IRR, maturity,
> adoption) that **do not exist yet in any form**. The roadmap is further out than the ordering implies, and
> saying so is more useful than a step list that reads as nearly-done.

Graduating the contract to a shared layer means, in order:

1. Move `metricContract.ts` (and the shared RAG/variance/residual constants) out of
   `components/govern/` into a shared location, so neither module owns the other's rules.
2. Have Plan-owned metrics (NPV, IRR, maturity, adoption) emit `ComputedMetric[]`.
3. Have the Plan scorecard *read* Govern's contributions — chiefly the Aggregate Risk Score
   behind the Go/No-Go gate, Data Quality Health, and Cost Reduction — instead of
   recomputing them.
4. Add the cross-module deep-links in both directions (Plan's Go/No-Go gate → Risk
   Management filtered to the contributing risks; a business case → the risks that threaten
   it; and the Govern→Plan return trip).

   > **Correction, 2026-10-26: the Govern→Plan return trip is already written.** This step used to say "today
   > the deep-links in `ScorecardStrip.tsx` all point at other Govern routes". `MODULE_LINK`
   > (`metrics/ScorecardStrip.tsx:28-34`) has six entries and one of them is **`plan` → `/plan`** (`:34`) — not
   > a Govern route. Because `MODULE_LINK` is typed `Record<OwningModule, …>`, TypeScript *requires* that key,
   > so it could not have been omitted. It is unreachable today only because no metric carries
   > `owningModule: 'plan'`; it activates the instant step 2 lands. The five Govern links are
   > `risk` → `/govern/risk?tab=dashboard`, `data` → `/govern/data/quality`, `finops` → `/govern/finops`,
   > `model` → `/govern/models`, `audit` → `/govern/audit`. The presence of `audit` here is further evidence
   > that the five-member `owningModule` list corrected in §3 was the stale artefact, not the code.

Step 1 is the load-bearing one: while the constants live under `components/govern/`, any
Plan consumer inherits a dependency on Govern's internals, which is the coupling the
contract exists to avoid.

Two design points that remain open, and are called out because picking either changes where
code lands: whether the composite scorecard and CXO briefing live in Plan or in a dedicated
reporting module, and whether the workbook's cross-sheet consistency check becomes a real
runtime reconciliation between module contributions (today nothing verifies that two
modules' contributions agree).

---

## Related Documentation

- [Govern Module](./govern-module.md) — the module that owns these feeds, and the data-provenance contract the
  contract's nullability serves
- [AI Safety Module Design](./ai-safety-module-design.md) — §7 documents `metrics/agenticRiskCatalog.ts`, the
  independent 12-category risk set
- [Platform Architecture](./platform-architecture.md) — overall AVA architecture
