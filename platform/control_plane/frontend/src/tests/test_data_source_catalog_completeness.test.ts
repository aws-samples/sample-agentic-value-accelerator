/**
 * The data-source catalog must name every probe the backend registers.
 *
 * THE DEFECT THIS FILE EXISTS FOR
 * ------------------------------
 * There are two hand-maintained lists of the same thing:
 *
 *   - `PROBE_SPECS` in backend/src/services/govern_data_source_probes.py — the registry of
 *     real AWS reachability calls, one `ProbeSpec` per source.
 *   - `AWS_SERVICE_GROUPS` in frontend/src/components/govern/DataSourceIndicator.tsx — the
 *     catalog the UI renders, also consumed by ConnectionWizard.tsx.
 *
 * Measured 2026-10-26 against the live backend: the registry held **63** specs and the
 * catalog named **50**. The thirteen orphans were the nine `resilience` rows plus
 * `datazone-domains`, `cleanrooms-collaborations`, `fms-policies` and
 * `controltower-landing-zones`.
 *
 * WHY THAT WAS WORSE THAN AN UNRENDERED ROW
 * -----------------------------------------
 * `countIn` in DataSourceIndicator iterates the CATALOG, so an id present in the response
 * but absent from the catalog is removed from the numerator AND the denominator. It does not
 * even reach `not_probed`, which is at least counted and labelled. The headline read
 * "48/50 verified" where the honest answer from the same payload was 59/63 — eleven reachable
 * sources and two measurably-not-enabled ones were read from AWS on every page load and
 * discarded before paint. Nothing could fail, because nothing compared the two lists.
 *
 * WHY THIS TEST PARSES THE BACKEND RATHER THAN A FIXTURE
 * -----------------------------------------------------
 * A checked-in expected list is a THIRD copy and would drift the same way. The assertion has
 * to read the actual registry, so that adding a `ProbeSpec` without a catalog entry fails
 * here. The parse is pinned by `asserts the backend parse found the whole registry` below:
 * if the regex ever stops matching, that test fails loudly instead of letting an empty set
 * compare equal to an empty set and pass vacuously — which is the one way a gate like this
 * dies silently.
 *
 * THE DIRECTION THAT IS EASY TO FORGET
 * ------------------------------------
 * Both directions are checked. A catalog id with no backing probe is also a defect: it
 * renders as "Not probed" forever, which is honest but permanent, and it is usually a typo
 * in the id rather than a deliberate entry.
 */

import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { AWS_SERVICE_GROUPS } from '../components/govern/DataSourceIndicator';

// <repo>/platform/control_plane/frontend/src/tests -> <repo>
const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..', '..');
const PROBES_PY = resolve(
  REPO_ROOT,
  'platform/control_plane/backend/src/services/govern_data_source_probes.py'
);
const ICONS_TSX = resolve(
  REPO_ROOT,
  'platform/control_plane/frontend/src/components/govern/icons.tsx'
);
const INDICATOR_TSX = resolve(
  REPO_ROOT,
  'platform/control_plane/frontend/src/components/govern/DataSourceIndicator.tsx'
);

/** Every `source_id` in the backend registry.
 *
 *  The id is always the first positional argument on the same line as `ProbeSpec(`, verified
 *  2026-10-26: `grep -c 'ProbeSpec("'` returns 63 and there is no `ProbeSpec(` occurrence
 *  that is not followed by a double quote, so this regex cannot silently skip a row. */
