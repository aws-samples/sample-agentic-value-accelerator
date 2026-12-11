/**
 * CoreBadge — Visual indicator for Govern Core modules.
 *
 * Core modules are the foundational pillars of AI governance. The authoritative
 * list is `CORE_MODULES` at the bottom of this file; the prose below is a summary
 * of it and is NOT the source of truth:
 * - SEE IT: Command Center, Agent Registry, Fleet, Model Management, Cost & FinOps
 * - GOVERN IT: Compliance Center, Prompt Governance
 * - SHOW IT: Audit & Incidents, Data Governance
 *
 * WHY THIS TAKES A MODULE ID RATHER THAN A PILLAR. Measured 2026-10-31: the badge
 * used to accept a free-text `pillar` prop, so the rendered claim "Core" was tied to
 * nothing. `CORE_MODULES` existed but was consumed by NO file, and the pillar was
 * hand-typed at all 20 render sites. Eleven of those sites sat on routes the product's
 * own navigation lists as non-core, so three whole surfaces claimed a tier
 * `GovernLanding` denies them on the same screen:
 *
 *     /govern/reports      ReportsLanding + 5 operations/* children   no GOV_ITEMS entry
 *     /govern/euc          EucLanding                                 isCore absent
 *     /govern/operations   OperationsLanding (twice)                  isCore absent
 *
 * That is the badge equivalent of a number under a Live badge that nothing measured.
 * So the prop is now the module ID and the registry decides the pillar. A non-core id
 * does not compile (`CoreModuleId` is a key union), which makes `tsc` the gate rather
 * than reviewer attention - and `tsc` is the real frontend gate in this repo.
 *
 * The runtime `return null` below is belt-and-braces for a caller that reaches this
 * through an `as` cast or untyped JS: it renders NOTHING rather than claiming Core.
 */

interface CoreBadgeProps {
  /**
   * Which core module this badge is for. Must be a key of `CORE_MODULES` - a
   * non-core id is a compile error, which is the point.
   */
  module: CoreModuleId;
  /** Compact mode for tight spaces */
  compact?: boolean;
  /** Show pillar label */
  showPillar?: boolean;
}

const PILLAR_COLORS = {
  see: { bg: 'bg-blue-100', text: 'text-blue-700', border: 'border-blue-200' },
  govern: { bg: 'bg-violet-100', text: 'text-violet-700', border: 'border-violet-200' },
  show: { bg: 'bg-emerald-100', text: 'text-emerald-700', border: 'border-emerald-200' },
};

const PILLAR_LABELS = {
  see: 'See It',
  govern: 'Govern It',
  show: 'Show It',
};

export default function CoreBadge({ module, compact = false, showPillar = false }: CoreBadgeProps) {
  const pillar = CORE_MODULES[module]?.pillar;
  // Refuse to claim Core for a module the registry does not list. Unreachable through
  // the type, deliberately reachable through an `as` cast - see the header.
  if (!pillar) return null;
  const colors = PILLAR_COLORS[pillar];

  if (compact) {
    return (
      <span
        className={`inline-flex items-center gap-1 text-[9px] font-bold uppercase tracking-wider px-1.5 py-0.5 rounded ${colors.bg} ${colors.text} border ${colors.border}`}
        title={`Core Module - ${PILLAR_LABELS[pillar]}`}
      >
        <svg className="w-2.5 h-2.5" fill="currentColor" viewBox="0 0 20 20">
          <path fillRule="evenodd" d="M10.868 2.884c-.321-.772-1.415-.772-1.736 0l-1.83 4.401-4.753.381c-.833.067-1.171 1.107-.536 1.651l3.62 3.102-1.106 4.637c-.194.813.691 1.456 1.405 1.02L10 15.591l4.069 2.485c.713.436 1.598-.207 1.404-1.02l-1.106-4.637 3.62-3.102c.635-.544.297-1.584-.536-1.65l-4.752-.382-1.831-4.401z" clipRule="evenodd" />
        </svg>
        Core
      </span>
    );
  }

  return (
    <span
      className={`inline-flex items-center gap-1.5 text-[10px] font-bold uppercase tracking-wider px-2 py-1 rounded-md ${colors.bg} ${colors.text} border ${colors.border}`}
      title={`Core Module - ${PILLAR_LABELS[pillar]}`}
    >
      <svg className="w-3 h-3" fill="currentColor" viewBox="0 0 20 20">
        <path fillRule="evenodd" d="M10.868 2.884c-.321-.772-1.415-.772-1.736 0l-1.83 4.401-4.753.381c-.833.067-1.171 1.107-.536 1.651l3.62 3.102-1.106 4.637c-.194.813.691 1.456 1.405 1.02L10 15.591l4.069 2.485c.713.436 1.598-.207 1.404-1.02l-1.106-4.637 3.62-3.102c.635-.544.297-1.584-.536-1.65l-4.752-.382-1.831-4.401z" clipRule="evenodd" />
      </svg>
      Core{showPillar ? ` - ${PILLAR_LABELS[pillar]}` : ''}
    </span>
  );
}

