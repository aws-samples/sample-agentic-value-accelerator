/**
 * Model Operations: fabricated rows must not reach a downloaded file unmarked, and a
 * failed dependency read must not become a reassuring zero.
 *
 * WHAT WAS WRONG, MEASURED 2026-11-02
 * -----------------------------------
 * `ModelOperations.tsx` carried ZERO provenance badges in 72KB, rendered 16 fabricated
 * dependency edges with named owners and SLA percentages
 * (`mockData.ts:4755-4777`), and wrote the same fabricated substrate into a downloadable
 * file titled "SR 26-2 Model Inventory Report". All five report templates are built from
 * `MODELS` / `MODEL_DETAILS` / `FINDINGS`, which are fixture arrays — so `measuredRows` in
 * every export is a literal 0, not a conservative guess.
 *
 * WHY THE FILE IS THE PART THAT MATTERS. A badge talks to whoever is looking at the
 * screen. A downloaded file outlives that screen and loses every bit of context around it,
 * and an "SR 26-2 Model Inventory" is the artefact that ends up in a board pack or in
 * front of an examiner. So the gates below are weighted towards the BYTES: filename,
 * first line, envelope, and — hardest, because a single row copied out of a spreadsheet is
 * the realistic failure mode — every individual row.
 *
 * WHAT THIS SUITE IS CAREFUL ABOUT
 * --------------------------------
 * The recurring local failure is a fixture that does not cross the branch the code
 * actually tests, which leaves a gate that cannot go red. So:
 *
 *   - the measured-zero cases are separate fixtures from the unmeasured ones, because
 *     `=== null` and falsiness agree on every value EXCEPT 0, and 0 is the whole point;
 *   - the knowledge-base fixture reports a `total` that DISAGREES with its array length,
 *     so a denominator taken from the wrong place is caught;
 *   - one fleet fixture carries rows together with `live: false`, because trusting rows
 *     that are present is exactly how a fallback payload becomes a "measurement";
 *   - the CSV fixtures include a short row, an embedded quote and a zero-row table;
 *   - the SR 26-2 statements are asserted by IDENTITY against the imported constants, so
 *     paraphrasing one here (which has already gone wrong once in this repo, in AVA's
 *     favour) turns this red rather than passing on a substring.
 *
 * Mutation-proved: 18 mutations run against `modelOperationsProvenance.ts` and
 * `ModelOperations.tsx`, 18 red.
 */

import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { codeOnly, openingTags } from './sourceText';
import {
  AGENTCORE_MODEL_EDGE_UNREADABLE,
  DOWNSTREAM_CONSUMER_EDGE_UNREADABLE,
  ILLUSTRATIVE_MARK,
  NOT_FOR_SUBMISSION_STATEMENT,
  PROVENANCE_COLUMN,
  PROVENANCE_KEY,
  REPORT_EXPORT_METHOD,
  UNMEASURED_CELL,
  buildExportProvenance,
  csvWithProvenance,
  findRowArrayKey,
  formatMeasuredEdgeCount,
  illustrativeFilename,
  isSr26Framework,
  markIllustrativeRows,
  rowsToCells,
  sr26ExportStatements,
  summariseDependencyEdges,
  textReportBanner,
  type ExportProvenance,
} from '../components/govern/modelOperationsProvenance';
import {
  SR26_AI_SCOPE_IS_INFERENCE,
  SR26_GENERATIVE_AND_AGENTIC_AI_EXCLUDED,
  SR26_NOT_ENFORCEABLE,
  SR26_PROVENANCE_NOTE,
} from '../components/govern/sr26Provenance';
import { MODEL_DEPENDENCIES } from '../components/govern/mockData';

const GOVERN = join(__dirname, '..', 'components', 'govern');
const componentSrc = codeOnly(readFileSync(join(GOVERN, 'ModelOperations.tsx'), 'utf8'));

/** A fully-synthetic envelope, the state every real export is in today. */
const synthetic = (overrides: Partial<Parameters<typeof buildExportProvenance>[0]> = {}) =>
  buildExportProvenance({
    reportName: 'SR 26-2 Model Inventory Report',
    framework: 'SR 26-2 (US Federal Reserve)',
    generatedDate: '2026-11-02',
    measuredRows: 0,
    illustrativeRows: 5,
    syntheticAggregates: true,
    method: REPORT_EXPORT_METHOD,
    ...overrides,
  });

