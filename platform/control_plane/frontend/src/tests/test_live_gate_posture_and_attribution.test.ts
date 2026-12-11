/**
 * ════════════════════════════════════════════════════════════════════════════════════════
 * A `live` FLAG IS A STATEMENT ABOUT THE READ. GATING ONLY THE BADGE ON IT IS NOT ENOUGH.
 * ════════════════════════════════════════════════════════════════════════════════════════
 *
 * Backend responses in this module carry an honest-degrade triple `live` / `source` /
 * `note`. `live` means "the read succeeded" — never "the row count is real". On a FAILED
 * read the response still carries well-typed ZEROS, because its schema requires them.
 *
 * The defect this file gates: a component renders `payload.someNumber` while gating only
 * the BADGE on `payload.live`. A badge qualifies provenance. It does not stop `0%` reading
 * as total control failure, `100` as flawless, a green check as all-clear, or a sentence in
 * the affirmative from asserting something that did not happen.
 *
 * Five exported helpers are driven here. They live in three component files and gate five
 * surfaces: `GovernPostureScore` (the full card and the unmounted-but-exported compact
 * variant), `operations/ControlTrends`, `TrustStack3Layer`, `risk/PolicyAsCode` and
 * `operations/AgentAttribution`. Every one was extracted from JSX for this file to reach,
 * because this repo's record is that a source assertion gets satisfied by the comment that
 * describes the line — and because three of those surfaces render the SAME posture score
 * and must not disagree about whether it is a finding.
 *
 * ── WHAT EACH ONE IS DEFENDING, measured against the backend on 2026-11-20 ──────────────
 *
 *   overallScoreWasMeasured   `govern_posture_score_service.py:347-351` returns
 *                             `overall_score = 0.0` when no dimension scored from live
 *                             data; `calculate_grade(0.0)` makes that **F / "Critical"**,
 *                             painted `#EF4444`. The service's own note (:399-404) calls
 *                             those "placeholders required by the response schema, not
 *                             findings". So the degrade published a red 0 / F / Critical —
 *                             an INVENTED CATASTROPHE, which is as wrong as an invented
 *                             all-clear and more expensive on a governance screen.
 *
 *   dimensionWasMeasured      Two dimensions on the reference account report `100.0` with
 *                             `live: false`, one with `source: "mock"` (figures recorded
 *                             verbatim at `service.py:320-325`). They rendered as EMERALD
 *                             FULL-WIDTH BARS reading 100 — the strongest pass signal the
 *                             card draws — for dimensions the backend EXCLUDES from the
 *                             score (`scored: false`).
 *
 *   policyRosterState         The sharpest instance: `risk/PolicyAsCode.tsx` rendered
 *                             "`ListPolicyEngines` answered and returned an empty roster,
 *                             so this is a measured zero rather than a missing read" — on
 *                             a FAILED read. Both degrade arms of
 *                             `govern_agentcore_service.py` return
 *                             `policy_engines=[], live=False`. Prose built to foreclose
 *                             exactly the doubt that was warranted, naming the AWS API as
 *                             the source of its own confidence.
 *
 *   roleWalkWasMeasured       `InventoryGateStatus` nulls six counts on a degrade
 *                             (`govern_inventory_gate_service.py:281-292`) and leaves FOUR
 *                             as non-nullable `int = 0`
 *                             (`models/govern_inventory_gate.py:330/338/346/365`), so the
 *                             panel published `0` enforceable, `0` blocked (amber), `0`
 *                             collateral (rose) and the sentence "**No role read failed**"
 *                             after a read in which no role was read at all.
 *
 * ── WHY THE ASSERTIONS LOOK LIKE THIS ──────────────────────────────────────────────────
 *
 * The bug class is "a value nobody measured rendered as a measurement", so every test
 * asserts the CONTRACT, not copy. In particular each predicate is tested on BOTH halves:
 * an unmeasured value is withheld AND **a measured zero survives**. A gate that only
 * checked the first would pass against `count && render()`, which is the truthiness trap
 * this module has shipped before — and `measured_absence: 0` / `role_failures: 0` /
 * `score: 0` are the figures a reader most wants to trust.
 *
 * The source-level assertions all run over `codeOnly(...)`, because the docblocks in the
 * files under test QUOTE the defective expressions in order to explain them. Over raw
 * source a negative assertion would fail on the explanation, and the explanation is the
 * more valuable artefact.
 */

