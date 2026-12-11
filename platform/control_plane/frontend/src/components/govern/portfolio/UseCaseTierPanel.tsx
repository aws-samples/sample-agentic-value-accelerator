/**
 * The risk tier for one use case: which RULE produced it, what it was NOT, and the control
 * set that follows from it.
 *
 * TEN FACTORS SET THE TIER; THE TIER SETS FIVE CONTROL DIMENSIONS. That is the whole
 * methodology, and the arrow only runs one way - nobody picks a tier and back-fills the
 * scores, which is why the recording form below has no tier field and the server refuses a
 * body carrying one.
 *
 * ── SHOWING A TIER WITHOUT SAYING WHICH RULE SET IT IS THE MAIN THING TO AVOID ───────────
 * There are TWO rules and they are different KINDS of rule:
 *
 *   RULE 1 - the highest factor score sets Tiers 1 to 3. A MAX, not a mean: the control set
 *     has to cover the worst thing the use case does, and a mean lets nine ordinary factors
 *     dilute one that moves money. It tops out at Tier 3 by construction.
 *   RULE 2 - Tier 4 is a QUALIFYING PREDICATE over three conjoined conditions (acts on
 *     money, credit or accounts · hard to undo · no approval per action). NOT a score
 *     threshold, NOT a cutoff on the max, and not reachable by scoring alone however high.
 *
 * A single "Tier 3" chip is compatible with both, and with an unscored form. So
 * `determined_by` is rendered as the headline fact beside the tier, never as a tooltip.
 *
 * ── AN UNSCORED FACTOR IS NOT A ZERO ─────────────────────────────────────────────────────
 * `tier` is NULL when nothing is scored, and null must not render as Tier 1 - that would
 * assert that an untouched form describes a low-risk use case. Measured hazard, not a
 * hypothetical: every use case on this estate still carries the model default on all 26 of
 * its existing sub-scores. Where SOME factors are scored, the tier is PROVISIONAL and is a
 * FLOOR: because the rule is a max, scoring what is missing can only raise it.
 *
 * ── TWO TIERS, TWO FIELDS ────────────────────────────────────────────────────────────────
 * `recorded_tier` is what a named person signed on a date. `computed_tier` is arithmetic
 * over that record's own ten scores under TODAY's rules. They disagree when nobody has
 * signed, and they can disagree after a signature if the factor set has since been
 * recalibrated - which `delta.factor_set_changed_since_signing` reports rather than papering
 * over. Both are rendered; neither stands in for the other.
 *
 * ── THE FACTOR SET IS PROVISIONAL, AND SAYING SO IS NOT OPTIONAL ─────────────────────────
 * `provenance.confirmed_by_operator` is FALSE. The four tiers, the five dimensions, every
 * cell of the tier table and both rules are the operator's own; the ten factor NAMES are
 * this module's proposal from repository evidence. Three of the ten are verbatim from the
 * operator's Tier 4 row and seven are inferred, and the panel separates them, because
 * presenting the inferred seven as approved methodology is how a starting point gets quoted
 * as a signed control standard.
 *
 * ── A PROPOSAL IS NOT AN ASSIGNMENT, AND PRE-FILLING IS NOT SIGNING ──────────────────────
 * The ten factors used to be scoreable ONLY here, on a panel reachable only AFTER a use case
 * is promoted - so the assessment that selects the control set happened late, by a different
 * person, or not at all. The Plan workflow's Score step now writes an UNSIGNED PROPOSAL, and
 * this panel's job is to let an approver SIGN scores somebody else assessed rather than
 * re-assess from scratch.
 *
 * `proposed_by` IS WHO SCORED IT AND IS NEVER RENDERED AS AN APPROVER. A proposal carries
 * the scores and a date and CANNOT carry an approver - the server refuses one by name - so
 * REQ-07 reports a complete proposal as `unmeasurable:tier-unsigned`, a distinct verdict
 * class rather than a pass: the evidence taxonomy wants the scores, an approver AND a date,
 * and a proposal has two of the three. So the factor selects are pre-filled and the approver
 * field is NOT, from the proposal or from anything else. The signature is the missing third.
 *
 * ── THE PRE-FILL IS REFUSED ACROSS A RECALIBRATION ───────────────────────────────────────
 * `factor_set_fingerprint` says which factor set the scores were given against. When it
 * differs from the methodology's, filling the form would map numbers onto factors nobody was
 * asked about - a 3 for "acts on money" landing on whatever holds that id today - and the
 * form would then read as an assessment of today's questions. Nothing is pre-filled in that
 * case and the mismatch is said out loud instead.
 *
 * A SIGNED RECORD DOES NOT DELETE THE PROPOSAL EITHER. It supersedes it, and the proposal
 * survives as PROVENANCE so that "assessed by A, signed by B" stays readable - so where a
 * record exists the proposal is rendered as history and never as a pre-fill source.
 *
 * ── A NULL PROPOSAL IS AMBIGUOUS ─────────────────────────────────────────────────────────
 * `tierProposal` returns null both when nobody proposed one and when the store did not
 * answer. That is safe as "there is nothing to pre-fill" and is NOT safe as the basis for a
 * rendered claim that no proposal exists, so no such claim is made: with no proposal in hand
 * this panel says nothing about proposals at all. A proposal read that THREW is a different
 * matter - that is a known failure and is reported as one.
 */
import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  useCasePortfolioApi,
  type TierAssignmentRequest,
  type TierControlItem,
  type TierControlSet,
  type TierRiskFactor,
  type TieringMethodologyResponse,
  type UseCaseRiskTier,
  type UseCaseTierProposal,
  type UseCaseTierRecord,
  type UseCaseTierResponse,
} from '../../../api/client';
import { Icon, type IconName } from '../icons';
import { LiveDataBadge } from '../DataSourceIndicator';
import { useCallerRole } from '../useCallerRole';
import { roleGate, type RoleGate } from '../rbacGate';

const CARD = 'bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 shadow-sm';

/** Tier tone. Deliberately no tone for a null tier - there is no chip to colour. */
const TIER_TONE: Record<UseCaseRiskTier, string> = {
  1: 'bg-emerald-50 border-emerald-200 text-emerald-800',
  2: 'bg-amber-50 border-amber-200 text-amber-800',
  3: 'bg-orange-50 border-orange-200 text-orange-800',
  4: 'bg-rose-50 border-rose-200 text-rose-800',
};

/**
 * How each value of `determined_by` reads on screen.
 *
 * A total record over the three values the server emits, so a fourth rule cannot be added
 * server-side and render as a blank label. `max-of-factors` and `tier-4-predicate` get
 * different icons on purpose: one is arithmetic, the other is a capability test.
 */
const RULE_LABEL: Record<string, { icon: IconName; headline: string; detail: string }> = {
  'max-of-factors': {
    icon: 'arrow-trending-up',
    headline: 'RULE 1 — highest factor score',
    detail:
      'A MAX over the scored factors, not a mean and not a weighted composite. It tops out '
      + 'at Tier 3 by construction, so this rule cannot have produced a Tier 4.',
  },
  'tier-4-predicate': {
    icon: 'no-symbol',
    headline: 'RULE 2 — Tier 4 qualifying predicate',
    detail:
      'Three conjoined conditions, all met. A qualifying predicate rather than a score '
      + 'threshold: the max-of-factors rule was not consulted and could not have produced '
      + 'this tier.',
  },
  unscored: {
    icon: 'minus-circle',
    headline: 'No rule applied — nothing is scored',
    detail:
      'There is nothing to take a max over, and the predicate is undetermined rather than '
      + 'ruled out. Reporting Tier 1 here would assert that an unscored use case is a '
      + 'low-risk one.',
  },
};

/**
 * THE FOUR WAYS AN UNSIGNED PROPOSAL READS, and only one of them pre-fills anything.
 *
 * A union rather than two booleans, because the combinations are not independent: "a record
 * exists" and "the fingerprint moved" would both argue for not pre-filling, and a reader
 * handed two flags has to work out which sentence to believe. One arm, one sentence.
 */
type ProposalStance = 'prefill' | 'recalibrated' | 'provenance-for-record' | 'record-unknown';

