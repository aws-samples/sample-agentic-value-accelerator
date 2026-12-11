/**
 * THE WHOLE-GOVERN ACT CENSUS, DERIVED FOR ALL NINE CORE MODULES.
 *
 * ══════════════════════════════════════════════════════════════════════════════════════════
 * WHY: THE PUBLISHED TABLE IS UNVERIFIABLE AND ONE ROW IS RECORDED AS UNOWNED
 * ══════════════════════════════════════════════════════════════════════════════════════════
 *
 * The published per-module act table (2026-10-31) reads:
 *
 *     command-center 1/0, agents 18/13, fleet 5/0, models 7/1, finops 30/1,
 *     compliance 15/7, prompt-governance 4/0, audit 10/2, data 7/1
 *
 * It was counted by HTTP-verb decorator over "the route prefixes each module owns" — and
 * that mapping exists nowhere in the repo, so the figures can be re-guessed but never
 * re-derived. `models 7/1` was re-measured as **78 GET / 15 writes / 10 mutations**, wrong
 * by an order of magnitude on writes. `audit 10/2` is recorded as "UNVERIFIED and unowned".
 *
 * This file derives all nine from the import graph each route actually mounts, so the
 * numbers are regenerable by running it. It deliberately does NOT pin the nine pairs as
 * equalities: that would freeze today's guesses with a gate's authority, which is the
 * original defect. It pins the PROPERTIES that make the census trustworthy, plus floors
 * where a collapse would mean the derivation broke.
 *
 * ══════════════════════════════════════════════════════════════════════════════════════════
 * WHAT THE OLD TABLE'S OWN METHOD NOTE GOT RIGHT, AND THIS KEEPS
 * ══════════════════════════════════════════════════════════════════════════════════════════
 *
 * The note said prefix-counting and UI-reachability "differ and the gap is the actual
 * finding", with `fleet` as the worked example: its published 0 writes is the PREFIX, not
 * the capability — fleet-wide actions exist under `/govern/agent-killswitch` and are counted
 * under `agents`, while `FleetOverview.tsx` itself calls 8 APIs of which every one is a
 * read. A UI-reachability census is the right denominator for "can an operator act here",
 * and that is what this measures.
 */

import { describe, it, expect } from 'vitest';
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import {
  CORE_MODULE_SHELLS, GOVERN, MUTATION_NAME_RULE, PLAN_ONLY_POSTS, SRC,
  WRITE_VERBS, buildVerbIndex, censusFor, type Census,
} from './actCensusLib';

const INDEX = buildVerbIndex();

const CENSUS: Record<string, Census> = Object.fromEntries(
  Object.entries(CORE_MODULE_SHELLS).map(([id, rel]) => [
    id, censusFor(join(SRC, rel.split('/').join('/')), INDEX),
  ]),
);

