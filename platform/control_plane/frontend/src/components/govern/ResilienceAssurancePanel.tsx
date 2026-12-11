/**
 * ResilienceAssurancePanel — the rendered home for two measured endpoints that had none.
 *
 * WHY THIS FILE EXISTS
 * --------------------
 * `GET /api/v1/govern/posture/resilience-assurance` and `.../ai-service-census` were both
 * fully implemented, live against the account, and read by NOTHING. The chain stopped at
 * `api/client.ts`: `governResilienceApi` (client.ts:13178) had zero callers anywhere in the
 * frontend, no hook imported it, and `App.tsx` carries no `/govern/posture/*` route at all.
 * Measured 2026-10-26 against the live backend, both answered `live: true` with every limb
 * measured — so this was not an integration that had failed, it was an integration whose
 * output was never put on screen.
 *
 * Two things in particular were invisible:
 *   - The ONLY RTO/RPO values in the product. `AwsResiliencyTarget` (client.ts:12815) reached
 *     a TypeScript interface and stopped; no `.tsx` referenced `rto_seconds`. A continuity
 *     audit had previously concluded this product had no recovery objectives anywhere, which
 *     was true of what was RENDERED and false of what was READ.
 *   - A 397-report AWS Artifact evidence catalog, and a 13-read census proving the AI estate
 *     is measurably Bedrock-only in the governed region.
 *
 * NULL IS NOT ZERO, AND THIS PANEL IS WHERE THAT RULE IS EASIEST TO BREAK
 * ----------------------------------------------------------------------
 * Every count on both payloads is `number | null`, and the backend contract (client.ts:12784)
 * is explicit: `null` = the read did not happen; `0` = the read happened and the answer is
 * zero. A measured `0` is FALSY, so `count || '—'` and `count ?? 0` are both wrong — the first
 * turns a measured zero into "not measured", the second invents a zero from a failed read.
 * Every number below goes through `Measured`, which tests `=== null` and nothing else.
 *
 * This matters more here than almost anywhere in Govern, because on this account most of
 * these counts ARE zero and those zeros are the findings: zero Well-Architected workloads,
 * zero FIS templates, zero Resilience Hub applications. If a zero rendered as "—" the panel
 * would report a clean sheet where the truth is an unexercised one.
 *
 * COUNTS ARE FLOORS WHEN A WALK WAS TRUNCATED
 * -------------------------------------------
 * `truncated`, `review_walk_complete` and `rule_inspection_complete` are the backend saying
 * its own numbers are lower bounds. They are rendered as a "≥" prefix rather than dropped,
 * because a floor is still information and silently presenting one as exact is the overclaim.
 */

import { useCallback, useEffect, useState } from 'react';
import { Icon, type IconName } from './icons';
import { ProvenanceBadge } from './DataSourceIndicator';
import {
  governResilienceApi,
  type AwsResilienceAssuranceResponse,
  type AwsAiServiceCensusResponse,
  type AwsAssuranceLimbStatus,
} from '../../api/client';

/** Chrome per limb status. Only `measured` licenses reading that limb's counts, so only
 *  `measured` gets a positive tint — the other four are all "no verdict from this limb". */
const LIMB_CONFIG: Record<AwsAssuranceLimbStatus, { label: string; text: string; dot: string }> = {
  measured: { label: 'Measured', text: 'text-emerald-600', dot: 'bg-emerald-500' },
  denied: { label: 'Access denied', text: 'text-rose-600', dot: 'bg-rose-500' },
  not_enabled: { label: 'Not enabled', text: 'text-slate-500', dot: 'bg-slate-400' },
  failed: { label: 'Read failed', text: 'text-rose-600', dot: 'bg-rose-500' },
  unmeasured: { label: 'Not measured', text: 'text-slate-400', dot: 'bg-slate-300' },
};

/**
 * Render one `number | null`.
 *
 * `=== null` is the ONLY test. A measured `0` renders as `0`; an unmeasured value renders as
 * an em dash with a tooltip that says which it is, so the two can never be confused on
 * screen. `floor` prefixes `≥` when the producing walk was truncated.
 */
