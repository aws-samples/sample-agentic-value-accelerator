/**
 * Property-based tests for `components/govern/agentKillSwitchDerive.ts`.
 *
 * This module guards a DESTRUCTIVE control: a live arm attaches an IAM Deny to a real
 * agent's execution role. vitest here runs `src/**\/*.test.ts` with no jsdom and no RTL,
 * so the panel itself cannot be tested — which is precisely why every gate lives in a
 * pure module and is asserted here over generated inputs rather than one happy example.
 *
 * The properties, each one a rule the UI would otherwise be trusted to remember:
 *
 *   1. `armedDisplay` reports `armed` for `armed === true` and for NOTHING else. In
 *      particular `armed: null` is UNKNOWN, never "not armed" — a false all-clear on the
 *      one control an operator checks during an incident.
 *   2. `armed: false` without a live IAM read is also UNKNOWN. An absent reading and a
 *      measured absence are different claims.
 *   3. `limbRows` is structurally incapable of hiding a limb: all three HKMA R.4.3 limbs
 *      always render, and one the response omitted is `unreported` — never `applied`.
 *   4. `armVerdict` can never return `armed` for a dry run, whatever the limbs say.
 *   5. A LIVE run that applied nothing is `live-no-effect`, i.e. it is named rather than
 *      allowed to look like a success.
 *   6. `confirmationSatisfied` is exact and case-sensitive, and never passes on an empty
 *      target id.
 *   7. `previewKey` changes whenever any input the live arm would send changes, so a
 *      preview can never vouch for inputs it did not cover.
 *   8. `killSwitchAgentId` refuses to guess an id for an unrecognised platform.
 *   9. `reasonProblem` accepts exactly the range the backend accepts.
 *  10. `armabilityFromDimension` promotes nothing to `ready` but a `ready` finding.
 */

import { describe, it, expect } from 'vitest';
import * as fc from 'fast-check';
import {
  ARMABILITY_FINDING_ITEM,
  KILL_SWITCH_LIMBS,
  MAX_REASON_LENGTH,
  MIN_REASON_LENGTH,
  armVerdict,
  armabilityFromDimension,
  armedDisplay,
  confirmationSatisfied,
  disarmVerdict,
  killSwitchAgentId,
  killSwitchTargets,
  limbRows,
  parseSessionIds,
  previewKey,
  reasonProblem,
  responseTimestamp,
  unreportedLimbs,
} from '../components/govern/agentKillSwitchDerive';
import type {
  AgentKillSwitchResponse,
  AgentKillSwitchState,
  AwsDiscoveredAgent,
  DimensionFinding,
  DimensionScore,
  KillSwitchLimbName,
  KillSwitchLimbOutcome,
  KillSwitchLimbResult,
} from '../api/client';

// ---------------------------------------------------------------------------
// Factories. Defaults are deliberately boring, so each test overrides only the
// one field it is actually about.
// ---------------------------------------------------------------------------

function mkState(over: Partial<AgentKillSwitchState> = {}): AgentKillSwitchState {
  return {
    agent_id: 'agentcore-abc123',
    armed: false,
    live: true,
    source: 'iam',
    ...over,
  };
}

function mkLimb(
  limb: KillSwitchLimbName,
  outcome: KillSwitchLimbOutcome,
  over: Partial<KillSwitchLimbResult> = {},
): KillSwitchLimbResult {
  return { limb, outcome, detail: `${limb} ${outcome}`, ...over };
}

function mkResp(over: Partial<AgentKillSwitchResponse> = {}): AgentKillSwitchResponse {
  return {
    agent_id: 'agentcore-abc123',
    dry_run: true,
    limbs: [],
    armed: false,
    reason: 'containment test',
    at: '2026-10-21T00:00:00Z',
    ...over,
  };
}

function mkDimension(findings: DimensionFinding[]): DimensionScore {
  return {
    dimension: 'killswitch_ready',
    label: 'Kill Switch Readiness',
    description: 'Can this deployment stop an agent',
    score: 50,
    weight: 0.2,
    weighted_contribution: 10,
    findings,
    recommendations: [],
    items_assessed: 3,
    items_compliant: 1,
    live: true,
    source: 'iam',
  };
}

const outcomeArb: fc.Arbitrary<KillSwitchLimbOutcome> = fc.constantFrom(
  'planned', 'applied', 'skipped', 'failed', 'unavailable',
);
const limbNameArb: fc.Arbitrary<KillSwitchLimbName> = fc.constantFrom(...KILL_SWITCH_LIMBS);

