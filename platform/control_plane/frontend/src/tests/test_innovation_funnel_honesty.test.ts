/**
 * THE INNOVATION FUNNEL MUST NOT PUBLISH THREE FIGURES IT HAS ACCESS TO.
 *
 * This surface renders the three pre-governance stages, which had no view at all before
 * 2026-11-30 - 8 of 10 live use cases sat in them and appeared nowhere except a
 * `not_applicable_count`. The risk in building it is the opposite of the risk in omitting
 * it: every field a funnel card wants is ON the portfolio row, and three of them would be
 * dishonest.
 *
 * 1. `risk_score` is 9 on every live row with `scoring_is_default: true` - arithmetic over
 *    26 untouched sub-criteria. The portfolio response's own note says "do not read the risk
 *    distribution as a finding".
 * 2. `days_in_stage` is 5.729 for seven of eight, identical to three decimals, because the
 *    estate was seeded in one pass. It is age-since-record, not stage residency.
 * 3. A stage-to-stage conversion rate is the denominator-is-its-own-numerator defect: with
 *    no stage-exit history it is computed over survivors and overstates progression.
 *
 * WHY A SOURCE-SCANNING GATE. These are claims about what the component must NOT contain, and
 * a render test cannot prove an absence across every prop combination. The limit is stated
 * rather than oversold: this is a FLOOR. It cannot prove the figures are well presented, only
 * that the specific dishonest renderings are absent.
 *
 * Every assertion runs over COMMENT-STRIPPED source. This file's own docblocks name every
 * string it forbids, and so does the component's - a raw-source check would be satisfied by
 * the prose explaining the refusal. That trap is recorded three times in this repo.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

const FUNNEL = join(
  process.cwd(), 'src', 'components', 'govern', 'portfolio', 'UseCaseInnovationFunnel.tsx',
);
const PARENT = join(
  process.cwd(), 'src', 'components', 'govern', 'portfolio', 'UseCasePortfolio.tsx',
);
const CLIENT = join(process.cwd(), 'src', 'api', 'client.ts');

const raw = readFileSync(FUNNEL, 'utf8');
const parentRaw = readFileSync(PARENT, 'utf8');
const clientRaw = readFileSync(CLIENT, 'utf8');

/** Comments stripped, so no assertion is satisfied by the prose describing the code. */
function codeOnly(src: string): string {
  return src
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .split('\n')
    .map((l) => l.replace(/\/\/.*$/, ''))
    .join('\n');
}

const code = codeOnly(raw);
const parentCode = codeOnly(parentRaw);

describe('the funnel covers the pre-governance stages, derived not guessed', () => {
  it('names exactly the three pre-governance stages', () => {
    expect(code).toMatch(/FUNNEL_STAGES\s*=\s*\[\s*'Ideation',\s*'Prototype',\s*'Prove Value'\s*\]/);
  });

  it('and those three are the client union, so a server-side fourth stage fails here', () => {
    // THE INDEPENDENT POPULATION. The hand-kept list above is only safe because it is
    // checked against the client's own LifecycleStage union - which is generated from the
    // backend contract. A fourth pre-governance stage added server-side breaks this rather
    // than silently vanishing from the view, which is the failure a hand-kept list has.
    for (const stage of ['Ideation', 'Prototype', 'Prove Value']) {
      expect(
        clientRaw,
        `${stage} is in the funnel's list but not in client.ts's LifecycleStage union`,
      ).toContain(`'${stage}'`);
    }
  });
});

describe('the three dishonest figures are absent', () => {
  it('does NOT render the risk score, only whether it was scored', () => {
    // `scoring_is_default` must be CONSULTED...
    expect(code).toContain('scoring_is_default');
    // ...and the score itself must never be interpolated. A bare `r.risk_score` in JSX is
    // the defect: it publishes arithmetic on an untouched form as an assessment.
    expect(
      code,
      'the funnel renders `risk_score`, which on every live row is arithmetic over 26 ' +
        'untouched default sub-criteria - show whether it was scored, never the number',
    ).not.toMatch(/\{\s*r\.risk_score/);
    expect(code).not.toMatch(/\{\s*row\.risk_score/);
  });

  it('states days-in-stage as real residency, and explains the uniformity', () => {
    // THE SEMANTICS OF THIS TEST WERE INVERTED ON 2026-11-30, and that is the point of the
    // comment. It used to assert the card must NOT say "in stage", because the figure was
    // believed to be age-since-record. Reading the live store disproved that: records carry
    // a real history entry and `stage_entered_at` derives residency from it. So the card
    // SHOULD say "in this stage" - the previous assertion was enforcing a false statement,
    // which is the worst thing a gate can do. This test caught the wording change when the
    // component was corrected, which is the gate working in the direction that matters.
    //
    // ASSERTED ON THE USE SITES, because the first version was a count that survived
    // mutation: the symbol appears THREE times - once as the `const`, twice as a render - so
    // a `>= 2` bound passed with a render deleted. A count cannot tell a declaration from a
    // use; the sites can.
    expect(code).toContain('AGE_IS_TIME_IN_STAGE');
    expect(
      code,
      'the per-card age has no AGE_IS_TIME_IN_STAGE tooltip, so the uniformity across this ' +
        'estate reads as the figure being approximate',
    ).toMatch(/title=\{AGE_IS_TIME_IN_STAGE\}/);
    expect(
      code,
      'the standing footnote no longer renders AGE_IS_TIME_IN_STAGE, so what the figure ' +
        'measures is stated nowhere on the surface',
    ).toMatch(/\{AGE_IS_TIME_IN_STAGE\}<\/p>/);
    // The CARD must state residency plainly, since that is what the number is.
    //
    // ANCHORED ON THE TEMPLATE LITERAL, not on the phrase. A bare `/in this stage/` over the
    // whole file is satisfied by AGE_IS_TIME_IN_STAGE's own text ("Time in this stage,
    // measured from...") and would therefore pass with the card reverted to the false
    // wording - the assertion-satisfied-by-a-nearby-string failure, found by mutating this
    // very test rather than by reading it.
    expect(
      code,
      'the card no longer interpolates the day count as time IN THIS STAGE',
    ).toMatch(/\$\{Math\.floor\(r\.days_in_stage\)\}d in this stage/);
    // And the qualifier must explain WHY the values cluster, or a reader infers the figure
    // is rounded rather than that the estate was registered in one pass.
    // OVER `code`, NOT `raw`, AND THE FIRST VERSION USED `raw` AND SURVIVED MUTATION.
    // This phrase must REACH THE SCREEN - it is the sentence that stops near-identical
    // values reading as an approximation. The component's docblock explains the same thing
    // in prose, so a raw-source check passed with the phrase deleted from the rendered
    // constant: the assertion was satisfied by the comment describing the line. That failure
    // is recorded three times in this repo and this was the fourth, committed inside a test
    // written to enforce honesty. For a claim that RENDERS, assert over comment-stripped
    // source; `raw` is correct only for a claim that lives in a comment.
    expect(
      code,
      'the age qualifier no longer explains the uniformity in RENDERED text, so ' +
        'near-identical values read as an approximation rather than a true fact about this estate',
    ).toMatch(/one pass|same moment|simultaneous/i);
  });

  it('does NOT compute a stage-to-stage conversion rate', () => {
    // Any of these would be the survivors-only denominator.
    for (const pattern of [/conversionRate/i, /\/\s*total\s*\)\s*\*\s*100/, /toFixed\(1\)\s*\}\s*%/]) {
      expect(code, `the funnel computes a conversion rate (${pattern})`).not.toMatch(pattern);
    }
  });
});

