/**
 * The per-use-case governance ARTEFACT panel: four signals, and the control that records one.
 *
 * ══════════════════════════════════════════════════════════════════════════════════════════
 * WHY THIS SCREEN IS NOT OPTIONAL
 * ══════════════════════════════════════════════════════════════════════════════════════════
 * A field with no frontend path that sets it is never populated by the product. A store with
 * a route and no writer is the same artefact: it looks finished and stays empty forever. So
 * the recording form ships with the store, in the same change. That reasoning is why this
 * panel exists and nothing below weakens it.
 *
 * THE CASE THIS DOCBLOCK CITED AS THE LIVE INSTANCE OF THAT FAILURE HAS SINCE BEEN FIXED,
 * and the correction is recorded here rather than only in a commit message because a reader
 * who finds the old sentence without its retraction restates it. These lines read:
 * "`BusinessCase.scope_use_case_id` is validated, has a backend writer, and NO SCREEN SETS
 * IT - which is exactly why REQ-05 is unmeasurable today despite the data model supporting
 * it." As of `65470b9a` that field HAS a frontend writer:
 * `components/business_cases/BusinessCaseDrawer.tsx` carries a use-case picker that sends
 * the anchor on create AND on update, omitting the key entirely when nothing was chosen.
 * Measured live in the reference account after it landed: 7 business cases, exactly 1
 * attributed, with the anchor verified by re-reading it rather than inferred from the create
 * response. So REQ-05 is no longer unmeasurable for want of a writer. The field is now an
 * example of this rule being ACTED ON, which is a better argument for shipping the form with
 * the store than the violation it used to be.
 *
 * ══════════════════════════════════════════════════════════════════════════════════════════
 * A RECORD IS NOT THE ARTEFACT, AND THE SCREEN HAS TO SAY SO WHERE THE TICK IS
 * ══════════════════════════════════════════════════════════════════════════════════════════
 * Every signal renders `claim` and `does_not_claim` from the server, never a local
 * paraphrase. A verdict of `recorded` shown alone reads as "this control is in place"; shown
 * beside "a named person asserted this exists, nobody checked it" it reads as what it is.
 * The platform this requirement table was ported from had `passed = True  # Assumed if at
 * this stage` for two of these four, and a UI that renders an assertion as a green tick
 * arrives at the same place by a longer road.
 *
 * The `does_not_claim` strings are FETCHED, not written here, for the reason
 * `/artefacts/kinds` exists: a component that paraphrases a disclaimer is a component free
 * to paraphrase it away, and this repo has watched a false sentence propagate from one
 * comment into six rendered strings.
 *
 * ══════════════════════════════════════════════════════════════════════════════════════════
 * THREE VERDICTS, THREE TONES, AND `unknown` IS NOT A FAILURE
 * ══════════════════════════════════════════════════════════════════════════════════════════
 * `recorded` emerald · `absent` amber (work to do) · `unknown` slate with a stated reason
 * (an outage, or a malformed anchor). Drawing `unknown` in the same tone as `absent` is the
 * defect this whole store is shaped against: it reports an unreadable DynamoDB as a use case
 * with no threat model, and a manufactured control finding is indistinguishable from a real
 * one by inspection.
 *
 * `live` IS ABOUT THE READ, NOT THE ROWS, so the badge is not the whole guard. A
 * `recorded` signal with `live=false` is a REAL record that is NOT DURABLE (an in-memory
 * fallback after a failed write), and the row says both - two true things, where badging
 * alone would leave the reader to pick one.
 *
 * ══════════════════════════════════════════════════════════════════════════════════════════
 * TWO NETWORK READS, BOTH CHEAP, AND ONE SURFACE THIS MUST NEVER TOUCH
 * ══════════════════════════════════════════════════════════════════════════════════════════
 * `/{id}/artefacts` is one DynamoDB Query on one partition, cached 30s server-side;
 * `/artefacts/kinds` is static. There is no `includeLiveSignals` flag because there is
 * nothing slow to opt into.
 *
 * `/govern/model-dependencies` is the surface that looks relevant to the dependency-map kind
 * and is NEVER called from here. It is ~213 SECONDS COLD, and its MODEL scope - not its cost
 * - was the recorded reason REQ-12 had no use-case-scoped signal before this store existed: it
 * answers which models a deployment chain depends on, which is a different question from what
 * a use case depends on. REQ-12 is WIRED TO THIS STORE as of 2026-11-25, so the gate table
 * records no reason for it any more - but the restraint is unchanged, because joining the model
 * surface would still be slow AND would still answer the wrong question. The model Overview
 * already carries the rule that this read must never reach an arrival path; a use-case detail
 * page is an arrival path.
 */