// ---------------------------------------------------------------------------
// 1 + 2. armedDisplay — the honesty gate on `armed`.
// ---------------------------------------------------------------------------

describe('armedDisplay', () => {
  it('reports `armed` for armed === true and for nothing else', () => {
    fc.assert(
      fc.property(
        fc.constantFrom<boolean | null | undefined>(true, false, null, undefined),
        fc.boolean(),
        (armed, live) => {
          const view = armedDisplay(mkState({ armed: armed as AgentKillSwitchState['armed'], live }));
          expect(view.key === 'armed').toBe(armed === true);
        },
      ),
    );
  });

  it('renders armed: null as UNKNOWN, and says it is not an all-clear', () => {
    const view = armedDisplay(mkState({ armed: null, live: false, source: 'unavailable' }));
    expect(view.key).toBe('unknown');
    expect(view.label).toBe('UNKNOWN');
    // The wording matters as much as the key: this basis string is the thing an operator
    // reads during an incident.
    expect(view.basis).toMatch(/NOT a statement that the kill switch is off/i);
    expect(view.basis).not.toMatch(/not armed/i);
  });

  it('never renders armed: null as not-armed, for any other field combination', () => {
    fc.assert(
      fc.property(fc.boolean(), fc.string(), (live, source) => {
        expect(armedDisplay(mkState({ armed: null, live, source })).key).not.toBe('not-armed');
      }),
    );
  });

  it('treats armed: false without a live IAM read as UNKNOWN, not as a measured absence', () => {
    expect(armedDisplay(mkState({ armed: false, live: false })).key).toBe('unknown');
    expect(armedDisplay(mkState({ armed: false, live: true })).key).toBe('not-armed');
  });

  it('always supplies a basis, so no state is shown without its grounds', () => {
    fc.assert(
      fc.property(
        fc.constantFrom<boolean | null>(true, false, null),
        fc.boolean(),
        (armed, live) => {
          expect(armedDisplay(mkState({ armed, live })).basis.length).toBeGreaterThan(0);
        },
      ),
    );
  });
});

// ---------------------------------------------------------------------------
// 3. limbRows — an omitted limb cannot disappear, and cannot look applied.
// ---------------------------------------------------------------------------

describe('limbRows', () => {
  it('always renders all three limbs, in fixed order, for any subset of reported limbs', () => {
    fc.assert(
      fc.property(fc.uniqueArray(limbNameArb), outcomeArb, (reported, outcome) => {
        const rows = limbRows(mkResp({ limbs: reported.map(l => mkLimb(l, outcome)) }));
        expect(rows.length).toBeGreaterThanOrEqual(KILL_SWITCH_LIMBS.length);
        expect(rows.slice(0, 3).map(r => r.limb)).toEqual([...KILL_SWITCH_LIMBS]);
      }),
    );
  });

  it('marks a limb the response omitted as `unreported` with a null result', () => {
    fc.assert(
      fc.property(fc.uniqueArray(limbNameArb), outcomeArb, (reported, outcome) => {
        const rows = limbRows(mkResp({ limbs: reported.map(l => mkLimb(l, outcome)) }));
        for (const row of rows.slice(0, 3)) {
          const wasReported = reported.includes(row.limb as KillSwitchLimbName);
          expect(row.result === null).toBe(!wasReported);
          if (!wasReported) expect(row.tone).toBe('unreported');
        }
      }),
    );
  });

  it('never shows `applied` for a limb that did not report', () => {
    fc.assert(
      fc.property(fc.uniqueArray(limbNameArb), outcomeArb, (reported, outcome) => {
        for (const row of limbRows(mkResp({ limbs: reported.map(l => mkLimb(l, outcome)) }))) {
          if (row.tone === 'applied') {
            expect(row.result?.outcome).toBe('applied');
          }
        }
      }),
    );
  });

  it('handles an empty response: three rows, all unreported', () => {
    const rows = limbRows(null);
    expect(rows).toHaveLength(3);
    expect(rows.every(r => r.tone === 'unreported' && r.result === null)).toBe(true);
    expect(unreportedLimbs(null)).toEqual([...KILL_SWITCH_LIMBS]);
  });

  it('appends an unrecognised limb rather than discarding it', () => {
    const rows = limbRows(mkResp({
      limbs: [{ limb: 'quarantine_network' as KillSwitchLimbName, outcome: 'applied', detail: 'x' }],
    }));
    expect(rows).toHaveLength(4);
    expect(rows[3].limb).toBe('quarantine_network');
  });

  it('unreportedLimbs is exactly the complement of the reported set', () => {
    fc.assert(
      fc.property(fc.uniqueArray(limbNameArb), (reported) => {
        const missing = unreportedLimbs(mkResp({ limbs: reported.map(l => mkLimb(l, 'planned')) }));
        expect(missing.sort()).toEqual(KILL_SWITCH_LIMBS.filter(l => !reported.includes(l)).sort());
      }),
    );
  });
});

