/**
 * FleetControls — renders the backend's fleet-action catalog. It does not have an opinion.
 *
 * WHAT CHANGED, AND WHY IT HAD TO
 * -------------------------------
 * This component used to offer its actions and call ZERO endpoints. `executeAction`
 * awaited a `setTimeout(1500)` and then set a result object unconditionally. There was no
 * code path that could report failure, because there was no request. An operator clicked
 * the kill button, saw a banner, and nothing happened anywhere in AWS.
 *
 * THE SECOND DEFECT, FIXED 2026-10-29, AND IT IS THE ONE THIS HEADER IS ABOUT
 * ---------------------------------------------------------------------------
 * Wiring the requests was not enough, because three copies of the ANSWER survived:
 *
 *   1. the backend catalog rows in `govern_fleet_actions_service.py`;
 *   2. a `FLEET_ACTIONS` array here, carrying its own `label` per card plus `howItWorks`
 *      prose that made capability claims of its own;
 *   3. THIS DOCSTRING, which restated the tiers and named every action in each one.
 *
 * So a correction had to land in three places or the next reader would restate the stale
 * one — the exact propagation that previously put a false regulatory claim into six
 * rendered strings and six code comments. It had already happened here: this header listed
 * the throttle action under a "not possible" tier, and the throttle card's own `howItWorks`
 * asserted that no invocation-rate control exists for an agent, a runtime or a fleet. Both
 * were FALSE — six gateway rate-limit operations exist and are settable — and the frontend
 * was stating it twice in a file whose comment above claimed the split "is deliberately
 * not duplicated here".
 *
 * The stale sentences are NOT quoted anywhere in this file, including in comments. The
 * parity gate forbids it, and that is deliberate rather than pedantic: a false claim
 * preserved in a comment as the explanation of its own fix is how the previous one reached
 * six rendered strings — each author was restating what the file said was true.
 *
 * Copies 2 and 3 are gone. What is left in this file is PRESENTATION ONLY
 * (`ACTION_PRESENTATION`): an icon, a severity, a category, what the control is FOR, where
 * its effect lands, and some use cases. Not one entry carries a label, a tier, a mechanism
 * or a reason — those come from `/govern/agent-killswitch/fleet/catalog` and are rendered
 * verbatim. The CATALOG also decides WHICH CARDS EXIST: the grid maps over the response,
 * not over anything declared here, so a row the backend adds appears without a frontend
 * change and a row it drops disappears.
 *
 * `test_fleet_action_catalog_parity.test.ts` and its backend half,
 * `tests/test_fleet_action_catalog_parity.py`, are what stop this regressing. They fail if
 * the presentation map and `FleetActionId` disagree in either direction, if an `achievable`
 * row has no live handler in `call()` below, or if a backend label reappears as a literal
 * in this file. `tsc` catches a third of it for free, because `ACTION_PRESENTATION` is a
 * `Record<FleetActionId, …>` and so must be exhaustive and excess-free.
 *
 * WHO MAY USE THESE CONTROLS, ADDED 2026-11-12
 * --------------------------------------------
 * Every control here was offered to everyone, and a read-only user learned their
 * permissions by being refused. The affordance now says so first, and it says so PER
 * CONTROL because the server does not hold this panel at one level:
 *
 *   - the six live fleet writes (kill, kill/undo, restrict-role, log-only, pattern-filter,
 *     pattern-filter/undo) are `require_role(Role.ADMIN)`;
 *   - `POST /fleet/attempt/{action}` — the "Confirm with the backend" button on an
 *     unachievable card — is `require_role(Role.OPERATOR)`.
 *
 * One ADMIN gate over the whole detail panel would therefore have been wrong in the
 * direction that is hardest to notice: it would tell an operator they cannot use the one
 * endpoint they hold. The levels are read out of
 * `backend/src/api/routes/govern_agent_killswitch.py` BY A GATE, not transcribed here —
 * `test_fleet_controls_role_gating.test.ts` parses the decorators and fails if either
 * group's level moves on the server or in this file.
 *
 * NONE OF IT IS A SECURITY BOUNDARY. The 403 paths are untouched, including the live
 * panel's own "Live fleet actions require the ADMIN role" message, which is what a refusal
 * after the fact still reads like. See the long note in `rbacGate.ts`.
 *
 * THREE RULES THE RENDERER FOLLOWS
 * --------------------------------
 *  1. No arm lands on a reassuring verdict. `actionVerdict` in `fleetActionDerive.ts` ends
 *     in `'failed'`, and a live run that applied nothing renders rose, not green.
 *  2. An APPLIED containment is slate-900, never emerald. It means agents have STOPPED.
 *     A green check on an outage reads as success.
 *  3. A live run is unreachable without a dry run of the SAME inputs plus a typed
 *     confirmation. Editing any input invalidates the preview. The role blocker is an
 *     EXTRA conjunct on each of those, never a replacement for one.
 *
 * All arithmetic and every gate lives in `fleetActionDerive.ts`, which is unit-tested.
 * This file is rendering and request plumbing.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useLocation, useSearchParams } from 'react-router-dom';
import { Icon, type IconName } from './icons';
import AgentKillSwitchPanel from './AgentKillSwitchPanel';
import { killSwitchTargets } from './agentKillSwitchDerive';
import { type AwsDiscoveredAgent, governGuardrailsApi } from '../../api/client';
import {
  governFleetActionsApi,
  type FleetActionCatalogRow,
  type FleetActionId,
  type FleetActionResponse,
} from './governFleetActionsApi';
import {
  achievabilityKey,
  acknowledgementMissing,
  acknowledgementRequirement,
  acknowledgementToSend,
  actionVerdict,
  blastRadiusSummary,
  confirmationSatisfied,
  confirmationTarget,
  liveRunBlocked,
  MAX_REASON_LENGTH,
  previewKey,
  reasonProblem,
  unavailableExplanation,
  type AchievabilityKey,
  type FleetVerdictKey,
} from './fleetActionDerive';
import { roleGate, type RoleGate } from './rbacGate';
import { useCallerRole } from './useCallerRole';

type ControlCategory = 'emergency' | 'access' | 'validation' | 'federation';

/**
 * PRESENTATION ONLY. Everything in this shape is a rendering choice.
 *
 * Note what is NOT here, and why each absence is load-bearing:
 *
 *   - no `label`. The catalog's `label` is rendered. A second label here is how a card ends
 *     up titled with a fleet-wide percentage over a mechanism that rate-limits gateway tool
 *     calls — a scope claim the backend had already stopped making.
 *   - no `achievable` / tier. The catalog decides, and a local copy of that judgement is
 *     how a card that cannot act acquires an Execute button.
 *   - no mechanism, no "what is missing", no alternative. All three are catalog fields and
 *     are rendered verbatim, because each one is a MEASURED claim about AWS and this file
 *     cannot measure anything.
 *
 * `purpose`, `whereItApplies` and `useCases` describe WHAT THE CONTROL IS FOR and WHERE ITS
 * EFFECT LANDS. They must not say whether AWS can do it: the old `howItWorks` field did, and
 * it is where the throttle card's no-such-control claim lived on after that claim became
 * false. If you catch yourself writing "would" or "AWS does not" in one of these strings,
 * the sentence belongs in the backend row's `missing`.
 */
interface ActionPresentation {
  icon: IconName;
  intent: 'danger' | 'warning' | 'primary' | 'success' | 'info';
  severity: 'Critical' | 'High' | 'Medium' | 'Low';
  category: ControlCategory;
  /** One line under the catalog's label. What the control is for — no capability claim. */
  purpose: string;
  /** Reference Cedar, where the control is a Cedar policy. Illustrative, never executed. */
  cedarPattern?: string;
  /** SCOPE: where the effect lands when it works. Not a statement that it does. */
  whereItApplies: string[];
  useCases: string[];
  learnMoreUrl?: string;
}

const CEDAR_DOCS =
  'https://docs.aws.amazon.com/bedrock-agentcore/latest/devguide/example-policies.html';

/**
 * Keyed by `FleetActionId`, so `tsc` requires it to be EXHAUSTIVE and rejects a key the
 * union does not have. That is the cheapest half of the parity gate and it runs on every
 * typecheck; the test halves cover what a compiler cannot see — the Python enum, and
 * whether an `achievable` row has a live handler.
 *
 * One entry per line starting at column 2 with a quoted key, because both parity tests
 * parse this block out of the source text (vitest here runs without a DOM, so a `.tsx`
 * module cannot be imported).
 */
