/**
 * safetyData — shared constructs for the AI Safety module.
 *
 * Organizing spine: AWS's 8 Responsible-AI dimensions, crosswalked to NIST AI
 * RMF. Each dimension names the platform signals that evidence it, so the RAI
 * Coverage Rubric can aggregate what the platform already computes rather than
 * inventing new data.
 *
 * Sources: AWS Responsible AI (8 dimensions); NIST AI RMF 1.0 (Govern/Map/
 * Measure/Manage + trustworthiness characteristics).
 *
 * The dimension METADATA below (names, blurbs, NIST crosswalk, the surfaces that
 * evidence each) is authored here because it is editorial, not measured. The
 * MEASUREMENTS come from `GET /govern/guardrails/rai-posture` — see the types at the
 * bottom of this file.
 */
import client from '../../../api/client';

export type RaiDimensionId =
  | 'fairness'
  | 'explainability'
  | 'privacy-security'
  | 'safety'
  | 'controllability'
  | 'veracity-robustness'
  | 'governance'
  | 'transparency';

export interface RaiDimension {
  id: RaiDimensionId;
  name: string;
  blurb: string;
  nistCrosswalk: string;   // NIST AI RMF characteristic/function
  /** Platform surfaces that evidence this dimension (cross-links, not owned here). */
  evidencedBy: { label: string; to: string }[];
}

export const RAI_DIMENSIONS: RaiDimension[] = [
  {
    id: 'fairness', name: 'Fairness',
    blurb: 'Impacts across stakeholder groups; bias tested and bounded.',
    nistCrosswalk: 'NIST: Fair — harmful bias managed',
    evidencedBy: [{ label: 'Model Explainability (bias/fairness)', to: '/govern/models?tab=explainability' }],
  },
  {
    id: 'explainability', name: 'Explainability',
    blurb: 'System outputs can be understood and evaluated.',
    nistCrosswalk: 'NIST: Explainable & Interpretable',
    evidencedBy: [{ label: 'Model Explainability (SHAP/LIME)', to: '/govern/models?tab=explainability' }],
  },
  {
    id: 'privacy-security', name: 'Privacy & Security',
    blurb: 'Data and models obtained, used, and protected appropriately.',
    nistCrosswalk: 'NIST: Secure & Resilient / Privacy-Enhanced',
    evidencedBy: [
      { label: 'Data Governance (PII, access)', to: '/govern/data' },
      { label: 'Guardrails (PII redaction)', to: '/secure/guardrails' },
    ],
  },
  {
    id: 'safety', name: 'Safety',
    blurb: 'Harmful output and misuse prevented; capability within safe bounds.',
    nistCrosswalk: 'NIST: Safe',
    evidencedBy: [
      { label: 'Frontier Capability Thresholds', to: '/govern/safety/capabilities' },
      { label: 'Threat Modeling (MAESTRO)', to: '/govern/safety/threat-modeling' },
      { label: 'Guardrails (content safety)', to: '/secure/guardrails' },
      { label: 'Runtime Safety Controls', to: '/govern/safety/runtime' },
    ],
  },
  {
    id: 'controllability', name: 'Controllability',
    blurb: 'Mechanisms to monitor and steer agent behavior.',
    nistCrosswalk: 'NIST: Manage — response & recovery',
    evidencedBy: [
      { label: 'Human Oversight (HITL)', to: '/govern/agents?tab=human-oversight' },
      { label: 'Emergency Controls (kill switch)', to: '/govern/fleet' },
      { label: 'Alignment Drift Detection', to: '/govern/safety/runtime?tab=drift' },
      { label: 'Forbidden Targets (blocklist)', to: '/govern/safety/runtime?tab=forbidden' },
    ],
  },
  {
    id: 'veracity-robustness', name: 'Veracity & Robustness',
    blurb: 'Correct outputs even under unexpected or adversarial inputs.',
    nistCrosswalk: 'NIST: Valid & Reliable',
    evidencedBy: [
      // ── TWO LABELS POINTED AT ONE URL, and the URL was neither of them ──────────────
      // Fixed 2026-11-11. Both of these read `/govern/models?tab=operations`, which is a
      // tested alias for the Operate tab and therefore lands on `OPS_SUB_TAB_DEFAULT`
      // (`monitoring`). So "Hallucination Detection" took a reader to Model Monitoring,
      // and the two chips were indistinguishable destinations under different names.
      //
      // It also produced a REAL React error on every render of /govern/safety —
      // "Encountered two children with the same key, `/govern/models?tab=operations`" —
      // because `AISafety.tsx` keys these chips by `e.to`. The duplicate key was the
      // symptom; the mis-targeted link was the defect. Found by the full-route E2E drive,
      // reproduced in all three passes.
      //
      // Each now names its own sub-tab. Verified by driving both: the query form
      // canonicalises to `/govern/models/operate?sub=<id>`.
      { label: 'Hallucination Detection', to: '/govern/models?tab=operate&sub=hallucination' },
      { label: 'Red-Team & Safety Evals', to: '/govern/safety/evals' },
      { label: 'Model Monitoring (drift)', to: '/govern/models?tab=operate&sub=monitoring' },
      { label: 'Reliability Metrics', to: '/govern/safety/runtime?tab=reliability' },
    ],
  },
  {
    id: 'governance', name: 'Governance',
    blurb: 'Best practices across the AI supply chain; decisions documented.',
    nistCrosswalk: 'NIST: Govern function',
    evidencedBy: [
      { label: 'Compliance Center', to: '/govern/compliance' },
      // Retired Safety-local surface; the surviving incident model is in AI Ops.
      { label: 'Incident Management', to: '/govern/operations/operator?tab=incidents' },
      { label: 'Audit & Incidents', to: '/govern/audit' },
    ],
  },
  {
    id: 'transparency', name: 'Transparency',
    blurb: 'Stakeholders can make informed choices about engaging with the system.',
    nistCrosswalk: 'NIST: Accountable & Transparent',
    evidencedBy: [
      { label: 'Safety Cases', to: '/govern/safety/safety-cases' },
      { label: 'Audit trail', to: '/govern/audit' },
    ],
  },
];

