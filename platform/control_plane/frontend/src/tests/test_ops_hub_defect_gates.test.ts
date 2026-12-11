/**
 * Source gates for the AI Ops hub defects that have no pure function to unit-test.
 *
 * These assert the FIX, not the symptom, and each one pairs a presence assertion with the
 * absence assertion — an absence check alone passes when the renderer was deleted, renamed
 * or never reached, which has produced invalid verification runs on this module before.
 */

import { describe, expect, it } from 'vitest';
import { readFileSync } from 'fs';
import { join } from 'path';
import {
  TABS,
  WORKSPACES,
  hubHref,
  viewsOf,
  type OpsView,
} from '../components/govern/OperationsLanding';
import { isAwsOwnedSsmDoc } from '../components/govern/operations/ssmDocOwner';

const SRC = join(__dirname, '..');

/**
 * Strip comments before asserting.
 *
 * Load-bearing, and it is the first thing these gates taught me. Every fix in this pass is
 * documented in place with a comment that QUOTES the code it replaced -- that is the house
 * style and it is what makes the diffs reviewable. But it means a naive
 * `expect(src).not.toContain('MOCK_SLA_COMPLIANCE.target')` fails on the comment explaining
 * why `MOCK_SLA_COMPLIANCE.target` was deleted. Six of these gates failed that way on their
 * first run.
 *
 * The lesson is not "stop quoting the old code". A gate that forbids describing the defect
 * would make the codebase worse. The gate has to assert about CODE, so it reads code.
 *
 * Two rules only: block comments, then line comments. A brace-wrapped JSX comment is handled
 * by the block rule, which leaves a bare empty brace pair behind — harmless for a substring
 * assertion.
 *
 * There is DELIBERATELY no dedicated rule for the brace-wrapped JSX form, and that is worth
 * the note because the obvious one is a trap I walked into. Writing the pattern as
 * `open-brace, whitespace, block-comment-lazy, whitespace, close-brace` LOOKS lazy, but the
 * trailing close-brace forces the engine to backtrack past every comment terminator that is
 * not followed by a brace. A block comment opening just after a brace — which is every
 * comment inside an object literal, including the D5 one in OpsOverview — therefore matched
 * all the way to some later terminator-then-brace and silently deleted hundreds of lines of
 * real code, so the absence checks all passed for the wrong reason. The D5 PRESENCE
 * assertion is what caught it, which is the entire argument for pairing them.
 *
 * (And the second lesson, from the commit after that one: a docblock describing comment
 * syntax must not contain a literal comment terminator. This one no longer does.)
 *
 * The line-comment rule requires the `//` not be preceded by `:` so an `https://` or `s3://`
 * inside a string survives — imprecise in general, sufficient here, and it errs toward
 * KEEPING text, so its failure mode is a false pass on an absence check, which the paired
 * presence assertion catches.
 */
function code(rel: string): string {
  return readFileSync(join(SRC, rel), 'utf-8')
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .split('\n')
    .map(line => line.replace(/(^|[^:/])\/\/.*$/, '$1'))
    .join('\n');
}

/** Raw source, for the few assertions that are about a comment or a docblock. */
const read = (rel: string) => readFileSync(join(SRC, rel), 'utf-8');

/**
 * Whether a source file is present at all.
 *
 * Needed because a DELETION is now part of the contract (OpsOverview), and `read`/`code`
 * throw on a missing file - which fails the test, but with ENOENT rather than with the
 * thing being asserted. `existsSync` would also do; this spelling keeps the SRC-relative
 * path convention the other two helpers use so a caller cannot accidentally pass an
 * absolute path to one and a relative path to another.
 */
function exists(rel: string): boolean {
  try {
    readFileSync(join(SRC, rel));
    return true;
  } catch {
    return false;
  }
}

describe('D13: the AI Ops surface count is derived, not written out', () => {
  /**
   * 16. It was 16, then 14, and is 16 again by a different route — which is a coincidence
   * of arithmetic, not a revert: none of the four views involved is the same view.
   *
   * REMOVED (16 -> 14):
   *   - `overview` (OpsOverview) is retired. It is the one-page-for-three-personas surface
   *     the workspace split exists to replace, and it issued ~55 requests on the hub's
   *     default landing path.
   *   - `agentic-endpoints` (Citizen Developer AI) became its own route at /govern/euc. It
   *     governs employee laptops, VDI and phones rather than Bedrock AgentCore runtimes, so
   *     it was never an AI Ops surface.
   *
   * ADDED (14 -> 16), both to the ASSURANCE workspace, on 2026-10-26:
   *   - `guardrail-efficacy` renders `GET /govern/controls/guardrail-efficacy`, the stored
   *     `ApplyGuardrail` probe run. It answers "does the control ACT", one level below the
   *     Compliance tab's "is the control present".
   *   - `attribution` renders `GET /govern/inventory-gate/status` — which agents carry an
   *     `ava:use-case-id` tag, in three buckets.
   *
   * Both were already measured server-side and had NO renderer anywhere in the app, which
   * is why adding them is a decision about discoverability rather than about scope: a
   * measurement with no consumer is indistinguishable from one that was never taken.
   *
   * ADDED (16 -> 17), also to the ASSURANCE workspace, on 2026-10-26:
   *   - `account-posture` renders `GET /govern/trusted-advisor/summary` — 639 account
   *     checks from `support:DescribeTrustedAdvisorChecks`. It is here because deleting
   *     the unmounted `OpsOverview.tsx` orphaned the feed: that page was its SOLE
   *     renderer, so the deletion silently left 639 measured checks with no surface and
   *     `governTrustedAdvisorApi` with zero consumers. Same reasoning as the two above —
   *     a measurement with no consumer is indistinguishable from one never taken.
   *
   *     It was first placed on the EXECUTIVE workspace and moved here, because that
   *     workspace is sub-second-only and the endpoint is MEASURED at 6234 ms
   *     (frontend/sweep_api.results.json). Six times the 1.0s ceiling that already
   *     disqualified `sla`. Content fits assurance too: third-party evidence about the
   *     account, with no owner/severity/resolution-time to work from.
   *
   * ADDED (17 -> 18), to the new BUILDER workspace, on 2026-10-27:
   *   - `my-agents` renders `GET /govern/fleet/summary` + `GET /govern/fleet/exceptions` —
   *     the per-agent roster and the three inventory buckets. The hub's docblock previously
   *     recorded this workspace as deliberately unbuildable because "nothing writes the
   *     use-case tag", and that half of the claim was FALSE: `fleet/summary` reports
   *     `in_inventory: 30` of `inventory_measured: 38` with `use_case_resolution_measured:
   *     true` (measured 2026-10-27). The other half — invocation-level attribution is poor —
   *     is still true, and the view states it rather than implying per-agent traffic exists.
   *
   *     It is NOT on the executive workspace, by the same rule that moved `account-posture`
   *     off it: `fleet/exceptions` is prewarmed, but a cold cache key measured 4.30s / 5.69s
   *     / 6.10s and `fleet/summary` measured 4.365s on a TTL-120 miss. Same magnitude as the
   *     6234 ms that already disqualified `account-posture`.
   *
   * This number is asserted EXACTLY rather than as a floor so that quietly re-homing a
   * surface into or out of the hub has to come with a decision recorded here. Raising it
   * without writing down which view arrived is the thing the gate is for.
   */
  it('TABS is the single source of truth and has 18 entries', () => {
    expect(TABS.length).toBe(18);
    // Ids must be unique, or `?tab=` resolution matches the wrong panel.
    expect(new Set(TABS.map(t => t.id)).size).toBe(TABS.length);
    // The added views are named here, so the count and the decision cannot drift apart:
    // bumping the number alone would leave this failing.
    expect(TABS.map(t => t.id)).toContain('guardrail-efficacy');
    expect(TABS.map(t => t.id)).toContain('attribution');
    expect(TABS.map(t => t.id)).toContain('account-posture');
    expect(TABS.map(t => t.id)).toContain('my-agents');
    for (const added of ['guardrail-efficacy', 'attribution', 'account-posture'] as const) {
      expect(
        TABS.find(t => t.id === added)?.workspace,
        `${added} belongs in the assurance (regulator-evidence) workspace`,
      ).toBe('assurance');
    }
    // `my-agents` is the ONE view whose canonical home is the builder workspace. Asserted
    // separately from the three above, not folded into their loop: its expected value is
    // different, and a loop over four ids with one `.toBe('assurance')` would be a gate
    // that can only pass by being wrong.
    expect(
      TABS.find(t => t.id === 'my-agents')?.workspace,
      'my-agents is the builder workspace\'s own surface',
    ).toBe('builder');
  });

  it('every surface is mounted by exactly one workspace, and every workspace view is real', () => {
    // The two halves of the routing contract. Without the first, a view in `TABS` is
    // unreachable — present in the count, absent from every tab row. Without the second, a
    // workspace lists a view the hub cannot render, which is a blank panel.
    const mounted = WORKSPACES.flatMap(w => viewsOf(w.id));
    const ids = TABS.map(t => t.id);
    expect([...ids].sort(), 'a TABS entry no workspace mounts is unreachable')
      .toEqual([...new Set(mounted)].sort());
    for (const view of mounted) {
      expect(ids, `workspace view "${view}" is not in TABS`).toContain(view);
    }
  });

  it('a view\'s canonical workspace actually mounts it, so hubHref cannot 404 its own target', () => {
    // `hubHref` sends every deep link to `${workspace}?tab=${id}`. If a view's declared
    // canonical workspace did not mount it, the shell would bounce it straight back out and
    // the link would ping-pong.
    for (const t of TABS) {
      expect(viewsOf(t.workspace), `${t.id} claims ${t.workspace} but is not mounted there`)
        .toContain(t.id);
      expect(hubHref(t.id)).toBe(`/govern/operations/${t.workspace}?tab=${t.id}`);
    }
  });

  it('every workspace lands on a view it mounts', () => {
    // A default outside the workspace's own list would be re-routed away on arrival.
    for (const w of WORKSPACES) {
      expect(viewsOf(w.id), `${w.id} defaults to ${w.defaultView}, which it does not mount`)
        .toContain(w.defaultView);
    }
  });

  it('no file claims a hardcoded surface count', () => {
    for (const rel of [
      'components/GovernLanding.tsx',
      'components/govern/AiOpsZone.tsx',
      'components/govern/OperationsLanding.tsx',
    ]) {
      expect(code(rel), `${rel} still hardcodes a tab count`)
        .not.toMatch(/\b(15|16) (surfaces|tabs|AI Ops)/);
    }
  });

  it('GovernLanding derives the count from TABS (presence, paired with the absence above)', () => {
    const src = read('components/GovernLanding.tsx');
    /**
     * RE-POINTED 2026-12-10, and the move it follows is the point of this assertion rather
     * than a detour from it.
     *
     * This read `from './govern/OperationsLanding'`. The nav metadata now lives in
     * `./govern/operations/opsHubNav`, because importing a constant from OperationsLanding
     * dragged its 17 lazy children — ~70 files, ~300 rendered paragraphs — into the closure
     * of every surface that wanted a tab count. This file was one of the two importers that
     * caused it.
     *
     * The source path is asserted, not just the symbol, FOR THAT REASON: where the count is
     * imported from is the thing that was wrong, and a bare `AI_OPS_TABS` check would stay
     * green if someone pointed it back at the heavy module.
     */
    expect(src).toContain("import { TABS as AI_OPS_TABS } from './govern/operations/opsHubNav'");
    expect(src).not.toContain("from './govern/OperationsLanding'");
    expect(src).toContain('${AI_OPS_TABS.length} surfaces');
  });
});

