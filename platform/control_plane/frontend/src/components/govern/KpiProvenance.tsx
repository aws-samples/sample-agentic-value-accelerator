/**
 * KpiProvenance — the three-state provenance vocabulary shared by every surface that
 * renders an AI Ops KPI.
 *
 * Lifted verbatim out of `operations/OpsOverview.tsx`, where `KpiSource` and
 * `NOT_MEASURED` were module-private. The Command Center's AI Ops zone needs the exact
 * same three states, and a second copy would drift: the two surfaces render the SAME
 * payloads from the SAME endpoints, so a divergence between them is a contradiction a
 * reader can see by clicking one link.
 *
 * ## Why three states and not two
 *
 * The two-state version (`if (live) return sub`) was written when 4 of 6 operations
 * sources reported `live:false`, so "did the source answer" and "does the answer carry a
 * value" were the same question. All six now report `live:true` — and several report
 * `live:true` over a quantity nobody measured: no agent's health was determined, no SLA
 * target is defined, no incident has been resolved. Under a two-state gate every card
 * takes the live branch and none carries a qualifier, which is how three placeholder
 * zeros came to be painted as confident coloured numbers.
 *
 * A Demo badge is the wrong label for that case: nothing seeded is on screen, the value
 * is simply absent. So the unmeasured case gets its own slate chip — neither the emerald
 * of a measurement nor the amber of mock data. An unmeasured value is not good news and
 * not bad news.
 */
import { Icon } from './icons';
import { MockDataBadge } from './DataSourceIndicator';

/**
 * Placeholder for a value with no denominator. Never 0, never a colour that judges it.
 *
 * Use with a `typeof x === 'number'` test, NEVER truthiness: a genuinely measured `0`
 * (a real 0% outage, a real zero shift count) is falsy, and treating it as absent hides
 * a measurement that was actually taken.
 */
export const NOT_MEASURED = '—';

export interface KpiSourceProps {
  /** The payload's OWN `live` flag. Never request success, never an OR across sources. */
  live: boolean;
  /**
   * False when the source answered but carries no value for THIS metric.
   *
   * Defaults to **false**, deliberately. The default used to be `true`, which meant any
   * new call site that forgot the prop silently claimed to be measured — the failure
   * direction this component exists to prevent. Passing it explicitly at every call site
   * is the point.
   */
  measured?: boolean;
  sub: string;
  /** What to connect. Shown on the Demo badge when the source is not live. */
  need: string;
  /** Why there is nothing to measure. Shown on the Not-measured chip. */
  unmeasured?: string;
}

/** Sub-line for a KPI that states where the number came from — or why there isn't one. */
export function KpiSource({ live, measured = false, sub, need, unmeasured }: KpiSourceProps) {
  if (!live) {
    return (
      <span className="flex flex-col gap-0.5">
        <span>{sub}</span>
        <span className="inline-flex"><MockDataBadge integration={need} /></span>
      </span>
    );
  }
  if (!measured) {
    return (
      <span className="flex flex-col gap-0.5">
        <span>{sub}</span>
        <span
          className="inline-flex items-center gap-1 self-start text-[9px] px-1.5 py-0.5 rounded bg-slate-100 text-slate-500 border border-slate-200 cursor-help"
          title={unmeasured ?? 'This source answered, but it carries no value for this metric. The card shows an em dash rather than a number nobody measured.'}
        >
          <Icon name="minus-circle" className="w-2.5 h-2.5" />
          Not measured
        </span>
      </span>
    );
  }
  return <>{sub}</>;
}

/**
 * The slate "Not measured" chip on its own, for tiles that render their sub-line
 * themselves and only need the qualifier.
 */
export function NotMeasuredChip({ title }: { title: string }) {
  return (
    <span
      className="inline-flex items-center gap-1 self-start text-[9px] px-1.5 py-0.5 rounded bg-slate-100 text-slate-500 border border-slate-200 cursor-help"
      title={title}
    >
      <Icon name="minus-circle" className="w-2.5 h-2.5" />
      Not measured
    </span>
  );
}