/**
 * How each stance reads on screen.
 *
 * ANNOTATED `Record<ProposalStance, …>` RATHER THAN `satisfies`, because the key type here
 * is the union itself: a fifth arm does not compile until somebody decides what it says, and
 * a key that is not a stance does not compile either. (`RULE_LABEL` above is
 * `Record<string, …>` because the server owns those keys, which is why its totality has to
 * be checked by a gate instead.)
 *
 * The tones are deliberately NOT `TIER_TONE`. That vocabulary belongs to a tier that was
 * signed or computed, and a proposed Tier 4 wearing the same rose chip as a signed one is
 * exactly the blur this panel exists to prevent.
 */
const PROPOSAL_STANCE: Record<ProposalStance, {
  icon: IconName;
  card: string;
  head: string;
  body: string;
  heading: string;
  lead: string;
}> = {
  prefill: {
    icon: 'pencil-square',
    card: 'border-amber-200 bg-amber-50',
    head: 'text-amber-900',
    body: 'text-amber-900/90',
    heading: 'PROPOSED scores, pre-filled below and NOT YET SIGNED',
    lead:
      'The factor selects in the form below were filled from this proposal. Nothing has been '
      + 'recorded: a proposal carries the scores and a date and cannot carry an approver, so '
      + 'what is below is somebody else\'s assessment waiting for a signature. Signing it is '
      + 'what turns these numbers into a tier assignment.',
  },
  recalibrated: {
    icon: 'exclamation-triangle',
    card: 'border-rose-200 bg-rose-50',
    head: 'text-rose-900',
    body: 'text-rose-900/90',
    heading: 'Scored against a DIFFERENT factor set — nothing has been pre-filled',
    lead:
      'These scores were given against a different factor set. Pre-filling them would attach '
      + 'somebody\'s answers to questions they were not asked, and the form would then read as '
      + 'an assessment of today\'s factors. Score the form yourself; treat what follows as '
      + 'evidence of what was assessed, by whom and when.',
  },
  'provenance-for-record': {
    icon: 'finger-print',
    card: 'border-slate-200 bg-slate-50/60',
    head: 'text-slate-800',
    body: 'text-slate-600',
    heading: 'Unsigned proposal, kept as PROVENANCE for the signature above',
    lead:
      'A proposal deliberately survives the signing that supersedes it, so that "assessed by '
      + 'one person, signed by another" stays readable. It does not override the recorded '
      + 'tier, nothing here has been pre-filled, and none of it is a second opinion — it is '
      + 'the scoring step that preceded the signature.',
  },
  'record-unknown': {
    icon: 'minus-circle',
    card: 'border-amber-200 bg-amber-50',
    head: 'text-amber-900',
    body: 'text-amber-900/90',
    heading: 'A proposal exists; whether anybody has already signed one is UNKNOWN',
    lead:
      'No signature came back, and the read that would have carried one was not a live read — '
      + 'so "nobody has signed" is an unknown here rather than a no. Nothing has been '
      + 'pre-filled: putting an unsigned assessment into the form on the strength of a failed '
      + 'read could put it in front of an approver who has already signed a different one.',
  },
};

/**
 * Which stance applies. A PURE function of the four facts, and the ORDER of the tests is the
 * whole content of it.
 *
 * A SIGNATURE IN HAND IS TESTED FIRST, and `tierWasRead` second - not the other way round.
 * `live` is about the READ, and a read can be un-live while still carrying a record: a
 * `source: "memory"` tier is a real signature that the table refused to persist. Testing
 * liveness first would report "whether anybody has signed is unknown" on the same screen as
 * that record's own approver and date, which is a contradiction the reader cannot resolve.
 *
 * `tierWasRead` STILL PRECEDES THE FINGERPRINT TEST, which is the half that matters for the
 * pre-fill: once `recorded` is null, whether that null means "nobody signed" or "the read
 * failed" is exactly what `live` answers, and pre-filling on the strength of a failed read
 * could put an unsigned assessment in front of an approver who already signed another one.
 */
function proposalStanceOf(
  proposal: UseCaseTierProposal | null,
  recorded: UseCaseTierRecord | null,
  tierWasRead: boolean,
  methodologyFingerprint: string,
): ProposalStance | null {
  if (proposal === null) return null;
  if (recorded !== null) return 'provenance-for-record';
  if (!tierWasRead) return 'record-unknown';
  if (proposal.factor_set_fingerprint !== methodologyFingerprint) return 'recalibrated';
  return 'prefill';
}

