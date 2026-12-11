/**
 * Two frontend/backend field contracts that no other gate can see.
 *
 * Both defects below shipped on this branch and were found by an audit, not by a gate.
 * They share one shape: **the TypeScript type asserted something the API does not
 * promise**, so `tsc` stayed exit 0 over code that was already wrong.
 *
 *   1. The backend renamed a model-invocation field `caller_arn` -> `caller`. The sole
 *      frontend reader kept reading `caller_arn`, so the Caller chip silently stopped
 *      rendering for every invocation. Not a crash - the read is `&&`-guarded - which is
 *      what made it invisible: a missing chip reads as "no caller identity was captured",
 *      which is false, on the audit surface this module exists to provide. `tsc` could not
 *      see it because `invocations` is declared `any[]` in that component.
 *
 *   2. `UsageHistoryResponse.current_usage` was widened to `Optional[float]` on the
 *      backend and left non-nullable `number` in TypeScript. One `.toLocaleString()` on it
 *      was therefore left unnarrowed while every sibling in the same file was fixed - a
 *      render-time TypeError reachable by selecting a service.
 *
 * WHY THESE ASSERTIONS AND NOT A TYPE. There is no generated client here; `client.ts` is
 * hand-written, so a backend rename cannot break the build by construction. These gates read
 * the BACKEND source as the source of truth and assert the frontend agrees. They are
 * deliberately narrow: two fields that actually broke, not a schema differ, because a broad
 * differ over 801 interfaces would be noise and would be disabled within a week.
 *
 * Asserted on comment-stripped source via `codeOnly`, which is load-bearing here: the fix
 * commits added long comments that NAME both `caller_arn` and `current_usage`, and a raw
 * substring match would be satisfied by the prose explaining the fix rather than by the code
 * doing it. Mutation-proven; see MUTATION notes per test.
 */

import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { codeOnly } from './sourceText';

const read = (p: string) => readFileSync(resolve(__dirname, p), 'utf8');

const BACKEND_AGENTCORE = read('../../../backend/src/services/govern_agentcore_service.py');
const BACKEND_CAPACITY = read('../../../backend/src/models/govern_capacity.py');
const OBSERVABILITY = codeOnly(read('../components/govern/AgentCoreObservability.tsx'));
const CAPACITY_UI = codeOnly(read('../components/govern/finops/CapacityManagement.tsx'));
const CLIENT = codeOnly(read('../api/client.ts'));

