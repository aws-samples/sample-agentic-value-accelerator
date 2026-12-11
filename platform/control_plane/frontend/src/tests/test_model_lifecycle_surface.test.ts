/**
 * THE MODEL LIFECYCLE SURFACE SHIPPED A SELF-REFUTING MIGRATION RECOMMENDATION.
 *
 * `ModelLifecycle.tsx` (rendered at `ModelManagement.tsx:1285`, the Compliance > Lifecycle
 * sub-tab of the CORE `models` module) held a 190-line `LIFECYCLE_DATA` const: 8
 * hand-written models, 38 use-case rows with invented owners and business units, 3
 * migration paths with invented deadlines. One `MockDataBadge` covered the pipeline card;
 * the Use Cases table, the Migration Paths list and the Upcoming Sunsets table carried no
 * provenance marker at all. And its Successor column recommended `sonnet-4-5` as the
 * migration target for `sonnet-4-0` — while AWS had marked
 * `anthropic.claude-sonnet-4-5-20250929-v1:0` LEGACY on 2026-10-08. The surface told a
 * governance audience to migrate onto a deprecated model, under no badge.
 *
 * All of it is deleted and replaced with the live reads. These gates pin the five value
 * rules that replacement rests on, because `tsc` can prove none of them:
 *
 *   1. AN INFERRED SUCCESSOR IS NEVER A NON-ACTIVE MODEL. `isConfirmedActive`, not
 *      `!isDeprecated` — a model whose lifecycle AWS never published is UNKNOWN, and
 *      waving it through is the same class of bug one layer down.
 *   2. THE END-OF-LIFE DATE COMES FROM THE FIELD THAT HOLDS IT, AND THE TWO AWS DATES ARE
 *      NOT INTERCHANGEABLE. `legacyTime` is when AWS MARKED a model legacy — past by
 *      construction. `endOfLifeTime` is the deadline, 181 to 185 days later. Until
 *      2026-11-03 the onboarding spine populated a field NAMED `eol_date` from
 *      `legacyTime`, so a countdown on it rendered every sunsetting model as already
 *      OVERDUE while months of runway remained. FIXED 2026-11-03 in
 *      `govern_model_onboarding_service._fetch_catalog`: both dates now travel under their
 *      own names and the onboarding and continuity endpoints AGREE. The gates below
 *      therefore no longer pin "that field lies" — they pin that the two dates stay
 *      distinct, that the countdown comes off the wire rather than out of the browser's
 *      clock, and that the 181-185d spread is a measured RANGE and not the "exactly six
 *      months" identity an earlier draft of these comments asserted.
 *   3. NULL IS NOT ZERO, AND THE FLAG THAT DECIDES IT IS ON THE RESPONSE. `invocations`
 *      null + `invocations_measured` true is a MEASURED nothing; `invocations` null +
 *      `invocations_measured` false is an absence of measurement. Measured live, 7 of the 8
 *      LEGACY models are the first case, so a row-level null test mislabels 7 of 8.
 *   4. AN UNREAD POOL IS NOT "NO SUCCESSOR EXISTS". 3 of the 8 sunsetting models DO have an
 *      inferable ACTIVE target, so publishing "0 with a successor" after a failed read
 *      overstates the risk as confidently as a fabricated zero understates it.
 *   5. A FAILED POSTURE READ IS NOT A CLEAN FLEET. `lifecyclePosture` returns null, not a
 *      zero-filled posture — "0 LEGACY models" is the single most flattering lie this
 *      surface could tell, because it is the answer a healthy fleet gives.
 *
 * FIXTURE PROVENANCE. The model ids, lifecycle statuses, `legacy_at` / `end_of_life_at`
 * dates and the 10-invocation count below were measured by me on 2026-11-02 from
 * `GET /api/v1/govern/models/{continuity,onboarding}` against the running backend, and the
 * lifecycle block was cross-checked directly against `bedrock:ListFoundationModels` in
 * us-east-1 (124 summaries, 116 ACTIVE with 0 carrying an `endOfLifeTime`, 8 LEGACY all
 * carrying one). They are fixtures, not a live call — this suite has no network.
 *
 * WHERE A LIVE FIXTURE DOES NOT CROSS THE BRANCH, SAID OUT LOUD. On real data every newer
 * sibling of every sunsetting model happens to be ACTIVE except one, so a fixture built
 * only from live rows leaves the `isConfirmedActive` guard mutation ALIVE in most
 * positions. `anthropic.claude-sonnet-4-20250514-v1:0` is the one real id where the nearest
 * newer sibling IS the LEGACY `sonnet-4-5` — that is the shipped defect reproduced from
 * live data, and it is the fixture that kills the mutation. The synthetic cases below are
 * there for the two branches live data cannot reach at all (a null-lifecycle nearest
 * sibling, and an ACTIVE candidate absent from the catalog).
 *
 * Vitest here runs with no jsdom and no React Testing Library, so component bodies cannot
 * be rendered. The derivations live in `components/govern/modelSunsetPlan.ts` precisely so
 * these rules are assertable by value; the component itself is checked as source text.
 */

import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { join } from 'path';
import { codeOnly, openingTags } from './sourceText';
import {
  BUCKET_LABEL,
  POOL_NOT_READ,
  SUCCESSOR_HEURISTIC,
  USAGE_VERDICT_LABEL,
  compareVersion,
  daysLeftClass,
  daysLeftLabel,
  formatIsoDay,
  inferSuccessor,
  lifecyclePosture,
  measuredExposure,
  noActiveModelPublishesEol,
  parseModelFamily,
  providerActiveCount,
  sunsetExposure,
  sunsetPlan,
  usageVerdict,
  type AtRiskModel,
  type SuccessorCandidate,
} from '../components/govern/modelSunsetPlan';
import { isConfirmedActive } from '../components/govern/modelLifecycleStatus';
import { catalogLifecycleBuckets } from '../components/govern/ModelLifecycle';

const COMPONENT = readFileSync(
  join(__dirname, '..', 'components', 'govern', 'ModelLifecycle.tsx'),
  'utf-8',
);
const COMPONENT_CODE = codeOnly(COMPONENT);
const MODULE = readFileSync(
  join(__dirname, '..', 'components', 'govern', 'modelSunsetPlan.ts'),
  'utf-8',
);
const MODULE_CODE = codeOnly(MODULE);

// ─────────────────────────── Live fixtures, 2026-11-02 ───────────────────────────

