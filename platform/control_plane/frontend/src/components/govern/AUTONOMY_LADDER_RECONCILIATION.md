# Autonomy Ladder Reconciliation — Design Spec

> ## STATUS HEADER — added 2026-10-26. Read before the 2026-06-30 status line below.
>
> **What this doc was a snapshot of:** a design spec written 2026-06-30 to reconcile six
> disagreeing autonomy/agency ladders inside `components/govern`. It was authored as a *plan*,
> then edited in place to declare itself **COMPLETE** on the same date. It was touched once
> more on 2026-10-23 (`dbe300b1`) to correct an OSFI E-23 citation.
>
> **The COMPLETE claim is an OVERCLAIM on two counts.** Re-verified against source
> 2026-10-26:
>
> 1. **The three typed overlays this spec's central implementation approach promises do not
>    exist.** §4 Bucket A says `autonomyLadder.ts` will carry `SCOPE_RISK_MULTIPLIER`,
>    `SCOPE_ERROR_THRESHOLDS` and `SCOPE_CONTROLS`. `Grep` over all of `frontend/src` finds
>    **zero** occurrences of any of the three outside this document. `autonomyLadder.ts`
>    exports `AGENT_SCOPE_META`, `AgentScopeLevel`, `SCOPE_LEVELS` (`:23`), `SCOPE_TAILWIND`
>    (`:31`), `scopeName` (`:39`), `scopeColor` (`:42`), `LadderCitations` (`:57`) and
>    `LADDER_CITATIONS` (`:63`) — and nothing else. The data the overlays were to hold is
>    still local: `AUTONOMY_ERROR_THRESHOLDS` remains a string-keyed map at
>    `finops/AgentROI.tsx:67-72`, unmoved and not keyed to `AgentScopeLevel`.
>    `autonomyLadder.ts:10-12` still advertises all three in its own header comment, so that
>    comment is wrong too.
> 2. **§9's "All consumers" is false.** `useAgentRegistry.ts:39` pulls
>    `type AgentScopeLevel` directly out of the `from './mockData'` import block, bypassing
>    the ladder. It is not in §9's "Routed:" list, so it is an unrouted consumer rather than a
>    regression of a listed one — but the claim as written is wrong.
>
> **What DID land, verified 2026-10-26:**
>
> | Spec item | Verdict | Evidence |
> |---|---|---|
> | §4 Bucket A — fold, no local hex colors | **DONE** | all three read `scopeColor(n)`: `risk/AgentRiskProfile.tsx:67-79`, `finops/AgentROI.tsx:79-84`, `AgenticGovernancePlaybook.tsx:85-129` |
> | §4 Bucket A — `scopeLevel` on each record, mappings as specified | **DONE** | AgentRiskProfile supervised→2, semi→3, autonomous→3, fully→4 with multipliers 1.0/1.5/2.0/3.0 preserved (`:75-78`); AgentROI supervised→2, human-in-loop→3, co-pilot→2, autonomous→4 |
> | §4 Bucket B — doc comments on the two non-ladder scales | **DONE** | `riskScoring.ts:174-179`, `finops/TaskAssessment.tsx:72-76`, both naming `AGENT_SCOPE_META` / `autonomyLadder.ts`. The risk-scoring autonomy dimension is still 5 levels (25/20/15/10/5 pts, `riskScoring.ts:184-190`), as Bucket B intended. |
> | §4 Bucket C — delete `FleetRiskPosture` locals | **DONE**, differently | `FleetRiskPosture.tsx:19` imports `SCOPE_TAILWIND as SCOPE_COLORS, scopeName` from `./autonomyLadder` — routed through the ladder rather than through `mockData` as §4 prescribed, which is better. The old name survives only as an import alias. |
> | §5 / §8 — `OVERSIGHT_SHIFT` + two-panel render | **DONE** | `graduationData.ts:103-127` (all 4 levels, both `relaxes` and `intensifies`); rendered `EarnedAutonomyView.tsx:297-307`; intro copy `:125` |
> | §4 Bucket A note — "L{n} · {canonical name}" sub-line on every folded surface | **UNVERIFIED** at the render layer. Only the data-layer fold was re-checked on 2026-10-26. |
>
> **Still OPEN:** the two overclaims above, plus §10's eval-score compression (see the
> correction inside §10).
>
> **Actively misleading, and annotated in place below:** every line citation in §3, §4 and §6
> is stale by months of churn. §3's `mockData.ts:4121` / `:3489` are now `:5881` / `:5249`.
> Stale citations are annotated where they appear rather than silently rewritten, so the drift
> itself stays visible.
>
> **Verified CORRECT, do not "fix" it:** §2's OSFI E-23 citation. `§C.3` is a real heading —
> `osfiE23Provenance.ts:170` records `'C. Risk-based approach to model risk management (C.1
> Model identification, C.2 Model risk rating, C.3 Risk management intensity)'`, and E-23's
> headings are lettered A–D (`:167-173`), not numbered. The parenthetical warning about
> "Principle 2.3" is right as well: no such heading exists. **And note the asymmetry E-23
> carries on purpose** (`osfiE23Provenance.ts:50-52`): E-23's AI/ML scope genuinely IS the
> regulator's own stated scope, which is the *opposite* of the SR 26-2 finding. Do not hedge
> E-23 by analogy to SR 26-2, and do not copy SR 26-2's carve-out disclaimer across.

