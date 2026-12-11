/**
 * THE GUARDRAIL TEMPLATES SCREEN MUST NOT SAY "NO GUARDRAILS YET" OVER A STORE IT COULD
 * NOT READ.
 *
 * ── THE DEFECT ───────────────────────────────────────────────────────────────────────────
 * `GET /api/v1/guardrails` returns a bare `[]` BOTH when the account has no guardrail
 * templates and when the DynamoDB table holding them could not be read. The backend knows
 * the difference and publishes it on `GET /guardrails/store-status`
 * (`guardrail_service.py` → `api/routes/guardrails.py`). `GuardrailTemplateList.tsx` read
 * only the list, swallowed its error with a bare `catch {}`, and rendered
 *
 *     "No guardrails yet — create your first guardrail template …"
 *
 * plus four tiles of zeros. Measured 2026-12-08: `fsi-control-plane-guardrails` does not
 * exist in any probed region, so that reassuring screen was the LIVE state.
 *
 * This is the component site rather than a hook, which is why the EMPTY-STATE SENTENCE is
 * graded here as hard as the numbers are. A human reads that sentence as a verdict about
 * their account; an unreadable store and an empty store must not produce it alike.
 *
 * ── WHAT THIS FILE GRADES, AND HOW ───────────────────────────────────────────────────────
 * Three ways, because "the derive returns null", "the component asks the right routes" and
 * "the screen stops claiming zero" are three different facts:
 *
 *   1. VALUES — all five arms of `templateStoreRead` plus both directions of the zero,
 *      asserted against the shared helpers this site imports rather than re-implements.
 *      Every way of breaking the rule typechecks (`status?.reachable ?? true`,
 *      `!!status?.reachable`, `rows.length`, `?? 0`, `|| 0`), so only a value assertion
 *      can see it.
 *   2. SOURCE — the wiring, over `codeOnly`, never raw source: a positive assertion over
 *      raw source is satisfied by the comment that describes the line.
 *   3. RENDERED — `renderToStaticMarkup` of the two display gates this file exports, plus
 *      the mounted default export. `vitest.config.ts` sets no `environment` (no jsdom, no
 *      @testing-library/react in node_modules), which is why there is no JSX here.
 */

import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { codeOnly } from './sourceText';
import {
  templateStoreRead, templateDerivedCount,
} from '../components/govern/useGuardrailMetrics';
import type { AwsGuardrailStoreStatus } from '../api/client';
import type { SourceRenderState } from '../components/govern/governanceSourceLiveness';
import GuardrailTemplateList, {
  StatBlock, StoreUnreadableEmptyState,
} from '../components/guardrails/GuardrailTemplateList';

const LIST_PATH = join(
  __dirname, '..', 'components', 'guardrails', 'GuardrailTemplateList.tsx',
);
const raw = readFileSync(LIST_PATH, 'utf8');
const src = codeOnly(raw);

/** The live state on 2026-12-08: the table does not exist in the region searched. */
const UNREACHABLE: AwsGuardrailStoreStatus = {
  table_name: 'fsi-control-plane-guardrails',
  control_region: 'us-east-2',
  governed_region: 'us-east-1',
  reachable: false,
  note:
    "DynamoDB table 'fsi-control-plane-guardrails' not found in us-east-2 (list_templates). "
    + 'Guardrail templates cannot be read. If the table lives in another region, set '
    + 'GUARDRAILS_TABLE_REGION; if it was never provisioned, apply the control-plane Terraform.',
};

const REACHABLE: AwsGuardrailStoreStatus = {
  table_name: 'fsi-control-plane-guardrails',
  control_region: 'us-east-1',
  governed_region: 'us-east-1',
  reachable: true,
  note: null,
};

const settled = { loading: false, listFailed: false };

// ── 1. VALUES ────────────────────────────────────────────────────────────────────────────

