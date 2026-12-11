/**
 * Derived act-census machinery, shared by the per-module and whole-Govern census gates.
 *
 * NOT A TEST FILE. `vitest.config.ts` has `include: ['src/**\/*.test.ts']`, so this `.ts`
 * is never collected — it is imported by the two `.test.ts` files that assert over it.
 *
 * ══════════════════════════════════════════════════════════════════════════════════════════
 * WHY THIS EXISTS: THE PUBLISHED ACT CENSUS WAS A HAND-MADE LIST SUMMED OVER ITSELF
 * ══════════════════════════════════════════════════════════════════════════════════════════
 *
 * A per-module table ("models 7 GET / 1 write") was published 2026-10-31 and restated for
 * two weeks. The model module's real figures, derived: 78 GET / 15 HTTP writes / 10 real
 * mutations. Three independent defects produced it:
 *
 *   1. PREFIX OWNERSHIP — the table credited each module with the route prefixes it "owns",
 *      and no such mapping exists anywhere in the repo. Un-regenerable; only re-guessable.
 *   2. BARE-PATTERN BLINDNESS — matching `client.post(` misses `client.post<T>(`, hiding
 *      52 of 157 write sites. Both secondary clients are generic-ONLY, so a bare scan of
 *      `components/approvals/api.ts` finds 0 of 6.
 *   3. FLAG BLINDNESS — a path count cannot see `apply`/`dry_run`, so one path is counted
 *      once while being two capabilities: a free plan and a state change.
 *
 * Every population below is derived from an artefact maintained FOR THE APP — the import
 * graph and the API clients — never from a list maintained for a test.
 */

import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';

export const SRC = resolve(__dirname, '..');
export const GOVERN = join(SRC, 'components', 'govern');

/** Every API transport in the app. The second is generic-only and uses `req('verb', ...)`. */
export const CLIENTS = [
  join(SRC, 'api', 'client.ts'),
  join(SRC, 'components', 'approvals', 'api.ts'),
];

export type Verb = 'get' | 'post' | 'put' | 'patch' | 'delete';
export const WRITE_VERBS: Verb[] = ['post', 'put', 'patch', 'delete'];

/* ───────────────────────── the import closure ───────────────────────── */

