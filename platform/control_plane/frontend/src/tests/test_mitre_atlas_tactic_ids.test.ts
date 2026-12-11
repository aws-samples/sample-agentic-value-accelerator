/**
 * MITRE ATLAS ids are PUBLISHED ids, and AVA had renumbered them.
 *
 * WHAT WAS WRONG
 * --------------
 * The catalog numbered its 12 tactics AML.TA0001..AML.TA0012 and its technique citations
 * AML.T0000..AML.T0058, both contiguously, while the framework description asserted
 * alignment to atlas.mitre.org. Published ATLAS ids are not contiguous: AML.TA0000 is AI
 * Model Access and AML.TA0001 is AI Attack Adaptation, so Reconnaissance is AML.TA0002,
 * and 15 numbers in the technique range AML.T0000..AML.T0134 were never issued.
 *
 * WHY A TEST AND NOT JUST A FIX
 * -----------------------------
 * Every mis-keyed id was a REAL id naming a DIFFERENT tactic, so the defect was invisible:
 * AVA's "Impact (AML.TA0012)" collided with the real Privilege Escalation. An id that 404s
 * gets noticed; an id that resolves to the wrong page does not. Worse, `MitreAtlasView`
 * joins to the catalog by parsing `(AML.TAxxxx)` out of the category name, so the shift
 * silently rendered one tactic's control counts under another tactic's caption.
 *
 * These tests therefore pin the JOIN and the ID SET, not just the strings: a renumbering
 * that looks tidy has to fail here.
 */

import { describe, expect, it } from 'vitest';

import {
  ATLAS_NEVER_ISSUED_TECHNIQUE_IDS,
  ATLAS_PUBLISHED_TACTIC_COUNT,
  ATLAS_TACTICS_NOT_COVERED,
  ATLAS_TACTIC_REKEY,
  ATLAS_TECHNIQUE_CITATION_AUDIT,
  AVA_MAPPED_TACTIC_COUNT,
} from '../components/govern/mitreAtlasProvenance';
import { COMPLIANCE_CENTER_FRAMEWORKS } from '../components/govern/mockData';

/** Tactic id -> name, verbatim from MITRE ATLAS v6 collection 2026.09. */
const PUBLISHED_TACTICS: Record<string, string> = {
  'AML.TA0000': 'AI Model Access',
  'AML.TA0001': 'AI Attack Adaptation',
  'AML.TA0002': 'Reconnaissance',
  'AML.TA0003': 'Resource Development',
  'AML.TA0004': 'Initial Access',
  'AML.TA0005': 'Execution',
  'AML.TA0006': 'Persistence',
  'AML.TA0007': 'Defense Evasion',
  'AML.TA0008': 'Discovery',
  'AML.TA0009': 'Collection',
  'AML.TA0010': 'Exfiltration',
  'AML.TA0011': 'Impact',
  'AML.TA0012': 'Privilege Escalation',
  'AML.TA0013': 'Credential Access',
  'AML.TA0014': 'Command and Control',
  'AML.TA0015': 'Lateral Movement',
};

const atlas = () => COMPLIANCE_CENTER_FRAMEWORKS.find((f) => f.id === 'mitre-atlas')!;

