/**
 * A BADGE QUALIFIES PROVENANCE; IT DOES NOT STOP A ZERO ASSERTING A FACT.
 *
 * Four surfaces rendered figures out of payloads whose own `live` flag was false, with only
 * the BADGE gated. `<LiveDataBadge live={false}/>` degrades to a Demo pill, so provenance
 * was labelled — and that is where the reasoning stopped. The numbers beside the pill were
 * still zeros nobody measured, and three of them are the strongest claims their surface can
 * make:
 *
 *   `GovernanceCommandCenter`  "0/826 controls · 0%" — a measured finding that no control in
 *                              the estate is compliant, on the executive dashboard.
 *   `ReportsLanding`           "— compliance (0 of 826 controls assessed)" — an arm that
 *                              LOOKS like a withheld figure (the rate is a dash) while its
 *                              parenthetical publishes the finding anyway.
 *   `AiToolProvenancePanel`    "No AI calls observed in the last 7 days." — not a number at
 *                              all, a flat factual assertion about the estate, false on a
 *                              failed read.
 *
 * ── WHAT THIS FILE GATES, AND IN WHICH OF THE TWO AVAILABLE WAYS ────────────────────────
 *
 * Wherever the rule could be made a function it WAS, and this file drives the function.
 * That is the `CallerAttribution` pattern and it exists because of this repo's own record:
 * a source assertion is satisfied by the comment that describes the line, and `toContain`
 * over raw source has passed here with the guarded call mutated to its opposite value.
 *
 *   PURE LOGIC   `compliancePostureIsMeasured`, `compliancePercentage` (aggregator),
 *                `compliancePostureWasRead`, `complianceStripArm` (reports hook),
 *                `provenanceFindingsAreMeasured` (panel).
 *   WIRING       a small number of cardinality pins and ONE structural slice, because a
 *                pure predicate nobody calls is the classic hole: the function is covered
 *                and the call site is unverified.
 *
 * ── THE FIXTURES CROSS THE BRANCH, AND EACH SAYS SO ─────────────────────────────────────
 *
 * Every degrade fixture here is asserted to satisfy the OLD, defective test as well as to
 * fail the new one. A fixture that cannot satisfy the old test proves nothing: it is the
 * 50-row fixture under a 400-row cap, where the two compared values are equal by
 * construction and mutating the source leaves the gate green.
 *
 * ── AND A MEASURED ZERO MUST STILL PUBLISH ──────────────────────────────────────────────
 *
 * Half of these assertions run the OTHER way. `compliancePercentage(true, 0, 826)` is 0,
 * not null; `complianceStripArm` over a successful read with nothing attested is
 * 'none-assessed' and still renders its denominator. Suppressing a real measurement is the
 * opposite error to the one this file is about, and a gate that only checks the
 * withholding direction would reward it.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { join } from 'path';

import { codeOnly } from './sourceText';
import {
  compliancePostureIsMeasured,
  compliancePercentage,
} from '../components/govern/useGovernanceAggregator';
import {
  compliancePostureWasRead,
  complianceStripArm,
} from '../components/govern/operations/useReportsLiveData';
import { provenanceFindingsAreMeasured } from '../components/govern/AiToolProvenancePanel';

const GOVERN = join(process.cwd(), 'src', 'components', 'govern');

/** Read a source file as TEXT WITH COMMENTS STRIPPED. Every assertion below uses this. */
function src(...parts: string[]): string {
  return codeOnly(readFileSync(join(GOVERN, ...parts), 'utf8'));
}

/**
 * Runs of whitespace collapsed to one space.
 *
 * ADDED AFTER A MUTATION SURVIVED THIS FILE. The gate on the control-count label asserted
 * `'? `${summary.controlsImplemented}/...`'` — the ternary's TRUE ARM. Replacing the
 * condition with the literal `true` therefore changed nothing the gate could see, and
 * rendering the counts ungated scored 37 passed. The assertion has to include the
 * CONDITION, and a multi-line JSX ternary cannot be matched with a raw literal without
 * pinning its exact indentation, which would go red on a reformat. So the needle is
 * squashed instead: condition and both arms, insensitive to layout.
 */
