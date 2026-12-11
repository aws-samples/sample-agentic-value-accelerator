/**
 * BOTH DIRECTIONS OF THE GUARDRAIL-STORE ZERO, GRADED WHERE IT RENDERS.
 *
 * ── WHY A THIRD FILE ON THIS SEAM ────────────────────────────────────────────────────────
 * `GET /api/v1/guardrails` answers a bare `[]` BOTH when the account has no guardrail
 * templates and when the DynamoDB table holding them could not be read. The backend knows
 * which (`guardrail_service.py` catches `ResourceNotFoundException`, records the reason and
 * publishes it on `GET /guardrails/store-status`), and `useGuardrailMetrics` now carries
 * that answer as `templateStore` + `templateDerivedCount`.
 *
 * Its two sibling gates — `test_guardrail_store_provenance.test.ts` and
 * `test_guardrail_template_list_store_provenance.test.ts` — grade the HOOK's values and the
 * `/secure/guardrails` screen. Neither reaches `/govern/fleet`, and that is where the
 * remaining zeros were found on 2026-12-08, AFTER the hook was already correct:
 *
 *   1. `FleetOverview.tsx` passed its `?? 0` FLOORS straight into
 *      `FleetPostureSection`'s `statusCounts`, so an unreadable store rendered
 *      "0 · 0 · 0" beside emerald/amber/rose dots.
 *   2. The same floor reached `AgentDataToolsView`, which printed an emerald
 *      "0 guardrails" beside two measured counts.
 *   3. The same floor reached `AgentChainVisualization`, where `count > 0` decided whether
 *      a guardrail NODE exists at all — so every chain lost its filter step and its output
 *      node was downgraded to medium risk. A topology is a claim.
 *
 * A green `tsc` did not catch any of these: `?? 0` typechecks, and so do `|| 0`,
 * `rows.length` and `status?.reachable ?? true`. Only a VALUE or a RENDERED assertion can
 * see them, which is why this file does both.
 *
 * ── AND THE OPPOSITE FAILURE, WHICH IS JUST AS BAD ───────────────────────────────────────
 * A store that ANSWERS and holds nothing is a measurement, and it must still render `0`. A
 * blanket withhold would hide a real finding (an account that configured no guardrails)
 * while looking like caution. Every rendered assertion below therefore comes in a pair, and
 * the measured-zero half is taken through the SAME helpers the product uses rather than
 * hand-written — a gate that writes its own `0` proves nothing about the derive.
 *
 * `TrustStack3Layer` had exactly that failure and it is pinned here too: its Layer 1 tile
 * gated on `(total ?? 0) > 0`, so a readable-and-empty store rendered the identical
 * "— / not read" as an unreadable one.
 *
 * ── HOW IT RUNS ──────────────────────────────────────────────────────────────────────────
 * `vitest.config.ts` sets no `environment`, and neither jsdom nor @testing-library/react is
 * installed, so the rendered half is `renderToStaticMarkup` + `createElement` inside a
 * `.test.ts`. `MemoryRouter` is needed because the card renders `Link`s.
 *
 * MUTATION-PROVEN 2026-12-08, both directions, at the render site:
 *   `{s.value === null ? '—' : s.value}` → `{s.value ?? 0}`  → RED (3 failures)
 *   the same expression → `'—'` unconditionally               → RED (3 failures)
 */

import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router-dom';
import { codeOnly } from './sourceText';
import {
  templateStoreRead, templateDerivedCount,
} from '../components/govern/useGuardrailMetrics';
import type { GuardrailTemplateStoreRead } from '../components/govern/useGuardrailMetrics';
import type { AwsGuardrailStoreStatus } from '../api/client';
import FleetPostureSection from '../components/govern/FleetPostureSection';
import type { PosturePillarKey } from '../components/govern/FleetPostureSection';

// ── Fixtures: the two states this whole file exists to separate ──────────────────────────

/**
 * THE LIVE STATE, measured 2026-12-08: `fsi-control-plane-guardrails` exists in none of the
 * twelve probed regions, so the backend answers 200 with `[]` and this status beside it.
 */
const UNREADABLE: AwsGuardrailStoreStatus = {
  table_name: 'fsi-control-plane-guardrails',
  control_region: 'us-east-2',
  governed_region: 'us-east-1',
  reachable: false,
  note:
    "DynamoDB table 'fsi-control-plane-guardrails' not found in us-east-2 (Scan). "
    + 'Guardrail templates cannot be read.',
};

/** The store answered. Zero rows is then a MEASUREMENT and must render as 0. */
const READABLE_EMPTY: AwsGuardrailStoreStatus = {
  table_name: 'fsi-control-plane-guardrails',
  control_region: 'us-east-1',
  governed_region: 'us-east-1',
  reachable: true,
  note: null,
};

const settled = { loading: false, listFailed: false, templateCount: 0 };

const storeUnreadable: GuardrailTemplateStoreRead =
  templateStoreRead({ ...settled, status: UNREADABLE });