function Measured({
  value,
  unit,
  floor = false,
}: {
  value: number | null;
  unit?: string;
  floor?: boolean;
}) {
  if (value === null) {
    return (
      <span className="text-slate-400" title="Not measured — this read did not happen. This is not a zero.">
        —
      </span>
    );
  }
  return (
    <span
      className="text-slate-800"
      title={floor ? 'A FLOOR: the walk behind this number was truncated, so the real value is at least this.' : undefined}
    >
      {floor ? '≥' : ''}
      {value.toLocaleString()}
      {unit ? <span className="text-slate-400 font-normal"> {unit}</span> : null}
    </span>
  );
}

/** A stat cell. Deliberately takes the already-built `<Measured>` so no caller can
 *  accidentally pass a raw `?? 0` in here. */
function Stat({ label, children, hint }: { label: string; children: React.ReactNode; hint?: string }) {
  return (
    <div className="rounded-lg border border-slate-200/60 bg-white px-3 py-2" title={hint}>
      <div className="text-[9px] uppercase tracking-wide text-slate-400">{label}</div>
      <div className="text-sm font-semibold mt-0.5">{children}</div>
    </div>
  );
}

function LimbCard({
  icon,
  title,
  status,
  note,
  children,
}: {
  icon: IconName;
  title: string;
  status: AwsAssuranceLimbStatus;
  note?: string | null;
  children: React.ReactNode;
}) {
  const cfg = LIMB_CONFIG[status];
  return (
    <div className="rounded-xl border border-slate-200/60 bg-white/80 backdrop-blur-sm shadow-sm overflow-hidden">
      <div className="px-3 py-2 border-b border-slate-100 flex items-center gap-2">
        <Icon name={icon} className="w-4 h-4 text-slate-500" />
        <span className="text-xs font-semibold text-slate-800 flex-1">{title}</span>
        <span className={`text-[10px] flex items-center gap-1 ${cfg.text}`}>
          <span className={`w-1.5 h-1.5 rounded-full ${cfg.dot}`} />
          {cfg.label}
        </span>
      </div>
      <div className="p-3">
        {/* Counts render only on the `measured` arm. On any other arm the limb produced no
            numbers at all, and showing its zero-initialised fields would manufacture a
            reading out of a failed read. */}
        {status === 'measured' ? children : (
          <div className="text-[11px] text-slate-500">
            This limb produced no reading, so no count from it is shown.
          </div>
        )}
        {note ? <div className="mt-2 text-[10px] text-slate-500 leading-relaxed">{note}</div> : null}
      </div>
    </div>
  );
}

/** `establishes` / `does_not_establish`, rendered as a pair.
 *
 *  Both halves or neither. The backend ships them together precisely so a reader cannot take
 *  the capability claims without the limits, and rendering only `establishes` would turn an
 *  honest payload into a sales one. */
function Claims({ establishes, doesNot }: { establishes: string[]; doesNot: string[] }) {
  const [open, setOpen] = useState(false);
  if (establishes.length === 0 && doesNot.length === 0) return null;
  return (
    <div className="border-t border-slate-200/60">
      <button
        onClick={() => setOpen(!open)}
        className="w-full flex items-center gap-2 px-4 py-2 text-[11px] text-slate-600 hover:bg-slate-50/50 transition-colors"
      >
        <Icon name="chevron-down" className={`w-3.5 h-3.5 text-slate-400 transition-transform ${open ? 'rotate-180' : ''}`} />
        What these reads do and do not establish
        <span className="text-slate-400">
          ({establishes.length} established · {doesNot.length} limits)
        </span>
      </button>
      {open && (
        <div className="px-4 pb-3 grid grid-cols-1 lg:grid-cols-2 gap-3">
          <div>
            <div className="text-[10px] font-semibold uppercase tracking-wide text-emerald-700 mb-1">Establishes</div>
            <ul className="space-y-1">
              {establishes.map((s, i) => (
                <li key={i} className="text-[10px] text-slate-600 leading-relaxed flex gap-1.5">
                  <Icon name="check" className="w-3 h-3 text-emerald-500 shrink-0 mt-0.5" />
                  <span>{s}</span>
                </li>
              ))}
            </ul>
          </div>
          <div>
            <div className="text-[10px] font-semibold uppercase tracking-wide text-slate-600 mb-1">Does not establish</div>
            <ul className="space-y-1">
              {doesNot.map((s, i) => (
                <li key={i} className="text-[10px] text-slate-600 leading-relaxed flex gap-1.5">
                  <Icon name="x-mark" className="w-3 h-3 text-slate-400 shrink-0 mt-0.5" />
                  <span>{s}</span>
                </li>
              ))}
            </ul>
          </div>
        </div>
      )}
    </div>
  );
}