const ACTION_PRESENTATION: Record<FleetActionId, ActionPresentation> = {
  'kill': {
    icon: 'stop-circle',
    intent: 'danger',
    severity: 'Critical',
    category: 'emergency',
    purpose: 'Stop every agent in the fleet by denying each execution role it sits on.',
    whereItApplies: [
      'Every execution role the fleet walk resolves',
      'All model invocation and all bedrock-agentcore actions',
      'Binds mid-session, not just on new invocations',
    ],
    useCases: [
      'Security incident requiring immediate containment',
      'Detected data exfiltration or unauthorised access',
      'Compliance violation requiring full stop',
      'Pre-maintenance lockdown',
    ],
  },
  'throttle': {
    icon: 'pause-circle',
    intent: 'warning',
    severity: 'High',
    category: 'emergency',
    purpose: 'Cap the rate of tool calls flowing through an AgentCore gateway.',
    whereItApplies: [
      'Tool calls through one gateway, keyed on target, tool or caller identity',
      'NOT InvokeAgentRuntime — an agent invoked directly is outside this scope',
    ],
    useCases: [
      'Suspected runaway agent behaviour against one tool',
      'Cost spike mitigation on an expensive target',
      'Load shedding during downstream outages',
    ],
  },
  'logonly': {
    icon: 'document-text',
    intent: 'primary',
    severity: 'High',
    category: 'emergency',
    purpose: 'Have Cedar policies record their decisions instead of enforcing them.',
    whereItApplies: [
      'Every Cedar policy in the policy engine',
      'Tool authorisation at any gateway that references the engine',
    ],
    useCases: [
      'Observing what a new policy WOULD block before enforcing it',
      'Unblocking a legitimate workflow a policy is catching',
      'Auditing authorisation decisions',
    ],
  },
  'restart': {
    icon: 'arrow-path',
    intent: 'success',
    severity: 'Medium',
    category: 'emergency',
    purpose: 'Clear live runtime sessions and reset short-term memory.',
    whereItApplies: ['Individual runtime sessions, each named by its own session id'],
    useCases: ['Clearing corrupted conversation state', 'Recovering from agent loops'],
  },
  'block-account': {
    icon: 'no-symbol',
    intent: 'danger',
    severity: 'High',
    category: 'access',
    purpose: 'Forbid all requests originating from a specific AWS account.',
    cedarPattern:
      'forbid (principal, action, resource)\nwhen { principal.id like "*:<account-id>:*" };',
    whereItApplies: ['Every principal in the named account, across every service'],
    useCases: ['Revoking access from a compromised account'],
    learnMoreUrl: CEDAR_DOCS,
  },
  'restrict-role': {
    icon: 'user',
    intent: 'warning',
    severity: 'Critical',
    category: 'access',
    purpose: 'Stop one agent by denying the execution role behind it.',
    whereItApplies: [
      'One execution role — and every agent that shares it',
      'All model invocation and bedrock-agentcore actions for those agents',
    ],
    useCases: [
      'Containing one misbehaving agent',
      'Enforcing an AI-inventory finding',
      'Suspending a workspace while it is investigated',
    ],
  },
  'scope-auth': {
    icon: 'shield-check',
    intent: 'info',
    severity: 'Low',
    category: 'access',
    purpose: 'Require an OAuth scope claim before a caller reaches a tool or a runtime.',
    cedarPattern:
      'permit (principal, action, resource)\nwhen {\n  principal.hasTag("scope") &&\n  principal.getTag("scope") like "*:read"\n};',
    whereItApplies: [
      'OAuth/OIDC authenticated callers at a gateway with a CUSTOM_JWT authorizer',
      'Or at one runtime, via allowedScopes on its own authorizer configuration',
    ],
    useCases: ['Fine-grained API access control', 'Third-party app permission boundaries'],
    learnMoreUrl: CEDAR_DOCS,
  },
  'require-fields': {
    icon: 'clipboard-document-check',
    intent: 'primary',
    severity: 'Medium',
    category: 'validation',
    purpose: 'Reject requests that omit a required input field.',
    cedarPattern:
      'forbid (principal, action, resource)\nunless { context has "required_field" };',
    whereItApplies: ['Tool input context keys at the gateway'],
    useCases: ['Requiring justification for sensitive operations', 'Audit-trail completeness'],
    learnMoreUrl: CEDAR_DOCS,
  },
  'pattern-match': {
    icon: 'funnel',
    intent: 'info',
    severity: 'Medium',
    category: 'validation',
    purpose: 'Block or anonymise inputs matching a regex, via a Bedrock guardrail.',
    whereItApplies: [
      'Every ApplyGuardrail call against the chosen guardrail',
      'Both the input and output direction, per the action chosen',
    ],
    useCases: [
      'Blocking an account-number or ticket-id pattern',
      'Containing a prompt-injection string seen in an incident',
      'Enforcing a redaction requirement quickly',
    ],
  },
  'agent-federation': {
    icon: 'users',
    intent: 'success',
    severity: 'Medium',
    category: 'federation',
    purpose: 'Give each agent identity its own tool access.',
    cedarPattern:
      '// Agent A: read-only tools\npermit (\n  principal == AgentCore::IamEntity::"arn:...agent-a",\n  action in [Action::"read", Action::"list"],\n  resource\n);',
    whereItApplies: ['Individual agent identities at the gateway'],
    useCases: ['Analyst agent (read) vs operator agent (write)', 'Tiered privilege levels'],
    learnMoreUrl: CEDAR_DOCS,
  },
  'cross-account': {
    icon: 'arrows-right-left',
    intent: 'warning',
    severity: 'High',
    category: 'federation',
    purpose: 'Allow agent invocations from accounts you trust.',
    cedarPattern:
      'permit (principal, action, resource)\nwhen {\n  principal.id like "*:111122223333:*"\n};',
    whereItApplies: ['Cross-account principals invoking agents or gateways'],
    useCases: ['Partner integrations', 'Shared services across business units'],
    learnMoreUrl: CEDAR_DOCS,
  },
  'harden-runtime': {
    icon: 'wrench-screwdriver',
    intent: 'primary',
    severity: 'High',
    category: 'access',
    purpose:
      'Tighten one runtime: who may call it, how long a session may live, which headers reach it.',
    // The only control here whose reach is exactly the agent named. Worth saying on the
    // card, because every other containment action in this panel acts on a SHARED role.
    whereItApplies: [
      'ONE AgentCore runtime — the only control here whose blast radius is the agent you name',
      'Inbound callers (JWT authorizer), session lifetime, and the request header allowlist',
      'Enforced by AgentCore before any Cedar policy is consulted',
    ],
    useCases: [
      'Putting an inbound authorizer on a runtime that has none',
      'Bounding a session that can currently run unbounded',
      'Narrowing which request headers an agent can see',
    ],
  },
  'network-quarantine': {
    icon: 'link-slash',
    intent: 'danger',
    severity: 'High',
    category: 'access',
    purpose:
      'Isolate a runtime on the network while leaving it alive, by moving it into a VPC.',
    whereItApplies: [
      'ONE AgentCore runtime, moved from public networking into named subnets',
      'Its egress, which becomes whatever the attached security groups allow',
      'The NEXT connection it makes — not the request it is serving now',
    ],
    useCases: [
      'Preserving an agent for investigation instead of stopping it',
      'Cutting egress to a destination seen in an incident',
      'Forcing traffic through inspected subnets',
    ],
  },
};

/**
 * Presentation for a catalog row, or null when this build has none.
 *
 * The cast is the point and is not laziness. `row.action` is typed `FleetActionId`, but it
 * arrives over HTTP from a backend that may be AHEAD of this bundle — the enum there gained
 * two members on 2026-10-29, and a browser holding yesterday's JS would have looked them up
 * in this map and got `undefined` while TypeScript insisted that was impossible. A card
 * with no presentation still RENDERS, labelled from the catalog and marked as having no
 * reference content, because a control the backend publishes must never vanish from the UI
 * just because this file has not caught up.
 */
function presentationFor(action: FleetActionId): ActionPresentation | null {
  return (ACTION_PRESENTATION as Record<string, ActionPresentation | undefined>)[action] ?? null;
}

/** Neutral styling for a row this build has no presentation for. */
const UNREGISTERED_PRESENTATION = {
  icon: 'information-circle',
  intent: 'info',
  severity: 'Medium',
} satisfies Pick<ActionPresentation, 'icon' | 'intent' | 'severity'>;

const intentStyles: Record<string, { button: string; badge: string; border: string; bg: string }> = {
  danger: { button: 'bg-rose-600 hover:bg-rose-700 text-white', badge: 'bg-rose-100 text-rose-700', border: 'border-rose-300', bg: 'bg-rose-50' },
  warning: { button: 'bg-amber-500 hover:bg-amber-600 text-white', badge: 'bg-amber-100 text-amber-700', border: 'border-amber-300', bg: 'bg-amber-50' },
  primary: { button: 'bg-blue-600 hover:bg-blue-700 text-white', badge: 'bg-blue-100 text-blue-700', border: 'border-blue-300', bg: 'bg-blue-50' },
  success: { button: 'bg-emerald-600 hover:bg-emerald-700 text-white', badge: 'bg-emerald-100 text-emerald-700', border: 'border-emerald-300', bg: 'bg-emerald-50' },
  info: { button: 'bg-slate-600 hover:bg-slate-700 text-white', badge: 'bg-slate-100 text-slate-700', border: 'border-slate-300', bg: 'bg-slate-50' },
};

const categoryConfig: Record<ControlCategory, { label: string; icon: IconName; color: string }> = {
  emergency: { label: 'Emergency', icon: 'exclamation-triangle', color: 'text-rose-600' },
  access: { label: 'Access Control', icon: 'lock-closed', color: 'text-amber-600' },
  validation: { label: 'Input Validation', icon: 'clipboard', color: 'text-blue-600' },
  federation: { label: 'Federation', icon: 'users', color: 'text-emerald-600' },
};

/**
 * Achievability chips.
 *
 * "Live control" is rose, matching the kill-switch panel's badge, because it means this
 * button calls AWS and changes something. "Not possible" is amber-dashed rather than a
 * grey disabled look: grey reads as "not loaded yet" or "you lack permission", and the
 * whole point is that the reason is stated.
 */
const ACHIEVABILITY_CHIP: Record<AchievabilityKey, { label: string; chip: string; icon: IconName; title: string }> = {
  live: {
    label: 'Live control',
    chip: 'bg-rose-100 text-rose-700 border-rose-200',
    icon: 'bolt',
    title: 'This button calls AWS. It has a dry run, a typed confirmation and an undo.',
  },
  authoring: {
    label: 'Authoring only',
    chip: 'bg-blue-50 text-blue-700 border-blue-200',
    icon: 'pencil-square',
    // Generalised 2026-10-29. This used to end "Open the policy editor", which was true
    // while every authoring-only row was a Cedar policy. It no longer is: a gateway rate
    // limit needs a requests-per-second value, runtime hardening needs per-runtime values,
    // and network quarantine needs a security group that does not exist on this estate.
    // The card's own `missing` says which of those applies, so the chip stops guessing.
    title: 'The AWS write exists and is reversible, but an input only you hold is missing. The specific one is stated on the card.',
  },
  unavailable: {
    label: 'Not possible',
    chip: 'bg-amber-50 text-amber-800 border-dashed border-amber-400',
    icon: 'no-symbol',
    title: 'AWS offers no mechanism for this as labelled. The specific missing piece is stated on the card.',
  },
};

