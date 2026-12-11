/**
 * TWO DEFECTS, PINNED: a fixture driving a red headline, and a continuity limb that
 * was never measured at all.
 *
 * ---------------------------------------------------------------------------
 * 1. THE FIXTURE-DRIVEN SEVERITY HEADLINE
 * ---------------------------------------------------------------------------
 * `ConcentrationRiskCard` computed its banner severity as
 *
 *     alerts.filter(a => a.level === 'critical' || a.level === 'high').length
 *
 * with no provenance test. One member of that list is assembled from
 * `EXIT_STRATEGY_RECORDS` — a nine-key literal in the card, self-tagged
 * `provenance: 'demo'` — and carried `level: 'high'`. So a hardcoded `'none'` exit
 * status on `meta` / `mistral ai` / `ai21 labs` / `stability ai` crossing a live 30%
 * catalog share turned the banner from amber to ROSE and printed
 * "1 High-Risk Concentration Detected". Nothing was detected. It was typed.
 *
 * Measured against the running backend 2026-10-23, the alert is LATENT rather than
 * firing: no provider reaches 30% of the live 123-model catalog (Amazon leads at
 * 17.1%, then Anthropic 12.2%, Mistral AI / OpenAI / Stability AI 10.6%). Today's
 * three alerts are all measured — Amazon 94.0% of 2,195 invocations (critical),
 * Stability AI 13/13 image models (critical), Amazon 8/15 embeddings (high). The
 * defect is one vendor-share shift away from firing, and aggravator 2 below means it
 * would have fired INVISIBLY.
 *
 * Two aggravators pinned here:
 *   - a `.slice(0, 3)` after a severity sort meant that with three measured alerts
 *     already present, a fourth seeded `high` was counted in the red headline and
 *     rendered as "+1 more alerts" — counted, and no longer inspectable;
 *   - the banner rendered a "Demo" pill and a green "Live (Bedrock)" pill
 *     unconditionally, side by side, misleading a reader in both directions at once.
 *
 * ---------------------------------------------------------------------------
 * 2. CONTINUITY: NO MEASUREMENT, WHILE THE APIs EXISTED
 * ---------------------------------------------------------------------------
 * HKMA ART R.5.2 requires concentration, continuity, substitutability AND exit to be
 * assessed. `compliance_catalog.json` carries that sentence verbatim and
 * `FrameworkReportsModule` renders a fully formed "AI Service Continuity" requirement
 * with remediation guidance. The risk folder implemented ONE of the four limbs. A
 * search for the other three found `continuity` only inside string literals, and zero
 * hits for `failover`, `RTO`, `RPO` or `SPOF` outside prose — no data model, no field,
 * no threshold, no computation.
 *
 * Three of the four are measurable from Bedrock APIs AVA already calls. Verified live:
 * 97 inference profiles (66 multi-region), 3 prompt routers each with a real fallback,
 * and 8 of 123 catalog models LEGACY with AWS-published end-of-life dates. The backend
 * reads them; this file pins the render contract — above all that an unmeasured
 * continuity read is NOT ASSESSED and never green.
 *
 * vitest here runs with no jsdom and no React Testing Library, so component bodies
 * cannot be rendered. These rules live in `concentrationDerive` precisely so they are
 * verifiable — the established pattern in this module.
 */

import { describe, it, expect } from 'vitest';
import {
  summarizeAlerts,
  isMeasuredProvenance,
  deriveContinuity,
  continuityVerdict,
  formatCount,
  NOT_ASSESSED_STYLE,
  TIER_STYLES,
  UNMEASURED_CONTINUITY,
  type AlertLike,
  type ModelContinuityEnvelope,
} from '../components/govern/risk/concentrationDerive';

/* ------------------------------------------------------------------ */
/* Alerts as the card actually builds them, at the live 2026-10-23 state. */
/* ------------------------------------------------------------------ */

const USAGE_CRITICAL: AlertLike = {
  level: 'critical',
  message:
    'Amazon served 94% of 2195 measured invocations over 168h — single-vendor usage dependency',
  provenance: 'live-usage',
};

const IMAGE_CRITICAL: AlertLike = {
  level: 'critical',
  message:
    'Stability AI supplies 100% of image generation models (13 of 13) — capability single-sourced',
  provenance: 'live-models',
};