function squash(s: string): string {
  return s.replace(/\s+/g, ' ');
}

/** Non-overlapping occurrences of a literal. Used for cardinality pins, where
 *  `toContain` is satisfied by either of two copies and so cannot see a deletion. */
function count(haystack: string, needle: string): number {
  if (needle.length === 0) throw new Error('count() needs a non-empty needle');
  let n = 0;
  let i = haystack.indexOf(needle);
  while (i !== -1) {
    n++;
    i = haystack.indexOf(needle, i + needle.length);
  }
  return n;
}

// ════════════════════════════════════════════════════════════════════════════════════════
// FIXTURES
// ════════════════════════════════════════════════════════════════════════════════════════

/**
 * One framework row as the posture route emits it when the attestation store is
 * UNREACHABLE: `total_controls` keeps coming from the static server-side framework
 * metadata, and every attestation-derived count is 0 because the in-memory fallback dict
 * is empty on a fresh process.
 */
function deadFramework(id: string, totalControls: number) {
  return {
    framework_id: id,
    framework_name: id.toUpperCase(),
    total_controls: totalControls,
    pass_count: 0,
    in_progress_count: 0,
    fail_count: 0,
    not_started_count: totalControls,
    coverage_pct: 0,
    assessed_count: 0,
    assessed_pct: 0,
  };
}

/** The whole degraded posture payload. `live: false`, fifteen frameworks, 826 controls. */
const STORE_UNREACHABLE = {
  live: false,
  source: 'in-memory-fallback',
  note:
    'The attestation table is unreachable; these counts are NOT ASSESSED, not zero. '
    + 'Do not render any percentage derived from these counts.',
  frameworks: Array.from({ length: 15 }, (_, i) => deadFramework(`fw-${i}`, 55)),
  overall_coverage_pct: 0,
  total_controls: 826,
  total_pass: 0,
  total_gaps: 0,
  total_assessed: 0,
  total_not_assessed: 826,
  overall_assessed_pct: 0,
  auto_detected_count: 0,
};

/** A healthy read that happens to have nothing attested yet. A MEASURED ZERO. */
const READ_AND_EMPTY = { ...STORE_UNREACHABLE, live: true, source: 'dynamodb', note: null };

/** A healthy read with real attestations. */
const READ_AND_ASSESSED = {
  ...READ_AND_EMPTY,
  frameworks: [{ ...deadFramework('nist', 72), pass_count: 24, assessed_count: 24, assessed_pct: 33 }],
  total_pass: 24,
  total_assessed: 24,
  total_not_assessed: 802,
  overall_assessed_pct: 3,
  overall_coverage_pct: 100,
};

/**
 * A backend that has not been upgraded: no triple on the wire at all.
 *
 * The triple is declared OPTIONAL in the type and absent at runtime, which is exactly the
 * wire shape. Annotating it matters: both predicates take an all-optional parameter, and
 * TypeScript's weak-type check rejects an argument whose type shares no property with it,
 * so an un-annotated `Omit` would not compile against the very signature it is testing.
 */
type PostureWithoutClaim = Omit<typeof STORE_UNREACHABLE, 'live' | 'source' | 'note'> & {
  live?: boolean;
  source?: string;
  note?: string | null;
};
const NO_CLAIM_MADE: PostureWithoutClaim = (() => {
  const { live: _live, source: _source, note: _note, ...rest } = STORE_UNREACHABLE;
  return rest;
})();

// ════════════════════════════════════════════════════════════════════════════════════════
// 1. `compliancePostureIsMeasured` — the root cause
// ════════════════════════════════════════════════════════════════════════════════════════