const VERDICT: Record<FleetVerdictKey, { title: string; body: string; wrap: string; chip: string; icon: IconName }> = {
  plan: {
    title: 'DRY RUN — nothing was applied',
    body: 'No AWS write was made. Every target below is a plan, produced by the same code path a live run uses.',
    wrap: 'border-blue-200 bg-blue-50', chip: 'bg-blue-600 text-white', icon: 'beaker',
  },
  applied: {
    // Slate, not emerald. An applied containment means agents have STOPPED.
    title: 'APPLIED — this changed AWS',
    body: 'Every target was written. Read the targets below for exactly what, and use the undo to reverse it.',
    wrap: 'border-slate-300 bg-slate-50', chip: 'bg-slate-900 text-white', icon: 'bolt',
  },
  partial: {
    title: 'PARTIAL — some targets were NOT changed',
    body: 'Some writes succeeded and some failed. This is not containment: read every target, because the ones that failed are still running.',
    wrap: 'border-amber-400 bg-amber-50', chip: 'bg-amber-500 text-white', icon: 'exclamation-triangle',
  },
  'no-change': {
    title: 'NOTHING CHANGED — already in this state',
    body: 'Every target was already as requested, so this call did nothing. Check it named the resource you meant before reading the end state as this action\'s work.',
    wrap: 'border-slate-300 bg-white', chip: 'bg-slate-500 text-white', icon: 'minus-circle',
  },
  refused: {
    title: 'REFUSED — a precondition failed',
    body: 'Nothing was attempted. This is not a finding about the estate; it is a condition you can resolve and retry.',
    wrap: 'border-amber-400 bg-amber-50 border-dashed', chip: 'bg-amber-600 text-white', icon: 'hand-raised',
  },
  unavailable: {
    title: 'NOT POSSIBLE — no AWS mechanism',
    body: 'No AWS call was made and no state changed. The specific missing piece is below.',
    wrap: 'border-amber-400 bg-amber-50 border-dashed', chip: 'bg-amber-600 text-white', icon: 'no-symbol',
  },
  failed: {
    title: 'FAILED — nothing took effect',
    body: 'The request completed but no target was changed. A request that succeeds is not an action that took effect.',
    wrap: 'border-rose-300 bg-rose-50', chip: 'bg-rose-600 text-white', icon: 'x-circle',
  },
  contradiction: {
    title: 'CONTRADICTORY RESPONSE — treat the state as unknown',
    body: 'The response claims two things that cannot both be true (for example dry_run with an applied target). Do not trust either reading — re-read the live state before acting.',
    wrap: 'border-amber-400 bg-amber-50 border-dashed', chip: 'bg-amber-500 text-white', icon: 'exclamation-circle',
  },
};

const TARGET_TONE: Record<string, { label: string; chip: string; icon: IconName }> = {
  applied: { label: 'APPLIED', chip: 'bg-slate-900 text-white border-slate-900', icon: 'bolt' },
  planned: { label: 'PLANNED', chip: 'bg-blue-100 text-blue-700 border-blue-200', icon: 'beaker' },
  skipped: { label: 'NO CHANGE', chip: 'bg-slate-100 text-slate-600 border-slate-200', icon: 'minus-circle' },
  failed: { label: 'FAILED', chip: 'bg-rose-100 text-rose-700 border-rose-300', icon: 'x-circle' },
};

const BTN_FOCUS = 'focus:outline-none focus-visible:ring-2 focus-visible:ring-offset-1';
const INPUT = 'w-full px-2.5 py-1.5 text-xs border border-slate-300 rounded-lg bg-white text-slate-900 focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-400';

interface Props {
  compact?: boolean;
  /**
   * AWS-discovered agents, passed through to the kill-switch panel and used to populate
   * the Restrict-IAM-Role picker. `undefined` means no list was supplied, which is NOT the
   * same as an empty estate and is rendered differently.
   */
  agents?: AwsDiscoveredAgent[];
  agentsLoading?: boolean;
  agentsError?: string | null;
}

/**
 * The DOM id the AI Ops hub deep-links to. Exported so the link and the target cannot
 * drift apart silently — a hash that matches nothing scrolls nowhere and reports nothing.
 */
export const EMERGENCY_CONTROLS_ANCHOR = 'fleet-emergency-controls';

