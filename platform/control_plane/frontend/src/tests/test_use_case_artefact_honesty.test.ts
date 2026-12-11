/**
 * Honesty gates for the use-case governance ARTEFACT panel.
 *
 * The claim this surface makes is the easiest one in the module to make falsely: a green
 * tick beside "Threat model" reads as "this control is in place", when what the store holds
 * may be a document NAME somebody typed. Every property below defends the distance between
 * those two.
 *
 * ── GATE STYLE, AND THE TWO WAYS A GATE HERE HAS DIED BEFORE ─────────────────────────────
 * Text assertions over component source, which is this module's established style (see
 * `test_use_case_tier_evidence_honesty` and `test_use_case_portfolio_honesty`). Two recorded
 * failure modes shape how they are written:
 *
 *   1. A POSITIVE assertion over RAW source is satisfied by the comment that describes the
 *      line - `toContain('apply: true')` once passed over a call mutated to `apply: false`,
 *      because the docblock said "the only call that passes `apply: true`". So every
 *      positive assertion here runs over `codeOnly(...)`.
 *   2. A PRESENCE assertion is satisfied by a SIBLING occurrence of the same string. So the
 *      gates below COUNT the matches or assert the whole construct, never a fragment a
 *      neighbour also holds.
 *
 * And for a claim that lives in a COMMENT the only assertion that can fail is an ORDER
 * comparison: `codeOnly` strips comments, so a `not.toContain` over it can never go red.
 *
 * ── THE FIELD NAMES ARE DERIVED FROM THE PYTHON MODEL, NOT FROM A HAND-KEPT LIST ─────────
 * The Approvals list in this same module shipped with every row blank: the client declared
 * `requirement_id` / `requirement` / `unmeasurable_reason` while the server sent `id` /
 * `name` / `reason`. TypeScript could not catch it, because both sides are hand-written and
 * each agreed with itself.
 *
 * So the expected field sets here are PARSED OUT OF
 * `backend/src/models/govern_use_case_artefacts.py` at test time and compared as exact sets.
 * That is an independent population on both sides - a rename on either one goes red, and
 * neither side can be made to agree with a stale transcription of the other. The same device
 * `test_govern_rbac_ui_gating` uses to pin `ROLE` against the Python enum.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync, existsSync } from 'fs';
import { join } from 'path';

/** Strips block and line comments, so a positive assertion cannot be met by prose. */
function codeOnly(src: string): string {
  return src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
}

/** How many times `needle` occurs. Counting is the defence a `toContain` cannot give. */
function count(hay: string, needle: string): number {
  return hay.split(needle).length - 1;
}

const DIR = join(__dirname, '..', 'components', 'govern', 'portfolio');
const raw = (f: string) => readFileSync(join(DIR, f), 'utf8');

const ART_RAW = raw('UseCaseArtefactPanel.tsx');
const DETAIL_RAW = raw('UseCaseDetail.tsx');
const ART = codeOnly(ART_RAW);
const DETAIL = codeOnly(DETAIL_RAW);

/**
 * `ART` with every run of whitespace collapsed to one space.
 *
 * REQUIRED FOR ANY ASSERTION ABOUT RENDERED PROSE, and its absence cost this file a
 * false red on the first run. JSX text wraps at the print width, so the sentence
 *
 *   "...is not the same as none, and nothing is
 *    shown in its place."
 *
 * contains a newline and two runs of indentation in the middle, and a `toContain` on the
 * phrase matches nothing. The failure reads as a missing disclaimer when the disclaimer is
 * right there - which is the worst kind of gate failure, because the obvious fix is to
 * weaken the assertion.
 *
 * Use `ART` for CODE constructs (where the exact spelling is the property) and `ART_TEXT`
 * for sentences a user reads.
 */
const ART_TEXT = ART.replace(/\s+/g, ' ');

const CLIENT_RAW = readFileSync(join(__dirname, '..', 'api', 'client.ts'), 'utf8');
const CLIENT = codeOnly(CLIENT_RAW);

/**
 * The backend model module. Read rather than imported, because vitest cannot execute
 * Python - so the population is the source text, parsed.
 *
 * ASSERTED TO EXIST SEPARATELY. A wrong relative path would make every field-set assertion
 * below throw, which is at least loud; but a path that resolved to a DIFFERENT file would
 * make them vacuous. `existsSync` plus a content probe pins both.
 */
const PY_MODEL_PATH = join(
  __dirname, '..', '..', '..', 'backend', 'src', 'models', 'govern_use_case_artefacts.py',
);