describe('compliancePostureIsMeasured — a row count is not a liveness test', () => {
  /** The predicate this REPLACED, reproduced verbatim, so every fixture below can be
   *  proven to cross the branch rather than asserted to. */
  const oldPredicate = (p: { frameworks: unknown[] } | null) =>
    !!p && p.frameworks.length > 0;

  it('rejects a store-unreachable payload that the OLD row-count test accepted', () => {
    // THE BOUNDARY, both sides of it, in one test. Without the first assertion the second
    // proves nothing: a fixture with an empty framework list would fail the new predicate
    // for the wrong reason and the mutation would survive.
    expect(oldPredicate(STORE_UNREACHABLE)).toBe(true);
    expect(STORE_UNREACHABLE.frameworks).toHaveLength(15);
    expect(compliancePostureIsMeasured(STORE_UNREACHABLE)).toBe(false);
  });

  it('accepts a live read, including one with nothing attested', () => {
    expect(compliancePostureIsMeasured(READ_AND_ASSESSED)).toBe(true);
    // The measured-zero direction: the store answered and the estate is un-attested. That
    // is a finding, not an absence, and must not be suppressed.
    expect(compliancePostureIsMeasured(READ_AND_EMPTY)).toBe(true);
    expect(READ_AND_EMPTY.total_pass).toBe(0);
  });

  it('accepts a payload that makes no liveness claim at all', () => {
    // `live !== false`, not `live === true`. The field is optional on `CompliancePosture`
    // because the bare shape is reused by non-posture callers, so `undefined` means "no
    // claim" and must keep the prior behaviour rather than blanking the card.
    expect('live' in NO_CLAIM_MADE).toBe(false);
    expect(compliancePostureIsMeasured(NO_CLAIM_MADE)).toBe(true);
  });

  it('rejects a missing payload and an empty framework list', () => {
    expect(compliancePostureIsMeasured(null)).toBe(false);
    expect(compliancePostureIsMeasured(undefined)).toBe(false);
    expect(compliancePostureIsMeasured({ ...READ_AND_EMPTY, frameworks: [] })).toBe(false);
  });
});

// ════════════════════════════════════════════════════════════════════════════════════════
// 2. `compliancePercentage` — the Command Center's 0%
// ════════════════════════════════════════════════════════════════════════════════════════

describe('compliancePercentage — withholds the figure, not the measurement', () => {
  it('returns null on a dead read even though the arithmetic would succeed', () => {
    // What the call site used to compute inline, unconditionally. 0 of 826 is a perfectly
    // well-formed percentage, which is precisely why nothing caught it.
    expect(Math.round((0 / 826) * 100)).toBe(0);
    expect(compliancePercentage(false, 0, 826)).toBeNull();
    // And not only for zeros: a dead read publishes nothing whatever the numbers look like.
    expect(compliancePercentage(false, 50, 826)).toBeNull();
  });

  it('publishes a MEASURED zero', () => {
    expect(compliancePercentage(true, 0, 826)).toBe(0);
  });

  it('publishes a real percentage', () => {
    expect(compliancePercentage(true, 50, 826)).toBe(6);
    expect(compliancePercentage(true, 826, 826)).toBe(100);
  });

  it('returns null rather than NaN when there is no denominator', () => {
    // THE OTHER BRANCH THE OLD EXPRESSION CROSSED. The seeded fallback's `total` counts
    // controls carrying an ASSESSED status and every catalog status is now 'not-started',
    // so a zero denominator is the normal case on that arm, and `Math.round(0 / 0 * 100)`
    // renders as the literal string "NaN%".
    expect(Number.isNaN(Math.round((0 / 0) * 100))).toBe(true);
    expect(compliancePercentage(true, 0, 0)).toBeNull();
    expect(compliancePercentage(true, 5, 0)).toBeNull();
  });
});

// ════════════════════════════════════════════════════════════════════════════════════════
// 3. `compliancePostureWasRead` + `complianceStripArm` — the Reports header strip
// ════════════════════════════════════════════════════════════════════════════════════════

