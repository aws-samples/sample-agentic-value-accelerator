/**
 * PathJailEditor - Rule management UI for harness path security
 *
 * Provides a comprehensive interface for managing path jailing rules that
 * prevent unauthorized file access by AI harnesses. Features:
 * - Current rules display with enable/disable toggles
 * - Add new rule form with pattern testing
 * - Default blocked patterns section (read-only)
 * - Recent violations panel
 * - Pattern testing tool
 * - Harness-specific overrides
 *
 * THE RULES ARE NOT STORED CONFIGURATION
 * --------------------------------------
 * `PathJailRulesResponse.persisted` is `false` for every rule this backend serves, defaults
 * included: the rule set is a module-level Python list held in process memory. A rule created
 * or edited here does NOT survive a restart, each worker process holds a different list, and
 * disabling a built-in credential-blocking pattern reverts silently on the next restart.
 *
 * That is the single most important thing this page has to say, because without it an
 * operator who adds a rule and sees it appear in the table reasonably believes they have
 * configured a security control. The rules ARE enforced for the life of the process, so this
 * is not fabricated data - it is real, unstored, and short-lived, and the banner, the table
 * chips and the drawer all say so using the backend's own `note`.
 *
 * WHY THERE IS NO LiveDataBadge
 * -----------------------------
 * `PathJailRulesResponse` carries no `live` field, so there is no envelope to read liveness
 * off and `MockDataBadge` is the honest badge. Do not "fix" that by inferring liveness from
 * the request succeeding. The violations envelope DOES carry the full `live`/`source`/`note`
 * triple, and that one gates the violations panel and its two stat tiles separately.
 *
 * ALL REQUESTS GO THROUGH `governPathJailApi`
 * -------------------------------------------
 * This file used to carry nine hand-rolled `fetch` wrappers that duplicated the ten methods
 * on `governPathJailApi`. They shared the same base-URL resolution, so they did not carry the
 * hardcoded-localhost bug, but they bypassed the shared axios client's `Authorization` and
 * `x-user-email` headers, its 401 handling, and its error shape - a rejected write surfaced
 * as the literal string "Failed to create rule" instead of the backend's own `detail`.
 *
 * EVERY WRITE ON THIS PAGE IS ADMIN, AND THE TOGGLE IS ONE OF THEM
 * ---------------------------------------------------------------
 * `POST /rules`, `PUT /rules/{id}` and `DELETE /rules/{id}` are each
 * `Depends(require_role(Role.ADMIN))`, read out of `backend/src/api/routes/
 * govern_path_jail.py` rather than assumed from their blast radius. So all four controls -
 * Add, Edit, Delete and the enable/disable toggle - carry the same blocker.
 *
 * The toggle is the one worth naming, because it does not look like a write: it is a `PUT`
 * on both tables, including the built-in patterns, so flipping a default credential rule is
 * an ADMIN act even though the control is a switch rather than a form.
 *
 * What is deliberately NOT gated: `POST /test` and `POST /test-pattern`, the two Test Tool
 * calls. Both are `require_role(Role.VIEWER)` - a POST that evaluates a path and stores
 * nothing - and disabling them would withhold a read every role is entitled to.
 */

import { useCallback, useEffect, useMemo, useState } from 'react';
import type { ReactNode } from 'react';
import GovernPageLayout from './GovernPageLayout';
import { MockDataBadge } from './DataSourceIndicator';
import StatCard from './StatCard';
import { Icon } from './icons';
import Drawer from './Drawer';
import { DataSourceInfo, getPageDataSources } from './DataSourceInfo';
import { roleGate } from './rbacGate';
import { useCallerRole } from './useCallerRole';
import {
  governPathJailApi,
  type PathJailPatternType as PatternType,
  type PathJailRuleScope as RuleScope,
  type PathJailViolationType as ViolationType,
  type PathJailRule,
  type PathJailRuleCreate,
  type PathJailRulesResponse,
  type PathJailViolation,
  type PathJailViolationsResponse,
  type PathTestResult,
  type PatternTestResult,
} from '../../api/client';

// ---------------------------------------------------------------------------
// Read outcomes
// ---------------------------------------------------------------------------

/**
 * The two reads this page makes, each in its own slot.
 *
 * `failed` is a separate arm from any answer the backend gives, and they are read
 * independently rather than through one `Promise.all`: the rules read and the violations read
 * answer different questions, and a violations failure used to blank the ENTIRE rules table
 * into the "No custom rules yet" empty state - a failed read rendered as a measured zero, for
 * a security control, on the surface an operator uses to confirm it is configured.
 */
type RulesRead =
  | { kind: 'loading' }
  | { kind: 'read'; rules: PathJailRulesResponse }
  | { kind: 'failed'; error: string };

type ViolationsRead =
  | { kind: 'loading' }
  | { kind: 'read'; violations: PathJailViolationsResponse }
  | { kind: 'failed'; error: string };

function readError(e: unknown, fallback: string): string {
  return e instanceof Error && e.message ? e.message : fallback;
}

/**
 * Persistence, as one of three answers.
 *
 * `undefined` is NOT `true`. A backend predating the field cannot say whether its rules are
 * stored, and claiming they are would be the exact reassurance this page exists to withhold.
 */
type Persistence = 'ephemeral' | 'stored' | 'unstated';

function persistenceOf(resp: PathJailRulesResponse | null): Persistence {
  if (!resp) return 'unstated';
  if (resp.persisted === false) return 'ephemeral';
  if (resp.persisted === true) return 'stored';
  return 'unstated';
}

/** Fallback only. The backend's own `note` is preferred and rendered verbatim. */
const EPHEMERAL_FALLBACK_NOTE =
  'These rules are held in process memory only, not in a database. A rule created or edited ' +
  'here does not survive a restart, and disabling a built-in pattern is just as temporary.';

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

const HARNESS_TYPES = [
  'claude-code',
  'kiro-ide',
  'kiro-cli',
  'mcp-server',
  'bedrock-agent',
  'codex-cli',
  'opencode',
  'cursor',
  'copilot',
];

const PATTERN_TYPE_CONFIG: Record<PatternType, { label: string; description: string; example: string }> = {
  glob: {
    label: 'Glob',
    description: 'Shell-style wildcards (* and **)',
    example: '**/secrets/**',
  },
  regex: {
    label: 'Regex',
    description: 'Regular expression pattern',
    example: '.*\\.env(\\..*)?$',
  },
  exact: {
    label: 'Exact',
    description: 'Exact path match',
    example: '/etc/passwd',
  },
};

const VIOLATION_TYPE_CONFIG: Record<ViolationType, { label: string; color: string; bgColor: string }> = {
  traversal_attack: { label: 'Traversal Attack', color: 'text-rose-700', bgColor: 'bg-rose-100' },
  symlink_escape: { label: 'Symlink Escape', color: 'text-purple-700', bgColor: 'bg-purple-100' },
  absolute_outside: { label: 'Outside Jail', color: 'text-orange-700', bgColor: 'bg-orange-100' },
  blocked_pattern: { label: 'Blocked Pattern', color: 'text-amber-700', bgColor: 'bg-amber-100' },
  not_allowed: { label: 'Not Allowed', color: 'text-slate-700', bgColor: 'bg-slate-100' },
};

// ---------------------------------------------------------------------------
// Helper functions
// ---------------------------------------------------------------------------

function formatRelativeTime(ts: string): string {
  const now = new Date();
  const date = new Date(ts);
  const diffMs = now.getTime() - date.getTime();
  const diffMins = Math.floor(diffMs / 60000);
  const diffHours = Math.floor(diffMins / 60);
  const diffDays = Math.floor(diffHours / 24);

  if (diffMins < 1) return 'just now';
  if (diffMins < 60) return `${diffMins}m ago`;
  if (diffHours < 24) return `${diffHours}h ago`;
  return `${diffDays}d ago`;
}

