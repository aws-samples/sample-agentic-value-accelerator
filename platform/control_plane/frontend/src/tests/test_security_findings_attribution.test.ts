/**
 * THE SECURITY FINDINGS GRID: one badge over two disjoint payloads.
 *
 * Four severity tiles sat in one `grid-cols-4` under a single `Live (AWS Security Hub)`
 * badge, filled by TWO payloads that share no data:
 *
 *   - Critical and High preferred `/govern/security/posture`, the 5-service aggregate
 *     over GuardDuty, Macie, Inspector, IAM Access Analyzer and Detective. That payload
 *     contains NO Security Hub data at all. Measured on this estate 2026-11-01:
 *     Inspector (capped at 200 findings) supplied all 8 criticals and 67 of the 95 highs.
 *   - Medium and Low came only from Security Hub's `by_severity`.
 *
 * So the badge named a service that produced none of the top row, and the single
 * `FloorCountBadge` read Security Hub's `truncated` flag — attaching the hub's 200-finding
 * cap to numbers Inspector supplied — while the aggregate's own floor, which exists only
 * as prose in its `note`, was never shown. The headline sub-line rendered
 * `total_findings` and `sources_live` and dropped BOTH `sources_total` (the denominator)
 * and the note the backend composes specifically to disclose the floor.
 *
 * Every assertion here is a VALUE assertion on the attribution helper. `tsc` cannot see a
 * number attributed to the wrong service.
 */

import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { codeOnly } from './sourceText';
import {
  securityFindingsGrid,
  type SecurityAggregatePayload,
  type SecurityHubPayload,
} from '../components/govern/governanceSourceLiveness';

const commandCenterSrc = codeOnly(
  readFileSync(join(__dirname, '..', 'components', 'govern', 'GovernanceCommandCenter.tsx'), 'utf8'),
);

// Measured live 2026-11-01 (the audit's own figures): 268 findings is a FLOOR, 4 of 5
// sources answered, Detective returned nothing, and Inspector is capped at 200.
const AGG: SecurityAggregatePayload = {
  live: true,
  critical: 8,
  high: 95,
  total_findings: 268,
  sources_live: 4,
  sources_total: 5,
  note: 'Inspector scanned only the first 200 findings, so total_findings is a floor, not a total.',
};

const HUB: SecurityHubPayload = {
  live: true,
  critical: 0,
  high: 2,
  truncated: true,
  scanned: 200,
  by_severity: [
    { severity: 'CRITICAL', count: 0 },
    { severity: 'HIGH', count: 2 },
    { severity: 'MEDIUM', count: 36 },
    { severity: 'LOW', count: 162 },
  ],
};

const tile = (g: ReturnType<typeof securityFindingsGrid>, sev: string) =>
  g.tiles.find(t => t.severity === sev)!;

describe('each tile is attributed to the payload that produced it', () => {
  const grid = securityFindingsGrid(AGG, HUB);

  it('Critical and High come from the AWS security services aggregate, not Security Hub', () => {
    expect(tile(grid, 'Critical').value).toBe(8);
    expect(tile(grid, 'Critical').producer).toBe('aws-security-services');
    expect(tile(grid, 'High').value).toBe(95);
    expect(tile(grid, 'High').producer).toBe('aws-security-services');
    // The hub's own 0/2 must NOT be what the top row shows while the aggregate is live.
    expect(tile(grid, 'Critical').value).not.toBe(HUB.critical);
    expect(tile(grid, 'High').value).not.toBe(HUB.high);
  });

  it('Medium and Low come from Security Hub', () => {
    expect(tile(grid, 'Medium').value).toBe(36);
    expect(tile(grid, 'Medium').producer).toBe('security-hub');
    expect(tile(grid, 'Low').value).toBe(162);
    expect(tile(grid, 'Low').producer).toBe('security-hub');
  });

  it("Security Hub's scan cap is NOT attached to the aggregate's tiles", () => {
    expect(grid.hubFloor).toBe(true);
    expect(tile(grid, 'Medium').floor).toBe(true);
    expect(tile(grid, 'Low').floor).toBe(true);
    // THE DEFECT: one FloorCountBadge read `liveRisk.truncated` for the whole grid, so
    // the hub's cap was published over Inspector's numbers. The aggregate tiles carry
    // their OWN floor, which here is true for a different reason (its note).
    expect(tile(grid, 'Critical').producer).toBe('aws-security-services');
    expect(tile(grid, 'Critical').floor).toBe(grid.aggregateFloor);
    expect(tile(grid, 'Critical').floor).not.toBe(false);
  });

  it("the aggregate's floor is read from its note, because it has no truncated field", () => {
    expect(grid.aggregateFloor).toBe(true);
    const noFloorNote = securityFindingsGrid({ ...AGG, note: '4 of 5 services answered.' }, HUB);
    expect(noFloorNote.aggregateFloor).toBe(false);
    expect(tile(noFloorNote, 'Critical').floor).toBe(false);
    // ...and the hub tiles keep their own, unaffected.
    expect(tile(noFloorNote, 'Low').floor).toBe(true);
  });
});

