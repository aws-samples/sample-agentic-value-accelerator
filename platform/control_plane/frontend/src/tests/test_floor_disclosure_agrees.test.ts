/**
 * ══════════════════════════════════════════════════════════════════════════════════════
 * THE CAVEAT THE BACKEND PUBLISHED, AND WHETHER THE SURFACE CAN SAY IT
 * ══════════════════════════════════════════════════════════════════════════════════════
 *
 * This file guards a defect class that is NOT liveness. `live` means the read SUCCEEDED; a
 * measured zero is `live: true, total: 0`. Every surface in this sweep already gated `live`
 * correctly — `ModelDeprecationExposure.tsx` was audited 9/9 on it — and three of them
 * still overstated, because a caveat the producer had published could not REACH them:
 *
 *   1. `usage_truncated` was declared on the backend response and NOT on
 *      `AwsLifecycleExposureResponse` in `src/api/client.ts`, so the one card consuming the
 *      canonical type rendered "Nothing exposed. Checked N invoked model(s)…" over a FLOOR.
 *      `ModelLifecycle.tsx` had worked around the omission with a private re-declaration,
 *      which is why the bug was invisible: the caveat was readable on one screen and
 *      unreachable on the other, off ONE endpoint.
 *   2. `persisted` / `note` were published on four compliance-evidence models and read by
 *      nothing, while `AuditEvidence.tsx` rendered an `attestation_statement` verbatim.
 *   3. `OpsCompliance.tsx` PARAPHRASED that note and the paraphrase dropped two of its
 *      three clauses, including "nothing here is tamper-evident".
 *
 * ── WHY IT IS ONE FILE ACROSS FIVE SURFACES ───────────────────────────────────────────
 * Because the lesson of defect 1 is that a gate on one screen leaves the other unguarded,
 * and that is exactly how it spread. The load-bearing assertions here are AGREEMENT
 * IDENTITIES between two independently-written derive functions reading one payload — not
 * two separate per-file checks that can both be green while disagreeing.
 *
 * ── WHAT IS DELIBERATELY NOT ASSERTED, AND WHY ────────────────────────────────────────
 * Nothing here is a bare `toContain` on a short fragment: this repo has repeatedly had
 * those satisfied by a sibling `title=`, a second copy of the construct, or the docblock
 * describing the line. Where a source property is unavoidable it is asserted over
 * `codeOnly(...)` (comments stripped, so a comment quoting the old string cannot satisfy
 * it), with an exact OCCURRENCE COUNT so the construct cannot be duplicated or dropped
 * silently, and ordering comparisons pin `> -1` on both operands first — an `indexOf`
 * comparison between two `-1`s is `false > false`, which has passed here before.
 *
 * No assertion in this file is a lone `not.toBe(...)`, `not.toBeNull()` or
 * `not.toEqual(...)`: all three PASS against `undefined` in the installed vitest, so a
 * DELETED field reads as a pass. Every negative is paired with a positive on the same value
 * in the same `it()`.
 */

import { describe, expect, it } from 'vitest';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { codeOnly } from './sourceText';
import {
  invokedLifecycleView,
  type InvokedLifecycleRead,
} from '../components/govern/ModelLifecycle';
import { exposureFloorFacts } from '../components/govern/ModelDeprecationExposure';
import { evidenceStoreDisclosure } from '../components/govern/operations/OpsCompliance';
import {
  exportStanding,
  exportDownloadPayload,
} from '../components/govern/operations/AuditEvidence';
import type { AwsLifecycleExposureResponse } from '../api/client';
import type { EvidenceExport, FrameworkCoverageResponse } from '../api/client';

// ── Source access ──────────────────────────────────────────────────────────────────────
//
// `process.cwd()` must be `platform/control_plane/frontend`. Running vitest from the repo
// root makes every one of these paths miss, which this repo has already paid for once: the
// tell is an ENOENT naming a path with the `platform/control_plane/frontend` segment
// absent. `readSource` THROWS on a missing file rather than skipping, because a skip is not
// a pass and a gate whose failure path is a skip stops pinning silently.
function readSource(...parts: string[]): string {
  const path = join(process.cwd(), 'src', ...parts);
  if (!existsSync(path)) {
    throw new Error(
      `GATE CANNOT RUN: ${path} does not exist. If the missing path lacks the ` +
        'platform/control_plane/frontend segment, vitest was run from the repo root.',
    );
  }
  return readFileSync(path, 'utf8');
}

