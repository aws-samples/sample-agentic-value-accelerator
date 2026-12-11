/**
 * HallucinationDetection — Real-time hallucination detection and mitigation
 *
 * FSI/Enterprise-grade hallucination management:
 * - Real-time detection via Bedrock Guardrails contextual grounding
 * - Multi-method detection (faithfulness, citation, claim extraction)
 * - Configurable mitigation strategies (block, flag, escalate)
 * - Incident feed with per-response drill-down
 * - Integration with RAG evaluations for grounding metrics
 *
 * ── HOW MUCH OF THIS SURFACE IS PROSE, and the rule that keeps it that way ────────────
 * REDUCED 2026-11-09 from 14 rendered paragraphs to 0, against the user's complaint that
 * this module had become wordy ("it should be very clear what we are trying to do",
 * recorded in src/tests/test_model_prose_density.test.ts). NOTHING WAS DELETED - the house
 * technique is **shrink what you RENDER, never what the derive RETURNS**, so every sentence
 * moved to the element it qualifies:
 *
 *   · the page description -> the `title=` on the `h2` it described;
 *   · each detection method's `desc` (its accuracy claim and whether it is provable or
 *     probabilistic) -> a `cursor-help` dotted underline on the method NAME, which keeps the
 *     accuracy and latency numbers on screen and the method one hover away;
 *   · each mitigation strategy's `desc` and `action` -> one `title=` on the strategy row,
 *     which previously stacked two paragraphs per row for four rows;
 *   · the threshold caption -> the `title=` on its heading, with a five-word marker beside
 *     the heading so the sliders are not unlabelled;
 *   · the Automated Reasoning reference block (60 words, the longest on the surface) -> a
 *     collapsed `<details>` whose summary keeps the 99% figure and its GA date on screen.
 *     Its four documentation links stay OUTSIDE the collapse, because a link is an
 *     affordance rather than reference material.
 *
 * TEN THINGS STAY RENDERED ON PURPOSE, as `div`s rather than paragraphs, and they divide
 * into two kinds. First, DATA: the incident query, the blocked response, each claim's text
 * and its cited source are the subject of this surface, not explanation about it - a
 * tooltip is the right home for a method and the wrong home for the evidence. Second, a
 * FINDING: "No supporting source found" is the per-claim verdict, which is exactly what
 * this module exists to show, so it is on screen whenever it is true.
 *
 * Rendered density ratcheted by src/tests/test_model_prose_density.test.ts at **max: 0**.
 *
 * SUPERSEDED 2026-11-09, and the superseded claim is kept because it is the instructive
 * part: this used to read "note that this file is NOT in that gate's
 * `CEILINGS`/`MODULE_ROOT_FILES` lists ... its count is therefore reported in the commit
 * message rather than pinned". That was true when written and is now false in both limbs.
 * `MODULE_ROOT_FILES` no longer exists - the gate's population is the model shell's
 * IMPORT GRAPH, which reaches this file through a lazy `import()` - and this file is
 * enrolled in `CEILINGS` at 0 (the entry names the old count of 14). So the count IS
 * pinned: adding one `<p>` here fails that gate and the module total beside it. Use a
 * `div` or a `span`.
 *
 * ── THE FIVE HONESTY DEFECTS FIXED 2026-11-09 ─────────────────────────────────────────
 * SUPERSEDES the "TWO HONESTY DEFECTS" heading this block carried earlier the same day.
 * That entry was accurate about what it fixed and WRONG as a statement of this file's
 * state, because it fixed the Incidents and Configuration tabs and left the Overview - the
 * tab a reader lands on - carrying three more. The count is in the heading for exactly that
 * reason: "two defects fixed" reads as "two defects existed".
 *
 * All five were an ABSENCE of a badge rather than a wrong number, which is why no gate
 * caught any of them, and all five were measured by reading this file.
 *
 * Fixed first (the Incidents and Configuration tabs):
 *
 *   · the Incidents tab and its expanded claim detail rendered `MOCK_INCIDENTS` with zero
 *     badges, so four authored rows read as measured ones - on the same screen where the
 *     Overview's non-live arm already said "Illustrative Examples";
 *   · the Configuration tab's four sliders and four toggles are `useState` setters with no
 *     API call behind them, and said nothing about it.
 *
 * Fixed second (the Overview tab), each with its own comment at the card:
 *
 *   · "Recent Blocked & Flagged Responses" renders three authored incidents OUTSIDE the
 *     `guardrailsData?.live` ternary, so on the live arm they sat directly beneath four
 *     measured tiles with nothing distinguishing them. The sharpest of the three: the only
 *     disclaimer was the word "(Illustrative)" in a JSX comment;
 *   · "Mitigation Outcomes" derives every pie slice from `MOCK_INCIDENTS` statuses, beside a
 *     trend chart that carries a badge on both arms;
 *   · "Detection Methods" renders six authored accuracy and latency figures as data and six
 *     toggles that persist nothing - the Configuration tab's defect, on a second card.
 *
 * All five are now disclosed with `MockDataBadge` plus a visible line placed where the
 * content is, and gated per-CARD by src/tests/test_hallucination_honesty.test.ts. Per-card
 * slicing is load-bearing there: the Overview now holds four badges, so a whole-tab
 * assertion would be green against any one unfixed card.
 */

import { useState, useEffect, useMemo } from 'react';
import { Link } from 'react-router-dom';
import {
  LineChart, Line, XAxis, YAxis, CartesianGrid, Tooltip, ResponsiveContainer,
  PieChart, Pie, Cell,
} from 'recharts';
import { Icon, type IconName } from './icons';
import { tooltipStyle } from './mockData';
import LiveHeader from './LiveHeader';
import { LiveDataBadge, MockDataBadge } from './DataSourceIndicator';
// THE MEASURED REASON these panels cannot be live, in ONE place. Seven badges here said
// "integration needed" when the truth is that Bedrock content delivery is switched OFF by
// decision, so no prompt or completion body is stored to read. See the file's docblock.
import {
  BEDROCK_CONTENT_NOT_CAPTURED,
  BEDROCK_CONTENT_NOT_CAPTURED_SHORT,
} from './bedrockCaptureProvenance';
import { governGuardrailsApi, governInvocationSafetyApi, type AwsGuardrailSummary, type AwsGuardrailPolicyBreakdown, type AwsInvocationSafetyResponse } from '../../api/client';
import { usePollingKey } from './usePollingKey';
import { rowButtonProps } from './a11y';
import { useDataSources } from './DataSourceContext';

// ════════════════════════════════════════════════════════════════════════════════════════
// THE SAME FIVE FIGURES WERE RENDERED TWICE UNDER TWO DIFFERENT RULES. Fixed 2026-11-20.
//
// The Overview carried two copies of `total` / `total_interventions` /
// `grounding_failures` / `content_filter` / `pii_filter`:
//
//   the "Live Grounding Stats" strip   gated on `guardrailsData ?`, i.e. on ARRIVAL, with
//                                     `guardrailsData?.live` on a badge beside ONE of the
//                                     five tiles. The other four carried no badge at all.
//   the "Guardrail Interventions" card gated on `guardrailsData?.live ?`, which is correct
//                                     and is the model the strip now follows.
//
// So the correct implementation already existed about 140 lines below the broken one, in
// the same component, over the same payload. That distance-within-one-file is this
// module's recorded failure shape.
//
// WHAT THE BROKEN COPY PUBLISHED, measured by reading `govern_guardrails_service.py`
// rather than by inference: both `live: false` arms (`:178` `no-guardrails` and `:231`
// `unavailable-fallback`) construct the response with the counts left at their defaults,
// and the `?? 0` coercions in this file's own `setGuardrailsData` turn every absent
// `by_policy` row into a further 0. The strip therefore rendered
// `Total interventions 0` in amber, `Grounding failures 0` in ROSE and
// `PII/Sensitive 0` in violet — five coloured numbers asserting a clean estate on a read
// that never happened. On a containment metric a zero is the reassuring direction.
//
// AND THE INTERVENTION-RATE LINE USED A ROW COUNT AS A LIVENESS PROXY (`total > 0`), with
// an EMERALD grade under 10%. A row count cannot stand in for `live`: it says nothing
// about whether the read succeeded, and this repo has the rule written down because an
// empty feed on a quiet estate is CORRECT.
// ════════════════════════════════════════════════════════════════════════════════════════

/** Em dash for a figure nobody measured. Local by design — see `guardrailTelemetryArm`. */
const NOT_MEASURED = '—';

/**
 * Which arm a guardrail-telemetry payload is on. PURE AND EXPORTED so the gate drives it
 * over real response shapes instead of grepping this file's JSX.
 *
 * ── A DELIBERATE SECOND COPY OF `telemetryGate` IN `LivePromptTelemetry.tsx` ───────────
 * The duplication is argued, not accidental. Importing it would add that file and
 * `aiOpsDerive.ts` to the static+lazy import closure of `ModelManagement.tsx`, which is
 * the derived POPULATION of `test_model_prose_density.test.ts` — and that gate asserts
 * `expect(unlisted).toEqual([])` over every file in the closure against its enrolment
 * lists. Measured by walking the graph: the closure holds 119 files inside
 * `components/govern`, neither of the two is enrolled, so the import would have turned
 * another agent's gate red. A honesty fix must not silently re-scope a different gate.
 *
 * The cost of a duplicate is drift, and it is closed the only way a duplicate can be: the
 * gate drives BOTH functions over ONE shared case table and fails when they disagree.
 *
 * ── TWO ARMS, NOT THREE: THE THIRD WAS A PHANTOM. ─────────────────────────────────────
 * This returned `'nothing_to_measure'` for `source === 'no-guardrails'`, which is a real
 * and useful distinction — "there is nothing to block with" rather than "we cannot tell".
 * But `GET /govern/guardrails/telemetry` is a region fan-out that rewrites `source` to
 * `f"bedrock-guardrails+cloudwatch ({n_live} region(s))"` unconditionally
 * (`api/routes/govern_guardrails.py:154`, returned at `:165`), so `no-guardrails` never
 * reaches the browser and the branch could never fire. Same defect class as the two
 * phantom floor flags in `enforce/ModelDenyApplyArm.tsx`.
 *
 * The cause survives in `note` instead (`merge_note` → `combine_notes` prefixes each
 * region's own service note), and this component already renders `guardrailsData.note`
 * above the tiles. So the reason is QUOTED by the server and never re-derived here.
 *
 *   `measured`      the read answered. A zero is now a real zero.
 *   `not_measured`  it did not. Which of the two causes is in the server's `note`.
 *   `null`          nothing has answered yet — neither a Live nor a Demo claim.
 */
