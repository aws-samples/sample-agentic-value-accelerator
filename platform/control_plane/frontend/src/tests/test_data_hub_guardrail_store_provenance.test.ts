/**
 * THE DATA HUB MUST NOT PUBLISH A GUARDRAIL COUNT OVER A STORE IT COULD NOT READ.
 *
 * ── THE DEFECT ───────────────────────────────────────────────────────────────────────────
 * `GET /api/v1/guardrails` returns a bare `[]` BOTH when the account has no guardrail
 * templates and when the DynamoDB table holding them could not be read at all. The backend
 * knows the difference — `guardrail_service.py` catches ResourceNotFoundException, records
 * the reason, and publishes it on `GET /guardrails/store-status` — and `guardrailsApi
 * .storeStatus()` had exactly one occurrence in the whole frontend: its own definition.
 *
 * Two of this module's hooks took their guardrail population from that bare list:
 *   - `data/useDataGovernance.ts` — `summary.activeGuardrails` / `totalGuardrails` /
 *     `deletedGuardrails` / `uniquePiiTypes` / the resolved binding buckets / the
 *     per-template event sums. Rendered by the landing page, the glossary, the ontology and
 *     the agent profiles.
 *   - `data/useDataLineage.ts` — `stats.protectedFlows` and `stats.unknownProtectionFlows`,
 *     plus the per-row "matches no known template" verdict.
 *
 * Measured 2026-12-08: `fsi-control-plane-guardrails` does not exist in any probed region,
 * so those confident zeros were the LIVE state, not a hypothetical.
 *
 * ── WHAT THIS FILE GRADES, AND HOW ───────────────────────────────────────────────────────
 * Three ways, because "the derive returns null", "the hook asks the right routes" and "the
 * screen stops claiming zero" are three different facts:
 *
 *   1. VALUES — all five arms of the shared `templateStoreRead` plus BOTH directions of the
 *      zero, asserted against the helpers these sites import rather than re-implement.
 *      Every way of breaking the rule typechecks (`status?.reachable ?? true`,
 *      `!!status?.reachable`, `rows.length`, `?? 0`, `|| 0`), so only a value assertion can
 *      see it. The `listFailed` input is exercised with each site's OWN expression, because
 *      that argument is where the two hooks differ.
 *   2. SOURCE — the wiring, over `codeOnly`, never raw source: a positive assertion over
 *      raw source is satisfied by the comment that describes the line, and both hooks now
 *      carry comments quoting the very expressions this file bans.
 *   3. RENDERED — `renderToStaticMarkup` + `createElement` through the two honesty
 *      primitives the display sites use. SSR does not run `useEffect`, and
 *      `vitest.config.ts` sets no `environment` (no jsdom, no @testing-library/react), so
 *      there is no JSX here and the hooks themselves cannot be mounted.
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
import { NOT_MEASURED, NotMeasuredChip } from '../components/govern/KpiProvenance';

/**
 * `LiveDataBadge` declares its props as ONE OPTIONAL parameter (`{...} = {}`), which
 * `createElement` cannot resolve against its `FunctionComponent` overloads — `tsc` reports
 * "'source' does not exist in type 'Attributes'", and VITEST IS GREEN OVER IT because
 * vitest does not typecheck. Naming the prop type here is the entire workaround; the
 * component is the real one. JSX would accept it directly, and a `.test.ts` cannot hold JSX.
 */
const Badge: FunctionComponent<{ source?: string; detail?: string; live?: boolean }> =
  LiveDataBadge;

const DATA = join(__dirname, '..', 'components', 'govern', 'data');
const read = (name: string) => readFileSync(join(DATA, name), 'utf8');
const governanceSrc = codeOnly(read('useDataGovernance.ts'));
const lineageSrc = codeOnly(read('useDataLineage.ts'));
const landingSrc = codeOnly(read('DataGovernanceLanding.tsx'));
const profilesSrc = codeOnly(read('AgentDataProfiles.tsx'));
const glossarySrc = codeOnly(read('BusinessGlossary.tsx'));
const ontologySrc = codeOnly(read('DataOntology.tsx'));
const lineagePageSrc = codeOnly(read('DataLineage.tsx'));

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

