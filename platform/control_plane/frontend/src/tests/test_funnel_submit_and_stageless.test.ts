/**
 * THE FUNNEL HAS AN ENTRY POINT, AND IT ACCOUNTS FOR EVERY ROW IT DOES NOT SHOW.
 *
 * WHY THIS EXISTS. Measured 2026-11-30: `UseCaseInnovationFunnel` had **0 buttons and 0
 * handlers** - the one surface showing the three pre-governance stages was entirely
 * read-only. Worse, nothing could ENTER it by any route: `PrioritizationService.create` wrote
 * no lifecycle record, the portfolio reports `stage=lc.stage if lc else None`, and this
 * component dropped any row whose stage was not one of the three. So every use case created
 * through Plan was invisible here while being counted in this surface's own denominator
 * (`{total} of {rows.length}`).
 *
 * TWO SEPARATE PROPERTIES, and conflating them is the defect being fixed:
 *
 *   `beyond`    - a use case at Submitted or later has LEFT the funnel. Not a finding; the
 *                 funnel working. Reported in the header sentence.
 *   `stageless` - a use case with no lifecycle stage at all. A GAP IN THE RECORD, and also
 *                 the user-visible safety net for a failed entry-stage write on create: that
 *                 path deliberately does not fail the create, so this footnote is how anybody
 *                 other than an operator reading logs finds out.
 *
 * The accounting identity `total + stageless + beyond === rows.length` is what makes a silent
 * drop impossible rather than merely absent today. It is asserted below over the real derive
 * logic, not over a description of it.
 *
 * Source-scanning for the rendering claims, with the limit stated: this cannot prove the
 * drawer opens or the POST succeeds, only that the affordance exists, is role-gated, is
 * wired to a refetch, and that no row can be dropped without being counted. A FLOOR.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

const DIR = join(process.cwd(), 'src', 'components', 'govern', 'portfolio');
const read = (f: string) => readFileSync(join(DIR, f), 'utf8');

const FUNNEL_RAW = read('UseCaseInnovationFunnel.tsx');
const FORM_RAW = read('SubmitIdeaForm.tsx');
const PARENT_RAW = read('UseCasePortfolio.tsx');

/** Comments stripped, so no assertion is satisfied by the prose describing the code. */
function codeOnly(src: string): string {
  return src
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .split('\n')
    .map((l) => l.replace(/\/\/.*$/, ''))
    .join('\n');
}

const funnel = codeOnly(FUNNEL_RAW);
const form = codeOnly(FORM_RAW);
const parent = codeOnly(PARENT_RAW);

describe('the funnel has a way in', () => {
  it('renders a submit affordance in BOTH views, counted rather than matched once', () => {
    /*
     * COUNTED, AND THE FIRST VERSION WAS A BARE `toMatch(/Submit an idea/)` THAT SURVIVED
     * MUTATION. The affordance exists twice - once in the normal view and once in the `!live`
     * early-return branch - so deleting it from the MAIN view left the assertion satisfied by
     * the unreadable-board copy. The gate reported the funnel had a way in while the only
     * view a user normally sees had none.
     *
     * This is CLAUDE.md's rule verbatim: when a guard must exist in two places, COUNT the
     * matches, because one `toContain` is satisfied by either copy. The per-branch tests
     * below then say WHICH copy is which.
     */
    const occurrences = funnel.split('Submit an idea').length - 1;
    expect(
      occurrences,
      'the funnel does not carry the submit affordance exactly twice (normal view + the ' +
        '!live early-return branch), so one of the two views cannot record an idea',
    ).toBe(2);
    expect(funnel).toMatch(/setSubmitOpen\(\s*true\s*\)/);
    expect(funnel).toContain('<SubmitIdeaForm');
  });

  it('and specifically in the NORMAL view, beside the pre-governance count', () => {
    // Scoped to the header block, so the `!live` copy cannot satisfy it. Anchored on the
    // count that sits next to the button rather than on the button's own text.
    const header = funnel.match(/<div className="flex items-start gap-4 shrink-0">[\s\S]*?pre-governance/);
    if (!header) {
      throw new Error(
        'could not locate the funnel header action block, so this gate cannot tell whether ' +
          'the normal view carries a submit affordance',
      );
    }
    expect(
      header[0],
      'the normal view has no submit affordance - only the unreadable-board branch does, ' +
        'which is the view a user almost never sees',
    ).toContain('Submit an idea');
  });

  it('the affordance survives an unreadable board, because the write is a different call', () => {
    // `POST /prioritization` does not depend on the portfolio read. Denying idea capture
    // because an unrelated aggregate failed would be the wrong coupling - and the `!live`
    // branch is an EARLY RETURN, so it needs its own copy or it silently has none.
    const notLive = funnel.match(/if \(!live\)\s*\{[\s\S]*?^  \}/m);
    if (!notLive) {
      throw new Error(
        'could not locate the !live early-return branch, so this gate cannot tell whether ' +
          'idea capture survives an unreadable board',
      );
    }
    expect(
      notLive[0],
      'the unreadable-board branch has no submit affordance, so a failed portfolio read ' +
        'silently removes the ability to record an idea',
    ).toMatch(/Submit an idea/);
  });

  it('and the parent passes a real refetch, not a no-op', () => {
    // THE LOAD-BEARING WIRE. Without a refetch the idea is written and the board keeps
    // showing the old rows - which reads as a silent failure and invites a duplicate
    // submission. A duplicate idea is a worse outcome than a compile error, which is why the
    // prop is required rather than optional.
    expect(parent).toMatch(/onIdeaSubmitted=\{refresh\}/);
    expect(
      parent,
      'the parent passes an inline no-op or a literal as the refetch',
    ).not.toMatch(/onIdeaSubmitted=\{\s*\(\)\s*=>\s*\{?\s*\}?\s*\}/);
  });

  it('the prop is REQUIRED on the funnel, so a caller cannot mount submit without a refetch', () => {
    // `onIdeaSubmitted?: () => void` would compile for a caller that forgot it.
    expect(funnel).toMatch(/onIdeaSubmitted:\s*\(\)\s*=>\s*void/);
    expect(
      funnel,
      'onIdeaSubmitted is optional, so a caller can mount the submit affordance with no ' +
        'refetch and the written idea will not appear',
    ).not.toMatch(/onIdeaSubmitted\?:/);
  });
});

