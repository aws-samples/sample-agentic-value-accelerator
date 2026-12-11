/**
 * THE INTEGRATIONS TAB RENDERS MEASURED CONNECTOR STATE, AND NOTHING ON IT FAKES AN ACT.
 *
 * Three defects on one tab of `ModelOperations.tsx`, all removed 2026-11-16, all found by an
 * audit agent reading the handlers rather than by any gate:
 *
 *  1. A FAKE CONNECTION TEST. Each card carried a `Test` button whose whole handler slept
 *     1.5s and then read back the FIXTURE'S OWN `status` field:
 *
 *         setTimeout(() => showToast(`${integration.name} test ${
 *           integration.status === 'active' ? 'successful' : 'failed'}`, ...), 1500);
 *
 *     Clicking Test on ServiceNow printed "ServiceNow test successful" having contacted
 *     nothing. A `SeededPanel` above it already said "no live probe is performed here" and a
 *     code comment described the timer exactly — AND THAT WAS NOT ENOUGH, which is the
 *     reusable lesson. A footnote does not undo an assertion, and the assertion is the thing
 *     an operator acts on.
 *
 *  2. A FAKE SAVE, OVER CREDENTIAL INPUT. The Configure modal rendered the fixture's config
 *     as editable `<input>`s (including a ServiceNow instance host) and ended in
 *     `onClick={() => { showToast('Configuration saved', 'success'); ... }}`. It also
 *     carried no badge: a full-screen overlay covers the tab-level disclosure, so the one
 *     place a reader could have learned it was a fixture was hidden behind the form they
 *     were typing into.
 *
 *  3. A FAKE POPULATION. "6 of 7 integrations marked active in the fixture" against a
 *     MEASURED 0 of 6 connected — the flattering inverse of the truth. Four of the seven
 *     (Jira, Slack, email, PowerBI, Splunk) have no connector anywhere in this platform.
 *
 * WHAT REPLACED THEM, verified by driving the running app on 2026-11-16, not by reading:
 * the tab reads `GET /govern/multicloud/status` on an explicit button and renders
 * "0 of 6 providers returned data. 2 hold credentials the provider rejected. 4 are not
 * configured.", with a read-only Details modal.
 *
 * NEGATIVE ASSERTIONS RUN OVER `codeOnly`, because the docblocks in the component QUOTE the
 * deleted handlers so the next reader can see what was wrong. Over raw source they would be
 * permanently red; `codeOnly` strips exactly those comments, which is what makes the pairing
 * correct here rather than vacuous — each banned string also has a live code counterpart
 * that would reappear with the defect.
 */

import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { join } from 'path';
import { codeOnly } from './sourceText';

const SRC = join(__dirname, '..', 'components', 'govern', 'ModelOperations.tsx');
const raw = readFileSync(SRC, 'utf8');
const code = codeOnly(raw);

