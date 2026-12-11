# AI Safety Module — Design

> **What this document is.** A **design record**, not a description of current state.
> Sections 1-7 below are the design as it was argued at authoring time, kept because they
> carry the rationale the code cannot: why capability safety is a module rather than
> scattered features, which external framework each surface is grounded in, and where the
> honest limits of the approach are. It has deliberately **not** been rewritten to read as
> current — an old analysis presented as current state is the same class of dishonesty as a
> fabricated number. The route map and the "What has changed" block immediately below are
> current; everything from §1 onward is the original argument, with corrections marked
> inline where a statement is now actively misleading.
>
> **Last reconciled against the code: 2026-10-26.** The module ships at
> `frontend/src/components/govern/safety/` and is routed under `/govern/safety`. Scope
> stays entirely within Govern; nothing here edits Plan or other modules.

**Surface-to-route map (verified against `App.tsx` 2026-10-26):**

| Surface | Route | `App.tsx` | Implementation |
|---|---|---|---|
| RAI Coverage Rubric (module hub) | `/govern/safety` | `:245` | `safety/AISafety.tsx` |
| Threat Modeling (MAESTRO) | `/govern/threat-modeling` **and** `/govern/safety/threat-modeling` | `:249`, `:250` | `govern/ThreatModeling.tsx` + `govern/threatModelData.ts` |
| Red-Team & Safety Evals | `/govern/safety/evals` | `:246` | `safety/SafetyEvals.tsx`, `safety/LiveBedrockEvals.tsx` |
| Red-Team Test Pipeline | `/govern/safety/redteam-pipeline` | `:247` | `safety/RedTeamTestPipeline.tsx` |
| Frontier Capability Thresholds | `/govern/safety/capabilities` | `:251` | `safety/FrontierThresholds.tsx` |
| Safety Cases | `/govern/safety/safety-cases` | `:252` | `safety/SafetyCases.tsx` |
| Incident Playbooks | `/govern/safety/playbooks` | `:267` | `safety/IncidentPlaybooks.tsx` |
| Runtime Safety Controls | `/govern/safety/runtime` | `:268` | `safety/RuntimeSafetyControls.tsx`, `safety/LiveRuntimeSafety.tsx` |
| ~~Incident Management~~ | `/govern/safety/incidents` | `:266` | **RETIRED.** The route is now `<Navigate to="/govern/operations/operator?tab=incidents" replace />`; `safety/IncidentManagement.tsx` no longer exists. |

### What has changed since this design was written

Four corrections, each verified against the file rather than inherited from the prose below:

1. **Incident Management was retired, not built as designed.** `safety/IncidentManagement.tsx` is gone and
   `App.tsx:104` records why: it was a **second** incident domain model with its own severity vocabulary and
   lifecycle, reading no store. The EU AI Act Article 73 reporting clocks — the genuinely load-bearing part of
   §4.5 — moved to the Operations incident surface (`Article73Panel`, `govern/euAiActArticle73.ts`). So §4 below
   describes **six** surfaces of which **five** exist; read §4.5 as a requirement that was re-homed, not as a
   surface you can navigate to.
2. **Threat Modeling never actually moved.** `/govern/safety/threat-modeling` was added, but
   `/govern/threat-modeling` was **kept as a second live mount** — not a redirect, despite the "redirect-friendly
   alias" comment at `App.tsx:248`. Both paths render the same component. So §5's "MOVES into Safety" overstates
   what happened in two ways: the file did not move (it is still at `components/govern/ThreatModeling.tsx`, not
   in `safety/`), and neither did the route.
3. **The RAI rubric's grading moved to the backend.** See the correction under §4.6.
4. **The `safety/` directory holds six data modules this document never mentions:** `agentSafetyControls.ts`,
   `evalsData.ts`, `frontierThresholdsData.ts`, `redTeamPipelineData.ts`, `safetyCaseData.ts`, `safetyData.ts`.
   They are the fixtures behind the illustrative surfaces, which is consistent with §6 — but a reader auditing
   "what is real here" needs to know they exist.