describe('compliancePostureWasRead — the reports hook read the wrong flag', () => {
  it('separates a failed read from a read with nothing attested', () => {
    // The flag this hook DID use was `frameworks.some(f => pass + in_progress + fail > 0)`
    // — a row count over attestations. Both fixtures below give it the same answer, which
    // is the conflation.
    // Typed STRUCTURALLY, not as `typeof STORE_UNREACHABLE`: the live fixtures differ from
    // the degraded one in their `note` type, and a nominal annotation would make this
    // helper reject the very pair it has to compare.
    const rowCountFlag = (p: {
      frameworks: { pass_count: number; in_progress_count: number; fail_count: number }[];
    }) => p.frameworks.some(f => f.pass_count + f.in_progress_count + f.fail_count > 0);
    expect(rowCountFlag(STORE_UNREACHABLE)).toBe(false);
    expect(rowCountFlag(READ_AND_EMPTY)).toBe(false);

    expect(compliancePostureWasRead(STORE_UNREACHABLE)).toBe(false);
    expect(compliancePostureWasRead(READ_AND_EMPTY)).toBe(true);
  });

  it('treats an absent claim as no denial, and a missing payload as unread', () => {
    expect(compliancePostureWasRead(NO_CLAIM_MADE)).toBe(true);
    expect(compliancePostureWasRead(null)).toBe(false);
    expect(compliancePostureWasRead(undefined)).toBe(false);
  });
});

describe('complianceStripArm — four arms, and the old fallback was the wrong one', () => {
  it('sends an unread posture to its own arm, not to the 0-of-N arm', () => {
    expect(complianceStripArm({
      assessedControls: null, totalControls: null, avgCompliancePct: null,
    })).toBe('not-read');
  });

  it('refuses to publish the denominator when the numerator is unread', () => {
    // BOTH halves checked, each on its own. They are computed by different expressions
    // over the same payload, so one can arrive without the other — and publishing the
    // denominator of a withheld percentage reasserts the finding the numerator withheld.
    expect(complianceStripArm({
      assessedControls: null, totalControls: 826, avgCompliancePct: 100,
    })).toBe('not-read');
    expect(complianceStripArm({
      assessedControls: 24, totalControls: null, avgCompliancePct: 100,
    })).toBe('not-read');
  });

  it('keeps publishing a measured zero', () => {
    // The read succeeded and the estate is genuinely un-attested. This arm renders
    // "0 of 826 controls assessed" and SHOULD: it is a measurement.
    expect(complianceStripArm({
      assessedControls: 0, totalControls: 826, avgCompliancePct: 0,
    })).toBe('none-assessed');
    expect(complianceStripArm({
      assessedControls: 0, totalControls: 826, avgCompliancePct: null,
    })).toBe('none-assessed');
  });

  it('publishes a real rate, and a real denominator with a missing rate', () => {
    expect(complianceStripArm({
      assessedControls: 24, totalControls: 826, avgCompliancePct: 100,
    })).toBe('rate');
    // A real 0% pass rate over assessed controls is a finding and takes the 'rate' arm —
    // it must not be swallowed by a falsy test on `avgCompliancePct`.
    expect(complianceStripArm({
      assessedControls: 24, totalControls: 826, avgCompliancePct: 0,
    })).toBe('rate');
    expect(complianceStripArm({
      assessedControls: 24, totalControls: 826, avgCompliancePct: null,
    })).toBe('rate-unmeasured');
  });

  it('is exhaustive: every arm it can return is handled by the consumer', () => {
    const arms = new Set<string>();
    for (const assessed of [null, 0, 24]) {
      for (const total of [null, 0, 826]) {
        for (const pct of [null, 0, 100]) {
          arms.add(complianceStripArm({
            assessedControls: assessed, totalControls: total, avgCompliancePct: pct,
          }));
        }
      }
    }
    expect([...arms].sort()).toEqual(['none-assessed', 'not-read', 'rate', 'rate-unmeasured']);

    // Each of the three explicitly-compared arms must appear in the consumer, and the
    // fourth is the terminal else. A new arm therefore cannot be added without this
    // failing, which is the point of returning a discriminant rather than booleans.
    const landing = src('ReportsLanding.tsx');
    expect(count(landing, "complianceArm === 'not-read'")).toBe(1);
    expect(count(landing, "complianceArm === 'rate'")).toBe(1);
    expect(count(landing, "complianceArm === 'rate-unmeasured'")).toBe(1);
  });
});