export default function EmergencyControls({ compact = false, agents, agentsLoading, agentsError }: Props) {
  const [selectedAction, setSelectedAction] = useState<string | null>(null);
  const [activeCategory, setActiveCategory] = useState<ControlCategory | 'all'>('all');

  /**
   * The deep-linked agent, read HERE rather than in `AgentKillSwitchPanel` so that panel
   * stays router-free and unit-renderable without a Router context.
   *
   * `?agent=` is the ONLY parameter this component reads, and that is a safety property
   * rather than an oversight. The panel below performs a real, mid-session IAM Deny on a
   * live arm; the three things standing between a page load and that write — a reason, a
   * dry-run preview of the same inputs, and the agent id typed back by hand — are
   * operator actions and must stay unreachable from a URL. A forged acknowledgement is
   * byte-identical to a real one server-side, so this is the only layer that can hold the
   * line. `test_registry_deeplink_gates.test.ts` pins the parameter key set to exactly
   * `['agent']` on both the producing and the consuming side.
   *
   * Preselecting is a READ: it causes the panel's existing `GET .../state` call and
   * nothing else.
   */
  const [searchParams] = useSearchParams();
  const preselectAgentId = (searchParams.get('agent') ?? '').trim() || null;

  // Scroll self into view when linked to by hash. Done here rather than by the browser's
  // native anchor handling because this panel mounts behind FleetOverview's data gate,
  // long after the navigation that carried the hash. A `?agent=` link also scrolls even
  // if its fragment was stripped in transit — landing an operator at the top of a long
  // fleet page with a silently preselected kill switch far below is how a preselect gets
  // missed, and scrolling is not an action.
  const anchorRef = useRef<HTMLDivElement>(null);
  const { hash } = useLocation();
  useEffect(() => {
    if (compact) return;
    if (hash !== `#${EMERGENCY_CONTROLS_ANCHOR}` && !preselectAgentId) return;
    anchorRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }, [hash, compact, preselectAgentId]);

  // The catalog decides which cards are live. No AWS call behind it, so it is safe to
  // fetch on mount — and until it answers, NO card claims to be anything.
  const [catalog, setCatalog] = useState<FleetActionCatalogRow[] | null>(null);
  const [catalogError, setCatalogError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const resp = await governFleetActionsApi.catalog();
        if (!cancelled) setCatalog(resp.rows);
      } catch (err) {
        if (!cancelled) {
          setCatalogError(err instanceof Error ? err.message : 'Catalog request failed');
        }
      }
    })();
    return () => { cancelled = true; };
  }, []);

  /**
   * THE CARDS ARE THE CATALOG'S ROWS. This used to map over a local `FLEET_ACTIONS` array
   * and look the catalog up per card, which meant the frontend decided the action SET and
   * the backend only annotated it — so a row the backend added was invisible until someone
   * edited this file, and a row it dropped kept rendering with "assessing…" forever.
   *
   * `null` until the request settles, which is NOT an empty array: no card renders, and the
   * header says what is being waited for. An empty estate and an unanswered question must
   * stay distinguishable.
   */
  const visibleRows = useMemo(() => {
    if (!catalog) return null;
    if (activeCategory === 'all') return catalog;
    // A row with no presentation in this build has no category to filter on, so it appears
    // only under "All" — which is the default tab, so it is never hidden by default.
    return catalog.filter(r => presentationFor(r.action)?.category === activeCategory);
  }, [catalog, activeCategory]);

  const selected = useMemo(
    () => catalog?.find(r => r.action === selectedAction) ?? null,
    [catalog, selectedAction],
  );

  const liveCount = catalog?.filter(r => r.achievable === 'achievable').length ?? null;
  const unregistered = catalog?.filter(r => presentationFor(r.action) === null).length ?? 0;

  if (compact) {
    return (
      <div className="bg-white/80 backdrop-blur-sm rounded-xl border-2 border-violet-200 p-4 shadow-sm">
        <div className="flex items-center gap-2 mb-3">
          <div className="w-8 h-8 rounded-lg bg-violet-100 flex items-center justify-center">
            <Icon name="cog" className="w-4 h-4 text-violet-600" strokeWidth={2} />
          </div>
          <div>
            <div className="text-sm font-semibold text-slate-900">Fleet Controls</div>
            {/* The compact view is a LINK, not a control. Every live action needs a
                target, a reason, a dry-run preview and a typed confirmation, none of
                which fits a four-button grid — and shrinking a destructive control until
                it fits is how a one-click outage gets built. */}
            <div className="text-[10px] text-slate-500">
              {liveCount !== null && catalog
                ? `${liveCount} live · ${catalog.length} assessed`
                : catalogError ? 'Assessment unavailable' : 'Loading assessment…'}
            </div>
          </div>
        </div>
        <div className="rounded-lg border border-slate-200 bg-slate-50/60 px-2.5 py-2">
          <p className="text-[10px] text-slate-600 leading-relaxed">
            The live controls are not reachable from this compact view. Each one requires a target, a
            reason, a dry-run preview and a typed confirmation before it writes to AWS. Open the Fleet
            Controls panel on the Fleet Overview page to use them.
          </p>
        </div>
      </div>
    );
  }

  return (
    // `id` is the deep-link target for the AI Ops hub header's "Kill Switch" link
    // (OperationsLanding). The hub used to render a DISABLED "Emergency Stop" as its most
    // prominent action while this — the control that actually works — was mounted only at
    // the bottom of FleetOverview with nothing linking to it. A bare hash cannot reach it,
    // because FleetOverview renders this panel behind an async data gate and the browser
    // resolves `#hash` before that content exists; `useHashScroll` below runs after mount,
    // which is the only ordering that works.
    <div id={EMERGENCY_CONTROLS_ANCHOR} ref={anchorRef} className="space-y-4 scroll-mt-24">
      {/* The single-agent kill switch, first in reading order and in its own component.
          `preselectAgentId` only ever selects a target and `defaultOpen` only ever expands
          the panel; neither reaches the reason, the dry-run preview or the typed
          confirmation, so no URL can promote a navigation into an arm. */}
      <AgentKillSwitchPanel
        agents={agents}
        agentsLoading={agentsLoading}
        agentsError={agentsError ?? null}
        preselectAgentId={preselectAgentId ?? undefined}
        defaultOpen={preselectAgentId !== null}
      />

      <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 shadow-sm overflow-hidden">
        {/* Header */}
        <div className="flex items-center justify-between gap-3 px-4 py-3 border-b border-slate-100">
          <div className="flex items-center gap-3 min-w-0">
            <div className="w-9 h-9 rounded-lg bg-violet-100 flex items-center justify-center flex-shrink-0">
              <Icon name="cog" className="w-4.5 h-4.5 text-violet-600" strokeWidth={2} />
            </div>
            <div className="min-w-0">
              <div className="text-sm font-semibold text-slate-900">Fleet Controls</div>
              <div className="text-[10px] text-slate-500 leading-snug">
                {liveCount !== null && catalog
                  ? `${liveCount} of ${catalog.length} actions have a real, reversible AWS mechanism and are wired to one. The rest state what is missing.`
                  : 'Asking the backend which actions exist and which of them AWS can actually perform…'}
              </div>
            </div>
          </div>
          <div className="flex items-center gap-2 flex-shrink-0">
            {liveCount !== null && (
              <span className="text-[9px] px-1.5 py-0.5 rounded bg-rose-100 text-rose-700 font-semibold uppercase tracking-wide">
                {liveCount} live
              </span>
            )}
            <span
              className="text-[9px] px-1.5 py-0.5 rounded bg-slate-100 text-slate-600 font-medium"
              title="Achievability is a property of the AWS API surface, decided by the backend catalog. It is not a statement about this deployment's IAM grants — the kill switch's armability probe measures that separately."
            >
              assessed server-side
            </span>
          </div>
        </div>

        {catalogError && (
          <div className="mx-4 mt-3 rounded-lg border border-dashed border-amber-400 bg-amber-50 p-3">
            <div className="flex items-start gap-2">
              <Icon name="exclamation-circle" className="w-4 h-4 text-amber-600 mt-0.5 flex-shrink-0" strokeWidth={2} />
              <div>
                <div className="text-[11px] font-semibold text-amber-800">Capability assessment unavailable</div>
                <p className="text-[10px] text-amber-700 mt-0.5 leading-relaxed">
                  {catalogError}. Which of these controls can act is therefore UNKNOWN, so none of them
                  offers an Execute button. This is not a statement that they do not work — it is a
                  statement that nothing has been measured, and acting on an unmeasured capability is
                  how a control that does nothing gets trusted.
                </p>
              </div>
            </div>
          </div>
        )}

        {/* Category tabs */}
        <div className="flex items-center gap-1 px-4 py-2 border-b border-slate-100 bg-slate-50/50">
          <button
            onClick={() => setActiveCategory('all')}
            className={`px-2 py-1 text-[10px] font-medium rounded transition-all ${BTN_FOCUS} focus-visible:ring-slate-400 ${
              activeCategory === 'all' ? 'bg-white shadow-sm text-slate-800' : 'text-slate-500 hover:text-slate-700'
            }`}
          >
            All
          </button>
          {(['emergency', 'access', 'validation', 'federation'] as const).map(cat => (
            <button
              key={cat}
              onClick={() => setActiveCategory(cat)}
              className={`flex items-center gap-1 px-2 py-1 text-[10px] font-medium rounded transition-all ${BTN_FOCUS} focus-visible:ring-slate-400 ${
                activeCategory === cat ? 'bg-white shadow-sm text-slate-800' : 'text-slate-500 hover:text-slate-700'
              }`}
            >
              <Icon name={categoryConfig[cat].icon} className={`w-3.5 h-3.5 ${categoryConfig[cat].color}`} strokeWidth={2} />
              {categoryConfig[cat].label}
            </button>
          ))}
        </div>

        {/* Grid + detail. Every card is a CATALOG ROW; its label, tier and reason are the
            backend's and are rendered verbatim. Nothing here supplies a label. */}
        <div className="p-3">
          {visibleRows === null ? (
            /* Not an empty grid. An unanswered question and an empty action set must stay
               distinguishable, so neither cards nor a count render until the row set is
               known. */
            <div className="rounded-lg border border-dashed border-slate-300 bg-white p-4">
              <div className="flex items-start gap-2">
                <Icon
                  name={catalogError ? 'exclamation-circle' : 'spinner'}
                  className={`w-4 h-4 mt-0.5 flex-shrink-0 ${catalogError ? 'text-amber-600' : 'text-slate-400 animate-spin'}`}
                  strokeWidth={2}
                />
                <p className="text-[11px] text-slate-600 leading-relaxed">
                  {catalogError
                    ? 'The catalog could not be read, so WHICH fleet controls exist is unknown — not zero. No card is rendered rather than a guessed list, because a list assembled in the browser would be a second opinion about the AWS surface and this file is not entitled to one.'
                    : 'Asking the backend which fleet controls exist…'}
                </p>
              </div>
            </div>
          ) : (
          <div className={`grid gap-3 ${selected ? 'grid-cols-1 lg:grid-cols-2' : 'grid-cols-1'}`}>
            <div className={`grid gap-2 ${selected ? 'grid-cols-1 sm:grid-cols-2' : 'grid-cols-1 sm:grid-cols-2 lg:grid-cols-3'}`}>
              {visibleRows.map(row => {
                const p = presentationFor(row.action);
                const { icon, intent, severity } = p ?? UNREGISTERED_PRESENTATION;
                const chip = ACHIEVABILITY_CHIP[achievabilityKey(row.achievable)];
                const isSelected = selectedAction === row.action;
                return (
                  <button
                    key={row.action}
                    onClick={() => setSelectedAction(isSelected ? null : row.action)}
                    className={`group p-2.5 rounded-lg border text-left transition-all hover:shadow-sm ${BTN_FOCUS} focus-visible:ring-slate-400 ${
                      isSelected
                        ? `${intentStyles[intent].border} ${intentStyles[intent].bg} ring-2 ring-offset-1 ring-slate-300`
                        : `${intentStyles[intent].border} bg-white hover:${intentStyles[intent].bg}`
                    }`}
                  >
                    <div className="flex items-start gap-2">
                      <Icon
                        name={icon}
                        className={`w-4 h-4 mt-0.5 flex-shrink-0 ${
                          intent === 'danger' ? 'text-rose-500'
                            : intent === 'warning' ? 'text-amber-500'
                            : intent === 'primary' ? 'text-blue-500'
                            : intent === 'success' ? 'text-emerald-500'
                            : 'text-slate-500'
                        }`}
                        strokeWidth={2}
                      />
                      <div className="flex-1 min-w-0">
                        {/* The backend's label. Not a copy of it. */}
                        <div className="text-[11px] font-semibold text-slate-800 leading-tight">{row.label}</div>
                        <div className="text-[9px] text-slate-500 mt-0.5 line-clamp-2">
                          {p
                            ? p.purpose
                            : 'No reference content for this control in this build — the backend publishes it, so its label, tier and reason below are still the measured ones.'}
                        </div>
                      </div>
                    </div>
                    <div className="flex items-center gap-1.5 mt-2 flex-wrap">
                      <span
                        className={`inline-flex items-center gap-1 text-[8px] px-1 py-0.5 rounded border font-bold tracking-wide ${chip.chip}`}
                        title={chip.title}
                      >
                        <Icon name={chip.icon} className="w-2.5 h-2.5" strokeWidth={2} />
                        {chip.label}
                      </span>
                      <span className={`text-[8px] px-1 py-0.5 rounded font-medium ${intentStyles[intent].badge}`}>
                        {severity}
                      </span>
                      {p ? (
                        <span className={`text-[8px] ${categoryConfig[p.category].color}`}>
                          {categoryConfig[p.category].label}
                        </span>
                      ) : (
                        <span className="text-[8px] px-1 py-0.5 rounded bg-slate-100 text-slate-500 font-medium">
                          newer than this build
                        </span>
                      )}
                    </div>
                  </button>
                );
              })}
              {visibleRows.length === 0 && (
                <p className="text-[10px] text-slate-500 leading-relaxed">
                  No control in this category. This is a measured empty set — the catalog answered and
                  holds {catalog?.length ?? 0} row(s), none of them in this category.
                </p>
              )}
            </div>

            {selected && (
              <ActionDetail
                row={selected}
                presentation={presentationFor(selected.action)}
                agents={agents}
                agentsLoading={agentsLoading}
                agentsError={agentsError ?? null}
                onClose={() => setSelectedAction(null)}
              />
            )}
          </div>
          )}
          {unregistered > 0 && (
            <p className="text-[9px] text-amber-800 mt-2 leading-relaxed">
              {unregistered} control(s) the backend publishes have no reference content in this
              build, so they render with their measured label, tier and reason but no icon,
              category or use cases. They are shown rather than dropped: a control that exists
              server-side and is invisible here is indistinguishable from one AWS cannot do.
            </p>
          )}
        </div>

        {/* Footer */}
        <div className="px-4 py-2 border-t border-slate-100 bg-slate-50/50 flex items-center justify-between gap-3">
          <div className="text-[9px] text-slate-500 leading-relaxed">
            A live run is logged at WARNING by the backend with the authenticated principal and the
            reason, whether it succeeded or failed. Every live action has an undo, and the undo is a
            real AWS write with its own dry run.
          </div>
          <a
            href="https://docs.aws.amazon.com/bedrock-agentcore/latest/devguide/example-policies.html"
            target="_blank"
            rel="noopener noreferrer"
            className="text-[9px] text-blue-600 hover:text-blue-700 font-medium flex-shrink-0"
          >
            Cedar Policy Docs →
          </a>
        </div>
      </div>
    </div>
  );
}

// ───────────────────────────────── detail panel ─────────────────────────────────

interface DetailProps {
  /** The catalog row. Non-null: a detail panel only opens for a row that exists. */
  row: FleetActionCatalogRow;
  /** Reference content, or null when this build has none for the row. */
  presentation: ActionPresentation | null;
  agents?: AwsDiscoveredAgent[];
  agentsLoading?: boolean;
  agentsError: string | null;
  onClose: () => void;
}

/**
 * WHY A CONTROL IS DISABLED, ON SCREEN RATHER THAN ONLY IN A TOOLTIP.
 *
 * A `title=` is the reason a user finds AFTER wondering why a button is dead. This is the
 * sentence that stops them wondering. It renders NOTHING for a caller who may act, so an
 * admin never sees it.
 *
 * `role-unknown` and `role-insufficient` read differently on purpose, and `roleGate` keeps
 * them apart: one says "we could not tell", the other says "you may not". Collapsing them
 * would tell an admin whose identity read failed that they lack a role they hold.
 *
 * One component rather than a copy per panel: this file has already paid for duplicated
 * answers once (see the header), and two hand-kept copies of a refusal sentence is two
 * places for it to drift from the level actually being gated.
 */
function RoleNotice({ gate }: { gate: RoleGate }) {
  if (!gate.reason) return null;
  return (
    <div className="rounded-lg border border-amber-200 bg-amber-50/70 px-3 py-2 text-[11px] text-amber-900 flex items-start gap-2">
      <Icon name="lock-closed" className="w-3.5 h-3.5 mt-0.5 flex-shrink-0" strokeWidth={2} />
      <span>{gate.reason}</span>
    </div>
  );
}

