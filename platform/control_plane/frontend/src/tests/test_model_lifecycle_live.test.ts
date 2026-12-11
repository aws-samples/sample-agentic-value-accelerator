/**
 * ModelLifecycle.tsx — the 2026-11-10 live pass, gated.
 *
 * ── WHAT THIS PASS ACTUALLY FOUND, BECAUSE IT CHANGES WHAT NEEDS DEFENDING ─────────────
 * The brief said six `MockDataBadge`s on this surface render seeded data that needs wiring
 * to live endpoints. MEASURED by curl against the running backend on 2026-11-10, all six
 * are the DEGRADE ARM of a ternary over a read that answers `live: true`, so not one of
 * them renders seeded data. Every endpoint the file already called was live:
 *
 *   /govern/models/catalog            live  bedrock-list-foundation-models        126 / 118 active
 *   /govern/models/runtime-metrics    live  cloudwatch-aws-bedrock                7716 calls / 9 models
 *   /govern/sagemaker/model-registry  live  sagemaker-list-model-packages         0 packages
 *   /govern/models/continuity         live  substitutability measured             126 / 118 / 8 LEGACY
 *   /govern/models/onboarding         live  invocations_measured true             136 rows
 *   /govern/models/lifecycle-exposure live  bedrock + cloudwatch-logs-insights    1 of 9 non-ACTIVE
 *
 * The brief also said `SageMaker ListModelPackages` has no endpoint behind it. One does:
 * `/govern/sagemaker/model-registry`, which this file has always called, live with
 * `total: 0`. So that tile is a MEASURED ZERO over a real `ListModelPackages` call, not
 * demo data and not an unwired integration. Both of its badges therefore stay, and the
 * gate below pins the Demo arm's presence AND pins that no Bedrock catalog number was
 * substituted into the tile, because catalog models and SageMaker model packages are
 * different sets of things and swapping them is a wrong number rather than a wiring fix.
 *
 * So what is defended here is the arm that was MISSING, not either arm that was present:
 * every badge rendered Demo while its request was in flight, because `response.live` is
 * false before the response exists. On every mount this surface showed six amber Demo
 * pills over six "was not measured" bodies, for seconds warm and permanently on any read
 * that never settles. Plus the one denominator nothing on the surface could produce: the
 * share of the traffic we actually send that goes to a deprecated model.
 *
 * ── TWO MATCHER TRAPS THIS FILE AVOIDS ON PURPOSE ──────────────────────────────────────
 * 1. A positive source assertion over RAW source is satisfied by the comment that
 *    describes the line. Everything here reads `codeOnly(...)`, and the whole construct
 *    rather than a fragment.
 * 2. `not.toBe(x)`, `not.toBeNull()` and `not.toEqual(x)` ALL PASS against `undefined` in
 *    vitest 4.1.2, so a DELETED field satisfies a gate whose only check is one of those.
 *    Every negative assertion below is paired with a positive one on the same value in the
 *    same `it()`, and the null-versus-zero tests assert the exact value in both
 *    directions rather than asserting that it is "not zero".
 */

import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { join } from 'path';

import { codeOnly, openingTags } from './sourceText';
import {
  invokedLifecycleView,
  type InvokedLifecycleRead,
} from '../components/govern/ModelLifecycle';

const COMPONENT = readFileSync(
  join(__dirname, '..', 'components', 'govern', 'ModelLifecycle.tsx'),
  'utf8',
);
const CODE = codeOnly(COMPONENT);

/**
 * The section added by this pass, sliced out of the component so an assertion about it
 * cannot be satisfied by a sibling card that happens to carry the same words.
 *
 * END MARKER CHOSEN BY MEASUREMENT, not by guess. The obvious marker was the next
 * heading's text, `Upcoming Sunsets` — and that heading's `title=` attribute is written
 * BEFORE its text in the source, so slicing there dragged the next card's provenance
 * sentence (and its em dash) into this section's slice and made the em-dash assertion
 * below fail on a string this pass did not write.
 */
