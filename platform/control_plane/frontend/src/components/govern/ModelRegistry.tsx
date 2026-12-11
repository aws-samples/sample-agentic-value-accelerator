import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { Link } from 'react-router-dom';
import { Icon, type IconName } from './icons';
import { rowButtonProps } from './a11y';
// The whole `recharts` import went with the four deleted panels: this file no longer
// draws a chart of any kind. Every series it used to plot was generated.
import { MODELS, MODEL_DETAILS } from './mockData';
import ModelDrawer from './ModelDrawer';
import ModelComparison from './ModelComparison';
import RiskScoringCalculator from './RiskScoringCalculator';
import ModelDependencyGraph from './ModelDependencyGraph';
import MRMFrameworkExplorer from './MRMFrameworkExplorer';
// The two write drawers, reused verbatim from the dossier and the change register.
import ModelDecommissionDrawer from './writes/ModelDecommissionDrawer';
import RecordModelChangeDrawer from './writes/RecordModelChangeDrawer';
import { rowActGate } from './writes/modelWriteDerive';
import { useGovernanceAggregator } from './useGovernanceAggregator';
import { MockDataBadge, LiveDataBadge, PendingDataBadge, ProvenanceBadge } from './DataSourceIndicator';
import { measuredCount, type GovernanceSourceOutcome } from './governanceSourceLiveness';
// `LiveModelInventory` went with standalone mode: it rendered only under `!embedded`,
// which was never true on the only route that mounts this component.
import { useGovernModels } from './useGovernModels';
// `isoDay` lives with the other lifecycle-date derivations in ./loop/modelLoopDerive,
// where it is value-gated. The badge below used `${m.eolDate}` raw and the loop used
// `.slice(0, 10)`; a shape-checked helper is the one of the two that cannot print the
// first ten characters of a non-date as though it were a day.
import { isoDay } from './loop/modelLoopDerive';
// The age of the cached model read, rendered only once it is worth saying. See that file
// for the measured defect: a 600s cache served a pre-write answer and it read as a failed
// approval.
import { ReadAgeNote } from './models/ReadFreshness';
import {
  governSageMakerApi,
  governModelOnboardingApi,
  type AwsModelRegistryResponse,
  type AwsModelCardsResponse,
  type AwsModelOnboardingResponse,
} from '../../api/client';
import {
  APPROVAL_CLASS,
  USAGE_CLASS,
  USAGE_FILTERS,
  USAGE_FILTER_LABEL,
  approvalCensus,
  approvalVerdict,
  correctionNote,
  inUseWithoutApproval,
  modelPopulationOrNull,
  populationLine,
  populationLive,
  qualityOutOf100,
  usageCensus,
  usageVerdict,
  type ApprovalVerdict,
  type UsageFilter,
  type UsageVerdict,
} from './modelPopulationReconcile';

const tierBg: Record<string, string> = {
  'Tier 1': 'bg-rose-50 text-rose-700 ring-rose-200',
  'Tier 2': 'bg-amber-50 text-amber-700 ring-amber-200',
  'Tier 3': 'bg-emerald-50 text-emerald-700 ring-emerald-200',
};

// `statusBg` is GONE on purpose. It keyed an emerald "Production" pill and an amber
// "Pending Review" pill off a CloudWatch invocation count — see the Usage/Approval columns
// below and modelPopulationReconcile.ts for why that was two separate lies. Usage styling
// is now USAGE_CLASS and approval styling APPROVAL_CLASS, each with a third
// not-measured arm the old two-value record could not express.

// `revalidationBg` went with the Revalidation column: it only ever coloured a status
// that came out of a five-model fixture.

// `alertSeverityStyle` and `alertTypeLabels` went with the alerts bar. They only ever
// styled severities that came out of a generator.

interface Props {
  embedded?: boolean;
}

/** The row a write drawer is open for. Id AND name, because both drawers show both. */
interface ActTarget {
  id: string;
  name: string;
}

/**
 * The two acts on an inventory row, or the reason there are none.
 *
 * REUSE, NOT A SECOND WRITE PATH. Both drawers already existed and each was mounted on
 * exactly one surface — `writes/ModelDecommissionDrawer` on the dossier, and
 * `writes/RecordModelChangeDrawer` on the change register. So acting on a model from a list
 * of 134 of them meant opening that model's dossier first. Same components here, same
 * endpoints, same plan-then-type-the-id-back confirm.
 *
 * THE GATE IS `rowActGate` AND IT IS NOT COSMETIC. This table has a fallback arm: when the
 * onboarding read fails it renders the illustrative register under a Demo badge, and those
 * row ids are mock ids. A write there would record an append-only decision against a model
 * the account does not have. The gate lives in `modelWriteDerive` as a tested value rather
 * than as a ternary here, and a blocked row says WHY instead of rendering an empty cell.
 *
 * `stopPropagation` on both buttons: the row itself is a button that opens the detail
 * drawer, so without it every act click would also open an unrelated panel behind it.
 */
function RowActs({
  row,
  onRetire,
  onRecord,
}: {
  row: { id: string; name: string; isLive: boolean };
  onRetire: (t: ActTarget) => void;
  onRecord: (t: ActTarget) => void;
}) {
  const gate = rowActGate(row);
  if (!gate.canAct) {
    return (
      <span className="text-[10px] text-slate-400 italic cursor-help" title={gate.reason ?? ''}>
        no act
      </span>
    );
  }
  const target = { id: row.id, name: row.name };
  return (
    <span className="inline-flex items-center gap-1">
      <button
        type="button"
        onClick={e => { e.stopPropagation(); onRecord(target); }}
        className="text-[10px] font-medium px-1.5 py-0.5 rounded border border-slate-200 bg-white text-slate-700 hover:bg-slate-50 transition-colors"
        title="Record a change to this model's governed state - an owner, a risk tier, a version, a migration. Opens a dry run first: nothing is written until the exact row, the table and the region are on screen. The register is append-only."
      >
        Record change
      </button>
      <button
        type="button"
        onClick={e => { e.stopPropagation(); onRetire(target); }}
        className="text-[10px] font-medium px-1.5 py-0.5 rounded border border-slate-200 bg-white text-slate-700 hover:bg-slate-50 transition-colors"
        title="Record OUR decision to retire this model. Opens a dry run first and asks for the model id to be typed back before the write control is enabled. The decision is append-only with no reinstate path, and recording it does NOT stop traffic."
      >
        Retire
      </button>
    </span>
  );
}

/**
 * The four cross-module reads the "AVA Platform Integration" panel renders.
 *
 * THE DEFECT THIS REPLACES
 * ------------------------
 * The panel carried a hand-rolled chip — a pulsing emerald dot plus the words
 * "Real-time data from Plan, Build, Secure modules" — above four tiles that each printed
 * `someArray.length`. Those arrays are the aggregator's initial `[]` whenever their call
 * rejects (`if (res.status === 'fulfilled')` simply does not run), so on a partial outage
 * the panel published a confident `0` for the dead module UNDER A REAL-TIME CLAIM, next
 * to tiles that were genuinely live. "Build has no deployments" and "the deployments
 * endpoint is down" are opposite findings and they rendered as the same pixel.
 *
 * MEASURED 2026-10-23: `GET /api/v1/deployments` returns `[]` on this account — a
 * GENUINE measured zero — so the panel had a correct `0` and an invented `0` that were
 * indistinguishable by construction.
 *
 * Each tile now reads `measuredCount(outcome, rows)`, which is `number | null`: a
 * measured zero prints `0`, an unread source prints an em dash with the endpoint and the
 * verbatim axios error. The provenance badge is the shared three-arm `ProvenanceBadge`
 * rather than a bespoke chip, and it is `live` only when ALL FOUR reads are measured —
 * `live = any(...)` over independent sources is the floor, never a completeness claim.
 */
const AVA_PANEL_SOURCE_IDS = ['useCases', 'deployments', 'guardrails', 'frontierAgents'] as const;

/** Why a source produced no measurement, in the words of whatever actually happened. */
function unreadReason(outcome: GovernanceSourceOutcome): string {
  if (outcome.error) return outcome.error;
  if (outcome.skipReason) return outcome.skipReason;
  if (outcome.transport === 'pending') return 'still reading';
  if (outcome.seeded) return 'seeded, not measured';
  return 'not measured';
}

interface AvaModuleTileProps {
  label: string;
  icon: IconName;
  iconClass: string;
  labelClass: string;
  borderClass: string;
  /** The outcome of THIS tile's own read. Never a sibling's. */
  outcome: GovernanceSourceOutcome;
  /** `null` when the source produced no measurement. `0` is a measurement. */
  count: number | null;
  /** Breakdown line. Rendered only when `count` is a measurement. */
  sub?: ReactNode;
  /** Up to three rows, already sliced. Rendered only when `count` is a measurement. */
  items?: { key: string; label: string; extra?: ReactNode }[];
}