/**
 * One card's detail.
 *
 * `row` is required rather than nullable, which removed a whole state. The old signature
 * took `action` (always present, from the local array) and `row` (possibly null, from the
 * catalog), so the panel had to render a card whose capability was unknown — and the
 * heading had to choose between "What it does" and "What it would do" without knowing.
 * Now the row IS the card, so the unknown state cannot occur here; it is handled once, in
 * the grid, where no card renders until the catalog answers.
 *
 * ── WHOSE ROLE IS READ HERE, AND WHY TWO GATES ───────────────────────────────────────────
 * The caller's role is read ONCE, in this component, and handed to whichever panel renders.
 * Here rather than in `EmergencyControls` because the compact view offers no control at all
 * — an identity request on a card that links elsewhere would be a read nobody needs — and
 * here rather than in each panel because two `useCallerRole()` effects is how one of them
 * ends up handling a failed read differently from the other.
 *
 * TWO GATES, BECAUSE THE SERVER SPLITS AT DIFFERENT LEVELS and gating per PANEL would be
 * wrong in the direction that matters. Every live fleet control is
 * `require_role(Role.ADMIN)` — kill, kill/undo, restrict-role, log-only, pattern-filter and
 * pattern-filter/undo, read out of `govern_agent_killswitch.py` rather than assumed — but
 * `POST /fleet/attempt/{action}`, the "ask the server whether this is possible" button on an
 * unachievable card, is `require_role(Role.OPERATOR)`. One ADMIN gate over the whole detail
 * panel would tell an operator they cannot use the one endpoint they are entitled to.
 *
 * The dry run is gated at the SAME level as the live run, and that is not over-gating: both
 * send `dry_run` as a FLAG ON THE SAME ENDPOINT, so a preview offered to a non-admin is a
 * request the server refuses — the same defect in a smaller form.
 */
function ActionDetail({ row, presentation, agents, agentsLoading, agentsError, onClose }: DetailProps) {
  const key = achievabilityKey(row.achievable);
  const { intent, icon, severity } = presentation ?? UNREGISTERED_PRESENTATION;

  const { roleLevel, read: roleRead } = useCallerRole();
  // `roleRead ? roleLevel : null`, never the bare level: until the read settles the level IS
  // null, and `roleGate` reports that as `role-unknown` with its own sentence. Passing the
  // bare value would render "you may not" at an admin for the length of the identity read.
  const liveGate = roleGate(roleRead ? roleLevel : null, 'ADMIN', 'Running or previewing a fleet control');
  const attemptGate = roleGate(
    roleRead ? roleLevel : null, 'OPERATOR', 'Asking the backend to attempt this action',
  );

  return (
    <div className={`rounded-lg border p-4 ${intentStyles[intent].border} ${intentStyles[intent].bg}`}>
      <div className="flex items-start justify-between gap-2 mb-3">
        <div className="flex items-center gap-2 min-w-0">
          <Icon name={icon} className="w-4 h-4 text-slate-700 flex-shrink-0" strokeWidth={2} />
          <div className="min-w-0">
            {/* The catalog's label, and the only label this component knows. */}
            <div className="text-sm font-semibold text-slate-900">{row.label}</div>
            <div className="flex items-center gap-1.5 mt-0.5 flex-wrap">
              <span className={`text-[9px] px-1.5 py-0.5 rounded font-medium ${intentStyles[intent].badge}`}>
                {severity}
              </span>
              {presentation && (
                <span className={`text-[9px] ${categoryConfig[presentation.category].color}`}>
                  {categoryConfig[presentation.category].label}
                </span>
              )}
              <span className="text-[9px] font-mono text-slate-400">{row.action}</span>
            </div>
          </div>
        </div>
        <button
          onClick={onClose}
          aria-label="Close detail"
          className={`p-1 hover:bg-white/50 rounded transition-colors flex-shrink-0 ${BTN_FOCUS} focus-visible:ring-slate-400`}
        >
          <Icon name="x-mark" className="w-4 h-4 text-slate-400" strokeWidth={2} />
        </button>
      </div>

      {/* WHAT THE CONTROL IS FOR — intent only.
          This section used to render `howItWorks`, which mixed purpose with capability
          claims written in this file. The throttle card's was false by the time it was
          read, and the heading above it flipped between "What it does" and "What it would
          do" on a tier the same file also carried a copy of. The capability statement now
          comes from the catalog panel below, which is the only thing that measured it. */}
      {presentation ? (
        <div className="mb-3">
          <div className="text-[10px] font-semibold text-slate-700 uppercase mb-1">
            What this control is for
          </div>
          <p className="text-xs text-slate-600 leading-relaxed">{presentation.purpose}</p>
        </div>
      ) : (
        <div className="mb-3 rounded-lg border border-dashed border-amber-400 bg-amber-50 p-2.5">
          <p className="text-[10px] text-amber-900 leading-relaxed">
            This build carries no reference content for <code className="font-mono">{row.action}</code> —
            it is newer than this bundle. Everything below still comes from the backend, so the
            label, the tier and the reason are the measured ones; only the icon, category and
            use-case text are missing.
          </p>
        </div>
      )}

      {/* The capability verdict — the part that used to be missing entirely. */}
      {key === 'live' ? (
        <LiveActionPanel
          actionId={row.action}
          icon={icon}
          row={row}
          agents={agents}
          agentsLoading={agentsLoading}
          agentsError={agentsError}
          gate={liveGate}
        />
      ) : (
        <NotAvailablePanel row={row} gate={attemptGate} />
      )}

      {/* Reference content */}
      {presentation?.cedarPattern && (
        <div className="mt-3">
          <div className="text-[10px] font-semibold text-slate-700 uppercase mb-1">Cedar pattern (reference)</div>
          <pre className="text-[10px] font-mono bg-slate-800 text-emerald-400 px-3 py-2 rounded overflow-x-auto whitespace-pre-wrap">
            {presentation.cedarPattern}
          </pre>
        </div>
      )}
      {presentation && (
        <>
          <div className="mt-3">
            <div className="text-[10px] font-semibold text-slate-700 uppercase mb-1">Where it applies</div>
            <ul className="space-y-1">
              {presentation.whereItApplies.map((item, i) => (
                <li key={i} className="flex items-start gap-1.5 text-[11px] text-slate-600">
                  <Icon name="chevron-right" className="w-3 h-3 text-slate-400 mt-0.5 flex-shrink-0" strokeWidth={2} />
                  {item}
                </li>
              ))}
            </ul>
          </div>
          <div className="mt-3">
            <div className="text-[10px] font-semibold text-slate-700 uppercase mb-1">Common use cases</div>
            <ul className="space-y-1">
              {presentation.useCases.map((item, i) => (
                <li key={i} className="flex items-start gap-1.5 text-[11px] text-slate-600">
                  <Icon name="check" className="w-3 h-3 text-slate-500 mt-0.5 flex-shrink-0" strokeWidth={2} />
                  {item}
                </li>
              ))}
            </ul>
          </div>
        </>
      )}
      {presentation?.learnMoreUrl && (
        <div className="mt-3 pt-3 border-t border-slate-200/60">
          <a
            href={presentation.learnMoreUrl}
            target="_blank"
            rel="noopener noreferrer"
            className="text-[10px] text-blue-600 hover:text-blue-700 font-medium"
          >
            AWS documentation →
          </a>
        </div>
      )}
    </div>
  );
}

// ──────────────────── the honest panel for everything unachievable ────────────────────

/**
 * Renders WHY, never a greyed-out button.
 *
 * It also offers to ask the backend directly ("Confirm with the backend"), which returns
 * the same `missing` string over HTTP. That is not decoration: it proves the explanation
 * is a server-side assessment rather than a sentence hardcoded in this file, which is
 * exactly the doubt the old simulated version earned.
 *
 * THAT BUTTON IS A POST AND IT IS GATED AT OPERATOR, NOT ADMIN. `POST
 * /govern/agent-killswitch/fleet/attempt/{action}` is `require_role(Role.OPERATOR)` — the
 * only control in this file the server does not reserve to an admin. Gating it at ADMIN
 * alongside the live controls would refuse an operator the one act they hold, which is the
 * mirror image of the defect the role gate exists to remove.
 */
function NotAvailablePanel({ row, gate }: { row: FleetActionCatalogRow; gate: RoleGate }) {
  const [resp, setResp] = useState<FleetActionResponse | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // The "capability UNKNOWN" arm that used to live here is gone, and its absence is
  // correct rather than a regression: it existed because a card could render before the
  // catalog answered, which can no longer happen now that the cards ARE the catalog rows.
  // The unknown state is handled once, in the grid, where it belongs - and it still
  // renders, with the same reasoning, rather than being dropped.
  const authoring = row.achievable === 'authoring_only';

  const roleBlocked = !gate.allowed;

  return (
    <div className={`rounded-lg border p-3 ${authoring ? 'border-blue-200 bg-blue-50/70' : 'border-dashed border-amber-400 bg-amber-50'}`}>
      <div className="flex items-center gap-2 mb-1.5 flex-wrap">
        <Icon
          name={authoring ? 'pencil-square' : 'no-symbol'}
          className={`w-4 h-4 flex-shrink-0 ${authoring ? 'text-blue-600' : 'text-amber-600'}`}
          strokeWidth={2}
        />
        <span className={`text-[9px] px-1.5 py-0.5 rounded font-bold tracking-wide ${authoring ? 'bg-blue-600 text-white' : 'bg-amber-600 text-white'}`}>
          {authoring ? 'AUTHORING ONLY — NOT A ONE-CLICK CONTROL' : 'NOT POSSIBLE ON THIS AWS SURFACE'}
        </span>
      </div>

      {/* The sentence that replaces the button. Never empty. */}
      <p className={`text-[11px] leading-relaxed ${authoring ? 'text-blue-900' : 'text-amber-900'}`}>
        {unavailableExplanation(row)}
      </p>

      {row.mechanism && authoring && (
        <p className="text-[10px] text-blue-800 mt-2 leading-relaxed">
          <span className="font-semibold">The write that does exist: </span>{row.mechanism}
        </p>
      )}

      {row.alternative && (
        <div className="mt-2 pt-2 border-t border-white/60">
          <p className={`text-[10px] leading-relaxed ${authoring ? 'text-blue-800' : 'text-amber-800'}`}>
            <span className="font-semibold">Where the capability does exist: </span>{row.alternative}
          </p>
        </div>
      )}

      {/* The role notice sits ABOVE the button it is about, so the reason is read before the
          dead control is clicked rather than after. */}
      {gate.reason && <div className="mt-2.5"><RoleNotice gate={gate} /></div>}

      <div className="flex items-center gap-2 mt-2.5">
        <button
          onClick={async () => {
            setBusy(true);
            setError(null);
            try {
              setResp(await governFleetActionsApi.attempt(
                row.action,
                `Operator asked whether ${row.label} can be performed`,
              ));
            } catch (err) {
              setError(err instanceof Error ? err.message : 'Request failed');
            } finally {
              setBusy(false);
            }
          }}
          disabled={busy || roleBlocked}
          title={gate.reason ?? undefined}
          className={`flex items-center gap-1.5 px-2.5 py-1 text-[10px] font-medium rounded-lg border transition-colors disabled:opacity-50 ${BTN_FOCUS} focus-visible:ring-slate-400 ${
            authoring ? 'border-blue-300 text-blue-800 hover:bg-white/60' : 'border-amber-400 text-amber-900 hover:bg-white/60'
          }`}
        >
          <Icon name={busy ? 'spinner' : 'magnifying-glass'} className={`w-3 h-3 ${busy ? 'animate-spin' : ''}`} strokeWidth={2} />
          Confirm with the backend
        </button>
        <span className="text-[9px] text-slate-500">
          Asks the server for its own answer, so this explanation is not taken on trust from the UI.
        </span>
      </div>

      {error && (
        <p className="text-[10px] text-rose-700 mt-2 leading-relaxed">
          The confirmation request failed ({error}). That says nothing about whether the action is
          possible — only that the question could not be asked.
        </p>
      )}
      {resp && <div className="mt-2.5"><ResponseView resp={resp} /></div>}
    </div>
  );
}