function newSection(code: string): string {
  const from = code.indexOf('Lifecycle of Models in Use');
  const to = code.indexOf('Every date below is AWS-published');
  expect(from, 'the in-use lifecycle section heading is gone').toBeGreaterThan(0);
  expect(to, 'the Upcoming Sunsets provenance sentence is gone').toBeGreaterThan(from);
  return code.slice(from, to);
}

/** The SageMaker tile alone, for the no-substitution gate. */
function sageMakerCard(code: string): string {
  const from = code.indexOf('SageMaker Registry Approvals');
  const to = code.indexOf('Runtime Invocations');
  expect(from).toBeGreaterThan(0);
  expect(to).toBeGreaterThan(from);
  return code.slice(from, to);
}

/**
 * A read in the shape the live endpoint actually returns, with every count DISTINCT.
 *
 * THE DISTINCTNESS IS THE GATE. The live payload has `unresolved_in_use` and
 * `lifecycle_unreported_in_use` both empty, so a derive that read one array where it meant
 * the other would be invisible against real data — 0 equals 0 — and the mutation would
 * survive. Here the four bucket sizes are 4 / 3 / 2 / 1 and the denominator is 10, so any
 * swap, any double-read and any off-by-one array shows up as a different number.
 */
function read(over: Partial<InvokedLifecycleRead> = {}): InvokedLifecycleRead {
  return {
    at_risk_in_use: [
      {
        metric_model_id: 'anthropic.claude-sonnet-4-5-20250929-v1:0',
        observed_forms: ['us.anthropic.claude-sonnet-4-5-20250929-v1:0'],
        invocations_in_window: 151,
        catalog_model_id: 'anthropic.claude-sonnet-4-5-20250929-v1:0',
        resolution: 'exact',
        status: 'LEGACY',
        end_of_life_date: '2027-04-08T08:00:00+00:00',
      },
      { metric_model_id: 'b', catalog_model_id: 'b', resolution: 'exact', status: 'LEGACY', end_of_life_date: null },
      { metric_model_id: 'c', catalog_model_id: 'c', resolution: 'exact', status: 'LEGACY', end_of_life_date: null },
      { metric_model_id: 'd', catalog_model_id: 'd', resolution: 'exact', status: 'LEGACY', end_of_life_date: null },
    ],
    at_risk_available: [],
    active_in_use: [
      { metric_model_id: 'e', catalog_model_id: 'e', resolution: 'exact', status: 'ACTIVE', end_of_life_date: null },
      { metric_model_id: 'f', catalog_model_id: 'f', resolution: 'exact', status: 'ACTIVE', end_of_life_date: null },
      { metric_model_id: 'g', catalog_model_id: 'g', resolution: 'exact', status: 'ACTIVE', end_of_life_date: null },
    ],
    unresolved_in_use: [
      { metric_model_id: 'h', catalog_model_id: null, resolution: 'unresolved', status: null, end_of_life_date: null },
      { metric_model_id: 'i', catalog_model_id: null, resolution: 'unresolved', status: null, end_of_life_date: null },
    ],
    lifecycle_unreported_in_use: [
      { metric_model_id: 'j', catalog_model_id: 'j', resolution: 'exact', status: null, end_of_life_date: null },
    ],
    exposure_count: 4,
    catalog_total: 126,
    invoked_total: 10,
    usage_predicate: 'modelId field of /aws/bedrock/model-invocations (120-day retention)',
    usage_window_hours: 720,
    usage_source: 'cloudwatch-logs-insights:/aws/bedrock/model-invocations',
    usage_truncated: false,
    unattributed_invocations: 1,
    live: true,
    source: 'bedrock-list-foundation-models + cloudwatch-logs-insights:/aws/bedrock/model-invocations (1 region(s))',
    note: '1 of 9 invoked model(s) are marked non-ACTIVE by AWS',
    ...over,
  };
}

// ───────────── The derive refuses to answer rather than answer flatteringly ─────────────

