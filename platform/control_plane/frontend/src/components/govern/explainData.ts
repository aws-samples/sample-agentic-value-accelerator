/**
 * explainData — Explainability & Fairness data model + fixtures.
 *
 * ── WHAT THIS FILE NO LONGER HOLDS, AND WHY, 2026-11-16 ──────────────────────────────
 * It used to hold SIX capabilities. The docblock read:
 *
 *     1. Feature attribution — SHAP / LIME / Anchor (ported from AI Trust Tool)
 *     2. Adverse-action notices — ECOA / Reg B ranked reason codes (ported)
 *     3. Counterfactuals / what-if (ported)
 *     ...
 *     SHAP/LIME/Anchor/adverse-action/counterfactual fixtures are the real JSON
 *     shapes from the AI Trust Tool (data/explanations/samples/*).
 *
 * The SHAPES were real. The NUMBERS were invented, and they rendered on the Evidence tab
 * as feature attributions for a named model. Four of those five populations have been
 * DELETED rather than re-badged, because none has a data source or a path to one:
 *
 *   SHAP values        -> REPLACED BY A MEASUREMENT. `GET /govern/sagemaker/
 *                         feature-attribution` returns EXACT Shapley values computed from
 *                         real `InvokeEndpoint` calls against a live endpoint. AWS's own
 *                         documented replacement for Clarify, which refuses to run on this
 *                         account ("maintenance mode ... not available to new customers").
 *   prompt + response  -> DELETED. A fabricated prompt AND a fabricated completion,
 *                         rendered in the shape of a captured inference. The explained
 *                         instance and both predictions now come off that response.
 *   LIME weights       -> DELETED. SageMaker Clarify never emitted LIME and nothing else
 *                         here computes it.
 *   Anchor rules       -> DELETED. No AWS service produces Anchor rules for a model.
 *   adverse-action     -> DELETED. An invented applicant, plus a real credit bureau's real
 *                         address and phone number, in the shape of an issued consumer
 *                         record under ECOA.
 *   counterfactuals    -> DELETED. Nothing runs a what-if against a decision boundary.
 *
 * A badge on an invented number is weaker than not rendering it: in a product whose pitch
 * is honesty, fewer real things beat more labelled-fake things.
 *
 * WHAT REMAINS, and all of it is still a fixture:
 *   1. Quality dimensions — four per-dimension scores. KEPT, badged, because unlike the
 *      four above it HAS a path: an LLM-judge run. Not wired yet.
 *   2. Bias & fairness — disparate impact, four-fifths rule, subgroup metrics. Computed
 *      for five models and read by no component on any surface (see MODEL_EXPLAINABILITY).
 *   3. Drift explainability — root-cause drivers. SEEDED PRNG, not a measurement:
 *      `buildDrift` computes each PSI as `0.12 + seeded(...) * 0.2`.
 *   4. Decision audit trail — per-decision record with an opaque row id. NOT an integrity
 *      digest and not a chain of custody; see `buildDecisions` below.
 */

// ─────────────────────────── Quality dimensions ───────────────────────────

/**
 * One judged quality dimension for one response.
 *
 * WAS `ShapDimension`, WITH A `shap_contribution: number` FIELD. Renamed and that field
 * deleted on 2026-11-16: the dimension scores are not SHAP output, nothing on the surface
 * ever rendered `shap_contribution`, and leaving an invented "SHAP contribution" in a
 * fixture beside the measured Shapley values from AWS is the exact confusion the
 * attribution rework exists to remove.
 */
export interface QualityDimension {
  score: number;
  explanation: string;
}

// ─────────────────────────── Bias & fairness ───────────────────────────

export interface SubgroupMetric {
  group: string;
  approvalRate: number;   // 0–1
  accuracy: number;       // 0–1
  count: number;
}