const EMBEDDINGS_HIGH: AlertLike = {
  level: 'high',
  message:
    'Amazon supplies 53% of embeddings models (8 of 15) — capability single-sourced',
  provenance: 'live-models',
};

/** The fixture-derived row. Its trigger is live; its ASSERTION is a literal. */
const SEEDED_EXIT: AlertLike = {
  level: 'medium',
  message:
    'Demo exit-strategy register carries "no exit strategy" [seeded] for Meta, whose live ' +
    'catalog share is 33% of 123 models [measured].',
  provenance: 'demo',
};

/** What the fixture row used to be: level 'high', indistinguishable in the count. */
const SEEDED_EXIT_AS_HIGH: AlertLike = { ...SEEDED_EXIT, level: 'high' };

describe('provenance is what separates a measurement from a fixture', () => {
  it('treats only live-usage and live-models as measured', () => {
    expect(isMeasuredProvenance('live-usage')).toBe(true);
    expect(isMeasuredProvenance('live-models')).toBe(true);
    expect(isMeasuredProvenance('demo')).toBe(false);
  });
});

describe('a demo-provenance alert cannot increment the high-risk count', () => {
  it('counts zero when the ONLY alert is the seeded exit-strategy row', () => {
    const s = summarizeAlerts([SEEDED_EXIT]);
    // The original code: 1 high-risk, banner rose, "1 High-Risk Concentration Detected".
    expect(s.highRiskCount).toBe(0);
    expect(s.severity).toBe('advisory');
    expect(s.severity).not.toBe('high-risk');
  });

  it('still counts zero when the seeded row claims level "high"', () => {
    // The exact shape that shipped. Severity on a fixture must be inert, so that the
    // fix does not depend on having relabelled the row to 'medium'.
    const s = summarizeAlerts([SEEDED_EXIT_AS_HIGH]);
    expect(s.highRiskCount).toBe(0);
    expect(s.severity).toBe('advisory');
  });

  it('counts only the measured alerts when both kinds are present', () => {
    const s = summarizeAlerts([
      USAGE_CRITICAL,
      IMAGE_CRITICAL,
      EMBEDDINGS_HIGH,
      SEEDED_EXIT_AS_HIGH,
    ]);
    // Three measured high-risk alerts. The fourth is seeded and excluded, so the
    // headline reads 3 and not 4.
    expect(s.highRiskCount).toBe(3);
    expect(s.measured).toHaveLength(3);
    expect(s.seeded).toHaveLength(1);
  });

  it('never lets a seeded row be the reason the banner turns rose', () => {
    const measuredOnlyMedium: AlertLike = {
      level: 'medium',
      message: 'measured but only medium',
      provenance: 'live-models',
    };
    const s = summarizeAlerts([measuredOnlyMedium, SEEDED_EXIT_AS_HIGH]);
    expect(s.highRiskCount).toBe(0);
    expect(s.severity).toBe('advisory');
  });
});

describe('a collapsed "+N more" row cannot be counted without being inspectable', () => {
  it('hides no counted alert even when there are more criticals than slots', () => {
    const manyCriticals: AlertLike[] = Array.from({ length: 6 }, (_, i) => ({
      level: 'critical' as const,
      message: `measured critical ${i}`,
      provenance: 'live-models' as const,
    }));
    const s = summarizeAlerts(manyCriticals, 3);

    expect(s.highRiskCount).toBe(6);
    // Every counted alert renders, even though the limit is 3: a headline a reader
    // cannot audit is worse than a long list.
    expect(s.visible).toHaveLength(6);
    expect(s.hiddenCount).toBe(0);
    expect(s.hiddenMeasuredHighRisk).toBe(0);
  });

  it('is the exact pre-fix scenario: 3 measured + 1 seeded high, nothing counted is hidden', () => {
    // Pre-fix: sort put the seeded 'high' fourth, slice(0,3) dropped it from the list,
    // and the headline still said 4.
    const s = summarizeAlerts(
      [USAGE_CRITICAL, IMAGE_CRITICAL, EMBEDDINGS_HIGH, SEEDED_EXIT_AS_HIGH],
      3,
    );
    expect(s.highRiskCount).toBe(3);
    expect(s.visible).toHaveLength(3);
    expect(s.hiddenCount).toBe(1);
    // The hidden row is the seeded one, and it is not in the count.
    expect(s.hiddenSeededCount).toBe(1);
    expect(s.hiddenMeasuredCount).toBe(0);
    expect(s.hiddenMeasuredHighRisk).toBe(0);
    // Every visible row is a counted, measured alert.
    expect(s.visible.every(a => isMeasuredProvenance(a.provenance))).toBe(true);
  });

  it('keeps the invariant under any mix', () => {
    const mixes: AlertLike[][] = [
      [],
      [SEEDED_EXIT],
      [USAGE_CRITICAL, SEEDED_EXIT, SEEDED_EXIT, SEEDED_EXIT],
      [USAGE_CRITICAL, IMAGE_CRITICAL, EMBEDDINGS_HIGH, SEEDED_EXIT, SEEDED_EXIT],
      Array.from({ length: 12 }, (_, i) =>
        i % 2 === 0
          ? { level: 'high' as const, message: `m${i}`, provenance: 'live-usage' as const }
          : { level: 'high' as const, message: `d${i}`, provenance: 'demo' as const },
      ),
    ];
    for (const alerts of mixes) {
      const s = summarizeAlerts(alerts, 3);
      // THE INVARIANT: the count is always fully visible.
      expect(s.hiddenMeasuredHighRisk).toBe(0);
      const visibleCounted = s.visible.filter(
        a => isMeasuredProvenance(a.provenance) && (a.level === 'critical' || a.level === 'high'),
      ).length;
      expect(visibleCounted).toBe(s.highRiskCount);
    }
  });
});