const storeEmpty: GuardrailTemplateStoreRead =
  templateStoreRead({ ...settled, status: READABLE_EMPTY });

// ── 1. VALUES — the rule itself, asserted as values ──────────────────────────────────────

describe('the derive separates "unread" from "read and empty"', () => {
  it('reports unmeasured with the BACKEND\'s own note on an unreadable store', () => {
    expect(storeUnreadable.state).toBe('unmeasured');
    // Verbatim, not reworded: the sentence names the table and the region searched, which
    // is the actionable half. A surface may publish what it measured and must not invent a
    // cause, so this is the only cause string allowed downstream.
    expect(storeUnreadable.note).toBe(UNREADABLE.note);
    expect(storeUnreadable.tableName).toBe('fsi-control-plane-guardrails');
    expect(storeUnreadable.controlRegion).toBe('us-east-2');
  });

  it('reports measured with NO note on a store that answered and holds nothing', () => {
    expect(storeEmpty.state).toBe('measured');
    expect(storeEmpty.note).toBeNull();
    // Paired positive assertion: `not.toBeNull()` PASSES on `undefined` in this vitest, so
    // a deleted field would sneak past a negative-only check.
    expect(typeof storeEmpty.state).toBe('string');
  });

  it('withholds a count over an unread store and publishes a measured zero', () => {
    // Both directions over the SAME helper, with the same numeric input, so the only thing
    // that can change the answer is the store's state.
    expect(templateDerivedCount(storeUnreadable, 0)).toBeNull();
    expect(templateDerivedCount(storeEmpty, 0)).toBe(0);
    // And a non-zero count is not special-cased in either direction.
    expect(templateDerivedCount(storeUnreadable, 7)).toBeNull();
    expect(templateDerivedCount(storeEmpty, 7)).toBe(7);
  });
});

// ── 2. RENDERED — the fleet posture card's three guardrail status dots ────────────────────

const PILLARS: Record<PosturePillarKey, number> = {
  registry: 0, access: 0, visualization: 40, interoperability: 30, security: 0,
};

/**
 * Render the card the way `FleetOverview` does on each arm.
 *
 * `statusCounts` is built through `templateDerivedCount` rather than written out, so this
 * exercises the product's rule instead of restating its expected output.
 */
function renderDots(store: GuardrailTemplateStoreRead, counts: {
  active: number; draft: number; failed: number;
}): string {
  const measured = store.state === 'measured';
  return renderToStaticMarkup(
    createElement(
      MemoryRouter,
      null,
      createElement(FleetPostureSection, {
        score: null,
        pillarScores: PILLARS,
        statusCounts: {
          healthy: templateDerivedCount(store, counts.active),
          watch: templateDerivedCount(store, counts.draft),
          gap: templateDerivedCount(store, counts.failed),
        },
        statusCountsNote: measured ? null : store.note,
        trendData: [],
        controlGaps: [],
      }),
    ),
  );
}

/**
 * The value rendered beside one status dot, anchored on the dot's own colour class.
 *
 * Anchored on the RENDERED marker rather than on a count of `0` characters anywhere in the
 * markup: the card prints other zeros (pillar percentages, bar widths), so a whole-document
 * `toContain('0')` would pass for the wrong reason and a `not.toContain('0')` would fail
 * for the wrong reason.
 */
function dotValue(markup: string, dotClass: string): { tone: string; text: string } {
  const m = new RegExp(
    `${dotClass}"></span><span class="font-medium ([a-z0-9-]+)">([^<]*)</span>`,
  ).exec(markup);
  if (!m) throw new Error(`status dot ${dotClass} not found in the rendered card`);
  return { tone: m[1], text: m[2] };
}

const DOTS = [
  { label: 'Active', cls: 'bg-emerald-500' },
  { label: 'Draft', cls: 'bg-amber-500' },
  { label: 'Failed', cls: 'bg-rose-500' },
];

/**
 * React escapes `'` to `&#x27;` inside an attribute, and the backend's note QUOTES the
 * table name — so a raw comparison fails on the escaping rather than on the content. This
 * is deliberately a minimal escape of exactly what React does, so the assertion still
 * compares the whole sentence and not a fragment of it.
 */
const attrEscape = (s: string): string => s
  .replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/'/g, '&#x27;');