describe('no handler on the Integrations tab fabricates an act', () => {
  it('the fake connection test is gone', () => {
    expect(code).not.toContain('test successful');
    // The template that produced it. Banning the rendered phrase alone would miss a
    // reconstruction through a different ternary.
    expect(code).not.toMatch(/'successful'\s*:\s*'failed'/);
    expect(code).not.toMatch(/Testing \$\{/);
  });

  it('the fake save is gone, and so is the form it saved nothing from', () => {
    expect(code).not.toContain('Configuration saved');
    expect(code).not.toContain('Save Changes');
    expect(code).not.toContain('Integration added');
    // No editable field anywhere in the connector modal. Asserted on the construct, since
    // the defect was specifically that a user could TYPE A HOSTNAME into a discarding form.
    const start = code.indexOf('selectedConnector && (');
    expect(start, 'the connector modal must exist').toBeGreaterThan(-1);
    const modal = code.slice(start, start + 4000);
    expect(modal, 'window missed the modal').toContain('Provider token issued');
    expect(modal).not.toContain('<input');
    expect(modal).not.toContain('defaultValue');
  });

  it('the component no longer imports the INTEGRATIONS fixture', () => {
    // The population IS the response now. An import left behind is how a fixture creeps
    // back in as a "fallback".
    expect(code).not.toMatch(/\bINTEGRATIONS\b/);
    expect(code).not.toMatch(/type Integration\b/);

    // The four providers with no connector must not be rendered AS CONNECTORS. Scoped to
    // the Integrations tab, not the file: my first version banned them file-wide and went
    // red on `:780`, where the Issues tab's SeededPanel legitimately names
    // "Issue tracker (ServiceNow / Jira)" as the substrate it WOULD need. Naming an absent
    // integration as a stated dependency is honest; rendering it as a connector card with
    // a status is not. A whole-file ban could not tell those apart.
    const tabStart = code.indexOf("activeTab === 'integrations'");
    expect(tabStart, 'the integrations tab must exist').toBeGreaterThan(-1);
    const tab = code.slice(tabStart, tabStart + 6000);
    expect(tab, 'window missed the tab').toContain('Read connector status');
    for (const absent of ['Jira', 'Slack', 'Power BI', 'Splunk']) {
      expect(tab, `${absent} has no connector in this platform`).not.toContain(absent);
    }
  });
});

describe('the connector read is explicit, because it authenticates outbound', () => {
  it('no effect fetches it — the GET attempts a token exchange per configured provider', () => {
    // NOT a cost rule: `auth_state` is the measured outcome of the last token exchange, so
    // this endpoint authenticates against systems AVA does not own, and repeated failed
    // auth can be rate-limited by the provider. An effect-driven read would do that on
    // every arrival at the tab.
    const effects = [...code.matchAll(/useEffect\(/g)].map(m => code.slice(m.index!, m.index! + 1200));
    expect(effects.length, 'the component must still have effects or this is vacuous')
      .toBeGreaterThan(0);
    for (const body of effects) {
      expect(body, 'an effect reads the connector status').not.toContain('multicloudApi');
    }
    // It is reached from exactly one place, and that place is a callback behind a button.
    expect((code.match(/multicloudApi\.status\(\)/g) ?? [])).toHaveLength(1);
    expect(code).toContain('const readConnectors = useCallback(');
    expect(code).toContain('onClick={readConnectors}');
  });

  it('the unread state is its own arm, not an empty result', () => {
    // "Not asked for" is not "nothing connected". Four arms: unread, loading, failed, read.
    //
    // SAME CORRECTION AS THE CENSUS TEST ABOVE: `toContain('connectorsFailed')` SURVIVED a
    // mutation that replaced the arm's condition with `false ?`, because the state
    // declaration and its setter stay behind. A symbol's presence is not its use. Assert
    // the CONDITION drives a ternary, and assert the arm's own rendered text.
    expect(code).toMatch(/\{!connectorsRequested \?/);
    expect(code).toMatch(/\) : connectorsFailed \?/);
    expect(code).toMatch(/\) : connectorsLoading && !connectors \?/);
    expect(code).toContain('Read connector status');
    // The failed arm's distinction must RENDER -- an absent measurement is not a measured
    // zero, and that sentence is the only thing separating them on screen.
    expect(code).toContain('absent measurement, not a measured zero');
    // The warning about what the read does must RENDER, not sit in a comment.
    expect(code).toContain('not a passive read');
  });
});

describe('the census is counted, never ORed', () => {
  it('the headline reads `counts`, not the envelope `live` flag', () => {
    // The response type says it in its own docblock: `live` is a FLOOR ("at least one
    // provider returned data") and cannot tell 1 of 6 from 6 of 6. A surface badging the
    // envelope would call a 1-of-6 estate live.
    // MY FIRST VERSION OF THIS TEST SURVIVED THE MUTATION IT WAS WRITTEN FOR, and the
    // reason is a rule already recorded in this repo: THE PURE FUNCTION CAN BE FULLY
    // COVERED WHILE THE CALL SITE IS UNVERIFIED. I asserted the `connectorCensus` memo
    // existed, that the phrase "providers returned data" existed, and that the memo
    // prefers `counts` -- all four of which stayed true when the HEADLINE was rewritten to
    // `{connectors?.live ? 'all' : 'no'} providers returned data`. The memo survived; the
    // render was the thing that went wrong. So assert what is INTERPOLATED, not what exists.
    const headStart = code.indexOf('providers returned data');
    expect(headStart, 'the headline must exist').toBeGreaterThan(-1);
    const headline = code.slice(Math.max(0, headStart - 400), headStart + 300);
    expect(headline, 'the headline must interpolate the counted census')
      .toContain('{connectorCensus.connected} of {connectorCensus.total}');
    expect(headline, 'the headline must not badge the envelope `live` flag')
      .not.toMatch(/connectors\??\.?\.live/);

    // The derived fallback must COUNT the rows rather than default to zero, because
    // "0 connected" and "we could not count" are different statements.
    expect(code).toContain('rows.filter(r => r.connected).length');
    expect(code).toMatch(/if \(connectors\.counts\) return connectors\.counts/);
  });

  it('a connector has THREE states, because configured and rejected overlap', () => {
    // A two-arm connected/not-connected pill renders a rejected credential identically to
    // an absent one -- and 2 of the 6 providers here are exactly the first case.
    expect(code).toContain('credentials rejected');
    expect(code).toContain('not configured');
    expect(code).toMatch(/c\.connected \?[\s\S]{0,120}c\.configured \?/);
  });

  it('a null last_sync renders as "never", not as a blank or an epoch date', () => {
    expect(code).toMatch(/c\.last_sync\s*\?[\s\S]{0,120}:\s*'never'/);
  });

  it('the badge rides INSIDE the modal, where the overlay cannot hide it', () => {
    const start = code.indexOf('selectedConnector && (');
    const modal = code.slice(start, start + 4000);
    expect(modal).toContain('<ProvenanceBadge');
    expect(modal).toContain('read-only');
  });
});

describe('the corrections read as history, not as instruction', () => {
  it('each supersession marker precedes the handler it quotes', () => {
    // ORDER is the only assertion that can fail for a claim living in a comment: the quotes
    // must survive so the next reader can see the defect, and `codeOnly` strips them.
    const pairs: [string, string][] = [
      // The quoted handler WRAPS in the docblock, so `test ${integration.name}` never
      // appears as a contiguous substring -- my first attempt asserted exactly that and
      // failed with `expected -1 to be greater than -1`, i.e. BOTH sides missing, which is
      // the shape that would have passed silently had I used a laxer matcher.
      ['THIS TAB USED TO RENDER A FIXTURE', '${integration.name} test ${'],
      ['THE SECOND FABRICATED ACT ON THIS SURFACE', "showToast('Configuration saved'"],
      ['THE ADD INTEGRATION MODAL WAS DELETED', "showToast('Integration added (demo)')"],
    ];
    for (const [marker, quoted] of pairs) {
      const m = raw.indexOf(marker);
      const q = raw.indexOf(quoted);
      expect(m, `marker missing: ${marker}`).toBeGreaterThan(-1);
      expect(q, `quote missing: ${quoted}`).toBeGreaterThan(-1);
      expect(m, `${marker} must precede its quote`).toBeLessThan(q);
    }
  });
});
