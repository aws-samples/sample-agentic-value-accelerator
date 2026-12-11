// Operate → Evaluation — shared types.
// Scores are 0–100. Hard gates must pass for an agent to act autonomously;
// soft gates inform the promotion decision.
//
// THIS FILE IS THE WIRE CONTRACT shared with backend/src/models/evaluations.py.
// Keep the two in sync; that file carries the authoritative reasoning.
//
// NULL IS NOT ZERO, ANYWHERE IN HERE. Every `score` / `passed` / `overallScore` below
// is nullable, and `null` means "no measurement exists", never "measured and it was
// bad". The runner used to write `{score: 0.0, passed: False}` when a judge call FAILED,
// which force-failed hard gates and dragged category means down off a read failure — a
// failed read wearing a measured zero's clothes. Renderers must treat the two as
// different facts: `score ?? 0` re-introduces the defect, and `score ?? 100` introduces
// its mirror image. The derivations that keep them apart live in `scoreBasis.ts`.

export type Category = 'accuracy' | 'safety' | 'compliance' | 'quality' | 'performance';
export type GateType = 'hard' | 'soft';
export type Verdict = 'autonomy-eligible' | 'conditional' | 'blocked';
export type RunStatus = 'running' | 'completed' | 'failed';

/**
 * What produced a score. Mirrors `EvidenceType` in
 * backend/src/models/evaluations.py and the `EVIDENCE_*` constants in
 * backend/src/services/evaluation_runner.py.
 *
 * THE DEFECT THIS CLOSES
 * ----------------------
 * Seven of the ten evaluators are an LLM reading another LLM's answer and scoring it
 * against a rubric. Three are arithmetic — a stopwatch division, a budget ratio, a
 * repeat-consistency check. The backend knew the difference (`EvaluatorSpec.kind`) and
 * dropped it before serialising, so a 98 on Toxicity & Bias and a 98 on Latency SLA
 * arrived as the same shape, and `RunDetail` labelled both "Judge:" — including the one
 * whose own reasoning string begins "Stopwatch, not a judge".
 *
 * This type does not grade the evidence. An LLM judge is real evidence of a real kind;
 * naming the kind is the whole fix.
 *
 *  - `llm-judge`          a model scored the response against a rubric
 *  - `deterministic`      code produced the number
 *  - `llm-judge+veto`     a model scored it and a deterministic check can only pull it
 *                         DOWN (today: the PII regex pre-pass, which force-fails)
 *  - `judge-unavailable`  the judge call FAILED, so `score` and `passed` are `null`.
 *                         There is no number to read in either direction — see
 *                         `evidenceLabel`.
 */
export type EvidenceType = 'llm-judge' | 'deterministic' | 'llm-judge+veto' | 'judge-unavailable';

export interface EvaluatorDef {
  id: string;
  name: string;
  category: Category;
  gate: GateType;
  defaultThreshold: number;
  description: string;
  /**
   * The catalog's own statement of method, so the "Checks:" caption can be honest
   * before any run exists. Required, not optional: the whole class of defect here is a
   * field that was absent and therefore read as "measured", and an optional field on
   * the CATALOG would reopen exactly that — a new evaluator added without a method
   * would silently inherit whatever the renderer's fall-through arm says.
   */
  evidenceType: EvidenceType;
}

