/**
 * Gates for the latent invoke-capability surface.
 *
 * The derive functions are tested over VALUES; the panel is tested over its source, because
 * there is no jsdom in this project. Every assertion below crosses a boundary the code
 * branches on — the failure modes here are all silent wrong answers rather than errors:
 *
 *   * a dead read rendering a table of role names (a fabricated security finding);
 *   * a `floor` bound from the sibling deny-plan surface rendering as a ceiling, which
 *     points at the opposite remedy;
 *   * a figure rendering `0` when the field is null;
 *   * the window dropping off a figure, so "has not invoked" reads as "never invoked".
 */

import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import type { AwsLatentCapabilityResponse, AwsLatentPrincipal } from '../api/client';
import {
  NOT_MEASURED,
  WINDOW_OPTIONS,
  boundClaim,
  counts,
  limits,
  mayRenderRows,
  rowGroups,
  verdictClaim,
  windowClaim,
} from '../components/govern/enforce/latentCapabilityDerive';
import { codeOnly, openingTags } from './sourceText';

const GOVERN = join(__dirname, '..', 'components', 'govern');
const read = (...p: string[]) => codeOnly(readFileSync(join(GOVERN, ...p), 'utf8'));

const PANEL = read('enforce', 'LatentInvokeCapabilityPanel.tsx');
const PANEL_RAW = readFileSync(join(GOVERN, 'enforce', 'LatentInvokeCapabilityPanel.tsx'), 'utf8');
const DERIVE = read('enforce', 'latentCapabilityDerive.ts');
const MODEL_MGMT_RAW = readFileSync(join(GOVERN, 'ModelManagement.tsx'), 'utf8');
const CLIENT = codeOnly(readFileSync(join(__dirname, '..', 'api', 'client.ts'), 'utf8'));

function principal(over: Partial<AwsLatentPrincipal> = {}): AwsLatentPrincipal {
  return {
    role_name: 'idle-role',
    grant_sources: ['BedrockInvoke'],
    absent_from_window_hours: 168,
    inference_note: 'Holds the grant and does not appear in the 168h invocation window.',
    never_deny_reason: null,
    ...over,
  };
}

function response(over: Partial<AwsLatentCapabilityResponse> = {}): AwsLatentCapabilityResponse {
  return {
    bound: 'ceiling',
    verdict: 'unmet',
    unmeasurable_kind: null,
    verdict_reason: '2 role(s) hold an Allow covering bedrock:InvokeModel',
    requirement: 'Every IAM role holding an Allow that covers `bedrock:InvokeModel` exercised it inside the stated window.',
    ceiling_argument: 'This set is a CEILING on latent capability',
    window: {
      hours: 168,
      start: '2026-11-24T00:00:00Z',
      end: '2026-12-01T00:00:00Z',
      max_hours: 720,
      data_available_from: '2026-11-18T16:24:00Z',
      effective_hours: 168,
      window_exceeds_data: false,
      note: 'Figures are relative to a 168h trailing window, which sits inside the log group lifetime.',
    },
    latent_count: 2,
    latent_principals: [principal(), principal({ role_name: 'idle-two' })],
    permitted_count: 3,
    exercised_count: 1,
    roles_read: 40,
    callers_in_window: 1,
    invoking_roles_not_permitted: [],
    undecided_principals: [],
    permitted_truncated: false,
    actual_truncated: false,
    coverage_limits: ['REGION ASYMMETRY. ...'],
    live: true,
    source: 'iam:GetAccountAuthorizationDetails + CloudWatch Logs Insights',
    note: null,
    method: 'DIFFERENCE of two reads, not a union.',
    ...over,
  };
}

describe('the bound is published, never inferred', () => {
  it('names a ceiling as a ceiling and says an empty one is proof', () => {
    const c = boundClaim(response());
    expect(c.kind).toBe('ceiling');
    expect(c.headline).toContain('CEILING');
    expect(c.headline).toContain('empty list is proof');
  });

  it('a `floor` from the sibling deny-plan surface is UNRECOGNISED, not rendered as a ceiling', () => {
    // The hazard is a copy-paste between two surfaces whose bounds are opposite. A floor
    // and a ceiling imply opposite remedies, so guessing is worse than refusing.
    const c = boundClaim(response({ bound: 'floor' as never }));
    expect(c.kind).toBe('unrecognised');
    expect(c.headline).toContain('floor');
    expect(c.headline).toContain('opposite remedies');
  });

  it('an unmeasurable bound says the set is neither empty nor everything', () => {
    const c = boundClaim(response({ bound: 'unmeasurable' }));
    expect(c.kind).toBe('unmeasurable');
    expect(c.headline).toContain('not empty');
    expect(c.headline).toContain('not everything');
  });
});