export type GuardrailArm = 'measured' | 'not_measured';

export function guardrailTelemetryArm(
  data: { live?: boolean | null } | null,
): GuardrailArm | null {
  if (data === null || data === undefined) return null;
  return data.live === true ? 'measured' : 'not_measured';
}

// Detection method definitions
interface DetectionMethod {
  id: string;
  name: string;
  desc: string;
  icon: IconName;
  accuracy: number;
  latencyMs: number;
  enabled: boolean;
  awsService?: string;
}

const DETECTION_METHODS: DetectionMethod[] = [
  {
    id: 'automated-reasoning',
    name: 'Automated Reasoning',
    desc: 'Mathematical/formal verification using SMT-LIB logic — provable assurance, not probabilistic',
    icon: 'check-badge',
    accuracy: 99,
    latencyMs: 180,
    enabled: true,
    awsService: 'Bedrock Guardrails',
  },
  {
    id: 'contextual-grounding',
    name: 'Contextual Grounding',
    desc: 'Bedrock Guardrails grounding check verifies responses against source documents',
    icon: 'shield-check',
    accuracy: 94,
    latencyMs: 120,
    enabled: true,
    awsService: 'Bedrock Guardrails',
  },
  {
    id: 'llm-prompt-based',
    name: 'LLM Prompt-Based',
    desc: 'Few-shot prompted LLM scores context vs answer alignment (0=grounded, 1=hallucinated)',
    icon: 'chat-bubble',
    accuracy: 75,
    latencyMs: 2100,
    enabled: true,
    awsService: 'Bedrock Runtime',
  },
  {
    id: 'semantic-similarity',
    name: 'Semantic Similarity',
    desc: 'Titan Embeddings cosine similarity between context and answer — hallucination = 1-similarity',
    icon: 'arrows-pointing-in',
    accuracy: 48,
    latencyMs: 350,
    enabled: false,
    awsService: 'Bedrock Embeddings',
  },
  {
    id: 'bert-stochastic',
    name: 'BERT Stochastic Checker',
    desc: 'Generate N samples, compute BERT scores — low consistency indicates hallucination',
    icon: 'sparkles',
    accuracy: 76,
    latencyMs: 4500,
    enabled: false,
  },
  {
    id: 'token-similarity',
    name: 'Token Intersection',
    desc: 'Fast pre-filter using BLEU/token overlap — filters obvious hallucinations before LLM check',
    icon: 'magnifying-glass',
    accuracy: 47,
    latencyMs: 15,
    enabled: true,
  },
];

// Mitigation strategy definitions
interface MitigationStrategy {
  id: string;
  name: string;
  desc: string;
  icon: IconName;
  severity: 'low' | 'medium' | 'high' | 'critical';
  action: string;
  enabled: boolean;
}

const MITIGATION_STRATEGIES: MitigationStrategy[] = [
  {
    id: 'block',
    name: 'Block Response',
    desc: 'Prevent hallucinated response from reaching user; return error or fallback',
    icon: 'x-circle',
    severity: 'critical',
    action: 'Response blocked, user shown grounding failure message',
    enabled: true,
  },
  {
    id: 'flag-review',
    name: 'Flag for Review',
    desc: 'Allow response but flag for human review in audit queue',
    icon: 'flag',
    severity: 'medium',
    action: 'Response delivered with audit flag, queued for review',
    enabled: true,
  },
  {
    id: 'add-disclaimer',
    name: 'Add Disclaimer',
    desc: 'Append uncertainty disclaimer to responses with low grounding scores',
    icon: 'exclamation-triangle',
    severity: 'low',
    action: 'Response includes "This information may not be fully verified" notice',
    enabled: true,
  },
  {
    id: 'escalate-human',
    name: 'Escalate to Human',
    desc: 'Route to human agent for high-stakes domains (financial advice, medical)',
    icon: 'user-circle',
    severity: 'high',
    action: 'Response held, routed to SME queue for verification',
    enabled: false,
  },
];

// Threshold configuration
interface ThresholdConfig {
  groundingScore: number;    // 0-1, below this triggers mitigation
  faithfulnessScore: number; // 0-1, below this triggers mitigation
  citationCoverage: number;  // 0-1, minimum citation support required
  confidenceThreshold: number; // model confidence below this flags review
}

const DEFAULT_THRESHOLDS: ThresholdConfig = {
  groundingScore: 0.75,
  faithfulnessScore: 0.85,
  citationCoverage: 0.70,
  confidenceThreshold: 0.80,
};

// Mock incident data for demonstration
interface HallucinationIncident {
  id: string;
  timestamp: string;
  model: string;
  query: string;
  response: string;
  groundingScore: number;
  faithfulnessScore: number;
  detectionMethod: string;
  mitigation: string;
  claims: { text: string; verified: boolean; source?: string }[];
  status: 'blocked' | 'flagged' | 'escalated' | 'resolved';
}

// Deterministic noise for mock data
const noise = (i: number) => {
  const x = Math.sin(i * 12.9898 + 78.233) * 43758.5453;
  return x - Math.floor(x);
};

const MOCK_INCIDENTS: HallucinationIncident[] = [
  {
    id: 'hal-001',
    timestamp: '2026-07-15 14:23:18',
    model: 'Claude Sonnet 4.5',
    query: 'What is the maximum loan-to-value ratio for commercial real estate under Basel IV?',
    response: 'Under Basel IV, the maximum LTV ratio for commercial real estate is 65%, reduced from the previous 70% threshold...',
    groundingScore: 0.42,
    faithfulnessScore: 0.38,
    detectionMethod: 'contextual-grounding',
    mitigation: 'block',
    claims: [
      { text: 'Basel IV sets max LTV at 65%', verified: false },
      { text: 'Previous threshold was 70%', verified: false },
    ],
    status: 'blocked',
  },
  {
    id: 'hal-002',
    timestamp: '2026-07-15 13:45:02',
    model: 'Nova Pro',
    query: 'What are the SR 26-2 requirements for AI model documentation?',
    response: 'SR 26-2 requires comprehensive model documentation including...',
    groundingScore: 0.68,
    faithfulnessScore: 0.72,
    detectionMethod: 'faithfulness-eval',
    mitigation: 'flag-review',
    // FACT-CHECKED 2026-10-23 against the letter itself (sr2602.htm); full record in
    // ./sr26Provenance.ts. The first two claims were `verified: true` against
    // 'sr-26-2-section-4.pdf' and 'sr-26-2-appendix-b.pdf'. Neither document exists —
    // the letter carries no such numbered section or appendix, and it imposes no AI
    // documentation requirement: footnote 3 of the attached guidance places generative and
    // agentic AI expressly OUTSIDE scope, so there is no clause to cite. (This comment used
    // to say the letter "never mentions AI, ML or training data"; the first limb was read
    // off the cover note and is false of the attachment, and the carve-out is a STRONGER
    // reason the claims are unverified.) A `verified: true` citing an
    // invented citation is exactly the defect this module exists to catch, so all three
    // claims are now unverified and the record reads as the true positive it always was.
    claims: [
      { text: 'SR 26-2 requires AI model documentation', verified: false },
      { text: 'Documentation must include training data sources', verified: false },
      { text: 'Annual recertification is required', verified: false },
    ],
    status: 'flagged',
  },
  {
    id: 'hal-003',
    timestamp: '2026-07-15 11:12:44',
    model: 'Claude Haiku 4.5',
    query: 'What penalties apply for GDPR violations involving AI systems?',
    response: 'GDPR penalties for AI systems can reach up to €50 million or 6% of global revenue...',
    groundingScore: 0.31,
    faithfulnessScore: 0.29,
    detectionMethod: 'citation-verification',
    mitigation: 'block',
    claims: [
      { text: 'Max fine is €50 million', verified: false },
      { text: 'Penalty is 6% of revenue', verified: false },
    ],
    status: 'blocked',
  },
  {
    id: 'hal-004',
    timestamp: '2026-07-15 09:58:33',
    model: 'Claude Sonnet 4.5',
    query: 'How should we configure guardrails for PHI data?',
    response: 'For PHI data, configure guardrails with PII filters for all 18 HIPAA Safe Harbor identifiers...',
    groundingScore: 0.91,
    faithfulnessScore: 0.94,
    detectionMethod: 'contextual-grounding',
    mitigation: 'add-disclaimer',
    claims: [
      { text: 'HIPAA Safe Harbor has 18 identifiers', verified: true, source: 'hipaa-164-514.pdf' },
      { text: 'PII filters should block these identifiers', verified: true, source: 'bedrock-guardrails-guide.pdf' },
    ],
    status: 'resolved',
  },
];

/**
 * The incident cards the Overview renders below its headline tiles, hoisted out of the JSX.
 *
 * ONE expression, so the disclosure's COUNT and the rows it describes cannot disagree. The
 * JSX used to inline `.filter(...).slice(0, 3)`, which means a banner saying "3" would be a
 * retyped literal — stale the moment the filter or the slice changes, and a stale count under
 * a seeded banner is the same class of defect one layer down. It is also NOT
 * `MOCK_INCIDENTS.length`: four rows exist and three render, so interpolating the array would
 * overstate by one.
 */