export default function UseCaseTierPanel({ useCaseId }: { useCaseId: string }) {
  const [tier, setTier] = useState<UseCaseTierResponse | null>(null);
  const [methodology, setMethodology] = useState<TieringMethodologyResponse | null>(null);
  // THE UNSIGNED PROPOSAL, AND ITS READ FAILURE, AS TWO SEPARATE FACTS. A null proposal is
  // ambiguous - nobody proposed one, or the store did not answer - so it can never support a
  // rendered claim of absence. A read that THREW is not ambiguous, and is reported.
  const [proposal, setProposal] = useState<UseCaseTierProposal | null>(null);
  const [proposalReadError, setProposalReadError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [refreshKey, setRefreshKey] = useState(0);
  const [showMethod, setShowMethod] = useState(false);

  // ROLE GATING. The write is OPERATOR server-side, so offering it to a VIEWER buys them a
  // 403 instead of an answer. `roleGate` keeps `role-unknown` distinct from
  // `role-insufficient`: a failed identity read is not read-only permission.
  const { roleLevel } = useCallerRole();
  const gate = roleGate(roleLevel, 'OPERATOR', 'Recording a risk tier');

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError(null);
    Promise.all([
      useCasePortfolioApi.tier(useCaseId),
      useCasePortfolioApi.tieringMethodology(),
      // THE PROPOSAL READ DEGRADES ON ITS OWN. Letting its rejection reach the Promise.all
      // would blank the SIGNED tier - the more important of the two artefacts - on a failure
      // to read an unsigned one. Rejection is folded into a value here instead.
      useCasePortfolioApi.tierProposal(useCaseId).then(
        (p) => ({ proposal: p, readError: null as string | null }),
        (e: unknown) => ({
          proposal: null,
          readError: e instanceof Error ? e.message : 'The proposal read failed.',
        }),
      ),
    ])
      .then(([t, m, p]) => {
        if (cancelled) return;
        setTier(t);
        setMethodology(m);
        setProposal(p.proposal);
        setProposalReadError(p.readError);
        setLoading(false);
      })
      .catch((e: unknown) => {
        if (cancelled) return;
        setError(e instanceof Error ? e.message : 'The tier could not be read.');
        setLoading(false);
      });
    return () => { cancelled = true; };
  }, [useCaseId, refreshKey]);

  /** Factor id to its human name, so an unscored list names factors rather than ids. */
  const factorName = useMemo(() => {
    const map = new Map<string, string>();
    for (const f of methodology?.factors ?? []) map.set(f.id, f.name);
    return (id: string) => map.get(id) ?? id;
  }, [methodology]);

  /**
   * TODAY's factor ids, so a pre-fill can never carry a factor the form does not render.
   *
   * Also the set a proposal's own ids are checked against: an id the methodology no longer
   * publishes is a score with nowhere to go, and it is named rather than dropped.
   */
  const currentFactorIds = useMemo(
    () => new Set((methodology?.factors ?? []).map((f) => f.id)),
    [methodology],
  );

  if (loading) {
    return (
      <div className={`${CARD} p-4 text-xs text-slate-500`}>
        Reading the tier record, the methodology and any unsigned proposal…
      </div>
    );
  }
  if (error || !tier || !methodology) {
    return (
      <div className={`${CARD} p-4`}>
        <div className="flex items-start gap-2 text-xs text-rose-700">
          <Icon name="exclamation-triangle" className="w-4 h-4 mt-0.5 shrink-0" />
          <span>
            The tier could not be read, so no tier is shown. Deliberately not rendered as
            un-tiered: "we cannot tell you" and "nobody has assessed this" are different
            answers. {error}
          </span>
        </div>
      </div>
    );
  }

  const computed = tier.computed;
  const rule = RULE_LABEL[computed.determined_by];
  // THE STORE'S OWN THREE STATES. `unavailable` is UNKNOWN - not un-tiered - and
  // `invalid-id` means no lookup was even attempted, so it is not a statement about this
  // use case at all.
  const storeUnreadable = tier.source === 'unavailable';
  const invalidId = tier.source === 'invalid-id';
  // `live` IS ABOUT THE READ, NOT THE ROWS, and a Demo badge beside a count does not stop
  // the count asserting a fact. When the store did not answer, `scored_count` is 0 and
  // `unscored_factors` holds all ten - not because this use case is unassessed, but because
  // nothing could be loaded. So the counts are WITHHELD here rather than badged, which is
  // the one thing a badge cannot do.
  const tierWasRead = tier.live;

  // ── THE PROPOSAL, AND WHETHER IT MAY TOUCH THE FORM ──
  const proposalStance = proposalStanceOf(
    proposal,
    tier.recorded,
    tierWasRead,
    methodology.provenance.factor_set_fingerprint,
  );
  /**
   * The pre-fill, or null. ONE arm of four produces one.
   *
   * Filtered to today's factor ids, because the form renders today's factors and a score
   * held for an id it does not render would be submitted invisibly. Where the fingerprints
   * agree that filter should drop nothing, so anything it DOES drop is a contradiction
   * between two server facts and is reported rather than swallowed.
   */
  const prefill = proposal !== null && proposalStance === 'prefill'
    ? {
      scores: Object.fromEntries(
        Object.entries(proposal.factor_scores).filter(([id]) => currentFactorIds.has(id)),
      ),
      proposedBy: proposal.proposed_by,
      proposedAt: proposal.proposed_at,
    }
    : null;
  const droppedScoredIds = proposal !== null && proposalStance === 'prefill'
    ? Object.entries(proposal.factor_scores)
      .filter(([id, v]) => typeof v === 'number' && !currentFactorIds.has(id))
      .map(([id]) => id)
    : [];

  return (
    <div className={`${CARD} p-4 space-y-4`}>
      <div className="flex items-start justify-between gap-4">
        <div>
          <div className="text-sm font-semibold text-slate-900">Risk tier</div>
          <div className="text-[11px] text-slate-500">
            Ten factors set the tier; the tier sets five control dimensions. The arrow runs
            one way — the tier is derived, never chosen.
          </div>
        </div>
        <LiveDataBadge live={tier.live} source={tier.source} detail={tier.note ?? undefined} />
      </div>

      {invalidId && (
        <div className="flex items-start gap-2 text-[11px] text-slate-600 bg-slate-50 border border-slate-200 rounded-lg px-3 py-2">
          <Icon name="information-circle" className="w-3.5 h-3.5 mt-0.5 shrink-0 text-slate-400" />
          <span>{tier.note}</span>
        </div>
      )}

      {storeUnreadable && (
        <div className="flex items-start gap-2 text-[11px] text-amber-800 bg-amber-50 border border-amber-200 rounded-lg px-3 py-2">
          <Icon name="exclamation-triangle" className="w-3.5 h-3.5 mt-0.5 shrink-0" />
          <span>
            <span className="font-semibold">The tier store could not be read, so this use
            case's tier is UNKNOWN.</span>{' '}
            That is not the same as un-tiered, and nothing below is a measurement of this use
            case: the ten factors report as unscored because no scores could be loaded, not
            because none exist. {tier.note}
          </span>
        </div>
      )}

      {/* ── the two tiers, as two fields ── */}
      <div className="grid grid-cols-2 gap-3">
        <div className="border border-slate-200/60 rounded-lg p-3">
          <div className="text-[10px] uppercase tracking-wide text-slate-500">
            Recorded — signed
          </div>
          <div className="mt-1">
            {tier.recorded_tier === null ? (
              <span className="text-xs text-slate-500 italic">
                {storeUnreadable
                  ? 'Unknown — the store did not answer'
                  : 'Nobody has signed a tier for this use case'}
              </span>
            ) : (
              <span className={`inline-flex px-2 py-0.5 rounded border text-sm font-semibold ${TIER_TONE[tier.recorded_tier]}`}>
                {tier.recorded?.tier_label ?? `Tier ${tier.recorded_tier}`}
              </span>
            )}
          </div>
          {tier.recorded ? (
            <div className="text-[10px] text-slate-500 mt-1.5 space-y-0.5">
              <div>
                Approved by <span className="font-medium text-slate-700">{tier.recorded.approver}</span>
                {' on '}{new Date(tier.recorded.recorded_at).toLocaleString()}
              </div>
              <div>
                Entered by {tier.recorded.recorded_by} — the approver and whoever types it in
                are stored separately, because whoever signs a Tier 4 off is routinely not
                whoever records it.
              </div>
              {tier.recorded.rationale && (
                <div className="text-slate-600 italic">{tier.recorded.rationale}</div>
              )}
            </div>
          ) : (
            <div className="text-[10px] text-slate-500 mt-1.5">
              An approval is a signature by a named person on a date. There is no signature
              here, so there is nothing to show in its place.
            </div>
          )}
        </div>

        <div className="border border-slate-200/60 rounded-lg p-3">
          <div className="text-[10px] uppercase tracking-wide text-slate-500">
            Computed — today's rules
          </div>
          <div className="mt-1">
            {/* NULL IS NOT TIER 1. No default, no `?? 1`, no fall back to the axis head. */}
            {computed.tier === null ? (
              <span className="text-xs text-slate-500 italic">
                {tierWasRead
                  ? `No tier — ${computed.scored_count} of ${methodology.provenance.factor_count} factors scored`
                  : 'No tier, and no scored count — the store did not answer, so how many factors have been scored is unknown rather than zero'}
              </span>
            ) : (
              <span className={`inline-flex px-2 py-0.5 rounded border text-sm font-semibold ${TIER_TONE[computed.tier]}`}>
                {computed.tier_label ?? `Tier ${computed.tier}`}
              </span>
            )}
          </div>
          <div className="text-[10px] text-slate-500 mt-1.5">
            Arithmetic over the record's own ten scores under today's rules and a factor set
            the operator has not confirmed. Not a second opinion on the use case — the same
            ten numbers, re-run.
          </div>
        </div>
      </div>

      {/* ── the delta, including whether the factor set moved under the signature ── */}
      <div className="border border-slate-200/60 rounded-lg px-3 py-2 bg-slate-50/60">
        <div className="flex items-center gap-2 text-[11px]">
          <Icon
            name={tier.delta.agree === null ? 'minus-circle' : tier.delta.agree ? 'check-circle' : 'exclamation-triangle'}
            className={`w-3.5 h-3.5 shrink-0 ${
              tier.delta.agree === null
                ? 'text-slate-400'
                : tier.delta.agree ? 'text-emerald-600' : 'text-rose-600'
            }`}
          />
          <span className="font-medium text-slate-800">
            Recorded{' '}
            {tier.delta.recorded_tier === null ? 'none' : `Tier ${tier.delta.recorded_tier}`}
            {' vs computed '}
            {tier.delta.computed_tier === null ? 'none' : `Tier ${tier.delta.computed_tier}`}
            {' — '}
            {tier.delta.agree === null
              ? 'nothing to compare'
              : tier.delta.agree ? 'they agree' : 'they disagree'}
          </span>
        </div>
        <div className="text-[10px] text-slate-600 mt-1">{tier.delta.reason}</div>
        {/* GUARDED ON A SIGNATURE EXISTING. "The factor set has not changed since signing"
            is a claim about a signature, so rendering it where there is none would assert
            an approval that nobody made. */}
        {tier.recorded !== null && (
          <div className="text-[10px] mt-1">
            {tier.delta.factor_set_changed_since_signing ? (
              <span className="text-amber-800">
                The factor set has been RECALIBRATED since this was signed (record
                fingerprint {tier.recorded.factor_set_fingerprint}, methodology now{' '}
                {methodology.provenance.factor_set_fingerprint}). The signature was given
                under different factors, so the two tiers can differ for that reason alone.
              </span>
            ) : (
              <span className="text-slate-500">
                The factor set has not changed since this was signed — same fingerprint{' '}
                {tier.recorded.factor_set_fingerprint} on both sides, so a disagreement
                cannot be blamed on recalibration.
              </span>
            )}
          </div>
        )}
      </div>

      {/* ── WHICH RULE, as a headline rather than a footnote ── */}
      <div className="border border-indigo-200/60 bg-indigo-50/40 rounded-lg px-3 py-2">
        <div className="flex items-center gap-2">
          <Icon name={rule?.icon ?? 'information-circle'} className="w-4 h-4 text-indigo-600 shrink-0" />
          <span className="text-xs font-semibold text-slate-900">
            {rule?.headline ?? `Rule not recognised: ${computed.determined_by}`}
          </span>
        </div>
        <div className="text-[10px] text-slate-600 mt-1">
          {rule?.detail
            ?? 'The server named a rule this panel does not know, so no explanation is given rather than a guessed one.'}
        </div>
        {computed.driving_factors.length > 0 && (
          <div className="text-[10px] text-slate-700 mt-1">
            Carried by{' '}
            <span className="font-medium">
              {computed.driving_factors.map(factorName).join(', ')}
            </span>
            {computed.max_factor_score !== null && ` at ${computed.max_factor_score} of ${methodology.factor_score_scale.max}`}
          </div>
        )}
        <div className="text-[10px] text-slate-500 mt-1 border-t border-indigo-200/50 pt-1">
          {computed.rule_note}
        </div>
      </div>

      {/* ── PROVISIONAL means FLOOR, and the missing factors are named ──
          Gated on the read having happened. With an unreadable store every factor comes
          back unscored, and naming ten factors as "outstanding" would turn a failed read
          into a list of work nobody actually owes. */}
      {computed.provisional && tierWasRead && (
        <div className="border border-amber-200 bg-amber-50 rounded-lg px-3 py-2">
          <div className="flex items-center gap-2 text-xs font-semibold text-amber-900">
            <Icon name="exclamation-triangle" className="w-3.5 h-3.5 shrink-0" />
            {computed.tier === null
              ? `Nothing is scored — ${computed.unscored_factors.length} of ${methodology.provenance.factor_count} factors outstanding`
              : `PROVISIONAL — this tier is a FLOOR, not a measurement`}
          </div>
          <div className="text-[10px] text-amber-900/90 mt-1">
            {computed.unscored_factors.length} of {methodology.provenance.factor_count}{' '}
            factors are unscored. An unscored factor is NOT a zero and is excluded from the
            max rather than defaulted into it, so scoring what is missing can only raise the
            tier, never lower it.
          </div>
          <ul className="mt-1.5 flex flex-wrap gap-1">
            {computed.unscored_factors.map(id => (
              <li
                key={id}
                className="text-[10px] px-1.5 py-0.5 rounded border border-amber-300 bg-white/70 text-amber-900"
              >
                {factorName(id)}
              </li>
            ))}
          </ul>
        </div>
      )}

      {/* ── the Tier 4 predicate, three-valued ── */}
      <Tier4Predicate result={computed.tier_4_predicate} conjunction={methodology.tier_4_predicate.conjunction} />

      {/* ── the control set the tier produces ── */}
      {computed.controls === null ? (
        <div className="border border-slate-200/60 rounded-lg px-3 py-2 text-[11px] text-slate-600">
          <span className="font-medium text-slate-800">No control set.</span> The five control
          dimensions are a function of the tier, and there is no tier
          {storeUnreadable
            ? ' because the store did not answer'
            : ' because no factor has been scored'}
          . Publishing the Tier 1 column here would hand this use case the lightest control
          set on the strength of an empty form.
        </div>
      ) : (
        <ControlSet controls={computed.controls} methodology={methodology} />
      )}

      {/* ── the factor set is PROVISIONAL ── */}
      <FactorSetProvenanceBlock methodology={methodology} open={showMethod} onToggle={() => setShowMethod(s => !s)} />

      {/* ── A FAILED PROPOSAL READ IS A FACT; AN ABSENT ONE IS NOT ──
          `tierProposal` answering null covers both "nobody proposed one" and "the store did
          not answer", so nothing is rendered in that case. A read that THREW is unambiguous
          and is reported, because an approver about to score ten factors from scratch should
          know that somebody may already have scored them. */}
      {proposalReadError !== null && (
        <div className="flex items-start gap-2 text-[11px] text-amber-800 bg-amber-50 border border-amber-200 rounded-lg px-3 py-2">
          <Icon name="exclamation-triangle" className="w-3.5 h-3.5 mt-0.5 shrink-0" />
          <span>
            <span className="font-semibold">The unsigned-proposal read FAILED, so whether
            anybody has already scored these factors is unknown.</span>{' '}
            Nothing has been pre-filled below, and this is deliberately not reported as an
            absence: a read that failed and an assessment that was never made are different
            answers. {proposalReadError}
          </span>
        </div>
      )}

      {/* ── the unsigned proposal ──
          DIRECTLY ABOVE THE FORM, because in the pre-fill arm it makes a claim about what is
          below it, and a block claiming "pre-filled below" has to actually be above the
          thing it filled. The other three arms pre-fill nothing and read as history, which
          is also fine here: the form is where somebody would otherwise re-score from
          scratch, which is the thing this block exists to prevent. */}
      {proposal !== null && proposalStance !== null && (
        <TierProposalBlock
          proposal={proposal}
          stance={proposalStance}
          methodology={methodology}
          factorName={factorName}
          currentFactorIds={currentFactorIds}
          droppedScoredIds={droppedScoredIds}
          recordedAt={tier.recorded?.recorded_at ?? null}
        />
      )}

      {/* ── the recording form. The GATE OBJECT goes in whole. ── */}
      <TierRecordingForm
        useCaseId={useCaseId}
        factors={methodology.factors}
        scale={methodology.factor_score_scale}
        gate={gate}
        prefill={prefill}
        onRecorded={() => setRefreshKey(k => k + 1)}
      />
    </div>
  );
}

