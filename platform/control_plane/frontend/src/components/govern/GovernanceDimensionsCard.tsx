/**
 * GovernanceDimensionsCard — coverage across AWS's 6 agentic-AI governance dimensions.
 *
 * Surfaces the canonical control vocabulary from governanceDimensions.ts and maps
 * MEASURED controls onto each dimension to show coverage gaps.
 *
 * ## THREE OF THE SIX VERDICTS USED TO BE INPUT-INDEPENDENT
 *
 * Found by audit on 2026-10-31 and fixed here. The footer renders
 * "N/6 dimensions fully covered", and N was structurally >= 2 on every estate in the
 * world, because:
 *
 *   identity-context   `identityConfigured ? 1 : 0` / level 'full' — and the prop
 *                      DEFAULTED to `true` *and* the only call site passed literal `true`
 *   audit-logging      `auditEnabled ? 2 : 0` / level 'full' — same, defaulted true and
 *                      passed true
 *   orchestration      `controlCount = 1; level = 'partial'` — hardcoded, NO input at all
 *
 * So two dimensions were painted emerald "Full" and a third amber "Partial" without any
 * measurement behind them, and the card rendered neither a LiveDataBadge nor a
 * MockDataBadge. Fixing only the defaults, or only the call site, would have been a no-op
 * — which is why both moved in the same commit.
 *
 * ## WHY "unmeasured" IS A FOURTH LEVEL AND NOT FOLDED INTO "none"
 *
 * `none` is a MEASUREMENT: we looked and found no controls. `unmeasured` is the absence
 * of one. Collapsing them would replace a fabricated green with a fabricated red — still
 * a number nobody measured, just pessimistic instead of flattering. They render
 * differently (slate + em dash vs a real 0) and only `none` counts toward the
 * denominator.
 *
 * `guardrailsActive` and `policiesActive` are nullable for the same reason: at the call
 * site a guardrail READ ERROR was being collapsed to `0`
 * (`effectiveGuardrailsActive = guardrailError ? 0 : guardrailsActive`), so a failed read
 * painted "none covered" as if it were a finding.
 *
 * ## THE DENOMINATOR
 *
 * `governanceDimensions.ts` is VOCABULARY — id, name, description — and carries no
 * per-dimension control list. So "fully covered" was never computable from it; the
 * thresholds in the switch below are a judgment, not AWS's arithmetic. That is why the
 * footer now publishes "of N measured" beside the count: the honest claim is
 * "2 of 3 measured dimensions are fully covered, 3 not measured", never "2/6".
 */
import { useMemo, useState } from 'react';
import { LiveDataBadge } from './DataSourceIndicator';
import { GOVERNANCE_DIMENSIONS } from './governanceDimensions';

type CoverageLevel = 'full' | 'partial' | 'none' | 'unmeasured';

interface DimensionCoverage {
  dimensionId: string;
  /** null when the dimension was not measured — never 0, which is a finding. */
  controlCount: number | null;
  coverageLevel: CoverageLevel;
  /** Why this dimension is unmeasured. Empty for measured ones. */
  unmeasuredReason: string;
}

interface GovernanceDimensionsCardProps {
  /** Measured count of active guardrails, or null when the read did not answer. */
  guardrailsActive?: number | null;
  /** Measured count of active policies, or null when the read did not answer. */
  policiesActive?: number | null;
  /**
   * NO DEFAULTS on these two, deliberately — a default of `true` is what made two
   * dimensions report Full on every estate. Pass a real measurement or leave them out.
   */
  auditEnabled?: boolean | null;
  identityConfigured?: boolean | null;
}

const coverageColor: Record<CoverageLevel, { bg: string; text: string; dot: string }> = {
  full: { bg: 'bg-emerald-100', text: 'text-emerald-700', dot: 'bg-emerald-500' },
  partial: { bg: 'bg-amber-100', text: 'text-amber-700', dot: 'bg-amber-500' },
  none: { bg: 'bg-slate-100', text: 'text-slate-500', dot: 'bg-slate-300' },
  // Slate but visibly LIGHTER than `none`, and paired with an em dash in the count, so
  // "not looked at" is distinguishable from "looked at, found nothing".
  unmeasured: { bg: 'bg-slate-50', text: 'text-slate-400', dot: 'bg-slate-200' },
};

/**
 * No input exists for the orchestration dimension today.
 *
 * Stated as a constant rather than a comment in the switch so the reason reaches the
 * tooltip a user sees. Answering it would need a measurement of how agents are
 * sequenced and handed off — AgentCore Gateway targets, or approval-gate rows — and
 * neither is read by this surface. It previously reported a hardcoded `partial`.
 */
const ORCHESTRATION_UNMEASURED =
  'Not measured: no read on this surface establishes how agents are sequenced or hand off '
  + 'to each other. Previously reported a hardcoded "partial" with no input behind it.';