const EXPOSURE_SRC = readSource('components', 'govern', 'ModelDeprecationExposure.tsx');
const LIFECYCLE_SRC = readSource('components', 'govern', 'ModelLifecycle.tsx');
const OPTIMIZATION_SRC = readSource('components', 'govern', 'finops', 'Optimization.tsx');
const OPS_COMPLIANCE_SRC = readSource('components', 'govern', 'operations', 'OpsCompliance.tsx');
const CLIENT_SRC = readSource('api', 'client.ts');

const EXPOSURE_CODE = codeOnly(EXPOSURE_SRC);
const LIFECYCLE_CODE = codeOnly(LIFECYCLE_SRC);
const OPTIMIZATION_CODE = codeOnly(OPTIMIZATION_SRC);
const OPS_COMPLIANCE_CODE = codeOnly(OPS_COMPLIANCE_SRC);

/** Occurrences of `needle` in `haystack`. Counted, never tested for mere presence. */
function occurrences(haystack: string, needle: string): number {
  let n = 0;
  let from = 0;
  for (;;) {
    const at = haystack.indexOf(needle, from);
    if (at < 0) return n;
    n += 1;
    from = at + needle.length;
  }
}

// ── The lifecycle-exposure payload, one shape read by two screens ──────────────────────

function exposureRead(
  over: Partial<AwsLifecycleExposureResponse> = {},
): AwsLifecycleExposureResponse {
  return {
    at_risk_in_use: [],
    at_risk_available: [],
    active_in_use: [],
    unresolved_in_use: [],
    lifecycle_unreported_in_use: [],
    exposure_count: 0,
    catalog_total: 126,
    invoked_total: 9,
    usage_predicate: 'modelId field of /aws/bedrock/model-invocations (120-day retention)',
    usage_window_hours: 720,
    usage_source: 'cloudwatch-logs-insights:/aws/bedrock/model-invocations',
    usage_truncated: false,
    unattributed_invocations: 1,
    live: true,
    source: 'bedrock+logs',
    note: null,
    ...over,
  };
}

/**
 * THE TRI-STATE MATRIX, enumerated rather than sampled.
 *
 * `usage_truncated` and `unattributed_invocations` are each THREE-state on the wire — a
 * measurement, the opposite measurement, and absent — because the backend documents a path
 * that forwards neither (the cross-region merge in `api/routes/govern_models.py` rebuilt
 * the response without them once). A two-case fixture cannot cross the branch that matters,
 * which is the absent one, and this repo's recorded failure mode is exactly a fixture that
 * does not cross the branch the code tests.
 */
const MATRIX: Array<{ label: string; over: Partial<AwsLifecycleExposureResponse> }> = [
  { label: 'complete read, nothing exposed', over: { usage_truncated: false, exposure_count: 0 } },
  { label: 'truncated read, nothing in the returned rows', over: { usage_truncated: true, exposure_count: 0 } },
  { label: 'completeness not published, nothing in the rows', over: { usage_truncated: undefined, exposure_count: 0 } },
  { label: 'complete read, one exposed', over: { usage_truncated: false, exposure_count: 1 } },
  { label: 'truncated read, one exposed', over: { usage_truncated: true, exposure_count: 1 } },
  { label: 'completeness not published, one exposed', over: { usage_truncated: undefined, exposure_count: 1 } },
  { label: 'unattributed measured zero', over: { unattributed_invocations: 0 } },
  { label: 'unattributed measured positive', over: { unattributed_invocations: 4 } },
  { label: 'unattributed not measured', over: { unattributed_invocations: undefined } },
  { label: 'window not published', over: { usage_window_hours: undefined } },
  { label: 'read failed', over: { live: false } },
  { label: 'live read over an empty catalog', over: { catalog_total: 0 } },
];