/** The anthropic / twelvelabs / writer / ai21 slice of the 134-row onboarding spine. */
const SPINE: (SuccessorCandidate & { in_use?: boolean | null; invocations?: number | null })[] = [
  // The eight AWS-marked LEGACY models.
  { model_id: 'ai21.jamba-1-5-large-v1:0', lifecycle: 'LEGACY', in_catalog: true, in_use: false, invocations: null },
  { model_id: 'ai21.jamba-1-5-mini-v1:0', lifecycle: 'LEGACY', in_catalog: true, in_use: false, invocations: null },
  { model_id: 'twelvelabs.marengo-embed-2-7-v1:0', lifecycle: 'LEGACY', in_catalog: true, in_use: false, invocations: null },
  { model_id: 'anthropic.claude-opus-4-1-20250805-v1:0', lifecycle: 'LEGACY', in_catalog: true, in_use: false, invocations: null },
  { model_id: 'writer.palmyra-x4-v1:0', lifecycle: 'LEGACY', in_catalog: true, in_use: false, invocations: null },
  { model_id: 'writer.palmyra-x5-v1:0', lifecycle: 'LEGACY', in_catalog: true, in_use: false, invocations: null },
  { model_id: 'twelvelabs.pegasus-1-2-v1:0', lifecycle: 'LEGACY', in_catalog: true, in_use: false, invocations: null },
  // The only sunsetting model measurably in use: 10 invocations in 720h.
  { model_id: 'anthropic.claude-sonnet-4-5-20250929-v1:0', lifecycle: 'LEGACY', in_catalog: true, in_use: true, invocations: 10 },
  // ACTIVE catalog models.
  { model_id: 'anthropic.claude-sonnet-4-6', lifecycle: 'ACTIVE', in_catalog: true, in_use: false, invocations: null },
  { model_id: 'anthropic.claude-sonnet-5', lifecycle: 'ACTIVE', in_catalog: true, in_use: false, invocations: null },
  { model_id: 'anthropic.claude-sonnet-5-5', lifecycle: 'ACTIVE', in_catalog: true, in_use: false, invocations: null },
  { model_id: 'anthropic.claude-opus-4-5-20251101-v1:0', lifecycle: 'ACTIVE', in_catalog: true, in_use: false, invocations: null },
  { model_id: 'anthropic.claude-opus-4-6-v1', lifecycle: 'ACTIVE', in_catalog: true, in_use: false, invocations: null },
  { model_id: 'anthropic.claude-opus-5-5', lifecycle: 'ACTIVE', in_catalog: true, in_use: false, invocations: null },
  { model_id: 'twelvelabs.marengo-embed-3-0-v1:0', lifecycle: 'ACTIVE', in_catalog: true, in_use: false, invocations: null },
  { model_id: 'twelvelabs.pegasus-1-5-v1:0', lifecycle: 'ACTIVE', in_catalog: true, in_use: false, invocations: null },
  { model_id: 'writer.palmyra-vision-7b', lifecycle: 'ACTIVE', in_catalog: true, in_use: false, invocations: null },
  // Uncatalogued dated models. AWS publishes no lifecycle block for these, so they are
  // UNREPORTED -- not ACTIVE. `sonnet-4` here is the old surface's "Sonnet 4.0".
  { model_id: 'anthropic.claude-sonnet-4-20250514-v1:0', lifecycle: null, in_catalog: false, in_use: false, invocations: null },
  { model_id: 'anthropic.claude-3-5-sonnet-20240620-v1:0', lifecycle: null, in_catalog: false, in_use: false, invocations: null },
];

/** `continuity.substitutability.at_risk`, verbatim shape. */
const AT_RISK: AtRiskModel[] = [
  { model_id: 'ai21.jamba-1-5-large-v1:0', provider: 'AI21 Labs', status: 'LEGACY', legacy_at: '2026-05-26T08:00:00+00:00', end_of_life_at: '2026-11-26T08:00:00+00:00', days_to_end_of_life: 23 },
  { model_id: 'ai21.jamba-1-5-mini-v1:0', provider: 'AI21 Labs', status: 'LEGACY', legacy_at: '2026-05-26T08:00:00+00:00', end_of_life_at: '2026-11-26T08:00:00+00:00', days_to_end_of_life: 23 },
  { model_id: 'twelvelabs.marengo-embed-2-7-v1:0', provider: 'TwelveLabs', status: 'LEGACY', legacy_at: '2026-05-29T08:00:00+00:00', end_of_life_at: '2026-11-30T08:00:00+00:00', days_to_end_of_life: 27 },
  { model_id: 'anthropic.claude-opus-4-1-20250805-v1:0', provider: 'Anthropic', status: 'LEGACY', legacy_at: '2026-07-08T08:00:00+00:00', end_of_life_at: '2027-01-08T08:00:00+00:00', days_to_end_of_life: 66 },
  { model_id: 'writer.palmyra-x4-v1:0', provider: 'Writer', status: 'LEGACY', legacy_at: '2026-09-09T08:00:00+00:00', end_of_life_at: '2027-03-09T08:00:00+00:00', days_to_end_of_life: 126 },
  { model_id: 'writer.palmyra-x5-v1:0', provider: 'Writer', status: 'LEGACY', legacy_at: '2026-09-21T08:00:00+00:00', end_of_life_at: '2027-03-21T08:00:00+00:00', days_to_end_of_life: 138 },
  { model_id: 'twelvelabs.pegasus-1-2-v1:0', provider: 'TwelveLabs', status: 'LEGACY', legacy_at: '2026-09-22T08:00:00+00:00', end_of_life_at: '2027-03-22T08:00:00+00:00', days_to_end_of_life: 139 },
  { model_id: 'anthropic.claude-sonnet-4-5-20250929-v1:0', provider: 'Anthropic', status: 'LEGACY', legacy_at: '2026-10-08T08:00:00+00:00', end_of_life_at: '2027-04-08T08:00:00+00:00', days_to_end_of_life: 156 },
];

/**
 * Days between `legacyTime` and `endOfLifeTime` for each of the 8 pairs above, DERIVED
 * rather than typed, so the two date columns and the gap claim cannot disagree. Every
 * `at_risk` timestamp is `T08:00:00+00:00`, so each difference is a whole number of days
 * and the rounding is exact rather than a tolerance.
 */
const GAPS = AT_RISK.map((m) =>
  Math.round((Date.parse(m.end_of_life_at!) - Date.parse(m.legacy_at!)) / 86_400_000),
);

/** `continuity.substitutability`, measured arm. */
const SUBSTITUTABILITY = {
  measured: true,
  models_total: 124,
  active: 116,
  legacy: 8,
  lifecycle_unreported: 0,
  with_end_of_life_date: 8,
  soonest_end_of_life_at: '2026-11-26T08:00:00+00:00',
};

// ─────────────────────────── 1. The shipped defect ───────────────────────────

