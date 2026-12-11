/**
 * THE AWS-SIDE SIGNALS MUST BE REQUESTABLE FROM THE PRODUCT, and until 2026-11-29 they
 * were not.
 *
 * THE DEFECT, stated plainly because the shape is worth recognising again. Four of the gate
 * engine's signal loaders are gated on `include_live_signals` - the `ava:use-case-id` agent
 * join, the per-agent guardrail configuration read, CloudTrail, and the Build posture. The
 * route defaults that query parameter to `false`. And neither `useCasePortfolioApi.readiness`
 * nor `portfolioReadiness` ACCEPTED the parameter at all, so every call the product made
 * arrived with it false.
 *
 * The consequence is the part that matters: those requirements reported
 * `unmeasurable: not-requested` on **100% of UI traffic**, permanently, and **no amount of
 * tagging real AWS resources could have changed a single verdict on the screen**. The
 * capability was complete end to end in the backend and nothing in the product could ask for
 * it. That is strictly worse than a missing feature, because the backend's own tests passed
 * and the surface rendered an honest-looking "not measurable".
 *
 * WHY THIS IS A SOURCE-SCANNING TEST rather than a render test. The property is about what
 * the client SENDS and what the component does when the operator asks. A render test would
 * need a mounted tree and a mocked axios to prove the same thing less directly, and this
 * module's convention is to pin wire shape by reading the client. The limits are stated: a
 * regex cannot prove the request is well-formed at runtime, only that the parameter is
 * plumbed. It is a FLOOR, and saying so is the point.
 *
 * WHAT THIS DELIBERATELY DOES NOT ASSERT: that the default stays false. That is asserted
 * SEPARATELY and positively below, because flipping the default is the tempting "fix" and it
 * would be the wrong one - the fleet fan-out behind the tag join is 38-66s cold, and this
 * repo records an incident where a page firing 75 concurrent requests killed the
 * single-worker backend. The right design is an explicit operator action, which is what
 * shipped.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

const CLIENT = join(process.cwd(), 'src', 'api', 'client.ts');
const PANEL = join(
  process.cwd(), 'src', 'components', 'govern', 'portfolio', 'UseCaseApprovals.tsx',
);

const clientSrc = readFileSync(CLIENT, 'utf8');
const panelSrc = readFileSync(PANEL, 'utf8');

/** Comments stripped, so no assertion is satisfied by the prose describing the code -
 *  this file's own docblocks name every string it requires. */
function codeOnly(src: string): string {
  return src
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .split('\n')
    .map((l) => l.replace(/\/\/.*$/, ''))
    .join('\n');
}

const clientCode = codeOnly(clientSrc);
const panelCode = codeOnly(panelSrc);

describe('the readiness reads accept a live-signals parameter', () => {
  it('both client methods take it', () => {
    // NOT a substring check on the name alone: the parameter has to be in the SIGNATURE,
    // which is what makes it callable. A mention in a type or a comment would satisfy a
    // looser pattern and prove nothing.
    expect(clientCode).toMatch(/readiness:\s*async\s*\(\s*useCaseId:\s*string,\s*includeLiveSignals\s*=\s*false\s*\)/);
    expect(clientCode).toMatch(/portfolioReadiness:\s*async\s*\(\s*includeLiveSignals\s*=\s*false\s*\)/);
  });

  it('and each one actually SENDS it, which is a different claim', () => {
    // A parameter ACCEPTED AND DROPPED is the exact defect this file exists for, one level
    // in from the original - the signature would satisfy the test above while the request
    // still went out without the flag.
    //
    // ASSERTED PER METHOD, AND THE FIRST VERSION WAS NOT. It counted sends and required
    // `>= 2`, which a mutation deleting one of the three sends SURVIVED - the loose bound
    // this repo's own notes call out, where a hand-kept minimum passes while a real site
    // silently loses its guard. Found by mutating this file; the fix is to locate the send
    // inside each method's own body rather than anywhere in the module.
    for (const method of ['portfolioReadiness', 'readiness', 'evidence']) {
      // The method body: from its name to the next top-level `},` at the same indent.
      const body = clientCode.match(
        new RegExp(`${method}:\\s*async[\\s\\S]*?\\n  \\},`),
      )?.[0];
      expect(body, `could not locate the body of ${method} in client.ts`).toBeTruthy();
      expect(
        body,
        `${method} accepts includeLiveSignals and never sends it - the request goes out ` +
          `without the flag, which is the original defect with a signature on top`,
      ).toContain('include_live_signals: includeLiveSignals');
    }
  });

  it('the default is FALSE on every reader that takes it, and that is deliberate', () => {
    // Asserted POSITIVELY. Flipping these to true is the tempting fix and the wrong one:
    // the fleet fan-out is 38-66s cold and lands on an arrival path. If someone ever wants
    // it on by default, this assertion should make them argue for it in a diff.
    expect(clientCode).not.toMatch(/includeLiveSignals\s*=\s*true/);

    // THREE, and the third one corrected this test rather than the other way round. The
    // first version pinned 2 - `readiness` and `portfolioReadiness`, the two I had just
    // added - and it failed, because `evidence` ALREADY took the parameter before any of
    // this work. That is worth recording: the live-signals plumbing was not uniformly
    // missing, it was missing on exactly the two readers the readiness surface uses, which
    // is why the gap was easy to miss by grepping for the identifier and finding hits.
    //
    // Pinned BY NAME as well as by count, because a bare count tells the next reader
    // nothing about which readers are supposed to be here.
    const defaults = clientCode.match(/includeLiveSignals\s*=\s*false/g) ?? [];
    expect(defaults.length).toBe(3);
    for (const method of ['portfolioReadiness', 'readiness', 'evidence']) {
      expect(
        clientCode,
        `${method} should accept includeLiveSignals with a false default`,
      ).toMatch(new RegExp(`${method}:\\s*async\\s*\\([^)]*includeLiveSignals\\s*=\\s*false`));
    }
  });
});