import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  useCasePortfolioApi,
  type ArtefactKind,
  type ArtefactKindSpec,
  type ArtefactRecord,
  type ArtefactRecordRequest,
  type ArtefactReferenceKind,
  type ArtefactSignal,
  type ArtefactTaxonomyResponse,
  type UseCaseArtefactsResponse,
} from '../../../api/client';
import { Icon } from '../icons';
import { LiveDataBadge } from '../DataSourceIndicator';
import { useCallerRole } from '../useCallerRole';
import { roleGate, type RoleGate } from '../rbacGate';

const CARD = 'bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 shadow-sm';

/**
 * Verdict -> tone. A TOTAL record over the union, so a fourth verdict does not compile
 * until somebody decides how it reads - the device `FINDING_SLOT` uses on the model
 * Overview. A `Record<string, ...>` annotation would widen the keys and this property would
 * silently stop holding.
 */
const VERDICT_TONE = {
  recorded: {
    chip: 'bg-emerald-50 border-emerald-200 text-emerald-800',
    icon: 'check-circle' as const,
    iconClass: 'text-emerald-500',
    word: 'Recorded',
  },
  absent: {
    chip: 'bg-amber-50 border-amber-200 text-amber-800',
    icon: 'exclamation-triangle' as const,
    iconClass: 'text-amber-500',
    word: 'Not recorded',
  },
  unknown: {
    chip: 'bg-slate-100 border-slate-300 text-slate-600',
    // `information-circle`, not a warning triangle. The triangle is `absent`'s, and reusing
    // it here would draw an unreadable store in the same visual language as a missing
    // threat model - the exact conflation this store's three-valued verdict exists to stop.
    icon: 'information-circle' as const,
    iconClass: 'text-slate-400',
    word: 'Unknown',
  },
} as const satisfies Record<ArtefactSignal['verdict'], unknown>;

/** Evidence strength -> how it reads. TOTAL over the union, same reason. */
const STRENGTH_TONE = {
  asserted: { chip: 'bg-slate-50 border-slate-200 text-slate-600', word: 'Asserted' },
  referenced: { chip: 'bg-sky-50 border-sky-200 text-sky-800', word: 'Referenced' },
  held: { chip: 'bg-indigo-50 border-indigo-200 text-indigo-800', word: 'Held' },
} as const satisfies Record<NonNullable<ArtefactSignal['evidence_strength']>, unknown>;

/** The reference kinds, with what each is worth, for the form's select. */
const REFERENCE_KIND_LABEL = {
  'document-name': 'Document name or id (asserted - no locator)',
  url: 'Link (referenced - AVA does not open it)',
  's3-uri': 'S3 URI (referenced - AVA does not fetch it)',
  'inline-text': 'Paste the text (held - stored here, with a digest)',
} as const satisfies Record<ArtefactReferenceKind, string>;

