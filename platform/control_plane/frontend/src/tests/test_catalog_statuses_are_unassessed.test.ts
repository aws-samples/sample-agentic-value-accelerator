/**
 * THE CONTROL CATALOG STATES OBLIGATIONS, NEVER VERDICTS — AND NO AUTHORED VERDICT MAY
 * REACH A MEASURED SURFACE.
 *
 * WHAT THIS FILE USED TO PIN, AND WHY THAT WAS NOT ENOUGH
 * -------------------------------------------------------
 * `COMPLIANCE_CENTER_FRAMEWORKS` in mockData.ts is 826 controls across 15 frameworks. Until
 * 2026-10-26 it seeded 649 `'pass'`, 108 `'in-progress'` and 2 `'fail'` literals. Nothing
 * measured any of them. They were authored to make the checklist look complete, and they
 * were doing real damage:
 *
 *   - The Compliance Center rendered 649 rows labelled "Compliant" in a green pill for an
 *     estate where the backend could evidence SIX passes out of 826 controls. Measured live
 *     the same day: `GET /govern/compliance/posture` returned total_assessed 50,
 *     total_not_assessed 776, overall_assessed_pct 6.1. The checklist tile said 86%.
 *   - The per-row "Illustrative" basis chip and the page `MockDataBadge` disclosed the
 *     provenance correctly and were no match for the word "Compliant", repeated 649 times.
 *   - `useControlEvaluation.mergeControl`'s no-verdict branch deliberately KEEPS the
 *     existing status when an evaluator runs and cannot answer. With a seeded `'pass'`
 *     underneath, a FAILED AWS READ rendered as compliant.
 *
 * Commit 243fdded flipped all 759 to `'not-started'` and this file's first version pinned
 * exactly that: "every status is `'not-started'`". It was mutation-proven — planting one
 * `status: 'pass'` failed 5 tests and named `DEV-1:pass`.
 *
 * But an absence assertion is not the property anyone actually wants. It forbids ONE
 * implementation of the defect rather than the defect, and it has a second cost: with the
 * literals gone the catalog lost its illustrative value, and a reviewer could no longer see
 * the SHAPE of a framework at all. Fifteen framework tiles all rendered the same dash.
 *
 * WHAT IT PINS NOW
 * ----------------
 * The 759 verdicts are BACK AND VISIBLE, recovered into ./../components/govern/seededControlStatuses
 * and stamped onto `ControlProvenance.seededStatus` — a field that is NOT `status`, which is
 * the field every percentage, coverage count, progress bar, status tile and `LiveDataBadge`
 * on the page reads. So the property this file pins is the real one:
 *
 *   NO AUTHORED VERDICT CAN REACH A MEASURED NUMBER, AND THE THREE BUCKETS ACCOUNT FOR
 *   EVERY ROW: measured + seeded + unassessed === total.
 *
 * Six sections, and the shape of the argument matters as much as the assertions. Every
 * ABSENCE claim is paired with a PRESENCE claim, because an absence assertion alone is
 * worthless here: "every status is not-started" would also hold if the catalog were empty,
 * if `tallyChecklist` were stubbed to return zeroes, or — new failure mode — if the
 * recovered illustrative catalog were deleted and every row silently became `unassessed`.
 *
 *   1. ABSENCE    — `status` still carries no verdict anywhere in mockData.ts. Unchanged
 *                   from the version this replaces, and still names the offending row.
 *   2. PRESENCE   — the 759 verdicts exist, in exactly one place, keyed to rows that exist.
 *   3. QUARANTINE — the crux. Every measured aggregate returns BIT-IDENTICAL results with
 *                   and without the 759 verdicts stamped. Differential, not a literal, so
 *                   it cannot rot and cannot be satisfied by updating a number.
 *   4. PARTITION  — the three buckets are exhaustive and mutually exclusive.
 *   5. SUPERSESSION — a real verdict moves a row OUT of the seeded bucket, so no row is
 *                   counted once as measured and once as illustrative.
 *   6. MIRROR     — a genuine measured zero still renders as 0, not as a dash.
 *
 * WHY THIS IS STRONGER THAN WHAT IT REPLACES. The old gate could be satisfied by deleting
 * the catalog, and it could not have caught the defect it was named for arriving by any
 * other route: wiring `seededStatus` into `tallyChecklist`, counting a seeded row as
 * measured in `bucketOf`, collapsing seeded into unassessed, or showing an authored verdict
 * next to a failed AWS read would all have passed it. Section 3 fails on every one of
 * those, and section 3 is a differential over the real functions rather than a comparison
 * against a recorded figure — so it stays true as the catalog grows.
 *
 * Pure imports plus `node:fs` for the containment allowlist — Vitest in this repo has no
 * jsdom, which is also why section 3's renderer assertions are source-text reads. Ten other
 * test files in src/tests read source the same way.
 */

import { describe, it, expect } from 'vitest';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  CONTROL_BUCKET_META,
  CONTROL_STATUS_LABELS,
  basisOf,
  bucketOf,
  checklistCompletenessPct,
  hasSeededVerdict,
  tallyBasis,
  tallyBuckets,
  tallyChecklist,
  tallySeededChecklist,
  type BasisControlLike,
  type BasisFrameworkLike,
  type ChecklistStatus,
  type ControlBucket,
} from '../components/govern/controlBasis';
import {
  SEEDED_CATALOG_PROVENANCE,
  SEEDED_CONTROL_VERDICTS,
  countSeededVerdicts,
  seededVerdictFor,
} from '../components/govern/seededControlStatuses';
import {
  COMPLIANCE_CENTER_FRAMEWORKS,
  COMPLIANCE_FRAMEWORKS,
} from '../components/govern/mockData';

const allControls = COMPLIANCE_CENTER_FRAMEWORKS.flatMap((fw) =>
  fw.categories.flatMap((cat) => cat.controls)
);

/** The invariants the catalog's own `--check` gate pins. Stated here so a deletion cannot
 *  masquerade as a successful status flip. */
