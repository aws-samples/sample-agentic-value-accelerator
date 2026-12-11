/**
 * Tests for the shared Bedrock model-id normalizer (components/govern/modelKey.ts).
 *
 * Two jobs here, and the second one is the point of the whole exercise:
 *
 *  1. Pin the reduction itself — every cross-region prefix (`global.` especially), a bare
 *     id, a full ARN, and a `:version` suffix.
 *  2. Assert the frontend and backend prefix lists are the SAME SET. Frontend and backend
 *     cannot share code, so there are two lists, and four backend copies silently losing
 *     `global.` is exactly the drift this consolidation was fixing. A test that only
 *     covered one side would have passed happily through that bug.
 *
 * No real AWS account id appears here; 123456789012 is the documentation placeholder.
 */

import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
  MODEL_ID_REGION_PREFIXES,
  bareModelId,
  modelJoinKey,
  stripProviderPrefix,
} from '../components/govern/modelKey';

const ACCOUNT = '123456789012';

describe('MODEL_ID_REGION_PREFIXES', () => {
  it('is the full Bedrock cross-region inference prefix set', () => {
    expect([...MODEL_ID_REGION_PREFIXES].sort()).toEqual(
      ['apac', 'eu', 'global', 'us', 'us-gov'].sort(),
    );
  });

  it('matches the backend list in core/model_id.py — neither side may drift', () => {
    // Resolved relative to THIS file, not to process.cwd(), so it does not depend on
    // where vitest was invoked from.
    // Deliberately NOT skipped when absent: this runs from a monorepo checkout where the
    // backend is always present, so a missing file means the layout moved and the parity
    // guarantee is gone — which must read as red, not as green.
    const backendModule = fileURLToPath(
      new URL('../../../backend/src/core/model_id.py', import.meta.url),
    );
    const source = readFileSync(backendModule, 'utf8');

    const decl = source.match(/MODEL_ID_REGION_PREFIXES[^=]*=\s*\(([^)]*)\)/);
    expect(
      decl,
      'could not find MODEL_ID_REGION_PREFIXES in backend/src/core/model_id.py',
    ).not.toBeNull();

    const backendPrefixes = [...decl![1].matchAll(/"([^"]+)"/g)].map(m => m[1]);
    expect(backendPrefixes.length).toBeGreaterThan(0);
    expect(backendPrefixes.slice().sort()).toEqual([...MODEL_ID_REGION_PREFIXES].sort());
  });
});

describe('bareModelId', () => {
  it('strips every cross-region inference prefix, global. included', () => {
    expect(bareModelId('us.anthropic.claude-opus-4-8')).toBe('anthropic.claude-opus-4-8');
    expect(bareModelId('eu.anthropic.claude-opus-4-8')).toBe('anthropic.claude-opus-4-8');
    expect(bareModelId('apac.anthropic.claude-opus-4-8')).toBe('anthropic.claude-opus-4-8');
    expect(bareModelId('us-gov.anthropic.claude-opus-4-8')).toBe('anthropic.claude-opus-4-8');
    // The regression: `global.` was handled here but NOT by four backend copies.
    expect(bareModelId('global.anthropic.claude-opus-4-8')).toBe('anthropic.claude-opus-4-8');
  });

  it('leaves a bare id with no prefix untouched', () => {
    expect(bareModelId('anthropic.claude-opus-4-8')).toBe('anthropic.claude-opus-4-8');
    expect(bareModelId('amazon.nova-pro-v1:0')).toBe('amazon.nova-pro-v1:0');
  });

  it('reduces a full ARN to its model id and drops the account id', () => {
    expect(
      bareModelId(`arn:aws:bedrock:us-east-1:${ACCOUNT}:inference-profile/us.amazon.nova-pro-v1:0`),
    ).toBe('amazon.nova-pro-v1:0');
    expect(
      bareModelId('arn:aws:bedrock:us-east-1::foundation-model/anthropic.claude-opus-4-8'),
    ).toBe('anthropic.claude-opus-4-8');
    expect(
      bareModelId(`arn:aws:bedrock:us-east-1:${ACCOUNT}:inference-profile/global.anthropic.claude-opus-4-8`),
    ).toBe('anthropic.claude-opus-4-8');
  });

  it('KEEPS the :version suffix', () => {
    // Splitting an ARN on its last ':' instead would leave the string "0" — which is what
    // two of the replaced backend copies did, so the version is pinned explicitly.
    expect(
      bareModelId('arn:aws:bedrock:us-east-1::foundation-model/amazon.titan-embed-text-v2:0'),
    ).toBe('amazon.titan-embed-text-v2:0');
    expect(bareModelId('us.amazon.nova-pro-v1:0')).toBe('amazon.nova-pro-v1:0');
  });

  it('collapses every regional, global and ARN form of one model to ONE id', () => {
    const forms = [
      'anthropic.claude-opus-4-8',
      'us.anthropic.claude-opus-4-8',
      'eu.anthropic.claude-opus-4-8',
      'global.anthropic.claude-opus-4-8',
      `arn:aws:bedrock:us-east-1:${ACCOUNT}:inference-profile/global.anthropic.claude-opus-4-8`,
    ];
    expect(new Set(forms.map(bareModelId)).size).toBe(1);
  });
});

