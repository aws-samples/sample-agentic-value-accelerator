# Model Risk Scoring Framework

This document describes the risk tier calculation methodology used in the Model Risk Management (MRM) module of the AVA Governance platform.

## Overview

Models in the registry are classified into four risk tiers based on their **inherent risk score** (0-100). The tier determines governance requirements including revalidation frequency, control requirements, and human oversight needs.

## Risk Tier Thresholds

| Tier | Score Range | Revalidation | HITL Required | EU AI Act |
|------|-------------|--------------|---------------|-----------|
| **Critical** | 75-100 | 60 days | Yes | High Risk (Art. 6) |
| **High** | 50-74 | 90 days | Yes | High Risk (Art. 6) |
| **Medium** | 25-49 | 180 days | No | Limited Risk (Art. 52) |
| **Low** | 0-24 | 365 days | No | Minimal Risk |

## Inherent Risk Score Calculation

The inherent risk score is computed from four dimensions, each contributing up to 25 points (total max: 100):

### 1. Use Case Criticality (0-25 points)

| Level | Points | Description |
|-------|--------|-------------|
| Financial Decision-Making | 25 | Lending, trading, underwriting decisions |
| Regulatory/Compliance | 20 | BSA/AML, fraud detection, regulatory reporting |
| Customer-Facing Consequential | 15 | Claims adjudication, account actions |
| Internal Operations | 10 | Process automation, document processing |
| Low-Stakes Classification | 5 | Routing, triage, information lookup |

### 2. Data Sensitivity (0-25 points)

| Level | Points | Description |
|-------|--------|-------------|
| PHI/HIPAA | 25 | Protected health information |
| PII/Financial | 20 | SSN, account numbers, credit data |
| Confidential Business | 15 | Trade secrets, strategy, internal financials |
| Internal Only | 10 | Internal communications, operational data |
| Public Data | 5 | Publicly available information only |

### 3. Autonomy Level (0-25 points)

| Level | Points | Description |
|-------|--------|-------------|
| Fully Autonomous | 25 | Executes decisions without human approval |
| Autonomous with Escalation | 20 | Autonomous for normal cases, escalates exceptions |
| Human-in-the-Loop | 15 | All decisions require human approval |
| Advisory Only | 10 | Provides recommendations, human decides |
| Information Retrieval | 5 | Retrieves/summarizes information only |

### 4. Model Complexity (0-25 points)

| Level | Points | Description |
|-------|--------|-------------|
| Agentic/Multi-Step | 25 | Multi-agent orchestration, tool use, planning |
| Complex Reasoning | 20 | Extended thinking, complex analysis (Opus-class) |
| Standard Reasoning | 15 | General-purpose reasoning (Sonnet-class) |
| Simple Tasks | 10 | Classification, extraction (Haiku-class) |
| Deterministic | 5 | Rule-based, templated responses |

## Residual Risk Calculation

Residual risk represents the risk remaining after control mitigations are applied:

```
Residual Score = max(0, Inherent Score - Σ(Active Control Mitigations))
```

**The clamp at zero is load-bearing and this formula used to omit it.** Mitigations can
over-subtract: four controls at 25 each against an inherent 74 gives -26, and
`calculateResidualRiskScore` returns `0`, not a negative. A negative residual would read as
Low tier anyway, but it also propagates into `calculateRiskReduction` and would print a
reduction above 100%.

Each control has a `mitigation` value representing how many points it reduces from the inherent score. Only controls with `status: 'active'` contribute — `planned` and `not-started` contribute nothing.

### Example

```typescript
// Model with inherent score of 74 (High tier)
const inherentScore = 74;

const controls = [
  { name: 'Advanced guardrails', mitigation: 14, status: 'active' },
  { name: 'Real-time anomaly detection', mitigation: 10, status: 'active' },
  { name: 'Human-in-the-loop', mitigation: 8, status: 'active' },
  { name: 'Continuous monitoring', mitigation: 4, status: 'active' },
];

// Total active mitigation: 14 + 10 + 8 + 4 = 36
// Residual score: 74 - 36 = 38 (Medium tier)
```

