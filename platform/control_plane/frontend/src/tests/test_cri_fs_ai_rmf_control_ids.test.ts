/**
 * The CRI FS AI RMF's control ids, pinned against the published instrument.
 *
 * THE DEFECTS THIS FILE EXISTS FOR
 * -------------------------------
 * Two sets of CRI control ids that do not exist shipped in the Govern module, and both
 * survived earlier fact-checking passes because nothing could fail.
 *
 * 1. `ComplianceCenter.tsx`'s task-to-framework mapping cited SIX Function-shaped prefixes
 *    that are not CRI Functions — `DG-`, `MD-`, `VT-`, `CP-`, `DM-`, `TP-` — plus four
 *    two-level references (`GV-1`..`GV-4`) that name real CRI CATEGORIES rather than
 *    control objectives. The FS AI RMF has exactly four Functions, GV/MP/MS/MG, with
 *    four-level control objective ids shaped `GV-1.1.1`.
 *
 *    Eight of those references RESOLVED, which is why nobody noticed: AVA's own CRI
 *    checklist carries 44 rows under exactly those MD/VT/DM/TP/CP prefixes, so the mapping
 *    rendered an AVA-authored id as a CRI control with no marker of any kind. An unresolved
 *    reference at least prints "Not in AVA checklist".
 *
 * 2. The checklist itself disagreed with the published 230 Control Objectives in two
 *    places: one id that is not among them, and one of them that was missing. Those two
 *    cancelled numerically, which is why the 826-control total never moved and no count
 *    gate ever fired. A test that only checks totals cannot see this class of defect, so
 *    the assertions below are about IDS and SHAPES.
 *
 * WHAT THE FACTS ARE CHECKED AGAINST
 * ----------------------------------
 * CRI's published Risk and Control Matrix v1.0 and Guidebook, downloaded from the Cyber
 * Risk Institute's own upload path (the landing page's registration form is cosmetic — the
 * artifacts are not gated, which this module's provenance file previously recorded the
 * opposite of). The verified facts live ONCE, in `components/govern/criFsAiRmfProvenance.ts`,
 * and are imported here rather than restated.
 *
 * EVERY ABSENCE ASSERTION BELOW IS PAIRED WITH A PRESENCE ONE. An absence test that runs
 * against the wrong collection, or against an empty one, passes for free — so each `not`
 * is preceded by something that proves this file is looking at the real catalog.
 */

import { describe, it, expect } from 'vitest';
import { COMPLIANCE_CENTER_FRAMEWORKS } from '../components/govern/mockData';
import { MAPPING_REF_RESOLUTION } from '../components/govern/ComplianceCenter';
import {
  CRI_FS_AI_RMF_FUNCTIONS,
  CRI_FS_AI_RMF_CONTROL_ID_PATTERN,
  CRI_FS_AI_RMF_CHECKLIST_SPLIT,
  CRI_FS_AI_RMF_PUBLISHED_CONTROL_OBJECTIVES,
  CRI_FS_AI_RMF_PUBLISHED_CONTROL_OBJECTIVE_NAMES,
  CRI_FS_AI_RMF_PUBLISHED_HIERARCHY,
  CRI_FS_AI_RMF_MS_2_11,
  CRI_FS_AI_RMF_CONSENT_HOME,
  CRI_FS_AI_RMF_REFUTED_CLAIMS,
} from '../components/govern/criFsAiRmfProvenance';

const CRI_SHORT_NAME = 'CRI FS AI RMF';

function criFramework() {
  const fw = COMPLIANCE_CENTER_FRAMEWORKS.find((f) => f.id === 'cri-fs-ai-rmf');
  if (!fw) throw new Error('cri-fs-ai-rmf is not in COMPLIANCE_CENTER_FRAMEWORKS');
  return fw;
}

function criControls() {
  return criFramework().categories.flatMap((c) => c.controls);
}

/** Checklist rows whose id claims to be a published CRI control objective. */
function publishedRows() {
  return criControls().filter((c) => c.id.startsWith('CRI-'));
}

/** Checklist rows under AVA's own families, which no CRI Function carries. */
function avaExtensionRows() {
  return criControls().filter((c) => !c.id.startsWith('CRI-'));
}