**Status (2026-06-30, as originally written — see the 2026-10-26 header above for what is
actually true today):** COMPLETE. Buckets A, B, C implemented, §5 graduation
enhancement shipped, and every consumer routed through autonomyLadder.ts. Verified
in a headless browser against the built bundle (Playbook tree colors; AgentROI
threshold-grid sub-lines; EarnedAutonomy oversight-shift panel).
**Date:** 2026-06-30
**Scope:** Govern module only (`src/components/govern/**`).
**Decision captured:** Keep current canonical names (do NOT rename to AWS's exact
"… Agency" casing). `AGENT_SCOPE_META` stays the single source of truth.

## Confirmed level mappings (Bucket A)
- AgentRiskProfile: supervised→L2 · semi-autonomous→L3 · autonomous→L3 (2nd L3 sub-band) · fully-autonomous→L4. All four riskMultipliers (1.0/1.5/2.0/3.0) preserved.
- AgentROI: supervised→L2 · co-pilot→L2 · human-in-loop→L3 · autonomous→L4. Error thresholds preserved.
- Playbook: level 1-4 already 1:1; only colors re-derived from canonical (L2 amber→blue, L3 purple→amber).
- All folded surfaces show an "L{n} · {canonical name}" sub-line so band labels (e.g. an L2 "Supervised") never collide textually with canonical L3 "Supervised".

---

## 1. Why

Six distinct autonomy/agency ladders plus one risk-scoring dimension exist in the
module. They disagree on level names, ordering, colors, and meaning. The worst
collision: **"Supervised"** is L3 / amber / "autonomous within guardrails" in the
canonical ladder, but L1 / **emerald** / "human approves *every* action" in
`AgentRiskProfile` and `AgentROI` — same word, opposite meaning, opposite color.
This directly undercuts the Earned-Autonomy graduation story (graduation moves an
agent *up a ladder* — it must be unambiguous which ladder, and what each rung means).

## 2. Authoritative grounding

Canonical spine = **AWS Agentic AI Security Scoping Matrix** (Nov 2025), reinforced by
the AWS Public-Sector governance framework blog (May 2026). Both define the same
four-level agency model; the Matrix is the authoritative naming source.

| Scope | AWS official name | Defining gate | Oversight mode |
|------|-------------------|---------------|----------------|
| 1 | No agency | Read-only / advisory; no state change | Human does everything |
| 2 | Prescribed agency | HITL approval per consequential action | Human-in-the-loop, ex-ante |
| 3 | Supervised agency | Autonomous within bounds after human initiation | Human-on-the-loop + stop button |
| 4 | Full agency | Self-initiating; strategic oversight only | Out-of-the-loop + audit/exception |

Key principles to preserve in the UI:
- **"Progressive autonomy"** is AWS's own term — start low, advance as confidence/controls
  mature. This *is* our graduation model; keep the framing.