/** Matches a static `from '...'` AND a lazy `import('...')`. Both must be walked. */
export const IMPORT_SPEC = /(?:from\s+|import\(\s*)['"]([^'"]+)['"]/g;

export function resolveImport(from: string, spec: string): string | null {
  if (!spec.startsWith('.')) return null;
  const base = resolve(dirname(from), spec);
  for (const c of [`${base}.tsx`, `${base}.ts`, join(base, 'index.tsx'), join(base, 'index.ts')]) {
    if (existsSync(c)) return c;
  }
  return null;
}

/**
 * Every file reachable from a shell component, following static AND lazy imports.
 *
 * LAZY `import()` IS NOT OPTIONAL. Most Govern tabs are lazy, so a static-only walk misses
 * exactly the files that end up uncounted — the hole that once left the prose-density gate
 * covering 31 of 103 mounted files.
 */
export function reachableFrom(entryAbs: string): string[] {
  const seen = new Set<string>();
  const queue = [entryAbs];
  while (queue.length) {
    const file = queue.pop() as string;
    if (seen.has(file)) continue;
    seen.add(file);
    let src: string;
    try { src = readFileSync(file, 'utf8'); } catch { continue; }
    for (const m of src.matchAll(IMPORT_SPEC)) {
      const t = resolveImport(file, m[1]);
      if (t && !seen.has(t)) queue.push(t);
    }
  }
  return [...seen];
}

/* ───────────────────────── the verb index ───────────────────────── */

/** `client.<verb>(` with an OPTIONAL generic list. The generic form hid 33% of writes. */
export const VERB_CALL = /\bclient\.(get|post|put|patch|delete)\s*(?:<[^>(]*>)?\s*\(/g;
/** The secondary client's only transport. A `client.post(` scan finds 0 of its endpoints. */
export const REQ_CALL = /\breq\s*(?:<[^>(]*>)?\s*\(\s*['"](get|post|put|patch|delete)['"]/g;

/**
 * `<apiObject>.<method>` -> the verbs that method issues.
 *
 * Brace-matched rather than line-matched: a method body spans lines and contains its own
 * object literals, so counting delimiters is the only way to know where one method ends.
 */
export function buildVerbIndex(clients: string[] = CLIENTS): Map<string, Set<Verb>> {
  const index = new Map<string, Set<Verb>>();
  for (const path of clients) {
    if (!existsSync(path)) continue;
    const src = readFileSync(path, 'utf8');
    for (const objM of src.matchAll(/export const (\w+)\s*=\s*\{/g)) {
      const objName = objM[1];
      let depth = 0;
      let i = (objM.index as number) + objM[0].length - 1;
      const start = i;
      for (; i < src.length; i++) {
        if (src[i] === '{') depth++;
        else if (src[i] === '}') { depth--; if (depth === 0) break; }
      }
      const body = src.slice(start + 1, i);

      let d = 0;
      let cur: { name: string; from: number } | null = null;
      const entries: { name: string; text: string }[] = [];
      for (let j = 0; j < body.length; j++) {
        const ch = body[j];
        if (ch === '{' || ch === '(' || ch === '[') d++;
        else if (ch === '}' || ch === ')' || ch === ']') d--;
        if (d === 0 && ch === '\n') {
          const km = body.slice(j + 1, j + 200).match(/^\s*(\w+)\s*:/);
          if (km) {
            if (cur) entries.push({ name: cur.name, text: body.slice(cur.from, j) });
            cur = { name: km[1], from: j + 1 };
          }
        }
      }
      if (cur) entries.push({ name: cur.name, text: body.slice(cur.from) });

      for (const e of entries) {
        const verbs = new Set<Verb>();
        for (const m of e.text.matchAll(new RegExp(VERB_CALL.source, 'g'))) verbs.add(m[1] as Verb);
        for (const m of e.text.matchAll(new RegExp(REQ_CALL.source, 'g'))) verbs.add(m[1] as Verb);
        if (verbs.size) index.set(`${objName}.${e.name}`, verbs);
      }
    }
  }
  return index;
}

/* ───────────────────────── the census ───────────────────────── */

export interface Census {
  files: number;
  getCalls: Set<string>;
  writeCalls: Set<string>;
  mutatingCalls: Set<string>;
  writingFiles: Set<string>;
  /**
   * Writing files that some file in the closure actually RENDERS as a JSX tag.
   *
   * ══════════════════════════════════════════════════════════════════════════════════════
   * WHY A SECOND NUMBER: A CLOSURE MEASURES REACHABLE CODE, NOT OPERATOR AFFORDANCE
   * ══════════════════════════════════════════════════════════════════════════════════════
   *
   * Found 2026-11-12 while validating this census against the record. The closure from
   * `FleetOverview.tsx` reaches `AgentKillSwitchPanel.tsx`, so the raw census credited
   * `fleet` with 2 mutations (`arm`/`disarm`) — and `FleetOverview.tsx` never renders that
   * panel. The recorded finding is the opposite and is correct: "FleetOverview calls 8 APIs
   * and every one is a read, so the fleet SURFACE has no act affordance even though the
   * backend does."
   *
   * So the raw closure count over-reports. It is still worth having — it is the write blast
   * radius of the bundle a route loads — but it cannot answer "can an operator act on this
   * screen", and the published table's own method note said the two differ and that THE GAP
   * IS THE FINDING.
   *
   * `rendered` is the narrower measure: a writing component counts only if some file in the
   * closure contains `<ComponentName` as a JSX tag. Worked both ways on first run:
   *   * `GuardrailSpotCheck` IS rendered (`PromptGovernance.tsx:1163`), so
   *     prompt-governance has a real act and the "zero-action" record is STALE for it;
   *   * `AgentKillSwitchPanel` is NOT rendered from the fleet shell, so fleet's 2 are
   *     reachable-but-unreachable-to-a-user, exactly as recorded.
   *
   * KNOWN LIMIT, stated rather than hidden: this is a TEXTUAL render check. It cannot see a
   * component rendered through a variable, a map over a component table, or a
   * `createElement` call, and it does not know whether the rendering branch is ever taken.
   * It is therefore itself a FLOOR on affordance, and a component rendered only behind an
   * unreachable condition still counts. A render-graph analysis would be the real answer.
   */
  renderedWritingFiles: Set<string>;
  /** Mutations attributable to a RENDERED writing file. The operator-affordance figure. */
  renderedMutating: Set<string>;
}

/**
 * POSTs THAT MUTATE NOTHING — defect 3, and the reason this list exists is that the first
 * derivation of the model census reproduced the defect it was written against: five of its
 * "15 writes" change no state. A plan, a preview and a policy match are POSTs because they
 * carry a request body, not because they act. A POST is NOT an act.
 *
 * This is HAND-MAINTAINED, which the repo normally bans, so it carries the two devices that
 * make one acceptable when no independent population exists: exact membership is pinned by
 * the callers, and the DANGEROUS direction is gated by a rule rather than by review —
 * over-reporting a plan as an act is cosmetic, but mis-classifying a MUTATION as a plan
 * hides a capability, which is the class of error the published census was.
 *
 * If an artefact ever distinguishes these (a route table carrying `mutates: false`), derive
 * from it and delete this.
 */
export const PLAN_ONLY_POSTS = [
  'approvalPoliciesApi.match',
  'governEvalSubmitApi.plan',
  'governModelChangesApi.plan',
  'governModelDecommissionApi.plan',
  'governModelsApi.planEolAlarms',
] as const;

/** Names that may never be excused as a plan, however the list above is edited. */
export const MUTATION_NAME_RULE = /apply|create|delete|deploy|approve|deny|set[A-Z]/i;

export function censusFor(entryAbs: string, index: Map<string, Set<Verb>>): Census {
  const files = reachableFrom(entryAbs);
  const sources = new Map<string, string>();
  for (const f of files) {
    try { sources.set(f, readFileSync(f, 'utf8')); } catch { /* unreadable, skip */ }
  }

  const getCalls = new Set<string>();
  const writeCalls = new Set<string>();
  const writingFiles = new Set<string>();
  /** absolute path of each writing file -> the write keys it issues */
  const writesByFile = new Map<string, string[]>();

  for (const [file, src] of sources) {
    for (const [key, verbs] of index) {
      const [obj, method] = key.split('.');
      const call = new RegExp(`\\b${obj}\\s*\\.\\s*${method}\\s*(?:<[^>(]*>)?\\s*\\(`);
      if (!call.test(src)) continue;
      if (WRITE_VERBS.some(v => verbs.has(v))) {
        writeCalls.add(key);
        writingFiles.add(relative(GOVERN, file).split(sep).join('/'));
        writesByFile.set(file, [...(writesByFile.get(file) ?? []), key]);
      } else {
        getCalls.add(key);
      }
    }
  }

  /*
   * RENDER REACHABILITY, by walking the render graph from the shell.
   *
   * THE FIRST VERSION OF THIS WAS TOO LOOSE AND I CAUGHT IT AGAINST THE RECORD. It asked
   * "does ANY file in the closure render `<X>`", which credited `fleet` with the kill
   * switch: `FleetOverview.tsx` does not render `AgentKillSwitchPanel`, but
   * `EmergencyControls.tsx` (also in the closure) does — and nothing checked whether
   * EmergencyControls is itself rendered from the fleet shell. "Something imports something
   * that renders it" is not affordance.
   *
   * So this is a BFS over edges of the form "file A renders <B> and A is already reachable".
   * A JSX tag is resolved to a file through A's OWN import statements, so a name collision
   * between two components in different directories cannot create a false edge.
   */
  const renderGraph = new Map<string, Set<string>>();
  for (const [file, src] of sources) {
    // tag name -> file, from this file's own imports
    const localNames = new Map<string, string>();
    for (const m of src.matchAll(/import\s+(?:(\w+)\s*,?\s*)?(?:\{([^}]*)\})?\s*from\s*['"]([^'"]+)['"]/g)) {
      const target = resolveImport(file, m[3]);
      if (!target) continue;
      if (m[1]) localNames.set(m[1], target);
      for (const spec of (m[2] ?? '').split(',')) {
        const name = spec.trim().split(/\s+as\s+/).pop()?.trim();
        if (name) localNames.set(name, target);
      }
    }
    // lazy: `const X = lazy(() => import('./Y'))`
    for (const m of src.matchAll(/(?:const|let)\s+(\w+)\s*=\s*(?:React\.)?lazy\(\s*\(\)\s*=>\s*import\(\s*['"]([^'"]+)['"]/g)) {
      const target = resolveImport(file, m[2]);
      if (target) localNames.set(m[1], target);
    }
    const out = new Set<string>();
    for (const m of src.matchAll(/<([A-Z]\w*)[\s/>]/g)) {
      const t = localNames.get(m[1]);
      if (t) out.add(t);
    }
    renderGraph.set(file, out);
  }

  const renderReachable = new Set<string>([entryAbs]);
  const rq = [entryAbs];
  while (rq.length) {
    const f = rq.pop() as string;
    for (const child of renderGraph.get(f) ?? []) {
      if (!renderReachable.has(child)) { renderReachable.add(child); rq.push(child); }
    }
  }

  const renderedWritingFiles = new Set<string>();
  const renderedMutating = new Set<string>();
  const planOnly = new Set<string>(PLAN_ONLY_POSTS);
  for (const [file, keys] of writesByFile) {
    if (!renderReachable.has(file)) continue;
    renderedWritingFiles.add(relative(GOVERN, file).split(sep).join('/'));
    for (const k of keys) if (!planOnly.has(k)) renderedMutating.add(k);
  }

  return {
    files: files.length,
    getCalls,
    writeCalls,
    mutatingCalls: new Set([...writeCalls].filter(k => !planOnly.has(k))),
    writingFiles,
    renderedWritingFiles,
    renderedMutating,
  };
}

/**
 * The ten core modules and the component each route actually mounts.
 *
 * TRACED FROM `App.tsx`, not from prose. The ids are exactly the keys of `CORE_MODULES` in
 * `components/govern/CoreBadge.tsx`, which is the machine-defined registry — so a census
 * that silently drops a module can be caught by comparing the two, which the gate does.
 */
export const CORE_MODULE_SHELLS: Record<string, string> = {
  'command-center': 'components/govern/CommandCenter.tsx',
  agents: 'components/govern/AgentRegistry.tsx',
  fleet: 'components/govern/FleetOverview.tsx',
  models: 'components/govern/ModelManagement.tsx',
  finops: 'components/govern/FinOps.tsx',
  compliance: 'components/govern/ComplianceCenter.tsx',
  'prompt-governance': 'components/govern/PromptGovernance.tsx',
  audit: 'components/govern/AuditIncidents.tsx',
  data: 'components/govern/data/DataGovernanceLanding.tsx',
  // TRACED FROM App.tsx like the rest: `/govern/use-case-portfolio` mounts this shell, and
  // the detail route `/govern/use-case-portfolio/:useCaseId` mounts UseCaseDetail.tsx from
  // the same directory. The shell is what the census walks from, so the import closure
  // picks up the pipeline, approvals and detail components without listing them here.
  'use-case-portfolio': 'components/govern/portfolio/UseCasePortfolio.tsx',
};
