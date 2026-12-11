/**
 * AgentKillSwitchPanel — the UI for the REAL agent kill switch.
 *
 * WHAT MAKES THIS DIFFERENT FROM THE PANEL BELOW IT
 * -------------------------------------------------
 * `EmergencyControls.tsx` renders FIVE Cedar reference designs and applies none of
 * them; it says so. (Counted 2026-11-12 as `learnMoreUrl: CEDAR_DOCS` entries in that
 * file. This line said "eleven" and was corrected after a peer session measured it — a
 * count in a comment that nothing recomputes is exactly the claim this repo keeps
 * finding stale.) This panel calls `governAgentKillSwitchApi`, which reaches
 * `services/govern_agent_killswitch_service.py` and, on a live arm, attaches an inline
 * IAM Deny policy to the selected agent's EXECUTION role. That stops the agent acting
 * mid-session. It is a real outage for one agent, deliberately scoped to one agent, and
 * reversible with disarm.
 *
 * THE SAFETY MODEL, AND WHY EACH PART IS THERE
 * --------------------------------------------
 *  1. The panel is collapsed until asked for, and nothing is fetched until then. A
 *     destructive surface should not be the thing a page warms up on load.
 *  2. Dry run is the default on both arm and disarm, matching the backend's own default.
 *  3. A live arm is unreachable without a successful dry-run PREVIEW of the same inputs.
 *     Editing the reason or the session list invalidates that preview (`previewKey`), so
 *     the thing armed is always the thing previewed.
 *  4. The destructive step additionally requires the operator to TYPE the target agent id.
 *     A fixed word would confirm intent to arm something; the id confirms intent to arm
 *     THIS agent, and picking the wrong row out of a long list is the realistic error.
 *  5. `armed === true` is the only input that renders as armed. `armed: null` renders
 *     UNKNOWN, because an unreadable role is not an all-clear — see
 *     `agentKillSwitchDerive.armedDisplay`.
 *  6. A LIVE arm that applied nothing is called out in rose as "the agent is NOT
 *     contained". "The call succeeded" is not the same statement and is the easy mistake.
 *
 * All arithmetic and every honesty gate lives in `agentKillSwitchDerive.ts`, which is
 * property-tested. This file is rendering.
 */

import { useCallback, useEffect, useMemo, useState } from 'react';
import { Icon, type IconName } from './icons';
import { LiveDataBadge } from './DataSourceIndicator';
import { NotMeasuredChip } from './KpiProvenance';
import {
  governAgentKillSwitchApi,
  governPostureScoreApi,
  type AgentKillSwitchResponse,
  type AgentKillSwitchState,
  type AwsDiscoveredAgent,
  type DimensionScore,
} from '../../api/client';
import {
  armVerdict,
  armabilityFromDimension,
  armedDisplay,
  confirmationSatisfied,
  disarmVerdict,
  killSwitchTargets,
  limbRows,
  MAX_REASON_LENGTH,
  parseSessionIds,
  previewKey,
  previewedExpectedRole,
  reasonProblem,
  responseTimestamp,
  unreportedLimbs,
  type Armability,
  type ArmabilityState,
  type ArmedKey,
  type LimbTone,
} from './agentKillSwitchDerive';
// From the pure module, NOT from `ActOnAgentLink.tsx`, which imports `EmergencyControls`
// — the component that renders this panel. See `agentDeepLinkResolve`'s header.
import { resolvePreselectedAgent, selectedIdFromResolution } from './agentDeepLinkResolve';
import { roleGate } from './rbacGate';
import { useCallerRole } from './useCallerRole';

// ───────────────────────────── presentation maps ─────────────────────────────

/**
 * APPLIED is slate-900 rather than emerald on purpose. An applied limb is not "good" —
 * on an arm it means an agent has been stopped, on a disarm it means a deny was removed.
 * It is a definite, serious event in both directions, and a green check would read as
 * success on a containment action.
 */
const LIMB_TONE: Record<LimbTone, { label: string; chip: string; icon: IconName; iconClass: string }> = {
  applied: { label: 'APPLIED', chip: 'bg-slate-900 text-white border-slate-900', icon: 'bolt', iconClass: 'text-slate-700' },
  planned: { label: 'PLANNED', chip: 'bg-blue-100 text-blue-700 border-blue-200', icon: 'beaker', iconClass: 'text-blue-600' },
  skipped: { label: 'SKIPPED', chip: 'bg-slate-100 text-slate-600 border-slate-200', icon: 'minus-circle', iconClass: 'text-slate-500' },
  failed: { label: 'FAILED', chip: 'bg-rose-100 text-rose-700 border-rose-300', icon: 'x-circle', iconClass: 'text-rose-600' },
  unavailable: { label: 'UNAVAILABLE', chip: 'bg-amber-100 text-amber-700 border-amber-200', icon: 'no-symbol', iconClass: 'text-amber-600' },
  unreported: { label: 'DID NOT REPORT', chip: 'bg-amber-100 text-amber-800 border-dashed border-amber-400', icon: 'exclamation-circle', iconClass: 'text-amber-700' },
};

const ARMED_TONE: Record<ArmedKey, { wrap: string; chip: string; icon: IconName; iconClass: string }> = {
  armed: {
    wrap: 'bg-rose-50 border-rose-300',
    chip: 'bg-rose-600 text-white',
    icon: 'stop-circle',
    iconClass: 'text-rose-600',
  },
  'not-armed': {
    wrap: 'bg-emerald-50 border-emerald-200',
    chip: 'bg-emerald-600 text-white',
    icon: 'check-circle',
    iconClass: 'text-emerald-600',
  },
  unknown: {
    wrap: 'bg-amber-50 border-dashed border-amber-400',
    chip: 'bg-amber-500 text-white',
    icon: 'exclamation-circle',
    iconClass: 'text-amber-600',
  },
};

const ARMABILITY_TONE: Record<ArmabilityState, { label: string; text: string; icon: IconName }> = {
  ready: { label: 'Arming can take effect', text: 'text-emerald-700', icon: 'check-circle' },
  unavailable: { label: 'Arming would FAIL', text: 'text-rose-700', icon: 'x-circle' },
  unknown: { label: 'Armability UNKNOWN', text: 'text-amber-700', icon: 'exclamation-circle' },
  'not-probed': { label: 'Armability not probed', text: 'text-slate-600', icon: 'minus-circle' },
};

const BTN_FOCUS = 'focus:outline-none focus-visible:ring-2 focus-visible:ring-offset-1';

// ────────────────────────────────── component ──────────────────────────────────

interface Props {
  /**
   * AWS-discovered agents, already fetched by the parent page so this panel adds no
   * request. `undefined` means the parent supplied no list, which is NOT the same as an
   * empty estate and is rendered differently.
   */
  agents?: AwsDiscoveredAgent[];
  agentsLoading?: boolean;
  agentsError?: string | null;
  /**
   * A kill-switch id carried in by a deep link (`/govern/fleet?agent=…`), read from the
   * URL by `EmergencyControls` so this component stays router-free.
   *
   * ## What this prop may and may not do
   *
   * It may SELECT a target, and only when `resolvePreselectedAgent` matches it against
   * the discovered, targetable agents. It may not touch the reason, the dry-run preview,
   * the acknowledgement or the typed confirmation, and it may not trigger a write. Those
   * four are the whole of the safety model described at the top of this file; a URL that
   * supplied any of them would convert a navigation into an outage, and server-side a
   * forged confirmation is byte-identical to a real one.
   *
   * An unrecognised id deliberately selects NOTHING. Seeding `selectedId` with an id that
   * is not in the `<select>`'s option list renders a picker reading "— select an agent —"
   * while `agentId` is a real non-empty string, so the state read, the reason field and
   * the preview button all activate under a control that looks empty. That is reported as
   * not-found instead, with the requested id named.
   */
  preselectAgentId?: string;
  /**
   * Start expanded. Set by a deep link so an operator who asked for this panel does not
   * land on a collapsed card. Expanding costs the same two READS opening it by hand does
   * (the armability probe and `GET .../state`) and arms nothing.
   */
  defaultOpen?: boolean;
}