// ───────────────────────── The envelope ─────────────────────────

describe('buildExportProvenance makes the method structural', () => {
  it('throws when `method` is missing', () => {
    expect(() => synthetic({ method: '' })).toThrow(/method/i);
  });

  it('throws when `method` is only whitespace, not just when it is empty', () => {
    expect(() => synthetic({ method: '   \n\t ' })).toThrow(/method/i);
  });

  it('carries the method verbatim into the envelope', () => {
    expect(synthetic().method).toBe(REPORT_EXPORT_METHOD);
    expect(synthetic().statements).toContain(`Method: ${REPORT_EXPORT_METHOD}`);
  });
});

describe('buildExportProvenance headline crosses every arm', () => {
  it('all-synthetic: marks the file and publishes numerator beside denominator', () => {
    const prov = synthetic();
    expect(prov.mark).toBe(ILLUSTRATIVE_MARK);
    expect(prov.not_for_regulatory_submission).toBe(true);
    expect(prov.headline).toContain('NOT MEASURED');
    expect(prov.headline).toContain('all 5 of 5 row(s)');
    expect(prov.headline).toContain('contains no measured data');
    expect(prov.statements).toContain(NOT_FOR_SUBMISSION_STATEMENT);
  });

  it('all-measured: does NOT stamp the file illustrative', () => {
    const prov = synthetic({ measuredRows: 5, illustrativeRows: 0, syntheticAggregates: false });
    expect(prov.mark).toBeNull();
    expect(prov.not_for_regulatory_submission).toBe(false);
    expect(prov.headline).toContain('MEASURED: all 5 of 5 row(s)');
    expect(prov.statements).not.toContain(NOT_FOR_SUBMISSION_STATEMENT);
  });

  it('MIXED crosses the boundary where both counts are non-zero', () => {
    const prov = synthetic({ measuredRows: 3, illustrativeRows: 2, syntheticAggregates: false });
    expect(prov.mark).toBe(ILLUSTRATIVE_MARK);
    expect(prov.headline).toContain('MIXED: 2 of 5 row(s)');
    expect(prov.headline).toContain('3 were measured');
    expect(prov.headline).toContain(PROVENANCE_COLUMN);
  });

  it('measured rows + synthetic aggregates still marks the file', () => {
    const prov = synthetic({ measuredRows: 4, illustrativeRows: 0, syntheticAggregates: true });
    expect(prov.mark).toBe(ILLUSTRATIVE_MARK);
    expect(prov.contains_illustrative_rows).toBe(false);
    expect(prov.not_for_regulatory_submission).toBe(true);
  });

  it('zero rows but synthetic aggregates is NOT reported as empty', () => {
    const prov = synthetic({ measuredRows: 0, illustrativeRows: 0, syntheticAggregates: true });
    expect(prov.mark).toBe(ILLUSTRATIVE_MARK);
    expect(prov.headline).toContain('NOT MEASURED');
    expect(prov.headline).not.toContain('EMPTY');
  });

  it('genuinely empty is reported as empty and is not stamped', () => {
    const prov = synthetic({ measuredRows: 0, illustrativeRows: 0, syntheticAggregates: false });
    expect(prov.mark).toBeNull();
    expect(prov.headline).toContain('EMPTY');
    expect(prov.not_for_regulatory_submission).toBe(false);
  });
});

describe('SR 26-2 statements are imported, never restated', () => {
  it('recognises the framework label the templates actually use', () => {
    expect(isSr26Framework('SR 26-2 (US Federal Reserve)')).toBe(true);
    expect(isSr26Framework('sr26-2')).toBe(true);
    expect(isSr26Framework('OSFI E-23 (Canada)')).toBe(false);
    expect(isSr26Framework('SR 11-7')).toBe(false);
  });

  it('includes the express generative/agentic AI CARVE-OUT, by identity', () => {
    const statements = sr26ExportStatements();
    // Identity, not substring: a paraphrase of footnote 3 here would read as researched
    // and be wrong in AVA's favour, which is the exact mistake this repo already made.
    expect(statements).toContain(SR26_GENERATIVE_AND_AGENTIC_AI_EXCLUDED);
    expect(statements).toContain(SR26_AI_SCOPE_IS_INFERENCE);
    expect(statements).toContain(SR26_PROVENANCE_NOTE);
    expect(statements).toContain(SR26_NOT_ENFORCEABLE);
  });

  it('reaches an SR 26-2 export', () => {
    expect(synthetic().statements).toContain(SR26_GENERATIVE_AND_AGENTIC_AI_EXCLUDED);
  });

  it('does NOT leak into a non-SR-26 export', () => {
    const osfi = synthetic({ framework: 'OSFI E-23 (Canada)' });
    expect(osfi.statements).not.toContain(SR26_GENERATIVE_AND_AGENTIC_AI_EXCLUDED);
    expect(osfi.statements).not.toContain(SR26_NOT_ENFORCEABLE);
    // but it is still marked, because its rows are just as synthetic
    expect(osfi.mark).toBe(ILLUSTRATIVE_MARK);
  });
});

