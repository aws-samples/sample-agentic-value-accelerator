/**
 * AN UNREADABLE GUARDRAIL TEMPLATE STORE MUST NOT RENDER AS ZERO GUARDRAILS.
 *
 * ── THE DEFECT ───────────────────────────────────────────────────────────────────────────
 * `GET /api/v1/guardrails` returns a bare `[]` BOTH when the account has no guardrail
 * templates and when the table holding them could not be read at all. The backend knows
 * the difference: `guardrail_service.py` catches ResourceNotFoundException, records the
 * reason on `_store_error`, and publishes it from `GET /guardrails/store-status`
 * (`api/routes/guardrails.py`), whose docstring says in writing to "read this alongside
 * the list before showing a count".
 *
 * `guardrailsApi.storeStatus()` was defined in `api/client.ts` and called by NOBODY, while
 * four consumer sites derived rendered counts from the bare list. Measured 2026-12-08: the
 * table `fsi-control-plane-guardrails` does not exist in any probed region, so the zero
 * those surfaces published was the live state rather than a hypothetical — a service that
 * got the distinction right, and consumers that discarded its answer.
 *
 * ── WHAT THIS FILE GRADES, AND WHAT IT CANNOT ────────────────────────────────────────────
 * `templateStoreRead` and `templateDerivedCount` are pure, so the null-vs-zero rule is
 * asserted as a VALUE. That matters because every way of breaking it typechecks:
 * `status?.reachable ?? true`, `!!status?.reachable`, `rows.length`, `?? 0` and `|| 0` are
 * all perfectly typed and each one puts the fabricated zero back.
 *
 * The hook itself needs React state and three HTTP calls, so it is graded two other ways:
 * a source scan for the wiring (over `codeOnly`, never raw source — a positive assertion
 * over raw source is satisfied by the comment that describes the line), and a RENDERED
 * assertion through the two honesty primitives the display sites use, because "the derive
 * returns null" and "the screen stops claiming zero" are different facts.
 *
 * SSR does not run `useEffect`, and `vitest.config.ts` sets no `environment` (no jsdom, no
 * @testing-library/react in node_modules), so the rendered half uses `renderToStaticMarkup`
 * + `createElement` — which is why there is no JSX here.
 */

import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createElement, type FunctionComponent } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { codeOnly } from './sourceText';
import {
  templateStoreRead, templateDerivedCount,
} from '../components/govern/useGuardrailMetrics';
import type { AwsGuardrailStoreStatus } from '../api/client';
import { LiveDataBadge } from '../components/govern/DataSourceIndicator';
import { NotMeasuredChip } from '../components/govern/KpiProvenance';

/**
 * `LiveDataBadge` declares its props as ONE OPTIONAL parameter (`{...} = {}`), which
 * `createElement` cannot resolve against its `FunctionComponent` overloads — `tsc` reports
 * "'source' does not exist in type 'Attributes'". Naming the prop type here is the entire
 * workaround; the component is the real one and nothing about it changes. JSX would have
 * accepted it directly, and a `.test.ts` cannot contain JSX.
 */
const Badge: FunctionComponent<{ source?: string; detail?: string; live?: boolean }> =
  LiveDataBadge;

const GOVERN = join(__dirname, '..', 'components', 'govern');
const hookSrc = codeOnly(readFileSync(join(GOVERN, 'useGuardrailMetrics.ts'), 'utf8'));
const clientSrc = readFileSync(join(__dirname, '..', 'api', 'client.ts'), 'utf8');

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