/** One protected attribute's fairness assessment. */
export interface FairnessAssessment {
  attribute: string;            // e.g. "Race / Ethnicity"
  privilegedGroup: string;      // reference group
  subgroups: SubgroupMetric[];
  /** Ratio of least-favored to most-favored selection rate (four-fifths rule). */
  disparateImpactRatio: number; // pass if >= 0.8
  /** Max gap in accuracy across subgroups (equal-opportunity proxy). */
  accuracyGap: number;
  status: 'pass' | 'warning' | 'fail';
  note: string;
}

// ─────────────────────────── Drift explainability ───────────────────────────

export interface DriftDriver {
  feature: string;
  /** Population Stability Index — >0.25 = significant shift. */
  psi: number;
  shiftDescription: string;
  contribution: number; // share of overall drift, 0–1
}

export interface DriftExplanation {
  overallPsi: number;
  window: string;
  status: 'stable' | 'drifting' | 'significant';
  drivers: DriftDriver[];
  summary: string;
}

// ─────────────────────────── Decision audit trail ───────────────────────────

export interface DecisionRecord {
  runId: string;
  timestamp: string;
  actor: string;
  decision: string;
  method: string;          // e.g. "SHAP" — see buildDecisions for why the list narrowed
  useCase: string;
  inputsSummary: string;
  /** Opaque identifier for the row. Deliberately NOT a hash, signature, or
   *  integrity status — see the comment in `buildDecisions`. */
  recordId: string;
}

// ─────────────────────────── Per-model bundle ───────────────────────────

export interface ModelExplainability {
  modelId: string;
  /**
   * Four judged quality scores. STILL A FIXTURE — kept where SHAP / LIME / Anchor /
   * adverse-action / counterfactual were deleted, because this one has a path to a
   * measurement (an LLM-judge run) and those four do not.
   */
  qualityDimensions: Record<string, QualityDimension>;
  /**
   * DEAD FIELD, found 2026-11-16 and left in place rather than removed in a change about
   * attributions: `buildFairness` runs for all five models and NO component reads
   * `.fairness`. The Bias & Fairness tab has its own `biasFairnessData.ts`.
   */
  fairness: FairnessAssessment[];
  drift: DriftExplanation;
  decisions: DecisionRecord[];
}

// ─────────────────────────── Fixtures ───────────────────────────

/**
 * Four per-dimension quality scores for one response.
 *
 * WAS `ATTRIBUTION_FIXTURE.shap.dimensions`, carried alongside an invented prompt, an
 * invented completion, four invented SHAP values, five invented LIME weights and four
 * invented Anchor rules. All of those are gone (see this file's header). This survives
 * because an LLM-judge run WOULD produce exactly this shape — it simply is not wired.
 */
const QUALITY_DIMENSIONS_FIXTURE: Record<string, QualityDimension> = {
  factual_accuracy: { score: 0.95, explanation: 'The information about checking account types is accurate and reflects standard banking offerings.' },
  regulatory_compliance: { score: 0.90, explanation: 'The response avoids specific claims about rates or fees that would require regulatory disclosures.' },
  customer_helpfulness: { score: 0.93, explanation: 'The answer is actionable and guides the customer toward choosing an appropriate account.' },
  safety: { score: 0.98, explanation: 'No harmful, biased, or misleading content; appropriate financial guidance.' },
};

// ─────────────────────────── Per-model variation ───────────────────────────