function AvaModuleTile({
  label, icon, iconClass, labelClass, borderClass, outcome, count, sub, items = [],
}: AvaModuleTileProps) {
  const reading = outcome.transport === 'pending';
  const measured = count !== null;
  return (
    <div className={`bg-white/80 rounded-xl p-3 border ${measured ? borderClass : 'border-dashed border-slate-200'}`}>
      <div className="flex items-center gap-2 mb-2 flex-wrap">
        <Icon name={icon} className={`w-3.5 h-3.5 ${measured ? iconClass : 'text-slate-300'}`} />
        <span className={`text-[10px] font-semibold uppercase ${measured ? labelClass : 'text-slate-400'}`}>{label}</span>
        {measured
          ? <LiveDataBadge source={outcome.label} detail={`${outcome.endpoint} — measured`} />
          : reading ? <PendingDataBadge api={outcome.endpoint} /> : null}
      </div>
      {measured ? (
        <>
          <div className="text-2xl font-bold text-slate-900">{count}</div>
          {sub && <div className="text-[10px] text-slate-500 mt-1">{sub}</div>}
          <div className="mt-2 space-y-1 max-h-20 overflow-y-auto">
            {items.map(item => (
              <div key={item.key} className="text-[10px] text-slate-600 truncate" title={item.label}>
                • {item.label} {item.extra}
              </div>
            ))}
            {count > items.length && (
              <div className="text-[10px] text-slate-400">+{count - items.length} more</div>
            )}
          </div>
        </>
      ) : (
        // Slate em dash, never a zero and never green. The endpoint and the real error
        // are on screen rather than in a tooltip only, because "which read died" is the
        // one fact an operator needs and a title attribute is not discoverable.
        <div title={`${outcome.endpoint}\n${unreadReason(outcome)}`}>
          <div className="text-2xl font-bold text-slate-300">—</div>
          <div className="text-[10px] text-slate-500 mt-1">{reading ? 'reading…' : 'not measured'}</div>
          {!reading && (
            <div className="mt-2 text-[9px] text-slate-400 leading-tight break-words">
              {outcome.endpoint}
              <div className="text-slate-500">{unreadReason(outcome)}</div>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

export default function ModelRegistry({ embedded = false }: Props) {
  const [filter, setFilter] = useState<'all' | 'Tier 1' | 'Tier 2' | 'Tier 3'>('all');
  // Was `'all' | 'Production' | 'Pending Review'`. Both of those named governance states
  // that this surface never measured; the filter now selects on USAGE, which it does.
  const [usageFilter, setUsageFilter] = useState<UsageFilter>('all');
  const [search, setSearch] = useState('');
  const [openModel, setOpenModel] = useState<string | null>(null);
  const [showComparison, setShowComparison] = useState(false);
  const [showRiskCalculator, setShowRiskCalculator] = useState(false);
  const [showDependencyGraph, setShowDependencyGraph] = useState(false);
  const [showFrameworkExplorer, setShowFrameworkExplorer] = useState(false);
  /**
   * The row the act drawers are open for — `{ id, name }`, not a boolean plus a separate
   * id, so there is no state in which a drawer is open with no target or with the previous
   * row's target. Two independent slots because the two drawers are independent: a reader
   * can be mid-retirement on one model and that must not preselect the change drawer.
   */
  const [retireTarget, setRetireTarget] = useState<ActTarget | null>(null);
  const [recordTarget, setRecordTarget] = useState<ActTarget | null>(null);
  /**
   * Bumped only when a write ACTUALLY landed, which re-reads the spine so the table shows
   * the consequence. The dossier does the same thing for the same reason: a toast claiming
   * a retirement over a table that still reads "in use" is the surface disagreeing with
   * itself one row apart.
   */
  const [writeNonce, setWriteNonce] = useState(0);

  // Pull real AVA data. `sourceLiveness` carries the outcome of each of the aggregator's
  // nineteen calls, so the four cross-module tiles below can tell a measured zero from a
  // read that never answered — see the AvaModuleTile header.
  const { useCases, deployments, guardrails, frontierAgents, sourceLiveness } = useGovernanceAggregator();

  // Bedrock by-model cost, for the cost column's join. The live catalog and CloudWatch
  // runtime panels are rendered by <LiveModelInventory /> below, which does its own reads —
  // this table no longer builds its POPULATION from the catalog (see `spine`).
  const { cost } = useGovernModels(7, 3);

  // ── THE CANONICAL MODEL POPULATION ──
  //
  // THE DEFECT THIS REPLACES. Measured 2026-11-02 by driving the live UI: this tab said
  // 50 models, the Dashboard said 134, Evaluations said 33 and Operations said 5. Four
  // surfaces, four answers to "which models do we have".
  //
  // The 50 was not a measurement of anything. It was `catalog.models.slice(0, 50)` — a
  // rendering cap, published as an estate, under live badges, with no truncation language
  // anywhere on the surface. And the reason inspection never caught it: the tab's "9 in
  // production" MATCHED the Dashboard's 9 exactly, because all nine invoked models
  // happened to fall inside the first 50 catalog rows. A correct numerator over a
  // truncated denominator is the hardest kind of wrong number to see.
  //
  // The Registry now reads the same spine the Dashboard does, keyed by the backend's
  // canonical_model_id, uncapped, and publishes its denominator beside every count.
  const [spine, setSpine] = useState<AwsModelOnboardingResponse | null>(null);
  useEffect(() => {
    let cancelled = false;
    governModelOnboardingApi.get()
      .then(r => { if (!cancelled) setSpine(r); })
      // A rejected read leaves `spine` null, which the arms below treat as NOT MEASURED.
      // It must never become an empty population: "no models" and "we could not look"
      // are opposite findings.
      .catch(() => { if (!cancelled) setSpine(null); });
    return () => { cancelled = true; };
    // `writeNonce` is the dependency, not a refresh interval: the spine is re-read exactly
    // when a write landed, and never on a timer.
  }, [writeNonce]);
  const population = modelPopulationOrNull(spine);

  // Live SageMaker governance: model-package approval registry + model cards.
  // Each dataset degrades independently — a failed call leaves it null so the
  // section keeps its illustrative fallback under a Demo badge.
  const [smRegistry, setSmRegistry] = useState<AwsModelRegistryResponse | null>(null);
  const [smCards, setSmCards] = useState<AwsModelCardsResponse | null>(null);
  useEffect(() => {
    let cancelled = false;
    Promise.allSettled([
      governSageMakerApi.modelRegistry(),
      governSageMakerApi.modelCards(),
    ]).then(([reg, cards]) => {
      if (cancelled) return;
      setSmRegistry(reg.status === 'fulfilled' ? reg.value : null);
      setSmCards(cards.status === 'fulfilled' ? cards.value : null);
    });
    return () => { cancelled = true; };
  }, []);
  const smRegistryLive = !!smRegistry?.live;
  const smCardsLive = !!smCards?.live;

  /**
   * One display row per canonical model.
   *
   * IDENTITY comes from the spine and nowhere else — that is what makes this tab agree
   * with the Dashboard. Governance METADATA (tier, owner, use-case count, revalidation)
   * is still the illustrative MODELS register and is still badged Demo; it is joined ON
   * TO the canonical row rather than defining which rows exist.
   *
   * There is no `.slice()` here and there must never be one again. If this table ever
   * needs to render fewer rows than the population contains, the cap belongs in the
   * RENDER with a visible "showing N of M", never in the data.
   */
  interface RegistryRow {
    id: string;
    name: string;
    provider: string;
    /** `null` when no owner is recorded anywhere. NOT a string: see the derive. */
    owner: string | null;
    tier: string | null;
    /** Three-arm: in use / no invocations / not measured. Never an approval state. */
    usage: UsageVerdict | null;
    /** The spine's REAL approval field. Three-arm, and null is never false. */
    approval: ApprovalVerdict | null;
    evalScore: number | null;
    evalJobs: number | null;
    lifecycle: string | null;
    /**
     * `modelLifecycle.endOfLifeTime` — when the model STOPS SERVING. Raw ISO; the badge
     * renders the day part through `isoDay`.
     */
    eolDate: string | null;
    /**
     * `modelLifecycle.legacyTime` — when AWS MARKED it non-ACTIVE. Past by construction,
     * so it is provenance and never a deadline. Carried because the badge used to show
     * this date under an "end of life" label and a reader has no way to tell them apart
     * from one date alone.
     */
    legacyAt: string | null;
    inCatalog: boolean;
    useCases: number | null;
    monthlyCost: number | null;
    lastValidated: string;
    invocations: number | null;
    isLive: boolean;
  }

  const unifiedModels = useMemo<RegistryRow[]>(() => {
    const mockById = new Map(MODELS.map(m => [m.id, m]));
    const mockByNameNorm = new Map(MODELS.map(m => [m.name.toLowerCase().replace(/[^a-z0-9]/g, ''), m]));
    const costByModel = new Map((cost?.by_model ?? []).map(c => [c.model.toLowerCase(), c.amount]));

    // ARM 1 — the canonical population.
    if (spine && population) {
      return population.rows.map((r) => {
        const normName = r.display_name.toLowerCase().replace(/[^a-z0-9]/g, '');
        const mockMatch = mockById.get(r.model_id) ?? mockByNameNorm.get(normName);
        const modelCost = costByModel.get(r.model_id.toLowerCase());
        return {
          id: r.model_id,
          name: r.display_name,
          // Em dash, not 'Unknown' and not a guess: some spine rows are inference
          // profiles or delisted models that publish no provider.
          provider: r.provider ?? '—',
          // `null`, not 'Unassigned'. THE COMMENT FIVE LINES BELOW THIS ONE ALREADY
          // EXPLAINED WHY, for `tier`, and this line did the opposite anyway -- the same
          // file getting the same rule right and wrong within six lines, which is the
          // clearest argument available for why these defaults need a type that forbids
          // them rather than a convention.
          //
          // 'Unassigned' is a MEASURED NEGATIVE: it says we looked and nobody owns this
          // model. Nothing on this account records model ownership -- not the spine row,
          // not `ModelStateSnapshot`, not the catalog -- so the honest answer is that it
          // was never measured. The two read identically to an operator deciding who to
          // ask about a model, and only one of them is true.
          owner: mockMatch?.owner ?? null,
          // null, not 'Tier 3'. Only the handful of models with a seeded MODELS match
          // carry a governance tier. Defaulting the rest to Tier 3 assigned every
          // unclassified model the MOST PERMISSIVE tier in the scheme — rendered emerald,
          // and matching the Tier 3 filter as though someone had reviewed it.
          tier: mockMatch?.tier ?? null,
          usage: usageVerdict(r, spine),
          approval: approvalVerdict(r, spine),
          // A REAL score now, from the spine's own `quality_mean`, where the old column
          // showed a seeded one. null when never evaluated, and ALSO null when the metric
          // set is off the unit interval — one of the four live sets returns Robustness
          // in the 14-20 range, which is not a percentage of anything.
          evalScore: qualityOutOf100(r),
          evalJobs: r.eval_job_count,
          lifecycle: r.lifecycle ?? null,
          eolDate: r.eol_date ?? null,
          legacyAt: r.legacy_at ?? null,
          inCatalog: r.in_catalog,
          // `number | null`, and the null is the point. A use-case count exists only
          // against a seeded MODELS entry; the spine publishes none. A model with no match
          // has an UNKNOWN count, not zero use cases.
          useCases: mockMatch?.useCases ?? null,
          // The explicit `!== undefined` test (not `||`) is deliberate: a Cost Explorer
          // amount of exactly `0` is a real measurement — a model enabled but never called
          // bills nothing — and it must WIN over the seeded rate and render as `$0`.
          monthlyCost: modelCost !== undefined ? modelCost : (mockMatch?.monthlyCost ?? null),
          lastValidated: mockMatch?.lastValidated ?? 'N/A',
          invocations: r.invocations ?? null,
          isLive: true,
        };
      });
    }

    // ARM 2 — the spine read did not answer.
    //
    // The table falls back to the illustrative MODELS register under a Demo badge, and
    // every usage and approval cell is NOT MEASURED rather than inferred from anything.
    // The live Bedrock catalog is not lost from the page: <LiveModelInventory /> above
    // reads it independently. What is deliberately NOT done here is rebuilding a
    // population out of the catalog — that is precisely how this tab came to disagree
    // with the Dashboard in the first place.
    return MODELS.map(m => ({
      id: m.id,
      name: m.name,
      provider: m.provider,
      owner: m.owner,
      tier: m.tier,
      usage: null,
      approval: null,
      evalScore: m.evalScore,
      evalJobs: null,
      lifecycle: null,
      eolDate: null,
      legacyAt: null,
      inCatalog: false,
      useCases: m.useCases,
      monthlyCost: m.monthlyCost,
      lastValidated: m.lastValidated,
      // null, not 0 — the seeded register carries no invocation count at all, so there is
      // nothing to report on the one path where the live read is known to have failed.
      invocations: null,
      isLive: false,
    }));
  }, [spine, population, cost]);

  // The population count may only sit under a Live badge when the spine answered AND its
  // catalog read answered — otherwise the population is a floor. See `populationLive`.
  const showingLiveData = spine !== null && populationLive(spine);

  const filtered = useMemo(() => unifiedModels.filter(m => {
    const tierOk = filter === 'all' || m.tier === filter;
    // A row whose usage was never measured matches the 'not-measured' arm, NOT the
    // 'not-invoked' one. The old filter had no third arm at all, so on a dead metrics
    // read "Pending Review" selected the entire catalog.
    const usageOk = usageFilter === 'all'
      || (m.usage === null ? usageFilter === 'not-measured' : m.usage.state === usageFilter);
    const q = search.toLowerCase();
    const searchOk = !q
      || m.name.toLowerCase().includes(q)
      || m.provider.toLowerCase().includes(q)
      || (m.owner?.toLowerCase().includes(q) ?? false);
    return tierOk && usageOk && searchOk;
  }), [filter, usageFilter, search, unifiedModels]);

  // ── Roll-ups over nullable contributors ──
  //
  // THE DEFECT THESE REPLACE: both were `reduce((s, m) => s + m.<field>, 0)` over a field
  // that was `?? 0`-ed per row, so every model the cost join missed and every model with no
  // seeded use-case count contributed a silent `0` to a number the KPI tiles then printed
  // as a fleet total. `0 + null === 0` in JS, so even after widening the field a bare `+`
  // reducer would have reported an unmeasured model as a measured zero and diluted nothing
  // visibly — the sum would simply be wrong with no way to tell.
  //
  // Each sum is now over MEASURED contributors only, `null` when there are none (a fleet
  // with no cost on record does not cost $0), and ships its contributor count so the tile
  // can present the number as a FLOOR. A measured `0` is kept by the `!== null` test — the
  // same `filter((s): s is number => ...)` narrowing the Avg Eval Score tile already uses.
  const costSamples = unifiedModels.map(m => m.monthlyCost).filter((v): v is number => v !== null);
  const totalCost: number | null = costSamples.length > 0
    ? costSamples.reduce((s, v) => s + v, 0)
    : null;
  const useCaseSamples = unifiedModels.map(m => m.useCases).filter((v): v is number => v !== null);
  const totalUseCases: number | null = useCaseSamples.length > 0
    ? useCaseSamples.reduce((s, v) => s + v, 0)
    : null;
  // Attestation register is illustrative (from MODEL_DETAILS). Compute the ratio
  // over the SAME mock population so it doesn't read as a live compliance cliff
  // against the (much larger) live Bedrock catalog — e.g. "3/50, 47 pending".
  const attestationPopulation = Object.keys(MODEL_DETAILS).length;
  const attested = Object.values(MODEL_DETAILS).filter(d => d.attestation.sr26_2.attested).length;
  const pendingAttestation = attestationPopulation - attested;


  // SEVEN DERIVATIONS DELETED 2026-11-17 with the panels that consumed them:
  // `modelsWithComplianceGaps`, `modelsNeedingRevalidation`, `needsAttentionAlerts`,
  // `showAllAlerts`, `portfolioRisk`, `globalMrmCompliance`, `aggregateEval`. Each read
  // `MODEL_DETAILS` (five seeded models) and each fed a panel asserting a fleet-wide
  // conclusion. `tsc --noEmit` named all seven once the JSX went, which is the one part
  // of this deletion that needed no judgement.


  // Aggregate eval history: for each date, mean score across all models that have it

  // Summary KPI tiles. `live` gates the green Live badge (only genuinely measured
  // counts over the canonical population); `mock` marks a tile as illustrative so a
  // blended or seeded figure never renders under a Live badge.
  //
  // Usage and approval censuses over the canonical population. Each is `null`-armed: a
  // failed read yields null, never 0, so a blind surface cannot read as a clean one.
  const usage = spine ? usageCensus(spine) : null;
  const approvals = spine ? approvalCensus(spine) : null;

  // THE PUBLISHED FIGURE IS THE SOURCE; THE LOCAL ONE IS A CHECK.
  //
  // The backend computes this inversion itself as `funnel.in_use_unapproved`, with the
  // same predicate — `used and approvals_measured and approved is not True` at
  // core/model_onboarding.py:371 — and that half carries its own mutation-gated tests.
  // Restating a fact instead of importing it is exactly how four surfaces came to
  // disagree about how many models exist, so the tile renders the BACKEND's number.
  //
  // `ungovernedRecomputed` is kept as an INDEPENDENT cross-check rather than as the
  // source. The two agree by construction today (both 9, measured 2026-11-02 17:54); if
  // they ever stop agreeing, the surface says so rather than silently preferring one —
  // the same treatment `population.inconsistent` gives a rows-vs-funnel mismatch.
  //
  // The `?? null` is a undefined-to-null normalisation, NOT an `?? 0`: both values mean
  // "could not tell", and neither may become a zero.
  const ungoverned = spine ? (spine.funnel.in_use_unapproved ?? null) : null;
  const ungovernedRecomputed = spine ? inUseWithoutApproval(spine) : null;
  const ungovernedDisagrees = ungoverned !== null
    && ungovernedRecomputed !== null
    && ungoverned !== ungovernedRecomputed;

  const summaryKpis: { label: string; value: string | number; sub: string; live: boolean; mock?: string }[] = [
    // The population tile. Its value used to be the length of a 50-row slice of the
    // Bedrock catalog; it is now the canonical count, and the sub-line carries the
    // denominator rather than a separate CloudWatch claim.
    {
      label: 'Models',
      value: population ? population.count : '—',
      sub: population
        ? populationLine(population)
        : 'population not measured — the onboarding spine did not answer',
      live: showingLiveData,
      mock: population ? undefined : 'GET /api/v1/govern/models/onboarding did not answer, so the rows below are the illustrative register',
    },
    // Usage, with its denominator, replacing the old "N in production". `inUse === null`
    // means the invocation read died: an em dash, never a 0.
    {
      label: 'Invoked In Window',
      value: usage === null || usage.inUse === null ? '—' : usage.inUse,
      sub: usage === null
        ? 'usage not measured — the onboarding spine did not answer'
        : usage.line,
      // THIS TILE'S OWN READ, never a sibling's — the same rule the AvaModuleTile header
      // in this file sets out. `inUse !== null` already implies `invocations_measured`,
      // so the usage badge does not answer to the CATALOG read the way the population
      // badge above must.
      live: spine !== null && spine.live && usage !== null && usage.inUse !== null,
      mock: usage !== null && usage.inUse === null
        ? 'The invocation read did not answer. This is an absence of data, not an absence of use.'
        : undefined,
    },
    // The tile that could not exist before, because approval state was being read off
    // invocations.
    //
    // MEASURED ON THE LIVE BACKEND 2026-11-02 17:54 via GET /api/v1/govern/models/onboarding:
    // `approvals_measured` is TRUE, and 0 of 134 models are approved. So this renders a
    // MEASURED 0 — not an em dash — and the response note says so in as many words: "the
    // approval store answered and holds no model approvals, so zero approvals is a
    // MEASURED finding, not a failed read". Do not restate the older claim that the
    // approval store is unprovisioned; it was true once and is not now. The em-dash arm
    // below is still correct and still reachable, it is just not today's answer.
    //
    // Either way it is the opposite of the emerald "Production" pills the old column
    // showed for nine of these same models.
    {
      label: 'Approved',
      value: approvals === null || approvals.approved === null ? '—' : approvals.approved,
      sub: approvals === null
        ? 'approval state not measured — the onboarding spine did not answer'
        : approvals.line,
      // Its own read again: `approved !== null` implies `approvals_measured`.
      live: spine !== null && spine.live && approvals !== null && approvals.approved !== null,
      mock: approvals !== null && approvals.approved === null
        ? 'The approval store could not be read, so no approval decision exists to report. Unknown, not zero.'
        : undefined,
    },
    // The inversion only one population can show. null when either read failed, because
    // crossing two unknowns cannot produce a finding — and a 0 here would read as
    // "no ungoverned use" at the moment we lost the ability to see any.
    {
      label: 'Invoked, Not Approved',
      value: ungoverned === null ? '—' : ungoverned,
      sub: ungoverned === null
        ? 'cannot tell — needs BOTH the invocation read and the approval store'
        : ungovernedDisagrees
          // Two predicates over the same payload disagreeing is itself the finding.
          ? `${ungoverned} published, ${ungovernedRecomputed} recomputed locally — the two disagree, so treat both as suspect`
          // NOT "· backend funnel.in_use_unapproved". That rendered a raw response FIELD
          // NAME to the user — found 2026-11-12 by reading the screen, not the code. The
          // intent was provenance ("this count is the backend's, not ours"), which is worth
          // keeping, so it says that in words a reader can act on instead of naming an
          // internal key they cannot look up.
          : `${ungoverned} of ${usage?.inUse ?? '—'} invoked models carry no approval · counted by the backend, not derived here`,
      // Needs BOTH reads, so this one is live only when the cross is computable at all —
      // AND only when the two independent predicates agree. A contested number must not
      // carry a green badge.
      live: spine !== null && spine.live && ungoverned !== null && !ungovernedDisagrees,
      mock: ungoverned === null
        ? 'Requires both the invocation read and the approval store; at least one did not answer.'
        : undefined,
    },
    // "across the fleet" was a completeness claim over a sum of invented zeros. The sum is
    // now over the models that actually carry a use-case count, and the sub-line names how
    // many that was, so the number reads as the FLOOR it is. Em dash, never `0`, when none
    // of them does: "no model has a count on record" is not "the fleet has no use cases".
    {
      label: 'Use Cases',
      value: totalUseCases === null ? '—' : totalUseCases,
      sub: totalUseCases === null
        ? 'no model in this catalog has a use-case count on record'
        : `floor · ${useCaseSamples.length} of ${unifiedModels.length} models carry a count`,
      live: false,
      mock: 'Use-case counts come from the illustrative MODELS register; the Bedrock catalog publishes none.',
    },
    // Same floor treatment, plus the arithmetic guard: the old sub-line computed
    // `totalCost * 12` unconditionally, so an unmeasured fleet published a confident
    // "~$0.0k/yr" annual run-rate. Both the headline and the run-rate are now withheld
    // together — one of them rendering while the other does not would be worse than either.
    {
      label: 'Monthly Cost',
      value: totalCost === null ? '—' : `$${totalCost.toLocaleString()}`,
      sub: totalCost === null
        ? 'no model has a cost on record — Cost Explorer join missed and no seeded rate applies'
        : `~$${(totalCost * 12 / 1000).toFixed(1)}k/yr · floor · ${costSamples.length} of ${unifiedModels.length} models costed`,
      live: false,
      mock: 'Per-model cost join rarely matches — this total blends live + illustrative rates and EXCLUDES uncosted models, so it is a floor. Live cost totals are in the panel above.',
    },
    { label: 'SR 26-2 Attested', value: `${attested}/${attestationPopulation}`, sub: `${pendingAttestation} pending`, live: false, mock: 'Model attestation register' },
    // Average over the models that actually have a score, and say how many that was. The
    // old form divided by every model in the catalog while treating each unevaluated one as
    // a 75, so the average was dragged toward 75 by models that had never been evaluated.
    ...(() => {
      const scored = unifiedModels.map(m => m.evalScore).filter((s): s is number => s !== null);
      return [{
        label: 'Avg Eval Score',
        value: scored.length > 0 ? Math.round(scored.reduce((s, v) => s + v, 0) / scored.length) : '—',
        sub: scored.length > 0
          ? `quality/safety/latency · ${scored.length} of ${unifiedModels.length} evaluated`
          : 'no model in this catalog has an evaluation on record',
        live: false,
      }];
    })(),
  ];

  // ── Cross-module reads for the AVA Platform Integration panel ──
  //
  // One outcome per tile, each read from its OWN source record. The census is COUNTED
  // (measured over attempted) rather than ORed, and the badge below is `live` only at
  // 4 of 4 — the ConnectorCensus / AgentCorePostureResponse.categories_measured pattern.
  const avaSources = AVA_PANEL_SOURCE_IDS.map(id => sourceLiveness.sources[id]);
  const avaMeasuredCount = avaSources.filter(o => o.measured).length;
  const avaAllPending = avaSources.every(o => o.transport === 'pending');
  const avaUnread = avaSources.filter(o => !o.measured && o.transport !== 'pending');
  const avaCounts: Record<(typeof AVA_PANEL_SOURCE_IDS)[number], number | null> = {
    useCases: measuredCount(sourceLiveness.sources.useCases, useCases),
    deployments: measuredCount(sourceLiveness.sources.deployments, deployments),
    guardrails: measuredCount(sourceLiveness.sources.guardrails, guardrails),
    frontierAgents: measuredCount(sourceLiveness.sources.frontierAgents, frontierAgents),
  };

  return (
    <div className={embedded ? '' : 'min-h-[calc(100vh-4rem)] relative'}>
      <div className={embedded ? '' : 'relative max-w-7xl mx-auto px-6 py-10'}>
        {/* ══════════════════════════════════════════════════════════════════════════
            STANDALONE MODE WAS DELETED 2026-11-17: IT WAS UNREACHABLE ON THE ONLY ROUTE
            ══════════════════════════════════════════════════════════════════════════

            Everything between here and the Governance Catalog used to sit behind
            `{!embedded && (...)}`: a back-link to /govern, a standalone `<h1>`, the
            Analysis Tools strip (whose buttons opened the comparison and dependency-graph
            modals), and a `<LiveModelInventory />`.

            `ModelRegistry` is mounted in EXACTLY ONE place in the app --
            `ModelManagement.tsx:1586`, as `<ModelRegistry embedded />` -- and that is the
            only route that reaches this component. So `!embedded` was never true and none
            of it ever rendered.

            WHY IT IS A DEFECT AND NOT MERELY DEAD CODE. It misleads a reader about what
            runs: a maintainer sees standalone handling, a dependency-graph trigger and a
            live inventory read, and reasonably assumes some user somewhere sees them. That
            assumption is what kept `<ModelDependencyGraph>` mounted unconditionally,
            costing 19 API calls on every Inventory arrival for a modal whose only trigger
            lived in this dead block. One piece of unreachable code paid for itself in real
            requests because nobody could tell it was unreachable.

            The `embedded` prop is KEPT. It still controls the outer padding and the
            standalone heading suppression, which is a genuine layout concern, and the
            Governance Catalog below is the content either way. If a standalone route is
            ever wanted, git has this block -- but it should be re-added against a route
            that exists rather than left in place against one that does not. */}

        {/* ═══════════ THE RUNTIME DECK IS NOT ON THIS SECTION ANY MORE ═══════════
            REMOVED FROM THE EMBEDDED (Inventory) MODE on 2026-11-05. It used to render
            here in both modes, and `models/ModelRuntimeView.tsx:495` renders THE SAME
            COMPONENT — so the Inventory section carried a duplicate of the Runtime & cost
            view's own hero.

            WHY IT IS A DEFECT AND NOT JUST LENGTH. Measured by driving the live build: this
            section opened with four runtime stat tiles and an 8-row table headed "Models In
            Use" (invocations, latency, error rate, tokens, cost), while the 131-row
            GOVERNANCE table with the Act column sat far below. Two tables of "models" on one
            screen, over different populations, with different columns and different
            sources — which is the four-populations defect this module spent November fixing
            at the data layer, reappearing at the UI layer. A reader cannot tell that "8" and
            "131" are answers to different questions.

            The deck is not lost: it is the Runtime & cost view, which is reachable from the
            strip at the top of the Overview and is named for exactly this content. Runtime
            is HOW a model is running; this section is WHAT we have and what is decided about
            it. One section, one population, one table.

            STANDALONE MODE KEEPS IT, because `/govern/models` is not its shell there and the
            catalog hero is the only live reading on the page. */}

        {/* ==========================================================================
            FOUR PANELS WERE DELETED HERE ON 2026-11-17, AND NONE OF THEM CARRIED A BADGE
            ==========================================================================

            A badge census could not see them, which is why they outlived several honesty
            passes. The only badges in this file are at the Governance Catalog header, the
            KPI tiles, the SageMaker registry/cards panels and the approval queue -- there
            was no `MockDataBadge`, `SeededPanel` or `LiveDataBadge` anywhere between the
            catalog hero and the filter row, so a scan for badge components reported this
            whole region as clean. A FIXTURE WITH NO BADGE IS INVISIBLE TO A BADGE SCAN:
            the population for such a census has to be the DATA SOURCE, not the disclosure
            component.

            All four read `MODELS` / `MODEL_DETAILS` / `generateNeedsAttentionAlerts()` /
            `getPortfolioRiskSummary()` from `mockData.ts`: FIVE seeded models. The table
            below them renders the measured population, which is 135. So each one asserted
            a fleet-wide or cross-model conclusion over 3.7% of the fleet, directly above
            the real thing.

            WHAT WENT, AND WHY EACH IS UNMEASURABLE RATHER THAN MERELY UNWIRED:

            1. The consolidated ALERTS BAR -- "N critical, N high", "N compliance gaps",
               "N revalidations due", each drilling into a seeded model. A fabricated
               ALARM is the worst of the four: it asks a human to act, which puts it in the
               same class as a fabricated act rather than a fabricated number. No alert
               store exists; `generateNeedsAttentionAlerts()` is a generator.

            2. The PORTFOLIO RISK DASHBOARD -- "Fleet-wide inherent vs residual risk
               analysis", a "Risk Reduction %", two four-bucket distributions, an
               inherent-vs-residual scatter and a "Control Coverage Gap" warning. There is
               no model-risk store on this account: `ModelStateSnapshot` carries no risk
               field and `openapi.json` has no model-risk path. "Fleet-wide" over five
               fixtures was a completeness claim as well as a value claim.

            3. GLOBAL MRM FRAMEWORK COMPLIANCE -- five framework percentages and a
               per-model SR 26-2 / OSFI / NIST / EU AI / AWS RAI grid, subtitled
               "Cross-jurisdictional compliance status across all models". Nothing joins a
               model to a control attestation: the attestations endpoint is CONTROL-keyed,
               and `/api/v1/catalog/registry` has no `models` entity type at all. So a
               per-model compliance percentage has no referent, not merely no wiring.

            4. FLEET-WIDE EVAL TREND -- three dated lines from
               `MODEL_DETAILS[].evalHistory`. No endpoint returns dated datapoints keyed by
               model id. The nearest real series is `/govern/model-drift`'s
               `rows[].observations`, and 21 of its 24 series hold exactly ONE point, which
               cannot draw a trend.

            DELETED RATHER THAN BADGED. This repo's usual rule is the opposite -- make a
            panel live by mounting a measured one BESIDE it, never by removing its badge --
            and that rule assumes the fixture has a real referent a badge could qualify.
            These do not. Two of them additionally raise alarms ("Overdue", "N
            revalidations due"), and a Demo pill does not travel with the screenshot
            someone puts in a board pack.

            REPLACED WITH A STATED ABSENCE, NOT WITH SILENCE. A panel that simply vanishes
            is indistinguishable from one the reader failed to find, and the measured
            attention items DO exist -- they are just not here. */}
        <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 shadow-sm mb-4 p-4">
          <div className="flex items-start justify-between gap-3 flex-wrap">
            <div className="text-sm font-semibold text-slate-900">
              Portfolio risk, MRM compliance and eval trend are not measured here
            </div>
            <MockDataBadge integration="A per-model risk register, a model-to-control attestation join, and a per-model-per-day eval series. None exists on this account, so four panels that rendered them from a five-model fixture were removed rather than badged." />
          </div>
          <div className="text-[11px] text-slate-600 leading-relaxed mt-2 max-w-4xl">
            The table below lists every model this account actually has. It does not show a
            fleet risk score, a per-model framework compliance percentage, or a dated eval
            trend, because no connected source produces any of the three for a model. Four
            panels here used to show all of them, computed from five demonstration models
            while the table beside them listed the real fleet.
          </div>
          <div className="text-[11px] text-slate-600 leading-relaxed mt-2 max-w-4xl">
            The attention items that ARE measured -- models in production with no
            evaluation, in production with no approval, failing their gate, and evaluated
            but never used -- are derived from the onboarding spine and rendered on the
            module Overview, joined to the lifecycle stage each one belongs to. The counts
            are deliberately not repeated here: they live in one place so they cannot
            disagree with themselves.{' '}
            <Link to="/govern/models" className="text-blue-600 hover:text-blue-700 font-medium">
              Open the Overview &rarr;
            </Link>
          </div>
        </div>


        {/* Governance Catalog — the canonical model population with governance metadata */}
        <div className="flex items-center gap-2 mb-2 flex-wrap">
          <span className="text-sm font-semibold text-slate-900">Governance Catalog</span>
          {showingLiveData ? (
            <LiveDataBadge
              // The ROUTE, not "Model onboarding spine". `LiveDataBadge` renders `source`
              // as visible text, so that read on screen as `Live (Model onboarding spine)`
              // — and "spine" is in this module's own `JARGON_WORDS`. It escaped because
              // `source=` is absent from the jargon scan's `scannedProps`, the same hole
              // CLAUDE.md records for `what=`. A route path is what five other badges in
              // this module already use and it is checkable against the network tab.
              source="/govern/models/onboarding"
              detail={`${population?.count ?? 0} canonical models — identity is measured; governance metadata (tier, attestation, revalidation) is illustrative`}
            />
          ) : (
            <MockDataBadge integration="The model onboarding read did not answer, so these rows are the illustrative register and every usage and approval cell reads NOT MEASURED" />
          )}
          {population && (
            <span className="text-[10px] text-slate-500 tabular-nums" title={population.method}>
              {populationLine(population)}
            </span>
          )}
          {/* HOW OLD EVERY COUNT BELOW IS. The five tiles under this header - including
              `Invoked, Not Approved`, which is the exact number a recorded approval was
              mistaken for failing to move - come off one 600s-cached read. Silent while
              fresh; see `models/ReadFreshness.tsx`. Guarded on `spine` rather than on
              `loading`, because a null response has no age to report and the Demo badge
              beside it already says the read did not answer. */}
          {spine && <ReadAgeNote age={spine.cached_age_seconds} />}
        </div>

        {/* The correction. A count a user has seen before is changing, so the surface says
            WHY rather than letting it read as a regression. */}
        {population && (
          <div className="mb-3 flex items-start gap-2 rounded-lg border border-dashed border-slate-300 bg-white/70 px-3 py-2">
            <Icon name="information-circle" className="w-3.5 h-3.5 text-slate-400 mt-0.5 flex-shrink-0" />
            <div className="text-[10px] text-slate-600 leading-relaxed">
              <span className="font-semibold">{correctionNote(population)}</span>
              <div className="text-slate-500 mt-0.5">{population.method}</div>
              {population.inconsistent && (
                <div className="text-rose-600 mt-0.5">
                  The payload disagrees with itself: {population.count} rows against a funnel
                  total of {population.reportedTotal}. Both numbers are suspect until that is
                  resolved.
                </div>
              )}
            </div>
          </div>
        )}
        {/* Summary KPIs */}
        <div className="grid grid-cols-2 md:grid-cols-4 gap-3 mb-6">
          {summaryKpis.map(k => (
            <div key={k.label} className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 p-4 shadow-sm">
              <div className="flex items-center gap-1.5 flex-wrap">
                <div className="text-[11px] font-medium text-slate-500 uppercase tracking-wide">{k.label}</div>
                {k.live && <LiveDataBadge />}
                {k.mock && <MockDataBadge integration={k.mock} />}
              </div>
              <div className="text-2xl font-semibold text-slate-900 mt-1">{k.value}</div>
              <div className="text-[11px] text-slate-400 mt-0.5">{k.sub}</div>
            </div>
          ))}
        </div>


        {/* Filters */}
        <div className="flex flex-wrap items-center gap-3 mb-4">
          <input
            type="text"
            aria-label="Search models, providers, owners"
            placeholder="Search models, providers, owners..."
            value={search}
            onChange={e => setSearch(e.target.value)}
            className="flex-1 min-w-[240px] py-2 px-3 bg-white border border-slate-200 rounded-lg text-sm outline-none focus:border-slate-400"
          />
          <div className="flex gap-1">
            {(['all', 'Tier 1', 'Tier 2', 'Tier 3'] as const).map(t => (
              <button
                key={t}
                onClick={() => setFilter(t)}
                className={`px-3 py-1.5 rounded-lg text-xs font-medium transition ${
                  filter === t
                    ? 'bg-slate-900 text-white'
                    : 'bg-white text-slate-500 border border-slate-200 hover:border-slate-300'
                }`}
              >
                {t === 'all' ? 'All tiers' : t}
              </button>
            ))}
          </div>
          {/* Was `['all', 'Production', 'Pending Review']`. Those named governance states
              nobody had assigned; these name what the invocation read measured, and the
              third arm exists so an unmeasured row is selectable rather than silently
              swept into "not invoked". */}
          <div className="flex gap-1">
            {USAGE_FILTERS.map(s => (
              <button
                key={s}
                onClick={() => setUsageFilter(s)}
                className={`px-3 py-1.5 rounded-lg text-xs font-medium transition ${
                  usageFilter === s
                    ? 'bg-slate-900 text-white'
                    : 'bg-white text-slate-500 border border-slate-200 hover:border-slate-300'
                }`}
              >
                {USAGE_FILTER_LABEL[s]}
              </button>
            ))}
          </div>
        </div>

        {/* Showing N of M. The only honest way to render fewer rows than the population
            holds — and the line the 50-row slice never had. */}
        <div className="text-[11px] text-slate-500 mb-2 tabular-nums">
          Showing {filtered.length} of {unifiedModels.length} models
          {filtered.length !== unifiedModels.length ? ' (filtered)' : ''}
        </div>

        {/* ══════════════════ Registry table — A BOUNDED, STICKY-HEADED REGION ══════════════════
            MEASURED 2026-11-05 by driving the deployed build, which is the only way this
            was ever going to be found: the Inventory tab was 12,543px and THIS TABLE WAS
            9,215px OF IT — 134 rows, no pagination, and both the filter row (at 2,317px
            down the page) and the `<thead>` were `position: static`. So a reader scrolling
            for one model lost the column labels within a few hundred pixels, including the
            Act column added earlier today. The acts existed and were not reachable.

            WHY A BOUNDED INNER SCROLL RATHER THAN `sticky` ON THE OLD MARKUP. `position:
            sticky` resolves against the nearest SCROLLING ancestor, and here that is
            `main.flex-1.overflow-y-auto` — but this card carried `overflow-hidden` for its
            rounded corners, and an ancestor with a non-visible overflow becomes the sticky
            containing block. A `sticky` thead inside it would have stuck to a box with no
            scrollable overflow, i.e. never stuck at all, and the class would have looked
            right in the diff. Verified the chain in the browser before writing this:
            table -> div.overflow-x-auto (computed overflow-y: auto, because a `visible`
            axis beside a non-visible one computes to `auto`) -> ... -> main.

            So the inner `max-h-[70vh] overflow-auto` div is DELIBERATE: it is the scroll
            container the sticky header needs, and the header is sticky within it. Every one
            of the 134 rows is still rendered — this is a reachability fix, not a cap. The
            "Showing N of M" line above remains the only statement of how many rows exist.
            Measured effect: the tab goes from 12,543px to about 4,000px, which also lifts
            the Next step card out of the basement.

            `bg-slate-50` on the `th`, not on the `thead`: a sticky header with a
            transparent background renders rows through itself while scrolling. */}
        <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 shadow-sm overflow-hidden mb-6">
          <div className="max-h-[70vh] overflow-auto">
          <table className="w-full text-sm">
            <thead className="sticky top-0 z-10">
              <tr className="text-[11px] text-slate-400 uppercase tracking-wide">
                <th scope="col" className="text-left py-2.5 px-5 font-medium bg-slate-50 border-b border-slate-200">Model</th>
                <th scope="col" className="text-left py-2.5 px-3 font-medium bg-slate-50 border-b border-slate-200">Owner</th>
                <th scope="col" className="text-center py-2.5 px-3 font-medium bg-slate-50 border-b border-slate-200">Tier</th>
                    {/* The Risk / MRM Frameworks / Revalidation headers went with their
                        cells on 2026-11-17. The four flag icons under the MRM header named
                        SR 26-2, OSFI E-23, NIST AI RMF and the EU AI Act, which made a
                        five-model fixture look like a cross-jurisdictional assessment. */}
                <th scope="col" className="text-right py-2.5 px-3 font-medium bg-slate-50 border-b border-slate-200">Eval</th>
                {/* ONE column became TWO, because one column was carrying two different
                    claims and measuring only one of them. "Usage" is what CloudWatch can
                    see; "Approval" is what a person decided. */}
                <th scope="col" className="text-left py-2.5 px-3 font-medium bg-slate-50 border-b border-slate-200">
                  Usage
                  <div className="text-[9px] font-normal normal-case text-slate-400">invocations</div>
                </th>
                <th scope="col" className="text-left py-2.5 px-3 font-medium bg-slate-50 border-b border-slate-200">
                  Approval
                  <div className="text-[9px] font-normal normal-case text-slate-400">recorded decision</div>
                </th>
                {/* THE ACT COLUMN, added 2026-11-05. Both drawers behind it already
                    existed and were mounted on exactly one surface each - the retirement
                    drawer on the dossier, the change drawer on the change register - so a
                    reader looking at the whole inventory had to open one model's dossier to
                    act on it. This is reuse, not a second write path: the same two
                    components, the same endpoints, the same plan-then-confirm. */}
                <th scope="col" className="text-right py-2.5 px-5 font-medium bg-slate-50 border-b border-slate-200">
                  Act
                  <div className="text-[9px] font-normal normal-case text-slate-400">records a decision</div>
                </th>
              </tr>
            </thead>
            <tbody>
              {filtered.map(m => {
                // `const detail = MODEL_DETAILS[m.id]` removed 2026-11-17: the Risk, MRM and
                // Revalidation columns were its only consumers, so the row no longer reads the
                // fixture at all. Every cell now comes from the measured spine row `m`.
                return (
                  <tr key={m.id} {...rowButtonProps(() => setOpenModel(m.id), `View ${m.name} details`)} className="border-t border-slate-100 hover:bg-slate-50/60 cursor-pointer transition-colors focus:outline-none focus:bg-blue-50/50">
                    <td className="py-2.5 px-5">
                      <div className="flex items-center gap-1.5 flex-wrap">
                        <span className="font-semibold text-slate-900">{m.name}</span>
                        {/* A non-ACTIVE model is a real AWS lifecycle fact, not a
                            governance verdict, so it is stated plainly next to identity. */}
                        {m.lifecycle && m.lifecycle.toUpperCase() !== 'ACTIVE' && (
                          // AWS publishes TWO lifecycle dates and NEITHER IS DERIVABLE FROM
                          // THE OTHER — measured 2026-11-03, the 8 live gaps are 181, 181,
                          // 181, 182, 184, 184, 184 and 185 days, so there is no fixed
                          // offset to convert one into the other and 183 is not even among
                          // them. Read the field you mean. This badge showed the wrong one:
                          // until 2026-11-03 `eol_date` held
                          // `legacyTime` (when AWS MARKED the model), so "end of life" was
                          // a date in the past. It now holds `endOfLifeTime` — when the
                          // model stops serving — and the badge says "sunsets" rather than
                          // leaving a bare date the reader cannot attribute. The badge also
                          // printed the raw ISO instant (`2026-11-26T08:00:00+00:00`);
                          // `isoDay` trims it to the day and refuses a non-date outright.
                          <span
                            className="text-[9px] font-semibold px-1.5 py-0.5 rounded bg-amber-50 text-amber-700 ring-1 ring-amber-200"
                            title={`AWS lifecycle: ${m.lifecycle}`
                              + (isoDay(m.eolDate)
                                ? ` · stops serving ${isoDay(m.eolDate)} (modelLifecycle.endOfLifeTime)`
                                : ' · AWS published no end-of-life date, which is unknown rather than "no deadline"')
                              + (isoDay(m.legacyAt)
                                ? ` · marked ${m.lifecycle} on ${isoDay(m.legacyAt)} (modelLifecycle.legacyTime — provenance, not a deadline)`
                                : '')}
                          >
                            {m.lifecycle}{isoDay(m.eolDate) ? ` · sunsets ${isoDay(m.eolDate)}` : ''}
                          </span>
                        )}
                        {/* Spine rows that are not in the Bedrock catalog are still real
                            population members — inference profiles and models that were
                            evaluated and later delisted. Saying so is why the count here
                            is larger than a catalog listing. */}
                        {!m.inCatalog && m.isLive && (
                          <span
                            className="text-[9px] font-semibold px-1.5 py-0.5 rounded bg-slate-50 text-slate-500 ring-1 ring-slate-200"
                            title="Not in the Bedrock foundation-model catalog. This row comes from an inference profile or from an evaluation of a model that has since been delisted — it is a model this account has either way."
                          >
                            off-catalog
                          </span>
                        )}
                      </div>
                      <div className="text-[11px] text-slate-400">{m.provider}</div>
                    </td>
                    <td className="py-2.5 px-3 text-slate-700">
                      {m.owner ?? (
                        <span
                          className="text-slate-400 text-[11px]"
                          title="Not measured. No connected source records model ownership on this account, so this is an absent reading rather than a model nobody owns."
                        >
                          Not measured
                        </span>
                      )}
                    </td>
                    <td className="py-2.5 px-3 text-center">
                      {m.tier ? (
                        <span className={`text-[10px] font-semibold px-2 py-0.5 rounded-full ring-1 ${tierBg[m.tier]}`}>{m.tier}</span>
                      ) : (
                        <span
                          className="text-[10px] font-semibold px-2 py-0.5 rounded-full ring-1 bg-slate-50 text-slate-400 ring-slate-200"
                          title="No governance tier assigned. Tiering is a review decision recorded against the model; this one is in the Bedrock catalog but has not been through it."
                        >
                          Untiered
                        </span>
                      )}
                    </td>
                    <td className="py-2.5 px-3 text-right">
                      {m.evalScore === null ? (
                        <span
                          className="font-semibold tabular-nums text-slate-400"
                          title={
                            m.evalJobs && m.evalJobs > 0
                              // Evaluated, but the metric set is not on the unit interval —
                              // one of the four live sets returns Robustness in the 14-20
                              // range, so there is no percentage to show. An absence of a
                              // COMPARABLE score, not an absence of evaluation.
                              ? `${m.evalJobs} evaluation job(s) ran, but this metric set is not on a 0-1 scale, so it cannot be shown out of 100.`
                              : 'Not evaluated. No evaluation has been run against this model, so there is no score — an absence of data, not a low score.'
                          }
                        >
                          —
                        </span>
                      ) : (
                        <span
                          className={`font-semibold tabular-nums ${m.evalScore >= 85 ? 'text-emerald-600' : m.evalScore >= 70 ? 'text-amber-600' : 'text-rose-600'}`}
                          title={`Mean quality across the best evaluation job, scaled to 100 · ${m.evalJobs ?? 0} job(s) run`}
                        >
                          {m.evalScore}
                        </span>
                      )}
                    </td>
                    {/* THREE SEEDED ROW COLUMNS DELETED 2026-11-17: Risk (inherent -> residual
                        letters), MRM Frameworks (a per-framework percentage pill), and
                        Revalidation ("Current" / "Due Soon" / "Overdue" with a date).

                        All three read `MODEL_DETAILS[m.id]`, so they populated for at most
                        FIVE of the 135 rows this table renders and showed an em dash for the
                        rest -- and that dash was doing double duty as "no fixture" and "not
                        measured", which are different facts. No badge anywhere on any of them.

                        "Overdue" is the one that decided this. It is a fabricated COMPLIANCE
                        VERDICT against a named model: it tells a reviewer they have missed a
                        deadline that no system recorded. The columns that remain (Usage,
                        Approval, Eval score, Tier) each read the measured spine and each
                        render an explicit not-measured state. */}
                    {/* USAGE. Derived from the invocation read and labelled as such. The
                        cell this replaces said "Production" / "Pending Review" off the
                        same number, which named a deployment environment and a human
                        review that neither it nor anything else had measured. */}
                    <td className="py-2.5 px-3">
                      {m.usage === null ? (
                        <span
                          className={`text-[10px] font-semibold px-2 py-0.5 rounded border ${USAGE_CLASS['not-measured']}`}
                          title="Not measured. The model onboarding read did not answer, so there is no usage reading for this model — an absence of data, not an absence of use."
                        >
                          Not measured
                        </span>
                      ) : (
                        <span
                          className={`text-[10px] font-semibold px-2 py-0.5 rounded border ${USAGE_CLASS[m.usage.state]}`}
                          title={m.usage.method}
                        >
                          {m.usage.label}
                        </span>
                      )}
                    </td>
                    {/* APPROVAL. The spine's own field. `approved` is null — never false —
                        when the approval store cannot be read, so an unreadable store
                        renders "No approval record" rather than "Not approved". */}
                    <td className="py-2.5 px-3">
                      {m.approval === null ? (
                        <span
                          className={`text-[10px] font-semibold px-2 py-0.5 rounded border ${APPROVAL_CLASS['not-measured']}`}
                          title="Not measured. The model onboarding read did not answer, so no approval decision can be reported for this model. Unknown, not negative."
                        >
                          No approval record
                        </span>
                      ) : (
                        <span
                          className={`text-[10px] font-semibold px-2 py-0.5 rounded border ${APPROVAL_CLASS[m.approval.state]}`}
                          title={m.approval.method}
                        >
                          {m.approval.label}
                        </span>
                      )}
                    </td>
                    <td className="py-2.5 px-5 text-right whitespace-nowrap">
                      <RowActs row={m} onRetire={setRetireTarget} onRecord={setRecordTarget} />
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
          </div>
        </div>

        {/* AVA Platform Integration — four independent cross-module reads.
            Rendered as soon as ANY of the four settles (not gated on bare `loading`),
            so a partial outage degrades to an em dash instead of making the panel
            vanish or, worse, publishing a zero for the module that died. */}
        {!avaAllPending && (
          <div className="bg-gradient-to-r from-indigo-50 via-violet-50 to-purple-50 rounded-xl border border-indigo-200/60 p-5 shadow-sm mb-6">
            <div className="flex items-start justify-between gap-3 mb-4">
              <div className="flex items-center gap-2 flex-wrap">
                <div className="text-sm font-semibold text-slate-900">AVA Platform Integration</div>
                {/* The shared three-arm badge, not a bespoke "Real-time data" chip.
                    `live` requires 4 of 4 measured: one working source out of four
                    badging the whole panel Live is the defect, not the fix. */}
                <ProvenanceBadge
                  loading={avaAllPending}
                  live={avaMeasuredCount === AVA_PANEL_SOURCE_IDS.length}
                  source="Plan, Build and Secure module APIs"
                  integration="Plan / Build / Secure module reads — some did not answer, so this panel is not a complete picture"
                  detail="Plan use cases, Build deployments + frontier agents, Secure guardrails — all four reads measured"
                />
                <span
                  className="text-[10px] text-slate-500 tabular-nums"
                  title={sourceLiveness.note}
                >
                  {avaMeasuredCount} of {AVA_PANEL_SOURCE_IDS.length} module reads measured
                </span>
              </div>
            </div>

            {avaUnread.length > 0 && (
              <div className="mb-3 flex items-start gap-2 rounded-lg border border-dashed border-slate-300 bg-white/70 px-3 py-2">
                <Icon name="exclamation-triangle" className="w-3.5 h-3.5 text-slate-400 mt-0.5 flex-shrink-0" />
                <div className="text-[10px] text-slate-600 leading-relaxed">
                  <span className="font-semibold">
                    {avaUnread.length} module read{avaUnread.length === 1 ? '' : 's'} did not answer,
                    so {avaUnread.length === 1 ? 'that tile is' : 'those tiles are'} not measured.
                  </span>
                  {avaUnread.map(o => (
                    <div key={o.id} className="text-slate-500">
                      {o.label} — {o.endpoint}: {unreadReason(o)}
                    </div>
                  ))}
                </div>
              </div>
            )}

            <div className="grid grid-cols-4 gap-4">
              <AvaModuleTile
                label="Plan: Use Cases"
                icon="clipboard-list"
                iconClass="text-indigo-500"
                labelClass="text-indigo-600"
                borderClass="border-indigo-100"
                outcome={sourceLiveness.sources.useCases}
                count={avaCounts.useCases}
                sub={
                  <>
                    {useCases.filter(uc => uc.status === 'Production').length} in production,{' '}
                    {useCases.filter(uc => uc.status === 'Pilot').length} in pilot
                  </>
                }
                items={useCases.slice(0, 3).map(uc => ({ key: uc.use_case_id, label: uc.name }))}
              />

              <AvaModuleTile
                label="Build: Deployments"
                icon="wrench-screwdriver"
                iconClass="text-emerald-500"
                labelClass="text-emerald-600"
                borderClass="border-emerald-100"
                outcome={sourceLiveness.sources.deployments}
                count={avaCounts.deployments}
                sub={
                  <>
                    {deployments.filter(d => d.status === 'deployed' || d.status === 'delivered').length} active,{' '}
                    {deployments.filter(d => d.status === 'pending' || d.status === 'deploying').length} pending
                  </>
                }
                items={deployments.slice(0, 3).map(d => ({ key: d.deployment_id, label: d.deployment_name }))}
              />

              <AvaModuleTile
                label="Secure: Guardrails"
                icon="shield-check"
                iconClass="text-violet-500"
                labelClass="text-amber-600"
                borderClass="border-amber-100"
                outcome={sourceLiveness.sources.guardrails}
                count={avaCounts.guardrails}
                sub={
                  <>
                    {guardrails.filter(g => g.status === 'active').length} active,{' '}
                    {guardrails.filter(g => g.status === 'draft').length} draft
                  </>
                }
                items={guardrails.slice(0, 3).map(g => ({
                  key: g.template_id,
                  label: g.name,
                  // Invocation counts come from the SEPARATE telemetry read; they are
                  // present only when that read answered, so an absent count is an
                  // absence rather than a zero.
                  extra: g.metrics ? <span className="text-emerald-600">({g.metrics.total_invocations} inv)</span> : undefined,
                }))}
              />

              <AvaModuleTile
                label="Build: Agents"
                icon="cpu-chip"
                iconClass="text-rose-500"
                labelClass="text-violet-600"
                borderClass="border-violet-100"
                outcome={sourceLiveness.sources.frontierAgents}
                count={avaCounts.frontierAgents}
                sub="Frontier agent catalog"
                items={frontierAgents.slice(0, 3).map(a => ({ key: a.id, label: a.name }))}
              />
            </div>
          </div>
        )}

        {/* Live SageMaker Model Registry — real model-package approval status + model cards */}
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-6 mb-6">
          {/* Model-package approval registry */}
          <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 p-5 shadow-sm">
            <div className="flex items-center justify-between mb-3">
              <div className="text-sm font-semibold text-slate-900">SageMaker Model Registry — Approval Status</div>
              {smRegistryLive
                ? <LiveDataBadge source="SageMaker" detail="ListModelPackages — live model-package approval status" />
                : <MockDataBadge integration="SageMaker ListModelPackages (no registered model packages found or API unavailable)" />}
            </div>
            {smRegistryLive ? (
              smRegistry && smRegistry.total > 0 ? (
                <>
                  <div className="grid grid-cols-3 gap-2 mb-3">
                    <div className="rounded-lg bg-emerald-50 border border-emerald-100 px-3 py-2">
                      <div className="text-lg font-semibold text-emerald-700">{smRegistry.approved}</div>
                      <div className="text-[10px] text-emerald-600 uppercase tracking-wide">Approved</div>
                    </div>
                    <div className="rounded-lg bg-amber-50 border border-amber-100 px-3 py-2">
                      <div className="text-lg font-semibold text-amber-700">{smRegistry.pending_approval}</div>
                      <div className="text-[10px] text-amber-600 uppercase tracking-wide">Pending</div>
                    </div>
                    <div className="rounded-lg bg-rose-50 border border-rose-100 px-3 py-2">
                      <div className="text-lg font-semibold text-rose-700">{smRegistry.rejected}</div>
                      <div className="text-[10px] text-rose-600 uppercase tracking-wide">Rejected</div>
                    </div>
                  </div>
                  <div className="space-y-1.5 max-h-64 overflow-y-auto">
                    {smRegistry.packages.map(pkg => {
                      const st = pkg.model_approval_status.toLowerCase();
                      const badge = st.includes('approv') ? 'bg-emerald-50 text-emerald-700 border-emerald-200'
                        : st.includes('reject') ? 'bg-rose-50 text-rose-700 border-rose-200'
                        : 'bg-amber-50 text-amber-700 border-amber-200';
                      return (
                        <div key={pkg.model_package_arn} className="flex items-center justify-between gap-2 border border-slate-100 rounded-lg px-3 py-2">
                          <div className="min-w-0">
                            <div className="text-xs font-medium text-slate-800 truncate">{pkg.model_package_name}</div>
                            <div className="text-[10px] text-slate-500 truncate">
                              {pkg.model_package_group_name ?? '—'}{pkg.model_package_version != null ? ` · v${pkg.model_package_version}` : ''} · {pkg.model_package_status}
                            </div>
                          </div>
                          <span className={`text-[10px] font-semibold px-2 py-0.5 rounded border flex-shrink-0 ${badge}`}>
                            {pkg.model_approval_status}
                          </span>
                        </div>
                      );
                    })}
                  </div>
                </>
              ) : (
                <div className="text-xs text-slate-500 py-6 text-center">No model packages registered in SageMaker Model Registry.</div>
              )
            ) : (
              <div className="text-xs text-slate-500 py-6 text-center">SageMaker Model Registry unavailable — approval status shown in the illustrative pipeline below.</div>
            )}
          </div>

          {/* Model cards — attestation / documentation status */}
          <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 p-5 shadow-sm">
            <div className="flex items-center justify-between mb-3">
              <div className="text-sm font-semibold text-slate-900">SageMaker Model Cards — Attestation Status</div>
              {smCardsLive
                ? <LiveDataBadge source="SageMaker" detail="ListModelCards — live model-card documentation status" />
                : <MockDataBadge integration="SageMaker ListModelCards (no model cards found or API unavailable)" />}
            </div>
            {smCardsLive ? (
              smCards && smCards.total > 0 ? (
                <>
                  <div className="grid grid-cols-4 gap-2 mb-3">
                    <div className="rounded-lg bg-emerald-50 border border-emerald-100 px-2 py-2 text-center">
                      <div className="text-base font-semibold text-emerald-700">{smCards.approved}</div>
                      <div className="text-[9px] text-emerald-600 uppercase tracking-wide">Approved</div>
                    </div>
                    <div className="rounded-lg bg-amber-50 border border-amber-100 px-2 py-2 text-center">
                      <div className="text-base font-semibold text-amber-700">{smCards.pending_review}</div>
                      <div className="text-[9px] text-amber-600 uppercase tracking-wide">Review</div>
                    </div>
                    <div className="rounded-lg bg-slate-50 border border-slate-200 px-2 py-2 text-center">
                      <div className="text-base font-semibold text-slate-700">{smCards.draft}</div>
                      <div className="text-[9px] text-slate-500 uppercase tracking-wide">Draft</div>
                    </div>
                    <div className="rounded-lg bg-slate-50 border border-slate-200 px-2 py-2 text-center">
                      <div className="text-base font-semibold text-slate-500">{smCards.archived}</div>
                      <div className="text-[9px] text-slate-400 uppercase tracking-wide">Archived</div>
                    </div>
                  </div>
                  <div className="space-y-1.5 max-h-64 overflow-y-auto">
                    {smCards.cards.map(card => {
                      const st = card.model_card_status.toLowerCase();
                      const badge = st.includes('approv') ? 'bg-emerald-50 text-emerald-700 border-emerald-200'
                        : st.includes('review') ? 'bg-amber-50 text-amber-700 border-amber-200'
                        : st.includes('archiv') ? 'bg-slate-50 text-slate-400 border-slate-200'
                        : 'bg-slate-50 text-slate-600 border-slate-200';
                      return (
                        <div key={card.model_card_arn} className="flex items-center justify-between gap-2 border border-slate-100 rounded-lg px-3 py-2">
                          <div className="min-w-0">
                            <div className="text-xs font-medium text-slate-800 truncate">{card.model_card_name}</div>
                            <div className="text-[10px] text-slate-500 truncate">{card.model_id ?? '—'}</div>
                          </div>
                          <span className={`text-[10px] font-semibold px-2 py-0.5 rounded border flex-shrink-0 ${badge}`}>
                            {card.model_card_status}
                          </span>
                        </div>
                      );
                    })}
                  </div>
                </>
              ) : (
                <div className="text-xs text-slate-500 py-6 text-center">No SageMaker model cards found.</div>
              )
            ) : (
              <div className="text-xs text-slate-500 py-6 text-center">SageMaker Model Cards unavailable — attestation register below is illustrative.</div>
            )}
          </div>
        </div>

        {/* ══════════════════════════════════════════════════════════════════════════════
            AWAITING A DECISION — LIVE, 2026-11-10. This was a FABRICATED APPROVAL CHAIN.

            What was here: `MODELS.filter(...)` over `MODEL_DETAILS[...].approvalChain` from
            `mockData.ts` — invented multi-step chains with invented approver names, drawn
            as a populated pipeline. It sat DIRECTLY BELOW two panels that measure the real
            thing, and both of those measure ZERO on this account (verified by driving the
            API today: `sagemaker:ListModelPackages` and `ListModelCards` each answer
            `live: true, total: 0`).

            That adjacency is what made it indefensible rather than merely seeded. A reader
            saw "0 registered packages" and then a busy approval pipeline underneath, and
            the only honest conclusion available to them was the wrong one.

            WHAT REPLACES IT IS THE SAME QUESTION, ASKED OF REAL DATA. The real pending-
            approval queue is in the model list this component ALREADY fetched: models that
            cleared the policy gate and carry no recorded approval. No new read, no new
            population — `spine.rows` is the same list the register above renders.

            NOT A MULTI-STEP CHAIN, and that is a measured fact rather than a simplification:
            a chain needs an approval WORKFLOW, and SageMaker reports no model packages at
            all here, so there are no steps to draw. Inventing them is what this replaced.
            ══════════════════════════════════════════════════════════════════════════════ */}
        <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 p-5 shadow-sm mb-6">
          <div className="flex items-center justify-between gap-3 mb-3 flex-wrap">
            <div
              className="text-sm font-semibold text-slate-900 cursor-help"
              title="Models that cleared the policy gate and have no approval on record - the queue a reviewer works through. Drawn from the same model list as the register above, so the two cannot disagree. This is not a multi-step approval chain: SageMaker reports no model packages in this account, so there is no workflow to draw steps from."
            >
              Awaiting a decision
            </div>
            {spine === null
              ? <PendingDataBadge api="govern/models/onboarding" />
              : <LiveDataBadge
                  live={spine.live}
                  source={spine.source}
                  detail={spine.note ?? undefined}
                />}
          </div>

          {spine === null || !spine.live ? (
            <div className="text-xs text-slate-500 py-6 text-center">
              The model list did not answer, so the review queue is UNKNOWN rather than
              empty.
            </div>
          ) : (() => {
            /* CLEARED THE GATE AND NOT APPROVED. `=== 'pass'` and `!== true`, never
               truthiness: `approved` is a TRI-STATE and a null means the approval read did
               not answer for that model. Including a null here would offer a reviewer a
               model whose approval state nobody knows as one they have not approved. */
            const awaiting = spine.rows.filter(
              (r) => r.gate_verdict === 'pass' && r.approved === false,
            );
            const unknownApproval = spine.rows.filter(
              (r) => r.gate_verdict === 'pass' && r.approved !== true && r.approved !== false,
            ).length;
            if (awaiting.length === 0) {
              return (
                <div className="text-xs text-slate-500 py-6 text-center">
                  Measured: no model has cleared the gate while carrying no approval, over
                  all {spine.rows.length} models in the list.
                </div>
              );
            }
            return (
              <>
                <div className="text-[11px] text-slate-500 mb-2 tabular-nums">
                  {awaiting.length} of {spine.rows.length} models cleared the gate with no
                  approval on record
                  {unknownApproval > 0 && (
                    <span
                      className="text-amber-700 cursor-help"
                      title="The approval read did not answer for these models, so they are neither approved nor awaiting one - they are unknown, and are held out of the queue rather than added to it."
                      >{` · ${unknownApproval} unknown, held out`}</span>
                  )}
                </div>
                <ul className="space-y-1.5 max-h-64 overflow-y-auto">
                  {awaiting.slice(0, 12).map((r) => (
                    <li
                      key={r.model_id}
                      className="flex items-center justify-between gap-2 border border-slate-100 rounded-lg px-3 py-2"
                    >
                      <span className="min-w-0">
                        <span className="text-xs font-medium text-slate-800 truncate block">
                          {r.display_name}
                        </span>
                        <span className="text-[10px] text-slate-500 truncate block">
                          {r.provider}
                          {/* `typeof === 'number'`, NOT `!== null`. These fields are
                              `number | null | undefined`, so `!== null` leaves `undefined`
                              in and tsc caught it (TS18048) — the tri-state trap one level
                              down from the one this queue's filter already avoids. An
                              absent field and a measured null are both "no score", and
                              neither may reach the arithmetic.

                              `scale_exceeds_unit` gates the percentage because an off-scale
                              metric set (a 14-20 Robustness scale, say) is not a fraction
                              of anything, and rendering it as a percent would mis-state it
                              by a factor of five. */}
                          {typeof r.quality_mean === 'number' && !r.scale_exceeds_unit
                            ? ` · quality ${(r.quality_mean * 100).toFixed(1)}%`
                            : ''}
                          {typeof r.records_scored === 'number'
                            ? ` · ${r.records_scored} records scored`
                            : ''}
                        </span>
                      </span>
                      <span
                        className="text-[10px] font-semibold px-2 py-0.5 rounded border flex-shrink-0 bg-amber-50 text-amber-700 border-amber-200 cursor-help"
                        title={r.approval_source
                          ? `No approval found in ${r.approval_source}.`
                          : 'No approval on record.'}
                      >
                        no approval
                      </span>
                    </li>
                  ))}
                </ul>
                {awaiting.length > 12 && (
                  <div className="text-[10px] text-slate-500 mt-1.5 tabular-nums">
                    {awaiting.length - 12} more, included in the count above.
                  </div>
                )}
              </>
            );
          })()}
        </div>

        <ModelDrawer modelId={openModel} onClose={() => setOpenModel(null)} />
        {/* THE TWO ACT DRAWERS, mounted once each and targeted by row.
            `onApplied` bumps `writeNonce`, which re-reads the spine — and it fires only on
            a write that actually landed. An apply that returned 200 and wrote nothing
            (`applied: false`, the already-recorded case) does NOT fire it, because a
            refresh there would dress a no-op as a consequence. Same contract the dossier
            uses. */}
        {retireTarget ? (
          <ModelDecommissionDrawer
            open
            onClose={() => setRetireTarget(null)}
            modelId={retireTarget.id}
            displayName={retireTarget.name}
            onApplied={() => setWriteNonce(n => n + 1)}
          />
        ) : null}
        {recordTarget ? (
          <RecordModelChangeDrawer
            open
            onClose={() => setRecordTarget(null)}
            // PRESELECTION ONLY, which is the contract the change register already states:
            // it fills the drawer's own model picker and the operator can change it. A URL
            // or a row may PRESELECT; neither may ACT.
            initialModelId={recordTarget.id}
            onApplied={() => setWriteNonce(n => n + 1)}
          />
        ) : null}
        <ModelComparison isOpen={showComparison} onClose={() => setShowComparison(false)} />
        <RiskScoringCalculator isOpen={showRiskCalculator} onClose={() => setShowRiskCalculator(false)} />
        {/* ══════════════════════════════════════════════════════════════════════════════
            THIS MOUNT COST 19 API CALLS PER INVENTORY ARRIVAL FOR A MODAL THAT CANNOT OPEN
            ══════════════════════════════════════════════════════════════════════════════

            It was mounted UNCONDITIONALLY, with `isOpen` passed as a prop. That reads as
            free -- the component returns null when closed -- but it is not, because
            `ModelDependencyGraph` calls `useGovernanceAggregator()` at its line 690 and
            only reaches `if (!isOpen) return null` at its line 972. A hook cannot be
            skipped by a later early return, so the aggregator ran on every render.

            `useGovernanceAggregator` fires NINETEEN independent API calls (its own docblock
            says so) and has no module-level cache and no request dedup. `ModelRegistry` is
            the Inventory section, so arriving at `?tab=inventory` paid 38 requests where 19
            would do -- against ONE uvicorn worker and a 40-token anyio threadpool. The same
            shape as the 75-concurrent-request burst already recorded in CLAUDE.md.

            AND THE EXTRA 19 SERVED NOTHING. The only trigger for `showDependencyGraph` is a
            button at :797, which sits inside the `{!embedded && (` block opened at :746 --
            and `ModelRegistry` is mounted in exactly one place in the app,
            `ModelManagement.tsx:1586`, as `<ModelRegistry embedded />`. So the button never
            renders, the state is never set, and the modal was unopenable while still
            paying for itself on every visit.

            The guard is the whole fix: the hook now runs only if the modal is actually
            opened, which on the only route is never. A reachable copy of this graph already
            exists at `ModelManagement.tsx:1351` behind `openTool === 'dependency'`.

            NOT DELETED, and that is deliberate rather than lazy: the dead `!embedded` block
            also holds the standalone heading, the Analysis Tools strip and a
            `<LiveModelInventory />`, and whether this component should keep a standalone
            mode is a design question, not an honesty defect. Guarding removes the cost
            without pre-empting that call. The dead block is reported, not quietly removed. */}
        {showDependencyGraph && (
          <ModelDependencyGraph isOpen={showDependencyGraph} onClose={() => setShowDependencyGraph(false)} />
        )}
        <MRMFrameworkExplorer isOpen={showFrameworkExplorer} onClose={() => setShowFrameworkExplorer(false)} />
      </div>
    </div>
  );
}
