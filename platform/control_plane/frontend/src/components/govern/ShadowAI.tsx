/**
 * ShadowAI — Shadow AI detection & mitigation.
 *
 * Closes the AWS agentic-governance gap "Mitigating shadow AI": surface
 * ungoverned/unapproved AI assets, quantify governed-vs-shadow coverage, show
 * the detection sources feeding the signal, and offer a path to governance.
 */

import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { Link } from 'react-router-dom';
// RELATIVE, NOT THE `@/` ALIAS. The alias is declared in `vite.config.ts` only; the
// vitest config does not redeclare it, so `import ... from '@/lib/utils'` makes this
// module unimportable from a test — "Cannot find package '@/lib/utils'", which fails the
// whole suite file before a single `it()` runs. The honesty predicates below are exported
// precisely so a gate can drive them instead of scanning JSX, and an unimportable module
// cannot be driven. Same resolution, two fewer configs involved.
import { formatRelativeTime } from '../../lib/utils';
import {
  SHADOW_ASSETS,
  SHADOW_DETECTION_SOURCES,
  SHADOW_COVERAGE,
  type ShadowSeverity,
  type ShadowStatus,
  type ShadowAssetType,
} from './mockData';
import { MockDataBadge, LiveDataBadge } from './DataSourceIndicator';
import UnifiedGuide, { SHADOW_AI_GUIDE } from './UnifiedGuide';
import LiveAiCallers from './LiveAiCallers';
import {
  governDeveloperAiApi,
  governModelsApi,
  type ShadowAiDetection,
  type GuardDutyAISeverity,
  type AwsInvocationAggregatesResponse,
} from '../../api/client';
import { Icon, type IconName } from './icons';
import { useGuardDutyAIFindings } from './useGuardDutyAIFindings';
import { useSecurityHubAIInventory, type SecurityHubAIAsset, type AIAssetType } from './useSecurityHubAIInventory';

const severityBg: Record<ShadowSeverity, string> = {
  critical: 'bg-rose-50 text-rose-700 border-rose-200',
  high: 'bg-orange-50 text-orange-700 border-orange-200',
  medium: 'bg-amber-50 text-amber-700 border-amber-200',
  low: 'bg-slate-50 text-slate-600 border-slate-200',
};

const statusBg: Record<ShadowStatus, string> = {
  detected: 'bg-rose-100 text-rose-700',
  investigating: 'bg-amber-100 text-amber-700',
  onboarding: 'bg-blue-100 text-blue-700',
  remediated: 'bg-emerald-100 text-emerald-700',
  blocked: 'bg-slate-200 text-slate-700',
};

// Asset type icons — maps to the Icon component's icon names
const typeIconName: Record<ShadowAssetType | 'user', IconName> = {
  agent: 'cpu-chip',           // Agents
  model: 'cube',              // Models
  tool: 'wrench',             // Tools
  'mcp-server': 'server-stack', // MCP servers
  'api-key': 'lock-closed',   // API keys
  'coding-tool': 'code-bracket', // Coding tools
  user: 'user',               // Unapproved users
};

const STORAGE_KEY = 'ava_shadow_ai_dispositions';

// formatRelativeTime imported from @/lib/utils

/**
 * Row shape rendered by the detected-assets list. `risk` is a ReactNode rather
 * than a string because an unmeasured token count / cost has to render as an
 * em-dash with a tooltip (see <Unmeasured/>), which needs JSX. The illustrative
 * `SHADOW_ASSETS` rows (whose `risk` is a plain string) remain assignable.
 */
type ShadowAssetRow = {
  id: string;
  name: string;
  type: ShadowAssetType | 'user';
  severity: ShadowSeverity;
  status: ShadowStatus;
  detectedVia: string;
  detectedDate: string;
  suspectedOwner: string;
  businessUnit: string;
  risk: ReactNode;
  recommendedAction: string;
};

/**
 * Honest rendering for a value the backend reported as `null`.
 *
 * `null` means "could not be measured" — it is NOT zero. Rendering it as `0`,
 * `$0.00`, or a blank cell would let a reader mistake "unknown" for "none", so
 * show an em-dash plus a tooltip that explains why. This matches the unmeasured
 * metric treatment already used in AgentRegistry.
 *
 * Callers MUST test with `x == null` / `x != null`, never truthiness — a
 * measured `0` is a real measurement and must still print as `0`.
 */
function Unmeasured({ reason }: { reason: string }) {
  return (
    <span className="text-slate-400 cursor-help" title={`Not measured — ${reason}`}>
      —
    </span>
  );
}

const TOKENS_UNMEASURED_REASON =
  'no Bedrock invocation-log record matched this identity, so its token count is unknown, not zero';
const COST_UNMEASURED_REASON =
  'no invocation-log tokens matched this model, or it has no published per-1K rate, so its cost is unknown, not zero';
/**
 * Distinct from `COST_UNMEASURED_REASON`, which is about a MODEL that could not be
 * priced. This one is about the READ: `shadow_ai.live === false` means the Bedrock
 * invocation-log token read did not answer at all, so no model could be priced and the
 * $0.00 the response carries is a well-typed default rather than a sum.
 */
const COST_READ_FAILED_REASON =
  'the Bedrock invocation-log token read did not answer, so no shadow-AI cost was priced '
  + 'at all — the $0.00 in this response is a default, not a measurement';

/**
 * Format a MEASURED USD cost. A measured 0 is a real 0 and prints as `$0.00`;
 * a measured value under a cent prints as `<$0.01` so a genuinely non-zero
 * measurement is never displayed as exactly zero (live data really does contain
 * sub-cent per-model costs). `null` never reaches here — callers route it to
 * <Unmeasured/> instead.
 */
function formatCostUsd(cost: number): string {
  if (cost > 0 && cost < 0.005) return '<$0.01';
  return `$${cost.toFixed(2)}`;
}

// ════════════════════════════════════════════════════════════════════════════════════════
// THE SHADOW-COST CARD'S STATE, EXPORTED SO A GATE CAN DRIVE IT RATHER THAN SCAN JSX.
//
// `shadow_ai.live` IS SPECIFICALLY ABOUT THE COST DIMENSION. Read out of the backend, not
// inferred: `backend/src/models/govern_developer_ai.py:404-407` declares it
// "True only when token counts were actually measured", and the single construction site
// (`govern_developer_ai_service.py:1649`) sets `live=tokens.available`. The CloudTrail
// event discovery can succeed while the invocation-log token read fails.
//
// So on that degrade the response carries a REAL `total_shadow_events` (CloudTrail
// answered) and a `shadow_cost_estimate` of **0.0** — because `cost_estimate` is
// `sum(m.cost for m in models if m.cost is not None)` and with no tokens every model's
// cost is None (`service:1615`).
//
// WHAT RENDERED, and it is the headline figure of the card: the render condition was
// `apiData && (shadow_cost_estimate > 0 || total_shadow_events > 0)` — a ROW COUNT used as
// a liveness proxy, with `isLive` captured into the badge and spent there. With a non-empty
// model list the `allCostUnmeasured` arm caught it, but with an EMPTY model list
// (`models.length === 0` makes `allCostUnmeasured` false by construction) the third arm
// ran and printed **"Ungoverned usage consuming $0.00 — 1,234 events detected"** at
// `text-2xl font-bold text-rose-700`, under a `LiveDataBadge live={false}` which degrades
// to a "Demo" pill. A badge qualifies provenance; it does not stop $0.00 reading as
// "nothing was spent".
//
// THE CORRECT SHAPE WAS ALREADY IN THIS FILE, 300 lines up: the Model Invocation Volume
// panel gates its totals strip on `{live && data && (` and its empty state separates "No
// model invocations in the window" from "Live invocation telemetry unavailable". This
// matches it.
//
// `total_shadow_events` is NOT withheld on the degrade. It is a measured CloudTrail count
// and `apiData !== null` already implies that read succeeded (the service returns None on
// a ClientError). Withholding a real measurement is the opposite error, and this file's
// alerts-badge sibling in CapacityManagement has the same note.
// ════════════════════════════════════════════════════════════════════════════════════════

export type ShadowCostState =
  /** No response, or the shadow-AI block was absent. Nothing to say, no card. */
  | 'no-answer'
  /** The response arrived but the token read failed, so NO dollar figure exists. */
  | 'cost-unread'
  /** Tokens were read; every detected model's cost was still unmeasurable. */
  | 'all-unmeasured'
  /** Tokens were read; the sum omits at least one model, so it is a floor. */
  | 'floor'
  /** Tokens were read and every detected model was priced. */
  | 'measured';

export function shadowCostState(args: {
  /** `shadow_ai.live` — the TOKEN read, not the fetch and not the envelope. */
  live: boolean;
  data: Pick<ShadowAiDetection, 'shadow_cost_estimate' | 'total_shadow_events'> | null;
  /** From `costExclusions`: every detected model's cost is null. */
  allCostUnmeasured: boolean;
  /** From `costExclusions`: how many detected models have no cost. */
  unmeasuredCostModels: number;
}): ShadowCostState {
  if (args.data === null) return 'no-answer';
  if (args.live !== true) return 'cost-unread';
  if (args.allCostUnmeasured) return 'all-unmeasured';
  return args.unmeasuredCostModels > 0 ? 'floor' : 'measured';
}

/** Whether a dollar amount may be rendered at all. */
export function shadowCostIsPublishable(state: ShadowCostState): boolean {
  return state === 'floor' || state === 'measured';
}

/**
 * Whether the card renders at all. A VISIBILITY test, and nothing more.
 *
 * This is the same expression as before and that is the point: the condition was never
 * the bug. The bug was that it was the ONLY test, so it doubled as the liveness gate on
 * the dollar figure inside — a row count deciding whether money could be quoted.
 * `shadowCostState` is the liveness gate now, and this answers only "is there any shadow
 * signal worth a card".
 *
 * Both disjuncts are measured counts, and neither can make the card appear spuriously on
 * a degrade: `shadow_cost_estimate` is forced to 0.0 when the token read fails, so on
 * that path visibility rests entirely on the CloudTrail event count.
 */