## Residual Risk Acceptance Criteria

There are **two** independent gates, and this section used to document only the first.

### Gate 1 — residual tier (`isResidualRiskAcceptable`)

| Inherent Tier | Required Residual Tier |
|---------------|------------------------|
| Critical | Must reduce to Medium or Low |
| High | Must reduce to Medium or Low |
| Medium | No reduction requirement |
| Low | No reduction requirement |

### Gate 2 — control coverage and oversight (`validateControlsForTier`)

Returns `{ valid, gaps[] }`. A model can pass Gate 1 and still fail here:

| Condition | Gap raised |
|---|---|
| Tier requires HITL (Critical or High) and `hasHumanOversight` is false | "Human-in-the-loop oversight required for this risk tier" |
| Tier is **Critical** and any control is not `active` | "All controls must be active for Critical tier models" |
| Tier is **High** and fewer than **80%** of controls are `active` | "At least 80% of controls must be active for High tier models" |

Note the Critical rule is strict — `activeControls < totalControls` fails, so one `planned`
control blocks a Critical model regardless of how far its residual score fell. Also note
that with an empty `controls` array the High-tier branch divides by zero; `0/0` is `NaN` and
`NaN < 0.8` is false, so an empty control list **silently passes** the 80% check. Pass the
real array.

## Risk Reduction Percentage

The risk reduction percentage shows the effectiveness of controls:

```
Reduction % = round(((Inherent Score - Residual Score) / Inherent Score) × 100)
```

Two details the bare formula hides: the result is **rounded to an integer**, and an
`inherentScore` of 0 short-circuits to `0` rather than dividing by zero.

## Regulatory Alignment

Read this section with its caveats. An alignment claim is not a compliance claim, and two
of the four instruments below need qualifying.

