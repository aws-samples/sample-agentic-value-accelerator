/**
 * GATE: every `LiveDataBadge` in the AI Ops hub must be wired to a liveness flag.
 *
 * WHY A SOURCE-SCANNING RATCHET AND NOT A REQUIRED PROP
 * -----------------------------------------------------
 * `LiveDataBadge` degrades to the Demo badge on an explicit `live={false}` and on nothing
 * else — an omitted `live` keeps the green pill unconditionally. Measured 2026-10-24: 22
 * instances across the AI Ops hub rendered with no `live=` prop at all (OpsMetrics 10,
 * CapacityPlanning 5, OpsOverview 5, FleetHealth 2), and 24 more across the rest of the
 * folder. (The OpsOverview 5 are no longer countable anywhere: that file was deleted on
 * 2026-10-26 as unmounted dead code. The 2026-10-24 figure is left as measured rather than
 * revised down, because it is a historical measurement, not a current inventory.) Most sat inside an `if` that happened to be correct, so nothing was visibly
 * wrong — and that is exactly the problem: the badge's honesty was a property of the
 * surrounding markup, one careless edit from being false, with no mechanism that could
 * ever report it.
 *
 * 2026-10-26: the other 24 were worked through. 22 are now bound to their own payload's
 * measured flag and 2 are documented findings — see `KNOWN_UNWIRED`. Three hardcoded-
 * `live: false` traps were found and avoided during that pass (`useComplianceMapping`,
 * `useEscalationPolicies`, `useRunbookExecutions` — all in `useOpsLiveData.ts`); each
 * returns a literal `false` for `live` while spreading a genuinely measured `measured`
 * from `classifyRead`, so the correct binding is one identifier away from one that would
 * have pinned the badge on Demo forever.
 *
 * Making the prop REQUIRED on the component is the right end state and is not available
 * here: there are 422 instances repo-wide, the component is shared by every Govern module,
 * and several of those modules are being edited concurrently. That is a platform-wide change
 * and belongs in its own pass. Recorded as debt, not done quietly.
 *
 * So the invariant is enforced by reading the source, as a RATCHET:
 *
 *   - `ENFORCED_AT_ZERO` — the files this pass fixed. Any unwired badge is a failure.
 *   - `KNOWN_UNWIRED`    — the rest of the folder, with its measured count. A count may
 *                          only ever go DOWN. A file not in the map may have none.
 *
 * The ratchet is the load-bearing part. Scoping the gate to only the files that were fixed
 * would leave the folder's other 24 unwired badges invisible AND let the 23rd be added to
 * any other file in it. Naming them with a ceiling means a new one cannot be added anywhere,
 * the existing ones are disclosed rather than hidden, and fixing one is rewarded by having
 * to lower the number.
 *
 * THIS TEST MUST BE ABLE TO FAIL, and it is self-verifying: it feeds itself a synthetic
 * unwired badge and asserts it is caught, and it asserts a FLOOR on how many badges it
 * found so a parser that matched nothing cannot pass vacuously.
 */

import { describe, expect, it } from 'vitest';
import { readFileSync, readdirSync } from 'fs';
import { join } from 'path';

const OPS_DIR = join(__dirname, '..', 'components', 'govern', 'operations');
const HUB_FILE = join(__dirname, '..', 'components', 'govern', 'OperationsLanding.tsx');

/**
 * Files this pass wired. Zero tolerance.
 *
 * The first four are the files the original audit measured. `AlertCenter`,
 * `IncidentManagement` and `RunbookCenter` were also edited in that pass.
 *
 * The eight below the blank line were in `KNOWN_UNWIRED` and reached zero on 2026-10-26,
 * when the remaining 24 were worked through. They move here rather than merely being
 * deleted from the ratchet, because the ratchet's "not in KNOWN_UNWIRED" branch and this
 * list enforce the same thing and this one says WHY the file is at zero.
 */
const ENFORCED_AT_ZERO = [
  'operations/OpsMetrics.tsx',
  'operations/CapacityPlanning.tsx',
  // `operations/OpsOverview.tsx` was here and is DELETED (2026-10-26). Its 5 badges are
  // gone with the file, so the ratchet's total drops by 5 for a real reason rather than by
  // someone lowering a floor. Removing the entry is required, not cosmetic: the scanner
  // reads each listed file off disk, so leaving it would fail with ENOENT instead of
  // reporting anything about badge wiring.
  'operations/FleetHealth.tsx',
  'operations/AlertCenter.tsx',
  'operations/IncidentManagement.tsx',
  'operations/RunbookCenter.tsx',
  'OperationsLanding.tsx',

  'operations/RemediationPlaybooks.tsx',
  'operations/ServiceMap.tsx',
  'operations/AgentResourceInventory.tsx',
  'operations/AgenticEndpoints.tsx',
  'operations/AttestationWorkflow.tsx',
  'operations/ChangeManagement.tsx',
  'operations/OpsCompliance.tsx',
  'operations/ReportsOverview.tsx',

  // Added 2026-10-26, wired from the first commit rather than retrofitted. Both render a
  // measurement that previously had no consumer at all.
  //
  // `GuardrailEfficacy` is the one to watch here: its payload carries TWO independent
  // liveness flags — the response's own `live` (the FLEET probe run, a claim about this
  // estate) and `mechanism.live` (a claim about AWS, measured against a disposable
  // guardrail). They have the same shape and the mechanism one always looks better, so a
  // badge bound to the wrong one is the specific failure that file exists to prevent. The
  // scanner cannot tell which flag a `live=` names, so it only enforces that one is passed;
  // the binding itself is covered by `test_guardrail_efficacy_surface.test.ts`.
  'operations/GuardrailEfficacy.tsx',
  'operations/AgentAttribution.tsx',
];