export default function UseCaseArtefactPanel({ useCaseId }: { useCaseId: string }) {
  const [artefacts, setArtefacts] = useState<UseCaseArtefactsResponse | null>(null);
  const [taxonomy, setTaxonomy] = useState<ArtefactTaxonomyResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [refreshKey, setRefreshKey] = useState(0);
  const [showLadder, setShowLadder] = useState(false);

  // ROLE GATING, because the backend requires OPERATOR for the write and showing the
  // control to a VIEWER buys them a 403 instead of an answer. `roleGate` reports
  // `role-unknown` separately from `insufficient`: a failed identity read is NOT read-only
  // permission, and defaulting an unknown role to VIEWER would be a quiet grant.
  const { roleLevel } = useCallerRole();
  const gate = roleGate(roleLevel, 'OPERATOR', 'Recording a governance artefact');

  const load = useCallback(() => {
    let cancelled = false;
    setLoading(true);
    setError(null);
    Promise.all([
      useCasePortfolioApi.artefacts(useCaseId),
      // TAXONOMY FAILURE IS TOLERATED, the signals read is not. Without the taxonomy the
      // panel loses the per-kind definitions and the ladder, and the SERVER still sends
      // `claim` / `does_not_claim` on every signal - so the disclaimers survive. Losing
      // the signals means there is nothing to show at all.
      useCasePortfolioApi.artefactKinds().catch(() => null),
    ])
      .then(([a, t]) => {
        if (cancelled) return;
        setArtefacts(a);
        setTaxonomy(t);
        setLoading(false);
      })
      .catch((e: unknown) => {
        if (cancelled) return;
        setError(
          e instanceof Error ? e.message : 'The artefact store could not be read.',
        );
        setLoading(false);
      });
    return () => { cancelled = true; };
  }, [useCaseId]);

  useEffect(() => load(), [load, refreshKey]);

  const specByKind = useMemo(() => {
    const out = new Map<ArtefactKind, ArtefactKindSpec>();
    for (const spec of taxonomy?.kinds ?? []) out.set(spec.kind, spec);
    return out;
  }, [taxonomy]);

  if (loading) {
    return (
      <div className={`${CARD} p-4 text-xs text-slate-500`}>
        Reading recorded governance artefacts…
      </div>
    );
  }
  if (error || !artefacts) {
    return (
      <div className={`${CARD} p-4`}>
        <div className="text-sm font-semibold text-slate-900 mb-1">Governance artefacts</div>
        <div className="flex items-start gap-2 text-xs text-rose-700 bg-rose-50 border border-rose-200 rounded-lg px-3 py-2">
          <Icon name="exclamation-triangle" className="w-4 h-4 mt-0.5 shrink-0" />
          <span>
            {error ?? 'The artefact store could not be read.'} Whether this use case has
            recorded any artefact is UNKNOWN - which is not the same as none, and nothing is
            shown in its place.
          </span>
        </div>
      </div>
    );
  }

  return (
    <div className={`${CARD} p-4`}>
      <div className="flex items-start justify-between gap-4 mb-1">
        <div>
          <div className="text-sm font-semibold text-slate-900">Governance artefacts</div>
          <div className="text-[11px] text-slate-500 mt-0.5">
            The threat model, architecture, dependency map and drift baseline recorded for
            this use case. Four approval-gate requirements read this store and had no signal
            at all before it existed.
          </div>
        </div>
        <LiveDataBadge
          live={artefacts.live}
          source={artefacts.source}
          detail={artefacts.note ?? undefined}
        />
      </div>

      {/* ── the counts, as a partition rather than three tallies ──
          `recorded + absent + unknown === kind_count` on the server; shown with the
          denominator because a bare "2 recorded" cannot be read as progress. */}
      <div className="flex items-center gap-2 flex-wrap text-[11px] mt-2.5 mb-3">
        <span className={`inline-flex items-center gap-1 px-2 py-0.5 rounded border ${VERDICT_TONE.recorded.chip}`}>
          {artefacts.recorded} of {artefacts.kind_count} recorded
        </span>
        {artefacts.absent > 0 && (
          <span className={`inline-flex items-center gap-1 px-2 py-0.5 rounded border ${VERDICT_TONE.absent.chip}`}>
            {artefacts.absent} not recorded
          </span>
        )}
        {artefacts.unknown > 0 && (
          <span className={`inline-flex items-center gap-1 px-2 py-0.5 rounded border ${VERDICT_TONE.unknown.chip}`}>
            {artefacts.unknown} unknown
          </span>
        )}
        {artefacts.unparseable > 0 && (
          <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded border bg-rose-50 border-rose-200 text-rose-700">
            {artefacts.unparseable} stored record(s) unreadable
          </span>
        )}
      </div>

      {artefacts.unknown > 0 && (
        <div className="text-[11px] text-slate-600 bg-slate-50 border border-slate-200 rounded px-2.5 py-2 mb-3">
          An <span className="font-medium">unknown</span> verdict means the store could not be
          read, not that the artefact is missing. It must not be read as a control failure:
          the requirement is UNMEASURABLE until the store answers, which is a different thing
          from unmet.
        </div>
      )}

      <div className="space-y-2.5">
        {artefacts.signals.map(signal => (
          <SignalRow
            key={signal.kind}
            signal={signal}
            spec={specByKind.get(signal.kind)}
          />
        ))}
      </div>

      {taxonomy && (
        <EvidenceLadder
          taxonomy={taxonomy}
          open={showLadder}
          onToggle={() => setShowLadder(o => !o)}
        />
      )}

      <ArtefactRecordingForm
        useCaseId={useCaseId}
        kinds={taxonomy?.kinds ?? null}
        gate={gate}
        onRecorded={() => setRefreshKey(k => k + 1)}
      />
    </div>
  );
}

