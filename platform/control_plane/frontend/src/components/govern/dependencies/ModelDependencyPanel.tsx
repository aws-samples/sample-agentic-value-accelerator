/**
 * ModelDependencyPanel — "what breaks if I retire this model".
 *
 * Reads `GET /api/v1/govern/model-dependencies`, which existed with ZERO consumers until
 * this file. Backend contract: backend/src/models/govern_model_dependencies.py.
 *
 * ## WHY THIS SURFACE EXISTS
 *
 * The onboarding funnel says whether a model is in use. It deliberately does not say BY
 * WHAT, and "by what" is the only question that matters the moment somebody proposes
 * retiring a model. This panel answers it, and the answer has to survive an auditor
 * asking "how do you know" about every single row.
 *
 * ## THE THREE WORDS ARE THE PRODUCT
 *
 *   declared  a config field named the model. GetAgent.foundationModel (7 of 7 classic
 *             agents), GetKnowledgeBase embeddingModelArn (6 KBs), APPLICATION
 *             inference-profile models[] (16 profiles). Exact, and it holds at zero traffic.
 *   observed  a Logs Insights modelId x identity.arn join over 720h, mapped to execution
 *             roles. Real use, but inferential, window-bounded, and it names a ROLE.
 *   absent    all 38 AgentCore runtimes declare a model in NO field at any depth. Rendered
 *             at class level, because there is no edge to hang it on and because the
 *             alternative is a reader concluding those 38 use no model. "We cannot see it"
 *             is NOT "there is nothing there".
 *
 * ## WHERE EACH SENTENCE LIVES, AND WHY NOT IN BODY COPY
 *
 * REDUCED 2026-11-05 from 26 rendered paragraph tags to zero, under
 * `src/tests/test_model_prose_density.test.ts` — the user's complaint was that this module
 * explains itself in body copy. Three words with a meaning and a reliability each is nine
 * strings, and this panel renders them PER EDGE, so printing them was the single largest
 * block of explanatory text in the module.
 *
 * Nothing was deleted and nothing was summarised. `PROVENANCE_LABEL` is the chip a reader
 * sees; `PROVENANCE_MEANING`, `PROVENANCE_RELIABILITY` and the edge's own `method` are that
 * chip's `title=`, which is the one element they all qualify. The per-edge attribution
 * detail is the attribution label's `title=`, the coverage method is its coverage card's,
 * the retirement `reason` is the verdict banner's, and the vocabulary legend, the degraded
 * reads, the ambiguous edges, the rows we could not look at and the read parameters are
 * collapsed `<details>` whose SUMMARY carries the count and the verdict. Every honesty
 * string the derive returns is still reachable from the thing it is about.
 *
 * WHAT STAYS RENDERED, deliberately: the three bucket counts and their arithmetic, the
 * `absent` warning, each retirement verdict and its guidance, and the two sentences that
 * tell a measured zero apart from an unread one. For a dependency graph the difference
 * between "safe to retire" and "do not touch this" IS those sentences, so they are divs on
 * screen rather than tooltips.
 *
 * ## AMBIGUITY IS ON SCREEN
 *
 * An observed edge identifies the role the log recorded, never an agent. Two 3-occupant
 * roles make 6 attributions genuinely uncertain. Those edges render every candidate and
 * name none — see `edgeAttribution`, whose `resolvedAgent` is non-null only when the log
 * identifies exactly one occupant.
 *
 * ## A FAILED READ IS DISTINGUISHABLE FROM "NO DEPENDENTS"
 *
 * The retirement banner has three arms, not two, and the shortlist is filtered on the
 * signal rather than on an empty edge list. The unsafe arm is dashed slate and says "we
 * could not look"; only the measured arm is green. The difference is the point of the
 * whole panel: one is a retire signal and the other breaks production.
 *
 * Mounted by ModelManagement.tsx. Takes no required props.
 */

