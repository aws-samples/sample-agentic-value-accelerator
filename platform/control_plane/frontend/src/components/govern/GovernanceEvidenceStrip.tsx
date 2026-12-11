/**
 * EVIDENCE: three measured answers to "is the governance actually doing anything?"
 *
 * WHY A COMPACT STRIP AND NOT THREE ZONES. The Command Center already carries five zones
 * and was reported as too long on the same day this was added, so each of these is ONE
 * card that states its headline and links to the surface that owns the detail. None of
 * them duplicates a table that exists elsewhere, and none of them is collapsible -- a
 * collapsed card is a card nobody reads.
 *
 * WHY THESE THREE. Each answers a question the other five zones cannot, and each is backed
 * by an endpoint already driven against a real account rather than a read invented here:
 *
 *   ATTRIBUTION   GET /govern/cost/attribution -- per-caller Bedrock spend. The only one
 *                 of AVA's three attribution tiers that works on an UNMODIFIED estate:
 *                 an InvokeModel call is not a taggable resource (Tier 1 by tag is
 *                 impossible, not merely unconfigured) and nothing passes an inference
 *                 profile ARN by default.
 *   ENFORCEMENT   GET /govern/agent-killswitch/audit/actions -- control actions actually
 *                 performed. `refused` is as interesting as `applied`: it is the evidence
 *                 that the guards fire rather than a claim that they would.
 *   EVALUATION    Bedrock evaluation jobs, PASSED IN from the parent -- see below.
 *
 * ZERO NEW READS FOR THE EVALUATION CARD. `GovernanceCommandCenter` already fetches
 * `eval_jobs` through the command-center aggregator, so this takes it as a prop. A second
 * fetch of a payload the parent holds is how a page acquires a request burst one card at
 * a time, and this page has already killed the backend once that way.
 *
 * THE TWO READS IT DOES OWN ARE STAGGERED OFF THE ARRIVAL PATH, deliberately. Attribution
 * reads Cost Explorer plus one Logs Insights query per spending region and is
 * seconds-to-tens-of-seconds cold; its own client docstring says it must never be fetched
 * on a page's arrival path alongside a dozen siblings. The Command Center fires more than
 * a dozen, against ONE uvicorn worker and a 40-token threadpool.
 *
 * EVERY NUMBER IS BADGED OFF ITS OWN `live` FLAG, NEVER OFF A COUNT. A zero from a
 * reachable endpoint is a measurement; a zero from a failed read is not, and the two must
 * not share a badge. `total > 0` is specifically NOT used as a liveness proxy -- the
 * control-action feed's own docstring warns that an empty feed on an estate where nobody
 * has armed anything is CORRECT.
 *
 * ATTRIBUTION IS TIER 3 (DERIVED) AND SAYS SO ON THE CARD. It apportions a Cost Explorer
 * total by measured token counts; it is not a metered per-caller bill, and presenting it
 * as one is the misreading the caveat exists to prevent. The reconciliation state sits
 * next to the money because `apportioned + unapportionable == measured` is an accounting
 * identity: when it is false these figures are not attribution at all, and saying nothing
 * would let a plausible wrong total stand.
 */
import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';

import {
  governControlAuditApi,
  governCostApi,
  type AwsCallerAttributionResponse,
  type AwsEvaluationJobsResponse,
  type ControlActionFeed,
} from '../../api/client';
import { LiveDataBadge } from './DataSourceIndicator';
import { Icon, type IconName } from './icons';
import { NOT_MEASURED } from './KpiProvenance';

/** Window for the attribution read. The same predicate gives different answers at 7/30/90
 *  days, so the window is rendered on the card rather than left implicit -- a cost figure
 *  without its window is not comparable to anything. */
const ATTRIBUTION_DAYS = 30;

/** Milliseconds to wait before this strip's own two reads. Long enough that they land
 *  after the command-center aggregator and the staggered fallbacks (250ms / 500ms) that
 *  `GovernanceCommandCenter` already schedules. */
const DEFER_MS = 1500;

function EvidenceCard({
  label,
  to,
  icon,
  live,
  value,
  valueClass = 'text-slate-900',
  sub,
  caveat,
  caveatClass = 'text-amber-700',
}: {
  label: string;
  to: string;
  icon: IconName;
  /** `null` means the read has not answered -- loading, or it failed. No badge is shown,
   *  because neither state entitles anyone to a Live or a Demo claim. */
  live: boolean | null;
  value: string;
  valueClass?: string;
  sub: string;
  caveat?: string;
  caveatClass?: string;
}) {
  return (
    <Link
      to={to}
      className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 p-4 shadow-sm hover:shadow-md hover:border-slate-300 transition-all block"
    >
      <div className="flex items-center justify-between gap-2 mb-1">
        <span className="flex items-center gap-1.5 text-[11px] font-medium text-slate-500 uppercase tracking-wide">
          <Icon name={icon} className="w-3.5 h-3.5 text-slate-400" />
          {label}
        </span>
        {live !== null && <LiveDataBadge live={live} source={label} />}
      </div>
      <div className={`text-2xl font-bold tabular-nums ${valueClass}`}>{value}</div>
      {/* CLAMPED. These sub-lines carry backend prose, and an unclamped note inside a
          third-width card stretches all three -- the exact defect fixed in AiOpsZone's
          anchor tiles the same week. The full text stays on hover. */}
      <div className="text-[11px] text-slate-400 mt-0.5 leading-tight line-clamp-2" title={sub}>
        {sub}
      </div>
      {caveat && (
        <div className={`text-[10px] mt-1.5 leading-tight line-clamp-2 ${caveatClass}`} title={caveat}>
          {caveat}
        </div>
      )}
    </Link>
  );
}