function SignalRow({ signal, spec }: { signal: ArtefactSignal; spec?: ArtefactKindSpec }) {
  const [open, setOpen] = useState(false);
  const tone = VERDICT_TONE[signal.verdict];
  const strength = signal.evidence_strength ? STRENGTH_TONE[signal.evidence_strength] : null;

  return (
    <div className="border border-slate-200/70 rounded-lg px-3 py-2.5">
      <div className="flex items-start gap-2.5">
        <Icon name={tone.icon} className={`w-4 h-4 mt-0.5 shrink-0 ${tone.iconClass}`} />
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2 flex-wrap">
            <span className="text-xs font-semibold text-slate-900">
              {spec?.label ?? signal.kind}
            </span>
            <span className={`text-[10px] px-1.5 py-0.5 rounded border ${tone.chip}`}>
              {tone.word}
            </span>
            {strength && (
              <span
                className={`text-[10px] px-1.5 py-0.5 rounded border ${strength.chip}`}
                title="How strong the record is. Not a statement that the artefact was checked."
              >
                {strength.word}
              </span>
            )}
            {spec && (
              <span
                className="text-[10px] px-1.5 py-0.5 rounded border bg-slate-50 border-slate-200 text-slate-500 font-mono"
                title={`${spec.gate_requirement_name}\n\nWhat the platform this requirement was ported from checked instead:\n${spec.gate_source_defect_quote}`}
              >
                {spec.gate_requirement_id}
              </span>
            )}
            {signal.age_days !== null && (
              <span
                className="text-[10px] text-slate-400"
                title="Published so a gate can apply a freshness rule. This store does not define one - the threshold is a policy number."
              >
                {signal.age_days < 1
                  ? 'recorded today'
                  : `${Math.floor(signal.age_days)} day(s) old`}
              </span>
            )}
          </div>

          <div className="text-[11px] text-slate-600 mt-1">{signal.observed}</div>

          {/* CLAIM AND DISCLAIMER, FROM THE SERVER, ON THE SAME ROW AS THE VERDICT.
              Not behind the expander: the disclaimer is what stops a tick reading as a
              passing control, so hiding it would defeat the point of having it. */}
          <div className="text-[10px] text-slate-500 mt-1.5 space-y-0.5">
            <div>
              <span className="font-medium text-slate-600">Asserts:</span> {signal.claim}
            </div>
            <div>
              <span className="font-medium text-slate-600">Does not assert:</span>{' '}
              {signal.does_not_claim}
            </div>
          </div>

          {signal.note && (
            <div className="text-[10px] text-amber-700 bg-amber-50 border border-amber-200 rounded px-2 py-1.5 mt-1.5">
              {signal.note}
            </div>
          )}

          {signal.current && (
            <RecordDetail
              record={signal.current}
              superseded={signal.superseded}
              supersededCount={signal.superseded_count}
              open={open}
              onToggle={() => setOpen(o => !o)}
            />
          )}

          {signal.verdict === 'absent' && spec && (
            <div className="text-[10px] text-slate-500 mt-1.5">{spec.definition}</div>
          )}
        </div>
      </div>
    </div>
  );
}