describe('not-requested is not zero', () => {
  it('takes agentsRequested as a prop rather than inferring it from a zero count', () => {
    expect(code).toContain('agentsRequested');
    // THE LOAD-BEARING ONE. With the fleet join unrequested every `agent_count` is 0. A
    // component that rendered "no agent attributed" off that would publish a governance
    // finding from a read nobody paid for.
    expect(code).toMatch(/agentsRequested\s*\?/);
  });

  it('and the parent passes the real flag, not a literal', () => {
    expect(parentCode).toMatch(/agentsRequested=\{includeBuild\}/);
    expect(
      parentCode,
      'the parent hardcodes agentsRequested, so the funnel cannot tell measured from unmeasured',
    ).not.toMatch(/agentsRequested=\{(true|false)\}/);
  });

  it('distinguishes an unread portfolio from an empty one', () => {
    expect(code).toMatch(/if\s*\(!live\)/);
    expect(code).toContain('rather than zero');
    // An empty STAGE, on a successful read, is a measured zero and must say so.
    expect(code).toContain('measured zero');
  });
});

describe('the tab is reachable and the grid moved with it', () => {
  it('the parent renders the funnel on its own tab', () => {
    expect(parentCode).toMatch(/tab === 'funnel'/);
    expect(parentCode).toContain('<UseCaseInnovationFunnel');
  });

  it('the tab state type admits it, or TypeScript would have caught it', () => {
    expect(parentCode).toMatch(/'funnel'/);
  });

  it('the TAB grid specifically holds four columns', () => {
    // A FOURTH TAB IN A THREE-COLUMN GRID WRAPS and reads as a different kind of control.
    // Pinned because it is invisible to every other test and to the typechecker.
    //
    // SCOPED TO THE TAB CONTAINER, AND THE FIRST VERSION WAS NOT. It asserted that
    // `grid grid-cols-3 gap-3` appeared NOWHERE in the file and failed - correctly, because
    // this component uses a legitimate unrelated 3-column grid further down. The test was
    // wrong, not the code. A file-wide negative about a utility class is almost always too
    // broad: the class is not the thing being asserted, the TAB CONTAINER is.
    const tabBlock = parentCode.match(/<div className="grid[^"]*"[^>]*>\s*\{\(\[\s*\['funnel'/);
    // NARROWED WITH A THROW, not `expect(...).toBeTruthy()` then `tabBlock[0]`. That was the
    // first version and it was `error TS18047: 'tabBlock' is possibly 'null'` - vitest
    // passed and the TYPECHECKER caught it, because a vitest matcher does not narrow a type
    // for the compiler. A `!` would have silenced it; this fails with a readable message if
    // the anchor ever stops matching, which is the outcome worth having.
    if (!tabBlock) {
      throw new Error(
        'could not locate the tab grid container immediately wrapping the tab array - the ' +
          'markup moved, so this gate is no longer checking the tab grid at all',
      );
    }
    expect(
      tabBlock[0],
      'the tab container is not a 4-column grid, so the fourth tab wraps onto its own row',
    ).toMatch(/grid-cols-4/);
  });
});

describe('house style', () => {
  it('uses the module Icon barrel, not a guessed path', () => {
    // The first version of this import was `from '../../Icon'`, which does not exist.
    expect(code).toMatch(/import \{ Icon \} from '\.\.\/icons'/);
  });

  it('renders no emojis', () => {
    // The platform this view borrows its shape from uses emojis heavily; AVA forbids them.
    const emoji = /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/u;
    expect(emoji.test(raw), 'the funnel contains an emoji; use Heroicons via Icon').toBe(false);
  });

  it('uses the standard card treatment', () => {
    expect(code).toContain('bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 shadow-sm');
  });
});