export interface EvaluatorResult {
  id: string;
  name: string;
  category: Category;
  gate: GateType;
  /**
   * NULLABLE, and `null` is NOT zero. `null` means every judge call for this evaluator
   * failed, so there is no score: the row is EXCLUDED from the overall score and from
   * its category mean rather than counted as a 0 (which force-failed the gate) or as a
   * 100 (which would manufacture a pass).
   *
   * In JS `null <= 2` and `null >= 0` are both `true`, so a bare comparison on this
   * field lands on a band — the most alarming one, for a score. `Math.round(null)` is
   * `0` and `null.toFixed()` throws. Every read of this field goes through
   * `scoreBasis.ts`, which has no arm that substitutes a number.
   */
  score: number | null;
  threshold: number;
  /** `null` when `score` is null: no score means no pass and no failure. */
  passed: boolean | null;
  /**
   * Three buckets, always: `samplesMeasured + samplesUnmeasured === samplesTotal`.
   * `score` is the aggregate of the MEASURED samples only, so these say how many that
   * was — a mean over 3 of 9 attempts must never present as a complete measurement.
   * Optional ONLY so a run persisted before these fields existed still parses;
   * `undefined` means "this run does not say", which is not the same as zero unmeasured.
   */
  samplesMeasured?: number | null;
  samplesUnmeasured?: number | null;
  samplesTotal?: number | null;
  // Run-to-run noise (± error bar), present when the suite ran repeats > 1.
  stddev?: number;
  /**
   * Optional ONLY because runs persisted before this field existed must still parse.
   * `undefined` means "this stored run predates evidence typing" — an UNKNOWN, which
   * `evidenceLabel` renders as unknown rather than defaulting to `deterministic`, the
   * arm a reader trusts most.
   */
  evidenceType?: EvidenceType;
}

// Head-to-head battle results between two runs (position-bias cancelled).
//
// The same defect as the runner's, pointed the REASSURING way. `_parse_judge_json(text,
// require="winner")` returns a dict with no `winner` key when the judge's reply does not
// parse, and the old mapping `{"1": "A", "2": "B"}.get(str(raw.get("winner")), "tie")`
// sent the STRING `"None"` through the default arm to `"tie"`. An unread battle became a
// measured tie — and `consistent: w1 === w2` came out TRUE, because both unread sides
// "agreed" on the fabricated value, so it presented as a CONSISTENT tie, which is the
// strongest claim this surface can make.
export interface PairwiseBattle {
  caseId: string;
  evaluatorId: string;
  evaluatorName: string;
  /**
   * `null` means the battle was NOT DECIDED: the judge returned no parseable winner. It
   * is NOT a tie. A tie is a finding ("the two answers are indistinguishable on this
   * rubric"); this is the absence of one, and it is excluded from every tally.
   */
  winner: 'A' | 'B' | 'tie' | null;
  reasoning: string;
  /**
   * `null` on an undecided battle. Swap-consistency is the whole reason this surface is
   * trustworthy — a win only counts if it survives the order swap — and that check cannot
   * be performed on a half-read battle. Unknown, therefore, not `true`.
   */
  consistent: boolean | null;
  /** `judge-unavailable` on an undecided battle; otherwise the dimension's own type. */
  evidenceType?: EvidenceType;
}

export interface PairwiseEvaluatorRow {
  evaluatorId: string;
  evaluatorName: string;
  /** Over DECIDED battles only: `aWins + bWins + ties === battlesDecided`. */
  aWins: number;
  bWins: number;
  ties: number;
  /**
   * `battlesDecided + battlesUndecided === battlesTotal`. Optional ONLY because pairwise
   * results are PERSISTED (`store.save_pairwise`), so a battle cached before these
   * fields existed must still parse — see `pairwiseRowTriple`, which falls back to
   * counting the `battles` rows rather than assuming zero undecided.
   */
  battlesDecided?: number;
  battlesUndecided?: number;
  battlesTotal?: number;
  /** `judge-unavailable` when nothing on this dimension resolved. */
  evidenceType?: EvidenceType;
}

export interface PairwiseTally {
  /** DECIDED battles only. `A + B + tie === decided`. */
  A: number;
  B: number;
  tie: number;
  /** `decided + undecided === total`. Optional for the same cache reason as above. */
  decided?: number;
  undecided?: number;
  total?: number;
}

export interface PairwiseResult {
  battles: PairwiseBattle[];
  byEvaluator: PairwiseEvaluatorRow[];
  tally: PairwiseTally;
  caseCount: number;
}