// ---------------------------------------------------------------------------
// 4 + 5. armVerdict / disarmVerdict — a plan is never an enforcement, and a
// live run that did nothing is named.
// ---------------------------------------------------------------------------

describe('armVerdict', () => {
  it('can never return `armed` for a dry run, whatever the limbs say', () => {
    fc.assert(
      fc.property(fc.array(fc.tuple(limbNameArb, outcomeArb)), fc.boolean(), (limbs, armedFlag) => {
        const verdict = armVerdict(mkResp({
          dry_run: true,
          armed: armedFlag,
          limbs: limbs.map(([l, o]) => mkLimb(l, o)),
        }));
        expect(verdict).not.toBe('armed');
        expect(verdict).not.toBe('live-no-effect');
      }),
    );
  });

  it('calls a dry run that claims armed a contradiction rather than picking a side', () => {
    expect(armVerdict(mkResp({ dry_run: true, armed: true }))).toBe('contradiction');
    expect(armVerdict(mkResp({ dry_run: true, armed: false }))).toBe('plan');
  });

  it('names a live run that applied nothing', () => {
    fc.assert(
      fc.property(fc.array(fc.tuple(limbNameArb, fc.constantFrom<KillSwitchLimbOutcome>('planned', 'skipped', 'failed', 'unavailable'))), (limbs) => {
        const resp = mkResp({ dry_run: false, armed: false, limbs: limbs.map(([l, o]) => mkLimb(l, o)) });
        expect(armVerdict(resp)).toBe('live-no-effect');
      }),
    );
  });

  it('returns `armed` only for a live run whose armed flag is true', () => {
    expect(armVerdict(mkResp({ dry_run: false, armed: true }))).toBe('armed');
  });
});

describe('disarmVerdict', () => {
  it('reads the access-revocation limb, not the armed flag (which is always false on disarm)', () => {
    const removed = mkResp({
      dry_run: false,
      armed: false,
      limbs: [mkLimb('access_revocation', 'applied')],
    });
    expect(disarmVerdict(removed)).toBe('removed');
    // Same armed flag, failed limb — must not read as removed.
    expect(disarmVerdict(mkResp({
      dry_run: false,
      armed: false,
      limbs: [mkLimb('access_revocation', 'failed')],
    }))).toBe('live-no-effect');
  });

  it('is `plan` for every dry run', () => {
    fc.assert(
      fc.property(fc.array(fc.tuple(limbNameArb, outcomeArb)), (limbs) => {
        expect(disarmVerdict(mkResp({ dry_run: true, limbs: limbs.map(([l, o]) => mkLimb(l, o)) }))).toBe('plan');
      }),
    );
  });
});

// ---------------------------------------------------------------------------
// 6 + 7. The two gates that keep a live arm out of reach.
// ---------------------------------------------------------------------------

describe('confirmationSatisfied', () => {
  it('passes only on an exact, case-sensitive match', () => {
    expect(confirmationSatisfied('agentcore-abc123', 'agentcore-abc123')).toBe(true);
    expect(confirmationSatisfied('  agentcore-abc123  ', 'agentcore-abc123')).toBe(true);
    expect(confirmationSatisfied('AGENTCORE-ABC123', 'agentcore-abc123')).toBe(false);
    expect(confirmationSatisfied('agentcore-abc12', 'agentcore-abc123')).toBe(false);
    expect(confirmationSatisfied('agentcore-abc1234', 'agentcore-abc123')).toBe(false);
  });

  it('never passes on an empty target id, however the field is filled', () => {
    fc.assert(fc.property(fc.string(), (typed) => {
      expect(confirmationSatisfied(typed, '')).toBe(false);
    }));
  });

  it('a typed value that differs from the target never passes', () => {
    fc.assert(
      fc.property(fc.string({ minLength: 1 }), fc.string({ minLength: 1 }), (typed, id) => {
        fc.pre(typed.trim() !== id.trim());
        fc.pre(id.trim().length > 0);
        expect(confirmationSatisfied(typed, id.trim())).toBe(false);
      }),
    );
  });
});