export function deriveDimensionCoverage({
  guardrailsActive,
  policiesActive,
  auditEnabled,
  identityConfigured,
}: GovernanceDimensionsCardProps): DimensionCoverage[] {
  const unmeasured = (dimensionId: string, unmeasuredReason: string): DimensionCoverage => ({
    dimensionId, controlCount: null, coverageLevel: 'unmeasured', unmeasuredReason,
  });

  return GOVERNANCE_DIMENSIONS.map(dim => {
    switch (dim.id) {
      case 'identity-context':
        if (identityConfigured == null) {
          return unmeasured(dim.id, 'Not measured: no workload-identity read answered for this estate.');
        }
        // `partial`, never `full`, from a boolean: "identity is configured" does not
        // establish that every control in the dimension is covered, and this dimension
        // used to claim Full on the strength of a literal `true`.
        return {
          dimensionId: dim.id,
          controlCount: identityConfigured ? 1 : 0,
          coverageLevel: identityConfigured ? 'partial' : 'none',
          unmeasuredReason: '',
        };

      case 'data-memory-state':
        if (guardrailsActive == null) {
          return unmeasured(dim.id, 'Not measured: the Bedrock guardrail read did not answer.');
        }
        return {
          dimensionId: dim.id,
          controlCount: guardrailsActive > 0 ? 1 : 0,
          coverageLevel: guardrailsActive > 0 ? 'partial' : 'none',
          unmeasuredReason: '',
        };

      case 'audit-logging':
        if (auditEnabled == null) {
          return unmeasured(dim.id, 'Not measured: no audit-configuration read answered for this estate.');
        }
        // Also demoted from `full` to `partial`: a boolean cannot establish that audit
        // coverage is complete, only that some logging exists.
        return {
          dimensionId: dim.id,
          controlCount: auditEnabled ? 1 : 0,
          coverageLevel: auditEnabled ? 'partial' : 'none',
          unmeasuredReason: '',
        };

      case 'agent-fm-controls':
        if (guardrailsActive == null) {
          return unmeasured(dim.id, 'Not measured: the Bedrock guardrail read did not answer.');
        }
        return {
          dimensionId: dim.id,
          controlCount: guardrailsActive,
          coverageLevel: guardrailsActive >= 3 ? 'full' : guardrailsActive > 0 ? 'partial' : 'none',
          unmeasuredReason: '',
        };

      case 'agency-boundaries':
        if (policiesActive == null) {
          return unmeasured(dim.id, 'Not measured: the policy read did not answer.');
        }
        return {
          dimensionId: dim.id,
          controlCount: policiesActive,
          coverageLevel: policiesActive >= 2 ? 'full' : policiesActive > 0 ? 'partial' : 'none',
          unmeasuredReason: '',
        };

      case 'orchestration':
        return unmeasured(dim.id, ORCHESTRATION_UNMEASURED);

      default:
        return unmeasured(dim.id, 'Not measured: no input is mapped to this dimension.');
    }
  });
}