import { useEffect, useMemo, useState } from 'react';
import {
  governModelDependenciesApi,
  type AwsModelDependenciesResponse,
  type AwsModelDependencyEdge,
  type AwsModelDependencyRow,
  type DependencyProvenance,
} from '../../../api/client';
import { LiveDataBadge, ProvenanceBadge } from '../DataSourceIndicator';
import { Icon } from '../icons';
import {
  NOT_MEASURED,
  PROVENANCE_CLASS,
  PROVENANCE_LABEL,
  PROVENANCE_MEANING,
  PROVENANCE_RELIABILITY,
  PROVENANCE_VALUES,
  RETIREMENT_LABEL,
  absentDisclosures,
  ambiguousEdges,
  coverageLines,
  defaultSelectedModelId,
  degradedReads,
  dependentKindLabel,
  edgeAttribution,
  edgeMix,
  fanOutWarnings,
  formatCount,
  impactSummary,
  observedInvocationsLabel,
  retirementBuckets,
  retirementVerdict,
  roleWalkFloor,
  rowsWithEdges,
  shortlistComputable,
  unknownRetirementRows,
  workloadLabel,
} from './modelDependencyDerive';

const CARD = 'bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 shadow-sm';

/**
 * One word of the vocabulary, with the other two strings about it in reach.
 *
 * The chip RENDERS the label and carries the meaning, the reliability and — when it sits on
 * an edge — that edge's own method in its `title=`. An auditor asks "how do you know" and
 * "how far do I trust it" as two different questions, and both answers hang off the thing
 * being asked about instead of being printed three deep under every row.
 */
function ProvenanceChip({
  provenance,
  method,
}: {
  provenance: DependencyProvenance;
  /** The edge's own `method` string. Omitted at class level, where there is no edge. */
  method?: string;
}) {
  const title = [
    PROVENANCE_MEANING[provenance],
    PROVENANCE_RELIABILITY[provenance],
    method ? `Method: ${method}` : null,
  ]
    .filter(Boolean)
    .join(' ');
  return (
    <span
      className={`inline-flex items-center text-[10px] px-1.5 py-0.5 rounded border font-medium cursor-help ${PROVENANCE_CLASS[provenance]}`}
      title={title}
    >
      {PROVENANCE_LABEL[provenance]}
    </span>
  );
}

/**
 * The legend — three chips on screen, nine strings one click away.
 *
 * Collapsed rather than cut. The three chips are always visible and each carries its
 * meaning and its reliability in a tooltip, so the vocabulary is never a guess; expanding
 * prints all nine strings verbatim. What left the page is six sentences of reference
 * material sitting above the findings a reader opened this panel for.
 */
function VocabularyLegend() {
  return (
    <details className="rounded-lg border border-slate-200/60 bg-slate-50/70 px-3 py-2">
      <summary className="cursor-pointer flex items-center gap-1.5 flex-wrap">
        {PROVENANCE_VALUES.map((p) => (
          <ProvenanceChip key={p} provenance={p} />
        ))}
        <span className="text-[10px] text-slate-500">
          three words, three reliabilities — click to expand
        </span>
      </summary>
      <div className="grid grid-cols-1 md:grid-cols-3 gap-2 mt-2">
        {PROVENANCE_VALUES.map((p) => (
          <div key={p} className="rounded-lg border border-slate-200/60 bg-white p-2.5">
            <div className="text-[10px] font-semibold text-slate-700">{PROVENANCE_LABEL[p]}</div>
            <div className="text-[10px] text-slate-600 mt-1 leading-snug">
              {PROVENANCE_MEANING[p]}
            </div>
            <div className="text-[10px] text-slate-400 mt-1 leading-snug italic">
              {PROVENANCE_RELIABILITY[p]}
            </div>
          </div>
        ))}
      </div>
    </details>
  );
}

