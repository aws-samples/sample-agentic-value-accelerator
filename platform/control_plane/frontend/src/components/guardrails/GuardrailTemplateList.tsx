/**
 * GuardrailTemplateList — the `/secure/guardrails` templates tab.
 *
 * WHY THIS FILE READS TWO ROUTES INSTEAD OF ONE
 * ---------------------------------------------
 * `GET /api/v1/guardrails` returns a bare `[]` BOTH when the account has no guardrail
 * templates and when the DynamoDB table holding them could not be read at all. The
 * backend knows the difference (`guardrail_service.py` catches ResourceNotFoundException
 * and publishes the reason on `GET /guardrails/store-status`); this component used to
 * discard it, swallow the list error too, and render "No guardrails yet — create your
 * first guardrail template" plus four zeros over a store nothing could reach. Measured
 * 2026-12-08: that table does not exist in any probed region, so the reassuring empty
 * state was the live state rather than a hypothetical.
 *
 * This is the site where that matters most, because it is the one a human reads as a
 * verdict about their account. An unreadable store and an empty store no longer produce
 * the same sentence: the store-status read is fetched beside the list, every count goes
 * through `templateDerivedCount` (null, never zero), and the withheld arm prints an em
 * dash with the BACKEND's own sentence — which names the table and the region searched.
 *
 * The three states are the module's shared `SourceRenderState` vocabulary, and the two
 * helpers are imported from `components/govern/useGuardrailMetrics` rather than copied,
 * so this surface degrades exactly the way every other Govern surface already does.
 */
import { useState, useEffect, useMemo } from 'react';
import { guardrailsApi } from '../../api/client';
import type { AwsGuardrailStoreStatus } from '../../api/client';
import type { GuardrailTemplate, GuardrailStatus } from '../../types';
import type { SourceRenderState } from '../govern/governanceSourceLiveness';
import { templateStoreRead, templateDerivedCount } from '../govern/useGuardrailMetrics';
import type { GuardrailTemplateStoreRead } from '../govern/useGuardrailMetrics';
import { NOT_MEASURED, NotMeasuredChip } from '../govern/KpiProvenance';
import { LiveDataBadge } from '../govern/DataSourceIndicator';
import { Icon } from '../govern/icons';

interface Props {
  onCreateNew: () => void;
}

/** What this screen calls the population, on the badge and in its own sentences. */
const SOURCE_LABEL = 'AVA guardrail template table';

/**
 * Value + label for one stat tile, gated on the READ and never on the number.
 *
 * Built ONCE for all four tiles on purpose: two tiles on the same screen must not be able
 * to disagree about whether there is a number or why there isn't (the same reason
 * FleetOverview keeps one `guardrailUnmeasuredReason` and AiOpsZone one `gWhy`).
 *
 * `value === null` in the second arm is type narrowing, not a second gate —
 * `templateDerivedCount` returns a number on exactly the `measured` state. A measured `0`
 * takes the last arm and renders as `0`, because an empty-but-readable table is a real
 * finding and withholding it would hide one.
 */
export function StatBlock({ state, value, label, why, valueClass, labelClass }: {
  state: SourceRenderState;
  value: number | null;
  label: string;
  why: string;
  valueClass: string;
  labelClass: string;
}) {
  if (state === 'pending') {
    return (
      <>
        <p
          className="text-2xl font-bold text-slate-300 cursor-help"
          title="The guardrail read is still in flight. Not yet read is not zero."
        >
          {NOT_MEASURED}
        </p>
        <p className={labelClass}>{label}</p>
      </>
    );
  }
  if (state !== 'measured' || value === null) {
    return (
      <>
        <strong className="block text-2xl font-bold text-slate-400">{NOT_MEASURED}</strong>
        <p className={labelClass}>{label}</p>
        <span className="mt-1 inline-flex"><NotMeasuredChip title={why} /></span>
      </>
    );
  }
  return (
    <>
      <p className={valueClass}>{value}</p>
      <p className={labelClass}>{label}</p>
    </>
  );
}

/**
 * THE EMPTY STATE FOR A STORE NOBODY COULD READ, which is a different screen from an
 * account with no guardrails.
 *
 * The sibling arm says "No guardrails yet — create your first guardrail template". That
 * is a VERDICT about the account, and for the eleven months this file shipped it was also
 * what an unreachable DynamoDB table looked like: the list route answers `[]` either way.
 * So this arm states what was actually established — nothing — carries the backend's own
 * sentence verbatim, and badges itself not-live. It asserts no cause of its own.
 *
 * Exported so the rendered half of the gate can exercise it directly; `useEffect` does not
 * run under `renderToStaticMarkup`, so the mounted component cannot reach this arm in SSR.
 */
