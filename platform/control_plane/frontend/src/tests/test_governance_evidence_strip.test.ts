/**
 * The Command Center's governance-evidence strip.
 *
 * Added 2026-11-20. Three cards answering "did the controls do anything?" — spend
 * attribution, enforcement actions, model evaluations.
 *
 * WHAT THESE GATES DEFEND, and why each is a property rather than a snapshot:
 *
 *  1. EVERY LINK RESOLVES. Two ends are checked, not one. A route must exist in
 *     `App.tsx`, AND a `?tab=`/`?sub=` token must exist in the DESTINATION's own tab
 *     list. A link naming a tab that silently renders a different one is worse than no
 *     link: the reader concludes the named surface is empty. That is exactly what
 *     `/govern/finops?tab=caller-attribution` did until FinOps was made url-addressable
 *     in the same commit, and the repo's own history has two cross-references that rotted
 *     because nothing checked the destination end.
 *
 *  2. THE EVALUATION CARD TAKES A PROP AND DOES NOT FETCH. `GovernanceCommandCenter`
 *     already pulls `eval_jobs` through the aggregator. A second fetch is how this page
 *     acquires a request burst one card at a time, and a 75-request burst has already
 *     preceded a backend death here.
 *
 *  3. THE TWO OWNED READS ARE DEFERRED OFF THE ARRIVAL PATH. Attribution reads Cost
 *     Explorer plus a Logs Insights query per spending region; its own client docstring
 *     forbids fetching it on arrival alongside a dozen siblings.
 *
 *  4. BADGES COME FROM `live`, NEVER FROM A COUNT. `total > 0` as a liveness proxy turns
 *     a measured zero into a Demo badge and an unread endpoint into a Live one. The
 *     control-action feed's own docstring says an empty feed is CORRECT on an estate where
 *     nobody armed anything.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

const GOVERN = join(process.cwd(), 'src', 'components', 'govern');
const STRIP = join(GOVERN, 'GovernanceEvidenceStrip.tsx');
const CENTER = join(GOVERN, 'GovernanceCommandCenter.tsx');
const FINOPS = join(GOVERN, 'FinOps.tsx');
const APP = join(process.cwd(), 'src', 'App.tsx');

/** Source with comments stripped, so an assertion is not satisfied by the comment that
 *  describes the line. This file's own docblocks name every string it forbids. */
function codeOnly(src: string): string {
  return src
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .split('\n')
    .map((l) => l.replace(/\/\/.*$/, ''))
    .join('\n');
}

const stripRaw = readFileSync(STRIP, 'utf8');
const strip = codeOnly(stripRaw);
const center = codeOnly(readFileSync(CENTER, 'utf8'));
const finopsRaw = readFileSync(FINOPS, 'utf8');
const finops = codeOnly(finopsRaw);
const app = codeOnly(readFileSync(APP, 'utf8'));

describe('the strip extracts real code, so nothing below is vacuous', () => {
  it('has substantial code after comment stripping', () => {
    expect(strip.length).toBeGreaterThan(3000);
    expect(center.length).toBeGreaterThan(20000);
    expect(finops.length).toBeGreaterThan(20000);
    expect(app.length).toBeGreaterThan(5000);
  });
});

