/**
 * PROMPT GOVERNANCE: a selector wired to nothing, over two different windows.
 *
 * `timeRange` was bound to the `<select>` and read NOWHERE else — the two telemetry reads
 * hardcoded `telemetry(7)` and `telemetry(30)` inside a `[]`-deps `useEffect`. No
 * interaction was needed to see it: the selector DEFAULTED to "Last 24 hours", so the
 * first paint already read "Last 24 hours" above a 7-day figure and a 30-day figure, with
 * no window label on any tile.
 *
 * On this estate that printed, under one badge claiming the whole strip is measured:
 *
 *     Total Calls 2,464   (7 days, invocation telemetry)
 *     PII Block   8,048   (30 days, guardrail telemetry)
 *
 * 3.3x more PII blocks than total calls — arithmetically impossible, and it reads as a
 * defect in the guardrail rather than in the strip. Passed and Intervened em-dash here
 * because the live read returns `guardrail_intervened: null` and
 * `content_bodies_logged: false`, so the two impossible numbers sit side by side with
 * nothing between them.
 *
 * The old option list also offered "Last 1 hour", which NEITHER endpoint can express —
 * both take a whole number of days — so that option could not have been honoured even
 * after the selector was wired. It is removed, not renamed.
 *
 * Wiring the selector is NOT the whole fix, which is why the label assertions are here
 * too: the two endpoints cache independently, so the window a number covers is knowable
 * only from the `window_days` that number's OWN payload reports.
 */

import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { codeOnly } from './sourceText';
import {
  PROMPT_WINDOWS,
  DEFAULT_PROMPT_WINDOW,
  promptWindowDays,
  promptWindowLabel,
} from '../components/govern/promptWindow';

const src = codeOnly(
  readFileSync(join(__dirname, '..', 'components', 'govern', 'PromptGovernance.tsx'), 'utf8'),
);

describe('every offered window is expressible as whole days', () => {
  it('maps each key to the days the API actually takes', () => {
    expect(PROMPT_WINDOWS.map(w => [w.key, w.days])).toEqual([
      ['1d', 1],
      ['7d', 7],
      ['30d', 30],
    ]);
  });

  it('offers no sub-day window, because neither endpoint accepts one', () => {
    for (const w of PROMPT_WINDOWS) {
      expect(Number.isInteger(w.days)).toBe(true);
      expect(w.days).toBeGreaterThanOrEqual(1);
    }
    expect(PROMPT_WINDOWS.map(w => w.key)).not.toContain('1h');
    expect(src).not.toContain('Last 1 hour');
  });

  it('resolves days for every key and throws on one it does not know', () => {
    expect(promptWindowDays('1d')).toBe(1);
    expect(promptWindowDays('7d')).toBe(7);
    expect(promptWindowDays('30d')).toBe(30);
    // The old code cast the raw `<select>` value, which is how a key outside the union
    // reached the state in the first place.
    expect(() => promptWindowDays('1h' as never)).toThrow();
  });

  it('the default is a real key', () => {
    expect(PROMPT_WINDOWS.map(w => w.key)).toContain(DEFAULT_PROMPT_WINDOW);
  });
});

describe('both reads are driven by the selector', () => {
  it('neither telemetry call hardcodes a window', () => {
    expect(src).not.toContain('governInvocationSafetyApi.telemetry(7)');
    expect(src).not.toContain('governGuardrailsApi.telemetry(30)');
    expect(src).toContain('governInvocationSafetyApi.telemetry(windowDays)');
    expect(src).toContain('governGuardrailsApi.telemetry(windowDays)');
  });

  it('the effect re-runs when the window changes', () => {
    // `[]` deps is what pinned the two hardcoded windows in place.
    expect(src).toContain('}, [windowDays]);');
  });

  it('a window change clears both reads rather than relabelling stale numbers', () => {
    expect(src).toContain('setInvRead(null);');
    expect(src).toContain('setGuardrailRead(null);');
  });

  it('timeRange is READ, not just declared and bound to the select', () => {
    // The whole defect was that `timeRange` had exactly two appearances — the
    // `useState` and `value={timeRange}` — and no third. The third is the only one
    // that makes the control do anything, so it is asserted directly rather than by
    // counting occurrences (a count is satisfied by a comment).
    expect(src).toContain('const windowDays = promptWindowDays(timeRange);');
  });
});

describe('each tile labels the window ITS OWN payload reports', () => {
  it('formats a window from the payload value', () => {
    expect(promptWindowLabel(1)).toBe('last 24h');
    expect(promptWindowLabel(7)).toBe('last 7d');
    expect(promptWindowLabel(30)).toBe('last 30d');
  });

  it('a payload that reports no window makes NO claim about one', () => {
    expect(promptWindowLabel(null)).toBeNull();
    expect(promptWindowLabel(undefined)).toBeNull();
    expect(promptWindowLabel(0)).toBeNull();
    expect(promptWindowLabel(-7)).toBeNull();
    expect(promptWindowLabel(Number.NaN)).toBeNull();
  });

  it('the two windows come from the two payloads, not from the selector', () => {
    expect(src).toContain('const invWindow = promptWindowLabel(measuredNumber(invState, v => v.window_days));');
    expect(src).toContain('const guardrailWindow = promptWindowLabel(measuredNumber(guardrailState, v => v.window_days));');
  });

  it('all six strip tiles carry a window', () => {
    const invTiles = src.split('window: invWindow').length - 1;
    const guardrailTiles = src.split('window: guardrailWindow').length - 1;
    // Total Calls / Passed / Intervened read the invocation payload;
    // Content Filters / PII Block / Grounding read the guardrail payload.
    expect(invTiles).toBe(3);
    expect(guardrailTiles).toBe(3);
  });

  it('the tile renders the window on BOTH the measured and unmeasured arms', () => {
    expect(src).toContain("{s.window ?? 'window not reported'}");
    expect(src).toContain('{s.window ?? `${windowDays}d requested`}');
  });
});