**Liveness, as measured 2026-10-26.** The module's two genuinely live components are `LiveRuntimeSafety`
(guardrail telemetry, imported by `safety/RuntimeSafetyControls.tsx:35` and `safety/SafetyEvals.tsx:21`) and
`LiveBedrockEvals` (Bedrock evaluation jobs, imported by `safety/SafetyEvals.tsx:20` and, outside this module,
`govern/ModelEvaluations.tsx:29`) — exactly two importers each. The other surfaces are fixture-backed and badged
as such. §6 explains why illustrative depth is the intended posture here rather than a gap.

`ThreatModeling.tsx`'s only importer is `App.tsx:100`, so moving the component itself is still a low-risk
cleanup. Its data file is **not** in the same position: `threatModelData.ts` has a second importer,
`components/govern/agentThreatProfile.ts:11`.

---

## 1. Why a module (not scattered features)

The Govern module answers several distinct governance questions well already:

| Existing surface | Question it answers |
|---|---|
| Risk Management | *What could go wrong?* (register, heatmap) |
| Compliance Center | *Are we meeting regulations?* (framework mapping) |
| Human Oversight | *Who approves actions at runtime?* (HITL, enforcement) |
| Earned Autonomy | *How much autonomy has this agent earned?* (ladder) |

**One question has no coherent home today: _is the model/agent's capability within safe bounds — and can we prove it?_** The frontier-safety field (Amazon FMSF, Anthropic RSP, OpenAI Preparedness, DeepMind FSF) has standardized on exactly this: *critical-capability threshold → dangerous-capability eval → deploy/no-deploy gate → safety case*. AVA's deployment gate only checks responsible-AI eval quality, not capability gating, and there is no safety-case artifact, no dangerous-capability register, no red-team/incident lifecycle.

These whitespace items share one spine (capability safety + evidence), so they cohere into a module rather than fragmenting across existing tabs.

## 2. Organizing rubric — AWS 8 Responsible-AI dimensions

The module is organized on **AWS's 8 Responsible-AI dimensions** (Fairness, Explainability, Privacy & Security, Safety, Controllability, Veracity & Robustness, Governance, Transparency), crosswalked to **NIST AI RMF** (Govern/Map/Measure/Manage + trustworthiness characteristics). This gives an executive "coverage across all 8" view and a clean home for each surface.

## 3. Grounding sources (all verified)

| Source | Used for |
|---|---|
| **Amazon Frontier Model Safety Framework** (Critical Capability Thresholds: CBRN, offensive cyber, automated AI R&D; deploy gate) | Frontier capability thresholds surface |
| **Anthropic RSP / ASL**, **OpenAI Preparedness v2** (High/Critical gates), **DeepMind FSF** (CCLs + RAND SL1-5), **Seoul/Korea Frontier AI Safety Commitments** | Capability-threshold register (per-model framework/level attestation) |
| **METR** — Inspect eval framework, RE-Bench, HCAST task suites, autonomy/ARA (RepliBench) | Dangerous-capability eval register (the concrete eval artifacts referenced) |
| **CoSAI (OASIS)** — WS1 supply chain, WS2 AI Incident Response Framework, WS3 risk governance scorecard, WS4 secure agentic design + MCP security; CoSAI Risk Map (Apache-2.0) | Authoritative backbone woven through: supply chain (OWASP T17), incident mgmt, agentic secure design |
| **MAESTRO** (CSA, Ken Huang) — 7-layer reference architecture + cross-layer threats + agentic architecture patterns | Threat Modeling restructure |
| **OWASP Agentic AI Threats v1.1** (T1–T17) | Threat vocabulary (kept, nested within MAESTRO layers) |
| **NIST AI RMF + GenAI Profile (600-1)**, **ISO/IEC 42001/23894**, **EU AI Act** (Art. 14 oversight, Art. 73 incident clocks) | Compliance crosswalk + incident reporting deadlines |