/**
 * An unsigned proposal, in whichever of the four ways it reads - and never as an assignment.
 *
 * WHAT THIS MAY NOT DO, in one place:
 *   - `proposed_by` is WHO SCORED IT. It is never labelled approver, approved by, signed by,
 *     or owner. The panel above has an "Approved by" line and it is fed by the RECORD.
 *   - `tier` is labelled PROPOSED in the chip itself, so the chip cannot be read as a
 *     signed tier even screenshotted out of context, and it does not borrow `TIER_TONE`.
 *   - No tier is computed here. The server derived `tier` with the same `compute_tier` the
 *     signed path uses and STORED it, so an approver sees the tier that was actually
 *     proposed; a second implementation in TypeScript would drift, and a wrong tier shown to
 *     an approver is worse than no tier.
 *
 * AND THERE IS DELIBERATELY NO `LiveDataBadge` ON THIS BLOCK. The proposal response carries
 * no `live` / `source` / `note` triple of its own - unlike the tier response, which feeds the
 * badge in the panel header - so a badge here would have to name a store the payload never
 * reported, and `live={true}` would be a literal standing in for a read nobody measured. The
 * block's provenance is said in words instead: who scored it, when, from which surface,
 * against which factor set. A failed proposal read is likewise reported in words, above.
 */
