/**
 * A LITERAL "null%" REACHED THE EXECUTIVE DASHBOARD, and TypeScript could not have caught it.
 *
 * Observed on the live demo 2026-11-24 while authenticated and with data flowing: the
 * Guardrail Blocks tile on /govern/command-center rendered
 *
 *     Guardrail Blocks — null% intervention rate · 3 evals
 *
 * under the tile's own live dot. Reproduced across two page loads, so not a transient. The
 * "3 evals" proves the read answered; this was not a 401 or an empty state.
 *
 * WHY THE TYPE DID NOT HELP, which is the reusable part. `intervention_rate_pct` is
 * correctly typed `number | null` in client.ts, and its doc comment there says it "must
 * NEVER be rendered as 0% from a null — that is an affirmative safety claim". The type was
 * honest. But `${x}` where x is `number | null` is LEGAL TypeScript and stringifies to the
 * word "null", so the compiler has nothing to say at the interpolation site. An honest type
 * buys nothing against a template literal.
 *
 * AND THE FIX ALREADY EXISTED 400 LINES AWAY. models/ModelRuntimeView.tsx carries a comment
 * naming this exact string and the exact endpoint behaviour behind it. One site was fixed;
 * this one never received it. The adjacent `evalsDone` interpolation in the SAME template
 * literal WAS guarded, with its own comment explaining why `?? 0` was wrong — so the author
 * was thinking about precisely this hazard one expression away.
 *
 * WHY THIS GATE IS NARROW, stated so nobody mistakes it for class coverage. A regex over
 * `${...}%` interpolations of nullable-looking fields finds 129 sites in this module, and
 * most are genuinely non-nullable or carry explicit `!` assertions — a regex has no type
 * information, so a broad gate would be noise. Deriving a population from the doc-comment
 * warning yields one mis-parsed field, because the warning is prose. The tool that actually
 * catches this class is @typescript-eslint/restrict-template-expressions; enabling it is a
 * scoped decision because the ESLint baseline here is dirty repo-wide. Until then this
 * pins the one site that was observed broken.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { join } from 'path';

function codeOnly(src: string): string {
  return src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
}

const CC = join(__dirname, '..', 'components', 'govern', 'GovernanceCommandCenter.tsx');
const code = codeOnly(readFileSync(CC, 'utf8'));

describe('Command Center: a null rate must not render as the word "null"', () => {
  it('guards intervention_rate_pct before interpolating it', () => {
    // Asserted over codeOnly, because the comment on the fixed line QUOTES the old broken
    // string — a raw-source check would be satisfied by the very text it documents.
    expect(code).toMatch(/intervention_rate_pct\s*==\s*null/);
  });

  it('never interpolates the raw field UNGUARDED into the tile line', () => {
    // NARROWED, and the first version of this assertion was wrong in a way worth keeping:
    // it forbade `${liveInvSafety.intervention_rate_pct}%` outright, which also matches the
    // FIXED code — the safe version still interpolates the field, just inside the guarded
    // branch. A regex cannot tell guarded-nested from unguarded, so this pins the exact
    // broken sequence instead: the rate interpolation running straight into
    // " intervention rate · ${evalsDone", which is what the live demo rendered as "null%".
    expect(code).not.toMatch(
      /\$\{\s*liveInvSafety\.intervention_rate_pct\s*\}%\s*intervention rate\s*·/,
    );
  });

  it('says "not measured" rather than 0%, because 0% is a safety claim', () => {
    // A guardrail intervention rate of 0% asserts nothing was blocked. The field is null
    // precisely because content-body logging is off, i.e. nobody knows.
    expect(code).toContain('intervention rate not measured');
    expect(code).not.toMatch(/intervention_rate_pct\s*\?\?\s*0/);
  });

  it('still guards the adjacent evals count, which was already correct', () => {
    // Regression cover for the neighbour: it was guarded before this change and must stay
    // so. `?? 0` there printed "0 evals" when the evaluation read was the thing that failed.
    expect(code).toMatch(/evalsDone === null \? '—' : evalsDone/);
  });
});
