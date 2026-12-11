/**
 * The evidence package for one use case: six domains, their clause numbers, and every item
 * in one of THREE states.
 *
 * ── THE THIRD STATE IS THE WHOLE POINT, AND IT IS NOT A WORSE SECOND STATE ───────────────
 *   collected        - a real artifact was read in this process. `observed` says what and
 *                      from where, so the claim is auditable rather than asserted.
 *   collectable      - AVA holds a signal that can produce it and has not: the read was not
 *                      requested, or was denied, or found an empty population, or the join
 *                      between two readable signals has not been built. OUTSTANDING WORK -
 *                      somebody can go and do it.
 *   not-collectable  - AVA holds no signal at all, and `reason` names what is missing. A
 *                      PLATFORM GAP. No amount of work on the use case will close it, so
 *                      rendering it like the middle state sends an operator hunting for a
 *                      task that does not exist.
 *
 * The platform this was ported from has only `Collected` / `Collecting`, so there "we cannot
 * produce this" and "nobody has done this yet" are one string - which makes every platform
 * gap look like somebody's unfinished task. The two are given different icons, different
 * borders and different backgrounds here on purpose, and the reason text is the most useful
 * thing on the panel.
 *
 * ── READ `gap_count` AND `platform_gap_count` AS A PAIR, NEVER SUMMED ────────────────────
 * `gap_count` is the only number here that means somebody has work to do. `platform_gap_count`
 * is the items expected and not collectable. Summing them produces a "total gaps" figure that
 * nobody can act on and that would shrink only by a platform change being mistaken for
 * progress on the use case. Both exclude anything not yet expected at the current stage.
 *
 * ── AN EMPTY PACKAGE IS SOMETIMES CORRECT ────────────────────────────────────────────────
 * A use case in Ideation, Prototype or Prove Value has attested nothing because nothing is
 * yet asked of it. `evidence_expected_at_stage: false` with a stated reason is the RIGHT
 * answer there, and every gap count is zero by construction - a distinct state from
 * "expected and missing", and the source platform renders it as a full checklist of red
 * crosses because it computes a stage index against a nine-item list.
 *
 * AND THAT IS NOT THE SAME AS AN UNREADABLE REGISTRY. A `live: false` package means the
 * stage - and therefore which evidence is expected - is UNKNOWN. Collapsing the two would
 * report a failed read as a correct empty answer, which is the one mistake that makes this
 * surface worse than no surface.
 *
 * ── `content_sha256` MAKES A DELIBERATELY WEAK CLAIM ─────────────────────────────────────
 * It is a real SHA-256 over the canonical serialization of the items published, recomputable
 * by any reader, and it establishes only that the list was not altered between production and
 * reading. It is NOT tamper-evidence: the digest travels in the same unsigned document as the
 * content it covers. The source platform published `crypto.getRandomValues()` under the label
 * "Integrity Hash (SHA-256)" with the claim "this document is tamper-evident"; a false
 * assurance inside a compliance artifact is worse than a missing one, because it is
 * load-bearing in the reader's decision not to check.
 */
import { useEffect, useState, type ReactNode } from 'react';
import {
  useCasePortfolioApi,
  type EvidenceTaxonomyDomain,
  type EvidenceTaxonomyResponse,
  type EvidenceTaxonomySignal,
  type UseCaseEvidenceDomain,
  type UseCaseEvidenceItem,
  type UseCaseEvidenceResponse,
  type UseCaseEvidenceStatus,
} from '../../../api/client';
import { Icon, type IconName } from '../icons';
import { LiveDataBadge } from '../DataSourceIndicator';

const CARD = 'bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 shadow-sm';

/**
 * The three states, presented so the third cannot be mistaken for the second.
 *
 * `collectable` is amber and solid-bordered: a task. `not-collectable` is slate, DASHED and
 * shaded: a wall. Neither is rose - a platform gap is not a failure somebody committed, and
 * a red cross on it is the thing that sends people hunting for work that does not exist.
 */