describe('an inferred successor is never a model AWS has stopped calling ACTIVE', () => {
  it('rejects the LEGACY sonnet-4-5 that the old surface recommended, on real ids', () => {
    // THE SHIPPED DEFECT, reproduced. `sonnet-4` is "Sonnet 4.0"; its NEAREST higher
    // sibling really is `sonnet-4-5`, which AWS marked LEGACY on 2026-10-08. Drop the
    // `isConfirmedActive` guard in `inferSuccessor` and this assertion flips to
    // `...sonnet-4-5...`, which is the row that shipped.
    const got = inferSuccessor('anthropic.claude-sonnet-4-20250514-v1:0', SPINE);
    expect(got.successor).toBe('anthropic.claude-sonnet-4-6');
    expect(got.successor).not.toBe('anthropic.claude-sonnet-4-5-20250929-v1:0');
    // And the skip is DISCLOSED, not silent.
    expect(got.rejected).toContain('anthropic.claude-sonnet-4-5-20250929-v1:0');
    expect(got.reason).toContain('skipped');
  });

  it('never returns a non-ACTIVE model for ANY of the 8 sunsetting models', () => {
    const byId = new Map(SPINE.map((r) => [r.model_id, r]));
    let inferredCount = 0;
    for (const m of AT_RISK) {
      const { successor } = inferSuccessor(m.model_id, SPINE);
      if (successor == null) continue;
      inferredCount += 1;
      const target = byId.get(successor);
      expect(target, `${successor} must be a known candidate`).toBeDefined();
      expect(
        isConfirmedActive(target!.lifecycle ?? null),
        `${m.model_id} -> ${successor} must be confirmed ACTIVE`,
      ).toBe(true);
    }
    // 4 of 8, measured against the live at-risk list on 2026-11-02. Pinned so this cannot
    // pass vacuously by inferring nothing at all: with every successor null the loop above
    // asserts nothing and the suite would be green over zero checks.
    expect(inferredCount).toBe(4);
  });

  it('skips a nearest sibling whose lifecycle AWS never published, rather than trusting it', () => {
    // Synthetic: live data has no null-lifecycle model that is also the NEAREST newer
    // sibling of a catalogued model, so this branch is unreachable from the live fixture.
    // `!isDeprecated` would accept `-4-6` here; `isConfirmedActive` does not.
    const pool: SuccessorCandidate[] = [
      { model_id: 'anthropic.claude-sonnet-4-5', lifecycle: 'LEGACY', in_catalog: true },
      { model_id: 'anthropic.claude-sonnet-4-6', lifecycle: null, in_catalog: true },
      { model_id: 'anthropic.claude-sonnet-4-7', lifecycle: 'ACTIVE', in_catalog: true },
    ];
    const got = inferSuccessor('anthropic.claude-sonnet-4-5', pool);
    expect(got.successor).toBe('anthropic.claude-sonnet-4-7');
    expect(got.rejected).toEqual(['anthropic.claude-sonnet-4-6']);
  });

  it('does not offer an ACTIVE model that has no catalog row', () => {
    const pool: SuccessorCandidate[] = [
      { model_id: 'acme.widget-1-0', lifecycle: 'LEGACY', in_catalog: true },
      { model_id: 'acme.widget-2-0', lifecycle: 'ACTIVE', in_catalog: false },
    ];
    const got = inferSuccessor('acme.widget-1-0', pool);
    expect(got.successor).toBeNull();
    expect(got.rejected).toEqual(['acme.widget-2-0']);
  });

  it('declines when every higher version is itself LEGACY, instead of picking the newest', () => {
    // The mutation-killing shape: here the HIGHEST version is also LEGACY, so a guard
    // mutation cannot be masked by the sort order picking an ACTIVE row anyway.
    const pool: SuccessorCandidate[] = [
      { model_id: 'acme.widget-1-0', lifecycle: 'LEGACY', in_catalog: true },
      { model_id: 'acme.widget-1-5', lifecycle: 'LEGACY', in_catalog: true },
      { model_id: 'acme.widget-2-0', lifecycle: 'LEGACY', in_catalog: true },
    ];
    const got = inferSuccessor('acme.widget-1-0', pool);
    expect(got.successor).toBeNull();
    expect(got.reason).toContain('itself LEGACY');
    expect(got.rejected).toEqual(['acme.widget-1-5', 'acme.widget-2-0']);
  });

  it('picks the NEAREST higher version, not the newest available', () => {
    // Load-bearing: "newest" would jump `sonnet-4` to `sonnet-5-5` AND would mask the
    // guard mutation above, because the newest sibling happens to be ACTIVE.
    const got = inferSuccessor('anthropic.claude-opus-4-1-20250805-v1:0', SPINE);
    expect(got.successor).toBe('anthropic.claude-opus-4-5-20251101-v1:0');
    expect(got.successor).not.toBe('anthropic.claude-opus-5-5');
  });

  it('declines, with a stated reason, when no version is parseable', () => {
    const got = inferSuccessor('writer.palmyra-x4-v1:0', SPINE);
    expect(got.successor).toBeNull();
    expect(got.reason).toContain('No version is parseable');
    expect(got.rejected).toEqual([]);
  });

  it('labels itself an inference and names the heuristic it actually applies', () => {
    expect(SUCCESSOR_HEURISTIC).toContain('AVA inference, not AWS guidance');
    expect(SUCCESSOR_HEURISTIC).toContain('ACTIVE');
    expect(SUCCESSOR_HEURISTIC).toContain('AWS publishes no successor field');
  });
});

describe('model id parsing refuses rather than guesses', () => {
  it('separates family stem from version across every real naming convention', () => {
    expect(parseModelFamily('anthropic.claude-sonnet-4-5-20250929-v1:0')).toEqual({
      stem: 'anthropic.claude-sonnet',
      version: [4, 5],
    });
    expect(parseModelFamily('anthropic.claude-opus-4-6-v1')).toEqual({
      stem: 'anthropic.claude-opus',
      version: [4, 6],
    });
    expect(parseModelFamily('anthropic.claude-opus-5')).toEqual({
      stem: 'anthropic.claude-opus',
      version: [5],
    });
    expect(parseModelFamily('twelvelabs.marengo-embed-2-7-v1:0')).toEqual({
      stem: 'twelvelabs.marengo-embed',
      version: [2, 7],
    });
    // The release date must not be read as a version component.
    expect(parseModelFamily('anthropic.claude-sonnet-4-20250514-v1:0')).toEqual({
      stem: 'anthropic.claude-sonnet',
      version: [4],
    });
    // Version-before-family (old Claude 3.x) and letter-suffixed families yield NO
    // version, so no successor is inferred for them. A deliberate refusal.
    expect(parseModelFamily('anthropic.claude-3-5-sonnet-20240620-v1:0').version).toEqual([]);
    expect(parseModelFamily('writer.palmyra-x4-v1:0')).toEqual({
      stem: 'writer.palmyra-x4',
      version: [],
    });
    expect(parseModelFamily('ai21.jamba-1-5-large-v1:0').version).toEqual([]);
  });

  it('never reduces an id to an empty stem', () => {
    for (const row of SPINE) {
      expect(parseModelFamily(row.model_id).stem.length).toBeGreaterThan(0);
    }
  });

  it('orders a shorter version strictly below its own prefix extension', () => {
    // A missing component counts -1, not 0: `opus-5` is older than `opus-5-5`. With 0 the
    // two tie and the nearest-match pick becomes arbitrary.
    expect(compareVersion([5], [5, 5])).toBeLessThan(0);
    expect(compareVersion([5, 0], [5])).toBeGreaterThan(0);
    expect(compareVersion([4, 5], [4, 5])).toBe(0);
    expect(compareVersion([4, 10], [4, 9])).toBeGreaterThan(0);
  });
});

// ─────────────────── 2. The end-of-life date comes from the right field ───────────────────

