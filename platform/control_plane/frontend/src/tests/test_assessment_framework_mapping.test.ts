/**
 * test_assessment_framework_mapping — the Governance Assessment wizard must actually
 * assess the frameworks it offers.
 *
 * THE DEFECT THESE PIN
 * --------------------
 * `HKMA_ART` was in the `FrameworkId` union and in `REGULATORY_FRAMEWORKS` but in ZERO
 * domain `regulatoryMappings` and ZERO question `frameworks` arrays. Because
 * `filterDomainsByFramework` filters on `regulatoryMappings`, selecting only HKMA ART
 * filtered the wizard to NO domains — and with `totalSteps === 0` the first "Continue"
 * click ran `onComplete()` and persisted a result scored over nothing.
 *
 * Pure functions and plain data only. Vitest here has no jsdom, so nothing below renders a
 * component; the wizard's own blocking arm (`canProceed` returning false at
 * `totalSteps === 0`) stays as the backstop and is asserted here at the DATA level that
 * drives it — `domainCount > 0` for every framework is exactly the condition that makes
 * that arm unreachable.
 */

import { describe, expect, it } from 'vitest';

import { COMPLIANCE_CENTER_FRAMEWORKS } from '../components/govern/mockData';
import {
  FRAMEWORK_CONTROL_COVERAGE,
  FRAMEWORK_COVERAGE,
  FRAMEWORK_RECONCILIATION,
  HKMA_ART_CONTROL_MAP,
  MAPPING_DEFECTS,
  WIZARD_TO_CATALOG_FRAMEWORK,
  frameworkControlCoverageNote,
  frameworkCoverageNote,
  frameworkReachNote,
} from '../components/govern/assessment/assessmentFrameworkCatalog';
import {
  GOVERNANCE_DOMAINS,
  REGULATORY_FRAMEWORKS,
  blendDomainScores,
  type FrameworkId,
} from '../components/govern/assessment/governanceAssessmentFramework';

/** The predicate `filterDomainsByFramework` applies, recomputed from the raw domains. */
function domainsForFramework(id: FrameworkId) {
  return GOVERNANCE_DOMAINS.filter((d) => d.regulatoryMappings.some((m) => m.framework === id));
}

/** Questions scoped to a framework, recomputed from the raw domains. */
function questionsForFramework(id: FrameworkId) {
  return GOVERNANCE_DOMAINS.flatMap((d) => d.questions).filter((q) => (q.frameworks ?? []).includes(id));
}

/**
 * A mapping entry that is NOT fully covered, narrowed so `uncovered` and
 * `suggestedQuestion` are readable.
 *
 * Throws rather than returning a nullable, because the union deliberately gives the
 * `covered` arm no gap fields — so a control that quietly flips to `covered` must fail the
 * test that asserts its gap, not silently read `undefined`.
 */
function gapEntry(controlId: string) {
  const entry = HKMA_ART_CONTROL_MAP.find((m) => m.controlId === controlId);
  if (entry === undefined) throw new Error(`no mapping for ${controlId}`);
  if (entry.coverage === 'covered') throw new Error(`${controlId} is mapped as fully covered`);
  return entry;
}

// ───────────── A selectable framework must score something, or say it does not ─────────────