const STATUS: Record<UseCaseEvidenceStatus, {
  icon: IconName;
  iconCls: string;
  rowCls: string;
  chipCls: string;
  label: string;
  meaning: string;
}> = {
  collected: {
    icon: 'check-circle',
    iconCls: 'text-emerald-600',
    rowCls: 'border-l-2 border-l-emerald-400 bg-emerald-50/20',
    chipCls: 'bg-emerald-50 border-emerald-200 text-emerald-800',
    label: 'collected',
    meaning: 'A real artifact was read. What was read is stated beneath it.',
  },
  collectable: {
    icon: 'clock',
    iconCls: 'text-amber-600',
    rowCls: 'border-l-2 border-l-amber-400 bg-amber-50/30',
    chipCls: 'bg-amber-50 border-amber-200 text-amber-800',
    label: 'collectable',
    meaning:
      'AVA holds a signal that can produce this and has not. Outstanding work: somebody '
      + 'can go and do it.',
  },
  'not-collectable': {
    icon: 'no-symbol',
    iconCls: 'text-slate-500',
    rowCls: 'border-l-2 border-dashed border-l-slate-400 bg-slate-100/70',
    chipCls: 'bg-slate-200/70 border-slate-400 text-slate-700',
    label: 'NOT COLLECTABLE',
    meaning:
      'AVA holds no signal at all. A platform gap — no work on this use case will close '
      + 'it, and the reason names what is missing.',
  },
};

/**
 * THE CATALOG HAS THREE STATES TOO, AND THE MIDDLE ONE IS NOT `collectable_in_principle`.
 *
 * `collectable_in_principle` is TRUE on several items that sit in `signals_unavailable`, and
 * reading the state off that field instead of off the bucket renders every one of them as
 * readable - which contradicts the domain's own `available_count` on the same row.
 *
 * THE COUNT, WITH ITS DATE, BECAUSE IT HAS ALREADY MOVED ONCE. Measured on 2026-11-25:
 * 13 available / 18 unavailable, of which 2 carried `collectable_in_principle: true`. As of
 * 2026-11-29 it is 4, not 2: `EV-OVS-03` (batch evaluation results) and `EV-CTL-04`
 * (approval record) were re-pointed in `backend/src/models/govern_use_case_evidence.py` from
 * `SOURCE_NONE` + `NO_SIGNAL` - which maps to `not-collectable`, i.e. "the platform CANNOT
 * do this" - to `JOIN_NOT_WIRED` with a real source, because both of their joins exist. This
 * sentence said "of which 2 carry `collectable_in_principle: true`. Those two are JOIN GAPS",
 * and the figure is quoted with its date rather than overwritten so the next reader can see
 * that the number is a reading and not a constant.
 *
 * THE FOUR SPLIT INTO TWO SHAPES AND THE DIFFERENCE IS WORTH KNOWING HERE, even though the
 * UI deliberately does not separate them. `EV-PUR-05` and `EV-OVS-01` have both sides
 * readable and NO JOIN WRITTEN ANYWHERE - the hop itself is the missing code. `EV-OVS-03`
 * and `EV-CTL-04` have the join ALREADY BUILT and read by another surface; what is missing
 * is a collector in `services/govern_use_case_evidence_service.py` that calls it. Both
 * shapes are the same KIND - a local code change, not a product gap - which is why they
 * share `join-not-wired` rather than earning a fourth catalog state.
 *
 * Whatever the count, the server's own note says these are counted apart from the platform
 * gaps BECAUSE THEY GO TO DIFFERENT PEOPLE. Flattening them into either neighbour throws
 * away the one fact a reader can act on. Both figures are DERIVED from the response at
 * render time (see `CatalogView`), so neither 2 nor 4 is typed anywhere this component
 * renders from.
 */
type CatalogState = 'readable' | 'join-gap' | 'product-gap';

const CATALOG_STATE: Record<CatalogState, {
  icon: IconName;
  iconCls: string;
  rowCls: string;
  chipCls: string;
  label: string;
  meaning: string;
}> = {
  readable: {
    icon: 'clock',
    iconCls: 'text-amber-600',
    rowCls: 'border-l-2 border-l-amber-400 bg-amber-50/30',
    chipCls: 'bg-amber-50 border-amber-200 text-amber-800',
    label: 'AVA can read this',
    meaning:
      'A read this build actually runs. Not a claim that it HAS been read for any use case.',
  },
  'join-gap': {
    icon: 'link-slash',
    iconCls: 'text-sky-700',
    rowCls: 'border-l-2 border-dashed border-l-sky-400 bg-sky-50/50',
    chipCls: 'bg-sky-50 border-sky-300 text-sky-800',
    label: 'not wired — join gap',
    // BROADENED 2026-11-29 TO COVER BOTH SHAPES OF THIS STATE. It read "Both sides of this
    // are readable and nothing joins them", which is now false for two of the four items
    // carrying it: `EV-OVS-03` and `EV-CTL-04` have the join BUILT and read by another
    // surface, and what is missing is a collector here that calls it. Same kind, same
    // person, so the same state - but a reader told "nothing joins them" about a join that
    // demonstrably exists stops believing the rest of the row.
    meaning:
      'Either both sides are readable and nothing joins them, or the join exists and is '
      + 'read elsewhere and nothing collects it for this package. Both close with a local '
      + 'code change, which is why they are counted apart from the platform gaps: they go '
      + 'to a different person.',
  },
  'product-gap': {
    icon: 'no-symbol',
    iconCls: 'text-slate-500',
    rowCls: 'border-l-2 border-dashed border-l-slate-400 bg-slate-100/70',
    chipCls: 'bg-slate-200/70 border-slate-400 text-slate-700',
    label: 'NOT COLLECTABLE',
    meaning:
      'The platform holds no signal at all. No work on this use case, and no local code '
      + 'change, will close it.',
  },
};