describe('the checklist is reaching the real CRI framework (presence, so the rest is not vacuous)', () => {
  it('finds the framework and a non-trivial number of controls under it', () => {
    expect(criFramework().shortName).toBe(CRI_SHORT_NAME);
    expect(criControls().length).toBe(CRI_FS_AI_RMF_CHECKLIST_SPLIT.avaChecklistTotal);
    // Guards against a future refactor that leaves this file asserting over [].
    expect(criControls().length).toBeGreaterThan(200);
  });
});

describe('AVA’s 274 split into CRI’s published 230 plus AVA’s own 44', () => {
  it('the CRI-prefixed rows number exactly the published control objectives', () => {
    // The whole point of the split: 230 is the INSTRUMENT'S figure and must not drift, and
    // 274 is AVA's. A row added to the catalog has to declare which side it is on, because
    // moving either of these two numbers fails here.
    expect(publishedRows().length).toBe(CRI_FS_AI_RMF_PUBLISHED_CONTROL_OBJECTIVES);
    expect(publishedRows().length).toBe(CRI_FS_AI_RMF_CHECKLIST_SPLIT.publishedControlObjectives);
    expect(CRI_FS_AI_RMF_PUBLISHED_HIERARCHY.controlObjectives).toBe(230);
  });

  it('the AVA extension rows are a known quantity, not a silence', () => {
    // 274 - 230 = 44. Pinned as a number rather than tolerated, so a 45th invented control
    // cannot arrive quietly. These rows are NOT a defect on their own; presenting their ids
    // as CRI's is, which is what the mapping assertions below prevent.
    expect(avaExtensionRows().length).toBe(CRI_FS_AI_RMF_CHECKLIST_SPLIT.avaExtensionControls);
    expect(publishedRows().length + avaExtensionRows().length).toBe(criControls().length);
  });

  it('every CRI-prefixed id has the published four-level shape under one of the four Functions', () => {
    const functions = CRI_FS_AI_RMF_FUNCTIONS.map((f) => f.id);
    expect(functions).toEqual(['GV', 'MP', 'MS', 'MG']);

    const malformed = publishedRows()
      .map((c) => c.id.slice('CRI-'.length))
      .filter((id) => !CRI_FS_AI_RMF_CONTROL_ID_PATTERN.test(id));
    expect(malformed).toEqual([]);

    // And the pattern genuinely discriminates — a two-level category reference and a
    // non-Function family must both be rejected, or the assertion above proves nothing.
    expect(CRI_FS_AI_RMF_CONTROL_ID_PATTERN.test('GV-1.1.1')).toBe(true);
    expect(CRI_FS_AI_RMF_CONTROL_ID_PATTERN.test('GV-1')).toBe(false);
    expect(CRI_FS_AI_RMF_CONTROL_ID_PATTERN.test('DG-1.1.1')).toBe(false);
  });
});

describe('the two single-row disagreements with the published 230', () => {
  it('MS-2.11 carries exactly one control objective, and it is the fairness one', () => {
    const ms211 = publishedRows().filter((c) => c.id.startsWith('CRI-MS-2.11'));
    // PRESENCE first: the sub-category is here at all.
    expect(ms211.map((c) => c.id)).toEqual(['CRI-MS-2.11.1']);
    expect(CRI_FS_AI_RMF_MS_2_11.controlObjectiveIds).toEqual(['MS-2.11.1']);

    // The row's SUBJECT, not just its id. It described a privacy obligation, under a
    // sub-category CRI publishes as "Measuring Nondiscrimination".
    const label = ms211[0].label.toLowerCase();
    expect(label).toContain('bias');
    expect(label).toContain('fairness');
    expect(label).not.toContain('consent');
    expect(label).not.toContain('opt-in');
  });

  it('MS-4.3 carries all three of its published control objectives', () => {
    // The third was absent entirely, found by diffing ids against the Risk and Control
    // Matrix. Asserted by full equality rather than by `toContain`, so a future deletion
    // of any of the three fails rather than only the one that was missing.
    const ms43 = publishedRows()
      .filter((c) => c.id.startsWith('CRI-MS-4.3'))
      .map((c) => c.id);
    expect(ms43).toEqual(['CRI-MS-4.3.1', 'CRI-MS-4.3.2', 'CRI-MS-4.3.3']);
  });

  it('declares no auto-detect probe, so no CRI row can be dressed up as measured', () => {
    // Pinned alongside the two repairs because the row added above is a SEEDED literal like
    // its 273 siblings, and the only thing keeping that honest is that CRI nominates no
    // evaluator. Duplicated deliberately from test_compliance_unearned_pass: a new control
    // is exactly when someone reaches for an `autoDetectSource`.
    expect(criControls().filter((c) => c.autoDetectSource).map((c) => c.id)).toEqual([]);
  });
});