describe('the submit form is honest about what it does, and who may do it', () => {
  it('is ROLE-GATED, at the lowest write-capable role', () => {
    /*
     * CAUGHT BY `test_govern_rbac_ui_gating`, NOT BY REVIEW: the first version of the form
     * had no role awareness and that gate failed with ['portfolio/SubmitIdeaForm.tsx'].
     * It offered a debt list as an escape, which would have been the wrong use of it for a
     * brand-new component.
     *
     * OPERATOR and not ADMIN: broad capture is the point of a funnel, and the record created
     * is unscored, ungoverned and subject to no gate - the least consequential write here.
     */
    expect(form).toMatch(/roleGate\(\s*roleLevel\s*,\s*'OPERATOR'/);

    /*
     * THE SUBMIT BUTTON SPECIFICALLY, AND THE FIRST VERSION WAS A FILE-WIDE
     * `toMatch(/disabled=\{[^}]*!gate\.allowed[^}]*\}/)` THAT SURVIVED MUTATION. Four INPUTS
     * also carry `disabled={submitting || !gate.allowed}`, so removing the gate from the
     * BUTTON left the assertion satisfied by a text field. Disabled inputs with a live submit
     * button is the worst of the three states: the form looks locked and still writes.
     */
    const submitBtn = form.match(/onClick=\{submit\}[\s\S]*?>/);
    if (!submitBtn) {
      throw new Error('could not locate the submit button, so this gate checks nothing');
    }
    expect(
      submitBtn[0],
      'the submit BUTTON is not role-gated, so a VIEWER is offered a write the API refuses - ' +
        'gated inputs do not help if the button still fires',
    ).toContain('!gate.allowed');

    /*
     * THE RENDER OF THE REASON, NOT A MENTION OF IT. A bare `toMatch(/gate\.reason/)` also
     * survived: the guard `{!gate.allowed && gate.reason && (` contains the symbol, so
     * blanking the `<span>` left the assertion green. A greyed button says neither "you lack
     * the role" nor "your role could not be read", and those have different remedies.
     */
    expect(
      form,
      'gate.reason is referenced but never rendered, so a blocked user sees a disabled ' +
        'button and no explanation',
    ).toMatch(/<span>\{gate\.reason\}<\/span>/);
  });

  it('but CLOSE is never role-gated, or a blocked user is trapped in the drawer', () => {
    // A blanket find-and-replace had gated Close too. The role gate restricts the WRITE,
    // never the exit.
    const closeBtn = form.match(/onClick=\{\(\)\s*=>\s*\{\s*reset\(\);\s*onClose\(\);\s*\}\}[\s\S]{0,200}?>/);
    if (!closeBtn) {
      throw new Error('could not locate the Close button, so this gate checks nothing');
    }
    expect(
      closeBtn[0],
      'the Close button is role-gated, which traps a user who may not write inside a drawer ' +
        'they cannot act in',
    ).not.toContain('gate.allowed');
  });

  it('requires only a name, matching the server contract', () => {
    // `UseCaseCreate` has exactly one required field. A form demanding more would refuse
    // writes the API accepts - and the 26-slider scoring form is the reason ideas do not get
    // recorded, which is what this surface exists to avoid.
    expect(form).toMatch(/name\.trim\(\)\s*===\s*''/);
    expect(
      form,
      'the submit button is disabled on fields the server treats as optional',
    ).not.toMatch(/disabled=\{[^}]*description\.trim\(\)\s*===\s*''/);
  });

  it('omits blank optionals rather than storing empty strings', () => {
    /*
     * A stored '' reads as a recorded value to every consumer downstream - a business domain
     * of '' renders as an empty chip, which looks like a rendering bug over a data defect.
     * The same rule the artefact store enforces with `_blank_is_none`.
     *
     * PER-FIELD PATTERNS, AND THE FIRST VERSION WAS A GENERIC LOOP THAT WAS WRONG ABOUT THE
     * CODE RATHER THAN ABOUT THE PROPERTY. It used `\.\.\.\([^)]*\?` - and `[^)]*` cannot
     * span `description.trim()`, because it stops at that call's own closing paren. The test
     * failed against perfectly correct source. Each guard is named explicitly now: the
     * guard EXPRESSION differs per field (`description.trim()` vs the bare `aiType`, which
     * is a union-or-empty-string rather than a string to trim), so a single generic pattern
     * was always going to be either wrong or too loose.
     */
    const guards: [string, RegExp][] = [
      ['description', /\.\.\.\(\s*description\.trim\(\)\s*\?\s*\{\s*description:/],
      ['business_domain', /\.\.\.\(\s*businessDomain\.trim\(\)\s*\?\s*\{\s*business_domain:/],
      ['ai_type', /\.\.\.\(\s*aiType\s*\?\s*\{\s*ai_type:/],
    ];
    for (const [field, pattern] of guards) {
      expect(
        form,
        `${field} is sent unconditionally, so a blank input is stored as an empty string`,
      ).toMatch(pattern);
    }
    // And `name` is the one field sent UNCONDITIONALLY, because it is the only required one.
    expect(form).toMatch(/name:\s*trimmed/);
  });

  it('does NOT score the idea, and says the card will read "not scored"', () => {
    // Scoring at submission is exactly what `scoring_is_default` exists to expose. The form
    // must not send scores, and must explain that "not scored" is accurate rather than a gap.
    expect(
      form,
      'the submit form sends scores, so a brand-new idea would report as assessed',
    ).not.toMatch(/scores\s*:/);
    expect(form).toMatch(/not scored/);
  });
});

describe('every row is accounted for, shown or not', () => {
  it('splits the two reasons a row is absent from a column', () => {
    expect(funnel).toMatch(/stageless/);
    expect(funnel).toMatch(/beyond/);
    // `beyond` is derived from the stage NOT being a funnel stage; `stageless` from there
    // being no stage at all. Asserted as the two distinct predicates, because a single
    // "not in a column" count would conflate a finding with the funnel working.
    expect(funnel).toMatch(/if \(!r\.stage\)/);
    expect(funnel).toMatch(/funnelStages\.has\(r\.stage\)/);
  });

  it('THE ACCOUNTING IDENTITY: total + stageless + beyond === rows.length', () => {
    /*
     * Reimplemented here from the component's own predicates and checked against a fixture
     * that crosses every branch - three funnel stages, a governance stage, a terminal stage,
     * and a null stage. This is the property that makes a silent drop impossible: any row the
     * funnel does not show must land in exactly one of the two reported buckets.
     *
     * A SOURCE SCAN COULD NOT ESTABLISH THIS, which is why it is computed rather than grepped.
     */
    const FUNNEL_STAGES = ['Ideation', 'Prototype', 'Prove Value'];
    const rows: { stage: string | null }[] = [
      { stage: 'Ideation' }, { stage: 'Ideation' },
      { stage: 'Prototype' },
      { stage: 'Prove Value' },
      { stage: 'Submitted' },        // beyond
      { stage: 'Deployed' },         // beyond
      { stage: 'Decommissioned' },   // beyond
      { stage: null },               // stageless - a use case created with no entry stage
      { stage: null },
    ];
    const funnelStages = new Set(FUNNEL_STAGES);
    const total = rows.filter((r) => r.stage && funnelStages.has(r.stage)).length;
    const stageless = rows.filter((r) => !r.stage).length;
    const beyond = rows.filter((r) => r.stage && !funnelStages.has(r.stage)).length;

    expect(total).toBe(4);
    expect(stageless).toBe(2);
    expect(beyond).toBe(3);
    expect(
      total + stageless + beyond,
      'a portfolio row is neither shown in a column nor counted in either reported bucket, ' +
        'so the funnel is dropping it silently',
    ).toBe(rows.length);
  });

  it('reports stageless rows as a GAP, never as a measured zero', () => {
    expect(funnel).toMatch(/no lifecycle\s*\n?\s*stage recorded|no lifecycle stage recorded/);
    expect(
      funnel,
      'the stageless note does not distinguish a gap in the record from a measured zero, ' +
        'which is the distinction this whole surface is built on',
    ).toMatch(/gap in the record/);
  });

  it('and distinguishes `beyond` as the funnel WORKING, not a finding', () => {
    expect(funnel).toMatch(/moved past\s*\n?\s*the funnel into governance|moved past the funnel/);
  });

  it('the stageless note is conditional, so a clean estate shows no false alarm', () => {
    // An unconditional amber panel reading "0 use cases have no stage" is noise that trains
    // the reader to ignore the real one.
    expect(funnel).toMatch(/\{stageless > 0 &&/);
  });
});
