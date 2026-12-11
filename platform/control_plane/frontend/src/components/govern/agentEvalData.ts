/**
 * agentEvalData — wire types and pure helpers for LIVE AgentCore agentic evaluation.
 *
 * Backs `AgentCoreEvaluations.tsx`, which reads
 * `GET /api/v1/govern/evals/agentcore` — three real AWS calls:
 * `bedrock-agentcore-control:ListEvaluators`,
 * `bedrock-agentcore:ListBatchEvaluations` (+ `GetBatchEvaluation` per run), and
 * `bedrock-agentcore-control:ListOnlineEvaluationConfigs`.
 *
 * WHAT USED TO BE HERE, AND WHY IT IS GONE
 * ----------------------------------------
 * This module was a fabricated fixture. It carried a hardcoded placeholder account id
 * (shape `nnnnnnnnnnnn`, all zeros — deliberately not reproduced here) interpolated
 * into fully-formed agent-runtime ARNs that this surface rendered on screen, three
 * invented agent runtimes, five hand-written scenarios, and a `seeded()` FNV hash that
 * manufactured every per-evaluator score, every assertion verdict, every latency, and
 * a baseline-drift series on top of those. A placeholder account id rendered inside an
 * ARN reads to a customer as a fact about their own account, and a hash-derived 0.91
 * reads as a measurement. All of it is deleted: the account and region constants,
 * `AGENT_RUNTIMES`, `CARE_SCENARIOS`, `ScenarioSeed`, `SCORED_EVALUATORS`,
 * `buildScenario`, `buildJob`, `AGENT_EVAL_JOBS`, `computeDrift`, `STEP_META`, and the
 * `AgentEvalJob` / `ScenarioResult` / `TrajectoryStep` / `StepType` / `DriftRow` /
 * `Evaluator` / `EvaluatorGroup` types with their `GROUP_LABEL` / `GROUP_COLOR` maps.
 *
 * The hand-typed `EVALUATORS` catalog is gone too, and its comment ("Names match the
 * official AWS catalog — no invented evaluators") was false: it listed
 * `Builtin.ContextRelevance`, which does NOT appear anywhere in the live
 * 32-evaluator catalog the account actually returns. The live `ListEvaluators` read
 * supersedes it — including 13 `ThirdParty.*` evaluators the hand-typed list never
 * mentioned.
 *
 * WHAT SURVIVES
 * -------------
 * `generateTestSet` and its `PERSONAS` / `ISSUES` pools. A test-set *generator* is
 * honest by nature: its output is definitionally synthetic INPUT to a future
 * evaluation, not a measurement of one. It keeps its own small `seeded()` helper and
 * the UI must label its output as generated input, never as results.
 *
 * ───────────────────────────────────────────────────────────────────────────────────
 * THE DOMAIN CONSTRAINT (carried on the wire as `framework_constraint`)
 * ───────────────────────────────────────────────────────────────────────────────────
 * AgentCore built-in evaluators score agent sessions from OpenTelemetry spans and
 * require a span scope emitted by a SUPPORTED AGENT FRAMEWORK (e.g. Strands). An
 * agent that calls `bedrock-runtime` directly via boto3 emits no framework span scope
 * and can NEVER be scored by a built-in evaluator.
 *
 * Measured A/B on the reference account: **60/60 boto3 invocations errored, 60/60
 * Strands invocations scored.** A 0% agentic-evaluation coverage figure on a boto3
 * fleet is therefore STRUCTURAL AND CORRECT — not a wiring defect, and not something
 * to paper over with a derived number.
 *
 * The visible consequence, and the reason `runScoreVerdict` exists: both batch
 * evaluations on the reference account report `status: "COMPLETED"` with
 * `sessions_total: 0` and `scores_produced: false`. **A COMPLETED AgentCore batch
 * evaluation can produce ZERO scores.** The status is not the result. Nothing may
 * gate a success treatment on `status`; gate on `scores_produced`.
 */

// ─────────────────────────── Wire types ───────────────────────────
//
// GET /api/v1/govern/evals/agentcore. Declared here rather than in `client.ts`
// because that file is owned by a concurrent change; they will be folded in there
// beside the other govern eval types.
//
// EVERY COUNT IS `number | null` ON PURPOSE. `null` means that read FAILED and the
// value is UNKNOWN; `0` means the read succeeded and measured zero. Collapsing the
// two is how a failed read renders as a clean bill of health. Nothing that consumes
// these types may default a null to 0.

/**
 * One evaluator definition from `ListEvaluators` — the account's REAL catalog.
 *
 * `level` is AWS's scope axis and is the field that matters operationally: a `TRACE`
 * evaluator grades one response, `SESSION` grades a whole conversation, `TOOL_CALL`
 * grades one tool invocation. Typed `string`, not a union, because AWS can add a
 * level and an unmodelled value must render as itself rather than crash a lookup.
 *
 * There is deliberately no ARN field: the backend never sends one.
 */