function secondsToClock(seconds: number | null): string {
  if (seconds === null) return '—';
  if (seconds < 60) return `${seconds}s`;
  if (seconds < 3600) return `${Math.round(seconds / 60)}m`;
  return `${(seconds / 3600).toFixed(seconds % 3600 === 0 ? 0 : 1)}h`;
}

export function ResilienceAssurancePanel() {
  const [expanded, setExpanded] = useState(false);
  const [assurance, setAssurance] = useState<AwsResilienceAssuranceResponse | null>(null);
  const [census, setCensus] = useState<AwsAiServiceCensusResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [failed, setFailed] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    // Settled, not `all`: one endpoint failing must not blank the other. These are two
    // independent reads and borrowing one's outcome for the other is the exact mistake the
    // provenance rules forbid.
    const [a, c] = await Promise.allSettled([
      governResilienceApi.assurance(),
      governResilienceApi.aiServiceCensus(),
    ]);
    setAssurance(a.status === 'fulfilled' ? a.value : null);
    setCensus(c.status === 'fulfilled' ? c.value : null);
    setFailed(a.status === 'rejected' && c.status === 'rejected');
    setLoading(false);
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const headline = () => {
    if (failed) return <span className="text-slate-500">status unavailable</span>;
    if (assurance == null) {
      return <span className="text-slate-400">checking…</span>;
    }
    return (
      <span className="text-slate-600 font-medium">
        {assurance.limbs_measured}/{assurance.limbs_total} limbs measured
      </span>
    );
  };

  const rh = assurance?.resilience_hub;
  const wa = assurance?.well_architected;
  const fis = assurance?.fault_injection;
  const waf = assurance?.web_acl;
  const art = assurance?.aws_artifact;

  return (
    <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 shadow-sm overflow-hidden mb-4">
      <button
        onClick={() => setExpanded(!expanded)}
        className="w-full flex items-center justify-between px-4 py-3 hover:bg-slate-50/50 transition-colors"
      >
        <div className="flex items-center gap-3">
          <div className="w-8 h-8 rounded-lg bg-gradient-to-br from-cyan-500 to-teal-600 flex items-center justify-center">
            <Icon name="check-badge" className="w-4 h-4 text-white" />
          </div>
          <div className="text-left">
            <div className="text-sm font-semibold text-slate-800 flex items-center gap-2">
              Resilience &amp; Assurance
              {/* The panel's OWN liveness, from the assurance payload's own flag. `loading &&
                  !assurance` so a background refresh cannot retract a verdict already on
                  screen. `live` is a FLOOR (at least one limb settled), which is why the
                  limb count sits beside it rather than behind a tooltip. */}
              <ProvenanceBadge
                loading={loading && assurance == null}
                live={assurance?.live === true}
                source="AWS Well-Architected / Resilience Hub / FIS / WAFv2 / Artifact"
                detail={assurance?.note || undefined}
              />
            </div>
            <div className="text-[10px] text-slate-500 flex items-center gap-2">
              {headline()}
              {assurance != null && (
                <>
                  <span className="text-slate-300">|</span>
                  <span>{assurance.region}</span>
                </>
              )}
            </div>
          </div>
        </div>
        <div className="flex items-center gap-3">
          {/* Headline numbers in the collapsed header. These are the three facts a reviewer
              asks for first, and burying them behind a click was most of why this data read
              as absent. */}
          {rh != null && rh.status === 'measured' && (
            <span className="hidden md:flex items-center gap-1 text-[10px] text-slate-500">
              <Icon name="clock" className="w-3 h-3" />
              {rh.targets.length} RTO/RPO pairs
            </span>
          )}
          {art != null && art.status === 'measured' && (
            <span className="hidden md:flex items-center gap-1 text-[10px] text-slate-500">
              <Icon name="document-check" className="w-3 h-3" />
              <Measured value={art.reports} floor={art.truncated} /> Artifact reports
            </span>
          )}
          {census != null && (
            <span className="hidden lg:flex items-center gap-1 text-[10px] text-slate-500">
              <Icon name="server-stack" className="w-3 h-3" />
              {census.services_measured}/{census.services_total} AI reads
            </span>
          )}
          <Icon
            name="chevron-down"
            className={`w-4 h-4 text-slate-400 transition-transform ${expanded ? 'rotate-180' : ''}`}
            strokeWidth={2}
          />
        </div>
      </button>

      {expanded && (
        <div className="border-t border-slate-200/60">
          <div className="px-4 py-2 bg-white border-b border-slate-100 flex flex-wrap items-center gap-x-4 gap-y-1 text-[10px] text-slate-500">
            {failed ? (
              <span className="text-slate-600">
                Neither the resilience-assurance nor the AI-census endpoint answered, so no
                count below is shown.
              </span>
            ) : (
              <span>
                Every number below is one real AWS call.{' '}
                {assurance == null
                  ? 'Checking…'
                  : `${assurance.limbs_measured} of ${assurance.limbs_total} limbs produced a reading; a limb that did not is shown as such rather than as zero.`}
              </span>
            )}
            <button
              onClick={() => void load()}
              disabled={loading}
              className="ml-auto px-2 py-0.5 rounded border border-slate-200 bg-white text-slate-600 hover:bg-slate-50 disabled:opacity-50 transition-colors"
            >
              {loading ? 'Checking…' : 'Re-check'}
            </button>
          </div>

          {assurance != null && (
            <>
              <div className="p-4 grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-3">
                {wa != null && (
                  <LimbCard icon="check-badge" title="Well-Architected Tool" status={wa.status} note={wa.note}>
                    <div className="grid grid-cols-2 gap-2">
                      <Stat label="Workloads" hint="Zero workloads means zero lens reviews are possible.">
                        <Measured value={wa.workloads} />
                      </Stat>
                      <Stat label="Reviewed" hint="A FLOOR when the per-workload review walk was truncated.">
                        <Measured value={wa.reviewed_workloads} floor={wa.review_walk_complete === false} />
                      </Stat>
                      <Stat label="Lenses available">
                        <Measured value={wa.lenses_available} />
                      </Stat>
                      <Stat label="Custom lenses">
                        <Measured value={wa.custom_lenses} />
                      </Stat>
                    </div>
                    <div className="mt-2 flex flex-wrap gap-1.5">
                      {/* Tri-state, not a checkbox. `null` means the lens catalog was not read,
                          which is a different claim from "the lens is absent". */}
                      <LensChip label="Generative AI Lens" available={wa.genai_lens_available} />
                      <LensChip label="Agentic AI Lens" available={wa.agentic_lens_available} />
                    </div>
                  </LimbCard>
                )}

                {rh != null && (
                  <LimbCard icon="arrow-path" title="Resilience Hub" status={rh.status} note={rh.note}>
                    <div className="grid grid-cols-3 gap-2">
                      <Stat label="Applications">
                        <Measured value={rh.apps} floor={rh.truncated} />
                      </Stat>
                      <Stat label="Assessments" hint="0 means measured and never assessed — no architecture has been evaluated against any objective.">
                        <Measured value={rh.assessments} />
                      </Stat>
                      <Stat label="Policies">
                        <Measured value={rh.policies} floor={rh.truncated} />
                      </Stat>
                    </div>
                    {rh.targets.length > 0 && (
                      <div className="mt-2">
                        <div className="text-[9px] uppercase tracking-wide text-slate-400 mb-1">
                          Declared recovery objectives
                        </div>
                        <table className="w-full text-[10px]">
                          <thead>
                            <tr className="text-slate-400 text-left">
                              <th className="font-normal pb-1">Disruption</th>
                              <th className="font-normal pb-1">RTO</th>
                              <th className="font-normal pb-1">RPO</th>
                            </tr>
                          </thead>
                          <tbody>
                            {rh.targets.map((t, i) => (
                              <tr key={`${t.policy_ref ?? t.policy_name}-${t.disruption}-${i}`} className="border-t border-slate-100">
                                <td className="py-0.5 text-slate-600">{t.disruption}</td>
                                <td className="py-0.5 text-slate-800 font-medium">{secondsToClock(t.rto_seconds)}</td>
                                <td className="py-0.5 text-slate-800 font-medium">{secondsToClock(t.rpo_seconds)}</td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                        {/* The single most important caveat on this limb, and it is a
                            tri-state: `false` = measured and attached to nothing,
                            `null` = attachment was never measured. */}
                        <div className="mt-1.5 text-[10px]">
                          {rh.policy_attached_to_apps === true ? (
                            <span className="text-emerald-600">These targets are attached to at least one application.</span>
                          ) : rh.policy_attached_to_apps === false ? (
                            <span className="text-amber-600">
                              Measured: these targets bind NO workload — no application is onboarded, so they are
                              commitments on paper.
                            </span>
                          ) : (
                            <span className="text-slate-400">Attachment to applications was not measured.</span>
                          )}
                        </div>
                      </div>
                    )}
                  </LimbCard>
                )}

                {fis != null && (
                  <LimbCard icon="bolt" title="Fault Injection Simulator" status={fis.status} note={fis.note}>
                    <div className="grid grid-cols-2 gap-2">
                      <Stat label="Templates (plans)" hint="A template is a PLAN. It is not evidence that anything was injected.">
                        <Measured value={fis.experiment_templates} />
                      </Stat>
                      <Stat label="Experiments run" hint="The only drill evidence on this limb — and still not evidence it passed.">
                        <Measured value={fis.experiments_run} />
                      </Stat>
                    </div>
                  </LimbCard>
                )}

                {waf != null && (
                  <LimbCard icon="shield-check" title="WAFv2 web ACLs" status={waf.status} note={waf.note}>
                    <div className="grid grid-cols-2 gap-2">
                      <Stat label="REGIONAL ACLs">
                        <Measured value={waf.regional_web_acls} />
                      </Stat>
                      <Stat label="CLOUDFRONT ACLs" hint={waf.cloudfront_region ? `Resolvable only in ${waf.cloudfront_region}.` : undefined}>
                        <Measured value={waf.cloudfront_web_acls} />
                      </Stat>
                      <Stat label="Carrying rules" hint="A FLOOR when the per-ACL rule inspection was truncated.">
                        <Measured value={waf.web_acls_with_rules} floor={waf.rule_inspection_complete === false} />
                      </Stat>
                      <Stat label="Rule groups">
                        <Measured value={waf.rule_groups} floor={waf.rule_inspection_complete === false} />
                      </Stat>
                    </div>
                    <div className="mt-2 text-[10px] space-y-0.5">
                      {waf.default_allow_web_acls !== null && waf.default_allow_web_acls > 0 && (
                        <div className="text-amber-600">
                          {waf.default_allow_web_acls} inspected ACL(s) default to Allow — filtering, not gating.
                        </div>
                      )}
                      {!waf.association_measurable && (
                        <div className="text-slate-400">
                          Association is NOT measurable: ListResourcesForWebACL enumerates REGIONAL resources
                          only, so a CLOUDFRONT ACL's attachment can be neither confirmed nor denied.
                        </div>
                      )}
                    </div>
                  </LimbCard>
                )}

                {art != null && (
                  <LimbCard icon="document-check" title="AWS Artifact" status={art.status} note={art.note}>
                    <div className="grid grid-cols-2 gap-2">
                      <Stat label="Reports available">
                        <Measured value={art.reports} floor={art.truncated} />
                      </Stat>
                      <Stat label="Need terms acceptance">
                        <Measured value={art.explicit_acceptance_reports} floor={art.truncated} />
                      </Stat>
                    </div>
                    {Object.keys(art.by_series).length > 0 && (
                      <div className="mt-2">
                        <div className="text-[9px] uppercase tracking-wide text-slate-400 mb-1">By series</div>
                        <div className="flex flex-wrap gap-1">
                          {Object.entries(art.by_series)
                            .sort((a, b) => b[1] - a[1])
                            .slice(0, 8)
                            .map(([series, n]) => (
                              <span key={series} className="text-[9px] px-1.5 py-0.5 rounded bg-slate-100 text-slate-600">
                                {series} {n}
                              </span>
                            ))}
                        </div>
                      </div>
                    )}
                    <div className="mt-2 text-[10px] text-slate-400">
                      These are AWS's own attestations under the shared-responsibility model, enumerated and
                      not captured. They are not this account's compliance.
                    </div>
                  </LimbCard>
                )}

                {census != null && (
                  <LimbCard
                    icon="server-stack"
                    title="AI service census (non-Bedrock)"
                    /* The census has no per-limb status field; its own measured/total pair is
                       the equivalent signal, so derive the arm from that rather than defaulting
                       to `measured` and inheriting a verdict it never gave. */
                    status={census.services_measured > 0 ? 'measured' : 'unmeasured'}
                    note={census.note}
                  >
                    <div className="grid grid-cols-2 gap-2">
                      <Stat label="Reads answered" hint="13 list operations across 10 AWS AI services.">
                        <span className="text-slate-800">
                          {census.services_measured}
                          <span className="text-slate-400 font-normal">/{census.services_total}</span>
                        </span>
                      </Stat>
                      <Stat
                        label="Resources found"
                        hint="A FLOOR whenever not every read answered. null means nothing was measured — not zero."
                      >
                        <Measured
                          value={census.resources_found}
                          floor={census.truncated || census.services_measured < census.services_total}
                        />
                      </Stat>
                    </div>
                    {census.services_denied + census.services_not_enabled + census.services_failed + census.services_unmeasured > 0 && (
                      <div className="mt-2 text-[10px] text-slate-500">
                        Unmeasured breakdown: {census.services_denied} denied · {census.services_not_enabled} not
                        enabled · {census.services_failed} failed · {census.services_unmeasured} never attempted.
                      </div>
                    )}
                    <div className="mt-2 text-[10px]">
                      {census.bedrock_only_supportable ? (
                        <span className="text-emerald-600">
                          Every read answered and found nothing, so "the AI estate is Bedrock-only" is
                          supportable in {census.region} — a single region, and a resource elsewhere is
                          invisible to this read.
                        </span>
                      ) : (
                        <span className="text-amber-600">
                          "Bedrock-only" is NOT supportable: either a non-Bedrock resource exists or a read did
                          not answer.
                        </span>
                      )}
                    </div>
                  </LimbCard>
                )}
              </div>

              <Claims establishes={assurance.establishes} doesNot={assurance.does_not_establish} />
            </>
          )}

          {census != null && (census.establishes.length > 0 || census.does_not_establish.length > 0) && (
            <Claims establishes={census.establishes} doesNot={census.does_not_establish} />
          )}
        </div>
      )}
    </div>
  );
}

/** Tri-state lens availability. `null` is its own arm: "the catalog was not read" is not
 *  "the lens is absent", and collapsing them would let an unread catalog read as a finding. */
function LensChip({ label, available }: { label: string; available: boolean | null }) {
  if (available === null) {
    return (
      <span className="text-[9px] px-1.5 py-0.5 rounded bg-slate-100 text-slate-400 border border-dashed border-slate-300">
        {label}: not measured
      </span>
    );
  }
  return (
    <span
      className={`text-[9px] px-1.5 py-0.5 rounded border ${
        available
          ? 'bg-emerald-50 text-emerald-700 border-emerald-200'
          : 'bg-slate-50 text-slate-500 border-slate-200'
      }`}
      title={available ? 'Available in the lens catalog — available is NOT applied.' : 'Not present in the official lens catalog under any name.'}
    >
      {label}: {available ? 'available, unapplied' : 'does not exist'}
    </span>
  );
}

export default ResilienceAssurancePanel;