// ───────────────────────── Per-row marking ─────────────────────────

describe('markIllustrativeRows marks EVERY row', () => {
  const rows = [
    { modelId: 'a', owner: 'Risk & Fraud' },
    // Crosses the overwrite branch: this row arrives already claiming to be measured.
    { modelId: 'b', owner: 'Trading', [PROVENANCE_COLUMN]: 'measured from the model registry' },
    { modelId: 'c', owner: 'Operations' },
  ];

  it('puts the mark on all of them', () => {
    const marked = markIllustrativeRows(rows, synthetic());
    expect(marked).toHaveLength(3);
    for (const row of marked) expect(row[PROVENANCE_COLUMN]).toBe(ILLUSTRATIVE_MARK);
  });

  it('OVERWRITES a pre-existing provenance claim rather than letting it stand', () => {
    const marked = markIllustrativeRows(rows, synthetic());
    expect(marked[1][PROVENANCE_COLUMN]).not.toContain('measured from the model registry');
  });

  it('does not mutate the input rows', () => {
    markIllustrativeRows(rows, synthetic());
    expect(rows[0][PROVENANCE_COLUMN as keyof (typeof rows)[0]]).toBeUndefined();
  });

  it('adds nothing when the file is measured', () => {
    const measured = synthetic({ measuredRows: 3, illustrativeRows: 0, syntheticAggregates: false });
    const marked = markIllustrativeRows([{ modelId: 'a' }], measured);
    expect(PROVENANCE_COLUMN in marked[0]).toBe(false);
  });
});

// ───────────────────────── Cell projection ─────────────────────────

describe('rowsToCells keeps false and 0, which `||` destroyed', () => {
  const headers = ['documented', 'score', 'missing', 'absent', 'useCases', 'name'];
  const rows = [
    { documented: false, score: 0, missing: null, absent: undefined, useCases: [1, 2], name: 'x' },
  ];

  it('renders false as "false", not as an empty cell', () => {
    // The EU AI Act registry export had `documented: false` and `technicalDocumentation:
    // false`. Under `String(v || '')` both became blanks, and a blank in a compliance
    // column reads as "not applicable" rather than "not documented".
    expect(rowsToCells(headers, rows)[0][0]).toBe('false');
  });

  it('renders 0 as "0"', () => {
    expect(rowsToCells(headers, rows)[0][1]).toBe('0');
  });

  it('renders null and undefined as empty, because those really are absent', () => {
    expect(rowsToCells(headers, rows)[0][2]).toBe('');
    expect(rowsToCells(headers, rows)[0][3]).toBe('');
  });

  it('joins an array instead of stringifying it opaquely', () => {
    expect(rowsToCells(headers, rows)[0][4]).toBe('1; 2');
  });
});

// ───────────────────────── The CSV arm ─────────────────────────