## 4. Module structure — six surfaces as designed (five built; see §4.5)

### 4.1 Frontier Capability Thresholds  *(NEW — differentiated)*
Per-model register: which framework/level covers a model (FMSF / ASL-N / Preparedness tier / CCL), dangerous-capability eval results (CBRN, offensive cyber, autonomy-ARA), and Seoul-commitment attestation. Feeds the existing **Deployment Gate** as a capability-gating input (not just RAI eval quality).
*Live-vs-illustrative:* illustrative register + attestation fields; the capability verdict is expert judgment from the lab's own evals (we surface the attestation, never auto-judge dangerous capability). RAI dimension: **Safety, Governance**.

### 4.2 Threat Modeling — MAESTRO-aligned  *(MOVE + UPGRADE)*
Route the existing `ThreatModeling.tsx` under Safety and restructure it around MAESTRO's **7 layers** (Foundation Models · Data Ops · Agent Frameworks · Deployment/Infra · Eval/Observability · Security/Compliance vertical · Agent Ecosystem), with **cross-layer threats** (lateral movement, privilege escalation, goal-misalignment cascades) and **agentic architecture patterns** (single/multi/hierarchical/distributed → named threat). Keep OWASP T1–T17 as the threat vocabulary *within* layers, and keep the existing capability→control→residual mapping.
*Live-vs-illustrative:* model logic is real (already built); data illustrative. RAI dimension: **Safety, Controllability**.

### 4.3 Safety Cases  *(NEW — differentiated)*
Structured claims–arguments–evidence artifact (GSN / CAE style; Clymer taxonomy: Inability / Control / Trustworthiness / Deference) that assembles the deploy decision's rationale, with coverage indicators. Maps onto the existing Deployment Gate — the gate gives the verdict, the safety case gives the *argument*.
*Live-vs-illustrative:* structure is real; verdict soundness stays expert/qualitative (build the tree, not an auto-judge). RAI dimension: **Governance, Transparency**.

### 4.4 Red-Team & Safety Evals  *(NEW — table-stakes+)*
Track red-team coverage, findings, severities, remediation; surface safety-benchmark scores (HarmBench ASR, WMDP *[inverted — lower is safer]*, AILuminate grade, TruthfulQA, Cybench). Integrates the METR/Inspect eval framing.
*Live-vs-illustrative:* illustrative scores + a live path noted (Bedrock evals / Inspect). RAI dimension: **Veracity & Robustness, Safety**.

### 4.5 Incident Management  *(NEW — table-stakes, time-sensitive)* — **RETIRED; requirement re-homed**
Incident lifecycle (detect → triage → remediate → report → learn), near-miss capture, and **EU AI Act Article 73 reporting clocks** (2/10/15-day statutory deadlines — 2 days Art. 73(3) critical infrastructure or widespread infringement, 10 days Art. 73(4) death, 15 days Art. 73(2) general — **applicable from** 2026-08-02), grounded in the **CoSAI AI Incident Response Framework** + AIID/OECD taxonomy. Distinct from today's append-only audit log (which is evidence, not lifecycle).
*Live-vs-illustrative:* illustrative incidents; the audit log it reads from is real. RAI dimension: **Governance, Controllability**.

> **Correction, 2026-10-26.** This surface was built and then **deleted**. `safety/IncidentManagement.tsx` does
> not exist; `/govern/safety/incidents` redirects to `/govern/operations/operator?tab=incidents`
> (`App.tsx:266`). The reason is recorded in code at `App.tsx:104` and `:253-265`: it was a second incident
> domain model with its own severity vocabulary and lifecycle that read no store, so the platform had two
> incompatible answers to "how many open incidents". The **Article 73 clocks survived the deletion** and now
> live on the Operations incident surface (`Article73Panel`, `govern/euAiActArticle73.ts`) — which is the
> correct outcome of the §5 "overlap discipline" rule applied honestly, since Operations owns the store. The
> paragraph above is kept because the *requirement* it argues for is still the requirement; only its home
> changed.