/**
 * THE LABELS, not just the ids.
 *
 * The defect these assertions exist for is the one a totals test and an id test both miss:
 * a row carrying a REAL CRI id beside a label describing a DIFFERENT control objective,
 * usually the right sub-category shifted by one position. 230 of 230 labels were AVA-authored
 * restatements rather than CRI's wording; on a token screen 197 of them read on a different
 * subject than the id they sat on. Every label is now CRI's published name verbatim.
 *
 * The old wording is NOT quoted here. Re-pinning a removed string as an absence assertion
 * puts it back in the repo, and a reader scanning the test cannot tell a pinned falsehood
 * from a live one. The assertions below are equality against the published name, plus
 * SHAPE checks that a sentence-shaped restatement cannot satisfy.
 */
describe('every CRI row label is CRI’s published control objective name', () => {
  it('the pinned published names are a real, complete, non-empty map (presence first)', () => {
    // Without this the equality test below could pass over an empty map, or over a map that
    // happens to omit exactly the rows that are wrong.
    const names = CRI_FS_AI_RMF_PUBLISHED_CONTROL_OBJECTIVE_NAMES;
    expect(Object.keys(names).length).toBe(CRI_FS_AI_RMF_PUBLISHED_CONTROL_OBJECTIVES);
    expect(Object.keys(names).length).toBe(230);
    expect(Object.values(names).every((n) => n.trim().length > 0)).toBe(true);
    // Spot-anchored on the first published control objective, so a wholesale re-ordering or
    // a key-shift is visible rather than averaging out across 230 rows.
    expect(names['GV-1.1.1']).toBe('AI Legal, Regulatory, and Policy Integration');

    // Every pinned key is itself a well-formed control objective id under one of the four
    // Functions — the map cannot smuggle in a Category or an AVA family.
    const malformedKeys = Object.keys(names).filter(
      (id) => !CRI_FS_AI_RMF_CONTROL_ID_PATTERN.test(id),
    );
    expect(malformedKeys).toEqual([]);
  });

  it('all 230 labels equal the published name exactly, with no paraphrase', () => {
    const rows = publishedRows();
    // PRESENCE: we are looking at all 230 real rows, not a filtered-away subset.
    expect(rows.length).toBe(230);

    const divergent = rows
      .filter((c) => c.label !== CRI_FS_AI_RMF_PUBLISHED_CONTROL_OBJECTIVE_NAMES[c.id.slice(4)])
      .map((c) => c.id);
    expect(divergent).toEqual([]);

    // And the comparison genuinely discriminates — if the published name for a row were
    // swapped for a near-miss, the check above must fail rather than tolerate it.
    expect(CRI_FS_AI_RMF_PUBLISHED_CONTROL_OBJECTIVE_NAMES['GV-1.1.1']).not.toBe(
      'AI Legal, Regulatory and Policy Integration',
    );
  });

  it('the labels are published TITLES, not sentence-shaped operational restatements', () => {
    // The shape check that catches a regression without quoting what was removed. CRI's
    // control objective names are short noun-phrase titles; AVA's old labels were sentences
    // about what an organisation does, which are longer, end in prose, and lean on verbs
    // like "established" / "documented" / "maintained" in the past participle.
    const labels = publishedRows().map((c) => c.label);
    expect(labels.length).toBe(230);

    expect(labels.filter((l) => l.endsWith('.'))).toEqual([]);
    // Longest published name is 71 characters; a sentence restatement runs well past that.
    expect(Math.max(...labels.map((l) => l.length))).toBeLessThanOrEqual(80);
    // No label carries a parenthetical example list, which is a restatement habit and never
    // appears in a published CRI control objective name.
    expect(labels.filter((l) => l.includes('('))).toEqual([]);

    // Prove the shape rules have teeth. This string is INVENTED for the test — it is not a
    // label that was removed and not one that is retained, so nothing here re-pins real
    // wording; it only has to exhibit the two habits the rules above reject.
    const restatementShape = 'Some obligation is established and evidenced somewhere (ABC, XYZ).';
    expect(restatementShape.endsWith('.')).toBe(true);
    expect(restatementShape.includes('(')).toBe(true);
    expect(labels).not.toContain(restatementShape);
  });

  it('the two documented mis-attributions now read as CRI publishes them', () => {
    const byId = new Map(publishedRows().map((c) => [c.id, c.label]));
    // PRESENCE: both rows exist before anything is asserted about their wording.
    expect(byId.has('CRI-MS-2.11.1')).toBe(true);
    expect(byId.has('CRI-MS-2.10.3')).toBe(true);

    // MS-2.11.1 is the fairness one, and the provenance module's own record of it agrees
    // with the catalog rather than merely sitting beside it.
    expect(byId.get('CRI-MS-2.11.1')).toBe(CRI_FS_AI_RMF_MS_2_11.controlObjectiveName);
    expect(byId.get('CRI-MS-2.11.1')).toBe('Context-Specific Fairness and Bias Evaluation');

    // Consent lives at MS-2.10.3, which is what CRI_FS_AI_RMF_CONSENT_HOME says in prose.
    // Asserting the label AND that the prose names the same id keeps the two from drifting.
    expect(byId.get('CRI-MS-2.10.3')).toBe('Data Consent and Management');
    expect(CRI_FS_AI_RMF_CONSENT_HOME).toContain('MS-2.10.3');
    expect(CRI_FS_AI_RMF_CONSENT_HOME).toContain('Data Consent and Management');
  });

  it('risk appetite sits on the one control objective CRI publishes it under', () => {
    // Two surfaces cited risk appetite against a control that is about something else: GV-4,
    // which CRI publishes as the CATEGORY "Bolstering a Risk-Aware Culture", and GV-1.3.1,
    // which carried a risk-appetite restatement where CRI publishes "AI Risk Assessment
    // Models". Its real home is GV-2.3.2, under Sub-Category GV-2.3 "Accountability of
    // Executive Leadership" — appetite is an executive-accountability obligation in this
    // instrument, not a policy one.
    //
    // Written as "exactly one row names it, and it is that row" rather than as a bare
    // absence: an absence assertion on the word 'appetite' would have asserted a PUBLISHED
    // CRI control objective out of existence, which is the same mistake as pinning a real
    // publication in the refuted list.
    const byId = new Map(publishedRows().map((c) => [c.id, c.label]));
    expect(byId.get('CRI-GV-2.3.2')).toBe('AI Risk Appetite and Thresholds');
    expect(byId.get('CRI-GV-1.3.1')).toBe('AI Risk Assessment Models');

    const appetite = publishedRows()
      .filter((c) => c.label.toLowerCase().includes('appetite'))
      .map((c) => c.id);
    expect(appetite).toEqual(['CRI-GV-2.3.2']);

    // GV-4 is a Category id, so it is not a citable control objective at all.
    expect(CRI_FS_AI_RMF_CONTROL_ID_PATTERN.test('GV-4')).toBe(false);
    expect(publishedRows().some((c) => c.id === 'CRI-GV-4')).toBe(false);
    // PRESENCE pairing for that absence: the GV-4 Category does carry rows, so the check
    // above is about the bare Category reference and not an unreachable collection.
    expect(publishedRows().filter((c) => c.id.startsWith('CRI-GV-4.')).length).toBeGreaterThan(0);
  });

  it('the 44 AVA extension rows keep their own labels and stay out of the CRI namespace', () => {
    const ext = avaExtensionRows();
    // PRESENCE: the extension rows are here, labelled, and reachable.
    expect(ext.length).toBe(CRI_FS_AI_RMF_CHECKLIST_SPLIT.avaExtensionControls);
    expect(ext.length).toBe(44);
    expect(ext.every((c) => c.label.trim().length > 0)).toBe(true);

    // None of them claims a published CRI id, and none of their labels was overwritten with
    // CRI's wording — the repair was scoped to the published 230 on purpose.
    const published = CRI_FS_AI_RMF_PUBLISHED_CONTROL_OBJECTIVE_NAMES;
    const publishedNames = new Set(Object.values(published));
    for (const c of ext) {
      expect(Object.prototype.hasOwnProperty.call(published, c.id)).toBe(false);
      expect(publishedNames.has(c.label), `${c.id} was given a CRI name`).toBe(false);
    }
    // And the extension families are the documented five, not a sixth that arrived quietly.
    const families = [...new Set(ext.map((c) => c.id.replace(/[-0-9.].*$/, '')))].sort();
    expect(families).toEqual(['CP', 'DM', 'MD', 'TP', 'VT']);
  });
});