- **Oversight inverts, it doesn't vanish.** Real-time human touch *decreases* L1→L4, but
  governance/audit intensity *increases* (EU AI Act Art. 14(3): measures "commensurate
  with the risks, level of autonomy and context of use"; OSFI E-23 §C.3, which requires
  risk management intensity to be proportionate to a model's risk rating — "Principle 2.3"
  was cited here and is not a heading E-23 has, see `osfiE23Provenance.ts`). L4
  needs the *most* rigorous controls despite the *least* per-action human involvement.
- `AGENT_SCOPE_META` already matches AWS scopes (L2 "Prescribed Agency" fixed 2026-06-30).
  Per decision, we keep current names: L1 "No Agency", L3 "Supervised", L4 "Full Agency".

## 3. Canonical definition (unchanged)

`mockData.ts:4121` — the single source of truth. Type `AgentScopeLevel = 1|2|3|4` (`mockData.ts:3489`).

> **Citations re-measured 2026-10-26:** `AGENT_SCOPE_META` is at **`mockData.ts:5881`** and
> `AgentScopeLevel` at **`mockData.ts:5249`**. The four names and hex values below are
> unchanged and still match `mockData.ts:5882-5885` verbatim. Import both from
> `autonomyLadder.ts`, never from `mockData.ts` — the physical definition staying in
> `mockData.ts` is deliberate (§9), and `README.md` states it lives in `autonomyLadder.ts`,
> which is true of the import path and not of the definition site.

```
1: No Agency        #10b981 emerald  "Static responses, no tool use"
2: Prescribed Agency #3b82f6 blue     "Limited tools, human approval"
3: Supervised        #f59e0b amber    "Autonomous within guardrails"
4: Full Agency       #ef4444 red      "Fully autonomous, self-directed"
```

## 4. The six ladders, sorted into three buckets

### Bucket A — FOLD to canonical (true duplicates of *deployed-agent autonomy*)

These describe the same concept as `AGENT_SCOPE_META` and must adopt its 4 levels,
names, ordering, and colors. Their **extra per-level data is valuable and is retained**
— only re-keyed to the canonical L1–L4 and recolored to canonical hues.