describe('the two model screens agree about the floor, field for field', () => {
  it('both derive functions refuse the same payloads', () => {
    // THE IDENTITY, not two separate checks. `ModelDeprecationExposure` guarded only
    // `live`, so a `live: true` read over a catalog of 0 reached its four zero buckets
    // while `ModelLifecycle` refused it — one endpoint, two refusal rules, and the weaker
    // one produced the most flattering output the card can emit.
    const disagreements: string[] = [];
    for (const { label, over } of MATRIX) {
      const payload = exposureRead(over);
      const exposure = exposureFloorFacts(payload) === null;
      const lifecycle = invokedLifecycleView(payload as InvokedLifecycleRead) === null;
      if (exposure !== lifecycle) {
        disagreements.push(`${label}: exposure refused=${exposure}, lifecycle refused=${lifecycle}`);
      }
    }
    expect(disagreements).toEqual([]);
    // NOT VACUOUS: the matrix must actually contain both outcomes, or an identity over an
    // empty-on-both-sides population passes while asserting nothing. This repo has shipped
    // an accounting identity that passed because its offender sets were empty.
    const refusals = MATRIX.filter(m => exposureFloorFacts(exposureRead(m.over)) === null);
    expect(refusals.map(r => r.label).sort()).toEqual([
      'live read over an empty catalog',
      'read failed',
    ]);
    expect(MATRIX.length - refusals.length).toBe(10);
  });

  it('both derive functions report the same truncation, unattributed count and window', () => {
    const rows = MATRIX.map(({ label, over }) => {
      const payload = exposureRead(over);
      const e = exposureFloorFacts(payload);
      const l = invokedLifecycleView(payload as InvokedLifecycleRead);
      return {
        label,
        truncatedAgrees: (e?.truncated ?? 'refused') === (l?.truncated ?? 'refused'),
        unattributedAgrees: (e?.unattributed ?? 'refused') === (l?.unattributed ?? 'refused'),
        windowAgrees: (e?.windowHours ?? 'refused') === (l?.windowHours ?? 'refused'),
      };
    });
    expect(rows.filter(r => !r.truncatedAgrees)).toEqual([]);
    expect(rows.filter(r => !r.unattributedAgrees)).toEqual([]);
    expect(rows.filter(r => !r.windowAgrees)).toEqual([]);
    expect(rows).toHaveLength(MATRIX.length);
  });

  it('an absent field is never coerced to a reassuring measurement', () => {
    /**
     * `?? false` on the truncation flag publishes "the usage query stayed inside its row
     * cap" and `?? 0` on the unattributed count publishes "every call carried a model id",
     * both on a read that said neither. Asserted as VALUES on the derive, not as the
     * absence of a `??` in source — a source assertion is satisfied by the comment
     * describing the line.
     */
    const absent = exposureFloorFacts(
      exposureRead({
        usage_truncated: undefined,
        unattributed_invocations: undefined,
        usage_window_hours: undefined,
      }),
    );
    expect(absent).toBeTruthy();
    expect(absent!.truncated).toBeNull();
    expect(absent!.unattributed).toBeNull();
    expect(absent!.windowHours).toBeNull();

    // Paired positives on the same three values, so a deleted field cannot pass: the
    // measured arms must still come through as the measurements they are.
    const measured = exposureFloorFacts(
      exposureRead({ usage_truncated: false, unattributed_invocations: 0, usage_window_hours: 168 }),
    );
    expect(measured).toBeTruthy();
    expect(measured!.truncated).toBe(false);
    expect(measured!.unattributed).toBe(0);
    expect(measured!.windowHours).toBe(168);
  });

  it('an all-clear needs a POSITIVE statement of completeness, not the absence of a denial', () => {
    // The whole defect in one assertion. Four of these six must be false, and the one that
    // used to be wrong is the third: "nobody said whether the query was truncated" is not
    // "the query was complete".
    const allClear = (over: Partial<AwsLifecycleExposureResponse>) =>
      exposureFloorFacts(exposureRead(over))?.allClear;
    expect(allClear({ exposure_count: 0, usage_truncated: false })).toBe(true);
    expect(allClear({ exposure_count: 0, usage_truncated: true })).toBe(false);
    expect(allClear({ exposure_count: 0, usage_truncated: undefined })).toBe(false);
    expect(allClear({ exposure_count: 1, usage_truncated: false })).toBe(false);
    expect(allClear({ exposure_count: 1, usage_truncated: true })).toBe(false);
    expect(allClear({ exposure_count: 1, usage_truncated: undefined })).toBe(false);
  });

  it('the three row-cap sentences are WORD-FOR-WORD the same on both screens', () => {
    /**
     * A reader who sees "the called model list is a floor" on one screen and an unqualified
     * "Nothing exposed" on the other has been told two different things about ONE
     * measurement. Asserted over `codeOnly` because these are rendered JSX text, with an
     * exact count on each side: a presence check alone is satisfied by a second copy, and
     * a count catches a chip being duplicated into a tooltip as well as one going missing.
     */
    const SENTENCES = [
      'the called model list is a floor: the usage query hit its row cap',
      'usage query stayed inside its row cap',
      'row cap not published',
      'unattributed calls not measured',
      'every call carried a model id',
      'usage window not published',
    ];
    const missing: string[] = [];
    for (const sentence of SENTENCES) {
      const onExposure = occurrences(EXPOSURE_CODE, sentence);
      const onLifecycle = occurrences(LIFECYCLE_CODE, sentence);
      if (onExposure !== 1) missing.push(`ModelDeprecationExposure.tsx x${onExposure}: ${sentence}`);
      if (onLifecycle !== 1) missing.push(`ModelLifecycle.tsx x${onLifecycle}: ${sentence}`);
    }
    expect(missing).toEqual([]);
    expect(SENTENCES).toHaveLength(6);
  });

  it('the all-clear is INSIDE the allClear branch and the emerald tone is gated with it', () => {
    /**
     * Pinned on ORDER inside the ternary rather than on presence, and both operands are
     * checked `> -1` first: an `indexOf` comparison between two misses is `-1 > -1`, which
     * is false and reads as a pass in the inverted form.
     */
    const gate = EXPOSURE_CODE.indexOf('floor?.allClear ? (');
    const clear = EXPOSURE_CODE.indexOf('Nothing exposed.');
    const floorArm = EXPOSURE_CODE.indexOf('No deprecated model in the rows this read returned');
    expect(gate).toBeGreaterThan(-1);
    expect(clear).toBeGreaterThan(-1);
    expect(floorArm).toBeGreaterThan(-1);
    expect(clear).toBeGreaterThan(gate);
    expect(floorArm).toBeGreaterThan(clear);
    // Exactly one all-clear, so it cannot be re-introduced unguarded somewhere else in the
    // same file while this test still passes on the guarded copy.
    expect(occurrences(EXPOSURE_CODE, 'Nothing exposed.')).toBe(1);
    // Emerald is the ACTIVE tone. A zero over a floor gets the UNKNOWN slate instead, which
    // is the half of the fix that works for a reader who never hovers a tooltip.
    expect(occurrences(EXPOSURE_CODE, "floor?.allClear ? 'active' : 'unknown'")).toBe(1);

    /**
     * THE RENDER GATE IS THE FUNCTION, not a second copy of its condition. `const measured
     * = !!data?.live` is one of the function's two refusals, so reverting to it lets a
     * catalog read that returned nothing reach the four zero buckets while the chips beside
     * them are driven by a `floor` that refused. Negative paired with the positive, because
     * a lone negative is satisfied by any rewording of the same mistake.
     */
    expect(occurrences(EXPOSURE_CODE, 'const measured = floor !== null;')).toBe(1);
    expect(EXPOSURE_CODE).not.toContain('const measured = !!data?.live');
  });

  it('the exposure card no longer names the retired usage predicate as its source', () => {
    // `cloudwatch:ListMetrics` has a ~14-day horizon and was replaced by the invocation log
    // group; the badge went on naming it. Negative over `codeOnly` (so the docblock
    // recording the correction cannot satisfy it) PAIRED with the positive that replaced
    // it, because a lone negative passes against any rewording.
    expect(EXPOSURE_CODE).not.toContain('cloudwatch:ListMetrics');
    expect(occurrences(EXPOSURE_CODE, 'data.usage_source')).toBeGreaterThan(0);
    expect(occurrences(EXPOSURE_CODE, 'data?.usage_predicate')).toBeGreaterThan(0);
    // And the degrade note reaches the live arm, not only the not-assessed one.
    expect(occurrences(EXPOSURE_CODE, 'data?.note ?? null')).toBe(1);
  });
});