/**
 * The 4-space-indented annotated attributes of one pydantic class, in declaration order.
 *
 * The field NAME is always on the first line of a declaration even when `Field(...)` wraps
 * over five, so a line-anchored match is sufficient and does not need to balance brackets.
 * Class-level attributes are indented exactly four; anything inside a method is eight or
 * more, so method locals cannot be mistaken for fields.
 */
function pydanticFields(src: string, className: string): string[] {
  const start = src.indexOf(`class ${className}(BaseModel):`);
  if (start < 0) throw new Error(`no pydantic class ${className}`);
  const rest = src.slice(start);
  const nextClass = rest.slice(1).search(/\nclass \w+/);
  const body = nextClass < 0 ? rest : rest.slice(0, nextClass + 1);
  return [...body.matchAll(/^ {4}(\w+)\s*:\s*(?!=)/gm)]
    .map((m) => m[1])
    .filter((name) => name !== 'model_config');
}

/** The declared field names of one exported TS interface, in declaration order. */
function interfaceFields(src: string, name: string): string[] {
  const start = src.indexOf(`export interface ${name} {`);
  if (start < 0) throw new Error(`no exported interface ${name} in client.ts`);
  const end = src.indexOf('\n}', start);
  if (end < 0) throw new Error(`unterminated interface ${name}`);
  const body = codeOnly(src.slice(start, end));
  return [...body.matchAll(/^\s{2}(\w+)\??:/gm)].map((m) => m[1]);
}

/**
 * A JSX element's OPENING TAG, from `<` to the matching `>` or `/>`, brace-aware.
 *
 * ── WHY A NAIVE `indexOf('>')` IS WRONG, AND IT ACCUSED FOUR INNOCENT CONTROLS ───────────
 * The first version of the gate below sliced to the first `>` after the tag name. Every
 * control here carries `onChange={e => ...}`, and the `>` of the ARROW closes the slice four
 * attributes early - so `disabled={!gate.allowed || submitting}` fell outside the text being
 * searched and four correctly-gated controls (both selects, the textarea and the reference
 * input) were reported as ungated.
 *
 * That is this repo's recorded "a gate accused 10 files with 0 defects" shape, and it matters
 * because the obvious response to a four-way failure is to assume the component is wrong. It
 * was the parser. A `>` inside a JSX expression container is not a tag terminator, so the
 * scan tracks `{}` depth and only accepts a terminator at depth zero.
 */
function openingTag(src: string, at: number): string {
  let depth = 0;
  for (let i = at; i < src.length; i += 1) {
    const ch = src[i];
    if (ch === '{') depth += 1;
    else if (ch === '}') depth -= 1;
    else if (depth === 0 && ch === '>') return src.slice(at, i + 1);
  }
  throw new Error(`unterminated JSX opening tag at ${at}`);
}

/** The `{ ... }` body of a top-level `const NAME ... = { ... }` object literal. */
function objectLiteral(src: string, name: string): string {
  const start = src.indexOf(`const ${name}`);
  if (start < 0) throw new Error(`no const ${name}`);
  const open = src.indexOf('= {', start);
  if (open < 0) throw new Error(`no assignment literal for ${name}`);
  const end = src.indexOf('\n}', open);
  if (end < 0) throw new Error(`unterminated literal ${name}`);
  return src.slice(open + 2, end);
}

// ═════════════════════════════════════════════════════════════════════════════════════════
// The wire contract: the client's field names ARE the server's field names
// ═════════════════════════════════════════════════════════════════════════════════════════

