/**
 * A null presigned-URL expiry must render as an ABSENCE, not as 1 January 1970.
 *
 * WHAT WAS WRONG
 * --------------
 * The backend end of this was already honest. `ProjectResponse.expires_at` is declared
 * `Optional[str]` (`backend/src/schemas/project.py`), the column is nullable on purpose
 * (`backend/src/models/project.py`), and `core.aws_clients.presign_lifetime()` returns
 * `expires_at=None` whenever the expiry of the credentials that signed the URL cannot be
 * measured — because S3 stops honouring a presigned URL when those credentials expire,
 * whatever `ExpiresIn` claimed. A `NOT NULL` column is what had previously forced a
 * fabricated `now + 7 days`.
 *
 * The FRONTEND then turned that honest null back into a fabricated date:
 *
 *   types/index.ts      expires_at: string;            // required, non-nullable: a LIE
 *   ProjectResult.tsx   {formatDate(project.expires_at)}
 *                       formatDate = s => new Date(s).toLocaleString()
 *
 * `new Date(null)` is the Unix epoch, so under the label "Download Link Expires" the row
 * printed `1/1/1970, 12:00:00 AM`. The type is what permitted it: because `expires_at`
 * was non-nullable, no call site was ever forced to consider the absence, and `tsc` had
 * nothing to object to. `docker-compose.yaml` bind-mounts `~/.aws`, so the ambient path
 * that produces the null is the COMMON local case, not a rare one.
 *
 * WHY THESE TESTS ARE SHAPED THIS WAY
 * -----------------------------------
 * This suite has no jsdom and no React Testing Library — `vitest.config.ts` collects
 * `src/**\/*.test.ts` only, so `.test.tsx` is not even picked up and a rendered
 * assertion is unavailable (the same constraint `test_nullish_zero_sweep.test.ts`
 * documents). A pure grep over the TSX is not a behavioural test either: it cannot tell
 * whether the arms actually produce different output.
 *
 * So the decision lives in an exported pure function, `describeExpiry`, and is tested
 * directly; a source gate then pins that the JSX really consumes it, because a correct
 * function nothing calls is not a fix. Both halves are required — drop the source gate and
 * the row could go back to `formatDate(project.expires_at)` with every behavioural test
 * still green.
 *
 * The absence assertions are paired with presence assertions throughout. "Does not render
 * a date" passes trivially against a function that renders nothing at all, so each one is
 * matched by a check that the MEASURED arm still produces its date.
 */

import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import {
  EXPIRY_UNMEASURED_NOTE,
  EXPIRY_UNPARSEABLE_NOTE,
  describeExpiry,
} from '../components/ProjectResult';
import type { ProjectResponse } from '../types';

// ───────────────────────────── Shared fixtures ─────────────────────────────

const PROJECT_RESULT_SRC = readFileSync(
  join(__dirname, '..', 'components', 'ProjectResult.tsx'),
  'utf-8',
);

/** A real ISO instant the backend would emit when it CAN measure the lifetime. */
const MEASURED_ISO = '2026-10-26T18:45:00Z';

/** Any 4-digit run, so a date leaking into an absence is caught by shape not by value. */
const YEAR_SHAPE = /\d{4}/;

// ── 1. NULL: an absence, and specifically not a date ──────────────────────────