describe('the guardrail template store publishes whether it was read', () => {
  it('reports UNMEASURED with the backend note when the table is not reachable', () => {
    const store = templateStoreRead({ ...settled, status: UNREACHABLE, templateCount: 0 });
    expect(store.state).toBe('unmeasured');
    expect(store.tableName).toBe('fsi-control-plane-guardrails');
    expect(store.controlRegion).toBe('us-east-2');
    // The backend's own sentence, verbatim. It names the table AND the region, which is the
    // actionable half; a reworded "store unavailable" loses it.
    expect(store.note).toBe(UNREACHABLE.note);
    expect(store.note).toContain('fsi-control-plane-guardrails');
    expect(store.note).toContain('us-east-2');
  });

  it('reports MEASURED for a store that answered with nothing — a zero is a finding', () => {
    const store = templateStoreRead({ ...settled, status: REACHABLE, templateCount: 0 });
    expect(store.state).toBe('measured');
    expect(store.note).toBeNull();
    // THE OPPOSITE DIRECTION, and it is the one a careless fix breaks: an empty-but-readable
    // table must still publish 0. Withholding it would hide a real and reportable finding.
    expect(templateDerivedCount(store, 0)).toBe(0);
    expect(templateDerivedCount(store, 11)).toBe(11);
  });

  it('never reports MEASURED from the list length alone', () => {
    // Zero rows and an unreachable table are the same `[]` on the wire. Only the sibling
    // route separates them, which is the whole reason the third request exists.
    const unreadable = templateStoreRead({ ...settled, status: UNREACHABLE, templateCount: 0 });
    const empty = templateStoreRead({ ...settled, status: REACHABLE, templateCount: 0 });
    expect(unreadable.state).not.toBe(empty.state);
    expect(templateDerivedCount(unreadable, 0)).toBeNull();
    expect(templateDerivedCount(empty, 0)).toBe(0);
  });

  it('treats rows as proof of a read when the provenance call itself failed', () => {
    // Rows cannot come out of a table nobody could reach, so a failed `storeStatus()` must
    // not retract a count the account demonstrably has. Reporting `unmeasured` here would
    // be the mirror of the defect: withholding a real measurement.
    const store = templateStoreRead({ ...settled, status: null, templateCount: 11 });
    expect(store.state).toBe('measured');
    expect(templateDerivedCount(store, 11)).toBe(11);
  });

  it('withholds the count, and states only what it knows, when BOTH reads are silent', () => {
    const store = templateStoreRead({ ...settled, status: null, templateCount: 0 });
    expect(store.state).toBe('unmeasured');
    expect(templateDerivedCount(store, 0)).toBeNull();
    // A surface may publish what it measured and must NOT assert a cause it cannot measure.
    // With no status response there is no evidence the table is missing, so the note says
    // the two cases cannot be told apart and names no cause.
    expect(store.note).toMatch(/cannot be told apart/i);
    expect(store.note).not.toMatch(/not found|not provisioned|Terraform/i);
    expect(store.tableName).toBeNull();
    expect(store.controlRegion).toBeNull();
  });

  it('is PENDING, not unmeasured, while the provenance read is in flight', () => {
    // "Not yet read" is not "not connected". An em dash is right either way, but a first
    // paint must not render the table-missing sentence it has no answer for yet.
    const store = templateStoreRead({ status: null, loading: true, listFailed: false, templateCount: 0 });
    expect(store.state).toBe('pending');
    expect(store.note).toBeNull();
    expect(templateDerivedCount(store, 0)).toBeNull();
  });

  it('is UNMEASURED when the template list itself did not answer', () => {
    const store = templateStoreRead({
      status: null, loading: false, listFailed: true, templateCount: 0,
    });
    expect(store.state).toBe('unmeasured');
    expect(store.note).toMatch(/did not answer/i);
    expect(templateDerivedCount(store, 0)).toBeNull();
  });
});