describe('the ATLAS catalog is keyed to published ATLAS ids', () => {
  it('names every tactic exactly as ATLAS publishes it', () => {
    const cats = atlas().categories;
    expect(cats).toHaveLength(13);
    let withIds = 0;
    for (const c of cats) {
      const m = /^(.+) \((AML\.TA\d{4})\)$/.exec(c.name);
      if (!m) {
        // The one AVA-defined grouping. It must say so and must NOT carry an ATLAS id.
        expect(c.name).toMatch(/AVA-defined/i);
        expect(c.name).not.toMatch(/AML\.TA/);
        continue;
      }
      withIds += 1;
      const [, label, id] = m;
      expect(PUBLISHED_TACTICS[id], `${id} is not a published ATLAS tactic id`).toBeDefined();
      expect(label, `${id} is published as "${PUBLISHED_TACTICS[id]}"`).toBe(PUBLISHED_TACTICS[id]);
    }
    expect(withIds).toBe(AVA_MAPPED_TACTIC_COUNT);
  });

  it('is NOT a contiguous sequence, which is how the fabrication was spotted', () => {
    const ids = atlas()
      .categories.map((c) => /\((AML\.TA\d{4})\)/.exec(c.name)?.[1])
      .filter((x): x is string => Boolean(x));
    // The old scheme was exactly TA0001..TA0012. If that ever returns, fail.
    const nums = ids.map((i) => Number(i.slice(-4))).sort((a, b) => a - b);
    expect(nums).not.toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]);
    // AI Model Access sorts BEFORE Reconnaissance. A "tidy" renumbering loses this.
    expect(nums[0]).toBe(0);
    expect(ids).toContain('AML.TA0000');
    expect(ids).toContain('AML.TA0001');
  });

  it('keeps each control section consistent with its category id and name', () => {
    for (const c of atlas().categories) {
      const m = /\((AML\.TA\d{4})\)/.exec(c.name);
      for (const ctrl of c.controls) {
        if (!m) {
          expect(ctrl.section).not.toMatch(/AML\.TA/);
          continue;
        }
        expect(ctrl.section).toBe(`${m[1]} ${PUBLISHED_TACTICS[m[1]]}`);
      }
    }
  });

  it('cites no technique id that MITRE has never issued', () => {
    const cited = JSON.stringify(atlas()).match(/AML\.T\d{4}(?:\.\d{3})?/g) ?? [];
    for (const id of cited) {
      const base = id.slice(0, 9);
      expect(
        ATLAS_NEVER_ISSUED_TECHNIQUE_IDS,
        `${id} cites a technique number ATLAS has never issued`,
      ).not.toContain(base);
    }
    expect(cited.length).toBe(ATLAS_TECHNIQUE_CITATION_AUDIT.remaining);
  });

  it('still carries all 74 controls after the re-key', () => {
    // The re-key must move ids, never drop a control.
    expect(atlas().categories.flatMap((c) => c.controls)).toHaveLength(74);
  });
});

describe('the re-key is recorded so it can be reviewed', () => {
  it('records all 12 mapped tactics, and resolves each to its published name', () => {
    expect(ATLAS_TACTIC_REKEY).toHaveLength(AVA_MAPPED_TACTIC_COUNT);
    for (const row of ATLAS_TACTIC_REKEY) {
      expect(PUBLISHED_TACTICS[row.idAfter]).toBe(row.nameAfter);
      expect(row.changed).toBe(row.idBefore !== row.idAfter);
      // The point of the row: the id AVA used to assert was itself a real tactic.
      expect(PUBLISHED_TACTICS[row.idBefore]).toBe(row.idBeforeActuallyNames);
    }
  });

  it('does not overstate the defect: 5 of the 12 were already right', () => {
    expect(ATLAS_TACTIC_REKEY.filter((r) => r.changed)).toHaveLength(7);
    expect(ATLAS_TACTIC_REKEY.filter((r) => !r.changed)).toHaveLength(5);
  });

  it('reports the coverage gap instead of inventing controls to close it', () => {
    expect(ATLAS_TACTICS_NOT_COVERED).toHaveLength(
      ATLAS_PUBLISHED_TACTIC_COUNT - AVA_MAPPED_TACTIC_COUNT,
    );
    const mapped = new Set(ATLAS_TACTIC_REKEY.map((r) => r.idAfter));
    for (const t of ATLAS_TACTICS_NOT_COVERED) {
      expect(PUBLISHED_TACTICS[t.id]).toBe(t.name);
      expect(mapped.has(t.id)).toBe(false);
    }
    // Every published tactic is either mapped or named as a gap. No silent omissions.
    expect(mapped.size + ATLAS_TACTICS_NOT_COVERED.length).toBe(ATLAS_PUBLISHED_TACTIC_COUNT);
  });

  it('balances the citation audit', () => {
    const a = ATLAS_TECHNIQUE_CITATION_AUDIT;
    expect(a.keptUnchanged + a.repointed + a.removed).toBe(a.citedBefore);
    expect(a.keptUnchanged + a.repointed).toBe(a.remaining);
  });
});