describe('describeExpiry(null) — unmeasured is excluded, never defaulted', () => {
  it('takes the unmeasured arm and carries no date-bearing payload', () => {
    const result = describeExpiry(null);

    expect(result.kind).toBe('unmeasured');
    // The unmeasured arm has no `text` and no `raw` by construction, so there is no
    // field a date could be smuggled through. Asserted rather than assumed: a later
    // edit that adds a "helpful" default to this arm has to fail something.
    expect(Object.keys(result)).toEqual(['kind']);
    expect(JSON.stringify(result)).not.toMatch(YEAR_SHAPE);
  });

  it('undefined takes the same arm — `new Date(undefined)` is the other half of the bug', () => {
    // null gave the epoch; undefined gives the literal string "Invalid Date". Both are
    // "nobody measured this", so both must land on the same arm.
    expect(describeExpiry(undefined).kind).toBe('unmeasured');
  });

  it('PAIRED PRESENCE HALF — the same function still renders a measured date', () => {
    // Without this, every assertion above would pass against a function that returned
    // `{ kind: 'unmeasured' }` for all input.
    const measured = describeExpiry(MEASURED_ISO);
    expect(measured.kind).toBe('measured');
    expect(measured).toHaveProperty('text');
  });

  it('REGRESSION — documents the JS behaviour that produced 1/1/1970', () => {
    // Pinned so the reason for the null branch cannot be mistaken for over-caution.
    expect(new Date(null as unknown as string).getTime()).toBe(0);
    expect(new Date(undefined as unknown as string).toLocaleString()).toBe('Invalid Date');
  });
});

describe('the unmeasured explanation states the absence without a verdict', () => {
  it('explains, and names no date', () => {
    expect(EXPIRY_UNMEASURED_NOTE).toMatch(/not measured/i);
    expect(EXPIRY_UNMEASURED_NOTE.length).toBeGreaterThan(40);
    expect(EXPIRY_UNMEASURED_NOTE).not.toMatch(YEAR_SHAPE);
    expect(EXPIRY_UNMEASURED_NOTE).not.toContain('1970');
  });

  it('says the link may stop working sooner than requested', () => {
    // The actionable half. An absence note that only says "unknown" leaves the reader to
    // assume the link is fine.
    expect(EXPIRY_UNMEASURED_NOTE).toMatch(/sooner than requested/i);
  });

  it('lands on NEITHER a reassuring NOR an alarming verdict', () => {
    // "never expires" is reassuring and false; "expired" is alarming and false. Both are
    // claims about a lifetime nobody measured.
    for (const forbidden of [
      /never expires?/i,
      /does not expire/i,
      /no expiry/i,
      /no expiration/i,
      /\bexpired\b/i,
      /permanent/i,
      /unlimited/i,
    ]) {
      expect(EXPIRY_UNMEASURED_NOTE).not.toMatch(forbidden);
    }
  });
});

// ── 2. MEASURED: a real instant still formats ─────────────────────────────────

describe('describeExpiry(iso) — a measured expiry is rendered as a date', () => {
  it('formats the instant and does not collapse to the epoch', () => {
    const result = describeExpiry(MEASURED_ISO);

    expect(result.kind).toBe('measured');
    const text = result.kind === 'measured' ? result.text : '';
    // Locale- and timezone-independent: assert the YEAR survives rather than pinning a
    // formatted string, which would make this test fail on a runner in another locale.
    expect(text).toContain('2026');
    expect(text).not.toContain('1970');
    expect(text).not.toBe('Invalid Date');
  });

  it('a measured epoch timestamp is still MEASURED — 1970 is only wrong when invented', () => {
    // The null fix must not become "suppress anything that looks like 1970". If the
    // backend ever measures an expiry at the epoch, that is a measurement.
    const result = describeExpiry('1970-01-01T00:00:00Z');
    expect(result.kind).toBe('measured');
  });
});

// ── 3. UNPARSEABLE: the raw value, never the words "Invalid Date" ─────────────

describe('describeExpiry(garbage) — the raw string, not "Invalid Date"', () => {
  it('surfaces what the backend actually sent', () => {
    const result = describeExpiry('not-a-date');

    expect(result.kind).toBe('unparseable');
    const raw = result.kind === 'unparseable' ? result.raw : '';
    expect(raw).toBe('not-a-date');
    expect(raw).not.toBe('Invalid Date');
  });

  it('the value the OLD code would have shown here was the literal "Invalid Date"', () => {
    expect(new Date('not-a-date').toLocaleString()).toBe('Invalid Date');
    expect(JSON.stringify(describeExpiry('not-a-date'))).not.toContain('Invalid Date');
  });

  it('is not silently folded into the unmeasured arm', () => {
    // A present-but-unreadable value is a DIFFERENT fact from an absent one: it means the
    // backend sent something this component could not parse, which is a defect worth
    // seeing rather than an expected absence.
    expect(describeExpiry('not-a-date').kind).not.toBe('unmeasured');
    expect(EXPIRY_UNPARSEABLE_NOTE).toMatch(/not a recognisable date/i);
  });
});

