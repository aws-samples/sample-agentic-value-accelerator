/**
 * Three defects found on the Audit & Incident Response surfaces on 2026-10-26, each of
 * which rendered something nobody measured as if it had been measured.
 *
 * WHAT WAS WRONG
 * --------------
 * D1  AN UNPERSISTED EVENT WAS INDISTINGUISHABLE FROM A RECORDED ONE.
 *     `auditLog.appendAuditEvent` optimistically prepends an event and leaves it in the
 *     snapshot when the POST fails — deliberately, because dropping an operator's just
 *     recorded decision loses it silently. But the row then sat in the same list as rows
 *     read from DynamoDB with no marker, under a Live badge, in a trail the page itself
 *     calls the examiner trail. Worse, `exportEvidenceBundle` wrote
 *     `recordSource: 'Control-plane audit log: GET /api/v1/govern/audit/events'` for it,
 *     because its only input was the FEED's `live` flag — which was legitimately true.
 *     A browser-only event was therefore exportable as a server-sourced record.
 *     `live` is a property of the feed. It is never a property of an individual row.
 *
 * D2  AN UNREADABLE ART. 73 DEADLINE RENDERED AS CALM.
 *     `IncidentPlaybooks.daysBetween` returned `Number.POSITIVE_INFINITY` for an
 *     unparseable date. `Infinity` fails every rung of the urgency ladder
 *     (`<0`, `<=3`, `<=7`) and lands on `'ok'`, which paints a FULL EMERALD progress bar
 *     and the label "Infinity days left". A statutory reporting deadline that could not be
 *     computed is an unknown, and a fall-through must land on neither a reassuring verdict
 *     nor an alarming one. Note the symmetric trap after the fix: `null >= 0 && null <= 7`
 *     is TRUE in JavaScript, so a naive port would have counted an unreadable deadline as
 *     "approaching" instead.
 *
 * D3  `IncidentPlaybooks.tsx` RESTATED ARTICLE 73 FACTS LOCALLY.
 *     It had ZERO imports from euAiActArticle73.ts and typed every fact inline, including
 *     a local `Article73Deadline` interface that shadowed the canonical exported one. Two
 *     restatements were wrong: a 14-day follow-up reporting deadline that does not exist in
 *     the Regulation, and an inverted reading of the Art. 99(6) SME fine rule. The standing
 *     rule is that Article 73 facts live in exactly one module and are imported.
 */
import { describe, expect, it, beforeEach } from 'vitest';
import { readFileSync } from 'fs';
import { join } from 'path';

import {
  isUnpersistedAuditEvent,
  __resetAuditStoreForTests,
  auditBadgeState,
} from '../components/govern/auditLog';
import { buildEvidenceBundle } from '../components/govern/AuditIncidents';
import {
  daysBetween,
  urgencyOf,
  formatDaysRemaining,
} from '../components/govern/safety/IncidentPlaybooks';
import { ART_73_DEADLINES } from '../components/govern/euAiActArticle73';
import { codeOnly } from './sourceText';

const SRC = join(__dirname, '..');

/**
 * COMMENTS STRIPPED, via `codeOnly`, and these gates do not work without it.
 *
 * Every negative assertion below names a string that the source's own comments now QUOTE,
 * because each comment explains the defect it replaced: the Playbooks docblock quotes
 * "within 14 days" and "3% of global annual turnover" verbatim while recording why they were
 * removed, and `interface Article73Deadline` appears in the note about the shadowing. Read
 * raw, every one of those gates would fail on the explanation rather than on any code — and
 * the explanation is the more valuable artefact. See sourceText.codeOnly.
 */
const playbooksSrc = codeOnly(readFileSync(
  join(SRC, 'components', 'govern', 'safety', 'IncidentPlaybooks.tsx'), 'utf-8',
));
const auditSrc = codeOnly(readFileSync(
  join(SRC, 'components', 'govern', 'AuditIncidents.tsx'), 'utf-8',
));

// ────────────────────────── D1: persisted vs not ──────────────────────────