describe('the executive workspace is held to its latency budget', () => {
  /**
   * Measured on the deployed stack, and the reason this gate exists as code rather than as a
   * comment: `capacity/quotas` 70.8s, `incidents` 43.6s, `fleet/agents` 34.3s,
   * `alerts/active` 27.5s, `fleet/status` 24.2s (and 14.9s on a re-hit). Promoting any of
   * them to a leadership surface makes the page strictly worse than the one it replaced.
   *
   * Threadpool saturation dominates latency here, so this is not only about the first paint:
   * a slow read anywhere in the workspace poisons every subsequent click in it.
   */
  const FORBIDDEN_ON_EXECUTIVE = ['capacity', 'incidents', 'fleet', 'alerts'] as const;

  /**
   * Barred from the executive workspace but NOT mounted by the operator one, so it cannot
   * join the list above — that list's companion gate requires every member to be reachable
   * from `operator`, and `my-agents` lives on `builder`.
   *
   * MEASURED 2026-10-27 (host curl, container resolving us-east-1 for the governed fleet):
   * `govern/fleet/exceptions?limit=100` answers in 0.023-0.051s on the prewarmed key but
   * 4.30s / 5.69s / 6.10s on a cold one, and `govern/fleet/summary` answered in 0.038s warm
   * and 4.365s on a TTL-120 miss. The executive ceiling is sub-second and 6234 ms already
   * disqualified `account-posture`; 6.10s is the same magnitude, and a prewarmed read is not
   * a sub-second read — it is a read that is usually fast.
   */
  const FORBIDDEN_ON_EXECUTIVE_ELSEWHERE = ['my-agents'] as const;

  it('mounts none of the measured-slow surfaces', () => {
    const views = viewsOf('executive');
    for (const slow of [...FORBIDDEN_ON_EXECUTIVE, ...FORBIDDEN_ON_EXECUTIVE_ELSEWHERE]) {
      expect(views, `${slow} reads a multi-second endpoint and must not be on the executive workspace`)
        .not.toContain(slow);
    }
  });

  it('still mounts the three sub-second surfaces (presence, paired with the absence above)', () => {
    // Without this, deleting the workspace entirely would pass the check above.
    expect(viewsOf('executive')).toEqual(['metrics', 'oncall', 'changes']);
  });

  it('the operator workspace is where the slow surfaces live, grouped by lifecycle', () => {
    const views = viewsOf('operator');
    for (const slow of FORBIDDEN_ON_EXECUTIVE) {
      expect(views, `${slow} has to be reachable somewhere`).toContain(slow);
    }
    const labels = WORKSPACES.find(w => w.id === 'operator')?.groups.map(g => g.label);
    expect(labels).toEqual(['Change', 'Run', 'Detect', 'Respond']);
  });

  it('the builder workspace is where my-agents lives, and it lands on its CHEAPEST read', () => {
    // Presence, paired with the absence above: without this, deleting `my-agents` outright
    // would satisfy the executive bar.
    const views = viewsOf('builder');
    expect(views, 'my-agents has to be reachable somewhere').toContain('my-agents');
    // The default is the cheapest read in the workspace, which is the rule every workspace
    // here obeys. `my-agents` is ~0.03s warm; `attribution` reads
    // `govern/inventory-gate/status`, MEASURED at 8.120s on 2026-10-27. Landing on the 8s
    // read would make this workspace the most expensive arrival in the hub.
    expect(
      WORKSPACES.find(w => w.id === 'builder')?.defaultView,
      'the builder workspace must land on my-agents (~0.03s warm), not attribution (8.12s)',
    ).toBe('my-agents');
    // And `attribution` is mounted here as a SECOND mount point without moving its
    // canonical home — the same pattern `oncall`/`changes` use for the executive workspace.
    expect(views).toContain('attribution');
    expect(TABS.find(t => t.id === 'attribution')?.workspace).toBe('assurance');
  });
});