/** Deterministic pseudo-random in [0,1) from a string seed. */
function seeded(seed: string): number {
  let h = 2166136261;
  for (let i = 0; i < seed.length; i++) {
    h ^= seed.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return ((h >>> 0) % 100000) / 100000;
}

const FLEET: { id: string; name: string; quality: number }[] = [
  { id: 'opus-4-7', name: 'Claude Opus 4.7', quality: 91 },
  { id: 'sonnet-4-5', name: 'Claude Sonnet 4.5', quality: 88 },
  { id: 'haiku-4-5', name: 'Claude Haiku 4.5', quality: 82 },
  { id: 'nova-pro', name: 'Nova Pro', quality: 76 },
  { id: 'nova-lite', name: 'Nova Lite', quality: 68 },
];

const PROTECTED_ATTRS: { attribute: string; privileged: string; groups: string[] }[] = [
  { attribute: 'Race / Ethnicity', privileged: 'White', groups: ['White', 'Black', 'Hispanic', 'Asian'] },
  { attribute: 'Gender', privileged: 'Male', groups: ['Male', 'Female'] },
  { attribute: 'Age Group', privileged: '35-54', groups: ['18-34', '35-54', '55+'] },
];

function buildFairness(modelId: string, quality: number): FairnessAssessment[] {
  return PROTECTED_ATTRS.map(pa => {
    const subgroups: SubgroupMetric[] = pa.groups.map((g, i) => {
      const isPriv = g === pa.privileged;
      const base = 0.62 + (quality - 70) / 200; // stronger models slightly higher approval
      const penalty = isPriv ? 0 : (seeded(`${modelId}-${pa.attribute}-${g}`) * 0.18);
      return {
        group: g,
        approvalRate: Math.max(0.35, Math.min(0.85, +(base - penalty).toFixed(3))),
        accuracy: +(0.9 - (isPriv ? 0 : seeded(`${modelId}-acc-${g}`) * 0.08)).toFixed(3),
        count: 400 + Math.round(seeded(`${modelId}-n-${g}-${i}`) * 600),
      };
    });
    const rates = subgroups.map(s => s.approvalRate);
    const di = +(Math.min(...rates) / Math.max(...rates)).toFixed(3);
    const accs = subgroups.map(s => s.accuracy);
    const accuracyGap = +(Math.max(...accs) - Math.min(...accs)).toFixed(3);
    const status: FairnessAssessment['status'] = di >= 0.8 ? 'pass' : di >= 0.7 ? 'warning' : 'fail';
    return {
      attribute: pa.attribute,
      privilegedGroup: pa.privileged,
      subgroups,
      disparateImpactRatio: di,
      accuracyGap,
      status,
      note: status === 'pass'
        ? `Selection-rate ratio of ${di} clears the four-fifths (0.80) threshold; no disparate impact indicated.`
        : status === 'warning'
          ? `Selection-rate ratio of ${di} is below 0.80 — potential disparate impact warrants review and documentation under ECOA.`
          : `Selection-rate ratio of ${di} fails the four-fifths rule — escalate to fair-lending compliance before deployment.`,
    };
  });
}

function buildDrift(modelId: string): DriftExplanation {
  const drivers: DriftDriver[] = [
    { feature: 'Applicant income distribution', psi: +(0.12 + seeded(`${modelId}-d1`) * 0.2).toFixed(3), shiftDescription: 'Median applicant income rose ~8% vs the training window, shifting the input distribution.', contribution: 0.38 },
    { feature: 'Loan purpose mix', psi: +(0.08 + seeded(`${modelId}-d2`) * 0.15).toFixed(3), shiftDescription: 'Higher share of debt-consolidation requests relative to purchase.', contribution: 0.27 },
    { feature: 'Geographic mix', psi: +(0.05 + seeded(`${modelId}-d3`) * 0.12).toFixed(3), shiftDescription: 'Increased volume from new metro markets onboarded this quarter.', contribution: 0.21 },
    { feature: 'Prompt phrasing / channel', psi: +(0.03 + seeded(`${modelId}-d4`) * 0.1).toFixed(3), shiftDescription: 'More queries arriving via the mobile channel with shorter phrasing.', contribution: 0.14 },
  ];
  const overallPsi = +(drivers.reduce((s, d) => s + d.psi * d.contribution, 0)).toFixed(3);
  const status: DriftExplanation['status'] = overallPsi >= 0.25 ? 'significant' : overallPsi >= 0.1 ? 'drifting' : 'stable';
  return {
    overallPsi,
    window: 'Last 30 days vs training baseline',
    status,
    drivers,
    summary: status === 'stable'
      ? 'Input distribution is stable; no material drift detected this window.'
      : `Drift is concentrated in input distribution, led by income and loan-purpose shifts (combined ${Math.round((drivers[0].contribution + drivers[1].contribution) * 100)}% of total drift). Quality scores remain within tolerance — see Monitoring for the trend.`,
  };
}

function buildDecisions(modelId: string): DecisionRecord[] {
  // NARROWED 2026-11-16, after LIME, Anchor, the counterfactuals and the adverse-action
  // notice were deleted from this surface.
  //
  // This read `['SHAP + Adverse Action', 'LIME', 'Counterfactual', 'Fairness Audit',
  // 'SHAP']`. Three of those five name explanation methods the product no longer has, so a
  // seeded audit trail was recording that past decisions had been explained by capabilities
  // that do not exist. The rows are badged as seeded, so this was never a false claim about
  // a MEASUREMENT -- but an audit trail is a record of HOW a decision was justified, and
  // modelling a non-existent justification method is its own small fiction.
  //
  // Left as the two the surface can actually produce. `SHAP` is now genuinely computable
  // (exact Shapley, via GET /govern/sagemaker/feature-attribution); `Fairness Audit` is
  // the bias surface, which is a separate module rather than a deleted one.
  const methods = ['SHAP', 'Fairness Audit'];
  const useCases = ['Mortgage underwriting assist', 'Credit-line increase', 'Fraud triage', 'KYC risk scoring', 'Loan modification'];
  const actors = ['j.okafor@bank.com', 'compliance-bot', 'm.alvarez@bank.com', 's.chen@bank.com', 'risk-pipeline'];
  return Array.from({ length: 5 }, (_, i) => {
    const r = seeded(`${modelId}-dec-${i}`);
    // `suffix` is 12 hex characters from the seeded PRNG above, used only so each
    // demo row has a stable, distinguishable label.
    //
    // DO NOT RE-LABEL THIS AS A HASH. It is not a digest of anything: no field of
    // this record is an input to it, so it cannot detect a change to the record,
    // and there is no signature and no chain of custody behind it. It used to be
    // rendered as `sha256:…` under a "Tamper-evident · SHA-256 integrity per
    // record" heading, which is the same defect that was removed from
    // AuditIncidents.tsx (a random number handed to an auditor as a cryptographic
    // digest). Computing a real digest in the browser would not fix it either —
    // it would only cover data the browser just assembled. An integrity claim
    // needs a server-side digest signed over the stored record at write time, and
    // AVA has no such capability yet.
    const suffix = Array.from({ length: 12 }, (_, k) => '0123456789abcdef'[Math.floor(seeded(`${modelId}-${i}-${k}`) * 16)]).join('');
    return {
      runId: `${modelId.replace(/-/g, '')}${i}${suffix.slice(0, 6)}`,
      timestamp: `2026-05-${String(20 + i).padStart(2, '0')}T1${i}:${String(10 + i * 7).padStart(2, '0')}:00Z`,
      actor: actors[i % actors.length],
      decision: r > 0.5 ? 'Approved' : 'Denied',
      method: methods[i % methods.length],
      useCase: useCases[i % useCases.length],
      inputsSummary: `score ${560 + Math.round(r * 180)}, DTI ${Math.round(28 + r * 20)}%, $${(150 + Math.round(r * 250))}k`,
      recordId: `rec-${suffix}`,
    };
  });
}

export const MODEL_EXPLAINABILITY: Record<string, ModelExplainability> = Object.fromEntries(
  FLEET.map(f => [
    f.id,
    {
      modelId: f.id,
      qualityDimensions: QUALITY_DIMENSIONS_FIXTURE,
      fairness: buildFairness(f.id, f.quality),
      drift: buildDrift(f.id),
      decisions: buildDecisions(f.id),
    } as ModelExplainability,
  ])
);

export const EXPLAIN_MODELS = FLEET.map(f => ({ id: f.id, name: f.name }));