describe('the provenance pills describe what is actually on screen', () => {
  it('shows no seeded pill when every visible row is measured', () => {
    const s = summarizeAlerts([USAGE_CRITICAL, IMAGE_CRITICAL, EMBEDDINGS_HIGH], 3);
    expect(s.showLivePill).toBe(true);
    // Pre-fix the MockDataBadge rendered unconditionally here.
    expect(s.showSeededPill).toBe(false);
  });

  it('shows no live pill when the only visible row is seeded', () => {
    const s = summarizeAlerts([SEEDED_EXIT], 3);
    expect(s.showSeededPill).toBe(true);
    // Pre-fix a green "Live (Bedrock)" pill sat beside this seeded row.
    expect(s.showLivePill).toBe(false);
  });

  it('drops the seeded pill when the seeded row has collapsed out of view', () => {
    // The pill must follow the rows, not the underlying list: with the seeded row
    // hidden, a "Demo" pill would point at nothing a reader can see.
    const s = summarizeAlerts(
      [USAGE_CRITICAL, IMAGE_CRITICAL, EMBEDDINGS_HIGH, SEEDED_EXIT],
      3,
    );
    expect(s.visible.some(a => a.provenance === 'demo')).toBe(false);
    expect(s.showSeededPill).toBe(false);
    expect(s.showLivePill).toBe(true);
    // ...and the collapsed row is self-describing instead.
    expect(s.hiddenSeededCount).toBe(1);
  });

  it('renders no banner at all for an empty alert list', () => {
    const s = summarizeAlerts([], 3);
    expect(s.severity).toBe('none');
    expect(s.showLivePill).toBe(false);
    expect(s.showSeededPill).toBe(false);
    expect(s.highRiskCount).toBe(0);
  });
});

/* ------------------------------------------------------------------ */
/* Continuity                                                          */
/* ------------------------------------------------------------------ */

/** The live payload, as the backend returned it 2026-10-23 (governed us-east-1). */
const LIVE_CONTINUITY: ModelContinuityEnvelope = {
  limbs_total: 4,
  limbs_measured: 3,
  serving: {
    measured: true,
    profiles_total: 97,
    multi_region_profiles: 66,
    single_region_profiles: 0,
    unmeasurable_profiles: 31,
    max_region_fanout: 4,
    profiles: [
      { id: 'us.amazon.nova-pro-v1:0', type: 'SYSTEM_DEFINED', region_count: 3, regions: ['us-east-1', 'us-east-2', 'us-west-2'], fanout_measurable: true },
      { id: 'global.cohere.embed-v4:0', type: 'SYSTEM_DEFINED', region_count: null, regions: [], fanout_measurable: false },
    ],
  },
  failover: {
    measured: true,
    routers_total: 3,
    routers_with_fallback: 3,
    cross_vendor_fallback_routers: 0,
    same_vendor_fallback_routers: 3,
    routers: [
      { name: 'Nova Prompt Router', fallback_model: 'us.amazon.nova-pro-v1:0', routed_model_count: 2, vendors: ['amazon'], cross_vendor: false },
    ],
  },
  substitutability: {
    measured: true,
    models_total: 123,
    active: 115,
    legacy: 8,
    lifecycle_unreported: 0,
    with_end_of_life_date: 8,
    soonest_end_of_life_at: '2026-11-26T08:00:00+00:00',
    at_risk: [
      { model_id: 'ai21.jamba-1-5-large-v1:0', provider: 'AI21 Labs', status: 'LEGACY', end_of_life_at: '2026-11-26T08:00:00+00:00', days_to_end_of_life: 33 },
    ],
  },
  exit_strategy: { measured: false, note: 'NOT MEASURABLE from AWS.' },
  establishes: ['66 of 97 inference profiles route to more than one region'],
  does_not_establish: ['NOT a tested failover.', 'NOT an RTO or an RPO.'],
  live: true,
  source: 'bedrock-list-inference-profiles + bedrock-list-prompt-routers',
};