describe('every framework the wizard offers is either assessable or says it is not', () => {
  it('no framework in the union is inert — each has at least one question scoped to it', () => {
    const inert = REGULATORY_FRAMEWORKS.filter((fw) => questionsForFramework(fw.id).length === 0).map(
      (fw) => fw.id,
    );
    // HKMA_ART was the sole member of this list. If a thirteenth framework is added to the
    // union without questions, it lands here and this fails rather than shipping a
    // selectable framework that scores nothing.
    expect(inert).toEqual([]);
    expect(FRAMEWORK_RECONCILIATION.unscored).toEqual([]);
  });

  it('selecting any single framework yields a non-zero domain count', () => {
    // This is the condition that makes `canProceed`'s `totalSteps === 0` blocking arm
    // unreachable from the framework picker. The arm stays in place as the backstop; this
    // asserts the data no longer walks into it.
    for (const fw of REGULATORY_FRAMEWORKS) {
      expect(domainsForFramework(fw.id).length, `${fw.id} maps to no domain`).toBeGreaterThan(0);
    }
    expect(FRAMEWORK_RECONCILIATION.unmappedByDomain).toEqual([]);
  });

  it('a framework with questions but no domain mapping would still be caught', () => {
    // The two counts measure different things and only `domainCount` gates the wizard.
    // Asserting both are non-zero for all twelve keeps the weaker one from masking.
    for (const fw of REGULATORY_FRAMEWORKS) {
      const c = FRAMEWORK_COVERAGE[fw.id];
      expect(c.questionCount, `${fw.id} questionCount`).toBeGreaterThan(0);
      expect(c.domainCount, `${fw.id} domainCount`).toBeGreaterThan(0);
    }
  });

  it('the four-arm support verdict stays accurate and has no fall-through', () => {
    for (const fw of REGULATORY_FRAMEWORKS) {
      const c = FRAMEWORK_COVERAGE[fw.id];
      const assessable = c.questionCount > 0;
      const attestable = c.catalogControls !== null && c.catalogControls > 0;
      const expected = assessable && attestable
        ? 'assessable-and-attestable'
        : assessable
          ? 'assessable-only'
          : attestable
            ? 'attestable-only'
            : 'unsupported';
      expect(c.support, fw.id).toBe(expected);
      // The reassuring arm is the only one that discloses nothing, and it requires BOTH
      // sides to be true.
      if (c.support === 'assessable-and-attestable') {
        expect(frameworkCoverageNote(c)).toBeNull();
        expect(assessable && attestable).toBe(true);
      } else {
        expect(frameworkCoverageNote(c)).not.toBeNull();
      }
    }
  });

  it('the four wizard-only frameworks still disclose that nothing can attest them', () => {
    expect([...FRAMEWORK_RECONCILIATION.wizardOnly].sort()).toEqual([
      'APRA_CPG235',
      'MAS_FEAT',
      'SG_AI_FRAMEWORK',
      'SR_11_7',
    ]);
    for (const id of FRAMEWORK_RECONCILIATION.wizardOnly) {
      const c = FRAMEWORK_COVERAGE[id];
      expect(c.catalogControls).toBeNull();
      expect(c.support).toBe('assessable-only');
      expect(frameworkCoverageNote(c)).toContain('cannot attest');
    }
  });
});

// ───────────────────────── Counts are derived, not transcribed ─────────────────────────

describe('coverage counts are derived from the domain definitions', () => {
  it('questionCount and domainCount equal an independent recount', () => {
    // Proves derivation: scoping one more question to a framework moves the published
    // number without anyone editing a literal.
    for (const fw of REGULATORY_FRAMEWORKS) {
      expect(FRAMEWORK_COVERAGE[fw.id].questionCount, `${fw.id} questions`).toBe(
        questionsForFramework(fw.id).length,
      );
      expect(FRAMEWORK_COVERAGE[fw.id].domainCount, `${fw.id} domains`).toBe(
        domainsForFramework(fw.id).length,
      );
    }
  });

  it('HKMA ART is mapped across 13 of 14 domains and 89 of 97 questions', () => {
    const totalQuestions = GOVERNANCE_DOMAINS.reduce((n, d) => n + d.questions.length, 0);
    expect(GOVERNANCE_DOMAINS.length).toBe(14);
    expect(totalQuestions).toBe(97);
    expect(FRAMEWORK_COVERAGE.HKMA_ART.domainCount).toBe(13);
    expect(FRAMEWORK_COVERAGE.HKMA_ART.questionCount).toBe(89);
  });

  it('the one unmapped domain is finops-cost, and the omission is deliberate', () => {
    // §R.6 requires sufficient resources and EXPERTISE — talent, capacity, role-specific
    // training. That is not cost governance, and mapping it would be a keyword match on
    // the word "resources".
    const unmapped = GOVERNANCE_DOMAINS.filter(
      (d) => !d.regulatoryMappings.some((m) => m.framework === 'HKMA_ART'),
    ).map((d) => d.id);
    expect(unmapped).toEqual(['finops-cost']);
  });

  it('the eight unscoped questions are the ones ART genuinely does not ask about', () => {
    const unscoped = GOVERNANCE_DOMAINS.flatMap((d) => d.questions)
      .filter((q) => !(q.frameworks ?? []).includes('HKMA_ART'))
      .map((q) => q.id)
      .sort();
    expect(unscoped).toEqual([
      'aa-2', // earned-autonomy progression — no ART analogue
      'ca-4', // regulatory-change tracking — §A.1 re-tests against the RISK landscape
      'fc-1',
      'fc-2',
      'fc-3',
      'fc-4',
      'fc-5', // cost governance — see above
      'im-5', // customer notification of an incident — ART requires HKMA reporting, not this
    ]);
  });
});