/**
 * Which catalog state a signal is in.
 *
 * `available` comes from WHICH BUCKET the server put it in, never from the signal's own
 * `collectable_in_principle` - see the note on `CATALOG_STATE` for the two items where
 * those two disagree.
 */
function catalogState(signal: EvidenceTaxonomySignal, available: boolean): CatalogState {
  if (available) return 'readable';
  return signal.collectable_in_principle ? 'join-gap' : 'product-gap';
}

/**
 * Gap kinds, in the words that say who closes them.
 *
 * TOTAL over the server's `EvidenceGapKind`, which is itself total over the gate engine's
 * `UnmeasurableKind` plus `join-not-wired`. An absent key renders no parenthetical at all
 * (see the `GAP_KIND_NOTE[item.gap_kind] &&` guard below), so a missing entry does not show
 * `undefined` - it shows the bare wire token with nothing saying who closes it, which is
 * the state this map exists to prevent.
 *
 * GREW BY FIVE ON 2026-12-02, and the two halves are different findings. `not-declared` and
 * `not-durable` are NEW kinds. `not-applicable`, `not-tiered` and `tier-unsigned` were added
 * to the server on 2026-12-01 and never reached here, so three kinds the wire could already
 * send have been rendering as bare tokens since - which is why this docblock now states the
 * totality as a property rather than leaving it to a count in a test.
 *
 * `join-not-wired` READ "both sides are readable and nothing joins them — a local code
 * change" until 2026-11-29, and that gloss covered only one of the two shapes the kind
 * carries. `EV-OVS-03` and `EV-CTL-04` were re-pointed into this kind on that date and
 * their joins ALREADY EXIST and are read by other surfaces - the missing code is a
 * collector here, not the hop. The old wording is quoted rather than deleted because it is
 * the sentence a later reader would restore on the reasonable belief that it was the
 * definition of the kind.
 */
const GAP_KIND_NOTE: Record<string, string> = {
  'no-signal': 'the platform holds no signal for this at all',
  'not-requested': 'the read was not requested — an unknown, not a measured absence',
  'read-failed': 'the read was attempted and failed',
  // NOT `read-failed` (the read worked) and NOT `no-population` (which is an assessed "none
  // apply", a finished step). This is an unanswered question, and the fix is a declaration.
  'not-declared':
    'the read succeeded and the input was never declared — an omission, not a broken store',
  // NEVER rendered as satisfied, which is the tempting reading since every control is met: a
  // completeness verdict a reviewer cannot go back and re-read is not evidence.
  'not-durable':
    'everything is satisfied and the record sits in process memory — nobody can re-read it',
  'unscored-defaults': 'the record exists but carries only model defaults',
  'partial-coverage': 'the read reached only part of the population',
  'no-population': 'the read succeeded and found nothing to read',
  'join-not-wired':
    'the signal exists and nothing joins or collects it here — a local code change',
  'not-applicable':
    'the obligation does not attach, assessed from a declaration that was made — nothing to collect',
  'not-tiered': 'no tier record and no proposal exist — somebody has to score the ten factors',
  'tier-unsigned':
    'the proposal carries all ten scores and no approver — somebody has to sign it',
};