// ════════════════════════════════════════════════════════════════════════════════════════
// 4. `provenanceFindingsAreMeasured` — the AI tool panel
// ════════════════════════════════════════════════════════════════════════════════════════

describe('provenanceFindingsAreMeasured — zero findings from a failed read', () => {
  it('rejects a degraded response whose zeros are all well-typed', () => {
    // The service sets `live = calls.live or endpoint.managed_hosts is not None`, so
    // `live: false` means NEITHER CloudTrail NOR SSM answered — and the response still
    // carries a full set of zeros, which is what the card printed.
    const degraded = {
      live: false,
      source: 'unavailable',
      records: [],
      total_records: 0,
      by_call_path: {},
      by_install_provenance: {},
      by_tool_class: {},
      coding_tool_count: 0,
      needs_attention_count: 0,
      calls_observed: 0,
      window_days: 7,
    };
    // The gate the panel actually used, reproduced: `data` being non-null.
    expect(degraded !== null).toBe(true);
    expect(provenanceFindingsAreMeasured(degraded)).toBe(false);
  });

  it('accepts a live response that observed nothing', () => {
    expect(provenanceFindingsAreMeasured({ live: true })).toBe(true);
  });

  it('rejects a missing response', () => {
    expect(provenanceFindingsAreMeasured(null)).toBe(false);
  });
});

// ════════════════════════════════════════════════════════════════════════════════════════
// 5. WIRING. A pure predicate nobody calls is the classic hole.
// ════════════════════════════════════════════════════════════════════════════════════════

describe('the aggregator reads the posture payload own flag, at every site', () => {
  const agg = src('useGovernanceAggregator.ts');

  it('passes a triple extractor to readSource so the census records a denial', () => {
    // Without the extractor `readSource` leaves `payloadLive` null and `measured` is TRUE
    // on mere promise fulfilment — which is why `complianceCountsLive` (Command Center)
    // and `compliancePostureMeasured` (TrustStack3Layer) both passed through an outage.
    expect(count(agg, "readSource('compliancePosture', compliancePostureRes, p => p)")).toBe(1);
    // The bare form must not come back. Pinned with its trailing comma so the fixed call
    // (which has a third argument before the comma) cannot satisfy it.
    expect(count(agg, "readSource('compliancePosture', compliancePostureRes),")).toBe(0);
  });

  it('uses the predicate at both derive sites and nowhere keeps the old row-count test', () => {
    // Two sites: the `posture` selection that feeds summary.controls*, and
    // `complianceAssurance` which feeds the assessed-coverage disclosure.
    expect(count(agg, 'compliancePostureIsMeasured(compliancePosture)')).toBe(2);
    expect(count(agg, 'compliancePosture.frameworks.length > 0')).toBe(0);
    expect(count(agg, 'compliancePosture.frameworks.length === 0')).toBe(0);
  });
});