/**
 * What is left. **These numbers may only go down.**
 *
 * Measured 2026-10-24 at 24 badges across 10 files; re-measured 2026-10-26 at 2 across 2.
 * The 22 that were wired each bound to the liveness of the payload that produced its own
 * number. Two did not, and both are findings rather than remaining work:
 *
 * `OnCallCenter.tsx` - the PagerDuty connector card. Its payload is
 * `MultiCloudConnectorStatus` from `GET /govern/pagerduty/status`, which carries NO
 * liveness field at all (`provider`, `label`, `connected`, `configured`, `source`,
 * `detail`, `last_sync`, `auth_state`, `auth_detail`). The tempting candidate is
 * `connected`, and it is wrong: a status read that succeeds with `connected: false` is
 * MEASURED data - the card honestly renders "configured, but not connected" from it - so
 * binding it would encode "PagerDuty refused our token" as "AVA measured nothing". The
 * sibling schedules payload's `live` belongs to a different number. Per the doctrine, a
 * badge whose own payload has no flag to bind is reported, not guessed at; the real fix is
 * for that endpoint to return the standard `live`/`source`/`note` triple.
 *
 * `useOpsLiveData.ts` - NOT A BADGE. The single match is inside a doc comment at the top
 * of the file (`isLive ? <LiveDataBadge/> : <MockDataBadge/>`, illustrating the rule). The
 * scanner reads source text and does not strip comments, so it counts. Left at 1 rather
 * than edited away or special-cased: rewriting a comment to satisfy a scanner teaches the
 * wrong lesson, and making the parser comment-aware is a real change to a gate that is
 * currently working. The cost is disclosed - this ceiling of 1 would also shelter one
 * genuinely unwired badge added to this file - and that is the honest trade, not a
 * silent one.
 */
const KNOWN_UNWIRED: Record<string, number> = {
  'operations/OnCallCenter.tsx': 1,
  'operations/useOpsLiveData.ts': 1,
};

/**
 * Every `<LiveDataBadge ...>` occurrence in `source`, as the raw text of its opening tag.
 *
 * Deliberately NOT a regex over the whole tag: a JSX attribute value can contain `>`
 * (`source={count > 0 ? 'a' : 'b'}`), template literals and nested JSX, so
 * `<LiveDataBadge[^>]*>` would truncate the tag and miss a `live=` that is really there —
 * a FALSE FAILURE, which is how a gate gets deleted. This walks the tag tracking brace
 * depth so it ends at the real tag close.
 */
export function liveDataBadgeTags(source: string): string[] {
  const tags: string[] = [];
  const needle = '<LiveDataBadge';
  let from = 0;
  for (;;) {
    const start = source.indexOf(needle, from);
    if (start === -1) break;
    // Guard against a longer identifier, e.g. a hypothetical <LiveDataBadgeRow>.
    const after = source[start + needle.length];
    if (after !== undefined && /[A-Za-z0-9_]/.test(after)) {
      from = start + needle.length;
      continue;
    }
    let depth = 0;
    let i = start + needle.length;
    for (; i < source.length; i += 1) {
      const ch = source[i];
      if (ch === '{') depth += 1;
      else if (ch === '}') depth -= 1;
      else if (ch === '>' && depth === 0) break;
    }
    tags.push(source.slice(start, i + 1));
    from = i + 1;
  }
  return tags;
}

/** Does this opening tag carry a `live` prop? */
export function tagHasLiveProp(tag: string): boolean {
  // `live={...}` / `live="..."`, the JSX boolean shorthand `live`, or a spread that could
  // supply it. The spread arm is permissive on purpose: `{...props}` may legitimately carry
  // `live`, and for a gate whose job is to stay switched on, a false failure costs more than
  // a narrow miss. The shorthand counts because `live` alone IS an explicit `live={true}`.
  if (/(^|[\s{])live\s*=/.test(tag)) return true;
  if (/(^|\s)live(\s|\/|>)/.test(tag)) return true;
  return /\{\s*\.\.\./.test(tag);
}

function sourceFiles(): { name: string; source: string }[] {
  const files = readdirSync(OPS_DIR)
    .filter(f => f.endsWith('.tsx') || f.endsWith('.ts'))
    .map(f => ({ name: `operations/${f}`, source: readFileSync(join(OPS_DIR, f), 'utf-8') }));
  files.push({ name: 'OperationsLanding.tsx', source: readFileSync(HUB_FILE, 'utf-8') });
  return files;
}

function unwiredCounts(): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const { name, source } of sourceFiles()) {
    const n = liveDataBadgeTags(source).filter(t => !tagHasLiveProp(t)).length;
    if (n > 0) counts[name] = n;
  }
  return counts;
}