describe('the client declares the field names the server actually sends', () => {
  it('the backend model module is where this test thinks it is', () => {
    // NON-VACUITY ON THE DERIVATION. A path that resolved to the wrong file, or to nothing,
    // would make every exact-set assertion below throw or pass for the wrong reason - and a
    // scan that cannot find its population is this repo's single most repeated gate defect.
    expect(existsSync(PY_MODEL_PATH), `backend model not found at ${PY_MODEL_PATH}`).toBe(true);
    const py = readFileSync(PY_MODEL_PATH, 'utf8');
    expect(py).toContain('class ArtefactRecord(BaseModel):');
    expect(py).toContain('class ArtefactSignal(BaseModel):');
    expect(py.length).toBeGreaterThan(10_000);
  });

  it('the parser finds real fields and would notice losing them', () => {
    const py = readFileSync(PY_MODEL_PATH, 'utf8');
    // A parser returning [] satisfies every `toEqual` against another [].
    expect(pydanticFields(py, 'ArtefactRecord').length).toBeGreaterThan(10);
    expect(pydanticFields(py, 'ArtefactSignal').length).toBeGreaterThan(8);
    // And it must not leak a neighbouring class's fields through the slice.
    expect(pydanticFields(py, 'ArtefactRecord')).not.toContain('verdict');
    expect(pydanticFields(py, 'ArtefactSignal')).not.toContain('artefact_id');
    expect(() => pydanticFields(py, 'NotAClassAtAll')).toThrow();
  });

  it.each([
    ['ArtefactRecord', 'ArtefactRecord'],
    ['ArtefactSignal', 'ArtefactSignal'],
    ['UseCaseArtefactsResponse', 'UseCaseArtefactsResponse'],
    ['ArtefactKindSpec', 'ArtefactKindSpec'],
    ['ArtefactTaxonomyResponse', 'ArtefactTaxonomyResponse'],
  ])('%s matches the pydantic model exactly', (tsName, pyName) => {
    const py = readFileSync(PY_MODEL_PATH, 'utf8');
    // EXACT SETS, not supersets. A `toContain`-style check would pass over a client that
    // declared `artefactId` beside `artefact_id` - which is how a list renders blank while
    // every type-check stays green.
    expect(new Set(interfaceFields(CLIENT_RAW, tsName))).toEqual(
      new Set(pydanticFields(py, pyName)),
    );
  });

  it('the request interface is the pydantic one MINUS `actor`, and nothing else', () => {
    /*
     * THE ONE ASYMMETRY, ASSERTED AS AN ASYMMETRY RATHER THAN EXEMPTED.
     *
     * The first draft of this test demanded exact equality on the request model too, and it
     * went red on `actor` - which is correct behaviour the client must NOT send: the route
     * overwrites it with `audit_actor(request, x_user_email)` whenever that resolves to a
     * real principal, and a client-supplied actor on an audited evidence record is a
     * client-supplied audit trail. The body field exists only so the dev-auth path still
     * carries an attributable actor.
     *
     * So the property is "the difference is exactly {actor}" - in BOTH directions. A field
     * the server has and the client lacks for any other reason fails here, and so does a
     * field the client invents. Writing it as `delete expected.actor` would have let a
     * second omission through unnoticed.
     */
    const py = readFileSync(PY_MODEL_PATH, 'utf8');
    const server = new Set(pydanticFields(py, 'ArtefactRecordRequest'));
    const clientSide = new Set(interfaceFields(CLIENT_RAW, 'ArtefactRecordRequest'));
    expect(server.size).toBeGreaterThan(5);
    const onlyServer = [...server].filter((f) => !clientSide.has(f));
    const onlyClient = [...clientSide].filter((f) => !server.has(f));
    expect(onlyServer).toEqual(['actor']);
    expect(onlyClient).toEqual([]);
    // And the client really does not send it anywhere.
    expect(count(ART, 'actor:')).toBe(0);
  });

  it('the request interface declares NONE of the six server-derived fields', () => {
    /*
     * THE ANNOTATION IS THE GUARD, so the guard has to be absent of the right things.
     * `evidence_strength` would let a caller promote their own assertion to HELD;
     * `content_sha256` is the `getRandomValues` defect with extra steps; `recorded_at` is a
     * caller-supplied audit trail; `artefact_id` and `supersedes` are the chain's identity.
     * The server refuses all of them by name - and if the interface declared one, a call
     * site could send it and get a 422 at runtime instead of a compile error.
     */
    const fields = interfaceFields(CLIENT_RAW, 'ArtefactRecordRequest');
    for (const derived of [
      'artefact_id', 'content_sha256', 'evidence_strength',
      'recorded_at', 'recorded_by', 'supersedes',
    ]) {
      expect(fields, `the request interface declares ${derived}`).not.toContain(derived);
    }
    /*
     * EXACT MEMBERSHIP, not a subset, which is why `lens_reference` had to be added here
     * deliberately on 2026-11-30 rather than being absorbed silently. That is the pin
     * working: a new caller-supplied field shows up as a RED test and a line in a diff, so
     * somebody has to assert it is caller-supplied rather than server-derived. Had this been
     * `expect(fields).toContain(...)` per name, the field would have arrived unreviewed.
     *
     * `lens_reference` is correctly on this side of the line: it records WHERE the lens the
     * artefact was produced under is published, which only the caller knows. It carries no
     * weight the server grants - unlike `evidence_strength`, which the store derives from
     * `reference_kind` precisely so a caller cannot promote their own assertion to HELD.
     */
    expect(new Set(fields)).toEqual(new Set([
      'kind', 'title', 'reference_kind', 'reference', 'content',
      'author', 'reviewed_by', 'method', 'lens_reference', 'notes',
    ]));
  });

  it('the three unions match the server enums exactly', () => {
    const py = readFileSync(PY_MODEL_PATH, 'utf8');
    const pyEnum = (name: string) => {
      const start = py.indexOf(`class ${name}(str, Enum):`);
      expect(start, `no enum ${name}`).toBeGreaterThan(-1);
      const rest = py.slice(start);
      const nextClass = rest.slice(1).search(/\nclass \w+/);
      const body = nextClass < 0 ? rest : rest.slice(0, nextClass + 1);
      return new Set([...body.matchAll(/^ {4}\w+\s*=\s*"([a-z-]+)"/gm)].map((m) => m[1]));
    };
    const tsUnion = (name: string) => {
      const start = CLIENT.indexOf(`export type ${name} =`);
      expect(start, `no type ${name}`).toBeGreaterThan(-1);
      const body = CLIENT.slice(start, CLIENT.indexOf(';', start));
      return new Set([...body.matchAll(/'([a-z-]+)'/g)].map((m) => m[1]));
    };
    expect(tsUnion('ArtefactKind')).toEqual(pyEnum('ArtefactKind'));
    expect(tsUnion('ArtefactReferenceKind')).toEqual(pyEnum('ReferenceKind'));
    expect(tsUnion('ArtefactEvidenceStrength')).toEqual(pyEnum('EvidenceStrength'));
    expect(tsUnion('ArtefactVerdict')).toEqual(pyEnum('ArtefactVerdict'));
    // The unions are non-empty, so the comparison is not two empty sets agreeing.
    expect(tsUnion('ArtefactKind').size).toBe(4);
    expect(tsUnion('ArtefactVerdict').size).toBe(3);
  });
});