export default function GovernanceDimensionsCard({
  guardrailsActive,
  policiesActive,
  auditEnabled,
  identityConfigured,
}: GovernanceDimensionsCardProps) {
  const coverage = useMemo<DimensionCoverage[]>(
    () => deriveDimensionCoverage({ guardrailsActive, policiesActive, auditEnabled, identityConfigured }),
    [guardrailsActive, policiesActive, auditEnabled, identityConfigured],
  );

  const fullCount = coverage.filter(c => c.coverageLevel === 'full').length;
  const measuredCount = coverage.filter(c => c.coverageLevel !== 'unmeasured').length;
  const unmeasuredCount = coverage.length - measuredCount;
  // Only consulted when `measuredCount === 0`; see the compact arm below.
  const [gridOpen, setGridOpen] = useState(false);

  return (
    <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 p-5 shadow-sm">
      <div className="flex items-center justify-between mb-4">
        <div>
          <h3 className="text-sm font-semibold text-slate-900">AWS Governance Dimensions</h3>
          <p className="text-[10px] text-slate-400">
            Coverage across AWS's 6 critical dimensions for agentic AI security
          </p>
        </div>
        <div className="flex items-center gap-3 text-[10px]">
          {/* "Not measured" is in the legend, not just in the dots. A fourth tone a
              reader cannot name is worse than three. */}
          {[
            { label: 'Full', color: coverageColor.full },
            { label: 'Partial', color: coverageColor.partial },
            { label: 'Gap', color: coverageColor.none },
            { label: 'Not measured', color: coverageColor.unmeasured },
          ].map(({ label, color }) => (
            <span key={label} className="flex items-center gap-1">
              <span className={`w-2 h-2 rounded-full ${color.dot}`} />
              <span className={color.text}>{label}</span>
            </span>
          ))}
          {/* The badge the card never had. `live` is the floor: at least one dimension
              rests on a real read. With none measured it renders as a Demo badge, which
              is the honest arm for a card showing six em dashes. */}
          <LiveDataBadge
            live={measuredCount > 0}
            source="Bedrock guardrails + policy store"
            detail={`${measuredCount} of ${coverage.length} dimensions rest on a measured read; ${unmeasuredCount} have no input on this surface.`}
          />
        </div>
      </div>

      {/* WHEN NOTHING IS MEASURED, DO NOT SPEND SIX CARDS SAYING SO.
          On this estate all six dimensions are unmeasured, so the grid rendered six
          near-identical tiles each reading "— not measured" — roughly 250px of a fleet
          page restating one fact six times, directly above the posture and control
          content. The fact itself is worth keeping and is NOT being hidden: the compact
          arm names every dimension and carries each one's `unmeasuredReason` on hover,
          which is strictly more information than the grid showed at a glance. The grid is
          one click away and returns automatically the moment any dimension has a read,
          because the condition is `measuredCount === 0` rather than a preference. */}
      {measuredCount === 0 && !gridOpen ? (
        <div className="rounded-lg border border-dashed border-slate-200 bg-slate-50/60 p-3">
          <div className="flex flex-wrap items-center gap-1.5">
            {GOVERNANCE_DIMENSIONS.map(dim => {
              const cov = coverage.find(c => c.dimensionId === dim.id)!;
              return (
                <span
                  key={dim.id}
                  title={cov.unmeasuredReason ?? 'No input for this dimension on this surface.'}
                  className="inline-flex items-center gap-1 text-[10px] px-1.5 py-0.5 rounded bg-white border border-slate-200 text-slate-500 cursor-help"
                >
                  <span className={`w-1.5 h-1.5 rounded-full ${coverageColor.unmeasured.dot}`} />
                  {dim.name}
                </span>
              );
            })}
          </div>
          <button
            onClick={() => setGridOpen(true)}
            className="mt-2 text-[10px] font-medium text-slate-500 hover:text-slate-700"
          >
            Show the full dimension grid →
          </button>
        </div>
      ) : (
      <div className="grid grid-cols-2 lg:grid-cols-3 gap-3">
        {GOVERNANCE_DIMENSIONS.map(dim => {
          const cov = coverage.find(c => c.dimensionId === dim.id)!;
          const color = coverageColor[cov.coverageLevel];

          return (
            <div
              key={dim.id}
              className={`rounded-lg p-3 ${color.bg} border border-transparent hover:border-slate-200 transition-colors`}
              title={dim.description}
            >
              <div className="flex items-start justify-between gap-2">
                <div className="flex-1 min-w-0">
                  <div className={`text-xs font-semibold ${color.text} truncate`}>
                    {dim.name}
                  </div>
                  <div className="text-[10px] text-slate-500 mt-0.5 line-clamp-2">
                    {dim.services.slice(0, 2).join(', ')}
                    {dim.services.length > 2 && ` +${dim.services.length - 2}`}
                  </div>
                </div>
                <div className={`w-2 h-2 rounded-full ${color.dot} mt-1 flex-shrink-0`} />
              </div>
              {/* Three states, and the em dash is the point: an unmeasured dimension
                  must not render the same blank as a measured zero. The old condition
                  was `cov.controlCount > 0`, so both printed nothing at all. */}
              {cov.coverageLevel === 'unmeasured' ? (
                <div
                  className={`text-[10px] ${color.text} mt-1.5 font-medium cursor-help`}
                  title={cov.unmeasuredReason}
                >
                  — not measured
                </div>
              ) : cov.controlCount !== null && cov.controlCount > 0 ? (
                <div className={`text-[10px] ${color.text} mt-1.5 font-medium`}>
                  {cov.controlCount} control{cov.controlCount !== 1 ? 's' : ''} active
                </div>
              ) : (
                <div className={`text-[10px] ${color.text} mt-1.5 font-medium`}>
                  0 controls found
                </div>
              )}
            </div>
          );
        })}
      </div>
      )}

      <div className="mt-4 pt-3 border-t border-slate-100 flex items-center justify-between text-[10px]">
        <span className="text-slate-400">
          Based on AWS Agentic AI Security Scoping Matrix
        </span>
        {/* THE CLAIM THAT WAS WRONG. It read "{fullCount}/6 dimensions fully covered",
            and fullCount was structurally >= 2 because two dimensions took a prop that
            defaulted true. The denominator is now the MEASURED set, with the unmeasured
            remainder stated beside it rather than silently folded into the 6. */}
        {measuredCount === 0 ? (
          <span className="font-semibold text-slate-500">
            No dimension measured — nothing read on this surface
          </span>
        ) : (
          <span
            className={`font-semibold ${fullCount >= 4 ? 'text-emerald-600' : fullCount >= 2 ? 'text-amber-600' : 'text-slate-500'}`}
            title={
              `Fully covered counts only dimensions a real read answered for. `
              + `${unmeasuredCount} of ${coverage.length} have no input on this surface and are `
              + `excluded from the denominator rather than counted as gaps.`
            }
          >
            {fullCount} of {measuredCount} measured dimension{measuredCount === 1 ? '' : 's'} fully covered
            {unmeasuredCount > 0 && (
              <span className="text-slate-400 font-normal"> · {unmeasuredCount} not measured</span>
            )}
          </span>
        )}
      </div>
    </div>
  );
}