/**
 * Where a surface's data comes from.
 *
 * This replaces `status: 'live' | 'illustrative'`, which was hardcoded `'illustrative'`
 * on all eight entries — so the landing hub's pill read "0 live · 8 illustrative" and
 * could never say anything else, including after Red-Team & Safety Evals and Runtime
 * Safety Controls gained real Bedrock panels.
 *
 *  - `live-panel`   — the surface EMBEDS a panel that reads a real source. The rest of
 *                     the page is still illustrative; `liveNote` says exactly what is
 *                     measured, because "live" without that is the claim that got us here.
 *  - `illustrative` — everything on the surface is a seeded literal.
 *
 * This is a STRUCTURAL fact about the composition of each page, which is why it can be
 * authored here. It is deliberately not phrased as "is live": whether a given panel
 * returns rows is a runtime question that only that panel's own badge can answer.
 */
export type SafetyDataBasis = 'live-panel' | 'illustrative';

/** The Safety module's surfaces (used by the landing hub). */
export interface SafetySurface {
  id: string;
  name: string;
  path: string;
  blurb: string;
  icon: string;
  dimensions: RaiDimensionId[];
  dataBasis: SafetyDataBasis;
  /** For `live-panel`: the specific source the embedded panel reads. Required there. */
  liveNote?: string;
  tag?: string;
  /** Safety-lifecycle phase this surface belongs to. */
  phase: SafetyPhase;
}

/** The safety lifecycle — the story the surfaces tell, in order. */
export type SafetyPhase = 'assess' | 'prevent' | 'assure' | 'respond';

export const SAFETY_PHASES: { id: SafetyPhase; name: string; blurb: string }[] = [
  { id: 'assess',  name: 'Assess',  blurb: 'Understand capability & threat exposure' },
  { id: 'prevent', name: 'Prevent', blurb: 'Gate & constrain before deployment' },
  { id: 'assure',  name: 'Assure',  blurb: 'Evidence & continuously test safety' },
  { id: 'respond', name: 'Respond', blurb: 'Detect, report & remediate incidents' },
];