export function shadowCostCardRenders(
  data: Pick<ShadowAiDetection, 'shadow_cost_estimate' | 'total_shadow_events'> | null,
): boolean {
  return data !== null && (data.total_shadow_events > 0 || data.shadow_cost_estimate > 0);
}

/** Map API shadow detection data to component's ShadowAsset format */
function mapApiToAssets(data: ShadowAiDetection): ShadowAssetRow[] {
  const assets: ShadowAssetRow[] = [];

  // Map unapproved users
  data.unapproved_users.forEach((user, i) => {
    assets.push({
      id: `api-user-${i}`,
      name: user.email,
      type: 'user' as const,
      severity: 'critical',
      status: 'detected',
      detectedVia: user.source,
      detectedDate: user.first_seen.split('T')[0],
      suspectedOwner: user.email.split('@')[0],
      businessUnit: 'Unknown',
      // tokens is `number | null`: null = no invocation-log token count matched
      // this identity. Explicit != null so a measured 0 still prints as "0 tokens".
      risk: user.tokens != null
        ? `${user.tokens.toLocaleString()} tokens consumed via ${user.source}`
        : (
          <>
            Tokens <Unmeasured reason={TOKENS_UNMEASURED_REASON} /> — activity observed via {user.source}
          </>
        ),
      recommendedAction: user.recommended_action,
    });
  });

  // Map unknown tools
  data.unknown_tools.forEach((tool, i) => {
    assets.push({
      id: `api-tool-${i}`,
      name: tool.tool_name,
      type: 'tool',
      severity: 'high',
      status: 'detected',
      detectedVia: tool.evidence,
      detectedDate: tool.first_seen.split('T')[0],
      suspectedOwner: `${tool.users} user${tool.users !== 1 ? 's' : ''}`,
      businessUnit: 'Unknown',
      risk: `${tool.requests.toLocaleString()} requests from ${tool.users} user${tool.users !== 1 ? 's' : ''}`,
      recommendedAction: tool.recommended_action,
    });
  });

  // Map unapproved models
  data.unapproved_models.forEach((model, i) => {
    assets.push({
      id: `api-model-${i}`,
      name: model.model_id,
      type: 'model',
      severity: 'high',
      status: 'detected',
      detectedVia: model.evidence,
      detectedDate: new Date().toISOString().split('T')[0],
      suspectedOwner: `${model.users} user${model.users !== 1 ? 's' : ''}`,
      businessUnit: 'Unknown',
      // cost is `number | null`: there is no longer a default pricing rate, so an
      // unpriced/unmeasured model must read as unknown rather than as $0.00.
      // Explicit != null so a measured 0 still prints as "$0.00 cost".
      risk: model.cost != null
        ? `${formatCostUsd(model.cost)} cost, ${model.requests.toLocaleString()} requests`
        : (
          <>
            Cost <Unmeasured reason={COST_UNMEASURED_REASON} />, {model.requests.toLocaleString()} requests
          </>
        ),
      recommendedAction: model.recommended_action,
    });
  });

  return assets;
}

// ─────────────────────────── GuardDuty AI Protection Card ───────────────────────────

const GUARDDUTY_SEVERITY_STYLES: Record<GuardDutyAISeverity, { bg: string; text: string; border: string }> = {
  CRITICAL: { bg: 'bg-rose-100', text: 'text-rose-700', border: 'border-rose-200' },
  HIGH: { bg: 'bg-orange-100', text: 'text-orange-700', border: 'border-orange-200' },
  MEDIUM: { bg: 'bg-amber-100', text: 'text-amber-700', border: 'border-amber-200' },
  LOW: { bg: 'bg-slate-100', text: 'text-slate-600', border: 'border-slate-200' },
};

/**
 * `finding.severity` is `null` when GuardDuty declared no `Severity` for the finding. It
 * gets neutral, white-backed, dashed styling — not `LOW`'s solid slate, which it would
 * otherwise be indistinguishable from, and which is exactly the verdict the backend's old
 * `0.0` default used to invent for it.
 */
const GUARDDUTY_NO_SEVERITY_STYLE = { bg: 'bg-white', text: 'text-slate-500', border: 'border-slate-300' };
const GUARDDUTY_NO_SEVERITY_LABEL = 'NO SEVERITY';

const guardDutySeverityStyle = (severity: GuardDutyAISeverity | null) =>
  severity == null ? GUARDDUTY_NO_SEVERITY_STYLE : GUARDDUTY_SEVERITY_STYLES[severity] ?? GUARDDUTY_NO_SEVERITY_STYLE;

const CATEGORY_LABELS: Record<string, { label: string; icon: string }> = {
  prompt_injection: { label: 'Prompt Injection', icon: 'syringe' },
  data_exfiltration: { label: 'Data Exfiltration', icon: 'document-arrow-down' },
  model_abuse: { label: 'Model Abuse', icon: 'exclamation-triangle' },
  credential_access: { label: 'Credential Access', icon: 'lock-closed' },
  unauthorized_access: { label: 'Unauthorized Access', icon: 'shield-exclamation' },
  anomalous_behavior: { label: 'Anomalous Behavior', icon: 'signal' },
};