describe('the in-use lifecycle view is null on a read that did not answer, never zero-filled', () => {
  it('returns null before any read exists', () => {
    expect(invokedLifecycleView(null)).toBeNull();
  });

  it('returns null on a payload whose own live flag is false', () => {
    // The shape being refused: a `live: false` payload still carries well-formed empty
    // arrays, so the buckets would render 0 / 0 / 0 / 0 and the headline would read
    // "0 of 0 models called are non-ACTIVE" — an all-clear built out of a failed read.
    const failed = read({ live: false, exposure_count: 0, invoked_total: 0 });
    expect(invokedLifecycleView(failed)).toBeNull();
    // Paired positive: the fixture really is the flattering shape, so this test is
    // refusing something rather than asserting over data that could not mislead.
    expect(failed.exposure_count).toBe(0);
    expect(failed.invoked_total).toBe(0);
  });

  it('returns null when the live flag is absent, not just when it is false', () => {
    const noFlag = read();
    delete (noFlag as { live?: boolean }).live;
    expect(noFlag.live).toBeUndefined();
    expect(invokedLifecycleView(noFlag)).toBeNull();
  });

  it('returns null when the lifecycle read produced no catalog rows, even if it claims live', () => {
    // The backend's own field description for `catalog_total`: zero means the read failed,
    // and an exposure of 0 over a catalog of 0 is not a clean bill of health. A surface
    // that trusted `live` alone would publish four zero buckets here.
    const empty = read({ catalog_total: 0, exposure_count: 0, live: true });
    expect(empty.live).toBe(true);
    expect(invokedLifecycleView(empty)).toBeNull();
  });

  it('answers with every bucket taken from its own array, so no two buckets can be swapped', () => {
    const view = invokedLifecycleView(read());
    expect(view).not.toBeNull();
    // Distinct by construction: 4 / 3 / 2 / 1 over 10. Equal values would let a derive
    // read the wrong array and stay green.
    expect(view!.nonActiveInUse).toBe(4);
    expect(view!.activeInUse).toBe(3);
    expect(view!.unresolvedInUse).toBe(2);
    expect(view!.unreportedInUse).toBe(1);
    expect(view!.invokedTotal).toBe(10);
    expect(new Set([
      view!.nonActiveInUse, view!.activeInUse, view!.unresolvedInUse, view!.unreportedInUse,
    ]).size).toBe(4);
  });

  it('carries the called ids through, because the catalog id is not the alarmable string', () => {
    const view = invokedLifecycleView(read());
    expect(view!.atRisk).toHaveLength(4);
    const first = view!.atRisk[0];
    expect(first.observed_forms).toEqual(['us.anthropic.claude-sonnet-4-5-20250929-v1:0']);
    expect(first.catalog_model_id).toBe('anthropic.claude-sonnet-4-5-20250929-v1:0');
    // THE WHOLE POINT, asserted as a value: the form the log carried and the catalog id
    // genuinely differ on live data, by a `us.` cross-region prefix. CloudWatch matches a
    // dimension value exactly, so a surface that showed only the catalog id would be
    // showing a string no alarm can name.
    expect(first.observed_forms![0]).not.toBe(first.catalog_model_id);
    expect(first.observed_forms![0]).toContain(first.catalog_model_id!);
  });
});

// ───────────────────────── Null is never zero, in both directions ──────────────────────