describe('the task mapping cites CRI control objectives, not invented families', () => {
  it('every CRI reference in the mapping table resolves', () => {
    const cri = MAPPING_REF_RESOLUTION[CRI_SHORT_NAME];
    // PRESENCE: the framework is actually in the mapping table, with references in it.
    expect(cri).toBeDefined();
    expect(cri.referenced).toBeGreaterThan(10);
    // Then the claim. This was 8 of 15 before the repair.
    expect(cri.resolved).toBe(cri.referenced);
  });

  it('no CRI reference names an AVA extension row or a bare Category', () => {
    // The sharp end of this file. A reference to 'MD-1' RESOLVES — so a resolution test
    // alone passes while the UI renders an AVA-authored id as a CRI control. This asserts
    // the stronger property: every cited id is in the published 230.
    const published = new Set(publishedRows().map((c) => c.id));
    const avaIds = new Set(avaExtensionRows().map((c) => c.id));
    // PRESENCE: prove the AVA set is non-empty, or `not.toContain` below is free.
    expect(avaIds.size).toBe(44);
    expect(avaIds.has('MD-1')).toBe(true);

    const criRefs = [...criReferencesInMappingTable()];
    expect(criRefs.length).toBe(MAPPING_REF_RESOLUTION[CRI_SHORT_NAME].referenced);
    for (const ref of criRefs) {
      expect(published.has(ref), `${ref} is not one of CRI's published control objectives`).toBe(
        true,
      );
      expect(avaIds.has(ref), `${ref} is an AVA extension row cited as a CRI control`).toBe(false);
    }
  });
});

