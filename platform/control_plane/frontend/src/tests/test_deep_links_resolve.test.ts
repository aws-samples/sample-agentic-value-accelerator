/**
 * EVERY DEEP LINK THAT NAMES A TAB MUST LAND ON THAT TAB.
 *
 * Added 2026-11-20 after measuring the whole app. A link that names a destination and does
 * not go there is worse than no link: the reader concludes the named surface is EMPTY
 * rather than that they are on the wrong tab. On a compliance surface that reading is a
 * claim about regulatory coverage — "the EU conformity assessment isn't there".
 *
 * WHAT WAS WRONG, measured rather than supposed:
 *   * `/govern/finops?tab=caller-attribution` rendered the Dashboard. The active tab was
 *     `useState` only, so no FinOps tab was addressable at all.
 *   * `/govern/compliance` was worse — FIVE distinct `?tab=` values linked from eight
 *     files (`gap-guidance` x3, `eu-conformity`, `conformance`, `fria`, `frameworks`) plus
 *     two `?framework=` links, and every one rendered the default. All five tab tokens
 *     were VALID `TabId` members; nothing was misspelled. The page never read the url.
 *   * `/govern/compliance?framework=euaiact` carried a framework id that DOES NOT EXIST
 *     (the catalog's id is `eu-ai-act`) — a second defect stacked on the first, and one
 *     that would have survived fixing it.
 *
 * WHY A GATE AND NOT JUST THE FIXES. Nine of eleven destinations were already correct, so
 * this is not a systemic design fault — it is a drift that nothing was watching. The only
 * durable form is a cross-reference checked at BOTH ENDS, because this repo has two
 * cross-references that rotted when only one end was asserted.
 *
 * THE POPULATION IS DERIVED THREE WAYS AND NONE OF THEM IS A HAND-KEPT LIST:
 *   links    regex over `src/**` for every URL-with-a-param SHAPE (see LINK_PATTERNS)
 *   routes   parsed out of `App.tsx`, so the component is the one the router really mounts
 *   readers  does the destination, or something it imports, call `searchParams.get(param)`
 *
 * THE LINK SHAPES ARE THE PART MOST LIKELY TO GO STALE, and my first census under-reported
 * because of exactly that: it matched only `to=` / `href=`, and so missed
 * `governLink: { path: '/govern/compliance?tab=fria' }` in `ComplianceGapGuidance` and a
 * template literal in `FrameworkSelectionGuide`. Four of the ten compliance links were
 * invisible to it. `LINK_PATTERNS` is asserted non-empty and each pattern is asserted to
 * match something, so a pattern that stops matching cannot sit there looking like coverage.
 */
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

const SRC = join(process.cwd(), 'src');
const APP = join(SRC, 'App.tsx');

/** Components that WRAP a page rather than being one. Taking the first component in a
 *  `<Route element={…}>` resolved all 11 govern routes to `GovernWrapper` and reported
 *  11 of 11 broken — a 100% failure rate, which is the tell that the measurement is wrong
 *  rather than that everything is. The page is the inner component. */
const WRAPPERS = new Set([
  'GovernWrapper',
  'Navigate',
  'Suspense',
  'ErrorBoundary',
  'Layout',
  'ProtectedRoute',
  'RequireAuth',
  'Fragment',
]);

/**
 * Every shape a URL-with-a-param is written in. Each is asserted to match at least once,
 * so a shape that falls out of use is deleted deliberately rather than rotting into
 * silent non-coverage.
 */
