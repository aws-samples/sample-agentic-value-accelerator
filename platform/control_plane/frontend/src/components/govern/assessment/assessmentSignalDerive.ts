/**
 * assessmentSignalDerive — what the Governance Assessment wizard is ALLOWED to pre-fill.
 *
 * THE DEFECT
 * ----------
 * `useAssessmentAutoPopulate` reads sixteen independent APIs through `Promise.allSettled`
 * and a 5s `withTimeout`, then pre-fills answers into a maturity assessment a customer
 * acts on. Several sites turned an ABSENT or FAILED read into a confident answer:
 *
 *     secureDataPoints += gr.guardrails?.length || 1;          // empty registry counts 1
 *     maturityLevel = latestOp.computed?.maturity_level || 1;  // absent level becomes 1
 *     suggestedValue: Math.min(maturityLevel + 1, 5);          // ...and the answer is 2
 *     suggestedValue: models.value.live ? 3 : 2;               // live:false still answers 2
 *     suggestedValue: criticalHigh === 0 ? 4 : ...              // absent counts score BEST
 *     const pctCompliant = summary?.pct_compliant || 0;        // documented null becomes 0
 *     } catch { }                                               // a module's failure, silent
 *
 * Every one of those produced a number no read had measured, pre-filled into a question
 * whose answer feeds a weighted maturity score and a gap list. A fabricated "2" is worse
 * than a blank, because a blank gets answered by a human and a "2" gets confirmed.
 *
 * THE RULE THIS MODULE ENFORCES
 * -----------------------------
 * An unmeasured input produces NO SUGGESTION AT ALL — not a low one, not a neutral one.
 * `confidence: 'low'` and "absent" are different states and are kept in different types:
 * a measured-but-weak signal is an `AutoPopulateSignal` with low confidence; a read that
 * failed, reported `live: false`, or omitted the field is an `AbsentSignal` carrying the
 * REASON, so the wizard presents the question unanswered and says why.
 *
 * Two further rules, both of which the old code broke:
 *
 *  1. A signal may only pre-fill an answer when its evidence MEASURES THE ESTATE. An
 *     inference across constructs is not a measurement. "A completed Plan organization
 *     design" does not measure board-level AI oversight; "an operating-model maturity
 *     level of 3" does not measure ERM integration; "35 evaluation jobs exist" does not
 *     measure a formal model-validation process. Those become `AbsentSignal`s whose
 *     `relatedEvidence` still shows the human the number while they answer, so no
 *     information is lost — only the false authorship of the answer.
 *
 *  2. Each read keeps its OWN `live`/`source`/`note` triple. With sixteen independent
 *     reads, borrowing one payload's liveness for another is the specific trap, and the
 *     old code hit it: `suggestedValue: t.live ? ... : 2` sat INSIDE
 *     `if (trail.value.live)`, so the `: 2` arm was both unreachable and a statement that
 *     a non-live payload is worth a 2.
 *
 * Every suggestion anchors to the question's own published `maturityMapping` rubric rather
 * than to a hand-picked number, and carries a `basis` string naming what was counted out
 * of what. Several suggestions therefore went DOWN: the fleet read evidences "centralized
 * registry with basic metadata" (3), not "automated discovery and classification" (4),
 * because 8 of 38 agents carry no autonomy scope and 31 of 38 have no determined risk.
 *
 * Extracted as pure functions because vitest here has no jsdom, so component and hook
 * bodies cannot be rendered — the established pattern (`policyDriftDerive`,
 * `concentrationDerive`). `deriveAssessmentSignals` takes ALREADY-SETTLED reads, so a
 * test can feed it a real rejection, a real `live: false` payload and a real 1ms timeout
 * without a network.
 */

import type { ScoreBasis } from '../governanceSourceLiveness';

// ─────────────────────────── Settling a read ───────────────────────────

/**
 * A settled read. `ok: false` means the CALL failed — it is not a payload of zeroes.
 *
 * The axios client rejects with a real `Error` (`Not Found`, `Network Error`,
 * `timeout of 5000ms exceeded`), so the message is worth keeping and showing: "we could
 * not reach the guardrail telemetry endpoint" is an actionable sentence, where a silently
 * absent question is not.
 */
export type SignalRead<T> = { ok: true; payload: T } | { ok: false; error: string };

/** Settle a promise into a `SignalRead` without ever rejecting. */
export async function settleSignalRead<T>(promise: Promise<T>): Promise<SignalRead<T>> {
  try {
    return { ok: true, payload: await promise };
  } catch (err) {
    return { ok: false, error: errorMessage(err) };
  }
}

/**
 * Convert a `Promise.allSettled` entry into a `SignalRead`.
 *
 * Kept separate from `settleSignalRead` so the hook can keep issuing the sixteen reads as
 * one `allSettled` batch (that part was never the bug) while this module stays free of
 * promises and therefore testable synchronously.
 */
export function signalReadFromSettled<T>(settled: PromiseSettledResult<T>): SignalRead<T> {
  return settled.status === 'fulfilled'
    ? { ok: true, payload: settled.value }
    : { ok: false, error: errorMessage(settled.reason) };
}

function errorMessage(err: unknown): string {
  if (err instanceof Error && err.message) return err.message;
  const s = String(err);
  return s && s !== '[object Object]' ? s : 'read failed';
}

/**
 * Reject after `ms` with a message that names the endpoint.
 *
 * The old `withTimeout` rejected with a bare `new Error('timeout')`, and because every
 * rejection was then swallowed by a `catch {}` the message never surfaced anyway. Naming
 * the read matters here: seven of these sixteen endpoints exceeded 5s on a cold backend
 * in local measurement (organization-designs 27.2s, business-cases 7.4s,
 * invocation-safety 7.3s), so "timed out" is the single most likely reason a question has
 * no signal, and the user should be told which read it was.
 */
export function withSignalTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  return Promise.race([
    promise,
    new Promise<T>((_, reject) =>
      setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms),
    ),
  ]);
}

// ─────────────────────────── Signals and absences ───────────────────────────

export type SignalConfidence = 'high' | 'medium' | 'low';

/**
 * A measured pre-fill.
 *
 * `confidence` grades a signal that EXISTS. It is never used to express absence — that is
 * what `AbsentSignal` is for, and conflating the two is the defect this module removes.
 */
export interface AutoPopulateSignal {
  questionId: string;
  suggestedValue: number | boolean | string[];
  confidence: SignalConfidence;
  /** `Module > Surface`, e.g. `Secure > Invocation Logs`. */
  source: string;
  /** One sentence a human can check against the console. */
  evidence: string;
  /** Why this evidence answers THIS question. */
  reasoning: string;
  /**
   * What was counted, out of what. Required, not optional: a suggestion whose basis
   * cannot be stated is a suggestion that should not be made.
   */
  basis: string;
}

/**
 * Why a question that an auto-populate rule covers has no suggestion.
 *
 * - `read-failed`        the HTTP call rejected (timeout, network, 4xx/5xx)
 * - `not-live`           a 200 arrived whose own `live` flag is false, i.e. seeded
 * - `field-absent`       the payload answered but omitted the field the rule needs
 * - `no-estate`          measured, and there is nothing there (0 guardrails, 0 agents)
 * - `not-measurable`     this read cannot answer this question; naming a read that could
 */
export type AbsentSignalKind =
  | 'read-failed'
  | 'not-live'
  | 'field-absent'
  | 'no-estate'
  | 'not-measurable';

export interface AbsentSignal {
  questionId: string;
  source: string;
  kind: AbsentSignalKind;
  /** User-facing sentence. Rendered beside the unanswered question. */
  reason: string;
  /**
   * A real number the human may want while answering by hand. NEVER a suggested value —
   * it is shown as context, never written into a response.
   */
  relatedEvidence?: string;
  /** The read or AWS operation that WOULD answer this question, when one exists. */
  wouldNeed?: string;
}

/** One of the sixteen reads, and whether it measured anything. */
export type ReadState = 'measured' | 'seeded' | 'empty' | 'failed';