describe('csvWithProvenance marks line 1 and every row', () => {
  const headers = ['modelId', 'owner'];
  const rows = [
    ['sonnet-4-5', 'Risk & Fraud'],
    ['opus-4-7', 'a "quoted" owner, with a comma'],
    ['nova-lite'], // crosses the short-row branch
  ];
  const csv = csvWithProvenance(headers, rows, synthetic());
  const lines = csv.split('\n');

  it('puts the mark on the FIRST line, before the header row', () => {
    expect(lines[0]).toContain(ILLUSTRATIVE_MARK);
    expect(lines[0].startsWith(`"${ILLUSTRATIVE_MARK}"`)).toBe(true);
    expect(lines[1]).toContain('modelId');
  });

  it('pads the watermark to the full column count so Excel columns stay aligned', () => {
    expect(lines[0].split(',')).toHaveLength(headers.length + 1);
    expect(lines[1].split(',')).toHaveLength(headers.length + 1);
  });

  it('appends the provenance column to the header row', () => {
    expect(lines[1]).toContain(PROVENANCE_COLUMN);
    expect(lines[1].endsWith(`"${PROVENANCE_COLUMN}"`)).toBe(true);
  });

  it('marks every data row, including the short one', () => {
    const dataLines = lines.slice(2);
    expect(dataLines).toHaveLength(3);
    for (const line of dataLines) expect(line.endsWith(`"${ILLUSTRATIVE_MARK}"`)).toBe(true);
  });

  it('pads a short row so the mark lands in the provenance column', () => {
    // 3 fields: modelId, owner (empty), provenance. Not 2, which would put the mark in
    // the owner column and invent an owner called "ILLUSTRATIVE ...".
    expect(lines[4].split('","')).toHaveLength(3);
    expect(lines[4]).toBe(`"nova-lite","","${ILLUSTRATIVE_MARK}"`);
  });

  it('escapes embedded quotes and commas', () => {
    expect(lines[3]).toContain('a ""quoted"" owner, with a comma');
  });

  it('still emits the watermark and header when there are zero rows', () => {
    const empty = csvWithProvenance(headers, [], synthetic()).split('\n');
    expect(empty).toHaveLength(2);
    expect(empty[0]).toContain(ILLUSTRATIVE_MARK);
  });

  it('does NOT stamp a measured export', () => {
    const measured = synthetic({ measuredRows: 1, illustrativeRows: 0, syntheticAggregates: false });
    const out = csvWithProvenance(headers, [['a', 'b']], measured).split('\n');
    expect(out[0]).toBe('"modelId","owner"');
    expect(out.join('\n')).not.toContain(ILLUSTRATIVE_MARK);
    expect(out[0]).not.toContain(PROVENANCE_COLUMN);
  });
});

// ───────────────────────── The text arm and the filename ─────────────────────────

describe('textReportBanner and illustrativeFilename', () => {
  it('opens the text file with the mark and the not-a-submission statement', () => {
    const banner = textReportBanner(synthetic());
    expect(banner.split('\n')[1]).toBe(ILLUSTRATIVE_MARK);
    expect(banner).toContain(NOT_FOR_SUBMISSION_STATEMENT);
    expect(banner).toContain(SR26_GENERATIVE_AND_AGENTIC_AI_EXCLUDED);
  });

  it('omits the mark from a measured banner but still states the headline', () => {
    const measured = synthetic({ measuredRows: 2, illustrativeRows: 0, syntheticAggregates: false });
    const banner = textReportBanner(measured);
    expect(banner).not.toContain(ILLUSTRATIVE_MARK);
    expect(banner).toContain('MEASURED: all 2 of 2 row(s)');
  });

  it('prefixes the filename, which is the only marking visible before the file is opened', () => {
    expect(illustrativeFilename('SR_26-2_Model_Inventory_2026-11-02', 'csv', synthetic()))
      .toBe('ILLUSTRATIVE_SR_26-2_Model_Inventory_2026-11-02.csv');
  });

  it('leaves a measured filename alone', () => {
    const measured = synthetic({ measuredRows: 1, illustrativeRows: 0, syntheticAggregates: false });
    expect(illustrativeFilename('x', 'json', measured)).toBe('x.json');
  });
});

describe('findRowArrayKey', () => {
  it('finds the row array for each template shape', () => {
    expect(findRowArrayKey({ models: [] })).toBe('models');
    expect(findRowArrayKey({ systems: [{ a: 1 }] })).toBe('systems');
    expect(findRowArrayKey({ modelCoverage: [] })).toBe('modelCoverage');
  });

  it('returns null for the aggregates-only template, which is a real answer', () => {
    // The quarterly MRM dashboard has `kpis` and `modelsByTier` and no row array. The
    // envelope has to carry the whole claim for that file.
    expect(findRowArrayKey({ kpis: { totalModels: 5 }, modelsByTier: { tier1: 1 } })).toBeNull();
  });

  it('ignores a non-array value under a row key', () => {
    expect(findRowArrayKey({ models: 'not an array' })).toBeNull();
  });
});

// ───────────────────────── Dependency edges ─────────────────────────