export default function GovernanceEvidenceStrip({
  evals,
}: {
  /** Already fetched by the parent. `null` = not answered yet; a failed aggregator leaves
   *  it null, which renders as unmeasured rather than as zero jobs. */
  evals: AwsEvaluationJobsResponse | null;
}) {
  const [attribution, setAttribution] = useState<AwsCallerAttributionResponse | null>(null);
  const [actions, setActions] = useState<ControlActionFeed | null>(null);
  const [failed, setFailed] = useState<{ attribution?: boolean; actions?: boolean }>({});

  useEffect(() => {
    let cancelled = false;
    // Settled independently, NOT Promise.all: one slow or failing read must not blank the
    // other. A card whose read failed shows unmeasured with no badge, which is a different
    // statement from a measured zero and must not collapse into it.
    const timer = setTimeout(() => {
      governCostApi
        .attribution(ATTRIBUTION_DAYS)
        .then((v) => { if (!cancelled) setAttribution(v); })
        .catch(() => { if (!cancelled) setFailed((f) => ({ ...f, attribution: true })); });
      governControlAuditApi
        .actions(200)
        .then((v) => { if (!cancelled) setActions(v); })
        .catch(() => { if (!cancelled) setFailed((f) => ({ ...f, actions: true })); });
    }, DEFER_MS);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, []);

  /**
   * A payload is only worth RENDERING A NUMBER from when its own `live` is true.
   *
   * THE TRAP THIS CLOSES, which the badge alone does not: on a server-side degrade the
   * response still carries well-typed zeros, so the card would print `$0.00` / `0` beside
   * a Demo badge. A badge qualifies the provenance; it does not stop `$0.00` reading as
   * "nothing was spent" or `0` as "no containment ever failed". Those are measurements
   * nobody took, and this repo's rule is that a derived or fabricated number must never
   * render under a provenance claim at all.
   *
   * Note this is NOT the same test as the badge's: `null` (no answer yet, or a client-side
   * failure) and `live: false` (the server read failed) both suppress the number, while
   * only the second gets a badge — it is a statement the server actually made.
   */
  const measured = <T extends { live: boolean }>(p: T | null, clientFailed?: boolean): T | null =>
    clientFailed || p === null || !p.live ? null : p;

  // ── attribution ──
  const attrLive = failed.attribution || attribution === null ? null : attribution.live;
  const attrMeasured = measured(attribution, failed.attribution);
  const attrValue = attrMeasured ? `$${attrMeasured.apportioned_usd.toFixed(2)}` : NOT_MEASURED;
  const claimableKinds = (attrMeasured?.by_kind ?? []).filter((k) => k.claimable);
  const topKind = [...(attrMeasured?.by_kind ?? [])].sort((a, b) => b.cost_usd - a.cost_usd)[0];
  // THE SUB-LINE OBEYS THE SAME RULE AS THE VALUE. Deriving it from the raw payload would
  // print "0 caller(s) · 0 of 0 kind(s) chargeable" on a degrade — the same fabrication
  // the headline figure was just protected from, one font size down. A degrade shows the
  // server's own reason instead.
  const attrSub = attrMeasured
    ? `${attrMeasured.rows.length} caller(s) over ${ATTRIBUTION_DAYS}d` +
      (topKind ? ` · largest: ${topKind.label} $${topKind.cost_usd.toFixed(2)}` : '') +
      ` · ${claimableKinds.length} of ${attrMeasured.by_kind.length} kind(s) chargeable`
    : failed.attribution
      ? 'The attribution read failed, so per-caller spend is unknown rather than zero.'
      : attribution
        ? attribution.note ?? 'Cost Explorer or the invocation log did not answer.'
        : 'Reading per-caller Bedrock spend…';
  const attrBroken = attrMeasured !== null && !attrMeasured.reconciles;
  // A BROKEN IDENTITY OUTRANKS EVERY OTHER CAVEAT, so it replaces them rather than joining
  // a list -- `reconcile_statement` is the server's own account of what does not add up,
  // and burying it between two qualifiers would read as one more footnote.
  const attrCaveat = !attrMeasured
    ? undefined
    : attrBroken
      ? attrMeasured.reconcile_statement
      : [
          'Tier 3 (derived): apportioned from measured tokens, not metered per caller.',
          `$${attrMeasured.unapportionable_usd.toFixed(2)} matched no invocation record.`,
          // Named, because a partial answer has to say which part is missing: this is the
          // reason a chunk of the money reached no caller.
          attrMeasured.regions_unread.length > 0 &&
            `${attrMeasured.regions_unread.length} region(s) with spend could not be read.`,
          attrMeasured.total_is_floor && 'Record ceiling hit — these counts are a floor.',
        ]
          .filter(Boolean)
          .join(' ');

  // ── enforcement ──
  const actLive = failed.actions || actions === null ? null : actions.live;
  const actMeasured = measured(actions, failed.actions);
  const actValue = actMeasured ? String(actMeasured.total) : NOT_MEASURED;
  const actSub = actMeasured
    ? `${actMeasured.applied} applied · ${actMeasured.refused} refused by a guard · ${actMeasured.failed} failed`
    : failed.actions
      ? 'The control-action feed failed, so enforcement history is unknown.'
      : actions
        ? actions.note ?? 'The audit table did not answer, so enforcement history is unknown.'
        : 'Reading control actions…';
  // A FAILED containment action is the worst state on this card: the agent is still
  // running. An unverified actor means the record cannot evidence WHO acted, which is a
  // governance finding rather than a cosmetic gap.
  const actWarnings = actMeasured
    ? [
        actMeasured.failed > 0 &&
          `${actMeasured.failed} action(s) FAILED — containment did not take effect`,
        // THE COUNTS ARE FLOORS WHENEVER THIS IS NON-ZERO. A failed containment sitting in
        // the unrecognised bucket reads as zero failures above, which on this control means
        // "every containment worked" — so the floor has to be said out loud next to the
        // number it qualifies, not left in a `note` nothing renders.
        actMeasured.unclassified > 0 &&
          `${actMeasured.unclassified} record(s) carry an outcome this feed does not recognise — applied/refused/failed are FLOORS`,
        actMeasured.unverified_actor > 0 &&
          `${actMeasured.unverified_actor} record(s) carry no verified actor`,
        actMeasured.unmeasured_blast_radius > 0 &&
          `${actMeasured.unmeasured_blast_radius} record(s) have an unmeasured blast radius`,
        actMeasured.truncated && 'feed truncated — every count here is a floor',
      ].filter(Boolean)
    : [];
  const actCaveat = actWarnings.length > 0 ? actWarnings.join(' · ') : undefined;

  // ── evaluation ──
  const evalLive = evals === null ? null : evals.live;
  const evalMeasured = measured(evals);
  const evalValue = evalMeasured ? `${evalMeasured.completed}/${evalMeasured.total}` : NOT_MEASURED;
  const evalSub = evalMeasured
    ? `${evalMeasured.completed} completed · ${evalMeasured.in_progress} running · ${evalMeasured.failed} failed` +
      ` · ${evalMeasured.model_evals} model, ${evalMeasured.rag_evals} RAG`
    : evals
      ? evals.note ?? 'Bedrock did not answer, so evaluation state is unknown.'
      : 'Reading Bedrock evaluation jobs…';
  // A failed job is NOT automatically a failing model. Measured on this estate: the one
  // failed job reports "This Model is marked by provider as Legacy and you have not been
  // actively using the model in the last 30 days" — nothing about model quality at all.
  const evalCaveat =
    evalMeasured && evalMeasured.failed > 0
      ? `${evalMeasured.failed} job(s) failed — a job failure can mean a LEGACY model AWS no longer serves, not a bad model`
      : undefined;

  return (
    <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
      <EvidenceCard
        label="Spend attribution"
        to="/govern/finops?tab=caller-attribution"
        icon="currency-dollar"
        live={attrLive}
        value={attrValue}
        valueClass={attrBroken ? 'text-rose-600' : 'text-slate-900'}
        sub={attrSub}
        caveat={attrCaveat}
        caveatClass={attrBroken ? 'text-rose-700 font-medium' : 'text-amber-700'}
      />
      <EvidenceCard
        label="Enforcement actions"
        to="/govern/fleet"
        icon="shield-check"
        live={actLive}
        value={actValue}
        valueClass={actions && actions.failed > 0 ? 'text-rose-600' : 'text-slate-900'}
        sub={actSub}
        caveat={actCaveat}
        caveatClass={actions && actions.failed > 0 ? 'text-rose-700 font-medium' : 'text-amber-700'}
      />
      <EvidenceCard
        label="Model evaluations"
        to="/govern/models/evaluate"
        icon="beaker"
        live={evalLive}
        value={evalValue}
        sub={evalSub}
        caveat={evalCaveat}
      />
    </div>
  );
}