export interface ModuleStatus {
  module: string;
  /**
   * Tri-state, replacing the old `connected: dataPoints > 0`, which could not tell a
   * healthy read of an empty estate from a dead endpoint — both rendered the same grey
   * "Not connected" chip.
   */
  state: ReadState;
  /** `null` when nothing could be counted. Never 0 for a failed read. */
  dataPoints: number | null;
  readsAttempted: number;
  readsAnswered: number;
  /** Endpoint-level failures, so a partial outage is specific rather than a grey dot. */
  failures: { label: string; error: string }[];
  lastUpdated?: string;
}

/**
 * How many questions the auto-populate pass could and could not answer.
 *
 * The basis that travels with the signal set, so "12 questions pre-filled" is never shown
 * without "of 17 attempted, 16 reads of which 14 answered".
 */
export interface SignalCensus {
  /** Questions an auto-populate rule exists for. */
  rulesTotal: number;
  /** Questions that got a measured suggestion. */
  signalled: number;
  /** Questions whose rule produced no suggestion, with a reason. */
  absent: number;
  readsAttempted: number;
  readsAnswered: number;
  readsFailed: number;
  /** Reads that answered with their own `live: false`. */
  readsSeeded: number;
}

// ─────────────────────────── Minimal payload shapes ───────────────────────────
//
// Structural subsets of the `client.ts` DTOs rather than imports of them, for two
// reasons: a test can build a fixture without constructing a 30-field response, and this
// module stays decoupled from a file five other agents are editing concurrently. The real
// DTOs are assignable to these because every field here is optional and type-compatible.

interface LiveTriple {
  live?: boolean;
  source?: string;
  note?: string | null;
}

export interface OrgDesignLike {
  organization_design_id?: string;
  status?: string;
  profile?: {
    company_name?: string;
    company_size?: number;
    industry?: string;
    geographic_presence?: string;
  };
}

export interface OpModelLike {
  operating_model_id?: string;
  pattern?: string;
  computed?: {
    maturity_level?: number;
    dimensions?: Record<string, { average?: number } | undefined>;
  } | null;
}

export interface BusinessCaseLike {
  status?: string;
  computed?: { financials?: { total_costs?: number } } | null;
}

export interface ModelCatalogLike extends LiveTriple {
  total?: number;
  models?: readonly unknown[];
}

export interface AgentsLike extends LiveTriple {
  total?: number;
  bedrock_agents?: number;
  agentcore_runtimes?: number;
}

export interface GuardrailTelemetryLike extends LiveTriple {
  guardrails?: readonly unknown[];
  total_guardrails?: number;
  total_interventions?: number;
  window_days?: number;
}

export interface ConfigComplianceLike extends LiveTriple {
  compliant?: number;
  non_compliant?: number;
  insufficient_data?: number;
  total_rules?: number;
}

export interface SecurityPostureLike extends LiveTriple {
  total_findings?: number;
  critical?: number;
  high?: number;
  sources_live?: number;
  sources_total?: number;
}

export interface InvocationSafetyLike extends LiveTriple {
  total_calls?: number;
  logging_enabled?: boolean;
  window_days?: number;
}

export interface CostSummaryLike extends LiveTriple {
  total?: number;
  currency?: string;
  by_service?: readonly unknown[];
}

export interface BudgetsLike extends LiveTriple {
  budgets?: readonly unknown[];
}

export interface TrailCallersLike extends LiveTriple {
  total_callers?: number;
  unrecognized?: number;
  window_hours?: number;
}

export interface EvalsLike extends LiveTriple {
  total?: number;
  completed?: number;
  jobs?: readonly unknown[];
}

export interface FleetSummaryLike extends LiveTriple {
  summary?: {
    total?: number;
    scope?: { '1'?: number; '2'?: number; '3'?: number; '4'?: number; not_determined?: number };
    governance?: { compliant?: number; unknown?: number };
    risk?: { not_determined?: number };
    in_inventory?: number;
    not_in_inventory?: number;
    unprotected?: number | null;
    policy_unmeasured?: number;
    pct_compliant?: number | null;
  } | null;
}

/** The sixteen reads, settled. Exactly the set `useAssessmentAutoPopulate` issues. */
export interface AssessmentReads {
  orgDesigns: SignalRead<readonly OrgDesignLike[]>;
  opModels: SignalRead<readonly OpModelLike[]>;
  businessCases: SignalRead<readonly BusinessCaseLike[]>;
  deployments: SignalRead<readonly unknown[]>;
  models: SignalRead<ModelCatalogLike>;
  agents: SignalRead<AgentsLike>;
  guardrails: SignalRead<GuardrailTelemetryLike>;
  configCompliance: SignalRead<ConfigComplianceLike>;
  securityPosture: SignalRead<SecurityPostureLike>;
  invocationSafety: SignalRead<InvocationSafetyLike>;
  costSummary: SignalRead<CostSummaryLike>;
  budgets: SignalRead<BudgetsLike>;
  trail: SignalRead<TrailCallersLike>;
  auditEvents: SignalRead<readonly unknown[]>;
  evals: SignalRead<EvalsLike>;
  fleetSummary: SignalRead<FleetSummaryLike>;
}

export const ASSESSMENT_READ_COUNT = 16;

/** Human label per read, used in failure messages and absence reasons. */
export const READ_LABELS: Record<keyof AssessmentReads, string> = {
  orgDesigns: 'GET /api/v1/organization-designs',
  opModels: 'GET /api/v1/operating-models',
  businessCases: 'GET /api/v1/business-cases',
  deployments: 'GET /api/v1/deployments',
  models: 'GET /api/v1/govern/models/catalog',
  agents: 'GET /api/v1/govern/agentcore/agents',
  guardrails: 'GET /api/v1/govern/guardrails/telemetry',
  configCompliance: 'GET /api/v1/govern/posture/config-compliance',
  securityPosture: 'GET /api/v1/govern/security/posture',
  invocationSafety: 'GET /api/v1/govern/invocation-safety/telemetry',
  costSummary: 'GET /api/v1/govern/cost/summary',
  budgets: 'GET /api/v1/govern/cost/budgets',
  trail: 'GET /api/v1/govern/trail/ai-callers',
  auditEvents: 'GET /api/v1/govern/audit/events',
  evals: 'GET /api/v1/govern/evals/jobs',
  fleetSummary: 'GET /api/v1/govern/fleet/summary',
};

// ─────────────────────────── Field guards ───────────────────────────

/** `=== true`, not truthiness: a response that omits `live` is not claiming liveness. */
const isLive = (v: unknown): boolean => v === true;

/**
 * A finite number, or `null`.
 *
 * Replaces every `x || 0` and `x || 1` in the old hook. `0` is a legitimate measured
 * value and must survive, which `||` destroys; `undefined` must NOT become a number,
 * which `||` guarantees.
 */
const num = (v: unknown): number | null =>
  typeof v === 'number' && Number.isFinite(v) ? v : null;

/** A non-empty trimmed string, or `null`. */
const str = (v: unknown): string | null => {
  if (typeof v !== 'string') return null;
  const t = v.trim();
  return t === '' ? null : t;
};

const len = (v: readonly unknown[] | undefined): number | null => (Array.isArray(v) ? v.length : null);

// ─────────────────────────── Weighted blending ───────────────────────────

/**
 * One weighted contribution to a score, where `value: null` means UNMEASURED.
 *
 * A null term is excluded from the numerator AND the denominator. It is never zeroed and
 * never defaulted to a midpoint — the house rule, and the reason
 * `governanceSourceLiveness.blendScoreTerms` exists. That helper averages evenly; the
 * assessment's domains carry explicit weights (risk-management 15, finops-cost 5), so it
 * needs a weighted variant. The `ScoreBasis` SHAPE is reused so every score in the Govern
 * module publishes its denominator the same way.
 */
export interface WeightedTerm {
  name: string;
  value: number | null;
  weight: number;
}

/**
 * Weighted mean of the measured terms, plus the basis.
 *
 * Returns `score: null` when nothing was measured — never 0, and never a clamped
 * midpoint. A term with a non-positive weight is excluded as unusable rather than
 * silently contributing nothing to a denominator it still inflates.
 */