describe('the sunset date is the deadline, not the already-past date AWS marked it legacy', () => {
  it('keeps the two AWS dates distinct and in the right order, on real pairs', () => {
    const rows = sunsetPlan(AT_RISK, SPINE, true);
    const sonnet = rows.find((r) => r.modelId === 'anthropic.claude-sonnet-4-5-20250929-v1:0')!;
    // Measured 2026-11-03: AWS publishes legacyTime 2026-10-08 and endOfLifeTime
    // 2027-04-08 for this model. Both now arrive under their own names on BOTH endpoints;
    // until 2026-11-03 the onboarding spine published the FORMER under the name `eol_date`.
    expect(formatIsoDay(sonnet.endOfLifeAt)).toBe('2027-04-08');
    expect(formatIsoDay(sonnet.legacyAt)).toBe('2026-10-08');
    expect(sonnet.endOfLifeAt).not.toBe(sonnet.legacyAt);
    const jamba = rows.find((r) => r.modelId === 'ai21.jamba-1-5-large-v1:0')!;
    expect(formatIsoDay(jamba.endOfLifeAt)).toBe('2026-11-26');
    expect(formatIsoDay(jamba.legacyAt)).toBe('2026-05-26');
    // Order, on every row: the mark always precedes the deadline. A swap at any layer
    // inverts this, which is the whole user-visible symptom of the fixed bug.
    for (const row of rows) {
      expect(row.legacyAt, `${row.modelId} must carry a legacy date`).not.toBeNull();
      expect(row.endOfLifeAt, `${row.modelId} must carry an EOL date`).not.toBeNull();
      expect(
        row.legacyAt! < row.endOfLifeAt!,
        `${row.modelId}: legacy ${row.legacyAt} must precede EOL ${row.endOfLifeAt}`,
      ).toBe(true);
    }
  });

  it('renders every sunsetting model as having time LEFT, never as already overdue', () => {
    // The user-visible symptom of the bug this surface was built to dodge: with `legacyTime`
    // fed in as the end of life, all 8 rows rendered a NEGATIVE countdown — "161d past",
    // in rose — for models with 23 to 156 days of real runway. The negative direction is
    // asserted separately (`daysLeftLabel(-5)`), so both arms are pinned.
    const rows = sunsetPlan(AT_RISK, SPINE, true);
    expect(rows).toHaveLength(8);
    for (const row of rows) {
      expect(row.daysToEndOfLife, `${row.modelId} must carry a countdown`).not.toBeNull();
      expect(row.daysToEndOfLife!, `${row.modelId} is not overdue`).toBeGreaterThan(0);
      expect(daysLeftLabel(row.daysToEndOfLife)).not.toContain('past');
    }
  });

  it('pins the legacy-to-EOL gap as a measured RANGE, not an "exactly six months" identity', () => {
    // Computed here from the published pairs rather than restated, because "six months"
    // was asserted as an identity in three files and then relayed as "~183 days" — a
    // figure NO pair has. The real spread is 181 to 185 days and it is not constant, so
    // neither date can be derived from the other.
    expect(GAPS).toEqual([184, 184, 185, 184, 181, 181, 181, 182]);
    // EVERYTHING BELOW IS IMPLIED BY THE LINE ABOVE and is kept as a statement of the
    // claim, NOT as an independent gate. Proven, not assumed: weakening
    // `Math.min(...GAPS)).toBe(181)` to `toBeGreaterThan(0)` left the suite 46/46 green
    // (mutation M7), because the exact-list assertion already pins all eight values. The
    // gate that actually defends the RANGE is the prose gate below.
    expect(Math.min(...GAPS)).toBe(181);
    expect(Math.max(...GAPS)).toBe(185);
    expect(new Set(GAPS).size).toBeGreaterThan(1);
    expect(GAPS).not.toContain(183);
  });

  it('keeps the prose in both files stating the range the fixture actually exhibits', () => {
    // THE GATE M7 SHOWED WAS MISSING. The numbers above are pinned, but a comment can
    // still drift away from them — and did, in six sibling files, to "183-185 days" and
    // "~183 days on all 8" when 183 is a gap no pair has. This ties the prose to the
    // fixture, so restating the wrong range turns the suite red.
    const lo = Math.min(...GAPS);
    const hi = Math.max(...GAPS);
    const range = new RegExp(`${lo}\\s*(?:to|-|–|—)\\s*${hi}\\s*days`, 'i');
    for (const [label, raw] of [
      ['modelSunsetPlan.ts', MODULE],
      ['ModelLifecycle.tsx', COMPONENT],
    ] as const) {
      expect(raw, `${label} must state the measured ${lo}-${hi}d range`).toMatch(range);
    }
    // DELIBERATELY POSITIVE-ONLY. The obvious companion assertion —
    // `not.toMatch(/exactly six months/i)` — is the substring trap this repo keeps paying
    // for: both docblocks REFUTE that identity by name ('NOT "EXACTLY SIX MONTHS"'), so
    // the negative form fails on correct prose and would be deleted as noise. Asserting
    // the true range is what rules the false one out.
  });

  it('takes its dates from continuity, and computes no date arithmetic of its own', () => {
    // `eol_date` is a CORRECT field as of 2026-11-03 — this is no longer "do not touch the
    // lying field". It pins ONE SOURCE PER CLAIM: continuity is the only endpoint carrying
    // the at-risk set, both dates, and a SERVER-computed `days_to_end_of_life`.
    expect(COMPONENT_CODE).not.toContain('eol_date');
    expect(MODULE_CODE).not.toContain('eol_date');
    expect(COMPONENT_CODE).toContain('governModelContinuityApi');
    expect(COMPONENT_CODE).toContain('substitutability.at_risk');
    expect(MODULE_CODE).toContain('end_of_life_at');
    expect(MODULE_CODE).toContain('legacy_at');
    // NB these three are SUBSTRING matches and a type declaration alone satisfies them —
    // `AtRiskModel` declares all three field names, so none of them proves `sunsetPlan`
    // still reads the field. The value assertion below is the one that does.
    expect(MODULE_CODE).toContain('days_to_end_of_life');
    // And the countdown is passed through, never recomputed: date arithmetic here would run
    // against the BROWSER's clock and timezone, so a user with a skewed clock would see a
    // different deadline from the one the server measured. `formatIsoDay` slices the ISO
    // string instead, which is why no Date constructor appears.
    expect(MODULE_CODE).not.toContain('new Date');
    expect(MODULE_CODE).not.toContain('Date.now');
    expect(MODULE_CODE).not.toContain('Date.parse');
  });

  it('passes the server countdown through verbatim instead of recomputing it', () => {
    // The mutation-killing shape, and the reason it is a VALUE gate: the wire countdown
    // here is deliberately IMPOSSIBLE to derive from the dates beside it — 7 days against
    // an end_of_life_at ~156 days out. Any client-side recomputation returns ~156 and this
    // flips. A source-text gate cannot catch that, because `days_to_end_of_life` appears in
    // the type declaration whether or not anything reads it.
    const wireDisagrees: AtRiskModel = {
      ...AT_RISK[7],
      days_to_end_of_life: 7,
    };
    const rows = sunsetPlan([wireDisagrees], SPINE, true);
    expect(rows[0].daysToEndOfLife).toBe(7);
    expect(daysLeftLabel(rows[0].daysToEndOfLife)).toBe('7d');
    // Still the server's answer even when it is NEGATIVE: an overdue model AWS has not yet
    // removed must render as overdue, not be clamped to zero or dropped.
    const overdue = sunsetPlan([{ ...AT_RISK[0], days_to_end_of_life: -3 }], SPINE, true);
    expect(overdue[0].daysToEndOfLife).toBe(-3);
    expect(daysLeftLabel(overdue[0].daysToEndOfLife)).toBe('3d past');
    // A null countdown stays null — never 0, which would read as "due today".
    const undated = sunsetPlan([{ ...AT_RISK[0], days_to_end_of_life: null }], SPINE, true);
    expect(undated[0].daysToEndOfLife).toBeNull();
  });

  it('sorts by deadline with undated models LAST, so no date never reads as due now', () => {
    const undated: AtRiskModel = {
      model_id: 'acme.widget-1-0',
      provider: 'Acme',
      status: 'LEGACY',
      legacy_at: null,
      end_of_life_at: null,
      days_to_end_of_life: null,
    };
    const rows = sunsetPlan([undated, ...AT_RISK], SPINE, true);
    expect(rows[0].modelId).toBe('ai21.jamba-1-5-large-v1:0');
    expect(rows[rows.length - 1].modelId).toBe('acme.widget-1-0');
  });

  it('labels an absent date as unpublished, not as zero days and not as "no deadline"', () => {
    expect(daysLeftLabel(null)).toBe('No date published');
    expect(daysLeftLabel(null)).not.toContain('0');
    expect(daysLeftLabel(null).toLowerCase()).not.toContain('no deadline');
    expect(formatIsoDay(null)).toBe('Not published');
    expect(formatIsoDay(undefined)).toBe('Not published');
    // A measured zero must survive as a zero.
    expect(daysLeftLabel(0)).toBe('0d');
    expect(daysLeftLabel(-5)).toBe('5d past');
    // Unknown urgency is NEUTRAL: not rose (invented alarm), not emerald (invented calm).
    expect(daysLeftClass(null)).toBe('text-slate-500');
    expect(daysLeftClass(10)).toContain('rose');
    expect(daysLeftClass(0)).toContain('rose');
    expect(daysLeftClass(-1)).toContain('rose');
    expect(daysLeftClass(400)).not.toContain('emerald');
  });
});

