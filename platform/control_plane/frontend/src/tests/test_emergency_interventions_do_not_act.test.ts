/**
 * THE EMERGENCY INTERVENTION PANEL MUST NOT CLAIM TO ACT.
 *
 * Until 2026-11-16, each of the three cards in `ModelMonitoring.tsx`'s "Emergency
 * Interventions" panel ended in a rose `Execute` button whose entire handler was:
 *
 *     onClick={() => { setToast(`Executing intervention: ${intervention.label}`);
 *                      setTimeout(() => setToast(null), 2800); }}
 *
 * No request, no write, no badge anywhere in the panel. Clicking Execute under
 * "Pause Model — Activate circuit breaker. Stop all invocations." printed
 * "Executing intervention: Pause Model" and did nothing, on a card carrying a `Critical`
 * pill. Found by an audit agent reading the handler, not by any gate.
 *
 * WHY THIS GETS ITS OWN FILE. A fabricated ACT is a different failure from a fabricated
 * NUMBER and the badge vocabulary cannot express it — `MockDataBadge` says where data came
 * from, and there was no data here, only a claimed action. An operator who believes an
 * emergency control fired stops responding to a live incident.
 *
 * WHAT IS ASSERTED, and why it is assertions on VALUES rather than greps. The docblock in
 * `ModelMonitoring.tsx` QUOTES the deleted handler so the next reader can see what was
 * wrong — so `expect(src).not.toContain('Executing intervention')` would be permanently
 * RED, and the `codeOnly` form of it could never fail because `codeOnly` strips exactly the
 * comment that carries the quote. This repo records both halves of that trap. So the
 * population under test is the exported `INTERVENTIONS` array itself.
 */

import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { join } from 'path';

import { INTERVENTIONS } from '../components/govern/ModelMonitoring';
import { resolveModelTab, MODEL_TABS } from '../components/govern/ModelManagement';
import { codeOnly } from './sourceText';

const GOVERN = join(__dirname, '..', 'components', 'govern');
const raw = readFileSync(join(GOVERN, 'ModelMonitoring.tsx'), 'utf8');
const code = codeOnly(raw);
const APP = codeOnly(readFileSync(join(__dirname, '..', 'App.tsx'), 'utf8'));