const WHY =
  'A LiveDataBadge with no `live=` prop cannot degrade: it renders the green "Live" pill '
  + 'unconditionally, so its honesty depends entirely on the `if` around it. Pass that '
  + "payload's OWN liveness flag — never a sibling payload's — e.g. `live={isQuotasLive}`. "
  + 'If the badge is genuinely unconditional it is not a Live badge; use the right member of '
  + 'the vocabulary (MockDataBadge / PendingDataBadge).';

describe('AI Ops hub: LiveDataBadge liveness wiring', () => {
  it('the fixed files have no unwired badge at all', () => {
    const counts = unwiredCounts();
    const offenders = ENFORCED_AT_ZERO.filter(f => (counts[f] ?? 0) > 0).map(
      f => `${f}: ${counts[f]} unwired`,
    );
    expect(offenders, WHY).toEqual([]);
  });

  it('no NEW unwired badge anywhere in the hub — the ratchet', () => {
    const counts = unwiredCounts();
    const regressions: string[] = [];
    for (const [file, n] of Object.entries(counts)) {
      if (ENFORCED_AT_ZERO.includes(file)) continue; // covered by the test above
      const ceiling = KNOWN_UNWIRED[file];
      if (ceiling === undefined) {
        regressions.push(`${file}: ${n} unwired, and this file is not in KNOWN_UNWIRED`);
      } else if (n > ceiling) {
        regressions.push(`${file}: ${n} unwired, ceiling is ${ceiling}`);
      }
    }
    expect(
      regressions,
      `${WHY}\n\nKNOWN_UNWIRED is a RATCHET: raising a number is not an acceptable fix. `
        + 'Wire the badge, then lower the number.',
    ).toEqual([]);
  });

  it('the ratchet baseline is not stale — a fixed file must be removed from it', () => {
    // Keeps the baseline honest in the other direction: once a file reaches zero, leaving it
    // in the map would let a regression back in silently under its old ceiling.
    const counts = unwiredCounts();
    const stale = Object.keys(KNOWN_UNWIRED).filter(f => (counts[f] ?? 0) === 0);
    expect(
      stale,
      'These files now have zero unwired badges. Delete them from KNOWN_UNWIRED so the '
        + 'ceiling cannot shelter a future regression.',
    ).toEqual([]);
  });

  /**
   * The FLOOR. Without it, deleting every badge — or breaking `liveDataBadgeTags` so it
   * matches nothing — would make every test above pass vacuously. 60 rather than the 81
   * currently found, so ordinary churn does not trip it while a wholesale parse failure does.
   */
  it('finds a plausible number of badges, so it cannot pass by matching nothing', () => {
    const total = sourceFiles().reduce(
      (sum, { source }) => sum + liveDataBadgeTags(source).length,
      0,
    );
    expect(total).toBeGreaterThanOrEqual(60);
  });

  it('the gate detects an unwired badge', () => {
    const tags = liveDataBadgeTags('<div><LiveDataBadge source="AWS Service Quotas" /></div>');
    expect(tags).toHaveLength(1);
    expect(tagHasLiveProp(tags[0])).toBe(false);
  });

  it('the gate accepts a wired badge, including a multi-line one', () => {
    const wired = `
      <LiveDataBadge
        live={isQuotasLive}
        source="AWS Service Quotas"
        detail="92 quotas"
      />`;
    const tags = liveDataBadgeTags(wired);
    expect(tags).toHaveLength(1);
    expect(tagHasLiveProp(tags[0])).toBe(true);
  });

  it('the gate accepts the JSX boolean shorthand', () => {
    expect(tagHasLiveProp('<LiveDataBadge live source="x" />')).toBe(true);
  });

  it('the gate is not fooled by a > inside an attribute expression', () => {
    // The exact shape a naive `<LiveDataBadge[^>]*>` would truncate before `live=`.
    const tricky = `<LiveDataBadge source={count > 0 ? 'a' : 'b'} live={someFlag} />`;
    const tags = liveDataBadgeTags(tricky);
    expect(tags).toHaveLength(1);
    expect(tagHasLiveProp(tags[0])).toBe(true);
  });

  it('the gate does not count a prop merely named "livelihood"', () => {
    expect(tagHasLiveProp('<LiveDataBadge livelihood={x} />')).toBe(false);
  });
});