import { describe, it, expect } from 'vitest';
import * as fc from 'fast-check';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import {
  overallScoreWasMeasured,
  dimensionWasMeasured,
  unverifiedDimensionTooltip,
} from '../components/govern/GovernPostureScore';
import { policyRosterState } from '../components/govern/risk/PolicyAsCode';
import { roleWalkWasMeasured } from '../components/govern/operations/AgentAttribution';
import { codeOnly, openingTags } from './sourceText';

const GOVERN = join(__dirname, '..', 'components', 'govern');

const postureSrc = codeOnly(readFileSync(join(GOVERN, 'GovernPostureScore.tsx'), 'utf8'));
const trendsSrc = codeOnly(readFileSync(join(GOVERN, 'operations', 'ControlTrends.tsx'), 'utf8'));
const trustSrc = codeOnly(readFileSync(join(GOVERN, 'TrustStack3Layer.tsx'), 'utf8'));
const policySrc = codeOnly(readFileSync(join(GOVERN, 'risk', 'PolicyAsCode.tsx'), 'utf8'));
const attribSrc = codeOnly(readFileSync(join(GOVERN, 'operations', 'AgentAttribution.tsx'), 'utf8'));

/** Collapse whitespace so a multi-line JSX expression can be matched as one construct. */
const flat = (s: string) => s.replace(/\s+/g, ' ');

// ════════════════════════════════════════════════════════════════════════════════════════
// 1. overallScoreWasMeasured — is the posture headline a finding, or a schema placeholder?
// ════════════════════════════════════════════════════════════════════════════════════════

describe('overallScoreWasMeasured', () => {
  it('withholds the headline when NO dimension scored — the degrade case', () => {
    // This is the payload the service returns alongside its own
    // "NOT A MEASUREMENT … placeholders … not findings" note.
    expect(overallScoreWasMeasured({ measured_weight_pct: 0 })).toBe(false);
  });

  it('publishes a legitimately PARTIAL score — the over-correction this avoids', () => {
    // 30% is the reference account's real coverage: killswitch_ready and incident_response
    // measured, four dimensions excluded. Suppressing 70.9 would be dishonest in the other
    // direction, which is why the gate is NOT `live` (that flag is `all_live`, and it is
    // false here).
    expect(overallScoreWasMeasured({ measured_weight_pct: 30 })).toBe(true);
    expect(overallScoreWasMeasured({ measured_weight_pct: 100 })).toBe(true);
  });

  it('withholds when there is no payload at all', () => {
    expect(overallScoreWasMeasured(null)).toBe(false);
    expect(overallScoreWasMeasured(undefined)).toBe(false);
  });

  it('withholds on a non-finite or wrongly-typed coverage figure', () => {
    // `NaN > 0` is false, so NaN would be refused even without the Number.isFinite guard.
    // The two that NEED the guard are `Infinity` — which `> 0` would wave through as a
    // measurement — and a string, which `'30' > 0` coerces to TRUE. A backend field that
    // changes type must not get an answer by coercion.
    expect(overallScoreWasMeasured({ measured_weight_pct: NaN })).toBe(false);
    expect(overallScoreWasMeasured({ measured_weight_pct: Infinity })).toBe(false);
    expect(
      overallScoreWasMeasured({ measured_weight_pct: undefined as unknown as number }),
    ).toBe(false);
    expect(
      overallScoreWasMeasured({ measured_weight_pct: '30' as unknown as number }),
    ).toBe(false);
  });

  it('is exactly "coverage is above zero", for every finite coverage figure', () => {
    fc.assert(
      fc.property(fc.double({ min: -100, max: 100, noNaN: true }), pct => {
        expect(overallScoreWasMeasured({ measured_weight_pct: pct })).toBe(pct > 0);
      }),
      { numRuns: 300 },
    );
  });
});

// ════════════════════════════════════════════════════════════════════════════════════════
// 2. dimensionWasMeasured — may THIS dimension's score wear a grade colour?
// ════════════════════════════════════════════════════════════════════════════════════════