// ═════════════════════════════════════════════════════════════════════════════════════════
// A record is not the artefact, and the screen says so where the tick is
// ═════════════════════════════════════════════════════════════════════════════════════════

describe('the panel never renders a record as a verified control', () => {
  it('renders both the claim and the disclaimer, from the server, on every signal row', () => {
    // BOTH, and COUNTED. A `toContain('claim')` would be satisfied by the type import.
    expect(count(ART, '{signal.claim}')).toBe(1);
    expect(count(ART, '{signal.does_not_claim}')).toBe(1);
  });

  it('the disclaimer is NOT hidden behind the expander', () => {
    /*
     * ORDER, because the property is positional. `does_not_claim` must be rendered in the
     * row body, before `<RecordDetail>` - which is the component holding the `{open && …}`
     * block. A disclaimer behind a collapse defeats the point of having one: the reader sees
     * the tick and never opens the panel.
     */
    const disclaimerAt = ART.indexOf('{signal.does_not_claim}');
    const detailAt = ART.indexOf('<RecordDetail');
    expect(disclaimerAt).toBeGreaterThan(-1);
    expect(detailAt).toBeGreaterThan(-1);
    expect(disclaimerAt).toBeLessThan(detailAt);
    // And it is not inside any `open &&` guard in the row itself.
    const rowStart = ART.indexOf('function SignalRow');
    const rowEnd = ART.indexOf('function RecordDetail');
    const row = ART.slice(rowStart, rowEnd);
    expect(row).toContain('{signal.does_not_claim}');
    expect(count(row, 'open &&')).toBe(0);
  });

  it('the kinds and their disclaimers are FETCHED, never written here', () => {
    /*
     * A component that paraphrases a disclaimer is a component free to paraphrase it away.
     * So the panel holds NO artefact-kind literal and NO kind label: the select options and
     * the per-kind disclaimers both come off `/artefacts/kinds`.
     *
     * The failure this prevents is the one `GET /stages` was built against, where six files
     * redeclared one axis at three different lengths - and here the drift would be in the
     * sentence that stops a tick reading as a pass.
     */
    for (const literal of [
      "'threat-model'", "'architecture'", "'dependency-map'", "'drift-baseline'",
      'Threat model', 'Architecture document', 'Dependency map', 'Drift baseline',
    ]) {
      expect(count(ART, literal), `the panel hard-codes ${literal}`).toBe(0);
    }
    expect(ART).toContain('spec.what_a_record_does_not_prove');
    expect(ART).toContain('spec.what_a_record_proves');
    expect(ART).toContain('(kinds ?? []).map');
  });

  it('the requirement chip labels the quote as the SOURCE platform check, not a lost signal', () => {
    /*
     * RE-POINTED 2026-11-25, AND THE LABEL WAS THE DEFECT, NOT THE FIELD NAME.
     * `gate_blocker_quote` quoted the requirement's `unmeasurable_reason`, so the tooltip
     * said "Why this had no signal before this store existed". REQ-10/11/12/27 are WIRED to
     * this store now, the gate table records no reason for any of them, and the field was
     * renamed to `gate_source_defect_quote` and re-pointed at `source_defect` - what the
     * SOURCE platform checked instead. A rename alone would have left a true sentence
     * labelling the wrong content, which is the drift this module is shaped against.
     *
     * All four over `codeOnly`, never raw source: a docblock mentioning either name cannot
     * satisfy the positives, and the negatives are about what RENDERS, so a future comment
     * quoting the label it superseded must not turn this red.
     */
    expect(ART).toContain('spec.gate_source_defect_quote');
    expect(ART).toContain('What the platform this requirement was ported from checked instead');
    expect(count(ART, 'gate_blocker_quote')).toBe(0);
    expect(count(ART, 'Why this had no signal before this store existed')).toBe(0);
  });

  it('a missing taxonomy offers no kinds rather than falling back to a hard-coded four', () => {
    // The honest degrade. A local fallback list would be a second axis that can drift, and
    // it would also smuggle the four labels back into this file.
    expect(ART).toContain('kinds === null');
    expect(ART_RAW).toContain('deliberately not hard-coded here');
  });

  it('a declared reviewer or method is never promoted to evidence strength', () => {
    // `evidence_strength` is read off the signal and nowhere computed in this file, so no
    // local rule can upgrade a record because somebody typed a reviewer's name.
    expect(count(ART, 'signal.evidence_strength')).toBeGreaterThan(0);
    expect(count(ART, "= 'held'")).toBe(0);
    expect(count(ART, "evidence_strength =")).toBe(0);
    // And a blank reviewer reads as not recorded, NOT as unreviewed.
    expect(ART).toContain('not the same as unreviewed');
  });
});