function RecordDetail({
  record, superseded, supersededCount, open, onToggle,
}: {
  record: ArtefactRecord;
  superseded: ArtefactRecord[];
  supersededCount: number;
  open: boolean;
  onToggle: () => void;
}) {
  return (
    <div className="mt-2 border-t border-slate-100 pt-2">
      <button
        type="button"
        onClick={onToggle}
        className="text-[10px] text-indigo-700 hover:underline inline-flex items-center gap-1"
      >
        <Icon name={open ? 'chevron-up' : 'chevron-down'} className="w-3 h-3" />
        {open ? 'Hide' : 'Show'} the record
        {supersededCount > 0 && ` and ${supersededCount} superseded`}
      </button>
      {open && (
        <dl className="text-[10px] text-slate-600 mt-1.5 space-y-0.5">
          <Field label="Title" value={record.title} />
          <Field label="Produced by" value={record.author} />
          <Field
            label="Reviewed by"
            value={record.reviewed_by}
            /* NULL IS NOT "UNREVIEWED". Nothing in AVA confirms a review happened either
               way, so an absent reviewer is reported as not recorded rather than as a
               review not having taken place. */
            nullText="not recorded (which is not the same as unreviewed - AVA confirms neither)"
          />
          <Field
            label="Lens / method"
            value={record.method}
            /* NULL IS NOT "NO LENS WAS USED", the same distinction as `reviewed_by` above
               and the one REQ-10's own sentence makes. The field was not filled in. */
            nullText="not declared (which is not the same as no lens having been used)"
          />
          <Field
            label="Lens published at"
            value={record.lens_reference}
            /* Only meaningful once a lens is named, so the absent case says which of the two
               is missing rather than reporting a bare dash. */
            nullText={
              record.method
                ? 'not recorded - the lens is named but not located'
                : 'not recorded (no lens is declared either)'
            }
          />
          <Field
            label={record.reference_kind === 'inline-text' ? 'Content' : 'Reference'}
            value={record.reference ?? (record.content ? `${record.content.slice(0, 160)}${record.content.length > 160 ? '…' : ''}` : null)}
          />
          {record.content_sha256 && (
            <div>
              <dt className="inline font-medium text-slate-500">Content SHA-256: </dt>
              <dd
                className="inline font-mono break-all"
                /* THE TITLE IS THE CLAIM, AND IT IS A NARROW ONE. This repo published
                   `crypto.getRandomValues()` under the label "Integrity Hash (SHA-256)"
                   with the claim "this document is tamper-evident". This value IS a real
                   SHA-256 over the stored text and still is not tamper-evidence, because it
                   travels in the same unsigned record as the content it covers. The label
                   says "content digest", never "integrity hash". */
                title="SHA-256 over the recorded text, recomputable by any reader. It establishes only that the text has not changed since it was recorded. NOT tamper-evidence: the digest is stored in the same unsigned record as the content it covers."
              >
                {record.content_sha256}
              </dd>
            </div>
          )}
          <Field label="Recorded by" value={record.recorded_by} />
          <Field label="Recorded at" value={new Date(record.recorded_at).toLocaleString()} />
          {record.notes && <Field label="Notes" value={record.notes} />}
          {superseded.length > 0 && (
            <div className="pt-1.5 mt-1 border-t border-slate-100">
              <div className="font-medium text-slate-500">
                Superseded ({superseded.length}) - kept, never edited or deleted. The verdict
                reads the current record alone.
              </div>
              <ul className="mt-0.5 space-y-0.5">
                {superseded.map(s => (
                  <li key={s.artefact_id} className="text-slate-500">
                    {s.title} · {s.author} · {new Date(s.recorded_at).toLocaleDateString()} ·{' '}
                    {s.evidence_strength}
                  </li>
                ))}
              </ul>
            </div>
          )}
        </dl>
      )}
    </div>
  );
}

function Field({ label, value, nullText }: {
  label: string; value: string | null; nullText?: string;
}) {
  return (
    <div>
      <dt className="inline font-medium text-slate-500">{label}: </dt>
      <dd className="inline break-words">
        {value ?? <span className="text-slate-400 italic">{nullText ?? 'not recorded'}</span>}
      </dd>
    </div>
  );
}

function EvidenceLadder({ taxonomy, open, onToggle }: {
  taxonomy: ArtefactTaxonomyResponse; open: boolean; onToggle: () => void;
}) {
  return (
    <div className="mt-3 border-t border-slate-200/60 pt-2.5">
      <button
        type="button"
        onClick={onToggle}
        className="text-[11px] text-indigo-700 hover:underline inline-flex items-center gap-1"
      >
        <Icon name={open ? 'chevron-up' : 'chevron-down'} className="w-3 h-3" />
        What a record is worth, and the supersession rule
      </button>
      {open && (
        <div className="mt-2 space-y-2">
          <div className="text-[11px] text-slate-600">
            A record is not the artefact. Three rungs, weakest first, and none of them means
            verified:
          </div>
          <div className="space-y-1.5">
            {taxonomy.evidence_ladder.map(rung => (
              <div key={rung.strength} className="text-[10px] text-slate-600">
                <span
                  className={`inline-block px-1.5 py-0.5 rounded border mr-1.5 ${
                    STRENGTH_TONE[rung.strength as keyof typeof STRENGTH_TONE]?.chip
                    ?? 'bg-slate-50 border-slate-200 text-slate-600'
                  }`}
                >
                  {rung.strength}
                </span>
                {rung.means}{' '}
                <span className="text-slate-500">
                  Does not claim: {rung.does_not_claim}
                </span>
              </div>
            ))}
          </div>
          <div className="text-[10px] text-slate-500">{taxonomy.content_digest_claim}</div>
          <div className="text-[10px] text-slate-500">{taxonomy.supersession_rule}</div>
        </div>
      )}
    </div>
  );
}