describe('the shared store derive, over the two inputs these hooks actually pass', () => {
  it('is UNMEASURED with the backend note when the table is not reachable', () => {
    const store = templateStoreRead({ ...settled, status: UNREACHABLE, templateCount: 0 });
    expect(store.state).toBe('unmeasured');
    expect(store.tableName).toBe('fsi-control-plane-guardrails');
    expect(store.controlRegion).toBe('us-east-2');
    // VERBATIM. It names the table AND the region, which is the actionable half; a reworded
    // "store unavailable" loses it, and both display sites pass this through untouched.
    expect(store.note).toBe(UNREACHABLE.note);
  });

  it('is MEASURED for a store that answered with nothing — a zero is a finding', () => {
    const store = templateStoreRead({ ...settled, status: REACHABLE, templateCount: 0 });
    expect(store.state).toBe('measured');
    expect(store.note).toBeNull();
    // THE DIRECTION A CARELESS FIX BREAKS. An empty-but-readable table must still publish
    // 0: an account that has configured no guardrail is a real, reportable finding, and
    // withholding it hides one.
    expect(templateDerivedCount(store, 0)).toBe(0);
    expect(templateDerivedCount(store, 7)).toBe(7);
  });

  it('never decides MEASURED from the list length alone', () => {
    const unreadable = templateStoreRead({ ...settled, status: UNREACHABLE, templateCount: 0 });
    const empty = templateStoreRead({ ...settled, status: REACHABLE, templateCount: 0 });
    expect(unreadable.state).not.toBe(empty.state);
    expect(templateDerivedCount(unreadable, 0)).toBeNull();
    expect(templateDerivedCount(empty, 0)).toBe(0);
  });

  it('treats rows as proof of a read when the provenance call itself failed', () => {
    // Rows cannot come out of a table nobody could reach, so a failed `storeStatus()` must
    // not retract a count the account demonstrably has — the mirror of the defect.
    const store = templateStoreRead({ ...settled, status: null, templateCount: 11 });
    expect(store.state).toBe('measured');
    expect(templateDerivedCount(store, 11)).toBe(11);
  });

  it('withholds the count, and names no cause, when BOTH reads are silent', () => {
    const store = templateStoreRead({ ...settled, status: null, templateCount: 0 });
    expect(store.state).toBe('unmeasured');
    expect(templateDerivedCount(store, 0)).toBeNull();
    expect(store.note).toMatch(/cannot be told apart/i);
    expect(store.note).not.toMatch(/not found|not provisioned|Terraform/i);
  });

  it('is PENDING, not unmeasured, while the reads are in flight', () => {
    // `useDataGovernance` passes `listFailed: !loading && !sourcesLoaded.guardrails`, and
    // `useDataLineage` passes `raw !== null && raw.guardrails === null`. BOTH are false
    // during the cold load, which is the whole point: `templateStoreRead` tests `listFailed`
    // FIRST, so an unguarded flag would publish "the list did not answer" for the entire
    // first paint — a failure that has not happened.
    const governanceColdLoad = { loading: true, listFailed: !true && !false };
    const lineageColdLoad = { loading: true, listFailed: null !== null };
    for (const input of [governanceColdLoad, lineageColdLoad]) {
      const store = templateStoreRead({ ...input, status: null, templateCount: 0 });
      expect(store.state).toBe('pending');
      expect(store.note).toBeNull();
      expect(templateDerivedCount(store, 0)).toBeNull();
    }
  });

  it('is UNMEASURED when the guardrail list itself did not answer', () => {
    const store = templateStoreRead({
      status: null, loading: false, listFailed: true, templateCount: 0,
    });
    expect(store.state).toBe('unmeasured');
    expect(store.note).toMatch(/did not answer/i);
    expect(templateDerivedCount(store, 0)).toBeNull();
  });
});