describe('D14: the hub derives its view from the URL', () => {
  // The hub is TWO files since 2026-12-10: the nav registry moved to
  // `operations/opsHubNav.ts`, the renderer stayed here. Both are read so these assertions
  // keep their reach — the Trusted Advisor consumer check went red on the move, having found
  // an empty population rather than a missing consumer.
  const src = read('components/govern/OperationsLanding.tsx')
    + '\n' + read('components/govern/operations/opsHubNav.ts');
  const srcCode = code('components/govern/OperationsLanding.tsx')
    + '\n' + code('components/govern/operations/opsHubNav.ts');
  const euc = read('components/govern/EucLanding.tsx');

  /**
   * This gate used to require the opposite: a `useState` initializer PLUS a `[tabParam]`
   * effect to re-sync, which is the `ReportsLanding` pattern. The workspace split broke that
   * pattern and the breakage was silent, verified with Playwright:
   *
   *   /govern/operations/executive?tab=fleet redirects to the operator workspace, React
   *   reuses the same `OpsWorkspace` instance so the initializer never re-runs, and
   *   `tabParam` never changed so the effect never fires. Rendered: the executive default
   *   panel under an operator tab row with no tab highlighted, at a URL saying `?tab=fleet`.
   *
   * So the requirement is now the stronger one. There must be no second copy of the answer
   * that can disagree with the URL.
   */
  it('the active view is derived from ?tab=, not held in state', () => {
    expect(srcCode).toMatch(
      /const activeView: OpsView =\s*isOpsView\(tabParam\) && allowed\.includes\(tabParam\) \? tabParam : config\.defaultView/
    );
    // ABSENCE, paired with the presence above: no state and no effect may shadow the URL.
    expect(srcCode, 'the active view must not be stored in state').not.toMatch(/setActiveView/);
    expect(srcCode, 'no URL->state effect may re-introduce the stale-instance bug')
      .not.toMatch(/useState<OpsView>/);
  });

  it('reads ?tab= and falls back to the workspace default, never to a hardcoded id', () => {
    expect(src).toContain("searchParams.get('tab')");
    expect(srcCode).toContain('config.defaultView');
    // The old initializer hardcoded `: 'overview'`. A literal panel id in the fallback
    // position is what made one persona's page everyone's landing.
    expect(srcCode).not.toMatch(/\?\s*tabParam\s*:\s*'[a-z-]+'/);
  });

  it('the only writer of the active view is the URL', () => {
    expect(srcCode).toContain("setSearchParams({ tab: view }, { replace: true })");
  });

  it('a ?tab= belonging to another workspace is re-routed, not silently swallowed', () => {
    // `/govern/operations/executive?tab=fleet` must not quietly render Metrics. A URL that
    // names a specific panel either gets that panel or gets sent where it lives.
    expect(srcCode).toMatch(/if \(isOpsView\(tabParam\) && !allowed\.includes\(tabParam\)\)/);
    expect(srcCode).toContain('<Navigate to={hubHref(tabParam)} replace />');
  });

  it('keeps all 16 panels lazy, across the hub and the re-homed EUC page', () => {
    // The count is summed over BOTH files on purpose. Splitting Citizen Developer AI out to
    // its own route moved one `lazy()` out of the hub, and a per-file floor of 16 would
    // either fail for the wrong reason or have to be lowered — which would stop noticing an
    // eagerly-imported panel. 16 is the original number and it still holds: 15 panels in the
    // hub plus AgenticEndpoints on the EUC page. OpsOverview is the only panel that lost its
    // mount, and it is retired by design.
    const hubLazy = (src.match(/lazy\(/g) ?? []).length;
    const eucLazy = (euc.match(/lazy\(/g) ?? []).length;
    expect(eucLazy, 'the EUC page must not import AgenticEndpoints eagerly')
      .toBeGreaterThanOrEqual(1);
    expect(hubLazy + eucLazy).toBeGreaterThanOrEqual(16);
  });

  it('OpsOverview is DELETED, not merely unmounted', () => {
    // Paired with the lazy floor above: that gate proves 16 panels are still lazily mounted
    // somewhere, this one names the single deliberate removal. OpsOverview is the surface
    // that claimed "Real-time visibility for Ops, SRE, and GRC leadership" and issued ~55
    // requests on the hub's default path, which is what the persona split replaces.
    //
    // CHANGED 2026-10-26: this used to assert the file was still ON DISK
    // (`read(...).length > 1000`), because the D3/D4/D5 source gates below read it. That
    // left ~2,700 lines that nothing rendered, and its comments went on asserting things
    // about hook stubs that had already been fixed - dead code is also stale documentation
    // nobody has a reason to update. The file is now gone and the gates that inspected it
    // were migrated to the live surfaces they were really protecting (IncidentManagement,
    // SLACenter, useIncidents, client.ts).
    expect(code('components/govern/OperationsLanding.tsx')).not.toContain('operations/OpsOverview');
    // The barrel must not re-export a deleted module, or `npm run typecheck` is the only
    // thing standing between this and a broken build.
    expect(code('components/govern/operations/index.ts')).not.toContain("from './OpsOverview'");
    expect(exists('components/govern/operations/OpsOverview.tsx')).toBe(false);
  });

  it('the hub landing fetches nothing', () => {
    // The chooser exists to cost zero API calls: OpsOverview's ~55-call default made
    // `oncall/current`, a 0.04s endpoint, measure 42.5s inside that window. A data hook here
    // would put the cost straight back on every persona-neutral entry to the module.
    const chooser = code('components/govern/OperationsLanding.tsx')
      .split('export default function OperationsLanding')[1] ?? '';
    expect(chooser.length, 'the chooser component was not found to assert about')
      .toBeGreaterThan(500);
    expect(chooser).not.toMatch(/use[A-Z]\w*\(/);
    expect(chooser).not.toContain('fetch(');
  });
});

describe('Citizen Developer AI and agentic endpoints are no longer one URL', () => {
  const app = code('App.tsx');

  it('/govern/euc is a page, not a redirect into a hub tab', () => {
    expect(app).toMatch(/path="\/govern\/euc"[\s\S]{0,120}<EucLanding \/>/);
    expect(app).not.toContain('/govern/operations?tab=agentic-endpoints');
  });

  it('/govern/agentic-endpoints still resolves, as an alias to the one surface it renders', () => {
    // Kept working because links are in the wild. Retired as a NAME because "agentic
    // endpoints" reads as the agent fleet's invocable endpoints while the page is about the
    // workforce's laptops -- and there is no second surface to point it at: AgenticEndpoints
    // is the only component either route has ever rendered.
    expect(app).toMatch(/path="\/govern\/agentic-endpoints"[\s\S]{0,120}to="\/govern\/euc"/);
  });

  it('the component stays in the operations folder so the badge gate keeps scanning it', () => {
    // `test_ops_live_badges_are_wired` enumerates that directory with `readdirSync` and lists
    // AgenticEndpoints.tsx in ENFORCED_AT_ZERO (zero unwired badges tolerated). Moving the
    // file would drop it out of the scan and the enforcement would stop SILENTLY, because a
    // gate that reports on the files it finds treats an absent file as a pass.
    expect(read('components/govern/operations/AgenticEndpoints.tsx')).toContain('useEucInventory');
    const gate = read('tests/test_ops_live_badges_are_wired.test.ts');
    expect(gate, 'AgenticEndpoints must still be named by the badge gate')
      .toContain("'operations/AgenticEndpoints.tsx'");
  });

  it('the sidebar entry points at the real page (presence, paired with the absences above)', () => {
    const sidebar = code('components/Sidebar.tsx');
    expect(sidebar).toContain("{ to: '/govern/euc', label: 'Citizen Developer AI' }");
    expect(sidebar).toContain("subLink('/govern/euc', 'Citizen Developer AI'");
  });
});

describe('every legacy /govern ops redirect names a workspace that mounts its view', () => {
  const app = code('App.tsx');
  // The six redirects the module has to keep working, plus the hub alias. Each is checked
  // against the hub's OWN registry rather than against a copy of the mapping, so a redirect
  // and the workspace it points at cannot drift.
  const REDIRECTS: Array<[string, OpsView]> = [
    ['/govern/alerts', 'alerts'],
    ['/govern/sla', 'sla'],
    ['/govern/oncall', 'oncall'],
    ['/govern/runbooks', 'runbooks'],
    ['/govern/metrics', 'metrics'],
    ['/govern/investigations', 'investigations'],
  ];

  for (const [from, view] of REDIRECTS) {
    it(`${from} -> ${hubHref(view)}`, () => {
      const escaped = from.replace(/\//g, '\\/');
      const target = hubHref(view).replace(/\?/g, '\\?');
      expect(app, `${from} does not point at ${view}'s canonical workspace`)
        .toMatch(new RegExp(`path="${escaped}"[\\s\\S]{0,160}to="${target}"`));
    });
  }

  it('/govern/ai-ops still reaches the hub with no view selected', () => {
    expect(app).toMatch(/path="\/govern\/ai-ops"[\s\S]{0,120}to="\/govern\/operations"/);
  });

  it('all three workspace routes are mounted (presence, paired with the targets above)', () => {
    for (const w of WORKSPACES) {
      expect(app, `no route for the ${w.id} workspace`)
        .toMatch(new RegExp(`path="\\/govern\\/operations\\/${w.id}"`));
    }
  });
});

describe('the Command Center tiles derive their destinations from the hub', () => {
  const zone = code('components/govern/AiOpsZone.tsx');

  it('AiOpsZone asks the hub for a view\'s URL instead of templating ?tab=', () => {
    // Was `const tab = (t: string) => `${HUB}?tab=${t}``, which hardcoded both the path and
    // an untyped view id. Six tiles deep-link through it, so a view moving between
    // workspaces would have stranded all six silently.
    expect(zone).toContain('const tab = (t: OpsView) => hubHref(t)');
    expect(zone).not.toMatch(/\$\{HUB\}\?tab=/);
  });

  it('the hub chooser link is still the persona-neutral destination', () => {
    expect(zone).toContain("const HUB = '/govern/operations'");
  });
});

describe('D6: the hub links to the real kill switch instead of a dead button', () => {
  const hub = read('components/govern/OperationsLanding.tsx');
  const hubCode = code('components/govern/OperationsLanding.tsx');
  const controls = read('components/govern/EmergencyControls.tsx');

  it('the disabled Emergency Stop is gone', () => {
    expect(hubCode).not.toContain('Emergency stop is a planned control and is not yet wired to a backend');
    expect(hubCode).not.toContain('Emergency Stop');
    // The button itself, not just its tooltip: a `disabled` attribute must not survive here.
    expect(hubCode).not.toMatch(/disabled[\s\S]{0,120}Emergency/);
  });

  it('a link to the real control is present (paired with the absence above)', () => {
    expect(hub).toContain('/govern/fleet#fleet-emergency-controls');
    expect(hub).toContain('Kill Switch');
  });

  it('the link target exists, and the anchor is exported so the two cannot drift', () => {
    expect(controls).toContain("export const EMERGENCY_CONTROLS_ANCHOR = 'fleet-emergency-controls'");
    expect(controls).toContain('id={EMERGENCY_CONTROLS_ANCHOR}');
    // A bare hash cannot reach a panel that mounts behind an async gate.
    expect(controls).toContain('scrollIntoView');
  });

  it('the kill-switch panel no longer claims other agents are untouched', () => {
    const panel = code('components/govern/AgentKillSwitchPanel.tsx');
    expect(panel).not.toContain('Other agents are untouched');
    // Paired presence: the shared-role blast radius is stated instead.
    expect(panel).toContain('Execution roles are shared');
  });
});

describe('D1: no raw transport exception reaches the Alert Center', () => {
  const src = read('components/govern/operations/AlertCenter.tsx');

  it('the verbatim error render is gone', () => {
    expect(code('components/govern/operations/AlertCenter.tsx'))
      .not.toContain('{alertsError || rulesError}');
  });

  it('the classified message is rendered instead (paired presence)', () => {
    expect(src).toContain("describeReadFailure(alertsError, 'The CloudWatch alarm read')");
    expect(src).toContain("describeReadFailure(rulesError, 'The alert rules read')");
    expect(src).toContain('(alertsFailure ?? rulesFailure)?.message');
  });

  it('the page no longer gates everything on the OR of both reads', () => {
    expect(code('components/govern/operations/AlertCenter.tsx'))
      .not.toContain('const loading = alertsLoading || rulesLoading');
    // Paired presence: the spinner now needs NEITHER read to have settled.
    expect(src).toContain('const nothingSettled = !alertsSettled && !rulesSettled');
    expect(src).toContain('{nothingSettled && (');
  });

  it('the rule-store label names the timeout instead of saying "Unavailable"', () => {
    expect(src).toContain("if (failureKind === 'client-timeout') return 'Read exceeded AVA");
  });

  it('an unmeasured rule count renders as an em dash, and a measured zero as 0', () => {
    // `value` is gated on `rulesSettled`, NOT on `totalRules > 0` — so a measured zero
    // still prints "0" while an in-flight read prints the em dash.
    expect(src).toContain('value={rulesSettled ? stats.totalRules.toString() : NOT_MEASURED}');
  });
});

describe('D2: a slow-but-successful quota read is not discarded', () => {
  const src = read('components/govern/operations/CapacityPlanning.tsx');

  it('the error-swallowing catch is gone', () => {
    const c = code('components/govern/operations/CapacityPlanning.tsx');
    expect(c).not.toContain('governCapacityApi.quotas().catch(() => null)');
    expect(c).not.toContain('governCapacityApi.alerts().catch(() => null)');
  });

  it('the read is settled with its failure kept (paired presence)', () => {
    expect(src).toContain("settleRead(governCapacityApi.quotas(), 'The AWS Service Quotas read')");
  });

  it('a client timeout is retried once against the warmed server cache', () => {
    expect(src).toContain("quotas.failure.kind === 'client-timeout'");
    expect(src).toContain('warmed backend cache');
  });

  it('only a client timeout is retried — a 403/404/500 cached nothing', () => {
    // A blind retry would double the cost of every real failure.
    expect(src).toMatch(/if \(!quotas\.ok && quotas\.failure\.kind === 'client-timeout'\)/);
  });

  it('the demo fallback names the cause instead of looking like a measurement', () => {
    expect(src).toContain('Service Quotas was not measured');
    expect(src).toContain('hardcoded');
  });

  it('the user decision is NOT pre-empted: the timeout is unchanged and QUOTA_METRICS survives', () => {
    expect(src).toContain('QUOTA_METRICS');
    // No per-call timeout override was introduced anywhere in this file.
    expect(src).not.toMatch(/timeout:\s*\d/);
  });
});

describe('D12: a null usage percent does not render a bare unit', () => {
  const src = read('components/govern/operations/CapacityPlanning.tsx');

  it("the `?? '—'}%` form is gone", () => {
    expect(code('components/govern/operations/CapacityPlanning.tsx')).not.toContain("?? '—'}%");
  });

  it('the unit is inside the null guard (paired presence)', () => {
    expect(src).toContain("return pct === null ? '' : ` (${pct}%)`;");
  });
});

describe('D3: Active Incidents counts the same population as the Incidents tab', () => {
  /**
   * MIGRATED 2026-10-26. These three assertions used to read `OpsOverview.tsx`, which is
   * now deleted. Two of them were about markup only that file had, so they are gone with
   * it; a gate on a surface nobody renders protects nothing.
   *
   * What survives is the half that was never really about OpsOverview: the PREDICATE. The
   * defect D3 names is counting a different population than the label claims - reporting
   * a response `total` (every incident, paginated) under the word "Active". That defect is
   * still reachable on every live surface that counts incidents, so the predicate itself
   * is what has to stay pinned, and it has three independent consumers that must agree.
   */
  it("the open-incident predicate is `status !== 'Resolved'` in every consumer", () => {
    // The source of truth, on the live Incidents tab.
    expect(read('components/govern/operations/useIncidents.ts')).toContain("i.status !== 'Resolved'");
    // auditMetrics derives its own open count and documents that it copies this predicate;
    // if the two ever disagree, the Audit panel and the Incidents tab report different
    // numbers for the same word.
    expect(read('components/govern/metrics/auditMetrics.ts')).toContain("status !== 'Resolved'");
  });

  it('a count that may be a paginated floor still says so', () => {
    // The disclosure half of D3, re-pointed at a surface that renders. `total` from the
    // response is a ceiling the page may not have fetched all of, and presenting it as a
    // measured count is the original defect.
    const mgmt = read('components/govern/operations/IncidentManagement.tsx');
    expect(mgmt).toMatch(/floor|of \{?total/i);
  });
});

describe('D5: no reassuring SLA verdict from absence', () => {
  /**
   * MIGRATED 2026-10-26, for the same reason as D3: every assertion here read
   * `OpsOverview.tsx`, which is deleted. The fabricated constants these gates were built
   * to keep out (`percentage: 98.7`, `breachesThisMonth: 3`) died with the file, so
   * asserting their absence from a file that does not exist is not a gate.
   *
   * The DEFECT, though, is live: an unevaluated SLA must not render as a reassuring
   * verdict. `SLACenter.tsx` is the surface that now carries that risk, and the assertions
   * below are pinned to it. Note the `typeof x !== 'number'` form is load-bearing and is
   * NOT interchangeable with a truthiness check - a measured 0% compliance is a real,
   * alarming measurement and must survive, while `!x` would silently reclassify it as
   * unmeasured and render it grey.
   */
  const sla = read('components/govern/operations/SLACenter.tsx');

  it('an unmeasured value renders NOT_MEASURED, not a number', () => {
    expect(sla).toContain('NOT_MEASURED');
    // The null test must be type-based so a measured zero is not swallowed.
    expect(sla).toContain("typeof current !== 'number'");
  });

  it('a measured zero is not treated as absence', () => {
    // Guards the inverse error: `!current` or `current || '—'` would turn a real 0 into
    // "not measured". Neither form may appear against this value.
    expect(sla).not.toContain("current || '");
    expect(sla).not.toContain('!current ?');
  });

  it('it states defined-vs-evaluatable rather than implying zero targets', () => {
    // `targets_defined > 0` with `total === 0` means the targets exist and cannot be
    // measured - the single most misreadable pair on the SLA response.
    expect(sla).toContain('evaluatable');
  });
});

describe('D4: a seeded row is not badged as live data', () => {
  it('the incident badges bind to row provenance, not the store flag', () => {
    // The two OpsOverview assertions that stood here went with the deleted file
    // (2026-10-26). IncidentManagement is the surface that still renders these badges, and
    // the binding is the point: `badgeLive` is computed per ROW from whether that row is a
    // seeded demo record, so a store that answers `live: true` cannot badge a seeded
    // incident as measured data.
    const mgmt = read('components/govern/operations/IncidentManagement.tsx');
    expect(mgmt).toContain('live={provenance.badgeLive}');
    expect(mgmt).toContain('live={headerProvenance.badgeLive}');
    // Paired presence: the provenance helper must still derive from the row's own tags, or
    // the two assertions above could be satisfied by a constant.
    expect(read('components/govern/operations/incidentProvenance.ts')).toContain('badgeLive');
  });

  it('the demo nature is a rendered chip, not a title substring', () => {
    const mgmt = read('components/govern/operations/IncidentManagement.tsx');
    expect(mgmt).toContain('isSeededIncident(incident)');
    expect(mgmt).toContain('Seeded demo incident');
    expect(mgmt).toContain('displayIncidentTitle(incident)');
  });

  it('the wire tags are forwarded so nothing parses the display text', () => {
    const client = read('api/client.ts');
    expect(client).toContain('tags: wire.tags ?? []');
  });

  it('seeded rows still count toward reachability but not toward measurement', () => {
    // Re-pointed off the deleted OpsOverview (2026-10-26). The distinction this protects:
    // a seeded demo row PROVES the store is reachable (we read it back) while proving
    // nothing about the estate, so reachability binds to the store's flag and the
    // measured/Live badge binds to row provenance. Collapsing the two in either direction
    // is the defect - badging seeded data Live, or reporting the store unreachable because
    // everything in it is seeded.
    /**
     * REWRITTEN 2026-11-05 — THE PREVIOUS VERSION OF THIS TEST WAS UNFAILABLE.
     *
     * It read the RAW source (the `read` helper, not `code`) and asserted
     * `toContain('reachable')`. The word `reachable` appears NOWHERE in this module's
     * code — only twice in its docblock, at lines 12 and 118. The identifiers are `isLive`
     * and `badgeLive`. So the assertion was bound entirely to comment prose, and found by
     * an audit rather than by inspection. Both directions were mutation-measured:
     *
     *   · THE NAMED DEFECT LEFT IT GREEN. `const badgeLive = isLive && seeded === 0`
     *     changed to `const badgeLive = isLive` — exactly the "badging seeded data Live"
     *     collapse the comment above describes — passed 84/84.
     *   · PROSE ALONE TURNED IT RED. Changing two docblock words (`reachable` ->
     *     `contactable`) with zero executable bytes touched failed this line.
     *
     * The fix asserts the WHOLE expression over comment-stripped source, so it is bound to
     * the conjunction that actually encodes the distinction. Verified to go red under the
     * first mutation above.
     */
    const prov = code('components/govern/operations/incidentProvenance.ts');
    expect(prov).toContain('const badgeLive = isLive && seeded === 0');
    // Reachability stays bound to the STORE's flag, which is the other half of the pair:
    // the seeded count must not be allowed to make the store look unreachable.
    expect(prov).toContain('isLive');
    expect(prov).not.toContain('const badgeLive = isLive;');
  });
});

describe('D8: AVA runbooks are separated from the AWS catalog', () => {
  it("owner === 'Amazon' is the discriminator, with a prefix fallback", () => {
    expect(isAwsOwnedSsmDoc({ owner: 'Amazon', name: 'AWS-RunShellScript' })).toBe(true);
    expect(isAwsOwnedSsmDoc({ owner: '************', name: 'Ava-RestartAgent' })).toBe(false);
    // A STATED owner always wins over the name, so a doc of ours named AWS-* stays ours.
    expect(isAwsOwnedSsmDoc({ owner: '************', name: 'AWS-RunShellScript' })).toBe(false);
    // Fallback only when the field is absent (an older backend).
    expect(isAwsOwnedSsmDoc({ owner: null, name: 'AWSSupport-TroubleshootSSH' })).toBe(true);
    expect(isAwsOwnedSsmDoc({ owner: undefined, name: 'Ava-RestartAgent' })).toBe(false);
  });

  it('the tiles and the list count our documents, not the AWS library', () => {
    const src = read('components/govern/operations/RunbookCenter.tsx');
    expect(src).toContain('label="Our SSM Documents"');
    expect(src).toContain('value={catalog.live ? ownSsmDocs.length : UNMEASURED}');
    expect(src).toContain('{shownDocs.map(');
    expect(code('components/govern/operations/RunbookCenter.tsx'))
      .not.toContain('{catalog.runbooks.map(');
    // Paired: the AWS count is still shown, so the number visibly moved rather than vanished.
    expect(src).toContain('AWS-owned, listed separately');
  });
});

describe('D11: alarm age is surfaced, and an unknown age is not "now"', () => {
  const alerts = read('components/govern/operations/AlertCenter.tsx');
  const hook = read('components/govern/operations/useAlerts.ts');

  it('an alarm with no transition time is no longer stamped with the current time', () => {
    expect(code('components/govern/operations/useAlerts.ts'))
      .not.toContain("firedAt: a.state_updated ? asUtcIso(a.state_updated) : new Date().toISOString()");
    expect(hook).toContain('firedAt: a.state_updated ? asUtcIso(a.state_updated) : undefined');
  });

  it('staleness is tri-state, so unknown never reads as recent (paired presence)', () => {
    expect(alerts).toContain('function alertIsStale(iso: string | undefined): boolean | null');
    expect(alerts).toContain("alertIsStale(alert.firedAt) === true");
    expect(alerts).toContain("alertIsStale(alert.firedAt) === null");
  });

  it('the active-alert tile reports the stale and unknown-age buckets', () => {
    expect(alerts).toContain('staleAlerts');
    expect(alerts).toContain('unknownAgeAlerts');
    expect(alerts).toContain('age unknown');
  });
});

describe('framework id drift', () => {
  it('FrameworkReportsModule uses the catalog spellings', () => {
    const src = read('components/govern/operations/FrameworkReportsModule.tsx');
    expect(src).toContain("id: 'sr26-2'");
    expect(src).toContain("id: 'cri-fs-ai-rmf'");
    // The drifted parent ids are gone. (`sr-26-2-1.1` child ids are untouched and are not
    // joined against anything — see the note in that file.)
    const c = code('components/govern/operations/FrameworkReportsModule.tsx');
    expect(c).not.toMatch(/^\s*id: 'sr-26-2',$/m);
    expect(c).not.toMatch(/^\s*id: 'cri-fs-ai',$/m);
  });

  it('the catalog itself still holds those ids, so the join target is real', () => {
    const mock = read('components/govern/mockData.ts');
    expect(mock).toContain("'sr26-2'");
    expect(mock).toContain("'cri-fs-ai-rmf'");
  });
});

// ═══════════════════════════════════════════════════════════════════════════════
// D14: AI Ops demo-readiness pass, 2026-10-26
//
// Each gate pins a defect FOUND IN THIS CODE, not a hypothetical. The recurring shape is
// a comment that was true when written, became false when the backend gained a
// capability, and then went on being cited as the reason not to use it.
// ═══════════════════════════════════════════════════════════════════════════════

describe('D14: no fabricated alert or silence rows survive a failed read', () => {
  const alerts = read('components/govern/operations/useAlerts.ts');
  const alertsCode = code('components/govern/operations/useAlerts.ts');

  it('the fabricated alert and silence constants are gone', () => {
    // These were served on BOTH a non-live payload and a transport error, so a backend
    // hiccup during a demo filled the Alert Center with invented SEV-criticals about an
    // agent that does not exist in this estate. `code()` strips comments, so the
    // post-mortem note that NAMES them does not satisfy this.
    expect(alertsCode).not.toContain('MOCK_ACTIVE_ALERTS');
    expect(alertsCode).not.toContain('MOCK_SILENCES');
    // The specific fabricated content, so a differently-named revival is still caught.
    expect(alertsCode).not.toContain('Trading Assistant');
    expect(alertsCode).not.toContain('agent-trading');
  });

  it('a read failure is distinguishable from a measured zero', () => {
    // The whole point: `alerts: []` alone cannot tell "CloudWatch says nothing is firing"
    // from "we never found out". Paired presence - the type AND both arms must exist.
    //
    // THESE ASSERTIONS WERE STRENGTHENED after a mutation run found them unfailable.
    // `toContain('AlertsAbsence')` stayed green when the interface was renamed, because
    // the bare string also appears in every field that REFERENCES the type; likewise
    // `toContain("'read-failed'")` was satisfied by the `source` ternary that reads the
    // discriminant, so deleting the arm that SETS it changed nothing. A gate matching a
    // type reference instead of its declaration cannot notice the declaration leaving.
    // Both now assert the structural form, so the mutation has nowhere else to pass.
    // Anchored with a trailing `\s*{`, not `toContain`. A second mutation run showed
    // `toContain('export interface AlertsAbsence')` is ALSO unfailable: it matches
    // `export interface AlertsAbsence2`, so renaming the type to anything with that
    // prefix kept the gate green. Prefix matching is the recurring weakness in
    // source-scanning gates - two of the three I wrote had it.
    expect(alertsCode).toMatch(/export interface AlertsAbsence\s*\{/);
    // The ASSIGNMENTS, not merely the literals: these are what classify a given read.
    expect(alertsCode).toContain("reason: 'read-failed'");
    expect(alertsCode).toContain("reason: 'not-live'");
    // Both hooks must classify, not just one - the silences hook had the same defect.
    expect(alertsCode.match(/reason: 'read-failed'/g)?.length ?? 0).toBeGreaterThanOrEqual(2);
    expect(alertsCode.match(/reason: 'not-live'/g)?.length ?? 0).toBeGreaterThanOrEqual(2);
    // settleRead classifies the rejection instead of collapsing it to a boolean.
    expect(alertsCode).toContain('settleRead');
  });

  it('the non-live arm no longer claims to be showing mock data', () => {
    // Saying "Mock data" over an EMPTY list is a new falsehood in the other direction: it
    // asserts fabricated rows are present when none are, and badges a read FAILURE as a
    // demo.
    expect(alertsCode).not.toContain("'Mock data'");
  });

  it('an unmeasured silence count is null, never a number', () => {
    // `activeCount` was a plain `number` assigned from MOCK_SILENCES.filter(...).length -
    // a fabricated integer a surface could render as "2 silences in force" having
    // measured nothing. A silence SUPPRESSES alerting, so the fabrication told an
    // operator alarms were being withheld when they were not.
    expect(alerts).toContain('activeCount: number | null');
    // And the consumer must not re-default it: `?? 0` would restore the original defect.
    const ac = code('components/govern/operations/AlertCenter.tsx');
    expect(ac).not.toContain('activeSilences ?? 0');
    expect(ac).not.toContain('activeSilences || 0');
    // The null case is a STATED branch, not an accident of `null > 0` being false.
    expect(ac).toContain('stats.activeSilences !== null');
  });

  it('the empty state does not assert an absence of alarms it never measured', () => {
    // "No CloudWatch alarm is in ALARM state" is a finding. Printing it when the read
    // failed states the reassuring half of exactly what was not established.
    expect(read('components/govern/operations/AlertCenter.tsx'))
      .toContain('Firing alarms could not be determined.');
  });
});

describe('D14: the two dead stub hooks are deleted, not left hardcoding failure', () => {
  const live = code('components/govern/operations/useOpsLiveData.ts');

  it('both stubs are gone from useOpsLiveData', () => {
    // useChangeMutations hardcoded `async () => false` for approve/reject/rollback while
    // PATCH /api/v1/govern/operations/changes/{change_id} performs all of them, and its
    // comment told the next author the route did not exist. Zero importers either way:
    // the barrel exports the LIVE copy from ./useOperationsApi.
    expect(live).not.toContain('export function useChangeMutations');
    expect(live).not.toContain('export function useRunbookMutations');
    // The default-export list must not name a deleted symbol, or the module throws at
    // import time rather than merely failing a type check.
    expect(live).not.toMatch(/^\s*useChangeMutations,\s*$/m);
    expect(live).not.toMatch(/^\s*useRunbookMutations,\s*$/m);
  });

  it('the live change-approval hook still exists and is what the barrel exports', () => {
    // Paired presence, so the gate above cannot be satisfied by deleting the capability.
    expect(code('components/govern/operations/useOperationsApi.ts'))
      .toContain('export function useChangeMutations');
    expect(code('components/govern/operations/index.ts')).toContain('useChangeMutations');
  });

  it('runbook execution absence is stated on the SURFACE, not only in a hook', () => {
    // Why deleting the runbook stub lost nothing: an uncalled hook returning null/false
    // informs no user. RunbookCenter says it where it is visible.
    const rb = read('components/govern/operations/RunbookCenter.tsx');
    expect(rb).toContain('This build does not issue SendCommand or StartAutomationExecution.');
  });
});

describe('D14: the Article 73 reported tag has a WRITER', () => {
  /**
   * `article73Clock`'s stop-the-clock branch, `ART_73_REPORTED_TAG`, and the both-arms
   * test in `test_eu_ai_act_article_73.test.ts` all existed and all passed. None of that
   * mattered, because NOTHING IN THE PRODUCT COULD SET THE TAG - `tags` was absent from
   * both incident-update request types, so the one field that stops the countdown had no
   * write path. The false-overdue the branch was built to prevent stayed fully reachable:
   * an incident filed on day 3 of a 15-day period reads "overdue" from day 16.
   *
   * A guarded behaviour with no writer is the subtlest version of the problem this suite
   * exists for - the tests are green and the defect ships.
   */
  const mgmt = code('components/govern/operations/IncidentManagement.tsx');

  it('tags are writable through both request types', () => {
    // The two halves of the path. Either one missing and the tag cannot be set.
    const client = code('api/client.ts');
    expect(client).toMatch(/export interface UpdateIncidentRequest \{[\s\S]*?tags\?: string\[\][\s\S]*?\}/);
    expect(client).toMatch(/export interface IncidentUpdateRequest \{[\s\S]*?tags\?: string\[\][\s\S]*?\}/);
    // And the client must actually put them on the wire, not just accept them.
    expect(client).toContain('if (data.tags !== undefined) body.tags = data.tags;');
    // The hook must forward them too - it maps camelCase to snake_case field by field, so
    // an unlisted field is silently dropped.
    //
    // SCOPED TO updateIncident, not the whole file. A mutation run showed the unscoped
    // `toContain('tags: req.tags')` is unfailable: the string occurs THREE times in that
    // file (twice in `createIncident`, once in `updateIncident`), so deleting the
    // update-path forwarding left the gate green on createIncident's copies. The same
    // over-broad-match weakness as the AlertsAbsence and governTrustedAdvisorApi gates -
    // it is the dominant failure mode of source scanning, and only mutation finds it.
    const hook = code('components/govern/operations/useIncidents.ts');
    const updateBody = (() => {
      const after = hook.split('const updateIncident = useCallback')[1] ?? '';
      const next = after.indexOf('const addTimelineEvent');
      return next === -1 ? after : after.slice(0, next);
    })();
    expect(updateBody.length, 'updateIncident body not found').toBeGreaterThan(200);
    expect(updateBody).toContain('tags: req.tags');
  });

  it('the writer sets the tag from the shared constant, not a literal', () => {
    // A hand-typed copy that drifted one character would set a tag `article73Clock` does
    // not recognise, and fail SILENTLY with the countdown still running.
    expect(mgmt).toContain('ART_73_REPORTED_TAG');
    expect(mgmt).not.toContain("'eu-ai-act-73-reported'");
    // It must APPEND to the existing tags. The backend replaces the array wholesale, so
    // sending the tag alone erases the limb tag the clock is computed from and the
    // AVA-DEMO-SEED marker teardown keys on.
    expect(mgmt).toContain('[...existing, ART_73_REPORTED_TAG]');
  });

  /**
   * The handler body ONLY, bounded at the next handler declaration.
   *
   * A fixed-width slice does not work here and the first version of these gates was wrong
   * because of it: a 2600-character window ran past this handler into
   * `handleCreateIncident`, which legitimately mentions `severity`, so the gate failed on
   * code it was not about. An over-wide window makes a gate assert over its neighbours.
   */
  const art73Handler = (() => {
    const after = mgmt.split('const handleRecordArticle73Reported')[1] ?? '';
    const next = after.indexOf('const handle');
    return next === -1 ? after : after.slice(0, next);
  })();

  it('no filing date is fabricated', () => {
    // The field is optional and null when blank. A `defaultValue` of today, or a
    // `new Date()` in this handler, would make an assumed date indistinguishable from an
    // observed one - the same defect that made MTTD permanently unmeasurable for the six
    // pre-existing incidents.
    expect(mgmt).toContain('reportedOn: string | null');
    expect(mgmt).toContain('Filing date NOT recorded');
    expect(art73Handler.length, 'handler not found to assert over').toBeGreaterThan(400);
    // The handler must not mint a timestamp.
    expect(art73Handler).not.toContain('new Date()');
    expect(art73Handler).not.toContain('toISOString()');
    expect(art73Handler).not.toContain('Date.now()');
  });

  it('severity is never read as the Art. 3(49) serious-incident test', () => {
    // The limb is a RECORDED determination, not an inference from Critical/High/Medium/Low.
    expect(art73Handler).not.toContain('severity');
  });

  it('no statutory day count is restated in this file', () => {
    // 2 / 10 / 15 come from ART_73_DEADLINES only. The Audit agent just removed a local
    // shadowing copy from IncidentPlaybooks.tsx that carried a 14-day follow-up deadline
    // which does not exist in the Regulation at all.
    expect(mgmt).toContain('ART_73_DEADLINES');
    expect(mgmt).not.toMatch(/days:\s*(2|10|15)\b/);
  });
});

describe('D14: every live API surface in client.ts has a consumer', () => {
  /**
   * THE REGRESSION THIS EXISTS TO PREVENT, which actually happened on 2026-10-26.
   *
   * Deleting `OpsOverview.tsx` was correct - it was unmounted dead code. But it was also
   * the SOLE renderer of the Trusted Advisor feed, so the deletion silently orphaned
   * `governTrustedAdvisorApi` and left 639 genuinely measured account checks
   * (`support:DescribeTrustedAdvisorChecks`) with no surface anywhere in the product,
   * 24 hours before a demo. Nothing failed: no type error, no test, no lint. An orphaned
   * API client is invisible to every gate the repo had.
   *
   * A measured capability with no consumer is the most expensive kind of dead code,
   * because the work to obtain the number has already been paid for.
   */
  // The nav file FIRST, then the renderer. This gate asserts the view is mounted in a
  // workspace's `views: [...]`, which lives in the WORKSPACES registry — that moved to
  // `operations/opsHubNav.ts` on 2026-12-10 while the renderer stayed. Reading only the
  // renderer is what made this go red: the population was empty, not the mounting missing.
  // Nav-first because an anchor-slicing sibling in this file needs the registry to precede
  // the re-export list that repeats its symbol names.
  const landing = code('components/govern/operations/opsHubNav.ts')
    + '\n' + code('components/govern/OperationsLanding.tsx');

  it('Trusted Advisor is rendered somewhere, not just defined in the client', () => {
    // The component exists...
    expect(exists('components/govern/operations/TrustedAdvisorPosture.tsx')).toBe(true);
    // ...it actually CALLS the API (paired presence - an empty shell would satisfy the
    // file-exists check above).
    //
    // Must match the invocation, not the identifier: a third mutation run showed
    // `toContain('governTrustedAdvisorApi')` is satisfied by the IMPORT line, so gutting
    // the call and leaving the import kept the gate green. `[\s\S]*?` spans the line
    // break, because the call is formatted across two lines.
    expect(code('components/govern/operations/TrustedAdvisorPosture.tsx'))
      .toMatch(/governTrustedAdvisorApi[\s\S]*?\.summary\(\)/);
    // ...and it is MOUNTED. This is the assertion that the original defect would have
    // failed: the component can exist and still render nowhere.
    expect(landing).toContain('TrustedAdvisorPosture');
    expect(landing).toContain("case 'account-posture'");
    // Reachable from a persona workspace, not merely present in the switch.
    expect(landing).toMatch(/views: \[[^\]]*'account-posture'/);
  });

  it('it earns a Live badge, because the data is genuinely measured', () => {
    // Real AWS data from a real API read - so this is one of the few places a
    // LiveDataBadge is CORRECT. The honesty requirement here is the inverse of the usual
    // one: under-badging measured data is also a misrepresentation.
    const ta = code('components/govern/operations/TrustedAdvisorPosture.tsx');
    expect(ta).toContain('LiveDataBadge');
    // And `live` must gate the counts, because every degrade path on this endpoint
    // returns the same shape with all counts at their 0 default - rendering them would
    // turn "AWS will not let us look" into "639 checks, all clear".
    expect(ta).toContain('if (!live)');
  });

  it('the four status buckets are kept distinct', () => {
    // `not_available` is over a third of the population on this account. Folding it into
    // OK would convert "unevaluated" into "passing"; dropping it would shrink the estate
    // below its real total.
    const ta = code('components/govern/operations/TrustedAdvisorPosture.tsx');
    expect(ta).toContain('not_available');
    // `resolved` SUMMED, never `total - not_available`, so an unnamed status cannot be
    // absorbed into a denominator.
    expect(ta).toContain('data.ok + data.warning + data.error');
  });
});

describe('D14: measured SLA values reach the DOM instead of being discarded', () => {
  const sla = code('components/govern/operations/useSLAData.ts');

  it('mapSLAs no longer pins every row to null compliance', () => {
    // `GET /sla` returns ONLY rows it evaluated, so every row carries a real CloudWatch
    // measurement. mapSLAs hardcoded `overallCompliance: null` and `metrics: []` for all
    // of them, citing a backend that "returns None for every metric type" - true when
    // written, false since three evaluators landed. The measurement arrived and was
    // dropped, after which SLACenter rendered "metric definition is not in the compliance
    // response".
    //
    // THE ASSERTION MOVED FIELD ON 2026-11-24 AND THE PROPERTY DID NOT. This pinned
    // `overallCompliance: measured`, which did carry the measurement to the DOM -- and put
    // it in a field every consumer formatted with a `%` suffix, so a 201,826.9ms p99
    // rendered as "201826.90%" and the header averaged three millisecond values into
    // "98147.13%". The measurement now travels on `measuredValue` with its unit, and
    // `overallCompliance` is restricted to availability, the one type where the number
    // genuinely is a percentage. What this test defends is unchanged: the value must not be
    // discarded.
    expect(sla).toContain('measuredValue: measured');
    // And it must NOT go back to being read as a percent for every type.
    expect(sla).toMatch(/=== 'availability' \? measured : null/);
  });

  it('a measured zero survives and a NaN does not become one', () => {
    // 0 is a legitimate measured error_rate AND a legitimate (bad) throughput, so the
    // test is on the type, not on truthiness. `?? null` would pass NaN through;
    // `|| null` would convert a real 0 into "not measured".
    expect(sla).toContain("typeof c.current_value === 'number'");
    expect(sla).toContain('Number.isFinite(c.current_value)');
    expect(sla).not.toContain('c.current_value || null');
  });

  it('the measurement precision fields are mapped, not dropped', () => {
    // CLASS 3 OF THIS MODULE'S OWN HONESTY TAXONOMY is "a backend field the TS interface
    // drops". SLACompliance gained sample_size / finest_resolvable_pct / precision_note on
    // 2026-11-23, and adding them to the backend without mirroring them here would have
    // created exactly that defect in the same change that fixed a different one.
    expect(sla).toContain('sampleSize');
    expect(sla).toContain('finestResolvablePct');
    expect(sla).toContain('precisionNote');

    // Read with the type-and-finiteness test, not `?? null`, for the same reason
    // current_value is: `?? null` passes a NaN straight through.
    expect(sla).toContain("typeof c.sample_size === 'number'");
    expect(sla).toContain('Number.isFinite(c.sample_size)');

    // A 0 sample must become null. The backend never publishes a ratio over zero
    // invocations - it reports that unevaluated - so a 0 arriving here is a contradiction,
    // and rendering "n=0" beside a percentage would assert a measurement over nothing.
    expect(sla).toContain('c.sample_size > 0');
  });

  it('the precision caveat renders on the note, not on a locally derived threshold', () => {
    // The backend sets precision_note ONLY when the target is tighter than the sample can
    // express. Re-deriving that condition in the client would put a warning on every row -
    // and a caveat that is always present is one readers learn to skip, which costs more
    // than it saves. So the render must key off the note's presence.
    const center = code('components/govern/operations/SLACenter.tsx');
    expect(center).toContain('sla.precisionNote');
    // The denominator itself is shown whenever one arrives, independent of the caveat,
    // because a ratio is only as fine as its sample.
    expect(center).toMatch(/sla\.sampleSize !== null/);
    // Heroicons via the Icon component, never an emoji.
    expect(center).toContain('name="exclamation-triangle"');
    // And no locally invented threshold: the client must not decide what "too tight" is.
    expect(center).not.toMatch(/sampleSize\s*<\s*\d/);
    expect(center).not.toMatch(/finestResolvablePct\s*>\s*\d/);
  });

  it('the client does not refuse an availability SLA', () => {
    // REGRESSION GATE, and the regression was a guard that went stale rather than a typo.
    // useSLAData used to throw for every availability target - "this system has no
    // evaluator for the availability metric type. It would forward fleet health, which is
    // currently unmeasured" - which was TRUE when written. The backend implemented
    // availability on 2026-11-23 as (Invocations - SystemErrors) / Invocations, and the
    // client-side copy of that limitation then became a refusal of a working feature: the
    // request was rejected in the browser and never sent.
    //
    // Asserted over `code(...)`, so the comment in the source explaining the removal -
    // which necessarily quotes the old message - cannot satisfy the check.
    expect(sla).not.toMatch(/metricType === 'availability'/);
    expect(sla).not.toContain('no evaluator for the');
    // The type must still be reachable from the inference, or the create path is dead by a
    // different route.
    expect(sla).toMatch(/availability\|uptime/);
  });

  it('an unrecognised metric name is refused, not defaulted to availability', () => {
    // The old fall-through returned 'availability' and an unmatched name was routed there.
    // At the time that was the one type with no evaluator, so it was guaranteed never to
    // report; ALL FOUR are evaluated now, but the fall-through must still return null for
    // a reason that never depended on that - "Queue depth" is not an availability target,
    // and relabelling it measures the WRONG thing rather than nothing. A confidently wrong
    // number is worse than a refusal. And `metric_type` is an unvalidated str on
    // SLATargetCreate, so nothing downstream corrects a bad guess.
    expect(sla).toMatch(/inferMetricType\([^)]*\):\s*string \| null/);
    expect(sla).toMatch(/inferTargetUnit\([^)]*\):\s*string \| null/);
    // 'count' was the unit fall-through and is in neither evaluator's unit table.
    expect(sla).not.toContain("return 'count';");
  });

  it('the unit is READ from the response, never guessed from the metric type', () => {
    // current_value comes back in the TARGET'S declared unit (p99_ms * per_ms). This used
    // to assert `unit: ''` -- a deliberate blank, because target_unit was on neither
    // SLACompliance nor SLAErrorBudget and guessing 'ms' for a target declared in 's' is a
    // 1000x misstatement on the number a breach is read from.
    //
    // THE REMEDY THAT COMMENT NAMED LANDED ON 2026-11-24: SLACompliance now publishes
    // metric_type, target_unit and agents. So the blank is no longer the honest answer --
    // it would now be discarding a field that arrived, which is this module's Class 3
    // defect. The property being defended is the same one: the unit must never be DERIVED
    // from metric_type.
    expect(sla).toContain('c.target_unit');
    // The forbidden shape: a unit chosen by branching on the metric type.
    expect(sla).not.toMatch(/unit:\s*[^\n]*metric_type\s*===/);
    expect(sla).not.toMatch(/metricType\s*===\s*'latency'\s*\?\s*'ms'/);
  });

  it('agents are forwarded, so no row can claim "No agent assigned" while naming agents', () => {
    // `agents: []` was hardcoded in the mapper, so every row rendered "No agent assigned"
    // while every row named runtimes -- measured on the deployed demo 2026-11-24, where
    // three targets naming five runtimes between them all showed it. The card had no field
    // to read because the backend published none; it does now.
    expect(sla).toContain('Array.isArray(c.agents)');
    expect(sla).not.toMatch(/^\s*agents:\s*\[\],\s*$/m);
  });

  it('the compliance bar takes its colour from the verdict, not from the raw value', () => {
    // The bar was `width: Math.min(value, 100)%` with `value >= 99.5 ? emerald`, on a value
    // in whatever unit the metric used -- so every latency measurement in milliseconds was
    // >= 99.5 AND >= 100, and a 201,826.9ms p99 against a 60,000ms ceiling drew a
    // FULL-WIDTH EMERALD bar beside a "Breached" badge. Two derivations of one verdict is
    // what let the bar disagree with the badge next to it.
    const center = code('components/govern/operations/SLACenter.tsx');
    expect(center).toMatch(/sla\.status === 'breached' \? 'bg-rose-500'/);
    expect(center).toContain('sla.ratioToTargetPct');
    // The raw-value threshold must not come back.
    expect(center).not.toMatch(/sla\.overallCompliance >= 99\.5 \? 'bg-emerald-500'/);
    expect(center).not.toMatch(/width: `\$\{Math\.min\(sla\.overallCompliance, 100\)\}%`/);
  });
});
