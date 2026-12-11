/**
 * Two counts that existed only in an API response, and one type that drew an absence.
 *
 * Both are the same defect from different directions: the backend measured something
 * honestly and the surface either could not see it or actively contradicted it.
 *
 * 1. CAPACITY ALERTS — the measured/attempted split existed ONLY inside the free-text
 *    `note`, and `finops/CapacityManagement.tsx` rendered no `note`. Worse, the component
 *    did not merely skip it: `const [, setAlertsData]` elided the GETTER, so the setter was
 *    write-only and nothing from the alerts payload could reach the DOM at all. The counts
 *    were structured on the upstream `QuotasResponse` but were flattened to prose on the
 *    way onto `AlertsResponse`, AND the frontend `QuotasResponse` interface did not declare
 *    them either, so they were invisible to the type system in both places.
 *
 * 2. POLICY ENGINE COUNT — `PolicyEngineRecord.policy_count` was typed `number`, the
 *    backend shipped `0` plus `policy_count_measured: false` plus a per-row `note`, and
 *    `PolicyEngineList.tsx` drew the `0`: "0 policies" for an engine whose policy walk was
 *    throttled, on a screen about Cedar enforcement. The component also carried its own
 *    duplicate local interface that omitted all three honesty fields, so `tsc` was happy
 *    and the fields were unreachable.
 *
 * Vitest here has no jsdom and no RTL, so these are source and type gates. The type half is
 * the stronger one: `npm run typecheck` now makes the nullable contract unavoidable at every
 * call site, which no source gate could achieve.
 */

import { describe, it, expect } from 'vitest';
import { existsSync, readFileSync } from 'fs';
import { join } from 'path';
import { codeOnly, openingTags } from './sourceText';

const SRC = join(__dirname, '..');

/**
 * COMMENTS STRIPPED on the component sources.
 *
 * Each file's docblock describes the defect it just fixed, which means quoting the broken
 * code: `CapacityManagement.tsx` names the elided getter and the bare badge in prose. Two
 * gates here failed on those sentences rather than on any code. See `sourceText.codeOnly`.
 *
 * `client.ts` is read RAW, because every assertion against it is scoped to an
 * `export interface` body by `interfaceBody()` and the field declarations carry their
 * rationale in doc comments that must be allowed to mention the old types.
 */
const client = readFileSync(join(SRC, 'api', 'client.ts'), 'utf-8');
const capacity = codeOnly(readFileSync(
  join(SRC, 'components', 'govern', 'finops', 'CapacityManagement.tsx'), 'utf-8',
));
const engineList = codeOnly(readFileSync(
  join(SRC, 'components', 'policies', 'PolicyEngineList.tsx'), 'utf-8',
));

/** The body of an `export interface <name>` block, for field-level assertions. */
function interfaceBody(source: string, name: string): string {
  const start = source.indexOf(`export interface ${name} {`);
  expect(start, `interface ${name} not found`).toBeGreaterThan(-1);
  const end = source.indexOf('\n}', start);
  expect(end, `interface ${name} is unterminated`).toBeGreaterThan(start);
  return source.slice(start, end);
}

/**
 * The TOP-LEVEL field names an `export interface` declares.
 *
 * Two-space anchor on purpose: a nested `Array<{ … }>` indents its members by four, and a
 * depth-blind parse would pull `by_user`'s fields up into the response's own field set.
 */