describe('the refuted CRI claims list stays honest about what it refutes', () => {
  it('still pins the impossible and unsourced dates', () => {
    // PRESENCE: the list is doing its job, so the removal below is a considered change and
    // not an emptied list.
    expect(CRI_FS_AI_RMF_REFUTED_CLAIMS).toContain('2024-01-01');
    expect(CRI_FS_AI_RMF_REFUTED_CLAIMS).toContain('2026-06-01');
    expect(CRI_FS_AI_RMF_REFUTED_CLAIMS).toContain('cyberriskinstitute.org/fs-ai-rmf');
  });

  it('no longer asserts a real CRI publication out of existence', () => {
    // The Control Objective Reference Guide was pinned here as a phantom document. It is
    // real and downloads from CRI's own upload path; only the DATE claimed for it was ever
    // unsourced, and that date is still pinned above. An absence assertion on a true
    // publication's name is a gate that enforces a falsehood.
    expect(CRI_FS_AI_RMF_REFUTED_CLAIMS).not.toContain('Control Objective Reference Guide');
  });
});

/**
 * Every control reference the task mapping makes against CRI.
 *
 * Read out of the source rather than from an exported constant because
 * `UNIFIED_CONTROL_MAPPINGS` is module-private and the reference STRINGS are the thing
 * under test — `MAPPING_REF_RESOLUTION` only exposes their counts, so it cannot tell a
 * published id from an AVA extension one.
 */
function criReferencesInMappingTable(): string[] {
  // `?raw` keeps this a data read; the component is never evaluated for its JSX here.
  const entry = /\{\s*framework:\s*'CRI FS AI RMF',\s*controls:\s*\[([^\]]*)\]/g;
  const refs: string[] = [];
  let m: RegExpExecArray | null;
  while ((m = entry.exec(COMPLIANCE_CENTER_SOURCE)) !== null) {
    for (const raw of m[1].split(',')) {
      const id = raw.trim().replace(/^'|'$/g, '');
      if (id) refs.push(id);
    }
  }
  if (refs.length === 0) throw new Error('found no CRI references in ComplianceCenter.tsx');
  return refs;
}

const COMPLIANCE_CENTER_SOURCE: string = (
  await import('../components/govern/ComplianceCenter.tsx?raw')
).default;