const KB = (arns: (string | null | undefined)[], live: boolean, reportedTotal: number) => ({
  // `total` deliberately DISAGREES with the array length: the denominator must come from
  // the rows actually iterated. A count taken from a separately-reported total is how
  // AVA's "48 of 50 data sources" was wrong in both directions at once.
  total: reportedTotal,
  live,
  knowledge_bases: arns.map((arn) => ({ embedding_model_arn: arn })),
});

describe('summariseDependencyEdges: null is NOT MEASURED, never zero', () => {
  it('sums the measured agent -> model edges and reports the unreadable ones separately', () => {
    const out = summariseDependencyEdges({
      fleetInventory: {
        by_model: [{ key: 'claude-sonnet', count: 5 }, { key: 'nova-pro', count: 2 }],
        model_not_determined: 24,
        live: true,
      },
      knowledgeBases: KB(['arn-a', 'arn-b'], true, 99),
      seededEdges: 16,
    });
    expect(out.agentModelEdges).toBe(7);
    expect(out.agentModelUnreadable).toBe(24);
    expect(out.measuredTotal).toBe(9);
  });

  it('a MEASURED ZERO stays 0 and does not become "not measured"', () => {
    // The dangerous fixture: a live read that genuinely found no edge. `=== null` and
    // falsiness agree on every value except this one.
    const out = summariseDependencyEdges({
      fleetInventory: { by_model: [], model_not_determined: 31, live: true },
      knowledgeBases: KB([], true, 0),
      seededEdges: 16,
    });
    expect(out.agentModelEdges).toBe(0);
    expect(out.agentModelEdges).not.toBeNull();
    expect(out.agentModelUnreadable).toBe(31);
    expect(out.kbEmbeddingEdges).toBe(0);
    expect(out.measuredTotal).toBe(0);
    expect(formatMeasuredEdgeCount(out.agentModelEdges)).toBe('0');
  });

  it('rows present with live:false are NOT trusted', () => {
    // A payload can carry a fallback shape with rows in it. Reading the rows because they
    // are there is how a fallback becomes a measurement.
    const out = summariseDependencyEdges({
      fleetInventory: {
        by_model: [{ key: 'claude-sonnet', count: 9 }],
        model_not_determined: 3,
        live: false,
      },
      knowledgeBases: KB(['arn-a'], false, 1),
      seededEdges: 16,
    });
    expect(out.agentModelEdges).toBeNull();
    expect(out.agentModelUnreadable).toBeNull();
    expect(out.kbEmbeddingEdges).toBeNull();
    expect(out.kbTotal).toBeNull();
    expect(out.kbWithoutEmbeddingModel).toBeNull();
    expect(out.measuredTotal).toBeNull();
    expect(out.methods).toEqual([]);
  });

  it('an absent payload is unmeasured, not empty', () => {
    const out = summariseDependencyEdges({
      fleetInventory: null,
      knowledgeBases: null,
      seededEdges: 16,
    });
    expect(out.agentModelEdges).toBeNull();
    expect(out.kbEmbeddingEdges).toBeNull();
    expect(out.measuredTotal).toBeNull();
  });

  it('takes the KB denominator from the rows iterated, not the reported total', () => {
    const out = summariseDependencyEdges({
      fleetInventory: { by_model: [], model_not_determined: 0, live: true },
      knowledgeBases: KB(['arn-a', null, '   ', 'arn-b'], true, 99),
      seededEdges: 16,
    });
    expect(out.kbTotal).toBe(4);
    expect(out.kbEmbeddingEdges).toBe(2);
    expect(out.kbWithoutEmbeddingModel).toBe(2);
  });

  it('refuses a TOTAL when only one arm was measured', () => {
    // Crosses the partial boundary: a sum over a partly-read estate is an undercount
    // wearing a total's clothes, and the two arms would still add up to a plausible
    // number, which is what makes it dangerous.
    const out = summariseDependencyEdges({
      fleetInventory: { by_model: [{ key: 'm', count: 6 }], model_not_determined: 0, live: true },
      knowledgeBases: null,
      seededEdges: 16,
    });
    expect(out.agentModelEdges).toBe(6);
    expect(out.kbEmbeddingEdges).toBeNull();
    expect(out.measuredTotal).toBeNull();
    expect(out.methods).toHaveLength(1);
  });

  it('never folds the seeded edges into a measured count', () => {
    const out = summariseDependencyEdges({
      fleetInventory: { by_model: [{ key: 'm', count: 1 }], model_not_determined: 0, live: true },
      knowledgeBases: KB(['arn-a'], true, 1),
      seededEdges: 16,
    });
    expect(out.seededEdges).toBe(16);
    expect(out.measuredTotal).toBe(2);
  });

  it('echoes the real fixture size, so the seeded denominator cannot drift', () => {
    const out = summariseDependencyEdges({
      fleetInventory: null,
      knowledgeBases: null,
      seededEdges: MODEL_DEPENDENCIES.length,
    });
    expect(out.seededEdges).toBe(MODEL_DEPENDENCIES.length);
    expect(MODEL_DEPENDENCIES.length).toBeGreaterThan(0);
  });

  it('always names the edge classes that cannot be read, regardless of liveness', () => {
    for (const fleet of [null, { by_model: [], model_not_determined: 0, live: true }]) {
      const out = summariseDependencyEdges({
        fleetInventory: fleet,
        knowledgeBases: null,
        seededEdges: 16,
      });
      expect(out.unreadable).toContain(AGENTCORE_MODEL_EDGE_UNREADABLE);
      expect(out.unreadable).toContain(DOWNSTREAM_CONSUMER_EDGE_UNREADABLE);
    }
  });

  it('states the AgentCore edge is ABSENT rather than zero, and carries no rotting count', () => {
    expect(AGENTCORE_MODEL_EDGE_UNREADABLE).toContain('NOT READABLE');
    expect(AGENTCORE_MODEL_EDGE_UNREADABLE).toContain('not zero');
    // "0 of 31 runtimes" was measured on one day; 31 is a snapshot. The structural reason
    // is what belongs in a published string.
    expect(AGENTCORE_MODEL_EDGE_UNREADABLE).not.toMatch(/\b31\b/);
  });
});