describe('verdict', () => {
  it('met reads as a pass over the window, not as "no latent capability"', () => {
    const v = verdictClaim(response({ verdict: 'met', latent_count: 0, latent_principals: [] }));
    expect(v.tone).toBe('ok');
    expect(v.label).toContain('in the window');
  });

  it('unmeasurable carries the KIND so the remedy is identifiable', () => {
    const v = verdictClaim(
      response({ verdict: 'unmeasurable', unmeasurable_kind: 'read-failed' }),
    );
    expect(v.tone).toBe('unknown');
    expect(v.label).toContain('read-failed');
  });

  it('the reason is the backend argument, not a local restatement', () => {
    const v = verdictClaim(response({ verdict_reason: 'a very specific measured reason' }));
    expect(v.reason).toBe('a very specific measured reason');
  });
});

describe('`live` is about the READ, not the rows', () => {
  it('a measured zero renders as 0 and an unreadable store renders as not measured', () => {
    const measured = counts(response({ live: true, latent_count: 0, permitted_count: 0, exercised_count: 0 }));
    expect(measured.latent).toBe('0');
    const dead = counts(
      response({ live: false, latent_count: null, permitted_count: null, exercised_count: null, roles_read: null, callers_in_window: null }),
    );
    expect(dead.latent).toBe(NOT_MEASURED);
    expect(dead.permitted).toBe(NOT_MEASURED);
    expect(dead.exercised).toBe(NOT_MEASURED);
    expect(dead.rolesRead).toBe(NOT_MEASURED);
    expect(dead.callers).toBe(NOT_MEASURED);
  });

  it('a non-null count under live=false is STILL withheld', () => {
    // The dangerous shape: a half-populated response from a failed composite read. The
    // gate is on the READ, so a stale number cannot slip through on its own non-nullness.
    const c = counts(response({ live: false, latent_count: 7 }));
    expect(c.latent).toBe(NOT_MEASURED);
  });

  it('the accounting identity is checked rather than displayed blindly', () => {
    expect(counts(response()).reconciles).toBe(true);
    expect(counts(response({ latent_count: 99 })).reconciles).toBe(false);
    expect(counts(response({ live: false, exercised_count: null })).reconciles).toBeNull();
  });
});

describe('the window travels with the figures', () => {
  it('a window wider than the log group is the WORST tone and says how much evidence exists', () => {
    const w = windowClaim(
      response({
        window: { ...response().window, hours: 720, effective_hours: 312, window_exceeds_data: true },
      }),
    );
    expect(w.tone).toBe('bad');
    expect(w.label).toContain('720h requested');
    expect(w.label).toContain('312h of evidence');
  });

  it('an unknown log-group start is unknown, not treated as "the window fits"', () => {
    const w = windowClaim(
      response({
        window: { ...response().window, data_available_from: null, effective_hours: null, window_exceeds_data: null },
      }),
    );
    expect(w.tone).toBe('unknown');
    expect(w.dataStart).toBe(NOT_MEASURED);
  });

  it('a window inside the data is the ok tone and names the data start', () => {
    const w = windowClaim(response());
    expect(w.tone).toBe('ok');
    expect(w.dataStart).toBe('2026-11-18T16:24:00Z');
  });

  it('the note is rendered VERBATIM from the backend rather than rebuilt', () => {
    const note = 'a sentence only the backend could have written, naming 2026-11-18';
    expect(windowClaim(response({ window: { ...response().window, note } })).note).toBe(note);
  });

  it('every offered window is within the maximum the backend serves', () => {
    for (const o of WINDOW_OPTIONS) expect(o.hours).toBeLessThanOrEqual(response().window.max_hours);
  });
});

describe('rows', () => {
  it('never-revoke roles are SET ASIDE, not filtered out of the discovery', () => {
    const g = rowGroups(
      response({
        latent_principals: [
          principal({ role_name: 'customer-role' }),
          principal({ role_name: 'AVAGovernModelEval', never_deny_reason: 'self-sealing' }),
        ],
      }),
    );
    expect(g.reviewable.map(p => p.role_name)).toEqual(['customer-role']);
    expect(g.neverRevoke.map(p => p.role_name)).toEqual(['AVAGovernModelEval']);
  });

  it('a dead read yields NO rows even if the payload carried some', () => {
    const g = rowGroups(response({ live: false }));
    expect(g.reviewable).toEqual([]);
    expect(g.neverRevoke).toEqual([]);
  });
});

describe('mayRenderRows is the guard against a fabricated finding', () => {
  it('permits a table only on a live, recognised-ceiling, counted read', () => {
    expect(mayRenderRows(response())).toBe(true);
  });

  it.each([
    ['a dead read', { live: false }],
    ['an unmeasurable bound', { bound: 'unmeasurable' as const }],
    ['an unrecognised bound', { bound: 'floor' as never }],
    ['a null count', { latent_count: null }],
  ])('refuses a table on %s', (_name, over) => {
    expect(mayRenderRows(response(over as Partial<AwsLatentCapabilityResponse>))).toBe(false);
  });
});