describe('previewKey', () => {
  it('is stable for the same inputs and differs when any of them changes', () => {
    const base = previewKey('agentcore-a', 'contain the fraud agent', ['s1', 's2']);
    expect(previewKey('agentcore-a', 'contain the fraud agent', ['s1', 's2'])).toBe(base);
    expect(previewKey('agentcore-b', 'contain the fraud agent', ['s1', 's2'])).not.toBe(base);
    expect(previewKey('agentcore-a', 'contain the other agent', ['s1', 's2'])).not.toBe(base);
    expect(previewKey('agentcore-a', 'contain the fraud agent', ['s1'])).not.toBe(base);
    expect(previewKey('agentcore-a', 'contain the fraud agent', ['s2', 's1'])).not.toBe(base);
  });

  it('ignores only the whitespace the request itself trims', () => {
    expect(previewKey('a', '  reason text  ', [])).toBe(previewKey('a', 'reason text', []));
  });

  it('differs whenever any component differs, over generated inputs', () => {
    fc.assert(
      fc.property(
        fc.string(), fc.string(), fc.array(fc.string()),
        fc.string(), fc.string(), fc.array(fc.string()),
        (a1, r1, s1, a2, r2, s2) => {
          const same = a1 === a2 && r1.trim() === r2.trim() && JSON.stringify(s1) === JSON.stringify(s2);
          expect(previewKey(a1, r1, s1) === previewKey(a2, r2, s2)).toBe(same);
        },
      ),
    );
  });
});

// ---------------------------------------------------------------------------
// 8. Target resolution — refuse to guess.
// ---------------------------------------------------------------------------

describe('killSwitchAgentId', () => {
  it('maps the two known platforms to the prefixed forms the backend resolves', () => {
    expect(killSwitchAgentId({ id: 'abc', platform: 'agentcore-runtime' })).toBe('agentcore-abc');
    expect(killSwitchAgentId({ id: 'abc', platform: 'bedrock-agent' })).toBe('bedrock-abc');
  });

  it('returns null rather than guessing for an unknown platform or a missing id', () => {
    fc.assert(
      fc.property(fc.string(), fc.string(), (id, platform) => {
        fc.pre(platform !== 'agentcore-runtime' && platform !== 'bedrock-agent');
        expect(killSwitchAgentId({ id, platform })).toBeNull();
      }),
    );
    expect(killSwitchAgentId({ id: '', platform: 'agentcore-runtime' })).toBeNull();
  });
});

describe('killSwitchTargets', () => {
  function mkAgent(over: Partial<AwsDiscoveredAgent>): AwsDiscoveredAgent {
    return { id: 'x', name: 'Agent X', status: 'READY', platform: 'agentcore-runtime', ...over };
  }

  it('partitions the discovery result — nothing is silently dropped', () => {
    fc.assert(
      fc.property(
        fc.array(fc.record({
          id: fc.string({ minLength: 1 }),
          platform: fc.constantFrom('agentcore-runtime', 'bedrock-agent', 'sagemaker-endpoint', ''),
        })),
        (specs) => {
          const agents = specs.map(s => mkAgent(s));
          const { targets, unsupported } = killSwitchTargets(agents);
          expect(targets.length + unsupported.length).toBe(agents.length);
        },
      ),
    );
  });

  it('falls back to the kill-switch id when AWS holds no name, rather than rendering blank', () => {
    const { targets } = killSwitchTargets([mkAgent({ id: 'abc', name: '' })]);
    expect(targets[0].name).toBe('agentcore-abc');
  });
});

// ---------------------------------------------------------------------------
// 9. The required reason — the audit record.
// ---------------------------------------------------------------------------