describe('every intervention either routes to a real control or states its absence', () => {
  it('the control field is TOTAL — no card is left undecided', () => {
    expect(INTERVENTIONS.length).toBeGreaterThan(0);
    for (const i of INTERVENTIONS) {
      expect(i.control, `${i.id} has no control decision`).toBeTruthy();
      expect(['control', 'none'], `${i.id}`).toContain(i.control.kind);
    }
    // Cardinality pin: the three cards are a deliberate set. A fourth appearing without a
    // decision is the regression this union exists to prevent, so it should show in a diff.
    expect(INTERVENTIONS.map((i) => i.id)).toEqual(['tighten', 'pause', 'human']);
  });

  it('a routed control names the AWS call it reaches, so the claim is checkable', () => {
    const routed = INTERVENTIONS.filter((i) => i.control.kind === 'control');
    expect(routed.length, 'at least one real control must exist or this panel is pointless')
      .toBeGreaterThan(0);
    for (const i of routed) {
      if (i.control.kind !== 'control') continue; // narrowing only
      expect(i.control.reaches, `${i.id} must name what it reaches`).toBeTruthy();
      expect(i.control.reaches.length, `${i.id}`).toBeGreaterThan(20);
      // A real AWS action or a real HTTP route, not a vague promise like "the control".
      expect(i.control.reaches, `${i.id}: "${i.control.reaches}"`)
        .toMatch(/[a-z0-9-]+:[A-Z][A-Za-z]+|\b(GET|POST|PUT|DELETE)\s+\//);
      expect(i.control.cta, `${i.id} needs a call to action`).toBeTruthy();
    }
  });

  it('every routed destination is a REAL reachable surface, not a hopeful path', () => {
    for (const i of INTERVENTIONS) {
      if (i.control.kind !== 'control') continue;
      const to = i.control.to;
      expect(to.startsWith('/'), `${i.id}: ${to} must be an app path`).toBe(true);
      if (to.startsWith('/govern/models')) {
        // In-module: the tab token must resolve through the module's own resolver, so a
        // renamed tab id breaks this rather than silently landing on the Dashboard.
        const tab = new URLSearchParams(to.split('?')[1] ?? '').get('tab');
        expect(tab, `${i.id}: ${to} carries no tab`).toBeTruthy();
        const r = resolveModelTab(tab, null);
        expect(r.unrecognized, `${i.id}: ?tab=${tab} is not recognised`).toBeNull();
        expect(MODEL_TABS, `${i.id}: ?tab=${tab} resolved to ${r.tab}`).toContain(r.tab);
      } else {
        // Out-of-module: the path must be declared as a Route in App.tsx. A grep of the
        // ROUTER is the independent population here -- not a list kept in this test.
        expect(APP, `${i.id}: ${to} is not a declared route`).toContain(`path="${to}"`);
      }
    }
  });

  it('an ABSENT control states why, so a missing feature is not read as a lost one', () => {
    for (const i of INTERVENTIONS) {
      if (i.control.kind !== 'none') continue;
      expect(i.control.why, `${i.id} must say why no control exists`).toBeTruthy();
      expect(i.control.why.length, `${i.id}'s reason is too short to be a reason`)
        .toBeGreaterThan(60);
      // The reason must distinguish "we cannot" from "you have not found it" -- that is the
      // whole point of rendering an absence instead of hiding the card.
      expect(i.control.why.toLowerCase(), `${i.id}`).toMatch(/no endpoint|cannot|does not have/);
    }
  });
});

describe('the panel itself performs nothing', () => {
  it('no handler in this component claims to execute an intervention', () => {
    // Over `codeOnly`, because the docblock deliberately quotes the deleted handler. A raw
    // assertion here would be red for documenting its own fix.
    expect(code).not.toContain('Executing intervention');
    expect(code).not.toContain('setToast');
    // And the toast renderer went with it. A disconnected confirmation widget is an
    // invitation to wire a second fake act to it.
    //
    // MY FIRST VERSION WAS `not.toMatch(/\{toast && \(/)` AND A MUTATION SURVIVED IT:
    // re-adding `{toast && <div>{toast}</div>}` has no parenthesis, so the pattern missed a
    // restored toast entirely. The fragment was too specific to one formatting of the
    // thing it banned -- the general rule being "assert the whole construct, not a
    // fragment", here applied to an ABSENCE. Any mention of the identifier is the real ban.
    expect(code).not.toMatch(/\btoast\b/i);
  });

  it('the supersession note precedes the quoted handler', () => {
    // ORDER, not absence: the quote must survive, and it must read as history. This is the
    // only form that can fail for a claim living in a comment.
    const marker = raw.indexOf('THESE BUTTONS USED TO LIE');
    const quoted = raw.indexOf('Executing intervention');
    expect(marker).toBeGreaterThan(-1);
    expect(quoted).toBeGreaterThan(-1);
    expect(marker).toBeLessThan(quoted);
  });

  it('the panel declares its own scope above the cards', () => {
    // A panel headed "Emergency Interventions" is read as intervening unless it says
    // otherwise, so the disclaimer is load-bearing and must RENDER, not sit in a comment.
    expect(code).toContain('This panel performs nothing');
    expect(code).toMatch(/may never apply one|never ACT|may never act/i);
    // It must come before the cards are mapped, or a reader meets the buttons first.
    expect(code.indexOf('This panel performs nothing'))
      .toBeLessThan(code.indexOf('INTERVENTIONS.map'));
  });

  it('the cards offer LINKS, never buttons with write handlers', () => {
    // The distinction is the correction. A <Link> navigates; it cannot write.
    expect(code).toContain('<Link');
    // No onClick anywhere inside the intervention block. Scoped to the block rather than
    // the file, because the rest of this component legitimately has interactive controls.
    //
    // MY FIRST ANCHOR WAS `'Per-Model Metrics'`, WHICH IS A JSX COMMENT. `codeOnly` strips
    // it, so `indexOf` returned -1 and the slice would have been empty -- a vacuous pass
    // had the ordering assertion not caught it. Anchor a scan on CODE, and prove the window
    // is non-empty before asserting anything is absent from it.
    const start = code.indexOf('INTERVENTIONS.map(');
    expect(start, 'the map call must be in codeOnly output').toBeGreaterThan(-1);
    const block = code.slice(start, start + 3000);
    // NON-VACUITY: the window must actually contain the block it claims to cover. Without
    // this, a renamed field or a moved block turns "no onClick here" into "nothing here".
    expect(block, 'the window missed the cards').toContain('intervention.control');
    expect(block).toContain('intervention.severity');
    expect(block).not.toContain('onClick');
  });
});