// ─────────────── 3. null is not zero, and the deciding flag is on the response ───────────────

describe('a measured nothing and an unmeasured nothing are different answers', () => {
  it('reads a null invocation count as MEASURED when the response says usage was measured', () => {
    // 7 of the 8 LEGACY models are exactly this shape live: in_use false, invocations null,
    // invocations_measured true. A row-level `invocations == null` test calls all 7 of them
    // unmeasured.
    expect(usageVerdict({ invocationsMeasured: true, inUse: false, invocations: null })).toBe(
      'no-invocation-attributed',
    );
    expect(usageVerdict({ invocationsMeasured: true, inUse: false, invocations: 0 })).toBe(
      'no-invocation-attributed',
    );
  });

  it('reads the same null as UNMEASURED when the response says usage was not measured', () => {
    expect(usageVerdict({ invocationsMeasured: false, inUse: null, invocations: null })).toBe(
      'not-measured',
    );
    // The response flag DOMINATES a row that still carries a boolean: a stale false must
    // not become a clean bill of health.
    expect(usageVerdict({ invocationsMeasured: false, inUse: false, invocations: 0 })).toBe(
      'not-measured',
    );
    expect(usageVerdict({ invocationsMeasured: false, inUse: true, invocations: 99 })).toBe(
      'not-measured',
    );
  });

  it('reads a model absent from the spine as unmeasured, not as unused', () => {
    expect(usageVerdict({ invocationsMeasured: true, inUse: null, invocations: null })).toBe(
      'not-measured',
    );
    const orphan: AtRiskModel = {
      model_id: 'acme.widget-1-0',
      provider: 'Acme',
      status: 'LEGACY',
      legacy_at: null,
      end_of_life_at: '2027-01-01T00:00:00+00:00',
      days_to_end_of_life: 60,
    };
    const rows = sunsetPlan([orphan], SPINE, true);
    expect(rows[0].usage).toBe('not-measured');
    expect(rows[0].invocations).toBeNull();
  });

  it('carries the measured count only on the invoked arm, as a floor', () => {
    const rows = sunsetPlan(AT_RISK, SPINE, true);
    const sonnet = rows.find((r) => r.modelId === 'anthropic.claude-sonnet-4-5-20250929-v1:0')!;
    expect(sonnet.usage).toBe('invoked');
    expect(sonnet.invocations).toBe(10);
    for (const row of rows.filter((r) => r.usage !== 'invoked')) {
      expect(row.invocations).toBeNull();
    }
  });

  it('keeps three usage buckets that sum to the denominator, never two', () => {
    const rows = sunsetPlan(AT_RISK, SPINE, true);
    const e = sunsetExposure(rows);
    expect(e.total).toBe(8);
    expect(e.invoked).toBe(1);
    expect(e.noInvocationAttributed).toBe(7);
    expect(e.notMeasured).toBe(0);
    expect(e.invoked + e.noInvocationAttributed + e.notMeasured).toBe(e.total);
    // The unmeasured arm is NEUTRAL, so an unread model cannot render green or amber.
    expect(USAGE_VERDICT_LABEL['not-measured']).toBe('Not measured');
    expect(Object.keys(USAGE_VERDICT_LABEL)).toHaveLength(3);
  });

  it('moves the whole population to not-measured when usage was not measured', () => {
    const rows = sunsetPlan(AT_RISK, SPINE, false);
    const e = sunsetExposure(rows);
    expect(e.notMeasured).toBe(8);
    expect(e.invoked).toBe(0);
    expect(e.noInvocationAttributed).toBe(0);
    // AND the stale count is suppressed. `sonnet-4-5` still carries `invocations: 10` on
    // its row; publishing it under a "not measured" verdict would put a hard number beside
    // a disclaimer, and the number is what gets read. Without this assertion the
    // `usage === 'invoked' ? ... : null` guard in `sunsetPlan` is unfailable, because every
    // other row in the live fixture carries null anyway.
    const sonnet = rows.find((r) => r.modelId === 'anthropic.claude-sonnet-4-5-20250929-v1:0')!;
    expect(sonnet.usage).toBe('not-measured');
    expect(sonnet.invocations).toBeNull();
  });
});

// ─────────────── 4. an unread pool is not "no successor exists" ───────────────