export default function UseCaseEvidencePanel({ useCaseId }: { useCaseId: string }) {
  const [pkg, setPkg] = useState<UseCaseEvidenceResponse | null>(null);
  const [taxonomy, setTaxonomy] = useState<EvidenceTaxonomyResponse | null>(null);
  const [includeLive, setIncludeLive] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError(null);
    Promise.all([
      useCasePortfolioApi.evidence(useCaseId, includeLive),
      useCasePortfolioApi.evidenceTaxonomy(),
    ])
      .then(([p, t]) => {
        if (cancelled) return;
        setPkg(p);
        setTaxonomy(t);
        setLoading(false);
      })
      .catch((e: unknown) => {
        if (cancelled) return;
        setError(e instanceof Error ? e.message : 'The evidence package could not be read.');
        setLoading(false);
      });
    return () => { cancelled = true; };
  }, [useCaseId, includeLive]);

  if (loading) {
    return (
      <div className={`${CARD} p-4 text-xs text-slate-500`}>
        {includeLive
          ? 'Reading the evidence package with the slow signals on — the fleet fan-out is tens of seconds cold…'
          : 'Reading the evidence package…'}
      </div>
    );
  }
  if (error || !pkg || !taxonomy) {
    return (
      <div className={`${CARD} p-4`}>
        <div className="flex items-start gap-2 text-xs text-rose-700">
          <Icon name="exclamation-triangle" className="w-4 h-4 mt-0.5 shrink-0" />
          <span>
            The evidence package could not be read, so nothing is listed. Deliberately not
            rendered as an empty package, which would read as a use case with nothing
            outstanding. {error}
          </span>
        </div>
      </div>
    );
  }

  // THREE DIFFERENT EMPTY-LOOKING ANSWERS, AND THEY MUST NOT COLLAPSE.
  //   registryUnreadable - the stage is UNKNOWN, so which evidence is expected is unknown.
  //   notExpectedYet     - a measured, correct "nothing is asked of this use case yet".
  //   otherwise          - a real package.
  const registryUnreadable = !pkg.live;
  const notExpectedYet = pkg.live && !pkg.evidence_expected_at_stage;

  return (
    <div className={`${CARD} p-4 space-y-4`}>
      <div className="flex items-start justify-between gap-4">
        <div>
          <div className="text-sm font-semibold text-slate-900">Evidence package</div>
          <div className="text-[11px] text-slate-500">
            Six domains against the operator's own clause numbers. Every item is collected,
            collectable, or not collectable — and the third is a platform gap rather than
            somebody's outstanding task.
          </div>
        </div>
        <LiveDataBadge live={pkg.live} source={pkg.source} detail={pkg.note ?? undefined} />
      </div>

      {/* ── the three states as counts, with the two gap figures kept apart ── */}
      <div className="flex items-center gap-5 flex-wrap">
        <Count
          label="Collected"
          value={registryUnreadable ? null : pkg.collected_count}
          tone="text-emerald-700"
          caption="a real artifact was read"
        />
        <Count
          label="Collectable"
          value={registryUnreadable ? null : pkg.collectable_count}
          tone="text-amber-700"
          caption="outstanding work"
        />
        <Count
          label="Not collectable"
          value={registryUnreadable ? null : pkg.not_collectable_count}
          tone="text-slate-600"
          caption="platform gap"
        />
        <div className="border-l border-slate-200 pl-5">
          <div className="text-[10px] uppercase tracking-wide text-slate-500">
            Expected and outstanding
          </div>
          <div className="text-sm text-slate-800 tabular-nums">
            {registryUnreadable ? 'unknown' : (
              <>
                <span className="font-semibold text-amber-700">{pkg.gap_count}</span>
                {' work · '}
                <span className="font-semibold text-slate-600">{pkg.platform_gap_count}</span>
                {' platform'}
              </>
            )}
          </div>
          <div className="text-[10px] text-slate-400 max-w-80">
            Read as a pair, never summed. Only the first means somebody has work to do; the
            second goes to whoever builds the platform. Both exclude what is not yet expected
            at this stage.
          </div>
        </div>
      </div>

      {/* ── which empty answer this is ── */}
      {registryUnreadable && (
        <div className="flex items-start gap-2 text-[11px] text-amber-900 bg-amber-50 border border-amber-200 rounded-lg px-3 py-2">
          <Icon name="exclamation-triangle" className="w-3.5 h-3.5 mt-0.5 shrink-0" />
          <span>
            <span className="font-semibold">
              This use case's own evidence could not be read, so every item's state is
              UNKNOWN for it.
            </span>{' '}
            That is not "nothing has been collected", and it is not "no evidence is expected":
            the stage could not be read, so which items are even asked of this use case is
            unknown. The catalog below is what the PLATFORM can and cannot read — it describes
            AVA, not this use case. {pkg.no_evidence_expected_reason ?? pkg.note}
          </span>
        </div>
      )}

      {notExpectedYet && (
        <div className="flex items-start gap-2 text-[11px] text-slate-700 bg-slate-50 border border-slate-200 rounded-lg px-3 py-2">
          <Icon name="information-circle" className="w-3.5 h-3.5 mt-0.5 shrink-0 text-slate-400" />
          <span>
            <span className="font-semibold">
              No evidence is expected of this use case yet, and that is a measured answer
              rather than an empty one.
            </span>{' '}
            {pkg.no_evidence_expected_reason
              ?? 'A pre-governance stage attests nothing, so every gap count is zero by construction.'}{' '}
            Nothing here is a gap, and nothing is outstanding.
            {pkg.current_stage && ` Current stage: ${pkg.current_stage}.`}
            {pkg.band && ` Band: ${pkg.band}.`}
          </span>
        </div>
      )}

      {/* ── the slow/billable signals, opt-in ── */}
      <div className="flex items-start gap-2 border border-slate-200/60 rounded-lg px-3 py-2">
        <input
          id="evidence-include-live"
          type="checkbox"
          checked={includeLive}
          onChange={e => setIncludeLive(e.target.checked)}
          className="mt-0.5"
        />
        <label htmlFor="evidence-include-live" className="text-[11px] text-slate-600">
          <span className="font-medium text-slate-800">
            Pay for the slow signals ({taxonomy.billable_count} of {taxonomy.available_count}{' '}
            readable items sit behind them)
          </span>
          <div className="text-[10px] text-slate-500">
            Off by default: the fleet fan-out is tens of seconds cold and the posture probe,
            GuardDuty and the Artifact catalog are billable reads. While it is off those items
            report <span className="font-medium">collectable</span> with gap kind{' '}
            <span className="font-mono">not-requested</span>, which is an UNKNOWN and not a
            measured absence — so a package read without this understates what has been
            collected rather than overstating it.
          </div>
        </label>
      </div>

      {/* ── the package, or the catalog when the package could not be read ── */}
      {registryUnreadable ? (
        <CatalogView taxonomy={taxonomy} />
      ) : pkg.domains.length === 0 ? (
        <div className="text-[11px] text-slate-600 border border-slate-200/60 rounded-lg px-3 py-2">
          The read succeeded and returned no domains. That is a measured empty package, not a
          failed read — the badge above says the read was live. The catalog of what the
          platform can collect is unchanged and is listed below.
        </div>
      ) : (
        <div className="space-y-3">
          {pkg.domains.map(d => (
            <PackageDomain key={d.domain} domain={d} />
          ))}
        </div>
      )}

      {/* ── the catalog coverage line, which is a statement about AVA ── */}
      <div className="border-t border-slate-200/60 pt-2">
        <div className="text-[11px] text-slate-600">
          <span className="font-medium text-slate-800">
            {taxonomy.available_count} of {taxonomy.item_count} catalog items have a read this
            build actually runs
          </span>{' '}
          — {taxonomy.unavailable_count} do not, and each states why. An item listed as
          readable is one AVA knows how to read, not one that has been read. This describes
          the platform, not any use case.
        </div>
        {taxonomy.note && (
          <div className="text-[10px] text-slate-500 mt-1">{taxonomy.note}</div>
        )}
      </div>

      {/* ── the digest, with the claim it actually makes ── */}
      {pkg.content_sha256 && (
        <div className="flex items-start gap-2 text-[10px] text-slate-500 border-t border-slate-200/60 pt-2">
          <Icon name="finger-print" className="w-3.5 h-3.5 mt-0.5 shrink-0 text-slate-400" />
          <span>
            Digest <span className="font-mono text-slate-700">{pkg.content_sha256.slice(0, 16)}…</span>{' '}
            — a real SHA-256 over the canonical serialization of the items above, recomputable
            by any reader. It establishes only that this list was not altered between
            production and reading.{' '}
            <span className="font-medium text-slate-700">
              It is NOT tamper-evidence and is not an integrity guarantee
            </span>
            : the digest travels in the same unsigned document as the content it covers, so
            anything that could change the list could recompute the digest with it.
          </span>
        </div>
      )}
    </div>
  );
}