export function blendWeightedTerms(terms: WeightedTerm[]): {
  score: number | null;
  basis: ScoreBasis;
} {
  const included = terms.filter(
    (t) => t.value !== null && Number.isFinite(t.value) && Number.isFinite(t.weight) && t.weight > 0,
  );
  const basis: ScoreBasis = {
    termsMeasured: included.length,
    termsTotal: terms.length,
    terms: included.map((t) => t.name),
    excluded: terms.filter((t) => !included.includes(t)).map((t) => t.name),
    fabricated: included.length === 0,
  };
  if (included.length === 0) return { score: null, basis };
  const weight = included.reduce((a, t) => a + t.weight, 0);
  const total = included.reduce((a, t) => a + (t.value as number) * t.weight, 0);
  return { score: total / weight, basis };
}

// ─────────────────────────── Derivation ───────────────────────────

export interface DerivedPlanContext {
  organizationDesignId?: string;
  organizationProfile?: {
    companyName: string | null;
    /** `null`, never 0. An organization of zero employees is a claim nobody made. */
    companySize: number | null;
    industry: string | null;
    /**
     * `null` means "not measured", `[]` means "measured, and no region is recorded".
     * The old code collapsed both to `[]`, and `[]` then drove the framework
     * suggestions — so a failed read and a genuinely region-less profile produced the
     * same recommendation.
     */
    regions: string[] | null;
  };
  operatingModel?: {
    id: string | null;
    pattern: string | null;
    /** `null`, never 1. */
    maturityLevel: number | null;
    governanceDimension: number | null;
  };
  businessCases?: {
    total: number;
    approved: number;
    /** `null` when NO case carried a costed total. */
    totalInvestment: number | null;
    /** How many of `total` contributed to `totalInvestment`. */
    investmentCasesCounted: number;
  };
}

export interface AssessmentSignalSet {
  signals: AutoPopulateSignal[];
  absent: AbsentSignal[];
  moduleStatuses: ModuleStatus[];
  planContext: DerivedPlanContext;
  /**
   * Frameworks the read evidence SUGGESTS. Deliberately not called "applicable": the old
   * name travelled with code that merged them straight into the user's selection, so AVA
   * silently chose the frameworks a finished assessment then reported as its scope.
   * Suggestions are offered; the human ticks them.
   */
  suggestedFrameworks: string[];
  census: SignalCensus;
}

type Acc = {
  signals: AutoPopulateSignal[];
  absent: AbsentSignal[];
};

/**
 * Derive every signal and every stated absence from the sixteen settled reads.
 *
 * Pure: no clock, no network, no randomness. `lastUpdated` is passed in rather than read
 * from `Date.now()` so the output is comparable across runs in a test.
 */
export function deriveAssessmentSignals(
  reads: AssessmentReads,
  now: string = '',
): AssessmentSignalSet {
  const acc: Acc = { signals: [], absent: [] };
  const planContext: DerivedPlanContext = {};

  const moduleStatuses: ModuleStatus[] = [
    derivePlan(reads, acc, planContext, now),
    deriveBuild(reads, acc, now),
    deriveSecure(reads, acc, now),
    deriveOperate(reads, acc, now),
    deriveGovern(reads, acc, now),
  ];

  const readKeys = Object.keys(READ_LABELS) as (keyof AssessmentReads)[];
  const readsAnswered = readKeys.filter((k) => reads[k].ok).length;
  const readsSeeded = readKeys.filter((k) => {
    const r = reads[k];
    return r.ok && !Array.isArray(r.payload) && (r.payload as LiveTriple).live === false;
  }).length;

  return {
    signals: acc.signals,
    absent: acc.absent,
    moduleStatuses,
    planContext,
    suggestedFrameworks: suggestFrameworks(planContext),
    census: {
      rulesTotal: acc.signals.length + acc.absent.length,
      signalled: acc.signals.length,
      absent: acc.absent.length,
      readsAttempted: ASSESSMENT_READ_COUNT,
      readsAnswered,
      readsFailed: ASSESSMENT_READ_COUNT - readsAnswered,
      readsSeeded,
    },
  };
}

/**
 * Build a `ModuleStatus` from the reads a module owns.
 *
 * `state` is derived in a fixed order with no fall-through arm: every failed read makes
 * the module `failed`, a non-live payload makes it `seeded`, a measured zero makes it
 * `empty`, and only a measured positive count makes it `measured`. The old
 * `connected: dataPoints > 0` had an implicit fall-through that landed an outage on the
 * same grey chip as an empty estate.
 */
function moduleStatus(
  module: string,
  reads: AssessmentReads,
  keys: (keyof AssessmentReads)[],
  dataPoints: number | null,
  seeded: boolean,
  now: string,
): ModuleStatus {
  const failures = keys
    .map((k) => ({ key: k, read: reads[k] }))
    .filter((e): e is { key: keyof AssessmentReads; read: { ok: false; error: string } } => !e.read.ok)
    .map((e) => ({ label: READ_LABELS[e.key], error: e.read.error }));
  const answered = keys.length - failures.length;

  let state: ReadState;
  if (failures.length > 0) state = 'failed';
  else if (seeded) state = 'seeded';
  else if (dataPoints === null || dataPoints === 0) state = 'empty';
  else state = 'measured';

  return {
    module,
    state,
    dataPoints,
    readsAttempted: keys.length,
    readsAnswered: answered,
    failures,
    lastUpdated: now || undefined,
  };
}

/** Sum of the non-null counts, or `null` when every one was unmeasured. */
function sumMeasured(parts: (number | null)[]): number | null {
  const measured = parts.filter((p): p is number => p !== null);
  return measured.length === 0 ? null : measured.reduce((a, b) => a + b, 0);
}

// ─── Plan ───────────────────────────────────────────────────────────────────

/**
 * Plan contributes CONTEXT, not answers.
 *
 * Every Plan-derived signal the old hook emitted inferred an organizational fact from an
 * AVA record: `rsk-6` (board-level oversight) from a Plan wizard reaching status
 * `Complete`, `rsk-4` (ERM integration) from an operating-model maturity integer PLUS
 * ONE, and `rsk-1` (a formal AI risk framework) from a self-scored governance dimension.
 * None of the three is a measurement of the estate, and all three are the inferences most
 * exposed to a fabricated-evidence challenge. They are now stated absences whose
 * `relatedEvidence` carries the Plan number, so the reviewer still sees it and still
 * answers the question themselves.
 */