function GuardDutyAIProtectionCard() {
  const { findings, summary, loading, isLive, error, refresh } = useGuardDutyAIFindings(10);
  const [expanded, setExpanded] = useState(false);

  const hasFindings = summary.total > 0;
  const hasCriticalOrHigh = summary.critical > 0 || summary.high > 0;

  /**
   * A severity count is a MEASUREMENT only when the read is live AND settled.
   *
   * `summary` is all zeros in four situations the tiles cannot tell apart:
   *   1. before the first response lands (`loading`),
   *   2. no GuardDuty detector exists in this region,
   *   3. `guardduty:ListFindings` / `GetFindings` is denied, and
   *   4. the account genuinely has no AI-related findings.
   *
   * Only (4) is evidence. The backend separates all four in its response `note`,
   * but `useGuardDutyAIFindings` does not expose `note` and pins `error` to null
   * on both paths, so `loading` and `isLive` are the only discriminators this
   * component has. That made "0 / 0 / 0 / 0" in bold, under a card titled "AI
   * Protection", read as a measured all-clear in cases 1-3.
   *
   * So a number prints only when the read is live and settled; otherwise an
   * em dash carries the reason in its tooltip. A measured zero on a live read
   * still prints `0` — a clean estate is a real finding and must not be hidden.
   */
  const countsAreMeasured = isLive && !loading;
  const countUnmeasuredReason = loading
    ? 'the GuardDuty findings request has not returned yet'
    : 'GuardDuty reported nothing measurable for this account — either no detector exists in this region or guardduty:ListFindings is not granted. Not the same as zero findings.';

  return (
    <div className={`bg-white/80 backdrop-blur-sm rounded-xl border shadow-sm mb-6 ${
      hasCriticalOrHigh ? 'border-rose-200' : 'border-slate-200/60'
    }`}>
      {/* Header */}
      <div className="p-5 border-b border-slate-100">
        <div className="flex items-start justify-between">
          <div className="flex items-start gap-3">
            <div className={`w-10 h-10 rounded-lg flex items-center justify-center flex-shrink-0 ${
              hasCriticalOrHigh ? 'bg-rose-100' : 'bg-indigo-100'
            }`}>
              <Icon name="shield-exclamation" className={`w-5 h-5 ${
                hasCriticalOrHigh ? 'text-rose-600' : 'text-indigo-600'
              }`} />
            </div>
            <div>
              <div className="flex items-center gap-2">
                <span className="text-sm font-semibold text-slate-900">GuardDuty AI Protection</span>
                {isLive ? (
                  <LiveDataBadge source="GuardDuty" detail="Live AI-related threat findings from Amazon GuardDuty" />
                ) : (
                  <MockDataBadge integration="Enable GuardDuty AI Protection for live threat detection" />
                )}
              </div>
              <p className="text-[11px] text-slate-500 mt-0.5">
                AI-focused threat detection: prompt injection, data exfiltration, model abuse, and anomalous AI usage patterns.
              </p>
            </div>
          </div>
          <button
            onClick={refresh}
            disabled={loading}
            className="p-1.5 rounded-lg text-slate-400 hover:text-slate-600 hover:bg-slate-100 transition-colors"
            title="Refresh findings"
          >
            <Icon name={loading ? 'spinner' : 'arrow-path'} className={`w-4 h-4 ${loading ? 'animate-spin' : ''}`} />
          </button>
        </div>

        {/* Severity counts */}
        <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 mt-4">
          {(['CRITICAL', 'HIGH', 'MEDIUM', 'LOW'] as const).map((severity) => {
            const count = summary[severity.toLowerCase() as 'critical' | 'high' | 'medium' | 'low'];
            const styles = GUARDDUTY_SEVERITY_STYLES[severity];
            return (
              <div key={severity} className={`rounded-lg p-2 border ${styles.border} ${styles.bg}`}>
                <div className={`text-lg font-bold ${styles.text}`}>
                  {countsAreMeasured ? count : <Unmeasured reason={countUnmeasuredReason} />}
                </div>
                <div className={`text-[10px] font-medium ${styles.text} opacity-80`}>{severity}</div>
              </div>
            );
          })}
        </div>

        {/* The four tiles above come from `by_severity`, which sums to
            `total - severityUnknown`. Findings GuardDuty did not band are inside the card's
            total and inside none of the tiles, so a reader adding the four would come up
            short with nothing on screen to explain the gap. Stated here, in neutral slate,
            and only when the read is measured — an unmeasured read has no gap to report. */}
        {countsAreMeasured && summary.severityUnknown > 0 && (
          <div className="flex items-start gap-2 mt-2 px-2 py-1.5 rounded-lg bg-slate-50 border border-slate-200">
            <Icon name="minus-circle" className="w-3.5 h-3.5 text-slate-400 flex-shrink-0 mt-px" />
            <span className="text-[10px] text-slate-500 leading-relaxed">
              {summary.severityUnknown} further finding{summary.severityUnknown === 1 ? '' : 's'} declared no
              severity and {summary.severityUnknown === 1 ? 'is' : 'are'} in none of the four bands above.
              Counted in the total, deliberately not banded as Low.
            </span>
          </div>
        )}

        {/* Category breakdown (compact) */}
        {hasFindings && (
          <div className="flex flex-wrap gap-1.5 mt-3">
            {Object.entries(summary.byCategory).map(([category, count]) => {
              const meta = CATEGORY_LABELS[category] || { label: category, icon: 'exclamation-circle' };
              return (
                <span key={category} className="inline-flex items-center gap-1 text-[10px] px-2 py-1 rounded-lg bg-slate-50 text-slate-600 border border-slate-100">
                  <Icon name={meta.icon as any} className="w-3 h-3" />
                  {meta.label}: {count}
                </span>
              );
            })}
          </div>
        )}
      </div>

      {/* Recent findings list */}
      {hasFindings && (
        <div className="p-3">
          <button
            onClick={() => setExpanded(!expanded)}
            className="w-full flex items-center justify-between px-2 py-1.5 text-[11px] font-medium text-slate-600 hover:text-slate-800 transition-colors"
          >
            <span>Recent AI Threat Findings ({findings.length})</span>
            <Icon name={expanded ? 'chevron-up' : 'chevron-down'} className="w-4 h-4" />
          </button>

          {expanded && (
            <div className="space-y-2 mt-2">
              {findings.slice(0, 5).map((finding) => {
                const styles = guardDutySeverityStyle(finding.severity);
                const categoryMeta = CATEGORY_LABELS[finding.ai_category] || { label: finding.ai_category, icon: 'exclamation-circle' };
                return (
                  <div key={finding.id} className={`border-l-2 ${styles.border} bg-slate-50/50 rounded-r-lg p-3`}>
                    <div className="flex items-start justify-between gap-2">
                      <div className="flex-1 min-w-0">
                        <div className="flex items-center gap-2 flex-wrap">
                          <span
                            className={`text-[9px] font-semibold px-1.5 py-0.5 rounded border ${styles.bg} ${styles.text} ${
                              finding.severity == null ? `${styles.border} border-dashed` : 'border-transparent'
                            }`}
                            title={finding.severity == null ? 'GuardDuty returned this finding with no severity, so it carries no band. Still counted in the total above.' : undefined}
                          >
                            {finding.severity ?? GUARDDUTY_NO_SEVERITY_LABEL}
                          </span>
                          <span className="text-[10px] text-slate-400">{formatRelativeTime(finding.created_at)}</span>
                        </div>
                        <div className="text-xs font-medium text-slate-800 mt-1 line-clamp-1">{finding.title}</div>
                        <div className="text-[10px] text-slate-500 mt-0.5 line-clamp-2">{finding.description}</div>
                        <div className="flex items-center gap-3 mt-2 text-[10px] text-slate-400">
                          <span className="flex items-center gap-1">
                            <Icon name={categoryMeta.icon as any} className="w-3 h-3" />
                            {categoryMeta.label}
                          </span>
                          <span>{finding.service}</span>
                          <span>{finding.region}</span>
                          <span className="text-slate-300">|</span>
                          {/* `{finding.confidence}%` printed a bare "%" once the backend
                              stopped substituting a literal 50 for an absent Confidence.
                              An absent confidence is named, not rendered as a stray unit. */}
                          <span>
                            Confidence: {typeof finding.confidence === 'number'
                              ? `${finding.confidence}%`
                              : <Unmeasured reason="GuardDuty supplied no confidence for this finding" />}
                          </span>
                        </div>
                      </div>
                      {finding.investigate_url && (
                        <a
                          href={finding.investigate_url}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="flex-shrink-0 px-2 py-1 text-[10px] font-medium text-indigo-600 hover:text-indigo-700 bg-indigo-50 hover:bg-indigo-100 rounded transition-colors"
                        >
                          Investigate
                        </a>
                      )}
                    </div>
                  </div>
                );
              })}

              {findings.length > 5 && (
                <div className="text-center text-[11px] text-slate-400 py-2">
                  + {findings.length - 5} more findings
                </div>
              )}
            </div>
          )}
        </div>
      )}

      {/* Empty state. Two different empty states, because "we looked and found
          nothing" and "we could not look" are not the same claim. The green shield
          and "GuardDuty AI Protection is monitoring" used to render on both. */}
      {!hasFindings && !loading && (
        <div className="p-5 text-center">
          {isLive ? (
            <>
              <Icon name="shield-check" className="w-8 h-8 text-emerald-400 mx-auto mb-2" />
              <div className="text-sm font-medium text-slate-600">No AI Threat Findings</div>
              <div className="text-[11px] text-slate-400 mt-1">
                GuardDuty returned no AI-related findings for this account.
              </div>
            </>
          ) : (
            <>
              <Icon name="information-circle" className="w-8 h-8 text-slate-300 mx-auto mb-2" />
              <div className="text-sm font-medium text-slate-600">No GuardDuty reading</div>
              <div className="text-[11px] text-slate-400 mt-1">
                Nothing was measured, so this is not an all-clear. Enable a GuardDuty
                detector in this region and grant <span className="font-mono">guardduty:ListFindings</span>.
              </div>
            </>
          )}
        </div>
      )}

      {/* Error state */}
      {error && (
        <div className="p-3 mx-5 mb-5 bg-rose-50 rounded-lg border border-rose-200">
          <div className="text-[11px] text-rose-700">{error}</div>
        </div>
      )}

      {/* Footer link */}
      <div className="px-5 py-3 bg-slate-50/50 border-t border-slate-100 rounded-b-xl">
        <div className="flex items-center justify-between">
          <div className="text-[10px] text-slate-400">
            Detects threats targeting: Bedrock, SageMaker, AI agents, and ML workloads
          </div>
          <a
            href="https://console.aws.amazon.com/guardduty/home"
            target="_blank"
            rel="noopener noreferrer"
            className="text-[10px] font-medium text-indigo-600 hover:text-indigo-700 flex items-center gap-1"
          >
            Open GuardDuty Console
            <Icon name="arrow-top-right-on-square" className="w-3 h-3" />
          </a>
        </div>
      </div>
    </div>
  );
}

// ─────────────────────────── Security Hub Discovery Card ───────────────────────────

const ASSET_TYPE_ICONS: Record<AIAssetType, IconName> = {
  'bedrock-model': 'cube',
  'bedrock-agent': 'cpu-chip',
  'bedrock-guardrail': 'shield-check',
  'bedrock-knowledge-base': 'book-open',
  'sagemaker-endpoint': 'server-stack',
  'sagemaker-model': 'circle-stack',
};

const ASSET_TYPE_LABELS: Record<AIAssetType, string> = {
  'bedrock-model': 'Bedrock Models',
  'bedrock-agent': 'Agents',
  'bedrock-guardrail': 'Guardrails',
  'bedrock-knowledge-base': 'Knowledge Bases',
  'sagemaker-endpoint': 'SageMaker Endpoints',
  'sagemaker-model': 'SageMaker Models',
};

const RISK_STYLES: Record<'critical' | 'high' | 'medium' | 'low', { bg: string; text: string; border: string }> = {
  critical: { bg: 'bg-rose-100', text: 'text-rose-700', border: 'border-rose-200' },
  high: { bg: 'bg-orange-100', text: 'text-orange-700', border: 'border-orange-200' },
  medium: { bg: 'bg-amber-100', text: 'text-amber-700', border: 'border-amber-200' },
  low: { bg: 'bg-slate-100', text: 'text-slate-600', border: 'border-slate-200' },
};