function Count({ label, value, tone, caption }: {
  label: string; value: number | null; tone: string; caption: string;
}) {
  return (
    <div>
      <div className="text-[10px] uppercase tracking-wide text-slate-500">{label}</div>
      {/* NULL RENDERS AS A WORD, NOT AS A NUMBER. A zero here would be a measurement. */}
      <div className={`text-2xl font-semibold tabular-nums ${value === null ? 'text-slate-400' : tone}`}>
        {value === null ? 'unknown' : value}
      </div>
      <div className="text-[10px] text-slate-400">{caption}</div>
    </div>
  );
}

function DomainHeader({ domain, clauses, definition, right }: {
  domain: string; clauses: string[]; definition: string; right: ReactNode;
}) {
  return (
    <div className="flex items-start justify-between gap-3">
      <div>
        <div className="text-xs font-semibold text-slate-900 capitalize">
          {domain}
          <span className="ml-2 text-[10px] font-normal text-slate-500 font-mono">
            {clauses.join(', ')}
          </span>
        </div>
        <div className="text-[10px] text-slate-500">{definition}</div>
      </div>
      <div className="text-[10px] text-slate-500 shrink-0 text-right">{right}</div>
    </div>
  );
}

function PackageDomain({ domain }: { domain: UseCaseEvidenceDomain }) {
  return (
    <div className="border border-slate-200/60 rounded-lg px-3 py-2">
      <DomainHeader
        domain={domain.domain}
        clauses={domain.clauses}
        definition={domain.definition}
        right={
          <>
            <div className="tabular-nums">
              {domain.collected_count} collected · {domain.collectable_count} collectable ·{' '}
              {domain.not_collectable_count} not collectable
            </div>
            <div className="tabular-nums">
              {domain.gap_count} work · {domain.platform_gap_count} platform
              {domain.not_expected_yet_count > 0 && ` · ${domain.not_expected_yet_count} not yet expected`}
              {domain.expectation_unknown_count > 0 && ` · ${domain.expectation_unknown_count} expectation unknown`}
            </div>
          </>
        }
      />
      <div className="text-[10px] text-slate-500 mt-1">{domain.coverage_note}</div>
      <ul className="mt-2 space-y-1.5">
        {domain.items.map(i => (
          <PackageItem key={i.id} item={i} />
        ))}
      </ul>
    </div>
  );
}