// ───────────────────────── the execute flow for a live action ─────────────────────────

/**
 * Two-step flow, shared by every live action.
 *
 *  Step 1 is a dry run. Step 2 is unreachable until a dry run has covered THESE inputs
 *  (`previewKey`) and the operator has typed the confirmation value. Editing any input
 *  clears the preview, so the thing executed is always the thing previewed.
 *
 *  `call()` below has one `case` per live action and NO default that could reach AWS - it
 *  throws. That throw is the backstop behind the parity gate's third assertion: if a
 *  catalog row is marked `achievable` and has no case here, this panel renders an Execute
 *  button that cannot execute, which is the original defect wearing a network call. The
 *  gate fails at build time so nobody has to discover it by clicking.
 */
function LiveActionPanel({
  actionId, icon, row, agents, agentsLoading, agentsError, gate,
}: {
  actionId: FleetActionId;
  icon: IconName;
  row: FleetActionCatalogRow;
  agents?: AwsDiscoveredAgent[];
  agentsLoading?: boolean;
  agentsError: string | null;
  /**
   * ADMIN, computed in `ActionDetail`. Every endpoint `call()` below can reach is
   * `require_role(Role.ADMIN)`, and the `default:` arm throws rather than reaching AWS, so
   * there is no action id this panel can run at a lower level. Asserted against the route
   * module — not this comment — by `test_fleet_controls_role_gating.test.ts`.
   */
  gate: RoleGate;
}) {
  const [reason, setReason] = useState('');
  // Action-specific inputs.
  const [agentId, setAgentId] = useState('');
  const [mode, setMode] = useState<'LOG_ONLY' | 'ACTIVE'>('LOG_ONLY');
  const [guardrailId, setGuardrailId] = useState('');
  const [pattern, setPattern] = useState('');
  const [undoDirection, setUndoDirection] = useState(false);

  const [preview, setPreview] = useState<FleetActionResponse | null>(null);
  const [previewedKey, setPreviewedKey] = useState<string | null>(null);
  const [result, setResult] = useState<FleetActionResponse | null>(null);
  const [confirmText, setConfirmText] = useState('');
  // The operator's acknowledgement of the plan's blast radius / co-occupants. The ONLY
  // source of the `acknowledge_*` flag on the wire; it was a hardcoded `true` here.
  const [acknowledged, setAcknowledged] = useState(false);
  const [busy, setBusy] = useState<null | 'preview' | 'live'>(null);
  const [error, setError] = useState<string | null>(null);

  // Guardrail picker, only for the pattern filter. Lazy: no request unless this card is
  // the one open.
  const [guardrails, setGuardrails] = useState<{ id: string; name: string }[] | null>(null);
  const [guardrailsError, setGuardrailsError] = useState<string | null>(null);
  useEffect(() => {
    if (actionId !== 'pattern-match' || guardrails !== null || guardrailsError) return;
    let cancelled = false;
    (async () => {
      try {
        const list = await governGuardrailsApi.list();
        if (cancelled) return;
        setGuardrails(
          list
            .filter(g => !!g.guardrail_id)
            .map(g => ({ id: g.guardrail_id as string, name: g.name })),
        );
      } catch (err) {
        if (!cancelled) setGuardrailsError(err instanceof Error ? err.message : 'Guardrail list failed');
      }
    })();
    return () => { cancelled = true; };
  }, [actionId, guardrails, guardrailsError]);

  const { targets: agentTargets } = useMemo(() => killSwitchTargets(agents ?? []), [agents]);

  const reasonIssue = reasonProblem(reason);
  const roleBlocked = !gate.allowed;

  /**
   * What the operator must type. Derived in `fleetActionDerive.ts`, which is unit-tested
   * and — deliberately — is not given the agent id: `restrict-role`'s confirmation used to
   * be exactly that, and the id carries no information about the role's other occupants.
   */
  const confirmValue = useMemo(
    () => confirmationTarget(actionId, { preview, mode, guardrailId }),
    [actionId, preview, mode, guardrailId],
  );

  const currentKey = previewKey([actionId, reason, agentId, mode, guardrailId, pattern, undoDirection]);
  const previewCoversInputs = previewedKey !== null && previewedKey === currentKey;

  const inputsComplete = useMemo(() => {
    if (actionId === 'restrict-role') return agentId.trim().length > 0;
    if (actionId === 'pattern-match') {
      return guardrailId.trim().length > 0 && (undoDirection || pattern.trim().length > 0);
    }
    return true;
  }, [actionId, agentId, guardrailId, pattern, undoDirection]);

  // Any input change invalidates the preview, so a live run can never follow a plan of
  // different inputs.
  const resetPreview = useCallback(() => {
    setPreview(null);
    setPreviewedKey(null);
    setResult(null);
    setConfirmText('');
    // An acknowledgement refers to ONE plan. The plan is gone, so the statement it was
    // about no longer exists and must be made again.
    setAcknowledged(false);
    setError(null);
  }, []);

  const call = useCallback(
    async (dryRun: boolean): Promise<FleetActionResponse> => {
      // The operator's own tick, never a constant. `acknowledgementToSend` is the only
      // producer of this boolean and returns false for every dry run.
      const ack = acknowledgementToSend({ dryRun, operatorAcknowledged: acknowledged });
      switch (actionId) {
        case 'kill':
          return undoDirection
            ? governFleetActionsApi.killUndo(reason.trim(), dryRun, ack)
            : governFleetActionsApi.kill(reason.trim(), dryRun, ack);
        case 'restrict-role':
          return governFleetActionsApi.restrictRole(agentId.trim(), reason.trim(), dryRun, ack);
        case 'logonly':
          return governFleetActionsApi.logOnly(reason.trim(), mode, dryRun);
        case 'pattern-match':
          return undoDirection
            ? governFleetActionsApi.patternFilterUndo(guardrailId.trim(), reason.trim(), dryRun)
            : governFleetActionsApi.patternFilter(guardrailId.trim(), pattern.trim(), reason.trim(), dryRun);
        default:
          throw new Error(`No live handler for ${actionId}`);
      }
    },
    [actionId, reason, agentId, mode, guardrailId, pattern, undoDirection, acknowledged],
  );

  const runPreview = async () => {
    // `roleBlocked` is a conjunct here as well as on the button: the dry run and the live
    // run are the SAME endpoint with a different `dry_run` flag, so both are ADMIN.
    if (reasonIssue || !inputsComplete || roleBlocked) return;
    setBusy('preview');
    setError(null);
    setResult(null);
    setConfirmText('');
    // A fresh plan describes a possibly different blast radius, so the previous
    // acknowledgement does not carry over to it.
    setAcknowledged(false);
    try {
      const resp = await call(true);
      setPreview(resp);
      setPreviewedKey(currentKey);
    } catch (err) {
      setPreview(null);
      setPreviewedKey(null);
      setError(err instanceof Error ? err.message : 'Preview failed');
    } finally {
      setBusy(null);
    }
  };

  const planRefused = preview?.outcome === 'refused';
  const confirmationOk = confirmationSatisfied(confirmText, confirmValue);
  // What this action's live run asks the operator to acknowledge, read off the plan.
  const ackRequirement = useMemo(
    () => acknowledgementRequirement(actionId, preview),
    [actionId, preview],
  );
  const blocked = liveRunBlocked({
    achievable: row.achievable,
    reasonIssue,
    previewCoversInputs,
    confirmationOk,
    busy: busy !== null,
    planRefused,
    acknowledgementMissing: acknowledgementMissing(ackRequirement, acknowledged),
  });

  const runLive = async () => {
    // Belt and braces: the button is disabled unless `blocked` is null, and the handler
    // re-checks, because this is the call that changes AWS.
    if (blocked !== null || !inputsComplete || roleBlocked) return;
    setBusy('live');
    setError(null);
    try {
      setResult(await call(false));
      setConfirmText('');
      // A second live run is a second write and needs its own acknowledgement.
      setAcknowledged(false);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Live run failed');
    } finally {
      setBusy(null);
    }
  };

  const supportsUndoDirection = actionId === 'kill' || actionId === 'pattern-match';

  return (
    <div className="space-y-3">
      {/* Mechanism + undo, from the backend's own catalog. */}
      <div className="rounded-lg border border-rose-200 bg-rose-50/70 p-3">
        <div className="flex items-center gap-2 mb-1.5">
          <Icon name="bolt" className="w-4 h-4 text-rose-600 flex-shrink-0" strokeWidth={2} />
          <span className="text-[9px] px-1.5 py-0.5 rounded bg-rose-600 text-white font-bold tracking-wide">
            LIVE CONTROL — THIS WRITES TO AWS
          </span>
        </div>
        {row.mechanism && (
          <p className="text-[10px] text-rose-900 leading-relaxed">
            <span className="font-semibold">Mechanism: </span>{row.mechanism}
          </p>
        )}
        {row.undo && (
          <p className="text-[10px] text-rose-800 mt-1 leading-relaxed">
            <span className="font-semibold">Undo: </span>{row.undo}
          </p>
        )}
      </div>

      {/* WHO MAY TAKE THIS ACT, stated before the inputs rather than after the click. It
          renders only when the caller may NOT, so an admin sees nothing here. */}
      <RoleNotice gate={gate} />

      {/* ── Inputs ── */}
      {supportsUndoDirection && (
        <div className="flex items-center gap-2 rounded-lg border border-slate-200 bg-white px-2.5 py-2">
          <Icon name={undoDirection ? 'arrow-uturn-left' : 'play-circle'} className="w-4 h-4 text-slate-600 flex-shrink-0" strokeWidth={2} />
          <label className="flex items-center gap-1.5 text-[10px] font-medium text-slate-700 cursor-pointer">
            <input
              type="checkbox"
              checked={undoDirection}
              onChange={e => { setUndoDirection(e.target.checked); resetPreview(); }}
              className="rounded border-slate-300"
            />
            Reverse this action instead (the undo)
          </label>
          <span className="text-[9px] text-slate-500 ml-auto">
            The undo is also a real AWS write and gets its own dry run.
          </span>
        </div>
      )}

      {actionId === 'restrict-role' && (
        <div>
          <label htmlFor="fc-agent" className="block text-[10px] font-semibold text-slate-700 uppercase tracking-wide mb-1.5">
            Agent whose role to deny <span className="text-rose-600">(required)</span>
          </label>
          {agentTargets.length > 0 ? (
            <select
              id="fc-agent"
              value={agentId}
              onChange={e => { setAgentId(e.target.value); resetPreview(); }}
              className={INPUT}
            >
              <option value="">— select an agent —</option>
              {agentTargets.map(t => (
                <option key={t.killSwitchId} value={t.killSwitchId}>
                  {t.name} · {t.platform}{t.status ? ` · ${t.status}` : ''}
                </option>
              ))}
            </select>
          ) : (
            <input
              id="fc-agent"
              type="text"
              value={agentId}
              onChange={e => { setAgentId(e.target.value); resetPreview(); }}
              placeholder="agentcore-<runtimeId> or bedrock-<agentId>"
              className={`${INPUT} font-mono`}
            />
          )}
          <p className="text-[9px] text-slate-500 mt-1 leading-relaxed">
            {agentsLoading && 'Loading the discovered-agent list… '}
            {agentsError && <span className="text-amber-700">Agent discovery failed ({agentsError}); type an id instead. </span>}
            {!agentsLoading && !agentsError && agents === undefined && 'No agent list was supplied to this panel, which is not the same as an empty estate — type an id instead. '}
            You name an agent; the write lands on its execution ROLE. The dry run lists every other
            agent on that role, and a live run is refused until you acknowledge them.
          </p>
        </div>
      )}

      {actionId === 'logonly' && (
        <div>
          <label htmlFor="fc-mode" className="block text-[10px] font-semibold text-slate-700 uppercase tracking-wide mb-1.5">
            Target enforcement mode
          </label>
          <select
            id="fc-mode"
            value={mode}
            onChange={e => { setMode(e.target.value as 'LOG_ONLY' | 'ACTIVE'); resetPreview(); }}
            className={INPUT}
          >
            <option value="LOG_ONLY">LOG_ONLY — record decisions, do not enforce them</option>
            <option value="ACTIVE">ACTIVE — enforce again (this is the undo)</option>
          </select>
          <p className="text-[9px] text-slate-500 mt-1 leading-relaxed">
            Set per Cedar policy via <code className="font-mono">UpdatePolicy</code>. In LOG_ONLY a
            policy that was blocking a tool stops blocking it, so this LOOSENS enforcement. The plan
            reports the mode each policy is at now, which is what the undo restores.
          </p>
        </div>
      )}

      {actionId === 'pattern-match' && (
        <>
          <div>
            <label htmlFor="fc-guardrail" className="block text-[10px] font-semibold text-slate-700 uppercase tracking-wide mb-1.5">
              Guardrail to edit <span className="text-rose-600">(required)</span>
            </label>
            {guardrails && guardrails.length > 0 ? (
              <select
                id="fc-guardrail"
                value={guardrailId}
                onChange={e => { setGuardrailId(e.target.value); resetPreview(); }}
                className={INPUT}
              >
                <option value="">— select a guardrail —</option>
                {guardrails.map(g => (
                  <option key={g.id} value={g.id}>{g.name} · {g.id}</option>
                ))}
              </select>
            ) : (
              <input
                id="fc-guardrail"
                type="text"
                value={guardrailId}
                onChange={e => { setGuardrailId(e.target.value); resetPreview(); }}
                placeholder="Bedrock guardrail id"
                className={`${INPUT} font-mono`}
              />
            )}
            <p className="text-[9px] text-slate-500 mt-1 leading-relaxed">
              {guardrailsError
                ? `The guardrail list could not be read (${guardrailsError}); paste an id instead. `
                : guardrails === null ? 'Loading guardrails… ' : guardrails.length === 0 ? 'No guardrail in the governed region carries an AWS id; paste one instead. ' : ''}
              The edit applies to the DRAFT version, which is what callers passing DRAFT evaluate
              against. Callers pinned to a published version are unaffected.
            </p>
          </div>
          {!undoDirection && (
            <div>
              <label htmlFor="fc-pattern" className="block text-[10px] font-semibold text-slate-700 uppercase tracking-wide mb-1.5">
                Regex to block <span className="text-rose-600">(required)</span>
              </label>
              <input
                id="fc-pattern"
                type="text"
                value={pattern}
                onChange={e => { setPattern(e.target.value); resetPreview(); }}
                placeholder="e.g. \bACC-\d{6}\b"
                className={`${INPUT} font-mono`}
              />
              <p className="text-[9px] text-slate-500 mt-1 leading-relaxed">
                Passed to AWS verbatim and validated there, not here. Stored under the fixed name
                <code className="font-mono"> AvaFleetInputPatternFilter</code>, so re-running replaces
                it rather than accumulating entries, and the undo can find it by name.
              </p>
            </div>
          )}
        </>
      )}

      {/* Reason — required on every action. */}
      <div>
        <label htmlFor="fc-reason" className="block text-[10px] font-semibold text-slate-700 uppercase tracking-wide mb-1.5">
          Reason <span className="text-rose-600">(required)</span>
        </label>
        <textarea
          id="fc-reason"
          value={reason}
          onChange={e => { setReason(e.target.value); resetPreview(); }}
          rows={2}
          maxLength={MAX_REASON_LENGTH}
          aria-invalid={reasonIssue !== null}
          placeholder="Why this is being done — e.g. the incident id and what prompted it."
          className={INPUT}
        />
        <div className="flex items-start justify-between gap-2 mt-1">
          <p className={`text-[9px] leading-relaxed ${reasonIssue ? 'text-rose-600' : 'text-slate-500'}`}>
            {reasonIssue ?? 'Stored on the action record with the authenticated principal, as the audit trail.'}
          </p>
          <span className="text-[9px] text-slate-400 flex-shrink-0">{reason.trim().length}/{MAX_REASON_LENGTH}</span>
        </div>
      </div>

      {error && (
        <div className="rounded-lg border border-rose-300 bg-rose-50 p-3">
          <div className="flex items-start gap-2">
            <Icon name="x-circle" className="w-4 h-4 text-rose-600 mt-0.5 flex-shrink-0" strokeWidth={2} />
            <div>
              <div className="text-[11px] font-semibold text-rose-800">Request failed</div>
              <p className="text-[10px] text-rose-700 mt-0.5 leading-relaxed">{error}</p>
              <p className="text-[9px] text-rose-600 mt-1 leading-relaxed">
                Live fleet actions require the ADMIN role. A refusal here means nothing was applied —
                it is not a report about the state of the fleet.
              </p>
            </div>
          </div>
        </div>
      )}

      {/* ── Step 1: dry run ── */}
      <div className="rounded-lg border border-blue-200 bg-blue-50/70 p-3">
        <div className="flex items-center justify-between gap-2 mb-2 flex-wrap">
          <div className="flex items-center gap-2">
            <span className="text-[9px] px-1.5 py-0.5 rounded bg-blue-600 text-white font-bold">STEP 1</span>
            <span className="text-[11px] font-semibold text-slate-900">Preview — dry run</span>
          </div>
          <button
            onClick={() => void runPreview()}
            disabled={busy !== null || reasonIssue !== null || !inputsComplete || roleBlocked}
            title={gate.reason ?? undefined}
            className={`flex items-center gap-1.5 px-3 py-1.5 text-[11px] font-medium rounded-lg bg-blue-600 hover:bg-blue-700 text-white transition-colors disabled:opacity-50 disabled:cursor-not-allowed ${BTN_FOCUS} focus-visible:ring-blue-500`}
          >
            <Icon name={busy === 'preview' ? 'spinner' : 'beaker'} className={`w-3 h-3 ${busy === 'preview' ? 'animate-spin' : ''}`} strokeWidth={2} />
            Preview what this would do
          </button>
        </div>
        <p className="text-[9px] text-slate-600 leading-relaxed">
          Sends <code className="font-mono">dry_run: true</code>. No AWS write happens, and the plan
          walks the same enumeration a live run writes to — so what it names is what would change.
        </p>
        {preview && <div className="mt-3"><ResponseView resp={preview} /></div>}
        {preview && !previewCoversInputs && (
          <p className="text-[10px] text-amber-700 mt-2 leading-relaxed">
            An input changed after this preview ran, so it no longer describes what would happen.
            Preview again.
          </p>
        )}
      </div>

      {/* ── Step 2: live ── */}
      <div className="rounded-lg border-2 border-rose-300 bg-rose-50 p-3">
        <div className="flex items-center gap-2 mb-2">
          <span className="text-[9px] px-1.5 py-0.5 rounded bg-rose-600 text-white font-bold">STEP 2</span>
          <span className="text-[11px] font-semibold text-rose-900">
            Run for real — this changes AWS
          </span>
        </div>

        {blocked ? (
          <p className="text-[10px] text-rose-800 leading-relaxed">{blocked}</p>
        ) : null}

        {previewCoversInputs && !planRefused && (
          <>
            {/* The acknowledgement. Its value goes on the wire as `acknowledge_blast_radius`
                / `acknowledge_co_occupants`, and it is the operator's statement that they
                read the list above — which is why its text is the measured list and not a
                generic "I understand". This was a hardcoded `true`. */}
            {ackRequirement.required && (
              <label
                className={`flex items-start gap-2 mt-2 rounded-lg border p-2.5 cursor-pointer transition-colors ${
                  acknowledged ? 'border-rose-400 bg-white' : 'border-dashed border-rose-400 bg-rose-100/70'
                }`}
              >
                <input
                  type="checkbox"
                  checked={acknowledged}
                  onChange={e => setAcknowledged(e.target.checked)}
                  className="mt-0.5 rounded border-rose-400 flex-shrink-0"
                />
                <span className="text-[10px] text-rose-900 leading-relaxed">
                  <span className="font-semibold">I have read the plan above and accept that </span>
                  {ackRequirement.statement}.
                  <span className="block text-[9px] text-rose-700 mt-1">
                    Sent as the acknowledgement field on this request. The backend refuses a live run
                    without it — and this box, not a constant in the page, is where it comes from.
                  </span>
                </span>
              </label>
            )}

            <label htmlFor="fc-confirm" className="block text-[10px] font-semibold text-rose-900 mt-2 mb-1">
              {actionId === 'kill'
                ? <>Type the number of agents this will affect, as reported above: <code className="font-mono bg-white/70 px-1 py-0.5 rounded select-all">{confirmValue || '—'}</code></>
                : actionId === 'restrict-role'
                  ? <>Type the number of OTHER agents sharing this execution role, as listed above: <code className="font-mono bg-white/70 px-1 py-0.5 rounded select-all">{confirmValue || '—'}</code></>
                  : actionId === 'logonly'
                    ? <>Type the target mode to confirm: <code className="font-mono bg-white/70 px-1 py-0.5 rounded select-all">{confirmValue}</code></>
                    : <>Type the target id to confirm: <code className="font-mono bg-white/70 px-1 py-0.5 rounded select-all">{confirmValue}</code></>}
            </label>
            {actionId === 'kill' && (
              <p className="text-[9px] text-rose-700 mb-1.5 leading-relaxed">
                The count, not a fixed word, deliberately: a word confirms intent to click, whereas the
                number can only be typed by someone who read the blast radius.
              </p>
            )}
            {actionId === 'restrict-role' && (
              <p className="text-[9px] text-rose-700 mb-1.5 leading-relaxed">
                The co-occupant count, not the agent id. This field used to ask for the id you had just
                picked from the dropdown, which says nothing about who else sits on the role — the
                number can only be read from the plan. <span className="font-semibold">0</span> is a
                legitimate answer: it means no other fleet agent resolved to this role.
              </p>
            )}
            <div className="flex items-center gap-2">
              <input
                id="fc-confirm"
                type="text"
                value={confirmText}
                onChange={e => setConfirmText(e.target.value)}
                autoComplete="off"
                placeholder="Type it exactly"
                className="flex-1 px-2.5 py-1.5 text-xs font-mono border border-rose-300 rounded-lg bg-white text-slate-900 focus:outline-none focus-visible:ring-2 focus-visible:ring-rose-400"
              />
              {/* `roleBlocked` is a SEPARATE conjunct from `blocked` rather than folded into
                  `liveRunBlocked`, which is shared with the kill-switch panel and grades the
                  plan, not the caller. It is also not redundant with the preview gate above:
                  this whole block is unreachable without a preview today, so a blocked role
                  cannot get here — but that is a property of another control's `disabled`
                  attribute, and the write button must not depend on it to stay shut. */}
              <button
                onClick={() => void runLive()}
                disabled={blocked !== null || roleBlocked}
                title={gate.reason ?? undefined}
                className={`flex items-center gap-1.5 px-3 py-1.5 text-[11px] font-semibold rounded-lg bg-rose-600 hover:bg-rose-700 text-white transition-colors disabled:opacity-50 disabled:cursor-not-allowed ${BTN_FOCUS} focus-visible:ring-rose-500`}
              >
                <Icon name={busy === 'live' ? 'spinner' : icon} className={`w-3.5 h-3.5 ${busy === 'live' ? 'animate-spin' : ''}`} strokeWidth={2} />
                {undoDirection ? 'Reverse now' : 'Run now'} (dry_run: false)
              </button>
            </div>
          </>
        )}

        {result && <div className="mt-3"><ResponseView resp={result} /></div>}
      </div>
    </div>
  );
}