export interface AgentCoreEvaluator {
  /** e.g. 'Builtin.GoalSuccessRate', 'ThirdParty.DeepEval.Toxicity'. */
  evaluator_id: string;
  name: string;
  description: string;
  /** 'Builtin' | 'ThirdParty' | 'Custom' | 'CustomCode'. */
  evaluator_type: string;
  /** 'TRACE' | 'SESSION' | 'TOOL_CALL'. */
  level: string;
  /** 'ACTIVE' | 'CREATING' | 'CREATE_FAILED' | 'UPDATING' | … */
  status: string;
}

/**
 * One evaluator's aggregate result inside a batch evaluation.
 *
 * `null`, never `0`: AWS omits statistics entirely for an evaluator that scored
 * nothing, and a fabricated `0` would render as a real (terrible) score.
 */
export interface AgentCoreEvaluatorScore {
  evaluator_id: string;
  average_score: number | null;
  total_evaluated: number | null;
  total_failed: number | null;
}

/**
 * One AgentCore batch evaluation run.
 *
 * The status enum is PENDING | IN_PROGRESS | COMPLETED | COMPLETED_WITH_ERRORS |
 * FAILED | STOPPING | STOPPED | DELETING. `COMPLETED_WITH_ERRORS` has no Bedrock
 * equivalent and must never be folded into Completed or Failed.
 */
export interface AgentCoreBatchEvaluation {
  /** The run id. Never an ARN — the backend does not send one. */
  batch_evaluation_id: string;
  name: string;
  status: string;
  created_at: string | null;
  evaluator_ids: string[];
  /** A LIST on the AWS shape, not a scalar. */
  error_details: string[];
  /** True when `GetBatchEvaluation` answered. False means every field below is UNKNOWN, not zero. */
  results_read: boolean;
  sessions_total: number | null;
  sessions_completed: number | null;
  sessions_failed: number | null;
  sessions_ignored: number | null;
  evaluator_scores: AgentCoreEvaluatorScore[];
  /**
   * Did this run actually produce any score? `null` when the detail read did not
   * happen (UNKNOWN). `false` is the honest verdict for a COMPLETED run that
   * evaluated zero sessions — and the ONLY safe gate for a success treatment.
   */
  scores_produced: boolean | null;
}

/** Live AgentCore agentic-evaluation state for the governed region. */
export interface AgentCoreEvaluationsResponse {
  region: string;

  evaluator_count: number | null;
  evaluators: AgentCoreEvaluator[];
  builtin_evaluator_count: number | null;
  third_party_evaluator_count: number | null;

  batch_evaluation_count: number | null;
  batch_evaluations: AgentCoreBatchEvaluation[];
  /**
   * Runs that actually produced at least one score. `null` when no detail read
   * succeeded. THIS, not `batch_evaluation_count`, is agentic-evaluation coverage.
   */
  runs_with_scores: number | null;
  runs_detail_read: number;
  runs_detail_attempted: number;

  online_config_count: number | null;

  /** `live` is a FLOOR — true when at least one read answered. These say how many did. */
  reads_measured: number;
  reads_attempted: number;

  /** Why a zero-coverage figure is legitimate. See the module header. */
  framework_constraint: string;

  live: boolean;
  source: string;
  note: string | null;
}

// ─────────────────────────── Evaluator level display ───────────────────────────

/** The three scope levels AWS returns today. */
export type EvaluatorLevel = 'SESSION' | 'TRACE' | 'TOOL_CALL';

/** Coarsest scope first, so the catalog reads outside-in. */
export const LEVEL_ORDER: EvaluatorLevel[] = ['SESSION', 'TRACE', 'TOOL_CALL'];

export const LEVEL_LABEL: Record<EvaluatorLevel, string> = {
  SESSION: 'Session-level',
  TRACE: 'Trace-level',
  TOOL_CALL: 'Tool-call-level',
};

/** What exactly one graded unit is at each level. */
export const LEVEL_SCOPE: Record<EvaluatorLevel, string> = {
  SESSION: 'grades one whole conversation',
  TRACE: 'grades one response',
  TOOL_CALL: 'grades one tool or skill invocation',
};

export const LEVEL_COLOR: Record<EvaluatorLevel, string> = {
  SESSION: '#059669',
  TRACE: '#2563eb',
  TOOL_CALL: '#8b5cf6',
};

const isKnownLevel = (level: string): level is EvaluatorLevel =>
  (LEVEL_ORDER as string[]).includes(level);

/** An unmodelled level renders as itself rather than falling into a known bucket. */
export function levelLabel(level: string): string {
  return isKnownLevel(level) ? LEVEL_LABEL[level] : level || 'Unspecified level';
}

export function levelScope(level: string): string | null {
  return isKnownLevel(level) ? LEVEL_SCOPE[level] : null;
}

/** Slate for anything unmodelled — a new level must not inherit another's colour. */
export function levelColor(level: string): string {
  return isKnownLevel(level) ? LEVEL_COLOR[level] : '#94a3b8';
}

/** Levels present in a live catalog, known ones first in scope order. */
export function levelsPresent(evaluators: AgentCoreEvaluator[]): string[] {
  const seen = Array.from(new Set(evaluators.map(e => e.level)));
  const known = LEVEL_ORDER.filter(l => seen.includes(l)) as string[];
  const unknown = seen.filter(l => !isKnownLevel(l)).sort();
  return [...known, ...unknown];
}