describe('limits are rendered verbatim and in the order measured', () => {
  it('passes the backend list through unchanged', () => {
    const l = ['worst first', 'then the permanent one'];
    expect(limits(response({ coverage_limits: l }))).toEqual(l);
  });
});

describe('the panel source', () => {
  it('renders zero paragraph tags', () => {
    // The module-wide prose-density gate derives its population from ModelManagement's
    // import closure, so this file is enrolled the moment it is mounted.
    expect(openingTags(PANEL, 'p')).toHaveLength(0);
  });

  it('uses the platform card class and the Icon component, never an emoji', () => {
    expect(PANEL).toContain('bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60');
    expect(PANEL).toContain("import { Icon, type IconName } from '../icons'");
    // eslint-disable-next-line no-control-regex
    expect(/[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/u.test(PANEL_RAW)).toBe(false);
  });

  it('does not fetch on mount', () => {
    // Asserted over CODE, so the docblock explaining the property cannot satisfy it. The
    // read pays a paginated IAM enumeration plus a Logs Insights query billed per GB.
    expect(PANEL).not.toContain('useEffect');
    expect(PANEL).toContain('governLatentCapabilityApi');
    expect(PANEL).toContain('onClick={() => run(selected)}');
  });

  it('has NO act: no write call and no revoke control', () => {
    expect(PANEL).not.toContain('.post(');
    expect(PANEL).not.toContain('client.post');
    expect(PANEL).not.toMatch(/revoke(Grant|Policy|Permission)/);
  });

  it('gates the row table on the derive guard rather than on truthiness of the array', () => {
    expect(PANEL).toContain('derived.showRows');
    expect(PANEL).toContain('mayRenderRows');
  });

  it('reads the window the BACKEND applied, never the local selection, for its figures', () => {
    // `stale` compares them so the control can say it is out of date; the figures must come
    // from `result.window`, or the panel can label a 24h answer as a 720h one.
    expect(PANEL).toContain('result.window.hours !== selected');
    expect(PANEL).toContain('{result?.window.hours}h answer');
  });

  it('is mounted by ModelManagement, lazily, inside a Suspense boundary', () => {
    expect(MODEL_MGMT_RAW).toContain(
      "const LatentInvokeCapabilityPanel = lazy(() => import('./enforce/LatentInvokeCapabilityPanel'));",
    );
    expect(MODEL_MGMT_RAW).toContain('<LatentInvokeCapabilityPanel />');
    // The mount must be BELOW the deny plan: the floor-bounded plan is the control that
    // works, and leading with the ceiling-bounded difference would put the weaker evidence
    // first. Asserted on ORDER, which is the only way to pin a layout decision in source.
    expect(MODEL_MGMT_RAW.indexOf('<ModelDenyPlanPanel />')).toBeLessThan(
      MODEL_MGMT_RAW.indexOf('<LatentInvokeCapabilityPanel />'),
    );
  });
});

describe('the client contract', () => {
  it('declares the bound union WITHOUT a floor member', () => {
    expect(CLIENT).toContain("export type LatentSetBound = 'ceiling' | 'unmeasurable';");
    expect(CLIENT).not.toContain("LatentSetBound = 'ceiling' | 'floor'");
  });

  it('types every count as nullable, so a null cannot be read as a zero', () => {
    for (const f of [
      'latent_count: number | null;',
      'permitted_count: number | null;',
      'exercised_count: number | null;',
      'roles_read: number | null;',
      'callers_in_window: number | null;',
    ]) {
      expect(CLIENT).toContain(f);
    }
  });

  it('exposes exactly one method, a GET, and no write', () => {
    const body = CLIENT.slice(CLIENT.indexOf('export const governLatentCapabilityApi'));
    const obj = body.slice(0, body.indexOf('\n};'));
    expect(obj).toContain('client.get<AwsLatentCapabilityResponse>');
    expect(obj).not.toContain('client.post');
    expect(obj.match(/async \(/g) ?? []).toHaveLength(1);
  });

  it('carries the log-group start date, which is the field that reveals a recreated group', () => {
    expect(CLIENT).toContain('data_available_from: string | null;');
    expect(CLIENT).toContain('window_exceeds_data: boolean | null;');
  });
});

describe('the derive module makes the decisions', () => {
  it('holds the tone map and the not-measured token, so the panel branches on neither', () => {
    expect(DERIVE).toContain('export const TONE_CLASS');
    expect(DERIVE).toContain("export const NOT_MEASURED = 'not measured'");
    // A dash reads as a zero to most people. Pinned because "—" is the tempting shorthand.
    expect(NOT_MEASURED).not.toBe('—');
  });
});