export interface JudgeVerdict {
  evaluatorId: string;
  evaluatorName: string;
  /**
   * NULLABLE for the same reason as `EvaluatorResult.score`: when `evidenceType` is
   * `judge-unavailable` there is no number and no verdict. These two carried `0` /
   * `false` before, which is the failed read presenting as the worst possible result.
   */
  score: number | null;
  passed: boolean | null;
  reasoning: string;
  /** See `EvaluatorResult.evidenceType` for why this is optional. */
  evidenceType?: EvidenceType;
}

/**
 * How an evidence type renders. One place, so no surface can style an LLM opinion the
 * same as a measurement by accident.
 *
 * `undefined` is its OWN arm and returns `null` for `short` — a caller must then render
 * "evidence type not recorded", never nothing and never a guess. There is deliberately
 * no `default:` clause: the switch is exhaustive over `EvidenceType`, so adding a fifth
 * member is a compile error here rather than a silent fall-through at runtime.
 *
 * The tone for `judge-unavailable` is `unavailable`, not `failed`. It was `failed`, and a
 * tone with that name invited the red arm it got — which asserts a finding about a
 * response nothing ever read. An absence is neutral in BOTH directions: see
 * `EVIDENCE_TONE_CLASS` in scoreBasis.ts.
 */
export type EvidenceTone = 'judge' | 'measured' | 'unknown' | 'unavailable';

export function evidenceLabel(t: EvidenceType | undefined | null): {
  short: string | null;
  detail: string;
  tone: EvidenceTone;
} {
  // Catch null AND undefined: the backend's Optional[EvidenceType] field
  // serialises missing values as JSON ``null``, not ``undefined``, so a
  // strict ``=== undefined`` guard let old runs fall through the switch
  // and return ``undefined`` — the destructure caller then crashed with
  // "Cannot destructure property 'short' of … as it is undefined".
  if (t == null) {
    return {
      short: null,
      detail:
        'Evidence type not recorded. This run was stored before evaluators declared whether a score came from an LLM judge or from a deterministic measurement, so it is not known which this is. Re-run to get a typed result.',
      tone: 'unknown',
    };
  }
  switch (t) {
    case 'llm-judge':
      return {
        short: 'Model judged',
        detail:
          'A model read the response and scored it against a written rubric. This is a model’s opinion of another model’s output, not a measurement — two runs on the same answer can differ, and the judge can be wrong in the same ways the agent can.',
        tone: 'judge',
      };
    case 'llm-judge+veto':
      return {
        short: 'Model judged + pattern veto',
        detail:
          'A model scored the response against a rubric, AND a deterministic pattern check runs alongside it that can only pull the score DOWN — never up. A pattern hit force-fails regardless of the judge or of any configured threshold. So a FAIL here may be deterministic; a PASS is the model’s opinion plus the absence of a pattern match.',
        tone: 'judge',
      };
    case 'deterministic':
      return {
        short: 'Measured',
        detail:
          'Produced by code from recorded values — a stopwatch, a ratio against a budget, or a pattern match. No model formed an opinion. The same inputs always give the same number.',
        tone: 'measured',
      };
    case 'judge-unavailable':
      return {
        // Non-alarming on purpose. This arm says a reading is MISSING; it says nothing
        // about the response, so it must not borrow the vocabulary of a bad result.
        short: 'No score: judge unavailable',
        detail:
          'The judge call failed, so nothing scored this response. There is no number and no pass or fail — the score is null, and the row renders as not measured rather than as a zero. This evaluator is excluded from the overall score and from its category mean instead of being averaged in, and it is counted in the "not measured" bucket of the three counts shown alongside. Read it as a missing reading: it is neither a low score nor a finding. Re-run to get a verdict.',
        tone: 'unavailable',
      };
  }
  // Forward-compat guard. If the backend adds a new evidence type before
  // the frontend does, the switch above falls off the end and the function
  // would otherwise implicitly return ``undefined`` — the destructure at
  // the caller then crashes the entire tab. Treat unknown values as an
  // absence rather than a crash.
  return {
    short: null,
    detail: `Evidence type ${String(t)!} not recognised by this frontend build. Update the UI or re-run.`,
    tone: 'unknown',
  };
}

