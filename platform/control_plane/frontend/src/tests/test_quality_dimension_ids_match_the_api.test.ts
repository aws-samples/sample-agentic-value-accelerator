/**
 * A quality-dimension id that the API does not know renders as "not measured" FOREVER.
 *
 * WHY THIS EXISTS. `LlmMonitoringPatterns.tsx` looks a tile up with
 * `metrics.find(m => m.dimension === dimId)`. Four of its seven ids were near-misses of the
 * backend enum until 2026-11-16:
 *
 *     harmfulness -> harmful_rate        refusal -> refusal_rate
 *     latency     -> latency_p99         tokens  -> tokens_per_response
 *
 * Measured against the live route that day: it returned `groundedness` 99.8,
 * `harmful_rate` 5.12, `latency_p99` 372.5 and `tokens_per_response` 185.33 — four real
 * values — and the component could match exactly ONE.
 *
 * THE REASON NO GATE CAUGHT IT, which is what makes this class of defect worth a dedicated
 * test: a mismatched id degrades to "not measured", and that is the CORRECT rendering for a
 * dimension nobody publishes. So three live metrics read as honest blanks and nothing went
 * red. An honest-degrade path is exactly where a typo hides, because the failure mode looks
 * like the designed one.
 *
 * THE POPULATION IS THE BACKEND ENUM, parsed from its source. A hand-kept copy here would
 * be a second list to drift, which is the defect one level up.
 */

import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const COMPONENT = join(
  __dirname, '..', 'components', 'govern', 'LlmMonitoringPatterns.tsx',
);
const BACKEND_ENUM = join(
  __dirname, '..', '..', '..', 'backend', 'src', 'models', 'govern_llm_quality.py',
);

/** Every `X = "value"` member of the backend's `QualityDimension` enum. */
function apiDimensions(): string[] {
  const src = readFileSync(BACKEND_ENUM, 'utf-8');
  const start = src.indexOf('class LlmQualityDimension');
  expect(start, 'LlmQualityDimension not found in the backend model').toBeGreaterThan(-1);
  // Stop at the next top-level class/def so a sibling enum cannot leak in.
  const rest = src.slice(start + 1);
  const endRel = rest.search(/\n(?:class |def )/);
  const block = endRel === -1 ? rest : rest.slice(0, endRel);
  const ids = [...block.matchAll(/^\s+[A-Z_0-9]+\s*=\s*"([a-z0-9_]+)"$/gm)].map((m) => m[1]);
  // Vacuity guard: an empty or truncated parse would make every assertion below pass.
  expect(ids.length, `parsed only ${ids.length} dimensions from the enum`)
    .toBeGreaterThanOrEqual(7);
  return ids;
}

/** Every `id: 'x'` inside the component's QUALITY_DIMENSIONS array. */
function componentDimensionIds(): string[] {
  const src = readFileSync(COMPONENT, 'utf-8');
  const start = src.indexOf('const QUALITY_DIMENSIONS');
  expect(start, 'QUALITY_DIMENSIONS not found').toBeGreaterThan(-1);
  // The array ends at the first line that closes it at column 0.
  const rest = src.slice(start);
  const end = rest.indexOf('\n];');
  expect(end, 'could not find the end of QUALITY_DIMENSIONS').toBeGreaterThan(-1);
  const block = rest.slice(0, end);
  const ids = [...block.matchAll(/^\s+id:\s*'([a-z0-9_]+)'/gm)].map((m) => m[1]);
  expect(ids.length, `parsed only ${ids.length} ids from the component`)
    .toBeGreaterThanOrEqual(7);
  return ids;
}

describe('quality dimension ids', () => {
  it('parses both populations non-vacuously', () => {
    // Stated as its own test because every assertion below is satisfied by an empty parse.
    expect(apiDimensions().length).toBeGreaterThanOrEqual(7);
    expect(componentDimensionIds().length).toBeGreaterThanOrEqual(7);
  });

  it('EVERY component id exists in the backend enum', () => {
    const api = new Set(apiDimensions());
    const orphans = componentDimensionIds().filter((id) => !api.has(id));
    expect(orphans, (
      `these tile ids are not in the API's QualityDimension enum, so they can never match a `
      + `returned metric and will render "not measured" forever: ${orphans.join(', ')}`
    )).toEqual([]);
  });

  it('rejects the four specific near-misses that shipped', () => {
    // Named individually rather than relying on the set check, because the set check would
    // also pass if someone deleted the tiles instead of fixing their ids.
    const ids = componentDimensionIds();
    for (const wrong of ['harmfulness', 'refusal', 'latency', 'tokens']) {
      expect(ids, `'${wrong}' is the pre-2026-11-16 id and matches no API dimension`)
        .not.toContain(wrong);
    }
    for (const right of [
      'harmful_rate', 'refusal_rate', 'latency_p99', 'tokens_per_response',
    ]) {
      expect(ids, `'${right}' must be present`).toContain(right);
    }
  });

  it('uses the id for the lookup, so a mismatch really is unrenderable', () => {
    // If the lookup ever stops keying on the id, the tests above stop meaning anything.
    const src = readFileSync(COMPONENT, 'utf-8');
    expect(src).toContain('m.dimension === dimId');
  });

  it('keeps the superseded ids quoted, AFTER their correction', () => {
    // For a claim that lives in a comment, assert on ORDER: comment-stripping would remove
    // the stale text and the correction alike, so a `not.toContain` could never fail.
    const src = readFileSync(COMPONENT, 'utf-8');
    const marker = src.indexOf('FIVE of the EIGHT were');
    const stale = src.indexOf('harmfulness -> harmful_rate');
    expect(marker).toBeGreaterThan(-1);
    expect(stale).toBeGreaterThan(marker);
  });
});