// ── 4. The TYPE permits null, which is what made the bug compile ──────────────

describe('ProjectResponse.expires_at is nullable', () => {
  it('accepts null at the type level', () => {
    const fromAmbientCredentials: ProjectResponse['expires_at'] = null;
    expect(fromAmbientCredentials).toBeNull();
  });

  it('is nullable by conditional type, so `tsc` is the gate', () => {
    // Fails to COMPILE (not merely to run) if `expires_at` goes back to a bare `string`:
    // `true` is not assignable to `false`. `npm run typecheck` is where this one fires.
    type IsNullable<T> = null extends T ? true : false;
    const expiresAtIsNullable: IsNullable<ProjectResponse['expires_at']> = true;
    expect(expiresAtIsNullable).toBe(true);
  });

  it('a full response object type-checks with a null expiry', () => {
    // Never a real AWS account id in a fixture.
    const response: ProjectResponse = {
      id: '123e4567-e89b-12d3-a456-426614174000',
      project_name: 'my-kyc-agent',
      framework: 'langraph',
      template_name: 'agent-scaffold-langgraph',
      iac_type: 'terraform',
      aws_region: 'us-east-1',
      tags: { account: '123456789012' },
      s3_url: 'https://example.com/presigned',
      expires_at: null,
      created_by: 'user-123',
      created_at: MEASURED_ISO,
    };
    expect(describeExpiry(response.expires_at).kind).toBe('unmeasured');
  });
});

// ── 5. SOURCE GATE: the row actually consumes the decision ────────────────────

describe('ProjectResult renders the expiry through describeExpiry', () => {
  it('no longer calls formatDate on expires_at', () => {
    // The exact defect. Comments are NOT stripped here on purpose: the docblocks in that
    // file quote this call to explain the fix, and a `codeOnly` pass is the usual remedy —
    // but it only strips whole-line and block comments, and the quoted call sits inside a
    // block comment, so the raw text would still match. Asserting over the JSX region
    // instead would reintroduce a parser. So this pins the CALL SHAPE with its JSX
    // delimiters, which a prose comment does not reproduce.
    expect(PROJECT_RESULT_SRC).not.toContain('{formatDate(project.expires_at)}');
    expect(PROJECT_RESULT_SRC).toContain('describeExpiry(project.expires_at)');
  });

  it('renders all three arms and the explanation', () => {
    expect(PROJECT_RESULT_SRC).toContain("expiry.kind === 'unmeasured'");
    expect(PROJECT_RESULT_SRC).toContain("expiry.kind === 'measured'");
    expect(PROJECT_RESULT_SRC).toContain("expiry.kind === 'unparseable'");
    expect(PROJECT_RESULT_SRC).toContain('{EXPIRY_UNMEASURED_NOTE}');
    // The em dash non-value.
    expect(PROJECT_RESULT_SRC).toContain('&mdash;');
  });

  it('never substitutes a value for the absent expiry', () => {
    // `||` would also discard a legitimate value; `??` invents one out of the null. The
    // doctrine is exclusion, so neither operator may appear on this field.
    expect(PROJECT_RESULT_SRC).not.toMatch(/project\.expires_at\s*(\|\||\?\?)/);
    expect(PROJECT_RESULT_SRC).not.toMatch(/expires_at\s*(\|\||\?\?)\s*['"`]/);
  });

  it('the label it sits under is unchanged, so this gate is pointed at the right row', () => {
    // An absence assertion over a row that was renamed or deleted passes trivially.
    expect(PROJECT_RESULT_SRC).toContain('Download Link Expires');
  });
});