export const SAFETY_SURFACES: SafetySurface[] = [
  {
    id: 'rubric', name: 'RAI Coverage Rubric', path: '/govern/safety',
    blurb: 'Scorecard across the 8 Responsible-AI dimensions, each graded from measured AWS reads or explicitly excluded with its reason.',
    icon: 'squares-2x2', dimensions: ['fairness', 'explainability', 'privacy-security', 'safety', 'controllability', 'veracity-robustness', 'governance', 'transparency'],
    // Relabelled from 'illustrative' only because a real read now backs it: every grade,
    // every signal and the hero score come from GET /govern/guardrails/rai-posture. There
    // are no literal grades left in AISafety.tsx.
    dataBasis: 'live-panel',
    liveNote: 'bedrock:GetGuardrail policy members + ListEnforcedGuardrailsConfiguration + evaluation jobs · SageMaker bias/explainability/model-card APIs · joined with AVA fleet, PII, Automated Reasoning and audit posture',
    tag: 'AWS 8 dimensions', phase: 'assess',
  },
  {
    id: 'threat-modeling', name: 'Threat Modeling', path: '/govern/safety/threat-modeling',
    blurb: 'MAESTRO 7-layer threat model for autonomous capabilities, mapped to OWASP Agentic T1–T17 and the platform controls that mitigate each.',
    icon: 'shield-exclamation', dimensions: ['safety', 'controllability'],
    dataBasis: 'illustrative', tag: 'MAESTRO · OWASP', phase: 'assess',
  },
  {
    id: 'capabilities', name: 'Frontier Capability Thresholds', path: '/govern/safety/capabilities',
    blurb: 'Per-model dangerous-capability register (CBRN, offensive cyber, autonomy/ARA) with framework attestation, gating deployment.',
    icon: 'flag', dimensions: ['safety', 'governance'],
    dataBasis: 'illustrative', tag: 'FMSF · RSP · METR', phase: 'prevent',
  },
  {
    id: 'safety-cases', name: 'Safety Cases', path: '/govern/safety/safety-cases',
    blurb: 'Structured claims–arguments–evidence supporting each deploy decision (GSN/CAE, Clymer taxonomy).',
    icon: 'document-check', dimensions: ['governance', 'transparency'],
    dataBasis: 'illustrative', tag: 'GSN · CAE', phase: 'assure',
  },
  {
    id: 'evals', name: 'Red-Team & Safety Evals', path: '/govern/safety/evals',
    blurb: 'Red-team coverage, findings, and safety-benchmark scores (HarmBench, WMDP, AILuminate, Cybench).',
    icon: 'beaker', dimensions: ['veracity-robustness', 'safety'],
    // Embeds <LiveBedrockEvals /> (bedrock:ListEvaluationJobs + eval scores from S3) and
    // <LiveRuntimeSafety />. The published benchmarks below those panels stay illustrative.
    dataBasis: 'live-panel', liveNote: 'Bedrock ListEvaluationJobs + model-invocation telemetry',
    tag: 'METR · Inspect', phase: 'assure',
  },
  {
    // Points OUT of the Safety module on purpose. The Safety-local incident surface was
    // retired: it was a second incident domain model with its own severity and lifecycle
    // vocabularies and its own records, none of which were the operations incident store.
    // One domain model, in AI Ops. The EU AI Act Art. 73 obligation moved with it.
    //
    // The card stays because someone looking for incidents under Safety should be sent
    // somewhere, and the path is the real destination rather than the retired route, so the
    // common click is one hop instead of a redirect.
    id: 'incidents', name: 'Incident Management', path: '/govern/operations/operator?tab=incidents',
    blurb:
      'Incident lifecycle and the EU AI Act Article 73 serious-incident reporting obligation. '
      + 'Lives in AI Ops, over the operations incident store.',
    icon: 'exclamation-triangle', dimensions: ['governance', 'controllability'],
    // The operations incident store (DynamoDB), read by GET /govern/operations/incidents.
    dataBasis: 'live-panel', liveNote: 'Operations incident store — AI Ops › Operator › Incidents',
    tag: 'EU Art.73', phase: 'respond',
  },
  {
    id: 'playbooks', name: 'Incident Playbooks', path: '/govern/safety/playbooks',
    blurb: 'SSM-backed runbook templates for AI incident response — agent quarantine, guardrail escalation, model rollback, PII exposure, prompt injection.',
    icon: 'clipboard-list', dimensions: ['governance', 'controllability', 'safety'],
    dataBasis: 'illustrative', tag: 'AWS SSM · Art.73', phase: 'respond',
  },
  {
    id: 'runtime-safety', name: 'Runtime Safety Controls', path: '/govern/safety/runtime',
    blurb: 'Forbidden targets (blocklist), alignment drift detection, and reliability metrics — runtime controls from LLM pen-testing research.',
    icon: 'shield-check', dimensions: ['safety', 'controllability', 'veracity-robustness'],
    // Embeds <LiveRuntimeSafety /> (Bedrock model-invocation logs: guardrail
    // interventions, stop reasons, per-model rates). The forbidden-target / drift /
    // reliability tabs beneath it are a fixture — see agentSafetyControls.ts.
    dataBasis: 'live-panel', liveNote: 'Bedrock model-invocation logs — guardrail interventions, stop reasons',
    tag: 'Happe&Cito 2025 · CaMeL', phase: 'prevent',
  },
];