describe('D1 an on-screen audit event that the log has not confirmed storing', () => {
  beforeEach(() => {
    __resetAuditStoreForTests();
  });

  it('is reported unpersisted when its id is in the set, and persisted when it is not', () => {
    const unpersisted = new Set(['ae-local-1']);
    expect(isUnpersistedAuditEvent('ae-local-1', unpersisted)).toBe(true);
    expect(isUnpersistedAuditEvent('ae-from-server', unpersisted)).toBe(false);
  });

  it('an EMPTY set means every row is persisted — absence of doubt is not doubt', () => {
    // The measured-zero half. A store that has confirmed everything must not mark rows.
    expect(isUnpersistedAuditEvent('ae-anything', new Set())).toBe(false);
  });

  it('export states NOT PERSISTED and never claims the audit log, even when the feed IS live', () => {
    // This is the exact combination the old two-arm ternary got wrong: live feed, dead row.
    const bundle = captureExportedBundle(ev('ae-local-1'), /* live */ true, /* persisted */ false);
    expect(bundle.provenance.recordSource).toMatch(/NOT PERSISTED/);
    expect(bundle.provenance.recordSource).not.toMatch(/Control-plane audit log/);
    expect(bundle.provenance.recordSource).toMatch(/one browser session/);
  });

  it('export still names the audit log for a persisted row on a live feed', () => {
    // The inverse guard. Without this, "mark everything unpersisted" would pass the test
    // above while destroying the honest arm.
    const bundle = captureExportedBundle(ev('ae-server-1'), true, true);
    expect(bundle.provenance.recordSource).toMatch(/Control-plane audit log/);
    expect(bundle.provenance.recordSource).not.toMatch(/NOT PERSISTED/);
  });

  it('a non-live feed is still distinguishable from an unpersisted row', () => {
    // Three states, not two: seeded-demo, unpersisted-local, and recorded.
    const seeded = captureExportedBundle(ev('ae-seed-1'), false, true);
    const local = captureExportedBundle(ev('ae-local-2'), false, false);
    expect(seeded.provenance.recordSource).toMatch(/Static demo seed/);
    expect(local.provenance.recordSource).toMatch(/NOT PERSISTED/);
    expect(seeded.provenance.recordSource).not.toEqual(local.provenance.recordSource);
  });

  it('makes no integrity claim in any arm', () => {
    // Guards the original fabricated-evidence defect: 32 bytes from
    // crypto.getRandomValues() shipped as `attestation: { signedBy: 'AVA Platform',
    // algorithm: 'SHA-256', hash }`.
    //
    // THE FIRST VERSION OF THIS TEST WAS WRONG, in the way CLAUDE.md warns about: it
    // asserted `not.toMatch(/SHA-256|signedBy|attestation/i)` over the whole JSON, and
    // failed — because the bundle's HONEST disclaimer says "Not a tamper-evident
    // attestation." A guard broad enough to match the fix is no better than one that
    // cannot fail; it just fails for the wrong reason and pressures the next author to
    // delete the disclaimer. So this asserts the FABRICATION'S SHAPE — the keys a
    // fake digest needs — and separately asserts the disclaimers are still present.
    for (const persisted of [true, false]) {
      const bundle = captureExportedBundle(ev('ae-x'), true, persisted) as Record<string, unknown>;
      // No attestation container, and none of the fields one would carry.
      expect(bundle).not.toHaveProperty('attestation');
      const json = JSON.stringify(bundle);
      expect(json).not.toMatch(/"(attestation|signedBy|algorithm|hash|digest|signature)"\s*:/);
      // And no SHA-256 claimed as something this file DID, as opposed to named as the
      // server-side capability that does not exist yet.
      expect(json).not.toMatch(/"algorithm"/);
      // The positive half: the disclaimers must survive. Deleting them would make the
      // negative assertions above pass vacuously.
      expect(bundle.format).toMatch(/unattested/);
      const prov = bundle.provenance as Record<string, string>;
      expect(prov.whatThisIsNot).toMatch(/Not a tamper-evident attestation/);
      expect(prov.integrityVerification).toMatch(/no integrity claim is made here/);
    }
  });

  it('the trail and the drawer both consult the predicate, not the feed flag', () => {
    // A rendered marker is the only thing that makes this visible to a reader, so the call
    // sites are pinned. `isLive` alone at either site is the defect returning.
    const src = auditSrc;
    const calls = src.match(/isUnpersistedAuditEvent\(/g) ?? [];
    // One in the row map, one in the drawer, one in the export handler.
    expect(calls.length).toBeGreaterThanOrEqual(3);
    expect(src).toMatch(/Not persisted/);
  });
});

// ────────────────────── D2: an unreadable deadline ──────────────────────

describe('D2 an Art. 73 deadline that cannot be computed', () => {
  it('returns null rather than Infinity', () => {
    expect(daysBetween('2026-10-26', 'not-a-date')).toBeNull();
    expect(daysBetween('nonsense', '2026-10-26')).toBeNull();
    expect(daysBetween('2026-10-26', '')).toBeNull();
  });

  it('a measured span still computes, including a measured ZERO and a negative', () => {
    expect(daysBetween('2026-10-26', '2026-10-30')).toBe(4);
    expect(daysBetween('2026-10-26', '2026-10-26')).toBe(0);
    expect(daysBetween('2026-10-26', '2026-10-24')).toBe(-2);
  });

  it('is urgency "unknown" — not "ok" and not "overdue"', () => {
    expect(urgencyOf(null)).toBe('unknown');
    // Both of the wrong answers the fall-through could reach are excluded explicitly.
    expect(urgencyOf(null)).not.toBe('ok');
    expect(urgencyOf(null)).not.toBe('overdue');
  });

  it('is NOT absorbed into "approaching" by null coercion', () => {
    // `null >= 0 && null <= 7` is true in JS. This is the trap a naive Infinity->null port
    // falls into, and it is a worse outcome than the original bug: it invents an obligation.
    expect(urgencyOf(null)).not.toBe('approaching');
  });

  it('still grades measured values exactly as before', () => {
    expect(urgencyOf(-2)).toBe('overdue');
    expect(urgencyOf(0)).toBe('critical');
    expect(urgencyOf(3)).toBe('critical');
    expect(urgencyOf(7)).toBe('approaching');
    expect(urgencyOf(8)).toBe('ok');
  });

  it('labels it as unreadable rather than borrowing a day count', () => {
    expect(formatDaysRemaining(null)).toBe('Deadline unreadable');
    expect(formatDaysRemaining(null)).not.toMatch(/Infinity|days left|overdue/);
    // Measured labels survive.
    expect(formatDaysRemaining(0)).toBe('Due today');
    expect(formatDaysRemaining(-2)).toBe('2d overdue');
    expect(formatDaysRemaining(4)).toBe('4 days left');
  });

  it('renders no progress bar and no big number for an unreadable deadline', () => {
    const src = playbooksSrc;
    // `Math.abs(null)` is 0, which rendered the big number "0" over "days left".
    expect(src).toMatch(/daysRemaining === null \? '—' : Math\.abs\(daysRemaining\)/);
    // The bar is withheld entirely rather than falling through to bg-emerald-400.
    expect(src).toMatch(/\{daysRemaining !== null && \(/);
  });

  it('buckets sum: approaching + overdue + ok + unreadable === total', () => {
    // Three buckets, never two. Driven through the same pure helpers the component uses.
    const deadlines = ['2026-11-30', '2026-10-24', '2026-10-28', 'not-a-date'];
    const today = '2026-10-26';
    let approaching = 0; let overdue = 0; let ok = 0; let unreadable = 0;
    for (const d of deadlines) {
      const u = urgencyOf(daysBetween(today, d));
      if (u === 'unknown') unreadable += 1;
      else if (u === 'overdue') overdue += 1;
      else if (u === 'critical' || u === 'approaching') approaching += 1;
      else ok += 1;
    }
    expect(approaching + overdue + ok + unreadable).toBe(deadlines.length);
    expect(unreadable).toBe(1);
    expect(overdue).toBe(1);
  });
});

// ──────────── D3: Article 73 facts are imported, not restated ────────────

describe('D3 IncidentPlaybooks imports Article 73 facts instead of restating them', () => {
  const src = playbooksSrc;

  it('imports from euAiActArticle73 at all', () => {
    expect(src).toMatch(/from '\.\.\/euAiActArticle73'/);
  });

  it('does not re-declare the canonical Article73Deadline interface name', () => {
    // The local one shadowed the exported one: same name, different shape.
    expect(src).not.toMatch(/interface Article73Deadline\b/);
    expect(src).toMatch(/interface DemoArt73Deadline\b/);
  });

  it('asserts no 14-day follow-up reporting deadline — the Regulation sets none', () => {
    expect(src).not.toMatch(/within 14 days/);
    expect(src).toMatch(/no deadline/);
  });

  it('asserts no fine percentage, rather than a corrected one', () => {
    // Art. 99 was amended by Reg. (EU) 2026/1744 and the amended text has not been read.
    // The honest state is NO figure. A "corrected" percentage would be equally unsourced.
    expect(src).not.toMatch(/3% of global annual turnover/);
    // And it must not have quietly swapped in another number next to the same words.
    const rendered = src.slice(src.indexOf('Penalties sit in Article 99'));
    expect(rendered.slice(0, 400)).not.toMatch(/\d+(\.\d+)?%/);
  });

  it('renders the day counts from ART_73_DEADLINES rather than hand-typed cards', () => {
    expect(src).toMatch(/ART_73_DEADLINES\.filter\(d => d\.days !== null\)/);
    // The three hand-typed <div>2</div> / <div>10</div> / <div>15</div> cards are gone.
    expect(src).not.toMatch(/text-2xl font-bold text-rose-700">2</);
    expect(src).not.toMatch(/text-2xl font-bold text-orange-700">10</);
  });

  it('the imported deadlines really do carry the 2/10/15 limbs, so the render is not empty', () => {
    // Anti-vacuity: if ART_73_DEADLINES were empty the component would render nothing and
    // the assertions above would still pass.
    const days = ART_73_DEADLINES.filter(d => d.days !== null).map(d => d.days);
    expect(days).toContain(2);
    expect(days).toContain(10);
    expect(days).toContain(15);
    expect(days.length).toBeGreaterThanOrEqual(3);
  });

  it('discloses that the periods are outer limits and that the day unit is unverified', () => {
    expect(src).toMatch(/outer limits, not budgets/i);
    expect(src).toMatch(/ART_73_DAY_UNIT_UNVERIFIED/);
  });

  it('badges the seeded deadline fixtures where they are rendered', () => {
    // The only badge on the page named SSM/EventBridge/Lambda on the page header, so the
    // countdown table — the most alarming content — was covered by nothing relevant.
    expect(src).toMatch(/MOCK_DEADLINES, dated relative to today/);
    expect(src).toMatch(/overdue BY CONSTRUCTION/);
  });
});

// ──────── D4: the panel badge must not disagree with the page header ────────

describe('D4 AuditMetricsPanel badges the feed with the same rule as the page header', () => {
  const src = codeOnly(readFileSync(
    join(SRC, 'components', 'govern', 'metrics', 'AuditMetricsPanel.tsx'), 'utf-8',
  ));

  it('selects its badge arm from auditBadgeState, not from bare isLive', () => {
    // MEASURED on this machine at 22:15 on 2026-10-26: GET /govern/audit/events/feed
    // returned live: true, seeded: 4, measured: 17, total: 21. Under `isLive ? Live : Demo`
    // this panel rendered "Live (Audit API) · Audit trail: 21 live events" while the page
    // header rendered "Demo · 4 of 21 events are demo seed data" — one feed, two verdicts,
    // on one screen, with MTTR derived over the seeded rows under the measured claim.
    expect(src).toMatch(/auditBadgeState/);
    expect(src).toMatch(/badgeState === 'live'/);
    expect(src).toMatch(/badgeState === 'seeded'/);
    // The old selector must be gone from the badge decision.
    expect(src).not.toMatch(/\{isLive \? \(\s*<LiveDataBadge/);
  });

  it('does not re-implement the live-and-not-seeded rule locally', () => {
    // A second copy of a correctness-critical condition is one careless edit from false.
    expect(src).not.toMatch(/seeded === 0/);
    expect(src).not.toMatch(/\.seeded\s*===\s*0/);
  });

  it('the imported rule really does treat measured-and-seeded as not live', () => {
    // Anti-vacuity for the gate above: if auditBadgeState returned 'live' for seeded data,
    // importing it would be worse than the inline ternary.
    expect(auditBadgeState({ live: true, seeded: 4, total: 21, measured: 17 } as never)).toBe('seeded');
    expect(auditBadgeState({ live: true, seeded: 0, total: 21, measured: 21 } as never)).toBe('live');
    // A measured ZERO on a live table stays live.
    expect(auditBadgeState({ live: true, seeded: 0, total: 0, measured: 0 } as never)).toBe('live');
    // A failed read is neither.
    expect(auditBadgeState(null)).toBe('unmeasured');
    expect(auditBadgeState({ live: false, seeded: 0, total: 3, measured: 3 } as never)).toBe('unmeasured');
  });

  it('still keeps isLive as the gate for WHETHER to compute over the feed', () => {
    // The fix must not throw away the live flag: it is the right gate for data, just not
    // for the pill. A table that answered with some seeded rows still has rows worth
    // computing over - badged Demo.
    expect(src).toMatch(/isLive \? liveEvents : undefined/);
  });
});

// ─────────────────────────────── helpers ───────────────────────────────

/** Minimal AuditEvent-shaped row. Only the fields the builder reads. */
function ev(id: string) {
  return {
    id,
    ts: '2026-10-26T14:51:38',
    category: 'approval',
    severity: 'low',
    summary: 'Handoff decision recorded',
    actor: 'operator@example.invalid',
    action: 'handoff-resolve',
    agent: undefined,
    evidence: undefined,
    decisionContext: undefined,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
  } as any;
}

/**
 * The bundle content, with no DOM involved.
 *
 * `exportEvidenceBundle` writes a Blob and clicks an anchor, and this project's vitest
 * environment is `node` with no jsdom installed, so driving the download is not possible
 * here. `buildEvidenceBundle` is the pure half, extracted for exactly this reason.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function captureExportedBundle(event: any, live: boolean, persisted: boolean) {
  return buildEvidenceBundle(event, live, persisted);
}