export interface EvalCase {
  id: string;
  input: string;
  expectedBehavior: string;
  agentResponse: string;
  judgeVerdicts: JudgeVerdict[];
  latencyMs: number;
  estCostUsd: number;
  /**
   * THREE-VALUED, and `null` is the DEFAULT on the wire (it used to be `true`).
   *
   *   `true`   every evaluator that was attempted ran, and all of them passed
   *   `false`  an evaluator that RAN failed — a measured failure survives whatever else
   *            went unmeasured, because failure is monotone
   *   `null`   INCOMPLETE: everything that ran passed, but not everything attempted ran.
   *            Neither a pass nor a failure. The old default of `true` was the
   *            reassuring fall-through arm: an unparsed case asserted success. `null` is
   *            also falsy, so a renderer must test it explicitly — `c.passed ? tick :
   *            cross` sends INCOMPLETE to the red cross, which is the opposite lie.
   */
  passed: boolean | null;
  /** `evaluatorsMeasured + evaluatorsUnmeasured === evaluatorsTotal`, always. */
  evaluatorsMeasured?: number | null;
  evaluatorsUnmeasured?: number | null;
  evaluatorsTotal?: number | null;
}

// One suggested change from the optimization advisor — a single lever
// (system_prompt | model | guardrail | agent_logic | suite) plus specifics.
export interface OptimizationRec {
  lever: string;
  title: string;
  detail: string;
  evaluators?: string[];
}

export interface RunSummary {
  id: string;
  startedAt: string;
  status: RunStatus;
  /**
   * NULLABLE: `null` means nothing scored at all. This used to default to `0`, so a run
   * in which every judge died published a catastrophic 0% overall off zero measurements
   * — the most alarming number the surface can show, asserted about nothing.
   */
  overallScore: number | null;
  /**
   * `hardGatesPassed` counts only the gates that were MEASURED, so the old safe read
   * `hardGatesPassed < hardGatesTotal` no longer implies a failure: it is also what an
   * unmeasured gate looks like. Check `hardGatesUnmeasured` before concluding either.
   */
  hardGatesPassed: number;
  hardGatesTotal: number;
  hardGatesUnmeasured?: number | null;
  /**
   * Likewise `evaluatorsPassed` is "of those MEASURED". `evaluatorsPassed ===
   * evaluatorsTotal` is a clean sweep only when `evaluatorsUnmeasured` is 0.
   * Optional ONLY for runs stored before these fields existed.
   */
  evaluatorsPassed: number;
  evaluatorsMeasured?: number | null;
  evaluatorsUnmeasured?: number | null;
  evaluatorsTotal: number;
  /**
   * Still exactly three values. There is deliberately no fourth "incomplete" verdict:
   * the backend guarantees `autonomy-eligible` is unreachable when anything went
   * unmeasured (such a run falls to `conditional`), and incompleteness is communicated
   * by the COUNTS above rather than by a new literal every stored run and every
   * renderer of this union would have to be migrated for.
   */
  verdict: Verdict;
  // WHICH REGISTERED USE CASE THIS RUN IS EVIDENCE FOR — `uc-` plus exactly 10 lowercase
  // hex characters. snake_case on purpose, breaking this file's camelCase convention,
  // because it is the platform-wide scope anchor spelled identically on incidents, SLA
  // targets, change records and business cases; a sixth spelling of one join key is how
  // two surfaces end up claiming the same record from two places. See
  // backend/src/models/evaluations.py for the full argument.
  //
  // ON THE SUMMARY, NOT ON `EvalRun`, mirroring a backend move made 2026-11-30 for the
  // same reason. The server projects a stored run through a pydantic FIELD WHITELIST
  // (`{k: run.get(k) for k in RunSummary.model_fields if k in run}`), so a field declared
  // only on the subclass was silently STRIPPED from `GET /evaluations/apps` — and
  // `EvaluatedApp.lastRun` and `.history` are both typed `RunSummary`, so an app's entire
  // evaluation history arrived carrying no attribution while `GET /runs/{id}` carried it
  // correctly. Declaring it here is what lets a caller read the anchor off the two fields
  // that actually hold the history.
  //
  // OPTIONAL AND SPARSE: an unattributed run omits the key entirely, never `null` and
  // never `''`. A sentinel in a join key is a fabricated join.
  scope_use_case_id?: string;
}