describe('an unread candidate pool is disclosed, not rendered as an absence of options', () => {
  it('returns POOL_NOT_READ per row and NULL counts, not zeros', () => {
    const rows = sunsetPlan(AT_RISK, null, true);
    expect(rows).toHaveLength(8);
    for (const row of rows) {
      expect(row.successor).toEqual(POOL_NOT_READ);
      expect(row.successor.reason).toContain('NOT a finding that none exists');
      expect(row.providerActive).toBeNull();
      // The flag said usage WAS measured; with no rows to read, nothing was.
      expect(row.usage).toBe('not-measured');
    }
    const e = sunsetExposure(rows);
    expect(e.withInferredSuccessor).toBeNull();
    expect(e.withoutInferredSuccessor).toBeNull();
    // Not zero. Zero would read as "no model has an upgrade path", the alarming lie.
    expect(e.withInferredSuccessor).not.toBe(0);
    expect(e.withoutInferredSuccessor).not.toBe(8);
    // Measured: 4 of these 8 DO have an inferable ACTIVE target, so a zero here would
    // delete four real upgrade paths as well as inventing a risk.
    expect(sunsetExposure(sunsetPlan(AT_RISK, SPINE, true)).withInferredSuccessor).toBe(4);
  });

  it('publishes real successor coverage when the pool WAS read', () => {
    const e = sunsetExposure(sunsetPlan(AT_RISK, SPINE, true));
    expect(e.withInferredSuccessor).toBe(4);
    expect(e.withoutInferredSuccessor).toBe(4);
    expect(e.withInferredSuccessor! + e.withoutInferredSuccessor!).toBe(e.total);
  });

  it('distinguishes "no newer sibling" from "this provider has nothing ACTIVE left"', () => {
    // AI21 Labs: both its catalog models are LEGACY. That is the real exit risk, and it is
    // a different finding from a merely unparseable version.
    expect(providerActiveCount('ai21.jamba-1-5-large-v1:0', SPINE)).toEqual({
      active: 0,
      total: 2,
    });
    expect(providerActiveCount('writer.palmyra-x4-v1:0', SPINE)).toEqual({ active: 1, total: 3 });
    // Uncatalogued rows are excluded from both numerator and denominator, so the ratio is
    // over what the catalog actually knows.
    const anthropic = providerActiveCount('anthropic.claude-sonnet-4-6', SPINE);
    expect(anthropic.total).toBe(8);
    expect(anthropic.active).toBe(6);
  });
});

// ─────────────── 5. a failed posture read is not a clean fleet ───────────────

describe('lifecycle posture is null when unmeasured, never a zero-filled posture', () => {
  it('reports the three buckets summing to the denominator when measured', () => {
    const p = lifecyclePosture(SUBSTITUTABILITY)!;
    expect(p).not.toBeNull();
    expect(p.total).toBe(124);
    expect(p.active + p.legacy + p.unreported).toBe(p.total);
    expect(p.legacy).toBe(8);
    expect(p.withEndOfLifeDate).toBe(8);
  });

  it('returns null — not 0 LEGACY — when the read did not answer', () => {
    expect(lifecyclePosture({ ...SUBSTITUTABILITY, measured: false })).toBeNull();
    expect(lifecyclePosture(null)).toBeNull();
    expect(lifecyclePosture(undefined)).toBeNull();
  });

  it('returns null when ANY single count is absent, rather than coercing it to zero', () => {
    // One null count is enough: a posture with legacy coerced to 0 is a clean fleet.
    expect(lifecyclePosture({ ...SUBSTITUTABILITY, legacy: null })).toBeNull();
    expect(lifecyclePosture({ ...SUBSTITUTABILITY, active: null })).toBeNull();
    expect(lifecyclePosture({ ...SUBSTITUTABILITY, models_total: null })).toBeNull();
    expect(lifecyclePosture({ ...SUBSTITUTABILITY, lifecycle_unreported: null })).toBeNull();
    expect(lifecyclePosture({ ...SUBSTITUTABILITY, with_end_of_life_date: null })).toBeNull();
  });

  it('returns a NULL exposure, not 0 of 0, when the denominator was not measured', () => {
    const rows = sunsetPlan(AT_RISK, SPINE, true);
    const p = lifecyclePosture(SUBSTITUTABILITY)!;
    expect(measuredExposure(p, rows)).not.toBeNull();
    expect(measuredExposure(p, rows)!.total).toBe(8);
    // With the catalog read failed, `atRisk` is `[]`, so a bare tally returns a
    // well-formed 0 / 0 / 0 over a total of 0 — the most flattering output available. The
    // wrapper refuses instead.
    expect(sunsetExposure([]).total).toBe(0);
    expect(measuredExposure(null, [])).toBeNull();
    expect(measuredExposure(null, rows)).toBeNull();
  });

  it('derives "no ACTIVE model publishes an EOL date" only when the payload settles it', () => {
    const rows = sunsetPlan(AT_RISK, SPINE, true);
    const p = lifecyclePosture(SUBSTITUTABILITY)!;
    expect(noActiveModelPublishesEol(p, rows)).toBe(true);
    // Eight dated models but only seven are LEGACY: the eighth could be ACTIVE, so the
    // claim is NOT derivable. `with_end_of_life_date === legacy` alone is not enough.
    expect(noActiveModelPublishesEol({ ...p, legacy: 7 }, rows)).toBeNull();
    // A LEGACY model with no date breaks the derivation too.
    const undatedRows = sunsetPlan(
      [{ ...AT_RISK[0], end_of_life_at: null, days_to_end_of_life: null }, ...AT_RISK.slice(1)],
      SPINE,
      true,
    );
    expect(noActiveModelPublishesEol(p, undatedRows)).toBeNull();
    // More dated models than LEGACY ones: some ACTIVE model does carry a date.
    // NB the field is `withEndOfLifeDate` here, not the wire's `with_end_of_life_date` — a
    // spread with the wire name adds a dead key and silently leaves the real one at 8,
    // which is how the first draft of this assertion passed while proving nothing.
    expect(noActiveModelPublishesEol({ ...p, withEndOfLifeDate: 9 }, rows)).toBe(false);
    expect(noActiveModelPublishesEol(null, rows)).toBeNull();
  });

  it('keeps UNREPORTED a distinct label, never folded into Active or Legacy', () => {
    expect(BUCKET_LABEL.UNREPORTED).toBe('Status not reported');
    expect(BUCKET_LABEL.UNREPORTED).not.toContain('Active');
    expect(BUCKET_LABEL.UNREPORTED).not.toContain('Legacy');
    expect(new Set(Object.values(BUCKET_LABEL)).size).toBe(3);
  });

  it('classifies each sunsetting row from the status AWS published', () => {
    const rows = sunsetPlan(AT_RISK, SPINE, true);
    expect(rows.every((r) => r.lifecycleBucket === 'LEGACY')).toBe(true);
    const unreported = sunsetPlan([{ ...AT_RISK[0], status: null }], SPINE, true);
    expect(unreported[0].lifecycleBucket).toBe('UNREPORTED');
  });
});

// ─────────────── The fabrication is gone, not merely badged ───────────────

describe('no invented owner, business unit, date or successor survives in the component', () => {
  it('has deleted the hardcoded lifecycle and migration consts outright', () => {
    expect(COMPONENT_CODE).not.toContain('LIFECYCLE_DATA');
    expect(COMPONENT_CODE).not.toContain('MIGRATION_PATHS');
    expect(COMPONENT_CODE).not.toContain('successorModel');
    expect(COMPONENT_CODE).not.toContain('regulatoryHold');
    expect(COMPONENT_CODE).not.toContain('holdReason');
  });

  it('carries no invented people, business units or governance bodies', () => {
    for (const invented of [
      'businessUnit',
      'Retail Banking',
      'Risk & Compliance',
      'RAI Council',
      'MRM Committee',
      'ML Platform',
      'Fair lending',
      'owner:',
      'actor:',
      'lastActivity',
      'blockerReason',
    ]) {
      expect(COMPONENT_CODE, `invented datum still present: ${invented}`).not.toContain(invented);
    }
  });

  it('contains no hardcoded calendar date at all — every date comes off the wire', () => {
    // The old file carried roughly fifty `2026-05-27`-shaped literals across the use-case
    // rows, the history timelines, the migration deadlines and the sunset dates. Comments
    // are stripped first, so this file's docblock may still cite measured dates as
    // evidence without satisfying the gate.
    const dateLiterals = COMPONENT_CODE.match(/\b\d{4}-\d{2}-\d{2}\b/g) ?? [];
    expect(dateLiterals).toEqual([]);
  });

  it('renders no table of invented rows: the one table is driven by the live join', () => {
    const tables = COMPONENT_CODE.match(/<table\b/g) ?? [];
    expect(tables).toHaveLength(1);
    expect(COMPONENT_CODE).toContain('rows.map');
    expect(COMPONENT_CODE).toContain('sunsetPlan(');
  });
});