describe('dimensionWasMeasured', () => {
  it('refuses the seeded 100 — the exact pair measured on the reference account', () => {
    // policy_coverage 100.0 live=false source="harness-policy,aidlc"
    // detection_breadth 100.0 live=false source="mock"
    expect(dimensionWasMeasured({ score: 100, live: false })).toBe(false);
  });

  it('A MEASURED ZERO SURVIVES — the half a truthiness check would lose', () => {
    // `score && live` would return 0/false here and withhold a real, measured failure.
    // A dimension that genuinely scored 0 is the most important number on the card.
    expect(dimensionWasMeasured({ score: 0, live: true })).toBe(true);
  });

  it('accepts a measured score', () => {
    expect(dimensionWasMeasured({ score: 66.7, live: true })).toBe(true);
  });

  it('refuses an absent score under either liveness', () => {
    // `nothing_assessed` and `calculation_failed` both arrive as null and both are
    // excluded from the aggregate; neither may colour a bar.
    expect(dimensionWasMeasured({ score: null, live: true })).toBe(false);
    expect(dimensionWasMeasured({ score: null, live: false })).toBe(false);
    expect(dimensionWasMeasured({ score: undefined as unknown as null, live: true })).toBe(false);
  });

  it('treats a MISSING liveness flag as no claim, not as a claim', () => {
    expect(
      dimensionWasMeasured({ score: 70, live: undefined as unknown as boolean }),
    ).toBe(false);
  });

  it('refuses a missing dimension', () => {
    expect(dimensionWasMeasured(null)).toBe(false);
    expect(dimensionWasMeasured(undefined)).toBe(false);
  });

  it('is exactly the backend\'s `scored` gate: a number AND a live read', () => {
    // Mirrors `DimensionScore.scored` in models/govern_posture_score.py — the population
    // `overall_score` is averaged over. Driven over both axes so neither can be dropped.
    fc.assert(
      fc.property(
        fc.oneof(fc.constant(null), fc.double({ min: 0, max: 100, noNaN: true })),
        fc.boolean(),
        (score, live) => {
          expect(dimensionWasMeasured({ score, live })).toBe(score !== null && live);
        },
      ),
      { numRuns: 300 },
    );
  });
});

describe('unverifiedDimensionTooltip', () => {
  it('names the source, so the reader learns WHICH input this rests on', () => {
    const t = unverifiedDimensionTooltip({ score: 100, source: 'mock', note: null });
    expect(t).toContain('mock');
    expect(t).toContain('100');
  });

  it('states that the figure is not a measurement of this estate, and is excluded', () => {
    const t = unverifiedDimensionTooltip({ score: 100, source: 'mock', note: null });
    expect(t.toLowerCase()).toContain('not a measurement of this estate');
    expect(t.toLowerCase()).toContain('exclude');
  });

  it('carries the backend note verbatim when there is one', () => {
    const t = unverifiedDimensionTooltip({
      score: 100,
      source: 'mock',
      note: 'Harness discovery is seeded.',
    });
    expect(t).toContain('Harness discovery is seeded.');
  });

  it('never renders the literal "undefined" or "null" when fields are absent', () => {
    const t = unverifiedDimensionTooltip({
      score: 100,
      source: '' as unknown as string,
      note: undefined,
    });
    expect(t).not.toContain('undefined');
    expect(t).not.toContain('null');
    // And it still says something about provenance rather than going blank.
    expect(t).toContain('unreported source');
  });
});

// ════════════════════════════════════════════════════════════════════════════════════════
// 3. policyRosterState — SEVERITY 1: prose that denied the condition that held
// ════════════════════════════════════════════════════════════════════════════════════════