function derivePlan(reads: AssessmentReads, acc: Acc, planContext: DerivedPlanContext, now: string): ModuleStatus {
  const { orgDesigns, opModels, businessCases } = reads;
  let orgPoints: number | null = null;
  let opPoints: number | null = null;
  let casePoints: number | null = null;

  // Organization Design → profile context only.
  if (orgDesigns.ok) {
    const latest = orgDesigns.payload[0];
    orgPoints = orgDesigns.payload.length;
    if (latest) {
      if (str(latest.organization_design_id)) {
        planContext.organizationDesignId = latest.organization_design_id;
      }
      const presence = str(latest.profile?.geographic_presence);
      planContext.organizationProfile = {
        companyName: str(latest.profile?.company_name),
        companySize: num(latest.profile?.company_size),
        industry: str(latest.profile?.industry),
        regions: presence ? [presence] : [],
      };
    }
  }

  acc.absent.push(
    orgDesigns.ok
      ? {
          questionId: 'rsk-6',
          source: 'Plan > Organization Design',
          kind: 'not-measurable',
          reason:
            'A completed Plan organization design does not evidence board-level oversight of AI risk. Nothing AVA reads records a board mandate, a committee charter or minutes.',
          relatedEvidence: orgDesignEvidence(orgDesigns.payload),
          wouldNeed: 'A committee charter or board minutes, attached as evidence — this is a self-assessment by nature.',
        }
      : {
          questionId: 'rsk-6',
          source: 'Plan > Organization Design',
          kind: 'read-failed',
          reason: `${READ_LABELS.orgDesigns} failed: ${orgDesigns.error}`,
        },
  );

  // Operating Model → context only.
  if (opModels.ok) {
    opPoints = opModels.payload.length;
    const latest = opModels.payload[0];
    if (latest) {
      planContext.operatingModel = {
        id: str(latest.operating_model_id),
        pattern: str(latest.pattern),
        maturityLevel: num(latest.computed?.maturity_level),
        governanceDimension: num(latest.computed?.dimensions?.governance?.average),
      };
    }
  }

  const om = planContext.operatingModel;
  acc.absent.push(
    opModels.ok
      ? {
          questionId: 'rsk-4',
          source: 'Plan > Operating Model',
          kind: om?.maturityLevel === null || om === undefined ? 'field-absent' : 'not-measurable',
          reason:
            'The Plan operating model scores operating-model design, not whether AI risk is carried in the enterprise risk taxonomy. The previous suggestion was that level PLUS ONE, which asserted a maturity nothing had measured.',
          relatedEvidence:
            om?.maturityLevel !== null && om?.maturityLevel !== undefined
              ? `Plan operating model is at maturity level ${om.maturityLevel}${om.pattern ? ` with the ${om.pattern} pattern` : ''}.`
              : 'No operating model records a maturity level.',
          wouldNeed: 'An ERM taxonomy extract naming AI risk — this is a self-assessment by nature.',
        }
      : {
          questionId: 'rsk-4',
          source: 'Plan > Operating Model',
          kind: 'read-failed',
          reason: `${READ_LABELS.opModels} failed: ${opModels.error}`,
        },
  );

  acc.absent.push(
    opModels.ok
      ? {
          questionId: 'rsk-1',
          source: 'Plan > Operating Model',
          kind: om?.governanceDimension === null || om === undefined ? 'field-absent' : 'not-measurable',
          reason:
            'The operating model’s governance dimension is itself a self-assessment entered in Plan, scoring a different question. Pre-filling one questionnaire from another presents a human answer as a measurement.',
          relatedEvidence:
            om?.governanceDimension !== null && om?.governanceDimension !== undefined
              ? `Plan operating model self-scored its governance dimension ${om.governanceDimension.toFixed(1)}/5.`
              : undefined,
          wouldNeed: 'A documented AI risk-assessment methodology — this is a self-assessment by nature.',
        }
      : {
          questionId: 'rsk-1',
          source: 'Plan > Operating Model',
          kind: 'read-failed',
          reason: `${READ_LABELS.opModels} failed: ${opModels.error}`,
        },
  );

  // Business cases → investment context only; `fc-2` is answered from AWS Budgets.
  if (businessCases.ok) {
    const cases = businessCases.payload;
    casePoints = cases.length;
    const costed = cases
      .map((c) => num(c.computed?.financials?.total_costs))
      .filter((v): v is number => v !== null);
    planContext.businessCases = {
      total: cases.length,
      approved: cases.filter((c) => c.status === 'Approved').length,
      totalInvestment: costed.length === 0 ? null : costed.reduce((a, b) => a + b, 0),
      investmentCasesCounted: costed.length,
    };
  }

  return moduleStatus(
    'Plan',
    reads,
    ['orgDesigns', 'opModels', 'businessCases'],
    sumMeasured([orgPoints, opPoints, casePoints]),
    false,
    now,
  );
}

function orgDesignEvidence(designs: readonly OrgDesignLike[]): string | undefined {
  if (designs.length === 0) return 'No Plan organization design exists.';
  const complete = designs.filter((d) => d.status === 'Complete').length;
  return `${designs.length} Plan organization design${designs.length === 1 ? '' : 's'}, ${complete} at status Complete.`;
}

// ─── Build ──────────────────────────────────────────────────────────────────

function deriveBuild(reads: AssessmentReads, acc: Acc, now: string): ModuleStatus {
  const { deployments, models, agents } = reads;

  const deployPoints = deployments.ok ? deployments.payload.length : null;
  const modelPoints = models.ok && isLive(models.payload.live) ? num(models.payload.total) : null;
  const agentPoints = agents.ok && isLive(agents.payload.live) ? num(agents.payload.total) : null;

  // `mdl-2` — "Is model performance monitored in production?"
  //
  // The old rule answered this from the foundation-model CATALOG with
  // `models.value.live ? 3 : 2`, evidenced as "live model metrics collection enabled".
  // The catalog lists the models an account may call; it collects no metrics at all, and
  // the `: 2` arm asserted a level for a payload that had just declared itself not live.
  acc.absent.push({
    questionId: 'mdl-2',
    source: 'Build > Model Catalog',
    kind: 'not-measurable',
    reason:
      'The foundation-model catalog lists the models the account may call. It measures no production monitoring, and the old rule read a maturity level off the catalog’s own liveness flag.',
    // `modelPoints` is the same guarded read, already `number | null`. The old
    // `?? 0` printed "0 models in the Bedrock catalog" when the live payload simply
    // omitted `total`. A measured 0 is non-null and still prints.
    relatedEvidence:
      modelPoints !== null ? `${modelPoints} models in the Bedrock catalog.` : undefined,
    wouldNeed: 'GET /api/v1/govern/models/runtime-metrics (CloudWatch per-model invocations, latency and error rate), which this pass does not read.',
  });

  const seeded =
    (models.ok && models.payload.live === false) || (agents.ok && agents.payload.live === false);

  return moduleStatus(
    'Build',
    reads,
    ['deployments', 'models', 'agents'],
    sumMeasured([deployPoints, modelPoints, agentPoints]),
    seeded,
    now,
  );
}

// ─── Secure ─────────────────────────────────────────────────────────────────