describe('the hook reads the provenance route and gates every count on it', () => {
  it('calls guardrailsApi.storeStatus() beside the list, not instead of it', () => {
    expect(hookSrc).toContain('guardrailsApi.list()');
    // The WHOLE call including the catch: `storeStatus` alone is satisfied by the type
    // import and by the destructured result name.
    expect(hookSrc).toContain('guardrailsApi.storeStatus().catch(() => null)');
  });

  it('caches the status WITH the templates, so a cache hit cannot serve rows unprovenanced', () => {
    expect(hookSrc).toContain('storeStatus: AwsGuardrailStoreStatus | null;');
    expect(hookSrc).toContain('storeStatus: storeStatusRes,');
    // Both cache-read paths restore it, not just the fresh-fetch path. Counting the
    // occurrences, because one `toContain` is satisfied by either copy.
    expect(hookSrc.match(/setStoreStatus\(cache\.storeStatus\)/g)).toHaveLength(2);
  });

  it('derives all four counts through templateDerivedCount on the fallback path', () => {
    for (const call of [
      "templateDerivedCount(templateStore, templates.filter(g => g.status === 'active').length)",
      "templateDerivedCount(templateStore, templates.filter(g => g.status === 'draft').length)",
      "templateDerivedCount(templateStore, templates.filter(g => g.status === 'failed').length)",
      'templateDerivedCount(templateStore, templates.length)',
    ]) {
      expect(hookSrc).toContain(call);
    }
    // And the un-gated forms are gone. These are the exact expressions the hook shipped
    // with, and each one published 0 over an unread store.
    expect(hookSrc).not.toContain(": templates.filter(g => g.status === 'active').length;");
    expect(hookSrc).not.toContain('guardrailTelemetry!.total_guardrails : templates.length;');
  });

  it('does not re-introduce the zero via a coalesce on the published counts', () => {
    expect(hookSrc).not.toContain('activeCount ?? 0');
    expect(hookSrc).not.toContain('totalCount ?? 0');
    expect(hookSrc).not.toContain('templateCount ?? 0');
  });

  it('keeps the frontend type carrying the two fields the distinction needs', () => {
    // The route returns reachable + note. A type that drops either one makes the
    // distinction unrepresentable on this side of the wire.
    const block = clientSrc.slice(clientSrc.indexOf('export interface AwsGuardrailStoreStatus'));
    const body = block.slice(0, block.indexOf('}'));
    expect(body).toContain('reachable: boolean;');
    expect(body).toContain('note?: string | null;');
    expect(body).toContain('table_name: string;');
    expect(body).toContain('control_region: string;');
  });
});

describe('what the screen says when the store could not be read', () => {
  /**
   * The two primitives the Govern display sites already use for this, exercised with the
   * derive's real output. `LiveDataBadge` with `live={false}` renders as `MockDataBadge` by
   * design (DataSourceIndicator.tsx), so passing the gate through it is what stops an
   * emerald Live pill sitting over a withheld count.
   */
  function renderDisclosure(store: ReturnType<typeof templateStoreRead>) {
    const count = templateDerivedCount(store, 0);
    return renderToStaticMarkup(
      createElement(
        'div',
        null,
        createElement(Badge, {
          source: 'Guardrail templates',
          live: store.state === 'measured',
        }),
        createElement('strong', null, count === null ? '—' : String(count)),
        count === null
          ? createElement(NotMeasuredChip, { title: store.note ?? 'Not read.' })
          : null,
      ),
    );
  }

  it('renders an em dash, a Not-measured chip and the backend reason — never a zero', () => {
    const markup = renderDisclosure(
      templateStoreRead({ ...settled, status: UNREACHABLE, templateCount: 0 }),
    );
    expect(markup).toContain('—');
    expect(markup).toContain('Not measured');
    expect(markup).toContain('Demo');
    // The badge must NOT have taken its Live arm.
    expect(markup).not.toContain('>Live<');
    expect(markup).not.toContain('Live (');
    // The actionable detail reaches the screen: which table, which region.
    expect(markup).toContain('fsi-control-plane-guardrails');
    expect(markup).toContain('us-east-2');
    // And no fabricated number anywhere in the rendered output.
    expect(markup).not.toContain('<strong>0</strong>');
  });

  it('renders a real 0 under a Live badge when the store answered and holds nothing', () => {
    const markup = renderDisclosure(
      templateStoreRead({ ...settled, status: REACHABLE, templateCount: 0 }),
    );
    expect(markup).toContain('<strong>0</strong>');
    expect(markup).toContain('Live (Guardrail templates)');
    expect(markup).not.toContain('Not measured');
    expect(markup).not.toContain('—');
  });
});