describe('an absent floor measurement stays absent and is never published as a reassurance', () => {
  it('reads an absent unattributed count as null, and a measured zero as zero', () => {
    const absent = read();
    delete (absent as { unattributed_invocations?: number | null }).unattributed_invocations;
    const absentView = invokedLifecycleView(absent);
    expect(absentView!.unattributed).toBeNull();

    // The other direction, which is the one a `?? 0` destroys silently: a MEASURED zero
    // must survive as zero. Asserted as an exact value, not as "not null", because
    // `not.toBeNull()` passes against undefined and would therefore pass against a
    // deleted field.
    expect(invokedLifecycleView(read({ unattributed_invocations: 0 }))!.unattributed).toBe(0);
    expect(invokedLifecycleView(read({ unattributed_invocations: 1 }))!.unattributed).toBe(1);
  });

  it('reads an absent truncation flag as null, keeping it apart from a measured false', () => {
    const absent = read();
    delete (absent as { usage_truncated?: boolean }).usage_truncated;
    expect(invokedLifecycleView(absent)!.truncated).toBeNull();
    // `?? false` here would publish "the usage query stayed inside its row cap" over a
    // read that said nothing about its row cap. All three states asserted exactly.
    expect(invokedLifecycleView(read({ usage_truncated: false }))!.truncated).toBe(false);
    expect(invokedLifecycleView(read({ usage_truncated: true }))!.truncated).toBe(true);
  });

  it('reads an absent usage window as null, so no trailing period is claimed for it', () => {
    const absent = read();
    delete (absent as { usage_window_hours?: number | null }).usage_window_hours;
    expect(invokedLifecycleView(absent)!.windowHours).toBeNull();
    expect(invokedLifecycleView(read({ usage_window_hours: 720 }))!.windowHours).toBe(720);
  });

  it('coerces nothing to zero anywhere in the component', () => {
    // A blanket ban, because the specific coercions above are only the ones that exist
    // today. `?? 0` and `|| 0` are both wrong in both directions on a measured quantity.
    expect(CODE.match(/\?\?\s*0\b/g) ?? []).toEqual([]);
    expect(CODE.match(/\|\|\s*0\b/g) ?? []).toEqual([]);
    // Paired positive: the null-handling that replaced them is present and reads `null`.
    expect(CODE).toContain('unattributed: read.unattributed_invocations ?? null,');
    expect(CODE).toContain('truncated: read.usage_truncated ?? null,');
    expect(CODE).toContain('windowHours: read.usage_window_hours ?? null,');
  });
});

// ─────────── The measured payload, and the identity its four buckets satisfy ───────────

describe('the four buckets account for the published denominator', () => {
  /**
   * MEASURED 2026-11-10 by `curl localhost:8000/api/v1/govern/models/lifecycle-exposure`:
   * `at_risk_in_use` 1, `active_in_use` 8, `unresolved_in_use` 0,
   * `lifecycle_unreported_in_use` 0, `invoked_total` 9, `unattributed_invocations` 1,
   * `catalog_total` 126, `usage_window_hours` 720, `usage_truncated` false.
   *
   * The identity is the server's, not this surface's: `invoked_total` is counted over the
   * response and excludes the unattributed call, which is reported separately. It is
   * asserted here because the four tiles render over that single denominator, so a
   * denominator that stopped accounting for the buckets would make every one of them read
   * as a share of something it is not.
   */
  it('holds on the live payload measured against the running backend', () => {
    const live = read({
      at_risk_in_use: [read().at_risk_in_use[0]],
      active_in_use: Array.from({ length: 8 }, (_, i) => ({
        metric_model_id: `m${i}`, catalog_model_id: `m${i}`,
        resolution: 'exact', status: 'ACTIVE', end_of_life_date: null,
      })),
      unresolved_in_use: [],
      lifecycle_unreported_in_use: [],
      exposure_count: 1,
      invoked_total: 9,
      unattributed_invocations: 1,
    });
    const view = invokedLifecycleView(live)!;
    expect(view.nonActiveInUse).toBe(1);
    expect(view.activeInUse).toBe(8);
    expect(
      view.nonActiveInUse + view.activeInUse + view.unresolvedInUse + view.unreportedInUse,
    ).toBe(view.invokedTotal);
    expect(view.unattributed).toBe(1);
  });

  it('holds on the distinct-count fixture too, so the identity is not a coincidence of zeros', () => {
    const view = invokedLifecycleView(read())!;
    expect(
      view.nonActiveInUse + view.activeInUse + view.unresolvedInUse + view.unreportedInUse,
    ).toBe(view.invokedTotal);
  });
});

// ──────────────────── In flight is a third state, not an absent verdict ────────────────