function SecurityHubDiscoveryCard() {
  const {
    discoveredAssets,
    summary,
    loading,
    isLive,
    refresh,
  } = useSecurityHubAIInventory(60_000);

  const [expanded, setExpanded] = useState(false);
  const [registeringIds, setRegisteringIds] = useState<Set<string>>(new Set());

  // Derive values from hook results
  const assets = discoveredAssets ?? [];
  const unregisteredAssets = assets.filter(a => a.registrationStatus === 'unregistered');
  const byType = (Object.entries(summary?.byType ?? {}) as [AIAssetType, number][])
    .filter(([, total]) => total > 0)
    .map(([type, total]) => ({
      type,
      total,
      icon: ASSET_TYPE_ICONS[type],
      label: ASSET_TYPE_LABELS[type],
      unregistered: unregisteredAssets.filter(a => a.type === type).length,
    }));
  const totalDiscovered = summary?.total ?? 0;
  const unregisteredCount = summary?.unregisteredCount ?? 0;
  const registeredCount = summary?.registeredCount ?? 0;
  const criticalRiskCount = assets.filter(a => a.highestSeverity === 'CRITICAL').length;
  const highRiskCount = assets.filter(a => a.highestSeverity === 'HIGH').length;

  const hasUnregistered = unregisteredCount > 0;
  const hasCriticalOrHigh = criticalRiskCount > 0 || highRiskCount > 0;

  // Handle register action (mock - would integrate with agent registry)
  const handleRegister = (asset: SecurityHubAIAsset) => {
    setRegisteringIds(prev => new Set(prev).add(asset.id));
    // Simulate registration - in real implementation this would call the agent registry API
    setTimeout(() => {
      setRegisteringIds(prev => {
        const next = new Set(prev);
        next.delete(asset.id);
        return next;
      });
      // Show success feedback - the asset would be moved to registered in real implementation
    }, 1500);
  };

  return (
    <div className={`bg-white/80 backdrop-blur-sm rounded-xl border shadow-sm mb-6 ${
      hasCriticalOrHigh && hasUnregistered ? 'border-amber-200' : 'border-slate-200/60'
    }`}>
      {/* Header */}
      <div className="p-5 border-b border-slate-100">
        <div className="flex items-start justify-between">
          <div className="flex items-start gap-3">
            <div className={`w-10 h-10 rounded-lg flex items-center justify-center flex-shrink-0 ${
              hasCriticalOrHigh && hasUnregistered ? 'bg-amber-100' : 'bg-blue-100'
            }`}>
              <Icon name="rectangle-stack" className={`w-5 h-5 ${
                hasCriticalOrHigh && hasUnregistered ? 'text-amber-600' : 'text-blue-600'
              }`} />
            </div>
            <div>
              <div className="flex items-center gap-2">
                <span className="text-sm font-semibold text-slate-900">Security Hub AI Discovery</span>
                {isLive ? (
                  <LiveDataBadge source="Security Hub" detail="Live AI asset discovery from AWS Security Hub" />
                ) : (
                  <MockDataBadge integration="Enable Security Hub for live AI asset discovery" />
                )}
              </div>
              <p className="text-[11px] text-slate-500 mt-0.5">
                Discover AI assets (Bedrock models, agents, guardrails, knowledge bases, SageMaker endpoints) and identify unregistered shadow AI.
              </p>
            </div>
          </div>
          <button
            onClick={refresh}
            disabled={loading}
            className="p-1.5 rounded-lg text-slate-400 hover:text-slate-600 hover:bg-slate-100 transition-colors"
            title="Refresh discovery"
          >
            <Icon name={loading ? 'spinner' : 'arrow-path'} className={`w-4 h-4 ${loading ? 'animate-spin' : ''}`} />
          </button>
        </div>

        {/* Summary stats */}
        <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 mt-4">
          <div className="rounded-lg p-2 border border-slate-200 bg-slate-50">
            <div className="text-lg font-bold text-slate-800">{totalDiscovered}</div>
            <div className="text-[10px] font-medium text-slate-500">DISCOVERED</div>
          </div>
          <div className={`rounded-lg p-2 border ${hasUnregistered ? 'border-amber-200 bg-amber-50' : 'border-emerald-200 bg-emerald-50'}`}>
            <div className={`text-lg font-bold ${hasUnregistered ? 'text-amber-700' : 'text-emerald-700'}`}>{unregisteredCount}</div>
            <div className={`text-[10px] font-medium ${hasUnregistered ? 'text-amber-600' : 'text-emerald-600'}`}>UNREGISTERED</div>
          </div>
          <div className="rounded-lg p-2 border border-emerald-200 bg-emerald-50">
            <div className="text-lg font-bold text-emerald-700">{registeredCount}</div>
            <div className="text-[10px] font-medium text-emerald-600">REGISTERED</div>
          </div>
          <div className={`rounded-lg p-2 border ${criticalRiskCount > 0 ? 'border-rose-200 bg-rose-50' : highRiskCount > 0 ? 'border-orange-200 bg-orange-50' : 'border-slate-200 bg-slate-50'}`}>
            <div className={`text-lg font-bold ${criticalRiskCount > 0 ? 'text-rose-700' : highRiskCount > 0 ? 'text-orange-700' : 'text-slate-600'}`}>
              {criticalRiskCount + highRiskCount}
            </div>
            <div className={`text-[10px] font-medium ${criticalRiskCount > 0 ? 'text-rose-600' : highRiskCount > 0 ? 'text-orange-600' : 'text-slate-500'}`}>HIGH RISK</div>
          </div>
        </div>

        {/* Type breakdown */}
        {byType.length > 0 && (
          <div className="flex flex-wrap gap-1.5 mt-3">
            {byType.map((typeInfo) => (
              <span key={typeInfo.type} className="inline-flex items-center gap-1 text-[10px] px-2 py-1 rounded-lg bg-slate-50 text-slate-600 border border-slate-100">
                <Icon name={typeInfo.icon} className="w-3 h-3" />
                {typeInfo.label}: {typeInfo.total}
                {typeInfo.unregistered > 0 && (
                  <span className="text-amber-600">({typeInfo.unregistered} shadow)</span>
                )}
              </span>
            ))}
          </div>
        )}
      </div>

      {/* Unregistered assets list */}
      {hasUnregistered && (
        <div className="p-3">
          <button
            onClick={() => setExpanded(!expanded)}
            className="w-full flex items-center justify-between px-2 py-1.5 text-[11px] font-medium text-slate-600 hover:text-slate-800 transition-colors"
          >
            <span>Unregistered AI Assets ({unregisteredCount}) - Potential Shadow AI</span>
            <Icon name={expanded ? 'chevron-up' : 'chevron-down'} className="w-4 h-4" />
          </button>

          {expanded && (
            <div className="space-y-2 mt-2">
              {unregisteredAssets.slice(0, 5).map((asset) => {
                // SecurityHubAIAsset exposes highestSeverity (CRITICAL/HIGH/MEDIUM/LOW/INFORMATIONAL),
                // not a pre-bucketed riskLevel — normalize to the 4 risk buckets, defaulting to low.
                const sev = (asset.highestSeverity ?? 'LOW').toLowerCase();
                const risk = (['critical', 'high', 'medium', 'low'].includes(sev) ? sev : 'low') as 'critical' | 'high' | 'medium' | 'low';
                const riskStyles = RISK_STYLES[risk];
                const isRegistering = registeringIds.has(asset.id);
                return (
                  <div key={asset.id} className={`border-l-2 ${riskStyles.border} bg-slate-50/50 rounded-r-lg p-3`}>
                    <div className="flex items-start justify-between gap-2">
                      <div className="flex-1 min-w-0">
                        <div className="flex items-center gap-2 flex-wrap">
                          <Icon name={ASSET_TYPE_ICONS[asset.type]} className="w-4 h-4 text-slate-500" />
                          <span className="text-xs font-medium text-slate-800 truncate">{asset.name}</span>
                          <span className={`text-[9px] font-semibold px-1.5 py-0.5 rounded ${riskStyles.bg} ${riskStyles.text}`}>
                            {risk.toUpperCase()}
                          </span>
                          <span className="text-[10px] text-slate-400">{formatRelativeTime(asset.lastSeen)}</span>
                        </div>
                        <div className="text-[10px] text-slate-500 mt-1 truncate">{asset.arn}</div>
                        <div className="flex items-center gap-3 mt-1.5 text-[10px] text-slate-400">
                          <span>{ASSET_TYPE_LABELS[asset.type]}</span>
                          <span>{asset.region}</span>
                          {asset.findingsCount > 0 && (
                            <span className="text-amber-600">{asset.findingsCount} finding{asset.findingsCount !== 1 ? 's' : ''}</span>
                          )}
                        </div>
                      </div>
                      <div className="flex items-center gap-2 flex-shrink-0">
                        <button
                          onClick={() => handleRegister(asset)}
                          disabled={isRegistering}
                          className={`px-2.5 py-1 text-[10px] font-medium rounded transition-colors ${
                            isRegistering
                              ? 'bg-slate-100 text-slate-400 cursor-not-allowed'
                              : 'text-white bg-blue-600 hover:bg-blue-700'
                          }`}
                        >
                          {isRegistering ? (
                            <span className="flex items-center gap-1">
                              <Icon name="spinner" className="w-3 h-3 animate-spin" />
                              Registering
                            </span>
                          ) : (
                            'Register'
                          )}
                        </button>
                        {/* SecurityHubAIAsset has no consoleUrl field — deep-link to the region's AWS console home. */}
                        <a
                          href={`https://${asset.region}.console.aws.amazon.com/`}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="p-1 rounded text-slate-400 hover:text-slate-600 hover:bg-slate-100 transition-colors"
                          title="View in AWS Console"
                        >
                          <Icon name="arrow-top-right-on-square" className="w-3.5 h-3.5" />
                        </a>
                      </div>
                    </div>
                  </div>
                );
              })}

              {unregisteredAssets.length > 5 && (
                <div className="text-center text-[11px] text-slate-400 py-2">
                  + {unregisteredAssets.length - 5} more unregistered assets
                </div>
              )}
            </div>
          )}
        </div>
      )}

      {/* Empty state for unregistered */}
      {!hasUnregistered && !loading && (
        <div className="p-5 text-center">
          <Icon name="check-circle" className="w-8 h-8 text-emerald-400 mx-auto mb-2" />
          <div className="text-sm font-medium text-slate-600">All AI Assets Registered</div>
          <div className="text-[11px] text-slate-400 mt-1">
            No unregistered AI assets detected in Security Hub
          </div>
        </div>
      )}

      {/* Footer link */}
      <div className="px-5 py-3 bg-slate-50/50 border-t border-slate-100 rounded-b-xl">
        <div className="flex items-center justify-between">
          <div className="text-[10px] text-slate-400">
            Discovers: Bedrock Models, Agents, Guardrails, Knowledge Bases, SageMaker Endpoints
          </div>
          <a
            href="https://console.aws.amazon.com/securityhub/home"
            target="_blank"
            rel="noopener noreferrer"
            className="text-[10px] font-medium text-blue-600 hover:text-blue-700 flex items-center gap-1"
          >
            Open Security Hub Console
            <Icon name="arrow-top-right-on-square" className="w-3 h-3" />
          </a>
        </div>
      </div>
    </div>
  );
}

// ─────────────────────────── Live Model Invocation Volume Card ───────────────────────────

/** Shorten a Bedrock model id / ARN to a readable label (tail segment after the last "/"). */
function shortModelId(id: string): string {
  return id.includes('/') ? (id.split('/').pop() || id) : id;
}

const fmtNum = (n: number) => n.toLocaleString();

/**
 * Real Bedrock per-model invocation & token telemetry from
 * /govern/models/invocations (CloudWatch Logs Insights). Replaces the flat
 * ~1K-tokens / $0.01-per-call estimate with actual per-model token totals and
 * invocation counts, so shadow-AI volume is grounded in observed usage rather
 * than a synthetic per-call assumption.
 */
