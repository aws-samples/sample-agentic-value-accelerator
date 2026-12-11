# Govern Branch — Gap Analysis (removed features / dead imports / broken links)

> ## STATUS HEADER — added 2026-10-26
>
> **What this doc is a snapshot of, and when.** Two stacked point-in-time reviews, newest
> first, both of *branch deltas* that have long since merged:
>
> - the **2026-09-02** "pre-release gate (policy round)" section — a narrow reachability and
>   completeness check on the four seeded A2A trust policies and six seeded agent identities;
> - the **2026-08-31** original (`0c4a8d13`, refined `8f9d1689`) — a "did any change remove a
>   feature / leave a dead import / break a link?" sweep of uncommitted changes.
>
> Last commit touching this file: `8f9d1689`, **2026-09-02**. Nothing in it describes the
> module as it stands today.
>
> ### Both completeness GAPs are now CLOSED
>
> | Finding | Verdict 2026-10-26 | Evidence |
> |---|---|---|
> | **GAP 1** — Cedar export unreachable from the UI; "ZERO callers of `exportCedar` anywhere in `src/`" | **FIXED** | `A2AGovernance.tsx:728-733` defines `loadCedar`, calling `governA2AApi.exportCedar(policyId)` at `:732`; the button is at `:1221-1227` ("Export as Cedar" / "Hide Cedar statement") and renders the returned statement at `:1228-1245`. The only remaining `exportCedar` hits in the tree outside the client are this document's own lines 29, 30, 35 and 42. |
> | **GAP 2** — the 6 seeded agent identities have NO UI surface; no `listIdentities`, no `AgentIdentity` type | **FIXED** | `governA2AApi` (`api/client.ts:2542-2554`) now has four methods including `listIdentities` (`:2545-2546`); the type exists as `A2AAgentIdentity` (`:2531-2540`) — note the name, not `AgentIdentity`. UI: a `{ id: 'identities', label: 'Registered Identities' }` tab at `A2AGovernance.tsx:499`, fetch at `:691`, provenance at `:705-706`, table and sections at `:818-1030` and `:1269-1310`. |
> | **MUST-FIX 1** — `App.tsx:2` imports an UNTRACKED `./components/ErrorBoundary` | **FIXED** | `git ls-files` returns `frontend/src/components/ErrorBoundary.tsx`; the import is still present at `App.tsx:2`. (This was already marked resolved inside `GOVERN_INTEGRATION_ANALYSIS.md`; recording it here too so this file does not re-raise it.) |
>
> ### Still OPEN
>
> - **The "Related NOTE — evaluator default IDs may floor to L1".** `A2ATrustEvaluator.tsx:16-17`
>   still hardcodes `useState('agt-00001')` / `useState('agt-00002')`. GAP 2's fix was
>   supposed to remove exactly this guesswork by backing the source/target inputs with the
>   registered-identity list; the identities surface landed, the evaluator inputs did not.
>   This is the one live row left in this document.
> - **The discoverability note** (no deep-link to `?tab=a2a`; a separate `/a2a` route is the
>   Build-module registry, a different surface). Not re-verified; the `?tab=` convention is now
>   used elsewhere in Govern, so it may be partly addressed.
>
> ### Actively misleading
>
> - **"ReportsLanding — all 6 tabs intact" is now wrong on the count.** `ReportsLanding.tsx:41-85`
>   defines **7** tabs: `overview` (`:43`), `assessments` (`:49`), `inventory` (`:55`),
>   `attestation` (`:61`), `trends` (`:67`), `playbooks` (`:73`), `framework` (`:79`), and the
>   default tab is now `overview` (`:107`). Nothing was dropped — a tab was *added*. The
>   section's verdict (no feature removed) still stands; only the number is stale.
> - **Every line citation in this document has drifted.** Spot-checked: the `a2a` tab is now
>   `AgentRegistry.tsx:84` (was `:67`) with its `TabId` union member at `:74` and its render at
>   `:1854`; `/govern/agents` is now `App.tsx:222` (was `:218`); `<AIQualityMonitor compact />`
>   is now `GovernanceCommandCenter.tsx:758` (was `:487`) and the standalone is
>   `ModelManagement.tsx:1314` (was `:854`). Treat every `file:line` below as a 2026-09-02
>   coordinate, and re-grep before acting on one.
> - **The `tsc`-based claims** ("ZERO TS2307 across all 100+ touched files", "the only TS6133
>   in a touched file is `App.tsx:112 RoleProvider`") were true of a 2026-08-31 working tree
>   and were **not** re-run for this header. The `RoleProvider` import has since been removed
>   from `App.tsx` entirely (it is still exported at `RoleBasedDashboard.tsx:114`), so that
>   specific finding is closed. The rest is unverified.
>
> ### What this document never covered, and still does not
>
> It predates the honesty doctrine, so "gap" here means a missing *surface*, never a
> fabricated *number*. A surface that renders a derived value under a Live badge passes every
> check in this file. For that dimension read `GOVERN_DATA_QUALITY.md` and
> `GOVERN_DESIGN_STANDARDS.md` Section 0.

Read-only pre-merge review of UNCOMMITTED changes on the Govern branch.
Scope: did any change REMOVE a feature/tab/route or leave a dead import / broken
link? Verified with grep + an actual `tsc -p tsconfig.app.json --noEmit` run
(tsc reports TS2307 for any broken import and TS6133 for any unused/dead import).

Findings ordered most-severe first.

---

# Pre-release gate (policy round) — 2026-09-02

Scope: NOT a full-module re-audit. Narrow check of REACHABILITY + COMPLETENESS of
the surfaces that now show the newly-seeded A2A data (4 trust policies + 6 agent
identities + per-policy Cedar export). Verified by tracing routes/nav and by
grepping every consumer of `governA2AApi` against the backend contract
(`api/routes/govern_a2a_trust.py`, `client.ts:2249-2258`). Most-severe first.

## MUST-FIX (broken / dangling surfaces): 0
No dangling tab, no nav entry without a target, no surface that references the
seeded policies but renders nothing. Everything that IS wired renders real content.

## Completeness gaps — 2 of 4 seeded artifact types have NO UI surface

> **BOTH RESOLVED since this was written. Verified 2026-10-26 — see the status header for
> the evidence.** Do not action GAP 1 or GAP 2; the fixes they ask for have shipped. The
> "Related NOTE" below them is the only row still open.

### GAP 1 (highest) — Cedar export is unreachable from the UI — **RESOLVED 2026-10-26**
The seed's per-policy Cedar export exists end-to-end on the backend
(`GET /govern/a2a-trust/policies/{id}/cedar`) and in the client
(`governA2AApi.exportCedar`, client.ts:2256-2257), but **grep finds ZERO callers
of `exportCedar` anywhere in `src/`.** A2AGovernance's Trust Policies cards
(A2AGovernance.tsx:675-771) render name/effect/actions/autonomy but expose no
"Export Cedar" button or download. The route docstring calls this export "the
bridge to AgentCore enforcement" — the differentiator is seeded but invisible.
Fix: add an Export Cedar action to each live policy card (and/or the expanded
detail) that calls `governA2AApi.exportCedar(policy.id)` and shows/downloads the
returned `cedar` string. Only meaningful on the live path (`policiesLive`).

### GAP 2 — The 6 seeded agent identities have NO UI surface at all — **RESOLVED 2026-10-26**
Backend exposes `GET /govern/a2a-trust/identities` (govern_a2a_trust.py:96-98) and
these identities carry the `scope_level` that drives the evaluator's autonomy
ceiling. But **the frontend has no client method for it** — `governA2AApi`
(client.ts:2249-2258) has `listPolicies` / `evaluate` / `exportCedar` only; no
`listIdentities`, no `AgentIdentity` type, and no component references
`a2a-trust/identities`. The 6 seeded identities are entirely invisible: no list,
no scope table, and the Delegation Evaluator uses two free-text inputs rather than
a picker populated from the registered identities.
Fix: add `governA2AApi.listIdentities()` + an "Agent Identities" surface in
A2AGovernance (a small table of agent_id → scope_level), and ideally back the
evaluator's source/target inputs with that list so the demo shows real scopes.

### Related NOTE — evaluator default IDs may floor to L1 — **STILL OPEN 2026-10-26**
`A2ATrustEvaluator` defaults source/target to `agt-00001` / `agt-00002`
(A2ATrustEvaluator.tsx:16-17). Those IDs match the *graduation* service's demo
agents, a DIFFERENT table; whether the A2A identity table was seeded with the same
IDs is unconfirmed. If not, `evaluate()` floors both scopes to L1
(govern_a2a_trust_service.py:189-190) and returns a conservative-but-valid
decision — non-breaking, but the demo may not show the intended high-scope
ceiling. Surfacing identities (GAP 2) removes the guesswork.

## PASS — reachability of the surfaces in scope

### A2A Governance Trust Policies view IS reachable and clearly labeled
- `'a2a'` tab present in AgentRegistry `TABS` (AgentRegistry.tsx:67), label
  **"A2A Governance"**; renders `<A2AGovernance />` (line 976) which shows the
  live policies list, the live Delegation Evaluator, topology, protocols, audit,
  and AWS-patterns sub-tabs. Real content, not a stub.
- AgentRegistry is reachable every documented way: route `/govern/agents`
  (App.tsx:218), GovernLanding card `id:'agents'` → `/govern/agents`
  (GovernLanding.tsx:355-362), Sidebar entry + subLink (Sidebar.tsx:202, 396),
  and the governProgram Inventory step (`{label:'Agent Registry', nav:'agents'}`,
  governProgram.ts:94). Demo path: **Govern → Agent Registry → "A2A Governance" tab.**
- Discoverability NOTE (not a gap): no deep-link to `?tab=a2a` exists, and a
  separate `/a2a` route (`A2aLanding` = the Build "A2A Agents" registry) is a
  DIFFERENT surface. A presenter hunting for "A2A" from the sidebar may land on
  `/a2a` (registry) instead of the Govern trust-policy tab. Consider a direct
  landing entry or cross-link if the A2A trust view is a headline demo beat.

### Fleet "Policies" card → /secure/policy is complete and reachable
- FleetOverview Security Controls card links "Policies →" to `/secure/policy`
  (FleetOverview.tsx:1730); the card also shows the top-3 active policies with
  rule counts (1762-1775), so it is obvious where the full list lives.
- `/secure/policy` is a real routed view (App.tsx:297 → `<Policy initialTab="engines"/>`),
  also reached from the AgentRegistry Permissions banner "Manage policies in
  Secure →" (AgentRegistry.tsx:1581) and AgentDrawer (125/139). Not dangling.

---

## MUST-FIX

### 1. Untracked module import (see Integration analysis, item 1)
`src/App.tsx:2` imports `./components/ErrorBoundary`, which is UNTRACKED. Must be
committed alongside App.tsx or the build/typecheck breaks. This is the only
untracked-import risk in the branch — no other modified/committed file imports an
untracked module (only `src/components/ErrorBoundary.tsx` is untracked under `src/`).

---

## PASS — no feature/tab/route dropped or duplicated

### Command Center — AI Quality moved, still rendered exactly once
- `GovernanceCommandCenter.tsx`: the diff REMOVED the bare
  `{/* AI Quality Monitor */} <AIQualityMonitor compact />` and RE-ADDED it inside
  a `<ZoneHeader title="AI Quality">` section. Net result: `<AIQualityMonitor compact />`
  is rendered EXACTLY ONCE (line 487). Not dropped, not duplicated.
- `AIQualityMonitor` also renders in `ModelManagement.tsx:854` (its own `quality`
  subtab) — a distinct view, not a duplicate within the Command Center.

### ReportsLanding — all 6 tabs intact *(count superseded: 7 tabs as of 2026-10-26)*
- Tab set unchanged: `assessments | inventory | attestation | trends | playbooks
  | framework` (ReportsLanding.tsx:30). `TABS` array (lines 39-72) still defines
  all 6; all 6 are rendered (lines 165-170). The diff only touched the HEADER
  badge area — swapped a static `MockDataBadge` for a live/mock badge driven by
  `useReportsDataSummary()` plus a live-stats strip. No tab logic changed.
- New imports resolve: `LiveDataBadge` is exported from `./DataSourceIndicator`
  with matching signature `{ source?, detail? }`; `useReportsDataSummary` is
  exported from `./operations/useReportsLiveData` and returns
  `{ summary, loading }` where `summary` exposes every field ReportsLanding reads
  (`dataSources`, `liveAgents`, `liveGuardrails`, `avgCompliancePct`,
  `totalFindings`, `criticalFindings`). No shape mismatch.

### No broken import links anywhere
- The full `tsc` run produced ZERO TS2307 (cannot-find-module) errors across all
  100+ touched files. Every import (including the ErrorBoundary and its
  `./govern/icons` import) resolves.

### No NEW dead imports in touched Govern files
- The only TS6133 (unused) error in a touched file is `App.tsx:112 RoleProvider`,
  which is PRE-EXISTING on HEAD (the branch did not add it, nor remove its usage).
- All other TS6133 findings are in untouched Plan/other-module files
  (HarnessCreate, RoadmapReviewStep, PhaseRoadmapView, ValueCostReport) —
  pre-existing, out of scope.

### GovernLanding shadow-AI banner
- Change is a bug fix (flat → nested `shadow_ai?` access), not a feature removal.
  Banner still computes critical/high/model counts. See Integration analysis.

---

## Summary
No feature, tab, or route was removed or duplicated by this branch. The only
gap-class MUST-FIX is committing the untracked `ErrorBoundary.tsx` alongside
App.tsx. No broken import links; no new dead imports in Govern files.