describe('formatMeasuredEdgeCount separates "not measured" from a measured zero', () => {
  it('renders null as not measured', () => {
    expect(formatMeasuredEdgeCount(null)).toBe('not measured');
    expect(formatMeasuredEdgeCount(null, 10)).toBe('not measured');
  });

  it('renders a measured zero as 0, with its denominator', () => {
    expect(formatMeasuredEdgeCount(0)).toBe('0');
    expect(formatMeasuredEdgeCount(0, 6)).toBe('0 of 6');
  });

  it('publishes the denominator beside the numerator when it is known', () => {
    expect(formatMeasuredEdgeCount(4, 6)).toBe('4 of 6');
    expect(formatMeasuredEdgeCount(4)).toBe('4');
    expect(formatMeasuredEdgeCount(4, null)).toBe('4');
  });

  it('publishes a denominator of ZERO, which is a real measurement', () => {
    // An account with no knowledge bases gives "0 of 0". Dropping the denominator
    // because it is falsy loses the statement that the population was read and empty.
    expect(formatMeasuredEdgeCount(0, 0)).toBe('0 of 0');
  });
});

// ───────────────────────── The component wiring ─────────────────────────
//
// Source-text gates, over comment-stripped text so a docblock explaining a rule cannot
// satisfy or break the rule. They exist because the pure functions above can all be
// perfect while the component quietly bypasses them.

