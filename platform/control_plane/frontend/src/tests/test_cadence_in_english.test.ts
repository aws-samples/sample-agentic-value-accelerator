/**
 * THE SCHEDULE SHOWS A CADENCE, NOT A CRON EXPRESSION — and an unreadable one shows itself.
 *
 * User, looking at the pipeline rail: *"also why is the schedule showing cron"*. It was
 * rendering `cron(0 6 ? * MON *)`, because `loopStages()` published
 * `automation.schedule.schedule_expression` verbatim into `countLabel`, and `countLabel`
 * renders. Internal AWS syntax in a reader-facing slot.
 *
 * ── THE PROPERTY THAT MATTERS MOST HERE IS THE NULL ───────────────────────────────────────
 * AWS accepts six-field cron, `rate(...)`, `at(...)`, step values, lists and ranges. A
 * summariser that GUESSES at an expression it cannot parse would publish a fabricated fact
 * about when a BILLABLE probe fires — "daily" for something that runs weekly. So anything
 * unparsed returns null and the surface falls back to the literal, which is ugly and
 * always true. Most of this file is that boundary.
 */

import { describe, expect, it } from 'vitest';

import { cadenceInEnglish } from '../components/govern/loop/modelLoopDerive';

describe('a readable expression becomes plain English', () => {
  it('reads the live account expression, which is what prompted this', () => {
    // Measured on the reference account: this is the real `schedule_expression`.
    expect(cadenceInEnglish('cron(0 6 ? * MON *)')).toBe('Mondays at 06:00 UTC');
  });

  it('pads the time, so 06:00 is not rendered as 6:0', () => {
    expect(cadenceInEnglish('cron(5 6 ? * MON *)')).toBe('Mondays at 06:05 UTC');
    expect(cadenceInEnglish('cron(0 0 ? * SUN *)')).toBe('Sundays at 00:00 UTC');
  });

  it('names the day from either the abbreviation or the number', () => {
    // AWS accepts both, and 1 is SUNDAY in its numbering — an off-by-one here would name
    // the wrong day of the week with total confidence.
    expect(cadenceInEnglish('cron(0 6 ? * MON *)')).toBe('Mondays at 06:00 UTC');
    expect(cadenceInEnglish('cron(0 6 ? * 2 *)')).toBe('Mondays at 06:00 UTC');
    expect(cadenceInEnglish('cron(0 6 ? * 1 *)')).toBe('Sundays at 06:00 UTC');
    expect(cadenceInEnglish('cron(0 6 ? * SAT *)')).toBe('Saturdays at 06:00 UTC');
  });

  it('handles daily, weekdays, and a day of the month', () => {
    expect(cadenceInEnglish('cron(0 6 * * ? *)')).toBe('Daily at 06:00 UTC');
    expect(cadenceInEnglish('cron(30 13 ? * MON-FRI *)')).toBe('Weekdays at 13:30 UTC');
    expect(cadenceInEnglish('cron(0 0 1 * ? *)')).toBe('Day 1 of every month at 00:00 UTC');
  });

  it('reads the rate() form, singular and plural', () => {
    expect(cadenceInEnglish('rate(1 day)')).toBe('Every day');
    expect(cadenceInEnglish('rate(15 minutes)')).toBe('Every 15 minutes');
    expect(cadenceInEnglish('rate(1 hour)')).toBe('Every hour');
    expect(cadenceInEnglish('rate(2 hours)')).toBe('Every 2 hours');
  });

  it('is case-insensitive on the wrapper and the day name', () => {
    expect(cadenceInEnglish('CRON(0 6 ? * mon *)')).toBe('Mondays at 06:00 UTC');
    expect(cadenceInEnglish('RATE(1 day)')).toBe('Every day');
  });

  it('tolerates surrounding whitespace', () => {
    expect(cadenceInEnglish('  cron(0 6 ? * MON *)  ')).toBe('Mondays at 06:00 UTC');
  });
});