function TierProposalBlock({
  proposal, stance, methodology, factorName, currentFactorIds, droppedScoredIds, recordedAt,
}: {
  proposal: UseCaseTierProposal;
  stance: ProposalStance;
  methodology: TieringMethodologyResponse;
  factorName: (id: string) => string;
  currentFactorIds: Set<string>;
  droppedScoredIds: string[];
  recordedAt: string | null;
}) {
  const s = PROPOSAL_STANCE[stance];
  const fingerprintAgrees =
    proposal.factor_set_fingerprint === methodology.provenance.factor_set_fingerprint;
  const proposalRule = RULE_LABEL[proposal.determined_by];
  // WHICH CAME FIRST IS A CLAIM, so it is only made when BOTH timestamps parse. A proposal
  // made AFTER the signature is not the provenance of that signature - it is an outstanding
  // re-assessment - and calling it provenance would read the history backwards.
  const proposedAtMs = Date.parse(proposal.proposed_at);
  const recordedAtMs = recordedAt === null ? Number.NaN : Date.parse(recordedAt);
  const datesComparable = !Number.isNaN(proposedAtMs) && !Number.isNaN(recordedAtMs);
  const proposedBeforeSignature = datesComparable && proposedAtMs <= recordedAtMs;

  return (
    <div className={`border rounded-lg px-3 py-2 ${s.card}`}>
      <div className="flex items-start gap-2">
        <Icon name={s.icon} className={`w-4 h-4 mt-0.5 shrink-0 ${s.head}`} />
        <div className="min-w-0">
          <div className={`text-xs font-semibold ${s.head}`}>{s.heading}</div>
          <div className={`text-[10px] mt-0.5 ${s.body}`}>{s.lead}</div>
        </div>
      </div>

      {/* WHO SCORED IT, NAMED AS THE SCORER. */}
      <div className={`text-[10px] mt-1.5 ${s.body}`}>
        Scored by <span className="font-medium text-slate-800">{proposal.proposed_by}</span>
        {' on '}{new Date(proposal.proposed_at).toLocaleString()}. That is who ASSESSED it —
        not an approver, and not an approval. This artefact cannot carry an approver at all:
        the server refuses one by name, which is the whole difference between a proposal and
        the signed record.
      </div>

      {/* THE PROPOSED TIER, LABELLED PROPOSED IN THE CHIP. */}
      <div className="mt-1.5 flex items-start gap-2 flex-wrap">
        {proposal.tier === null ? (
          <span className="text-[11px] text-slate-600 italic">
            No proposed tier — not one factor was scored. Null is deliberately not Tier 1.
          </span>
        ) : (
          <span className="inline-flex px-2 py-0.5 rounded border border-slate-300 bg-white text-xs font-semibold text-slate-800">
            Proposed: {proposal.tier_label ?? `Tier ${proposal.tier}`}
          </span>
        )}
        {proposal.tier !== null && (
          <span className="text-[10px] text-slate-600 mt-0.5">
            {proposalRule?.headline
              ?? `Rule not recognised: ${proposal.determined_by}`} — the tier the server
            derived when the proposal was made, stored rather than recomputed on read.
          </span>
        )}
      </div>

      {/* PROVISIONAL MEANS FLOOR HERE TOO, and the rule is the reason. */}
      {proposal.provisional && (
        <div className="mt-1.5 border border-amber-300 bg-white/70 rounded px-2 py-1.5">
          <div className="text-[11px] font-semibold text-amber-900">
            PROVISIONAL — the proposed tier is a FLOOR
          </div>
          <div className="text-[10px] text-amber-900/90 mt-0.5">
            {proposal.unscored_factors.length} factor(s) carried no score when this was
            proposed. Because the rule is a MAX over the factors, scoring what is missing can
            only RAISE the proposed tier, never lower it — so this is the least it can be,
            not what it is.
          </div>
          <ul className="mt-1 flex flex-wrap gap-1">
            {proposal.unscored_factors.map(id => (
              <li
                key={id}
                className="text-[10px] px-1.5 py-0.5 rounded border border-amber-300 bg-white text-amber-900"
              >
                {factorName(id)}
              </li>
            ))}
          </ul>
        </div>
      )}

      {proposal.rationale && (
        <div className={`text-[10px] mt-1.5 italic ${s.body}`}>{proposal.rationale}</div>
      )}

      {/* THE SCORES THEMSELVES, except where the form below is already showing them. */}
      {stance !== 'prefill' && (
        <ProposedScoreList
          proposal={proposal}
          factorName={factorName}
          currentFactorIds={currentFactorIds}
        />
      )}

      {/* A SERVER CONTRADICTION, if the filter dropped a score the fingerprint said it
          could not. Reported rather than swallowed: a silently dropped score is a factor
          the approver believes was assessed and that nothing will submit. */}
      {droppedScoredIds.length > 0 && (
        <div className="text-[10px] text-rose-700 mt-1.5">
          {droppedScoredIds.length} scored factor id(s) in this proposal are not in today's
          factor set even though the fingerprints agree, so they were NOT pre-filled and the
          two server facts do not reconcile: {droppedScoredIds.join(', ')}.
        </div>
      )}

      {/* THE FINGERPRINT, in both directions. */}
      <div className="text-[10px] mt-1.5 border-t border-slate-200/60 pt-1.5">
        {fingerprintAgrees ? (
          <span className="text-slate-600">
            Scored against the factor set in force today — fingerprint{' '}
            <span className="font-mono">{proposal.factor_set_fingerprint}</span> on both
            sides, so these scores answer the factors the form below asks about.
          </span>
        ) : (
          <span className="text-rose-800">
            <span className="font-semibold">FINGERPRINT MISMATCH.</span> Proposed against{' '}
            <span className="font-mono">{proposal.factor_set_fingerprint}</span>; the
            methodology now publishes{' '}
            <span className="font-mono">
              {methodology.provenance.factor_set_fingerprint}
            </span>
            . The scores were given for DIFFERENT factor names, so they are shown and not
            filled in — you are being told before you sign, rather than after.
          </span>
        )}
      </div>

      {/* WHERE IT CAME FROM, AND WHAT THE GATE MAKES OF IT. */}
      <div className="text-[10px] text-slate-500 mt-1">
        Scored from <span className="font-mono">{proposal.proposed_from}</span>; the factor
        set was {proposal.factor_set_status} when it was scored.
        {stance !== 'provenance-for-record' && (
          <> The gate requirement REQ-07 reports a complete proposal as
          unmeasurable:tier-unsigned — a distinct verdict class, not a pass. The evidence
          taxonomy wants the scores, an approver AND a date; this has two of the three.</>
        )}
      </div>

      {/* ORDER, where there is a signature to be ordered against. */}
      {stance === 'provenance-for-record' && (
        <div className="text-[10px] mt-1">
          {!datesComparable ? (
            <span className="text-slate-500">
              Whether this was scored before or after the signature cannot be stated — one of
              the two timestamps did not parse, so no ordering is claimed.
            </span>
          ) : proposedBeforeSignature ? (
            <span className="text-slate-600">
              Scored BEFORE the signature above, so it is the assessment that signature was
              given on. Whether the signer kept these exact scores is a separate question the
              record answers: compare them against the record's own factor scores.
            </span>
          ) : (
            <span className="text-amber-800">
              Scored AFTER the signature above, so it is NOT the provenance of that
              signature — it is a later re-assessment that nobody has signed. The recorded
              tier still stands, and this proposal is outstanding work rather than history.
            </span>
          )}
        </div>
      )}
    </div>
  );
}

/**
 * The scores a proposal carries, for the three arms where the form is not showing them.
 *
 * SCORES ARE RENDERED BARE, with no "of 3". The proposal does not report the scale it was
 * scored on - only the factor set, by fingerprint - so quoting today's maximum beside a
 * score from a different factor set would be a derived claim dressed as a read one.
 *
 * An id today's methodology does not publish is a score with nowhere to land, and it is
 * NAMED rather than hidden: it is the most concrete evidence a reader can be given that the
 * proposal and the form are not talking about the same questions.
 */
function ProposedScoreList({ proposal, factorName, currentFactorIds }: {
  proposal: UseCaseTierProposal;
  factorName: (id: string) => string;
  currentFactorIds: Set<string>;
}) {
  const scored = Object.entries(proposal.factor_scores)
    .filter((e): e is [string, number] => typeof e[1] === 'number');
  const orphaned = scored.filter(([id]) => !currentFactorIds.has(id));

  if (scored.length === 0) {
    return (
      <div className="text-[10px] text-slate-600 mt-1.5">
        The proposal carries no score at all: every factor entry is null, and a null is an
        unscored factor rather than a zero.
      </div>
    );
  }
  return (
    <div className="mt-1.5">
      <div className="text-[10px] text-slate-600">
        The {scored.length} score(s) this proposal carries, shown bare: a proposal does not
        report the scale it was scored on.
        {orphaned.length > 0 && (
          <> {orphaned.length} of them name a factor id today's methodology does not publish
          at all, so there is no factor name to show and the id is shown instead.</>
        )}
      </div>
      <ul className="mt-1 flex flex-wrap gap-1">
        {scored.map(([id, v]) => (
          <li
            key={id}
            className={`text-[10px] px-1.5 py-0.5 rounded border ${
              currentFactorIds.has(id)
                ? 'border-slate-300 bg-white text-slate-700'
                : 'border-rose-300 bg-rose-50 text-rose-800'
            }`}
          >
            {factorName(id)} — {v}
            {!currentFactorIds.has(id) && ' · not a factor today'}
          </li>
        ))}
      </ul>
    </div>
  );
}