describe('a request in flight claims neither seeded data nor a failed read', () => {
  it('starts the reading flag TRUE and clears it only when the reads settle', () => {
    // The initial value is the whole defect. `useState(false)` restores "Demo while
    // loading" with every other assertion on this surface still green, so the exact
    // construct is pinned rather than the identifier.
    expect(CODE).toContain('const [reading, setReading] = useState(true);');
    expect(CODE).toContain('setReading(false);');
  });

  it('gives all six badged sections a pending arm, and keeps the live and demo arms', () => {
    const live = openingTags(CODE, 'LiveDataBadge');
    const mock = openingTags(CODE, 'MockDataBadge');
    const pending = openingTags(CODE, 'PendingDataBadge');
    // A 6/6/6 identity. An exact count, not a floor: a floor can prove a breach but never
    // compliance, and deleting one pending arm is exactly the regression this defends.
    expect(live).toHaveLength(6);
    expect(mock).toHaveLength(6);
    expect(pending).toHaveLength(6);
    for (const tag of pending) {
      expect(tag, `PendingDataBadge without an api: ${tag}`).toContain('api=');
    }
  });

  it('gives the seventh read the three-arm badge rather than a fourth hand-rolled ternary', () => {
    const provenance = openingTags(CODE, 'ProvenanceBadge');
    expect(provenance).toHaveLength(1);
    // Reads the response's OWN flag. A literal `live={true}` here claims measurement on a
    // read that failed, which is the mutation this line exists to fail on.
    expect(provenance[0]).toContain('live={invoked?.live === true}');
    expect(provenance[0]).toContain('loading={reading}');
    expect(provenance[0]).toContain('detail={invoked?.note}');
  });

  it('stops the NOT-MEASURED BODY claiming a failed read while the read is in flight', () => {
    // The badge and the body have to move together or the pill and the sentence under it
    // disagree. All six call sites pass the flag, and the helper branches on it FIRST.
    const tags = openingTags(CODE, 'NotMeasured');
    expect(tags).toHaveLength(6);
    for (const tag of tags) {
      expect(tag, `NotMeasured without a loading arm: ${tag}`).toContain('loading={reading}');
      expect(tag, `NotMeasured without a subject: ${tag}`).toContain('what=');
    }
    expect(CODE).toContain('function NotMeasured({ what, loading }');
    // ORDER, not presence: both sentences exist in the helper, so `toContain` on either is
    // satisfied by a version that renders the wrong one. The loading branch must come
    // first, which is what makes it the branch that wins while a request is in flight.
    const reading = CODE.indexOf('still being read');
    const notMeasured = CODE.indexOf('was not measured. That is not a finding of zero');
    expect(reading).toBeGreaterThan(0);
    expect(notMeasured).toBeGreaterThan(0);
    expect(reading).toBeLessThan(notMeasured);
  });

  it('never hardcodes a live verdict: every Live badge reads a flag off its own payload', () => {
    expect(CODE).not.toContain('live={true}');
    const live = openingTags(CODE, 'LiveDataBadge');
    expect(live).toHaveLength(6);
    for (const tag of live) {
      // `=== true` rather than truthiness, so an absent flag is not a live verdict. Paired
      // with the negative above: the ban alone is satisfied by deleting the prop entirely.
      expect(tag, `Live badge with no measured flag: ${tag}`).toContain('=== true}');
      expect(tag, `Live badge with no source: ${tag}`).toContain('source');
    }
  });

  it('carries each response its OWN note as the tooltip, rather than discarding it', () => {
    const live = openingTags(CODE, 'LiveDataBadge');
    expect(live).toHaveLength(6);
    for (const tag of live) {
      /*
       * A REGEX ON THE EXPRESSION, NOT `toContain('detail={')`, AND THE DIFFERENCE IS A
       * MUTATION THAT SURVIVED. The first version of this loop asserted only that the
       * prop was present, and `detail={undefined}` contains `detail={` — so a badge that
       * passes NOTHING satisfied it, and the "carries its own note" property was defended
       * by a gate that could not see the one way of breaking it. Found by mutation on
       * 2026-11-10, nothing about it was visible by inspection.
       *
       * So the assertion is that the value READS A `note` FIELD off a payload. All six
       * badges do: five `<payload>?.note` and one `substitutability.note`.
       */
      expect(tag, `Live badge whose detail reads no payload note: ${tag}`)
        .toMatch(/detail=\{[A-Za-z][A-Za-z0-9_?.]*\.note\b/);
      expect(tag, `Live badge passing an empty detail: ${tag}`)
        .not.toContain('detail={undefined}');
    }
    // THE PRECISION THAT MATTERS, pinned because the plausible wrong version typechecks:
    // the posture badge's note is `substitutability.note`, the limb that produced the
    // number. `continuity.note` is about inference-profile fan-out and would attach a
    // caveat to a claim it does not qualify.
    expect((CODE.match(/detail=\{continuity\?\.substitutability\.note \?\? undefined\}/g) ?? []))
      .toHaveLength(2);
    expect(CODE).not.toContain('detail={continuity?.note');
  });
});

// ────────────── The two AWS lifecycle dates stay distinct and stay single-sourced ──────

describe('the sunset countdown reads endOfLifeTime, and the new read adds no second date', () => {
  it('renders the two date columns in order from the two different fields', () => {
    // A SEQUENCE, not two `toContain`s. Swapping the two cells leaves both strings in the
    // file, so presence proves nothing; the order is what a swap changes.
    expect(CODE.match(/formatIsoDay\(row\.\w+\)/g) ?? []).toEqual([
      'formatIsoDay(row.legacyAt)',
      'formatIsoDay(row.endOfLifeAt)',
    ]);
  });

  it('labels each date column with the AWS field it actually came from', () => {
    const th = openingTags(CODE, 'th');
    expect(th).toHaveLength(6);
    const markedLegacy = th[1];
    const endOfLife = th[2];
    // Each header names its own field and NOT the other one. Swapping the two tooltips is
    // the shipped-bug shape: a reader given `legacyTime` as the deadline reads OVERDUE
    // where the truth is months of runway.
    expect(markedLegacy).toContain('modelLifecycle.legacyTime');
    expect(markedLegacy).not.toContain('endOfLifeTime');
    expect(endOfLife).toContain('modelLifecycle.endOfLifeTime');
    expect(endOfLife).not.toContain('legacyTime');
  });

  it('counts down from the server field, never from the date AWS marked the model legacy', () => {
    expect(CODE).toContain('daysLeftLabel(row.daysToEndOfLife)');
    expect(CODE).toContain('daysLeftClass(row.daysToEndOfLife)');
    expect(CODE).not.toContain('daysLeftLabel(row.legacyAt');
    expect(CODE).not.toContain('daysLeftClass(row.legacyAt');
  });

  it('adds NO date and NO countdown from the new read, keeping one source per claim', () => {
    // The lifecycle-exposure row carries its own `end_of_life_date`. Rendering it would
    // give this module a second date source and reopen the conflation it has already
    // shipped once. The absence is asserted, not merely intended.
    const section = newSection(CODE);
    expect(section.length).toBeGreaterThan(500);
    for (const dateish of ['end_of_life_date', 'formatIsoDay', 'daysLeftLabel', 'daysLeftClass', 'legacyAt', 'endOfLifeAt']) {
      expect(section, `the in-use section must publish no date: ${dateish}`)
        .not.toContain(dateish);
    }
    // Paired positive, so the assertion above cannot be satisfied by an empty slice: the
    // section really does render the buckets it is supposed to.
    expect(section).toContain('{invokedView.nonActiveInUse}');
    expect(section).toContain('{invokedView.activeInUse}');
  });

  it('states no fixed offset between the two dates, because there is none', () => {
    // Measured across all 8 LEGACY pairs: 181, 181, 181, 182, 184, 184, 184, 185 days.
    // 183 does not occur, so no arithmetic converts one date into the other. Read over
    // RAW source on purpose — the claim this bans is exactly the kind that lives in a
    // comment and gets restated into a rendered string by the next author.
    expect(COMPONENT).not.toMatch(/six months/i);
    expect(COMPONENT).not.toMatch(/~ ?6 months/i);
    expect(COMPONENT).not.toMatch(/~ ?183/);
    expect(COMPONENT).not.toMatch(/half a year/i);
  });
});

// ───────────────── Every count on the new section carries its denominator ──────────────

describe('the new denominator is published beside every numerator that uses it', () => {
  it('renders all five in-use counts over the published invoked total', () => {
    const section = newSection(CODE);
    // EXACT counts. Four `of {n}` captions (three tiles plus the called-ids heading) and
    // one `n / d` tile, which is the same idiom the posture card already uses. A floor
    // here would let a denominator be deleted silently.
    expect(section.match(/of \{invokedView\.invokedTotal\}/g) ?? []).toHaveLength(4);
    expect(section.match(/\/ \{invokedView\.invokedTotal\}/g) ?? []).toHaveLength(1);
    // And the headline numerator is the server's `exposure_count`, not a client recount.
    expect(CODE).toContain('nonActiveInUse: read.exposure_count,');
    // The row list's heading counts the ROWS IT HEADS. `exposure_count` is equal to
    // `len(at_risk_in_use)` by construction on both backend paths, so this is not a
    // second opinion — it is the right field for a heading over a list.
    expect(section)
      .toContain('({invokedView.atRisk.length} of {invokedView.invokedTotal} models called)');
  });

  it('keeps the two UNKNOWN buckets apart from ACTIVE and from each other', () => {
    const section = newSection(CODE);
    expect(section).toContain('Lifecycle unresolved');
    expect(section).toContain('Status not reported');
    expect(section).toContain('Confirmed ACTIVE');
    // UNKNOWN is not a finding of ACTIVE, and the tooltip has to say so or the grey tile
    // reads as a rounding error rather than as a governance gap.
    expect(section).toContain('Unknown is not a finding of ACTIVE and is not safe.');
  });

  it('keeps all three arms of the truncation disclosure, including the not-published one', () => {
    const section = newSection(CODE);
    expect(section).toContain('invokedView.truncated === true');
    expect(section).toContain('invokedView.truncated === false');
    expect(section).toContain('invokedView.truncated == null');
    // The words a reader sees, not just the branches. A FLOOR has to say floor.
    expect(section).toContain('the called model list is a floor: the usage query hit its row cap');
    expect(section).toContain('row cap not published');
  });

  it('keeps all three arms of the unattributed-call disclosure', () => {
    const section = newSection(CODE);
    expect(section).toContain('invokedView.unattributed == null');
    expect(section).toContain('invokedView.unattributed != null && invokedView.unattributed > 0');
    expect(section).toContain('invokedView.unattributed === 0');
    // A measured zero gets its own sentence, so it cannot be confused with the absent arm.
    expect(section).toContain('every call carried a model id');
    expect(section).toContain('unattributed calls not measured');
    // And the count renders, rather than the bare claim this replaced.
    expect(section).toContain('{invokedView.unattributed.toLocaleString()}');
  });

  it('declines to name a window the read did not publish', () => {
    const section = newSection(CODE);
    expect(section).toContain('{invokedWindowLabel && (');
    expect(section).toContain('invokedWindowLabel == null');
    expect(section).toContain('usage window not published');
    // Derived from the exposure read's OWN window field, not borrowed from the onboarding
    // read's label. The two agree today, which is exactly why borrowing would be invisible.
    expect(CODE).toContain('invokedView.windowHours != null');
    expect(CODE).toContain('`${Math.round(invokedView.windowHours / 24)} days`');
  });

  it('publishes the server method statement and says so when there is none', () => {
    expect(CODE).toContain('invoked?.usage_predicate ? `Predicate: ${invoked.usage_predicate}`');
    expect(CODE).toContain('The usage predicate was not published by this read.');
  });

  it('shows the verbatim called ids, which are the only alarmable strings here', () => {
    const section = newSection(CODE);
    expect(section).toContain('{row.observed_forms.join(\', \')}');
    expect(section).toContain('row.observed_forms && row.observed_forms.length > 0');
    expect(section).toContain('the verbatim called ids were not published for this model');
    // The per-row call count is a floor and a null is not a zero, same rule as the table.
    expect(section).toContain('row.invocations_in_window != null');
    expect(section).toContain('row.invocations_in_window == null');
    expect(section).toContain('call count not measured');
  });

  it('degrades the whole section, not just its badge, when the read did not answer', () => {
    // Same device `measuredExposure` uses on this surface: the guard is a FUNCTION, so the
    // rule is assertable by value and a `{true ? (` mutation cannot satisfy it. The JSX
    // may not recompute the condition inline.
    expect(CODE).toContain('const invokedView = invokedLifecycleView(invoked);');
    expect(CODE).toContain('{invokedView ? (');
    expect(CODE).toContain('finding of zero, and in particular not a finding that nothing deprecated is in use.');
  });
});

// ──────────── The badges that could not honestly be rewired, and were not ─────────────

describe('a read with nothing behind it keeps its honest arm and borrows no other number', () => {
  it('keeps both SageMaker arms, because the live read returns a measured zero', () => {
    // Measured 2026-11-10: `/govern/sagemaker/model-registry` answers
    // `live: true, source: sagemaker-list-model-packages, total: 0`. The Live arm is
    // correct today; the Demo arm is the fallback if the call stops answering. Deleting
    // either is the mutation this fails on.
    expect(CODE).toContain('<MockDataBadge integration="SageMaker ListModelPackages" />');
    expect(CODE).toContain('source="SageMaker ListModelPackages"');
    expect(CODE).toContain('<PendingDataBadge api="SageMaker ListModelPackages" />');
  });

  it('feeds the SageMaker tile from the SageMaker read alone, never from the Bedrock catalog', () => {
    // Bedrock foundation models and SageMaker model packages are different sets of things.
    // Substituting one for the other would make the tile non-zero and look like a wiring
    // fix, while being a wrong number.
    const card = sageMakerCard(CODE);
    expect(card).toContain('{registry.approved}');
    expect(card).toContain('{registry.pending_approval}');
    expect(card).toContain('{registry.rejected}');
    expect(card).not.toContain('catalog');
    expect(card).not.toContain('metrics');
    expect(card).not.toContain('invokedView');
  });

  it('renders no error rate, because CloudWatch published no error series', () => {
    // Measured: `fleet_error_rate_pct` comes back null, with the response's own note
    // saying 0 of 20 error reads returned a datapoint. A null error rate is not 0% errors,
    // and the honest handling is to render nothing and carry the note on the tooltip.
    expect(CODE).not.toContain('fleet_error_rate_pct');
    expect(CODE).toContain('detail={metrics?.note ?? undefined}');
  });
});

// ───────────────────────── House rules on the strings this pass wrote ──────────────────

describe('the new section obeys the module house style', () => {
  it('renders no paragraph tag, which is this file\'s ceiling', () => {
    // `test_model_prose_density.test.ts` caps this file at 0. Captions here are divs and
    // spans, which is the module's own idiom.
    expect(CODE.match(/<p[\s>]/g) ?? []).toEqual([]);
  });

  it('uses no banned module vocabulary in anything a reader sees', () => {
    const section = newSection(CODE);
    expect(section.match(/\b(inversions?|the ladder|rungs?|population|cadence|spine|tombstones?)\b/gi) ?? [])
      .toEqual([]);
    // Paired positive: the plain-English replacement really is what renders.
    expect(section).toContain('models called');
  });

  it('uses no em dash and no emoji in the strings this pass added', () => {
    const section = newSection(CODE);
    expect(section.match(/—/g) ?? []).toEqual([]);
    expect(section.match(/[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/gu) ?? []).toEqual([]);
    // Icons come through the Icon component, as the module requires.
    expect(section).toContain('<Icon name="exclamation-triangle"');
  });
});