describe('the canonical response type carries every caveat the producer publishes', () => {
  /**
   * THE POPULATION IS THE BACKEND MODEL, not a list in this file.
   *
   * A hand-kept list of field names is not a gate: deleting an entry passes. The names are
   * parsed out of `LifecycleExposureResponse` in `backend/src/models/govern_models.py`,
   * which is maintained for the application, so a sixth caveat field added there turns this
   * red until `src/api/client.ts` declares it — which is the exact event that produced the
   * defect this file exists for.
   */
  const BACKEND_MODEL = join(
    process.cwd(),
    '..',
    'backend',
    'src',
    'models',
    'govern_models.py',
  );

  function caveatFields(): string[] {
    if (!existsSync(BACKEND_MODEL)) {
      throw new Error(
        `GATE CANNOT RUN: ${BACKEND_MODEL} does not exist. This gate's population is the ` +
          'backend response model; it must not degrade to a hand-kept list or a skip.',
      );
    }
    const py = readFileSync(BACKEND_MODEL, 'utf8');
    const start = py.indexOf('class LifecycleExposureResponse(BaseModel):');
    expect(start).toBeGreaterThan(-1);
    const after = py.indexOf('\nclass ', start + 1);
    const block = py.slice(start, after > -1 ? after : py.length);
    const names = [...block.matchAll(/^ {4}(\w+)\s*:/gm)].map(m => m[1]);
    expect(names.length).toBeGreaterThan(8);
    return names.filter(n => /^(usage_|unattributed_)/.test(n)).sort();
  }

  it('every usage caveat field on the backend response is declared on the client interface', () => {
    const fields = caveatFields();
    // A cardinality pin beside the derivation: a regex that stops matching yields an empty
    // list, and an "every member satisfies" loop over an empty list passes vacuously.
    expect(fields).toEqual([
      'unattributed_invocations',
      'usage_predicate',
      'usage_source',
      'usage_truncated',
      'usage_window_hours',
    ]);

    const start = CLIENT_SRC.indexOf('export interface AwsLifecycleExposureResponse {');
    expect(start).toBeGreaterThan(-1);
    const end = CLIENT_SRC.indexOf('\n}', start);
    expect(end).toBeGreaterThan(start);
    const iface = CLIENT_SRC.slice(start, end);
    const undeclared = fields.filter(f => !new RegExp(`\\n\\s*${f}\\?`).test(iface));
    expect(undeclared).toEqual([]);
  });

  it('ModelLifecycle no longer re-declares the five response fields privately', () => {
    /**
     * THE WORKAROUND WAS THE DEFECT. Re-declaring the fields locally made the caveat
     * readable on that screen alone, so the screen consuming the canonical type had no way
     * to learn a read was truncated. Negative over `codeOnly` (the docblock explaining the
     * deletion quotes the field names, and would satisfy a raw-source assertion) PAIRED
     * with positives proving the file still reads them and still reads them tri-state.
     */
    const fields = caveatFields();
    const localType = LIFECYCLE_CODE.slice(
      LIFECYCLE_CODE.indexOf('export type InvokedLifecycleRead'),
    ).slice(0, 400);
    expect(localType).toContain('Omit<AwsLifecycleExposureResponse');
    const reDeclared = fields.filter(f => localType.includes(`${f}?:`));
    expect(reDeclared).toEqual([]);
    // The two ROW fields are a different story: they are genuinely still absent from
    // `AwsLifecycleExposureRow`, so `ExposureRow` must keep them. Dropping that local type
    // would silently remove the alarmable ids from the table.
    expect(occurrences(LIFECYCLE_CODE, 'observed_forms?: string[]')).toBe(1);
    expect(occurrences(LIFECYCLE_CODE, 'invocations_in_window?: number | null')).toBe(1);
    // And it still reads all three tri-states off the canonical type.
    expect(occurrences(LIFECYCLE_CODE, 'truncated: read.usage_truncated ?? null,')).toBe(1);
    expect(occurrences(LIFECYCLE_CODE, 'unattributed: read.unattributed_invocations ?? null,')).toBe(1);
    expect(occurrences(LIFECYCLE_CODE, 'windowHours: read.usage_window_hours ?? null,')).toBe(1);
  });
});