describe('useDataGovernance reads the provenance route and gates every derived count', () => {
  it('fetches storeStatus in the SAME settle as the list, with the required catch', () => {
    expect(governanceSrc).toContain('guardrailsApi.list()');
    // The WHOLE call including the catch: `storeStatus` alone is satisfied by the type
    // import and by the destructured result name.
    expect(governanceSrc).toContain('guardrailsApi.storeStatus().catch(() => null)');
    // In the same `Promise.allSettled` array, so the provenance cannot be requested
    // conditionally on the list being empty — an ambiguity invisible from the list.
    const settle = governanceSrc.slice(
      governanceSrc.indexOf('await Promise.allSettled(['),
      governanceSrc.indexOf(']);', governanceSrc.indexOf('await Promise.allSettled([')),
    );
    expect(settle).toContain('guardrailsApi.list()');
    expect(settle).toContain('guardrailsApi.storeStatus().catch(() => null)');
  });

  it('clears the status when the load throws, so no provenance outlives its read', () => {
    const thrown = governanceSrc.slice(governanceSrc.indexOf('} catch (err) {'));
    expect(thrown.slice(0, thrown.indexOf('} finally {'))).toContain('setStoreStatus(null)');
  });

  it('puts every guardrail-derived count through templateDerivedCount', () => {
    for (const call of [
      'templateDerivedCount(templateStore, guardrailCounts.configured)',
      'templateDerivedCount(templateStore, guardrailCounts.active)',
      'templateDerivedCount(templateStore, guardrailCounts.deleted)',
      'templateDerivedCount(templateStore, allPiiTypes.length)',
      'templateDerivedCount(templateStore, totalInvocations)',
      'templateDerivedCount(templateStore, totalAnonymized)',
    ]) {
      expect(governanceSrc).toContain(call);
    }
    // Both resolved binding buckets, which need the template list to resolve against.
    expect(governanceSrc).toContain("templateStore, bindings.filter(b => b.boundGuardrail).length,");
    expect(governanceSrc).toContain("templateStore, bindings.filter(b => b.danglingGuardrailId).length,");
    // The array is withheld, not merely a count taken off it: four surfaces render
    // `uniquePiiTypes.length`, and `[].length` is a well-typed 0.
    expect(governanceSrc).toContain("uniquePiiTypes: templateStore.state === 'measured' ? uniquePiiTypes : null,");
  });

  it('no longer publishes any of the ungated forms it shipped with', () => {
    for (const shipped of [
      'totalGuardrails: guardrailCounts.configured,',
      'activeGuardrails: guardrailCounts.active,',
      'deletedGuardrails: guardrailCounts.deleted,',
      'totalPiiTypesProtected: allPiiTypes.length,',
      'total: totalInvocations,',
      'anonymized: totalAnonymized,',
      'const agentsWithGuardrails = bindings.filter(b => b.boundGuardrail).length;',
    ]) {
      expect(governanceSrc, `ungated form still present: ${shipped}`).not.toContain(shipped);
    }
  });

  it('does not re-introduce the zero through a coalesce or a reachable default', () => {
    for (const banned of [
      'status?.reachable ?? true',
      '!!status?.reachable',
      'activeGuardrails ?? 0',
      'totalGuardrails ?? 0',
      'uniquePiiTypes ?? []',
      'agentsWithGuardrails ?? 0',
    ]) {
      expect(governanceSrc, `banned form present: ${banned}`).not.toContain(banned);
    }
  });

  it('stops claiming "no active guardrail" over a store that never answered', () => {
    // `no-active-guardrails` is a claim ABOUT THE STORE. The loader skips the telemetry call
    // whenever the active list is empty — which it also is when the table could not be read.
    expect(governanceSrc).toContain(
      "telemetryStatus === 'no-active-guardrails' && templateStore.state !== 'measured'",
    );
    expect(governanceSrc).toContain("? 'guardrails-unreadable'");
    expect(governanceSrc).toContain('last24hEventsStatus: eventsStatus,');
  });

  it('publishes the verdict so display sites cannot each invent one', () => {
    expect(governanceSrc).toContain('templateStore: GuardrailTemplateStoreRead;');
    expect(governanceSrc).toContain('templateStore,');
  });
});