describe('ModelOperations.tsx routes every export through the envelope', () => {
  const downloadCalls = (componentSrc.match(/downloadFile\(/g) ?? []).length;
  const filenameCalls = (componentSrc.match(/illustrativeFilename\(/g) ?? []).length;

  it('calls downloadFile at least once (the gate is not vacuous)', () => {
    expect(downloadCalls).toBeGreaterThan(0);
  });

  it('marks the filename of EVERY download — counts must match', () => {
    // A fourth export format added without `illustrativeFilename` diverges the counts.
    expect(filenameCalls).toBe(downloadCalls);
  });

  it('builds the envelope, marks the rows, and uses the provenance-aware CSV writer', () => {
    expect(componentSrc).toContain('buildExportProvenance({');
    expect(componentSrc).toContain('markIllustrativeRows(rows, prov)');
    expect(componentSrc).toContain('csvWithProvenance(headers, rowsToCells(headers, rows), prov)');
    expect(componentSrc).toContain('textReportBanner(prov)');
  });

  it('puts the envelope FIRST in the JSON payload', () => {
    expect(componentSrc).toContain(`{ [PROVENANCE_KEY]: prov, ...data }`);
    expect(PROVENANCE_KEY).toBe('__provenance');
  });

  it('declares measuredRows as a literal 0 — no report template reads AWS', () => {
    expect(componentSrc).toContain('measuredRows: 0');
  });

  it('no longer carries the unmarked local CSV writer it used to', () => {
    expect(componentSrc).not.toContain('function generateCSV');
    expect(componentSrc).not.toContain('generateCSV(headers, rows)');
  });

  it('no longer blanks a false cell with `|| \'\'`', () => {
    // `String(m[h] || '')` turned `documented: false` into an empty cell in the EU AI Act
    // registry export.
    expect(componentSrc).not.toContain("String(m[h] || '')");
    expect(componentSrc).not.toContain("String(m[h as keyof typeof m] || '')");
  });

  it('stopped describing these files as regulatory submissions', () => {
    expect(componentSrc).not.toContain('Generate compliance reports for regulatory submissions');
  });
});

describe('ModelOperations.tsx badges what it fabricates', () => {
  const mockBadges = openingTags(componentSrc, 'MockDataBadge');
  const seededPanels = openingTags(componentSrc, 'SeededPanel');
  const provenanceBadges = openingTags(componentSrc, 'ProvenanceBadge');

  it('renders provenance badges at all — there were ZERO in 72KB', () => {
    expect(mockBadges.length).toBeGreaterThan(0);
  });

  it('labels every fixture-backed tab panel', () => {
    // findings, dependencies (fixture panel + map), activity, comparison, trends,
    // reports, discussions.
    //
    // LOWERED 9 -> 8 on 2026-11-16, and a LOWERED floor needs the stronger argument because
    // it is the direction that hides a deleted badge. The argument: `integrations` left the
    // fixture set entirely. Its panel is not unbadged -- it is gone, replaced by a measured
    // census off `GET /govern/multicloud/status`, and the panel's own `SeededPanel` went
    // with the fixture it disclosed. The counterpart is enforced in the opposite direction
    // by `test_model_operations_live`, where the ProvenanceBadge count ROSE 6 -> 8 and the
    // surface note's measured list gained `connector status` under a derived identity. So
    // this panel moved from one accounting to the other and both ends are pinned.
    expect(seededPanels.length).toBeGreaterThanOrEqual(8);
  });

  it('badges the measured panel off its own payload liveness, three-arm', () => {
    // RAISED 2 -> 6 on 2026-11-10, and the number is the point: four more panels on this
    // surface now read live AWS data (the audit feed, the CloudTrail AI-activity sweep, and
    // the two Cost Explorer reads), each badged off ITS OWN payload rather than a shared
    // flag. A cardinality pin is the right device here because the property being defended
    // is "every measured panel badges itself" and there is no mechanical population for it,
    // so growth has to show up in a diff.
    //
    // EVERY assertion in the loop below applies to all six unchanged. The pin moved; the
    // standard did not.
    // RAISED 6 -> 8 on 2026-11-16: the Integrations tab's connector census and the
    // per-connector Details modal, both measured reads badged off their own payload (the
    // census, and one connector ROW respectively -- different grains, so the
    // one-badge-per-payload identity in test_model_operations_live still holds).
    expect(provenanceBadges).toHaveLength(8);
    for (const tag of provenanceBadges) {
      expect(tag).toContain('loading={');
      expect(tag).toContain('live={');
      // A Live pill that does not name the API it read is a number without its method.
      // This assertion was added because a mutation that deleted `source=` survived the
      // first pass of this suite.
      expect(tag).toContain('source=');
      expect(tag).toContain('integration=');
    }
  });

  it('pairs loading with the absence of data, not with bare loading', () => {
    // `live={payload.live}` reads false before the payload exists, which tells the
    // customer their account is not connected for the first 30-90s of every visit.
    //
    // GENERALISED 2026-11-10. This pinned the literal `edgesLoading`, which was the only
    // loading flag on the surface when there was one measured panel. There are six now,
    // each with its own flag, so the literal would have forced every new panel to reuse
    // one shared flag - the exact coupling the test below (`EVERY READ DEGRADES
    // INDEPENDENTLY`) exists to prevent. The PROPERTY is unchanged and still asserted on
    // every badge: a loading flag paired with the ABSENCE of its own data.
    for (const tag of provenanceBadges) expect(tag).toMatch(/loading=\{\w+Loading && !\w+\}/);
    /**
     * AND EACH BADGE'S `live=` READS ITS OWN PAYLOAD. This is the independence that
     * matters, and my first version asserted the wrong thing: it required six DISTINCT
     * loading flags and failed, because the six badges share three flags
     * (`edgesLoading`, `activityLoading`, `spendLoading`).
     *
     * That sharing is correct, not a defect. Each flag covers a PAIR of panels whose reads
     * are issued and awaited together, so one flag is an accurate statement about both.
     * What must never be shared is the LIVENESS: two reads can be in flight together and
     * still answer differently, and a badge reading another payload's `live` would publish
     * one read's success over the other's failure.
     */
    const liveExprs = provenanceBadges.map((t) => (t.match(/live=\{([^}]+)\}/) ?? [])[1]);
    expect(liveExprs.every(Boolean), `every badge must read a live value: ${liveExprs}`)
      .toBe(true);
    expect(new Set(liveExprs).size, `badges must not share a liveness: ${liveExprs}`)
      .toBe(provenanceBadges.length);
  });

  it('keeps the once-only fetch flag OUT of the effect deps', () => {
    // A `useState` once-flag listed in the deps tears the effect down the moment it is
    // set, cancelling the in-flight read and pinning the badge on Pending forever.
    expect(componentSrc).toContain('const edgesRequested = useRef(false)');
    expect(componentSrc).toContain('}, [activeTab]);');
    expect(componentSrc).not.toContain('[activeTab, edgesRequested]');
    expect(componentSrc).not.toContain('setEdgesRequested');
  });
});

describe('ModelOperations.tsx asserts no control it has not measured', () => {
  it('no longer writes an unconditional humanOversight: true into the EU AI Act registry', () => {
    // It was the literal `true`, on every row, with nothing behind it — the most
    // flattering available value for an Article 14 obligation, in a downloadable file
    // titled "EU AI Act High-Risk AI System Registry".
    expect(componentSrc).not.toContain('humanOversight: true');
    expect(componentSrc).toContain('humanOversight: UNMEASURED_CELL');
  });

  it('UNMEASURED_CELL cannot be coerced to a pass, a fail or a zero', () => {
    expect(UNMEASURED_CELL).toBe('NOT MEASURED');
    expect(UNMEASURED_CELL).not.toBe('');
    expect(Number.isFinite(Number(UNMEASURED_CELL))).toBe(false);
    expect(['true', 'false', '0', '1']).not.toContain(UNMEASURED_CELL.toLowerCase());
  });

  it('survives the CSV projection as a readable string, not a blank', () => {
    expect(rowsToCells(['humanOversight'], [{ humanOversight: UNMEASURED_CELL }])[0][0])
      .toBe('NOT MEASURED');
  });

  it('never hard-codes a Live badge on this surface', () => {
    expect(openingTags(componentSrc, 'LiveDataBadge')).toHaveLength(0);
  });

  it('marks the invented owner and SLA at the point of render', () => {
    expect(componentSrc).toContain('<InventedValue label="Owner" value={dep.owner} />');
    expect(componentSrc).toContain('<InventedValue label="SLA" value={dep.sla} />');
    // The old unmarked render, gone.
    expect(componentSrc).not.toContain('Owner: {dep.owner}');
  });

  it('renders the measured edge counts through the null-safe formatter, never raw', () => {
    expect(componentSrc).toContain('formatMeasuredEdgeCount(edges.agentModelEdges)');
    expect(componentSrc).toContain('formatMeasuredEdgeCount(edges.measuredTotal)');
    expect(componentSrc).toContain('formatMeasuredEdgeCount(edges.kbEmbeddingEdges, edges.kbTotal)');
    // A raw interpolation would print "null" or, worse, silently coerce.
    expect(componentSrc).not.toContain('{edges.agentModelEdges}');
    expect(componentSrc).not.toContain('{edges.measuredTotal}');
  });

  it('publishes the method and the unreadable edge classes on the surface', () => {
    expect(componentSrc).toContain('edges.methods.map');
    expect(componentSrc).toContain('edges.unreadable.map');
  });
});

/** Type-level guard: the envelope must stay JSON-serializable, since it ships in a file. */
describe('the envelope survives a round-trip through JSON', () => {
  it('round-trips without loss', () => {
    const prov: ExportProvenance = synthetic();
    expect(JSON.parse(JSON.stringify(prov))).toEqual(prov);
  });
});