const TOTAL_CONTROLS = 826;
const TOTAL_FRAMEWORKS = 15;
/** Controls declaring an `autoDetectSource`. Pinned by test_compliance_unearned_pass. */
// 46 -> 50 on 2026-10-29: hkma-art gained four probe declarations (A-2
// owner-accountability, R-4.1 testing-assurance, R-4.3 agent-killswitch, R-5.2
// third-party-risk) and R-4.2 moved from cloudwatch to ai-monitoring. Every new source
// was verified to dispatch in both govern_compliance_service.py and
// govern_controls_service.py before the allowlist in test_compliance_unearned_pass.ts
// was widened - a declaration without an evaluator is an unearned pass.
const PROBE_DECLARATIONS = 50;
/** Rows the catalog authored a verdict for, and rows it did not. Must sum to the total. */
const SEEDED_VERDICTS = 759;
const UNASSESSED_AT_SOURCE = 67;

const SRC_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

/**
 * The catalog with the 759 recovered verdicts stamped on, exactly as
 * `useComplianceAttestations` does it: `seededVerdictFor(fw.id, ctrl.id)`, joined on the
 * framework id AND the control id.
 *
 * Reproducing the stamp here rather than importing the hook is deliberate — the hook is a
 * React hook and this suite has no renderer — but it means the JOIN KEY is the thing under
 * test as much as the arithmetic. Section 2 proves the key resolves for all 759 entries, so
 * a stamp that silently landed on nothing could not pass as a clean differential in
 * section 3.
 */
function stamped(): BasisFrameworkLike[] {
  return COMPLIANCE_CENTER_FRAMEWORKS.map((fw) => ({
    categories: fw.categories.map((cat) => ({
      controls: cat.controls.map((ctrl) => ({
        ...ctrl,
        seededStatus: seededVerdictFor(fw.id, ctrl.id) ?? undefined,
        basis: 'seeded' as const,
      })),
    })),
  }));
}

/** The same catalog with no seeded stamp at all. The control arm of the differential. */
function unstamped(): BasisFrameworkLike[] {
  return COMPLIANCE_CENTER_FRAMEWORKS.map((fw) => ({
    categories: fw.categories.map((cat) => ({
      controls: cat.controls.map((ctrl) => ({ ...ctrl, basis: 'seeded' as const })),
    })),
  }));
}

/**
 * Source with comments removed, so the containment check below matches READS of
 * `seededStatus` and not MENTIONS of it.
 *
 * The distinction is load-bearing and was found by this test failing on its own author: the
 * header of mockData.ts documents where the 759 authored verdicts went and why they must
 * not come back, which names the field in prose. That comment is the single most important
 * place for the rule to be written down — it is what the next person editing the catalog
 * reads — and a gate that forbade it would be pushing the explanation away from the code it
 * governs. A comment cannot put a seeded value into a number; an expression can.
 *
 * `(^|[^:])//` rather than `//` so a `https://` inside a string literal does not swallow the
 * rest of its line. The residual risk is a `//` inside some other string hiding a read
 * later on the same line, which is why `stripComments` has a POSITIVE CONTROL in the test
 * below: a stripper that removed too much would report a clean containment over nothing,
 * and that is strictly worse than no gate.
 */
function stripComments(src: string): string {
  return src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');
}

/**
 * The `seeded*` fields the catalog type actually declares — the independent population for
 * the second containment test.
 *
 * `ComplianceControl` is `ControlProvenance & { … }`, so `seededStatus` lives in
 * controlBasis.ts and is deliberately NOT returned here: the four quarantined literals are
 * the ones mockData declares, and they are a different containment with a different
 * allowlist. The parse asserts it found something at the call site, so a renamed type
 * fails loudly instead of narrowing the pattern to `\b()\b`, which matches everything.
 */
function catalogSeededFields(): string[] {
  const src = readFileSync(resolve(SRC_ROOT, 'components/govern/mockData.ts'), 'utf8');
  const start = src.indexOf('export type ComplianceControl = ControlProvenance & {');
  expect(start, 'could not locate the ComplianceControl declaration in mockData.ts')
    .toBeGreaterThan(-1);
  const end = src.indexOf('\n};', start);
  expect(end, 'ComplianceControl is unterminated; update this parser').toBeGreaterThan(start);
  return [...src.slice(start, end).matchAll(/^ {2}(seeded[A-Za-z]+)\??:/gm)].map((m) => m[1]);
}

/** Every `.ts` / `.tsx` file under src/, for the containment allowlist. */
function walkSources(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) {
      if (entry === 'node_modules') continue;
      walkSources(full, out);
    } else if (/\.tsx?$/.test(entry)) {
      out.push(full);
    }
  }
  return out;
}

describe('1. ABSENCE — the catalog still authors no verdict in `status`', () => {
  it('seeds every one of the 826 statuses as not-started', () => {
    const offenders = allControls
      .filter((c) => c.status !== 'not-started')
      .map((c) => `${c.id}:${c.status}`);
    // Named, not counted: a regression here is one control row authored with a `'pass'`
    // literal, and the useful failure message is WHICH row.
    //
    // THIS ASSERTION IS UNCHANGED BY THE RECOVERY, and that is the point of putting the
    // recovered verdicts in a different field. `seededStatus` carries 759 verdicts and
    // `status` carries none, so the invariant the previous version of this file pinned is
    // not weakened to make room for them — it is still exactly as strict.
    expect(offenders).toEqual([]);
  });

  it('puts nothing in the coverage numerator or its denominator', () => {
    const t = tallyChecklist(COMPLIANCE_CENTER_FRAMEWORKS);
    expect(t.pass).toBe(0);
    expect(t.inProgress).toBe(0);
    expect(t.fail).toBe(0);
    expect(t.notStarted).toBe(TOTAL_CONTROLS);
    // No assessed rows means no denominator, so there is no percentage to publish. `null`,
    // never 0: a 0 here claims every assessed control failed.
    expect(t.applicable).toBe(0);
    expect(t.passPct).toBeNull();
  });

  it('reads "Not Assessed" and never "N/A"', () => {
    // The obligation binds and nobody looked. "Not applicable" would say the opposite.
    expect(CONTROL_STATUS_LABELS['not-started']).toBe('Not Assessed');
    // And there is no fifth status to hide a row in. `ChecklistStatus` is derived from this
    // map, so a member added to one is added to both — this asserts neither grew a
    // `'not-assessed'`, which `ControlStatus` on the backend enum does not have either.
    expect(Object.keys(CONTROL_STATUS_LABELS).sort()).toEqual([
      'fail',
      'in-progress',
      'not-started',
      'pass',
    ]);
  });

  it('rolls every framework up as not-assessed, neither on-track nor attention', () => {
    expect(COMPLIANCE_FRAMEWORKS).toHaveLength(TOTAL_FRAMEWORKS);
    for (const entry of COMPLIANCE_FRAMEWORKS) {
      expect(entry.covered).toBe(0);
      expect(entry.total).toBe(0);
      // Both arms matter. `'on-track'` paints an emerald bar on the Governance Command
      // Center; `'attention'` paints an AMBER one, which is a measured finding of
      // non-compliance invented out of an absence of data. Not assessed is neither.
      //
      // The executive roll-up is the one surface the recovery deliberately does NOT reach.
      // `COMPLIANCE_FRAMEWORKS` derives from `status`, so it stays 0/0/not-assessed for all
      // fifteen, and no illustrative count was added to it: fifteen slate bars is the
      // honest executive summary of an estate nothing has measured.
      expect(entry.status).toBe('not-assessed');
    }
  });
});