/* ──────────────────────────────────────────────────────────────────────────────
 * Measured RAI posture — GET /govern/guardrails/rai-posture
 *
 * WHY THESE TYPES AND THIS api OBJECT LIVE HERE AND NOT IN api/client.ts
 * ----------------------------------------------------------------------
 * They belong in `api/client.ts` beside the other 56 `govern*Api` objects, and that is
 * where they should end up. They are here because `client.ts` is under concurrent edit by
 * sibling workstreams and a merge there would be a conflict for no benefit. The default
 * axios instance is imported, so the base URL, auth header and interceptors are the same
 * ones every other call uses — nothing about the transport is reimplemented.
 *
 * TO RELOCATE: move the four interfaces and `governRaiPostureApi` verbatim into
 * `api/client.ts` (the `governAuditPostureApi` block is the nearest neighbour and the same
 * explicit-body idiom), delete the `import client` at the top of this file, and re-export
 * from there. No call site changes — `AISafety.tsx` imports the name, not the file layout.
 *
 * Field names are snake_case to match the pydantic models verbatim, per house convention.
 * ────────────────────────────────────────────────────────────────────────────── */

/** One independent measurement contributing to (or merely informing) a dimension. */
export interface RaiSignal {
  id: string;
  label: string;
  /** The AWS API(s) or AVA endpoint that produced this signal, verbatim. */
  api: string;
  /**
   * True only for a signal allowed to MOVE the grade: its denominator is a population AVA
   * enumerated AND a high numerator means the estate is actually protected. False means
   * CONTEXT — published with real numbers, never graded. Do not average a context signal
   * into anything; that is the whole point of the flag.
   */
  grading: boolean;
  /** The read answered AND the population is non-empty. */
  measured: boolean;
  /** `null` when unmeasured. NEVER render `null` as 0 — they are opposite findings. */
  numerator?: number | null;
  /** `null` when unmeasured. `0` means the population is empty, so there is no share. */
  denominator?: number | null;
  share_pct?: number | null;
  /**
   * Resources excluded from BOTH numerator and denominator. `0` is MEASURED — nothing
   * was excluded. `null` means the exclusion count is itself unknown (the walk failed
   * before learning the population size), which is the opposite claim from 0.
   */
  unmeasured_count: number | null;
  detail: string;
  unmeasured_reason?: string | null;
}

/** One AWS Responsible-AI dimension: graded from its grading signals, or excluded. */
export interface RaiDimensionAssessment {
  id: RaiDimensionId;
  name: string;
  /** False means EXCLUDED from the numerator and the denominator of `score_pct`. */
  measured: boolean;
  coverage_pct?: number | null;
  /** 'strong' | 'partial' | 'gap'. `null` when unmeasured — never default it to a band. */
  grade?: string | null;
  signals: RaiSignal[];
  grading_measured: number;
  grading_total: number;
  context_measured: number;
  context_total: number;
  verdict: string;
  outcome: string;
  confidence: number;
  evidence: string;
  /** Required whenever `measured` is false. Render it verbatim. */
  unmeasured_reason?: string | null;
}

/**
 * The denominator, travelling with the number. Render `dimensions_measured` /
 * `dimensions_total` beside the score — a score over two of eight is not the same claim
 * as one over eight, and rounding destroys the difference.
 */