describe('Optimization publishes a saving only when Cost Explorer quantified one', () => {
  it('a recommendation with no target does not report its whole bill as savings', () => {
    /**
     * `r.target?.estimated_monthly_savings ?? r.current_monthly_cost` put the instance's
     * ENTIRE current cost under a column headed "Savings" whenever Cost Explorer returned
     * neither a target instance nor a Terminate verdict — and the producer does not add that
     * figure to `total_estimated_savings`, so the column and the "/mo saveable" headline
     * above it disagreed in the flattering direction with no visible symptom.
     */
    expect(OPTIMIZATION_CODE).not.toContain('?? r.current_monthly_cost');
    // Paired positives: the measured saving is still published when there IS a target, and
    // the unquantified case is NAMED rather than dropped — suppressing a real measurement
    // is the opposite error.
    expect(occurrences(OPTIMIZATION_CODE, 'usd0(r.target.estimated_monthly_savings)')).toBe(1);
    expect(occurrences(OPTIMIZATION_CODE, 'not quantified')).toBe(1);
    expect(occurrences(OPTIMIZATION_CODE, 'usd0(r.current_monthly_cost)')).toBe(1);
  });

  it('an empty rightsizing result is a measured zero, not a verdict on the fleet', () => {
    /**
     * "your instances are well-sized" asserted a property of every instance in the account
     * out of an absence, in emerald, while suppressing the server's own note — which the
     * NOT-LIVE arm six lines up was already rendering.
     *
     * THE FIRST VERSION OF THIS ASSERTION WAS THE ONE SURVIVOR OF THIS FILE'S MUTATION
     * SWEEP, and it is worth recording because the hole is the shape this repo keeps
     * hitting. It was `not.toContain('your instances are well-sized')` — a case-SENSITIVE
     * literal — and re-introducing the claim as "**Y**our instances are well-sized" left
     * the gate green at 15/15. A one-character diff defeated it. Case and spacing are
     * normalised out now, and the predicate is the CLAIM FAMILY rather than one sentence:
     * any "… instances are …" assertion about the estate is forbidden here, because the
     * defect is making a statement about the fleet at all, not the exact adjective chosen.
     *
     * AND THE SECOND ATTEMPT WENT RED ON THE HONEST CODE, which is the other half of the
     * lesson. `not /well[-\s]?sized/i` over the whole file is unsatisfiable by a surface
     * that has to be ABLE to say "not a finding that every instance is well-sized" — a
     * word-absence predicate cannot tell a claim from its denial. So the adjective is
     * pinned by COUNT and by CONTEXT: exactly one occurrence, inside the denial. Adding the
     * claim back anywhere makes two.
     */
    expect([...OPTIMIZATION_CODE.matchAll(/well[-\s]?sized/gi)]).toHaveLength(1);
    expect(/not a finding that every instance is\s+well-sized/i.test(OPTIMIZATION_CODE)).toBe(true);
    expect(/instances\s+are\s/i.test(OPTIMIZATION_CODE)).toBe(false);
    // Paired positives on the same arm, so the negatives above cannot be satisfied by the
    // arm being deleted: the measured zero must still be published, with its scope.
    expect(/measured zero for this query/i.test(OPTIMIZATION_CODE)).toBe(true);
    expect(/excluded by configuration/i.test(OPTIMIZATION_CODE)).toBe(true);
    expect(occurrences(OPTIMIZATION_CODE, 'rightsizing?.note')).toBe(2);
    expect(occurrences(OPTIMIZATION_CODE, 'rightsizing?.lookback_period')).toBe(1);
    // The emerald all-clear background is gone from that arm. Counted, because the OTHER
    // empty arm (Savings Plans) legitimately keeps its emerald: it already states its own
    // alternative explanation, so exactly one `bg-emerald-50 rounded-lg` must remain.
    expect(occurrences(OPTIMIZATION_CODE, 'bg-emerald-50 rounded-lg px-4 py-3')).toBe(1);
  });
});