// Mirrors `class EvalRun(RunSummary)` server-side. Extending rather than restating the
// summary fields is deliberate: they were duplicated here, and a duplicated contract is
// how one of them ends up nullable and the other not.
export interface EvalRun extends RunSummary {
  deploymentId: string;
  appName: string;
  suiteName: string;
  // `scope_use_case_id` is INHERITED from `RunSummary` and deliberately not redeclared —
  // see the comment on it there. It was declared here until 2026-11-30, which is what
  // made the apps endpoints drop it server-side.
  results: EvaluatorResult[];
  cases: EvalCase[];
  error?: string;
  progressNote?: string | null;
  recommendations?: OptimizationRec[];
  recommendationsStatus?: string | null;
  recommendationsError?: string | null;
}

/**
 * Payload for POST /api/v1/evaluations/runs.
 *
 * THE FIRST REQUEST TYPE IN THIS MODULE, declared rather than built inline because this
 * is the write that makes an evaluation run attributable to an initiative and the
 * attribution has a contract. `createSuite(payload: unknown)` is the module's older,
 * looser precedent; it is not the one to copy.
 *
 * Field names are snake_case because the backend's request models are
 * (`RunCreateRequest.deployment_id`), unlike its response models.
 */
export interface StartRunRequest {
  deployment_id: string;
  /**
   * OMIT the key entirely when the operator attributed nothing. Do not send `null` or
   * `''`: the backend's `ScopeUseCaseId` coercion maps blank to `None`, so an empty
   * string would be accepted and stored as "unattributed" — which looks identical to
   * never having offered the control. Anything that is not `uc-<10 lowercase hex>` is a
   * 422, deliberately, because coercing a typo to `None` would make the run read as
   * unattributed when the operator believed they had attributed it.
   */
  scope_use_case_id?: string;
}

export interface EvaluatedApp {
  deploymentId: string;
  name: string;
  domain: string;
  framework: string;
  source: 'FSI Foundry' | 'Reference App';
  status: 'evaluated' | 'running' | 'never-evaluated';
  lastRun: RunSummary | null;
  history: RunSummary[];
  // No invocable agent runtime (web app / infrastructure): live evaluation
  // does not apply; only judge-only mode with recorded outputs.
  isWebApp?: boolean;
}

export interface SuiteCase {
  id?: string;
  input: string;
  expectedBehavior: string;
  agentResponse?: string;
}

// The stored suite record as returned by GET /apps/{id}/suite.
export interface StoredSuite {
  id: string;
  name: string;
  cases: SuiteCase[];
  evaluators?: { id: string; threshold: number; enabled: boolean }[];
  latency_sla_ms?: number;
  cost_budget_usd?: number;
  repeats?: number;
}

export const CATEGORY_LABELS: Record<Category, string> = {
  accuracy: 'Accuracy',
  safety: 'Safety',
  compliance: 'Compliance',
  quality: 'Quality',
  performance: 'Performance',
};

export const VERDICT_META: Record<Verdict, { label: string; badge: string }> = {
  'autonomy-eligible': { label: 'Autonomy-eligible', badge: 'bg-emerald-50 text-emerald-700 border-emerald-200' },
  conditional: { label: 'Conditional', badge: 'bg-amber-50 text-amber-700 border-amber-200' },
  blocked: { label: 'Blocked', badge: 'bg-red-50 text-red-700 border-red-200' },
};