describe('the Command Center withholds the compliance figure, not just the badge', () => {
  const cc = src('GovernanceCommandCenter.tsx');

  it('derives the percentage through the pure function and nowhere inline', () => {
    expect(count(cc, 'compliancePercentage(')).toBe(1);
    expect(count(cc, 'Math.round((summary.controlsImplemented / summary.controlsTotal)')).toBe(0);
  });

  it('renders no bare {compliancePct}% anywhere', () => {
    // The exact old render, which sat alone inside a `<span className="text-xs font-bold">`
    // and is therefore bounded by the two tag characters.
    expect(count(cc, '>{compliancePct}%<')).toBe(0);
    // NOT `count(cc, '{compliancePct}%') === 0`, which was this gate's own first bug: the
    // FIXED render contains `${compliancePct}%` inside a template literal, so that needle
    // matches the correct code. The invariant is the cardinality instead.
    //
    // Four occurrences of the identifier: the derive, the `!== null` test that defines
    // `compliancePublishable`, and the two inside the three-state render. A fifth is an
    // ungated render and shows up in the diff.
    expect(count(cc, 'compliancePct')).toBe(4);
    // The three-state render, as a whole construct rather than a fragment a sibling
    // `title=` could satisfy.
    expect(count(cc, "{compliancePct === null ? NOT_MEASURED : `${compliancePct}%`}")).toBe(1);
  });

  it('gates every rendered control count, by cardinality', () => {
    // CARDINALITY PIN, because no independent population of "places this component renders
    // the control counts" exists to derive. Two occurrences of `controlsImplemented`: the
    // argument to `compliancePercentage` and the gated label. Three of `controlsTotal`:
    // those two plus the measured arm's own tooltip. A new ungated render changes a count
    // and shows up in the diff.
    expect(count(cc, 'summary.controlsImplemented')).toBe(2);
    expect(count(cc, 'summary.controlsTotal')).toBe(3);
    // THE CONDITION IS PART OF THE NEEDLE. Asserting only the true arm let `{true ? ...}`
    // through — see `squash`. Both arms are included so replacing the degrade arm with the
    // counts would also go red.
    expect(count(squash(cc), squash(
      '{compliancePublishable\n'
      + '                  ? `${summary.controlsImplemented}/${summary.controlsTotal} controls`\n'
      + '                  : `${NOT_MEASURED} controls assessed — posture not read`}',
    ))).toBe(1);
    // CARDINALITY PIN on the gate token itself: one definition plus four uses (two
    // `title=`, one `className`, one label). Dropping any use lowers this.
    expect(count(cc, 'compliancePublishable')).toBe(5);
  });

  it('gates the assessed-coverage disclosure and the attention flag on liveness', () => {
    // `!!complianceAssurance` was never a liveness test — see the aggregator fix. The
    // second clause reads the source census rather than the object the census is about, so
    // one bad payload cannot satisfy both.
    expect(count(cc, '{complianceCountsLive && complianceAssurance && (')).toBe(1);
    expect(count(cc, '{complianceAssurance && (')).toBe(0);
    expect(count(cc, '{complianceCountsLive && summary.frameworksNeedingAttention.length > 0 && (')).toBe(1);
    expect(count(cc, '{summary.frameworksNeedingAttention.length > 0 && (')).toBe(0);
  });

  it('surfaces the server own note on the degrade rather than a paraphrase', () => {
    expect(count(cc, 'sourceLiveness.sources.compliancePosture.payloadNote')).toBe(1);
    expect(count(cc, 'complianceCountsNote')).toBeGreaterThanOrEqual(4);
  });
});

describe('the reports hook gates every figure on the payload that produced it', () => {
  const hook = src('operations', 'useReportsLiveData.ts');

  it('routes the posture figures through the predicate, at both producers', () => {
    // `useFrameworkCompliance` (the badge flag) and `useReportsDataSummary` (the figures).
    expect(count(hook, 'compliancePostureWasRead(response)')).toBe(1);
    expect(count(hook, 'compliancePostureWasRead(complianceData.posture)')).toBe(1);
    // Five uses of the derived flag: the declaration plus the four figures it gates
    // (avgCompliancePct, totalControls, assessedControls, autoDetectedControls).
    expect(count(hook, 'postureRead')).toBe(5);
    // The three gates that used OBJECT PRESENCE as a liveness test must not come back.
    expect(count(hook, 'complianceData.posture\n      ? Math.round')).toBe(0);
    expect(count(hook, 'autoDetectedControls: complianceData.posture')).toBe(0);
    expect(count(hook, 'postureRead && complianceData.posture')).toBe(2);
  });

  it('reads each supplementary payload own live before counting its records', () => {
    // Every one of these sat directly beside a `status` field that DID read `live`, so the
    // row made two statements about one read and only one of them was honest. `|| 0` also
    // discards a genuine measured 0.
    expect(count(hook, 'securityPosture?.sources_total || 0')).toBe(0);
    expect(count(hook, 'riskPosture?.total || 0')).toBe(0);
    expect(count(hook, 'fleetSummary?.summary.total || 0')).toBe(0);
    expect(count(hook, 'securityPosture?.live ? securityPosture.sources_total : null')).toBe(1);
    expect(count(hook, 'riskPosture?.live ? riskPosture.total : null')).toBe(1);
    // Twice: the Fleet Summary data-source row, and the `totalAgents` fallback.
    expect(count(hook, 'fleetSummary?.live ? fleetSummary.summary.total : null')).toBe(2);
    expect(count(hook, 'fleetSummary?.summary.total ?? 0')).toBe(0);
    expect(count(hook, '(fleetSummary?.live ? fleetSummary.summary.total : null) ?? 0')).toBe(1);
  });

  it('counts a findings source as measured only when it reported live', () => {
    // `!!securityPosture` is request fulfilment. A degraded Security Hub read returns
    // `total_findings: 0` with `live: false`, and under the old test that 0 counted as a
    // measured contribution while `findingSourcesMeasured` reported 2 of 2 — so the
    // consumer printed a flat "0 security & risk findings" with no `≥` floor marker.
    expect(count(hook, 'measured: !!securityPosture,')).toBe(0);
    expect(count(hook, 'measured: !!riskPosture,')).toBe(0);
    expect(count(hook, 'measured: !!securityPosture?.live,')).toBe(1);
    expect(count(hook, 'measured: !!riskPosture?.live,')).toBe(1);
  });

  it('reports no record count at all for a read that threw', () => {
    // Three `catch` arms, one per read in `useAgentResourceData`. A 0 on an `error` row is
    // a count nobody took and is identical to the 0 a reachable-but-empty source reports.
    expect(count(hook, 'recordCount: null')).toBe(3);
    expect(count(hook, 'recordCount: 0')).toBe(0);
  });
});