function deriveSecure(reads: AssessmentReads, acc: Acc, now: string): ModuleStatus {
  const { guardrails, configCompliance, securityPosture, invocationSafety, fleetSummary } = reads;

  // ── Guardrails: existence is NOT attachment ────────────────────────────
  //
  // `secureDataPoints += gr.guardrails?.length || 1` counted an EMPTY guardrail list as
  // one data point, the same `|| 1` that produced a graded AI Safety score off an empty
  // registry. It is now the measured length, or null.
  const guardrailCount = guardrails.ok && isLive(guardrails.payload.live)
    ? len(guardrails.payload.guardrails) ?? num(guardrails.payload.total_guardrails)
    : null;

  if (!guardrails.ok) {
    acc.absent.push({
      questionId: 'ss-3',
      source: 'Secure > Guardrails',
      kind: 'read-failed',
      reason: `${READ_LABELS.guardrails} failed: ${guardrails.error}`,
    });
  } else if (!isLive(guardrails.payload.live)) {
    acc.absent.push({
      questionId: 'ss-3',
      source: 'Secure > Guardrails',
      kind: 'not-live',
      reason: `Guardrail telemetry answered but reported live: false (source ${guardrails.payload.source || 'unknown'}), so its counts are seeded.`,
    });
  } else if (guardrailCount === null) {
    // Split out from the `=== 0` arm below. `(guardrailCount ?? 0) === 0` sent an
    // unreadable count down the no-estate arm, which asserts "live and reports no
    // guardrails" — a measurement the payload never made.
    acc.absent.push({
      questionId: 'ss-3',
      source: 'Secure > Guardrails',
      kind: 'field-absent',
      reason: 'Guardrail telemetry answered and claims liveness, but carries neither a guardrail list nor a total, so whether any guardrail exists was not measured.',
    });
  } else if (guardrailCount === 0) {
    acc.absent.push({
      questionId: 'ss-3',
      source: 'Secure > Guardrails',
      kind: 'no-estate',
      reason: 'Guardrail telemetry is live and reports no guardrails, so there is no evidence of harmful-output controls either way.',
    });
  } else {
    // Guardrails exist. Whether any AGENT is behind one is a different read, and AVA's
    // own fleet summary answers it: `unprotected` counts agents measured as having no
    // guardrail, `policy_unmeasured` counts agents whose binding could not be read at
    // all. A `true` here while those numbers say 7 unprotected and 31 unreadable is a
    // green answer contradicted by a measurement the same product publishes.
    const fs = fleetSummary.ok && isLive(fleetSummary.payload.live) ? fleetSummary.payload.summary : null;
    const unprotected = num(fs?.unprotected);
    const unmeasured = num(fs?.policy_unmeasured);
    const fleetTotal = num(fs?.total);
    const interventions = num(guardrails.payload.total_interventions);
    const windowDays = num(guardrails.payload.window_days);
    // Every absent field is NAMED rather than printed as 0. `FleetSummary.unprotected` is
    // `number | null` and client.ts says in so many words never to coalesce it with
    // `?? 0`: "`unprotected: 0` claims a fleet with no unprotected agents, which is a
    // different and much stronger statement than 'nobody could check'". The guard below
    // is an OR, so `unprotected === null` reaches this string. Measured zeros still print.
    const telemetryPhrase =
      `${guardrailCount} guardrails`
      + (interventions !== null ? ` with ${interventions} interventions` : ' (intervention count not reported)')
      + (windowDays !== null ? ` over ${windowDays} days` : '');
    acc.absent.push({
      questionId: 'ss-3',
      source: 'Secure > Guardrails + Govern > Fleet',
      kind: 'not-measurable',
      reason:
        `${guardrailCount} Bedrock guardrail${guardrailCount === 1 ? '' : 's'} exist, but a guardrail that is attached to nothing prevents nothing. ` +
        (unprotected !== null || unmeasured !== null
          ? 'AVA’s own fleet read contradicts a yes here.'
          : 'Guardrail-to-agent binding was not measured in this pass.'),
      relatedEvidence:
        unprotected !== null || unmeasured !== null
          ? `${telemetryPhrase}. Fleet: `
            + `${fleetTotal !== null ? `${fleetTotal} agents` : 'total not reported'}, `
            + `${unprotected !== null ? `${unprotected} measured unprotected` : 'unprotected not determined'}, `
            + `${unmeasured !== null ? `${unmeasured} with unreadable guardrail binding` : 'unreadable-binding count not reported'}.`
          : `${telemetryPhrase}.`,
      wouldNeed: 'bedrock-agent GetAgent (agent.guardrailConfiguration) per agent plus bedrock ListEnforcedGuardrailsConfiguration for the account-level fallback. AgentCore runtimes expose no guardrail field at all, so their binding is not measurable from AWS.',
    });
  }

  // ── Prompt-injection protection: the telemetry read cannot see the filter type ──
  //
  // The old `ss-4: true` was evidenced as "content filters include prompt injection
  // protection", read off the same telemetry payload. That payload's `by_policy`
  // breakdown aggregates all six content-filter types into one `ContentPolicy` row; the
  // `PROMPT_ATTACK` filter is only visible per guardrail.
  acc.absent.push({
    questionId: 'ss-4',
    source: 'Secure > Guardrails',
    kind: 'not-measurable',
    reason:
      'Guardrail telemetry aggregates all content-filter types into one ContentPolicy row, so it cannot show whether the PROMPT_ATTACK filter is configured — which is the only field that separates this question from ss-3.',
    relatedEvidence:
      guardrails.ok && isLive(guardrails.payload.live) && (guardrailCount ?? 0) > 0
        ? `${guardrailCount} guardrails are deployed; their per-filter configuration was not read.`
        : undefined,
    wouldNeed: 'GET /api/v1/govern/guardrails/list, or bedrock GetGuardrail → contentPolicy.filters[].type === "PROMPT_ATTACK".',
  });

  // ── AWS Config: a real measurement of the wrong thing ──────────────────
  //
  // `pct_compliant` was mapped straight onto "the maturity of AI compliance management".
  // It measures whether specific technical rules evaluate clean, which is not a
  // compliance PROGRAM, and the denominator silently includes rules with no verdict.
  // The numbers are kept as related evidence, recomputed to exclude INSUFFICIENT_DATA
  // from both numerator and denominator.
  if (!configCompliance.ok) {
    acc.absent.push({
      questionId: 'ca-1',
      source: 'Secure > AWS Config',
      kind: 'read-failed',
      reason: `${READ_LABELS.configCompliance} failed: ${configCompliance.error}`,
    });
  } else if (!isLive(configCompliance.payload.live)) {
    acc.absent.push({
      questionId: 'ca-1',
      source: 'Secure > AWS Config',
      kind: 'not-live',
      reason: `AWS Config compliance answered but reported live: false (source ${configCompliance.payload.source || 'unknown'}).`,
    });
  } else {
    acc.absent.push({
      questionId: 'ca-1',
      source: 'Secure > AWS Config',
      kind: 'not-measurable',
      reason:
        'AWS Config rule compliance measures whether specific technical rules evaluate clean. The question asks about the maturity of a compliance PROGRAM — a formal programme, GRC integration and continuous monitoring — which no Config read evidences.',
      relatedEvidence: configComplianceBasis(configCompliance.payload),
      wouldNeed: 'An attested control catalogue with owners and review dates (the Compliance Center) — the programme question itself is a self-assessment.',
    });
  }

  // ── Security Hub: the absent-field-scores-best landmine ────────────────
  //
  // `criticalHigh = (sp.critical || 0) + (sp.high || 0)` then `=== 0 ? 4 : ...`. A
  // payload that OMITS both counts produced zero, and zero produced the second-highest
  // maturity level on the ladder. Finding counts also do not evidence "AI threat
  // modeling performed" or "AI-specific controls implemented", which is what levels 3
  // and 4 of this question's own rubric require.
  if (!securityPosture.ok) {
    acc.absent.push({
      questionId: 'ss-1',
      source: 'Secure > Security Hub',
      kind: 'read-failed',
      reason: `${READ_LABELS.securityPosture} failed: ${securityPosture.error}`,
    });
  } else {
    const sp = securityPosture.payload;
    const critical = num(sp.critical);
    const high = num(sp.high);
    const totalFindings = num(sp.total_findings);
    const sourcesLive = num(sp.sources_live);
    const sourcesTotal = num(sp.sources_total);
    acc.absent.push({
      questionId: 'ss-1',
      source: 'Secure > Security Hub',
      kind: critical === null || high === null ? 'field-absent' : 'not-measurable',
      reason:
        critical === null || high === null
          ? 'The security posture payload omitted its critical and/or high counts. The old rule read the absent fields as zero, and zero mapped to maturity level 4 — a missing field scored second-best on the ladder.'
          : 'Security Hub finding counts measure open findings, not whether AI threat modelling was performed or AI-specific controls were implemented, which is what levels 3 and 4 of this question require.',
      // The `?? 0`s this replaces printed "0 findings ... across 0 of 0 security sources
      // read live" for three independently-optional fields — a clean bill of health
      // assembled from omissions. Measured zeros still print as 0.
      relatedEvidence:
        critical !== null && high !== null
          ? `${totalFindings !== null ? `${totalFindings} findings` : 'An unreported number of findings'} (${critical} critical, ${high} high)`
            + (sourcesLive !== null && sourcesTotal !== null
              ? `, across ${sourcesLive} of ${sourcesTotal} security sources read live.`
              : '. The live-source coverage was not reported.')
          : undefined,
      wouldNeed: 'An AI threat model and an AI-specific control inventory — a self-assessment by nature.',
    });
  }

  // ── Invocation logging: a genuine measurement of ca-2 ──────────────────
  if (!invocationSafety.ok) {
    acc.absent.push({
      questionId: 'ca-2',
      source: 'Secure > Invocation Logs',
      kind: 'read-failed',
      reason: `${READ_LABELS.invocationSafety} failed: ${invocationSafety.error}`,
    });
  } else if (!isLive(invocationSafety.payload.live)) {
    acc.absent.push({
      questionId: 'ca-2',
      source: 'Secure > Invocation Logs',
      kind: 'not-live',
      reason: `Invocation telemetry answered but reported live: false (source ${invocationSafety.payload.source || 'unknown'}).`,
    });
  } else if (invocationSafety.payload.logging_enabled !== true) {
    acc.absent.push({
      questionId: 'ca-2',
      source: 'Secure > Invocation Logs',
      kind: 'no-estate',
      reason:
        'Bedrock model-invocation logging is measured as NOT enabled, so no decision audit trail is being written. Answer this question yourself if trails exist outside Bedrock.',
      relatedEvidence: 'bedrock GetModelInvocationLoggingConfiguration returned no logging configuration.',
    });
  } else {
    const calls = num(invocationSafety.payload.total_calls);
    const days = num(invocationSafety.payload.window_days);
    acc.signals.push({
      questionId: 'ca-2',
      suggestedValue: true,
      confidence: 'high',
      source: 'Secure > Invocation Logs',
      // `total_calls` and `window_days` are both optional on the payload. The old
      // `?? 0` made the evidence for a high-confidence `true` read "recorded 0
      // invocations over 0 days" — a sentence whose own numbers contradict the claim
      // it supports. Naming the absence keeps the suggestion but not the invention.
      evidence:
        'Bedrock model-invocation logging is enabled'
        + (calls !== null ? ` and recorded ${calls.toLocaleString()} invocations` : ' (invocation count not reported)')
        + (days !== null ? ` over ${days} days.` : '.'),
      reasoning:
        'Model-invocation logging records the prompt, the model and the stop reason for every call, which is the decision audit trail this question asks about.',
      basis:
        'logging_enabled = true, measured'
        + (calls !== null ? `; ${calls.toLocaleString()} invocations counted` : '; the invocation count was not reported')
        + (days !== null ? ` over a ${days}-day window.` : '.')
        + ' Covers Bedrock invocations only, in the governed region(s) this read scanned.',
    });
  }

  const seeded =
    (guardrails.ok && guardrails.payload.live === false) ||
    (configCompliance.ok && configCompliance.payload.live === false) ||
    (securityPosture.ok && securityPosture.payload.live === false) ||
    (invocationSafety.ok && invocationSafety.payload.live === false);

  return moduleStatus(
    'Secure',
    reads,
    ['guardrails', 'configCompliance', 'securityPosture', 'invocationSafety'],
    sumMeasured([
      guardrailCount,
      configCompliance.ok && isLive(configCompliance.payload.live) ? num(configCompliance.payload.total_rules) : null,
      securityPosture.ok && isLive(securityPosture.payload.live) ? num(securityPosture.payload.total_findings) : null,
      invocationSafety.ok && isLive(invocationSafety.payload.live) ? num(invocationSafety.payload.total_calls) : null,
    ]),
    seeded,
    now,
  );
}