describe('every claim on the surface carries its provenance', () => {
  it('never renders a Live badge without naming its source, and never live={false}', () => {
    const live = openingTags(COMPONENT_CODE, 'LiveDataBadge');
    expect(live.length).toBeGreaterThan(0);
    for (const tag of live) {
      expect(tag, `LiveDataBadge without a source: ${tag}`).toContain('source');
      // `live={false}` degrades to a Demo pill, which claims seeded data where this
      // surface has none. Each section picks its badge from its own measured flag instead.
      expect(tag).not.toContain('live={false}');
    }
  });

  it('pairs every Live badge with a Mock fallback, so no section renders unbadged', () => {
    // SIX badged sections, and the comment said "Four" while listing six until
    // 2026-11-16: catalog, registry, runtime, posture, exposure, sunsets.
    const live = openingTags(COMPONENT_CODE, 'LiveDataBadge');
    const mock = openingTags(COMPONENT_CODE, 'MockDataBadge');
    expect(live.length).toBe(6);
    expect(mock.length).toBe(6);
    for (const tag of mock) {
      expect(tag, `MockDataBadge without an integration: ${tag}`).toContain('integration');
    }
  });

  it('labels the successor column as an inference and prints the heuristic beside it', () => {
    expect(COMPONENT_CODE).toContain('Successor (inferred)');
    expect(COMPONENT_CODE).toContain('SUCCESSOR_HEURISTIC');
    expect(COMPONENT_CODE).toContain('an INFERENCE');
    // And it discloses the skipped candidates, which is where `sonnet-4-5` now surfaces.
    expect(COMPONENT_CODE).toContain('rejected');
  });

  it('publishes a denominator beside every exposure and posture numerator', () => {
    // EXACT counts, not a floor. The first draft of this gate used
    // `toBeGreaterThanOrEqual(5)` against 6 real occurrences, so deleting a denominator
    // left it green — proven by mutation. A floor can prove a breach but never compliance.
    const exposureDenominators = COMPONENT_CODE.match(/of \{exposure\.total\}/g) ?? [];
    const postureDenominators = COMPONENT_CODE.match(/of \{posture\.total\}/g) ?? [];
    expect(exposureDenominators).toHaveLength(3); // invoked / attributed / not-measured
    expect(postureDenominators).toHaveLength(3); // active / legacy / eol-date coverage
    // The fourth exposure tile and the EOL tile use the `n / d` form instead.
    expect(COMPONENT_CODE).toContain('/ {exposure.total}');
    expect(COMPONENT_CODE).toContain('/ {posture.legacy}');
  });

  it('states the method: which API, which window, which predicate', () => {
    expect(COMPONENT_CODE).toContain('modelLifecycle.endOfLifeTime');
    expect(COMPONENT_CODE).toContain('/aws/bedrock/model-invocations');
    expect(COMPONENT_CODE).toContain('invocation_window_hours');
    expect(COMPONENT_CODE).toContain('FLOOR');
  });

  it('says what it does NOT establish, including that AWS endorses no migration path', () => {
    expect(COMPONENT_CODE).toContain('does_not_establish');
    expect(COMPONENT_CODE).toContain('NOT an AWS-endorsed migration path');
    expect(COMPONENT_CODE).toContain('NOT a use-case or owner inventory');
  });

  it('renders a failed read as "not measured", never as a zero or a finding', () => {
    expect(COMPONENT_CODE).toContain('not a finding of zero');
    const notMeasured = openingTags(COMPONENT_CODE, 'NotMeasured');
    for (const tag of notMeasured) {
      expect(tag).toContain('what=');
    }
    // SIX arms, named individually rather than counted against a floor. The first draft
    // asserted `>= 4` against 5 real arms, so deleting one left it green — proven by
    // mutation. Every independent read on this surface needs its own arm, and only
    // naming them proves each one is still there.
    for (const what of [
      'what="The Bedrock catalog"',
      'what="The SageMaker model registry"',
      'what="CloudWatch runtime metrics"',
      'what="The catalog lifecycle posture"',
      // REWORDED 2026-11-09 with the string itself. It read "The sunsetting population, so
      // exposure over it," and reached the screen as "The sunsetting population... was not
      // measured" - `population` is this module's internal vocabulary, not a reader's. The
      // prose gate could not see it: `what=` was absent from its scanned prop list until
      // the same day. Pin and string move together or the gate makes the fix impossible.
      'what="Which models are being sunset, so exposure over them,"',
      'what="The at-risk model list"',
    ]) {
      expect(COMPONENT_CODE, `missing not-measured arm: ${what}`).toContain(what);
    }
    expect(notMeasured).toHaveLength(6);
  });

  it('renders the AWS-published end-of-life dates rather than declaring them absent', () => {
    /**
     * A REGRESSION GATE AGAINST A MEASUREMENT ARTEFACT, not against a coding mistake.
     *
     * The brief for the 2026-11-16 pass measured `endOfLifeTime` as present on 0 of 126
     * models and asked for this block to be deleted, or replaced by an explicit "AWS does
     * not publish an EOL date for any model in this account". It was measured with the AWS
     * CLI, whose bundled botocore does not declare the field and therefore DISCARDS it:
     * boto3 1.43.118 returns it on 18 of 126 in the same region and account, which is
     * exactly the LEGACY set, soonest deadline 9 days out. Deleting this table would have
     * removed 18 live deadlines and rendered the opposite of the truth in their place.
     *
     * So the positives below are the real defence - they are what a deletion removes - and
     * the negative is the second half, because the replacement text is the specific wrong
     * sentence that brief asked for. Both halves are mutation-proven.
     */
    expect(COMPONENT_CODE).toContain('modelLifecycle.endOfLifeTime');
    // The dated-coverage numerator still renders on the posture card, at all THREE of its
    // sites - the tile, the chip and the chip's method tooltip. COUNTED, not `toContain`-ed:
    // a single presence check is satisfied by any one of the three, so deleting the tile
    // would have left it green. Mutation-proven at one site.
    const datedSites = COMPONENT_CODE.match(/posture\.withEndOfLifeDate/g) ?? [];
    expect(datedSites).toHaveLength(3);
    // ...and the table still has its End-of-life column and its live-joined rows.
    expect(COMPONENT_CODE).toContain('End of life');
    expect(COMPONENT_CODE).toContain('Upcoming Sunsets');
    expect(COMPONENT_CODE).toContain('rows.map');
    // No rendered string may assert that AWS publishes no end-of-life date anywhere. This
    // is NOT a pattern that matches nothing by construction: it is checked against the
    // exact wording the brief proposed, and mutation-proven by inserting that sentence.
    expect(COMPONENT_CODE).not.toMatch(
      /publishes no end-of-life|does not publish an end-of-life|no EOL date for any model/i,
    );
  });

  it('degrades the exposure section whole, not just its badge, when the denominator is unread', () => {
    // The population size comes from the CONTINUITY read while the buckets come from the
    // USAGE read. Gating only the badge renders 0 / 0 / 0 over a total of 0 — an all-clear
    // assembled entirely out of absent data.
    expect(COMPONENT_CODE).toContain('{exposure && onboarding?.invocations_measured');
    expect(COMPONENT_CODE).toContain('measuredExposure(posture, rows)');
    // The guard is NOT a bare `sunsetExposure` call in the renderer: that form let a
    // `{true ? (` mutation through on the first pass, because a source-text gate is all a
    // JSX condition can be defended by.
    expect(COMPONENT_CODE).not.toContain('sunsetExposure(');
  });
});