describe('the counts this screen renders are null, never zero, over an unread store', () => {
  it('withholds every count when the table is not reachable', () => {
    const store = templateStoreRead({ ...settled, status: UNREACHABLE, templateCount: 0 });
    expect(store.state).toBe('unmeasured');
    // The four tiles and the filter sentence all take this path together.
    expect(templateDerivedCount(store, 0)).toBeNull();
    expect(templateDerivedCount(store, 11)).toBeNull();
    // Verbatim, because it names the table AND the region, which is the actionable half.
    expect(store.note).toBe(UNREACHABLE.note);
    expect(store.note).toContain('fsi-control-plane-guardrails');
    expect(store.note).toContain('us-east-2');
  });

  it('publishes a real 0 when the store answered and holds nothing', () => {
    const store = templateStoreRead({ ...settled, status: REACHABLE, templateCount: 0 });
    expect(store.state).toBe('measured');
    expect(store.note).toBeNull();
    // THE OTHER DIRECTION, and the one a careless fix breaks: an empty-but-readable table
    // is a real finding and must still render 0. Withholding it hides the finding.
    expect(templateDerivedCount(store, 0)).toBe(0);
    expect(templateDerivedCount(store, 7)).toBe(7);
  });

  it('separates the two cases that are the same [] on the wire', () => {
    const unreadable = templateStoreRead({ ...settled, status: UNREACHABLE, templateCount: 0 });
    const empty = templateStoreRead({ ...settled, status: REACHABLE, templateCount: 0 });
    expect(unreadable.state).not.toBe(empty.state);
    expect(templateDerivedCount(unreadable, 0)).toBeNull();
    expect(templateDerivedCount(empty, 0)).toBe(0);
  });

  it('keeps a count the account demonstrably has when only the provenance read failed', () => {
    // Rows cannot come out of a table nobody could reach. Reporting `unmeasured` here
    // would be the mirror of the defect — withholding a real measurement.
    const store = templateStoreRead({ ...settled, status: null, templateCount: 11 });
    expect(store.state).toBe('measured');
    expect(templateDerivedCount(store, 11)).toBe(11);
  });

  it('states only what it knows when BOTH reads are silent', () => {
    const store = templateStoreRead({ ...settled, status: null, templateCount: 0 });
    expect(store.state).toBe('unmeasured');
    expect(templateDerivedCount(store, 0)).toBeNull();
    // A surface may publish what it measured and must NOT assert a cause it cannot
    // measure. With no status response there is no evidence the table is missing.
    expect(store.note).toMatch(/cannot be told apart/i);
    expect(store.note).not.toMatch(/not found|not provisioned|Terraform/i);
  });

  it('is PENDING, not unmeasured, while the reads are in flight', () => {
    const store = templateStoreRead({
      status: null, loading: true, listFailed: false, templateCount: 0,
    });
    expect(store.state).toBe('pending');
    expect(store.note).toBeNull();
    expect(templateDerivedCount(store, 0)).toBeNull();
  });

  it('is UNMEASURED when the list route itself did not answer', () => {
    const store = templateStoreRead({
      status: null, loading: false, listFailed: true, templateCount: 0,
    });
    expect(store.state).toBe('unmeasured');
    expect(store.note).toMatch(/did not answer/i);
    expect(templateDerivedCount(store, 0)).toBeNull();
  });
});

// ── 2. SOURCE ────────────────────────────────────────────────────────────────────────────