/**
 * The Tier 4 predicate: three conditions, conjoined, each three-valued.
 *
 * `met` is true / false / NULL, and the null arm is the one that matters: an unscored
 * condition has not been ruled out, so Tier 4 is still REACHABLE. Rendering that as a red
 * cross would publish a measured "does not qualify" that nobody measured.
 */
function Tier4Predicate({ result, conjunction }: {
  result: UseCaseTierResponse['computed']['tier_4_predicate'];
  conjunction: string;
}) {
  return (
    <div className="border border-slate-200/60 rounded-lg px-3 py-2">
      <div className="text-xs font-semibold text-slate-900">
        Tier 4 — a qualifying predicate, not a score threshold
      </div>
      <div className="text-[10px] text-slate-500 mt-0.5 italic">{result.source_statement}</div>
      <div className="text-[10px] text-slate-600 mt-1">
        All {result.conditions.length} conditions must hold ({conjunction}). Meeting them is
        sufficient whatever the other factors score; failing them cannot be made up for by
        scoring high elsewhere.
      </div>
      <ul className="mt-1.5 space-y-1">
        {result.conditions.map(c => (
          <li key={c.factor_id} className="flex items-start gap-2 text-[11px]">
            <Icon
              name={c.met === null ? 'minus-circle' : c.met ? 'check-circle' : 'x-circle'}
              className={`w-3.5 h-3.5 mt-0.5 shrink-0 ${
                c.met === null ? 'text-slate-400' : c.met ? 'text-rose-600' : 'text-emerald-600'
              }`}
            />
            <div className="min-w-0">
              <span className="text-slate-800">{c.factor_name}</span>
              <span className="text-slate-400"> — {c.condition}</span>
              <div className="text-[10px] text-slate-500">
                {c.met === null
                  ? `Unscored, so this condition is neither met nor ruled out. Qualifies at ${c.qualifying_score}.`
                  : `Scored ${c.score} against a qualifying score of ${c.qualifying_score} — ${c.met ? 'condition holds' : 'condition does not hold'}.`}
              </div>
            </div>
          </li>
        ))}
      </ul>
      <div
        className={`text-[10px] mt-1.5 border-t pt-1.5 ${
          result.undetermined
            ? 'border-slate-200 text-slate-600'
            : result.qualifies
              ? 'border-rose-200 text-rose-700'
              : 'border-emerald-200 text-emerald-700'
        }`}
      >
        <span className="font-medium">
          {result.undetermined
            ? 'UNDETERMINED — Tier 4 is still reachable.'
            : result.qualifies
              ? 'QUALIFIES — this use case is Tier 4.'
              : 'Ruled out — a condition was measured and does not hold.'}
        </span>{' '}
        {result.note}
      </div>
    </div>
  );
}

/**
 * The five control dimensions for the tier that was derived.
 *
 * TWO OF THE FIVE ADD AND THREE REPLACE, and conflating them is a real error in both
 * directions: reading `revalidation` as cumulative gives a Tier 4 use case an annual review
 * AND a six-monthly one, while reading `policies` as replacing drops the read-only allow-list
 * off everything above Tier 1. `introduced_at_tier` is what makes the inherited items
 * distinguishable from the ones this tier adds.
 */
function ControlSet({ controls, methodology }: {
  controls: TierControlSet;
  methodology: TieringMethodologyResponse;
}) {
  const dim = (name: string) => methodology.control_dimensions.find(d => d.dimension === name);
  return (
    <div className="border border-slate-200/60 rounded-lg px-3 py-2">
      <div className="text-xs font-semibold text-slate-900">
        Controls required at {controls.tier_label}
      </div>
      <div className="text-[10px] text-slate-500 mt-0.5">
        Five dimensions. {controls.cumulative_dimensions.join(' and ')} ADD to the tiers
        below; the rest REPLACE what the lower tier asked for.
      </div>

      <div className="grid grid-cols-3 gap-2 mt-2">
        <Replaced label="Approver" value={controls.approver} note={dim('approver')?.note} />
        <Replaced label="Oversight" value={controls.oversight} note={dim('oversight')?.note} />
        <Replaced label="Revalidation" value={controls.revalidation} note={dim('revalidation')?.note} />
      </div>

      <div className="grid grid-cols-2 gap-3 mt-3">
        <CumulativeList
          label="Policies"
          items={controls.policies}
          tier={controls.tier}
          addedHere={controls.policies_added_at_this_tier}
          note={dim('policies')?.note}
        />
        <CumulativeList
          label="Testing"
          items={controls.testing}
          tier={controls.tier}
          addedHere={controls.testing_added_at_this_tier}
          note={dim('testing')?.note}
        />
      </div>

      {controls.calibration_examples.length > 0 && (
        <div className="text-[10px] text-slate-500 mt-2 border-t border-slate-100 pt-1.5">
          <span className="font-medium text-slate-600">Calibration examples at this tier:</span>{' '}
          {controls.calibration_examples.join(' · ')}
        </div>
      )}
    </div>
  );
}

function Replaced({ label, value, note }: { label: string; value: string; note?: string }) {
  return (
    <div className="border border-slate-200/60 rounded px-2 py-1.5">
      <div className="text-[10px] uppercase tracking-wide text-slate-500">{label}</div>
      <div className="text-[11px] text-slate-900 font-medium">{value}</div>
      <div className="text-[9px] text-slate-400 mt-0.5">
        Replaces, not adds.{note ? ` ${note}` : ''}
      </div>
    </div>
  );
}

/**
 * A cumulative dimension, with the inherited items visibly distinct from the added ones.
 *
 * The source table writes the additions with a leading plus sign. That mark is NOT
 * reproduced here, in text or as an icon: on a per-tier panel it reads as part of the
 * control's name, and it cannot express the thing the reader actually needs, which is WHICH
 * tier each inherited item came in at. `introduced_at_tier` carries that, so the mark is
 * redundant as well as misleading, and the two groups are separated by label and weight
 * instead.
 */
function CumulativeList({ label, items, tier, addedHere, note }: {
  label: string;
  items: TierControlItem[];
  tier: UseCaseRiskTier;
  addedHere: string[];
  note?: string;
}) {
  const inherited = items.filter(i => i.introduced_at_tier < tier);
  const added = items.filter(i => i.introduced_at_tier === tier);
  return (
    <div>
      <div className="text-[10px] uppercase tracking-wide text-slate-500">
        {label} — cumulative
      </div>
      <div className="text-[9px] text-slate-400 mb-1">
        {items.length} in force: {inherited.length} inherited from tiers below,{' '}
        {added.length} added at Tier {tier}.{note ? ` ${note}` : ''}
      </div>
      <ul className="space-y-0.5">
        {added.map(i => (
          <li key={i.item} className="flex items-start gap-1.5 text-[11px]">
            <Icon name="arrow-up-circle" className="w-3 h-3 mt-0.5 shrink-0 text-indigo-600" />
            <span className="text-slate-900 font-medium">{i.item}</span>
            <span className="text-[9px] px-1 rounded bg-indigo-50 border border-indigo-200 text-indigo-700 shrink-0">
              new at Tier {i.introduced_at_tier}
            </span>
          </li>
        ))}
        {inherited.map(i => (
          <li key={i.item} className="flex items-start gap-1.5 text-[11px]">
            <Icon name="circle" className="w-3 h-3 mt-0.5 shrink-0 text-slate-300" />
            <span className="text-slate-500">{i.item}</span>
            <span className="text-[9px] px-1 rounded bg-slate-50 border border-slate-200 text-slate-500 shrink-0">
              inherited from Tier {i.introduced_at_tier}
            </span>
          </li>
        ))}
      </ul>
      {/* AN ACCOUNTING IDENTITY. The server publishes the added items twice - once as
          `*_added_at_this_tier` strings and once via `introduced_at_tier` - and if the two
          disagree, one of them is wrong and the reader should not have to guess which. */}
      {added.length !== addedHere.length && (
        <div className="text-[9px] text-rose-600 mt-1">
          The server lists {addedHere.length} item(s) added at this tier but tags{' '}
          {added.length} with it — these do not reconcile, so one of the two is wrong.
        </div>
      )}
    </div>
  );
}