export default function AgentKillSwitchPanel({
  agents,
  agentsLoading = false,
  agentsError = null,
  preselectAgentId,
  defaultOpen = false,
}: Props) {
  const [open, setOpen] = useState(!!defaultOpen);

  // Target selection. `manualId` exists because the service's own docstring notes an
  // operator will paste the id they can see on another Govern surface, and because the
  // picker only covers AWS-discovered agents.
  const [selectedId, setSelectedId] = useState('');
  const [manualMode, setManualMode] = useState(false);
  const [manualId, setManualId] = useState('');
  const agentId = (manualMode ? manualId : selectedId).trim();

  // Measured armed state for the selected agent.
  const [state, setState] = useState<AgentKillSwitchState | null>(null);
  const [stateLoading, setStateLoading] = useState(false);
  const [stateError, setStateError] = useState<string | null>(null);

  // Deployment-level armability probe (posture dimension `killswitch_ready`).
  const [armability, setArmability] = useState<Armability>({ state: 'not-probed', detail: null });
  const [armabilityError, setArmabilityError] = useState<string | null>(null);
  // Separate from `not-probed`, which is a VERDICT ("nobody measured this"). The posture
  // dimension takes seconds to answer, and showing its verdict while the call is still in
  // flight would state a conclusion the probe has not reached.
  const [armabilityLoading, setArmabilityLoading] = useState(false);

  // Audit inputs.
  const [reason, setReason] = useState('');
  const [sessionsRaw, setSessionsRaw] = useState('');
  const sessionIds = useMemo(() => parseSessionIds(sessionsRaw), [sessionsRaw]);

  // Two-step arm state.
  const [preview, setPreview] = useState<AgentKillSwitchResponse | null>(null);
  const [previewedKey, setPreviewedKey] = useState<string | null>(null);
  const [armResult, setArmResult] = useState<AgentKillSwitchResponse | null>(null);
  const [armConfirm, setArmConfirm] = useState('');

  // Two-step disarm state.
  //
  // `disarmReason` and `disarmPreviewedKey` were added 2026-11-02. Before that the only
  // disarm UI called `disarm(agentId, false)` — no reason and no expected role — so every
  // live release of a containment wrote an audit row with `reason_supplied: false` and a
  // NULL reason. The examiner-facing record of WHO released containment AND WHY was blank,
  // on the half of the pair whose docstring says releasing containment is as consequential
  // as applying it. The reason is REQUIRED here even though the backend param is optional:
  // the param is optional for backward compatibility on a destructive endpoint, which is
  // not a reason for the product's own surface to omit it.
  const [disarmPreview, setDisarmPreview] = useState<AgentKillSwitchResponse | null>(null);
  const [disarmPreviewedKey, setDisarmPreviewedKey] = useState<string | null>(null);
  const [disarmResult, setDisarmResult] = useState<AgentKillSwitchResponse | null>(null);
  const [disarmConfirm, setDisarmConfirm] = useState('');
  const [disarmReason, setDisarmReason] = useState('');

  const [busy, setBusy] = useState<null | 'preview' | 'arm' | 'disarm-preview' | 'disarm'>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  /**
   * ADMIN, MIRRORING THE SERVER — and all FOUR controls, not just the two destructive ones.
   *
   * `POST /govern/agent-killswitch/{agent_id}/arm` and `.../disarm` are both
   * `require_role(Role.ADMIN)`, read out of `routes/govern_agent_killswitch.py` rather than
   * inferred from how dangerous the act feels. The two PREVIEW buttons call those same two
   * endpoints with `dry_run: true`, so they are gated identically: a dry run the server will
   * 403 is the same defect in a smaller form, and an operator told "preview failed" learns
   * nothing about why.
   *
   * NOT gated, deliberately: `GET .../state` and the `killswitch_ready` posture dimension are
   * `require_role(Role.VIEWER)` reads. "Re-read IAM" must keep working for a read-only user —
   * seeing WHETHER an agent is contained is exactly what a viewer is for, and disabling it
   * would be a UI refusing something the server allows, which is the mirror of the defect
   * this gate closes.
   *
   * `roleRead ? roleLevel : null` makes the first paint `role-unknown` rather than a false
   * accusation: until the identity read settles, an admin must not be told they lack a role
   * they hold. See the long note in `rbacGate.ts`.
   *
   * This is an AFFORDANCE, not the enforcement. The server's 403 still arrives and still
   * renders through `actionError`, whose own sentence already named ADMIN as the requirement.
   */
  const { roleLevel, read: roleRead } = useCallerRole();
  const gate = roleGate(
    roleRead ? roleLevel : null, 'ADMIN', 'Arming or disarming the kill switch',
  );
  const roleBlocked = !gate.allowed;

  const { targets, unsupported } = useMemo(
    () => killSwitchTargets(agents ?? []),
    [agents],
  );

  /**
   * Classify the deep-linked id. `discoveryAnswered` is false while no list exists or one
   * is in flight, which keeps an unanswered read out of the `not-found` verdict — absent
   * is not zero, and unreadable is not absent.
   */
  const preselect = useMemo(
    () => resolvePreselectedAgent({
      requested: preselectAgentId,
      targets,
      discoveryAnswered: agents !== undefined && !agentsLoading,
    }),
    [preselectAgentId, targets, agents, agentsLoading],
  );

  /**
   * Apply a RESOLVED preselect to the picker, once per distinct resolution.
   *
   * `selectedIdFromResolution` is the only producer of this string and returns '' for
   * every kind but `matched`, so neither a malformed nor an unknown id can populate
   * `agentId`. Nothing else is set: no reason, no confirmation, no acknowledgement, no
   * preview — see the `preselectAgentId` prop docs.
   *
   * `appliedPreselect` makes this idempotent per id so a later manual change by the
   * operator is not overwritten when `targets` re-resolves (the parent refetches the
   * fleet, which produces a new array identity on every poll).
   */
  const [appliedPreselect, setAppliedPreselect] = useState<string | null>(null);
  useEffect(() => {
    if (preselect.kind !== 'matched') return;
    if (appliedPreselect === preselect.requested) return;
    const resolvedId = selectedIdFromResolution(preselect);
    if (!resolvedId) return;
    setAppliedPreselect(preselect.requested);
    setManualMode(false);
    setSelectedId(resolvedId);
  }, [preselect, appliedPreselect]);

  const reasonIssue = reasonProblem(reason);
  const currentKey = agentId ? previewKey(agentId, reason, sessionIds) : null;
  const previewCoversInputs = previewedKey !== null && previewedKey === currentKey;

  /**
   * The role the dry run resolved, pinned onto the live arm as `expected_role`. Derived in
   * `agentKillSwitchDerive` rather than here, because vitest runs this suite with no jsdom
   * and no RTL: a gate living in the panel cannot be tested, and this one guards a
   * destructive write. See `previewedExpectedRole` for why null is never coerced to `''`.
   */
  const previewedRole = useMemo(() => previewedExpectedRole(preview), [preview]);

  /**
   * The disarm half of the same two guards. `previewKey` is reused with an EMPTY session
   * list because disarm takes no session ids, so the only inputs are the agent and the
   * reason — editing the reason after previewing invalidates the preview rather than
   * releasing containment with a justification nobody previewed.
   */
  const disarmReasonIssue = reasonProblem(disarmReason);
  const disarmCurrentKey = agentId ? previewKey(agentId, disarmReason, []) : null;
  const disarmPreviewCoversInputs =
    disarmPreviewedKey !== null && disarmPreviewedKey === disarmCurrentKey;
  const disarmPreviewedRole = useMemo(
    () => previewedExpectedRole(disarmPreview),
    [disarmPreview],
  );

  /** Clears everything derived from a target or from the audit inputs. */
  const resetFlow = useCallback(() => {
    setPreview(null);
    setPreviewedKey(null);
    setArmResult(null);
    setArmConfirm('');
    setDisarmPreview(null);
    setDisarmPreviewedKey(null);
    setDisarmResult(null);
    setDisarmConfirm('');
    setDisarmReason('');
    setActionError(null);
  }, []);

  // Probe armability once, on first open. Deployment-level, so it does not depend on the
  // selected agent — and lazy, so a destructive panel nobody opened costs nothing.
  useEffect(() => {
    if (!open || armability.state !== 'not-probed' || armabilityError) return;
    let cancelled = false;
    setArmabilityLoading(true);
    (async () => {
      try {
        const dim: DimensionScore = await governPostureScoreApi.dimension('killswitch_ready');
        if (cancelled) return;
        setArmability(armabilityFromDimension(dim));
      } catch (err) {
        if (cancelled) return;
        setArmabilityError(err instanceof Error ? err.message : 'Armability probe failed');
      } finally {
        if (!cancelled) setArmabilityLoading(false);
      }
    })();
    return () => { cancelled = true; };
  }, [open, armability.state, armabilityError]);

  const loadState = useCallback(async (id: string) => {
    if (!id) {
      setState(null);
      setStateError(null);
      return;
    }
    setStateLoading(true);
    setStateError(null);
    try {
      const s = await governAgentKillSwitchApi.state(id);
      setState(s);
    } catch (err) {
      setState(null);
      setStateError(err instanceof Error ? err.message : 'Could not read the armed state');
    } finally {
      setStateLoading(false);
    }
  }, []);

  // Read the armed state whenever the target changes.
  useEffect(() => {
    if (!open) return;
    resetFlow();
    void loadState(agentId);
  }, [open, agentId, loadState, resetFlow]);

  const runPreview = async () => {
    if (!agentId || reasonIssue || roleBlocked) return;
    setBusy('preview');
    setActionError(null);
    setArmResult(null);
    setArmConfirm('');
    try {
      const resp = await governAgentKillSwitchApi.arm(agentId, reason.trim(), true, sessionIds);
      setPreview(resp);
      setPreviewedKey(previewKey(agentId, reason, sessionIds));
    } catch (err) {
      setPreview(null);
      setPreviewedKey(null);
      setActionError(err instanceof Error ? err.message : 'Preview failed');
    } finally {
      setBusy(null);
    }
  };

  const runArm = async () => {
    // Belt and braces: the button is disabled unless all three hold, and the handler
    // re-checks, because this is the one call in the panel that causes an outage.
    if (!agentId || reasonIssue || !previewCoversInputs || roleBlocked) return;
    if (!confirmationSatisfied(armConfirm, agentId)) return;
    setBusy('arm');
    setActionError(null);
    try {
      // PIN THE ROLE THE OPERATOR WAS SHOWN. Read off `preview`, which is the dry-run this
      // arm is gated on, so the value sent is exactly the one rendered next to the arm
      // button. Deliberately NOT re-read from `state` or re-fetched: re-resolving the role
      // here would confirm the role as it is NOW, which is the thing in question, and the
      // guard would pass unconditionally.
      //
      // `previewedRole` being null is a real case, not a defect - an unreadable execution
      // role resolves the access-revocation limb with no `target`. Then no role was shown,
      // so there is no expectation to state, and the backend treats absent as exactly that.
      // The surface says which of the two happened rather than leaving it silent.
      const resp = await governAgentKillSwitchApi.arm(
        agentId, reason.trim(), false, sessionIds, previewedRole,
      );
      setArmResult(resp);
      setArmConfirm('');
      await loadState(agentId);
    } catch (err) {
      setActionError(err instanceof Error ? err.message : 'Arm failed');
    } finally {
      setBusy(null);
    }
  };

  const runDisarmPreview = async () => {
    if (!agentId || disarmReasonIssue || roleBlocked) return;
    setBusy('disarm-preview');
    setActionError(null);
    setDisarmResult(null);
    setDisarmConfirm('');
    try {
      // The reason is sent on the dry run too. It is not stored for a dry run (the backend
      // only records on the live call), but sending the same arguments is what makes the
      // preview a preview of THIS request rather than of a different one.
      const resp = await governAgentKillSwitchApi.disarm(agentId, true, disarmReason.trim());
      setDisarmPreview(resp);
      setDisarmPreviewedKey(previewKey(agentId, disarmReason, []));
    } catch (err) {
      setDisarmPreview(null);
      setDisarmPreviewedKey(null);
      setActionError(err instanceof Error ? err.message : 'Disarm preview failed');
    } finally {
      setBusy(null);
    }
  };

  const runDisarm = async () => {
    // Same three conditions as the arm handler, re-checked here as well as on the button.
    // A disarm is as consequential as an arm in the opposite direction, and its failure
    // mode is the silent one: a disarm landing on a role the agent has left releases every
    // other occupant of that role while reporting success.
    if (!agentId || !disarmPreview || disarmReasonIssue || !disarmPreviewCoversInputs) return;
    if (roleBlocked) return;
    if (!confirmationSatisfied(disarmConfirm, agentId)) return;
    setBusy('disarm');
    setActionError(null);
    try {
      // PIN THE ROLE THE OPERATOR WAS SHOWN, read off the DISARM dry run. `null` is a real
      // case and must not become `''` — see `previewedExpectedRole`.
      const resp = await governAgentKillSwitchApi.disarm(
        agentId, false, disarmReason.trim(), disarmPreviewedRole,
      );
      setDisarmResult(resp);
      setDisarmConfirm('');
      await loadState(agentId);
    } catch (err) {
      setActionError(err instanceof Error ? err.message : 'Disarm failed');
    } finally {
      setBusy(null);
    }
  };

  const armedView = state ? armedDisplay(state) : null;
  const armTone = ARMABILITY_TONE[armability.state];

  return (
    <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 shadow-sm overflow-hidden">
      {/* Header */}
      <div className="flex items-center justify-between gap-3 px-4 py-3 border-b border-slate-100">
        <div className="flex items-center gap-3 min-w-0">
          <div className="w-9 h-9 rounded-lg bg-rose-100 flex items-center justify-center flex-shrink-0">
            <Icon name="shield-exclamation" className="w-4.5 h-4.5 text-rose-600" strokeWidth={2} />
          </div>
          <div className="min-w-0">
            <div className="text-sm font-semibold text-slate-900">Agent Kill Switch</div>
            <div className="text-[10px] text-slate-500 leading-snug">
              HKMA R.4.3. Attaches a real IAM Deny to one agent&apos;s execution role, which binds
              mid-session. Dry run by default; a live arm needs a preview plus a typed confirmation.
            </div>
          </div>
        </div>
        <div className="flex items-center gap-2 flex-shrink-0">
          <span
            className="text-[9px] px-1.5 py-0.5 rounded bg-rose-100 text-rose-700 font-semibold uppercase tracking-wide"
            title="Unlike the Cedar reference designs below, this control calls AWS. A live arm stops the selected agent."
          >
            Live control
          </span>
          <button
            onClick={() => setOpen(o => !o)}
            aria-expanded={open}
            className={`flex items-center gap-1 px-2 py-1 text-[10px] font-medium rounded border border-slate-200 text-slate-700 hover:bg-slate-50 transition-colors ${BTN_FOCUS} focus-visible:ring-slate-400`}
          >
            <Icon name={open ? 'chevron-up' : 'chevron-down'} className="w-3 h-3" strokeWidth={2} />
            {open ? 'Close' : 'Open kill switch'}
          </button>
        </div>
      </div>

      {!open && (
        <div className="px-4 py-2 bg-slate-50/50 text-[10px] text-slate-500">
          Collapsed, and nothing has been requested from AWS. Open to select an agent, read its
          measured armed state, and preview what arming would do.
        </div>
      )}

      {open && (
        <div className="p-4 space-y-4">
          {/* ───────────── WHY THE CONTROLS ARE DISABLED, ON SCREEN ─────────────
              A `title=` is the reason a user finds AFTER wondering why a button is dead.
              This is the sentence that stops them wondering, and it renders only when it
              applies — an admin sees nothing here. `role-unknown` and `role-insufficient`
              read differently on purpose: one says "we could not tell", the other says
              "you may not". Collapsing them would tell an admin whose identity read failed
              that they lack a role they hold.

              A `div`, not a `<p>`: this file is outside the model module's prose ceiling,
              but the notice is copied across four surfaces and two of them are enrolled at
              zero, so one shape for all four. */}
          {gate.reason && (
            <div className="rounded-lg border border-amber-200 bg-amber-50/70 px-3 py-2 text-[11px] text-amber-900 flex items-start gap-2">
              <Icon name="lock-closed" className="w-3.5 h-3.5 mt-0.5 flex-shrink-0" strokeWidth={2} />
              <span>{gate.reason}</span>
            </div>
          )}

          {/* ───────────── Armability (deployment-level) ───────────── */}
          <div className="rounded-lg border border-slate-200 bg-slate-50/60 p-3">
            <div className="flex items-start gap-2">
              <Icon
                name={armabilityLoading ? 'spinner' : armTone.icon}
                className={`w-4 h-4 mt-0.5 flex-shrink-0 ${armabilityLoading ? 'text-slate-400 animate-spin' : armTone.text}`}
                strokeWidth={2}
              />
              <div className="min-w-0">
                <div className={`text-[11px] font-semibold ${armabilityLoading ? 'text-slate-600' : armTone.text}`}>
                  {armabilityLoading ? 'Probing armability…' : armTone.label}
                </div>
                <p className="text-[10px] text-slate-600 mt-0.5 leading-relaxed">
                  {armabilityLoading
                    ? 'Simulating the IAM grant this backend would need. No verdict yet — this is not the same as unmeasured.'
                    : armabilityError
                      ? `The armability probe could not be read (${armabilityError}), so whether this deployment can arm anything is unknown.`
                      : armability.detail
                        ?? 'The killswitch_ready posture dimension carried no armability finding, so this has not been measured.'}
                </p>
                <p className="text-[9px] text-slate-500 mt-1 leading-relaxed">
                  Measured by simulating <code className="font-mono">iam:PutRolePolicy</code> against the
                  BACKEND&apos;s own role, so it is a property of this deployment and not of the agent you
                  select. It is a warning, not a gate: a permissions boundary on the target role can make
                  a &ldquo;ready&rdquo; deployment fail, and a simulation that could not run reports unknown
                  rather than false.
                </p>
              </div>
            </div>
          </div>

          {/* ───────────── The deep-linked target, if any ─────────────
              Four verdicts, four different statements. The one that matters is
              `not-found`: it names the requested id and selects NOTHING, because a picker
              reading "— select an agent —" over a non-empty `agentId` would activate the
              state read, the reason field and the preview button under a control that
              looks empty. None of these branches touches the reason, the preview, the
              acknowledgement or the typed confirmation. */}
          {preselect.kind !== 'none' && (
            <div
              className={`rounded-lg border p-3 ${
                preselect.kind === 'matched'
                  ? 'border-blue-200 bg-blue-50/60'
                  : preselect.kind === 'pending'
                    ? 'border-slate-200 bg-slate-50/60'
                    : 'border-dashed border-amber-400 bg-amber-50/60'
              }`}
            >
              <div className="flex items-start gap-2">
                <Icon
                  name={
                    preselect.kind === 'matched'
                      ? 'link'
                      : preselect.kind === 'pending'
                        ? 'spinner'
                        : 'exclamation-circle'
                  }
                  className={`w-4 h-4 mt-0.5 flex-shrink-0 ${
                    preselect.kind === 'matched'
                      ? 'text-blue-600'
                      : preselect.kind === 'pending'
                        ? 'text-slate-400 animate-spin'
                        : 'text-amber-700'
                  }`}
                  strokeWidth={2}
                />
                <div className="min-w-0">
                  {preselect.kind === 'matched' && (
                    <>
                      <div className="text-[11px] font-semibold text-blue-800">
                        Preselected from a link: {preselect.target.name}
                      </div>
                      <p className="text-[10px] text-slate-600 mt-0.5 leading-relaxed">
                        A link selected this agent and read its armed state. That is all it did —
                        nothing is armed, no reason has been entered, and the typed confirmation
                        below is empty. A URL cannot arm, acknowledge or confirm anything.
                      </p>
                      <code className="block text-[9px] font-mono text-slate-500 mt-1 break-all">
                        {preselect.target.killSwitchId}
                      </code>
                    </>
                  )}

                  {preselect.kind === 'pending' && (
                    <>
                      <div className="text-[11px] font-semibold text-slate-600">
                        Resolving the linked agent…
                      </div>
                      <p className="text-[10px] text-slate-600 mt-0.5 leading-relaxed">
                        A link asked for <code className="font-mono break-all">{preselect.requested}</code>.
                        AWS discovery has not answered yet, so whether this agent exists is not known —
                        which is not the same as it being missing. Nothing is selected until it matches.
                      </p>
                    </>
                  )}

                  {preselect.kind === 'not-found' && (
                    <>
                      <div className="text-[11px] font-semibold text-amber-800">
                        The linked agent was not found — nothing is selected
                      </div>
                      <p className="text-[10px] text-slate-600 mt-0.5 leading-relaxed">
                        A link asked for <code className="font-mono break-all">{preselect.requested}</code>,
                        which matches none of the {preselect.discovered} targetable agent(s) AWS discovery
                        returned. The picker was left empty on purpose: a selection you cannot see is not a
                        selection. Matching is exact and case-sensitive, so a case difference reports here
                        rather than selecting a different agent.
                      </p>
                    </>
                  )}

                  {preselect.kind === 'malformed' && (
                    <>
                      <div className="text-[11px] font-semibold text-amber-800">
                        The linked agent id is not usable — nothing is selected
                      </div>
                      <p className="text-[10px] text-slate-600 mt-0.5 leading-relaxed">
                        A link asked for <code className="font-mono break-all">{preselect.requested}</code>.
                        {' '}{preselect.reason}
                      </p>
                    </>
                  )}

                  {(preselect.kind === 'not-found' || preselect.kind === 'malformed') && (
                    <button
                      onClick={() => { setManualMode(true); setManualId(preselect.requested); }}
                      className={`mt-2 inline-flex items-center gap-1 px-2 py-1 text-[10px] font-medium rounded border border-amber-300 bg-white text-amber-800 hover:bg-amber-50 ${BTN_FOCUS} focus-visible:ring-amber-400`}
                    >
                      <Icon name="pencil" className="w-3 h-3" strokeWidth={2} />
                      Put this id in the manual field anyway
                    </button>
                  )}
                  {(preselect.kind === 'not-found' || preselect.kind === 'malformed') && (
                    <p className="text-[9px] text-slate-500 mt-1 leading-relaxed">
                      That is an explicit operator action, not something the link did. It only fills the
                      field and reads the armed state; arming still needs a reason, a dry run and the id
                      typed by hand.
                    </p>
                  )}
                </div>
              </div>
            </div>
          )}

          {/* ───────────── Target selection ───────────── */}
          <div>
            <div className="flex items-center justify-between mb-1.5">
              <label htmlFor="ks-agent" className="text-[10px] font-semibold text-slate-700 uppercase tracking-wide">
                Agent to act on
              </label>
              <button
                onClick={() => { setManualMode(m => !m); }}
                className={`text-[10px] text-blue-600 hover:text-blue-700 font-medium rounded ${BTN_FOCUS} focus-visible:ring-blue-400`}
              >
                {manualMode ? 'Choose from discovered agents' : 'Enter an agent id manually'}
              </button>
            </div>

            {manualMode ? (
              <>
                <input
                  id="ks-agent"
                  type="text"
                  value={manualId}
                  onChange={e => setManualId(e.target.value)}
                  placeholder="agentcore-<runtimeId> or bedrock-<agentId>"
                  className="w-full px-2.5 py-1.5 text-xs font-mono border border-slate-300 rounded-lg bg-white text-slate-900 focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-400"
                />
                <p className="text-[9px] text-slate-500 mt-1">
                  The prefix selects which control-plane API resolves the execution role. A bare id makes
                  the backend try both platforms, so prefer the prefixed form you can see elsewhere in Govern.
                </p>
              </>
            ) : (
              <>
                <select
                  id="ks-agent"
                  value={selectedId}
                  onChange={e => setSelectedId(e.target.value)}
                  disabled={targets.length === 0}
                  className="w-full px-2.5 py-1.5 text-xs border border-slate-300 rounded-lg bg-white text-slate-900 disabled:bg-slate-100 disabled:text-slate-400 focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-400"
                >
                  <option value="">— select an agent —</option>
                  {targets.map(t => (
                    <option key={t.killSwitchId} value={t.killSwitchId}>
                      {t.name} · {t.platform}{t.status ? ` · ${t.status}` : ''}
                    </option>
                  ))}
                </select>
                <div className="text-[9px] text-slate-500 mt-1 space-y-0.5">
                  {agentsLoading && <div>Loading the discovered-agent list…</div>}
                  {agentsError && <div className="text-amber-700">Agent discovery failed ({agentsError}). Use the manual id field.</div>}
                  {agents === undefined && !agentsLoading && !agentsError && (
                    <div>No agent list was supplied to this panel — which is not the same as an empty estate. Use the manual id field.</div>
                  )}
                  {agents !== undefined && !agentsLoading && !agentsError && targets.length === 0 && (
                    <div>No targetable agents in the discovery result. The kill switch acts on a real execution role, so there is nothing to select.</div>
                  )}
                  {targets.length > 0 && (
                    <div>{targets.length} targetable agent(s) from AWS discovery.</div>
                  )}
                  {unsupported.length > 0 && (
                    <div className="text-amber-700">
                      {unsupported.length} discovered agent(s) are NOT targetable — their platform does not
                      map to a kill-switch id, and guessing one could arm the wrong role.
                    </div>
                  )}
                </div>
              </>
            )}
          </div>

          {/* ───────────── Measured armed state ───────────── */}
          {agentId && (
            <div>
              <div className="flex items-center justify-between mb-1.5">
                <span className="text-[10px] font-semibold text-slate-700 uppercase tracking-wide">Current state</span>
                <div className="flex items-center gap-2">
                  {/* A LiveDataBadge with live={false} renders as the Demo badge, which
                      would be the wrong word here: an unreadable execution role is not
                      seeded data, it is an absent measurement. So the Live badge is shown
                      only for a genuine IAM read and the not-measured chip otherwise. */}
                  {state && state.live && (
                    <LiveDataBadge live source={state.source} detail={state.note ?? undefined} />
                  )}
                  {state && !state.live && (
                    <NotMeasuredChip title={state.note ?? 'IAM was not read, so the armed state is unknown.'} />
                  )}
                  <button
                    onClick={() => void loadState(agentId)}
                    disabled={stateLoading}
                    // A READ, deliberately open to every role: GET .../state is
                    // require_role(Role.VIEWER). `data-viewer-ok` tells the RBAC census
                    // apart from a write control whose blocker was dropped; over-gating
                    // this would refuse an operator a read they hold.
                    data-viewer-ok="GET /govern/agent-killswitch/{agent_id}/state"
                    className={`flex items-center gap-1 text-[10px] text-slate-600 hover:text-slate-800 font-medium rounded disabled:opacity-50 ${BTN_FOCUS} focus-visible:ring-slate-400`}
                  >
                    <Icon name={stateLoading ? 'spinner' : 'arrow-path'} className={`w-3 h-3 ${stateLoading ? 'animate-spin' : ''}`} strokeWidth={2} />
                    Re-read IAM
                  </button>
                </div>
              </div>

              {stateLoading && (
                <div className="rounded-lg border border-slate-200 bg-white p-3 text-[11px] text-slate-500">
                  Reading IAM for <code className="font-mono">{agentId}</code>…
                </div>
              )}

              {!stateLoading && stateError && (
                <div className="rounded-lg border border-dashed border-amber-400 bg-amber-50 p-3">
                  <div className="flex items-center gap-2">
                    <Icon name="exclamation-circle" className="w-4 h-4 text-amber-600" strokeWidth={2} />
                    <span className="text-[11px] font-semibold text-amber-800">UNKNOWN</span>
                  </div>
                  <p className="text-[10px] text-amber-700 mt-1 leading-relaxed">
                    The state call failed ({stateError}), so whether this agent is armed is unknown. This is
                    not a statement that the kill switch is off.
                  </p>
                </div>
              )}

              {!stateLoading && !stateError && armedView && (
                <div className={`rounded-lg border p-3 ${ARMED_TONE[armedView.key].wrap}`}>
                  <div className="flex items-center gap-2 flex-wrap">
                    <Icon name={ARMED_TONE[armedView.key].icon} className={`w-4 h-4 ${ARMED_TONE[armedView.key].iconClass}`} strokeWidth={2} />
                    <span className={`text-[9px] px-1.5 py-0.5 rounded font-bold tracking-wide ${ARMED_TONE[armedView.key].chip}`}>
                      {armedView.label}
                    </span>
                    <span className="text-[11px] font-medium text-slate-800 truncate">{state?.agent_id}</span>
                    {state?.role_arn && (
                      <span className="text-[9px] font-mono text-slate-500 ml-auto" title="Masked server-side; never a full ARN.">
                        role {state.role_arn}
                      </span>
                    )}
                  </div>
                  <p className="text-[10px] text-slate-700 mt-1.5 leading-relaxed">{armedView.basis}</p>
                  {state?.note && <p className="text-[9px] text-slate-500 mt-1 leading-relaxed">{state.note}</p>}
                </div>
              )}
            </div>
          )}

          {/* ───────────── Audit inputs ───────────── */}
          {agentId && (
            <div className="space-y-3">
              <div>
                <label htmlFor="ks-reason" className="block text-[10px] font-semibold text-slate-700 uppercase tracking-wide mb-1.5">
                  Reason <span className="text-rose-600">(required)</span>
                </label>
                <textarea
                  id="ks-reason"
                  value={reason}
                  onChange={e => setReason(e.target.value)}
                  rows={2}
                  maxLength={MAX_REASON_LENGTH}
                  placeholder="Why this agent is being contained — e.g. the incident id and what it is doing."
                  aria-invalid={reasonIssue !== null}
                  className="w-full px-2.5 py-1.5 text-xs border border-slate-300 rounded-lg bg-white text-slate-900 focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-400"
                />
                <div className="flex items-start justify-between gap-2 mt-1">
                  <p className={`text-[9px] leading-relaxed ${reasonIssue ? 'text-rose-600' : 'text-slate-500'}`}>
                    {reasonIssue
                      ?? 'Stored on the arm record as the audit trail HKMA R.4 expects, alongside the authenticated principal.'}
                  </p>
                  <span className="text-[9px] text-slate-400 flex-shrink-0">{reason.trim().length}/{MAX_REASON_LENGTH}</span>
                </div>
              </div>

              <div>
                <label htmlFor="ks-sessions" className="block text-[10px] font-semibold text-slate-700 uppercase tracking-wide mb-1.5">
                  Runtime session ids <span className="text-slate-400 font-normal normal-case">(optional)</span>
                </label>
                <textarea
                  id="ks-sessions"
                  value={sessionsRaw}
                  onChange={e => setSessionsRaw(e.target.value)}
                  rows={2}
                  placeholder="Session ids, separated by commas or newlines."
                  className="w-full px-2.5 py-1.5 text-xs font-mono border border-slate-300 rounded-lg bg-white text-slate-900 focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-400"
                />
                <p className="text-[9px] text-slate-500 mt-1 leading-relaxed">
                  {sessionIds.length > 0
                    ? `${sessionIds.length} id(s) parsed. `
                    : 'None supplied, so the session-termination limb will be SKIPPED. '}
                  AWS exposes no enumeration of live runtime sessions, so this field can only cover ids you
                  already hold — leaving it empty is NOT evidence that no sessions are running. Access
                  revocation binds regardless of session. Terminated sessions are not restored by disarming.
                </p>
              </div>
            </div>
          )}

          {actionError && (
            <div className="rounded-lg border border-rose-300 bg-rose-50 p-3">
              <div className="flex items-start gap-2">
                <Icon name="x-circle" className="w-4 h-4 text-rose-600 mt-0.5 flex-shrink-0" strokeWidth={2} />
                <div>
                  <div className="text-[11px] font-semibold text-rose-800">Request failed</div>
                  <p className="text-[10px] text-rose-700 mt-0.5 leading-relaxed">{actionError}</p>
                  <p className="text-[9px] text-rose-600 mt-1 leading-relaxed">
                    Arming and disarming require the ADMIN role; reading state requires VIEWER. A refusal here
                    means nothing was applied — it is not a report about the agent&apos;s state.
                  </p>
                </div>
              </div>
            </div>
          )}

          {/* ───────────── Step 1: preview ───────────── */}
          {agentId && (
            <div className="rounded-lg border border-blue-200 bg-blue-50/60 p-3">
              <div className="flex items-center justify-between gap-2 mb-2">
                <div className="flex items-center gap-2">
                  <span className="text-[9px] px-1.5 py-0.5 rounded bg-blue-600 text-white font-bold">STEP 1</span>
                  <span className="text-[11px] font-semibold text-slate-900">Preview — dry run</span>
                </div>
                <button
                  onClick={() => void runPreview()}
                  disabled={busy !== null || reasonIssue !== null || roleBlocked}
                  title={gate.reason ?? undefined}
                  className={`flex items-center gap-1.5 px-3 py-1.5 text-[11px] font-medium rounded-lg bg-blue-600 hover:bg-blue-700 text-white transition-colors disabled:opacity-50 disabled:cursor-not-allowed ${BTN_FOCUS} focus-visible:ring-blue-500`}
                >
                  <Icon name={busy === 'preview' ? 'spinner' : 'beaker'} className={`w-3 h-3 ${busy === 'preview' ? 'animate-spin' : ''}`} strokeWidth={2} />
                  Preview what arming would do
                </button>
              </div>
              <p className="text-[9px] text-slate-600 leading-relaxed">
                Calls arm with <code className="font-mono">dry_run: true</code>. No AWS write happens. The plan
                follows the same code path as a live arm, limb by limb, so what it reports is what an armed run
                would attempt.
              </p>
              {preview && (
                <div className="mt-3">
                  <ResponseView resp={preview} kind="arm" />
                  {!previewCoversInputs && (
                    <p className="text-[10px] text-amber-700 mt-2 leading-relaxed">
                      The reason or session list changed after this preview ran, so it no longer describes what
                      would be armed. Preview again before arming.
                    </p>
                  )}
                </div>
              )}
            </div>
          )}

          {/* ───────────── Step 2: live arm ───────────── */}
          {agentId && (
            <div className="rounded-lg border-2 border-rose-300 bg-rose-50 p-3">
              <div className="flex items-center gap-2 mb-2">
                <span className="text-[9px] px-1.5 py-0.5 rounded bg-rose-600 text-white font-bold">STEP 2</span>
                <span className="text-[11px] font-semibold text-rose-900">Arm for real — destructive</span>
              </div>

              <ul className="space-y-1 mb-2.5">
                {[
                  <>Attaches inline IAM policy <code className="font-mono">AvaAgentKillSwitchDeny</code> to this agent&apos;s EXECUTION role, denying <code className="font-mono">bedrock:InvokeModel*</code>, <code className="font-mono">bedrock:Converse*</code>, <code className="font-mono">bedrock:InvokeAgent</code> and <code className="font-mono">bedrock-agentcore:*</code> on all resources.</>,
                  <>IAM Deny overrides the role&apos;s existing Allows, so the agent stops acting <strong>mid-session</strong>, not at the next invocation. This is an outage for this agent.</>,
                  <>Calls <code className="font-mono">StopRuntimeSession</code> for every session id supplied above. Terminating a session is <strong>not</strong> reversible; disarming does not resume stopped work.</>,
                  /* Was: "Scoped to this one execution role. Other agents are untouched."
                     The first clause is true and the second does not follow from it.
                     Execution roles are SHARED across agents on this estate, so a Deny
                     written for one named agent stops every agent sitting on the same
                     role. "Scoped to one role" and "scoped to one agent" are different
                     statements, and the reassuring one was the one on screen next to the
                     arm button. This panel has no measured sibling count to show — the
                     per-agent arm response carries no blast radius — so it states the
                     shape and points at the surface that does measure it, rather than
                     printing a number nothing counted. */
                  <>Scoped to this one execution role — which is <strong>not</strong> the same as this one agent. Execution roles are shared, so every agent on this role stops too. The Fleet Controls dry run below reports the real reach (agents requested vs agents reached); this panel does not measure it.</>,
                  /* Which of the two pinning cases applies is stated, not left silent. The
                     operator approves a plan against a role they were SHOWN; if the agent
                     has since moved to a different role, the backend refuses the write
                     rather than redirecting it. When the dry run could not resolve a role
                     there is nothing to pin, and saying so is the honest reading - the
                     reassuring half-truth would be to claim the pin unconditionally. */
                  previewedRole
                    ? <>Pinned to the role shown above (<code className="font-mono">{previewedRole}</code>). If this agent has moved to a different execution role since the preview, the access-revocation limb is <strong>REFUSED</strong> rather than written to a role you did not approve.</>
                    : <>The dry run could not resolve an execution role, so this arm states <strong>no expected role</strong> and cannot be pinned to one. The role is re-confirmed immediately before the write regardless, but the approve-one-role / write-another check is unavailable for this agent.</>,
                  <>Access revocation is reversible with disarm.</>,
                ].map((line, i) => (
                  <li key={i} className="flex items-start gap-1.5 text-[10px] text-rose-800 leading-relaxed">
                    <Icon name="exclamation-triangle" className="w-3 h-3 text-rose-600 mt-0.5 flex-shrink-0" strokeWidth={2} />
                    <span>{line}</span>
                  </li>
                ))}
              </ul>

              {armability.state === 'unavailable' && (
                <p className="text-[10px] text-rose-800 bg-rose-100 border border-rose-300 rounded px-2 py-1.5 mb-2.5 leading-relaxed">
                  The armability probe simulated <code className="font-mono">iam:PutRolePolicy</code> as denied for
                  this backend, so this arm will most likely report FAILED and leave the agent running. Fix the
                  grant rather than relying on this button during an incident.
                </p>
              )}

              {!previewCoversInputs ? (
                <p className="text-[10px] text-rose-700 leading-relaxed">
                  Blocked until Step 1 has previewed these exact inputs. A live arm is never one click, and it
                  is never against inputs nobody previewed.
                </p>
              ) : (
                <>
                  <label htmlFor="ks-arm-confirm" className="block text-[10px] font-semibold text-rose-900 mb-1">
                    Type the agent id to confirm: <code className="font-mono bg-white/70 px-1 py-0.5 rounded select-all">{agentId}</code>
                  </label>
                  <div className="flex items-center gap-2">
                    <input
                      id="ks-arm-confirm"
                      type="text"
                      value={armConfirm}
                      onChange={e => setArmConfirm(e.target.value)}
                      autoComplete="off"
                      placeholder="Type the id exactly"
                      className="flex-1 px-2.5 py-1.5 text-xs font-mono border border-rose-300 rounded-lg bg-white text-slate-900 focus:outline-none focus-visible:ring-2 focus-visible:ring-rose-400"
                    />
                    <button
                      onClick={() => void runArm()}
                      disabled={busy !== null || reasonIssue !== null || !confirmationSatisfied(armConfirm, agentId) || roleBlocked}
                      title={gate.reason ?? undefined}
                      className={`flex items-center gap-1.5 px-3 py-1.5 text-[11px] font-semibold rounded-lg bg-rose-600 hover:bg-rose-700 text-white transition-colors disabled:opacity-50 disabled:cursor-not-allowed ${BTN_FOCUS} focus-visible:ring-rose-500`}
                    >
                      <Icon name={busy === 'arm' ? 'spinner' : 'stop-circle'} className={`w-3.5 h-3.5 ${busy === 'arm' ? 'animate-spin' : ''}`} strokeWidth={2} />
                      Arm now (dry_run: false)
                    </button>
                  </div>
                </>
              )}

              {armResult && (
                <div className="mt-3">
                  <ResponseView resp={armResult} kind="arm" />
                </div>
              )}
            </div>
          )}

          {/* ───────────── Disarm ───────────── */}
          {agentId && (
            <div className="rounded-lg border border-slate-300 bg-white p-3">
              <div className="flex items-center justify-between gap-2 mb-2">
                <div className="flex items-center gap-2">
                  <Icon name="arrow-uturn-left" className="w-4 h-4 text-slate-600" strokeWidth={2} />
                  <span className="text-[11px] font-semibold text-slate-900">Disarm — remove the deny policy</span>
                </div>
                <button
                  onClick={() => void runDisarmPreview()}
                  disabled={busy !== null || disarmReasonIssue !== null || roleBlocked}
                  title={gate.reason ?? undefined}
                  className={`flex items-center gap-1.5 px-2.5 py-1 text-[10px] font-medium rounded-lg border border-slate-300 text-slate-700 hover:bg-slate-50 transition-colors disabled:opacity-50 ${BTN_FOCUS} focus-visible:ring-slate-400`}
                >
                  <Icon name={busy === 'disarm-preview' ? 'spinner' : 'beaker'} className={`w-3 h-3 ${busy === 'disarm-preview' ? 'animate-spin' : ''}`} strokeWidth={2} />
                  Preview disarm
                </button>
              </div>
              <p className="text-[9px] text-slate-500 leading-relaxed">
                Deletes <code className="font-mono">AvaAgentKillSwitchDeny</code> from the execution role, restoring
                the role&apos;s own grants. Dry run first, symmetrically with arm — it is still a real IAM write.
                It does not resume terminated sessions, and an already-absent policy reports APPLIED because that
                is the desired end state.
              </p>

              {/* A REASON IS REQUIRED HERE, and it did not used to exist at all. This block
                  called `disarm(agentId, false)`, so every live release wrote an audit row
                  with `reason_supplied: false` and a NULL reason — the examiner-facing
                  record of why containment was lifted was blank, while the arm half pinned
                  both a reason and a role. The backend param is optional only for backward
                  compatibility on a destructive endpoint; the product's own surface has no
                  reason to omit it. `reasonProblem` is the same validator the arm reason
                  uses, so the two cannot drift. */}
              <div className="mt-3">
                <label htmlFor="ks-disarm-reason" className="block text-[10px] font-semibold text-slate-700 uppercase tracking-wide mb-1.5">
                  Reason for release <span className="text-rose-600">(required)</span>
                </label>
                <textarea
                  id="ks-disarm-reason"
                  value={disarmReason}
                  onChange={e => setDisarmReason(e.target.value)}
                  rows={2}
                  maxLength={MAX_REASON_LENGTH}
                  placeholder="Why containment is being lifted — e.g. the incident id and what was remediated."
                  aria-invalid={disarmReasonIssue !== null}
                  className="w-full px-2.5 py-1.5 text-xs border border-slate-300 rounded-lg bg-white text-slate-900 focus:outline-none focus-visible:ring-2 focus-visible:ring-slate-400"
                />
                <div className="flex items-start justify-between gap-2 mt-1">
                  <p className={`text-[9px] leading-relaxed ${disarmReasonIssue ? 'text-rose-600' : 'text-slate-500'}`}>
                    {disarmReasonIssue
                      ?? 'Stored on the disarm record beside the authenticated principal. Releasing a containment is as consequential as applying one.'}
                  </p>
                  <span className="text-[9px] text-slate-400 flex-shrink-0">{disarmReason.trim().length}/{MAX_REASON_LENGTH}</span>
                </div>
              </div>

              {disarmPreview && (
                <div className="mt-3 space-y-2">
                  <ResponseView resp={disarmPreview} kind="disarm" />
                  {!disarmPreviewCoversInputs && (
                    <p className="text-[10px] text-amber-700 leading-relaxed">
                      The reason changed after this preview ran, so it no longer describes the request that
                      would be sent. Preview again before disarming.
                    </p>
                  )}
                  <label htmlFor="ks-disarm-confirm" className="block text-[10px] font-semibold text-slate-700">
                    Type the agent id to confirm: <code className="font-mono bg-slate-100 px-1 py-0.5 rounded select-all">{agentId}</code>
                  </label>
                  <div className="flex items-center gap-2">
                    <input
                      id="ks-disarm-confirm"
                      type="text"
                      value={disarmConfirm}
                      onChange={e => setDisarmConfirm(e.target.value)}
                      autoComplete="off"
                      placeholder="Type the id exactly"
                      className="flex-1 px-2.5 py-1.5 text-xs font-mono border border-slate-300 rounded-lg bg-white text-slate-900 focus:outline-none focus-visible:ring-2 focus-visible:ring-slate-400"
                    />
                    <button
                      onClick={() => void runDisarm()}
                      disabled={busy !== null || disarmReasonIssue !== null || !disarmPreviewCoversInputs || !confirmationSatisfied(disarmConfirm, agentId) || roleBlocked}
                      title={gate.reason ?? undefined}
                      className={`flex items-center gap-1.5 px-3 py-1.5 text-[11px] font-medium rounded-lg bg-slate-800 hover:bg-slate-900 text-white transition-colors disabled:opacity-50 disabled:cursor-not-allowed ${BTN_FOCUS} focus-visible:ring-slate-500`}
                    >
                      <Icon name={busy === 'disarm' ? 'spinner' : 'arrow-uturn-left'} className={`w-3.5 h-3.5 ${busy === 'disarm' ? 'animate-spin' : ''}`} strokeWidth={2} />
                      Disarm now (dry_run: false)
                    </button>
                  </div>
                </div>
              )}

              {disarmResult && (
                <div className="mt-3">
                  <ResponseView resp={disarmResult} kind="disarm" />
                </div>
              )}
            </div>
          )}
        </div>
      )}

      {/* Footer */}
      <div className="px-4 py-2 border-t border-slate-100 bg-slate-50/50 text-[9px] text-slate-500 leading-relaxed">
        A live arm or disarm is logged at WARNING by the backend with the authenticated principal and the
        reason, whether it succeeded or failed. Session termination cannot be undone. Inbound block is not
        implemented and reports itself as unavailable rather than being folded into another limb.
      </div>
    </div>
  );
}