describe('useDataLineage reads the provenance route and gates both resolved buckets', () => {
  it('fetches storeStatus in the same settle as the list, with the required catch', () => {
    expect(lineageSrc).toContain('guardrailsApi.storeStatus().catch(() => null)');
    const settle = lineageSrc.slice(
      lineageSrc.indexOf('await Promise.allSettled(['),
      lineageSrc.indexOf(']);', lineageSrc.indexOf('await Promise.allSettled([')),
    );
    expect(settle).toContain('guardrailsApi.list()');
    expect(settle).toContain('guardrailsApi.storeStatus().catch(() => null)');
  });

  it('holds the status in the SAME state entry as the rows it describes', () => {
    // One `raw` object, so no render can serve guardrail rows without their provenance —
    // the structural version of "cache the status with the templates".
    const feeds = lineageSrc.slice(
      lineageSrc.indexOf('interface RawFeeds {'),
      lineageSrc.indexOf('}', lineageSrc.indexOf('interface RawFeeds {')),
    );
    expect(feeds).toContain('guardrails: GuardrailTemplate[] | null;');
    expect(feeds).toContain('storeStatus: AwsGuardrailStoreStatus | null;');
    expect(lineageSrc).toContain(
      "storeStatus: storeStatusRes.status === 'fulfilled' ? storeStatusRes.value : null,",
    );
  });

  it('gates the two counts that resolve against the list, and only those two', () => {
    expect(lineageSrc.match(/templateDerivedCount\(/g)).toHaveLength(2);
    expect(lineageSrc).toContain(
      "templateStore, flows.filter(f => f.protectionState === 'protected').length,",
    );
    expect(lineageSrc).toContain(
      "templateStore, flows.filter(f => f.protectionState === 'unknown').length,",
    );
    // `unprotectedFlows` is read off the deployment record, so it stays measured. Withholding
    // it would be the opposite error: hiding a real finding about a real absence.
    expect(lineageSrc).toContain(
      "unprotectedFlows: flows.filter(f => f.protectionState === 'unprotected').length,",
    );
    // And the ungated forms are gone.
    expect(lineageSrc).not.toContain(
      "protectedFlows: flows.filter(f => f.protectionState === 'protected').length,",
    );
    expect(lineageSrc).not.toContain(
      "unknownProtectionFlows: flows.filter(f => f.protectionState === 'unknown').length,",
    );
  });

  it('stops reporting the guardrail FEED as live off the transport alone', () => {
    // A 200 carrying `[]` from a table the service could not read passed `!= null`, so the
    // feed list reported itself live over a store nothing had been read out of — and that
    // same boolean feeds `liveSourcesCount`.
    expect(lineageSrc).not.toContain('live: raw?.guardrails != null,');
    expect(lineageSrc).toContain("live: templateStore.state === 'measured',");
    expect(lineageSrc).toContain('note: templateStore.note,');
  });
});

describe('the five display sites gate on the STATE, never on the number', () => {
  it('the landing page tiles withhold rather than print a zero', () => {
    expect(landingSrc).toContain("const gMeasured = dg.templateStore.state === 'measured';");
    // ONE reason per file, so two tiles cannot disagree about why.
    expect(landingSrc.match(/const gWhy = gMeasured/g)).toHaveLength(1);
    expect(landingSrc).toContain("typeof dg.summary.activeGuardrails === 'number'");
    expect(landingSrc).toContain('dg.summary.uniquePiiTypes === null');
    // The coverage ratio is null when EITHER side is, never 0%.
    expect(landingSrc).toContain(
      'const pct = c.protected === null || c.total === null || c.total <= 0',
    );
    // And the two guardrail badges are gated, so no emerald pill sits over a withheld ratio.
    expect(landingSrc.match(/live=\{gMeasured\}/g)).toHaveLength(2);
  });

  it('the agent profiles page withholds the rate as well as the count', () => {
    expect(profilesSrc).toContain("const storeMeasured = dg.templateStore.state === 'measured';");
    expect(profilesSrc).toContain('const measuredAgents = storeMeasured ? protectedAgents + unprotectedAgents : null;');
    // A RATE WITH NO DENOMINATOR IS NULL, NEVER ZERO. This used to fall back to a literal 0.
    expect(profilesSrc).toContain('const protectedPct = measuredAgents !== null && measuredAgents > 0 && protectedCount !== null');
    expect(profilesSrc).not.toContain('Math.round((protectedAgents / measuredAgents) * 100) : 0');
    // The dangling-reference verdict may only be rendered over a store that answered.
    expect(profilesSrc).toContain('{storeMeasured && unmeasuredAgents > 0 && (');
    expect(profilesSrc).toContain('{agent.danglingGuardrailId && !storeMeasured ? (');
    expect(profilesSrc.match(/live=\{storeMeasured\}/g)).toHaveLength(3);
  });

  it('the glossary and the ontology print an em dash, not an empty space', () => {
    // `{null}` renders as NOTHING in React, so tsc cannot see this one and the tile looks
    // like a layout bug rather than a withheld measurement.
    for (const [name, src] of [['BusinessGlossary', glossarySrc], ['DataOntology', ontologySrc]] as const) {
      expect(src, `${name} still renders the count bare`)
        .not.toContain('>{dg.summary.activeGuardrails}<');
      expect(src).toContain("typeof dg.summary.activeGuardrails === 'number'");
      expect(src).toContain('NOT_MEASURED');
      expect(src).toContain('NotMeasuredChip');
    }
    expect(ontologySrc).toContain('dg.summary.uniquePiiTypes === null ? NOT_MEASURED');
  });

  it('the lineage page gates the join badge on BOTH feeds and re-words the rows', () => {
    expect(lineagePageSrc).toContain("const storeMeasured = lineage.templateStore.state === 'measured';");
    expect(lineagePageSrc).toContain('live={deploymentsLive && storeMeasured}');
    expect(lineagePageSrc).toContain("{flow.protectionState === 'unknown' && !storeMeasured ? (");
    expect(lineagePageSrc).toContain('storeMeasured={storeMeasured}');
  });

  it('every site passes the backend note through VERBATIM, never a reworded cause', () => {
    for (const [name, src] of [
      ['DataGovernanceLanding', landingSrc],
      ['AgentDataProfiles', profilesSrc],
      ['BusinessGlossary', glossarySrc],
      ['DataOntology', ontologySrc],
      ['DataLineage', lineagePageSrc],
    ] as const) {
      expect(src, `${name} does not read the note`).toMatch(/templateStore\.note/);
      // No site may invent a cause of its own. These are the plausible rewordings.
      expect(src, `${name} invents a cause`).not.toMatch(/store unavailable|table is missing|never provisioned/i);
    }
  });
});

describe('what the screen says when the store could not be read', () => {
  /**
   * The landing tile's composition, exercised with the derive's real output: the value, the
   * badge, and the reason chip. `LiveDataBadge` with `live={false}` renders as
   * `MockDataBadge` by design (DataSourceIndicator.tsx), which is what stops an emerald Live
   * pill sitting over a withheld count.
   */
  function renderTile(store: ReturnType<typeof templateStoreRead>) {
    const count = templateDerivedCount(store, 0);
    const why = store.note
      ?? 'The guardrail template read has not answered, so there is no count to report.';
    return renderToStaticMarkup(
      createElement(
        'div',
        null,
        createElement(Badge, {
          source: 'Bedrock guardrail templates (guardrails/list)',
          live: store.state === 'measured',
        }),
        createElement('strong', null, count === null ? NOT_MEASURED : String(count)),
        count === null ? createElement(NotMeasuredChip, { title: why }) : null,
      ),
    );
  }

  it('renders an em dash, a Not-measured chip and the backend reason — never a zero', () => {
    const markup = renderTile(
      templateStoreRead({ ...settled, status: UNREACHABLE, templateCount: 0 }),
    );
    expect(markup).toContain('—');
    expect(markup).toContain('Not measured');
    expect(markup).toContain('Demo');
    // The badge must NOT have taken its Live arm.
    expect(markup).not.toContain('>Live<');
    expect(markup).not.toContain('Live (');
    // The actionable detail reaches the screen: which table, which region. Asserted on the
    // UNQUOTED substrings — `renderToStaticMarkup` escapes the note's apostrophes to
    // `&#x27;`, so the quoted form would never match.
    expect(markup).toContain('fsi-control-plane-guardrails');
    expect(markup).toContain('us-east-2');
    // And no fabricated number anywhere in the rendered output.
    expect(markup).not.toContain('<strong>0</strong>');
  });

  it('renders a real 0 under a Live badge when the store answered and holds nothing', () => {
    const markup = renderTile(
      templateStoreRead({ ...settled, status: REACHABLE, templateCount: 0 }),
    );
    expect(markup).toContain('<strong>0</strong>');
    expect(markup).toContain('Live (Bedrock guardrail templates (guardrails/list))');
    expect(markup).not.toContain('Not measured');
    expect(markup).not.toContain('—');
  });

  it('renders the pending read as an em dash with no cause attached', () => {
    const markup = renderTile(
      templateStoreRead({ status: null, loading: true, listFailed: false, templateCount: 0 }),
    );
    expect(markup).toContain('—');
    expect(markup).not.toContain('<strong>0</strong>');
    // A first paint must not print the table-missing sentence it has no answer for yet.
    expect(markup).not.toContain('fsi-control-plane-guardrails');
  });
});