- **SR 26-2 (US Fed)**: Model risk tiering with proportionate controls. **But SR 26-2
  expressly excludes generative and agentic AI from its scope** — footnote 3 of the
  attachment (`SR2602a1.pdf`), not the `.htm` cover note. This framework's top
  model-complexity band is literally "Agentic/Multi-Step", so applying SR 26-2 tiering to
  it is an **extension past an express carve-out**, not an inference from a silent
  instrument. That is a weaker position and must be stated as such in front of a customer.
  SR 26-2 is also not AI guidance at all: its stated reason for revising SR 11-7 is
  "significant advancements in modeling practices" over fifteen years.
  **Do not restate SR 26-2 facts anywhere.** They live in exactly one place —
  `../src/components/govern/sr26Provenance.ts` — which also records what is still
  unverified (every date other than the 17 April 2026 issuance, and the "OCC Bulletin
  2026-13" number). Import from it in code; link to it from prose.
- **OSFI E-23 (Canada)**: Materiality-based governance (Tier 1/2/3 mapping). E-23's AI/ML
  scope genuinely *is* the regulator's own, so no carve-out disclaimer applies here. The
  SR 26-2 caveat above was deliberately **not** copied across. Verify per instrument.
- **NIST AI RMF**: Risk mapping and measurement functions.
- **EU AI Act**: Risk classification. Critical and High both map to `High Risk (Art. 6)`,
  which is correct — Article 6 is "Classification Rules for High-Risk AI Systems". **The
  Medium tier's `Limited Risk (Art. 52)` citation is wrong**, see below.

### Known defect: the Medium tier cites the wrong EU AI Act article

`RISK_TIER_CONFIG` sets `euAiActClassification: 'Limited Risk (Art. 52)'` for the Medium
tier (`riskScoring.ts:119`). In the adopted text of Regulation (EU) 2024/1689:

| Article | Actual title | Used correctly here? |
|---|---|---|
| Article 6 | Classification Rules for High-Risk AI Systems | **Yes** — Critical/High |
| Article 50 | Transparency Obligations for Providers and Deployers of Certain AI Systems | **This is what "Limited Risk" should cite** |
| Article 52 | Procedure (GPAI systemic-risk classification, Chapter V) | **No** — nothing to do with limited risk |

`Art. 52` is draft-era numbering for the transparency tier. Verified 2026-10-26 against the
published article titles; this repo already uses Article 52 correctly *elsewhere* for
general-purpose AI models (`mockData.ts:2510` labels it "Free and open-source GPAI model
exception criteria assessed"), so both readings currently coexist in the tree.

This table deliberately documents **what the code emits**, wrong citation included, so the
doc does not silently diverge from the UI. Four code sites carry the draft-era number and
need changing together — `riskScoring.ts:119`,
`assessment/governanceAssessmentFramework.ts:2198`, `mockData.ts:480`, and the
`compliance_catalog.json` row at line 698. Fix the code and this section together, or the
next author will restore one from the other.

## Code Reference

The risk scoring logic is implemented in `../src/components/govern/riskScoring.ts`
(from the repo root: `platform/control_plane/frontend/src/components/govern/riskScoring.ts`).
Verified 2026-10-26: all sixteen exports below are present, and the four dimensions and all
twenty level point-values in this document match the file exactly.

| Export | Description |
|----------|-------------|
| `RISK_TIER_CONFIG` | The four tier rows: thresholds, revalidation days, HITL, EU AI Act label |
| `RISK_SCORING_DIMENSIONS` | The four dimensions and their five levels each |
| `getRiskTierFromScore(score)` | Returns tier name from numeric score; clamps input to 0-100 |
| `getRiskTierConfig(score)` | Returns full tier configuration |
| `getRiskTierConfigByName(tier)` | Same, keyed by tier name |
| `calculateInherentRiskScore(dimensionScores)` | Computes inherent score. Takes a `Record<string, number>` keyed by **dimension id**, not name — see below |
| `calculateResidualRiskScore(inherent, controls)` | Computes residual after controls; clamped at 0 |
| `calculateRiskReduction(inherent, residual)` | Reduction percentage, rounded |
| `validateControlsForTier(tier, controls, hasHumanOversight)` | Acceptance Gate 2 |
| `isResidualRiskAcceptable(inherent, residual)` | Acceptance Gate 1 |
| `getRevalidationDate(tier, lastValidationDate)` | Calculates next revalidation due date |
| `getRiskTierColors(tier)` | `{ bg, text, color }` |
| `getRiskScoreTextColor(score)` | Canonical Tailwind text class for a score |
| `getRiskScoreBadge(score)` | Canonical Tailwind badge classes for a score |
| `formatRiskScore(score)` | `"{n}/100"` |
| `getRiskTrend(current, previous)` | `{ direction, delta }`; treats `abs(delta) < 2` as `stable` |

**The dimension ids you must pass to `calculateInherentRiskScore`**, since the keys are not
the human-readable names used in the tables above:

```
use-case-criticality   data-sensitivity   autonomy-level   model-complexity
```

Each is capped at its own `maxPoints` (25) before summing, and the total is capped at 100,
so an out-of-range input cannot inflate a tier.

### The `autonomy-level` dimension is NOT the governance autonomy ladder

Five bands here (`Fully Autonomous` 25 → `Information Retrieval` 5) feeding a 0-25 point
contribution, deliberately distinct from the canonical four-rung `AGENT_SCOPE_META` (L1-L4)
in `autonomyLadder.ts`. Collapsing these five to four would change the risk arithmetic.
Rough alignment only: Information Retrieval / Advisory ≈ L1, Human-in-the-Loop ≈ L2,
Autonomous-with-Escalation ≈ L3, Fully Autonomous ≈ L4. Do not treat that mapping as
canonical, and do not use one in place of the other.

## Configuration

Risk tier thresholds can be adjusted in the `RISK_TIER_CONFIG` array in `riskScoring.ts`. Changes affect:

- Tier classification thresholds
- Revalidation frequencies
- HITL requirements
- EU AI Act classification mapping

## Usage in UI

The Model Registry (`ModelRegistry.tsx`) displays:

- Portfolio risk distribution (inherent vs residual)
- Scatter plot showing risk reduction per model
- Control gap alerts for models not meeting tier requirements

The Model Drawer (`ModelDrawer.tsx`) shows per-model:

- Inherent and residual risk with tier badges
- Control effectiveness breakdown
- Revalidation status based on tier frequency