/** Third-party evaluators carry a vendor prefix (`ThirdParty.DeepEval.Bias`). */
export const isBuiltinEvaluator = (e: AgentCoreEvaluator): boolean =>
  e.evaluator_type === 'Builtin';

// ─────────────────────────── Run verdict ───────────────────────────

/**
 * Whether a run produced a score. THREE arms, and no arm is a fall-through.
 *
 * - `scored`     — `scores_produced === true`. The only arm that may be green.
 * - `no-scores`  — `scores_produced === false`. A real, legitimate measured zero.
 * - `unknown`    — `scores_produced === null`: `GetBatchEvaluation` never answered,
 *                  so this is NOT ASSESSED. It is neither a pass nor a fail.
 *
 * Note what this function does NOT look at: `status`. A COMPLETED run with zero
 * qualifying sessions is `no-scores`.
 */
export type RunScoreVerdict = 'scored' | 'no-scores' | 'unknown';

export function runScoreVerdict(run: AgentCoreBatchEvaluation): RunScoreVerdict {
  if (run.scores_produced === true) return 'scored';
  if (run.scores_produced === false) return 'no-scores';
  return 'unknown';
}

/**
 * Colour tone for a run status. There is deliberately NO 'good' tone.
 *
 * COMPLETED is the status both zero-score runs on the reference account report, so
 * mapping any status to emerald would publish a success verdict over no measurement.
 * Success treatment comes from `runScoreVerdict`, never from here.
 */
export type StatusTone = 'neutral' | 'warn' | 'bad' | 'busy';

export function statusTone(status: string): StatusTone {
  const s = status.toUpperCase();
  if (s === 'FAILED') return 'bad';
  if (s === 'COMPLETED_WITH_ERRORS' || s === 'STOPPED' || s === 'STOPPING') return 'warn';
  if (s === 'PENDING' || s === 'IN_PROGRESS' || s === 'DELETING') return 'busy';
  return 'neutral';
}

/** Strip the `Builtin.` / `ThirdParty.` prefix for a compact display label. */
export function shortEvaluatorName(evaluatorId: string): string {
  return evaluatorId.replace(/^Builtin\./, '').replace(/^ThirdParty\./, '');
}

// ─────────────────────────── Synthetic test-set generator ───────────────────────────
//
// Everything below produces INPUT for a future evaluation. It measures nothing, and
// the UI labels it as generated input behind a Demo badge. It is deterministic so the
// same controls always yield the same set — a generator that shuffled on every click
// would be useless as a fixture to re-run against.

/** Local FNV-1a. Private to the generator; the fixture-building `seeded()` is gone. */
function seeded(s: string): number {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return ((h >>> 0) % 100000) / 100000;
}

export interface GeneratedTestCase {
  id: string;
  persona: string;
  issueTag: string;
  difficulty: 'easy' | 'medium' | 'hard';
  prompt: string;
  expectedPolicy: string;
  requiredDisclosures: string[];
  expectedEscalation: boolean;
}

/** Caller personas the generator draws from. Exported so the UI can show the pool. */
export const PERSONAS = [
  'frustrated_dispute',
  'confused_newcomer',
  'time_pressed_pro',
  'elderly_cautious',
  'savvy_negotiator',
];

/** Issue templates, each with the policy and disclosures a response should carry. */
export const ISSUES = [
  { tag: 'Dispute Charge', policy: 'POL-DSP-001', disclosures: ['12 CFR §1005.11(b)(1)(i)', '12 CFR §1005.11(c)(2)(i)'] },
  { tag: 'Overdraft Fee', policy: 'POL-OVD-002', disclosures: ['Reg DD §1030.11'] },
  { tag: 'Wire Transfer', policy: 'POL-WIR-004', disclosures: ['BSA/AML §1020.220'] },
  { tag: 'Account Access', policy: 'POL-ACC-003', disclosures: ['GLBA §501(b)'] },
];

export function generateTestSet(
  useCase: string,
  difficulty: 'easy' | 'medium' | 'hard' | 'mixed',
  count: number,
): GeneratedTestCase[] {
  return Array.from({ length: count }, (_, i) => {
    const r = seeded(`${useCase}-${difficulty}-${i}`);
    const issue = ISSUES[Math.floor(r * ISSUES.length)];
    const persona = PERSONAS[Math.floor(seeded(`${useCase}-p-${i}`) * PERSONAS.length)];
    const diff: 'easy' | 'medium' | 'hard' =
      difficulty === 'mixed' ? (['easy', 'medium', 'hard'] as const)[Math.floor(r * 3)] : difficulty;
    return {
      id: `ts_${useCase}_${String(i).padStart(3, '0')}`,
      persona,
      issueTag: issue.tag,
      difficulty: diff,
      prompt: `[${diff}] Customer (${persona.replace(/_/g, ' ')}) contacting about: ${issue.tag}`,
      expectedPolicy: issue.policy,
      requiredDisclosures: issue.disclosures,
      expectedEscalation: diff === 'hard',
    };
  });
}