// ──────────────────────────────── response view ────────────────────────────────

/**
 * Renders one arm/disarm response. Three things it will not do:
 *
 *  - promote a dry run to an applied action (the verdict reads `dry_run` first);
 *  - leave a LIVE run that applied nothing looking like a success;
 *  - show a limb the response omitted as anything other than "did not report".
 */
function ResponseView({ resp, kind }: { resp: AgentKillSwitchResponse; kind: 'arm' | 'disarm' }) {
  const rows = limbRows(resp);
  const missing = unreportedLimbs(resp);
  const verdict = kind === 'arm' ? armVerdict(resp) : disarmVerdict(resp);

  const banner: { chip: string; wrap: string; icon: IconName; title: string; body: string } =
    verdict === 'plan'
      ? {
          chip: 'bg-blue-600 text-white',
          wrap: 'border-blue-200 bg-blue-50',
          icon: 'beaker',
          title: 'DRY RUN — nothing was applied',
          body: 'No AWS write was made. Every limb below is a plan.',
        }
      : verdict === 'armed'
        ? {
            chip: 'bg-rose-600 text-white',
            wrap: 'border-rose-300 bg-rose-50',
            icon: 'stop-circle',
            title: 'ARMED — this agent is contained',
            body: 'At least one limb was APPLIED. Read the limbs below for which, and re-read IAM to confirm the state.',
          }
        : verdict === 'removed'
          ? {
              chip: 'bg-slate-900 text-white',
              wrap: 'border-slate-300 bg-slate-50',
              icon: 'arrow-uturn-left',
              title: 'DISARMED — the deny policy is gone',
              body: 'The execution role keeps its own grants again. Terminated sessions are not resumed.',
            }
          : verdict === 'contradiction'
            ? {
                chip: 'bg-amber-500 text-white',
                wrap: 'border-amber-400 bg-amber-50 border-dashed',
                icon: 'exclamation-circle',
                title: 'CONTRADICTORY RESPONSE — treat the state as unknown',
                body: 'The response says dry_run: true AND armed: true, which the backend contract forbids. Re-read IAM; do not trust either reading.',
              }
            : {
                chip: 'bg-rose-600 text-white',
                wrap: 'border-rose-300 bg-rose-50',
                icon: 'exclamation-triangle',
                title: kind === 'arm'
                  ? 'LIVE RUN APPLIED NOTHING — the agent is NOT contained'
                  : 'LIVE RUN APPLIED NOTHING — the deny policy may still be attached',
                body: 'The call completed, but no limb was applied. A request that succeeds is not an action that took effect.',
              };

  return (
    <div className={`rounded-lg border p-3 ${banner.wrap}`}>
      <div className="flex items-center gap-2 flex-wrap">
        <Icon name={banner.icon} className="w-4 h-4 text-slate-700" strokeWidth={2} />
        <span className={`text-[9px] px-1.5 py-0.5 rounded font-bold tracking-wide ${banner.chip}`}>{banner.title}</span>
        {(() => {
          // `at` is a naive UTC datetime on the wire; `responseTimestamp` appends the Z so
          // the audit time is not shifted by the viewer's offset.
          const ts = responseTimestamp(resp.at);
          return (
            <span className="text-[9px] text-slate-500 ml-auto" title={ts ? ts.toISOString() : undefined}>
              {ts ? ts.toLocaleString() : 'timestamp unreadable'}
            </span>
          );
        })()}
      </div>
      <p className="text-[10px] text-slate-700 mt-1.5 leading-relaxed">{banner.body}</p>

      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 mt-2 text-[9px] text-slate-600">
        <span>
          agent <code className="font-mono text-slate-800">{resp.agent_id}</code>
          {resp.agent_name ? ` (${resp.agent_name})` : ''}
        </span>
        <span>platform {resp.platform ?? 'unresolved'}</span>
        <span>dry_run {String(resp.dry_run)}</span>
        <span>armed {String(resp.armed)}</span>
        <span>by {resp.requested_by ?? 'principal not recorded'}</span>
      </div>

      {resp.note && <p className="text-[9px] text-slate-600 mt-1.5 leading-relaxed italic">{resp.note}</p>}

      <div className="mt-2.5 space-y-1.5">
        {rows.map(row => {
          const tone = LIMB_TONE[row.tone];
          return (
            <div key={row.limb} className="rounded border border-slate-200 bg-white/80 px-2 py-1.5">
              <div className="flex items-center gap-2 flex-wrap">
                <Icon name={tone.icon} className={`w-3.5 h-3.5 flex-shrink-0 ${tone.iconClass}`} strokeWidth={2} />
                <span className="text-[10px] font-semibold text-slate-800">{row.label}</span>
                <span className={`text-[8px] px-1 py-0.5 rounded border font-bold tracking-wide ${tone.chip}`}>
                  {tone.label}
                </span>
                {row.result?.aws_api && (
                  <span className="text-[8px] font-mono text-slate-500">{row.result.aws_api}</span>
                )}
                {row.result?.target && (
                  <span className="text-[8px] font-mono text-slate-500 ml-auto" title="Masked server-side; never a full ARN.">
                    {row.result.target}
                  </span>
                )}
              </div>
              <p className="text-[9px] text-slate-600 mt-1 leading-relaxed">
                {row.result
                  ? row.result.detail
                  : 'This limb is absent from the response. Nothing is known about it — it is NOT a limb that succeeded, and NOT one that was deliberately skipped.'}
              </p>
              {row.result?.error_code && (
                <p className="text-[9px] text-rose-700 mt-0.5 font-mono">error: {row.result.error_code}</p>
              )}
              {row.purpose && (
                <p className="text-[8px] text-slate-400 mt-0.5 leading-relaxed">{row.purpose}</p>
              )}
            </div>
          );
        })}
      </div>

      {missing.length > 0 && (
        <p className="text-[9px] text-amber-700 mt-2 leading-relaxed">
          {missing.length} of the three HKMA R.4.3 limbs did not appear in this response. The limbs are
          rendered from a fixed list rather than from the response, so an omitted limb stays visible instead
          of disappearing.
        </p>
      )}
    </div>
  );
}