describe('an unmeasured continuity read renders NOT ASSESSED and not green', () => {
  it('treats a null payload as unmeasured, not as zero continuity', () => {
    const v = deriveContinuity(null);
    expect(v.measured).toBe(false);
    // null, NOT 0: a measured zero and a failed read are opposite findings.
    expect(v.limbsMeasured).toBeNull();
    expect(v.serving).toBeNull();
    expect(v.failover).toBeNull();
    expect(v.substitutability).toBeNull();
    expect(v.badge).toBe('demo');
  });

  it('is pending, not demo, while the read is in flight', () => {
    const v = deriveContinuity(null, false);
    expect(v.badge).toBe('pending');
    expect(v.measured).toBe(false);
  });

  it('styles an unmeasured verdict slate and labels it NOT ASSESSED', () => {
    const style = continuityVerdict(deriveContinuity(null));
    expect(style).toEqual(NOT_ASSESSED_STYLE);
    expect(style.label).toBe('NOT ASSESSED');
    // The whole point: not the reassuring colour.
    expect(style.bg).not.toContain('emerald');
    expect(style.bg).not.toContain('green');
    expect(style.text).not.toContain('emerald');
  });

  it('never returns an emerald verdict at ANY input, because the exit limb is unmeasurable', () => {
    const payloads: (ModelContinuityEnvelope | null)[] = [
      null,
      {},
      { live: true, limbs_measured: 0 },
      LIVE_CONTINUITY,
      { ...LIVE_CONTINUITY, limbs_measured: 4 },
    ];
    for (const p of payloads) {
      const style = continuityVerdict(deriveContinuity(p));
      expect(style.bg).not.toContain('emerald');
      expect(style.text).not.toContain('emerald');
      // And it is never the TIER_STYLES.low chip either, which IS emerald.
      expect(style).not.toEqual(TIER_STYLES.low);
    }
  });

  it('does not promote a live=true response with no measured limb to measured', () => {
    // A read that answered but measured nothing is not entitled to a Live badge.
    const v = deriveContinuity({ live: true, limbs_measured: 0, serving: { measured: false } });
    expect(v.measured).toBe(false);
    expect(v.badge).toBe('demo');
    expect(v.limbsMeasured).toBeNull();
  });

  it('settles each limb independently — one failed read does not zero the others', () => {
    const v = deriveContinuity({
      ...LIVE_CONTINUITY,
      serving: { measured: false, note: 'ListInferenceProfiles did not answer.' },
    });
    expect(v.serving).toBeNull();
    expect(v.failover).not.toBeNull();
    expect(v.substitutability).not.toBeNull();
    expect(v.limbsMeasured).toBe(2);
    expect(v.measured).toBe(true);
  });
});