### 4.6 Responsible-AI Coverage Rubric  *(NEW — executive surface)*
A single per-agent scorecard across the 8 AWS dimensions with the NIST-7 crosswalk, aggregating signals the platform already computes (fairness from Explainability, guardrail posture, autonomy level, audit completeness, etc.). The module's landing/summary view.
*Live-vs-illustrative:* aggregates existing signals (some live, some mock). RAI dimension: **all 8 (this is the rubric)**.

> **Correction, 2026-10-26 — the derivation moved to the backend, and the surface is no longer a client-side
> blend.** `AISafety.tsx` is now **v3** and its own header says it "renders `GET /govern/guardrails/rai-posture`
> and nothing else. There are no literal grades, no hardcoded reasons, and no client-side blending: the backend
> owns the derivation (`core/rai_dimension_verdicts`)" (`AISafety.tsx:23-26`).
>
> Two consequences for anyone reading the sentence this document used to carry — "it grades several dimensions
> from real agent-registry signals (guardrail attachment, open incidents)":
> - **"open incidents" was never one of those signals**, in v2 or since. v2 graded **two** dimensions from
>   **one** input, per-agent guardrail attachment (`AISafety.tsx:15-16`). The claim was wrong when written, not
>   just stale — which is why it is corrected here rather than only dated.
> - **The badge story is split, and the page-level badge is the weaker claim.** `AISafety.tsx:194` carries a
>   page-level `<MockDataBadge integration="AWS Responsible AI · NIST AI RMF · MAESTRO · CoSAI · METR" />` —
>   note that the `integration` string is a *framework list*, not an integration, which is a misuse of that
>   prop. The rubric itself carries `<ProvenanceBadge live={posture?.live === true} …>` (`:229-237`), i.e. it is
>   live-capable and honestly gated. Calling the rubric "Mock" describes the page header, not the rubric.
> Measured headline at that revision: 17.6% across 8 of 8 dimensions (`AISafety.tsx:41`). That figure is a
> code comment, not a live read, and is reproduced here only to date the revision.

## 5. What moves vs. what's new (overlap discipline)

To avoid recreating fragmentation:
- **MOVES into Safety:** Threat Modeling (from top-level Govern) — and it gets the MAESTRO upgrade.
  **In practice nothing moved.** A second route was *added* at `/govern/safety/threat-modeling`
  (`App.tsx:250`) while `/govern/threat-modeling` (`:249`) stayed live, and the component is still at
  `components/govern/ThreatModeling.tsx`, outside the `safety/` subfolder. Two live mounts of one component is
  not a move; it is a duplicate entry point. See "What has changed since this design was written".