describe('stripProviderPrefix', () => {
  it('drops providers whose name contains a digit (ai21)', () => {
    // `[a-z]+` could not do this, which is why ai21 models never joined to their cost row.
    expect(stripProviderPrefix('ai21.jamba-1-5-large-v1:0')).toBe('jamba-1-5-large-v1:0');
    expect(stripProviderPrefix('anthropic.claude-opus-4-8')).toBe('claude-opus-4-8');
  });

  it('leaves a display name alone (no provider segment)', () => {
    expect(stripProviderPrefix('Claude Opus 4.8')).toBe('Claude Opus 4.8');
  });
});

describe('modelJoinKey', () => {
  it('is the space-separated shape', () => {
    expect(modelJoinKey('anthropic.claude-opus-4-8')).toBe('claude opus 4 8');
  });

  it('gives one key for every prefix form, global. included', () => {
    const keys = [
      'anthropic.claude-opus-4-8',
      'us.anthropic.claude-opus-4-8',
      'eu.anthropic.claude-opus-4-8',
      'apac.anthropic.claude-opus-4-8',
      'us-gov.anthropic.claude-opus-4-8',
      'global.anthropic.claude-opus-4-8',
      `arn:aws:bedrock:us-east-1:${ACCOUNT}:inference-profile/global.anthropic.claude-opus-4-8`,
    ].map(modelJoinKey);
    expect(new Set(keys)).toEqual(new Set(['claude opus 4 8']));
  });

  it('bridges a CloudWatch model id to its Cost Explorer / catalog display name', () => {
    // These pairs are the join LiveModelInventory and TokenEconomics both depend on.
    const pairs: [string, string][] = [
      ['anthropic.claude-opus-4-5-20251101-v1:0', 'Claude Opus 4.5'],
      ['anthropic.claude-sonnet-4-5-20250929-v1:0', 'Claude Sonnet 4.5'],
      ['anthropic.claude-haiku-4-5-20251001-v1:0', 'Claude Haiku 4.5'],
      ['anthropic.claude-opus-4-8', 'Claude Opus 4.8'],
      ['anthropic.claude-sonnet-5', 'Claude Sonnet 5'],
      ['amazon.nova-pro-v1:0', 'Nova Pro'],
      ['amazon.nova-lite-v1:0', 'Nova Lite'],
      ['amazon.nova-micro-v1:0', 'Nova Micro'],
      ['anthropic.claude-3-5-sonnet-20241022-v2:0', 'Claude 3.5 Sonnet'],
      // The provider-regex fix: `[a-z]+` left "ai21 " on the front and this never matched.
      ['ai21.jamba-1-5-large-v1:0', 'Jamba 1.5 Large'],
    ];
    for (const [id, displayName] of pairs) {
      expect(modelJoinKey(id), `${id} should join to ${displayName}`).toBe(
        modelJoinKey(displayName),
      );
    }
  });

  it('every MODEL_COST_MAP pair now resolves without the map', () => {
    // MODEL_COST_MAP in TokenEconomics is documented as a SAFETY NET. That claim is only
    // true while the key function actually resolves its entries, so assert it rather than
    // trusting the comment. Kept in sync by hand with the eight entries there; a divergence
    // here is a prompt to re-read that map, not a failure of modelKey.
    const costMap: Record<string, string> = {
      'anthropic.claude-opus-4-5-20251101-v1:0': 'Claude Opus 4.5',
      'anthropic.claude-sonnet-4-5-20250929-v1:0': 'Claude Sonnet 4.5',
      'anthropic.claude-haiku-4-5-20251001-v1:0': 'Claude Haiku 4.5',
      'anthropic.claude-opus-4-8': 'Claude Opus 4.8',
      'anthropic.claude-sonnet-5': 'Claude Sonnet 5',
      'amazon.nova-pro-v1:0': 'Nova Pro',
      'amazon.nova-lite-v1:0': 'Nova Lite',
      'amazon.nova-micro-v1:0': 'Nova Micro',
    };
    for (const [id, name] of Object.entries(costMap)) {
      expect(modelJoinKey(id), `${id} -> ${name}`).toBe(modelJoinKey(name));
    }
  });

  it('strips an 8-digit datestamp but keeps version digits', () => {
    // The bug this guards: an unbounded `\d{6,}` ate "45" along with the datestamp, so
    // Haiku 4.5 collided with every other Haiku.
    expect(modelJoinKey('anthropic.claude-haiku-4-5-20251001-v1:0')).toBe('claude haiku 4 5');
    expect(modelJoinKey('anthropic.claude-3-sonnet-20240229-v1:0')).toBe('claude 3 sonnet');
  });

  it('keeps distinct models distinct', () => {
    const keys = [
      'anthropic.claude-opus-4-5-20251101-v1:0',
      'anthropic.claude-sonnet-4-5-20250929-v1:0',
      'anthropic.claude-haiku-4-5-20251001-v1:0',
      'anthropic.claude-opus-4-8',
      'amazon.nova-pro-v1:0',
      'amazon.nova-lite-v1:0',
      'amazon.nova-micro-v1:0',
    ].map(modelJoinKey);
    expect(new Set(keys).size).toBe(keys.length);
    // Token boundaries survive, which the collapsed "claudeopus48" shape could not do.
    expect(modelJoinKey('anthropic.claude-opus-4-8')).not.toBe(
      modelJoinKey('anthropic.claude-opus-48'),
    );
  });

  it('handles an empty id without throwing', () => {
    expect(modelJoinKey('')).toBe('');
  });
});