// ───────────────── No mapping claims a control that has no question ─────────────────

describe('the HKMA ART control mapping cannot claim coverage it does not have', () => {
  it('no mapping cites a question that is missing or unscoped', () => {
    // The machine check. A row naming a question id that does not exist, or one that
    // exists but lacks HKMA_ART in its `frameworks` array, lands here.
    expect(MAPPING_DEFECTS).toEqual([]);
  });

  it('every control in the map exists in the catalog, and every catalog control is stated', () => {
    const coverage = FRAMEWORK_CONTROL_COVERAGE.HKMA_ART;
    expect(coverage).not.toBeNull();
    expect(coverage!.catalogId).toBe('hkma-art');
    expect(coverage!.controlsUnknown).toEqual([]);
    expect(coverage!.controlsUnstated).toEqual([]);
  });

  it('the denominator is read from the catalog, not transcribed', () => {
    const fw = COMPLIANCE_CENTER_FRAMEWORKS.find((f) => f.id === 'hkma-art');
    expect(fw).toBeDefined();
    const ids = fw!.categories.flatMap((c) => c.controls.map((c2) => c2.id));
    expect(ids.length).toBe(20);
    expect(FRAMEWORK_CONTROL_COVERAGE.HKMA_ART!.controlsTotal).toBe(ids.length);
    // 3 Accountability, 10 Resilience, 3 Trust, 4 non-binding Annex C.
    expect(fw!.categories.map((c) => c.controls.length)).toEqual([3, 10, 3, 4]);
  });

  it('the buckets close on the catalog total, with unmapped kept in its own bucket', () => {
    const c = FRAMEWORK_CONTROL_COVERAGE.HKMA_ART!;
    expect(c.controlsCovered + c.controlsPartial + c.controlsUnmapped).toBe(c.controlsTotal);
    // An unmapped control is EXCLUDED from the covered count, never folded in as a zero.
    expect(c.controlsCovered).toBe(6);
    expect(c.controlsPartial).toBe(14);
    expect(c.controlsUnmapped).toBe(0);
  });

  it('every non-covered control names both the missing limb and the question that would fix it', () => {
    for (const entry of HKMA_ART_CONTROL_MAP) {
      if (entry.coverage === 'covered') {
        expect(entry.questionIds.length, entry.controlId).toBeGreaterThan(0);
        continue;
      }
      expect(entry.uncovered.trim().length, `${entry.controlId} uncovered`).toBeGreaterThan(20);
      expect(entry.suggestedQuestion.trim().length, `${entry.controlId} fix`).toBeGreaterThan(20);
    }
    // And the derived gap list carries them through to anything that renders it.
    for (const gap of FRAMEWORK_CONTROL_COVERAGE.HKMA_ART!.gaps) {
      expect(gap.uncovered.length, gap.controlId).toBeGreaterThan(20);
      expect(gap.suggestedQuestion.length, gap.controlId).toBeGreaterThan(20);
    }
    expect(FRAMEWORK_CONTROL_COVERAGE.HKMA_ART!.gaps.length).toBe(14);
  });

  it('the mapping and the question scoping close on each other in both directions', () => {
    // Forward: every question the map cites carries HKMA_ART (that is MAPPING_DEFECTS).
    // Reverse: every question carrying HKMA_ART is cited by at least one control — so a
    // question cannot claim the framework without a named Principle behind it.
    const cited = new Set(HKMA_ART_CONTROL_MAP.flatMap((m) => m.questionIds));
    const scoped = questionsForFramework('HKMA_ART').map((q) => q.id);
    const uncited = scoped.filter((id) => !cited.has(id));
    expect(uncited).toEqual([]);
    expect(cited.size).toBe(scoped.length);
  });

  it('the four Annex C controls are mapped and the catalog flags them as non-binding', () => {
    const annexC = HKMA_ART_CONTROL_MAP.filter((m) => m.controlId.startsWith('HKMA-C-'));
    expect(annexC.map((m) => m.controlId)).toEqual(['HKMA-C-A', 'HKMA-C-B', 'HKMA-C-C', 'HKMA-C-D']);
    const fw = COMPLIANCE_CENTER_FRAMEWORKS.find((f) => f.id === 'hkma-art')!;
    const cat = fw.categories.find((c) => c.controls.some((ctl) => ctl.id === 'HKMA-C-A'))!;
    expect(cat.name.toLowerCase()).toContain('not yet a requirement');
  });

  it('the kill switch control records that only its existence is asked, not its three limbs', () => {
    // §R.4.3 requires prompt suspension, access revocation AND prevention of further
    // actions. `aa-3` asks only whether a kill switch is in place, so the control is
    // partial by design and the gap text has to say which limbs are unasked.
    const r43 = gapEntry('HKMA-R-4.3');
    expect(r43.coverage).toBe('partial');
    expect(r43.questionIds).toContain('aa-3');
    expect(r43.uncovered).toContain('access revocation');
    expect(r43.uncovered).toContain('prevention of further actions');
  });

  it('the T.9 redress limb is recorded as having no question', () => {
    const t9 = gapEntry('HKMA-T-9');
    expect(t9.coverage).toBe('partial');
    expect(t9.questionIds).toContain('te-2'); // disclosure of A.I. use to consumers
    expect(t9.uncovered.toLowerCase()).toContain('re-assessment');
  });

  it('the A.1 governance-committee gap is recorded, not papered over with rsk-6', () => {
    const a1 = gapEntry('HKMA-A-1');
    expect(a1.coverage).toBe('partial');
    expect(a1.questionIds).toContain('rsk-6');
    expect(a1.uncovered).toContain('three lines of defence');
    expect(a1.uncovered.toLowerCase()).toContain('committee');
  });
});