function PackageItem({ item }: { item: UseCaseEvidenceItem }) {
  const s = STATUS[item.status];
  return (
    <li className={`pl-2 py-1 rounded-r ${s.rowCls}`}>
      <div className="flex items-start gap-2">
        <Icon name={s.icon} className={`w-3.5 h-3.5 mt-0.5 shrink-0 ${s.iconCls}`} />
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-1.5 flex-wrap">
            <span className="font-mono text-[10px] text-slate-400">{item.id}</span>
            <span className="text-[11px] text-slate-800">{item.name}</span>
            <span className={`text-[9px] px-1 rounded border ${s.chipCls}`} title={s.meaning}>
              {s.label}
            </span>
            {item.status === 'not-collectable' && (
              <span className="text-[9px] px-1 rounded border bg-slate-200/70 border-slate-400 text-slate-700">
                platform gap
              </span>
            )}
            <ScopeChip scope={item.scope} />
            <ProvenanceChip
              provenance={item.provenance}
              collector={item.collector}
              label={item.provenance_label}
            />
            {item.narrowed_from && (
              <span className="text-[9px] text-amber-700" title={item.narrowed_from}>
                (narrowed)
              </span>
            )}
          </div>
          <div className="text-[10px] text-slate-500">{item.description}</div>
          {/* `observed` is what was actually READ, which is what separates a collected item
              from an asserted one. */}
          {item.observed && (
            <div className="text-[10px] text-emerald-800 mt-0.5">Read: {item.observed}</div>
          )}
          {/* THE REASON IS THE MOST USEFUL TEXT ON THE PANEL. Rendered for both unfinished
              states, because "not requested" and "no signal exists" are closed by different
              people and only the sentence says which. */}
          {item.reason && (
            <div
              className={`text-[10px] mt-0.5 ${
                item.status === 'not-collectable' ? 'text-slate-700' : 'text-amber-800'
              }`}
            >
              {item.gap_kind && (
                <span className="font-mono mr-1">{item.gap_kind}</span>
              )}
              {item.gap_kind && GAP_KIND_NOTE[item.gap_kind] && (
                <span className="text-slate-500">({GAP_KIND_NOTE[item.gap_kind]}) </span>
              )}
              {item.reason}
            </div>
          )}
          {/* NOT-YET-EXPECTED IS NOT A GAP, and it says so rather than being styled like one. */}
          {item.expectation !== 'expected' && (
            <div className="text-[10px] text-slate-500 mt-0.5 italic">
              {item.expectation === 'not-expected-yet'
                ? `Not yet expected — first asked for at ${item.first_expected_at}, so this is not a gap. `
                : 'Whether this is expected is UNKNOWN, so it is counted in neither gap figure. '}
              {item.expectation_reason}
            </div>
          )}
        </div>
      </div>
    </li>
  );
}