describe('the live continuity read', () => {
  it('reports 3 of 4 limbs and never claims the fourth', () => {
    const v = deriveContinuity(LIVE_CONTINUITY);
    expect(v.measured).toBe(true);
    expect(v.badge).toBe('live');
    expect(v.limbsMeasured).toBe(3);
    expect(v.limbsTotal).toBe(4);
    // Exit is structurally unmeasurable and must stay false.
    expect(v.exitMeasured).toBe(false);
    expect(v.limbsMeasured).toBeLessThan(v.limbsTotal);
  });

  it('labels the verdict PARTIAL with the limb count visible', () => {
    const style = continuityVerdict(deriveContinuity(LIVE_CONTINUITY));
    expect(style.label).toBe('PARTIAL · 3 of 4 limbs measured');
    expect(style.bg).toContain('amber');
  });

  it('carries what the measurement does NOT establish alongside what it does', () => {
    const v = deriveContinuity(LIVE_CONTINUITY);
    expect(v.establishes.length).toBeGreaterThan(0);
    expect(v.doesNotEstablish.length).toBeGreaterThan(0);
    expect(v.doesNotEstablish.join(' ')).toMatch(/RTO|RPO/);
    expect(v.doesNotEstablish.join(' ')).toMatch(/tested failover/i);
  });

  it('excludes the unmeasurable global.* profiles from both region counts', () => {
    const v = deriveContinuity(LIVE_CONTINUITY);
    // 66 multi + 0 single + 31 unmeasurable = 97. The 31 are NOT single-region:
    // AWS returns only local-region model ARNs for a global profile and
    // GetInferenceProfile returns an identical list, so the fan-out is unmeasurable.
    const s = v.serving!;
    expect(s.multi_region_profiles! + s.single_region_profiles! + s.unmeasurable_profiles!).toBe(
      s.profiles_total,
    );
    expect(s.unmeasurable_profiles).toBe(31);
    const globalRow = s.profiles!.find(p => p.id.startsWith('global.'))!;
    expect(globalRow.fanout_measurable).toBe(false);
    // null, not 1 — "1 region" would assert no redundancy on the profiles designed
    // to have the most.
    expect(globalRow.region_count).toBeNull();
  });

  it('does not read a same-vendor fallback as substitutability', () => {
    const v = deriveContinuity(LIVE_CONTINUITY);
    // All 3 live routers fall back WITHIN one vendor. A fallback is failover; a
    // same-vendor fallback is not evidence the vendor could be replaced.
    expect(v.failover!.cross_vendor_fallback_routers).toBe(0);
    expect(v.failover!.same_vendor_fallback_routers).toBe(3);
    expect(v.failover!.routers![0].cross_vendor).toBe(false);
  });
});

describe('a single-region-only estate is a measured finding, not an error', () => {
  it('measures single_region_profiles === 0 multi-region as a real result', () => {
    const v = deriveContinuity({
      ...LIVE_CONTINUITY,
      serving: {
        measured: true,
        profiles_total: 12,
        multi_region_profiles: 0,
        single_region_profiles: 12,
        unmeasurable_profiles: 0,
        max_region_fanout: 1,
        profiles: [],
      },
    });
    // Measured, not an error state, and not NOT ASSESSED.
    expect(v.measured).toBe(true);
    expect(v.serving).not.toBeNull();
    expect(v.serving!.multi_region_profiles).toBe(0);
    expect(v.serving!.single_region_profiles).toBe(12);
    // The limb still counts as measured: finding "no redundancy anywhere" is the
    // most important thing this read can say, and must not look like a failure.
    expect(v.limbsMeasured).toBe(3);
    // A measured zero renders as "0", distinct from an unmeasured "—".
    expect(formatCount(v.serving!.multi_region_profiles)).toBe('0');
    expect(formatCount(null)).toBe('—');
  });

  it('distinguishes "no profiles exist" from "profiles were not read"', () => {
    const none = deriveContinuity({
      serving: { measured: true, profiles_total: 0, multi_region_profiles: 0, single_region_profiles: 0, unmeasurable_profiles: 0 },
      live: true,
    });
    const unread = deriveContinuity({ serving: { measured: false }, live: false });

    expect(none.serving!.profiles_total).toBe(0);
    expect(none.measured).toBe(true);
    expect(unread.serving).toBeNull();
    expect(unread.measured).toBe(false);
    expect(continuityVerdict(unread).label).toBe('NOT ASSESSED');
  });
});

describe('UNMEASURED_CONTINUITY is a safe default', () => {
  it('carries no number that could be mistaken for a measurement', () => {
    expect(UNMEASURED_CONTINUITY.measured).toBe(false);
    expect(UNMEASURED_CONTINUITY.limbsMeasured).toBeNull();
    expect(UNMEASURED_CONTINUITY.serving).toBeNull();
    expect(UNMEASURED_CONTINUITY.establishes).toEqual([]);
    expect(continuityVerdict(UNMEASURED_CONTINUITY)).toEqual(NOT_ASSESSED_STYLE);
  });
});