function EdgeRow({ edge }: { edge: AwsModelDependencyEdge }) {
  const attribution = edgeAttribution(edge);
  const isObserved = edge.provenance === 'observed';

  return (
    <div
      className={`rounded-lg border p-2.5 ${
        attribution.ambiguous ? 'border-amber-300/80 bg-amber-50/60' : 'border-slate-200/60 bg-white'
      }`}
    >
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0">
          <div className="flex items-center gap-1.5 flex-wrap">
            {/* The method travels with the chip: it is the answer to "how do you know". */}
            <ProvenanceChip provenance={edge.provenance} method={edge.method} />
            <span className="text-[10px] text-slate-500">{dependentKindLabel(edge.dependent_kind)}</span>
          </div>
          <div className="text-xs font-medium text-slate-800 mt-1 break-all">
            {edge.dependent_name || edge.dependent_id}
          </div>
          {edge.dependent_name && edge.dependent_name !== edge.dependent_id && (
            <div className="text-[10px] text-slate-400 break-all">{edge.dependent_id}</div>
          )}
        </div>
        <div className="text-right shrink-0">
          {isObserved ? (
            <>
              <div className="text-sm font-semibold text-slate-800 tabular-nums">
                {formatCount(edge.invocations)}
              </div>
              <div className="text-[9px] text-slate-400">
                invocations
                {edge.window_hours ? ` · ${Math.round(edge.window_hours / 24)}d` : ''}
              </div>
            </>
          ) : (
            <div
              className="text-[10px] text-slate-400 italic cursor-help"
              title={`A config edge carries no traffic claim, so invocations are ${NOT_MEASURED} here by construction — not zero.`}
            >
              invocations {NOT_MEASURED}
            </div>
          )}
        </div>
      </div>

      {/* ---- attribution: the candidate list, never one chosen candidate ---- */}
      {isObserved && (
        <div className="mt-2 pt-2 border-t border-slate-200/60">
          <div className="flex items-center gap-1.5">
            {attribution.ambiguous && (
              <Icon name="exclamation-triangle" className="w-3 h-3 text-amber-600 shrink-0" />
            )}
            <span
              className={`text-[11px] font-medium cursor-help ${
                attribution.ambiguous ? 'text-amber-800' : 'text-slate-700'
              }`}
              title={attribution.detail}
            >
              {attribution.label}
            </span>
            {attribution.candidateCount !== null && (
              <span className="text-[9px] text-slate-400">
                ({attribution.candidateCount} candidate
                {attribution.candidateCount === 1 ? '' : 's'} listed)
              </span>
            )}
          </div>
          {attribution.candidates.length > 0 && (
            <ul className="mt-1 flex flex-wrap gap-1">
              {attribution.candidates.map((c) => (
                <li
                  key={c}
                  className={`text-[10px] rounded px-1.5 py-0.5 border ${
                    attribution.resolvedAgent === c
                      ? 'bg-slate-100 text-slate-700 border-slate-200'
                      : 'bg-amber-100/70 text-amber-800 border-amber-200/70'
                  }`}
                >
                  {c}
                </li>
              ))}
            </ul>
          )}
        </div>
      )}

      {edge.workloads.length > 0 && (
        <div className="mt-1.5 flex flex-wrap gap-1">
          {edge.workloads.map((w) => {
            const wl = workloadLabel(w);
            return (
              <span
                key={`${w.use_case_id}-${String(w.resolved)}`}
                title={wl.detail}
                className={`text-[9px] rounded px-1.5 py-0.5 border cursor-help ${
                  wl.state === 'resolved'
                    ? 'bg-blue-50 text-blue-700 border-blue-200/70'
                    : wl.state === 'dangling'
                      ? 'bg-rose-50 text-rose-700 border-rose-200/70'
                      : 'bg-slate-100 text-slate-500 border-dashed border-slate-300'
                }`}
              >
                {wl.text}
              </span>
            );
          })}
        </div>
      )}
    </div>
  );
}

function RetirementBanner({
  row,
  resp,
}: {
  row: AwsModelDependencyRow;
  resp: AwsModelDependenciesResponse;
}) {
  const v = retirementVerdict(row);
  const inv = observedInvocationsLabel(row, resp.window_hours);
  /*
   * `reason` is the backend's own sentence about WHICH reads answered, and `inv.note` is
   * the traffic arm of the same question. Both qualify this one verdict and neither is a
   * different subject, so both hang off the verdict itself. The verdict, the safe/unsafe
   * call and the guidance stay on screen: this banner is the answer the panel exists for.
   */
  const why = [v.reason, inv.measured ? null : inv.note].filter(Boolean).join(' ');
  return (
    <div className={`rounded-lg border p-3 cursor-help ${v.className}`} title={why}>
      <div className="flex items-center gap-2">
        <Icon
          name={
            v.signal === 'has_dependents'
              ? 'exclamation-triangle'
              : v.signal === 'no_dependents_measured'
                ? 'check-circle'
                : 'eye'
          }
          className="w-4 h-4 shrink-0"
        />
        <span className="text-xs font-semibold">
          {v.label}
          {v.safeToRetire ? ' · safe to retire on this evidence' : ' · not safe to retire'}
        </span>
      </div>
      <div className="text-[11px] mt-1 leading-snug">{v.guidance}</div>
    </div>
  );
}