// ───────────────────── The disclosure a renderer is handed ─────────────────────

describe('control-level coverage is disclosed, and never reads as reassuring', () => {
  it('HKMA ART now scores something, and the note still leads with the weakest true number', () => {
    const c = FRAMEWORK_COVERAGE.HKMA_ART;
    expect(c.support).toBe('assessable-and-attestable');
    expect(c.catalogControls).toBe(20);
    // The framework-level note is null for this arm, which is why the control-level note
    // exists: "assessable" must not be the last word when 14 of 20 controls are partial.
    expect(frameworkCoverageNote(c)).toBeNull();
    const note = frameworkControlCoverageNote(FRAMEWORK_CONTROL_COVERAGE.HKMA_ART);
    expect(note).not.toBeNull();
    expect(note).toContain('6 of 20 controls fully evidenced');
    expect(note).toContain('14 partially');
  });

  it('a zero bucket is omitted, never rendered as "0"', () => {
    // `0 with NO question at all` would read as a measurement of nothing. HKMA ART has no
    // unmapped controls today, so the clause must be absent rather than zeroed.
    const note = frameworkControlCoverageNote(FRAMEWORK_CONTROL_COVERAGE.HKMA_ART)!;
    expect(note).not.toContain('0 with NO question');
    expect(note).not.toContain('0 not yet reconciled');
  });

  it('a framework with no control map yields null, not a zeroed object', () => {
    // The trap this closes: a zeroed object renders "0 of 0 controls", and `0 >= 0` reads
    // as complete. `null` forces a renderer to say "not stated".
    for (const fw of REGULATORY_FRAMEWORKS) {
      if (fw.id === 'HKMA_ART') continue;
      expect(FRAMEWORK_CONTROL_COVERAGE[fw.id], fw.id).toBeNull();
    }
    expect(frameworkControlCoverageNote(null)).toBeNull();
  });

  it('an unreconciled framework says so, so silence cannot read as full coverage', () => {
    // HKMA ART is the only framework whose control coverage has been COUNTED. If the
    // other eleven rendered nothing, the one honest row would look like the worst row.
    const euNote = frameworkControlCoverageNote(
      FRAMEWORK_CONTROL_COVERAGE.EU_AI_ACT,
      FRAMEWORK_COVERAGE.EU_AI_ACT,
    );
    expect(euNote).toContain('NOT reconciled');
    expect(euNote).toContain('Do not read this as full coverage');
    // Every framework with a catalog gets a control line of one kind or the other, so no
    // row is silent about control coverage while a sibling row quantifies it.
    for (const fw of REGULATORY_FRAMEWORKS) {
      const c = FRAMEWORK_COVERAGE[fw.id];
      const note = frameworkControlCoverageNote(FRAMEWORK_CONTROL_COVERAGE[fw.id], c);
      if (c.catalogControls !== null && c.catalogControls > 0) {
        expect(note, `${fw.id} should state control coverage`).not.toBeNull();
      } else {
        // No catalog to reconcile against; frameworkCoverageNote already says that.
        expect(note, fw.id).toBeNull();
        expect(frameworkCoverageNote(c)).toContain('cannot attest');
      }
    }
  });

  it('every framework still has a stated catalog status', () => {
    for (const fw of REGULATORY_FRAMEWORKS) {
      expect(Object.prototype.hasOwnProperty.call(WIZARD_TO_CATALOG_FRAMEWORK, fw.id)).toBe(true);
    }
  });
});