export interface RaiScoreBasis {
  dimensions_measured: number;
  dimensions_total: number;
  measured_ids: string[];
  excluded_ids: string[];
  /** True when NOTHING was measured, so `score_pct` is null and there is no number. */
  fabricated: boolean;
}

/** Which Bedrock builtin evaluation metrics exist. Enumerated, never assumed. */
export interface RaiEvalMetricCoverage {
  jobs_total?: number | null;
  jobs_completed?: number | null;
  jobs_described: number;
  jobs_unmeasured: number;
  metrics_available: string[];
  models_evaluated?: number | null;
}

export interface RaiPostureResponse {
  /** The GOVERNED region read (tier 2), not the control-plane region. */
  region: string;
  dimensions: RaiDimensionAssessment[];
  /** `null` when nothing was measured. There is no fallback denominator. */
  score_pct?: number | null;
  basis: RaiScoreBasis;
  eval_metrics: RaiEvalMetricCoverage;
  /** FLOOR: at least one source answered. Render sources_measured/sources_total with it. */
  live: boolean;
  sources_measured: number;
  sources_total: number;
  source: string;
  note?: string | null;
}

export const governRaiPostureApi = {
  /** The 8 AWS Responsible-AI dimensions, each graded from measured reads or excluded. */
  posture: async (): Promise<RaiPostureResponse> => {
    const response = await client.get<RaiPostureResponse>(
      '/api/v1/govern/guardrails/rai-posture',
    );
    return response.data;
  },
};

/* ──────────────────────────────────────────────────────────────────────────────
 * Pure derivations over the response. Pure because vitest here has no jsdom, so this is
 * the layer the rules are actually verifiable at — the established pattern in this module
 * (`policyDriftDerive`, `governanceSourceLiveness`, `governProgram`).
 * ────────────────────────────────────────────────────────────────────────────── */

export type RaiGrade = 'strong' | 'partial' | 'gap';

export interface RaiGradeTally {
  strong: number;
  partial: number;
  gap: number;
  /** Dimensions with no measured grading signal. Its own bucket, never folded into a grade. */
  notMeasured: number;
}

/**
 * Count the grades. `strong + partial + gap === basis.dimensions_measured`, and
 * `notMeasured` is the remainder — asserted by the caller's tests rather than assumed,
 * because a tally that silently dropped a dimension would make the donut disagree with
 * the hero.
 *
 * An unrecognised `grade` string counts as NOT measured rather than being coerced into a
 * band. A renderer arm that fell through to its opposite is a defect this module has
 * already shipped once (`metrics/ScorecardStrip.tsx`).
 */
export function tallyRaiGrades(dims: RaiDimensionAssessment[]): RaiGradeTally {
  const tally: RaiGradeTally = { strong: 0, partial: 0, gap: 0, notMeasured: 0 };
  for (const d of dims) {
    if (!d.measured) { tally.notMeasured += 1; continue; }
    if (d.grade === 'strong' || d.grade === 'partial' || d.grade === 'gap') {
      tally[d.grade] += 1;
    } else {
      tally.notMeasured += 1;
    }
  }
  return tally;
}

/**
 * Split a dimension's signals into the ones that moved the grade and the ones that did
 * not. Reads `grading` off the payload rather than re-deciding per signal id: the backend
 * owns that rule (`core/rai_dimension_verdicts`), and a second copy of it here is exactly
 * the drift that module exists to prevent.
 */
export function splitRaiSignals(d: RaiDimensionAssessment): {
  grading: RaiSignal[];
  context: RaiSignal[];
} {
  return {
    grading: d.signals.filter(s => s.grading),
    context: d.signals.filter(s => !s.grading),
  };
}

/**
 * `"0 / 7"` for a measured signal, `"—"` for an unmeasured one.
 *
 * Deliberately not `${n}/${d}` with a `?? 0` anywhere: a `null` numerator rendered as 0
 * is the single defect this whole surface was rebuilt to remove, because "0 of 7
 * protected" and "nobody could read it" support opposite conclusions.
 */
export function formatRaiRatio(s: RaiSignal): string {
  if (!s.measured || s.numerator == null || s.denominator == null) return '—';
  return `${s.numerator} / ${s.denominator}`;
}