/**
 * Config compliance, with rules that carry no verdict excluded from BOTH sides.
 *
 * `pct_compliant` divides by `total_rules`, which includes `insufficient_data`. A rule
 * that has never produced a verdict is unmeasured and belongs in neither the numerator
 * nor the denominator, so this restates the ratio over the rules that actually decided
 * and names the excluded count.
 */
export function configComplianceBasis(cc: ConfigComplianceLike): string {
  const compliant = num(cc.compliant);
  const nonCompliant = num(cc.non_compliant);
  const insufficient = num(cc.insufficient_data);
  const total = num(cc.total_rules);
  if (compliant === null || nonCompliant === null) {
    return `AWS Config answered without compliant/non-compliant counts${total !== null ? ` over ${total} rules` : ''}.`;
  }
  const decided = compliant + nonCompliant;
  const pct = decided > 0 ? Math.round((compliant / decided) * 1000) / 10 : null;
  const insufficientNote =
    insufficient !== null && insufficient > 0
      ? ` ${insufficient} rule${insufficient === 1 ? '' : 's'} carried no verdict and are excluded from both sides of that ratio.`
      : '';
  return (
    `${compliant} of ${decided} AWS Config rules that returned a verdict are compliant` +
    (pct !== null ? ` (${pct}%)` : '') +
    `.${insufficientNote}`
  );
}

// ─── Operate ────────────────────────────────────────────────────────────────