/**
 * Where the factor set came from, and what has NOT been confirmed.
 *
 * The three factors with `tier_4_component` are the operator's own words, lifted verbatim
 * from the Tier 4 row. The other seven were seeded from repository evidence by this module.
 * The split is derived from the response, not hand-counted, so a factor moving between the
 * two groups cannot leave a stale "three verbatim" sentence behind it.
 */
function FactorSetProvenanceBlock({ methodology, open, onToggle }: {
  methodology: TieringMethodologyResponse;
  open: boolean;
  onToggle: () => void;
}) {
  const verbatim = methodology.factors.filter(f => f.tier_4_component);
  const inferred = methodology.factors.filter(f => !f.tier_4_component);
  const p = methodology.provenance;
  return (
    <div className="border border-amber-200 bg-amber-50/50 rounded-lg px-3 py-2">
      <div className="flex items-start justify-between gap-3">
        <div className="flex items-start gap-2">
          <Icon name="beaker" className="w-3.5 h-3.5 mt-0.5 shrink-0 text-amber-700" />
          <div>
            <div className="text-xs font-semibold text-amber-900">
              {p.confirmed_by_operator
                ? 'Factor set confirmed by the operator'
                : `The factor set is ${p.status}`}
            </div>
            <div className="text-[10px] text-amber-900/90 mt-0.5">
              {verbatim.length} of {p.factor_count} factors are verbatim from the operator's
              Tier 4 row; the other {inferred.length} were inferred from repository evidence
              by this module and are a starting point, not signed methodology. Fingerprint{' '}
              <span className="font-mono">{p.factor_set_fingerprint}</span>.
            </div>
          </div>
        </div>
        <button
          type="button"
          onClick={onToggle}
          className="text-[10px] text-indigo-700 hover:underline shrink-0 inline-flex items-center gap-1"
        >
          <Icon name={open ? 'chevron-down' : 'chevron-right'} className="w-3 h-3" />
          {open ? 'Hide' : 'What is and is not confirmed'}
        </button>
      </div>

      {open && (
        <div className="mt-2 grid grid-cols-2 gap-3">
          <div>
            <div className="text-[10px] font-semibold text-emerald-800 uppercase tracking-wide">
              The operator's own ({p.confirmed.length})
            </div>
            <ul className="mt-1 space-y-0.5">
              {p.confirmed.map(c => (
                <li key={c} className="flex items-start gap-1.5 text-[10px] text-slate-700">
                  <Icon name="check-circle" className="w-3 h-3 mt-0.5 shrink-0 text-emerald-600" />
                  <span>{c}</span>
                </li>
              ))}
            </ul>
            <div className="text-[10px] font-semibold text-slate-700 uppercase tracking-wide mt-2">
              Verbatim factors ({verbatim.length})
            </div>
            <ul className="mt-1 space-y-0.5">
              {verbatim.map(f => (
                <li key={f.id} className="text-[10px] text-slate-700">{f.name}</li>
              ))}
            </ul>
          </div>
          <div>
            <div className="text-[10px] font-semibold text-amber-800 uppercase tracking-wide">
              NOT confirmed ({p.not_confirmed.length})
            </div>
            <ul className="mt-1 space-y-0.5">
              {p.not_confirmed.map(c => (
                <li key={c} className="flex items-start gap-1.5 text-[10px] text-slate-700">
                  <Icon name="minus-circle" className="w-3 h-3 mt-0.5 shrink-0 text-amber-600" />
                  <span>{c}</span>
                </li>
              ))}
            </ul>
            <div className="text-[10px] font-semibold text-slate-700 uppercase tracking-wide mt-2">
              Inferred factors ({inferred.length})
            </div>
            <ul className="mt-1 space-y-0.5">
              {inferred.map(f => (
                <li key={f.id} className="text-[10px] text-slate-600" title={f.evidence}>
                  {f.name}
                </li>
              ))}
            </ul>
          </div>
          <div className="col-span-2 border-t border-amber-200 pt-1.5 space-y-1">
            {p.factors_considered_and_not_seeded.map(c => (
              <div key={c.candidate} className="text-[10px] text-slate-600">
                <span className="font-mono text-slate-700">{c.candidate}</span> was considered
                and not seeded — {c.why_not_seeded}
              </div>
            ))}
            <div className="text-[10px] text-amber-900 italic">{p.calibration_invitation}</div>
            {methodology.rules.map(r => (
              <div key={r.id} className="text-[10px] text-slate-600">
                <span className="font-medium text-slate-800">{r.statement}</span>{' '}
                {r.is_not.join(' ')} {r.why}
              </div>
            ))}
            <div className="text-[10px] text-slate-500">{methodology.evidence_requirement}</div>
          </div>
        </div>
      )}
    </div>
  );
}

/**
 * Record a tier assignment: the ten factor scores, the approver, an optional rationale.
 *
 * THERE IS NO TIER FIELD AND THERE CANNOT BE ONE. The body is annotated
 * `TierAssignmentRequest`, which declares no tier, so adding a control for one does not
 * compile - and the server refuses a body carrying `tier` / `risk_tier` / `tier_label` /
 * `computed_tier` / `recorded_tier` with a 422 that names the key. Both halves matter: the
 * type stops it being written, the 422 stops it being smuggled past a client.
 *
 * THE DEFAULT FOR EVERY FACTOR IS UNSCORED, NOT 1. A form that opens with ten 1s and a
 * "Tier 1 Low" readout invites a signature on an assessment nobody performed, and because
 * the rule is a max, 1 is the single most consequential wrong default available.
 *
 * `prefill` IS THE ONE EXCEPTION, AND IT IS NOT A DEFAULT. It carries scores a NAMED person
 * assessed on a stated date against the factor set in force, the panel only builds it when
 * no signature exists and the fingerprints agree, and the form says whose they are and
 * whether they have since been changed. A default invents an assessment; this one quotes
 * one. THE APPROVER IS NEVER PRE-FILLED, from the proposal or from anything else -
 * `proposed_by` is who SCORED it, and typing it into the approver field would manufacture
 * the signature that is the entire point of recording.
 *
 * NOTHING PRE-FILLS ITSELF AFTER MOUNT, and nothing needs to: the panel returns a loading
 * card until all three reads resolve, so this form is only ever mounted with the proposal
 * already in hand. An effect that re-applied a pre-fill later could overwrite a score the
 * signer had just changed, which is the one thing a pre-fill must never do.
 *
 * `gate` ARRIVES WHOLE. Passing `gate.allowed` instead would satisfy a census while the
 * blocker sentence - the only thing that tells a read-only user WHY the control is dead -
 * never reaches the component that renders it.
 */