export function StoreUnreadableEmptyState({ why, onCreateNew }: {
  why: string;
  onCreateNew: () => void;
}) {
  return (
    <div className="text-center py-16 border border-dashed border-amber-200 rounded-xl bg-amber-50/40">
      <Icon name="shield-exclamation" className="w-12 h-12 mx-auto text-amber-400 mb-4" strokeWidth={1} />
      <h3 className="text-sm font-semibold text-slate-700 mb-1">
        <strong className="text-slate-400">{NOT_MEASURED}</strong>{' '}
        The guardrail template store was not read
      </h3>
      <p className="text-xs text-slate-600 max-w-md mx-auto mb-2">
        This screen cannot say whether this account has guardrail templates. It is not
        reporting zero of them.
      </p>
      <p className="text-xs text-slate-500 max-w-md mx-auto mb-4">{why}</p>
      <div className="flex items-center justify-center gap-2 mb-5">
        <LiveDataBadge live={false} source={SOURCE_LABEL} detail={why} />
        <NotMeasuredChip title={why} />
      </div>
      <button onClick={onCreateNew} className="btn-primary text-sm inline-flex items-center gap-2">
        <Icon name="plus" className="w-4 h-4" strokeWidth={2} />
        Create Guardrail
      </button>
    </div>
  );
}

const statusStyles: Record<GuardrailStatus, { bg: string; text: string; dot: string }> = {
  draft: { bg: 'bg-slate-100', text: 'text-slate-700', dot: 'bg-slate-400' },
  creating: { bg: 'bg-blue-50', text: 'text-blue-700', dot: 'bg-blue-400' },
  active: { bg: 'bg-emerald-50', text: 'text-emerald-700', dot: 'bg-emerald-400' },
  updating: { bg: 'bg-amber-50', text: 'text-amber-700', dot: 'bg-amber-400' },
  failed: { bg: 'bg-red-50', text: 'text-red-700', dot: 'bg-red-400' },
  deleting: { bg: 'bg-orange-50', text: 'text-orange-700', dot: 'bg-orange-400' },
  deleted: { bg: 'bg-slate-50', text: 'text-slate-500', dot: 'bg-slate-300' },
};

type FilterStatus = 'all' | 'active' | 'draft' | 'failed';