function LiveModelInvocationVolumeCard() {
  const [data, setData] = useState<AwsInvocationAggregatesResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [reloadKey, setReloadKey] = useState(0);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    governModelsApi.invocations(24)
      .then(d => { if (!cancelled) setData(d); })
      .catch(() => { if (!cancelled) setData(null); })
      .finally(() => { if (!cancelled) setLoading(false); });
    return () => { cancelled = true; };
  }, [reloadKey]);

  const live = !!data?.live;
  const perModel = data?.per_model ?? [];
  const hasRows = perModel.length > 0;
  const windowHours = data?.window_hours ?? 24;

  return (
    <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 shadow-sm mb-6">
      {/* Header */}
      <div className="p-5 border-b border-slate-100">
        <div className="flex items-start justify-between">
          <div className="flex items-start gap-3">
            <div className="w-10 h-10 rounded-lg bg-indigo-100 flex items-center justify-center flex-shrink-0">
              <Icon name="chart-bar-square" className="w-5 h-5 text-indigo-600" />
            </div>
            <div>
              <div className="flex items-center gap-2">
                <span className="text-sm font-semibold text-slate-900">Model Invocation Volume</span>
                <LiveDataBadge
                  live={live}
                  source="CloudWatch Logs Insights"
                  detail="Real Bedrock per-model invocation counts and token totals from /aws/bedrock/model-invocations"
                />
              </div>
              <p className="text-[11px] text-slate-500 mt-0.5">
                Actual per-model invocation counts and input/output token totals over the last {windowHours}h — real usage, not a flat per-call estimate.
              </p>
            </div>
          </div>
          <button
            onClick={() => setReloadKey(k => k + 1)}
            disabled={loading}
            className="p-1.5 rounded-lg text-slate-400 hover:text-slate-600 hover:bg-slate-100 transition-colors"
            title="Refresh invocation telemetry"
          >
            <Icon name={loading ? 'spinner' : 'arrow-path'} className={`w-4 h-4 ${loading ? 'animate-spin' : ''}`} />
          </button>
        </div>

        {/* Totals strip — real aggregates, only meaningful when live */}
        {live && data && (
          <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 mt-4">
            <div className="rounded-lg p-2 border border-slate-200 bg-slate-50">
              <div className="text-lg font-bold text-slate-800 tabular-nums">{fmtNum(data.total_invocations)}</div>
              <div className="text-[10px] font-medium text-slate-500">INVOCATIONS</div>
            </div>
            <div className="rounded-lg p-2 border border-indigo-200 bg-indigo-50">
              <div className="text-lg font-bold text-indigo-700 tabular-nums">{fmtNum(data.total_tokens)}</div>
              <div className="text-[10px] font-medium text-indigo-600">TOKENS ({fmtNum(data.total_input_tokens)} in / {fmtNum(data.total_output_tokens)} out)</div>
            </div>
            <div className="rounded-lg p-2 border border-slate-200 bg-slate-50">
              <div className="text-lg font-bold text-slate-800 tabular-nums">{perModel.length}</div>
              <div className="text-[10px] font-medium text-slate-500">MODELS</div>
            </div>
            {/* `null` is UNMEASURED, and this tile is the reason it has to be: the count
                is parsed from `stopReason` inside the invocation record's output body,
                which Bedrock omits entirely when invocation logging has text data
                delivery off. The surrounding panel stays live off the top-level token
                and model fields, so a 0 here would read as a measured "no guardrail
                ever fired" on a feed that cannot see guardrails at all. */}
            <div className={`rounded-lg p-2 border ${(data.guardrail_intervention_count ?? 0) > 0 ? 'border-amber-200 bg-amber-50' : 'border-slate-200 bg-slate-50'}`}>
              <div className={`text-lg font-bold tabular-nums ${(data.guardrail_intervention_count ?? 0) > 0 ? 'text-amber-700' : 'text-slate-800'}`}>
                {data.guardrail_intervention_count != null ? fmtNum(data.guardrail_intervention_count) : '—'}
              </div>
              <div className={`text-[10px] font-medium ${(data.guardrail_intervention_count ?? 0) > 0 ? 'text-amber-600' : 'text-slate-500'}`}>
                {data.guardrail_intervention_count != null ? 'GUARDRAIL STOPS' : 'GUARDRAIL STOPS UNMEASURED'}
              </div>
            </div>
          </div>
        )}
      </div>

      {/* Per-model table / honest empty state */}
      {loading ? (
        <div className="h-24 flex items-center justify-center text-xs text-slate-400">Loading…</div>
      ) : live && hasRows ? (
        <div className="p-3 overflow-x-auto">
          <table className="w-full text-[12px]">
            <thead>
              <tr className="text-slate-400 text-[10px] uppercase tracking-wide text-left">
                <th scope="col" className="font-medium pb-2 pl-2">Model</th>
                <th scope="col" className="font-medium pb-2">Operation</th>
                <th scope="col" className="font-medium pb-2 text-right">Invocations</th>
                <th scope="col" className="font-medium pb-2 text-right">Input tok</th>
                <th scope="col" className="font-medium pb-2 text-right">Output tok</th>
                <th scope="col" className="font-medium pb-2 text-right pr-2">Total tok</th>
              </tr>
            </thead>
            <tbody>
              {perModel.map((m, i) => (
                <tr key={`${m.model_id}-${m.operation ?? ''}-${i}`} className={i > 0 ? 'border-t border-slate-100' : ''}>
                  <td className="py-2 pl-2 pr-2 font-medium text-slate-700 max-w-[280px] truncate" title={m.model_id}>
                    <span className="inline-flex items-center gap-1.5">
                      <Icon name="cube" className="w-3.5 h-3.5 text-slate-400 flex-shrink-0" />
                      {shortModelId(m.model_id)}
                    </span>
                  </td>
                  <td className="py-2 pr-2 text-slate-500">{m.operation ?? '—'}</td>
                  <td className="py-2 text-right tabular-nums text-slate-700">{fmtNum(m.invocations)}</td>
                  <td className="py-2 text-right tabular-nums text-slate-500">{fmtNum(m.input_tokens)}</td>
                  <td className="py-2 text-right tabular-nums text-slate-500">{fmtNum(m.output_tokens)}</td>
                  <td className="py-2 text-right tabular-nums text-slate-700 pr-2">{fmtNum(m.total_tokens)}</td>
                </tr>
              ))}
            </tbody>
          </table>
          {data?.note && (
            <div className="text-[10px] text-slate-400 mt-2 px-2">{data.note}</div>
          )}
        </div>
      ) : (
        <div className="p-5">
          <div className="flex items-start gap-2 text-[12px] text-slate-500 bg-slate-50 rounded-lg px-4 py-3">
            <Icon name={live ? 'shield-check' : 'signal'} className={`w-4 h-4 mt-0.5 flex-shrink-0 ${live ? 'text-emerald-500' : 'text-slate-400'}`} />
            <div>
              <div className="font-medium text-slate-600">
                {live ? 'No model invocations in the window' : 'Live invocation telemetry unavailable'}
              </div>
              <div className="text-[11px] mt-0.5">
                {data?.note ?? 'Real Bedrock per-model invocation counts and token totals will appear here once /aws/bedrock/model-invocations logging is enabled.'}
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

export default function ShadowAI() {
  const [severityFilter, setSeverityFilter] = useState<'all' | ShadowSeverity>('all');
  const [apiData, setApiData] = useState<ShadowAiDetection | null>(null);
  // Honesty triple for shadow-AI detection specifically (NOT the envelope's):
  // whether detection actually measured, what measured it, and what it could not.
  const [isLive, setIsLive] = useState(false);
  const [apiSource, setApiSource] = useState<string>('');
  const [apiNote, setApiNote] = useState<string | null>(null);
  // Only the setter is used (fetch lifecycle); the value itself is not read in render.
  const [, setLoading] = useState(true);

  // Track mounted state for safe async updates
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);

  // Fetch shadow AI data from API
  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    governDeveloperAiApi.usage()
      .then(response => {
        const shadow = response.shadow_ai;
        if (!cancelled && shadow) {
          setApiData(shadow);
          // Gate the Live badge on the shadow-AI block's OWN live flag — not on the
          // envelope's, and not on "the fetch succeeded". A 200 whose detection
          // degraded must not render a green Live pill over the asset list.
          setIsLive(shadow.live);
          setApiSource(shadow.source || response.source);
          setApiNote(shadow.note ?? null);
        }
      })
      .catch(() => {
        // API unavailable — will use mock data as fallback
        if (!cancelled) {
          setApiData(null);
          setIsLive(false);
          setApiNote(null);
        }
      })
      .finally(() => { if (!cancelled) setLoading(false); });
    return () => { cancelled = true; };
  }, []);

  // User dispositions (Onboard → onboarding, Block → blocked) persisted across sessions,
  // keyed by asset id and layered over the detected baseline.
  const [dispositions, setDispositions] = useState<Record<string, ShadowStatus>>(() => {
    try {
      return JSON.parse(localStorage.getItem(STORAGE_KEY) || '{}');
    } catch {
      return {};
    }
  });
  const [toast, setToast] = useState<{ message: string; tone: 'success' | 'info' } | null>(null);

  const setDisposition = (id: string, status: ShadowStatus, message: string) => {
    setDispositions(prev => {
      const next = { ...prev, [id]: status };
      try { localStorage.setItem(STORAGE_KEY, JSON.stringify(next)); } catch { /* non-fatal */ }
      return next;
    });
    setToast({ message, tone: status === 'blocked' ? 'info' : 'success' });
    setTimeout(() => {
      if (mountedRef.current) {
        setToast(null);
      }
    }, 3200);
  };

  // Base assets — trust the live API whenever it responded (live === true), even if
  // it reports ZERO findings. A clean live result is a legitimate "no shadow AI"
  // state, NOT a reason to fall back to mock. Only use the illustrative SHADOW_ASSETS
  // when there is no live signal at all.
  const baseAssets = useMemo<ShadowAssetRow[]>(() => {
    if (isLive && apiData) {
      return mapApiToAssets(apiData);
    }
    return SHADOW_ASSETS;
  }, [isLive, apiData]);

  // Shadow-cost honesty. `shadow_cost_estimate` is a sum over only the models
  // whose per-model cost could actually be measured — rows with `cost === null`
  // are silently absent from it, so the figure is a FLOOR, not a total. Count the
  // exclusions here so the UI can disclose them instead of presenting a partial
  // sum as though it were complete. Same for identities with unmeasured tokens.
  const costExclusions = useMemo(() => {
    const models = apiData?.unapproved_models ?? [];
    const users = apiData?.unapproved_users ?? [];
    const unmeasuredCostModels = models.filter(m => m.cost == null).length;
    return {
      unmeasuredCostModels,
      unmeasuredTokenUsers: users.filter(u => u.tokens == null).length,
      // Every detected model unmeasured => the total is not a floor, it is unknown.
      allCostUnmeasured: models.length > 0 && unmeasuredCostModels === models.length,
    };
  }, [apiData]);

  /**
   * What the shadow-cost card is entitled to claim. Derived from `isLive` — the
   * shadow-AI block's OWN flag, which the backend defines as "token counts were actually
   * measured" — plus the exclusion counts above. The card below reads nothing else.
   */
  const costState = shadowCostState({
    live: isLive,
    data: apiData,
    allCostUnmeasured: costExclusions.allCostUnmeasured,
    unmeasuredCostModels: costExclusions.unmeasuredCostModels,
  });

  // Effective assets = baseline detections with any user disposition applied.
  const assets = useMemo(
    () => baseAssets.map(a => (dispositions[a.id] ? { ...a, status: dispositions[a.id] } : a)),
    [baseAssets, dispositions],
  );

  const filtered = useMemo(() => assets.filter(a =>
    severityFilter === 'all' || a.severity === severityFilter
  ), [assets, severityFilter]);

  // Are the asset-derived KPIs measured? This is the SAME condition `baseAssets`
  // uses to choose between the API payload and the SHADOW_ASSETS fixture, read
  // here rather than restated, so the badge can never disagree with the data it
  // labels. `isLive` is the shadow-AI block's own flag, not the envelope's.
  const assetsAreLive = isLive && apiData != null;

  // KPIs — recompute from effective state so dispositions move the numbers.
  const totalShadow = assets.length;
  const critical = assets.filter(a => a.severity === 'critical').length;
  const unresolved = assets.filter(a => a.status === 'detected' || a.status === 'investigating').length;
  const inOnboarding = assets.filter(a => a.status === 'onboarding').length;

  // Coverage rollup — onboarded/blocked assets are no longer "shadow", so coverage rises.
  const resolvedByType = useMemo(() => {
    const counts: Partial<Record<ShadowAssetType | 'user', number>> = {};
    assets.forEach(a => {
      if (a.status === 'onboarding' || a.status === 'remediated' || a.status === 'blocked') {
        counts[a.type] = (counts[a.type] ?? 0) + 1;
      }
    });
    return counts;
  }, [assets]);

  const coverageRows = useMemo(() => SHADOW_COVERAGE.map(c => {
    const resolved = Math.min(resolvedByType[c.type] ?? 0, c.shadow);
    return { ...c, governed: c.governed + resolved, shadow: c.shadow - resolved };
  }), [resolvedByType]);

  const totalGoverned = coverageRows.reduce((s, c) => s + c.governed, 0);
  const totalDiscovered = coverageRows.reduce((s, c) => s + c.governed + c.shadow, 0);
  const coveragePct = Math.round((totalGoverned / totalDiscovered) * 100);

  return (
    <div className="min-h-[calc(100vh-4rem)] relative">
      <div className="relative max-w-7xl mx-auto px-6 py-10">
        <Link to="/govern" className="text-sm text-slate-400 hover:text-slate-600 transition-colors font-medium">
          ← Govern
        </Link>

        {/* Hero Card */}
        <div className="mt-3 mb-6 bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 shadow-sm p-5">
          <div className="flex items-start justify-between">
            <div className="flex items-start gap-4">
              <div className="w-12 h-12 rounded-xl bg-rose-100 flex items-center justify-center flex-shrink-0">
                <svg className="w-6 h-6 text-rose-600" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                  <path strokeLinecap="round" strokeLinejoin="round" d="M3.98 8.223A10.477 10.477 0 001.934 12C3.226 16.338 7.244 19.5 12 19.5c.993 0 1.953-.138 2.863-.395M6.228 6.228A10.45 10.45 0 0112 4.5c4.756 0 8.773 3.162 10.065 7.498a10.523 10.523 0 01-4.293 5.774M6.228 6.228L3 3m3.228 3.228l3.65 3.65m7.894 7.894L21 21m-3.228-3.228l-3.65-3.65m0 0a3 3 0 10-4.243-4.243m4.242 4.242L9.88 9.88" />
                </svg>
              </div>
              <div>
                <div className="flex items-center gap-3">
                  <h1 className="text-2xl font-semibold text-slate-900 tracking-tight">Shadow AI Detection</h1>
                  {/* Gated on shadow_ai.live. The explicit ternary is kept (rather than
                      LiveDataBadge live={isLive}) so the non-live branch can carry a
                      specific integration message instead of just the source name. */}
                  {isLive ? (
                    <LiveDataBadge
                      source={apiSource || 'Developer AI API'}
                      detail={`Live shadow AI detection measured from ${apiSource || 'the Developer AI API'}`}
                    />
                  ) : (
                    <MockDataBadge integration="Live CloudTrail AI-caller signal below; asset list & coverage illustrative" />
                  )}
                </div>
                <p className="text-slate-500 mt-1 max-w-2xl text-sm">
                  Discover ungoverned AI assets before they become incidents. Track governed-vs-shadow coverage and route discovered assets onto the governed path.
                </p>
                {/* What detection could NOT measure, straight from the backend's note. */}
                {apiNote && (
                  <div className="flex items-start gap-1.5 text-[11px] text-slate-400 mt-1.5 max-w-2xl">
                    <Icon name="information-circle" className="w-3.5 h-3.5 mt-px flex-shrink-0" />
                    <span>{apiNote}</span>
                  </div>
                )}
              </div>
            </div>
            <div className="flex items-center gap-3 flex-shrink-0">
              <Link to="/govern/prompt-governance" className="text-xs text-violet-600 hover:text-violet-700 font-medium">
                Prompt Governance →
              </Link>
              <Link to="/govern/agents" className="text-xs text-blue-600 hover:text-blue-700 font-medium">
                Agent Registry →
              </Link>
            </div>
          </div>
        </div>

        {/* Unified Guide — How to Use + Make Live in AWS */}
        <UnifiedGuide {...SHADOW_AI_GUIDE} />

        {/* Prompt Governance Quick Link */}
        <Link
          to="/govern/prompt-governance"
          className="block mb-6 bg-gradient-to-r from-violet-50 to-purple-50 rounded-xl border border-violet-200 p-4 hover:border-violet-300 transition-colors"
        >
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-3">
              <div className="w-10 h-10 rounded-lg bg-violet-100 flex items-center justify-center">
                <svg className="w-5 h-5 text-violet-600" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                  <path strokeLinecap="round" strokeLinejoin="round" d="M9 12h3.75M9 15h3.75M9 18h3.75m3 .75H18a2.25 2.25 0 002.25-2.25V6.108c0-1.135-.845-2.098-1.976-2.192a48.424 48.424 0 00-1.123-.08m-5.801 0c-.065.21-.1.433-.1.664 0 .414.336.75.75.75h4.5a.75.75 0 00.75-.75 2.25 2.25 0 00-.1-.664m-5.8 0A2.251 2.251 0 0113.5 2.25H15c1.012 0 1.867.668 2.15 1.586m-5.8 0c-.376.023-.75.05-1.124.08C9.095 4.01 8.25 4.973 8.25 6.108V8.25m0 0H4.875c-.621 0-1.125.504-1.125 1.125v11.25c0 .621.504 1.125 1.125 1.125h9.75c.621 0 1.125-.504 1.125-1.125V9.375c0-.621-.504-1.125-1.125-1.125H8.25zM6.75 12h.008v.008H6.75V12zm0 3h.008v.008H6.75V15zm0 3h.008v.008H6.75V18z" />
                </svg>
              </div>
              <div>
                <div className="text-sm font-semibold text-violet-800">Prompt Governance</div>
                <div className="text-xs text-violet-600">Analyze prompts for PII, secrets, policy violations, grounding, and reasoning traces</div>
              </div>
            </div>
            <div className="flex items-center gap-2">
              <svg className="w-4 h-4 text-violet-400" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                <path strokeLinecap="round" strokeLinejoin="round" d="M9 5l7 7-7 7" />
              </svg>
            </div>
          </div>
        </Link>

        {/* KPIs.
         *
         * The four asset-derived tiles used to be hardcoded `mock: false`, which
         * rendered no badge at all — four of the largest numbers on the page,
         * unattributed, sitting directly above a row of Demo-badged cards. The
         * implied reading was "the badged cards are seeded, these are real." They
         * are in fact conditionally live: measured when the shadow-AI block reports
         * its own `live: true`, and the SHADOW_ASSETS fixture otherwise.
         *
         * Governance Coverage is `illustrative` unconditionally — it comes off the
         * SHADOW_COVERAGE rollup even when the asset list is live, so it does not
         * become measured just because the read succeeded. Keeping that as its own
         * flag rather than folding it into `live` is deliberate: a future wiring of
         * the Agent Registry should have to delete the flag, not flip a boolean.
         */}
        <div className="grid grid-cols-2 md:grid-cols-5 gap-3 mb-6">
          {[
            { label: 'Shadow Assets', value: totalShadow, sub: 'discovered ungoverned', tone: 'text-slate-900', live: assetsAreLive, illustrative: false },
            { label: 'Critical', value: critical, sub: 'immediate action', tone: critical > 0 ? 'text-rose-600' : 'text-emerald-600', live: assetsAreLive, illustrative: false },
            { label: 'Unresolved', value: unresolved, sub: 'detected / investigating', tone: unresolved > 0 ? 'text-amber-600' : 'text-emerald-600', live: assetsAreLive, illustrative: false },
            { label: 'In Onboarding', value: inOnboarding, sub: 'joining governed path', tone: 'text-blue-600', live: assetsAreLive, illustrative: false },
            { label: 'Governance Coverage', value: `${coveragePct}%`, sub: `${totalGoverned}/${totalDiscovered} assets`, tone: coveragePct >= 85 ? 'text-emerald-600' : 'text-amber-600', live: false, illustrative: true },
          ].map(k => (
            <div key={k.label} className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 p-4 shadow-sm">
              <div className="flex items-center gap-1.5">
                <div className="text-[11px] font-medium text-slate-500 uppercase tracking-wide">{k.label}</div>
                {k.illustrative ? (
                  <MockDataBadge integration="Coverage rollup is illustrative; wire governed counts to live Agent Registry data" />
                ) : k.live ? (
                  <LiveDataBadge
                    source={apiSource || 'Developer AI API'}
                    detail={`Measured shadow-AI detections from ${apiSource || 'the Developer AI API'}, adjusted by any dispositions you have applied on this page`}
                  />
                ) : (
                  <MockDataBadge integration="Illustrative asset list; enable CloudTrail AI-caller detection for measured counts" />
                )}
              </div>
              <div className={`text-2xl font-semibold mt-1 ${k.tone}`}>{k.value}</div>
              <div className="text-[11px] text-slate-400 mt-0.5">{k.sub}</div>
            </div>
          ))}
        </div>

        {/* GuardDuty AI Protection — AWS threat detection for AI workloads */}
        <GuardDutyAIProtectionCard />

        {/* Security Hub AI Discovery — discover AI assets and identify shadow AI */}
        <SecurityHubDiscoveryCard />

        {/* Shadow AI Cost Estimate — shown whenever the API returned shadow signal.
            Also renders when the cost total is 0 but events exist, so an all-unmeasured
            cost can say so instead of the whole card silently disappearing.

            EVERY DOLLAR ON THIS CARD IS GATED ON `shadowCostState`, which tests
            `shadow_ai.live` (the TOKEN read) and not the event count. See the long note
            on that function: `isLive` used to be captured and spent entirely on the
            badge, and on a token-read failure with an empty model list this card rendered
            "$0.00" at `text-2xl font-bold text-rose-700` under a Demo pill. */}
        {shadowCostCardRenders(apiData) && apiData && (
          <div className={`bg-gradient-to-r rounded-xl border p-4 mb-6 ${
            shadowCostIsPublishable(costState)
              ? 'from-rose-50 to-orange-50 border-rose-200'
              /* THE COLOUR GOES WITH THE NUMBER. Rose-on-orange is the alarm this card
                 raises about money being spent; over an unmeasured cost it is an alarm
                 about nothing, and it is read before any badge or sentence. */
              : 'from-slate-50 to-white border-slate-200'
          }`}>
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-3">
                <div className={`w-10 h-10 rounded-lg flex items-center justify-center ${
                  shadowCostIsPublishable(costState) ? 'bg-rose-100' : 'bg-slate-100'
                }`}>
                  <Icon
                    name="currency-dollar"
                    className={`w-5 h-5 ${shadowCostIsPublishable(costState) ? 'text-rose-600' : 'text-slate-400'}`}
                  />
                </div>
                <div>
                  <div className="flex items-center gap-2">
                    <div className={`text-sm font-semibold ${
                      shadowCostIsPublishable(costState) ? 'text-rose-800' : 'text-slate-700'
                    }`}>Estimated Shadow AI Cost</div>
                    {/* `live={isLive}` degrades to a Demo pill on a failed token read,
                        which is the right claim here: the server DID answer and DID say
                        it could not measure cost. The figure is withheld separately. */}
                    <LiveDataBadge
                      live={isLive}
                      source={apiSource || 'Developer AI API'}
                      detail="Measured shadow-AI cost from Bedrock invocation logs priced at published per-1K rates"
                    />
                  </div>
                  <div className={`text-xs ${shadowCostIsPublishable(costState) ? 'text-rose-600' : 'text-slate-600'}`}>
                    {costState === 'cost-unread' ? (
                      /* The event count SURVIVES: CloudTrail answered, and
                         `total_shadow_events` is its measurement. Only the dollars are
                         unknown, and the sentence says which of the two is which. */
                      <>Shadow-AI cost was not measured — {apiData.total_shadow_events.toLocaleString()} ungoverned events detected by CloudTrail</>
                    ) : costState === 'all-unmeasured' ? (
                      <>Cost could not be measured for any detected model — {apiData.total_shadow_events.toLocaleString()} events detected</>
                    ) : costState === 'floor' ? (
                      <>Ungoverned usage consuming at least {formatCostUsd(apiData.shadow_cost_estimate)} — {apiData.total_shadow_events.toLocaleString()} events detected</>
                    ) : (
                      <>Ungoverned usage consuming {formatCostUsd(apiData.shadow_cost_estimate)} — {apiData.total_shadow_events.toLocaleString()} events detected</>
                    )}
                  </div>
                  {/* THE SERVER'S OWN REASON, not a paraphrase. `note` is the only field
                      that names which read failed and why, and on this path the surface
                      had nothing else to offer. */}
                  {costState === 'cost-unread' && (
                    <div className="text-[11px] text-slate-500 mt-1">
                      {apiNote
                        ?? 'The Bedrock invocation-log token read did not answer, so no per-model '
                          + 'cost could be priced. No dollar figure is shown: an unpriced total is '
                          + 'unknown, not zero.'}
                    </div>
                  )}
                  {/* Disclose what the sum leaves out — an unmeasured row must not
                      vanish into a total that reads as complete. Only meaningful when a
                      total exists at all, hence the publishable conjunct: "excluded from
                      this total" is incoherent when there is no total. */}
                  {shadowCostIsPublishable(costState)
                    && (costExclusions.unmeasuredCostModels > 0 || costExclusions.unmeasuredTokenUsers > 0) && (
                    <div className="text-[11px] text-slate-500 mt-1">
                      Excluded from this total:{' '}
                      {costExclusions.unmeasuredCostModels > 0 && (
                        <>{costExclusions.unmeasuredCostModels} model{costExclusions.unmeasuredCostModels === 1 ? '' : 's'} with unmeasured cost</>
                      )}
                      {costExclusions.unmeasuredCostModels > 0 && costExclusions.unmeasuredTokenUsers > 0 && ', '}
                      {costExclusions.unmeasuredTokenUsers > 0 && (
                        <>{costExclusions.unmeasuredTokenUsers} {costExclusions.unmeasuredTokenUsers === 1 ? 'identity' : 'identities'} with unmeasured tokens</>
                      )}
                      . Unmeasured is not zero — the real figure is higher than shown.
                    </div>
                  )}
                </div>
              </div>
              <div className={`text-2xl font-bold ${
                shadowCostIsPublishable(costState) ? 'text-rose-700' : 'text-slate-400'
              }`}>
                {!shadowCostIsPublishable(costState) ? (
                  <Unmeasured
                    reason={costState === 'cost-unread' ? COST_READ_FAILED_REASON : COST_UNMEASURED_REASON}
                  />
                ) : (
                  <>
                    {costExclusions.unmeasuredCostModels > 0 && (
                      <span className="text-rose-400 mr-0.5" title="A floor, not a total: models with unmeasured cost are excluded from this sum.">≥</span>
                    )}
                    {formatCostUsd(apiData.shadow_cost_estimate)}
                  </>
                )}
              </div>
            </div>
          </div>
        )}

        {/* Coverage by type */}
        <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 p-5 shadow-sm mb-6">
          <div className="flex items-center gap-2 mb-1">
            <div className="text-sm font-semibold text-slate-900">Governed vs Shadow Coverage</div>
            <MockDataBadge integration="Coverage rollup is illustrative; wire governed counts to live Agent Registry data" />
          </div>
          <div className="text-[11px] text-slate-500 mb-4">
            Governed counts are an illustrative baseline — not yet sourced from the <Link to="/govern/agents" className="text-blue-600 hover:text-blue-700 font-medium">Agent Registry</Link>. Onboarding or blocking a discovered asset does move it onto the governed side here.
          </div>
          <div className="grid grid-cols-1 md:grid-cols-5 gap-4">
            {coverageRows.map(c => {
              const total = c.governed + c.shadow;
              const pct = Math.round((c.governed / total) * 100);
              return (
                <div key={c.type} className="border border-slate-100 rounded-lg p-3">
                  <div className="flex items-center justify-between mb-2">
                    <span className="text-xs font-medium text-slate-700">{c.label}</span>
                    <span className={`text-xs font-bold ${pct >= 85 ? 'text-emerald-600' : pct >= 60 ? 'text-amber-600' : 'text-rose-600'}`}>{pct}%</span>
                  </div>
                  <div className="h-2 bg-slate-100 rounded-full overflow-hidden flex">
                    <div className="h-full bg-emerald-500" style={{ width: `${pct}%` }} />
                    <div className="h-full bg-rose-400" style={{ width: `${100 - pct}%` }} />
                  </div>
                  <div className="flex justify-between text-[10px] mt-1.5">
                    <span className="text-emerald-600">{c.governed} governed</span>
                    <span className="text-rose-500">{c.shadow} shadow</span>
                  </div>
                </div>
              );
            })}
          </div>
        </div>

        {/* How detection works — explainer */}
        <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 p-5 shadow-sm mb-6">
          <div className="flex items-center gap-2 mb-1">
            <span className="text-sm font-semibold text-slate-900">How Detection Works in AWS</span>
            <span className="text-[9px] px-1.5 py-0.5 rounded bg-blue-100 text-blue-700 font-medium">AWS-NATIVE PIPELINE</span>
          </div>
          <div className="text-[11px] text-slate-500 mb-4">
            Discovery is a data pipeline, not magic: AWS logs and scanners emit signals → EventBridge correlates them against the Agent Registry → unmatched assets surface here as findings.
          </div>
          <div className="flex items-center gap-2 flex-wrap text-[11px]">
            {[
              { label: 'CloudTrail · VPC Flow · Macie · Config', tone: 'bg-indigo-50 text-indigo-700 border-indigo-200' },
              { label: 'EventBridge correlation', tone: 'bg-violet-50 text-violet-700 border-violet-200' },
              { label: 'Diff vs Agent Registry', tone: 'bg-blue-50 text-blue-700 border-blue-200' },
              { label: 'Shadow findings', tone: 'bg-rose-50 text-rose-700 border-rose-200' },
            ].map((step, i, arr) => (
              <div key={step.label} className="flex items-center gap-2">
                <span className={`px-2.5 py-1 rounded-lg border font-medium ${step.tone}`}>{step.label}</span>
                {i < arr.length - 1 && <span className="text-slate-300">→</span>}
              </div>
            ))}
          </div>
          <div className="mt-3 pt-3 border-t border-slate-100 text-[11px] text-amber-700 bg-amber-50/60 -mx-2 px-2 py-2 rounded">
            <span className="font-semibold">Coverage limit:</span> AWS-native signals catch AWS-mediated AI (Bedrock, SageMaker, in-VPC workloads). Consumer tools, browser extensions, and fully off-AWS SaaS require an external CASB/EDR integration.
          </div>
        </div>

        {/* Detection sources.
         *
         * This card had no badge of any kind, and it was the most misleading
         * composition on the page: an emerald "active" pill and a hard count
         * ("14 findings / 30d") rendered beside real AWS service names, so every
         * row read as a measured pipeline. All seven counts are literals in
         * SHADOW_DETECTION_SOURCES, and nothing on this page calls any of those
         * services to produce them — including the row that reads 0, which is a
         * fixture zero, not an observed one.
         *
         * Badged and disclosed in the same shape as "Governed vs Shadow Coverage"
         * below: title + badge on one flex row, then a sub-line naming what is
         * illustrative and what would have to be wired to make it measured.
         */}
        <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 p-5 shadow-sm mb-6">
          <div className="flex items-center gap-2 mb-1">
            <div className="text-sm font-semibold text-slate-900">Detection Sources</div>
            <MockDataBadge integration="Per-source finding counts and pipeline status are illustrative; no detection pipeline is read to produce them" />
          </div>
          <div className="text-[11px] text-slate-500 mb-4">
            Signals feeding shadow AI discovery, with the AWS services behind each. The
            per-source counts and <span className="font-medium">active / partial / planned</span> status
            below are an illustrative baseline describing the intended pipeline — they are not
            measured from the named services, and a <span className="font-medium">0</span> here means
            "not wired", not "nothing found". Measured detection on this page comes from the
            CloudTrail AI-caller signal above.
          </div>
          <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
            {SHADOW_DETECTION_SOURCES.map(s => (
              <div key={s.name} className="border border-slate-100 rounded-lg p-3">
                <div className="flex items-center justify-between mb-1">
                  <div className="flex items-center gap-2">
                    <span className="text-xs font-semibold text-slate-800">{s.name}</span>
                    {!s.native && <span className="text-[8px] font-semibold px-1.5 py-0.5 rounded bg-slate-200 text-slate-600">EXTERNAL</span>}
                  </div>
                  <span className={`text-[9px] font-semibold px-1.5 py-0.5 rounded-full capitalize ${
                    s.status === 'active' ? 'bg-emerald-100 text-emerald-700' : s.status === 'partial' ? 'bg-amber-100 text-amber-700' : 'bg-slate-100 text-slate-500'
                  }`}>{s.status}</span>
                </div>
                <div className="text-[10px] text-slate-500 leading-relaxed">{s.description}</div>
                <div className="flex flex-wrap gap-1 mt-2">
                  {s.awsServices.map(svc => (
                    <span key={svc} className={`text-[9px] px-1.5 py-0.5 rounded font-medium ${s.native ? 'bg-indigo-50 text-indigo-700' : 'bg-slate-100 text-slate-500'}`}>{svc}</span>
                  ))}
                </div>
                <div
                  className="text-[10px] text-slate-400 mt-2 cursor-help"
                  title="Illustrative baseline from SHADOW_DETECTION_SOURCES — not measured from this source."
                >
                  {s.findings30d} findings / 30d
                </div>
              </div>
            ))}
          </div>
        </div>

        {/* Live AWS — real AI callers from CloudTrail, cross-referenced vs the registry */}
        <LiveAiCallers />

        {/* Live AWS — real per-model invocation counts + token totals (grounds the shadow-cost story in observed usage, not a flat per-call estimate) */}
        <LiveModelInvocationVolumeCard />

        {/* Detected assets */}
        <div className="flex items-center justify-between mb-3">
          <div className="text-sm font-semibold text-slate-900">Detected Shadow Assets</div>
          <div className="flex gap-1">
            {(['all', 'critical', 'high', 'medium', 'low'] as const).map(s => (
              <button
                key={s}
                onClick={() => setSeverityFilter(s)}
                className={`px-3 py-1.5 rounded-lg text-xs font-medium transition capitalize ${
                  severityFilter === s ? 'bg-slate-900 text-white' : 'bg-white text-slate-500 border border-slate-200 hover:border-slate-300'
                }`}
              >
                {s === 'all' ? 'All' : s}
              </button>
            ))}
          </div>
        </div>

        <div className="space-y-3 mb-6">
          {filtered.map(a => {
            const resolved = a.status === 'onboarding' || a.status === 'blocked' || a.status === 'remediated';
            const borderTone = a.severity === 'critical' ? 'border-l-rose-400' : a.severity === 'high' ? 'border-l-orange-400' : a.severity === 'medium' ? 'border-l-amber-400' : 'border-l-slate-300';
            return (
            <div key={a.id} className={`bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 border-l-4 ${borderTone} shadow-sm p-4 ${resolved ? 'opacity-75' : ''}`}>
              <div className="flex items-start gap-3">
                <div className="w-10 h-10 rounded-lg bg-slate-100 flex items-center justify-center flex-shrink-0">
                  <Icon name={typeIconName[a.type] || 'exclamation-circle'} className="w-5 h-5 text-slate-600" />
                </div>
                <div className="flex-1 min-w-0">
                  <div className="flex items-center gap-2 flex-wrap">
                    <span className="text-sm font-semibold text-slate-900">{a.name}</span>
                    <span className={`text-[10px] font-semibold px-2 py-0.5 rounded border capitalize ${severityBg[a.severity]}`}>{a.severity}</span>
                    <span className={`text-[10px] font-semibold px-2 py-0.5 rounded capitalize ${statusBg[a.status]}`}>{a.status}</span>
                    <span className="text-[10px] text-slate-400 capitalize">{a.type.replace('-', ' ')}</span>
                  </div>
                  <p className="text-xs text-slate-600 mt-1.5">{a.risk}</p>
                  <div className="flex flex-wrap items-center gap-x-4 gap-y-1 mt-2 text-[11px] text-slate-500">
                    <span>Owner: <span className="text-slate-700">{a.suspectedOwner}</span></span>
                    <span>BU: <span className="text-slate-700">{a.businessUnit}</span></span>
                    <span>Via: <span className="text-slate-700">{a.detectedVia}</span></span>
                    <span>Detected: <span className="text-slate-700">{a.detectedDate}</span></span>
                  </div>
                  <div className="mt-2.5 flex items-center gap-2">
                    <span className="text-[10px] text-slate-400 uppercase tracking-wide">Recommended:</span>
                    <span className="text-xs text-slate-700">{a.recommendedAction}</span>
                  </div>
                </div>
                <div className="flex flex-col gap-1.5 flex-shrink-0">
                  {resolved ? (
                    <>
                      <span className="px-3 py-1.5 text-[11px] font-medium text-center text-emerald-700 bg-emerald-50 border border-emerald-200 rounded-lg capitalize">
                        {a.status === 'blocked' ? 'Blocked' : 'On governed path'}
                      </span>
                      <button
                        onClick={() => setDisposition(a.id, 'investigating', `Reopened "${a.name}" for triage`)}
                        className="px-3 py-1.5 text-[11px] font-medium text-slate-500 hover:text-slate-700 rounded-lg transition-colors"
                      >
                        Undo
                      </button>
                    </>
                  ) : (
                    <>
                      <button
                        onClick={() => setDisposition(a.id, 'onboarding', `"${a.name}" routed to governed onboarding`)}
                        className="px-3 py-1.5 text-[11px] font-medium text-white bg-blue-600 hover:bg-blue-700 rounded-lg transition-colors"
                      >
                        Onboard
                      </button>
                      <button
                        onClick={() => setDisposition(a.id, 'blocked', `"${a.name}" blocked pending review`)}
                        className="px-3 py-1.5 text-[11px] font-medium text-slate-600 bg-slate-100 hover:bg-slate-200 rounded-lg transition-colors"
                      >
                        Block
                      </button>
                    </>
                  )}
                </div>
              </div>
            </div>
            );
          })}
          {filtered.length === 0 && (
            isLive && assets.length === 0 ? (
              <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-emerald-200/60 shadow-sm p-8 text-center">
                <Icon name="shield-check" className="w-10 h-10 text-emerald-500 mx-auto mb-3" />
                <div className="text-sm font-semibold text-slate-800">No shadow AI detected</div>
                <p className="text-[11px] text-slate-500 mt-1 max-w-md mx-auto">
                  Live detection is connected and every observed AI asset maps to a governed, registered entity. Nothing ungoverned was found.
                </p>
              </div>
            ) : (
              <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 shadow-sm p-6 text-center text-sm text-slate-400">
                No shadow assets match this filter.
              </div>
            )
          )}
        </div>

        {/* Path to governance CTA */}
        <div className="bg-gradient-to-r from-indigo-50 via-violet-50 to-blue-50 rounded-xl border border-indigo-200/60 p-5 shadow-sm">
          <div className="text-sm font-semibold text-slate-900 mb-1">Make the Governed Path the Easy Path</div>
          <div className="text-[11px] text-slate-500 mb-4">Shadow AI thrives when governance is slower than going around it. Reduce friction with self-service onboarding and clear value.</div>
          <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
            <Link to="/secure" className="block p-3 bg-white/70 rounded-lg border border-slate-200/60 hover:border-indigo-300 transition-colors">
              <div className="text-xs font-semibold text-indigo-700">Self-Service Onboarding →</div>
              <div className="text-[11px] text-slate-500 mt-1">Responsive approval workflow so teams choose the governed path.</div>
            </Link>
            <Link to="/govern/agents" className="block p-3 bg-white/70 rounded-lg border border-slate-200/60 hover:border-indigo-300 transition-colors">
              <div className="text-xs font-semibold text-indigo-700">Register in Agent Registry →</div>
              <div className="text-[11px] text-slate-500 mt-1">Bring discovered agents under capability & permission governance.</div>
            </Link>
            <Link to="/govern/compliance" className="block p-3 bg-white/70 rounded-lg border border-slate-200/60 hover:border-indigo-300 transition-colors">
              <div className="text-xs font-semibold text-indigo-700">Acceptable Use Policy →</div>
              <div className="text-[11px] text-slate-500 mt-1">Educate teams on permitted AI and shadow-AI prohibitions.</div>
            </Link>
          </div>
        </div>
      </div>

      {/* Toast */}
      {toast && (
        <div
          className={`fixed bottom-6 right-6 px-4 py-3 rounded-lg shadow-lg text-sm font-medium z-50 ${
            toast.tone === 'success' ? 'bg-emerald-500 text-white' : 'bg-slate-800 text-white'
          }`}
          role="alert"
          aria-live="polite"
        >
          {toast.message}
        </div>
      )}
    </div>
  );
}