describe('an expression it cannot read returns NULL, never a guess', () => {
  it('declines a five-field (unix) cron rather than assuming a dialect', () => {
    // AWS EventBridge takes SIX fields. Five is the unix form, which AWS rejects — so
    // guessing which dialect was meant would describe a schedule that does not exist.
    expect(cadenceInEnglish('cron(0 6 ? * MON)')).toBeNull();
  });

  it('declines a seven-field expression', () => {
    expect(cadenceInEnglish('cron(0 6 ? * MON * *)')).toBeNull();
  });

  it('declines step and list values in the time fields', () => {
    // `0/15` fires four times an hour and `9,17` twice a day. Rounding either to a single
    // "at HH:MM" would understate how often a billable probe runs.
    expect(cadenceInEnglish('cron(0/15 * * * ? *)')).toBeNull();
    expect(cadenceInEnglish('cron(0 9,17 ? * MON *)')).toBeNull();
    expect(cadenceInEnglish('cron(* 6 ? * MON *)')).toBeNull();
  });

  it('declines an unrecognised day-of-week token', () => {
    expect(cadenceInEnglish('cron(0 6 ? * FUNDAY *)')).toBeNull();
    // 8 is out of range in AWS numbering (1-7). Returning "Sundays" by wrapping would be
    // a confident wrong answer.
    expect(cadenceInEnglish('cron(0 6 ? * 8 *)')).toBeNull();
  });

  it('declines a non-monthly month field rather than ignoring it', () => {
    // `cron(0 6 ? 3 MON *)` is Mondays IN MARCH ONLY. Describing it as "Mondays" would
    // overstate the cadence by a factor of twelve.
    expect(cadenceInEnglish('cron(0 6 ? 3 MON *)')).toBeNull();
    expect(cadenceInEnglish('cron(0 6 15 3 ? *)')).toBeNull();
  });

  it('declines the at() form and anything unrecognised', () => {
    expect(cadenceInEnglish('at(2026-11-09T06:00:00)')).toBeNull();
    expect(cadenceInEnglish('every monday')).toBeNull();
    expect(cadenceInEnglish('rate(1 fortnight)')).toBeNull();
    expect(cadenceInEnglish('cron()')).toBeNull();
  });

  it('declines absent input, which is NOT the same as an unparsed one', () => {
    // Both return null and the surface falls back, but the fallback differs: an absent
    // expression has no literal to show, so the stage's tone label renders instead.
    expect(cadenceInEnglish(null)).toBeNull();
    expect(cadenceInEnglish(undefined)).toBeNull();
    expect(cadenceInEnglish('')).toBeNull();
    expect(cadenceInEnglish('   ')).toBeNull();
  });
});

describe('the surface prefers English and keeps the literal reachable', () => {
  it('falls back to the raw expression before the tone label', () => {
    // ORDER IS THE ASSERTION. `cadenceInEnglish(...) ?? schedule_expression ?? toneLabel`
    // — if the two fallbacks were swapped, an unparsed cron would render as "Configured,
    // disabled by design" and the exact expression would be unreachable from the page.
    const src = DERIVE;
    const iEnglish = src.indexOf('cadenceInEnglish(automation.schedule.schedule_expression)');
    const iLiteral = src.indexOf('?? automation.schedule.schedule_expression');
    const iTone = src.indexOf('?? CADENCE_TONE_LABEL[tone]');
    expect(iEnglish).toBeGreaterThan(0);
    expect(iLiteral).toBeGreaterThan(iEnglish);
    expect(iTone).toBeGreaterThan(iLiteral);
  });

  it('the raw expression still reaches a reader, through the stage method', () => {
    // A relocation, not a deletion: an operator comparing against the AWS console needs
    // the literal. It travels in `method`, which the rail node and the detail row both
    // render in a `title=` via `stageTooltip`.
    expect(DERIVE).toContain('schedule_expression');
    expect(DERIVE).toMatch(/scheduler:GetSchedule/);
  });
});

const DERIVE = (() => {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const { readFileSync } = require('node:fs') as typeof import('node:fs');
  const { join } = require('node:path') as typeof import('node:path');
  return readFileSync(
    join(__dirname, '..', 'components', 'govern', 'loop', 'modelLoopDerive.ts'),
    'utf8',
  );
})();