describe('the panel gives an operator a way to ask', () => {
  it('holds the toggle state and passes it to the read', () => {
    expect(panelCode).toMatch(/useState\(false\)/);
    // The READ must receive it. Without this the toggle is a decoration that changes
    // nothing - which is how the original defect would reappear with a control on screen.
    expect(panelCode).toMatch(/readiness\(\s*ucId\s*,\s*liveSignals\s*\)/);
  });

  it('renders a real control bound to the toggle', () => {
    expect(panelCode).toMatch(/type="checkbox"/);
    expect(panelCode).toMatch(/checked=\{liveSignals\}/);
    expect(panelCode).toMatch(/onChange=\{toggleLiveSignals\}/);
  });

  it('DISCARDS cached reports when the toggle flips, or the screen lies about itself', () => {
    // THE HONESTY HALF, and the one most likely to be "optimised" away by someone who reads
    // it as a cache-invalidation nicety. A report fetched with the flag off carries
    // `not-requested`. Keeping it after the operator asks for live signals renders
    // "not requested" on a screen whose own control says the reads WERE requested - a
    // surface asserting something false about its own provenance.
    expect(panelCode).toMatch(/setLiveSignals\(v\s*=>\s*!v\)/);
    expect(panelCode).toMatch(/setDetail\(\{\}\)/);
  });

  it('re-fetches on expand after a toggle, because the flag is in the deps', () => {
    // A `useCallback` closing over a stale `liveSignals` would send the old value forever.
    expect(panelCode).toMatch(/\[detail,\s*expanded,\s*liveSignals\]/);
  });
});