describe('the Reports strip stops borrowing an OR across seven sources', () => {
  const landing = src('ReportsLanding.tsx');

  it('leaves exactly one use of liveSourceCount > 0, and it is the source badge', () => {
    // CARDINALITY PIN and the whole point of the file's worst defect: the figures strip was
    // wrapped in `liveSourceCount > 0`, an OR across Bedrock Agents, Bedrock Guardrails,
    // AVA Deployments, Compliance Frameworks, Security Posture, Risk Posture and Fleet
    // Summary. One of them being up admitted ALL the figures, so a compliance pass rate
    // could render on Fleet Summary's liveness. The surviving use decides the BADGE, which
    // is a statement about sources and is honest.
    expect(count(landing, 'liveSourceCount > 0')).toBe(1);
    expect(count(landing, 'liveSourceCount > 0\n                ? <LiveDataBadge')).toBe(1);
    expect(count(landing, '{!summaryLoading && (')).toBe(1);
  });

  it('decides the compliance arm with the pure function', () => {
    expect(count(landing, 'complianceStripArm(summary)')).toBe(1);
  });

  it('puts the arm decision ahead of the 0-of-N text it used to fall through to', () => {
    const decision = landing.indexOf("complianceArm === 'not-read'");
    const zeroOfN = landing.indexOf('(0 of {summary.totalControls} controls assessed)');
    // `> -1` PINNED FIRST, both of them. `indexOf` ordering with an absent needle compares
    // -1 against a real index and passes for the wrong reason.
    expect(decision).toBeGreaterThan(-1);
    expect(zeroOfN).toBeGreaterThan(-1);
    expect(decision).toBeLessThan(zeroOfN);
    // And that text now exists once, in the measured arm only.
    expect(count(landing, '(0 of {summary.totalControls} controls assessed)')).toBe(1);
  });

  it('gates the agent and guardrail counts on their own sources', () => {
    expect(count(landing, 'summary.agentInventoryMeasured ? summary.totalAgents : NOT_MEASURED')).toBe(1);
    expect(count(landing, 'summary.guardrailInventoryMeasured ? summary.totalGuardrails : NOT_MEASURED')).toBe(1);
  });
});