function TierRecordingForm({ useCaseId, factors, scale, gate, prefill, onRecorded }: {
  useCaseId: string;
  factors: TierRiskFactor[];
  scale: Record<string, number>;
  gate: RoleGate;
  prefill: { scores: Record<string, number | null>; proposedBy: string; proposedAt: string } | null;
  onRecorded: () => void;
}) {
  const [scores, setScores] = useState<Record<string, number | null>>(
    () => ({ ...(prefill?.scores ?? {}) }),
  );
  const [approver, setApprover] = useState('');
  const [rationale, setRationale] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [ok, setOk] = useState<string | null>(null);

  const scoredCount = Object.values(scores).filter(v => v !== null && v !== undefined).length;

  /** True while this factor still holds the score the proposal gave it. */
  const stillProposed = (id: string) =>
    prefill !== null
    && typeof prefill.scores[id] === 'number'
    && scores[id] === prefill.scores[id];
  // HOW MUCH OF SOMEBODY ELSE'S ASSESSMENT IS STILL ON SCREEN. A signer who changed the
  // numbers is signing their own assessment, not the one that was proposed, and that is the
  // difference between "assessed by A, signed by B" and "assessed and signed by B".
  const changedFromProposal = prefill === null
    ? 0
    : Object.keys(prefill.scores)
      .filter(id => (scores[id] ?? null) !== (prefill.scores[id] ?? null)).length;

  const submit = useCallback(async () => {
    setSubmitting(true);
    setErr(null);
    setOk(null);
    try {
      // THE ANNOTATION IS THE GUARD. `TierAssignmentRequest` has no tier field, so a tier
      // added here is a compile error rather than a 422 discovered in production.
      const body: TierAssignmentRequest = {
        factor_scores: scores,
        approver: approver.trim(),
        rationale: rationale.trim() || undefined,
      };
      const res = await useCasePortfolioApi.recordTier(useCaseId, body);
      setOk(
        res.recorded_tier === null
          ? 'Recorded. The server derived no tier, because no factor was scored.'
          : `Recorded as ${res.recorded?.tier_label ?? `Tier ${res.recorded_tier}`}, derived by the server from ${res.computed.scored_count} scored factor(s).`
          + (res.source === 'memory'
            ? ' NOT PERSISTED — the tier table did not accept the write, so this record lives in one process and is not durable evidence of an approval.'
            : ''),
      );
      setScores({});
      setApprover('');
      setRationale('');
      onRecorded();
    } catch (e: unknown) {
      const msg =
        (e as { response?: { data?: { detail?: unknown } } })?.response?.data?.detail;
      setErr(
        typeof msg === 'string'
          ? msg
          : e instanceof Error ? e.message : 'The tier assignment was refused.',
      );
    } finally {
      setSubmitting(false);
    }
  }, [approver, onRecorded, rationale, scores, useCaseId]);

  return (
    <div className="border-t border-slate-200/60 pt-3">
      <div className="text-xs font-semibold text-slate-900">Record a tier assignment</div>
      <div className="text-[11px] text-slate-500 mt-0.5">
        Score what you can and leave the rest unscored. A partial assessment is recorded
        rather than refused — refusing it pushes an assessor towards filling the gaps with a
        plausible number, and a provisional tier is a floor that can only go up. There is no
        tier to choose: the server derives it from these scores and stamps the date, and
        refuses a client-supplied tier by name.
      </div>

      {/* ── WHOSE SCORES ARE IN THE FORM, if they are not yours ── */}
      {prefill !== null && (
        <div className="mt-2 border border-amber-200 bg-amber-50 rounded-lg px-2.5 py-2">
          <div className="flex items-start gap-2 text-[11px] text-amber-900">
            <Icon name="pencil-square" className="w-3.5 h-3.5 mt-0.5 shrink-0" />
            <span>
              <span className="font-semibold">
                The {factors.length} factor selects below were PRE-FILLED from an unsigned
                proposal
              </span>{' '}
              scored by <span className="font-medium">{prefill.proposedBy}</span> on{' '}
              {new Date(prefill.proposedAt).toLocaleString()}. They are somebody else's
              assessment and they are not a signature. Change any of them you disagree with;
              recording is what makes them an assignment.
            </span>
          </div>
          <div className="text-[10px] text-amber-900/90 mt-1">
            {changedFromProposal === 0
              ? 'Every select still holds the score that was proposed, so recording now signs'
                + ' the assessment as it was made — under your name as approver, not theirs.'
              : `You have changed ${changedFromProposal} of the proposed score(s):`
                + ' what you record will be your assessment, not the one proposed.'}
            {' '}The amber-ringed selects are the ones still holding a proposed score.
          </div>
        </div>
      )}

      <div className="mt-2 grid grid-cols-2 gap-x-4 gap-y-1">
        {factors.map(f => (
          <label key={f.id} className="flex items-center justify-between gap-2 text-[11px]">
            <span className="text-slate-700 truncate" title={`${f.description}\n\nSeeded from: ${f.evidence}`}>
              {f.name}
              {f.tier_4_component && (
                <span className="ml-1 text-[9px] px-1 rounded bg-rose-50 border border-rose-200 text-rose-700">
                  Tier 4 condition
                </span>
              )}
            </span>
            <select
              value={scores[f.id] ?? ''}
              onChange={e =>
                setScores(s => ({
                  ...s,
                  // An empty selection is NULL, never `scale.min`. Coercing it to the
                  // bottom of the scale is the same defect as rendering a null tier as
                  // Tier 1, one layer earlier.
                  [f.id]: e.target.value === '' ? null : Number(e.target.value),
                }))
              }
              disabled={!gate.allowed || submitting}
              // THE RING IS THE PER-FACTOR HALF OF THE BANNER ABOVE. A signer needs to see
              // WHICH numbers are still somebody else's, not just that some of them are.
              className={`border rounded px-1.5 py-1 text-[11px] disabled:bg-slate-100 disabled:text-slate-400 shrink-0 ${
                stillProposed(f.id)
                  ? 'border-amber-400 bg-amber-50 ring-1 ring-amber-200'
                  : 'border-slate-300 bg-white'
              }`}
            >
              <option value="">not scored</option>
              {f.scale.map(lv => (
                <option key={lv.score} value={lv.score} title={lv.anchor}>
                  {lv.score} — {lv.label}
                </option>
              ))}
            </select>
          </label>
        ))}
      </div>

      <div className="flex items-end gap-2 flex-wrap mt-2">
        <label className="text-xs">
          <span className="block text-slate-600 mb-1">
            Approver <span className="text-rose-600">(required)</span>
          </span>
          <input
            value={approver}
            onChange={e => setApprover(e.target.value)}
            placeholder="Who signs this tier off"
            disabled={!gate.allowed || submitting}
            className="border border-slate-300 rounded-lg px-2 py-1.5 text-xs min-w-52 disabled:bg-slate-100"
          />
          {/* NEVER PRE-FILLED. `proposed_by` is who scored it, and a proposal cannot carry
              an approver at all - the server refuses one by name. Putting that name here
              would manufacture the signature the whole record exists to capture. */}
          {prefill !== null && (
            <span className="block text-[9px] text-slate-500 mt-0.5 max-w-52">
              Not pre-filled, deliberately. {prefill.proposedBy} SCORED this; a proposal
              cannot carry an approver, so this field is the signature and it is yours.
            </span>
          )}
        </label>
        <label className="text-xs flex-1 min-w-64">
          <span className="block text-slate-600 mb-1">
            Rationale <span className="text-slate-400">(optional)</span>
          </span>
          <input
            value={rationale}
            onChange={e => setRationale(e.target.value)}
            placeholder="Why these scores"
            disabled={!gate.allowed || submitting}
            className="w-full border border-slate-300 rounded-lg px-2 py-1.5 text-xs disabled:bg-slate-100"
          />
        </label>
        <button
          type="button"
          disabled={!gate.allowed || submitting || !approver.trim()}
          onClick={() => void submit()}
          className="text-xs px-3 py-1.5 rounded-lg bg-indigo-600 text-white hover:bg-indigo-700 disabled:bg-slate-200 disabled:text-slate-400"
        >
          {submitting ? 'Recording…' : 'Record tier'}
        </button>
      </div>

      <div className="text-[10px] text-slate-500 mt-1.5">
        {scoredCount} of {factors.length} factors scored. Scale runs{' '}
        {scale.min}–{scale.max}; the tier follows from the highest score, so the remaining{' '}
        {factors.length - scoredCount} can raise it but never lower it.
      </div>

      {!gate.allowed && gate.reason && (
        <div className="mt-2 flex items-start gap-2 text-[11px] text-slate-600 bg-slate-50 border border-slate-200 rounded px-2.5 py-2">
          <Icon name="lock-closed" className="w-3.5 h-3.5 mt-0.5 shrink-0 text-slate-400" />
          <span>{gate.reason}</span>
        </div>
      )}
      {err && (
        <div className="mt-2 flex items-start gap-2 text-[11px] text-rose-700 bg-rose-50 border border-rose-200 rounded px-2.5 py-2">
          <Icon name="exclamation-triangle" className="w-3.5 h-3.5 mt-0.5 shrink-0" />
          <span>{err}</span>
        </div>
      )}
      {ok && (
        <div className="mt-2 text-[11px] text-emerald-700 bg-emerald-50 border border-emerald-200 rounded px-2.5 py-2">
          {ok}
        </div>
      )}
    </div>
  );
}