describe('the compliance-evidence store states its own standing', () => {
  function coverageRow(over: Partial<FrameworkCoverageResponse> = {}): FrameworkCoverageResponse {
    return {
      framework: 'soc2',
      framework_name: 'SOC 2',
      total_controls: 20,
      covered_controls: 0,
      pending_controls: 20,
      gap_controls: 0,
      coverage_percentage: 0,
      last_updated: null,
      persisted: false,
      note: 'Evidence is held in PROCESS MEMORY only (a class-level dict), not in a database.',
      ...over,
    };
  }

  it('an absent `persisted` is not read as durable, and the note is carried verbatim', () => {
    const stated = evidenceStoreDisclosure([coverageRow()]);
    expect(stated).toBeTruthy();
    expect(stated!.persisted).toBe(false);
    expect(stated!.note).toBe(
      'Evidence is held in PROCESS MEMORY only (a class-level dict), not in a database.',
    );
    expect(stated!.inconsistent).toBe(false);

    // THE DANGEROUS ARM. `client.ts` states the rule in as many words: an ABSENT
    // `persisted` is NOT `true`. Asserted as `null` with a positive, never as
    // `not.toBe(true)` — that matcher passes against `undefined`, so a deleted field would
    // read as a pass.
    const absent = evidenceStoreDisclosure([coverageRow({ persisted: undefined })]);
    expect(absent).toBeTruthy();
    expect(absent!.persisted).toBeNull();
    expect(absent!.inconsistent).toBe(false);

    // A note the server did not publish is `null`, not this page's paraphrase.
    const noNote = evidenceStoreDisclosure([coverageRow({ note: null })]);
    expect(noNote).toBeTruthy();
    expect(noNote!.note).toBeNull();

    // And a response whose rows disagree is reported as disagreeing rather than resolved:
    // no single row can reveal that, which is why the population is the row set.
    const mixed = evidenceStoreDisclosure([
      coverageRow({ persisted: false }),
      coverageRow({ framework: 'iso-42001', persisted: true }),
    ]);
    expect(mixed).toBeTruthy();
    expect(mixed!.inconsistent).toBe(true);
    expect(mixed!.persisted).toBeNull();

    // Nothing read at all is `null`, not a clean sheet.
    expect(evidenceStoreDisclosure([])).toBeNull();
  });

  it('the disclosure renders unless the response positively claims durability', () => {
    // The render guard is `persisted === true && !inconsistent`. Asserted through the
    // derive's own fields so the rule is checked by value; the source pin beside it only
    // establishes that the renderer consults those fields and does so exactly once.
    expect(occurrences(OPS_COMPLIANCE_CODE, 'disclosure.persisted === true && !disclosure.inconsistent')).toBe(1);
    expect(occurrences(OPS_COMPLIANCE_CODE, '<StoreDisclosure rows={rows} />')).toBe(1);
    // The paraphrase survives only as a fallback, and the fallback says it is partial.
    const fallback = OPS_COMPLIANCE_CODE.indexOf('disclosure.note ?? (');
    expect(fallback).toBeGreaterThan(-1);
    expect(occurrences(OPS_COMPLIANCE_CODE, 'is not the')).toBeGreaterThan(0);
  });
});