/**
 * Use-case scope vs ACCOUNT scope, and the second is load-bearing.
 *
 * ALL THREE readable Assurance items are account-level, plus one of the two readable
 * Resilience items - four of the thirteen readable items in total, counted off
 * `EVIDENCE_CATALOG` on 2026-11-25 rather than off a glance at the panel. CloudTrail
 * log-file validation (EV-ASR-01), digest delivery (EV-ASR-02), the Artifact catalog
 * (EV-ASR-04) and the GuardDuty finding feed (EV-RES-03) are true of the whole account and
 * region, not of this use case. Presenting them unqualified would credit a use case with
 * evidence that says nothing about it - a second use case in the same account would get the
 * identical tick, which is the strongest argument there is for the chip.
 *
 * An earlier draft of this comment said "three of the FOUR readable Assurance items", and
 * Assurance has three. The number came from a dump of my own that keyed on
 * `collectable_in_principle` rather than on the bucket - the same mistake that put two
 * join gaps in the readable column - so the miscount and the render defect had one cause.
 */
function ScopeChip({ scope }: { scope: 'use-case' | 'account' }) {
  if (scope === 'use-case') return null;
  return (
    <span
      className="text-[9px] px-1 rounded border bg-violet-50 border-violet-200 text-violet-800"
      title={
        'Account-level: this is true of the whole account and region, not of this use case. '
        + 'Every use case in this account gets the same answer, so it is evidence about the '
        + 'environment rather than about this one thing.'
      }
    >
      account-level
    </span>
  );
}

function ProvenanceChip({ provenance, collector, label }: {
  provenance: 'auto' | 'manual' | null;
  collector: string | null;
  label: string | null;
}) {
  if (provenance === null) {
    return (
      <span
        className="text-[9px] px-1 rounded border bg-slate-50 border-slate-200 text-slate-500"
        title="No collector, because nothing collects this. See the reason."
      >
        no collector
      </span>
    );
  }
  return (
    <span
      className="text-[9px] px-1 rounded border bg-sky-50 border-sky-200 text-sky-800 inline-flex items-center gap-1"
      title={label ?? undefined}
    >
      <Icon name={provenance === 'auto' ? 'cog-6-tooth' : 'hand-raised'} className="w-2.5 h-2.5" />
      {provenance === 'auto'
        ? `auto — ${collector ?? 'collector not named'}`
        : 'manual — a person attests this'}
    </span>
  );
}

/**
 * The CATALOG, shown when this use case's own package could not be read.
 *
 * This is a statement about the PLATFORM: which of the 31 items AVA knows how to read at
 * all. It deliberately cannot show the `collected` state, because that is a per-use-case
 * fact and the per-use-case read failed - so the two platform states are labelled as such
 * and the third is named as unknown rather than quietly omitted.
 */