function backendSourceIds(): string[] {
  const src = readFileSync(PROBES_PY, 'utf8');
  return Array.from(src.matchAll(/ProbeSpec\("([a-z0-9-]+)"/g)).map(m => m[1]);
}

/** Icon names the icon module actually defines, read off the `IconName` union. */
function definedIconNames(): Set<string> {
  const src = readFileSync(ICONS_TSX, 'utf8');
  const start = src.indexOf('export type IconName =');
  expect(start, 'could not locate the IconName union in icons.tsx').toBeGreaterThan(-1);
  const end = src.indexOf(';', start);
  const union = src.slice(start, end);
  return new Set(Array.from(union.matchAll(/'([a-z0-9-]+)'/g)).map(m => m[1]));
}

/**
 * The keys `COLOR_MAP` in DataSourceIndicator.tsx actually carries.
 *
 * WHY THIS IS PARSED RATHER THAN RESTATED. Until 2026-11-09 this test held a hand-written
 * `COLOR_KEYS` set — a second copy of the map's key list — and the stale direction was
 * mutation-confirmed open: adding `'puce'` to that set left the file at 5 passed, so a
 * group whose colour the real map does not carry would have sailed through while
 * `groupColors` silently fell back to slate. (The delete direction was already closed:
 * removing a key a group uses fails. A hand list is almost always safe one way and open
 * the other, which is why both have to be run.)
 *
 * The map is module-private, so it cannot be imported; it is read off the declaration and
 * the parse is pinned by a floor at the call site.
 */
function colorMapKeys(): Set<string> {
  const src = readFileSync(INDICATOR_TSX, 'utf8');
  const start = src.indexOf('const COLOR_MAP: Record<string,');
  expect(start, 'could not locate the COLOR_MAP declaration in DataSourceIndicator.tsx')
    .toBeGreaterThan(-1);
  const end = src.indexOf('\n};', start);
  expect(end, 'COLOR_MAP is unterminated; update this parser').toBeGreaterThan(start);
  return new Set(
    Array.from(src.slice(start, end).matchAll(/^ {2}([a-z]+): \{ bg:/gm)).map(m => m[1])
  );
}

const catalogIds = AWS_SERVICE_GROUPS.flatMap(g => g.sources.map(s => s.id));

describe('data-source catalog completeness', () => {
  it('asserts the backend parse found the whole registry', () => {
    // Guards against the vacuous pass. If the ProbeSpec shape changes and the regex stops
    // matching, the set-equality test below would compare [] to [] for the backend side and
    // report success while checking nothing.
    const ids = backendSourceIds();
    expect(ids.length, `parsed 0 ProbeSpec rows from ${PROBES_PY} — the regex has stopped matching`)
      .toBeGreaterThan(50);
    expect(new Set(ids).size, 'the backend registry contains duplicate source_ids').toBe(ids.length);
  });

  it('names every probe the backend registers, and no others', () => {
    const backend = backendSourceIds().sort();
    const catalog = [...catalogIds].sort();

    const missingFromCatalog = backend.filter(id => !catalog.includes(id));
    const missingFromBackend = catalog.filter(id => !backend.includes(id));

    expect(
      missingFromCatalog,
      `These source_ids are PROBED by the backend but absent from AWS_SERVICE_GROUPS in ` +
        `DataSourceIndicator.tsx, so they are measured against AWS and then dropped from ` +
        `both the numerator and the denominator with nothing on screen to say so. ` +
        `Add a catalog entry for each: ${missingFromCatalog.join(', ')}`
    ).toEqual([]);

    expect(
      missingFromBackend,
      `These catalog ids have no backing ProbeSpec, so they render "Not probed" permanently. ` +
        `Usually a typo in the id: ${missingFromBackend.join(', ')}`
    ).toEqual([]);

    // Belt and braces: the two sizes must agree even if both filters somehow came back empty.
    expect(catalog.length).toBe(backend.length);
  });

  it('has no duplicate source id across groups', () => {
    // A duplicate would be counted twice by `countIn`, inflating both sides of the headline.
    const seen = new Map<string, string[]>();
    for (const group of AWS_SERVICE_GROUPS) {
      for (const source of group.sources) {
        seen.set(source.id, [...(seen.get(source.id) ?? []), group.id]);
      }
    }
    const dupes = Array.from(seen.entries()).filter(([, groups]) => groups.length > 1);
    expect(dupes, `source ids appearing in more than one group: ${JSON.stringify(dupes)}`).toEqual([]);
  });

  it('gives every group an icon the icon set actually defines', () => {
    // `tsc` is the primary gate for this now that `ServiceGroup.icon` is typed `IconName`.
    // This test is the second instrument, and it exists because the FIRST one was removed by
    // an `as any`: `<Icon name={group.icon as any}>` with `PATHS[name]` and no fallback meant
    // 'cpu', 'chart' and 'currency' rendered three group headers as an EMPTY <svg> rather
    // than failing. Nothing threw, nothing logged, and the real names were 'cpu-chip',
    // 'chart-bar' and 'currency-dollar'.
    const defined = definedIconNames();
    expect(defined.size, 'parsed 0 icon names from icons.tsx').toBeGreaterThan(50);

    const bad = AWS_SERVICE_GROUPS.filter(g => !defined.has(g.icon)).map(g => `${g.id}:${g.icon}`);
    expect(
      bad,
      `group icons not present in the IconName union — these render as a blank <svg>: ${bad.join(', ')}`
    ).toEqual([]);
  });

  it('gives every group a colour the COLOR_MAP carries', () => {
    // DataSourceIndicator dereferences the colour entry for `.border`, so a missing key used
    // to throw inside render and blank the whole Govern landing page. It is defensive now
    // (`groupColors`), which makes a missing colour a silent cosmetic downgrade instead — so
    // this is the thing that notices.
    const colorKeys = colorMapKeys();
    // Floor, so a parse that stopped matching cannot report a clean sweep over an empty
    // set — which is the one way this gate dies silently.
    expect(colorKeys.size, `parsed 0 keys out of COLOR_MAP in ${INDICATOR_TSX}`)
      .toBeGreaterThanOrEqual(9);
    // `groupColors` falls back to this key by name, so its absence is a crash, not a
    // downgrade. Asserted because the fallback is the reason a missing colour is cosmetic.
    expect(colorKeys.has('slate'), 'COLOR_MAP lost the `slate` fallback key').toBe(true);

    const bad = AWS_SERVICE_GROUPS.filter(g => !colorKeys.has(g.color)).map(g => `${g.id}:${g.color}`);
    expect(bad, `group colours with no COLOR_MAP entry: ${bad.join(', ')}`).toEqual([]);
  });
});
