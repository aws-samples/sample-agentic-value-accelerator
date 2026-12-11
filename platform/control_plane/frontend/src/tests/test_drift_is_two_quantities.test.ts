/**
 * "DRIFT" NAMES TWO DIFFERENT QUANTITIES IN THIS MODULE, AND THEY MUST NOT BE CROSSED.
 *
 * An audit recommended "wire the Drift % column in `ModelMonitoring.tsx` to
 * `GET /govern/model-drift`". I measured that endpoint on 2026-11-17 before implementing
 * it, and the recommendation is a CATEGORY ERROR:
 *
 *   `ModelMonitoring`'s column   `driftScore`, `{ green: 2, amber: 5, unit: '%' }` -- a
 *                                DATA-quality drift percentage, i.e. how far an input
 *                                feature distribution has moved.
 *
 *   `/govern/model-drift`        `drift: { baseline: { quality_mean: 0.99, safety_mean:
 *                                0.0034 }, latest: { quality_mean: 0.995, ... } }` -- the
 *                                delta between two EVALUATION JOBS' mean scores.
 *                                `source: "/govern/evals/leaderboard +
 *                                /govern/models/onboarding"`. Not a percentage, not a
 *                                distribution, not about input data.
 *
 * Measured totals on the same read: 139 series over 135 models, `live: true`, and
 * `drift_status` of `measured` 6 / `unknown_single_observation` 21 /
 * `unknown_never_evaluated` 111 / `undecidable` 1.
 *
 * Rendering the second under the first's 2%/5% thresholds would publish a number that
 * LOOKS like a drift percentage and is not one. The same error shape as borrowing the
 * 90-day eval-cadence horizon for the Model Monitor artifact -- a fact imported from the
 * population next door -- and it is the most available mistake on this surface precisely
 * because both populations are called "drift".
 *
 * IT IS ALSO ALREADY RENDERED, so wiring it would have built a second renderer for one
 * payload: `drift/ModelDriftPanel.tsx` owns that read behind its own sub-tab. The endpoint
 * is **52 seconds cold** (the audit reported 0.345s, a warm figure quoted without its
 * state), which is exactly why it must stay behind an explicit read.
 *
 * SO THE HONEST CHANGE WAS A CROSS-REFERENCE, AND IT IS GATED AT BOTH ENDS. This repo's
 * cross-reference history is two of them rotting because nothing checked the far side, so
 * these tests assert the pointer AND the destination.
 */

import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { join } from 'path';
import { codeOnly } from './sourceText';
import { DRIFT_IS_TWO_DIFFERENT_QUANTITIES } from '../components/govern/ModelMonitoring';
import { resolveModelTab } from '../components/govern/ModelManagement';

const GOVERN = join(__dirname, '..', 'components', 'govern');
const monitoring = codeOnly(readFileSync(join(GOVERN, 'ModelMonitoring.tsx'), 'utf8'));
const shell = codeOnly(readFileSync(join(GOVERN, 'ModelManagement.tsx'), 'utf8'));