describe('policyRosterState', () => {
  it('an empty roster from a FAILED read is `unread`, never a measured zero', () => {
    // Exactly what both degrade arms of govern_agentcore_service.py return.
    expect(policyRosterState({ live: false, policy_engines: [] })).toBe('unread');
  });

  it('a payload that OMITS `live` has made no claim, so it is `unread` too', () => {
    // "cannot say" is not "the read succeeded". The frontend bundle is built on the host
    // and the backend ships in its own image, so the frontend being newer is the normal
    // case here — an absent field is expected, not exceptional.
    expect(policyRosterState({ policy_engines: [] })).toBe('unread');
  });

  it('an empty roster from a SUCCESSFUL read is `measured-empty` — the real zero', () => {
    expect(policyRosterState({ live: true, policy_engines: [] })).toBe('measured-empty');
    // A null list from a live read is the same fact as an empty one.
    expect(policyRosterState({ live: true, policy_engines: null })).toBe('measured-empty');
  });

  it('a populated roster is `populated`', () => {
    expect(policyRosterState({ live: true, policy_engines: [{}] })).toBe('populated');
  });

  it('does NOT suppress a roster that has rows but a false liveness flag', () => {
    // THE OVER-CORRECTION GUARD, and the reason the predicate tests length BEFORE `live`.
    // Those rows exist and each carries its own per-engine unknowns; hiding them to fix an
    // empty-list problem would destroy real data — the mirror of the defect being fixed.
    expect(policyRosterState({ live: false, policy_engines: [{}, {}] })).toBe('populated');
  });

  it('a missing payload is `unread`', () => {
    expect(policyRosterState(null)).toBe('unread');
    expect(policyRosterState(undefined)).toBe('unread');
  });

  it('only EVER returns `measured-empty` for an empty roster that was really read', () => {
    fc.assert(
      fc.property(
        fc.oneof(fc.constant(undefined), fc.boolean()),
        fc.nat({ max: 4 }),
        (live, n) => {
          const state = policyRosterState({
            live,
            policy_engines: Array.from({ length: n }, () => ({})),
          });
          if (n > 0) expect(state).toBe('populated');
          else expect(state).toBe(live === true ? 'measured-empty' : 'unread');
          // The load-bearing invariant: the measured-zero arm is unreachable without an
          // explicit live read.
          if (state === 'measured-empty') expect(live).toBe(true);
        },
      ),
      { numRuns: 300 },
    );
  });
});

// ════════════════════════════════════════════════════════════════════════════════════════
// 4. roleWalkWasMeasured — four non-nullable zeros and one false sentence
// ════════════════════════════════════════════════════════════════════════════════════════

describe('roleWalkWasMeasured', () => {
  it('refuses the degrade payload, where the four counts are schema defaults', () => {
    expect(roleWalkWasMeasured({ live: false, roles_measured: null })).toBe(false);
  });

  it('A MEASURED ZERO SURVIVES: a live walk that resolved no role is still measured', () => {
    // `roles_measured && live` would withhold a real finding — "the walk ran and resolved
    // nothing" is a governance result, not an absence of one.
    expect(roleWalkWasMeasured({ live: true, roles_measured: 0 })).toBe(true);
  });

  it('accepts the healthy read', () => {
    expect(roleWalkWasMeasured({ live: true, roles_measured: 38 })).toBe(true);
  });

  it('refuses a walk that was NOT ATTEMPTED even though the payload claims liveness', () => {
    // `roles_measured` is documented as None when the walk was not attempted. Keeping this
    // arm means the gate stays correct if a future backend keeps the inventory live while
    // skipping the role dimension.
    expect(roleWalkWasMeasured({ live: true, roles_measured: null })).toBe(false);
    expect(
      roleWalkWasMeasured({ live: true, roles_measured: undefined as unknown as null }),
    ).toBe(false);
  });

  it('refuses a resolved count under a failed read — `live` is the floor', () => {
    expect(roleWalkWasMeasured({ live: false, roles_measured: 38 })).toBe(false);
  });

  it('refuses a missing payload', () => {
    expect(roleWalkWasMeasured(null)).toBe(false);
    expect(roleWalkWasMeasured(undefined)).toBe(false);
  });

  it('needs BOTH axes, for every combination', () => {
    fc.assert(
      fc.property(
        fc.boolean(),
        fc.oneof(fc.constant(null), fc.nat({ max: 200 })),
        (live, roles_measured) => {
          expect(roleWalkWasMeasured({ live, roles_measured })).toBe(
            live && roles_measured !== null,
          );
        },
      ),
      { numRuns: 300 },
    );
  });
});

// ════════════════════════════════════════════════════════════════════════════════════════
// 5. THE CALL SITES. A correct predicate nobody calls fixes nothing.
//
// Every assertion below is over `codeOnly(...)`: the files under test quote their own
// defective expressions in docblocks to explain them, so a negative assertion over raw
// source would fail on the explanation.
// ════════════════════════════════════════════════════════════════════════════════════════