describe('the catalog card counts LEGACY and UNKNOWN as two different findings', () => {
  /**
   * The card rendered `Math.max(catalog.total - catalog.active, 0)` labelled "legacy",
   * under a `LiveDataBadge`. That quantity is `legacy + unreported`.
   *
   * The service buckets every model into exactly one of ACTIVE / LEGACY / unreported and
   * refuses this very fold one layer down ("AWS said nothing. Not folded into `active` -
   * silence is not health"). A client-side subtraction of `active` alone undoes that
   * refusal and republishes UNKNOWN as a known deprecation state.
   *
   * Measured 2026-11-16: `lifecycle_unreported` is 0 of 126 in us-east-1, so the old
   * subtraction returned the true 18 and was RIGHT BY LUCK. The fixture below therefore
   * CROSSES THE BOUNDARY the code branches on - an unreported count above zero - because a
   * fixture that keeps it at today's zero makes the two expressions equal by construction
   * and cannot fail against the bug.
   */
  const LIVE_SHAPE = { total: 126, active: 108, lifecycle_unreported: 0 };

  it('reproduces the measured live catalog split', () => {
    const b = catalogLifecycleBuckets(LIVE_SHAPE, true);
    expect(b).toBeTruthy();
    expect(b!.total).toBe(126);
    expect(b!.active).toBe(108);
    expect(b!.legacy).toBe(18);
    expect(b!.unreported).toBe(0);
    // The three buckets account for the whole denominator, which is the property the
    // reader is shown. Asserted as arithmetic so a relabelled tile cannot satisfy it.
    expect(b!.active + b!.legacy! + b!.unreported!).toBe(b!.total);
  });

  it('does NOT fold the models AWS stayed silent about into LEGACY', () => {
    // 8 models with no lifecycle block. The old subtraction yields 26; only 18 are LEGACY.
    const b = catalogLifecycleBuckets({ total: 126, active: 100, lifecycle_unreported: 8 }, true);
    expect(b!.legacy).toBe(18);
    expect(b!.unreported).toBe(8);
    // Pinned against the defective expression itself, so this test states the bug it
    // defends rather than just a number that happens to differ from it.
    expect(b!.legacy).not.toBe(126 - 100);
    expect(b!.active + b!.legacy! + b!.unreported!).toBe(126);
  });

  it('publishes NO legacy count when the unreported count was not published', () => {
    // An older backend, or the cross-region merge path that has already dropped response
    // fields once. `legacy` must be unmeasured, NOT `total - active` and NOT 0.
    const b = catalogLifecycleBuckets({ total: 126, active: 108 }, true);
    expect(b).toBeTruthy();
    expect(b!.legacy).toBeNull();
    expect(b!.unreported).toBeNull();
    // The measured halves still render: refusing one derived number does not blank the card.
    expect(b!.total).toBe(126);
    expect(b!.active).toBe(108);
  });

  it('treats an explicit null unreported count as unmeasured, not as zero', () => {
    const b = catalogLifecycleBuckets({ total: 126, active: 108, lifecycle_unreported: null }, true);
    expect(b!.legacy).toBeNull();
    expect(b!.unreported).toBeNull();
  });

  it('returns null when the catalog read did not answer or is not live', () => {
    expect(catalogLifecycleBuckets(null, true)).toBeNull();
    expect(catalogLifecycleBuckets(LIVE_SHAPE, false)).toBeNull();
  });

  it('renders the four buckets off the derive, with no bare active-only subtraction left', () => {
    expect(COMPONENT_CODE).toContain('catalogLifecycleBuckets(catalog, catalogLive)');
    expect(COMPONENT_CODE).toContain('catalogBuckets.unreported');
    expect(COMPONENT_CODE).toContain('status not reported');
    // THE FOLD ITSELF. The subtraction survives exactly once, inside the derive, where it
    // is the three-term form; the two-term render form must be gone. Counted rather than
    // `toContain`-ed, because one occurrence is satisfied by either site.
    const subtractions = COMPONENT_CODE.match(/catalog\.total - catalog\.active/g) ?? [];
    expect(subtractions).toHaveLength(1);
    expect(COMPONENT_CODE).toContain('catalog.total - catalog.active - unreported');
    expect(COMPONENT_CODE).not.toContain('Math.max(catalog.total - catalog.active, 0)');
  });
});

describe('a measured-empty SageMaker registry reads as empty, not as 0 of N approved', () => {
  /**
   * `total` was on the wire and rendered nowhere, so an account with no model packages
   * rendered `0 approved / 0 pending / 0 rejected` - which reads as a registry whose
   * approvals are all missing, the opposite of the truth.
   *
   * Measured 2026-11-16: `sagemaker:ListModelPackages` returns 0 packages (one empty
   * package GROUP, `ava-govern-fraud-classifier`) and `ListModelCards` returns 0. So this
   * is a measured zero over a live read - the badge was never the defect and does not
   * change. A customer WITH packages gets the counted arm, denominated by the same `total`.
   */
  it('renders an explicit empty arm, chosen from the response total', () => {
    expect(COMPONENT_CODE).toContain('registry.total === 0');
    expect(COMPONENT_CODE).toContain('nothing to approve');
  });

  it('publishes the denominator beside each approval count on the counted arm', () => {
    // Exact count, not a floor: deleting one denominator must go red. The first draft of
    // the sibling gate above used `toBeGreaterThanOrEqual` and survived a deletion.
    const denominators = COMPONENT_CODE.match(/of \{registry\.total\}/g) ?? [];
    expect(denominators).toHaveLength(3);
  });

  it('keeps the read badged LIVE, because a measured zero is a measurement', () => {
    // The empty state must not be reached by degrading the badge to Demo - that would
    // claim seeded data over a real API call that answered.
    const live = openingTags(COMPONENT_CODE, 'LiveDataBadge');
    const sagemaker = live.filter(t => t.includes('SageMaker ListModelPackages'));
    expect(sagemaker).toHaveLength(1);
    expect(sagemaker[0]).toContain('registry?.live === true');
  });
});