describe('the component reads the provenance route and gates every number on it', () => {
  it('fetches the status BESIDE the list, in the same Promise.all', () => {
    expect(src).toContain('guardrailsApi.list()');
    // The WHOLE call including the catch: `storeStatus` alone is satisfied by the type
    // import and by the destructured result name.
    expect(src).toContain('guardrailsApi.storeStatus().catch(() => null)');
    // Beside, not after and not conditionally on the list being empty — the ambiguity is
    // invisible from the list, so the caller cannot know when to ask.
    const all = src.indexOf('Promise.all([');
    expect(all).toBeGreaterThan(-1);
    const block = src.slice(all, src.indexOf('])', all));
    expect(block).toContain('guardrailsApi.list()');
    expect(block).toContain('guardrailsApi.storeStatus()');
  });

  it('no longer swallows the list failure, so a dead API is not an empty account', () => {
    expect(src).toContain("listFailed: error !== null,");
    expect(src).toContain('setStoreStatus(null);');
    // The bare swallow this file shipped with. It made a 500 and a healthy empty account
    // render the identical screen.
    expect(src).not.toContain('} catch {\n      // API might not be deployed yet');
  });

  it('routes all five population counts through templateDerivedCount', () => {
    expect(src.match(/templateDerivedCount\(/g)).toHaveLength(5);
    for (const call of [
      "templateDerivedCount(\n      templateStore, templates.filter(t => t.status === 'active').length,\n    )",
      "templateDerivedCount(\n      templateStore, templates.filter(t => t.status === 'draft').length,\n    )",
      "templateDerivedCount(\n      templateStore, templates.filter(t => t.status === 'failed').length,\n    )",
      'templateDerivedCount(templateStore, templates.length)',
      'templateDerivedCount(templateStore, templates.reduce(',
    ]) {
      expect(src).toContain(call);
    }
  });

  it('renders no un-gated count, and re-introduces no zero by coalescing', () => {
    // The exact JSX this file shipped with. Each one published 0 over an unread store.
    // Asserted in the JSX TEXT-NODE position (`>{x}</p>`), because the gated tiles
    // legitimately pass the same values as PROPS (`value={stats.active}`) and a bare
    // substring match cannot tell a rendered number from a checked one.
    expect(src).not.toContain('{templates.length}</p>');
    expect(src).not.toContain('{stats.active}</p>');
    expect(src).not.toContain('{stats.draft}</p>');
    expect(src).not.toContain('{stats.totalFilters}</p>');
    for (const banned of ['|| 0', '!!status?.reachable', 'status?.reachable ?? true']) {
      expect(src).not.toContain(banned);
    }
    /**
     * `?? 0` IS PINNED RATHER THAN BANNED, because this file has one legitimate use of it
     * and a blanket ban would have to be weakened later — which is how a gate stops
     * gating. The survivor is a PRESENCE TEST on an optional array of a row already in
     * hand (`(…blocked_words?.length ?? 0) > 0`), not a count over the store population:
     * it decides whether to print a "Words" chip on a template we are holding, and a
     * missing array genuinely means that template has no blocked words.
     *
     * A cardinality pin, so a second `?? 0` anywhere in the file shows up in a diff.
     */
    const coalesced = src.match(/\?\? 0/g) ?? [];
    expect(coalesced).toHaveLength(1);
    expect(src).toContain('(t.word_filter?.blocked_words?.length ?? 0) > 0');
  });

  it('decides the empty state on the READ before it decides it on the number', () => {
    // Order matters and is the whole fix: the unmeasured arm must come FIRST, or the
    // "No guardrails yet" verdict catches the unreadable store on its way past.
    const unmeasuredArm = src.indexOf("templateStore.state !== 'measured' && templates.length === 0");
    const verdictArm = src.indexOf('No guardrails yet');
    expect(unmeasuredArm).toBeGreaterThan(-1);
    expect(verdictArm).toBeGreaterThan(-1);
    expect(unmeasuredArm).toBeLessThan(verdictArm);
    // And the verdict exists exactly once in CODE, so no second copy can drift out from
    // behind the gate. Counted over `codeOnly` — the prose above quotes the sentence it
    // supersedes, as a correction has to.
    expect(src.match(/No guardrails yet/g)).toHaveLength(1);
  });

  it('builds the reason ONCE, so two tiles cannot disagree about why', () => {
    expect(src.match(/const storeWhy =/g)).toHaveLength(1);
    // The transport failure gets this surface's own sentence; everything else carries the
    // backend's note unchanged. Never reworded, never given a cause.
    expect(src).toContain('templateStore.note');
    expect(src).not.toMatch(/store unavailable/i);
  });
});

// ── 3. RENDERED ──────────────────────────────────────────────────────────────────────────

describe('what the screen actually says when the store could not be read', () => {
  const tile = (
    state: SourceRenderState,
    value: number | null,
    why: string,
  ) => renderToStaticMarkup(createElement(StatBlock, {
    state, value, why,
    label: 'Total Guardrails',
    valueClass: 'text-2xl font-bold text-blue-900',
    labelClass: 'text-xs text-blue-600 font-medium',
  }));

  it('a withheld tile renders an em dash, the chip and the backend reason — never a 0', () => {
    const store = templateStoreRead({ ...settled, status: UNREACHABLE, templateCount: 0 });
    const markup = tile(store.state, templateDerivedCount(store, 0), store.note ?? '');
    expect(markup).toContain('—');
    expect(markup).toContain('Not measured');
    expect(markup).toContain('Total Guardrails');
    // The actionable detail reaches the screen. Assert UNQUOTED substrings:
    // renderToStaticMarkup escapes the apostrophes in the backend note to &#x27;.
    expect(markup).toContain('fsi-control-plane-guardrails');
    expect(markup).toContain('us-east-2');
    // No fabricated number anywhere in the output.
    expect(markup).not.toMatch(/>\s*0\s*</);
  });

  it('a measured-empty tile renders a real 0 and no qualifier', () => {
    const store = templateStoreRead({ ...settled, status: REACHABLE, templateCount: 0 });
    const markup = tile(store.state, templateDerivedCount(store, 0), 'unused');
    expect(markup).toContain('>0</p>');
    expect(markup).not.toContain('Not measured');
    expect(markup).not.toContain('—');
  });

  it('a measured tile renders its number', () => {
    const store = templateStoreRead({ ...settled, status: REACHABLE, templateCount: 7 });
    expect(tile(store.state, templateDerivedCount(store, 7), 'unused')).toContain('>7</p>');
  });

  it('a pending tile renders an em dash and asserts no cause it cannot see yet', () => {
    const markup = tile('pending', null, UNREACHABLE.note ?? '');
    expect(markup).toContain('—');
    expect(markup).toContain('Not yet read is not zero');
    // A first paint must not render the table-missing sentence it has no answer for.
    expect(markup).not.toContain('fsi-control-plane-guardrails');
    expect(markup).not.toMatch(/>\s*0\s*</);
  });

  it('the unreadable-store empty state does not say the account has no guardrails', () => {
    const store = templateStoreRead({ ...settled, status: UNREACHABLE, templateCount: 0 });
    const markup = renderToStaticMarkup(createElement(StoreUnreadableEmptyState, {
      why: store.note ?? '',
      onCreateNew: () => {},
    }));
    // THE SENTENCE THAT WAS THE DEFECT, and its CTA copy, must both be absent.
    expect(markup).not.toContain('No guardrails yet');
    expect(markup).not.toContain('Create your first guardrail');
    expect(markup).toContain('was not read');
    expect(markup).toContain('—');
    expect(markup).toContain('Not measured');
    // `LiveDataBadge live={false}` renders as MockDataBadge by design, so no emerald Live
    // pill can sit over a store nobody read.
    expect(markup).toContain('Demo');
    expect(markup).not.toContain('>Live<');
    expect(markup).not.toContain('Live (');
    // And the reason, naming the table and the region, is on the screen rather than only
    // in a tooltip.
    expect(markup).toContain('fsi-control-plane-guardrails');
    expect(markup).toContain('us-east-2');
  });

  it('the transport-failure reason is this surface own sentence, not a guessed cause', () => {
    const store = templateStoreRead({
      status: null, loading: false, listFailed: true, templateCount: 0,
    });
    const markup = renderToStaticMarkup(createElement(StoreUnreadableEmptyState, {
      why: `The guardrail template list failed: Network Error. Nobody read the store, `
        + `so there is no count to report.`,
      onCreateNew: () => {},
    }));
    expect(store.state).toBe('unmeasured');
    expect(markup).toContain('Network Error');
    expect(markup).not.toMatch(/not found|Terraform/i);
    expect(markup).not.toContain('No guardrails yet');
  });

  it('the mounted component paints no verdict before either read has answered', () => {
    // `useEffect` does not run under renderToStaticMarkup, so this is the component in its
    // first-paint state: loading, no status, no rows. It must reach the pending arm.
    const markup = renderToStaticMarkup(
      createElement(GuardrailTemplateList, { onCreateNew: () => {} }),
    );
    expect(markup).not.toContain('No guardrails yet');
    expect(markup).not.toContain('Total Guardrails');
    expect(markup).not.toMatch(/>\s*0\s*</);
    expect(markup).toContain('animate-spin');
  });
});