export default function ModelDependencyPanel() {
  const [data, setData] = useState<AwsModelDependenciesResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [failed, setFailed] = useState(false);
  const [selected, setSelected] = useState<string | null>(null);
  const [showAllModels, setShowAllModels] = useState(false);

  useEffect(() => {
    let active = true;
    governModelDependenciesApi
      .get()
      .then((d) => {
        if (!active) return;
        setData(d);
        setSelected((prev) => prev ?? defaultSelectedModelId(d.rows ?? []));
        setLoading(false);
      })
      .catch(() => {
        if (active) {
          setFailed(true);
          setLoading(false);
        }
      });
    return () => {
      active = false;
    };
  }, []);

  const withEdges = useMemo(() => rowsWithEdges(data?.rows ?? []), [data]);
  const buckets = useMemo(() => retirementBuckets(data?.rows ?? []), [data]);
  const unknownRows = useMemo(() => unknownRetirementRows(data?.rows ?? []), [data]);
  const ambiguous = useMemo(() => ambiguousEdges(data?.rows ?? []), [data]);

  if (loading) {
    /* ── THE SKELETON SAYS HOW LONG, ADDED 2026-11-10 ──────────────────────────────────
       This read is the most expensive in the module: measured 12.1s warm on 2026-11-10 and
       213s COLD in an earlier session. A bare pulsing skeleton over that is indistinguishable
       from a hung page, so a reader waits, concludes it is broken, and navigates away - after
       paying for the call.

       The fetch itself is NOT moved behind a button here, and that is deliberate: this panel
       only mounts on the `dependencies` sub-tab, so arriving at it IS the explicit request
       for dependency data. (It did once mount unconditionally above the strip, which is the
       hazard the comment at `ModelManagement.tsx:268` records as fixed.) What was missing was
       not a gate but a statement of the cost. */
    return (
      <div className={`${CARD} p-5`}>
        <div className="h-4 w-72 bg-slate-100 rounded animate-pulse" />
        <div
          className="text-[11px] text-slate-500 mt-2 cursor-help"
          title="This read joins the model list against agent configuration, knowledge bases, inference profiles and 30 days of invocation logs, which is why it is slow. Measured 12.1s warm and 213s on a cold cache. It is issued once when this tab opens, not on a timer."
        >
          Reading agent configuration and 30 days of invocation logs. This is the slowest
          read in the module and can take a minute or more on a cold cache.
        </div>
        <div className="h-36 mt-3 bg-slate-50 rounded animate-pulse" />
      </div>
    );
  }

  // A failed fetch is NOT "no dependencies". It is the state in which this surface must
  // refuse to answer the retirement question at all, so the note stays rendered and only
  // its elaboration moves into a tooltip.
  if (failed || !data || !data.live) {
    return (
      <div className={`${CARD} p-5`}>
        <div className="flex items-center gap-2 mb-1">
          <h3 className="text-sm font-semibold text-slate-900">Model dependencies</h3>
          <LiveDataBadge live={false} source="govern/model-dependencies" />
        </div>
        <div className="text-xs text-slate-600 leading-snug">
          {data?.note ||
            'The dependency graph could not be read, so what depends on each model is UNKNOWN — not nothing.'}
        </div>
        <div
          className="text-[11px] text-slate-500 mt-1.5 leading-snug cursor-help w-fit"
          title="No model can be called safe to retire from this state. An empty dependency list and an unread one look identical, and only the first is safe to act on."
        >
          Nothing here is a retire signal
        </div>
      </div>
    );
  }

  const selectedRow = (data.rows ?? []).find((r) => r.model_id === selected) ?? null;
  const shortlist = shortlistComputable(data);
  const floor = roleWalkFloor(data);
  const degraded = degradedReads(data);
  const bounds = fanOutWarnings(data);
  const absent = absentDisclosures(data);
  const coverage = coverageLines(data);
  const listed = showAllModels ? (data.rows ?? []) : withEdges;
  /** All three config reads answered, so a zero declared count is a MEASURED absence. */
  const configReadsAnswered =
    data.classic_agents_measured && data.knowledge_bases_measured && data.profiles_measured;

  return (
    <div className={`${CARD} p-5 space-y-5`}>
      {/* ---- header. `data.note` rides the badge tooltip rather than a closing paragraph ---- */}
      <div>
        <div className="flex items-center gap-2">
          <h3 className="text-sm font-semibold text-slate-900">
            Model dependencies — what breaks if I retire this
          </h3>
          <ProvenanceBadge
            loading={false}
            live={data.live}
            source={data.source}
            detail={data.note ?? data.source}
          />
        </div>
        <div className="text-[11px] text-slate-500 mt-0.5">
          {formatCount(data.coverage?.models_with_any_edge)} of{' '}
          {formatCount(data.coverage?.models_total)} models have a measured dependency edge ·{' '}
          <span
            className="cursor-help underline decoration-dotted decoration-slate-300"
            title="Single region on purpose: an IAM role is global, so a cross-region union would attribute one region's traffic to another region's agent occupancy."
          >
            {data.region || `region ${NOT_MEASURED}`}
          </span>
          {data.window_hours ? ` · observed over ${Math.round(data.window_hours / 24)} days` : ''}
        </div>
      </div>

      <VocabularyLegend />

      {/* ---- the retirement question, in three buckets. Labels come from the derive, so
             the load-bearing "we could not look" is the third card's own heading ---- */}
      <div>
        <div className="grid grid-cols-3 gap-2">
          <div
            className="rounded-lg border border-rose-200/70 bg-rose-50 p-3 cursor-help"
            title="At least one edge of either kind — named in a config, seen in traffic, or both. Retiring one of these breaks something."
          >
            <div className="text-2xl font-semibold text-rose-700 tabular-nums">
              {buckets.hasDependents}
            </div>
            <div className="text-[11px] font-medium text-slate-700">
              {RETIREMENT_LABEL.has_dependents}
            </div>
          </div>
          <div
            className="rounded-lg border border-emerald-200/70 bg-emerald-50 p-3 cursor-help"
            title={
              shortlist.computable
                ? 'Every read answered and named nothing. This is the retire signal.'
                : shortlist.reason
            }
          >
            <div className="text-2xl font-semibold text-emerald-700 tabular-nums">
              {shortlist.computable ? buckets.noneMeasured : NOT_MEASURED}
            </div>
            <div className="text-[11px] font-medium text-slate-700">
              {RETIREMENT_LABEL.no_dependents_measured}
            </div>
          </div>
          <div
            className="rounded-lg border border-dashed border-slate-300 bg-slate-50 p-3 cursor-help"
            title="A read did not answer. Unsafe to act on, and a different answer from the measured none on its left."
          >
            <div className="text-2xl font-semibold text-slate-500 tabular-nums">
              {buckets.unknown}
            </div>
            <div className="text-[11px] font-medium text-slate-700">{RETIREMENT_LABEL.unknown}</div>
          </div>
        </div>
        <div
          className="text-[10px] text-slate-400 mt-2 leading-snug cursor-help w-fit"
          title="The third bucket exists because an empty dependency list and an unread one are the same pixels: this panel computes the verdict from the measured read FLAGS, never from edges.length === 0."
        >
          {buckets.hasDependents} + {shortlist.computable ? buckets.noneMeasured : NOT_MEASURED} +{' '}
          {buckets.unknown} of {buckets.total} rows
        </div>
      </div>

      {/* ---- the third word, at class level. The warning stays rendered: it is the finding,
             and its reason and probe are the heading's tooltip ---- */}
      {absent.map((a) => (
        <div key={a.kindLabel} className="rounded-lg border border-dashed border-slate-300 bg-slate-50 p-3">
          <div className="flex items-center gap-1.5">
            <ProvenanceChip provenance="absent" />
            <span
              className="text-[11px] font-semibold text-slate-700 cursor-help"
              title={`${a.reason} Probe: ${a.probe}`}
            >
              {a.kindLabel} · {a.populationText}
            </span>
          </div>
          <div className="text-[11px] text-slate-600 mt-1 leading-snug">{a.warning}</div>
        </div>
      ))}

      {/* ---- degraded reads. Collapsed, with the count and the consequence on the summary ---- */}
      {degraded.length > 0 && (
        <details className="rounded-lg border border-amber-300/80 bg-amber-50 p-3">
          <summary className="cursor-pointer flex items-center gap-1.5">
            <Icon name="exclamation-triangle" className="w-3.5 h-3.5 text-amber-600 shrink-0" />
            <span className="text-[11px] font-semibold text-amber-800">
              {degraded.length} read{degraded.length > 1 ? 's' : ''} did not answer — dependency
              coverage below is incomplete, not empty
            </span>
          </summary>
          <ul className="space-y-0.5 mt-1.5">
            {degraded.map((d) => (
              <li key={d} className="text-[10px] text-amber-800 leading-snug">
                · {d}
              </li>
            ))}
          </ul>
        </details>
      )}

      {bounds.length > 0 && (
        <details className="rounded-lg border border-amber-200/70 bg-amber-50/60 p-3">
          <summary className="cursor-pointer text-[11px] font-semibold text-amber-800">
            A bound bit this read · {bounds.length} — every count below is a floor
          </summary>
          <ul className="mt-1 space-y-0.5">
            {bounds.map((b) => (
              <li key={b} className="text-[10px] text-amber-800 leading-snug">
                · {b}
              </li>
            ))}
          </ul>
        </details>
      )}

      {/* ---- ambiguity. The count is on the summary so a shut card still declares it ---- */}
      {ambiguous.length > 0 && (
        <details className="rounded-lg border border-amber-300/80 bg-amber-50 p-3">
          <summary className="cursor-pointer flex items-center gap-1.5">
            <Icon name="link-slash" className="w-3.5 h-3.5 text-amber-600 shrink-0" />
            <span
              className="text-[11px] font-semibold text-amber-800 cursor-help"
              title="An observed edge names the execution ROLE the log recorded. These roles are shared, so every occupant is listed and none is chosen: naming one would fabricate a dependency and leave its co-occupants looking retirement-safe."
            >
              {ambiguous.length} observed edge{ambiguous.length > 1 ? 's' : ''} cannot be narrowed
              to one agent
            </span>
          </summary>
          <ul className="mt-1 space-y-0.5">
            {ambiguous.map((a) => (
              <li key={`${a.modelId}-${a.edge.dependent_id}`} className="text-[10px] text-amber-900 leading-snug">
                · <span className="font-mono">{a.modelId}</span> via{' '}
                <span className="font-mono">{a.edge.dependent_id}</span> — {a.attribution.label}
              </li>
            ))}
          </ul>
        </details>
      )}

      {/* ---- model list + selected detail ---- */}
      <div className="grid grid-cols-1 lg:grid-cols-3 gap-4">
        <div className="lg:col-span-1">
          <div className="flex items-center justify-between gap-2 mb-1.5">
            <h4
              className="text-xs font-semibold text-slate-700 cursor-help"
              title={
                showAllModels
                  ? 'Every candidate model this account has, so a short list of findings cannot read as the whole estate.'
                  : `${withEdges.length} of ${formatCount(data.coverage?.models_total)} candidates have an edge. The rest are not shown in this view — switch it rather than assuming they are absent.`
              }
            >
              {showAllModels ? 'All models' : 'Models with an edge'}
              <span className="font-normal text-slate-400"> · {listed.length}</span>
            </h4>
            <button
              type="button"
              onClick={() => setShowAllModels((v) => !v)}
              className="text-[10px] text-blue-600 hover:text-blue-700 font-medium"
            >
              {showAllModels ? 'With edges only' : `Show all ${formatCount(data.rows?.length)}`}
            </button>
          </div>
          <ul className="space-y-1 max-h-[26rem] overflow-y-auto pr-1">
            {listed.map((r) => {
              const v = retirementVerdict(r);
              const mix = edgeMix(r);
              return (
                <li key={r.model_id}>
                  <button
                    type="button"
                    onClick={() => setSelected(r.model_id)}
                    className={`w-full text-left rounded-lg border p-2 transition-colors ${
                      r.model_id === selected
                        ? 'border-blue-300 bg-blue-50/70'
                        : 'border-slate-200/60 bg-white hover:bg-slate-50'
                    }`}
                  >
                    <div className="text-[11px] font-medium text-slate-800 break-all">
                      {r.model_id}
                    </div>
                    <div className="flex items-center gap-1.5 mt-1 flex-wrap">
                      <span
                        className={`text-[9px] px-1.5 py-0.5 rounded border ${v.className}`}
                        title={v.guidance}
                      >
                        {v.label}
                      </span>
                      <span className="text-[9px] text-slate-500">{mix.label}</span>
                    </div>
                  </button>
                </li>
              );
            })}
          </ul>
        </div>

        <div className="lg:col-span-2">
          {!selectedRow ? (
            <div className="text-xs text-slate-500">Select a model to see what depends on it.</div>
          ) : (
            <div className="space-y-3">
              <div>
                <h4 className="text-xs font-semibold text-slate-800 break-all">
                  {selectedRow.display_name || selectedRow.model_id}
                </h4>
                <div className="text-[10px] text-slate-500 font-mono break-all">
                  {selectedRow.model_id}
                </div>
                <div className="text-[11px] text-slate-600 mt-1">
                  {impactSummary(selectedRow, data)}
                </div>
              </div>

              <RetirementBanner row={selectedRow} resp={data} />

              {selectedRow.workloads.length > 0 && (
                <div>
                  <h5 className="text-[11px] font-semibold text-slate-700 mb-1">
                    Use cases reached through this model
                    <span className="font-normal text-slate-400">
                      {' '}
                      · {selectedRow.workloads.length}
                    </span>
                  </h5>
                  <ul className="space-y-1">
                    {selectedRow.workloads.map((w) => {
                      const wl = workloadLabel(w);
                      return (
                        <li
                          key={`${w.use_case_id}-${String(w.resolved)}`}
                          className="text-[11px] text-slate-700 flex items-start gap-1.5 cursor-help"
                          title={wl.detail}
                        >
                          <span
                            className={`mt-0.5 w-1.5 h-1.5 rounded-full shrink-0 ${
                              wl.state === 'resolved'
                                ? 'bg-blue-400'
                                : wl.state === 'dangling'
                                  ? 'bg-rose-400'
                                  : 'bg-slate-300'
                            }`}
                          />
                          <span>
                            {wl.text}
                            <span className="text-slate-400"> · {w.agents} agent(s)</span>
                          </span>
                        </li>
                      );
                    })}
                  </ul>
                </div>
              )}

              {/* ---- declared edges ---- */}
              <div>
                <div className="flex items-center gap-1.5 mb-1">
                  <ProvenanceChip provenance="declared" />
                  <h5 className="text-[11px] font-semibold text-slate-700">
                    Named in a config
                    <span className="font-normal text-slate-400">
                      {' '}
                      · {selectedRow.declared_count}
                    </span>
                  </h5>
                </div>
                {selectedRow.declared_count === 0 ? (
                  <div
                    className="text-[10px] text-slate-500 leading-snug cursor-help w-fit"
                    title={
                      configReadsAnswered
                        ? 'All three config reads answered — GetAgent, GetKnowledgeBase and ListInferenceProfiles — so nothing names this model and the absence is measured.'
                        : 'At least one of the three config reads (GetAgent, GetKnowledgeBase, ListInferenceProfiles) did not answer, so a config may name this model where nobody could look.'
                    }
                  >
                    No config names this model —{' '}
                    {configReadsAnswered ? 'a measured absence' : `an absence that is ${NOT_MEASURED}`}
                  </div>
                ) : (
                  <div className="space-y-1.5">
                    {selectedRow.declared_edges.map((e) => (
                      <EdgeRow key={`${e.dependent_kind}-${e.dependent_id}`} edge={e} />
                    ))}
                  </div>
                )}
              </div>

              {/* ---- observed edges. The role-walk floor is a chip only when it IS a floor ---- */}
              <div>
                <div className="flex items-center gap-1.5 mb-1 flex-wrap">
                  <ProvenanceChip provenance="observed" />
                  <h5
                    className="text-[11px] font-semibold text-slate-700 cursor-help"
                    title={floor.text}
                  >
                    Seen in traffic
                    <span className="font-normal text-slate-400">
                      {' '}
                      · {selectedRow.observed_count}
                    </span>
                  </h5>
                  {floor.partial && (
                    <span
                      className="text-[9px] rounded px-1.5 py-0.5 border bg-amber-50 text-amber-700 border-amber-200/70 cursor-help"
                      title={floor.text}
                    >
                      a floor, not a count
                    </span>
                  )}
                </div>
                {!data.observed_measured ? (
                  <div
                    className="text-[11px] text-amber-800 bg-amber-50 border border-amber-200/70 rounded p-2 leading-snug cursor-help"
                    title="The invocation-log read did not answer. This list is empty for want of a read, so traffic-only dependents on this model are invisible — not absent."
                  >
                    The invocation-log read did not answer — invisible, not absent
                  </div>
                ) : selectedRow.observed_count === 0 ? (
                  <div
                    className="text-[10px] text-slate-500 leading-snug cursor-help w-fit"
                    title="The invocation-log join answered and recorded no traffic on this model in the window. A measured zero, not an unread one."
                  >
                    A measured zero — no traffic in the window
                  </div>
                ) : (
                  <div className="space-y-1.5">
                    {selectedRow.observed_edges.map((e) => (
                      <EdgeRow key={`${e.dependent_kind}-${e.dependent_id}`} edge={e} />
                    ))}
                  </div>
                )}
              </div>
            </div>
          )}
        </div>
      </div>

      {/* ---- the rows a reader must not act on ---- */}
      {unknownRows.length > 0 && (
        <details className="rounded-lg border border-dashed border-slate-300 bg-slate-50 p-3">
          <summary
            className="cursor-pointer text-[11px] font-semibold text-slate-700"
            title="These carry no edges AND at least one read that did not answer. They are deliberately NOT on the retirement shortlist: that list shrinks as visibility drops, which is the safe direction."
          >
            {unknownRows.length} model{unknownRows.length > 1 ? 's' : ''} where we could not look —
            deliberately not on the retirement shortlist
          </summary>
          <div className="flex flex-wrap gap-1 mt-1.5">
            {unknownRows.slice(0, 20).map((r) => (
              <span
                key={r.model_id}
                className="text-[10px] bg-white text-slate-600 border border-slate-200 rounded px-1.5 py-0.5"
              >
                {r.model_id}
              </span>
            ))}
            {unknownRows.length > 20 && (
              <span className="text-[10px] text-slate-400 px-1">+{unknownRows.length - 20} more</span>
            )}
          </div>
        </details>
      )}

      {/* ---- denominators. Each method is its own card's tooltip ---- */}
      <div>
        <h4 className="text-xs font-semibold text-slate-700 mb-1">
          Coverage — every denominator beside its numerator
        </h4>
        <div className="grid grid-cols-1 md:grid-cols-3 gap-2">
          {coverage.map((line) => (
            <div
              key={line.label}
              title={line.method}
              className={`rounded-lg border p-2.5 cursor-help ${
                line.measured
                  ? 'border-slate-200/60 bg-white'
                  : 'border-dashed border-slate-300 bg-slate-50'
              }`}
            >
              <div
                className={`tabular-nums ${
                  line.measured ? 'text-sm font-semibold text-slate-800' : 'text-xs italic text-slate-400'
                }`}
              >
                {line.text}
              </div>
              <div className="text-[10px] font-medium text-slate-600 mt-0.5">{line.label}</div>
            </div>
          ))}
        </div>
      </div>

      {/* ---- the chosen parameters of the read, labelled as choices. Collapsed, with the
             floors-or-counts verdict on the summary so a shut card still states it ---- */}
      {data.fan_out && (
        <details className="border-t border-slate-200/60 pt-2">
          <summary className="cursor-pointer text-[10px] text-slate-500 leading-snug">
            <span className="font-medium">Read parameters are POLICY, not measurement</span>
            {bounds.length === 0
              ? ' — none of them bound this read, so the counts above are counts rather than floors'
              : ' — at least one bound bit, so the counts above are floors'}
          </summary>
          <div className="text-[10px] text-slate-400 leading-snug mt-1">
            a {data.fan_out.agents_cap}-agent cap, {data.fan_out.workers} workers, a{' '}
            {data.fan_out.deadline_seconds}s deadline, and a{' '}
            {data.window_hours ? `${data.window_hours}h` : `${NOT_MEASURED}`} observation window —
            all chosen by this service, not read from the account.
          </div>
        </details>
      )}
    </div>
  );
}