- **STAYS where it is, cross-linked (not duplicated):**
  - Guardrails / content safety → **Secure module** (Safety links to it, doesn't reimplement).
  - Bias/fairness metrics + SHAP/LIME → **Model Explainability** (the RAI rubric *reads* these).
  - Deployment Gate → **Model Management** (Frontier Thresholds + Safety Cases *feed* it).
  - Compliance framework mapping → **Compliance Center** (Safety references the crosswalk).
  - Kill switches → **Fleet** (Incident Mgmt *triggers* them).
- **NEW surfaces:** Frontier Capability Thresholds, Safety Cases, Red-Team & Evals, Incident Management, RAI Coverage Rubric.

Rule: the Safety module is the *consolidation and evidence layer* for capability safety — it **references** operational controls that live in their owning surfaces, never re-implements them.

## 6. Boundaries & honesty

- **Module scope:** everything under `components/govern/` (a `safety/` subfolder). No Plan/Secure/Model-Mgmt edits — only cross-links out.
- **Editions:** most surfaces are illustrative-prototype depth — correct for the OSS "art of the possible" story. Every surface carries an honest live-vs-mock badge; the honest seams (attestation not auto-judgment, illustrative evals) are labelled, never faked.
- **Explicitly OUT of scope (documented, not built):** running dangerous-capability evals ourselves; detecting deceptive alignment / sandbagging (needs white-box access AVA lacks); interpretability internals. Defensible posture = track vendor attestations + watch behavioral symptoms, not claim upstream research capabilities.

## 7. Known limitation — three risk taxonomies coexist

Govern carries three different enumerations of "agentic AI risk", and they are **not**
mappings of one another. They have not been reconciled, so anyone comparing counts across
surfaces needs to know which set they are looking at:

| Taxonomy | Where | What it is for |
|---|---|---|
| OWASP Agentic AI Threats **T1–T17** (17 ids, counted 2026-10-26) | **Defined** in `risk/riskData.ts` — the `AgenticRiskCategory` union (`:29-50`) and `AGENTIC_RISK_CATEGORIES` (`:152`), both 17 members. `threatModelData.ts:19` **imports** both and places them on MAESTRO layers | The threat vocabulary for threat modeling and control mapping |
| The enterprise-metrics **12 categories** | `metrics/agenticRiskCatalog.ts` | Scored Likelihood × Impact with thresholds and control effectiveness; the board-tier Aggregate Risk Score and its Go/No-Go gate are defined against *this* set only |
| The operational risk register — **two arrays, not one**: `RISKS` (10 rows, `risk/riskData.ts:317`) and `AGENTIC_RISKS` (8 rows, `:572`) | `risk/riskData.ts` | The register the Risk Management tabs read and edit |

> **Correction, 2026-10-26 — "three taxonomies, not mappings of one another" is overstated.** Taxonomies #1 and
> #3 are the **same file and share a type**: `threatModelData.ts` does not define T1–T17, it imports
> `AGENTIC_RISK_CATEGORIES` from `risk/riskData.ts` and its own header at `:16` says so
> ("(T1–T17), reused from `risk/riskData.ts AGENTIC_RISK_CATEGORIES`"). So #1 is a **placement** of #3's
> vocabulary onto MAESTRO layers, which means the compiler already prevents them drifting. Only
> `metrics/agenticRiskCatalog.ts` is genuinely independent. The honest count of incompatible enumerations is
> **two**, not three — and that is a weaker finding than the one this section originally claimed, which is
> exactly why it needed correcting rather than leaving in AVA's favour.

The split between `agenticRiskCatalog.ts` and the operational register is intentional and documented in
`agenticRiskCatalog.ts`'s own header: the metrics feed needs a spec-faithful, fixed set so
the aggregate score stays comparable, which editing the operational register would break.
The consequence is that "how many risks do we have" has more than one defensible answer, so a
surface must name its taxonomy rather than print a bare count — and since the operational register is itself
two arrays, it must also say **which** register. If the taxonomies are ever
unified, OWASP/MAESTRO is the intended canonical vocabulary.

> **One rule is duplicated rather than shared, which the metric contract explicitly forbids.**
> `metrics/agenticRiskCatalog.ts:32-34` defines its own `residualOf()` with the same
> `rawScore x (1 - controlEffectiveness)` formula instead of importing `residualRisk` from
> `metrics/metricContract.ts`, whose header says "Change them HERE only". Two copies of a banding rule that is
> documented as living in one place is the drift the contract exists to prevent. See
> [Govern Metrics Integration](./govern-metrics-integration.md) §3.

---

## Related Documentation

- [Govern Module](./govern-module.md) — the module this capability sits inside, incl. the data-provenance contract
- [Govern Metrics Integration](./govern-metrics-integration.md) — the metric contract and the risk-metrics feed
- [Platform Architecture](./platform-architecture.md) — overall AVA architecture
