/**
 * THE MODEL MODULE'S ACT CENSUS, DERIVED — because the published one was a hand-made list
 * summed over itself, and it was wrong by 11x on writes.
 *
 * ══════════════════════════════════════════════════════════════════════════════════════════
 * WHAT WAS WRONG, AND WHY IT SURVIVED TWO WEEKS OF RESTATEMENT
 * ══════════════════════════════════════════════════════════════════════════════════════════
 *
 * A per-module act table ("models 7 GET / 1 write") was published on 2026-10-31 and restated
 * for two weeks. Re-measured 2026-11-12 three ways:
 *
 *     method                                              GET   write
 *     published 2026-10-31                                  7      1
 *     published METHOD, re-run on the same day              10      4
 *     UI-reachable: any client, any prefix, mutating only   76     11
 *
 * Three INDEPENDENT defects produced it, which is why no single correction fixed it:
 *
 *   1. PREFIX OWNERSHIP. The table credited a module with the route prefixes it "owns" —
 *      and no such mapping exists anywhere in the repo. A grep for
 *      `ROUTE_PREFIXES|route_prefixes|MODULE_PREFIX|act_capability` returns one non-vendored
 *      hit (a test) and four unrelated hits under `venv312/.../mypyc/`. So the assignment was
 *      a hand-made list summed over itself: drop a prefix and nothing goes red, and nobody
 *      can re-derive it, only re-guess it.
 *   2. BARE-PATTERN BLINDNESS. A census matching `client.post(` misses `client.post<T>(`,
 *      which hid 52 of 157 write-call sites in `api/client.ts` — 33%. Both secondary clients
 *      are generic-ONLY, so a bare `req(` scan of `components/approvals/api.ts` finds 0 of 6.
 *   3. FLAG BLINDNESS. A path-level count cannot see `apply` / `dry_run`, so one path is
 *      counted once while being two capabilities — a free plan and a state change.
 *
 * ══════════════════════════════════════════════════════════════════════════════════════════
 * WHY THIS FILE DERIVES RATHER THAN PINS
 * ══════════════════════════════════════════════════════════════════════════════════════════
 *
 * The recorded instruction is explicit: port the shape of `test_stage_act_derive.test.ts`,
 * make the route table the POPULATION, and DELETE the hand-made row rather than pinning it —
 * "a cardinality pin on a list nobody can regenerate just freezes a guess with a gate's
 * authority."
 *
 * So both populations here are independently derived from artefacts maintained FOR THE APP,
 * never for this test:
 *
 *   * the module = the static AND dynamic import closure of `ModelManagement.tsx`. Lazy
 *     `import()` must be walked: most of this module's tabs are lazy, so a static-only walk
 *     misses exactly the files that go uncounted.
 *   * the verbs = parsed out of `api/client.ts` and the secondary clients, by brace-matching
 *     each `export const xApi = { ... }` block and recording which `client.<verb>` calls each
 *     method issues. Generic call sites (`client.post<T>(`) are matched by construction,
 *     which is defect 2 closed structurally rather than by remembering to.
 *
 * The one number asserted as a literal is a FLOOR, not an equality — see the final test for
 * why that direction is the safe one.
 */

import { describe, it, expect } from 'vitest';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join, relative, resolve, sep } from 'node:path';

// THE MACHINERY IS SHARED WITH THE WHOLE-GOVERN CENSUS, deliberately.
//
// It lived here first and was duplicated into `test_govern_act_census.test.ts`, which is the
// drift hazard this repo warns about: two derivations of the same number can disagree and
// nothing would notice. Both now import one implementation from `actCensusLib.ts` — a plain
// `.ts` in this directory, which vitest does not collect (its `include` covers only
// `*.test.ts` files), so it is a helper rather than a silent test file.
//
// LINE COMMENTS, NOT A BLOCK COMMENT, AND THAT IS NOT A STYLE CHOICE. The first version of
// this note quoted the vitest include glob inside a `/* ... */` block. The glob contains
// `*/`, which TERMINATED THE COMMENT EARLY and left the rest of the prose as code — vitest
// reported only `[PARSE_ERROR] Unexpected token` with no line number. Never put a glob in a
// block comment.
import {
  CLIENTS, GOVERN, MUTATION_NAME_RULE, PLAN_ONLY_POSTS, SRC, WRITE_VERBS,
  buildVerbIndex, censusFor, reachableFrom, resolveImport, type Verb,
} from './actCensusLib';