describe('the headline publishes the denominator and the note', () => {
  it('renders sources_live OF sources_total, not just sources_live', () => {
    const grid = securityFindingsGrid(AGG, HUB);
    expect(grid.headline).toContain('4 of 5');
    expect(grid.headline).toContain('268');
  });

  it("carries the backend's note, which is where the floor is disclosed", () => {
    const grid = securityFindingsGrid(AGG, HUB);
    expect(grid.headline).toContain('floor');
    expect(grid.aggregateNote).toBe(AGG.note);
  });

  it('a note of null or whitespace is not rendered as a floor', () => {
    expect(securityFindingsGrid({ ...AGG, note: null }, HUB).aggregateFloor).toBe(false);
    expect(securityFindingsGrid({ ...AGG, note: '   ' }, HUB).aggregateNote).toBeNull();
  });
});

describe('an unread payload yields NOT MEASURED, never a zero', () => {
  it('no aggregate: the top row falls back to the hub and SAYS so', () => {
    const grid = securityFindingsGrid(null, HUB);
    expect(tile(grid, 'Critical').value).toBe(0);
    expect(tile(grid, 'Critical').producer).toBe('security-hub');
    // A measured 0 from a live hub is kept as 0 — that is a real measurement.
    expect(tile(grid, 'Critical').floor).toBe(true);
    expect(grid.aggregateLive).toBe(false);
  });

  it('no hub: Medium and Low are null, not 0', () => {
    const grid = securityFindingsGrid(AGG, null);
    expect(tile(grid, 'Medium').value).toBeNull();
    expect(tile(grid, 'Low').value).toBeNull();
    expect(tile(grid, 'Medium').producer).toBeNull();
    expect(grid.hubLive).toBe(false);
    expect(grid.hubFloor).toBe(false);
  });

  it('neither payload: every tile is null and the headline says NOT ASSESSED', () => {
    const grid = securityFindingsGrid(null, null);
    expect(grid.tiles.map(t => t.value)).toEqual([null, null, null, null]);
    expect(grid.tiles.every(t => t.producer === null)).toBe(true);
    expect(grid.headline).toContain('NOT ASSESSED');
  });

  it('a live=false payload is treated as unread, not as its zeros', () => {
    const grid = securityFindingsGrid({ ...AGG, live: false }, { ...HUB, live: false });
    expect(grid.tiles.map(t => t.value)).toEqual([null, null, null, null]);
  });
});

describe('the grid renders from the helper rather than re-deriving', () => {
  it('the component no longer inlines a single badge over the whole grid', () => {
    expect(commandCenterSrc).not.toContain(
      '<LiveDataBadge source="AWS Security Hub" detail="Live risk posture from AWS security services" />',
    );
    expect(commandCenterSrc).toContain('findingsGrid.tiles.map');
    expect(commandCenterSrc).toContain('findingsGrid.aggregateLive');
    expect(commandCenterSrc).toContain('findingsGrid.hubLive');
  });

  it('the headline sub-line is the helper output, not a hand-built string', () => {
    expect(commandCenterSrc).toContain('const riskSub = findingsGrid.headline;');
    expect(commandCenterSrc).not.toContain('AWS security services)`');
  });
});