function deriveOperate(reads: AssessmentReads, acc: Acc, now: string): ModuleStatus {
  const { costSummary, budgets, trail, auditEvents, evals } = reads;

  // ── fc-1 cost visibility: anchored to the question's own rubric ────────
  //
  // Was `cs.by_service ? 4 : 3`. An EMPTY array is truthy, so a cost summary with no
  // service breakdown scored 4 ("Full allocation to teams/use cases"); the `: 3` arm was
  // a level asserted from a field's absence. Level 3 is "Cost by model/service tracked",
  // which a non-empty `by_service` is exactly; level 4 needs per-team or per-use-case
  // allocation, which this read does not cover.
  if (!costSummary.ok) {
    acc.absent.push({
      questionId: 'fc-1',
      source: 'Operate > Cost Explorer',
      kind: 'read-failed',
      reason: `${READ_LABELS.costSummary} failed: ${costSummary.error}`,
    });
  } else if (!isLive(costSummary.payload.live)) {
    acc.absent.push({
      questionId: 'fc-1',
      source: 'Operate > Cost Explorer',
      kind: 'not-live',
      reason: `Cost Explorer answered but reported live: false (source ${costSummary.payload.source || 'unknown'}).`,
    });
  } else {
    const services = len(costSummary.payload.by_service);
    const total = num(costSummary.payload.total);
    if (services === null || services === 0) {
      acc.absent.push({
        questionId: 'fc-1',
        source: 'Operate > Cost Explorer',
        kind: services === null ? 'field-absent' : 'no-estate',
        reason:
          services === null
            ? 'Cost Explorer answered without a per-service breakdown, so cost visibility could not be graded. The old rule treated the field’s mere presence as level 4.'
            : 'Cost Explorer is live and returned no per-service cost rows, so there is nothing to grade.',
      });
    } else {
      acc.signals.push({
        questionId: 'fc-1',
        suggestedValue: 3,
        confidence: 'high',
        source: 'Operate > Cost Explorer',
        evidence: `${total !== null ? `${costSummary.payload.currency || 'USD'} ${total.toLocaleString()}` : 'Spend'} broken down across ${services} services by Cost Explorer.`,
        reasoning:
          'A live per-service cost breakdown is this question’s level 3, "Cost by model/service tracked".',
        basis: `${services} service rows measured from Cost Explorer. Level 4 ("Full allocation to teams/use cases") is NOT claimed: per-team and per-use-case attribution comes from cost allocation tags, which this read does not cover.`,
      });
    }
  }

  // ── fc-2 budgets: a genuine measurement ───────────────────────────────
  if (!budgets.ok) {
    acc.absent.push({
      questionId: 'fc-2',
      source: 'Operate > AWS Budgets',
      kind: 'read-failed',
      reason: `${READ_LABELS.budgets} failed: ${budgets.error}`,
    });
  } else if (!isLive(budgets.payload.live)) {
    acc.absent.push({
      questionId: 'fc-2',
      source: 'Operate > AWS Budgets',
      kind: 'not-live',
      reason: `AWS Budgets answered but reported live: false (source ${budgets.payload.source || 'unknown'}).`,
    });
  } else {
    const count = len(budgets.payload.budgets);
    if (count === null || count === 0) {
      acc.absent.push({
        questionId: 'fc-2',
        source: 'Operate > AWS Budgets',
        kind: count === null ? 'field-absent' : 'no-estate',
        reason:
          count === null
            ? 'AWS Budgets answered without a budget list.'
            : 'AWS Budgets is live and reports no budgets configured. The old rule also answered this question "yes" from the mere existence of Plan business cases, which are planning documents rather than a monitored budget.',
      });
    } else {
      acc.signals.push({
        questionId: 'fc-2',
        suggestedValue: true,
        confidence: 'high',
        source: 'Operate > AWS Budgets',
        evidence: `${count} AWS Budget${count === 1 ? '' : 's'} configured.`,
        reasoning: 'An AWS Budget is a defined spend limit that AWS monitors and alerts on.',
        basis: `${count} budgets measured via AWS Budgets. Whether their scope matches the AI estate is not checked by this read.`,
      });
    }
  }

  // ── sha-1 shadow-AI detection: capability measured, classification not ─
  //
  // Was `t.live ? (unrecognizedPct < 20 ? 4 : 3) : 2`, inside `if (trail.value.live)` —
  // so the `: 2` arm was unreachable AND asserted a level for a non-live payload.
  if (!trail.ok) {
    acc.absent.push({
      questionId: 'sha-1',
      source: 'Operate > CloudTrail',
      kind: 'read-failed',
      reason: `${READ_LABELS.trail} failed: ${trail.error}`,
    });
  } else if (!isLive(trail.payload.live)) {
    acc.absent.push({
      questionId: 'sha-1',
      source: 'Operate > CloudTrail',
      kind: 'not-live',
      reason: `CloudTrail AI-caller analysis answered but reported live: false (source ${trail.payload.source || 'unknown'}).`,
    });
  } else {
    const callers = num(trail.payload.total_callers);
    const unrecognized = num(trail.payload.unrecognized);
    const hours = num(trail.payload.window_hours);
    if (callers === null) {
      acc.absent.push({
        questionId: 'sha-1',
        source: 'Operate > CloudTrail',
        kind: 'field-absent',
        reason: 'CloudTrail AI-caller analysis answered without a caller count.',
      });
    } else {
      const recognized = unrecognized !== null ? callers - unrecognized : null;
      acc.signals.push({
        questionId: 'sha-1',
        suggestedValue: 3,
        confidence: 'medium',
        source: 'Operate > CloudTrail',
        // `window_hours` is optional, and `?? 0` printed "over the last 0h" — a window
        // nobody reported, beside a caller count that was measured. `callers` and
        // `unrecognized` were already null-guarded; only the window was not.
        evidence:
          `CloudTrail identified ${callers} AI caller${callers === 1 ? '' : 's'}`
          + (hours !== null ? ` over the last ${hours}h` : ' (window length not reported)')
          + `${unrecognized !== null ? `, ${unrecognized} of them unrecognized` : ''}.`,
        reasoning:
          'A CloudTrail analysis that enumerates AI callers is this question’s level 3, "Network/log-based detection" — the capability demonstrably ran.',
        basis:
          (hours !== null
            ? `${callers} callers measured in a ${hours}h CloudTrail window. `
            : `${callers} callers measured; the CloudTrail window length was not reported. `) +
          `Level 4 ("API-level monitoring with classification") is NOT claimed: ` +
          (recognized !== null
            ? `classification resolved ${recognized} of ${callers} callers.`
            : 'the recognized/unrecognized split was not reported.') +
          ' The window is capped by the backend, so this is not an estate-wide census.',
      });
    }
  }

  // ── ca-2 from the AVA audit log: dropped ──────────────────────────────
  //
  // The old rule answered "yes, audit trails are maintained for AI system decisions"
  // from `auditEvents.length > 0` against a call capped at 50 rows. One AVA governance
  // event is not an AI-decision audit trail, and a capped list length is not a total.
  // `ca-2` is now answered only from Bedrock invocation logging, in deriveSecure.

  // ── mdl-1 / fb-1: evaluation jobs exist; what they tested is not in this payload ─
  // `total` and `jobs` are both optional, so the trailing `?? 0` published "0 Bedrock
  // evaluation jobs." as the evidence for mdl-1 AND fb-1 when neither field arrived.
  // The identical read at the bottom of this function already omits the `?? 0`.
  const evalJobCount = evals.ok && isLive(evals.payload.live)
    ? num(evals.payload.total) ?? len(evals.payload.jobs)
    : null;
  const evalCompleted = evals.ok ? num(evals.payload.completed) : null;
  const evalEvidence =
    evalJobCount !== null
      ? `${evalJobCount} Bedrock evaluation jobs${evalCompleted !== null ? ` (${evalCompleted} completed)` : ''}.`
      : undefined;

  if (!evals.ok) {
    for (const questionId of ['mdl-1', 'fb-1']) {
      acc.absent.push({
        questionId,
        source: 'Operate > Evaluations',
        kind: 'read-failed',
        reason: `${READ_LABELS.evals} failed: ${evals.error}`,
      });
    }
  } else if (!isLive(evals.payload.live)) {
    for (const questionId of ['mdl-1', 'fb-1']) {
      acc.absent.push({
        questionId,
        source: 'Operate > Evaluations',
        kind: 'not-live',
        reason: `Evaluation jobs answered but reported live: false (source ${evals.payload.source || 'unknown'}).`,
      });
    }
  } else {
    acc.absent.push({
      questionId: 'mdl-1',
      source: 'Operate > Evaluations',
      kind: 'not-measurable',
      reason:
        'Evaluation jobs running is activity, not a formal validation process. This question’s ladder turns on independence — level 3 is "Independent validation team" — which no AWS read can see.',
      relatedEvidence: evalEvidence,
      wouldNeed: 'A validation charter naming an independent function — a self-assessment by nature.',
    });
    acc.absent.push({
      questionId: 'fb-1',
      source: 'Operate > Evaluations',
      kind: 'field-absent',
      reason:
        'The evaluation-jobs read returns job names, statuses and models but no metric names, so whether any job tested for bias is unmeasured. The old rule suggested level 3 from job existence alone.',
      relatedEvidence: evalEvidence,
      wouldNeed: 'bedrock GetEvaluationJob → evaluationConfig.automated.datasetMetricConfigs[].metricNames, where Builtin.Stereotyping / Builtin.Toxicity would evidence bias testing. Per-job scores additionally require reading outputDataConfig.s3Uri.',
    });
  }

  const seeded =
    (costSummary.ok && costSummary.payload.live === false) ||
    (budgets.ok && budgets.payload.live === false) ||
    (trail.ok && trail.payload.live === false) ||
    (evals.ok && evals.payload.live === false);

  return moduleStatus(
    'Operate',
    reads,
    ['costSummary', 'budgets', 'trail', 'auditEvents', 'evals'],
    sumMeasured([
      costSummary.ok && isLive(costSummary.payload.live) ? len(costSummary.payload.by_service) : null,
      budgets.ok && isLive(budgets.payload.live) ? len(budgets.payload.budgets) : null,
      trail.ok && isLive(trail.payload.live) ? num(trail.payload.total_callers) : null,
      auditEvents.ok ? auditEvents.payload.length : null,
      evals.ok && isLive(evals.payload.live) ? num(evals.payload.total) ?? len(evals.payload.jobs) : null,
    ]),
    seeded,
    now,
  );
}

// ─── Govern ─────────────────────────────────────────────────────────────────