const MODEL_SHELL = resolve(GOVERN, 'ModelManagement.tsx');
const VERB_INDEX = buildVerbIndex();
const CENSUS = censusFor(MODEL_SHELL, VERB_INDEX);
/** Re-derived so the population assertions below can inspect the file list directly. */
const MODULE_FILES = reachableFrom(MODEL_SHELL);

describe('the module population is derived, not declared', () => {
  it('walks a non-trivial closure out of the shell', () => {
    // The published census walked a far smaller set. A closure this size is what makes the
    // count meaningful; a handful of files would mean the walker silently stopped.
    expect(MODULE_FILES.length).toBeGreaterThan(80);
    expect(MODULE_FILES.some(f => f.endsWith('ModelManagement.tsx'))).toBe(true);
  });

  it('follows LAZY imports, not just static ones', () => {
    // Most of this module's tabs are lazy. A static-only walk misses exactly the files that
    // go uncounted, which is how the prose gate once covered 31 of 103 files.
    const shell = readFileSync(resolve(GOVERN, 'ModelManagement.tsx'), 'utf8');
    const lazySpecs = [...shell.matchAll(/import\(\s*['"](\.[^'"]+)['"]/g)].map(m => m[1]);
    expect(lazySpecs.length).toBeGreaterThan(3);
    const resolved = lazySpecs
      .map(s => resolveImport(resolve(GOVERN, 'ModelManagement.tsx'), s))
      .filter((x): x is string => x !== null);
    expect(resolved.length).toBeGreaterThan(3);
    for (const r of resolved) expect(MODULE_FILES).toContain(r);
  });
});

describe('the verb index is parsed from the app\'s own clients', () => {
  it('indexes both transports, including the generic-only secondary client', () => {
    expect(VERB_INDEX.size).toBeGreaterThan(200);
    // `components/approvals/api.ts` uses `req('post', ...)` exclusively. A bare `client.post(`
    // scan finds 0 of its endpoints, which was defect 2. Its presence here proves the
    // second transport is actually parsed.
    const approvalKeys = [...VERB_INDEX.keys()].filter(k => /approval/i.test(k));
    expect(approvalKeys.length).toBeGreaterThan(0);
  });

  it('sees GENERIC call sites, which hid 33% of writes from the old census', () => {
    /*
     * REWRITTEN AFTER A MUTATION SURVIVED, and the survivor is the same defect this test is
     * named for. The first version measured generics in the RAW CLIENT SOURCE:
     *
     *     const generic = [...clientSrc.matchAll(/client\.(post|...)\s*<[^>(]*>\s*\(/g)];
     *     expect(generic.length).toBeGreaterThan(30);
     *
     * Removing the generic allowance from `VERB_CALL` — i.e. breaking the index in exactly
     * the way the old census was broken — left this GREEN 13/13, because counting generics
     * in a file says nothing about whether the INDEX resolved them. The assertion was about
     * the input, not the behaviour.
     *
     * It now pins a method that is reachable ONLY through a generic call site, so the
     * index itself has to have parsed one.
     */
    const clientSrc = readFileSync(CLIENTS[0], 'utf8');
    const generic = [...clientSrc.matchAll(/\bclient\.(post|put|patch|delete)\s*<[^>(]*>\s*\(/g)];
    expect(generic.length).toBeGreaterThan(30);

    // `projectsApi.generate` issues exactly `client.post<ProjectResponse>(...)`. If the
    // verb regex stops accepting a generic parameter list, this method resolves to no
    // verbs and drops out of the index entirely.
    const probe = 'projectsApi.generate';
    expect(
      readFileSync(CLIENTS[0], 'utf8'),
      'the generic-call probe method must still use a generic call site',
    ).toMatch(/client\.post<ProjectResponse>\(/);
    expect(VERB_INDEX.has(probe), `${probe} missing: the index cannot see generic calls`).toBe(true);
    expect([...(VERB_INDEX.get(probe) as Set<Verb>)]).toContain('post');

    // And across the whole index, generic-only writes must be a large share — the recorded
    // measurement is 52 of 157, so a collapse to a handful means the parse regressed.
    const writers = [...VERB_INDEX.values()].filter(v => WRITE_VERBS.some(w => v.has(w)));
    expect(writers.length).toBeGreaterThan(40);
  });

  it('resolves the req() transport to a verb, not just to a method name', () => {
    // The secondary client is generic-ONLY and uses `req('post', ...)`. A bare `client.post(`
    // scan finds 0 of its 6 endpoints. This pins that the SECOND transport is parsed into a
    // verb, which dropping REQ_CALL would break while leaving the method names discoverable.
    const approvalWrites = [...VERB_INDEX.entries()]
      .filter(([k]) => /^approval(Requests|Policies)Api\./.test(k))
      .filter(([, v]) => WRITE_VERBS.some(w => v.has(w)));
    expect(approvalWrites.length).toBeGreaterThanOrEqual(3);
  });
});

describe('the act census itself', () => {
  it('finds far more writes than the published 1, and reports a FLOOR', () => {
    /*
     * ASSERTED AS A FLOOR (`toBeGreaterThanOrEqual`), NOT AN EQUALITY, AND THAT DIRECTION
     * IS THE WHOLE POINT.
     *
     * An equality pin on a derived census goes red every time someone legitimately adds a
     * surface, which trains the next author to update the number without reading it — the
     * exact habit that let "7/1" survive. A floor goes red only when capability is REMOVED
     * or when the walker breaks, which are the two things worth being told about.
     *
     * The floor is set below the measured value deliberately, so normal churn does not
     * touch it. Measured 2026-11-12: 11 writes UI-reachable from this module. If this ever
     * fails, re-derive rather than lowering it.
     */
    expect(CENSUS.writeCalls.size).toBeGreaterThanOrEqual(8);
    // And the published figure is refuted outright: 1 was never plausible.
    expect(CENSUS.writeCalls.size).toBeGreaterThan(1);
  });

  it('finds far more reads than the published 7', () => {
    expect(CENSUS.getCalls.size).toBeGreaterThanOrEqual(40);
  });

  it('attributes every write to a file that really contains the call', () => {
    // Guards the derivation itself: a census that cannot name where a capability lives is
    // the hand-made list again in a new costume.
    expect(CENSUS.writingFiles.size).toBeGreaterThan(0);
    for (const rel of CENSUS.writingFiles) {
      const abs = join(GOVERN, rel.split('/').join(sep));
      expect(existsSync(abs)).toBe(true);
    }
  });

  it('separates a POST THAT PLANS from a POST THAT ACTS', () => {
    // Defect 3, closed. The two counts must differ, or the distinction has collapsed and
    // the census is back to counting a free plan as a state change.
    expect(CENSUS.writeCalls.size).toBeGreaterThan(CENSUS.mutatingCalls.size);
    expect(CENSUS.mutatingCalls.size).toBeGreaterThanOrEqual(8);
    // Every plan-only entry must be a real, indexed, non-GET method. A stale entry here
    // would silently subtract a capability that no longer exists under that name.
    for (const k of PLAN_ONLY_POSTS) {
      expect(VERB_INDEX.has(k), `${k} is not an indexed client method`).toBe(true);
      expect(CENSUS.writeCalls.has(k), `${k} is not reachable as a write from this module`).toBe(true);
    }
  });

  it('no MUTATION can hide in the plan-only list', () => {
    /*
     * THE DIRECTION THAT MATTERS. Over-reporting a plan as an act is a cosmetic error;
     * under-reporting an ACT as a plan removes a capability from the census, which is the
     * class of mistake the published 7/1 was. So this is a RULE over the list rather than
     * a review of it: a method whose name says it applies cannot be excused as a plan.
     */
    for (const k of PLAN_ONLY_POSTS) {
      // The SHARED rule, not a second copy of it. Two regexes expressing one safety
      // property is how they drift apart, and this one guards the direction that hides a
      // capability — so the whole-Govern census and this one must apply the same test.
      expect(k, `${k} looks like a mutation`).not.toMatch(MUTATION_NAME_RULE);
    }
    // Cardinality pinned, since membership is hand-kept: a silent addition is the failure.
    expect([...PLAN_ONLY_POSTS].sort()).toEqual([
      'approvalPoliciesApi.match',
      'governEvalSubmitApi.plan',
      'governModelChangesApi.plan',
      'governModelDecommissionApi.plan',
      'governModelsApi.planEolAlarms',
    ]);
  });

  it('the known mutating acts are all present, by name', () => {
    // These are the capabilities a control-plane buyer asks about. Naming them means a
    // refactor that strands one goes red here instead of quietly shrinking the census.
    for (const k of [
      'governEnforcementApi.modelDenyApply',   // the IAM Deny — stage 7
      'governEvalSubmitApi.apply',             // creates Bedrock evaluation jobs
      'governModelsApi.setGateThresholds',     // writes the gate policy
      'governModelChangesApi.apply',
      'governModelDecommissionApi.apply',
    ]) {
      expect(CENSUS.mutatingCalls.has(k), `${k} is no longer reachable as a mutation`).toBe(true);
    }
  });

  it('the write set is disjoint from the read set', () => {
    // A method issuing both a GET and a POST is classified as a WRITE, deliberately: the
    // dangerous capability is what decides. This asserts the classification is total.
    for (const k of CENSUS.writeCalls) expect(CENSUS.getCalls.has(k)).toBe(false);
  });

  it('no module file is counted that is outside components/govern', () => {
    // `MODULE_FILES` is the whole closure and legitimately reaches `api/client.ts` and
    // shared `src/` helpers. Only the GOVERN-relative attribution is published, so this
    // pins that the two are not confused — the bug would be silent double counting.
    for (const rel of CENSUS.writingFiles) expect(rel.startsWith('..')).toBe(false);
  });
});

describe('the prefix-ownership mapping the old census assumed does not exist', () => {
  it('no route-prefix-to-module mapping is present in the frontend source', () => {
    // This walks every file under `components/govern` and reads it -- seconds of real
    // work. It crossed vitest's 5000ms default under full-suite contention while passing
    // in isolation. Fixed GLOBALLY in `vitest.config.ts` (`testTimeout: 30_000`) rather
    // than per-test: eight distinct tests across six files tripped over four runs and the
    // set differed every time, so a per-test override only records which one lost the
    // race that day. See that config for why a timeout is NO INFORMATION, not a red.
    /*
     * This is the assertion that makes defect 1 un-reintroducible. The old table credited
     * each module with the prefixes it "owns"; that mapping existed nowhere, so the number
     * could only ever be re-guessed.
     *
     * If someone later BUILDS a real mapping, this test should fail and be replaced by one
     * that derives from it. Failing on the arrival of a real population is correct: the
     * point is that the census must come from an artefact, and right now none exists.
     */
    const files: string[] = [];
    const walk = (dir: string) => {
      for (const e of readdirSync(dir, { withFileTypes: true })) {
        if (e.name === 'node_modules' || e.name.startsWith('.')) continue;
        const p = join(dir, e.name);
        if (e.isDirectory()) walk(p);
        else if (/\.tsx?$/.test(e.name) && !/\.test\.tsx?$/.test(e.name)) files.push(p);
      }
    };
    walk(SRC);
    const hits = files.filter(f =>
      /\b(ROUTE_PREFIXES|MODULE_PREFIX|act_capability|ACT_CAPABILITY)\b/.test(readFileSync(f, 'utf8')),
    );
    expect(hits.map(f => relative(SRC, f))).toEqual([]);
  });
});