describe('reasonProblem', () => {
  it('accepts exactly the trimmed-length range the backend accepts', () => {
    fc.assert(
      fc.property(fc.string({ maxLength: MAX_REASON_LENGTH + 20 }), (reason) => {
        const n = reason.trim().length;
        const acceptable = n >= MIN_REASON_LENGTH && n <= MAX_REASON_LENGTH;
        expect(reasonProblem(reason) === null).toBe(acceptable);
      }),
    );
  });

  it('rejects whitespace-only, and says why a reason is required', () => {
    expect(reasonProblem('        ')).toMatch(/required/i);
    expect(reasonProblem('')).toMatch(/audit record/i);
  });

  it('rejects a reason one character short of the backend minimum', () => {
    expect(reasonProblem('a'.repeat(MIN_REASON_LENGTH - 1))).not.toBeNull();
    expect(reasonProblem('a'.repeat(MIN_REASON_LENGTH))).toBeNull();
  });
});

describe('parseSessionIds', () => {
  it('yields no empty entries and no duplicates, in first-seen order', () => {
    fc.assert(
      fc.property(fc.string(), (raw) => {
        const ids = parseSessionIds(raw);
        expect(ids.every(id => id.length > 0)).toBe(true);
        expect(new Set(ids).size).toBe(ids.length);
      }),
    );
  });

  it('splits on commas and whitespace and de-duplicates', () => {
    expect(parseSessionIds('s1, s2\ns3  s1')).toEqual(['s1', 's2', 's3']);
    expect(parseSessionIds('   ')).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// 10. Armability — four states, only one of which licenses "it will work".
// ---------------------------------------------------------------------------

describe('responseTimestamp', () => {
  it('treats the backend naive datetime as UTC rather than local time', () => {
    // `datetime.utcnow()` serialises with no designator. Parsed raw, JS reads it as local
    // time and the audit timestamp of an arm shifts by the viewer's offset.
    const naive = '2026-10-21T16:45:33.123456';
    expect(responseTimestamp(naive)?.toISOString()).toBe('2026-10-21T16:45:33.123Z');
    expect(responseTimestamp(naive)?.getTime()).toBe(Date.parse(`${naive}Z`));
  });

  it('leaves a value that already carries a zone alone', () => {
    for (const s of ['2026-10-21T16:45:33Z', '2026-10-21T16:45:33+00:00', '2026-10-21T18:45:33+02:00']) {
      expect(responseTimestamp(s)?.toISOString()).toBe('2026-10-21T16:45:33.000Z');
    }
  });

  it('returns null for empty or unparseable values instead of an Invalid Date', () => {
    expect(responseTimestamp('')).toBeNull();
    expect(responseTimestamp(null)).toBeNull();
    expect(responseTimestamp(undefined)).toBeNull();
    expect(responseTimestamp('not a timestamp')).toBeNull();
  });

  it('never returns an Invalid Date, for any string', () => {
    fc.assert(fc.property(fc.string(), (s) => {
      const d = responseTimestamp(s);
      expect(d === null || !Number.isNaN(d.getTime())).toBe(true);
    }));
  });
});

describe('armabilityFromDimension', () => {
  it('is not-probed for a missing dimension or a dimension without the finding', () => {
    expect(armabilityFromDimension(null).state).toBe('not-probed');
    expect(armabilityFromDimension(mkDimension([])).state).toBe('not-probed');
    expect(armabilityFromDimension(mkDimension([
      { item: 'dynamodb', status: 'ready', detail: 'table reachable', impact: 25 },
    ])).state).toBe('not-probed');
  });

  it('promotes nothing but a `ready` finding to ready', () => {
    fc.assert(
      fc.property(fc.string(), (status) => {
        const state = armabilityFromDimension(mkDimension([
          { item: ARMABILITY_FINDING_ITEM, status, detail: 'd', impact: 0 },
        ])).state;
        expect(state === 'ready').toBe(status === 'ready');
      }),
    );
  });

  it('keeps unavailable and unknown apart — a probe that could not run is not a denial', () => {
    expect(armabilityFromDimension(mkDimension([
      { item: ARMABILITY_FINDING_ITEM, status: 'unavailable', detail: 'denied', impact: 0 },
    ])).state).toBe('unavailable');
    expect(armabilityFromDimension(mkDimension([
      { item: ARMABILITY_FINDING_ITEM, status: 'unknown', detail: 'simulate raised AccessDenied', impact: 0 },
    ])).state).toBe('unknown');
  });

  it('carries the probe detail through, since it is the only explanation on screen', () => {
    const detail = 'iam:PutRolePolicy simulated as allowed for this backend role.';
    expect(armabilityFromDimension(mkDimension([
      { item: ARMABILITY_FINDING_ITEM, status: 'ready', detail, impact: 50 },
    ])).detail).toBe(detail);
  });
});