describe('model-invocation caller field', () => {
  it('the backend emits "caller" and no longer emits "caller_arn"', () => {
    // Anchors the gate to measured backend reality rather than to my memory of it. If the
    // backend renames again, THIS fails first and names the cause, instead of the UI going
    // quietly blank.
    // MUTATION: n/a - this asserts the other side of the contract. If it fails, the backend
    // changed and the frontend assertions below are no longer the right question.
    expect(BACKEND_AGENTCORE).toMatch(/"caller":\s*mask_identity\(/);
    expect(BACKEND_AGENTCORE).not.toMatch(/"caller_arn"/);
  });

  it('the frontend reads the CURRENT key, so the Caller chip renders', () => {
    // THE CENTRAL ASSERTION. Reading only `caller_arn` is the shipped defect.
    //
    // THE NEGATIVE LOOKAHEAD IS THE WHOLE TEST. My first version was
    // `expect(OBSERVABILITY).toContain('inv.caller')`, which is UNFAILABLE: `inv.caller` is
    // a SUBSTRING of `inv.caller_arn`, so reverting the component to the defect left it
    // green. Mutation caught it; inspection had not. `\b(?!_arn)` is what makes the
    // assertion mean "reads the new key" rather than "mentions the old one".
    //
    // MUTATION: reverting to `{inv.caller_arn && (` -> RED.
    expect(OBSERVABILITY).toMatch(/inv\.caller\b(?!_arn)/);
  });

  it('the frontend still tolerates the OLD key, because the backend container can be stale', () => {
    // Not legacy clutter, and the reason is specific to this repo: the backend container has
    // NO source volume mount, so a freshly built frontend can legitimately run against a
    // backend still emitting `caller_arn`. Dropping the fallback reintroduces the blank chip
    // in exactly that window.
    //
    // COUNTED, not matched once. The fallback appears three times in the component (the
    // render guard, the `title`, and the chip text) and all three must keep it - a partial
    // revert that fixes one and leaves two is still a bug. My first version used a single
    // `toMatch`, which stayed green when a mutation replaced only the first occurrence.
    //
    // MUTATION: replacing ANY ONE of the three `inv.caller || inv.caller_arn` -> RED.
    const fallbacks = [...OBSERVABILITY.matchAll(/inv\.caller\s*\|\|\s*inv\.caller_arn/g)].length;
    expect(fallbacks).toBe(3);
  });
});

describe('UsageHistoryResponse.current_usage nullability', () => {
  it('the backend declares current_usage Optional and current_limit NOT optional', () => {
    // The asymmetry is deliberate upstream and the frontend must mirror it exactly. Asserting
    // both directions stops a future author "fixing" the mismatch by widening the wrong one.
    expect(BACKEND_CAPACITY).toMatch(/current_usage:\s*Optional\[float\]/);
    expect(BACKEND_CAPACITY).toMatch(/current_limit:\s*float(?!\s*\|)/);
    expect(BACKEND_CAPACITY).not.toMatch(/current_limit:\s*Optional/);
  });

  it('the TypeScript declaration admits null, which is what makes tsc able to catch misuse', () => {
    // This is the ROOT of defect 2: while the type said `number`, tsc reported exit 0 over an
    // unguarded deref. With `number | null` it reports the error. The gate is on the type, not
    // only on the call site, because the type is what protects every FUTURE call site.
    // MUTATION: `current_usage: number | null` -> `current_usage: number` -> RED here, and
    // independently `tsc` drops from 1 error to 0, which is the real proof.
    expect(CLIENT).toMatch(/current_usage:\s*number\s*\|\s*null/);
    expect(CLIENT).toMatch(/current_limit:\s*number;/);
  });

  it('the render site narrows current_usage and does NOT substitute zero', () => {
    // An unmeasured usage must render as an em dash, not 0. "0 / 1,000" on a capacity surface
    // asserts measured zero utilisation - headroom nobody confirmed exists - which is the
    // honesty rule this repo applies everywhere else.
    // MUTATION: restoring the bare `historyData.current_usage.toLocaleString()` -> RED.
    // MUTATION: narrowing with `?? 0` instead of an em dash -> RED on the second assertion.
    expect(CAPACITY_UI).toMatch(/historyData\.current_usage === null/);
    expect(CAPACITY_UI).not.toMatch(/current_usage\s*\?\?\s*0/);
    expect(CAPACITY_UI).not.toMatch(/current_usage\s*\|\|\s*0/);
  });

  it('exactly one current_usage deref exists, and one null guard covers it', () => {
    // The sibling-site check. Defect 2 was ONE unnarrowed deref among several that HAD been
    // fixed, so the live failure mode is "someone adds a second one" - and tsc only helps
    // while the declaration above stays honest.
    //
    // Counted rather than context-matched on purpose. My first version of this test tried to
    // prove each deref sat on a ternary's false branch by regexing the 60 characters before
    // it; that window does not reach back past the em-dash branch, so the test failed against
    // CORRECT code. A fragile detector that red-flags the fix is worse than a coarse one: the
    // next author deletes it. Counts cannot be wrong about what they measure.
    //
    // MUTATION: adding a second `historyData.current_usage.toLocaleString()` -> RED (2 !== 1).
    // MUTATION: deleting the `=== null` guard -> RED on the guard assertion.
    const derefs = [...CAPACITY_UI.matchAll(/current_usage\.toLocaleString\(\)/g)].length;
    const guards = [...CAPACITY_UI.matchAll(/historyData\.current_usage === null/g)].length;
    expect(derefs).toBe(1);
    expect(guards).toBe(1);
  });
});