describe('GovernPostureScore.tsx wires the gates it exports', () => {
  it('hands ScoreGauge a NULL, not the placeholder, when the headline is unmeasured', () => {
    // The whole fix at this call site: `<ScoreGauge score={scoreData.overall_score} …>`
    // drew a red 0 / F / Critical out of the schema's placeholders. The props are nullable
    // now so the unmeasured state cannot be forgotten — passing a number is a claim.
    const tags = openingTags(postureSrc, 'ScoreGauge');
    expect(tags.length).toBeGreaterThanOrEqual(1);
    for (const tag of tags) {
      const t = flat(tag);
      expect(t, `ungated gauge: ${t}`).toContain('headlineMeasured ? scoreData.overall_score : null');
      expect(t, `ungated grade: ${t}`).toContain('headlineMeasured ? scoreData.grade : null');
    }
  });

  it('derives the headline gate from the exported predicate, not from `live`', () => {
    expect(flat(postureSrc)).toContain('const headlineMeasured = overallScoreWasMeasured(scoreData)');
    // `scoreData.live` is `all_live`, so using it here would suppress the legitimately
    // partial score. Pinned as a construct, not as prose.
    expect(flat(postureSrc)).not.toContain('const headlineMeasured = scoreData.live');
  });

  it('surfaces the SERVER\'S own note as the degrade reason, not a paraphrase', () => {
    expect(flat(postureSrc)).toContain('const headlineReason = scoreData.note');
  });

  it('passes every dimension its OWN liveness, which the call site used to drop', () => {
    const tags = openingTags(postureSrc, 'DimensionBar');
    expect(tags.length).toBeGreaterThanOrEqual(1);
    for (const tag of tags) {
      const t = flat(tag);
      expect(t, `dimension bar with no provenance: ${t}`).toContain('live={dim.live}');
      expect(t, `dimension bar with no source: ${t}`).toContain('source={dim.source}');
    }
  });

  it('gates the "All looking good!" all-clear on the recommendations payload\'s own live', () => {
    // A green check is a verdict. It needs the read behind it as much as a number does.
    const src = flat(postureSrc);
    expect(src).toContain('All looking good!');
    expect(src).toContain('recommendations.live');
    // The exact regression: the old condition treated a missing payload and an empty list
    // as the same thing and gave both the all-clear.
    expect(src).not.toContain('!recommendations || recommendations.recommendations.length === 0');
  });

  it('withholds the grade LETTER with the number — F\'s label is "Critical"', () => {
    // Keeping the letter would leave the verdict standing with the figure gone.
    const src = flat(postureSrc);
    expect(src).toContain('headlineMeasured && gradeConfig');
    expect(src).not.toContain('const gradeConfig = GRADE_CONFIG[scoreData.grade];');
  });
});

describe('operations/ControlTrends.tsx imports the gates rather than forking them', () => {
  it('imports both predicates from the file that owns them', () => {
    // Three surfaces render `overall_score`; a second local copy of the predicate is
    // exactly how they would come to disagree about whether it is a finding.
    expect(trendsSrc).toContain('overallScoreWasMeasured');
    expect(trendsSrc).toContain('dimensionWasMeasured');
    expect(flat(trendsSrc)).toContain("from '../GovernPostureScore'");
  });

  it('withholds the overall figure, its grade AND its colour together', () => {
    const src = flat(trendsSrc);
    expect(src).toContain('const headlineMeasured = overallScoreWasMeasured(score)');
    // `scoreTone(0)` is `text-rose-600`. A slate "0.0" would still say zero and a bare
    // "Grade F" would still say Critical, so all three are gated by the one condition.
    expect(src).toContain('headlineMeasured ? scoreTone(score.overall_score)');
    expect(src).toContain('headlineMeasured ? score.overall_score.toFixed(1)');
    expect(src).not.toContain('${scoreTone(score.overall_score)}`}>');
  });

  it('withholds the score COLOUR for a dimension that is not live', () => {
    // The row's Provenance badge already degraded to Demo and it was not enough: a badge
    // says where a figure came from, it does not stop emerald reading as a measured pass.
    const src = flat(trendsSrc);
    expect(src).toContain('if (!dimensionWasMeasured(dim))');
    expect(src).toContain('unverifiedDimensionTooltip(dim)');
  });

  it('marks the item counts of a non-live dimension too', () => {
    // items_assessed / items_compliant are real arithmetic over a SEEDED inventory for the
    // two non-live dimensions, and this column carried no marker of any kind.
    //
    // The bare counts must be the GATED arm, so the whole ternary is pinned rather than
    // the two halves separately — `toContain('dimensionWasMeasured')` plus
    // `toContain('${dim.items_compliant}')` would both be satisfied with the gate moved
    // somewhere else in the file.
    const src = flat(trendsSrc);
    expect(src).toContain(
      'dimensionWasMeasured(dim) ? ( `${dim.items_compliant}/${dim.items_assessed}` ) : (',
    );
  });
});