// ───────────────── The §A.2 three-way oversight calibration ─────────────────

describe('human oversight reflects HKMA A.2 calibration, not HITL alone', () => {
  it('ho-1 asks about all three oversight modes', () => {
    // Footnote 3 of the circular is a material change: the August 2024 consumer-protection
    // circular required human-in-the-loop for customer-facing GenAI, and this guidance now
    // permits on-the-loop or in-command where the use case warrants it. A HITL-only ladder
    // scored the wrong axis.
    const ho1 = GOVERNANCE_DOMAINS.flatMap((d) => d.questions).find((q) => q.id === 'ho-1')!;
    const text = `${ho1.text} ${ho1.helpText ?? ''}`.toLowerCase();
    expect(text).toContain('human-in-the-loop');
    expect(text).toContain('human-on-the-loop');
    expect(text).toContain('human-in-command');
    expect((ho1.frameworks ?? [])).toContain('HKMA_ART');
    // The rungs must measure deliberate calibration, not quantity of review.
    expect(ho1.maturityMapping?.[3]?.toLowerCase()).toContain('per use case');
  });
});

// ───────────────── Scoring still excludes what nobody answered ─────────────────

describe('an HKMA-only run excludes unanswered domains from both sides', () => {
  it('13 in-scope domains with one answered reports 1 of 13, not 1 of 1', () => {
    const inScope = domainsForFramework('HKMA_ART');
    expect(inScope.length).toBe(13);
    const terms = inScope.map((d, i) => ({
      name: d.name,
      value: i === 0 ? 4 : null,
      weight: d.weight,
    }));
    const { score, basis } = blendDomainScores(terms);
    expect(score).toBe(4);
    expect(basis.termsMeasured).toBe(1);
    expect(basis.termsTotal).toBe(13);
    expect(basis.excluded.length).toBe(12);
    expect(basis.fabricated).toBe(false);
  });

  it('an HKMA-only run with nothing answered scores null, not zero', () => {
    const terms = domainsForFramework('HKMA_ART').map((d) => ({
      name: d.name,
      value: null,
      weight: d.weight,
    }));
    const { score, basis } = blendDomainScores(terms);
    expect(score).toBeNull();
    expect(basis.fabricated).toBe(true);
    expect(basis.termsMeasured).toBe(0);
  });
});

