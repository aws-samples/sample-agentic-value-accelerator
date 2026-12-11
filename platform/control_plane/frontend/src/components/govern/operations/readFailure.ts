/**
 * Turning a transport exception into something an operator can act on.
 *
 * WHY THIS FILE EXISTS
 * --------------------
 * Measured on the Alert Center, 2026-10-24: the header strip rendered
 *
 *     Rules: Unavailable timeout of 60000ms exceeded
 *
 * `timeout of 60000ms exceeded` is axios's own `Error.message`, printed verbatim into the
 * UI by `{alertsError || rulesError}`. Three separate things are wrong with shipping that
 * string:
 *
 *  1. It names an implementation detail (the axios client's `timeout: 60_000`) and not the
 *     thing that happened, which is that AVA stopped waiting before the backend answered.
 *     An operator cannot tell from it whether AWS is down, the backend is down, the read is
 *     merely slow, or they lack permission — and those have four different responses.
 *  2. It is indistinguishable from a backend `detail`. A FastAPI 500 body and an axios
 *     client-side abort arrive at the same `.message` and were rendered the same way, so a
 *     real server error and "we gave up" looked alike.
 *  3. It is unmasked. Any ARN, account id or AWS error string that a backend puts in a
 *     `detail` reaches the DOM through this path untouched. The backend has
 *     `mask_arn_in_text` / `mask_arn` / `mask_account_id` on every response, and that
 *     protection ends the moment a client renders a raw exception.
 *
 * So: classify first, and mask whatever is passed through.
 *
 * WHAT THIS IS NOT
 * ----------------
 * Not a replacement for keeping the raw message. `governanceSourceLiveness` deliberately
 * retains the verbatim rejection text because it is the only thing that distinguishes a
 * dead port from a bad path, and that reasoning is correct — for a diagnostics surface. The
 * difference is the audience: a KPI header is read during an incident by someone who needs
 * the cause, not the exception. `kind` keeps the distinction machine-readable so a caller
 * that wants to show the raw text can still reach `detail`.
 *
 * Pure functions, no React: vitest here has no jsdom, so component bodies cannot be
 * rendered and the honesty logic has to live somewhere testable. Established pattern in
 * this module (see `policyDriftDerive.ts`, `fleetActionDerive.ts`).
 */

/** The axios client's configured timeout (api/client.ts). Mirrored for the copy only. */
export const CLIENT_TIMEOUT_MS = 60_000;

/**
 * What went wrong, as a category a renderer can branch on.
 *
 * `client-timeout` is the arm that did not exist and is the whole point of the file. It is
 * NOT a backend failure: the request left, the backend may well have answered correctly a
 * few seconds later, and the browser had already stopped listening. Treating it as "the
 * service is unavailable" is wrong in a way that sends someone to page the wrong team.
 */
export type ReadFailureKind =
  | 'client-timeout'
  | 'network'
  | 'unauthorized'
  | 'forbidden'
  | 'not-found'
  | 'server'
  | 'unknown';

export interface ReadFailure {
  kind: ReadFailureKind;
  /**
   * One sentence naming the CAUSE, safe to render. Never a transport exception, never an
   * unmasked identifier.
   */
  message: string;
  /**
   * The masked original, for a tooltip or a diagnostics panel. Kept rather than dropped —
   * see the note above about `governanceSourceLiveness` — but never the headline.
   */
  detail: string | null;
}

// ─────────────────────────── Masking ───────────────────────────

/**
 * ARN, longest-match first. `mask_arn_in_text` runs BEFORE account-id masking on the
 * backend for exactly one reason: an ARN contains a 12-digit account id, so masking account
 * ids first shreds the ARN into an unrecognisable fragment that the ARN pattern then fails
 * to match. The same ordering applies here and the two functions below are called in that
 * order, never independently.
 */