| Ladder | File | Current levels | Extra data to KEEP | Re-key to canonical |
|--------|------|----------------|--------------------|---------------------|
| Playbook `AUTONOMY_LEVELS` | `AgenticGovernancePlaybook.tsx:81` | Informational / Assisted / Supervised / Autonomous | `controls[]`, `hitlRequirement`, `examples[]`, `icon` | L1→No Agency, L2→Prescribed Agency, L3→Supervised, L4→Full Agency; recolor L3 amber (was purple #8B5CF6) |
| AgentRiskProfile `AUTONOMY_LEVELS` | `risk/AgentRiskProfile.tsx:59` | supervised / semi-auto / autonomous / fully-autonomous | `riskMultiplier` 1.0–3.0 | map supervised→L2, semi→L3, autonomous→L3/L4, fully→L4; recolor "supervised" to L2 blue (was emerald — this is the collision) |
| AgentROI `AUTONOMY_LABELS` + `AUTONOMY_ERROR_THRESHOLDS` | `finops/AgentROI.tsx:58` | supervised / human-in-loop / co-pilot / autonomous | per-level error thresholds | map to canonical L1–L4; recolor "supervised" off emerald |

**Implementation approach for Bucket A:** introduce a small shared module
`autonomyLadder.ts` (in `govern/`) that re-exports `AGENT_SCOPE_META` plus typed
"overlay" maps keyed by `AgentScopeLevel` — e.g. `SCOPE_RISK_MULTIPLIER`,
`SCOPE_ERROR_THRESHOLDS`, `SCOPE_CONTROLS`. Each consumer reads names+colors from
`AGENT_SCOPE_META` and its specialized data from the matching overlay. No consumer
defines its own names/colors anymore.

> **NOT IMPLEMENTED — verified 2026-10-26. This is the doc's main overclaim.** The module
> exists and the second half landed (no consumer defines its own colors; all three read
> `scopeColor(n)`). The **overlays never did**: `SCOPE_RISK_MULTIPLIER`,
> `SCOPE_ERROR_THRESHOLDS` and `SCOPE_CONTROLS` have **zero** occurrences in
> `frontend/src` outside this file. What shipped instead is a lighter shape —
> `AGENT_SCOPE_META`, `AgentScopeLevel`, `SCOPE_LEVELS`, `SCOPE_TAILWIND`, `scopeName`,
> `scopeColor`, `LADDER_CITATIONS` — with each consumer keeping its specialised data locally
> but annotating it with `scopeLevel`. That is a defensible outcome, but it is NOT what this
> paragraph says, and `AUTONOMY_ERROR_THRESHOLDS` (`finops/AgentROI.tsx:67-72`) is still a
> string-keyed map not bound to `AgentScopeLevel` — so the drift risk this spec existed to
> close is still open for that one map. Either build the overlays or rewrite this paragraph;
> do not leave a third party reading it as done.

**Mapping note — string-keyed → numeric levels.** AgentRiskProfile/AgentROI/Playbook
data records currently key off strings ("supervised", "co-pilot", …). The fold adds a
`scopeLevel: AgentScopeLevel` to each record (or a string→level lookup) so the data
binds to canonical metadata. The exact per-record mapping must be reviewed case by case
(e.g. AgentROI "co-pilot" ≈ L2/Prescribed; "human-in-loop" ≈ L2; "autonomous" ≈ L4) —
flagged as the one judgment-heavy step, NOT mechanical.

### Bucket B — KEEP DISTINCT, document the mapping (different axes, not duplicates)

These are *not* deployed-agent autonomy ladders. They stay as-is but get a header
comment documenting that they are deliberately separate and how they relate to canonical.

| Ladder | File | What it actually measures | Why it stays separate |
|--------|------|---------------------------|------------------------|
| riskScoring autonomy **dimension** (5 levels) | `riskScoring.ts:173` | A 0–25 point input to the 0–100 *inherent risk score* | It's a scoring dimension, not a governance dispatch level. 5 granular bands feed a number; collapsing to 4 would change risk math. |
| TaskAssessment `DEPLOYMENT_APPROACHES` | `finops/TaskAssessment.tsx:68` | Recommended approach for a *workload/use-case* (by risk range) | Scores tasks, not live agents. Its "human-led" top rung has no agent equivalent. |

**Action:** add a comment block to each pointing to `AGENT_SCOPE_META` as the canonical
*agent* ladder and explaining the different axis. No behavioral change.

### Bucket C — DE-DUPLICATE (local copies of canonical)

| Location | Issue | Fix |
|----------|-------|-----|
| `FleetRiskPosture.tsx:32` local `SCOPE_NAMES` / `SCOPE_COLORS` | Hand-copied mirror of `AGENT_SCOPE_META` — drifts silently | Delete locals; import `AGENT_SCOPE_META` from `mockData.ts` |

## 5. Graduation alignment (EarnedAutonomyView / graduationData)

Already correctly built on `AGENT_SCOPE_META` (`graduationData.ts:15`, L1→L2→L3→L4
path). One enhancement to add during the refactor (consistent with the "oversight
inverts" principle): when the UI shows an agent graduating to a higher level, it should
surface that **audit/monitoring intensity increases** even as per-action approval drops
— not imply oversight simply goes away. Copy-only change in `EarnedAutonomyView.tsx`.

## 6. Files touched (full reconciliation, when approved)

1. `autonomyLadder.ts` (NEW) — canonical re-export + typed overlays
2. `AgenticGovernancePlaybook.tsx` — fold to canonical names/colors, keep controls/HITL/examples
3. `risk/AgentRiskProfile.tsx` — fold; keep riskMultiplier; **fixes the Supervised collision**
4. `finops/AgentROI.tsx` — fold; keep error thresholds
5. `FleetRiskPosture.tsx` — delete local SCOPE_NAMES/COLORS, import canonical
6. `riskScoring.ts` — doc comment only (Bucket B)
7. `finops/TaskAssessment.tsx` — doc comment only (Bucket B)
8. `EarnedAutonomyView.tsx` — copy enhancement re: oversight intensity

All inside the Govern module. User-visible changes: L3 "Supervised" rendered amber
everywhere (no longer emerald/purple in places); AgentRiskProfile/AgentROI level chips
recolored to canonical hues. Level *labels* unchanged where they already match; the
"supervised" string in AgentRiskProfile/AgentROI is the one that changes meaning/color.

## 7. Risks / review gates

- **The string→level mapping (§4 Bucket A note) is the only non-mechanical step** — needs
  a human pass to confirm e.g. AgentROI "co-pilot" → which canonical level.
- Recoloring "supervised" will change screenshots/snapshots if any exist.
- Verify rendered composition (parent + child) after the fold, per prior review lesson —
  not just isolated files.

## 8. §5 graduation enhancement — SHIPPED

`graduationData.ts` now exports `OVERSIGHT_SHIFT` (keyed by target `AgentScopeLevel`):
each level documents what oversight `relaxes` (per-action human involvement removed)
and what `intensifies` (monitoring/audit/control added), grounded in the AWS Agentic
Scoping Matrix per-scope controls + EU AI Act Art. 14(3). `EarnedAutonomyView` renders
this as a two-panel block (blue "relaxes" / amber "intensifies") in the agent detail,
and the intro copy now states oversight steps from per-action approval → monitoring +
audit rather than disappearing. The graduation UX no longer implies oversight vanishes.

## 9. Single import path — DONE for the 10 listed consumers; ONE unrouted consumer remains

All consumers import `AGENT_SCOPE_META` / `AgentScopeLevel` from `autonomyLadder.ts`
(which re-exports the physical definitions that still live in `mockData.ts` — no risky
data move). Routed: AgentDrawer, AgentRegistry, FleetScaleView, fleetScaleData,
graduationData, EarnedAutonomyView, AgentRiskProfile, AgentROI, AgenticGovernancePlaybook,
FleetRiskPosture.

> **CORRECTION, 2026-10-26.** "All consumers" was never true and is not true now.
> **`useAgentRegistry.ts:39` imports `type AgentScopeLevel` directly from `'./mockData'`**,
> inside the import block that closes at `:40`. It is not one of the ten named above, so this
> is an unrouted consumer rather than a regression — but the sentence as written would let a
> reader conclude the invariant is enforced, and nothing enforces it. The heading is amended
> from "DONE" to name the exception.
>
> Six further consumers have been routed through `autonomyLadder.ts` since this was written
> and are not in the list: `A2AGovernance.tsx:42`, `AttackSurfaceView.tsx:17`,
> `handoffData.ts:25`, `HandoffWorkspace.tsx:25`, `useFleetScale.ts:16`,
> `RuntimeEnforcementView.tsx:18`, `TrustStack3Layer.tsx:42`. No file anywhere defines its own
> copy of the level names or colors, which was the real goal.
>
> **If this invariant matters, it needs a test**, not a doc line. There is none today: `Grep`
> for an import-path gate over `src/tests/` finds nothing covering `AGENT_SCOPE_META`.

## 10. Open follow-ups (tracked separately — NOT part of this reconciliation)

- AWS AgentCore runtime ARN `runtime/` vs `agent/` — held, low confidence.
- Eval-score compression (97.5–99.6) making the deployment gate inert + the three-source
  fleet-quality ordering disagreement — separate dive.

> **Re-checked 2026-10-26:**
>
> - **ARN `runtime/` vs `agent/` — PARTIALLY RESOLVED, and "low confidence" is now stale.**
>   `AgentRegistry.tsx:400-401` records it as verified against the live account for BOTH
>   `bedrock:…/agent/<id>` and `bedrock-agentcore:…/runtime/<id>`, with the regex handling
>   both forms at `:409` and a second note at `:563`. The resolution is scoped to the tag-join
>   path only, not to a general ARN-shape decision, so the general question is still open —
>   but the confidence label is wrong.
> - **Eval-score compression — STILL OPEN, and the figures in this bullet cannot be located.**
>   `97.5` has exactly one hit in `frontend/src`, at `safety/agentSafetyControls.ts:291` as a
>   `taskCompletionRate`, which is unrelated. `99.6` has **zero** hits. No "compression",
>   "gate inert", "three-source" or "fleet-quality ordering" text exists outside this
>   document. So this bullet is the only record of the finding, and its numbers have no
>   reproducible source — treat the range as unverified.
>   Adjacent work DID land but addresses a *different* inert gate: `agentEvalData.ts:10-57`
>   documents deleting a fabricated eval fixture and establishes "gate on `scores_produced`,
>   not `status`" (`:56`). Do not mark this bullet closed on the strength of that.