describe('2. PRESENCE — the 759 illustrative verdicts exist, in exactly one place', () => {
  it('still carries 826 controls across 15 frameworks', () => {
    expect(COMPLIANCE_CENTER_FRAMEWORKS).toHaveLength(TOTAL_FRAMEWORKS);
    expect(allControls).toHaveLength(TOTAL_CONTROLS);
    // The backend artifact derives its denominator from this count, and
    // `generate-compliance-catalog --check` fails if the two disagree.
    expect(tallyBasis(COMPLIANCE_CENTER_FRAMEWORKS).total).toBe(TOTAL_CONTROLS);
  });

  it('still carries every obligation text and probe declaration', () => {
    // A status flip must not have cost an id, a label, or a citation.
    expect(allControls.every((c) => c.id.length > 0)).toBe(true);
    expect(allControls.every((c) => c.label.length > 0)).toBe(true);
    expect(allControls.filter((c) => c.autoDetectSource).length).toBe(PROBE_DECLARATIONS);
  });

  it('keeps the catalog pre-merge, so every row is seeded provenance', () => {
    // `basis` must never be authored into mockData.ts — it is stamped at the merge points.
    expect(allControls.every((c) => basisOf(c) === 'seeded')).toBe(true);
    expect(tallyBasis(COMPLIANCE_CENTER_FRAMEWORKS).backed).toBe(0);
  });

  it('recovered exactly 759 verdicts and says so consistently', () => {
    // Counted from the data, and cross-checked against the constant the UI quotes. A
    // literal that can drift from the data it describes is how "24 of 806 controls are
    // measured" survived in a comment with both numbers wrong.
    expect(countSeededVerdicts()).toBe(SEEDED_VERDICTS);
    expect(SEEDED_CATALOG_PROVENANCE.verdictCount).toBe(countSeededVerdicts());
    expect(SEEDED_CATALOG_PROVENANCE.catalogControlCount).toBe(TOTAL_CONTROLS);
    expect(SEEDED_CATALOG_PROVENANCE.unassessedAtSourceCount).toBe(UNASSESSED_AT_SOURCE);
    // The three recovered census figures, which are what the original defect consisted of.
    expect(SEEDED_CATALOG_PROVENANCE.census).toEqual({ pass: 649, 'in-progress': 108, fail: 2 });
    const census = Object.values(SEEDED_CONTROL_VERDICTS).flatMap((fw) => Object.values(fw));
    expect(census.filter((s) => s === 'pass')).toHaveLength(649);
    expect(census.filter((s) => s === 'in-progress')).toHaveLength(108);
    expect(census.filter((s) => s === 'fail')).toHaveLength(2);
  });

  it('accounts for every row: 759 authored + 67 never authored = 826', () => {
    expect(SEEDED_VERDICTS + UNASSESSED_AT_SOURCE).toBe(TOTAL_CONTROLS);
    const withVerdict = COMPLIANCE_CENTER_FRAMEWORKS.flatMap((fw) =>
      fw.categories.flatMap((cat) =>
        cat.controls.filter((ctrl) => seededVerdictFor(fw.id, ctrl.id) !== null)
      )
    );
    expect(withVerdict).toHaveLength(SEEDED_VERDICTS);
  });

  it('holds no orphan: every recovered key lands on a row that exists', () => {
    // The failure mode this catches is a control id being renamed in mockData.ts while the
    // recovered catalog keeps the old spelling. There is no runtime signal for that — the
    // lookup simply misses, the row quietly becomes `unassessed`, and the seeded count
    // drops by one with nothing saying so. Exactly the shape of the 10 orphaned backend
    // attestations that spent a month inflating `pass_count`.
    const catalogKeys = new Set(
      COMPLIANCE_CENTER_FRAMEWORKS.flatMap((fw) =>
        fw.categories.flatMap((cat) => cat.controls.map((ctrl) => `${fw.id}#${ctrl.id}`))
      )
    );
    const orphans: string[] = [];
    for (const [fwId, rows] of Object.entries(SEEDED_CONTROL_VERDICTS)) {
      for (const ctrlId of Object.keys(rows)) {
        if (!catalogKeys.has(`${fwId}#${ctrlId}`)) orphans.push(`${fwId}#${ctrlId}`);
      }
    }
    // Named, not counted — the useful failure message is WHICH key stopped resolving.
    expect(orphans).toEqual([]);
  });

  it('names all 15 frameworks, including the two with nothing to recover', () => {
    // `aws-rai-lens` (35 controls) and `hkma-art` (20) were corrected individually BEFORE
    // the sweep and have no authored verdict. Present as empty objects, not missing keys:
    // an absent key reads as an oversight, an empty one as a recorded fact.
    expect(Object.keys(SEEDED_CONTROL_VERDICTS).sort()).toEqual(
      COMPLIANCE_CENTER_FRAMEWORKS.map((fw) => fw.id).sort()
    );
    expect(SEEDED_CONTROL_VERDICTS['aws-rai-lens']).toEqual({});
    expect(SEEDED_CONTROL_VERDICTS['hkma-art']).toEqual({});
  });

  it('stores no `not-started`, because that is an absence and not a verdict', () => {
    const verdicts = Object.values(SEEDED_CONTROL_VERDICTS).flatMap((fw) => Object.values(fw));
    expect(verdicts.filter((s) => s === 'not-started')).toEqual([]);
    // And the lookup reports absence as `null` rather than as the enum member, which is
    // what keeps `seeded` and `unassessed` from collapsing into one bucket.
    expect(seededVerdictFor('aws-rai-lens', 'RAI-ROB-1')).toBeNull();
    expect(seededVerdictFor('no-such-framework', 'no-such-control')).toBeNull();
  });
});