// ──────────────────────────────── response rendering ────────────────────────────────

/**
 * One response. Three things it will not do:
 *
 *  - promote a dry run to an applied action;
 *  - leave a live run that changed nothing looking like a success;
 *  - render an APPLIED containment in green.
 *
 * The verdict comes from `actionVerdict`, whose final arm is `'failed'`.
 */
function ResponseView({ resp }: { resp: FleetActionResponse }) {
  const key = actionVerdict(resp);
  const v = VERDICT[key];
  const radius = blastRadiusSummary(resp.blast_radius);
  const ts = (() => {
    // `at` is a naive UTC datetime on the wire; append the Z so the audit time is not
    // shifted by the viewer's offset.
    const raw = resp.at?.endsWith('Z') || /[+-]\d{2}:\d{2}$/.test(resp.at ?? '') ? resp.at : `${resp.at}Z`;
    const d = new Date(raw);
    return Number.isNaN(d.getTime()) ? null : d;
  })();

  return (
    <div className={`rounded-lg border p-3 ${v.wrap}`}>
      <div className="flex items-center gap-2 flex-wrap">
        <Icon name={v.icon} className="w-4 h-4 text-slate-700 flex-shrink-0" strokeWidth={2} />
        <span className={`text-[9px] px-1.5 py-0.5 rounded font-bold tracking-wide ${v.chip}`}>{v.title}</span>
        <span className="text-[9px] text-slate-500 ml-auto" title={ts ? ts.toISOString() : undefined}>
          {ts ? ts.toLocaleString() : 'timestamp unreadable'}
        </span>
      </div>
      <p className="text-[10px] text-slate-700 mt-1.5 leading-relaxed">{v.body}</p>

      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 mt-2 text-[9px] text-slate-600">
        <span>dry_run {String(resp.dry_run)}</span>
        <span>outcome {resp.outcome}</span>
        <span>{resp.targets.length} target(s)</span>
        {resp.region && <span>region {resp.region}</span>}
        <span>by {resp.requested_by ?? 'principal not recorded'}</span>
      </div>

      {resp.refusal_reason && (
        <p className="text-[10px] text-amber-900 mt-2 leading-relaxed font-medium">{resp.refusal_reason}</p>
      )}
      {resp.missing && (
        <p className="text-[10px] text-amber-900 mt-2 leading-relaxed">
          <span className="font-semibold">What is missing: </span>{resp.missing}
        </p>
      )}
      {resp.note && <p className="text-[9px] text-slate-600 mt-1.5 leading-relaxed italic">{resp.note}</p>}

      {/* Blast radius */}
      {resp.blast_radius && (
        <div className={`mt-2.5 rounded border px-2 py-1.5 ${radius.isFloor ? 'border-dashed border-amber-400 bg-amber-50/70' : 'border-slate-200 bg-white/70'}`}>
          <div className="flex items-center gap-1.5 flex-wrap">
            <Icon name="users" className="w-3.5 h-3.5 text-slate-600 flex-shrink-0" strokeWidth={2} />
            <span className="text-[10px] font-semibold text-slate-800">Blast radius</span>
            {radius.headline ? (
              <span className={`text-[10px] ${radius.understated ? 'text-rose-700 font-semibold' : 'text-slate-700'}`}>
                {radius.headline}
              </span>
            ) : (
              <span className="text-[10px] text-amber-800">
                NOT MEASURED — the counts are absent, which is not the same as zero
              </span>
            )}
            {radius.isFloor && (
              <span className="text-[8px] px-1 py-0.5 rounded bg-amber-200 text-amber-900 font-bold ml-auto">FLOOR</span>
            )}
          </div>
          {radius.warnings.map((w, i) => (
            <p key={i} className="text-[9px] text-amber-900 mt-1 leading-relaxed">{w}</p>
          ))}
          {resp.blast_radius.agent_names.length > 0 && (
            <p className="text-[9px] text-slate-600 mt-1 leading-relaxed">
              <span className="font-semibold">Agents: </span>
              {resp.blast_radius.agent_names.join(', ')}
            </p>
          )}
        </div>
      )}

      {/* Targets */}
      {resp.targets.length > 0 && (
        <div className="mt-2.5 space-y-1.5">
          {resp.targets.map((t, i) => {
            const tone = TARGET_TONE[t.outcome] ?? {
              label: 'UNRECOGNISED', chip: 'bg-amber-100 text-amber-800 border-dashed border-amber-400', icon: 'exclamation-circle' as IconName,
            };
            return (
              <div key={`${t.identifier}-${i}`} className="rounded border border-slate-200 bg-white/80 px-2 py-1.5">
                <div className="flex items-center gap-2 flex-wrap">
                  <Icon name={tone.icon} className="w-3.5 h-3.5 text-slate-600 flex-shrink-0" strokeWidth={2} />
                  <span className="text-[10px] font-semibold text-slate-800 font-mono truncate">{t.identifier}</span>
                  <span className={`text-[8px] px-1 py-0.5 rounded border font-bold tracking-wide ${tone.chip}`}>{tone.label}</span>
                  <span className="text-[8px] font-mono text-slate-500">{t.aws_api}</span>
                  <span className="text-[8px] text-slate-400 ml-auto">{t.kind}</span>
                </div>
                <p className="text-[9px] text-slate-600 mt-1 leading-relaxed">{t.detail}</p>
                {t.prior_value && (
                  <p className="text-[8px] text-slate-500 mt-0.5 font-mono">
                    prior value (what the undo restores): {t.prior_value}
                  </p>
                )}
                {t.error_code && (
                  <p className="text-[9px] text-rose-700 mt-0.5 font-mono">error: {t.error_code}</p>
                )}
                {t.co_occupants.length > 0 && (
                  <div className="mt-1 pt-1 border-t border-slate-100">
                    <p className="text-[9px] text-rose-800 leading-relaxed">
                      <span className="font-semibold">Also on this role ({t.co_occupants.length}): </span>
                      {t.co_occupants.map(c => `${c.name}${c.is_ava_machinery ? ' (AVA machinery)' : ''}`).join(', ')}
                    </p>
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}

      {/* Undo */}
      <div className="mt-2.5 pt-2 border-t border-slate-200/60 flex items-start gap-1.5">
        <Icon
          name={resp.undo.available ? 'arrow-uturn-left' : 'minus-circle'}
          className="w-3.5 h-3.5 text-slate-500 mt-0.5 flex-shrink-0"
          strokeWidth={2}
        />
        <p className="text-[9px] text-slate-600 leading-relaxed">
          <span className="font-semibold">{resp.undo.available ? 'Undo: ' : 'No undo: '}</span>
          {resp.undo.detail}
          {resp.undo.aws_api && <span className="font-mono"> ({resp.undo.aws_api})</span>}
        </p>
      </div>
    </div>
  );
}