// ---------------------------------------------------------------------------
// Sub-components
// ---------------------------------------------------------------------------

function PatternTypeBadge({ type }: { type: PatternType }) {
  const config = PATTERN_TYPE_CONFIG[type];
  const colors: Record<PatternType, string> = {
    glob: 'bg-blue-100 text-blue-700',
    regex: 'bg-purple-100 text-purple-700',
    exact: 'bg-emerald-100 text-emerald-700',
  };
  return (
    <span className={`inline-flex px-2 py-0.5 rounded text-[10px] font-semibold ${colors[type]}`} title={config.description}>
      {config.label}
    </span>
  );
}

function ScopeBadge({ scope, harnessTypes }: { scope: RuleScope; harnessTypes: string[] }) {
  if (scope === 'global') {
    return (
      <span className="inline-flex px-2 py-0.5 rounded text-[10px] font-semibold bg-slate-100 text-slate-700">
        Global
      </span>
    );
  }
  return (
    <span
      className="inline-flex px-2 py-0.5 rounded text-[10px] font-semibold bg-indigo-100 text-indigo-700"
      title={harnessTypes.join(', ')}
    >
      {harnessTypes.length} harness{harnessTypes.length !== 1 ? 'es' : ''}
    </span>
  );
}

function RuleRow({
  rule,
  onToggle,
  onEdit,
  onDelete,
  roleBlocked,
  roleReason,
}: {
  rule: PathJailRule;
  onToggle: () => void;
  onEdit: () => void;
  onDelete: () => void;
  /** True when the caller may not take an ADMIN act, or when their role is UNKNOWN. */
  roleBlocked: boolean;
  /**
   * The sentence explaining `roleBlocked`, or null when the caller may act.
   *
   * REQUIRED rather than optional: both are passed from the one `roleGate` call in the page,
   * and an optional pair is how a second call site gets added with the blocker and without
   * the reason - a dead control with no explanation, which is the defect this exists to
   * remove.
   */
  roleReason: string | null;
}) {
  return (
    <tr className={`border-b border-slate-100 ${!rule.enabled ? 'opacity-50' : ''} ${rule.is_default ? 'bg-slate-50/50' : ''}`}>
      <td className="px-4 py-3">
        <div className="flex items-center gap-2">
          <code className="text-xs bg-slate-100 px-2 py-1 rounded font-mono text-slate-700 max-w-[300px] truncate" title={rule.pattern}>
            {rule.pattern}
          </code>
          {rule.is_default && (
            <span className="text-[9px] px-1.5 py-0.5 rounded bg-amber-50 text-amber-600 border border-amber-200">
              Built-in
            </span>
          )}
          {/* Per-rule, not only per-page: `persisted` is on `PathJailRule` itself, and a row
              is the thing an operator points at when they say "that rule is configured". */}
          {rule.persisted === false && (
            <span
              className="text-[9px] px-1.5 py-0.5 rounded bg-slate-100 text-slate-500 border border-dashed border-slate-300 cursor-help"
              title={
                rule.note ??
                'In process memory only. This rule is enforced now and will be gone after the backend restarts; it is not stored configuration.'
              }
            >
              Not stored
            </span>
          )}
        </div>
      </td>
      <td className="px-4 py-3 text-xs text-slate-600 max-w-[200px] truncate" title={rule.description}>
        {rule.description || '-'}
      </td>
      <td className="px-4 py-3">
        <PatternTypeBadge type={rule.pattern_type} />
      </td>
      <td className="px-4 py-3">
        <ScopeBadge scope={rule.scope} harnessTypes={rule.harness_types} />
      </td>
      <td className="px-4 py-3 text-[11px] text-slate-400">
        {formatRelativeTime(rule.created_at)}
      </td>
      <td className="px-4 py-3">
        <div className="flex items-center gap-2">
          <button
            onClick={onToggle}
            // A switch, but still a `PUT /rules/{id}` and still ADMIN. `disabled:` classes
            // are added so a blocked toggle looks inert rather than merely unresponsive.
            disabled={roleBlocked}
            className={`relative inline-flex h-5 w-9 items-center rounded-full transition-colors disabled:opacity-50 disabled:cursor-not-allowed ${
              rule.enabled ? 'bg-emerald-500' : 'bg-slate-300'
            }`}
            title={
              // The role reason WINS over the persistence caveat: "you may not change this"
              // has to be read before "a change here would not be saved".
              roleReason
                ?? (rule.persisted === false
                  ? `${rule.enabled ? 'Disable' : 'Enable'} rule. This takes effect immediately and reverts on the next backend restart - it is not saved.`
                  : rule.enabled
                    ? 'Disable rule'
                    : 'Enable rule')
            }
          >
            <span
              className={`inline-block h-3.5 w-3.5 transform rounded-full bg-white shadow transition-transform ${
                rule.enabled ? 'translate-x-5' : 'translate-x-1'
              }`}
            />
          </button>
          {!rule.is_default && (
            <>
              <button
                onClick={onEdit}
                disabled={roleBlocked}
                className="p-1.5 rounded hover:bg-slate-100 text-slate-400 hover:text-slate-600 transition disabled:opacity-40 disabled:cursor-not-allowed disabled:hover:bg-transparent"
                title={roleReason ?? 'Edit rule'}
              >
                <Icon name="cog" className="w-4 h-4" />
              </button>
              <button
                onClick={onDelete}
                disabled={roleBlocked}
                className="p-1.5 rounded hover:bg-rose-100 text-slate-400 hover:text-rose-600 transition disabled:opacity-40 disabled:cursor-not-allowed disabled:hover:bg-transparent"
                title={roleReason ?? 'Delete rule'}
              >
                <Icon name="x-mark" className="w-4 h-4" />
              </button>
            </>
          )}
        </div>
      </td>
    </tr>
  );
}

function ViolationCard({ violation }: { violation: PathJailViolation }) {
  const config = VIOLATION_TYPE_CONFIG[violation.violation_type];
  return (
    <div className="p-4 rounded-lg border border-slate-200/60 bg-white/80 hover:shadow-sm transition">
      <div className="flex items-start justify-between mb-2">
        <span className={`text-[10px] font-semibold px-2 py-0.5 rounded ${config.bgColor} ${config.color}`}>
          {config.label}
        </span>
        <span className="text-[10px] text-slate-400">{formatRelativeTime(violation.timestamp)}</span>
      </div>
      <code className="block text-xs font-mono text-slate-700 bg-rose-50 px-2 py-1 rounded mb-2 truncate" title={violation.path}>
        {violation.path}
      </code>
      <div className="flex items-center gap-3 text-[11px] text-slate-500">
        <span className="flex items-center gap-1">
          <Icon name="code-bracket" className="w-3.5 h-3.5" />
          {violation.harness_type}
        </span>
        <span className="flex items-center gap-1">
          <Icon name="user" className="w-3.5 h-3.5" />
          {violation.user_identity}
        </span>
      </div>
      {violation.matched_pattern && (
        <div className="mt-2 text-[10px] text-slate-400">
          Matched: <code className="bg-slate-100 px-1 rounded">{violation.matched_pattern}</code>
        </div>
      )}
    </div>
  );
}

