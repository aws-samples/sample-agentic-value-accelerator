/**
 * What the Macie sensitivity pie EXCLUDES, in words, under the chart.
 *
 * A pie that silently drops rows reads as if it covered everything, and this chart drops
 * three different kinds of row for three different reasons:
 *
 *   1. Buckets Macie has not classified, or errored on. Not scanned is not clean.
 *   2. Detections Macie reported with no `sensitiveData[].category`. There is no verdict
 *      to chart, so they are UNCLASSIFIED — they used to be defaulted into a grey
 *      "Other" slice, which reads as a classification somebody performed.
 *   3. Detections whose optional `count` member Macie omitted. They contribute no
 *      occurrences, which makes every slice a FLOOR rather than a total.
 *
 * It also states the two bucket counts side by side. The backend used to publish the
 * findings-sweep bucket count under BOTH `buckets_analyzed` and `buckets_with_sensitive`,
 * so the payload said "2 analyzed / 2 sensitive" beside a coverage block saying 51
 * monitored and 46 with a verdict — the same response contradicting itself, with the
 * smaller pair wearing the field names a reader trusts. They are different questions and
 * both are now published, so the surface names both.
 *
 * PURE ON PURPOSE. `tsc` cannot catch `x || 0` or a flipped `!`, so the only thing that
 * stops these defects returning is a value assertion over a pure function —
 * `src/tests/test_macie_sensitivity_disclosure.test.ts`.
 *
 * EVERY NUMERIC TEST IS `typeof x === 'number'`, never truthiness: `null` means that
 * state was never measured and must be omitted, while a measured `0` is a real answer
 * and must still render.
 */

/** The coverage block, as `_coverage_payload` in `govern_data_catalog.py` emits it. */
export interface MacieCoverageCounts {
  buckets_total: number | null;
  sensitive: number | null;
  not_sensitive: number | null;
  not_classified: number | null;
  classification_error: number | null;
}

/**
 * The sensitivity fields this disclosure reads.
 *
 * Deliberately a narrow structural type rather than a reference to
 * `DataCatalogSummary['sensitivity']`: four of these fields are newer than the shared
 * type in `api/client.ts` (owned by another change this cycle), and a narrow input keeps
 * this function testable with a literal instead of a whole payload.
 */
export interface MacieSensitivityFacts {
  live: boolean;
  coverage: MacieCoverageCounts | null;
  /** Buckets Macie reached a sensitivity VERDICT on. `null` = no count at all. */
  buckets_analyzed: number | null;
  /** 2 = `buckets_analyzed` is a total, 1 = it is a FLOOR, 0/null = no count. */
  verdict_states_measured: number | null;
  /** Distinct buckets in the bounded FINDINGS sweep. A different question. */
  buckets_with_findings: number | null;
  buckets_with_findings_is_floor: boolean;
  /** Occurrences Macie reported with no category. Excluded from the pie. */
  detections_unclassified: number | null;
  unclassified_types: string[] | null;
  /** Detections that omitted the optional `count`, making every slice a floor. */
  detections_without_count: number | null;
}

function plural(n: number, one: string, many: string): string {
  return n === 1 ? one : many;
}

/**
 * The bucket-coverage exclusion sentence, or null when there is nothing measured to say.
 */
export function coverageExclusionSentence(cov: MacieCoverageCounts | null): string | null {
  if (!cov) return null;
  const parts: string[] = [];
  if (typeof cov.buckets_total === 'number') {
    parts.push(`${cov.buckets_total} ${plural(cov.buckets_total, 'bucket', 'buckets')} monitored`);
  }
  // `> 0` here is a presentation choice, not a measurement one: a measured 0 means
  // every bucket HAS been classified, which is not an exclusion and has nothing to
  // disclose. `null` is skipped by the typeof test above it, never read as 0.
  if (typeof cov.not_classified === 'number' && cov.not_classified > 0) {
    parts.push(`${cov.not_classified} not classified`);
  }
  if (typeof cov.classification_error === 'number' && cov.classification_error > 0) {
    parts.push(`${cov.classification_error} classification error`);
  }
  if (parts.length === 0) return null;
  const excluded =
    (typeof cov.not_classified === 'number' && cov.not_classified > 0) ||
    (typeof cov.classification_error === 'number' && cov.classification_error > 0);
  return parts.join(' · ') + (excluded ? ' — excluded from the chart, not scanned' : '');
}

/**
 * The two bucket counts, side by side, each labelled by the question it answers.
 *
 * Returns null when neither is measured. Never computes a ratio between them: they have
 * different denominators and dividing one by the other is how "2 of 46" became a
 * coverage claim.
 */
export function twoBucketCountsSentence(facts: MacieSensitivityFacts): string | null {
  const hasFindings = typeof facts.buckets_with_findings === 'number';
  const hasVerdict =
    typeof facts.buckets_analyzed === 'number' && (facts.verdict_states_measured ?? 0) > 0;
  if (!hasFindings && !hasVerdict) return null;

  const parts: string[] = [];
  if (hasFindings) {
    const n = facts.buckets_with_findings as number;
    parts.push(
      `${n} ${plural(n, 'bucket', 'buckets')} with findings` +
        (facts.buckets_with_findings_is_floor ? ' (a floor — the sweep was capped)' : ''),
    );
  }
  if (hasVerdict) {
    const n = facts.buckets_analyzed as number;
    const floor = facts.verdict_states_measured === 1;
    parts.push(
      `${n} with a Macie verdict` + (floor ? ' (a floor — Macie reported one verdict state)' : ''),
    );
  } else if (typeof facts.buckets_with_findings === 'number') {
    // The asymmetric case, stated rather than left to look like a total: the sweep
    // answered and the verdict read did not.
    parts.push('Macie’s own verdict count was not measured — unknown, not zero');
  }
  return parts.join(' · ') + '. Different questions, different denominators.';
}

/**
 * The UNCLASSIFIED exclusion sentence, or null when nothing was excluded for that reason.
 */
export function unclassifiedExclusionSentence(facts: MacieSensitivityFacts): string | null {
  const types = facts.unclassified_types?.length ?? 0;
  const occ = typeof facts.detections_unclassified === 'number' ? facts.detections_unclassified : 0;
  if (types === 0 && occ === 0) return null;
  const head =
    types > 0
      ? `${types} detection ${plural(types, 'type', 'types')} carrying ${occ} ${plural(occ, 'occurrence', 'occurrences')}`
      : `${occ} ${plural(occ, 'occurrence', 'occurrences')}`;
  return `${head} carry no Macie category — excluded from the chart, unclassified not “Other”.`;
}

/**
 * The FLOOR sentence for detections Macie did not count, or null when every one was.
 */
export function occurrenceFloorSentence(facts: MacieSensitivityFacts): string | null {
  const n = facts.detections_without_count;
  if (typeof n !== 'number' || n <= 0) return null;
  return `${n} ${plural(n, 'detection', 'detections')} reported no occurrence count, so every slice is a floor, not a total.`;
}

/**
 * Every disclosure sentence for the sensitivity chart, in reading order.
 *
 * Empty when the response is not live: there is no measurement on screen to qualify, and
 * the chart badges itself Mock in that case.
 */
export function sensitivityDisclosures(facts: MacieSensitivityFacts | null | undefined): string[] {
  if (!facts || !facts.live) return [];
  return [
    coverageExclusionSentence(facts.coverage),
    twoBucketCountsSentence(facts),
    unclassifiedExclusionSentence(facts),
    occurrenceFloorSentence(facts),
  ].filter((s): s is string => s !== null);
}