describe('FleetPostureSection guardrail status dots', () => {
  it('renders NO zero and names the reason when the template store was not read', () => {
    const markup = renderDots(storeUnreadable, { active: 0, draft: 0, failed: 0 });
    for (const d of DOTS) {
      const { tone, text } = dotValue(markup, d.cls);
      expect(text).toBe('—');
      expect(text).not.toBe('0');
      expect(tone).toBe('text-slate-400');
      // The reason travels with the withheld number, on the element a human can hover.
      expect(markup).toContain(
        `title="${d.label}: not measured. ${attrEscape(UNREADABLE.note!)}"`,
      );
    }
  });

  it('renders an HONEST ZERO when the store answered and holds no templates', () => {
    const markup = renderDots(storeEmpty, { active: 0, draft: 0, failed: 0 });
    for (const d of DOTS) {
      const { tone, text } = dotValue(markup, d.cls);
      // The half that is forgotten. A blanket withhold would hide a real finding.
      expect(text).toBe('0');
      expect(tone).toBe('text-slate-600');
      expect(markup).toContain(`title="${d.label}"`);
    }
    expect(markup).not.toContain('not measured.');
  });

  it('still renders real counts when the store answered with rows', () => {
    const store = templateStoreRead({
      status: READABLE_EMPTY, loading: false, listFailed: false, templateCount: 11,
    });
    const markup = renderDots(store, { active: 7, draft: 3, failed: 1 });
    expect(dotValue(markup, 'bg-emerald-500').text).toBe('7');
    expect(dotValue(markup, 'bg-amber-500').text).toBe('3');
    expect(dotValue(markup, 'bg-rose-500').text).toBe('1');
  });
});

// ── 3. SOURCE — the three other fleet display sites, over `codeOnly` ─────────────────────
//
// These render inside `FleetOverview`'s own tree (an internal component, a chain topology)
// and are not separately mountable, so they are graded on the WIRING. Over `codeOnly`, not
// raw source: a positive assertion over raw text is satisfied by the comment that
// describes the line, which is how two gates in this repo passed over a mutated call.

const FLEET = codeOnly(readFileSync(
  join(__dirname, '..', 'components', 'govern', 'FleetOverview.tsx'), 'utf8',
));
const TRUST = codeOnly(readFileSync(
  join(__dirname, '..', 'components', 'govern', 'TrustStack3Layer.tsx'), 'utf8',
));

describe('FleetOverview passes the VERDICT, not the ?? 0 floor', () => {
  it('gates the three posture status dots on guardrailReadState', () => {
    expect(FLEET).toContain(
      `statusCounts={guardrailReadState === 'measured'\n`
      + `              ? {\n`
      + `                  healthy: effectiveGuardrailsActive,\n`
      + `                  watch: effectiveGuardrailsDraft,\n`
      + `                  gap: effectiveGuardrailsFailed,\n`
      + `                }\n`
      + `              : { healthy: null, watch: null, gap: null }}`,
    );
    // The ungated form is the defect, and it typechecked.
    expect(FLEET).not.toContain('healthy: effectiveGuardrailsActive,\n              watch:');
  });

  it('gates the Agentic Data & Tools guardrail KPI and carries the reason', () => {
    expect(FLEET).toContain(
      "guardrailCount={guardrailReadState === 'measured' ? effectiveGuardrailsActive : null}",
    );
    expect(FLEET).toContain(
      "guardrailCountWhy={guardrailReadState === 'measured' ? null : guardrailUnmeasuredReason}",
    );
    expect(FLEET).not.toContain('guardrailCount={effectiveGuardrailsActive}');
  });

  it('gates the chain topology, which asserts protection by its SHAPE', () => {
    expect(FLEET).toContain(
      "activeGuardrailCount={guardrailReadState === 'measured' ? effectiveGuardrailsActive : null}",
    );
    expect(FLEET).not.toContain('activeGuardrailCount={effectiveGuardrailsActive}');
    // Three states inside the component: omitting the node is the "unprotected" claim, so
    // an unread count must not reach that arm.
    expect(FLEET).toContain('const guardrailsUnread = activeGuardrailCount === null;');
    expect(FLEET).toContain('} else if (guardrailsUnread) {');
    expect(FLEET).toContain('if (hasGuardrails || guardrailsUnread) {');
  });

  it('states the measured reason for an unread store, never a guessed cause', () => {
    // The page's single reason string carries `templateStore.note` through verbatim.
    expect(FLEET).toContain(': guardrailTemplateStore.note');
    expect(FLEET).toContain(
      "guardrailReadState === 'unmeasured' ? guardrailUnmeasuredReason : null,",
    );
    // The live case is a 200 with `[]` plus a store-status sibling naming the table, so
    // "the guardrail read failed" is a cause this page cannot measure.
    expect(FLEET).not.toContain('The guardrail read failed${guardrailError');
  });
});

describe('TrustStack3Layer does not withhold a measured zero', () => {
  it('gates Layer 1 on nullness, not on `> 0`', () => {
    expect(TRUST).toContain(
      'guardrails: guardrailsActive !== null ? `${guardrailsActive}` : NOT_MEASURED,',
    );
    // `(x ?? 0) > 0` collapses "unread" and "read and empty" back into one arm, which is
    // what made this tile print "not read" over a store that had answered.
    expect(TRUST).not.toContain('(guardrailsTotal ?? 0) > 0');
  });

  it('says the store answered and holds none, instead of "not read"', () => {
    expect(TRUST).toContain("? 'not read'");
    expect(TRUST).toContain(
      "'no templates configured — the store answered and holds none'",
    );
    expect(TRUST).toContain('guardrailsTotal === null');
  });
});