const ARN_RE = /arn:[a-z0-9-]*:[a-z0-9-]*:[a-z0-9-]*:(\d{12}|):[^\s"'`,;)\]]*/gi;

/** A bare 12-digit run. Bounded by non-digits so a 13-digit epoch-ms is not mangled. */
const ACCOUNT_ID_RE = /(?<!\d)\d{12}(?!\d)/g;

/**
 * Mask every AWS identifier in free text.
 *
 * Exported and tested on its own because this is the half that is easy to get subtly
 * wrong, and because the invariant ("no 12-digit run survives") is worth asserting
 * directly rather than only through a message string.
 */
export function maskAwsIdentifiers(text: string): string {
  return text
    .replace(ARN_RE, 'arn:***:***')
    .replace(ACCOUNT_ID_RE, '************');
}

// ─────────────────────────── Classification ───────────────────────────

/**
 * Narrow an unknown throw into the parts we can classify, without `any`.
 *
 * Mirrors the shape axios rejects with. `code` is checked alongside the message because
 * `ECONNABORTED` is the reliable signal for a client-side abort and the message wording is
 * not a contract.
 */
function narrow(e: unknown): { status: number | null; code: string | null; message: string | null; detail: string | null } {
  if (typeof e === 'string') return { status: null, code: null, message: e, detail: null };
  const err = e as {
    response?: { status?: number; data?: unknown };
    code?: string;
    message?: string;
  } | null;
  if (!err || typeof err !== 'object') return { status: null, code: null, message: null, detail: null };
  const data = err.response?.data;
  const detail =
    data && typeof data === 'object' && typeof (data as { detail?: unknown }).detail === 'string'
      ? (data as { detail: string }).detail
      : null;
  return {
    status: typeof err.response?.status === 'number' ? err.response.status : null,
    code: typeof err.code === 'string' ? err.code : null,
    message: typeof err.message === 'string' ? err.message : null,
    detail,
  };
}

/** `timeout of 60000ms exceeded`, and the `ECONNABORTED` that accompanies it. */
function isClientTimeout(code: string | null, message: string | null): boolean {
  if (code === 'ECONNABORTED' || code === 'ETIMEDOUT') return true;
  return message !== null && /timeout of \d+ms exceeded/i.test(message);
}

/**
 * Classify a rejected read.
 *
 * `label` names the thing being read ("The Service Quotas read", "The alert rules read") so
 * the sentence is complete without the call site adding a prefix that may or may not read
 * grammatically.
 *
 * Note the ORDER: a client timeout is tested before anything else, because an aborted
 * request has no `response` at all and would otherwise fall through to `network` and be
 * reported as "the backend did not answer" — which is a claim about the backend that this
 * code has no evidence for.
 */
export function describeReadFailure(e: unknown, label: string): ReadFailure {
  const { status, code, message, detail } = narrow(e);
  const raw = detail ?? message;
  const maskedDetail = raw === null ? null : maskAwsIdentifiers(raw);

  if (isClientTimeout(code, message)) {
    return {
      kind: 'client-timeout',
      message:
        `${label} did not finish within AVA's ${Math.round(CLIENT_TIMEOUT_MS / 1000)}s request limit, ` +
        `so the browser stopped waiting. This is not a report about the data: the backend may have ` +
        `answered after the limit, and nothing here was measured.`,
      detail: maskedDetail,
    };
  }

  if (status === null) {
    return {
      kind: 'network',
      message: `${label} could not reach the AVA backend. Nothing was measured.`,
      detail: maskedDetail,
    };
  }

  if (status === 401) {
    return {
      kind: 'unauthorized',
      message: `${label} was rejected because this session is not authenticated. Nothing was measured.`,
      detail: maskedDetail,
    };
  }

  if (status === 403) {
    return {
      kind: 'forbidden',
      message: `${label} was refused: this role is not permitted to perform it. Nothing was measured.`,
      detail: maskedDetail,
    };
  }

  if (status === 404) {
    return {
      kind: 'not-found',
      message: `${label} has no endpoint on this backend — it is older than this UI. Nothing was measured.`,
      detail: maskedDetail,
    };
  }

  if (status >= 500) {
    return {
      kind: 'server',
      message: `${label} failed inside the AVA backend (HTTP ${status}). Nothing was measured.`,
      detail: maskedDetail,
    };
  }

  return {
    kind: 'unknown',
    message: `${label} did not complete (HTTP ${status}). Nothing was measured.`,
    detail: maskedDetail,
  };
}

/**
 * Settle a read into a discriminated union without ever rejecting.
 *
 * Replaces `.catch(() => null)`. A bare null-on-catch is the defect this whole file is
 * about from the other direction: it throws away WHICH failure occurred, so every renderer
 * downstream has exactly one thing it can say, and the one thing it can say is nothing.
 * Measured consequence on the Capacity tab: a 70.8s endpoint that answered `live: true`
 * with 92 real quotas was discarded by the 60s client abort, and the page then rendered 11
 * hardcoded demo rows with no way to tell the operator why.
 */
export type SettledRead<T> =
  | { ok: true; payload: T }
  | { ok: false; failure: ReadFailure };

export async function settleRead<T>(promise: Promise<T>, label: string): Promise<SettledRead<T>> {
  try {
    return { ok: true, payload: await promise };
  } catch (e) {
    return { ok: false, failure: describeReadFailure(e, label) };
  }
}