describe('the two drift quantities are kept apart', () => {
  it('ModelMonitoring does NOT read the eval-drift endpoint', () => {
    // The whole point. If this goes red, someone wired the recommendation.
    expect(monitoring).not.toContain('model-drift');
    expect(monitoring).not.toContain('modelDrift');
    expect(monitoring).not.toContain('drift_status');
    // And the column's own thresholds are still the data-quality ones, so this is not
    // passing because the column was quietly deleted.
    expect(monitoring).toMatch(/driftScore:\s*\{\s*green:\s*2,\s*amber:\s*5/);
  });

  it('the distinction is stated as DATA, not only in prose', () => {
    // A docblock explaining the difference is worth having and cannot fail. The exported
    // record can: the two descriptions must differ, and both must be non-empty.
    const d = DRIFT_IS_TWO_DIFFERENT_QUANTITIES;
    expect(d.thisColumn.length).toBeGreaterThan(20);
    expect(d.thatEndpoint.length).toBeGreaterThan(20);
    expect(d.thisColumn).not.toBe(d.thatEndpoint);
    // Each must name what makes it different, or the record is decoration.
    expect(d.thisColumn).toMatch(/distribution|data-quality|percentage/i);
    expect(d.thatEndpoint).toMatch(/evaluation|score/i);
  });
});

describe('the cross-reference resolves, and the destination really renders it', () => {
  it('END 1 -- the pointer is a real link, not a tooltip-only mention', () => {
    // A `title=` does not take anyone anywhere. A reader who came looking for per-model
    // drift has to be able to get there.
    expect(monitoring).toContain('/govern/models?tab=evaluate&sub=drift');
    expect(monitoring).toContain('Per-model eval drift');
    // The reason travels with the link, so the destination is not mistaken for this
    // column's missing value.
    expect(monitoring).toContain('different quantity');
  });

  it('END 1b -- the declared destination matches the link, and both resolve', () => {
    const { tab, sub } = DRIFT_IS_TWO_DIFFERENT_QUANTITIES.renderedAt;
    expect(monitoring).toContain(`?tab=${tab}&sub=${sub}`);
    // Through the module's OWN resolver, so a renamed tab id fails here rather than
    // silently landing the link on the dashboard.
    const r = resolveModelTab(tab, sub);
    expect(r.unrecognized, `?tab=${tab} is not a recognised tab`).toBeNull();
    expect(r.tab).toBe(tab);
    expect(r.sub).toBe(sub);
  });

  it('END 2 -- the destination MOUNTS the panel that reads the endpoint', () => {
    /**
     * THE HALF THAT ROTS. A cross-reference asserted only at the pointer survives the
     * destination being deleted, renamed or unmounted -- which is how two of this repo's
     * cross-references went stale. So: the shell must mount `ModelDriftPanel` behind the
     * sub-tab this link names, and that panel must actually read the endpoint.
     */
    const { sub } = DRIFT_IS_TWO_DIFFERENT_QUANTITIES.renderedAt;
    expect(shell).toContain(`subTab === '${sub}'`);
    expect(shell).toMatch(new RegExp(`subTab === '${sub}'[^\\n]*<ModelDriftPanel`));
    const panel = codeOnly(readFileSync(join(GOVERN, 'drift', 'ModelDriftPanel.tsx'), 'utf8'));
    expect(panel).toMatch(/model-drift|modelDrift/);
  });

  it('END 2b -- the 52s read DISCLOSES itself while in flight', () => {
    /**
     * MY FIRST VERSION OF THIS TEST DEMANDED AN EXPLICIT BUTTON AND WENT RED -- AND THE
     * CODE WAS RIGHT. I had assumed the sibling pattern (Cost Explorer and connector reads
     * sit behind buttons) generalised. It does not: those two BILL and AUTHENTICATE
     * OUTBOUND respectively, which is what earns them a confirmation step. This read does
     * neither, and the panel is mounted ONLY when the Drift sub-tab is selected -- the
     * shell says so at its mount site -- so arriving here already IS the explicit request.
     * A button would have made the user ask twice.
     *
     * What the test SHOULD have pinned, and now does: the real defect was that a 51.97s
     * cold read (measured by me 2026-11-17; the audit's 0.345s was a warm figure quoted
     * without its state) rendered as two pulsing grey rectangles and nothing else. Silent
     * for most of a minute is indistinguishable from broken, and a reader who leaves never
     * sees the data.
     */
    const panel = codeOnly(readFileSync(join(GOVERN, 'drift', 'ModelDriftPanel.tsx'), 'utf8'));
    const at = panel.indexOf('if (loading) {');
    expect(at, 'the loading arm must exist').toBeGreaterThan(-1);
    // BOUNDED BY THE NEXT ARM, not by a magic length. My first version sliced a fixed
    // 1800 chars and went RED when a JSX comment pushed the copy past the window -- the
    // assertion then failed for a reason that had nothing to do with the property. A
    // character budget is a guess about the code's shape; the next `if (` is a fact.
    const end = panel.indexOf('if (failed', at);
    expect(end, 'the arm after loading must exist to bound the slice').toBeGreaterThan(at);
    // WHITESPACE-NORMALISED, because the copy WRAPS in the source and JSX collapses that
    // whitespace at render. `toContain('Nothing is wrong if it sits here')` failed against
    // text that renders exactly that way, since the source has a newline and six spaces
    // mid-sentence. Asserting on rendered copy means comparing what the reader sees, not
    // how the file is formatted -- the same wrapped-string trap that bit me once already
    // today on a different gate.
    const arm = panel.slice(at, end).replace(/\s+/g, ' ');
    // It must name the cost and reassure, not just spin.
    expect(arm).toMatch(/52 seconds|~52/);
    expect(arm).toContain('Nothing is wrong if it sits here');
    // And it must still identify WHICH panel is loading, so a slow read is attributable.
    expect(arm).toContain('Evaluation drift');
    // The skeleton survives -- the disclosure is added to it, not swapped for it.
    expect(arm).toContain('animate-pulse');
  });
});