function deriveGovern(reads: AssessmentReads, acc: Acc, now: string): ModuleStatus {
  const { fleetSummary } = reads;

  if (!fleetSummary.ok) {
    for (const questionId of ['inv-1', 'inv-7', 'aa-1']) {
      acc.absent.push({
        questionId,
        source: 'Govern > Fleet',
        kind: 'read-failed',
        reason: `${READ_LABELS.fleetSummary} failed: ${fleetSummary.error}`,
      });
    }
    return moduleStatus('Govern', reads, ['fleetSummary'], null, false, now);
  }
  if (!isLive(fleetSummary.payload.live)) {
    for (const questionId of ['inv-1', 'inv-7', 'aa-1']) {
      acc.absent.push({
        questionId,
        source: 'Govern > Fleet',
        kind: 'not-live',
        reason: `The fleet summary answered but reported live: false (source ${fleetSummary.payload.source || 'unknown'}).`,
      });
    }
    return moduleStatus('Govern', reads, ['fleetSummary'], null, true, now);
  }

  const s = fleetSummary.payload.summary;
  const total = num(s?.total);

  if (total === null || total === 0) {
    for (const questionId of ['inv-1', 'inv-7', 'aa-1']) {
      acc.absent.push({
        questionId,
        source: 'Govern > Fleet',
        kind: total === null ? 'field-absent' : 'no-estate',
        reason:
          total === null
            ? 'The fleet summary answered without an agent total.'
            : 'The fleet registry is live and contains no agents, so there is nothing to inventory, register or classify.',
      });
    }
    return moduleStatus('Govern', reads, ['fleetSummary'], total, false, now);
  }

  // ── inv-1 centralized inventory ────────────────────────────────────────
  //
  // Was a flat 4, "Automated discovery and classification". Discovery is measured;
  // classification is not complete, so the rubric level the evidence actually supports is
  // 3, "Centralized registry with basic metadata". The shortfall is named in the basis.
  const scopeNotDetermined = num(s?.scope?.not_determined);
  const riskNotDetermined = num(s?.risk?.not_determined);
  const classificationShortfall = [
    scopeNotDetermined !== null && scopeNotDetermined > 0
      ? `${scopeNotDetermined} of ${total} carry no autonomy scope`
      : null,
    riskNotDetermined !== null && riskNotDetermined > 0
      ? `${riskNotDetermined} of ${total} have no determined risk tier`
      : null,
  ].filter((x): x is string => x !== null);

  const fullyClassified = classificationShortfall.length === 0;
  acc.signals.push({
    questionId: 'inv-1',
    suggestedValue: fullyClassified ? 4 : 3,
    confidence: 'high',
    source: 'Govern > Fleet',
    evidence: `${total} agents discovered and held in the fleet registry with metadata.`,
    reasoning: fullyClassified
      ? 'Automated discovery with every agent classified is this question’s level 4.'
      : 'A centralized registry carrying metadata for every discovered agent is this question’s level 3.',
    basis: fullyClassified
      ? `${total} agents measured, all classified by autonomy scope and risk tier.`
      : `${total} agents measured. Level 4 ("Automated discovery and classification") is NOT claimed because ${classificationShortfall.join(' and ')}.`,
  });

  // ── inv-7 registration before deployment: a measured NO ────────────────
  //
  // The old rule answered "yes" from the existence of rows in the deployments table. A
  // deployment registry records what was deployed; it does not evidence a gate BEFORE
  // deployment. The fleet read measures the gate directly: `not_in_inventory` counts
  // discovered agents carrying no `ava:use-case-id` tag, i.e. deployed without being
  // registered. A measured non-zero there is a measured `false`, and it must not be
  // confusable with a failed read — which is why it is a signal with a basis rather than
  // a silent absence.
  const notInInventory = num(s?.not_in_inventory);
  const inInventory = num(s?.in_inventory);
  if (notInInventory === null) {
    acc.absent.push({
      questionId: 'inv-7',
      source: 'Govern > Fleet',
      kind: 'field-absent',
      reason: 'The fleet summary answered without an inventory-binding count, so pre-deployment registration could not be checked.',
    });
  } else if (notInInventory > 0) {
    acc.signals.push({
      questionId: 'inv-7',
      suggestedValue: false,
      confidence: 'high',
      source: 'Govern > Fleet',
      evidence: `${notInInventory} of ${total} discovered agents are not bound to an AI inventory entry.`,
      reasoning:
        'An agent running in the account with no inventory entry was deployed without being registered, so registration before deployment is not being enforced.',
      basis: `${inInventory ?? total - notInInventory} of ${total} agents measured as bound to an inventory entry, ${notInInventory} not. Measured from resource tags, so an agent registered outside AVA would read the same.`,
    });
  } else {
    acc.signals.push({
      questionId: 'inv-7',
      suggestedValue: true,
      confidence: 'medium',
      source: 'Govern > Fleet',
      evidence: `All ${total} discovered agents are bound to an AI inventory entry.`,
      reasoning:
        'Every agent in the account is registered, which is consistent with a registration step before deployment.',
      basis: `${total} of ${total} agents measured as inventory-bound. This measures the OUTCOME, not that a gate blocks an unregistered deployment.`,
    });
  }

  // ── aa-1 autonomy levels ──────────────────────────────────────────────
  //
  // Was `agentCount >= 5 ? 3 : 2` from agent discovery ("discovery indicates some
  // autonomy classification exists"), and separately a flat 4 whenever
  // `needs_attention === 0` ("no agents needing attention indicates autonomy governance
  // in place"). Neither read autonomy at all. The fleet summary's `scope` distribution is
  // the autonomy ladder (L1 No Agency .. L4 Full Agency) with its own `not_determined`.
  const scopeLevels = [s?.scope?.['1'], s?.scope?.['2'], s?.scope?.['3'], s?.scope?.['4']].map(num);
  const scopedMeasured = scopeLevels.every((v) => v !== null)
    ? (scopeLevels as number[]).reduce((a, b) => a + b, 0)
    : null;
  if (scopedMeasured === null) {
    acc.absent.push({
      questionId: 'aa-1',
      source: 'Govern > Fleet',
      kind: 'field-absent',
      reason: 'The fleet summary answered without a complete autonomy-scope distribution.',
    });
  } else if (scopedMeasured === 0) {
    acc.absent.push({
      questionId: 'aa-1',
      source: 'Govern > Fleet',
      kind: 'no-estate',
      reason: `No agent carries a declared autonomy scope (${scopeNotDetermined ?? total} of ${total} not determined), so there is no evidence autonomy levels are defined.`,
    });
  } else {
    acc.signals.push({
      questionId: 'aa-1',
      suggestedValue: 3,
      confidence: 'medium',
      source: 'Govern > Fleet',
      evidence: `${scopedMeasured} of ${total} agents carry a declared autonomy scope on the L1-L4 ladder.`,
      reasoning:
        'Declared autonomy levels with criteria is this question’s level 3. The scope ladder is exactly that classification.',
      basis:
        `${scopedMeasured} of ${total} agents measured as scoped${scopeNotDetermined ? `, ${scopeNotDetermined} not determined` : ''}. ` +
        'Level 4 ("Enforced autonomy limits with monitoring") is NOT claimed: this read measures declaration, not enforcement.',
    });
  }

  return moduleStatus('Govern', reads, ['fleetSummary'], total, false, now);
}

// ─────────────────────────── Framework suggestions ───────────────────────────

/**
 * Frameworks the profile SUGGESTS, as suggestions only.
 *
 * NIST AI RMF and ISO 42001 used to be seeded unconditionally and then merged straight
 * into the user's selection, so a finished assessment reported a scope the user never
 * chose. They are still offered — both are voluntary global baselines, which is a
 * defensible product default — but nothing here selects anything. An unmeasured profile
 * (`regions: null`) contributes no region-derived suggestion at all, where the old code's
 * `|| []` made a failed read look like a region-less organization.
 */
export function suggestFrameworks(context: DerivedPlanContext): string[] {
  const out = new Set<string>(['NIST_AI_RMF', 'ISO_42001']);
  const regions = context.organizationProfile?.regions;
  const industry = context.organizationProfile?.industry;
  if (!regions) return [...out];

  const fin = ['Banking', 'Financial Services', 'Insurance'];
  const isFin = industry !== null && industry !== undefined && fin.includes(industry);

  if (regions.some((r) => ['EU', 'EEA', 'UK', 'Germany', 'France', 'Italy', 'Spain'].includes(r))) {
    out.add('EU_AI_ACT');
  }
  if (regions.includes('US') || regions.includes('North America')) {
    if (isFin) {
      out.add('SR_26_2');
      // SR_11_7 is deliberately NOT suggested. SR 26-2 supersedes and replaces it (and
      // SR 21-8) in the agencies' own words, so offering both to a US financial profile
      // recommended a letter and its own replacement as two concurrent obligations. It
      // remains in `REGULATORY_FRAMEWORKS` as `mandatory: false` so a STORED assessment
      // scoped to it still renders. The same removal is applied to
      // `REGION_FRAMEWORK_MAP` and `INDUSTRY_FRAMEWORK_MAP` in GovernanceAssessment.tsx
      // — this is a THIRD suggestion path for the same question, which is why the fix
      // had to be made in three places. See ../sr26Provenance.
      out.add('CRI_FS_AI_RMF');
    }
    if (industry === 'Insurance') out.add('NAIC_AI_BULLETIN');
  }
  if (regions.includes('Canada') && isFin) out.add('OSFI_E23');
  if (regions.includes('Singapore') || regions.includes('APAC')) {
    out.add('SG_AI_FRAMEWORK');
    if (isFin) out.add('MAS_FEAT');
  }
  if (regions.includes('Australia') && isFin) out.add('APRA_CPG235');
  if (regions.includes('Hong Kong') && isFin) out.add('HKMA_ART');
  return [...out];
}