// ───────── Reachability: what a LONE selection actually asks, vs what it declares ─────────
//
// `questionCount` counts every question citing a framework ANYWHERE in the wizard, but
// `filterDomainsByFramework` filters DOMAINS. A question scoped to a framework that lives
// in a domain whose `regulatoryMappings` omit that framework is never put to a user who
// selected it. The picker chip rendered `questionCount` and so promised depth the wizard
// could not deliver — 36 for ISO 42001, of which a lone selection asks 16.

describe('declared question counts reconcile against what a lone selection reaches', () => {
  it('no framework is offered that a lone selection cannot ask one scoped question about', () => {
    // MUST stay empty. A non-empty member is the HKMA ART defect reopened in its worst
    // form: the wizard runs, the user answers, and nothing they answered was scoped to
    // the framework they picked.
    expect(FRAMEWORK_RECONCILIATION.unreachable).toEqual([]);
    for (const fw of REGULATORY_FRAMEWORKS) {
      expect(FRAMEWORK_COVERAGE[fw.id].questionsReachable, `${fw.id} reachable`).toBeGreaterThan(0);
    }
  });

  it('reachable never exceeds declared, and the gap is reported rather than hidden', () => {
    for (const fw of REGULATORY_FRAMEWORKS) {
      const c = FRAMEWORK_COVERAGE[fw.id];
      expect(c.questionsReachable, `${fw.id}`).toBeLessThanOrEqual(c.questionCount);
      // Reachable questions are a subset of the questions in the opened domains.
      expect(c.questionsReachable, `${fw.id} vs in-scope`).toBeLessThanOrEqual(c.questionsInScopedDomains);
      expect(c.domainsTotal).toBe(GOVERNANCE_DOMAINS.length);
    }
    const overstated = Object.fromEntries(
      FRAMEWORK_RECONCILIATION.overstated.map((r) => [r.frameworkId, r.unreachable]),
    );
    // Pinned so a mapping change that widens the overstatement is visible in the diff
    // rather than absorbed. ISO 42001 is by far the worst and is the reason the chip
    // renders `questionsReachable`.
    expect(overstated.ISO_42001).toBe(20);
    expect(overstated.OSFI_E23).toBe(4);
    // Frameworks with NO overstatement must be absent from the list, not present with 0.
    expect(Object.keys(overstated)).not.toContain('HKMA_ART');
    expect(Object.keys(overstated)).not.toContain('NIST_AI_RMF');
  });

  it('frameworkReachNote states the domain fraction for EVERY framework, broad or thin', () => {
    for (const fw of REGULATORY_FRAMEWORKS) {
      const c = FRAMEWORK_COVERAGE[fw.id];
      const note = frameworkReachNote(c);
      // Never null and never empty: a helper that fell silent on the broad frameworks
      // would make silence the reassuring arm, which is the asymmetry
      // `frameworkControlCoverageNote` already had to close.
      expect(note, fw.id).toBeTruthy();
      expect(note, fw.id).toContain(`${c.domainCount} of ${c.domainsTotal} governance domains`);
      expect(note, fw.id).toContain(String(c.questionsReachable));
      // It must state no verdict. "thin", "limited", "adequate" are severities this
      // module has no standing to assert.
      expect(note.toLowerCase(), fw.id).not.toMatch(/\bthin\b|\badequate\b|\bsufficient\b/);
    }
  });

  it('the thin-but-not-inert frameworks report their real, small reach', () => {
    // The five the module header calls out. Numbers measured, not asserted: this fails if
    // a mapping change moves them, which is the point — a surface claiming more coverage
    // than this must be able to point at the questions.
    const reach = (id: FrameworkId) => {
      const c = FRAMEWORK_COVERAGE[id];
      return [c.domainCount, c.questionsReachable];
    };
    expect(reach('SR_11_7')).toEqual([1, 7]);
    expect(reach('NAIC_AI_BULLETIN')).toEqual([1, 4]);
    expect(reach('APRA_CPG235')).toEqual([1, 4]);
    expect(reach('SG_AI_FRAMEWORK')).toEqual([3, 5]);
    expect(reach('MAS_FEAT')).toEqual([4, 4]);
    // The properly-implemented reference point, for contrast.
    expect(reach('HKMA_ART')).toEqual([13, 89]);
  });
});