describe('not-requested is distinguished from no-signal for a human', () => {
  /**
   * The kinds are NOT five shades of one thing. Two are actionable by the person reading the
   * screen and three are not, and the raw wire token rendered in parentheses made them look
   * identical. An operator who cannot tell `not-requested` from `no-signal` reads both as
   * "this product cannot do it" - which is the most expensive way for this module to be
   * wrong, because it is indistinguishable from an honest platform limit.
   */
  it('every kind the wire can send has a human sentence', () => {
    // The population is the UNION TYPE IN THE CLIENT, not a hand-kept list here - so a new
    // kind added to the wire fails this test rather than silently rendering bare.
    const union = clientSrc.match(/'no-signal'[^;]*?'unscored-defaults'/s)?.[0] ?? '';
    expect(union, 'could not locate the UnmeasurableKind union in client.ts').not.toBe('');
    const kinds = [...union.matchAll(/'([a-z-]+)'/g)].map((m) => m[1]);
    expect(kinds.length).toBeGreaterThanOrEqual(4);
    for (const k of kinds) {
      expect(
        panelCode,
        `the wire can send unmeasurable_kind '${k}' and the panel has no sentence for it, so ` +
          `it renders as a bare token indistinguishable from every other kind`,
      ).toContain(`'${k}':`);
    }
  });

  it('UNMEASURABLE_KIND is TOTAL over UnmeasurableKind, so nothing reaches the fallback', () => {
    // DERIVED FROM THE PYTHON ENUM, which replaces the cardinality pin this used to be.
    //
    // It previously hand-listed eleven strings, with a comment arguing that no independent
    // population existed in the frontend and that an exact membership pin was therefore the
    // repo's prescribed fallback. The first half was true and the conclusion was wrong: the
    // population does exist, it is just not in the frontend. `UnmeasurableKind` is declared
    // in the backend model in this same repository, and a test runs on the HOST where that
    // file is present - the same reasoning the IAM drift test uses, where a RUNTIME read
    // would silently fail but a test-time read is sound.
    //
    // THE HOLE THE PIN COULD NOT CLOSE, stated in its own comment: it goes red if the map
    // SHRINKS and "cannot notice a TWELFTH kind added to the backend enum". That is the
    // direction that actually happens - five kinds were added across 2026-12-01 and
    // 2026-12-02 and every one rendered as the generic `?? 'Not measurable'` fallback beside
    // a raw wire token, which is the undifferentiated shrug this vocabulary exists to
    // replace. A twelfth would do it again. Deriving the population means the next addition
    // fails here instead of shipping.
    //
    // THE SCOPE OF THE PARSE IS LOAD-BEARING AND IS ASSERTED BELOW. The file declares more
    // than one str-Enum, so a whole-file match collects 14 values where this class holds 11.
    // A future author who drops the class slice would silently WIDEN the population and the
    // gate would stop discriminating, so the two counts are compared rather than trusted.
    const GATES_PY = join(
      process.cwd(), '..', 'backend', 'src', 'models', 'govern_use_case_gates.py',
    );
    let gatesPy = '';
    try {
      gatesPy = readFileSync(GATES_PY, 'utf8');
    } catch {
      // A FAILURE, never a skip. A skip here would retire the gate silently, which is the
      // recorded failure "a gate whose failure path is pytest.skip stops pinning". Run
      // vitest from platform/control_plane/frontend: this path is relative to that cwd, as
      // every other source-reading gate in this file already is.
      expect.fail(`cannot read the gate enum at ${GATES_PY} - run vitest from frontend/`);
    }
    const MEMBER = /^\s+[A-Z][A-Z0-9_]* = "([a-z0-9-]+)"/gm;
    const classAt = gatesPy.indexOf('class UnmeasurableKind(str, Enum):');
    expect(classAt, 'UnmeasurableKind no longer declared under that name').toBeGreaterThan(-1);
    const nextClass = gatesPy.indexOf('\nclass ', classAt + 1);
    expect(nextClass, 'no class after UnmeasurableKind - the slice would run to EOF')
      .toBeGreaterThan(classAt);
    const declared = [...gatesPy.slice(classAt, nextClass).matchAll(MEMBER)]
      .map((m) => m[1])
      .sort();
    // Extraction guards, both directions. A moved or reshaped enum must fail loudly here
    // rather than compare two empty sets and pass.
    expect(declared.length).toBeGreaterThan(8);
    const wholeFile = [...gatesPy.matchAll(MEMBER)].map((m) => m[1]);
    expect(wholeFile.length).toBeGreaterThan(declared.length);

    const start = panelCode.indexOf('const UNMEASURABLE_KIND');
    expect(start, 'UNMEASURABLE_KIND not found in the approvals panel').toBeGreaterThan(-1);
    const literal = panelCode.slice(start, panelCode.indexOf('\n};', start));
    const keys = [...literal.matchAll(/^\s{2}'([a-z-]+)':/gm)].map((m) => m[1]).sort();
    expect(keys).toEqual(declared);
  });

  it('not-declared blames the DECLARATION, never the store, and is not no-population', () => {
    // THE LOAD-BEARING SENTENCE ON THIS SURFACE. `read-failed` is the kind an engineer
    // triages first because it says a store is broken; it stood in for `not-declared` and
    // sent somebody to investigate the compliance-evidence store when the action was
    // "declare the frameworks on the use-case record". And collapsing `not-declared` into
    // `no-population` lets an unanswered question read as a COMPLETED assessment, which is
    // the source platform's defect recorded as "the absence of the mapping is read as the
    // absence of the obligation".
    const label = (k: string) => {
      const m = panelCode.match(new RegExp(`'${k}':\\s*'([^']*)'`));
      expect(m, `UNMEASURABLE_KIND['${k}'] must be a single-quoted string literal`).toBeTruthy();
      return m![1];
    };
    const declared = label('not-declared');
    expect(declared.toLowerCase()).toContain('the read succeeded');
    expect(declared.toLowerCase()).toMatch(/declare/);
    // It must not borrow either neighbour's sentence.
    expect(declared).not.toEqual(label('no-population'));
    expect(declared).not.toEqual(label('read-failed'));
    // And it must not sound like a broken read, which is the whole reason the kind exists.
    expect(declared.toLowerCase()).not.toMatch(/read failed|failed to read|could not be read/);

    // `not-durable` says the controls ARE satisfied. Reading it as a failure of the use
    // case inverts the finding: what is not durable is the place the evidence was written.
    const durable = label('not-durable');
    expect(durable.toLowerCase()).toMatch(/satisfied/);
    expect(durable.toLowerCase()).toMatch(/memory|re-read|restart/);
  });

  it('and the not-requested sentence POINTS AT THE REMEDY', () => {
    // The whole value of the distinction is that one of these is a click away. A sentence
    // that merely says "not requested" restates the token without helping.
    const line = panelCode.match(/'not-requested':\s*'([^']*)'/)?.[1] ?? '';
    expect(line.toLowerCase()).toContain('exists');
    expect(line.toLowerCase()).toMatch(/enable|toggle|measure/);
  });

  it('the map is consulted, not merely declared', () => {
    // A lookup table nothing reads is the defect it was written to fix, one level in.
    expect(panelCode).toMatch(/UNMEASURABLE_KIND\[/);
  });
});
