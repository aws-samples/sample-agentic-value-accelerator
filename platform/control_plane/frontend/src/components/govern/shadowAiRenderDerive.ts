/**
 * shadowAiRenderDerive — what the Shadow AI Detection panel may claim, and when.
 *
 * THE DEFECT
 * ----------
 * The panel had three arms: scanning / detector-unavailable / "No Shadow AI Detected".
 * The third was reached on `issueCount === 0`, which is true for a `shadow_ai` block
 * that ANSWERED but measured nothing. The detector's own honest-degrade flag was read
 * only for STYLING — the headline still said "No Shadow AI Detected" and the sub-line
 * still said "all observed usage is from approved users, tools, and models", in slate
 * instead of emerald. Greying an all-clear does not stop it being an all-clear.
 *
 * That matters because a zero here is routinely an ABSENCE OF TELEMETRY. Measured
 * 2026-10-23 on the sibling route `GET /govern/developer-ai/shadow-ai`:
 *
 *     live: false, source: "cloudwatch-no-telemetry", total_count: 0
 *     note: "No claude_code/session.count metric streams exist, so no tool and no user
 *            could be examined. ... Zero findings is absence of telemetry, NOT absence
 *            of shadow AI."
 *
 * The `session.count` stream that detector needs is provisioned by no IaC in this
 * deployment and does not exist. The block this panel reads
 * (`GET /govern/developer-ai/usage` → `shadow_ai`) degrades the same way: the backend
 * sets `live = tokens.available`, i.e. whether the Bedrock invocation-log token source
 * answered, and drops `source` from `cloudtrail+bedrock-invocation-logs` to `cloudtrail`
 * when it did not. So a non-live block with no rows is "we could not look", and the only
 * honest rendering of it is neither "all clear" nor "shadow AI detected" — it is
 * NOT MEASURED, with the reason.
 *
 * So `not-measured` is now its own state, ordered BEFORE `all-clear`, and `all-clear` is
 * unreachable unless the detector reported itself live. A measured zero is still a real
 * finding and still renders as one — that direction of lie is just as bad.
 *
 * Extracted as pure functions because vitest here has no jsdom, so component bodies
 * cannot be rendered — the established pattern in this module (see
 * developerAiAnomalyDerive, policyDriftDerive, risk/concentrationDerive).
 */

import type { ShadowAiDetection } from '../../api/client';

/** A settled (or in-flight) read of the usage route that carries the `shadow_ai` block. */
export interface ShadowRead {
  /** True while the usage read is in flight. No verdict may be stated from this state. */
  loading: boolean;
  /** True when the usage read itself rejected (timeout, network, 5xx). */
  failed: boolean;
  /** The `shadow_ai` block, or `null` when the response carried none. */
  shadow: ShadowAiDetection | null;
}

/**
 * What the panel should render.
 *
 * Five arms, and NONE of the non-measured ones is reassuring:
 * - `scanning`      — read in flight. Claims nothing.
 * - `unavailable`   — no `shadow_ai` block at all (failed read, or a response without one).
 * - `not-measured`  — a block exists but reported itself non-live. The reason is in `note`.
 * - `all-clear`     — a LIVE detector reported zero findings. The only measured zero.
 * - `findings`      — rows were observed.
 */
export type ShadowPanelState =
  | { kind: 'scanning' }
  | { kind: 'unavailable'; failed: boolean }
  | { kind: 'not-measured'; source: string; note: string | null }
  | { kind: 'all-clear'; source: string; note: string | null }
  | { kind: 'findings'; count: number; source: string; note: string | null };

/**
 * Rows the detector actually returned.
 *
 * Deliberately NOT `total_shadow_events`. That field is a CloudTrail *event* count
 * (measured 1300 against 28 findings on 2026-10-23) and is not the number of findings;
 * publishing it as one would overstate by ~46x. It is also the field whose `0` must
 * never become a measured zero — see `shadowChipCount`.
 */
export function shadowFindingCount(shadow: ShadowAiDetection): number {
  return (
    (shadow.unapproved_users?.length ?? 0) +
    (shadow.unknown_tools?.length ?? 0) +
    (shadow.unapproved_models?.length ?? 0)
  );
}

export function deriveShadowPanel({ loading, failed, shadow }: ShadowRead): ShadowPanelState {
  if (loading) return { kind: 'scanning' };
  if (!shadow) return { kind: 'unavailable', failed };

  const source = shadow.source || 'shadow-AI detector';
  const note = shadow.note ?? null;
  const count = shadowFindingCount(shadow);

  // Findings first. Rows that were observed are observed whatever the token source did;
  // a non-live block with rows means the FINDINGS are real and their tokens/cost are not.
  // Suppressing them because the detector degraded would be the lie pointed the other way.
  if (count > 0) return { kind: 'findings', count, source, note };

  // Zero rows. Only a detector that reported itself live may have that read as a
  // measurement. `!== true` and not falsiness: a response that omits `live` is not a
  // response claiming it measured anything.
  if (shadow.live !== true) return { kind: 'not-measured', source, note };

  return { kind: 'all-clear', source, note };
}

/**
 * The header chip's count, or `null` for "not measured".
 *
 * `null` renders as an em dash. `all-clear` returns a real `0` because a live detector's
 * zero IS a measurement and must read as one. Every other arm returns `null`: a `0` chip
 * beside the words "Shadow AI Detection" is an affirmative security claim, and on three
 * of these five arms nobody computed it.
 */
export function shadowChipCount(state: ShadowPanelState): number | null {
  if (state.kind === 'findings') return state.count;
  if (state.kind === 'all-clear') return 0;
  return null;
}

/** True only for the arm that may publish a cost total, i.e. the one with rows. */
export function hasPublishableFindings(state: ShadowPanelState): boolean {
  return state.kind === 'findings';
}