function ArtefactRecordingForm({ useCaseId, kinds, gate, onRecorded }: {
  useCaseId: string;
  kinds: ArtefactKindSpec[] | null;
  gate: RoleGate;
  onRecorded: () => void;
}) {
  const [kind, setKind] = useState<ArtefactKind | ''>('');
  const [referenceKind, setReferenceKind] = useState<ArtefactReferenceKind>('document-name');
  const [title, setTitle] = useState('');
  const [reference, setReference] = useState('');
  const [content, setContent] = useState('');
  const [author, setAuthor] = useState('');
  const [reviewedBy, setReviewedBy] = useState('');
  const [method, setMethod] = useState('');
  const [lensReference, setLensReference] = useState('');
  const [notes, setNotes] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [ok, setOk] = useState<string | null>(null);

  const inline = referenceKind === 'inline-text';
  const spec = kinds?.find(k => k.kind === kind);

  const submit = useCallback(async () => {
    if (!kind) return;
    setSubmitting(true);
    setErr(null);
    setOk(null);
    try {
      /* THE ANNOTATION IS THE GUARD. `ArtefactRecordRequest` declares none of the six
         server-derived fields - no id, no date, no `evidence_strength`, no
         `content_sha256`, no `recorded_by`, no `supersedes` - so adding one here is a
         compile error rather than a 422 discovered in production. The same property
         `TierAssignmentRequest` has for the tier. */
      const body: ArtefactRecordRequest = {
        kind,
        title: title.trim(),
        reference_kind: referenceKind,
        // EXACTLY ONE OF THE TWO IS SENT. The server refuses both and refuses neither, and
        // mirroring that here means the operator gets a field-level error rather than a 422
        // about a combination they cannot see.
        ...(inline ? { content } : { reference: reference.trim() }),
        author: author.trim(),
        ...(reviewedBy.trim() ? { reviewed_by: reviewedBy.trim() } : {}),
        ...(method.trim() ? { method: method.trim() } : {}),
        // OMITTED WHEN BLANK, like every other optional above. Sending `lens_reference: ''`
        // would store an empty string, which reads as "a lens reference was recorded and it
        // is nothing" - distinct from null, and the gate branches on exactly that.
        ...(lensReference.trim() ? { lens_reference: lensReference.trim() } : {}),
        ...(notes.trim() ? { notes: notes.trim() } : {}),
      };
      const res = await useCasePortfolioApi.recordArtefact(useCaseId, body);
      const signal = res.signals.find(s => s.kind === kind);
      setOk(
        `Recorded. ${signal?.observed ?? ''}`
        + (signal && signal.superseded_count > 0
          ? ' The previous record is kept, not replaced - the chain shows both.'
          : '')
        + (res.source === 'memory'
          ? ' NOT PERSISTED - the artefact table did not accept the write, so this record lives in one process and is not durable evidence.'
          : ''),
      );
      setTitle('');
      setReference('');
      setContent('');
      setReviewedBy('');
      setMethod('');
      setLensReference('');
      setNotes('');
      onRecorded();
    } catch (e: unknown) {
      const msg = (e as { response?: { data?: { detail?: unknown } } })?.response?.data?.detail;
      setErr(
        typeof msg === 'string'
          ? msg
          : e instanceof Error ? e.message : 'The artefact record was refused.',
      );
    } finally {
      setSubmitting(false);
    }
  }, [author, content, inline, kind, lensReference, method, notes, onRecorded, reference, referenceKind, reviewedBy, title, useCaseId]);

  const complete =
    kind !== '' && title.trim() !== '' && author.trim() !== ''
    && (inline ? content.trim() !== '' : reference.trim() !== '');

  return (
    <div className="border-t border-slate-200/60 pt-3 mt-3">
      <div className="text-xs font-semibold text-slate-900">Record an artefact</div>
      <div className="text-[11px] text-slate-500 mt-0.5">
        This records that an artefact exists and where - it does not record that anyone
        reviewed it or that it is adequate, and the response says so. Recording a kind that
        already has a record SUPERSEDES the previous one; nothing is edited or deleted, and
        there is no way to retract. The date, the evidence strength and the digest are stamped
        by the server and cannot be supplied.
      </div>

      <div className="mt-2 grid grid-cols-2 gap-x-4 gap-y-2">
        <label className="text-xs">
          <span className="block text-slate-600 mb-1">
            Kind <span className="text-rose-600">(required)</span>
          </span>
          <select
            value={kind}
            onChange={e => setKind(e.target.value as ArtefactKind | '')}
            disabled={!gate.allowed || submitting}
            className="w-full border border-slate-300 rounded-lg px-2 py-1.5 text-xs bg-white disabled:bg-slate-100 disabled:text-slate-400"
          >
            <option value="">Select an artefact kind…</option>
            {/* THE OPTIONS COME FROM THE SERVER'S TAXONOMY, never from a local list - the
                failure `GET /stages` was built against, where six files redeclared one axis
                at three different lengths. With no taxonomy the select is empty and says
                why, rather than offering a hard-coded four that could drift. */}
            {(kinds ?? []).map(k => (
              <option key={k.kind} value={k.kind} title={k.definition}>
                {k.label} ({k.gate_requirement_id})
              </option>
            ))}
          </select>
          {kinds === null && (
            <span className="block text-[10px] text-amber-700 mt-1">
              The artefact taxonomy could not be read, so no kinds can be offered. They are
              deliberately not hard-coded here.
            </span>
          )}
        </label>

        <label className="text-xs">
          <span className="block text-slate-600 mb-1">
            How is it pointed at? <span className="text-rose-600">(required)</span>
          </span>
          <select
            value={referenceKind}
            onChange={e => setReferenceKind(e.target.value as ArtefactReferenceKind)}
            disabled={!gate.allowed || submitting}
            className="w-full border border-slate-300 rounded-lg px-2 py-1.5 text-xs bg-white disabled:bg-slate-100 disabled:text-slate-400"
          >
            {(Object.keys(REFERENCE_KIND_LABEL) as ArtefactReferenceKind[]).map(rk => (
              <option key={rk} value={rk}>{REFERENCE_KIND_LABEL[rk]}</option>
            ))}
          </select>
          <span className="block text-[10px] text-slate-500 mt-1">
            This decides how strong the record is, and the server derives it - a locator AVA
            does not resolve is weaker than text it holds.
          </span>
        </label>

        <label className="text-xs">
          <span className="block text-slate-600 mb-1">
            Title <span className="text-rose-600">(required)</span>
          </span>
          <input
            value={title}
            onChange={e => setTitle(e.target.value)}
            placeholder="What the artefact is called"
            disabled={!gate.allowed || submitting}
            className="w-full border border-slate-300 rounded-lg px-2 py-1.5 text-xs disabled:bg-slate-100"
          />
        </label>

        <label className="text-xs">
          <span className="block text-slate-600 mb-1">
            Produced by <span className="text-rose-600">(required)</span>
          </span>
          <input
            value={author}
            onChange={e => setAuthor(e.target.value)}
            placeholder="Who wrote it - not necessarily you"
            disabled={!gate.allowed || submitting}
            className="w-full border border-slate-300 rounded-lg px-2 py-1.5 text-xs disabled:bg-slate-100"
          />
          <span className="block text-[10px] text-slate-500 mt-1">
            Stored separately from whoever submits this form. Collapsing the two would
            fabricate authorship.
          </span>
        </label>

        {inline ? (
          <label className="text-xs col-span-2">
            <span className="block text-slate-600 mb-1">
              The artefact text <span className="text-rose-600">(required)</span>
            </span>
            <textarea
              value={content}
              onChange={e => setContent(e.target.value)}
              rows={5}
              placeholder="Paste the artefact. AVA stores this text and publishes a SHA-256 over it."
              disabled={!gate.allowed || submitting}
              className="w-full border border-slate-300 rounded-lg px-2 py-1.5 text-xs font-mono disabled:bg-slate-100"
            />
            <span className="block text-[10px] text-slate-500 mt-1">
              {content.length.toLocaleString()} characters. This is the only option where AVA
              holds the artefact rather than a pointer to it, so it is the only one that gets
              a digest - and that digest shows the text has not changed since recording, not
              that the document is genuine.
            </span>
          </label>
        ) : (
          <label className="text-xs col-span-2">
            <span className="block text-slate-600 mb-1">
              Reference <span className="text-rose-600">(required)</span>
            </span>
            <input
              value={reference}
              onChange={e => setReference(e.target.value)}
              placeholder={
                referenceKind === 's3-uri'
                  ? 's3://bucket/key'
                  : referenceKind === 'url'
                    ? 'https://…'
                    : 'Document name or identifier'
              }
              disabled={!gate.allowed || submitting}
              className="w-full border border-slate-300 rounded-lg px-2 py-1.5 text-xs disabled:bg-slate-100"
            />
            <span className="block text-[10px] text-slate-500 mt-1">
              AVA does not fetch or open this. It is recorded so somebody else can go and
              look, which is what makes it stronger than a bare name and weaker than text
              held here.
            </span>
          </label>
        )}

        <label className="text-xs">
          <span className="block text-slate-600 mb-1">
            Lens / method <span className="text-slate-400">(optional)</span>
          </span>
          <input
            value={method}
            onChange={e => setMethod(e.target.value)}
            /* PLACEHOLDER IS ONE EXAMPLE, NOT THE WHOLE LIST. It used to be
               `method_examples.join(', ')`, which was readable at five entries and became
               unreadable at nine when the AWS/CSA frameworks were added - a ~90-character
               placeholder in a narrow input shows the user its first two words. The full set
               renders as pickable chips below, where it is legible and actionable. */
            placeholder={spec?.method_examples?.[0] ? `e.g. ${spec.method_examples[0]}` : 'e.g. STRIDE'}
            disabled={!gate.allowed || submitting}
            className="w-full border border-slate-300 rounded-lg px-2 py-1.5 text-xs disabled:bg-slate-100"
          />
          {/* SUGGESTIONS, AND THE INPUT STAYS FREE TEXT. Clicking one fills the field; typing
              anything else is equally valid. That is the point of the open vocabulary - a
              closed enum would refuse a customer's in-house lens. */}
          {(spec?.method_examples?.length ?? 0) > 0 && (
            <span className="flex flex-wrap gap-1 mt-1.5">
              {spec!.method_examples.map(ex => (
                <button
                  key={ex}
                  type="button"
                  onClick={() => setMethod(ex)}
                  disabled={!gate.allowed || submitting}
                  className={`text-[10px] px-1.5 py-0.5 rounded border transition-colors disabled:opacity-50 ${
                    method === ex
                      ? 'bg-indigo-50 text-indigo-700 border-indigo-200'
                      : 'bg-white text-slate-600 border-slate-200 hover:border-indigo-300 hover:text-indigo-600'
                  }`}
                >
                  {ex}
                </button>
              ))}
            </span>
          )}
          <span className="block text-[10px] text-slate-500 mt-1">
            Free text, and recorded as DECLARED - nothing checks it. These are suggestions,
            not a closed list: name an in-house lens if that is what was used.
          </span>
        </label>

        <label className="text-xs">
          <span className="block text-slate-600 mb-1">
            Where that lens is published <span className="text-slate-400">(optional)</span>
          </span>
          <input
            value={lensReference}
            onChange={e => setLensReference(e.target.value)}
            placeholder="URL, S3 URI, or document name"
            disabled={!gate.allowed || submitting}
            className="w-full border border-slate-300 rounded-lg px-2 py-1.5 text-xs disabled:bg-slate-100"
          />
          <span className="block text-[10px] text-slate-500 mt-1">
            Points at the LENS, not at the artefact - the field above records which standard
            was used, this records where to go and read it. Recording it does NOT mean AVA
            checks the artefact against that standard; nothing reads the lens.
          </span>
        </label>

        <label className="text-xs">
          <span className="block text-slate-600 mb-1">
            Reviewed by <span className="text-slate-400">(optional)</span>
          </span>
          <input
            value={reviewedBy}
            onChange={e => setReviewedBy(e.target.value)}
            placeholder="Who reviewed it, if anyone"
            disabled={!gate.allowed || submitting}
            className="w-full border border-slate-300 rounded-lg px-2 py-1.5 text-xs disabled:bg-slate-100"
          />
          <span className="block text-[10px] text-slate-500 mt-1">
            Declared, never verified. Left blank it reads as not recorded, not as unreviewed.
          </span>
        </label>

        <label className="text-xs col-span-2">
          <span className="block text-slate-600 mb-1">
            Notes <span className="text-slate-400">(optional)</span>
          </span>
          <input
            value={notes}
            onChange={e => setNotes(e.target.value)}
            placeholder="Context for the audit trail - e.g. what was wrong with the record this supersedes"
            disabled={!gate.allowed || submitting}
            className="w-full border border-slate-300 rounded-lg px-2 py-1.5 text-xs disabled:bg-slate-100"
          />
        </label>
      </div>

      {spec && (
        <div className="text-[10px] text-slate-500 mt-2 bg-slate-50 border border-slate-200 rounded px-2.5 py-2">
          <span className="font-medium text-slate-600">
            What recording this will and will not prove:
          </span>{' '}
          {spec.what_a_record_proves}{' '}
          <span className="text-slate-600">{spec.what_a_record_does_not_prove}</span>
        </div>
      )}

      <div className="flex items-center gap-2 mt-2">
        <button
          type="button"
          disabled={!gate.allowed || submitting || !complete}
          onClick={() => void submit()}
          className="text-xs px-3 py-1.5 rounded-lg bg-indigo-600 text-white hover:bg-indigo-700 disabled:bg-slate-200 disabled:text-slate-400"
        >
          {submitting ? 'Recording…' : 'Record artefact'}
        </button>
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
