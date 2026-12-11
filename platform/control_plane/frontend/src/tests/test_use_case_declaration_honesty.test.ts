/**
 * The four governance declarations: the form must never turn "not declared" into a value.
 *
 * WHAT THIS GATES
 * ---------------
 * Four approval-gate requirements read these fields (REQ-03 model, REQ-04 deployment
 * regions, REQ-06 data classifications, REQ-08 regulatory frameworks). Each has THREE
 * states and the form is the only place they can be conflated:
 *
 *   nothing entered   -> NOT DECLARED. Omitted from the payload entirely.
 *   ['none-apply']    -> ASSESSED, and none apply. A decision somebody made.
 *   ['pii', ...]      -> DECLARED.
 *
 * An empty array is never sent for either of the first two. That is not tidiness: the gate
 * table records that the source platform's fair-lending test reads an absent framework
 * mapping as an absent obligation, so every unassessed use case passes it. A form that sent
 * `[]` for "nothing entered" would hand the server a value that LOOKS like an assessment.
 *
 * TWO KINDS OF ASSERTION, and the split follows this repo's recorded rule. Behaviour is
 * tested by CALLING the pure helpers, which is strictly stronger than scanning for them.
 * Only the claims that cannot be exercised without a renderer - "the vocabulary is fetched
 * and never hard-coded", "the PDF says Not declared rather than a dash" - are source scans,
 * and those run over `codeOnly(...)` so a comment describing the line cannot satisfy them.
 * Where a guard must exist in more than one place the matches are COUNTED, because one
 * `toContain` is satisfied by either copy.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { join } from 'path';
import {
  EMPTY_DECLARATIONS,
  declarationsFromRecord,
  parseRegions,
  toPayload,
  toggleTerm,
} from '../components/prioritization/GovernanceDeclarations';
import type { DeclarationState } from '../components/prioritization/GovernanceDeclarations';

function codeOnly(src: string): string {
  return src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
}

const DIR = join(__dirname, '..', 'components', 'prioritization');
const raw = (f: string) => readFileSync(join(DIR, f), 'utf8');

const DECLARATIONS_RAW = raw('GovernanceDeclarations.tsx');
const DECLARATIONS = codeOnly(DECLARATIONS_RAW);
const DRAWER = codeOnly(raw('UseCaseDrawer.tsx'));
const REPORT = codeOnly(raw('report.ts'));
const STORE = codeOnly(raw('store.ts'));

const NONE = 'none-apply';
const FIELDS = [
  'selected_model_id',
  'deployment_regions',
  'data_classifications',
  'regulatory_frameworks',
] as const;

// ---------------------------------------------------------------------------
// The payload: unset is OMITTED, never '' and never []
// ---------------------------------------------------------------------------

describe('an undeclared field is omitted from the payload, not sent empty', () => {
  it('the empty form sends no declaration keys at all', () => {
    const payload = toPayload(EMPTY_DECLARATIONS);
    // Asserted on the KEY SET, not with four `toBeUndefined()` calls. `not.toBe('x')` and
    // friends pass over an absent field in this vitest, so a key-set equality is the only
    // form that cannot be satisfied by a deletion.
    expect(Object.keys(payload)).toEqual([]);
  });

  it.each(FIELDS)('%s is never sent as an empty string or an empty array', (field) => {
    const payload = toPayload(EMPTY_DECLARATIONS) as Record<string, unknown>;
    expect(field in payload).toBe(false);
    expect(payload[field]).toBeUndefined();
  });

  it('whitespace-only input is undeclared, not a declaration of whitespace', () => {
    const state: DeclarationState = {
      selectedModelId: '   ',
      deploymentRegionsRaw: '  ,  ; \n ',
      dataClassifications: [],
      regulatoryFrameworks: [],
    };
    expect(Object.keys(toPayload(state))).toEqual([]);
  });

  it('a real declaration is sent, trimmed and parsed', () => {
    const state: DeclarationState = {
      selectedModelId: '  anthropic.claude-sonnet-4-5-20250929-v1:0 ',
      deploymentRegionsRaw: 'us-east-1, EU-WEST-1',
      dataClassifications: ['pii'],
      regulatoryFrameworks: ['eu-ai-act'],
    };
    expect(toPayload(state)).toEqual({
      selected_model_id: 'anthropic.claude-sonnet-4-5-20250929-v1:0',
      deployment_regions: ['us-east-1', 'eu-west-1'],
      data_classifications: ['pii'],
      regulatory_frameworks: ['eu-ai-act'],
    });
  });

  it('"assessed, none apply" is sent as itself and NEVER collapsed to undeclared', () => {
    const state: DeclarationState = {
      ...EMPTY_DECLARATIONS,
      dataClassifications: [NONE],
      regulatoryFrameworks: [NONE],
    };
    const payload = toPayload(state);
    expect(payload.data_classifications).toEqual([NONE]);
    expect(payload.regulatory_frameworks).toEqual([NONE]);
    // And it is distinguishable from the undeclared case by the key set alone.
    expect(Object.keys(payload).sort()).toEqual([
      'data_classifications',
      'regulatory_frameworks',
    ]);
  });
});

// ---------------------------------------------------------------------------
// The round trip through the form cannot change which of the three states a record is in
// ---------------------------------------------------------------------------

describe('a record survives a round trip through the form unchanged', () => {
  it('an undeclared record stays undeclared', () => {
    const state = declarationsFromRecord({
      selected_model_id: null,
      deployment_regions: null,
      data_classifications: null,
      regulatory_frameworks: null,
    });
    expect(state).toEqual(EMPTY_DECLARATIONS);
    expect(Object.keys(toPayload(state))).toEqual([]);
  });

  it('a record with no declaration keys at all stays undeclared', () => {
    // The shape of the 10 real rows written before these fields existed.
    expect(declarationsFromRecord({})).toEqual(EMPTY_DECLARATIONS);
    expect(declarationsFromRecord(null)).toEqual(EMPTY_DECLARATIONS);
    expect(declarationsFromRecord(undefined)).toEqual(EMPTY_DECLARATIONS);
  });

  it('an assessed-none record is still assessed-none after the trip', () => {
    const state = declarationsFromRecord({ regulatory_frameworks: [NONE] });
    expect(toPayload(state).regulatory_frameworks).toEqual([NONE]);
  });

  it('a declared record keeps every value', () => {
    const record = {
      selected_model_id: 'us.anthropic.claude-opus-4-8',
      deployment_regions: ['eu-west-1', 'us-east-1'],
      data_classifications: ['confidential', 'pii'],
      regulatory_frameworks: ['eu-ai-act', 'ecoa'],
    };
    expect(toPayload(declarationsFromRecord(record))).toEqual(record);
  });
});

// ---------------------------------------------------------------------------
// The exclusivity rule, mirrored from the server
// ---------------------------------------------------------------------------

describe('the "none apply" term is exclusive in both directions', () => {
  it('choosing it clears every other term', () => {
    expect(toggleTerm(['pii', 'confidential'], NONE, NONE)).toEqual([NONE]);
  });

  it('choosing any other term clears it', () => {
    expect(toggleTerm([NONE], 'pii', NONE)).toEqual(['pii']);
  });

  it('it can be switched off again, returning to UNDECLARED and not to a value', () => {
    expect(toggleTerm([NONE], NONE, NONE)).toEqual([]);
  });

  it('ordinary terms toggle independently of each other', () => {
    expect(toggleTerm(['pii'], 'confidential', NONE)).toEqual(['pii', 'confidential']);
    expect(toggleTerm(['pii', 'confidential'], 'pii', NONE)).toEqual(['confidential']);
  });

  it('the exclusive term is never duplicated', () => {
    expect(toggleTerm([NONE], 'pii', NONE).filter((t) => t === NONE)).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// Region parsing: separators yes, expansion no
// ---------------------------------------------------------------------------

describe('region parsing splits and lowercases but never expands', () => {
  it.each([
    ['us-east-1,eu-west-1', ['us-east-1', 'eu-west-1']],
    ['us-east-1 eu-west-1', ['us-east-1', 'eu-west-1']],
    ['us-east-1; eu-west-1', ['us-east-1', 'eu-west-1']],
    ['  US-EAST-1  ', ['us-east-1']],
    ['', []],
    ['   ', []],
    [',,,', []],
  ])('%j parses to %j', (input, expected) => {
    expect(parseRegions(input as string)).toEqual(expected);
  });

  it('an abbreviation is passed through for the server to refuse, not expanded', () => {
    // APS3 is ap-south-1, not ap-southeast-3. Expanding it client-side would read the
    // wrong region's resources downstream, so the token reaches the server unchanged and
    // is refused there.
    expect(parseRegions('APS3')).toEqual(['aps3']);
    expect(DECLARATIONS).not.toContain('ap-southeast-3');
  });
});

// ---------------------------------------------------------------------------
// Source claims that cannot be exercised without a renderer
// ---------------------------------------------------------------------------

describe('the vocabulary is fetched and never hard-coded in the client', () => {
  it('the component calls the vocabulary endpoint', () => {
    expect(DECLARATIONS).toContain('prioritizationApi');
    expect(DECLARATIONS).toContain('declarationVocabulary()');
  });

  it('no framework or classification term is baked into the component', () => {
    // A fallback list is the hand-maintained-copy defect: it would offer terms the server
    // refuses, or omit terms it accepts. `none-apply` is the ONE permitted literal, and it
    // is only a safety net for the fetch failing before `declared_none_term` arrives.
    for (const term of ['eu-ai-act', 'sr26-2', 'nist-ai-rmf', 'ecoa', 'pii', 'cardholder-data']) {
      expect(DECLARATIONS).not.toContain(`'${term}'`);
    }
    const noneLiterals = DECLARATIONS.match(/'none-apply'/g) ?? [];
    expect(noneLiterals).toHaveLength(1);
  });

  it('a failed vocabulary read disables the pickers instead of substituting a list', () => {
    expect(DECLARATIONS).toContain('vocabError');
    expect(DECLARATIONS).toContain('disabled={!vocab}');
    // Counted: BOTH pickers must be disabled, not just the first one.
    const disabled = DECLARATIONS.match(/disabled=\{!vocab\}/g) ?? [];
    expect(disabled).toHaveLength(2);
  });

  it('the null catalog_framework is rendered rather than hidden', () => {
    expect(DECLARATIONS).toContain('catalog_framework');
    expect(DECLARATIONS).toContain('muted={!opt.catalog_framework}');
  });
});

describe('every surface says "Not declared" rather than showing a plausible value', () => {
  it('the form marks all four fields as not declared when empty', () => {
    // Four NotDeclared sites: one per field. Counted, because a single `toContain` would
    // be satisfied by any one of them while three fields rendered nothing at all.
    const sites = DECLARATIONS.match(/<NotDeclared/g) ?? [];
    expect(sites).toHaveLength(4);
    expect(DECLARATIONS).toContain('Not declared');
  });

  it('the PDF report prints Not declared, not the dash it uses for empty fields', () => {
    const notDeclared = REPORT.match(/'Not declared'/g) ?? [];
    expect(notDeclared).toHaveLength(4);
    // The dash is what every OTHER field uses, and for a declaration it is ambiguous
    // between "empty" and "assessed, none apply". None of the four may use it.
    for (const field of FIELDS) {
      const index = REPORT.indexOf(field);
      expect(index).toBeGreaterThan(-1);
      const clause = REPORT.slice(index, index + 220);
      expect(clause).not.toContain("|| '—'");
    }
  });

  it('the offline store falls back to null for all four and to a default for none', () => {
    for (const field of FIELDS) {
      expect(STORE).toContain(`${field}: req.${field}`);
    }
    // `?? null` four times, and not one `?? ''` or `?? []` among them.
    const nulls = STORE.match(/\?\? null,/g) ?? [];
    expect(nulls.length).toBeGreaterThanOrEqual(4);
    const declarationBlock = STORE.slice(STORE.indexOf('selected_model_id: req.'));
    expect(declarationBlock).not.toContain("?? ''");
    expect(declarationBlock).not.toContain('?? []');
  });
});

describe('the drawer resets the declarations to absent, never to a default', () => {
  it('it seeds them from the record and from nothing else', () => {
    expect(DRAWER).toContain('declarationsFromRecord(initial ?? null)');
    // Two call sites: the initial state and the reset-on-open effect. Both must use the
    // helper, because a hand-written default on either is how a new use case would open
    // pre-declared.
    const seeds = DRAWER.match(/declarationsFromRecord\(/g) ?? [];
    expect(seeds).toHaveLength(2);
  });

  it('the submit path spreads the omit-when-unset payload', () => {
    expect(DRAWER).toContain('...declarationsToPayload(declarations)');
  });

  it('the PDF path passes null for an unset declaration, not a placeholder', () => {
    const block = DRAWER.slice(DRAWER.indexOf('selected_model_id:'));
    expect(block).toContain('|| null');
    expect(block).not.toContain("|| 'unknown'");
    expect(block).not.toContain("|| ''");
  });
});