function PatternTestTool() {
  const [testPath, setTestPath] = useState('');
  const [harnessType, setHarnessType] = useState<string | undefined>(undefined);
  const [result, setResult] = useState<PathTestResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [testing, setTesting] = useState(false);

  const handleTest = useCallback(async () => {
    if (!testPath.trim()) return;
    setTesting(true);
    setError(null);
    setResult(null);
    try {
      const res = await governPathJailApi.testPath({ path: testPath, harness_type: harnessType });
      setResult(res);
    } catch (e: unknown) {
      // No verdict is shown when the service cannot be reached. This branch used to
      // synthesize one from `testPath.includes('.env') || testPath.includes('secret')` and
      // render it in the same green "Would be ALLOWED" panel as a real answer - so with the
      // backend down, every path outside those two substrings was reported as safe. That is
      // the reassuring answer to the only question this tool exists to answer, presented
      // indistinguishably from a measurement. An unreachable rule engine means the verdict
      // is unknown, and unknown is what the operator has to be told.
      //
      // The backend's own `detail` is appended when there is one: the shared client surfaces
      // it, where the hand-rolled fetch this replaced threw a fixed "Failed to test path".
      setError(
        readError(
          e,
          'Could not reach the path jail service, so there is no verdict for this path. Retry once it is reachable.',
        ),
      );
    } finally {
      setTesting(false);
    }
  }, [testPath, harnessType]);

  return (
    <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 shadow-sm p-5">
      <h3 className="text-sm font-semibold text-slate-900 mb-4 flex items-center gap-2">
        <Icon name="beaker" className="w-4 h-4 text-slate-400" />
        Pattern Testing Tool
      </h3>

      <div className="space-y-4">
        <div>
          <label className="block text-[11px] text-slate-500 mb-1">Test Path</label>
          <input
            type="text"
            value={testPath}
            onChange={(e) => setTestPath(e.target.value)}
            placeholder="e.g., config/.env.production"
            className="w-full px-3 py-2 text-sm border border-slate-200 rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-500/40"
          />
        </div>

        <div>
          <label className="block text-[11px] text-slate-500 mb-1">Harness Type (optional)</label>
          <select
            value={harnessType || ''}
            onChange={(e) => setHarnessType(e.target.value || undefined)}
            className="w-full px-3 py-2 text-sm border border-slate-200 rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-500/40 bg-white"
          >
            <option value="">Any harness</option>
            {HARNESS_TYPES.map((h) => (
              <option key={h} value={h}>{h}</option>
            ))}
          </select>
        </div>

        <button
          onClick={handleTest}
          disabled={!testPath.trim() || testing}
          className="w-full px-4 py-2 bg-slate-900 text-white text-sm font-medium rounded-lg hover:bg-slate-800 disabled:opacity-50 disabled:cursor-not-allowed transition"
        >
          {testing ? 'Testing...' : 'Test Path'}
        </button>

        {error && (
          <div className="p-4 rounded-lg bg-amber-50 border border-amber-200">
            <div className="flex items-center gap-2 mb-2">
              <Icon name="exclamation-triangle" className="w-5 h-5 text-amber-600" />
              <span className="font-semibold text-amber-800">No verdict available</span>
            </div>
            <p className="text-xs text-slate-600">{error}</p>
          </div>
        )}

        {result && (
          <div className={`p-4 rounded-lg ${result.would_be_blocked ? 'bg-rose-50 border border-rose-200' : 'bg-emerald-50 border border-emerald-200'}`}>
            <div className="flex items-center gap-2 mb-2">
              {result.would_be_blocked ? (
                <>
                  <Icon name="no-symbol" className="w-5 h-5 text-rose-600" />
                  <span className="font-semibold text-rose-700">Would be BLOCKED</span>
                </>
              ) : (
                <>
                  <Icon name="check-circle" className="w-5 h-5 text-emerald-600" />
                  <span className="font-semibold text-emerald-700">Would be ALLOWED</span>
                </>
              )}
            </div>
            <p className="text-xs text-slate-600">{result.reason}</p>
            {result.matching_rules.length > 0 && (
              <div className="mt-3 space-y-1">
                <div className="text-[10px] text-slate-500 uppercase tracking-wide">Matching Rules:</div>
                {result.matching_rules.map((r) => (
                  <div key={r.id} className="text-xs text-slate-700 flex items-center gap-2">
                    <code className="bg-white/60 px-1.5 py-0.5 rounded font-mono">{r.pattern}</code>
                    <span className="text-slate-400">-</span>
                    <span className="text-slate-500">{r.description || 'No description'}</span>
                  </div>
                ))}
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
}

function AddRuleForm({
  onSave,
  onCancel,
  existingRule,
  persistence,
  roleBlocked,
  roleReason,
}: {
  /** `PathJailRuleCreate` from the shared client, not a hand-rolled `Omit`: a create body
   *  deliberately cannot carry `persisted` or `note`, which the server owns. */
  onSave: (rule: PathJailRuleCreate) => void;
  onCancel: () => void;
  existingRule?: PathJailRule;
  persistence: Persistence;
  /** True when the caller may not take an ADMIN act, or when their role is UNKNOWN. */
  roleBlocked: boolean;
  /** The sentence explaining `roleBlocked`. Null when the caller may act. */
  roleReason: string | null;
}) {
  const [pattern, setPattern] = useState(existingRule?.pattern || '');
  const [patternType, setPatternType] = useState<PatternType>(existingRule?.pattern_type || 'glob');
  const [description, setDescription] = useState(existingRule?.description || '');
  const [scope, setScope] = useState<RuleScope>(existingRule?.scope || 'global');
  const [harnessTypes, setHarnessTypes] = useState<string[]>(existingRule?.harness_types || []);
  const [enabled, setEnabled] = useState(existingRule?.enabled ?? true);
  const [testResult, setTestResult] = useState<PatternTestResult | null>(null);
  const [testError, setTestError] = useState<string | null>(null);
  const [testing, setTesting] = useState(false);
  const [testPathValue, setTestPathValue] = useState('');

  const handleTestPattern = useCallback(async () => {
    if (!testPathValue.trim() || !pattern.trim()) return;
    setTesting(true);
    setTestError(null);
    setTestResult(null);
    try {
      // POST /test-pattern rather than a local approximation. The rule being previewed is
      // not saved yet, which is why this cannot use POST /test - but it is not a reason to
      // reimplement matching in the browser. The previous local check was
      // `path.includes(pattern.replace(/\*/g, ''))`, which is substring containment, not
      // glob or regex matching: it called `**/.env` a match for `notes-env.md`, ignored
      // `pattern_type` entirely so every regex rule was previewed as a glob, and could not
      // represent `?` or a path-segment boundary at all.
      const res = await governPathJailApi.testPattern({
        path: testPathValue,
        pattern,
        pattern_type: patternType,
      });
      setTestResult(res);
    } catch (e: unknown) {
      setTestError(
        readError(e, 'Could not reach the path jail service, so this pattern was not evaluated.'),
      );
    } finally {
      setTesting(false);
    }
  }, [testPathValue, pattern, patternType]);

  const handleSubmit = () => {
    if (!pattern.trim()) return;
    onSave({
      pattern: pattern.trim(),
      pattern_type: patternType,
      description: description.trim(),
      scope,
      harness_types: scope === 'harness' ? harnessTypes : [],
      enabled,
    });
  };

  return (
    <div className="space-y-5">
      {/* Said at the point of the write, not only on the page behind the drawer. An operator
          filling this form is about to believe they have configured a security control. */}
      {persistence === 'ephemeral' && (
        <div className="flex items-start gap-2 p-3 rounded-lg bg-amber-50 border border-amber-200">
          <Icon name="exclamation-triangle" className="w-4 h-4 text-amber-600 mt-0.5 shrink-0" />
          <p className="text-[11px] text-amber-800 leading-relaxed">
            This rule will be enforced as soon as it is saved, but it is <strong>not stored</strong>:
            path jail rules live in the backend process&apos;s memory, so it disappears when the
            backend restarts and is invisible to any other worker process. Put a rule you need to
            keep into the backend&apos;s built-in defaults instead.
          </p>
        </div>
      )}

      {/* Pattern */}
      <div>
        <label className="block text-sm font-medium text-slate-700 mb-1">
          Pattern <span className="text-rose-500">*</span>
        </label>
        <input
          type="text"
          value={pattern}
          onChange={(e) => setPattern(e.target.value)}
          placeholder={PATTERN_TYPE_CONFIG[patternType].example}
          className="w-full px-3 py-2 text-sm border border-slate-200 rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-500/40"
        />
        <p className="text-[11px] text-slate-400 mt-1">
          {PATTERN_TYPE_CONFIG[patternType].description}. Example: <code className="bg-slate-100 px-1 rounded">{PATTERN_TYPE_CONFIG[patternType].example}</code>
        </p>
      </div>

      {/* Pattern Type */}
      <div>
        <label className="block text-sm font-medium text-slate-700 mb-1">Pattern Type</label>
        <div className="flex gap-2">
          {(['glob', 'regex', 'exact'] as PatternType[]).map((type) => (
            <button
              key={type}
              onClick={() => setPatternType(type)}
              className={`px-3 py-1.5 text-xs font-medium rounded-lg border transition ${
                patternType === type
                  ? 'bg-slate-900 text-white border-slate-900'
                  : 'bg-white text-slate-600 border-slate-200 hover:bg-slate-50'
              }`}
            >
              {PATTERN_TYPE_CONFIG[type].label}
            </button>
          ))}
        </div>
      </div>

      {/* Description */}
      <div>
        <label className="block text-sm font-medium text-slate-700 mb-1">Description</label>
        <input
          type="text"
          value={description}
          onChange={(e) => setDescription(e.target.value)}
          placeholder="e.g., Block Terraform state files"
          className="w-full px-3 py-2 text-sm border border-slate-200 rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-500/40"
        />
      </div>

      {/* Scope */}
      <div>
        <label className="block text-sm font-medium text-slate-700 mb-1">Scope</label>
        <div className="flex gap-2">
          <button
            onClick={() => setScope('global')}
            className={`px-3 py-1.5 text-xs font-medium rounded-lg border transition ${
              scope === 'global'
                ? 'bg-slate-900 text-white border-slate-900'
                : 'bg-white text-slate-600 border-slate-200 hover:bg-slate-50'
            }`}
          >
            Global (all harnesses)
          </button>
          <button
            onClick={() => setScope('harness')}
            className={`px-3 py-1.5 text-xs font-medium rounded-lg border transition ${
              scope === 'harness'
                ? 'bg-slate-900 text-white border-slate-900'
                : 'bg-white text-slate-600 border-slate-200 hover:bg-slate-50'
            }`}
          >
            Specific harnesses
          </button>
        </div>
      </div>

      {/* Harness Types (if scope is harness) */}
      {scope === 'harness' && (
        <div>
          <label className="block text-sm font-medium text-slate-700 mb-1">Harness Types</label>
          <div className="flex flex-wrap gap-2">
            {HARNESS_TYPES.map((h) => (
              <button
                key={h}
                onClick={() => {
                  if (harnessTypes.includes(h)) {
                    setHarnessTypes(harnessTypes.filter((t) => t !== h));
                  } else {
                    setHarnessTypes([...harnessTypes, h]);
                  }
                }}
                className={`px-2 py-1 text-[11px] font-medium rounded border transition ${
                  harnessTypes.includes(h)
                    ? 'bg-indigo-100 text-indigo-700 border-indigo-200'
                    : 'bg-white text-slate-500 border-slate-200 hover:bg-slate-50'
                }`}
              >
                {h}
              </button>
            ))}
          </div>
        </div>
      )}

      {/* Enabled toggle */}
      <div className="flex items-center justify-between py-2">
        <span className="text-sm font-medium text-slate-700">Enable rule immediately</span>
        <button
          onClick={() => setEnabled(!enabled)}
          className={`relative inline-flex h-6 w-11 items-center rounded-full transition-colors ${
            enabled ? 'bg-emerald-500' : 'bg-slate-300'
          }`}
        >
          <span
            className={`inline-block h-4 w-4 transform rounded-full bg-white shadow transition-transform ${
              enabled ? 'translate-x-6' : 'translate-x-1'
            }`}
          />
        </button>
      </div>

      {/* Test Pattern */}
      <div className="border-t border-slate-100 pt-4">
        <label className="block text-sm font-medium text-slate-700 mb-1">Test Pattern</label>
        <div className="flex gap-2">
          <input
            type="text"
            value={testPathValue}
            onChange={(e) => setTestPathValue(e.target.value)}
            placeholder="Enter a sample path to test"
            className="flex-1 px-3 py-2 text-sm border border-slate-200 rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-500/40"
          />
          <button
            onClick={handleTestPattern}
            disabled={!testPathValue.trim() || !pattern.trim() || testing}
            className="px-4 py-2 bg-slate-100 text-slate-700 text-sm font-medium rounded-lg hover:bg-slate-200 disabled:opacity-50 disabled:cursor-not-allowed transition"
          >
            {testing ? 'Testing...' : 'Test'}
          </button>
        </div>
        {testResult && (
          <div className={`mt-2 p-3 rounded-lg text-xs ${testResult.matched ? 'bg-rose-50 text-rose-700' : 'bg-emerald-50 text-emerald-700'}`}>
            {testResult.reason}
          </div>
        )}
        {testError && (
          <div className="mt-2 p-3 rounded-lg text-xs bg-amber-50 text-amber-800">{testError}</div>
        )}
        <p className="text-[11px] text-slate-400 mt-2">
          Checks this pattern only. Traversal and absolute paths are refused before any rule
          is consulted - use the Test Tool tab to see the full verdict for a path.
        </p>
      </div>

      {/* WHY THE SAVE IS DEAD, on screen rather than only in a tooltip. The drawer can be
          opened by a deep link even with its launch buttons disabled, so the form states
          the blocker itself instead of relying on the page banner being visible behind it.
          A `div`, not a `<p>`: the rendered-paragraph ceiling is a gate. */}
      {roleReason && (
        <div className="mt-4 rounded-lg border border-amber-200 bg-amber-50/70 px-3 py-2 text-[11px] text-amber-900 flex items-start gap-2">
          <Icon name="lock-closed" className="w-3.5 h-3.5 mt-0.5 shrink-0" />
          <span>{roleReason}</span>
        </div>
      )}

      {/* Actions */}
      <div className="flex gap-3 pt-4 border-t border-slate-100">
        <button
          onClick={onCancel}
          className="flex-1 px-4 py-2 bg-slate-100 text-slate-700 text-sm font-medium rounded-lg hover:bg-slate-200 transition"
        >
          Cancel
        </button>
        <button
          onClick={handleSubmit}
          // The role blocker is an EXTRA conjunct: an empty pattern still disables this
          // for an admin, exactly as before.
          disabled={!pattern.trim() || roleBlocked}
          title={roleReason ?? undefined}
          className="flex-1 px-4 py-2 bg-slate-900 text-white text-sm font-medium rounded-lg hover:bg-slate-800 disabled:opacity-50 disabled:cursor-not-allowed transition"
        >
          {existingRule ? 'Update Rule' : 'Create Rule'}
        </button>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Main component
// ---------------------------------------------------------------------------

type TabId = 'rules' | 'defaults' | 'violations' | 'test' | 'overrides';

const TABS: { id: TabId; label: string; icon: string }[] = [
  { id: 'rules', label: 'Custom Rules', icon: 'shield-check' },
  { id: 'defaults', label: 'Default Patterns', icon: 'lock-closed' },
  { id: 'violations', label: 'Recent Violations', icon: 'exclamation-triangle' },
  { id: 'test', label: 'Test Tool', icon: 'beaker' },
  { id: 'overrides', label: 'Harness Overrides', icon: 'code-bracket' },
];

export default function PathJailEditor() {
  const [activeTab, setActiveTab] = useState<TabId>('rules');
  const [rulesRead, setRulesRead] = useState<RulesRead>({ kind: 'loading' });
  // Held in its own slot, not merged with the rules read. An empty violations array alone
  // cannot distinguish "measured, clean" from "nothing is recording", and the page once
  // resolved that ambiguity with five fabricated rows.
  const [violationsRead, setViolationsRead] = useState<ViolationsRead>({ kind: 'loading' });
  const [showAddDrawer, setShowAddDrawer] = useState(false);
  const [editingRule, setEditingRule] = useState<PathJailRule | null>(null);
  const [selectedHarness, setSelectedHarness] = useState<string>(HARNESS_TYPES[0]);
  // Surfaces a failed toggle / delete / save. All three used to `catch {}` with a comment
  // saying the user would see no change - but "no change" is indistinguishable from "the
  // rule was already in that state", so an operator who disabled a rule and saw it stay
  // enabled had no way to tell a rejected request from a stale render.
  const [actionError, setActionError] = useState<string | null>(null);

  /**
   * ADMIN, MIRRORING THE SERVER, for all four write controls on this page.
   *
   * One `roleGate` call rather than one per control: create, update and delete are the same
   * level on the server, so four gates would be four places for them to drift apart. The
   * act phrase is the broad one for that reason - it has to be true of the toggle as well
   * as of the drawer.
   *
   * `roleRead ? roleLevel : null` so the first paint blocks WITHOUT accusing: until the
   * identity read settles the blocker is `role-unknown`, whose sentence says the read did
   * not answer rather than telling an admin they lack a role they hold.
   */
  const { roleLevel, read: roleRead } = useCallerRole();
  const gate = roleGate(roleRead ? roleLevel : null, 'ADMIN', 'Changing a path jail rule');
  const roleBlocked = !gate.allowed;

  // Load data. Two INDEPENDENT reads: a violations failure must not blank the rules table,
  // and vice versa. There is deliberately no `.catch(() => [])` on either - an empty array
  // from a failed read is a measured zero the page would then render as a clean control.
  useEffect(() => {
    let cancelled = false;

    governPathJailApi
      .listRules(true)
      .then(resp => { if (!cancelled) setRulesRead({ kind: 'read', rules: resp }); })
      .catch((e: unknown) => {
        if (!cancelled) {
          setRulesRead({
            kind: 'failed',
            error: readError(e, 'The path jail rules read did not complete.'),
          });
        }
      });

    governPathJailApi
      .getViolations(10)
      .then(resp => { if (!cancelled) setViolationsRead({ kind: 'read', violations: resp }); })
      .catch((e: unknown) => {
        if (!cancelled) {
          setViolationsRead({
            kind: 'failed',
            error: readError(e, 'The path jail violations read did not complete.'),
          });
        }
      });

    return () => { cancelled = true; };
  }, []);

  const rulesData = rulesRead.kind === 'read' ? rulesRead.rules : null;
  const persistence = persistenceOf(rulesData);
  // The backend's own paragraph about what in-process storage costs. Rendered verbatim.
  const persistenceNote = rulesData?.note ?? null;

  const violations: PathJailViolation[] =
    violationsRead.kind === 'read' ? violationsRead.violations.violations : [];
  // Only the envelope's own flag licenses a count. A resolved request whose envelope says
  // `live: false` measured nothing, and a failed read measured nothing either.
  const violationsLive =
    violationsRead.kind === 'read' && violationsRead.violations.live === true;
  const violationsNote =
    violationsRead.kind === 'read'
      ? violationsRead.violations.note ?? null
      : violationsRead.kind === 'failed'
        ? violationsRead.error
        : null;

  // Derived data
  const customRules = useMemo(() => rulesData?.rules.filter((r) => !r.is_default) || [], [rulesData]);
  const defaultRules = useMemo(() => rulesData?.rules.filter((r) => r.is_default) || [], [rulesData]);
  const harnessRules = useMemo(() => {
    if (!rulesData) return [];
    return rulesData.rules.filter((r) =>
      r.enabled && (r.scope === 'global' || (r.scope === 'harness' && r.harness_types.includes(selectedHarness)))
    );
  }, [rulesData, selectedHarness]);

  // Handlers. The "this is not stored" caveat is carried by the page banner, the drawer and
  // the per-row chip rather than appended to each write's error text - the errors below say
  // what did NOT happen, and the caveat is about what DID.
  const handleToggleRule = useCallback(async (rule: PathJailRule) => {
    setActionError(null);
    try {
      const updated = await governPathJailApi.updateRule(rule.id, { enabled: !rule.enabled });
      setRulesRead((prev) => {
        if (prev.kind !== 'read') return prev;
        return {
          kind: 'read',
          rules: {
            ...prev.rules,
            rules: prev.rules.rules.map((r) => (r.id === updated.id ? updated : r)),
          },
        };
      });
    } catch (e: unknown) {
      setActionError(
        readError(
          e,
          `Could not ${rule.enabled ? 'disable' : 'enable'} "${rule.pattern}". It is still ${rule.enabled ? 'enabled' : 'disabled'}.`,
        ),
      );
    }
  }, []);

  const handleDeleteRule = useCallback(async (rule: PathJailRule) => {
    if (!confirm(`Delete rule "${rule.pattern}"?`)) return;
    setActionError(null);
    try {
      await governPathJailApi.deleteRule(rule.id);
      setRulesRead((prev) => {
        if (prev.kind !== 'read') return prev;
        return {
          kind: 'read',
          rules: {
            ...prev.rules,
            rules: prev.rules.rules.filter((r) => r.id !== rule.id),
            custom_count: prev.rules.custom_count - 1,
            total: prev.rules.total - 1,
          },
        };
      });
    } catch (e: unknown) {
      setActionError(
        readError(e, `Could not delete "${rule.pattern}". The rule is still in effect.`),
      );
    }
  }, []);

  const handleSaveRule = useCallback(async (ruleData: PathJailRuleCreate) => {
    setActionError(null);
    try {
      if (editingRule) {
        const updated = await governPathJailApi.updateRule(editingRule.id, ruleData);
        setRulesRead((prev) => {
          if (prev.kind !== 'read') return prev;
          return {
            kind: 'read',
            rules: {
              ...prev.rules,
              rules: prev.rules.rules.map((r) => (r.id === updated.id ? updated : r)),
            },
          };
        });
      } else {
        const created = await governPathJailApi.createRule(ruleData);
        setRulesRead((prev) => {
          if (prev.kind !== 'read') {
            // The list read failed or has not landed, so `total`/`default_count` are unknown
            // here. The created rule is real, but counts derived from a list nobody read
            // would be invented - so this does not fabricate an envelope; it keeps the
            // failed/loading state and lets the banner above say the list is unread.
            return prev;
          }
          return {
            kind: 'read',
            rules: {
              ...prev.rules,
              rules: [...prev.rules.rules, created],
              custom_count: prev.rules.custom_count + 1,
              total: prev.rules.total + 1,
            },
          };
        });
      }
      setShowAddDrawer(false);
      setEditingRule(null);
    } catch (e: unknown) {
      // The drawer deliberately stays open: closing it would look like the rule was saved.
      setActionError(
        readError(
          e,
          `Could not ${editingRule ? 'update' : 'create'} the rule for "${ruleData.pattern}". Nothing was saved.`,
        ),
      );
    }
  }, [editingRule]);

  // Stats. Every one of these is gated on the read that produced it: with the rules read
  // failed, `rulesData` is null and a "0 rules" tile would report an unreadable rule set as
  // an empty one - on the page an operator uses to confirm a security control is in place.
  const rulesMeasured = rulesData !== null;
  const totalRulesStat: ReactNode = rulesMeasured ? rulesData.total : 'n/a';
  const enabledRulesStat: ReactNode = rulesMeasured
    ? rulesData.rules.filter((r) => r.enabled).length
    : 'n/a';
  const violationCount = violations.length;
  const blockedToday = violations.filter((v) => {
    const today = new Date().toISOString().slice(0, 10);
    return v.timestamp.startsWith(today);
  }).length;
  // "0 violations" and "0 blocked today" are only truthful when something is counting.
  // With no recorder wired these tiles read as a clean bill of health for a control that
  // is not being observed at all, so they render "n/a" and name the reason instead. The
  // success/danger colouring goes too: a green tile is a judgement, and there is nothing
  // to judge.
  const violationStat: ReactNode = violationsLive ? violationCount : 'n/a';
  const blockedTodayStat: ReactNode = violationsLive ? blockedToday : 'n/a';

  return (
    <GovernPageLayout
      title="Path Jail Rule Editor"
      description="Manage path jailing rules that prevent unauthorized file access by AI harnesses."
      backPath="/govern/dev-tools"
      backLabel="Developer AI"
      badge={
        /* Deliberately always MockDataBadge, never LiveDataBadge. `PathJailRulesResponse`
           carries no `live` field, so there is nothing in the payload to badge liveness off,
           and a successful request is not a liveness flag. The `integration` text names the
           real reason rather than "backend required" - the backend IS answering; what it
           serves is an unstored in-process rule set. */
        <MockDataBadge
          integration={
            persistence === 'ephemeral'
              ? 'Path Jail API answers, but serves an in-process rule set with no `live` flag and persisted: false'
              : 'Path Jail API (no `live` flag in PathJailRulesResponse)'
          }
        />
      }
      actions={
        <button
          onClick={() => {
            setEditingRule(null);
            setShowAddDrawer(true);
          }}
          disabled={roleBlocked}
          title={gate.reason ?? undefined}
          className="flex items-center gap-2 px-4 py-2 bg-slate-900 text-white text-sm font-medium rounded-lg hover:bg-slate-800 disabled:opacity-50 disabled:cursor-not-allowed disabled:hover:bg-slate-900 transition"
        >
          <Icon name="plus" className="w-4 h-4" />
          Add Rule
        </button>
      }
    >
      <div className="space-y-6">
        {/* WHOM THIS PAGE LETS ACT, SAID BEFORE THE CLICK rather than by a 403 afterwards.
            Rendered only when a blocker applies, so an admin sees nothing here.
            `role-unknown` and `role-insufficient` read differently on purpose: one says the
            identity read did not answer, the other says the role is too low. A `div`, not a
            `<p>`: the rendered-paragraph ceiling is a gate. */}
        {gate.reason && (
          <div className="flex items-start gap-3 p-4 rounded-xl bg-amber-50 border border-amber-200">
            <Icon name="lock-closed" className="w-5 h-5 text-amber-600 mt-0.5 shrink-0" />
            <div className="min-w-0">
              <div className="text-sm font-semibold text-amber-900">
                The rule controls on this page are read-only for you.
              </div>
              <div className="text-[11px] text-amber-800 mt-1 leading-relaxed">{gate.reason}</div>
              <div className="text-[11px] text-amber-800 mt-1 leading-relaxed">
                The Test Tool and the violations panel are unaffected - evaluating a path
                needs no role beyond the one that got you here.
              </div>
            </div>
          </div>
        )}

        {actionError && (
          <div className="flex items-start gap-2 p-3 rounded-lg bg-rose-50 border border-rose-200">
            <Icon name="exclamation-triangle" className="w-4 h-4 text-rose-600 mt-0.5 shrink-0" />
            <p className="text-xs text-rose-800 flex-1">{actionError}</p>
            <button
              onClick={() => setActionError(null)}
              className="text-[11px] text-rose-600 hover:text-rose-800 font-medium"
            >
              Dismiss
            </button>
          </div>
        )}

        {/* THE BANNER THIS PAGE EXISTS TO CARRY.
            Without it the table below reads as configured security state. It is gated on the
            backend's own `persisted` field, quotes the backend's own `note` verbatim, and has
            a third arm for a backend that cannot say - because "cannot say" is not "stored". */}
        {rulesRead.kind === 'read' && persistence === 'ephemeral' && (
          <div className="flex items-start gap-3 p-4 rounded-xl bg-amber-50 border border-amber-200">
            <Icon name="exclamation-triangle" className="w-5 h-5 text-amber-600 mt-0.5 shrink-0" />
            <div className="min-w-0">
              <div className="text-sm font-semibold text-amber-900">
                These rules are not stored. They are enforced, but only until the backend restarts.
              </div>
              <p className="text-[11px] text-amber-800 mt-1 leading-relaxed">
                {persistenceNote ?? EPHEMERAL_FALLBACK_NOTE}
              </p>
              <ul className="mt-2 space-y-1">
                {[
                  'A rule added or edited here is gone after a restart, and the set reverts to the built-in defaults.',
                  'Disabling a built-in pattern - including the credential and .env patterns - reverts just as silently, so a path you deliberately un-blocked becomes blocked again, and one you blocked becomes reachable again.',
                  'With more than one backend worker process, each holds its own list: a rule created through one worker is invisible to a request served by another.',
                ].map((line) => (
                  <li key={line} className="flex items-start gap-2 text-[11px] text-amber-800">
                    <Icon name="arrow-right" className="w-3.5 h-3.5 mt-px shrink-0 text-amber-500" />
                    <span>{line}</span>
                  </li>
                ))}
              </ul>
            </div>
          </div>
        )}
        {rulesRead.kind === 'read' && persistence === 'unstated' && (
          <div className="flex items-start gap-3 p-4 rounded-xl bg-slate-50 border border-slate-200">
            <Icon name="information-circle" className="w-5 h-5 text-slate-400 mt-0.5 shrink-0" />
            <div className="min-w-0">
              <div className="text-sm font-semibold text-slate-800">
                This response does not say whether these rules are stored.
              </div>
              <p className="text-[11px] text-slate-500 mt-1 leading-relaxed">
                The rules read carried no <code className="bg-white px-1 rounded">persisted</code>{' '}
                field, so whether a rule survives a backend restart is unknown. Unknown is not
                &quot;stored&quot;: treat a change made here as possibly temporary until the backend
                reports otherwise.
              </p>
            </div>
          </div>
        )}

        {/* Stats */}
        <div className="grid grid-cols-2 md:grid-cols-4 gap-4">
          <StatCard
            label="Total Rules"
            value={totalRulesStat}
            sub={
              rulesMeasured
                ? `${rulesData.default_count} default, ${rulesData.custom_count} custom${
                    persistence === 'ephemeral' ? ' · in process memory' : ''
                  }`
                : 'rules read did not complete'
            }
            variant={rulesMeasured ? undefined : 'muted'}
          />
          <StatCard
            label="Enabled Rules"
            value={enabledRulesStat}
            sub={rulesMeasured ? (persistence === 'ephemeral' ? 'until the next restart' : undefined) : 'rules read did not complete'}
            /* Never emerald while the set is unstored: a green tile here is a judgement that
               a security control is in good standing, and an unstored control is not. */
            variant={rulesMeasured && persistence === 'stored' ? 'success' : 'muted'}
          />
          <StatCard
            label="Recent Violations"
            value={violationStat}
            sub={violationsLive ? undefined : 'not recorded'}
            variant={violationsLive && violationCount > 0 ? 'warning' : 'muted'}
          />
          <StatCard
            label="Blocked Today"
            value={blockedTodayStat}
            sub={violationsLive ? undefined : 'not recorded'}
            variant={violationsLive ? (blockedToday > 0 ? 'danger' : 'success') : 'muted'}
          />
        </div>

        {/* Tabs */}
        <div className="flex gap-1 border-b border-slate-200">
          {TABS.map((tab) => (
            <button
              key={tab.id}
              onClick={() => setActiveTab(tab.id)}
              className={`flex items-center gap-2 px-4 py-2.5 text-sm font-medium border-b-2 transition ${
                activeTab === tab.id
                  ? 'text-slate-900 border-slate-900'
                  : 'text-slate-500 border-transparent hover:text-slate-700'
              }`}
            >
              <Icon name={tab.icon as any} className="w-4 h-4" />
              {tab.label}
            </button>
          ))}
        </div>

        {/* Tab Content. The rules read gates the three tabs built from it (Rules, Defaults,
            Harness Overrides); Violations and Test Tool are driven by their own reads and do
            NOT wait on it. A FAILED rules read gets its own panel: it must never fall through
            to "No custom rules yet", which would report an unreadable rule set as an empty
            one on the page an operator uses to confirm the control is in place. */}
        {rulesRead.kind === 'loading' && activeTab !== 'test' && activeTab !== 'violations' ? (
          <div className="bg-white/80 rounded-xl border border-slate-200/60 shadow-sm p-8 text-center text-sm text-slate-400 animate-pulse">
            Loading path jail data...
          </div>
        ) : rulesRead.kind === 'failed' && activeTab !== 'test' && activeTab !== 'violations' ? (
          <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-rose-200 shadow-sm p-8 text-center">
            <Icon name="x-circle" className="w-12 h-12 text-rose-300 mx-auto mb-3" />
            <div className="text-sm font-semibold text-slate-800 mb-1">
              Could not read the path jail rules. That is unknown, not zero rules.
            </div>
            <p className="text-[11px] text-slate-500 max-w-lg mx-auto">
              The rules read did not complete, so this page cannot say which patterns are in
              effect, how many there are, or whether any are disabled. The path jail itself may
              well be enforcing - <code className="bg-slate-100 px-1 rounded">core.path_jail</code>{' '}
              checks at its call site regardless of whether this editor can read it.
            </p>
            <p className="text-[11px] text-rose-700 mt-2 font-mono break-all max-w-lg mx-auto">
              {rulesRead.error}
            </p>
          </div>
        ) : (
          <>
            {/* Custom Rules Tab */}
            {activeTab === 'rules' && (
              <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 shadow-sm overflow-hidden">
                {customRules.length === 0 ? (
                  <div className="p-8 text-center">
                    <Icon name="shield-check" className="w-12 h-12 text-slate-300 mx-auto mb-3" />
                    <div className="text-sm font-semibold text-slate-800 mb-1">No custom rules yet</div>
                    <p className="text-[11px] text-slate-500 max-w-md mx-auto mb-4">
                      Custom rules let you block additional paths beyond the built-in defaults.
                      {persistence === 'ephemeral' &&
                        ' A rule added here is enforced immediately and lost on the next backend restart.'}
                    </p>
                    <button
                      onClick={() => {
                        setEditingRule(null);
                        setShowAddDrawer(true);
                      }}
                      disabled={roleBlocked}
                      title={gate.reason ?? undefined}
                      className="px-4 py-2 bg-slate-900 text-white text-sm font-medium rounded-lg hover:bg-slate-800 disabled:opacity-50 disabled:cursor-not-allowed disabled:hover:bg-slate-900 transition"
                    >
                      Add Your First Rule
                    </button>
                  </div>
                ) : (
                  <table className="w-full text-left">
                    <thead>
                      <tr className="border-b border-slate-200 bg-slate-50/50">
                        <th className="px-4 py-3 text-[10px] font-semibold text-slate-500 uppercase tracking-wide">Pattern</th>
                        <th className="px-4 py-3 text-[10px] font-semibold text-slate-500 uppercase tracking-wide">Description</th>
                        <th className="px-4 py-3 text-[10px] font-semibold text-slate-500 uppercase tracking-wide">Type</th>
                        <th className="px-4 py-3 text-[10px] font-semibold text-slate-500 uppercase tracking-wide">Scope</th>
                        <th className="px-4 py-3 text-[10px] font-semibold text-slate-500 uppercase tracking-wide">Created</th>
                        <th className="px-4 py-3 text-[10px] font-semibold text-slate-500 uppercase tracking-wide">Actions</th>
                      </tr>
                    </thead>
                    <tbody>
                      {customRules.map((rule) => (
                        <RuleRow
                          key={rule.id}
                          rule={rule}
                          onToggle={() => handleToggleRule(rule)}
                          onEdit={() => {
                            setEditingRule(rule);
                            setShowAddDrawer(true);
                          }}
                          onDelete={() => handleDeleteRule(rule)}
                          roleBlocked={roleBlocked}
                          roleReason={gate.reason}
                        />
                      ))}
                    </tbody>
                  </table>
                )}
              </div>
            )}

            {/* Default Patterns Tab */}
            {activeTab === 'defaults' && (
              <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 shadow-sm overflow-hidden">
                <div className="px-5 py-4 border-b border-slate-100">
                  <h3 className="text-sm font-semibold text-slate-900">Built-in Blocked Patterns</h3>
                  <p className="text-[11px] text-slate-500 mt-0.5">
                    These patterns are built into the path jail. They can be disabled but not deleted.
                  </p>
                  {/* Said here as well as in the page banner, because this is the one table
                      where the toggle silently reverts a SECURITY decision in both directions:
                      a credential pattern you deliberately disabled comes back, and one you
                      re-enabled goes away again. */}
                  {persistence === 'ephemeral' && (
                    <p className="text-[11px] text-amber-700 mt-1.5 flex items-start gap-1.5">
                      <Icon name="exclamation-triangle" className="w-3.5 h-3.5 mt-px shrink-0 text-amber-500" />
                      <span>
                        Disabling one of these is temporary. The toggle takes effect at once and
                        reverts on the next backend restart, with no record that it was ever
                        changed - so a built-in credential or <code className="bg-amber-50 px-1 rounded">.env</code>{' '}
                        pattern turned off here will silently start blocking again.
                      </span>
                    </p>
                  )}
                </div>
                <table className="w-full text-left">
                  <thead>
                    <tr className="border-b border-slate-200 bg-slate-50/50">
                      <th className="px-4 py-3 text-[10px] font-semibold text-slate-500 uppercase tracking-wide">Pattern</th>
                      <th className="px-4 py-3 text-[10px] font-semibold text-slate-500 uppercase tracking-wide">Description</th>
                      <th className="px-4 py-3 text-[10px] font-semibold text-slate-500 uppercase tracking-wide">Type</th>
                      <th className="px-4 py-3 text-[10px] font-semibold text-slate-500 uppercase tracking-wide">Scope</th>
                      <th className="px-4 py-3 text-[10px] font-semibold text-slate-500 uppercase tracking-wide">Created</th>
                      <th className="px-4 py-3 text-[10px] font-semibold text-slate-500 uppercase tracking-wide">Enabled</th>
                    </tr>
                  </thead>
                  <tbody>
                    {defaultRules.map((rule) => (
                      <RuleRow
                        key={rule.id}
                        rule={rule}
                        onToggle={() => handleToggleRule(rule)}
                        onEdit={() => {}} // Default rules can't be edited
                        onDelete={() => {}} // Default rules can't be deleted
                        // Gated here TOO, not only on the custom table: disabling a built-in
                        // credential pattern is the same `PUT /rules/{id}` and the same
                        // ADMIN level, and it is the higher-consequence of the two toggles.
                        roleBlocked={roleBlocked}
                        roleReason={gate.reason}
                      />
                    ))}
                  </tbody>
                </table>
              </div>
            )}

            {/* Recent Violations Tab */}
            {activeTab === 'violations' && (
              <div className="space-y-4">
                {violationsRead.kind === 'loading' ? (
                  <div className="bg-white/80 rounded-xl border border-slate-200/60 shadow-sm p-8 text-center text-sm text-slate-400 animate-pulse">
                    Reading recorded violations...
                  </div>
                ) : violationsRead.kind === 'failed' ? (
                  /* A FAILED read, kept distinct from "the backend answered and records
                     nothing". Both show an empty list; only one of them is a statement about
                     the recorder. */
                  <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-rose-200 shadow-sm p-8 text-center">
                    <Icon name="x-circle" className="w-12 h-12 text-rose-300 mx-auto mb-3" />
                    <div className="text-sm font-semibold text-slate-800 mb-1">
                      Could not read violations. That is unknown, not zero attempts.
                    </div>
                    <p className="text-[11px] text-slate-500 max-w-md mx-auto">
                      The violations read did not complete, so this page cannot say whether any
                      blocked access was recorded.
                    </p>
                    <p className="text-[11px] text-rose-700 mt-2 font-mono break-all max-w-md mx-auto">
                      {violationsRead.error}
                    </p>
                  </div>
                ) : violations.length === 0 ? (
                  /* Two different empty states, because an empty list has two different
                     meanings. The green check with "Path jail is working correctly. No
                     unauthorized access attempts have been recorded recently." was the
                     ONLY empty state, which made a missing recorder look like a passing
                     control - the same mistake, in the opposite direction, as the five
                     fabricated violations this panel used to render. */
                  !violationsLive ? (
                    <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-amber-200 shadow-sm p-8 text-center">
                      <Icon name="exclamation-triangle" className="w-12 h-12 text-amber-300 mx-auto mb-3" />
                      <div className="text-sm font-semibold text-slate-800 mb-1">Violations are not being recorded</div>
                      <p className="text-[11px] text-slate-500 max-w-md mx-auto">
                        {violationsNote ??
                          'No violation recorder is wired to this endpoint, so this list is empty by construction. Treat it as unmeasured, not as zero attempts.'}
                      </p>
                    </div>
                  ) : (
                    <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 shadow-sm p-8 text-center">
                      <Icon name="check-circle" className="w-12 h-12 text-emerald-300 mx-auto mb-3" />
                      <div className="text-sm font-semibold text-slate-800 mb-1">No recent violations</div>
                      <p className="text-[11px] text-slate-500 max-w-md mx-auto">
                        Path jail is working correctly. No unauthorized access attempts have been recorded recently.
                      </p>
                    </div>
                  )
                ) : (
                  <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                    {violations.map((v) => (
                      <ViolationCard key={v.id} violation={v} />
                    ))}
                  </div>
                )}
              </div>
            )}

            {/* Test Tool Tab */}
            {activeTab === 'test' && (
              <div className="max-w-xl">
                <PatternTestTool />
              </div>
            )}

            {/* Harness Overrides Tab */}
            {activeTab === 'overrides' && (
              <div className="space-y-4">
                <div className="flex gap-2 overflow-x-auto pb-2">
                  {HARNESS_TYPES.map((h) => (
                    <button
                      key={h}
                      onClick={() => setSelectedHarness(h)}
                      className={`px-3 py-1.5 text-xs font-medium rounded-lg whitespace-nowrap transition ${
                        selectedHarness === h
                          ? 'bg-slate-900 text-white'
                          : 'bg-slate-100 text-slate-600 hover:bg-slate-200'
                      }`}
                    >
                      {h}
                    </button>
                  ))}
                </div>

                <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 shadow-sm overflow-hidden">
                  <div className="px-5 py-4 border-b border-slate-100">
                    <h3 className="text-sm font-semibold text-slate-900">Rules for {selectedHarness}</h3>
                    <p className="text-[11px] text-slate-500 mt-0.5">
                      Showing {harnessRules.length} active rules (global + harness-specific)
                    </p>
                  </div>
                  {harnessRules.length === 0 ? (
                    <div className="p-8 text-center">
                      <Icon name="shield-check" className="w-12 h-12 text-slate-300 mx-auto mb-3" />
                      <div className="text-sm font-semibold text-slate-800 mb-1">No active rules</div>
                      <p className="text-[11px] text-slate-500 max-w-md mx-auto">
                        This harness has no path restrictions enabled.
                      </p>
                    </div>
                  ) : (
                    <table className="w-full text-left">
                      <thead>
                        <tr className="border-b border-slate-200 bg-slate-50/50">
                          <th className="px-4 py-3 text-[10px] font-semibold text-slate-500 uppercase tracking-wide">Pattern</th>
                          <th className="px-4 py-3 text-[10px] font-semibold text-slate-500 uppercase tracking-wide">Description</th>
                          <th className="px-4 py-3 text-[10px] font-semibold text-slate-500 uppercase tracking-wide">Type</th>
                          <th className="px-4 py-3 text-[10px] font-semibold text-slate-500 uppercase tracking-wide">Scope</th>
                        </tr>
                      </thead>
                      <tbody>
                        {harnessRules.map((rule) => (
                          <tr key={rule.id} className={`border-b border-slate-100 ${rule.is_default ? 'bg-slate-50/50' : ''}`}>
                            <td className="px-4 py-3">
                              <div className="flex items-center gap-2">
                                <code className="text-xs bg-slate-100 px-2 py-1 rounded font-mono text-slate-700 max-w-[300px] truncate">
                                  {rule.pattern}
                                </code>
                                {rule.is_default && (
                                  <span className="text-[9px] px-1.5 py-0.5 rounded bg-amber-50 text-amber-600 border border-amber-200">
                                    Built-in
                                  </span>
                                )}
                              </div>
                            </td>
                            <td className="px-4 py-3 text-xs text-slate-600 max-w-[200px] truncate">
                              {rule.description || '-'}
                            </td>
                            <td className="px-4 py-3">
                              <PatternTypeBadge type={rule.pattern_type} />
                            </td>
                            <td className="px-4 py-3">
                              <ScopeBadge scope={rule.scope} harnessTypes={rule.harness_types} />
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  )}
                </div>
              </div>
            )}
          </>
        )}

        {/* Add/Edit Rule Drawer */}
        <Drawer
          open={showAddDrawer}
          onClose={() => {
            setShowAddDrawer(false);
            setEditingRule(null);
          }}
          title={editingRule ? 'Edit Rule' : 'Add Path Jail Rule'}
          subtitle={editingRule ? `Editing ${editingRule.pattern}` : 'Create a new rule to block paths'}
          width="md"
        >
          <AddRuleForm
            existingRule={editingRule || undefined}
            persistence={persistence}
            roleBlocked={roleBlocked}
            roleReason={gate.reason}
            onSave={handleSaveRule}
            onCancel={() => {
              setShowAddDrawer(false);
              setEditingRule(null);
            }}
          />
        </Drawer>

        {/* Data Source Info Panel */}
        <DataSourceInfo
          pageId="path-jail"
          pageTitle="Path Jailing Rule Editor"
          sources={getPageDataSources('path-jail')}
        />
      </div>
    </GovernPageLayout>
  );
}