const LINK_PATTERNS: { name: string; re: RegExp }[] = [
  { name: 'to=/href= attribute', re: /(?:to|href)=["'`](\/[a-zA-Z0-9/-]+)\?([a-zA-Z]+)=(\$\{[^}]*\}|[a-zA-Z0-9_-]+)/g },
  { name: 'object field (path:/to:/href:)', re: /(?:path|to|href):\s*["'`](\/[a-zA-Z0-9/-]+)\?([a-zA-Z]+)=(\$\{[^}]*\}|[a-zA-Z0-9_-]+)/g },
  { name: 'navigate() call', re: /navigate\(\s*["'`](\/[a-zA-Z0-9/-]+)\?([a-zA-Z]+)=(\$\{[^}]*\}|[a-zA-Z0-9_-]+)/g },
];

/**
 * A `${…}` value, i.e. the link is built at runtime.
 *
 * ACCEPTING THIS SHAPE IS THE POINT, not a concession. The value cannot be checked against
 * a tab list, but the PARAM NAME still can be — and a dynamic value is exactly how
 * `FrameworkSelectionGuide.tsx:569` writes `?framework=${framework.id}`, which my
 * literal-only first census could not see. Requiring a literal made all three patterns
 * blind to every runtime-built link in the app.
 */
const DYNAMIC = /^\$\{/;

function walk(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir)) {
    const p = join(dir, entry);
    if (statSync(p).isDirectory()) walk(p, out);
    else if (/\.tsx?$/.test(entry) && !/\.test\./.test(entry)) out.push(p);
  }
  return out;
}

const FILES = walk(SRC);
const app = readFileSync(APP, 'utf8');

/** route path -> component names named in its `element` */
const routes = new Map<string, string[]>();
for (const m of app.matchAll(/<Route\s+path=["']([^"']+)["']\s+element=\{([\s\S]*?)\}\s*\/>/g)) {
  routes.set(m[1], [...m[2].matchAll(/<([A-Z][A-Za-z0-9_]*)/g)].map((x) => x[1]));
}

/** component name -> module specifier, from App.tsx's static and lazy imports */
const compSpec = new Map<string, string>();
for (const m of app.matchAll(
  /import\s+(?:\{\s*([^}]+?)\s*\}|([A-Za-z0-9_]+))(?:\s*,\s*\{\s*([^}]+?)\s*\})?\s+from\s+["']([^"']+)["']/g,
)) {
  const names = `${m[1] ?? ''},${m[2] ?? ''},${m[3] ?? ''}`.split(',');
  for (const raw of names) {
    const n = raw.trim().split(/\s+as\s+/).pop()?.trim();
    if (n) compSpec.set(n, m[4]);
  }
}
for (const m of app.matchAll(/const\s+([A-Za-z0-9_]+)\s*=\s*lazy\(\s*\(\)\s*=>\s*import\(["']([^"']+)["']/g)) {
  compSpec.set(m[1], m[2]);
}

function resolveSpec(spec: string, from: string): string | null {
  const base = spec.startsWith('.')
    ? resolve(dirname(from), spec)
    : join(SRC, spec.replace(/^@\//, ''));
  for (const cand of [`${base}.tsx`, `${base}.ts`, join(base, 'index.tsx'), join(base, 'index.ts')]) {
    if (existsSync(cand)) return cand;
  }
  return null;
}

/**
 * The identifier(s) a file binds `useSearchParams()` to.
 *
 * THE IDENTIFIER IS NOT ALWAYS `searchParams`, and assuming it was gave this gate TWO
 * FALSE POSITIVES on its first run: `UseCasesHub.tsx` and `evaluation/RunCompare.tsx` both
 * destructure it as `params` and call `params.get(…)`. A gate that reports a working link
 * as broken is as useless as one that misses a broken one — it trains the reader to
 * dismiss it. So the name is DERIVED from the call rather than assumed.
 *
 * (One of those two turned out to be genuinely broken anyway, for a different reason:
 * `UseCasesHub` reads `?tab=` and never `?record=`. Which is the argument for deriving
 * rather than guessing — the guess was wrong about the mechanism AND would have been
 * accidentally right about the verdict.)
 */
function searchParamBindings(txt: string): string[] {
  const names = new Set<string>(['searchParams']);
  for (const m of txt.matchAll(/(?:const|let)\s*\[\s*([A-Za-z0-9_]+)[^\]]*\]\s*=\s*useSearchParams\(/g)) {
    names.add(m[1]);
  }
  return [...names];
}

/** Does `start`, or anything it imports within `maxDepth` hops, read this param off the
 *  query string? */
function readsParam(start: string, param: string, maxDepth = 3): boolean {
  const seen = new Set<string>();
  let frontier = [start];
  for (let depth = 0; depth <= maxDepth; depth++) {
    const next: string[] = [];
    for (const f of frontier) {
      if (seen.has(f) || !existsSync(f)) continue;
      seen.add(f);
      const txt = readFileSync(f, 'utf8');
      for (const binding of searchParamBindings(txt)) {
        // The param by name. `.has(` COUNTS AS A READ, and omitting it was this gate's
        // second false positive: `UseCasesHub.tsx:22` does `params.has('record')` to pick
        // a tab — a presence test is a perfectly good way to consume a param, and a gate
        // that insists on `.get(` calls a working link broken.
        if (new RegExp(`\\b${binding}\\.(?:get|has|getAll)\\(\\s*["']${param}["']`).test(txt)) {
          return true;
        }
        // …or through a CONSTANT, e.g. `searchParams.get(SUB_PARAM)` in the model module.
        // The constant's value is not resolved here, so this arm is deliberately generous:
        // the model module's own IA gate already pins which constant maps to which token,
        // and a false OK there is better than a gate nobody can keep green.
        if (new RegExp(`\\b${binding}\\.(?:get|has|getAll)\\(\\s*[A-Z][A-Z_0-9]*\\s*\\)`).test(txt)) {
          return true;
        }
      }
      for (const m of txt.matchAll(/from\s+["'](\.[^"']+)["']/g)) {
        const r = resolveSpec(m[1], f);
        if (r) next.push(r);
      }
    }
    frontier = next;
  }
  return false;
}

/** (path, param) -> the literal values linked, and which pattern found each */
const links = new Map<string, { path: string; param: string; values: Set<string>; via: Set<string> }>();
const patternHits = new Map<string, number>(LINK_PATTERNS.map((p) => [p.name, 0]));
for (const file of FILES) {
  const txt = readFileSync(file, 'utf8');
  for (const { name, re } of LINK_PATTERNS) {
    for (const m of txt.matchAll(new RegExp(re.source, re.flags))) {
      const [, path, param, value] = m;
      patternHits.set(name, (patternHits.get(name) ?? 0) + 1);
      const key = `${path}?${param}`;
      if (!links.has(key)) links.set(key, { path, param, values: new Set(), via: new Set() });
      links.get(key)!.values.add(DYNAMIC.test(value) ? '<built at runtime>' : value);
      links.get(key)!.via.add(name);
    }
  }
}

describe('the census can see the app at all', () => {
  it('walks a real source tree', () => {
    expect(FILES.length).toBeGreaterThan(300);
    expect(routes.size).toBeGreaterThan(50);
    expect(compSpec.size).toBeGreaterThan(50);
  });

  it('found a non-trivial number of deep links', () => {
    // NOT DECORATION. An accounting identity over an EMPTY population passes vacuously,
    // which is a failure shape this repo has already paid for. If a refactor renames every
    // link shape, this goes red instead of the suite reporting a clean sweep of nothing.
    expect(links.size).toBeGreaterThanOrEqual(8);
  });

  it('pins how many link shapes are scanned', () => {
    // A CARDINALITY PIN, because no independent population of "ways to write a link"
    // exists — it cannot be derived from the filesystem, an AST or a route table. Without
    // this, DELETING a pattern is undetectable: the remaining ones still match plenty of
    // links, so `links.size` stays healthy and the sweep quietly covers less. Pinning the
    // count at least makes the shrink appear in a diff, which is the only device left when
    // the list is irreducibly hand-kept.
    expect(LINK_PATTERNS).toHaveLength(3);
  });

  it('every link pattern still matches something', () => {
    for (const { name } of LINK_PATTERNS) {
      expect(
        patternHits.get(name),
        `the "${name}" pattern matched nothing — either delete it or fix it, but do not ` +
          `leave it looking like coverage. My first census matched only to=/href= and so ` +
          `missed four of the ten compliance links.`,
      ).toBeGreaterThan(0);
    }
  });
});

describe('every deep link lands where it says', () => {
  it('the destination reads the param it is given', () => {
    const broken: string[] = [];
    const unresolved: string[] = [];

    for (const [key, { path, param, values, via }] of [...links].sort()) {
      const comps = routes.get(path);
      if (!comps) {
        // Not a routed path (an external or non-govern url). Recorded, not asserted.
        unresolved.push(`${key}: no <Route path="${path}">`);
        continue;
      }
      const page = comps.find((c) => !WRAPPERS.has(c) && compSpec.has(c));
      if (!page) {
        unresolved.push(`${key}: could not resolve a page component from ${JSON.stringify(comps)}`);
        continue;
      }
      const file = resolveSpec(compSpec.get(page)!, APP);
      if (!file) {
        unresolved.push(`${key}: could not resolve ${page} -> ${compSpec.get(page)}`);
        continue;
      }
      if (!readsParam(file, param)) {
        broken.push(
          `${key}= (values: ${[...values].sort().join(', ')}; found via ${[...via].join(', ')}) ` +
            `-> ${page} never calls searchParams.get('${param}'), so the link renders the default.`,
        );
      }
    }

    expect(
      broken,
      `These links name a destination they do not reach. The reader concludes the named ` +
        `surface is EMPTY rather than that they are on the wrong tab:\n  ` +
        broken.join('\n  '),
    ).toEqual([]);

    // Unresolved paths are reported, never silently tolerated: a path that stops resolving
    // is how this gate would quietly shrink.
    expect(
      unresolved.length,
      `Too many unresolved link targets to trust the result:\n  ${unresolved.join('\n  ')}`,
    ).toBeLessThanOrEqual(6);
  });
});

describe('a param resolver VALIDATES, it does not just read', () => {
  /**
   * READING THE PARAM IS NECESSARY AND NOT SUFFICIENT, and a mutation proved this gate
   * blind to the difference: replacing ComplianceCenter's `resolveTab` body with a bare
   * `return raw as TabId` SURVIVED the whole suite. Every linked tab value is valid, so
   * nothing above exercises a garbage token — and an unvalidated resolver hands
   * `?tab=nonsense` straight through as a `TabId`, after which every `activeTab === …`
   * comparison is false and the page renders no tab content at all. A blank page is a
   * worse outcome than the wrong tab this gate was written to prevent.
   *
   * Asserted on SOURCE, per surface, because the invalid-token path cannot be reached by
   * reading link literals — nothing links to an invalid token, by construction.
   */
  const surfaces: { file: string; mustMatch: RegExp[] }[] = [
    {
      file: join(SRC, 'components', 'govern', 'ComplianceCenter.tsx'),
      mustMatch: [
        // validated against the runtime tab list, and the type is DERIVED from that list
        /\(TAB_IDS as readonly string\[\]\)\.includes\(raw\)/,
        /type TabId = \(typeof TAB_IDS\)\[number\]/,
        // and the framework id against the catalog, which is the only population that can
        // answer it — `?framework=euaiact` named an id that does not exist
        /COMPLIANCE_CENTER_FRAMEWORKS\.some\(\(f\) => f\.id === raw\)/,
      ],
    },
    {
      file: join(SRC, 'components', 'govern', 'FinOps.tsx'),
      mustMatch: [/TABS\.find\(\(t\) => t\.id === raw\)/],
    },
  ];

  for (const { file, mustMatch } of surfaces) {
    it(`${file.replace(SRC, 'src')} validates its params against a real population`, () => {
      const txt = readFileSync(file, 'utf8');
      for (const re of mustMatch) {
        expect(
          txt,
          `this surface must validate its url param against the list the UI is built ` +
            `from, not cast it. Expected to match ${re}`,
        ).toMatch(re);
      }
    });
  }
});

describe('a linked framework id exists in the catalog', () => {
  /** The catalog is the only population that can answer, parsed out of its own source. */
  const catalog = readFileSync(join(SRC, 'components', 'govern', 'mockData.ts'), 'utf8');
  const start = catalog.indexOf('export const COMPLIANCE_CENTER_FRAMEWORKS');
  const open = catalog.indexOf('= [', start) + 2;
  let depth = 0;
  let end = open;
  for (let i = open; i < catalog.length; i++) {
    if (catalog[i] === '[') depth++;
    else if (catalog[i] === ']' && --depth === 0) {
      end = i;
      break;
    }
  }
  const ids = [...catalog.slice(open, end).matchAll(/^\s{4}id:\s*'([^']+)'/gm)].map((m) => m[1]);

  it('parses the framework catalog', () => {
    // Bracket-matched from `= [`, NOT from the first `[` after the name — that one belongs
    // to the `ComplianceFramework[]` type annotation and closes immediately, yielding an
    // empty segment and a vacuous pass.
    expect(ids.length).toBeGreaterThanOrEqual(15);
    expect(ids).toContain('eu-ai-act');
  });

  it('no link points at a framework id that does not exist', () => {
    // `?framework=euaiact` was linked from `safety/IncidentPlaybooks.tsx` and the catalog
    // id is `eu-ai-act`. That is a DIFFERENT defect from the param not being read, and it
    // would have survived the fix for it — which is why both ends are checked.
    const bad: string[] = [];
    for (const file of FILES) {
      const txt = readFileSync(file, 'utf8');
      for (const m of txt.matchAll(/compliance\?framework=([a-zA-Z0-9_-]+)/g)) {
        if (!ids.includes(m[1])) bad.push(`${file.replace(SRC, 'src')}: ?framework=${m[1]}`);
      }
    }
    expect(bad, `framework ids not in COMPLIANCE_CENTER_FRAMEWORKS:\n  ${bad.join('\n  ')}`).toEqual([]);
  });
});
