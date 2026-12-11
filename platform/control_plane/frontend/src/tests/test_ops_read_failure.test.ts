/**
 * Tests for `operations/readFailure.ts` — the D1/D2 classifier.
 *
 * The two things that must hold, and both get a test:
 *  - a failed read is never indistinguishable from a measurement, and the CAUSE survives;
 *  - no AWS identifier reaches the rendered string.
 */

import { describe, expect, it } from 'vitest';
import {
  CLIENT_TIMEOUT_MS,
  describeReadFailure,
  maskAwsIdentifiers,
  settleRead,
} from '../components/govern/operations/readFailure';

/** An axios client-side timeout, as the real client rejects with it. */
function axiosTimeout() {
  const e = new Error(`timeout of ${CLIENT_TIMEOUT_MS}ms exceeded`) as Error & { code?: string };
  e.code = 'ECONNABORTED';
  return e;
}

function httpError(status: number, detail?: string) {
  return {
    message: `Request failed with status code ${status}`,
    response: { status, data: detail === undefined ? {} : { detail } },
  };
}

describe('describeReadFailure', () => {
  it('classifies the axios client timeout and never echoes the transport string', () => {
    const f = describeReadFailure(axiosTimeout(), 'The AWS Service Quotas read');
    expect(f.kind).toBe('client-timeout');
    // THE defect: `timeout of 60000ms exceeded` reached the Alert Center header verbatim.
    expect(f.message).not.toContain('timeout of');
    expect(f.message).not.toContain('60000ms');
    expect(f.message).toContain('The AWS Service Quotas read');
    expect(f.message).toContain('60s');
    // It must not read as a verdict about the data.
    expect(f.message).toContain('nothing here was measured');
    // The raw text is retained for debugging, just not as the headline.
    expect(f.detail).toContain('timeout of');
  });

  it('classifies a timeout from the message alone when no error code is present', () => {
    expect(describeReadFailure(new Error('timeout of 5000ms exceeded'), 'The read').kind)
      .toBe('client-timeout');
  });

  it('does not mistake a timeout for a network failure', () => {
    // A client abort has no `response`, so a status-first classifier would call it 'network'
    // and blame the backend for something it may well have answered correctly.
    const f = describeReadFailure(axiosTimeout(), 'The read');
    expect(f.kind).not.toBe('network');
  });

  it('classifies network, auth, missing-endpoint and server failures separately', () => {
    expect(describeReadFailure(new Error('Network Error'), 'The read').kind).toBe('network');
    expect(describeReadFailure(httpError(401), 'The read').kind).toBe('unauthorized');
    expect(describeReadFailure(httpError(403), 'The read').kind).toBe('forbidden');
    expect(describeReadFailure(httpError(404), 'The read').kind).toBe('not-found');
    expect(describeReadFailure(httpError(500), 'The read').kind).toBe('server');
    expect(describeReadFailure(httpError(418), 'The read').kind).toBe('unknown');
  });

  it('every arm states that nothing was measured', () => {
    const cases: unknown[] = [
      axiosTimeout(),
      new Error('Network Error'),
      httpError(401),
      httpError(403),
      httpError(404),
      httpError(500),
      httpError(418),
    ];
    for (const c of cases) {
      const f = describeReadFailure(c, 'The read');
      expect(f.message.toLowerCase()).toContain('measured');
    }
  });

  it('accepts a bare string, because hooks expose `error` as a string', () => {
    // useOperationsApi's factory stores `err.message`, so the classifier only ever sees the
    // string on that path. It must still classify.
    const f = describeReadFailure('timeout of 60000ms exceeded', 'The alert rules read');
    expect(f.kind).toBe('client-timeout');
  });

  it('masks an account id out of a backend detail', () => {
    const f = describeReadFailure(httpError(500, 'AccessDenied for account 123456789012'), 'The read');
    expect(f.detail).not.toContain('123456789012');
    expect(f.detail).toContain('************');
    expect(f.message).not.toContain('123456789012');
  });

  it('masks an ARN out of a backend detail', () => {
    const detail = 'User arn:aws:sts::123456789012:assumed-role/AvaRole/sess is not authorized';
    const f = describeReadFailure(httpError(403, detail), 'The read');
    expect(f.detail).not.toContain('arn:aws:sts::123456789012');
    expect(f.detail).not.toContain('123456789012');
    expect(f.detail).toContain('arn:***:***');
  });
});

describe('maskAwsIdentifiers', () => {
  it('leaves text with no identifiers untouched', () => {
    expect(maskAwsIdentifiers('Request failed with status code 500')).toBe(
      'Request failed with status code 500',
    );
  });

  it('masks the ARN before the account id, so the ARN pattern still matches', () => {
    // Masking account ids FIRST would shred the ARN into `arn:aws:iam::************:role/X`
    // and the ARN rule would then never fire. Ordering is the whole correctness question.
    const out = maskAwsIdentifiers('arn:aws:iam::123456789012:role/AvaExec');
    expect(out).toBe('arn:***:***');
  });

  it('masks every occurrence, not just the first', () => {
    const out = maskAwsIdentifiers('123456789012 and 210987654321');
    expect(out).toBe('************ and ************');
  });

  it('does not mangle a 13-digit epoch-ms timestamp', () => {
    expect(maskAwsIdentifiers('at 1761300000000')).toBe('at 1761300000000');
  });

  it('masks an ARN with an empty account field (S3 / service ARNs)', () => {
    expect(maskAwsIdentifiers('arn:aws:s3:::ava-bedrock-logs')).toBe('arn:***:***');
  });
});

describe('settleRead', () => {
  it('returns the payload on success, including a falsy one', async () => {
    const r = await settleRead(Promise.resolve(0), 'The read');
    expect(r.ok).toBe(true);
    // A measured zero must survive. `ok` is checked, never the payload's truthiness.
    if (r.ok) expect(r.payload).toBe(0);
  });

  it('never rejects, and keeps the classified failure', async () => {
    const r = await settleRead(Promise.reject(axiosTimeout()), 'The AWS Service Quotas read');
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.failure.kind).toBe('client-timeout');
      expect(r.failure.message).not.toContain('timeout of');
    }
  });

  it('distinguishes a failed read from a measured empty payload', async () => {
    // The whole point of replacing `.catch(() => null)`: both used to be `null`.
    const empty = await settleRead(Promise.resolve({ quotas: [], live: true }), 'The read');
    const failed = await settleRead(Promise.reject(httpError(500)), 'The read');
    expect(empty.ok).toBe(true);
    expect(failed.ok).toBe(false);
  });
});
