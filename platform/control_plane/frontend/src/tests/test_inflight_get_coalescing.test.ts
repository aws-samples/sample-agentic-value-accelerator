/**
 * TWO CONCURRENT CALLERS OF ONE GET URL MUST SHARE ONE REQUEST.
 *
 * ══════════════════════════════════════════════════════════════════════════════════════
 * WHAT THIS FIXES, measured by driving the browser on 2026-11-17
 * ══════════════════════════════════════════════════════════════════════════════════════
 *
 * One load of `/govern` fired **45** `/api/v1/govern/*` requests, every one 200, with
 * heavy duplication:
 *
 *     /govern/data-sources/status   3x   (~5.2s each when curled alone)
 *     /govern/models/catalog        3x
 *     /govern/cost/budgets          3x
 *     /govern/agentcore/agents      3x
 *     ...and 12 further endpoints   2x each
 *
 * Against ONE uvicorn worker and a 40-token anyio threadpool, that queue is why the AWS
 * Data Sources panel sat on "—/— checking" for 10-17 seconds before resolving to its
 * correct "59/63 verified". Nothing failed. The reads waited behind each other, and a
 * 17-second placeholder reads as "not online" to anyone looking at it.
 *
 * The duplication was structural rather than one component's bug: `DataSourceIndicator`
 * fetches the status, `useCacheWarming` warms the same URL, and `useGovernanceAggregator`
 * has no dedup of its own. Three independent callers, three identical 5-second probes.
 *
 * AFTER: 45 -> 29 requests on the same page, `data-sources/status` down to 1x, zero
 * failures. Verified by driving it, not by reading the diff.
 *
 * ── THE DISTINCTION THESE TESTS DEFEND ───────────────────────────────────────────────
 *
 * This is IN-FLIGHT COALESCING, not caching. A settled request is forgotten, so the next
 * call goes to the network. That matters: a silent client-side response cache would let a
 * surface render a figure with no way to know its age, and this codebase already solves
 * staleness SERVER-side via `get_or_load` with a `cached_at` stamp the surfaces render.
 * Two caches with one of them invisible is strictly worse than one honest cache.
 *
 * And it is GETs ONLY. Two POSTs are two intended acts; coalescing them would silently
 * drop a write, which is the worst outcome available here.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { readFileSync } from 'fs';
import { join } from 'path';
import { codeOnly } from './sourceText';

const SRC = join(__dirname, '..', 'api', 'client.ts');
const code = codeOnly(readFileSync(SRC, 'utf8'));

describe('the coalescing wrapper is applied to GET and nothing else', () => {
  it('wraps get, and leaves the writing verbs alone', () => {
    // A write must never be coalesced. If someone extends this to post/put/delete, two
    // deliberate acts collapse into one and the second silently never happens.
    expect(code).toContain('client.get = function dedupedGet');
    expect(code).not.toMatch(/client\.post\s*=\s*function/);
    expect(code).not.toMatch(/client\.put\s*=\s*function/);
    expect(code).not.toMatch(/client\.delete\s*=\s*function/);
    expect(code).not.toMatch(/client\.patch\s*=\s*function/);
  });

  it('deletes the key in a finally, so a REJECTED request cannot poison it', () => {
    // Without `finally`, one failed GET would leave its rejected promise in the map and
    // every later caller of that URL would inherit the old failure forever -- a far worse
    // defect than the duplication this fixes.
    expect(code).toMatch(/\.finally\(\(\) => \{\s*inFlight\.delete\(key\);/);
  });

  it('is not a cache: nothing is retained after settling', () => {
    // The only mutations of the map are one set and one delete. A `get`-after-settle path
    // (an entry that survives `finally`) would make this a silent TTL-less cache.
    expect((code.match(/inFlight\.set\(/g) ?? [])).toHaveLength(1);
    expect((code.match(/inFlight\.delete\(/g) ?? [])).toHaveLength(1);
    // And no timestamping, which is what a cache would need.
    expect(code).not.toMatch(/inFlight[\s\S]{0,80}Date\.now\(\)/);
  });

  it('the key separates different params, so ?days=1 and ?days=30 are different reads', () => {
    expect(code).toContain('function coalesceKey');
    expect(code).toContain('JSON.stringify(entries)');
    // Sorted, so argument order cannot make two identical requests look different.
    expect(code).toMatch(/\.sort\(\(\[a\], \[b\]\) => a\.localeCompare\(b\)\)/);
    // An unserialisable param must NOT coalesce -- we cannot prove two such calls match.
    expect(code).toContain('#nocoalesce:');
  });
});

describe('it actually coalesces, driven rather than asserted', () => {
  /**
   * SOURCE ASSERTIONS ABOVE PROVE THE SHAPE. These prove the BEHAVIOUR, because a wrapper
   * that is present but wired wrong would satisfy every grep above. This repo has been
   * burned repeatedly by gates that only read source -- including by me earlier today,
   * when a hand-built response object made a cost gate score 3/10 on mutation.
   */
  let client: typeof import('../api/client');

  beforeEach(async () => {
    vi.resetModules();
    client = await import('../api/client');
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('exposes an in-flight count that starts at zero', () => {
    expect(client.inFlightGetCount()).toBe(0);
  });

  it('two concurrent GETs of one URL issue ONE underlying request', async () => {
    const seen: string[] = [];
    let resolveIt: (v: unknown) => void = () => {};
    const gate = new Promise((r) => { resolveIt = r; });

    // Intercept at the adapter so the real `client.get` wrapper is exercised.
    const axios = (await import('axios')).default;
    const spy = vi.spyOn(axios.Axios.prototype, 'request').mockImplementation(
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      async function (this: unknown, cfg: any) {
        seen.push(String(cfg?.url));
        await gate;
        return { data: { ok: true }, status: 200, statusText: 'OK', headers: {}, config: cfg };
      } as never,
    );

    const a = client.default.get('/api/v1/probe');
    const b = client.default.get('/api/v1/probe');
    expect(client.inFlightGetCount()).toBe(1);

    resolveIt(null);
    const [ra, rb] = await Promise.all([a, b]);

    // ONE network call for two callers, and both received the same settled value.
    expect(seen.filter((u) => u === '/api/v1/probe')).toHaveLength(1);
    expect(ra).toBe(rb);
    spy.mockRestore();
  });

  it('a settled GET is forgotten, so the next call goes to the network again', async () => {
    const seen: string[] = [];
    const axios = (await import('axios')).default;
    const spy = vi.spyOn(axios.Axios.prototype, 'request').mockImplementation(
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      async function (this: unknown, cfg: any) {
        seen.push(String(cfg?.url));
        return { data: { n: seen.length }, status: 200, statusText: 'OK', headers: {}, config: cfg };
      } as never,
    );

    await client.default.get('/api/v1/probe2');
    expect(client.inFlightGetCount()).toBe(0);
    await client.default.get('/api/v1/probe2');

    // TWO calls, because this is coalescing and not caching. If this ever reads 1, a
    // silent cache has been introduced and surfaces can render data of unknown age.
    expect(seen.filter((u) => u === '/api/v1/probe2')).toHaveLength(2);
    spy.mockRestore();
  });

  it('a REJECTED GET clears its key, so the next caller retries', async () => {
    const axios = (await import('axios')).default;
    let calls = 0;
    const spy = vi.spyOn(axios.Axios.prototype, 'request').mockImplementation(
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      async function (this: unknown) {
        calls += 1;
        throw new Error('boom');
      } as never,
    );

    await expect(client.default.get('/api/v1/boom')).rejects.toThrow();
    expect(client.inFlightGetCount(), 'the failed key must not linger').toBe(0);
    await expect(client.default.get('/api/v1/boom')).rejects.toThrow();
    expect(calls, 'the second caller must reach the network, not inherit the failure').toBe(2);
    spy.mockRestore();
  });

  it('different params are NOT coalesced together', async () => {
    const seen: string[] = [];
    let resolveIt: (v: unknown) => void = () => {};
    const gate = new Promise((r) => { resolveIt = r; });
    const axios = (await import('axios')).default;
    const spy = vi.spyOn(axios.Axios.prototype, 'request').mockImplementation(
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      async function (this: unknown, cfg: any) {
        seen.push(`${cfg?.url}|${JSON.stringify(cfg?.params ?? null)}`);
        await gate;
        return { data: {}, status: 200, statusText: 'OK', headers: {}, config: cfg };
      } as never,
    );

    const p1 = client.default.get('/api/v1/win', { params: { days: 1 } });
    const p2 = client.default.get('/api/v1/win', { params: { days: 30 } });
    expect(client.inFlightGetCount(), 'two distinct windows, two requests').toBe(2);
    resolveIt(null);
    await Promise.all([p1, p2]);
    expect(seen).toHaveLength(2);
    spy.mockRestore();
  });
});