function interfaceFields(source: string, name: string): string[] {
  const body = interfaceBody(source, name).replace(/\/\*[\s\S]*?\*\//g, '\n');
  return [...body.matchAll(/^ {2}([a-z_]+)\??:/gm)].map((m) => m[1]);
}

/**
 * The field names a Pydantic response model declares, read off the backend source.
 *
 * THIS IS THE INDEPENDENT POPULATION, and it is the reason the two tests below are no
 * longer four hand-typed strings. Until 2026-11-09 each one looped a literal list of the
 * four split fields, and the hole was mutation-confirmed: dropping
 * `'unmeasured_services'` from the AlertsResponse list left this file at 27 passed, with
 * nothing anywhere asserting that the field the backend measures is declared on the wire
 * type. A field list is only a gate when it comes from the thing that publishes the
 * fields.
 *
 * Reading the model rather than a response fixture is deliberate and matches
 * `test_fleet_action_catalog_parity.test.ts`, which reads the same backend tree: the thing
 * being policed is the CONTRACT, and a fixture is a third copy that drifts the same way.
 * The parse asserts it found something, so a renamed class fails as "not found" instead of
 * comparing an empty set to an empty set.
 */
function pydanticFields(source: string, cls: string): string[] {
  const start = source.indexOf(`class ${cls}(BaseModel):`);
  expect(start, `class ${cls}(BaseModel) not found in govern_capacity.py`).toBeGreaterThan(-1);
  const next = source.indexOf('\nclass ', start + 1);
  const body = source
    .slice(start, next === -1 ? source.length : next)
    .replace(/"""[\s\S]*?"""/g, '\n');
  return [...body.matchAll(/^ {4}([a-z_]+):/gm)].map((m) => m[1]);
}

const CAPACITY_PY = join(SRC, '..', '..', 'backend', 'src', 'models', 'govern_capacity.py');
// Asserted rather than left to throw a raw ENOENT during collection: a gate pointed at the
// wrong file must say so, not fail as "cannot read property" somewhere downstream.
expect(existsSync(CAPACITY_PY), `${CAPACITY_PY} does not exist; re-point this gate`).toBe(true);
const capacityPy = readFileSync(CAPACITY_PY, 'utf-8');

// ───────────────────── 1. capacity alerts ─────────────────────

/** Both response types, and the four fields that were the original defect. */
const CAPACITY_RESPONSES = ['AlertsResponse', 'QuotasResponse'] as const;
const THE_SPLIT = [
  'services_attempted', 'services_measured', 'services_unmeasured', 'unmeasured_services',
] as const;

describe('the capacity alert split is structured, not prose', () => {
  for (const name of CAPACITY_RESPONSES) {
    it(`${name} declares exactly what the backend model publishes`, () => {
      const published = pydanticFields(capacityPy, name);
      // Floor: the Pydantic parse really found the model.
      expect(published.length, `parsed 0 fields out of ${name}; update pydanticFields`)
        .toBeGreaterThanOrEqual(10);
      const declared = interfaceFields(client, name);
      expect(declared.length, `parsed 0 fields out of the TS ${name}`).toBeGreaterThanOrEqual(10);

      expect(
        published.filter((f) => !declared.includes(f)),
        `${name} fields the backend publishes and api/client.ts does not declare — they `
        + 'are measured, serialised, and then invisible to the type system, which is '
        + 'exactly how the measured/attempted split ended up reachable only as prose',
      ).toEqual([]);
      expect(
        declared.filter((f) => !published.includes(f)),
        `${name} fields declared in api/client.ts that the backend does not publish — a `
        + 'consumer reading one gets undefined, and `undefined` under a count renders as a '
        + 'blank rather than as an unmeasured state',
      ).toEqual([]);

      // Named for the failure message, and as the record of what the defect was. This is
      // belt-and-braces over the set equality above, not the gate: the gate is that the
      // two populations agree. Pinned anyway, so the record of WHICH four fields were
      // flattened into prose cannot shrink without showing up in a diff.
      expect(THE_SPLIT).toHaveLength(4);
      for (const field of THE_SPLIT) {
        expect(published, `the backend stopped publishing ${name}.${field}`).toContain(field);
      }
    });
  }

  it('both still declare `note`, because it carries the REASON the counts cannot', () => {
    // Which service failed with which AWS error code is not expressible as an integer, so
    // the note is not redundant with the fields and was not replaced by them.
    expect(interfaceBody(client, 'AlertsResponse')).toContain('note?: string | null');
    expect(interfaceBody(client, 'QuotasResponse')).toContain('note?: string | null');
  });
});

describe('CapacityManagement can actually read its alerts payload', () => {
  it('the getter is no longer elided', () => {
    expect(capacity).not.toContain('const [, setAlertsData]');
    expect(capacity).toContain('const [alertsData, setAlertsData]');
  });

  it('renders the split as numbers', () => {
    expect(capacity).toContain('data-testid="capacity-alert-completeness"');
    expect(capacity).toContain('alertsData.services_measured');
    expect(capacity).toContain('alertsData.services_attempted');
  });

  it('renders the note rather than discarding it', () => {
    expect(capacity).toContain('{alertsData.note}');
  });

  it('names the unread services, so the gap is attributable', () => {
    expect(capacity).toContain('alertsData.unmeasured_services');
  });

  it('an empty alert list under an incomplete read is NOT an all-clear', () => {
    // `[]` is TRUTHY in JS, so `!alerts` would never fire. `.length === 0` is the only
    // safe emptiness test and it must be read with `services_unmeasured`.
    expect(capacity).toContain('alertsData.alerts.length === 0');
    expect(capacity).toContain('not an all-clear');
  });

  it('distinguishes a failed alerts read from a complete-and-empty one', () => {
    // Three states, never two: in flight, did not answer, answered.
    expect(capacity).toContain('alertsData === null');
  });

  it('gates on its OWN in-flight flag, not the much slower quota read', () => {
    // Both halves. The panel must gate on `alertsLoading`, and must NOT gate on the quota
    // read's `loading`: under the old shared flag (one `Promise.all`, one `.finally()`)
    // this panel was still absent from the DOM 60s after its data had arrived, because the
    // quota walk takes tens of seconds. Caught by a live A/B, not by inspection.
    expect(capacity).toContain('alertsLoading && !alertsData');
    expect(capacity).not.toContain('loading && !alertsData');
  });

  it('the two reads are settled independently, so one failure cannot erase the other', () => {
    // A single `.catch()` over `Promise.all` set BOTH payloads to null, so a failed alerts
    // read discarded a quota read that had succeeded.
    expect(capacity).not.toContain('Promise.all([');
    expect(capacity).toContain('governCapacityApi.quotas()');
    expect(capacity).toContain('governCapacityApi.alerts()');
    expect(capacity).toContain('setAlertsLoading');
  });

  it('a PARTIAL read of real data is not mislabelled Demo', () => {
    // `live === false` has two causes and only one is "no real data". A MockDataBadge
    // renders "Demo data for illustration", which over 3 genuinely measured services is
    // false in the opposite direction — it calls real AWS data fake. So the partial arm
    // gets neither badge, and `measured === 0` is the only arm that gets the mock one.
    expect(capacity).toContain('alertsData.services_measured > 0');
    expect(capacity).toContain('Partial read');
  });

  it('binds the alerts badge to the ALERTS payload liveness, not the quotas one', () => {
    expect(capacity).toContain('live={alertsData.live}');
  });

  it('binds the history chart badge to the HISTORY payload liveness', () => {
    // The page header badge is bound to `quotasData.live` but visually covered the Usage
    // Trend chart, which is a third read with its own `live` that was never consulted.
    expect(capacity).toContain('live={historyData.live}');
  });

  it('no LiveDataBadge in this file is left unwired', () => {
    // This file lives in `components/govern/finops/`, which the AI Ops badge ratchet does
    // NOT scan (`test_ops_live_badges_are_wired.test.ts` reads `operations/` plus the hub
    // file only). Its header badge was genuinely unwired — a bare tag whose honesty rested
    // entirely on the surrounding ternary — and no gate anywhere would have caught a
    // regression. This is that gate.
    const tags = openingTags(capacity, 'LiveDataBadge');
    expect(tags.length).toBeGreaterThanOrEqual(3);
    for (const tag of tags) {
      expect(tag, `unwired badge: ${tag}`).toContain('live=');
    }
  });
});

// ───────────────────── 2. policy engine count ─────────────────────

describe('an unmeasured policy count is null, and the renderer says so', () => {
  it('PolicyEngineRecord.policy_count is nullable', () => {
    const body = interfaceBody(client, 'PolicyEngineRecord');
    expect(body).toContain('policy_count: number | null');
    expect(body).not.toContain('policy_count: number;');
  });

  it('the honesty fields are declared, not dropped', () => {
    const body = interfaceBody(client, 'PolicyEngineRecord');
    expect(body).toContain('policy_count_measured: boolean');
    expect(body).toContain('attachment_measured: boolean');
    expect(body).toContain('note?: string | null');
  });

  it('the duplicate local interface is gone', () => {
    // It structurally satisfied the API return type while declaring `policy_count: number`
    // and omitting the honesty fields, so `tsc` passed and the fields were invisible in
    // the one file that existed to read them.
    expect(engineList).toContain('type PolicyEngine = PolicyEngineRecord');
    expect(engineList).not.toMatch(/interface PolicyEngine \{/);
  });

  it('the renderer tests === null, so a MEASURED ZERO still prints', () => {
    expect(engineList).toContain('engine.policy_count === null');
    // The zero arm is still a plain count render — "0 policies" for an engine that really
    // enforces nothing is a real finding and must survive.
    expect(engineList).toContain('{engine.policy_count} policies');
    expect(engineList).toContain('not measured');
  });

  it('a denied gateway walk is UNKNOWN attachment, not an unattached engine', () => {
    // `gateway_id: null` is the same value for "genuinely unattached" (a finding) and for
    // "ListGateways was refused" (unknown). Offering "Attach Gateway" on the second states
    // the finding from a read that never happened.
    expect(engineList).toContain('engine.attachment_measured === false');
    expect(engineList).toContain('not measured');
  });

  it('an absent created_at does not render the string "Invalid Date"', () => {
    // The backend leaves `created_at` EMPTY when AWS supplied no timestamp, and
    // `new Date('')` is Invalid Date.
    expect(engineList).toContain('engine.created_at');
    expect(engineList).toContain('not reported');
  });
});

// ───────────────────── the shape, stated once ─────────────────────

describe('the nullable-numeric convention is applied consistently', () => {
  it('the already-fixed exemplars still carry it, so this file tracks the convention', () => {
    // `DataDomain.table_count` and the `DeveloperAiUsageResponse` totals are the canonical
    // pattern the new declarations were written to match. If they regress, the convention
    // this file enforces has drifted.
    expect(interfaceBody(client, 'DataDomain')).toContain('table_count: number | null');

    // THE POPULATION IS THE INTERFACE, not a list here. Until 2026-11-09 this looped six
    // hand-typed field names, and the hole was mutation-confirmed: dropping
    // `'active_users'` left the file at 27 passed while the convention it exists to track
    // went unchecked on that field. Worse, the shape a hand list CANNOT catch is the one
    // that matters most — a SEVENTH total added to the response as a bare `number` would
    // never have been enrolled, which is how a zero ends up under a Live badge with no
    // telemetry behind it.
    //
    // Every top-level numeric field is enumerated off the declaration and every one must
    // be nullable. The two-space anchor keeps `by_user`/`by_team`'s own counts out of it:
    // those are per-row measurements that only exist when a row exists, so `number` is
    // correct there and nullable would be noise.
    const dev = interfaceBody(client, 'DeveloperAiUsageResponse');
    const numeric = [...dev.matchAll(/^ {2}([a-z_]+): number( \| null)?;/gm)];
    expect(numeric.length, 'parsed no top-level numeric field off DeveloperAiUsageResponse')
      .toBeGreaterThanOrEqual(6);
    expect(
      numeric.filter((m) => !m[2]).map((m) => m[1]),
      'DeveloperAiUsageResponse totals declared as a bare `number`. These come from an '
      + 'OpenTelemetry export this deployment does not provision, so there is nothing to '
      + 'total and 0 is a fabrication — they must be `number | null`.',
    ).toEqual([]);
    // Paired positive, so a regex that stopped matching the `| null` group cannot pass by
    // finding nothing to complain about.
    expect(numeric.map((m) => m[1])).toContain('active_users');
    expect(dev).toContain('active_users: number | null');
  });
});

// ───────────────────── the stripper itself ─────────────────────

describe('codeOnly cannot silently break these gates', () => {
  it('removes a block comment', () => {
    const src = ['a', '/** live={false} */', 'b'].join('\n');
    expect(codeOnly(src)).not.toContain('live={false}');
  });

  it('removes a whole-line // comment', () => {
    const src = ['a', '  // const [, setAlertsData] = x', 'b'].join('\n');
    expect(codeOnly(src)).not.toContain('setAlertsData');
  });

  it('KEEPS real code — if it stripped everything, every negative gate would pass', () => {
    const kept = codeOnly(['const a = 1;', '/** c */', 'const b = 2;'].join('\n'));
    expect(kept).toContain('const a = 1;');
    expect(kept).toContain('const b = 2;');
  });

  it('does not strip a URL, which a naive // rule would truncate', () => {
    expect(codeOnly("const u = 'https://example.com/x';")).toContain('https://example.com/x');
  });

  it('the real sources survive it, so the positive gates are not vacuous', () => {
    expect(capacity.length).toBeGreaterThan(2000);
    expect(engineList.length).toBeGreaterThan(2000);
  });
});