describe('TrustStack3Layer.tsx stops a non-liveness test standing in for one', () => {
  it('has NO truthiness gate on `complianceAssurance` left anywhere in its code', () => {
    // The object is derived from a STATIC framework catalog, so it is non-null even when
    // the attestation store failed. Every `agg.complianceAssurance ? …` was therefore an
    // unconditional pass. Asserted as an absence of the construct over the whole file, so
    // a new site cannot reintroduce it quietly.
    expect(flat(trustSrc)).not.toMatch(/agg\.complianceAssurance \?/);
    expect(flat(trustSrc)).not.toContain('live={!!agg.complianceAssurance}');
  });

  it('gates the figure, the sub-count, the bar AND the badge on the payload\'s liveness', () => {
    const src = flat(trustSrc);
    expect(src).toContain('agg.sourceLiveness.sources.compliancePosture.measured');
    expect(src).toContain('live={compliancePostureMeasured}');
    // `width: 0%` is invisible, so an unmeasured posture rendered as a full-width empty
    // emerald track — which reads as "0% assessed", the measurement nobody took.
    expect(src).toContain('{compliancePostureMeasured && (');
    // The readiness score consumed the same two counts and had the same defect one step
    // removed, so it shares the one gate.
    expect(src).toContain('compliance: compliancePostureMeasured');
  });

  it('withholds the posture figure, grade and colour on the degrade', () => {
    const src = flat(trustSrc);
    expect(src).toContain('const postureHeadlineMeasured = overallScoreWasMeasured(posture)');
    expect(src).toContain('scoreColor(postureHeadlineMeasured ? posture!.overall_score : null)');
    // The exact regression: coloured and published off `posture !== null` alone.
    expect(src).not.toContain('posture ? scoreColor(posture.overall_score)');
  });

  it('gives the posture slot its OWN provenance, not the header\'s OR across sources', () => {
    // The only badge in reach was `liveSources.length > 0` from useLiveKPIs — an OR over
    // unrelated AWS sources — so one live source badged another payload's figure.
    const src = flat(trustSrc);
    expect(src).toContain('posture === null ? (');
    expect(src).toContain('posture.live ? (');
    expect(src).toContain('const hasAnyLiveData = liveSources.length > 0');
    // …and the posture figure must not be gated on it.
    expect(src).not.toContain('hasAnyLiveData ? `${posture');
  });
});

/**
 * BOTH PANELS IN THIS FILE RENDER THE SAME SENTENCE, and only one of them was broken.
 *
 * The Verified Permissions panel (`CedarPolicyStorePanel`) reaches
 * "`ListPolicyStores` answered and returned an empty roster, so this is a measured zero
 * rather than a missing read" only AFTER an early `if (!live) return …` arm — so its prose
 * is reachable exclusively on a live read and is CORRECT as written. It is in fact the
 * shape the AgentCore panel should have copied.
 *
 * It is pinned here anyway, at both ends, because a gate on one panel that leaves its twin
 * unguarded is how this defect spread in the first place: the two paragraphs are nearly
 * identical, and a future edit that deletes the early return would recreate the bug on a
 * surface nothing was watching.
 */
const AGENTCORE_PANEL = flat(
  policySrc.slice(policySrc.indexOf('function AgentCorePolicyEnginePanel')),
);
const VP_PANEL = flat(
  policySrc.slice(0, policySrc.indexOf('function AgentCorePolicyEnginePanel')),
);