describe('every core module shell resolves and is walked', () => {
  it('all nine shells exist on disk', () => {
    // A shell path that stopped resolving would silently produce a 0/0 module, which is how
    // a census reports "no capability" for a surface full of buttons.
    for (const [id, rel] of Object.entries(CORE_MODULE_SHELLS)) {
      expect(existsSync(join(SRC, rel)), `${id}: ${rel} does not exist`).toBe(true);
    }
  });

  it('the module ids are exactly the machine-defined CORE_MODULES keys', () => {
    /*
     * THE ACCOUNTING IDENTITY. `CORE_MODULES` in CoreBadge.tsx is the single source for
     * which modules are core — it is `as const satisfies`, so a non-core id does not
     * compile at its call sites. Comparing against it means a module added to the product
     * cannot be silently missing from the census, and a module removed cannot linger.
     */
    const badge = readFileSync(join(GOVERN, 'CoreBadge.tsx'), 'utf8');
    /*
     * ANCHORED ON THE DECLARATION, NOT ON THE FIRST MENTION. The first version sliced from
     * `indexOf('CORE_MODULES')`, which lands in the DOCBLOCK at the top of the file — that
     * docblock discusses the registry at length — so the slice covered the whole file and
     * the id regex picked up `see` from unrelated code. The test failed with
     * "CORE_MODULES has 'see', census does not", which is the parse being wrong rather than
     * the census. A loose anchor over a file that talks about itself is the same hazard as a
     * source assertion satisfied by the comment describing the line.
     */
    const decl = badge.indexOf('export const CORE_MODULES = {');
    expect(decl, 'the CORE_MODULES declaration moved or was renamed').toBeGreaterThan(-1);
    const block = badge.slice(decl, badge.indexOf('} as const', decl));
    // Quoted keys only, which is the form the literal actually uses.
    const ids = [...block.matchAll(/^\s+'([a-z][a-z-]*)':\s*\{/gm)].map(m => m[1]);
    // TEN since 2026-11-25 (use-case-portfolio, Govern It). This parses the ids out of
    // the real declaration rather than importing them, so it is a second, independent
    // read of the registry - and it moved with test_core_module_registry's pin rather
    // than being silently widened.
    expect(ids.length, `parsed ids: ${ids.join(',')}`).toBe(10);
    for (const id of ids) {
      expect(Object.keys(CORE_MODULE_SHELLS), `CORE_MODULES has '${id}', census does not`)
        .toContain(id);
    }
    for (const id of Object.keys(CORE_MODULE_SHELLS)) {
      expect(ids, `census has '${id}', CORE_MODULES does not`).toContain(id);
    }
  });

  it('each module walks a non-trivial closure', () => {
    // A closure of 1 means the walker stopped at the shell, which would read as "this
    // module calls nothing" — indistinguishable from an honest zero.
    for (const [id, c] of Object.entries(CENSUS)) {
      expect(c.files, `${id} walked only ${c.files} file(s)`).toBeGreaterThan(3);
    }
  });
});

describe('the derived census refutes the published figures', () => {
  it('models is nowhere near the published 7 GET / 1 write', () => {
    // The sharpest single refutation available, and the reason this file exists.
    expect(CENSUS.models.getCalls.size).toBeGreaterThan(40);
    expect(CENSUS.models.writeCalls.size).toBeGreaterThan(1);
    expect(CENSUS.models.mutatingCalls.size).toBeGreaterThanOrEqual(8);
  });

  it('every module reports a GET count, so none is silently zero', () => {
    // A 0/0 row is the shape a broken derivation takes. Any module with a real surface
    // reads something; if one genuinely reads nothing, that is a finding to state, not a
    // default to accept.
    for (const [id, c] of Object.entries(CENSUS)) {
      expect(c.getCalls.size, `${id} resolved 0 GET calls — derivation suspect`).toBeGreaterThan(0);
    }
  });

  it('the zero-action core modules are command-center and data, NOT fleet', () => {
    /*
     * ══════════════════════════════════════════════════════════════════════════════════════
     * THIS CORRECTS THE RECORD, AND THE RECORDED CLAIM WAS A FILE FACT READ AS A SCREEN FACT
     * ══════════════════════════════════════════════════════════════════════════════════════
     *
     * The standing note says "`fleet` and `prompt-governance` remain the zero-action core
     * modules", justified by: "FleetOverview.tsx calls 8 APIs and every one is a read — so
     * the fleet SURFACE has no act affordance even though the backend does."
     *
     * The premise is TRUE and the conclusion is FALSE. `FleetOverview.tsx` issues no write
     * of its own, and it RENDERS one. Traced through the render graph and confirmed by grep:
     *
     *     FleetOverview.tsx:2484   renders <EmergencyControls>
     *     EmergencyControls.tsx:632 renders <AgentKillSwitchPanel>
     *     AgentKillSwitchPanel.tsx:387/440  governAgentKillSwitchApi.arm / .disarm
     *
     * `FleetOverview.tsx:3327` even carries a comment saying `EmergencyControls` "USED TO
     * RENDER HERE" — it moved within the file, it did not leave. So an operator on
     * /govern/fleet can arm and disarm the kill switch.
     *
     * Same for `prompt-governance`: `PromptGovernance.tsx:1163` renders
     * `<GuardrailSpotCheck>`, whose `check-guardrail` route is OPERATOR-gated, calls
     * bedrock-runtime ApplyGuardrail (which bills) and, per its own docstring, "on
     * intervention, write[s] an audit event".
     *
     * Measuring a component's OWN calls answers "does this file write". It does not answer
     * "can a user act on this screen", and the published census conflated them — the same
     * shape as reading "the seam exists in the template" as "the grant exists in the
     * account". The rendered measure is what makes the second question answerable.
     *
     * Asserted as a SET so a module GAINING an act also goes red: that is good news the
     * census should be updated to state, not absorb.
     */
    const zeroAction = Object.entries(CENSUS)
      .filter(([, c]) => c.renderedMutating.size === 0)
      .map(([id]) => id)
      .sort();
    expect(zeroAction).toEqual(['command-center', 'data']);
  });

  it('fleet CAN act from its own screen, through a rendered child', () => {
    // The correction above, pinned as a positive so it cannot silently revert to the old
    // claim. The closure count and the rendered count agree here, which is the point:
    // the affordance is real, not an artefact of transitive imports.
    expect(CENSUS.fleet.getCalls.size).toBeGreaterThan(0);
    expect(CENSUS.fleet.renderedMutating.size).toBeGreaterThan(0);
    expect([...CENSUS.fleet.renderedWritingFiles]).toContain('AgentKillSwitchPanel.tsx');
    expect([...CENSUS.fleet.renderedMutating].sort())
      .toEqual(['governAgentKillSwitchApi.arm', 'governAgentKillSwitchApi.disarm']);
  });

  it('the RENDERED measure is strictly narrower than the closure, somewhere', () => {
    /*
     * The whole justification for computing two numbers. If they never diverge, the render
     * walk has degenerated into the closure walk and `renderedMutating` is decoration.
     *
     * Measured 2026-11-12: command-center 14 closure mutations -> 0 rendered, audit 5 -> 1,
     * compliance 8 -> 4, agents 7 -> 4. The gap is the bundle's write blast radius minus
     * what an operator can actually trigger.
     */
    const narrower = Object.entries(CENSUS)
      .filter(([, c]) => c.renderedMutating.size < c.mutatingCalls.size);
    expect(narrower.length).toBeGreaterThanOrEqual(3);
    // command-center is the sharpest case and is pinned by name: it loads 14 reachable
    // mutations and renders none of them.
    expect(CENSUS['command-center'].mutatingCalls.size).toBeGreaterThan(5);
    expect(CENSUS['command-center'].renderedMutating.size).toBe(0);
  });
});

describe('the classification rules hold across all nine modules', () => {
  it('no module classifies a call as both read and write', () => {
    for (const [id, c] of Object.entries(CENSUS)) {
      for (const k of c.writeCalls) {
        expect(c.getCalls.has(k), `${id}: ${k} is in both buckets`).toBe(false);
      }
    }
  });

  it('mutations are a subset of HTTP writes, everywhere', () => {
    for (const [id, c] of Object.entries(CENSUS)) {
      for (const k of c.mutatingCalls) {
        expect(c.writeCalls.has(k), `${id}: ${k} is a mutation but not a write`).toBe(true);
      }
    }
  });

  it('no MUTATION can hide in the plan-only list', () => {
    // The direction that matters: under-reporting an act removes a capability from the
    // census, which is the class of error the published table was.
    for (const k of PLAN_ONLY_POSTS) {
      expect(k, `${k} looks like a mutation`).not.toMatch(MUTATION_NAME_RULE);
      expect(INDEX.has(k), `${k} is not a real indexed client method`).toBe(true);
      const verbs = INDEX.get(k) as Set<string>;
      expect(WRITE_VERBS.some(v => verbs.has(v)), `${k} is not a write at all`).toBe(true);
    }
  });

  it('the plan/mutate distinction actually bites somewhere', () => {
    // If no module's write and mutation counts differ, defect 3 has collapsed and the
    // census is counting free plans as state changes again.
    const differs = Object.values(CENSUS).some(c => c.writeCalls.size > c.mutatingCalls.size);
    expect(differs).toBe(true);
  });
});

describe('the prefix-ownership mapping the old table assumed still does not exist', () => {
  it('no route-prefix-to-module mapping is present in the frontend source', () => {
    // This walks every file under `components/govern` and reads it -- seconds of real
    // work. It crossed vitest's 5000ms default under full-suite contention while passing
    // in isolation. Fixed GLOBALLY in `vitest.config.ts` (`testTimeout: 30_000`) rather
    // than per-test: eight distinct tests across six files tripped over four runs and the
    // set differed every time, so a per-test override only records which one lost the
    // race that day. See that config for why a timeout is NO INFORMATION, not a red.
    const files: string[] = [];
    const walk = (dir: string) => {
      for (const e of require('node:fs').readdirSync(dir, { withFileTypes: true })) {
        if (e.name === 'node_modules' || e.name.startsWith('.')) continue;
        const p = join(dir, e.name);
        if (e.isDirectory()) walk(p);
        else if (/\.tsx?$/.test(e.name) && !/\.test\.tsx?$/.test(e.name)) files.push(p);
      }
    };
    walk(resolve(SRC));
    const hits = files.filter(f =>
      /\b(ROUTE_PREFIXES|MODULE_PREFIX|act_capability|ACT_CAPABILITY)\b/.test(readFileSync(f, 'utf8')),
    );
    expect(hits).toEqual([]);
  });
});