// ═════════════════════════════════════════════════════════════════════════════════════════
// Three verdicts, and `unknown` is not a failure
// ═════════════════════════════════════════════════════════════════════════════════════════

describe('the three verdicts are three different things on screen', () => {
  it('the tone map is total over the verdict union and cannot be widened', () => {
    const body = objectLiteral(ART, 'VERDICT_TONE');
    const keys = [...body.matchAll(/^ {2}(\w+):\s*\{/gm)].map((m) => m[1]);
    expect(new Set(keys)).toEqual(new Set(['recorded', 'absent', 'unknown']));
    expect(keys.length).toBe(3);
    /*
     * `as const satisfies Record<…>` is what makes the map TOTAL - a fourth verdict does not
     * compile until somebody decides how it reads. A plain `Record<string, …>` annotation
     * WIDENS the keys and the property silently stops holding, which this repo has proven by
     * mutation on `CORE_MODULES`.
     */
    expect(ART).toContain("} as const satisfies Record<ArtefactSignal['verdict'], unknown>");
  });

  it('unknown does not borrow absent’s warning icon', () => {
    /*
     * THE WHOLE POINT, IN ONE PROPERTY. Drawing an unreadable store in the same visual
     * language as a missing threat model is the conflation the three-valued verdict exists
     * to stop: `absent` is work somebody has to do, `unknown` is an outage. Asserted as
     * VALUES and as distinctness, so swapping the icon goes red either way.
     */
    const body = objectLiteral(ART, 'VERDICT_TONE');
    const icons = [...body.matchAll(/icon:\s*'([a-z-]+)'/g)].map((m) => m[1]);
    expect(icons.length).toBe(3);
    expect(new Set(icons).size).toBe(3);
    expect(icons).toEqual(['check-circle', 'exclamation-triangle', 'information-circle']);
  });

  it('the unknown count carries its own explanation on screen', () => {
    expect(ART).toContain('artefacts.unknown > 0');
    expect(ART).toContain('must not be read as a control failure');
    expect(ART).toContain('UNMEASURABLE until the store answers');
  });

  it('the counts are rendered with their denominator', () => {
    // "2 recorded" cannot be read as progress. "2 of 4" can.
    expect(ART).toContain('{artefacts.recorded} of {artefacts.kind_count} recorded');
  });

  it('a failed read states UNKNOWN rather than rendering a zero state', () => {
    /*
     * `live` IS ABOUT THE READ, NOT THE ROWS, and a badge beside a zero does not stop the
     * zero asserting a fact. So the error arm renders no signal rows at all and says the
     * answer is unknown - the same discipline `UseCaseDetail` applies to a failed registry
     * read, where the risk score is withheld rather than badged.
     */
    expect(ART).toContain('error || !artefacts');
    // Over `ART_TEXT`, because these are sentences a user reads and JSX wraps them.
    expect(ART_TEXT).toContain('is UNKNOWN');
    expect(ART_TEXT).toContain('not the same as none');
    expect(ART_TEXT).toContain('nothing is shown in its place');
  });

  it('the live badge is rendered and is fed the response, not a literal', () => {
    expect(count(ART, '<LiveDataBadge')).toBe(1);
    expect(ART).toContain('live={artefacts.live}');
    expect(count(ART, 'live={true}')).toBe(0);
  });
});

// ═════════════════════════════════════════════════════════════════════════════════════════
// The digest: a real hash making a narrow claim
// ═════════════════════════════════════════════════════════════════════════════════════════

describe('the content digest claims exactly what it can', () => {
  it('no random value is ever presented as a hash', () => {
    /*
     * THE SCAR. A `crypto.getRandomValues()` was published under the label "Integrity Hash
     * (SHA-256)" with the claim "this document is tamper-evident". It authenticated nothing.
     *
     * OVER `codeOnly`, NOT OVER RAW SOURCE, and the first draft got this backwards and went
     * red: the panel's own docblock NAMES `crypto.getRandomValues()` as the defect it is
     * defending against, so a raw-source `count(...) === 0` fails a file for correctly
     * recording its history - and CLAUDE.md requires that a correction be able to quote what
     * it supersedes. The property that matters is that no such CALL exists, which is a claim
     * about code. The framing of the raw mention is gated separately below.
     */
    expect(count(ART, 'getRandomValues')).toBe(0);
    expect(count(ART, 'Math.random')).toBe(0);
    // Non-vacuity: the stripped source is still a real file, so `=== 0` means something.
    expect(ART.length).toBeGreaterThan(5_000);
    // The digest is never computed on the client at all - it comes off the record.
    expect(count(ART, 'sha256(')).toBe(0);
    expect(ART).toContain('{record.content_sha256}');
  });

  it('the label is "content digest" and never "integrity hash"', () => {
    expect(count(ART, 'Integrity Hash')).toBe(0);
    expect(count(ART, 'Integrity hash')).toBe(0);
    expect(ART).toContain('Content SHA-256:');
  });

  it('the tooltip states the restriction, and the phrase it supersedes is framed', () => {
    expect(ART).toContain('NOT tamper-evidence');
    expect(ART).toContain('same unsigned record');
    expect(ART).toContain('recomputable by any reader');
    /*
     * ORDER, which is the only assertion that can fail for a claim living in a comment -
     * `codeOnly` strips comments, so a `not.toContain` over it can never go red, and the
     * raw-source form is red for quoting what it supersedes, which a good correction must do.
     */
    const stale = 'this document is tamper-evident';
    const occurrences = [...ART_RAW.matchAll(/this document is tamper-evident/g)]
      .map((m) => m.index as number);
    // EVERY occurrence is checked in a LOCAL WINDOW, not just the first in whole-file order.
    // A framing sentence thousands of characters earlier does not stop a bare restatement
    // reading as this component's own claim.
    expect(occurrences.length).toBe(1);
    for (const at of occurrences) {
      const before = ART_RAW.slice(Math.max(0, at - 400), at);
      expect(
        /This repo published|THE SCAR|THE TITLE IS THE CLAIM/.test(before),
        `the occurrence of "${stale}" at offset ${at} has no framing in the 400 characters before it`,
      ).toBe(true);
    }
  });

  it('only a held record can carry a digest on screen', () => {
    // A digest beside a URL invites the reader to believe the document was hashed.
    expect(ART).toContain('{record.content_sha256 && (');
  });
});

// ═════════════════════════════════════════════════════════════════════════════════════════
// The write: role-gated, append-only, and nothing derived is sent
// ═════════════════════════════════════════════════════════════════════════════════════════

describe('the recording control is gated and honest', () => {
  it('the caller’s role is read and the gate requires OPERATOR', () => {
    /*
     * The backend requires OPERATOR, so offering the control to a VIEWER buys them a 403
     * instead of an answer. `roleGate` keeps `role-unknown` distinct from `insufficient`: a
     * failed identity read is NOT read-only permission, and defaulting unknown to VIEWER
     * would tell an admin they lack a role they hold.
     */
    expect(ART).toContain("import { useCallerRole } from '../useCallerRole'");
    expect(ART).toContain("roleGate(roleLevel, 'OPERATOR', 'Recording a governance artefact')");
    expect(count(ART, "'ADMIN'")).toBe(0);
    expect(count(ART, "'VIEWER'")).toBe(0);
  });

  it('EVERY interactive control in the form carries the gate, derived not counted', () => {
    /*
     * ══════════════════════════════════════════════════════════════════════════════════════
     * THE ONLY MUTATION THAT SURVIVED THE FIRST SWEEP, AND THE FIX IS AN ACCOUNTING IDENTITY
     * ══════════════════════════════════════════════════════════════════════════════════════
     * This assertion was `count(ART, '!gate.allowed') >= 9`. The form carries ELEVEN
     * occurrences, so deleting `disabled={!gate.allowed || submitting}` from the author input
     * left ten and the test stayed GREEN - an operator-only form whose fields a read-only
     * user can fill in before discovering they cannot submit. A `>=` threshold on a
     * population larger than the threshold is this repo's recorded "fixture that does not
     * cross the branch", and it is exactly what a mutation sweep exists to find.
     *
     * So the population is DERIVED from the file: every `<input`, `<select`, `<textarea` and
     * `<button` inside the form component, each checked individually. Adding a twelfth
     * control without the gate fails on the day it is added, which a count can never do -
     * a count has to be edited in step with the code, and whoever forgets the gate forgets
     * the count too.
     */
    const start = ART.indexOf('function ArtefactRecordingForm');
    expect(start, 'the form component was renamed').toBeGreaterThan(-1);
    const form = ART.slice(start);

    const controls = [...form.matchAll(/<(input|select|textarea|button)\b/g)];
    // NON-VACUITY: a regex that matched nothing would satisfy the loop below trivially.
    expect(controls.length, `parsed ${controls.length} controls`).toBeGreaterThanOrEqual(10);

    const ungated: string[] = [];
    for (const m of controls) {
      const at = m.index as number;
      ungated.push(...(openingTag(form, at).includes('disabled={!gate.allowed')
        ? []
        : [`${m[1]} at +${at}: ${openingTag(form, at).slice(0, 90).replace(/\s+/g, ' ')}`]));
    }
    expect(ungated, 'controls with no gate on their `disabled`').toEqual([]);

    // The submit button additionally refuses an incomplete form, and the reason is on screen
    // BEFORE the click rather than arriving as a 403 after it.
    expect(ART).toContain('disabled={!gate.allowed || submitting || !complete}');
    expect(ART).toContain('{gate.reason}');
  });

  it('the request body is annotated, so a derived field is a compile error', () => {
    expect(ART).toContain('const body: ArtefactRecordRequest = {');
    for (const derived of [
      'evidence_strength:', 'content_sha256:', 'recorded_at:', 'artefact_id:', 'supersedes:',
    ]) {
      expect(count(ART, derived), `the form sends ${derived}`).toBe(0);
    }
  });

  it('exactly one of reference and content is sent', () => {
    // The server refuses both and refuses neither. Mirroring it here means the operator gets
    // a field-level error rather than a 422 about a combination they cannot see.
    expect(ART).toContain('...(inline ? { content } : { reference: reference.trim() })');
  });

  it('the panel issues no delete, put or patch for an artefact', () => {
    // The append-only claim, at the client. There is no route to call and no control to
    // offer; asserting it here means a future edit cannot add one without a red test.
    expect(count(ART, 'client.delete')).toBe(0);
    expect(count(ART, 'client.put')).toBe(0);
    expect(count(ART, 'client.patch')).toBe(0);
    for (const verb of ['deleteArtefact', 'updateArtefact', 'retractArtefact']) {
      expect(count(CLIENT, verb), `client.ts exposes ${verb}`).toBe(0);
    }
  });

  it('a supersession is reported as keeping the old record, not replacing it', () => {
    expect(ART).toContain('superseded_count > 0');
    expect(ART).toContain('The previous record is kept, not replaced');
    expect(ART).toContain('never edited or deleted');
  });

  it('a non-durable write says so on the success message', () => {
    // A record held only in this process is REAL and NOT DURABLE. Reporting only the first
    // half is how an operator believes they have filed evidence.
    expect(ART).toContain("res.source === 'memory'");
    expect(ART).toContain('NOT PERSISTED');
    expect(ART).toContain('not durable evidence');
  });

  it('the form states what recording will and will not prove before the click', () => {
    const provesAt = ART.indexOf('spec.what_a_record_proves');
    const buttonAt = ART.indexOf("{submitting ? 'Recording…' : 'Record artefact'}");
    expect(provesAt).toBeGreaterThan(-1);
    expect(buttonAt).toBeGreaterThan(-1);
    expect(provesAt).toBeLessThan(buttonAt);
  });
});

// ═════════════════════════════════════════════════════════════════════════════════════════
// The client methods, and the mount
// ═════════════════════════════════════════════════════════════════════════════════════════

describe('the client exposes the three endpoints and the panel is mounted', () => {
  it('the three client methods exist and hit the real paths', () => {
    expect(CLIENT).toContain('"/api/v1/govern/use-case-portfolio/artefacts/kinds"');
    expect(CLIENT).toContain('`/api/v1/govern/use-case-portfolio/${useCaseId}/artefacts`');
    // The WRITE uses the generic form. A census matching a bare `client.post(` misses
    // `client.post<T>(` and hid 52 of 157 write-call sites in this file, so the generic
    // spelling is the one that is pinned.
    expect(CLIENT).toContain('client.post<UseCaseArtefactsResponse>(');
    expect(count(CLIENT, 'artefactKinds: async')).toBe(1);
    expect(count(CLIENT, 'artefacts: async')).toBe(1);
    expect(count(CLIENT, 'recordArtefact: async')).toBe(1);
  });

  it('UseCaseDetail imports and renders the panel exactly once', () => {
    /*
     * THE PROPERTY THE WHOLE STORE DEPENDS ON. A field with no frontend path that sets it is
     * never populated by the product. That rule is why this mount is gated, and the
     * correction below does not weaken it.
     *
     * THE EXAMPLE CHANGED ON 2026-11-29. This comment read: "`BusinessCase.scope_use_case_id`
     * is validated, has a backend writer, and no screen sets it - which is why REQ-05 is
     * unmeasurable today". That field now HAS a frontend writer, landed in `65470b9a`
     * (`components/business_cases/BusinessCaseDrawer.tsx` sends the anchor on create and on
     * update, omitting the key when nothing was chosen), and measured live after it landed
     * there are 7 business cases with exactly 1 attributed. So REQ-05 is no longer
     * unmeasurable for want of a writer, and the same correction was written into the
     * docblocks of the two components this `it()` asserts over. The superseded sentence is
     * quoted rather than dropped because it is the one a later reader restates.
     *
     * This is the only screen that writes the artefact store, so a mount that silently
     * disappears strands four more requirements. Note the consequence CHANGED on 2026-11-25:
     * REQ-10/11/12/27 now READ the store, and `_eval_artefact` maps a readable-but-empty
     * store to UNMET, not unmeasurable - so losing the writer would publish four permanent
     * measured absences rather than four honest "no signal" rows, which is worse.
     */
    expect(DETAIL).toContain("import UseCaseArtefactPanel from './UseCaseArtefactPanel';");
    expect(DETAIL).toContain('<UseCaseArtefactPanel useCaseId={useCaseId} />');
    expect(count(DETAIL, '<UseCaseArtefactPanel')).toBe(1);
  });

  it('it sits between the control posture and the evidence package', () => {
    // Posture and artefacts are the operator's questions; the evidence package is the
    // auditor's rollup and belongs last. Order, over `codeOnly`, so a comment mentioning a
    // panel cannot satisfy it.
    const posture = DETAIL.indexOf('<UseCaseControlPosturePanel');
    const artefact = DETAIL.indexOf('<UseCaseArtefactPanel');
    const evidence = DETAIL.indexOf('<UseCaseEvidencePanel');
    expect(posture).toBeGreaterThan(-1);
    expect(artefact).toBeGreaterThan(-1);
    expect(evidence).toBeGreaterThan(-1);
    expect(posture).toBeLessThan(artefact);
    expect(artefact).toBeLessThan(evidence);
  });

  it('the panel never reaches the 213-second dependency surface', () => {
    // `/govern/model-dependencies` is ~213s cold and its MODEL scope WAS the recorded reason
    // REQ-12 had no use-case-scoped signal. REQ-12 reads this store as of 2026-11-25, so the
    // gate table records no reason for it any more - the restraint is unchanged, because the
    // model surface still answers the wrong question and a detail page is an arrival path.
    expect(count(ART, 'modelDependencies')).toBe(0);
    expect(count(ART, 'model-dependencies')).toBe(0);
    expect(count(ART_RAW, '213')).toBeGreaterThan(0); // the restraint is stated
  });
});