/**
 * CorePillarLegend — Shows the 3-pillar structure for onboarding/education.
 */
export function CorePillarLegend({ className = '' }: { className?: string }) {
  return (
    <div className={`flex flex-wrap items-center gap-3 text-xs ${className}`}>
      <span className="text-slate-500 font-medium">Core Pillars:</span>
      <span className="inline-flex items-center gap-1.5 px-2 py-1 rounded bg-blue-50 text-blue-700 border border-blue-100">
        <span className="w-2 h-2 rounded-full bg-blue-500" />
        See It
      </span>
      <span className="inline-flex items-center gap-1.5 px-2 py-1 rounded bg-violet-50 text-violet-700 border border-violet-100">
        <span className="w-2 h-2 rounded-full bg-violet-500" />
        Govern It
      </span>
      <span className="inline-flex items-center gap-1.5 px-2 py-1 rounded bg-emerald-50 text-emerald-700 border border-emerald-100">
        <span className="w-2 h-2 rounded-full bg-emerald-500" />
        Show It
      </span>
    </div>
  );
}

export type Pillar = 'see' | 'govern' | 'show';

/**
 * THE registry of Core modules and their pillar. Single source of truth.
 *
 * `as const satisfies` rather than a `Record<string, ...>` annotation, and this is the
 * whole mechanism: a `Record<string, ...>` widens the keys to `string`, which is what
 * let `CoreModuleId` mean "any string" and allowed `pillar="see"` on a non-core surface
 * to type-check. Keeping the literal keys is what gives `CoreModuleId` its members - TEN
 * since 2026-11-25, when `use-case-portfolio` joined under Govern It - and turns a wrong
 * id into a build failure. The `satisfies` clause keeps the shape checked without widening.
 * Do not re-type that count as prose anywhere else: `Object.keys(CORE_MODULES).length` is
 * the only copy that cannot go stale, and this comment said "nine" after the tenth landed.
 *
 * `GovernLanding.GOV_ITEMS` derives `isCore`/`pillar` from this map rather than
 * restating them - it used to carry its own hand-typed copy of every member. The two
 * agreed when measured on 2026-10-31, but nothing made them agree, and a duplicated
 * registry with no gate is the shape CLAUDE.md records as the cause of the SR 26-2
 * and route-census falsehoods. `coreBadgeRegistry.test.tsx` pins the derivation.
 */
export const CORE_MODULES = {
  'command-center': { isCore: true, pillar: 'see' },
  'agents': { isCore: true, pillar: 'see' },
  'fleet': { isCore: true, pillar: 'see' },
  'models': { isCore: true, pillar: 'see' },
  'finops': { isCore: true, pillar: 'see' },
  'compliance': { isCore: true, pillar: 'govern' },
  'prompt-governance': { isCore: true, pillar: 'govern' },
  // GOVERN IT, not See It, and the pillar is the whole decision here. See It surfaces
  // report what the estate IS; the portfolio decides what may advance and withholds the
  // advance until a gate passes - it acts on the estate rather than observing it. It is
  // also the spine the other Govern surfaces attach findings to, which is the same
  // relationship `compliance` has to its controls.
  'use-case-portfolio': { isCore: true, pillar: 'govern' },
  'audit': { isCore: true, pillar: 'show' },
  'data': { isCore: true, pillar: 'show' },
} as const satisfies Record<string, { isCore: true; pillar: Pillar }>;

/** The ten core module ids, as a type. An eleventh string is a compile error. */
export type CoreModuleId = keyof typeof CORE_MODULES;

/**
 * Whether `id` names a core module, narrowing the type when it does.
 *
 * Was named `isCoreMModule` (a stray capital M) until 2026-10-31. The typo survived
 * because nothing imported it - the same reason the registry had drifted out of use.
 */
export function isCoreModule(id: string): id is CoreModuleId {
  // `hasOwnProperty.call`, NOT `id in CORE_MODULES`. `in` walks the prototype chain, so
  // `'toString' in CORE_MODULES` is true and the old form narrowed `'toString'`,
  // `'constructor'` and `'valueOf'` to `CoreModuleId`. No GOV_ITEMS id collides with an
  // Object.prototype key today, so this was latent rather than visible - but a type guard
  // that lies is worse than none, because every caller downstream trusts the narrowing.
  return Object.prototype.hasOwnProperty.call(CORE_MODULES, id);
}

export function getModulePillar(id: string): Pillar | undefined {
  return isCoreModule(id) ? CORE_MODULES[id].pillar : undefined;
}