describe('risk/PolicyAsCode.tsx no longer asserts that a failed call answered', () => {
  it('splits the panel at a real boundary, so neither slice is empty', () => {
    // Guards the two slices above: if the function were renamed, `indexOf` returns -1 and
    // every assertion below would run against the whole file or against nothing — passing
    // or failing for a reason that has nothing to do with the defect.
    expect(policySrc.indexOf('function AgentCorePolicyEnginePanel')).toBeGreaterThan(0);
    expect(AGENTCORE_PANEL.length).toBeGreaterThan(500);
    expect(VP_PANEL.length).toBeGreaterThan(500);
  });

  it('routes the empty roster through the three-state predicate', () => {
    expect(AGENTCORE_PANEL).toContain('const rosterState = policyRosterState(data)');
    // The exact regression: `engines.length === 0` chose the arm, with `live` consulted
    // nowhere, so a failed read took the measured-zero branch.
    expect(AGENTCORE_PANEL).not.toContain('{engines.length === 0 ? (');
  });

  it('keeps the measured-zero sentence ONLY on the measured-zero arm', () => {
    // The sentence itself is correct and worth keeping — for the state it describes.
    expect(AGENTCORE_PANEL).toContain('measured zero rather than a');
    // And it must sit after the `measured-empty` test, never after a bare length check.
    const guard = AGENTCORE_PANEL.indexOf("rosterState === 'measured-empty' ? (");
    const claim = AGENTCORE_PANEL.indexOf('measured zero rather than a');
    expect(guard).toBeGreaterThan(-1);
    expect(claim).toBeGreaterThan(guard);
    // …and the FAILED arm must come first, so an unread roster cannot fall through to it.
    const unread = AGENTCORE_PANEL.indexOf("rosterState === 'unread' ? (");
    expect(unread).toBeGreaterThan(-1);
    expect(unread).toBeLessThan(guard);
  });

  it('renders the server\'s own note on the FAILED arm, where the AWS code lives', () => {
    // `data.note` is `denial_note(...)` on the paged-list path and carries the AWS error
    // code — the only actionable text in the payload, and it was reachable only from the
    // branch where engines EXIST.
    const failedArm = AGENTCORE_PANEL.slice(
      AGENTCORE_PANEL.indexOf("rosterState === 'unread' ? ("),
      AGENTCORE_PANEL.indexOf("rosterState === 'measured-empty' ? ("),
    );
    expect(failedArm.length).toBeGreaterThan(0);
    expect(failedArm).toContain('{data.note &&');
    expect(failedArm).toContain('live: false');
    // It must NOT claim the API answered.
    expect(failedArm).not.toContain('answered and returned an empty roster');
  });

  it('pins the sibling VP panel\'s early !live return, which is why ITS prose is honest', () => {
    expect(VP_PANEL).toContain('measured zero rather than a');
    const earlyReturn = VP_PANEL.indexOf('if (!live) {');
    const claim = VP_PANEL.indexOf('measured zero rather than a');
    expect(earlyReturn).toBeGreaterThan(-1);
    expect(claim).toBeGreaterThan(earlyReturn);
  });
});

describe('operations/AgentAttribution.tsx protects the four non-nullable counts', () => {
  it('runs all three enforceability counts through fmtOpt, like the other six', () => {
    // This file WROTE fmtOpt for exactly this hazard and applied it to the six nullable
    // counts only. The four `int = 0` fields were rendered with .toLocaleString() direct.
    const src = flat(attribSrc);
    for (const field of [
      'enforceable_count',
      'blocked_by_shared_role',
      'collateral_if_role_shared',
    ]) {
      expect(src, `${field} still renders its schema default`)
        .not.toContain(`data.${field}.toLocaleString()`);
      expect(src, `${field} is not gated`)
        .toContain(`fmtOpt(roleWalkMeasured ? data.${field} : null)`);
    }
  });

  it('withholds the amber and rose colours with the numbers', () => {
    // An amber 0 and a rose 0 still assert "measured, and the answer is none".
    const src = flat(attribSrc);
    expect(src).toContain("roleWalkMeasured ? 'text-amber-700' : 'text-slate-400'");
    expect(src).toContain("roleWalkMeasured ? 'text-rose-700' : 'text-slate-400'");
  });

  it('gives the role-failure sentence a THIRD arm instead of denying a failure', () => {
    // `role_failures > 0 ? n failed : 'No role read failed'` is a two-arm test over a
    // three-state fact, and the false arm is prose in the affirmative about a read in
    // which nothing was read.
    const src = flat(attribSrc);
    expect(src).toContain('No role read failed');
    expect(src).toContain('{!roleWalkMeasured ? (');
    expect(src).toContain('no role read was attempted');
    // A MEASURED zero still gets the reassuring sentence — that is the point of the third
    // arm, not a reason to delete the second.
    expect(src).toContain('data.role_failures > 0 ? (');
  });

  it('derives the gate from the exported predicate and names the server\'s reason', () => {
    const src = flat(attribSrc);
    expect(src).toContain('const roleWalkMeasured = roleWalkWasMeasured(data)');
    expect(src).toContain('const roleWalkReason = data.note');
  });
});