export default function GuardrailTemplateList({ onCreateNew }: Props) {
  const [templates, setTemplates] = useState<GuardrailTemplate[]>([]);
  const [loading, setLoading] = useState(true);
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [filter, setFilter] = useState<FilterStatus>('all');
  const [storeStatus, setStoreStatus] = useState<AwsGuardrailStoreStatus | null>(null);
  /**
   * The LIST read's own failure, kept separate from the store's provenance.
   *
   * "The HTTP read failed" and "the read succeeded and the store behind it is unreadable"
   * are different facts, and routing the second through the first would lie about which
   * one happened. This used to be swallowed entirely, so a dead API rendered the same
   * "No guardrails yet" as a healthy empty account.
   */
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    loadTemplates();
  }, []);

  const loadTemplates = async () => {
    setLoading(true);
    try {
      // The provenance call sits in the SAME Promise.all as the list, never after it and
      // never conditionally on the list being empty: the ambiguity it resolves is
      // invisible from the list alone, so this component cannot know when to ask.
      // `.catch(() => null)` because a provenance read that fails must not take out the
      // data read — `templateStoreRead` treats a missing status as unknown, not reachable.
      const [data, status] = await Promise.all([
        guardrailsApi.list(),
        guardrailsApi.storeStatus().catch(() => null),
      ]);
      setTemplates(data.filter((t) => t.status !== 'deleted'));
      setStoreStatus(status);
      setError(null);
    } catch (err) {
      setTemplates([]);
      // A stale status must not survive a failed load, or the next render claims a
      // provenance this attempt never established.
      setStoreStatus(null);
      setError(err instanceof Error ? err.message : 'the request did not complete');
    } finally {
      setLoading(false);
    }
  };

  const copyId = (id: string) => {
    navigator.clipboard.writeText(id);
    setCopiedId(id);
    setTimeout(() => setCopiedId(null), 2000);
  };

  const handleDelete = async (templateId: string) => {
    if (!confirm('Delete this guardrail template? This will also remove the Bedrock resource.')) return;
    try {
      await guardrailsApi.delete(templateId);
      loadTemplates();
    } catch {}
  };

  const featureSummary = (t: GuardrailTemplate): string[] => {
    const features: string[] = [];
    if (t.content_filters?.length > 0) features.push('Content');
    if (t.pii_entities?.length > 0) features.push('PII');
    if (t.denied_topics?.length > 0) features.push('Topics');
    if (t.word_filter?.enable_profanity || (t.word_filter?.blocked_words?.length ?? 0) > 0) features.push('Words');
    if (t.contextual_grounding?.enabled) features.push('Grounding');
    return features;
  };

  /**
   * THE TEMPLATE STORE'S OWN PROVENANCE. Every number below is gated on this and nothing
   * is gated on `templates.length`, which is the value that reads the same whether the
   * table was empty or unreadable.
   */
  const templateStore: GuardrailTemplateStoreRead = useMemo(
    () => templateStoreRead({
      status: storeStatus,
      loading,
      listFailed: error !== null,
      templateCount: templates.length,
    }),
    [storeStatus, loading, error, templates.length],
  );

  /**
   * Why there is no count, in the words of whoever knows — built once for the whole file.
   *
   * The transport failure gets this surface's own sentence; everything else carries
   * `templateStore.note` VERBATIM, because that is the backend's sentence and it names the
   * table and the region it searched, which is the actionable half. Never reworded to
   * "store unavailable", never given a cause this screen cannot measure.
   */
  const storeWhy = error !== null
    ? `The guardrail template list failed: ${error}. Nobody read the store, so there is no count to report.`
    : templateStore.note
      ?? 'The guardrail read has not answered, so there is no count to report.';

  /**
   * Counts over the template population, or NULL when that population was never read.
   *
   * `templateDerivedCount` returns the number on a store that answered — INCLUDING a
   * genuine 0, which must render as 0 — and null otherwise. `templates.length` on its own,
   * `?? 0`, `|| 0` and `status?.reachable ?? true` all typecheck and all put the
   * fabricated zero straight back.
   */
  const stats = useMemo(() => {
    const active = templateDerivedCount(
      templateStore, templates.filter(t => t.status === 'active').length,
    );
    const draft = templateDerivedCount(
      templateStore, templates.filter(t => t.status === 'draft').length,
    );
    const failed = templateDerivedCount(
      templateStore, templates.filter(t => t.status === 'failed').length,
    );
    const total = templateDerivedCount(templateStore, templates.length);
    const totalFilters = templateDerivedCount(templateStore, templates.reduce((sum, t) => {
      let count = 0;
      if (t.content_filters?.length) count += t.content_filters.length;
      if (t.pii_entities?.length) count += t.pii_entities.length;
      if (t.denied_topics?.length) count += t.denied_topics.length;
      if (t.word_filter?.blocked_words?.length) count += t.word_filter.blocked_words.length;
      if (t.word_filter?.enable_profanity) count += 1;
      if (t.contextual_grounding?.enabled) count += 1;
      return sum + count;
    }, 0));
    return { active, draft, failed, total, totalFilters };
  }, [templates, templateStore]);

  const filtered = filter === 'all' ? templates : templates.filter(t => t.status === filter);

  // PENDING — the reads have not answered yet. "Not yet read" is not "nothing there", so
  // this arm must not reach either verdict below.
  if (templateStore.state === 'pending') {
    return (
      <div className="flex items-center justify-center py-20">
        <div className="w-6 h-6 border-2 border-slate-200 border-t-blue-600 rounded-full animate-spin" />
      </div>
    );
  }

  // UNMEASURED and nothing in hand — the case this whole file exists to separate. The arm
  // below says the account has no guardrails, and that sentence needs a read behind it.
  if (templateStore.state !== 'measured' && templates.length === 0) {
    return <StoreUnreadableEmptyState why={storeWhy} onCreateNew={onCreateNew} />;
  }

  if (templates.length === 0) {
    return (
      <div className="text-center py-16 border border-dashed border-slate-200 rounded-xl bg-slate-50/50">
        <svg className="w-12 h-12 mx-auto text-slate-300 mb-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={1}>
          <path strokeLinecap="round" strokeLinejoin="round" d="M12 9v3.75m0-10.036A11.959 11.959 0 013.598 6 11.99 11.99 0 003 9.749c0 5.592 3.824 10.29 9 11.623 5.176-1.332 9-6.03 9-11.622 0-1.31-.21-2.571-.598-3.751h-.152c-3.196 0-6.1-1.248-8.25-3.285z" />
        </svg>
        <h3 className="text-sm font-semibold text-slate-700 mb-1">No guardrails yet</h3>
        <p className="text-xs text-slate-500 max-w-sm mx-auto mb-3">
          Create your first guardrail template to protect your AI agents with content filtering, PII detection, and more.
        </p>
        {/* The store ANSWERED and holds nothing. That is a measurement, so it gets a Live
            badge and the sentence above is entitled to assert it. */}
        <div className="flex items-center justify-center mb-4">
          <LiveDataBadge
            live
            source={SOURCE_LABEL}
            detail={`The ${SOURCE_LABEL} was read and holds no guardrail templates. A measured zero, not a failed lookup.`}
          />
        </div>
        <button onClick={onCreateNew} className="btn-primary text-sm inline-flex items-center gap-2">
          <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
            <path strokeLinecap="round" strokeLinejoin="round" d="M12 4.5v15m7.5-7.5h-15" />
          </svg>
          Create Guardrail
        </button>
      </div>
    );
  }

  return (
    <div className="space-y-6">
      {/* Where these numbers came from — or, on the Demo arm, that they did not come. */}
      <div className="flex items-center justify-between">
        <span className="text-xs font-medium text-slate-500">{SOURCE_LABEL}</span>
        <span className="inline-flex items-center gap-2">
          <LiveDataBadge
            live={templateStore.state === 'measured'}
            source={SOURCE_LABEL}
            detail={`Guardrail templates read from the AVA control-plane table${
              templateStore.controlRegion ? ` in ${templateStore.controlRegion}` : ''}.`}
          />
          {templateStore.state !== 'measured' && <NotMeasuredChip title={storeWhy} />}
        </span>
      </div>

      {/* Stats row */}
      <div className="grid grid-cols-4 gap-4">
        <div className="card bg-gradient-to-br from-blue-50 to-indigo-50 border-blue-100">
          <div className="flex items-center gap-3">
            <div className="w-10 h-10 rounded-xl bg-blue-100 flex items-center justify-center">
              <svg className="w-5 h-5 text-blue-600" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={1.5}>
                <path strokeLinecap="round" strokeLinejoin="round" d="M12 9v3.75m0-10.036A11.959 11.959 0 013.598 6 11.99 11.99 0 003 9.749c0 5.592 3.824 10.29 9 11.623 5.176-1.332 9-6.03 9-11.622 0-1.31-.21-2.571-.598-3.751h-.152c-3.196 0-6.1-1.248-8.25-3.285z" />
              </svg>
            </div>
            <div>
              <StatBlock
                state={templateStore.state}
                value={stats.total}
                label="Total Guardrails"
                why={storeWhy}
                valueClass="text-2xl font-bold text-blue-900"
                labelClass="text-xs text-blue-600 font-medium"
              />
            </div>
          </div>
        </div>
        <div className="card">
          <div className="flex items-center gap-3">
            <div className="w-10 h-10 rounded-xl bg-green-50 flex items-center justify-center">
              <span className="w-3 h-3 rounded-full bg-green-500 animate-pulse" />
            </div>
            <div>
              <StatBlock
                state={templateStore.state}
                value={stats.active}
                label="Active"
                why={storeWhy}
                valueClass="text-2xl font-bold text-slate-900"
                labelClass="text-xs text-slate-500 font-medium"
              />
            </div>
          </div>
        </div>
        <div className="card">
          <div className="flex items-center gap-3">
            <div className="w-10 h-10 rounded-xl bg-violet-50 flex items-center justify-center">
              <svg className="w-5 h-5 text-violet-500" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={1.5}>
                <path strokeLinecap="round" strokeLinejoin="round" d="M12 3c2.755 0 5.455.232 8.083.678.533.09.917.556.917 1.096v1.044a2.25 2.25 0 01-.659 1.591l-5.432 5.432a2.25 2.25 0 00-.659 1.591v2.927a2.25 2.25 0 01-1.244 2.013L9.75 21v-6.568a2.25 2.25 0 00-.659-1.591L3.659 7.409A2.25 2.25 0 013 5.818V4.774c0-.54.384-1.006.917-1.096A48.32 48.32 0 0112 3z" />
              </svg>
            </div>
            <div>
              <StatBlock
                state={templateStore.state}
                value={stats.totalFilters}
                label="Total Filters"
                why={storeWhy}
                valueClass="text-2xl font-bold text-slate-900"
                labelClass="text-xs text-slate-500 font-medium"
              />
            </div>
          </div>
        </div>
        <div className="card">
          <div className="flex items-center gap-3">
            <div className="w-10 h-10 rounded-xl bg-amber-50 flex items-center justify-center">
              <svg className="w-5 h-5 text-amber-500" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={1.5}>
                <path strokeLinecap="round" strokeLinejoin="round" d="M16.862 4.487l1.687-1.688a1.875 1.875 0 112.652 2.652L10.582 16.07a4.5 4.5 0 01-1.897 1.13L6 18l.8-2.685a4.5 4.5 0 011.13-1.897l8.932-8.931zm0 0L19.5 7.125M18 14v4.75A2.25 2.25 0 0115.75 21H5.25A2.25 2.25 0 013 18.75V8.25A2.25 2.25 0 015.25 6H10" />
              </svg>
            </div>
            <div>
              <StatBlock
                state={templateStore.state}
                value={stats.draft}
                label="Draft"
                why={storeWhy}
                valueClass="text-2xl font-bold text-slate-900"
                labelClass="text-xs text-slate-500 font-medium"
              />
            </div>
          </div>
        </div>
      </div>

      {/* Filter + Create */}
      <div className="flex items-center justify-between">
        <div className="flex gap-1 p-1 bg-slate-100 rounded-lg">
          {(['all', 'active', 'draft', 'failed'] as const).map((f) => (
            <button
              key={f}
              onClick={() => setFilter(f)}
              className={`px-3 py-1.5 rounded-md text-xs font-medium transition-all ${
                filter === f ? 'bg-white text-slate-900 shadow-sm' : 'text-slate-500 hover:text-slate-700'
              }`}
            >
              {f.charAt(0).toUpperCase() + f.slice(1)}
            </button>
          ))}
        </div>
        <button onClick={onCreateNew} className="btn-primary text-sm flex items-center gap-2">
          <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
            <path strokeLinecap="round" strokeLinejoin="round" d="M12 4.5v15m7.5-7.5h-15" />
          </svg>
          New Guardrail
        </button>
      </div>

      {/* Guardrail list */}
      {filtered.length === 0 && (
        <div className="text-center py-12 border border-dashed border-slate-200 rounded-xl bg-slate-50/50">
          {/* "No active guardrails found" is a claim about the whole population. It is only
              available over a store that answered; otherwise the rows in hand may be a
              floor and the sentence would overstate what was read. */}
          {templateStore.state === 'measured' ? (
            <p className="text-sm text-slate-500">No {filter} guardrails found</p>
          ) : (
            <span className="inline-flex flex-col items-center gap-1.5">
              <p className="text-sm text-slate-500">
                <strong className="text-slate-400">{NOT_MEASURED}</strong>{' '}
                How many {filter} guardrail templates exist was not read.
              </p>
              <NotMeasuredChip title={storeWhy} />
            </span>
          )}
        </div>
      )}
      <div className="space-y-3">
        {filtered.map((template) => {
          const style = statusStyles[template.status] || statusStyles.draft;
          const features = featureSummary(template);

          return (
            <div key={template.template_id} className="card hover:shadow-md transition-all group cursor-pointer relative overflow-hidden">
              {/* Left accent */}
              <div className={`absolute left-0 top-0 bottom-0 w-1 ${
                template.status === 'active' ? 'bg-gradient-to-b from-green-400 to-emerald-600' :
                template.status === 'draft' ? 'bg-gradient-to-b from-slate-300 to-slate-400' :
                template.status === 'failed' ? 'bg-gradient-to-b from-red-300 to-red-500' :
                'bg-gradient-to-b from-blue-300 to-blue-500'
              }`} />

              <div className="flex items-start gap-4 pl-3">
                {/* Icon */}
                <div className="w-12 h-12 rounded-xl bg-slate-50 border border-slate-200 flex items-center justify-center flex-shrink-0">
                  <svg className="w-6 h-6 text-blue-500" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={1.5}>
                    <path strokeLinecap="round" strokeLinejoin="round" d="M12 9v3.75m0-10.036A11.959 11.959 0 013.598 6 11.99 11.99 0 003 9.749c0 5.592 3.824 10.29 9 11.623 5.176-1.332 9-6.03 9-11.622 0-1.31-.21-2.571-.598-3.751h-.152c-3.196 0-6.1-1.248-8.25-3.285z" />
                  </svg>
                </div>

                {/* Content */}
                <div className="flex-1 min-w-0">
                  <div className="flex items-center gap-2 mb-1">
                    <h3 className="text-sm font-semibold text-slate-900 group-hover:text-blue-700 transition-colors truncate">{template.name}</h3>
                    <span className={`px-2 py-0.5 text-[10px] font-bold rounded-full ${style.bg} ${style.text}`}>
                      {template.status.toUpperCase()}
                    </span>
                  </div>
                  {template.description && (
                    <p className="text-xs text-slate-500 mb-2 line-clamp-1">{template.description}</p>
                  )}
                  <div className="flex items-center gap-4 text-[11px] text-slate-400">
                    <div className="flex items-center gap-2">
                      {features.map((f) => (
                        <span key={f} className="px-2 py-0.5 text-[10px] font-medium bg-slate-100 text-slate-600 rounded-full">{f}</span>
                      ))}
                    </div>
                    {template.guardrail_id && (
                      <>
                        <span>·</span>
                        <button
                          onClick={(e) => { e.stopPropagation(); copyId(template.guardrail_id!); }}
                          className="inline-flex items-center gap-1 text-[10px] font-mono text-blue-600 hover:text-blue-800 transition-colors"
                        >
                          <svg className="w-3 h-3" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                            <path strokeLinecap="round" strokeLinejoin="round" d="M15.666 3.888A2.25 2.25 0 0013.5 2.25h-3c-1.03 0-1.9.693-2.166 1.638m7.332 0c.055.194.084.4.084.612v0a.75.75 0 01-.75.75H9.75a.75.75 0 01-.75-.75v0c0-.212.03-.418.084-.612m7.332 0c.646.049 1.288.11 1.927.184 1.1.128 1.907 1.077 1.907 2.185V19.5a2.25 2.25 0 01-2.25 2.25H6.75A2.25 2.25 0 014.5 19.5V6.257c0-1.108.806-2.057 1.907-2.185a48.208 48.208 0 011.927-.184" />
                          </svg>
                          {copiedId === template.guardrail_id ? 'Copied!' : template.guardrail_id}
                        </button>
                      </>
                    )}
                    <span>·</span>
                    <span>Created {new Date(template.created_at).toLocaleDateString()}</span>
                    {template.guardrail_version && (
                      <>
                        <span>·</span>
                        <span>v{template.guardrail_version}</span>
                      </>
                    )}
                  </div>
                </div>

                {/* Actions */}
                <div className="flex items-center gap-1 flex-shrink-0">
                  <div className="text-right mr-4">
                    <p className="text-xl font-bold text-slate-900">{features.length}</p>
                    <p className="text-[10px] text-slate-400 font-medium">filters</p>
                  </div>
                  <button
                    onClick={(e) => { e.stopPropagation(); handleDelete(template.template_id); }}
                    className="p-2 text-slate-400 hover:text-red-500 rounded-lg hover:bg-red-50 transition-colors"
                    title="Delete"
                  >
                    <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={1.5}>
                      <path strokeLinecap="round" strokeLinejoin="round" d="M14.74 9l-.346 9m-4.788 0L9.26 9m9.968-3.21c.342.052.682.107 1.022.166m-1.022-.165L18.16 19.673a2.25 2.25 0 01-2.244 2.077H8.084a2.25 2.25 0 01-2.244-2.077L4.772 5.79m14.456 0a48.108 48.108 0 00-3.478-.397m-12 .562c.34-.059.68-.114 1.022-.165m0 0a48.11 48.11 0 013.478-.397m7.5 0v-.916c0-1.18-.91-2.164-2.09-2.201a51.964 51.964 0 00-3.32 0c-1.18.037-2.09 1.022-2.09 2.201v.916m7.5 0a48.667 48.667 0 00-7.5 0" />
                    </svg>
                  </button>
                </div>
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}