describe('an auditor-facing export cannot imply tamper-evidence it does not have', () => {
  function report(over: Record<string, unknown> = {}) {
    return {
      report_id: 'rpt-0001',
      framework: 'soc2' as const,
      framework_name: 'SOC 2',
      coverage_percentage: 0,
      total_controls: 20,
      covered_controls: 0,
      pending_controls: 20,
      gap_controls: 0,
      control_coverages: [],
      evidence_items: [],
      gaps: [],
      generated_at: '2026-11-20T00:00:00Z',
      generated_by: 'system',
      validity_days: 90,
      persisted: false,
      note: 'nothing here is tamper-evident',
      ...over,
    };
  }

  function exportPackage(over: Partial<EvidenceExport> = {}): EvidenceExport {
    return {
      export_id: 'exp-0001',
      framework: 'soc2',
      framework_name: 'SOC 2',
      export_format: 'json',
      generated_at: '2026-11-20T00:00:00Z',
      generated_by: 'system',
      organization: 'AVA Platform',
      reporting_period_start: '2026-08-22T00:00:00Z',
      reporting_period_end: '2026-11-20T00:00:00Z',
      report: report() as unknown as EvidenceExport['report'],
      evidence_summary: {},
      attestation_statement: 'AVA attests that the evidence in this package is complete.',
      persisted: false,
      note: 'nothing here is tamper-evident',
      ...over,
    };
  }

  it('a package is auditable only when it positively says its evidence was stored', () => {
    expect(exportStanding(exportPackage()).auditable).toBe(false);
    expect(exportStanding(exportPackage()).persisted).toBe(false);
    // BOTH halves, and the test's first version got this wrong in the gate's favour: it
    // flipped only the outer `persisted` and expected `auditable`, while the nested report
    // still said `false` — so the function correctly reported an INCONSISTENT package and
    // the assertion was asking it to call a self-contradicting package auditable.
    expect(
      exportStanding(
        exportPackage({ persisted: true, note: null, report: report({ persisted: true }) as never }),
      ).auditable,
    ).toBe(true);

    // ABSENT IS NOT DURABLE, on either half. The outer field is preferred and the nested
    // report's is the fallback, so a package that drops the outer one still discloses.
    const outerAbsent = exportStanding(
      exportPackage({ persisted: undefined, report: report({ persisted: false }) as never }),
    );
    expect(outerAbsent.persisted).toBe(false);
    expect(outerAbsent.auditable).toBe(false);

    const bothAbsent = exportStanding(
      exportPackage({ persisted: undefined, report: report({ persisted: undefined }) as never }),
    );
    expect(bothAbsent.persisted).toBeNull();
    expect(bothAbsent.auditable).toBe(false);

    // A package whose two halves disagree is NOT auditable even when the outer half claims
    // durability: that disagreement is a worse finding than either value.
    const split = exportStanding(
      exportPackage({ persisted: true, report: report({ persisted: false }) as never }),
    );
    expect(split.inconsistent).toBe(true);
    expect(split.auditable).toBe(false);
  });

  it('the DOWNLOADED package carries the disclosure, and carries it when the server omitted one', () => {
    /**
     * The file leaves the building, so this is the assertion that matters most in the whole
     * sweep. `persisted` and `note` are OPTIONAL on the wire, so serialising `exp` alone
     * made the artifact's honesty contingent on the producer: an older backend yields a
     * JSON document carrying an `attestation_statement`, a coverage percentage and a
     * per-control table with nothing anywhere in it saying the evidence came from a
     * process-memory dict with no chain of custody.
     */
    const stated = exportDownloadPayload(exportPackage()) as Record<string, any>;
    expect(stated._ava_export_standing.persisted).toBe(false);
    expect(stated._ava_export_standing.durable_and_auditable).toBe(false);
    expect(stated._ava_export_standing.server_note).toBe('nothing here is tamper-evident');
    expect(String(stated._ava_export_standing.disclosure)).toContain(
      'no hash chain, digest or chain of custody',
    );
    expect(String(stated._ava_export_standing.disclosure)).toContain('tamper-evident');
    // Nothing the server said is edited or dropped — only added to.
    expect(stated.attestation_statement).toBe(
      'AVA attests that the evidence in this package is complete.',
    );
    expect(stated.export_id).toBe('exp-0001');

    // THE ABSENT CASE, which is the one a source-text gate would never have reached.
    const silent = exportDownloadPayload(
      exportPackage({
        persisted: undefined,
        note: undefined,
        report: report({ persisted: undefined, note: undefined }) as never,
      }),
    ) as Record<string, any>;
    expect(silent._ava_export_standing.persisted).toBeNull();
    expect(silent._ava_export_standing.durable_and_auditable).toBe(false);
    expect(silent._ava_export_standing.server_note).toBeNull();
    expect(String(silent._ava_export_standing.disclosure)).toContain('does not state');
    // Paired positive: silence must still produce a sentence, not an empty field that reads
    // as assurance by omission.
    expect(String(silent._ava_export_standing.disclosure).length).toBeGreaterThan(40);

    // And a durable package is allowed to say so.
    const durable = exportDownloadPayload(
      exportPackage({ persisted: true, note: null, report: report({ persisted: true }) as never }),
    ) as Record<string, any>;
    expect(durable._ava_export_standing.durable_and_auditable).toBe(true);
    expect(durable._ava_export_standing.persisted).toBe(true);
  });
});