function CatalogView({ taxonomy }: { taxonomy: EvidenceTaxonomyResponse }) {
  // DERIVED FROM THE RESPONSE, never typed. This comment said "never typed as 2 and 16" and
  // the split was 2 and 16 when it was written; as of 2026-11-29 it is 4 and 14, which is
  // exactly why the figures are counted here rather than written down. The split is the
  // actionable fact on this card and it moves the moment somebody wires a join or re-points
  // an item's gap kind.
  const unavailable = taxonomy.domains.flatMap(d => d.signals_unavailable);
  const joinGaps = unavailable.filter(s => s.collectable_in_principle).length;
  const productGaps = unavailable.length - joinGaps;
  return (
    <div className="space-y-3">
      <div className="text-[11px] text-slate-600 bg-slate-50/80 border border-slate-200/60 rounded-lg px-3 py-2">
        <span className="font-medium text-slate-800">
          Platform catalog — what AVA can and cannot read.
        </span>{' '}
        Whether any of it has been collected FOR THIS USE CASE is unknown, because the
        per-use-case read failed. The three states below are "AVA knows how to read this",
        {/* BROADENED 2026-11-29. This gloss read "both sides are readable and nothing joins
            them", which describes only one of the two shapes a join gap takes here - two of
            the four items now carrying it have the join built and read by another surface
            and lack only a collector. See `GAP_KIND_NOTE`. */}
        {' '}"the signal exists and nothing joins or collects it here" and "AVA holds no
        signal for this"; neither is a claim that an artifact exists.
        <div className="text-[10px] text-slate-500 mt-1">
          Of the {unavailable.length} items AVA cannot read today, {joinGaps} are JOIN GAPS
          that close with a local code change and {productGaps} are platform gaps where no
          signal exists. Counted apart rather than summed, because they go to different
          people.
        </div>
      </div>
      {taxonomy.domains.map(d => (
        <CatalogDomain key={d.domain} domain={d} />
      ))}
    </div>
  );
}

function CatalogDomain({ domain }: { domain: EvidenceTaxonomyDomain }) {
  return (
    <div className="border border-slate-200/60 rounded-lg px-3 py-2">
      <DomainHeader
        domain={domain.domain}
        clauses={domain.clauses}
        definition={domain.definition}
        right={
          <div className="tabular-nums">
            {domain.available_count} readable · {domain.unavailable_count} not collectable ·{' '}
            {domain.total_count} total
          </div>
        }
      />
      <ul className="mt-2 space-y-1.5">
        {/* `available` IS THE BUCKET, passed down rather than re-derived in the row. The
            domain header's counts come from the same two arrays, so a row cannot contradict
            the header it sits under - which it did when the row read
            `collectable_in_principle` instead. */}
        {domain.signals_available.map(s => (
          <CatalogItem key={s.id} signal={s} available={true} />
        ))}
        {domain.signals_unavailable.map(s => (
          <CatalogItem key={s.id} signal={s} available={false} />
        ))}
      </ul>
    </div>
  );
}

function CatalogItem({ signal, available }: {
  signal: EvidenceTaxonomySignal;
  available: boolean;
}) {
  // The catalog cannot show `collected` AT ALL - that is a per-use-case fact and this card
  // is reached only when the per-use-case read failed.
  const state = catalogState(signal, available);
  const s = CATALOG_STATE[state];
  return (
    <li className={`pl-2 py-1 rounded-r ${s.rowCls}`}>
      <div className="flex items-start gap-2">
        <Icon name={s.icon} className={`w-3.5 h-3.5 mt-0.5 shrink-0 ${s.iconCls}`} />
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-1.5 flex-wrap">
            <span className="font-mono text-[10px] text-slate-400">{signal.id}</span>
            <span className="text-[11px] text-slate-800">{signal.name}</span>
            <span className={`text-[9px] px-1 rounded border ${s.chipCls}`} title={s.meaning}>
              {s.label}
            </span>
            {state === 'product-gap' && (
              <span className="text-[9px] px-1 rounded border bg-slate-200/70 border-slate-400 text-slate-700">
                platform gap
              </span>
            )}
            {state === 'join-gap' && (
              <span className="text-[9px] px-1 rounded border bg-sky-50 border-sky-300 text-sky-800">
                closes with a code change
              </span>
            )}
            <ScopeChip scope={signal.scope} />
            <ProvenanceChip
              provenance={signal.provenance}
              collector={signal.collector}
              label={signal.provenance_label}
            />
            {signal.needs_live_signals && (
              <span
                className="text-[9px] px-1 rounded border bg-amber-50 border-amber-200 text-amber-800"
                title="Behind the slow-signals toggle: the read is slow or billable, so it is not run by default."
              >
                slow or billable read
              </span>
            )}
            {signal.narrowed_from && (
              <span className="text-[9px] text-amber-700" title={signal.narrowed_from}>
                (narrowed)
              </span>
            )}
          </div>
          <div className="text-[10px] text-slate-500">{signal.description}</div>
          <div className="text-[10px] text-slate-400">
            First expected at {signal.first_expected_at}
            {signal.source && <> · from <span className="font-mono">{signal.source}</span></>}
          </div>
          {signal.gap_reason && (
            <div className="text-[10px] text-slate-700 mt-0.5">{signal.gap_reason}</div>
          )}
        </div>
      </div>
    </li>
  );
}