describe('every card link resolves at BOTH ends', () => {
  /**
   * The `to=` targets the strip actually renders, parsed out of the source rather than
   * hand-listed — a hand-kept copy is satisfied by deleting an entry.
   *
   * THE LOOKBEHIND IS LOAD-BEARING. This was `\bto="` and a mutation SURVIVED it:
   * renaming the prop to `data-to=` left the card inert while the regex still matched,
   * because `-` is a non-word character so `\b` holds right before `to`. Requiring
   * whitespace pins the match to a real JSX prop position.
   */
  const targets = [...strip.matchAll(/(?<=\s)to="(\/govern\/[^"]+)"/g)].map((m) => m[1]);

  it('renders exactly three card links', () => {
    // CARDINALITY PIN. Three cards, three links. A fourth card added without a link, or a
    // link quietly dropped, shows up here rather than as a dead area of the page.
    expect(targets).toHaveLength(3);
  });

  it('each card is a real router Link, counted independently of the prop name', () => {
    // A SECOND, DISJOINT POPULATION for the same property. If the prop is renamed the
    // target count above goes to 2; if the element is swapped for a plain <div> the
    // element count here goes to 0. One assertion cannot see both.
    expect(strip.match(/<Link\b/g) ?? []).toHaveLength(1); // one shared card component…
    expect(strip.match(/<EvidenceCard\b/g) ?? []).toHaveLength(3); // …rendered three times
    expect(strip).toContain("from 'react-router-dom'");
  });

  it('every path exists as a route in App.tsx', () => {
    const routes = new Set(
      [...app.matchAll(/<Route\s+path="([^"]+)"/g)].map((m) => m[1]),
    );
    expect(routes.size).toBeGreaterThan(50);
    for (const target of targets) {
      const path = target.split('?')[0];
      expect(routes.has(path), `${path} is linked from the evidence strip but is not a route in App.tsx`).toBe(true);
    }
  });

  it('every ?tab= token exists in the DESTINATION surface own tab list', () => {
    // THE DESTINATION END. Checking only that the route exists would have passed happily
    // while `?tab=caller-attribution` landed the reader on the Dashboard.
    const finopsTabs = new Set(
      [...finops.matchAll(/\{\s*id:\s*'([a-z-]+)',\s*label:/g)].map((m) => m[1]),
    );
    expect(finopsTabs.size).toBeGreaterThan(8);
    expect(finopsTabs.has('caller-attribution')).toBe(true);

    const withTab = targets.filter((t) => t.includes('?tab='));
    expect(withTab.length, 'at least one card must deep-link to a tab').toBeGreaterThan(0);
    for (const target of withTab) {
      const tab = new URLSearchParams(target.split('?')[1]).get('tab');
      expect(tab).toBeTruthy();
      if (target.startsWith('/govern/finops')) {
        expect(
          finopsTabs.has(tab!),
          `the strip links to FinOps ?tab=${tab}, which is not one of its tabs`,
        ).toBe(true);
      }
    }
  });

  it('FinOps reads its tab FROM THE URL, or the deep link is decorative', () => {
    // The other half of the cross-reference. Without this, FinOps could revert to
    // `useState` and the deep-link test above would still pass.
    expect(finops).toMatch(/resolveTab\(\s*searchParams\.get\('tab'\)\s*\)/);
    expect(finops).toContain('useSearchParams');
    // And the resolver must validate against the list the nav is built from, not a
    // second hand-kept copy of it.
    expect(finops).toMatch(/TABS\.find\(/);
  });
});

describe('the evaluation card consumes the parent payload rather than re-fetching', () => {
  it('takes evals as a prop', () => {
    expect(strip).toMatch(/evals:\s*AwsEvaluationJobsResponse\s*\|\s*null/);
  });

  it('issues no evaluation read of its own', () => {
    // The whole point: the aggregator above it already fetched `eval_jobs`.
    expect(strip).not.toContain('governEvalsApi');
  });

  it('the Command Center passes its already-fetched eval state down', () => {
    expect(center).toContain('<GovernanceEvidenceStrip evals={liveEvals} />');
    // And that state must really be populated from the aggregator, or the prop is always
    // null and the card is permanently unmeasured.
    expect(center).toContain('setLiveEvals(data.eval_jobs as AwsEvaluationJobsResponse)');
  });
});

describe('the two owned reads stay off the arrival path', () => {
  it('defers them behind a positive timeout', () => {
    const m = strip.match(/const DEFER_MS\s*=\s*(\d+)/);
    expect(m, 'DEFER_MS must exist').toBeTruthy();
    const ms = Number(m![1]);
    // Must land after the Command Center's own staggered fallbacks (250ms and 500ms).
    expect(ms).toBeGreaterThan(500);
  });

  it('actually uses it, rather than declaring it', () => {
    // A constant nobody reads is the shape of a precaution that is not taken.
    expect(strip).toMatch(/setTimeout\([\s\S]{0,600}?\},\s*DEFER_MS\)/);
    expect(strip).toContain('clearTimeout(timer)');
  });

  it('fetches attribution with an explicit window', () => {
    // A cost figure without its window is not comparable to anything, and the same
    // predicate gives different answers at 7/30/90 days.
    expect(strip).toMatch(/const ATTRIBUTION_DAYS\s*=\s*\d+/);
    expect(strip).toContain('attribution(ATTRIBUTION_DAYS)');
    expect(strip).toContain('${ATTRIBUTION_DAYS}d');
  });
});

describe('badges are driven by live, never by a count', () => {
  it('derives each card liveness from the payload live flag', () => {
    for (const expr of [
      /const attrLive\s*=[\s\S]{0,120}?attribution\.live/,
      /const actLive\s*=[\s\S]{0,120}?actions\.live/,
      /const evalLive\s*=[\s\S]{0,120}?evals\.live/,
    ]) {
      expect(strip).toMatch(expr);
    }
  });

  it('never uses a count or a row length as a liveness proxy', () => {
    // The three shapes that would turn a measured zero into a Demo badge.
    for (const bad of [
      /live=\{[^}]*\.total\s*>\s*0/,
      /live=\{[^}]*\.length\s*>\s*0/,
      /(?:attrLive|actLive|evalLive)\s*=[^;]*(?:\.total|\.length)\s*>\s*0/,
    ]) {
      expect(strip).not.toMatch(bad);
    }
  });

  it('withholds the badge entirely when a read has not answered', () => {
    // `null` is neither Live nor Demo. Rendering a badge for it would assert something
    // about data that has not arrived.
    expect(strip).toContain('{live !== null && <LiveDataBadge');
  });

  it('renders no number at all from a payload whose own live is false', () => {
    // THE BADGE IS NOT ENOUGH. On a server-side degrade the response still carries
    // well-typed zeros, so a card reading the raw payload prints `$0.00` / `0` beside a
    // Demo badge — and `$0.00` reads as "nothing was spent", `0` as "no containment ever
    // failed". A badge qualifies provenance; it does not stop a zero asserting a fact.
    expect(strip).toMatch(/const measured\s*=/);
    expect(strip).toMatch(/!p\.live/);

    // Each of the three headline values must come from the GATED payload, never the raw
    // one. This is the assertion that fails if someone reverts to `attribution ? …`.
    expect(strip).toMatch(/const attrValue\s*=\s*attrMeasured\s*\?/);
    expect(strip).toMatch(/const actValue\s*=\s*actMeasured\s*\?/);
    expect(strip).toMatch(/const evalValue\s*=\s*evalMeasured\s*\?/);
  });

  it('gates the sub-lines and caveats on the same rule as the value', () => {
    // The same fabrication one font size down: "0 caller(s) · 0 of 0 kind(s) chargeable"
    // is as much an unearned claim as the headline `$0.00`.
    expect(strip).toMatch(/const attrSub\s*=\s*attrMeasured\s*\?/);
    expect(strip).toMatch(/const actSub\s*=\s*actMeasured\s*\?/);
    expect(strip).toMatch(/const evalSub\s*=\s*evalMeasured\s*\?/);
    expect(strip).toMatch(/const attrCaveat\s*=\s*!attrMeasured/);
    expect(strip).toMatch(/const actWarnings\s*=\s*actMeasured\s*\?/);
    // And a degrade must say WHY, in the server's own words, rather than going blank.
    expect(strip.match(/\.note\s*\?\?/g) ?? []).toHaveLength(3);
  });

  it('shows the unmeasured marker rather than a zero when nothing answered', () => {
    expect(strip).toContain('NOT_MEASURED');
    // Each of the three values must fall back to it, not to a literal 0 or $0.00.
    expect(strip.match(/:\s*NOT_MEASURED/g) ?? []).toHaveLength(3);
    expect(strip).not.toMatch(/\?\s*[^:\n]*:\s*['"`]\$0\.00['"`]/);
  });
});

describe('the attribution card states its tier and its identity', () => {
  it('names Tier 3 / derived on the rendered caveat', () => {
    // This RENDERS, so codeOnly is the right source: an apportionment presented as a
    // metered bill is the misreading the caveat exists to prevent.
    expect(strip).toContain('Tier 3 (derived)');
    expect(strip).toContain('not metered per caller');
  });

  it('surfaces a broken reconciliation instead of publishing the figures quietly', () => {
    expect(strip).toMatch(/!attrMeasured\.reconciles/);
    // The server's own account of what does not add up, not a paraphrase.
    expect(strip).toContain('attrMeasured.reconcile_statement');
  });

  it('names the unapportionable money rather than dropping it', () => {
    expect(strip).toContain('unapportionable_usd');
  });

  it('declares a floor when the record ceiling was hit', () => {
    expect(strip).toContain('total_is_floor');
    expect(strip).toContain('regions_unread');
  });
});

describe('the enforcement card treats a failed action as the finding', () => {
  // THE `actMeasured.` PREFIX IS PART OF EACH ASSERTION, not noise. Reading these fields
  // off the raw `actions` payload would publish a degrade's zeros, so the field and the
  // gate have to be pinned together — asserting the bare field name would pass over
  // exactly the revert this card must not suffer.
  it('reports applied, refused and failed separately', () => {
    for (const field of ['actMeasured.applied', 'actMeasured.refused', 'actMeasured.failed']) {
      expect(strip).toContain(field);
    }
  });

  it('warns on a failed action, an unverified actor and a truncated feed', () => {
    expect(strip).toContain('actMeasured.failed > 0');
    expect(strip).toContain('actMeasured.unverified_actor');
    expect(strip).toContain('actMeasured.unmeasured_blast_radius');
    expect(strip).toContain('actMeasured.truncated');
  });

  it('declares the three counts as FLOORS when an outcome was not recognised', () => {
    // `unclassified` was published by the backend and absent from the TS interface until
    // 2026-11-20, so no consumer could learn the counts were floors — and the server's
    // `note` saying so was rendered by nothing either. The dangerous bucket is `failed`:
    // a failed containment in there reads as zero failures, i.e. "every containment
    // worked". Both ends are checked, because either alone passes while the gap is open.
    const client = codeOnly(readFileSync(join(process.cwd(), 'src', 'api', 'client.ts'), 'utf8'));
    const start = client.indexOf('export interface ControlActionFeed');
    expect(start, 'the feed interface must exist').toBeGreaterThan(-1);
    const iface = client.slice(start, client.indexOf('\n}', start));
    expect(iface).toMatch(/unclassified:\s*number/);

    expect(strip).toContain('actMeasured.unclassified > 0');
    expect(strip).toContain('FLOORS');
  });
});

describe('the strip is mounted and labelled without a sixth zone header', () => {
  it('is rendered by the Command Center', () => {
    expect(center).toContain('GovernanceEvidenceStrip');
    expect(center).toContain("from './GovernanceEvidenceStrip'");
  });

  it('carries a text label rather than a ZoneHeader', () => {
    // This page was reported as too long twice on the day the strip was added. A
    // ZoneHeader costs ~50px of chrome for three cards that already name themselves.
    const start = center.indexOf('<section className="space-y-2">');
    expect(start, 'the evidence section must exist').toBeGreaterThan(-1);
    const end = center.indexOf('</section>', start);
    const section = center.slice(start, end);
    expect(section).toContain('Governance evidence');
    expect(section).toContain('GovernanceEvidenceStrip');
    expect(section).not.toContain('<ZoneHeader');
  });

  it('clamps both prose lines on the card, so one long note cannot stretch the row', () => {
    // AiOpsZone's anchor tiles had exactly this defect the same week: an unclamped
    // backend note in a fifth-width cell made all five tiles tall.
    expect(stripRaw.match(/line-clamp-2/g) ?? []).toHaveLength(2);
    // And the full text has to stay reachable, or clamping destroys information.
    expect(stripRaw.match(/title=\{(?:sub|caveat)\}/g) ?? []).toHaveLength(2);
  });
});