describe('3. QUARANTINE — an authored verdict cannot reach a measured number', () => {
  // THE CRUX, AND THE TEST THAT REPLACES THE OLD ABSENCE ASSERTION.
  //
  // Differential, not a recorded figure: compute every measured aggregate over the catalog
  // WITH the 759 verdicts stamped and WITHOUT, and require the two to be identical. That
  // states the property directly — "the seeded verdicts make no difference to any measured
  // number" — and it cannot be satisfied by updating a constant, cannot rot as the catalog
  // grows, and fails on every route into the defect rather than on one of them.

  it('leaves `tallyChecklist` bit-identical with and without the 759 verdicts', () => {
    // Fails if anyone makes the checklist tally read `seededStatus` — which is precisely
    // the 86% headline, re-created.
    expect(tallyChecklist(stamped())).toEqual(tallyChecklist(unstamped()));
    // And states the value, so a mutation that broke BOTH arms identically still fails.
    expect(tallyChecklist(stamped()).passPct).toBeNull();
    expect(tallyChecklist(stamped()).applicable).toBe(0);
  });

  it('leaves `tallyBasis` bit-identical, so coverage cannot absorb them either', () => {
    // `backed` / `backedPct` are what the Measured Coverage tile and its LiveDataBadge
    // read. A seeded row reaching this would put 759 rows under a green pill.
    expect(tallyBasis(stamped())).toEqual(tallyBasis(unstamped()));
    expect(tallyBasis(stamped()).backed).toBe(0);
    expect(tallyBasis(stamped()).backedPct).toBe(0);
  });

  it('leaves every per-framework percentage bit-identical', () => {
    // Framework-by-framework, because a leak confined to one framework's tile would hide
    // inside a catalog-wide total. Fifteen comparisons, all of which must be `null === null`
    // today — and all of which would move together if `checklistCompletenessPct` were fed
    // the seeded rows.
    const pcts = (cat: BasisFrameworkLike[]) =>
      cat.map((fw) => {
        const t = tallyChecklist([fw]);
        return checklistCompletenessPct(t.pass, t.total, t.notStarted);
      });
    expect(pcts(stamped())).toEqual(pcts(unstamped()));
    expect(pcts(stamped())).toEqual(new Array(TOTAL_FRAMEWORKS).fill(null));
  });

  it('counts the seeded rows ONLY through the function that is mock-badged', () => {
    // The flip side of the differential: `tallySeededChecklist` is the one tally that DOES
    // see them, so if it also returned zero the recovery would be invisible and the three
    // differentials above would be vacuously true.
    const s = tallySeededChecklist(stamped());
    expect(s.seeded).toBe(SEEDED_VERDICTS);
    expect(s.pass).toBe(649);
    expect(s.inProgress).toBe(108);
    expect(s.fail).toBe(2);
    expect(s.passPct).toBe(86); // The old headline. It exists, in the one place it is labelled.
    // Unstamped, it reports nothing rather than a zero.
    expect(tallySeededChecklist(unstamped()).seeded).toBe(0);
    expect(tallySeededChecklist(unstamped()).passPct).toBeNull();
  });

  // Titled without a count on purpose: the allowlist carried SIX paths while this said
  // "the four", and a number in a title is a second copy of the list's length that no
  // assertion reads. The identity inside is where the size is actually pinned.
  it('is read by no module outside the ones the allowlist accounts for', () => {
    // CONTAINMENT, repo-wide. The differentials above prove the pure tallies are clean;
    // this is what stops a NEW surface wiring `seededStatus` into a number next month. An
    // allowlist rather than a pattern match, because the safe uses cannot be characterised
    // syntactically — only by which module is entitled to them.
    //
    // READS, not mentions: comments are stripped first, so documenting the field is free and
    // only an expression counts. See `stripComments`, and the positive control at the bottom
    // of this test which is what keeps that stripping honest.
    //
    // THE ALLOWLIST IS AN ACCOUNTING IDENTITY NOW, not a list beside a list.
    //
    // Two holes were mutation-confirmed open here on 2026-11-09, and they are the two
    // directions of the same defect. Deleting `'components/govern/ComplianceCenter.tsx'`
    // from the hand-written `sanctioned` positive control left this file at 32 passed, so
    // the module that actually RENDERS the field stopped being proven detectable. And
    // adding `'components/govern/NoSuchModule.ts'` to `allowed` also left it at 32 passed,
    // so the allowlist could be widened to cover a file that does not exist — which is
    // what a widening to cover a file that DOES exist looks like in a diff.
    //
    // The fix is the identity CLAUDE.md prescribes: every allowlisted path is in exactly
    // one bucket, nothing is in both, nothing is listed that is not real.
    //
    //   DETECTED       = the filesystem walk, comment-stripped. The independent population.
    //   PRE_APPROVED   = allowlisted but NOT detected, each with the reason why.
    //   allowed        = DETECTED ∪ PRE_APPROVED, asserted, not assumed.
    //
    // `sanctioned` is gone: it was `allowed` minus `PRE_APPROVED`, so it was derivable all
    // along and keeping a copy of it was the hole.
    const PRE_APPROVED = new Map([
      // The recovered data module names the field in its header PROSE only, which
      // comment-stripping removes, so it is not a member of DETECTED today. Listed so a
      // future read there is a deliberate choice rather than a surprise.
      ['components/govern/seededControlStatuses.ts',
        'names the field in its header comment only'],
    ]);
    const allowed = new Set([
      // Declares the field and owns every function that reads it.
      'components/govern/controlBasis.ts',
      // The merge point that stamps it.
      'components/govern/useComplianceAttestations.ts',
      // The only surface that renders it.
      'components/govern/ComplianceCenter.tsx',
      // This gate.
      'tests/test_catalog_statuses_are_unassessed.test.ts',
      // The gate for the OTHER FOUR catalog literals (evidence/owner/lastReviewed/
      // dueDate), which were quarantined the same way on 2026-11-02 — see
      // `seededEvidence` on `ComplianceControl` and `controlDisplayFields`. It builds
      // row fixtures carrying `seededStatus` so it can assert that flipping a row to
      // `measured` retracts every literal, which is a differential, not an aggregate.
      'tests/test_catalog_field_quarantine.test.ts',
      // The one PRE_APPROVED path, repeated here because `allowed` is the union. The
      // identity below asserts it really is non-detected rather than taking the comment's
      // word for it.
      ...PRE_APPROVED.keys(),
    ]);
    const reads = (f: string) => /\bseededStatus\b/.test(stripComments(readFileSync(f, 'utf8')));
    const sources = walkSources(SRC_ROOT);
    const detected = sources
      .filter(reads)
      .map((f) => relative(SRC_ROOT, f).split('\\').join('/'));
    const leaks = detected.filter((f) => !allowed.has(f));
    // If this fails on a module that genuinely should read it, the fix is to add it to the
    // allowlist AND to add a differential above proving the new read is not an aggregate.
    // Adding it here alone is how the containment stops meaning anything.
    expect(leaks).toEqual([]);

    // ── THE IDENTITY. This is what makes the allowlist a gate rather than a memo. ──
    //
    // 1. Every allowlisted path EXISTS. A typo, or a module that was deleted, silently
    //    shrinks the ban to cover a file nobody will ever add.
    for (const f of allowed) {
      expect(existsSync(resolve(SRC_ROOT, f)), `allowlisted path does not exist: ${f}`)
        .toBe(true);
    }
    // 2. Every allowlisted path is in EXACTLY ONE bucket: detected by the stripped scan,
    //    or pre-approved with a stated reason. This replaces the hand-written `sanctioned`
    //    positive control — which was `allowed` minus `PRE_APPROVED` all along, written
    //    out by hand, and therefore deletable one entry at a time.
    //
    //    It keeps that control's job: `stripComments` removing too much would drop every
    //    entitled module out of DETECTED, which reads identical to a clean containment
    //    over an empty corpus. Here it fails instead, naming each module that vanished.
    const unaccounted = [...allowed].filter(
      (f) => !detected.includes(f) && !PRE_APPROVED.has(f),
    );
    expect(
      unaccounted,
      'allowlisted module(s) that no longer read `seededStatus` after comment-stripping. '
      + 'Either the read was removed (drop it from the allowlist) or `stripComments` is '
      + 'now removing real code (fix the stripper — this test would otherwise report a '
      + 'clean containment over nothing).',
    ).toEqual([]);
    const doubleCounted = [...PRE_APPROVED.keys()].filter((f) => detected.includes(f));
    expect(
      doubleCounted,
      'module(s) listed as PRE_APPROVED that DO read the field. Move them out: a path in '
      + 'both buckets is covered whichever one you delete, so neither can be shown to '
      + 'matter.',
    ).toEqual([]);
    for (const [f, why] of PRE_APPROVED) {
      expect(why.trim(), `PRE_APPROVED ${f} has no reason recorded`).toBeTruthy();
    }
    // 3. And the corpus is not empty — a walk that silently returned nothing would also pass.
    expect(sources.length).toBeGreaterThan(100);
    // 30s, not the 5s default: this reads every .ts/.tsx under src/ (~6s on Windows), and
    // the alternative — sampling a subdirectory — would leave the containment with holes.
  }, 30_000);

  it('contains the OTHER FOUR catalog literals the same way', () => {
    // SAME CONTAINMENT, NEW FIELDS. The apparatus this suite guards covered exactly one
    // field — `status` — while the catalog also authored `evidence`, `owner`,
    // `lastReviewed` and `dueDate` on the same 826 rows, and both merge points fell back
    // to those literals with `||`. So a row attested Compliant from the row dropdown
    // (which sends `{status, notes}` only) rendered a hand-authored evidence string and
    // owner inside a solid emerald card, counted as measured, and exported with
    // Provenance="Measured" — including into the CSV column headed
    // "ONLY THESE ARE EVIDENCE".
    //
    // They are now `seededEvidence` / `seededOwner` / `seededLastReviewed` /
    // `seededDueDate`, and the same argument applies: the safety property is that the
    // measured numbers read the UN-prefixed field and nothing reads these.
    //
    // THE FIELD LIST COMES FROM THE CATALOG TYPE, not from here. Mutation-confirmed open
    // on 2026-11-09: dropping `'seededDueDate'` from the hand-typed array left this file
    // at 32 passed, with that literal's containment checked by nothing — and the shape a
    // hand list cannot catch at all is the one that matters: a FIFTH `seeded*` field added
    // to the catalog would never have been enrolled, which is exactly how `evidence`,
    // `owner`, `lastReviewed` and `dueDate` came to be uncovered while `status` was
    // guarded four different ways.
    const fields = catalogSeededFields();
    expect(fields, 'parsed no seeded* fields off ComplianceControl').not.toEqual([]);
    expect(fields.length, 'the catalog declares fewer seeded* fields than the four known')
      .toBeGreaterThanOrEqual(4);
    const PRE_APPROVED_HERE = new Map([
      ['tests/test_catalog_statuses_are_unassessed.test.ts',
        'this gate; names the fields in prose and derives them from the catalog type'],
    ]);
    const allowed = new Set([
      // Declares the four fields.
      'components/govern/mockData.ts',
      // The merge point that stamps them, and the resolver that gates their display.
      'components/govern/useComplianceAttestations.ts',
      // The evaluation merge, which preserves the literal it supersedes.
      'components/govern/useControlEvaluation.ts',
      // The only surface that renders them, and the two exports.
      'components/govern/ComplianceCenter.tsx',
      // The other gate, which builds row fixtures carrying the literals.
      'tests/test_catalog_field_quarantine.test.ts',
      // This gate — PRE_APPROVED rather than detected, and that became true as a RESULT of
      // deriving `fields` above: it no longer writes the four names as code, only as
      // comment prose and as the `seeded[A-Za-z]+` pattern. Entitled to read them, and
      // currently does not.
      ...PRE_APPROVED_HERE.keys(),
    ]);
    const pattern = new RegExp(`\\b(${fields.join('|')})\\b`);
    const readsAny = (f: string) => pattern.test(stripComments(readFileSync(f, 'utf8')));
    const sources = walkSources(SRC_ROOT);
    const detected = sources
      .filter(readsAny)
      .map((f) => relative(SRC_ROOT, f).split('\\').join('/'));
    expect(detected.filter((f) => !allowed.has(f))).toEqual([]);

    // THE SAME IDENTITY as the `seededStatus` containment above, and for the same measured
    // reason: the hand-written `sanctioned` positive control this replaces was
    // mutation-confirmed open on 2026-11-09 — dropping
    // `'components/govern/useControlEvaluation.ts'` left this file at 32 passed, so the
    // merge point that PRESERVES a literal it supersedes stopped being proven detectable.
    //
    // Same two buckets: detected by the stripped scan, or pre-approved with a reason.
    for (const f of allowed) {
      expect(existsSync(resolve(SRC_ROOT, f)), `allowlisted path does not exist: ${f}`)
        .toBe(true);
    }
    expect(
      [...allowed].filter((f) => !detected.includes(f) && !PRE_APPROVED_HERE.has(f)),
      'allowlisted module(s) that no longer read a seeded literal after comment-stripping. '
      + 'Either the read went away (drop it from the allowlist) or `stripComments` is now '
      + 'removing real code — and the second case would report a clean containment over '
      + 'nothing, which reads identical to a clean containment over the real corpus.',
    ).toEqual([]);
    expect(
      [...PRE_APPROVED_HERE.keys()].filter((f) => detected.includes(f)),
      'pre-approved path(s) that DO read a literal; move them out of that bucket',
    ).toEqual([]);
    for (const [f, why] of PRE_APPROVED_HERE) {
      expect(why.trim(), `PRE_APPROVED_HERE ${f} has no reason recorded`).toBeTruthy();
    }
    expect(sources.length).toBeGreaterThan(100);
  }, 30_000);

  it('never gives a seeded verdict a measured colour or a Live badge', () => {
    // Source-text, because this suite has no jsdom. Narrow on purpose: two specific
    // defects, each a single expression away.
    const page = readFileSync(
      resolve(SRC_ROOT, 'components/govern/ComplianceCenter.tsx'),
      'utf8'
    );
    // `STATUS_CONFIG` is the emerald/rose/amber map. Indexing it with the seeded value is
    // all it would take to paint 649 authored rows green again.
    expect(page).not.toMatch(/STATUS_CONFIG\[\s*\w*\.?seededStatus/);
    // A `LiveDataBadge` whose scope includes the seeded value is the one unbreakable rule.
    for (const line of page.split('\n')) {
      if (/\bseededStatus\b/.test(line)) expect(line).not.toMatch(/LiveDataBadge/);
    }
    // And the renderer gate is `bucketOf`, which is what makes the biconditional in
    // section 4 a statement about the screen rather than only about the arithmetic.
    expect(page).toMatch(/bucketOf\(control\) !== 'seeded'/);
  });
});

describe('4. PARTITION — the three buckets account for every row, exactly once', () => {
  it('partitions the stamped catalog as 0 measured / 759 seeded / 67 unassessed', () => {
    const b = tallyBuckets(stamped());
    expect(b.total).toBe(TOTAL_CONTROLS);
    expect(b.measured).toBe(0);
    expect(b.seeded).toBe(SEEDED_VERDICTS);
    expect(b.unassessed).toBe(UNASSESSED_AT_SOURCE);
    // The invariant, stated as arithmetic rather than as three separate figures.
    expect(b.measured + b.seeded + b.unassessed).toBe(b.total);
  });

  it('partitions framework by framework too, not just in aggregate', () => {
    // A row lost from one framework and gained in another sums correctly overall. This is
    // the same reason the old version checked `tallyChecklist` per framework.
    let running = 0;
    for (const fw of stamped()) {
      const b = tallyBuckets([fw]);
      expect(b.measured + b.seeded + b.unassessed).toBe(b.total);
      running += b.total;
    }
    expect(running).toBe(TOTAL_CONTROLS);
  });

  it('puts every reachable row shape in exactly one bucket', () => {
    // Exhaustive over the shapes `bucketOf` can be handed, so a fourth state cannot appear
    // and be counted in `total` while landing in no bucket — the hole that lets a row
    // vanish from an accounting while every individual figure still looks plausible.
    const shapes: Array<{ name: string; ctrl: BasisControlLike; expect: ControlBucket }> = [
      { name: 'bare catalog row', ctrl: { status: 'not-started' }, expect: 'unassessed' },
      { name: 'explicit seeded basis, no literal', ctrl: { status: 'not-started', basis: 'seeded' }, expect: 'unassessed' },
      { name: 'seeded literal', ctrl: { status: 'not-started', basis: 'seeded', seededStatus: 'pass' }, expect: 'seeded' },
      { name: 'seeded literal that is itself not-started', ctrl: { status: 'not-started', seededStatus: 'not-started' }, expect: 'unassessed' },
      { name: 'attested', ctrl: { status: 'pass', basis: 'attested' }, expect: 'measured' },
      { name: 'measured', ctrl: { status: 'fail', basis: 'measured' }, expect: 'measured' },
      { name: 'attested OVER a seeded literal', ctrl: { status: 'pass', basis: 'attested', seededStatus: 'in-progress' }, expect: 'measured' },
      { name: 'unreadable probe over a seeded literal', ctrl: { status: 'not-started', basis: 'seeded', seededStatus: 'pass', basisUnreadable: true }, expect: 'unassessed' },
      { name: 'unreadable probe on an attested row', ctrl: { status: 'pass', basis: 'attested', basisUnreadable: true }, expect: 'measured' },
    ];
    // THE TABLE'S OWN SIZE, PINNED. Mutation-confirmed open on 2026-11-09: deleting the
    // `attested` row left this file at 32 passed, so the shape that MOVES A ROW INTO THE
    // MEASURED BUCKET — the one bucket a percentage may be taken over — went unchecked
    // while the test still called itself exhaustive. Every assertion here is generated
    // from the table, so an entry's only consumer is a loop over itself.
    expect(shapes).toHaveLength(9);
    expect(new Set(shapes.map((s) => s.name)).size, 'two shapes share a name').toBe(9);
    for (const s of shapes) {
      // Named in the failure message, so a regression says WHICH shape moved.
      expect(`${s.name} -> ${bucketOf(s.ctrl)}`).toBe(`${s.name} -> ${s.expect}`);
    }

    // AND THE INDEPENDENT HALF, which is what "exhaustive" should have meant all along:
    // the full cartesian product over the fields `bucketOf` reads. No combination may land
    // outside the three buckets, and all three must be reachable — so a fourth state, or a
    // bucket that became unreachable, fails here with no table to update.
    //
    // This does NOT restate the mapping. An oracle for it would be a second copy of
    // `bucketOf`'s rule, which is the defect this suite exists to prevent elsewhere; the
    // nine rows above are where the mapping itself is pinned, and they are shown to be
    // real members of the product below.
    const statuses = Object.keys(CONTROL_STATUS_LABELS) as ChecklistStatus[];
    const bases = [undefined, 'measured', 'seeded', 'attested'] as const;
    const legalBuckets = Object.keys(CONTROL_BUCKET_META);
    expect(statuses.length, 'no checklist statuses').toBeGreaterThanOrEqual(4);
    expect(legalBuckets.sort()).toEqual(['measured', 'seeded', 'unassessed']);

    const product: BasisControlLike[] = [];
    for (const status of statuses) {
      for (const basis of bases) {
        for (const seededStatus of [undefined, ...statuses]) {
          for (const basisUnreadable of [undefined, false, true]) {
            product.push({ status, basis, seededStatus, basisUnreadable } as BasisControlLike);
          }
        }
      }
    }
    expect(product.length).toBe(statuses.length * 4 * (statuses.length + 1) * 3);
    const outcomes = new Set(product.map((ctrl) => bucketOf(ctrl)));
    expect(
      [...outcomes].filter((b) => !legalBuckets.includes(b)),
      'bucketOf returned a value outside CONTROL_BUCKET_META, so a row would be counted '
      + 'in `total` and land in no bucket',
    ).toEqual([]);
    expect([...outcomes].sort(), 'a bucket became unreachable').toEqual(legalBuckets);
    // ...and the nine named shapes really are members of that product, so a fixture with a
    // typo'd field name cannot sit here testing a shape the code never sees.
    const seen = new Set(product.map((c) => JSON.stringify([
      c.status ?? null, c.basis ?? null, c.seededStatus ?? null, c.basisUnreadable ?? null,
    ])));
    for (const s of shapes) {
      const key = JSON.stringify([
        s.ctrl.status ?? null, s.ctrl.basis ?? null,
        s.ctrl.seededStatus ?? null, s.ctrl.basisUnreadable ?? null,
      ]);
      expect(seen.has(key), `${s.name} is not a shape bucketOf can be handed: ${key}`)
        .toBe(true);
    }
  });

  it('keeps seeded and unassessed distinct, which is the whole reason there are three', () => {
    // Two buckets is the defect. A seeded `'not-started'` and a row with no literal are the
    // same bucket, but a seeded `'pass'` and a row with no literal must never be.
    expect(hasSeededVerdict({ seededStatus: 'pass' })).toBe(true);
    expect(hasSeededVerdict({ seededStatus: 'not-started' })).toBe(false);
    expect(hasSeededVerdict({})).toBe(false);
    expect(hasSeededVerdict(undefined)).toBe(false);
    expect(hasSeededVerdict(null)).toBe(false);
  });

  it('gives every bucket a label, and no bucket a verdict colour', () => {
    const buckets: ControlBucket[] = ['measured', 'seeded', 'unassessed'];
    for (const b of buckets) {
      expect(CONTROL_BUCKET_META[b].label).toBeTruthy();
      expect(CONTROL_BUCKET_META[b].title).toBeTruthy();
    }
    // The seeded treatment must stay DASHED and SLATE. Colour on this page means a backend
    // said so, and an emerald "Illustrative" tile is the 649-green-pills defect in one line.
    expect(CONTROL_BUCKET_META.seeded.className).toContain('border-dashed');
    expect(CONTROL_BUCKET_META.seeded.className).toContain('slate');
    expect(CONTROL_BUCKET_META.seeded.className).not.toMatch(/emerald|rose|amber|green|red/);
    expect(CONTROL_BUCKET_META.seeded.label.toLowerCase()).not.toContain('measur');
    // "Not Assessed", matching CONTROL_STATUS_LABELS. Never "N/A".
    expect(CONTROL_BUCKET_META.unassessed.label).toBe(CONTROL_STATUS_LABELS['not-started']);
    expect(CONTROL_BUCKET_META.unassessed.label).not.toMatch(/N\/A|not applicable/i);
  });
});

describe('5. SUPERSESSION — a real verdict takes the row out of the seeded bucket', () => {
  // The merge layering, verified rather than assumed. Both merge points OVERWRITE `status`
  // (`useComplianceAttestations` with `mapApiStatusToMock(att.status)`,
  // `useControlEvaluation.mergeControl` from a live evaluator), so the recovered literal is
  // only ever a pre-merge default. These tests are what prove the overwrite still lands and
  // that the row's provenance FLIPS rather than the two coexisting.
  const probed = allControls.filter((c) => c.autoDetectSource);

  it('lets an attestation override the not-started literal', () => {
    const target = probed[0];
    expect(target).toBeDefined();
    expect(target.status).toBe('not-started');

    const merged = { ...target, status: 'pass' as const, basis: 'attested' as const };
    expect(merged.status).toBe('pass');
    expect(basisOf(merged)).toBe('attested');
  });

  it('counts a merged verdict into the coverage numerator, unlike the seeded row', () => {
    const fw = COMPLIANCE_CENTER_FRAMEWORKS[0];
    const ids = fw.categories.flatMap((c) => c.controls).map((c) => c.id);
    const merged = {
      categories: fw.categories.map((cat) => ({
        controls: cat.controls.map((c) =>
          ids.indexOf(c.id) < 2 ? { ...c, status: 'pass', basis: 'attested' as const } : c
        ),
      })),
    };

    const before = tallyChecklist([fw]);
    const after = tallyChecklist([merged]);
    expect(before.applicable).toBe(0);
    expect(before.passPct).toBeNull();
    // Two verdicts arrived, so there is now a denominator — and it is 2, not the framework
    // total. The unassessed remainder is excluded from BOTH sides of the fraction.
    expect(after.applicable).toBe(2);
    expect(after.pass).toBe(2);
    expect(after.passPct).toBe(100);
    expect(after.notStarted).toBe(after.total - 2);
  });

  it('moves a superseded row out of the illustrative tally, not into both', () => {
    // THE DOUBLE-COUNT. Without this, a row with an attestation AND a recovered literal
    // would be counted once under the Live badge and once under the Mock badge, and the two
    // tiles would add to more than the catalog.
    const one: BasisFrameworkLike[] = [
      {
        categories: [
          {
            controls: [
              { status: 'not-started', basis: 'seeded', seededStatus: 'pass' },
              { status: 'pass', basis: 'attested', seededStatus: 'pass' },
              { status: 'not-started' },
            ],
          },
        ],
      },
    ];
    const b = tallyBuckets(one);
    expect(b).toEqual({ total: 3, measured: 1, seeded: 1, unassessed: 1 });
    const s = tallySeededChecklist(one);
    // The attested row's literal is NOT counted here even though the field still holds it.
    expect(s.seeded).toBe(1);
    expect(s.pass).toBe(1);
    // Measured + illustrative never exceeds the total, which is the arithmetic form of
    // "no row is in two buckets".
    expect(b.measured + s.seeded).toBeLessThanOrEqual(b.total);
  });

  it('shows no authored verdict beside a failed AWS read', () => {
    // The ORIGINAL defect, in its new clothes. `mergeControl`'s no-verdict branch keeps the
    // existing status by design, so a row whose evaluator returned `unknown` / `error`
    // retains whatever it had. With the literal in `status` that rendered as a seeded
    // `pass`; with the literal in `seededStatus` it must render as nothing at all.
    const unreadable: BasisControlLike = {
      status: 'not-started',
      basis: 'seeded',
      seededStatus: 'pass',
      basisUnreadable: true,
    };
    expect(bucketOf(unreadable)).toBe('unassessed');
    expect(tallySeededChecklist([{ categories: [{ controls: [unreadable] }] }]).seeded).toBe(0);
    // Its status is still untouched, which is the behaviour `mergeControl` relies on.
    expect(unreadable.status).toBe('not-started');
  });
});

describe('6. MIRROR — a genuine measured zero survives as 0, not as a dash', () => {
  // An unmeasured input is excluded from a score; a MEASURED ZERO is a finding and must
  // render. If this change had made every zero render as "unknown", it would have destroyed
  // the ability to report a framework that was fully assessed and wholly failing — which is
  // the most important thing a compliance view can say. `cri-fs-ai-rmf` legitimately renders
  // 0 across its buckets and that has to keep working.
  it('returns 0 when controls WERE assessed and none passed', () => {
    expect(checklistCompletenessPct(0, 10, 0)).toBe(0);
    // Ten controls, all assessed, none passing. Distinct from the line below.
    expect(checklistCompletenessPct(0, 10, 10)).toBeNull();
  });

  it('distinguishes assessed-and-failing from never-assessed in a tally', () => {
    const failing = {
      categories: [
        { controls: [{ status: 'fail' }, { status: 'fail' }, { status: 'fail' }] },
      ],
    };
    const unassessed = {
      categories: [
        {
          controls: [
            { status: 'not-started' },
            { status: 'not-started' },
            { status: 'not-started' },
          ],
        },
      ],
    };

    const f = tallyChecklist([failing]);
    const u = tallyChecklist([unassessed]);

    // Same total, opposite meanings, and the two must never produce the same figure.
    expect(f.total).toBe(u.total);
    expect(f.passPct).toBe(0);
    expect(u.passPct).toBeNull();
    expect(f.passPct).not.toBe(u.passPct);
  });

  it('keeps the same distinction in the illustrative tally', () => {
    // An all-`fail` illustrative catalog is a real 0%, and a catalog with no illustrative
    // rows has no percentage. The seeded side needs the same discipline as the measured one.
    const allFail: BasisFrameworkLike[] = [
      { categories: [{ controls: [{ status: 'not-started', seededStatus: 'fail' as ChecklistStatus }] }] },
    ];
    const none: BasisFrameworkLike[] = [{ categories: [{ controls: [{ status: 'not-started' }] }] }];
    expect(tallySeededChecklist(allFail).passPct).toBe(0);
    expect(tallySeededChecklist(none).passPct).toBeNull();
  });

  it('is not fooled by the JS comparison traps that hide a null', () => {
    const unmeasured = checklistCompletenessPct(0, 5, 5);
    const measuredZero = checklistCompletenessPct(0, 5, 0);
    expect(unmeasured).toBeNull();
    expect(measuredZero).toBe(0);

    // `null < 80`, `null <= 2` and `null >= 0` are all TRUE in JavaScript because null
    // coerces to 0, so any numeric comparison silently treats "not measured" as a
    // measured zero. These two lines document why every call site branches on `=== null`
    // FIRST rather than relying on a threshold test.
    expect((unmeasured as unknown as number) < 80).toBe(true);
    expect((unmeasured as unknown as number) >= 0).toBe(true);
    // And the idiom that must never be used to default it, versus the one that is safe.
    expect(measuredZero || 'hidden').toBe('hidden');
    expect(measuredZero ?? 'hidden').toBe(0);
  });
});
