/**
 * The guardrail spot check bills on every click, so its gates are not cosmetic.
 *
 * `POST /govern/audit/check-guardrail` calls `bedrock-runtime:ApplyGuardrail` for real.
 * Three side effects, and the middle one is the surprising one:
 *   1. charged per call
 *   2. emits guardrail CloudWatch telemetry, so it MOVES the intervention counts the
 *      Prompt Governance page reports as fleet activity
 *   3. writes an audit event on intervention
 * There is no dry run — calling the guardrail IS the measurement — so every guard below
 * exists to stop a call that was certain to be wasted or refused.
 *
 * THE VERDICT FUNCTION IS THE ONE THAT MATTERS. It reads AWS's own `action` string and
 * returns `unknown` for anything it does not recognise. The tempting shortcut is to
 * trust the server-derived `intervened` boolean — which is false both when the guardrail
 * passed the text AND when AWS returned something nobody parsed. Reporting the second as
 * a clean pass is the same defect as a 0 standing in for an unread metric.
 */

import { describe, expect, it } from 'vitest';

import type { AwsGuardrailCheckResult } from '../api/client';
import {
  canRunCheck,
  checkVerdict,
  checkableTemplates,
} from '../components/govern/GuardrailSpotCheck';

const tpl = (id: string, guardrailId: string | null) =>
  ({ template_id: id, name: id, guardrail_id: guardrailId });

function result(over: Partial<AwsGuardrailCheckResult> = {}): AwsGuardrailCheckResult {
  return {
    action: 'NONE',
    intervened: false,
    assessments: [],
    outputs: [],
    guardrail_id: 'gr-1',
    guardrail_version: '1',
    ...over,
  };
}

describe('checkableTemplates excludes anything the endpoint would refuse', () => {
  it('keeps only templates with a published guardrail', () => {
    const out = checkableTemplates([tpl('a', 'gr-1'), tpl('b', null), tpl('c', 'gr-2')]);
    expect(out.map(t => t.template_id)).toEqual(['a', 'c']);
  });

  it('excludes a template whose guardrail_id is absent entirely', () => {
    // The endpoint answers 503 for these. Offering one spends a round trip to be told
    // something already known locally.
    expect(checkableTemplates([{ template_id: 'a', name: 'a' }])).toEqual([]);
  });

  it('excludes a template with an empty-string guardrail id', () => {
    expect(checkableTemplates([tpl('a', '')])).toEqual([]);
  });

  it('excludes a row with no template_id, which could not be sent anyway', () => {
    expect(checkableTemplates([{ template_id: '', name: 'x', guardrail_id: 'gr-1' }])).toEqual([]);
  });

  it('returns empty for null or undefined rather than throwing', () => {
    expect(checkableTemplates(null)).toEqual([]);
    expect(checkableTemplates(undefined)).toEqual([]);
  });
});

describe('canRunCheck refuses a call that would be wasted', () => {
  it('allows a real template and real text', () => {
    expect(canRunCheck('t1', 'hello', false)).toBe(true);
  });

  it('refuses while a check is already running', () => {
    // Double-click protection matters more than usual: each click is billed.
    expect(canRunCheck('t1', 'hello', true)).toBe(false);
  });

  it('refuses with no template selected', () => {
    expect(canRunCheck('', 'hello', false)).toBe(false);
    expect(canRunCheck(null, 'hello', false)).toBe(false);
  });

  it('refuses WHITESPACE-ONLY text', () => {
    // The endpoint enforces min_length=1 on a string that may be all spaces, so `!!text`
    // would send a billed call that comes back 422.
    expect(canRunCheck('t1', '   ', false)).toBe(false);
    expect(canRunCheck('t1', '\n\t ', false)).toBe(false);
  });

  it('refuses empty or missing text', () => {
    expect(canRunCheck('t1', '', false)).toBe(false);
    expect(canRunCheck('t1', null, false)).toBe(false);
    expect(canRunCheck('t1', undefined, false)).toBe(false);
  });

  it('allows text that has content around whitespace', () => {
    expect(canRunCheck('t1', '  real text  ', false)).toBe(true);
  });
});

describe('checkVerdict reads AWS and never guesses', () => {
  it('reports an intervention', () => {
    expect(checkVerdict(result({ action: 'GUARDRAIL_INTERVENED', intervened: true }))).toBe('intervened');
  });

  it('reports a pass only on an explicit NONE', () => {
    expect(checkVerdict(result({ action: 'NONE' }))).toBe('passed');
  });

  it('reports UNKNOWN for an action it does not recognise', () => {
    // THE regression. `intervened` is false here, so trusting that boolean would render
    // a clean pass for a response nobody parsed.
    const r = result({ action: 'SOMETHING_NEW', intervened: false });
    expect(checkVerdict(r)).toBe('unknown');
    expect(checkVerdict(r)).not.toBe('passed');
  });

  it('reports unknown for a missing or empty action', () => {
    expect(checkVerdict(result({ action: '' }))).toBe('unknown');
  });

  it('reports unknown for no result at all', () => {
    expect(checkVerdict(null)).toBe('unknown');
  });

  it('does not infer the verdict from the intervened flag', () => {
    // A payload whose flag and action disagree must follow the ACTION, which is AWS's
    // own field; `intervened` is derived from it server-side.
    expect(checkVerdict(result({ action: 'NONE', intervened: true }))).toBe('passed');
    expect(checkVerdict(result({ action: 'GUARDRAIL_INTERVENED', intervened: false }))).toBe('intervened');
  });
});