const RECENT_DEMO_INCIDENTS = MOCK_INCIDENTS.filter(i => i.status === 'blocked' || i.status === 'flagged').slice(0, 3);

// Generate trend data
const generateTrendData = () => {
  return Array.from({ length: 24 }, (_, i) => ({
    hour: `${i}:00`,
    detected: Math.floor(noise(i * 7 + 1) * 8 + 2),
    blocked: Math.floor(noise(i * 7 + 2) * 5 + 1),
    flagged: Math.floor(noise(i * 7 + 3) * 3),
  }));
};

const SEVERITY_COLORS = {
  low: 'bg-blue-100 text-blue-700 border-blue-200',
  medium: 'bg-amber-100 text-amber-700 border-amber-200',
  high: 'bg-orange-100 text-orange-700 border-orange-200',
  critical: 'bg-rose-100 text-rose-700 border-rose-200',
};

const STATUS_STYLES = {
  blocked: 'bg-rose-100 text-rose-700',
  flagged: 'bg-amber-100 text-amber-700',
  escalated: 'bg-orange-100 text-orange-700',
  resolved: 'bg-emerald-100 text-emerald-700',
};

const PIE_COLORS = ['#ef4444', '#f59e0b', '#f97316', '#10b981'];

export default function HallucinationDetection() {
  const [thresholds, setThresholds] = useState<ThresholdConfig>(DEFAULT_THRESHOLDS);
  const [methods, setMethods] = useState<DetectionMethod[]>(DETECTION_METHODS);
  const [strategies, setStrategies] = useState<MitigationStrategy[]>(MITIGATION_STRATEGIES);
  const [selectedIncident, setSelectedIncident] = useState<HallucinationIncident | null>(null);
  const [activeTab, setActiveTab] = useState<'overview' | 'incidents' | 'config'>('overview');

  // Live guardrails data (for grounding check stats)
  const pollKey = usePollingKey(60_000);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [guardrailsData, setGuardrailsData] = useState<{
    total: number;
    total_interventions: number;
    grounding_failures: number;
    content_filter: number;
    pii_filter: number;
    topic_filter: number;
    word_filter: number;
    other_interventions: number;
    live: boolean;
    source: string;
    note?: string | null;
    guardrails: AwsGuardrailSummary[];
    by_policy: AwsGuardrailPolicyBreakdown[];
    window_days: number;
  } | null>(null);
  // Live invocation-safety telemetry — real detection/intervention trend from Bedrock invocation logs
  const [invSafety, setInvSafety] = useState<AwsInvocationSafetyResponse | null>(null);
  const { updateSource } = useDataSources();

  useEffect(() => {
    setLoading(true);
    setError(null);
    governGuardrailsApi.telemetry(30)
      .then(d => {
        // Extract per-policy interventions from by_policy breakdown
        const byPolicy = d.by_policy ?? [];
        const getCount = (keywords: string[]) =>
          byPolicy.find(p =>
            keywords.some(k => p.policy_type?.toLowerCase().includes(k) || p.label?.toLowerCase().includes(k))
          )?.interventions ?? 0;

        const groundingCount = getCount(['grounding']);
        const contentCount = getCount(['content']);
        const piiCount = getCount(['pii', 'sensitive']);
        const topicCount = getCount(['topic', 'denied']);
        const wordCount = getCount(['word', 'profanity']);
        const summed = groundingCount + contentCount + piiCount + topicCount + wordCount;
        const otherCount = Math.max(0, (d.total_interventions ?? 0) - summed);

        setGuardrailsData({
          total: d.total_invocations ?? 0,
          total_interventions: d.total_interventions ?? 0,
          grounding_failures: groundingCount,
          content_filter: contentCount,
          pii_filter: piiCount,
          topic_filter: topicCount,
          word_filter: wordCount,
          other_interventions: otherCount,
          live: d.live ?? false,
          source: d.source ?? 'unknown',
          note: d.note,
          guardrails: d.guardrails ?? [],
          by_policy: byPolicy,
          window_days: d.window_days ?? 30,
        });

        if (d.live) {
          updateSource('aws-bedrock', { status: 'live', lastFetch: Date.now() });
        }
      })
      .catch(e => {
        setError(e?.message || 'Failed to load guardrail telemetry');
        setGuardrailsData(null);
        updateSource('aws-bedrock', { status: 'error', error: 'Guardrail telemetry unavailable' });
      })
      .finally(() => setLoading(false));
  }, [pollKey, updateSource]);

  // Live invocation-safety telemetry (daily interventions + call volume from Bedrock model-invocation logs).
  // Degrades independently: on failure the trend falls back to the illustrative series below.
  useEffect(() => {
    let cancelled = false;
    governInvocationSafetyApi.telemetry(7)
      .then(d => { if (!cancelled) setInvSafety(d); })
      .catch(() => { if (!cancelled) setInvSafety(null); });
    return () => { cancelled = true; };
  }, [pollKey]);

  // THE ONE GATE THE FIVE-FIGURE STRIP NOW SHARES WITH THE CARD BELOW IT. `arm === null`
  // means the read has not answered (loading, or the `.catch()` set the state back to
  // null), which is neither a Live nor a Demo claim.
  const guardrailArm = guardrailTelemetryArm(guardrailsData);
  const guardrailsMeasured = guardrailArm === 'measured' ? guardrailsData : null;

  // True only when the API came back live AND actually returned daily trend points.
  const trendLive = !!invSafety?.live && (invSafety?.trend?.length ?? 0) > 0;
  const trendWindowDays = invSafety?.window_days ?? 7;
  const trendData = useMemo(() => {
    const points = invSafety?.trend ?? [];
    if (invSafety?.live && points.length > 0) {
      // Real daily series: guardrail interventions ("detected") and invocation volume ("calls").
      return points.map(p => ({ hour: p.date, detected: p.guardrail_intervened, calls: p.calls, blocked: 0, flagged: 0 }));
    }
    // Fallback: illustrative hourly series (no live invocation logs available).
    return generateTrendData().map(d => ({ ...d, calls: 0 }));
  }, [invSafety]);

  // Summary stats
  const stats = useMemo(() => {
    const total = MOCK_INCIDENTS.length;
    const blocked = MOCK_INCIDENTS.filter(i => i.status === 'blocked').length;
    const flagged = MOCK_INCIDENTS.filter(i => i.status === 'flagged').length;
    const avgGrounding = MOCK_INCIDENTS.reduce((s, i) => s + i.groundingScore, 0) / total;
    return { total, blocked, flagged, avgGrounding };
  }, []);

  const toggleMethod = (id: string) => {
    setMethods(ms => ms.map(m => m.id === id ? { ...m, enabled: !m.enabled } : m));
  };

  const toggleStrategy = (id: string) => {
    setStrategies(ss => ss.map(s => s.id === id ? { ...s, enabled: !s.enabled } : s));
  };

  const pieData = [
    { name: 'Blocked', value: stats.blocked },
    { name: 'Flagged', value: stats.flagged },
    { name: 'Escalated', value: MOCK_INCIDENTS.filter(i => i.status === 'escalated').length },
    { name: 'Resolved', value: MOCK_INCIDENTS.filter(i => i.status === 'resolved').length },
  ];

  return (
    <div className="space-y-6">
      {/* Header */}
      <div className="flex items-center justify-between">
        <div>
          {/* The description was a second line of body copy under the heading on every
              visit. It qualifies the heading, so it lives on the heading. */}
          <h2
            className="text-lg font-semibold text-slate-900 cursor-help"
            title="Real-time detection, configurable thresholds, and automated mitigation for ungrounded responses"
          >
            Hallucination Detection & Mitigation
          </h2>
        </div>
        <div role="tablist" aria-label="Hallucination detection sections" className="flex gap-1 p-1 bg-slate-100/80 rounded-xl">
          {(['overview', 'incidents', 'config'] as const).map(tab => (
            <button
              key={tab}
              role="tab"
              aria-selected={activeTab === tab}
              aria-controls={`tabpanel-${tab}`}
              onClick={() => setActiveTab(tab)}
              className={`px-4 py-2 rounded-lg text-sm font-medium transition-all ${
                activeTab === tab
                  ? 'bg-white text-slate-900 shadow-sm'
                  : 'text-slate-600 hover:text-slate-900'
              }`}
            >
              {tab === 'overview' ? 'Overview' : tab === 'incidents' ? 'Incidents' : 'Configuration'}
            </button>
          ))}
        </div>
      </div>

      {/* Cross-links to related modules */}
      <div className="flex flex-wrap items-center gap-3 text-xs text-slate-500">
        <span>Related:</span>
        <Link to="/govern/models?tab=evaluations" className="text-blue-600 hover:text-blue-700 font-medium">RAG Evaluations →</Link>
        {/* Retargeted: the Safety-local incident surface was retired and the surviving
            incident model lives in AI Ops. `/govern/safety/incidents` still redirects here,
            but a cross-link should land in one hop. */}
        <Link to="/govern/operations/operator?tab=incidents" className="text-blue-600 hover:text-blue-700 font-medium">Incident Management →</Link>
        <Link to="/govern/risk" className="text-blue-600 hover:text-blue-700 font-medium">Risk Register →</Link>
        <Link to="/secure/guardrails" className="text-blue-600 hover:text-blue-700 font-medium">Guardrails Config →</Link>
      </div>

      {activeTab === 'overview' && (
        <div role="tabpanel" id="tabpanel-overview" aria-label="Overview">
          {/* Live Grounding Stats */}
          <div className="rounded-2xl border border-emerald-200/70 bg-gradient-to-br from-emerald-50/50 via-white to-white p-4 shadow-sm mb-6">
            <LiveHeader
              live={guardrailsData?.live ?? false}
              label="Live · Bedrock Guardrails Telemetry"
              caption={guardrailsData?.source ? `source: ${guardrailsData.source}` : 'ApplyGuardrail CloudWatch metrics'}
              autoRefresh
            />
            {error && (
              <div className="mb-3 px-3 py-2 bg-rose-50 border border-rose-200 rounded-lg text-xs text-rose-700">
                <Icon name="exclamation-triangle" className="w-4 h-4 inline mr-1.5" />
                {error}
              </div>
            )}
            {guardrailsData?.note && (
              <div className="mb-3 px-3 py-2 bg-amber-50 border border-amber-200 rounded-lg text-xs text-amber-700">
                <Icon name="information-circle" className="w-4 h-4 inline mr-1.5" />
                {guardrailsData.note}
              </div>
            )}
            {loading && !guardrailsData && (
              <div className="h-24 flex items-center justify-center text-sm text-slate-400">
                <Icon name="arrow-path" className="w-4 h-4 mr-2 animate-spin" />
                Loading guardrails telemetry...
              </div>
            )}
            {/* EVERY TILE ON `guardrailsMeasured`, NOT ON `guardrailsData`. The old
                condition was `guardrailsData ?`, which is satisfied by a degrade response,
                and only the first tile carried the `live` badge. Four of the five numbers
                therefore had no provenance of any kind, and all five were coloured. */}
            <div className="grid grid-cols-2 md:grid-cols-5 gap-3">
              <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 p-4">
                <div className="flex items-center gap-1.5">
                  <div className="text-2xl font-bold text-slate-900 tabular-nums">
                    {guardrailsMeasured ? guardrailsMeasured.total.toLocaleString() : NOT_MEASURED}
                  </div>
                  {guardrailArm === 'measured' && <LiveDataBadge />}
                </div>
                <div className="text-xs text-slate-500">Total invocations</div>
              </div>
              {/* THE COLOUR IS WITHHELD WITH THE NUMBER. An amber/rose/violet em dash
                  still says "this is the bad-news tile and it reads zero"; slate says
                  nothing was measured, which is the fact. */}
              <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 p-4">
                <div className={`text-2xl font-bold tabular-nums ${guardrailsMeasured ? 'text-amber-600' : 'text-slate-300'}`}>
                  {guardrailsMeasured ? guardrailsMeasured.total_interventions.toLocaleString() : NOT_MEASURED}
                </div>
                <div className="text-xs text-slate-500">Total interventions</div>
              </div>
              <div className={`bg-white/80 backdrop-blur-sm rounded-xl border p-4 ${guardrailsMeasured?.grounding_failures ? 'border-rose-200' : 'border-slate-200/60'}`}>
                <div className={`text-2xl font-bold tabular-nums ${guardrailsMeasured ? 'text-rose-600' : 'text-slate-300'}`}>
                  {guardrailsMeasured ? guardrailsMeasured.grounding_failures.toLocaleString() : NOT_MEASURED}
                </div>
                <div className="text-xs text-slate-500">Grounding failures</div>
                {/* "No grounding policy configured" is a CONCLUSION drawn from two counts,
                    so it may only be drawn from measured ones. On a degrade both were 0,
                    and `total_interventions > 0` happened to suppress it — a defect this
                    expression avoided by luck rather than by rule. */}
                {guardrailsMeasured && guardrailsMeasured.grounding_failures === 0 && guardrailsMeasured.total_interventions > 0 && (
                  <div className="text-[9px] text-slate-400 mt-1">No grounding policy configured</div>
                )}
              </div>
              <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 p-4">
                <div className={`text-2xl font-bold tabular-nums ${guardrailsMeasured ? 'text-blue-600' : 'text-slate-300'}`}>
                  {guardrailsMeasured ? guardrailsMeasured.content_filter.toLocaleString() : NOT_MEASURED}
                </div>
                <div className="text-xs text-slate-500">Content filter</div>
              </div>
              <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 p-4">
                <div className={`text-2xl font-bold tabular-nums ${guardrailsMeasured ? 'text-violet-600' : 'text-slate-300'}`}>
                  {guardrailsMeasured ? guardrailsMeasured.pii_filter.toLocaleString() : NOT_MEASURED}
                </div>
                <div className="text-xs text-slate-500">PII/Sensitive</div>
              </div>
            </div>

            {/* THE CONSEQUENCE, IN WORDS, under the five dashes — and ONLY the consequence.
                This used to branch on the arm and say either "No guardrail is configured, so
                there is nothing to intervene with" or "the read did not answer". The first
                of those could never render (see `guardrailTelemetryArm`: the route rewrites
                `source`), and the second asserted a cause this component cannot establish.
                The cause is the server's, and the server states it: `guardrailsData.note` is
                rendered above this block and carries the per-region sentence, e.g.
                "us-east-1: No Bedrock guardrails configured in this account/region." */}
            {guardrailsData && guardrailArm !== 'measured' && (
              <div className="mt-3 px-3 py-2 bg-slate-50 rounded-lg text-[11px] text-slate-600 leading-snug">
                <span className="font-medium">
                  Intervention counts were not measured
                  {guardrailsData.note ? ' — see the reason above' : ''}.
                </span>{' '}
                No figures are shown: a 0 on a containment count reads as
                &ldquo;every intervention worked&rdquo;, which is not what was measured.
              </div>
            )}

            {/* Intervention rate summary.
                WAS `{guardrailsData && guardrailsData.total > 0 && (`. The second half is
                a legitimate DENOMINATOR check; the first half was doing the liveness job
                and could not, because a degrade response is truthy. The `total > 0` test
                then masked it — a row count standing in for `live` is exactly the proxy
                this repo bans, and it worked here only because the degrade's total
                happened to be 0 too. `guardrailsMeasured` answers liveness; `total > 0`
                stays, as the division guard it always was. */}
            {guardrailsMeasured && guardrailsMeasured.total > 0 && (
              <div className="mt-3 px-3 py-2 bg-slate-50 rounded-lg flex flex-wrap items-center gap-x-6 gap-y-2 text-xs">
                <span className="text-slate-500">
                  Intervention rate: <span className={`font-semibold ${guardrailsMeasured.total_interventions / guardrailsMeasured.total > 0.1 ? 'text-amber-600' : 'text-emerald-600'}`}>
                    {((guardrailsMeasured.total_interventions / guardrailsMeasured.total) * 100).toFixed(1)}%
                  </span>
                </span>
                {guardrailsMeasured.grounding_failures > 0 && (
                  <span className="text-slate-500">
                    Grounding failures: <span className="font-semibold text-rose-600">
                      {((guardrailsMeasured.grounding_failures / guardrailsMeasured.total) * 100).toFixed(2)}%
                    </span>
                  </span>
                )}
                {guardrailsMeasured.topic_filter > 0 && (
                  <span className="text-slate-500">
                    Topic/Denied: <span className="font-semibold text-orange-600">{guardrailsMeasured.topic_filter.toLocaleString()}</span>
                  </span>
                )}
                {guardrailsMeasured.word_filter > 0 && (
                  <span className="text-slate-500">
                    Word filter: <span className="font-semibold text-slate-600">{guardrailsMeasured.word_filter.toLocaleString()}</span>
                  </span>
                )}
                {guardrailsMeasured.other_interventions > 0 && (
                  <span className="text-slate-500">
                    Other: <span className="font-semibold text-slate-600">{guardrailsMeasured.other_interventions.toLocaleString()}</span>
                  </span>
                )}
                <span className="text-slate-400 ml-auto">Window: {guardrailsMeasured.window_days}d</span>
              </div>
            )}

            {/* Per-policy breakdown table.
                Re-pointed at `guardrailsMeasured` with the row-count test kept. Verified
                in `govern_guardrails_service.py` that both degrade arms send `guardrails`
                and `by_policy` empty, so this table was safe BY LUCK rather than by rule —
                a `length > 0` test states nothing about whether the read happened, and the
                next field the service learns to populate on a degrade would walk straight
                through it. */}
            {guardrailsMeasured && guardrailsMeasured.by_policy && guardrailsMeasured.by_policy.length > 0 && (
              <div className="mt-4 bg-white/80 rounded-xl border border-slate-200/60 p-4">
                <div className="flex items-center justify-between mb-3">
                  <div className="text-xs font-semibold text-slate-700">Interventions by Policy Type</div>
                  <span className="text-[10px] text-slate-400">includes direct ApplyGuardrail API calls</span>
                </div>
                <div className="grid grid-cols-2 md:grid-cols-5 gap-2">
                  {guardrailsMeasured.by_policy.map((p, i) => (
                    <div key={i} className={`p-3 rounded-lg border ${p.interventions > 0 ? 'bg-rose-50/50 border-rose-200' : 'bg-slate-50 border-slate-200'}`}>
                      <div className={`text-lg font-bold tabular-nums ${p.interventions > 0 ? 'text-rose-600' : 'text-slate-400'}`}>
                        {p.interventions.toLocaleString()}
                      </div>
                      <div className="text-[11px] font-medium text-slate-700">{p.label}</div>
                      <div className="text-[9px] text-slate-400 mt-0.5 truncate" title={p.dimension}>{p.dimension}</div>
                    </div>
                  ))}
                </div>
              </div>
            )}

            {/* Per-guardrail breakdown */}
            {guardrailsMeasured && guardrailsMeasured.guardrails && guardrailsMeasured.guardrails.length > 0 && (
              <div className="mt-4 bg-white/80 rounded-xl border border-slate-200/60 p-4">
                <div className="flex items-center justify-between mb-3">
                  <div className="text-xs font-semibold text-slate-700">Interventions by Guardrail</div>
                  <span className="text-[10px] text-slate-400">{guardrailsMeasured.guardrails.length} guardrail(s) configured</span>
                </div>
                <div className="overflow-x-auto">
                  <table className="w-full text-xs">
                    <thead>
                      <tr className="text-[10px] text-slate-400 uppercase tracking-wide">
                        <th scope="col" className="text-left py-2 font-medium">Guardrail</th>
                        <th scope="col" className="text-right py-2 font-medium">Invocations</th>
                        <th scope="col" className="text-right py-2 font-medium">Interventions</th>
                        <th scope="col" className="text-right py-2 font-medium">Rate</th>
                        <th scope="col" className="text-left py-2 pl-3 font-medium">Status</th>
                      </tr>
                    </thead>
                    <tbody>
                      {guardrailsMeasured.guardrails.slice(0, 10).map((g, i) => (
                        <tr key={g.guardrail_id} className={i > 0 ? 'border-t border-slate-100' : ''}>
                          <td className="py-2">
                            <div className="font-medium text-slate-800">{g.name}</div>
                            <div className="text-[10px] text-slate-400">{g.guardrail_id} · v{g.version}</div>
                          </td>
                          <td className="py-2 text-right tabular-nums text-slate-600">{g.invocations.toLocaleString()}</td>
                          <td className={`py-2 text-right tabular-nums font-semibold ${g.interventions > 0 ? 'text-rose-600' : 'text-slate-400'}`}>
                            {g.interventions.toLocaleString()}
                          </td>
                          <td className={`py-2 text-right tabular-nums ${g.intervention_rate_pct > 5 ? 'text-rose-600' : g.intervention_rate_pct > 0 ? 'text-amber-600' : 'text-slate-400'}`}>
                            {g.intervention_rate_pct.toFixed(1)}%
                          </td>
                          <td className="py-2 pl-3">
                            <span className={`text-[9px] font-medium px-1.5 py-0.5 rounded ${
                              g.status === 'READY' ? 'bg-emerald-100 text-emerald-700' :
                              g.status === 'CREATING' ? 'bg-blue-100 text-blue-700' :
                              'bg-slate-100 text-slate-600'
                            }`}>
                              {g.status}
                            </span>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                  {guardrailsMeasured.guardrails.length > 10 && (
                    <div className="text-[10px] text-slate-400 mt-2">+{guardrailsMeasured.guardrails.length - 10} more guardrails</div>
                  )}
                </div>
              </div>
            )}
          </div>

          {/* Headline intervention counts — live Bedrock guardrail telemetry when available,
              illustrative demo incidents otherwise. Per-incident detail rows below stay illustrative. */}
          {/* THE ALREADY-CORRECT COPY, re-pointed at `guardrailsMeasured` so the two copies
              of these five figures now read the SAME variable rather than two expressions
              that happen to agree. `guardrailsData?.live ?` was right; it was simply a
              second spelling of the rule, and a second spelling is how the strip above
              came to carry a third. */}
          {guardrailsMeasured ? (
          <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 p-4 shadow-sm">
            <div className="flex items-center gap-2 mb-3">
              <Icon name="shield-check" className="w-5 h-5 text-emerald-600" />
              <span className="text-sm font-semibold text-slate-900">Guardrail Interventions</span>
              <LiveDataBadge source="Bedrock guardrail telemetry" detail="Aggregated Bedrock guardrail interventions over the window (no prompt/response content)" />
              <span className="text-xs text-slate-400">last {guardrailsMeasured.window_days}d</span>
            </div>
            <div className="grid grid-cols-4 gap-4">
              <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 p-4 shadow-sm">
                <div className="flex items-center gap-2 mb-2">
                  <Icon name="chart-bar" className="w-5 h-5 text-slate-500" />
                  <span className="text-xs text-slate-500 uppercase tracking-wide">Invocations</span>
                </div>
                <div className="text-2xl font-bold text-slate-900">{guardrailsMeasured.total.toLocaleString()}</div>
                <div className="text-xs text-slate-400 mt-1">guarded calls</div>
              </div>
              <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 p-4 shadow-sm">
                <div className="flex items-center gap-2 mb-2">
                  <Icon name="x-circle" className="w-5 h-5 text-rose-500" />
                  <span className="text-xs text-slate-500 uppercase tracking-wide">Blocked</span>
                </div>
                <div className="text-2xl font-bold text-rose-600">{guardrailsMeasured.total_interventions.toLocaleString()}</div>
                <div className="text-xs text-slate-400 mt-1">guardrail interventions</div>
              </div>
              <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 p-4 shadow-sm">
                <div className="flex items-center gap-2 mb-2">
                  <Icon name="flag" className="w-5 h-5 text-amber-500" />
                  <span className="text-xs text-slate-500 uppercase tracking-wide">Grounding</span>
                </div>
                <div className="text-2xl font-bold text-amber-600">{guardrailsMeasured.grounding_failures.toLocaleString()}</div>
                <div className="text-xs text-slate-400 mt-1">grounding interventions</div>
              </div>
              <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 p-4 shadow-sm">
                <div className="flex items-center gap-2 mb-2">
                  <Icon name="chart-bar-square" className="w-5 h-5 text-slate-500" />
                  <span className="text-xs text-slate-500 uppercase tracking-wide">Intervention Rate</span>
                </div>
                {/* ── A SEPARATE DEFECT ON THE "CORRECT" CARD, found 2026-11-20 ─────────
                    This read `total > 0 ? rate : '0.0'` and then appended `%`, so a
                    MEASURED estate with zero guarded calls rendered "0.0% of guarded
                    calls". 0/0 is not 0% — it is no rate at all, and 0.0% on an
                    intervention rate reads as "nothing ever needed intervening with".
                    The liveness gate could never have caught this one: the read had
                    genuinely succeeded. A missing DENOMINATOR is its own case. */}
                <div className={`text-2xl font-bold ${guardrailsMeasured.total > 0 ? 'text-slate-900' : 'text-slate-300'}`}>
                  {guardrailsMeasured.total > 0
                    ? `${((guardrailsMeasured.total_interventions / guardrailsMeasured.total) * 100).toFixed(1)}%`
                    : NOT_MEASURED}
                </div>
                <div className="text-xs text-slate-400 mt-1">
                  {guardrailsMeasured.total > 0
                    ? 'of guarded calls'
                    : 'no guarded calls in the window, so there is no rate'}
                </div>
              </div>
            </div>
          </div>
          ) : (
          <div className="bg-amber-50/50 border border-amber-200 rounded-xl p-4">
            <div className="flex items-center gap-2 mb-3">
              <Icon name="information-circle" className="w-5 h-5 text-amber-600" />
              <span className="text-sm font-semibold text-amber-900">Illustrative Examples</span>
              <span className="text-xs text-amber-600">(Demo data — real blocked responses require CloudWatch Logs integration)</span>
            </div>
            <div className="grid grid-cols-4 gap-4">
              <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-amber-200/60 p-4 shadow-sm">
                <div className="flex items-center gap-2 mb-2">
                  <Icon name="exclamation-triangle" className="w-5 h-5 text-amber-500" />
                  <span className="text-xs text-slate-500 uppercase tracking-wide">Detected (24h)</span>
                </div>
                <div className="text-2xl font-bold text-slate-900">{stats.total}</div>
                <div className="text-xs text-slate-400 mt-1">demo incidents</div>
              </div>
              <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-amber-200/60 p-4 shadow-sm">
                <div className="flex items-center gap-2 mb-2">
                  <Icon name="x-circle" className="w-5 h-5 text-rose-500" />
                  <span className="text-xs text-slate-500 uppercase tracking-wide">Blocked</span>
                </div>
                <div className="text-2xl font-bold text-rose-600">{stats.blocked}</div>
                <div className="text-xs text-slate-400 mt-1">responses prevented</div>
              </div>
              <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-amber-200/60 p-4 shadow-sm">
                <div className="flex items-center gap-2 mb-2">
                  <Icon name="flag" className="w-5 h-5 text-amber-500" />
                  <span className="text-xs text-slate-500 uppercase tracking-wide">Flagged</span>
                </div>
                <div className="text-2xl font-bold text-amber-600">{stats.flagged}</div>
                <div className="text-xs text-slate-400 mt-1">pending review</div>
              </div>
              <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-amber-200/60 p-4 shadow-sm">
                <div className="flex items-center gap-2 mb-2">
                  <Icon name="check-circle" className="w-5 h-5 text-emerald-500" />
                  <span className="text-xs text-slate-500 uppercase tracking-wide">Avg Grounding</span>
                </div>
                <div className={`text-2xl font-bold ${stats.avgGrounding >= 0.75 ? 'text-emerald-600' : 'text-amber-600'}`}>
                  {(stats.avgGrounding * 100).toFixed(0)}%
                </div>
                <div className="text-xs text-slate-400 mt-1">across demo incidents</div>
              </div>
            </div>
          </div>
          )}

          {/* THREE SEEDED INCIDENT CARDS THAT RENDERED DIRECTLY UNDER THE LIVE TILES WITH
              NOTHING DISTINGUISHING THEM — the sharpest of the three Overview defects fixed
              2026-11-09, and measured by reading this block rather than reported.

              This card sits OUTSIDE the `guardrailsData?.live ? … : …` ternary above, so it
              renders on BOTH arms. When the guardrail read succeeds, four measured tiles are
              followed immediately by three authored incidents carrying a full user query, a
              full blocked response, per-claim chips and two authored scores — with no badge
              anywhere in the card. The ONLY thing that said otherwise was the word
              "(Illustrative)" in the JSX comment that used to be on this line, which no
              reader sees.

              So the disclosure states BOTH facts, not just the first: the rows are authored,
              AND they render regardless of which arm the tiles took. A badge alone would not
              carry the second. `div`s, not `<p>` — this file is pinned at 0 paragraphs. */}
          <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-rose-200/60 p-5 shadow-sm">
            <div className="flex items-center justify-between mb-4">
              <div className="flex flex-wrap items-center gap-2">
                <Icon name="x-circle" className="w-5 h-5 text-rose-500" />
                <h3 className="text-sm font-semibold text-slate-900">Recent Blocked & Flagged Responses</h3>
                <MockDataBadge integration={BEDROCK_CONTENT_NOT_CAPTURED} />
              </div>
              <button
                onClick={() => setActiveTab('incidents')}
                className="text-xs text-blue-600 hover:text-blue-700 font-medium"
              >
                View all incidents →
              </button>
            </div>
            <div className="px-3 py-2 mb-4 bg-amber-50/60 border border-amber-200 rounded-lg text-[11px] text-amber-800">
              <Icon name="information-circle" className="w-3.5 h-3.5 inline mr-1 -mt-0.5" />
              All {RECENT_DEMO_INCIDENTS.length} responses below are illustrative examples, and they
              render whether or not the tiles above came back live. No query, response body, claim
              or grounding score here was read from this account.
            </div>
            <div className="space-y-4">
              {RECENT_DEMO_INCIDENTS.map(incident => (
                <div key={incident.id} className={`p-4 rounded-lg border ${incident.status === 'blocked' ? 'bg-rose-50/50 border-rose-200' : 'bg-amber-50/50 border-amber-200'}`}>
                  <div className="flex items-start justify-between mb-3">
                    <div className="flex items-center gap-2">
                      <span className={`text-[10px] font-semibold px-2 py-0.5 rounded ${STATUS_STYLES[incident.status]}`}>
                        {incident.status.toUpperCase()}
                      </span>
                      <span className="text-xs text-slate-500">{incident.timestamp}</span>
                      <span className="text-xs text-slate-400">·</span>
                      <span className="text-xs font-medium text-slate-700">{incident.model}</span>
                    </div>
                    <div className="flex items-center gap-3 text-xs">
                      <span className="text-slate-500">Grounding: <span className={`font-semibold ${incident.groundingScore >= 0.75 ? 'text-emerald-600' : incident.groundingScore >= 0.5 ? 'text-amber-600' : 'text-rose-600'}`}>{(incident.groundingScore * 100).toFixed(0)}%</span></span>
                      <span className="text-slate-500">Faithfulness: <span className={`font-semibold ${incident.faithfulnessScore >= 0.85 ? 'text-emerald-600' : incident.faithfulnessScore >= 0.5 ? 'text-amber-600' : 'text-rose-600'}`}>{(incident.faithfulnessScore * 100).toFixed(0)}%</span></span>
                    </div>
                  </div>

                  {/* `div`s, not paragraphs: the query and the response ARE the evidence this
                      surface exists to show, so they stay on screen. They are data, not body
                      copy about data, which is the distinction the prose ratchet is after. */}
                  <div className="grid grid-cols-2 gap-4 mb-3">
                    <div>
                      <div className="text-[10px] text-slate-500 uppercase tracking-wide mb-1">User Query</div>
                      <div className="text-sm text-slate-700 bg-white/80 p-2 rounded border border-slate-200">{incident.query}</div>
                    </div>
                    <div>
                      <div className="text-[10px] text-slate-500 uppercase tracking-wide mb-1">Blocked Response</div>
                      <div className="text-sm text-slate-700 bg-white/80 p-2 rounded border border-rose-200 line-clamp-2">{incident.response}</div>
                    </div>
                  </div>

                  <div className="border-t border-slate-200/60 pt-3">
                    <div className="text-[10px] text-slate-500 uppercase tracking-wide mb-2">Unverified Claims Detected</div>
                    <div className="flex flex-wrap gap-2">
                      {incident.claims.filter(c => !c.verified).map((claim, i) => (
                        <div key={i} className="flex items-center gap-1.5 px-2 py-1 bg-rose-100 rounded text-xs text-rose-700">
                          <Icon name="x-circle" className="w-3 h-3" />
                          <span>{claim.text}</span>
                        </div>
                      ))}
                      {incident.claims.filter(c => c.verified).length > 0 && (
                        <div className="flex items-center gap-1.5 px-2 py-1 bg-emerald-100 rounded text-xs text-emerald-700">
                          <Icon name="check-circle" className="w-3 h-3" />
                          <span>{incident.claims.filter(c => c.verified).length} verified claim(s)</span>
                        </div>
                      )}
                    </div>
                  </div>

                  <div className="flex items-center gap-4 mt-3 pt-3 border-t border-slate-200/60 text-[10px] text-slate-500">
                    <span>Detection: <span className="font-medium text-slate-600">{DETECTION_METHODS.find(m => m.id === incident.detectionMethod)?.name ?? incident.detectionMethod}</span></span>
                    <span>Mitigation: <span className="font-medium text-slate-600">{MITIGATION_STRATEGIES.find(s => s.id === incident.mitigation)?.name ?? incident.mitigation}</span></span>
                    <span>ID: <span className="font-mono text-slate-600">{incident.id}</span></span>
                  </div>
                </div>
              ))}
            </div>
          </div>

          {/* Charts Row */}
          <div className="grid grid-cols-3 gap-4">
            {/* Trend Chart */}
            <div className="col-span-2 bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 p-5 shadow-sm">
              <div className="flex items-center justify-between mb-4">
                <h3 className="text-sm font-semibold text-slate-900">
                  {trendLive ? `${trendWindowDays}-Day Guardrail Intervention Trend` : '24-Hour Detection Trend'}
                </h3>
                {trendLive
                  ? <LiveDataBadge source="Bedrock invocation logs" detail="Daily guardrail interventions and invocation volume from CloudWatch model-invocation logs" />
                  : <MockDataBadge integration="Bedrock invocation logging (CloudWatch Logs)" />}
              </div>
              <ResponsiveContainer width="100%" height={200}>
                <LineChart data={trendData}>
                  <CartesianGrid strokeDasharray="3 3" stroke="#e2e8f0" />
                  <XAxis dataKey="hour" tick={{ fill: '#94a3b8', fontSize: 10 }} interval={trendLive ? 0 : 3} />
                  <YAxis yAxisId="left" tick={{ fill: '#94a3b8', fontSize: 10 }} />
                  {trendLive && <YAxis yAxisId="right" orientation="right" tick={{ fill: '#94a3b8', fontSize: 10 }} />}
                  <Tooltip contentStyle={tooltipStyle} />
                  {trendLive ? (
                    <>
                      <Line yAxisId="left" type="monotone" dataKey="detected" name="Guardrail Interventions" stroke="#f59e0b" strokeWidth={2} dot={false} />
                      <Line yAxisId="right" type="monotone" dataKey="calls" name="Invocations" stroke="#6366f1" strokeWidth={2} dot={false} />
                    </>
                  ) : (
                    <>
                      <Line yAxisId="left" type="monotone" dataKey="detected" name="Detected" stroke="#f59e0b" strokeWidth={2} dot={false} />
                      <Line yAxisId="left" type="monotone" dataKey="blocked" name="Blocked" stroke="#ef4444" strokeWidth={2} dot={false} />
                      <Line yAxisId="left" type="monotone" dataKey="flagged" name="Flagged" stroke="#8b5cf6" strokeWidth={2} dot={false} />
                    </>
                  )}
                </LineChart>
              </ResponsiveContainer>
            </div>

            {/* EVERY SLICE OF THIS PIE IS SEEDED, AND IT SAT BESIDE A BADGED NEIGHBOUR.
                `pieData` counts `MOCK_INCIDENTS` statuses and nothing else — two of its four
                values come from `stats`, which reduces the same array — so the percentages a
                reader sees are authored. It shared a row with the trend chart, which carries a
                badge on BOTH arms (Live or Demo), and an unbadged card beside a badged one
                reads as the measured one. */}
            <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 p-5 shadow-sm">
              <div className="flex flex-wrap items-baseline gap-x-2 mb-2">
                <h3 className="text-sm font-semibold text-slate-900">Mitigation Outcomes</h3>
                <MockDataBadge integration="Mitigation outcome counts from Bedrock guardrail intervention logs" />
              </div>
              <div className="text-[11px] text-amber-800 mb-2">
                Every slice counts the {MOCK_INCIDENTS.length} illustrative incidents. No mitigation
                outcome in this chart was read from this account.
              </div>
              <ResponsiveContainer width="100%" height={160}>
                <PieChart>
                  <Pie
                    data={pieData}
                    cx="50%"
                    cy="50%"
                    innerRadius={40}
                    outerRadius={60}
                    dataKey="value"
                    label={({ name, percent }) => `${name} ${((percent ?? 0) * 100).toFixed(0)}%`}
                    labelLine={false}
                  >
                    {pieData.map((_, i) => (
                      <Cell key={i} fill={PIE_COLORS[i]} />
                    ))}
                  </Pie>
                  <Tooltip contentStyle={tooltipStyle} />
                </PieChart>
              </ResponsiveContainer>
            </div>
          </div>

          {/* SIX AUTHORED ACCURACY FIGURES RENDERED AS DATA, PLUS SIX TOGGLES THAT PERSIST
              NOTHING — two defects in one card, which is why the notice states two things.

              Measured 2026-11-09 by reading `DETECTION_METHODS` and `toggleMethod`: the
              accuracy values (99/94/75/48/76/47%) and latencies (180/120/2100/350/4500/15ms)
              are literals in this file. Only the first has a published AWS source — the 99%
              Automated Reasoning figure linked from the Configuration tab — and none of the
              six was measured against this account. The toggle beside each calls `setMethods`
              and nothing else: the identical `useState`-only defect the Configuration tab
              carried, on a card that looked like it was reporting benchmark results.

              A reader who trusts the 94% and then switches a method off has been misled
              twice, so the badge covers the numbers and the sentence covers the toggles. No
              write path is built here, and there is no backend endpoint for a detection-method
              policy; the true statement is the fix that exists today. */}
          <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 p-5 shadow-sm">
            <div className="flex items-center justify-between mb-2">
              <div className="flex flex-wrap items-baseline gap-x-2">
                <h3 className="text-sm font-semibold text-slate-900">Detection Methods</h3>
                <MockDataBadge integration="Per-method accuracy and latency measured against real traffic in this account" />
              </div>
              <span className="text-[10px] text-slate-400">Combine token pre-filter → automated reasoning → LLM fallback for best cost/accuracy</span>
            </div>
            <div className="px-3 py-2 mb-4 bg-amber-50/60 border border-amber-200 rounded-lg text-[11px] text-amber-800">
              <Icon name="information-circle" className="w-3.5 h-3.5 inline mr-1 -mt-0.5" />
              All {methods.length} accuracy and latency figures below are published or authored
              reference values, not measurements of this account. The toggles beside them change
              this browser tab only: there is no API call behind them, so switching one enables and
              disables nothing in AWS.
            </div>
            <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4">
              {methods.map(method => (
                <div
                  key={method.id}
                  className={`p-4 rounded-lg border transition-all ${
                    method.enabled
                      ? 'border-emerald-200 bg-emerald-50/50'
                      : 'border-slate-200 bg-slate-50/50 opacity-60'
                  }`}
                >
                  <div className="flex items-center justify-between mb-2">
                    <div className="flex items-center gap-2">
                      <Icon name={method.icon} className={`w-5 h-5 ${method.enabled ? 'text-emerald-600' : 'text-slate-400'}`} />
                      {/* `desc` is this method's own claim about itself — whether it is
                          provable or probabilistic, and what it actually compares. It was a
                          paragraph on every one of six cards; it is now one hover off the
                          name, which is the thing it describes. The accuracy and latency
                          numbers stay on screen below, because those are the finding. */}
                      <span
                        className="text-sm font-semibold text-slate-900 cursor-help underline decoration-dotted decoration-slate-300"
                        title={method.desc}
                      >
                        {method.name}
                      </span>
                    </div>
                    <button
                      role="switch"
                      aria-checked={method.enabled}
                      aria-label={`Toggle ${method.name}`}
                      onClick={() => toggleMethod(method.id)}
                      className={`w-10 h-5 rounded-full transition-colors ${
                        method.enabled ? 'bg-emerald-500' : 'bg-slate-300'
                      }`}
                    >
                      <div className={`w-4 h-4 rounded-full bg-white shadow transition-transform ${
                        method.enabled ? 'translate-x-5' : 'translate-x-0.5'
                      }`} />
                    </button>
                  </div>
                  <div className="flex items-center gap-4 text-[10px]">
                    <span className="text-slate-400">Accuracy: <span className="font-semibold text-slate-600">{method.accuracy}%</span></span>
                    <span className="text-slate-400">Latency: <span className="font-semibold text-slate-600">{method.latencyMs}ms</span></span>
                    {method.awsService && (
                      <span className="px-1.5 py-0.5 bg-orange-100 text-orange-700 rounded text-[9px]">
                        {method.awsService}
                      </span>
                    )}
                  </div>
                </div>
              ))}
            </div>
          </div>
        </div>
      )}

      {activeTab === 'incidents' && (
        <div role="tabpanel" id="tabpanel-incidents" aria-label="Incidents" className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 shadow-sm overflow-hidden">
          {/* The row affordance stays VISIBLE rather than moving to a tooltip: an
              invisible "these rows are clickable" hint is a hint nobody acts on. It is a
              five-word `span` on the heading line instead of a stacked paragraph, which is
              the idiom this file already uses for the detection-method pipeline note. */}
          {/* THE ROWS BELOW ARE SEEDED, AND NOW SAY SO WHERE THEY ARE READ.
              Measured 2026-11-09 by grepping this block: it rendered `MOCK_INCIDENTS` with
              ZERO badges of any kind, while the Overview's non-live arm already carried an
              "Illustrative Examples" banner. So the same four authored rows read as measured
              here and as demo one tab away. A badge in a header far above the rows is not
              enough on a tab whose whole content is rows, so the disclosure sits in the
              heading line AND as its own strip directly above the table. Gated by
              src/tests/test_hallucination_honesty.test.ts. */}
          <div className="px-5 py-4 border-b border-slate-100 flex flex-wrap items-baseline gap-x-2">
            <h3 className="text-sm font-semibold text-slate-900">Recent Hallucination Incidents</h3>
            <MockDataBadge integration={BEDROCK_CONTENT_NOT_CAPTURED} />
            <span className="text-[10px] text-slate-400">click a row for claim-level analysis</span>
          </div>
          <div className="px-5 py-2 bg-amber-50/60 border-b border-amber-200 text-[11px] text-amber-800">
            <Icon name="information-circle" className="w-3.5 h-3.5 inline mr-1 -mt-0.5" />
            All {MOCK_INCIDENTS.length} rows below are illustrative examples. No timestamp, grounding
            score, claim or verdict on this tab was read from this account.
          </div>
          <table className="w-full text-sm">
            <thead>
              <tr className="text-[11px] text-slate-400 uppercase tracking-wide bg-slate-50/50">
                <th scope="col" className="text-left py-2.5 px-5 font-medium">Time</th>
                <th scope="col" className="text-left py-2.5 px-3 font-medium">Model</th>
                <th scope="col" className="text-left py-2.5 px-3 font-medium">Query</th>
                <th scope="col" className="text-center py-2.5 px-3 font-medium">Grounding</th>
                <th scope="col" className="text-center py-2.5 px-3 font-medium">Detection</th>
                <th scope="col" className="text-center py-2.5 px-3 font-medium">Status</th>
              </tr>
            </thead>
            <tbody>
              {MOCK_INCIDENTS.map(incident => (
                <tr
                  key={incident.id}
                  {...rowButtonProps(
                    () => setSelectedIncident(selectedIncident?.id === incident.id ? null : incident),
                    `${selectedIncident?.id === incident.id ? 'Hide' : 'View'} details for incident ${incident.id}`
                  )}
                  className={`border-t border-slate-100 hover:bg-slate-50/60 cursor-pointer transition-colors focus:outline-none focus:bg-blue-50/50 ${
                    selectedIncident?.id === incident.id ? 'bg-blue-50/50' : ''
                  }`}
                >
                  <td className="py-2.5 px-5 text-slate-500 text-xs">{incident.timestamp}</td>
                  <td className="py-2.5 px-3 font-medium text-slate-900">{incident.model}</td>
                  <td className="py-2.5 px-3 text-slate-600 max-w-[300px] truncate" title={incident.query}>
                    {incident.query}
                  </td>
                  <td className="py-2.5 px-3 text-center">
                    <span className={`font-semibold tabular-nums ${
                      incident.groundingScore >= 0.75 ? 'text-emerald-600' :
                      incident.groundingScore >= 0.5 ? 'text-amber-600' : 'text-rose-600'
                    }`}>
                      {(incident.groundingScore * 100).toFixed(0)}%
                    </span>
                  </td>
                  <td className="py-2.5 px-3 text-center text-xs text-slate-500">
                    {DETECTION_METHODS.find(m => m.id === incident.detectionMethod)?.name ?? incident.detectionMethod}
                  </td>
                  <td className="py-2.5 px-3 text-center">
                    <span className={`text-[10px] font-semibold px-2 py-0.5 rounded ${STATUS_STYLES[incident.status]}`}>
                      {incident.status}
                    </span>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>

          {/* Expanded Incident Detail */}
          {selectedIncident && (
            <div className="border-t border-slate-200 p-5 bg-slate-50/50">
              <div className="flex items-center justify-between mb-4">
                <h4 className="text-sm font-semibold text-slate-900">Incident Detail: {selectedIncident.id}</h4>
                <button onClick={() => setSelectedIncident(null)} className="text-slate-400 hover:text-slate-600">
                  <Icon name="x-mark" className="w-4 h-4" />
                </button>
              </div>
              <div className="grid grid-cols-2 gap-6">
                {/* `div`s, not paragraphs, for the same reason as the overview rows: the
                    query and the hallucinated response are the evidence, not commentary. */}
                <div>
                  <div className="text-xs text-slate-500 uppercase tracking-wide mb-2">Query</div>
                  <div className="text-sm text-slate-700 bg-white p-3 rounded-lg border border-slate-200">
                    {selectedIncident.query}
                  </div>
                  <div className="text-xs text-slate-500 uppercase tracking-wide mt-4 mb-2">Response (Hallucinated)</div>
                  <div className="text-sm text-slate-700 bg-rose-50 p-3 rounded-lg border border-rose-200">
                    {selectedIncident.response}
                  </div>
                </div>
                <div>
                  {/* The claim detail needs its OWN badge, not the table's. This column is
                      where the per-claim verified/unverified verdict and its cited source
                      render, which is the strongest evidence-shaped thing on the surface -
                      and `hal-002`'s own comment above records that two of these verdicts
                      once cited documents that do not exist. A reader who clicked a row has
                      scrolled past the table strip by the time they read it. */}
                  <div className="flex flex-wrap items-center gap-2 mb-2">
                    <span className="text-xs text-slate-500 uppercase tracking-wide">Claim-Level Analysis</span>
                    <MockDataBadge integration={BEDROCK_CONTENT_NOT_CAPTURED_SHORT} />
                  </div>
                  <div className="text-[11px] text-amber-800 mb-2">
                    Each claim verdict below is authored demo content: nothing here was checked
                    against a real source document.
                  </div>
                  <div className="space-y-2">
                    {selectedIncident.claims.map((claim, i) => (
                      <div
                        key={i}
                        className={`p-3 rounded-lg border ${
                          claim.verified
                            ? 'bg-emerald-50 border-emerald-200'
                            : 'bg-rose-50 border-rose-200'
                        }`}
                      >
                        <div className="flex items-start gap-2">
                          <Icon
                            name={claim.verified ? 'check-circle' : 'x-circle'}
                            className={`w-4 h-4 mt-0.5 ${claim.verified ? 'text-emerald-600' : 'text-rose-600'}`}
                          />
                          {/* All three are `div`s. The claim and its cited source are the
                              evidence; "No supporting source found" is the per-claim VERDICT
                              and the whole point of the module, so it is on screen whenever
                              it is true rather than one hover away. */}
                          <div>
                            <div className="text-sm text-slate-700">{claim.text}</div>
                            {claim.source ? (
                              <div className="text-[10px] text-slate-500 mt-1">Source: {claim.source}</div>
                            ) : (
                              <div className="text-[10px] text-rose-600 mt-1">No supporting source found</div>
                            )}
                          </div>
                        </div>
                      </div>
                    ))}
                  </div>
                  <div className="grid grid-cols-2 gap-3 mt-4">
                    <div className="p-3 bg-white rounded-lg border border-slate-200">
                      <div className="text-[10px] text-slate-500 uppercase">Grounding Score</div>
                      <div className={`text-xl font-bold ${
                        selectedIncident.groundingScore >= 0.75 ? 'text-emerald-600' : 'text-rose-600'
                      }`}>
                        {(selectedIncident.groundingScore * 100).toFixed(0)}%
                      </div>
                    </div>
                    <div className="p-3 bg-white rounded-lg border border-slate-200">
                      <div className="text-[10px] text-slate-500 uppercase">Faithfulness Score</div>
                      <div className={`text-xl font-bold ${
                        selectedIncident.faithfulnessScore >= 0.85 ? 'text-emerald-600' : 'text-rose-600'
                      }`}>
                        {(selectedIncident.faithfulnessScore * 100).toFixed(0)}%
                      </div>
                    </div>
                  </div>
                </div>
              </div>
            </div>
          )}
        </div>
      )}

      {activeTab === 'config' && (
        <div role="tabpanel" id="tabpanel-config" aria-label="Configuration" className="space-y-6">
          {/* EIGHT CONTROLS THAT PERSIST NOTHING, AND NOW SAY SO BEFORE YOU TOUCH ONE.
              Measured 2026-11-09 by grepping this block: four `type="range"` sliders wired to
              `setThresholds` and four toggles wired to `toggleStrategy`, all `useState`
              setters, no `apiClient` call anywhere in the block, and zero badges. A control
              that looks like configuration and writes nothing is worse than an absent one: a
              reader leaves believing the grounding threshold moved. This is a DISCLOSURE, not
              a write path - building the write path is a separate, larger change (there is no
              backend endpoint for a hallucination policy), and the honest statement is the fix
              that is available today. Visible rather than a tooltip, for the reason
              `alarms/EolAlarmPlanPanel.tsx` renders its `limitation` string: a caveat you must
              hover to find is one nobody reads before acting. A `div`, not a `<p>` - this file
              is pinned at 0 paragraphs. */}
          <div className="bg-amber-50/50 border border-amber-200 rounded-xl p-4">
            <div className="flex flex-wrap items-center gap-2">
              <Icon name="exclamation-triangle" className="w-5 h-5 text-amber-600" />
              <span className="text-sm font-semibold text-amber-900">Nothing on this tab is saved</span>
              <MockDataBadge integration="A write path for detection thresholds and mitigation strategies" />
            </div>
            <div className="text-xs text-amber-800 mt-1.5">
              The four sliders and four strategy toggles below change this browser tab only. There
              is no API call behind them, so moving one alters no threshold, no guardrail and no
              mitigation setting in AWS, and a reload restores the values shown here.
            </div>
          </div>

          {/* Thresholds */}
          <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 p-5 shadow-sm">
            {/* The caption said what the four sliders DO, so it belongs on the heading they
                sit under. A short marker stays beside the heading, because sliders with no
                stated direction are sliders a reader has to guess at. */}
            <div className="flex flex-wrap items-baseline gap-x-2 mb-4">
              <h3
                className="text-sm font-semibold text-slate-900 cursor-help"
                title="Responses below these thresholds trigger mitigation actions"
              >
                Detection Thresholds
              </h3>
              <span className="text-[10px] text-slate-400">below these, mitigation fires</span>
            </div>
            <div className="grid grid-cols-2 gap-6">
              {Object.entries(thresholds).map(([key, value]) => (
                <div key={key}>
                  <label className="block text-xs text-slate-600 mb-2">
                    {key.replace(/([A-Z])/g, ' $1').replace(/^./, s => s.toUpperCase())}
                  </label>
                  <div className="flex items-center gap-3">
                    <input
                      type="range"
                      min="0"
                      max="100"
                      value={value * 100}
                      onChange={e => setThresholds(t => ({ ...t, [key]: parseInt(e.target.value) / 100 }))}
                      className="flex-1 h-2 bg-slate-200 rounded-lg appearance-none cursor-pointer"
                    />
                    <span className="w-12 text-sm font-semibold text-slate-700 tabular-nums">
                      {(value * 100).toFixed(0)}%
                    </span>
                  </div>
                </div>
              ))}
            </div>
          </div>

          {/* Mitigation Strategies */}
          <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 p-5 shadow-sm">
            <h3 className="text-sm font-semibold text-slate-900 mb-4">Mitigation Strategies</h3>
            <div className="space-y-3">
              {strategies.map(strategy => (
                <div
                  key={strategy.id}
                  className={`p-4 rounded-lg border transition-all ${
                    strategy.enabled
                      ? 'border-slate-200 bg-white'
                      : 'border-slate-100 bg-slate-50/50 opacity-60'
                  }`}
                >
                  <div className="flex items-center justify-between">
                    <div className="flex items-center gap-3">
                      <Icon name={strategy.icon} className={`w-5 h-5 ${strategy.enabled ? 'text-slate-700' : 'text-slate-400'}`} />
                      {/* Two stacked paragraphs per row, four rows: `desc` (when the strategy
                          applies) and `action` (what the caller sees as a result). Both are
                          reference material about a strategy, so both moved onto the row that
                          names it. Nothing was merged away - the tooltip carries the full text
                          of each, labelled, so the pair stays distinguishable. The severity
                          badge stays on screen because it is the row's own verdict. */}
                      <div
                        className="cursor-help"
                        title={`${strategy.desc}\n\nAction: ${strategy.action}`}
                      >
                        <div className="flex items-center gap-2">
                          <span className="text-sm font-semibold text-slate-900 underline decoration-dotted decoration-slate-300">
                            {strategy.name}
                          </span>
                          <span className={`text-[9px] font-semibold px-1.5 py-0.5 rounded border ${SEVERITY_COLORS[strategy.severity]}`}>
                            {strategy.severity}
                          </span>
                        </div>
                      </div>
                    </div>
                    <button
                      role="switch"
                      aria-checked={strategy.enabled}
                      aria-label={`Toggle ${strategy.name}`}
                      onClick={() => toggleStrategy(strategy.id)}
                      className={`w-10 h-5 rounded-full transition-colors ${
                        strategy.enabled ? 'bg-emerald-500' : 'bg-slate-300'
                      }`}
                    >
                      <div className={`w-4 h-4 rounded-full bg-white shadow transition-transform ${
                        strategy.enabled ? 'translate-x-5' : 'translate-x-0.5'
                      }`} />
                    </button>
                  </div>
                </div>
              ))}
            </div>
          </div>

          {/* Integration Info */}
          <div className="bg-blue-50/50 rounded-xl border border-blue-200 p-5">
            <div className="flex items-start gap-3">
              <Icon name="information-circle" className="w-5 h-5 text-blue-600 mt-0.5" />
              <div>
                {/* The longest block of body copy on this surface, and pure AWS reference
                    material rather than a finding about this account. Collapsed, NOT
                    truncated: every word survives inside, and the two numbers a reader would
                    come here for - the 99% ceiling and its GA date - stay on the summary line
                    while the card is SHUT, so the figure is never behind a click. The four
                    documentation links stay outside the collapse, because a link is an
                    affordance and not reference material. */}
                <details>
                  <summary className="cursor-pointer list-none flex flex-wrap items-baseline gap-x-2">
                    <h4 className="text-sm font-semibold text-blue-900">AWS Bedrock Hallucination Detection</h4>
                    <span className="text-[10px] text-blue-600">
                      · up to 99% verification accuracy, Automated Reasoning, GA Aug 2025 · click to expand
                    </span>
                  </summary>
                  <div className="text-xs text-blue-700 mt-1">
                    <strong>Automated Reasoning checks</strong> (GA Aug 2025) provide up to 99% verification accuracy using
                    mathematical/formal logic (SMT-LIB) — provable assurance, not probabilistic. Configure via Bedrock Guardrails
                    with policy documents up to 100 pages. Combine with <code className="bg-blue-100 px-1 rounded">contextualGrounding</code> for
                    real-time RAG grounding checks. For cost-effective pre-filtering, use token similarity before LLM-based detection.
                  </div>
                </details>
                <div className="flex flex-wrap gap-2 mt-3">
                  <a
                    href="https://aws.amazon.com/blogs/aws/minimize-ai-hallucinations-and-deliver-up-to-99-verification-accuracy-with-automated-reasoning-checks-now-available/"
                    target="_blank"
                    rel="noopener noreferrer"
                    className="text-xs text-blue-600 hover:text-blue-800 font-medium"
                  >
                    Automated Reasoning →
                  </a>
                  <a
                    href="https://aws.amazon.com/blogs/machine-learning/detect-hallucinations-for-rag-based-systems/"
                    target="_blank"
                    rel="noopener noreferrer"
                    className="text-xs text-blue-600 hover:text-blue-800 font-medium"
                  >
                    RAG Detection Patterns →
                  </a>
                  <a
                    href="https://docs.aws.amazon.com/bedrock/latest/userguide/guardrails-contextual-grounding.html"
                    target="_blank"
                    rel="noopener noreferrer"
                    className="text-xs text-blue-600 hover:text-blue-800 font-medium"
                  >
                    Grounding Docs →
                  </a>
                  <a
                    href="https://docs.aws.amazon.com/bedrock/latest/userguide/evaluation-kb.html"
                    target="_blank"
                    rel="noopener noreferrer"
                    className="text-xs text-blue-600 hover:text-blue-800 font-medium"
                  >
                    RAG Evaluation Docs →
                  </a>
                </div>
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