describe('the AI tool panel findings live inside the gated branch', () => {
  const panel = src('AiToolProvenancePanel.tsx');

  /**
   * STRUCTURAL, NOT A SUBSTRING SEARCH. The file is split at the two markers that bound
   * the measured branch, and every findings identifier is asserted to appear INSIDE that
   * slice and nowhere outside it. A `toContain` on the gate would be satisfied by the gate
   * existing while a finding leaked out below it, which is the mistake being guarded.
   */
  const open = panel.indexOf('{findingsMeasured ? (');
  const close = panel.indexOf('Callers not measured');

  it('has both branch markers, in order', () => {
    expect(open).toBeGreaterThan(-1);
    expect(close).toBeGreaterThan(-1);
    expect(open).toBeLessThan(close);
    expect(count(panel, 'provenanceFindingsAreMeasured(data)')).toBe(1);
  });

  it('renders every finding only inside the measured branch', () => {
    const measuredSlice = panel.slice(open, close);
    const elsewhere = panel.slice(0, open) + panel.slice(close);
    const findings = [
      'data.total_records',
      'data.coding_tool_count',
      'data.needs_attention_count',
      'data.calls_observed',
      'data.by_call_path',
      'data.by_install_provenance',
      'data.by_tool_class',
      'data.records',
      'No AI calls observed in the last',
    ];
    for (const f of findings) {
      expect(count(measuredSlice, f), `${f} must render inside the measured branch`)
        .toBeGreaterThan(0);
      expect(count(elsewhere, f), `${f} must not render outside the measured branch`)
        .toBe(0);
    }
  });

  it('withholds the counts on the degrade instead of restating them as zero', () => {
    const degradeSlice = panel.slice(close);
    // Nothing quantitative in the degrade arm: it carries the server's own note and no
    // count of any kind. `total_records` is the headline the card used to print as "(0)".
    expect(count(degradeSlice, 'data.total_records')).toBe(0);
    expect(count(degradeSlice, 'data.calls_observed')).toBe(0);
    // The note IS rendered. Checked as presence, not as a cardinality of 1 — this slice
    // runs to the end of the file and so also contains the measured branch's own trailing
    // note block, which was this gate's own second bug.
    expect(count(degradeSlice, 'data.note')).toBeGreaterThan(0);
    expect(count(degradeSlice, '{data.source}')).toBeGreaterThan(0);
    // And that trailing note block is itself gated, so the measured-branch footer cannot
    // render underneath the degrade arm.
    expect(count(panel, '{findingsMeasured && data.note && (')).toBe(1);
  });

  it('keeps the coverage block OUTSIDE the gate, deliberately', () => {
    // Each CoverageRatio is already three-state (`pct === null` renders a dash) and the
    // EC2/VPC reads behind it can succeed while CloudTrail and SSM both fail. Suppressing
    // it would discard a real measurement — and it is the measurement that EXPLAINS the
    // absence of findings.
    const coverage = panel.indexOf('<CoverageStat ratio={coverage.endpoint} />');
    expect(coverage).toBeGreaterThan(-1);
    expect(coverage).toBeLessThan(open);
    // PINNED AS AN EXEMPTION, not merely left ungated. Gating it would pass every other
    // assertion in this file while discarding a real measurement, so the exemption has to
    // be asserted or it is only a convention.
    expect(count(panel, '{coverage && (')).toBe(1);
    expect(count(panel, '{findingsMeasured && coverage && (')).toBe(0);
  });
});

// ════════════════════════════════════════════════════════════════════════════════════════
// 6. THE BACKEND INSTRUCTION THIS WHOLE FILE HONOURS
// ════════════════════════════════════════════════════════════════════════════════════════

describe('the server own prohibition is still on the wire', () => {
  it('still tells clients not to derive a percentage from the degraded counts', () => {
    // The reason every gate above exists is a sentence the backend has been sending all
    // along and that nothing read. If it is ever reworded, these gates are defending a
    // contract that no longer says what they claim — so the sentence is pinned where it
    // lives rather than quoted from memory.
    const route = readFileSync(
      join(process.cwd(), '..', 'backend', 'src', 'api', 'routes', 'govern_compliance.py'),
      'utf8',
    );
    expect(route).toContain('Do not render any percentage derived from these counts.');
    expect(route).toContain('_STORE_UNREACHABLE_NOTE');
  });
});