// ─────────── Regression: CamelCase Cost Explorer fragments must not collide ───────────
//
// `PROVIDER_PREFIX` was case-insensitive, so the leading `Claude4.` in a Cost Explorer
// USAGE_TYPE fragment matched as a provider segment. `Claude4.5Sonnet` reduced to
// `5Sonnet` — and so did `Claude3.5Sonnet`. Anything keyed on the result merged two
// different models, which is worse than failing to resolve either, because the merged
// total still looks plausible.
describe('provider prefix requires a letter after the dot (CE usage-type collision)', () => {
  it('does not reduce two different CamelCase models to one key', () => {
    const a = modelJoinKey('Claude4.5Sonnet');
    const b = modelJoinKey('Claude3.5Sonnet');
    expect(a).not.toBe(b);
  });

  it('leaves a version dot intact rather than eating the family name', () => {
    // Lowercased, as modelJoinKey will have done before this regex ever runs.
    expect(stripProviderPrefix('claude4.5sonnet')).toBe('claude4.5sonnet');
    expect(stripProviderPrefix('claude3.5haiku')).toBe('claude3.5haiku');
    expect(stripProviderPrefix('nova2.1pro')).toBe('nova2.1pro');
    // And the CamelCase original, which case-sensitivity also happens to protect.
    expect(stripProviderPrefix('Claude4.5Sonnet')).toBe('Claude4.5Sonnet');
    expect(stripProviderPrefix('NovaPro')).toBe('NovaPro');
  });

  it('survives the lowercasing modelJoinKey does first', () => {
    // The real defect path: modelJoinKey lowercases BEFORE stripping, so a fix that
    // relied on case alone was defeated here.
    expect(modelJoinKey('Claude4.5Sonnet')).toBe('claude4 5sonnet');
    expect(modelJoinKey('Claude3.5Sonnet')).toBe('claude3 5sonnet');
  });

  it('still strips every real lowercase Bedrock provider segment', () => {
    expect(stripProviderPrefix('anthropic.claude-opus-4-8')).toBe('claude-opus-4-8');
    expect(stripProviderPrefix('amazon.nova-pro-v1:0')).toBe('nova-pro-v1:0');
    // Digits in the provider name: the reason the character class is [a-z0-9], not [a-z].
    expect(stripProviderPrefix('ai21.jamba-1-5')).toBe('jamba-1-5');
    expect(stripProviderPrefix('meta.llama3-70b')).toBe('llama3-70b');
    expect(stripProviderPrefix('cohere.embed-v3')).toBe('embed-v3');
  });
});
