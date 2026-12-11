/**
 * assessmentFrameworkCatalog — reconciles the Governance Assessment wizard's framework
 * list against the Compliance Center's control catalog.
 *
 * THE DEFECT
 * ----------
 * The product carries two framework inventories that were never reconciled:
 *
 *  - `FrameworkId` in ./governanceAssessmentFramework.ts — 12 frameworks the wizard lets
 *    a user select, scope an assessment to, and score against.
 *  - `COMPLIANCE_CENTER_FRAMEWORKS` in ../mockData.ts — 15 frameworks / 826 controls, the
 *    stated single source of truth, from which `complianceCatalogSource` generates the
 *    backend's `FRAMEWORK_META` and therefore its attestation gate.
 *
 * They overlap on 8. Four wizard frameworks (`SR_11_7`, `MAS_FEAT`, `SG_AI_FRAMEWORK`,
 * `APRA_CPG235`) have no catalog entry, so a user can select them, answer questions
 * scoped to them, receive gaps labelled "critical" against them — and then find the
 * Compliance Center cannot attest a single control for them. Seven catalog frameworks
 * (`data-sensitivity`, `aws-rai-lens`, `owasp-llm-top10`, `mitre-atlas`,
 * `nist-genai-profile`, `colorado-ai-act`, `finos-air`), carrying 208 of the 826 controls,
 * are invisible to the wizard.
 *
 * Worse, one wizard framework WAS inert in the wizard itself: `HKMA_ART` appeared in the
 * `FrameworkId` union and in `REGULATORY_FRAMEWORKS`, but in ZERO domain
 * `regulatoryMappings` and ZERO question `frameworks` arrays. Selecting only HKMA ART
 * therefore filtered the wizard down to NO domains, which made the first "Continue" click
 * complete the assessment and persist a result scored over nothing.
 *
 * FIXED. HKMA ART is now mapped into 13 of the 14 domains and 89 of the 97 questions, and
 * the mapping is stated at CONTROL level in `HKMA_ART_CONTROL_MAP` below rather than
 * asserted at framework level — so "the wizard assesses HKMA ART" is a claim with a
 * per-control denominator attached, and 14 of its 20 controls are honestly recorded as
 * only PARTIALLY evidenced. The one domain it is not mapped to is `finops-cost`: HKMA ART
 * §R.6 requires sufficient resources and EXPERTISE (talent, capacity, role-specific
 * training), which is not cost governance, and mapping it there would have been a keyword
 * match on the word "resources".
 *
 * The four other thin frameworks are a DIFFERENT condition and are deliberately left
 * alone: `APRA_CPG235` (1 domain / 4 questions), `NAIC_AI_BULLETIN` (1 / 5),
 * `SG_AI_FRAMEWORK` (3 / 5), `MAS_FEAT` (4 / 5) and `SR_11_7` (1 / 8) are thinly mapped
 * but not inert — every one of them yields a non-zero domain count when selected alone, so
 * none can reproduce the scored-over-nothing path. Broadening them is a product decision
 * about assessment depth, not a defect fix.
 *
 * WHAT THIS MODULE DOES, AND DELIBERATELY DOES NOT DO
 * ---------------------------------------------------
 * It does not add or remove a framework on either side — that is a product decision, not
 * a defect fix, and `mockData.ts` is owned elsewhere. It makes the gap VISIBLE at the
 * point of selection: for each framework the wizard offers, whether a control catalog
 * exists downstream, how many controls it has, and how many wizard questions are scoped
 * to it. A framework with no catalog and no questions is no longer presented as
 * selectable on the same footing as one with 274 controls.
 *
 * The catalog side is DERIVED from `COMPLIANCE_CENTER_FRAMEWORKS` at import time, not
 * transcribed. Only the id SPELLING map below is hand-maintained, because the two
 * inventories genuinely spell the same instrument differently (`SR_26_2` vs `sr26-2`), and
 * `src/tests/test_assessment_signal_absence.test.ts` fails if a mapped catalog id stops
 * existing — so a catalog rename cannot silently turn into "no catalog exists".
 */

import { COMPLIANCE_CENTER_FRAMEWORKS } from '../mockData';
import {
  GOVERNANCE_DOMAINS,
  REGULATORY_FRAMEWORKS,
  type FrameworkId,
} from './governanceAssessmentFramework';

/**
 * Wizard `FrameworkId` → Compliance Center catalog id, where one exists.
 *
 * `null` means "verified absent from the catalog", not "not yet looked at". Every member
 * of the union appears here, so adding a thirteenth framework to `FrameworkId` is a type
 * error until its catalog status is stated.
 *
 * Two entries are judgment calls and are recorded as such rather than asserted silently:
 *
 *  - `SR_26_2` → `sr26-2`: same supervisory-letter number, and the two sides used to
 *    describe different documents — the wizard an "Interagency Guidance on AI", the
 *    catalog an "Interagency Revised Guidance on Model Risk Management ... superseding
 *    SR 11-7". This comment recorded that as "an open question for a source check". It
 *    is no longer open: see `../sr26Provenance.ts`, verified 2026-10-23 against the
 *    Federal Reserve letter itself (sr2602.htm). The CATALOG's description is the
 *    correct one. SR 26-2 is "Revised Guidance on Model Risk Management", issued
 *    17 April 2026 by the Federal Reserve, the OCC and the FDIC, superseding BOTH
 *    SR 11-7 (2011) and SR 21-8 (2021). The wizard's "Guidance on AI" title is wrong
 *    on the one point that matters: it is a model risk management letter, and footnote 3
 *    of the attached guidance (SR2602a1.pdf) places generative and agentic AI expressly
 *    OUTSIDE its scope. So reading it onto agents is AVA's extension PAST A CARVE-OUT and
 *    must be attributed to AVA, not to the agencies. NOTE this comment used to claim the
 *    letter "does not mention AI, ML or artificial intelligence anywhere" — that was read
 *    off the cover note `sr2602.htm` and is false of the attachment. The id mapping was
 *    right the whole time and is unaffected.
 *  - `NAIC_AI_BULLETIN` → `naic-ai`: two different NAIC instruments (the 2023 Model
 *    Bulletin vs the AI Systems Evaluation Tool, which builds on it). Mapped because the
 *    backend already registers `naic-model-bulletin` as an alias of `naic-ai`, i.e. the
 *    codebase already treats them as one framework.
 */
export const WIZARD_TO_CATALOG_FRAMEWORK: Record<FrameworkId, string | null> = {
  NIST_AI_RMF: 'nist-ai-rmf',
  EU_AI_ACT: 'eu-ai-act',
  SR_26_2: 'sr26-2',
  SR_11_7: null,
  ISO_42001: 'iso-42001',
  CRI_FS_AI_RMF: 'cri-fs-ai-rmf',
  OSFI_E23: 'osfi-e23',
  NAIC_AI_BULLETIN: 'naic-ai',
  MAS_FEAT: null,
  SG_AI_FRAMEWORK: null,
  APRA_CPG235: null,
  HKMA_ART: 'hkma-art',
};

/** What the wizard knows about one framework's downstream support. */
export interface FrameworkCoverage {
  frameworkId: FrameworkId;
  /** Catalog id, or `null` when no control catalog exists for this framework. */
  catalogId: string | null;
  /** Controls in the Compliance Center catalog. `null` when there is no catalog. */
  catalogControls: number | null;
  /** Wizard questions scoped to this framework. `0` means the wizard cannot score it. */
  questionCount: number;
  /** Domains whose `regulatoryMappings` cite this framework. */
  domainCount: number;
  /** Every governance domain the wizard has, so `domainCount` carries its denominator. */
  domainsTotal: number;
  /**
   * Of `questionCount`, how many a user selecting ONLY this framework is actually asked.
   *
   * THE DEFECT THIS MEASURES
   * ------------------------
   * `questionCount` counts every question whose `frameworks` array cites this framework,
   * anywhere in the wizard. But `filterDomainsByFramework` filters DOMAINS, on
   * `regulatoryMappings` — so a question scoped to `ISO_42001` that lives in a domain
   * whose mappings do not cite `ISO_42001` is NEVER PUT TO a user who selected ISO 42001
   * alone. The picker chip read "36 questions here" for ISO 42001 while a lone selection
   * surfaces 16 of them. The chip promised depth the wizard cannot deliver.
   *
   * This is the deliverable number: `questionsReachable` is what selecting the framework
   * gets you, and `questionCount - questionsReachable` is what the old chip overstated by.
   */
  questionsReachable: number;
  /**
   * Total questions a lone selection puts to the user, INCLUDING the ones not scoped to
   * this framework that arrive because scoping is per domain.
   *
   * `questionsReachable / questionsInScopedDomains` is the signal-to-noise of the run:
   * for APRA CPG 235 it is 4 of 6, for ISO 42001 it is 16 of 32.
   */
  questionsInScopedDomains: number;
  /**
   * The honest one-line verdict, with no fall-through arm:
   *  - `assessable-and-attestable` the wizard scores it AND the catalog can attest it
   *  - `assessable-only`           the wizard scores it, nothing downstream attests it
   *  - `attestable-only`           the catalog can attest it, no wizard question scores it
   *  - `unsupported`              neither side covers it
   */
  support: 'assessable-and-attestable' | 'assessable-only' | 'attestable-only' | 'unsupported';
}

function catalogControlCount(catalogId: string): number | null {
  const fw = COMPLIANCE_CENTER_FRAMEWORKS.find((f) => f.id === catalogId);
  if (!fw) return null;
  return fw.categories.reduce((n, cat) => n + cat.controls.length, 0);
}

/** Wizard questions per framework, counted from the domain definitions. */
function countQuestions(): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const domain of GOVERNANCE_DOMAINS) {
    for (const question of domain.questions) {
      for (const fw of question.frameworks ?? []) {
        counts[fw] = (counts[fw] ?? 0) + 1;
      }
    }
  }
  return counts;
}

function countDomains(): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const domain of GOVERNANCE_DOMAINS) {
    for (const fw of new Set(domain.regulatoryMappings.map((m) => m.framework))) {
      counts[fw] = (counts[fw] ?? 0) + 1;
    }
  }
  return counts;
}

/**
 * What a LONE selection of each framework actually surfaces, replaying the wizard's own
 * two-stage filter rather than re-stating it.
 *
 * Stage 1 is `filterDomainsByFramework`: keep a domain if ANY of its `regulatoryMappings`
 * cites the framework. Stage 2 is nothing — the domain then contributes every one of its
 * questions. So `inScopedDomains` is what the user is asked, and `reachable` is the subset
 * of those that are scoped to the framework they picked. A question scoped to the
 * framework but sitting in an unmapped domain falls outside BOTH and is unreachable.
 */
function countReachable(): Record<string, { reachable: number; inScopedDomains: number }> {
  const counts: Record<string, { reachable: number; inScopedDomains: number }> = {};
  for (const domain of GOVERNANCE_DOMAINS) {
    for (const fw of new Set(domain.regulatoryMappings.map((m) => m.framework))) {
      const current = counts[fw] ?? { reachable: 0, inScopedDomains: 0 };
      current.inScopedDomains += domain.questions.length;
      current.reachable += domain.questions.filter((q) => (q.frameworks ?? []).includes(fw)).length;
      counts[fw] = current;
    }
  }
  return counts;
}

/**
 * Coverage for every framework the wizard offers, derived at import time.
 *
 * A plain const rather than a hook: nothing here does I/O, and the wizard needs it during
 * its first render to decide how to present the framework checkboxes.
 */
export const FRAMEWORK_COVERAGE: Record<FrameworkId, FrameworkCoverage> = (() => {
  const questions = countQuestions();
  const domains = countDomains();
  const reachable = countReachable();
  const out = {} as Record<FrameworkId, FrameworkCoverage>;
  for (const fw of REGULATORY_FRAMEWORKS) {
    const catalogId = WIZARD_TO_CATALOG_FRAMEWORK[fw.id];
    const catalogControls = catalogId === null ? null : catalogControlCount(catalogId);
    const questionCount = questions[fw.id] ?? 0;
    const attestable = catalogControls !== null && catalogControls > 0;
    // `assessable` keys off REACHABLE, not declared. A framework whose every scoped
    // question sits in an unmapped domain declares questions it can never ask, and
    // scoring it off `questionCount` is the same error as counting a control as covered
    // because a mapping cites it.
    const reach = reachable[fw.id] ?? { reachable: 0, inScopedDomains: 0 };
    const assessable = reach.reachable > 0;
    out[fw.id] = {
      frameworkId: fw.id,
      catalogId,
      catalogControls,
      questionCount,
      domainCount: domains[fw.id] ?? 0,
      domainsTotal: GOVERNANCE_DOMAINS.length,
      questionsReachable: reach.reachable,
      questionsInScopedDomains: reach.inScopedDomains,
      // Explicit four-arm decision. No `: 'assessable-and-attestable'` fall-through —
      // the arm a renderer treats as reassuring must be the one that is hardest to reach.
      support: assessable && attestable
        ? 'assessable-and-attestable'
        : assessable
          ? 'assessable-only'
          : attestable
            ? 'attestable-only'
            : 'unsupported',
    };
  }
  return out;
})();

/**
 * Catalog frameworks the wizard has no `FrameworkId` for.
 *
 * Reported so the omission is a known quantity rather than a silence. These are not a
 * defect on their own — `data-sensitivity` is an internal pre-deployment checklist and
 * `aws-rai-lens` is a Well-Architected lens, neither of which is a regulatory instrument
 * — but they are counted in the 15/826 denominator the Compliance Center shows, so a user
 * comparing the two surfaces is entitled to know why the numbers differ.
 */
export const CATALOG_ONLY_FRAMEWORKS: { catalogId: string; shortName: string; controls: number }[] =
  COMPLIANCE_CENTER_FRAMEWORKS.filter(
    (fw) => !Object.values(WIZARD_TO_CATALOG_FRAMEWORK).includes(fw.id),
  ).map((fw) => ({
    catalogId: fw.id,
    shortName: fw.shortName,
    controls: fw.categories.reduce((n, cat) => n + cat.controls.length, 0),
  }));

/** Wizard frameworks with no control catalog downstream. */
export const WIZARD_ONLY_FRAMEWORKS: FrameworkId[] = (
  Object.keys(WIZARD_TO_CATALOG_FRAMEWORK) as FrameworkId[]
).filter((id) => WIZARD_TO_CATALOG_FRAMEWORK[id] === null);

/**
 * The three-way reconciliation, as a single value a surface can render or a test can pin.
 *
 * `sharedCount + wizardOnly.length` is the size of the `FrameworkId` union, and
 * `sharedCount + catalogOnly.length` is the size of the catalog — both asserted by the
 * test, so a one-sided addition cannot land unnoticed.
 */
export const FRAMEWORK_RECONCILIATION = {
  wizardTotal: REGULATORY_FRAMEWORKS.length,
  catalogTotal: COMPLIANCE_CENTER_FRAMEWORKS.length,
  catalogControlTotal: COMPLIANCE_CENTER_FRAMEWORKS.reduce(
    (n, fw) => n + fw.categories.reduce((m, cat) => m + cat.controls.length, 0),
    0,
  ),
  sharedCount: Object.values(WIZARD_TO_CATALOG_FRAMEWORK).filter((v) => v !== null).length,
  wizardOnly: WIZARD_ONLY_FRAMEWORKS,
  catalogOnly: CATALOG_ONLY_FRAMEWORKS,
  /**
   * Wizard frameworks that no question scores. EMPTY as of the HKMA ART mapping — it was
   * the only member, and the test asserts the emptiness rather than the old contents, so
   * a thirteenth framework added without questions reopens the defect loudly.
   */
  unscored: (Object.keys(FRAMEWORK_COVERAGE) as FrameworkId[]).filter(
    (id) => FRAMEWORK_COVERAGE[id].questionCount === 0,
  ),
  /**
   * Frameworks that declare MORE questions than a lone selection can reach, with the
   * overstatement. Not a severity — an arithmetic difference between what the picker
   * claimed and what the wizard delivers. Non-empty today (ISO 42001 by 20), which is why
   * `questionsReachable` and not `questionCount` is the number the picker renders.
   */
  overstated: (Object.keys(FRAMEWORK_COVERAGE) as FrameworkId[])
    .map((id) => ({
      frameworkId: id,
      declared: FRAMEWORK_COVERAGE[id].questionCount,
      reachable: FRAMEWORK_COVERAGE[id].questionsReachable,
      unreachable: FRAMEWORK_COVERAGE[id].questionCount - FRAMEWORK_COVERAGE[id].questionsReachable,
    }))
    .filter((r) => r.unreachable > 0),
  /**
   * Frameworks a lone selection cannot put a single scoped question to. MUST be empty:
   * a non-empty member is the HKMA ART defect reopened — the wizard offers it, the user
   * answers whatever the mapped domains happen to contain, and the result is scored over
   * nothing that belongs to the framework they chose.
   */
  unreachable: (Object.keys(FRAMEWORK_COVERAGE) as FrameworkId[]).filter(
    (id) => FRAMEWORK_COVERAGE[id].questionsReachable === 0,
  ),
  /**
   * Wizard frameworks no DOMAIN maps, which is the one that actually breaks the wizard:
   * `filterDomainsByFramework` filters on `regulatoryMappings`, so a framework with
   * questions but no domain mapping still yields zero steps when selected alone.
   */
  unmappedByDomain: (Object.keys(FRAMEWORK_COVERAGE) as FrameworkId[]).filter(
    (id) => FRAMEWORK_COVERAGE[id].domainCount === 0,
  ),
} as const;

// ───────────────────────── Control-level coverage ─────────────────────────
//
// `support: 'assessable-and-attestable'` is a per-FRAMEWORK verdict, and it is too coarse
// to be the last word. It goes true the moment ONE question is scoped to a framework,
// which would have let a single token mapping present HKMA ART on the same footing as
// EU AI Act. What a reviewer needs is the denominator: of the controls the Compliance
// Center will be asked to attest, how many does a wizard question actually ask about.
//
// So the mapping is stated per control, and the aggregate is DERIVED from it against the
// catalog. Three properties are load-bearing:
//
//  1. The shape makes a dishonest claim unstateable. `covered` requires a non-empty
//     question tuple and takes no `uncovered` field; `partial` and `none` CANNOT be
//     written without naming both the limb no question asks and the question that would
//     close it. There is no arm where silence reads as coverage.
//  2. `MAPPING_DEFECTS` is derived and must be empty. It catches a mapping that cites a
//     question id that does not exist, or that exists but is not scoped to the framework —
//     i.e. literally "a mapping claiming a control that has no question".
//  3. An unmapped control is counted in its OWN bucket and excluded from the covered
//     count. It is never a zero folded into a percentage.

/** How much of one catalog control the wizard's questions actually ask about. */
export type ControlCoverageDegree = 'covered' | 'partial' | 'none';

/**
 * One catalog control, and the wizard questions that evidence it.
 *
 * A discriminated union rather than a record with optional fields, because the optional
 * version permitted `{ coverage: 'partial' }` with no stated gap — a partial claim that
 * renders exactly like a covered one.
 */
export type ControlQuestionMapping =
  | {
      controlId: string;
      /** Non-empty by type: `covered` is unstateable without a question behind it. */
      questionIds: [string, ...string[]];
      coverage: 'covered';
    }
  | {
      controlId: string;
      questionIds: [string, ...string[]];
      coverage: 'partial';
      /** The limb of this control that NO question asks. Required by the type. */
      uncovered: string;
      /** The question that would close `uncovered`. Required by the type. */
      suggestedQuestion: string;
    }
  | {
      controlId: string;
      /** Empty by type: `none` means no question evidences this control at all. */
      questionIds: [];
      coverage: 'none';
      uncovered: string;
      suggestedQuestion: string;
    };

/**
 * HKMA ART, control by control, against the 20 controls in `hkma-art`.
 *
 * Mapped by what each question ASKS, read against the `label` and `notes` transcribed from
 * the circular — not by keyword. Four questions carrying no HKMA mapping are the evidence
 * that this was not a blanket pass:
 *
 *  - `aa-2` (earned-autonomy progression) — ART has no analogue. Annex C(a) anchors scope
 *    of autonomy to business intent; it says nothing about graduating an agent upwards.
 *  - `im-5` (customer notification of AI incidents) — ART requires incidents reported to
 *    the HKMA (§R.4.3) and A.I. USE disclosed to consumers (§T.9). Neither is notifying a
 *    customer that an incident occurred.
 *  - `ca-4` (tracking regulatory change) — §A.1 asks senior management to re-test the
 *    strategy against the prevailing RISK landscape, which is not regulatory horizon
 *    scanning.
 *  - all five of `finops-cost` — see the module header.
 *
 * Fourteen of the twenty are `partial`. That is the honest reading, not a placeholder: in
 * most cases the wizard asks about one limb of a multi-limb Principle, and the limb it
 * misses is named below with the question that would cover it. §R.4.3 is the clearest
 * example — `aa-3` asks whether a kill switch exists, while the Principle requires it to
 * achieve prompt suspension, access revocation AND prevention of further actions.
 */
export const HKMA_ART_CONTROL_MAP: ControlQuestionMapping[] = [
  // ── A. Accountability ──
  {
    controlId: 'HKMA-A-1',
    questionIds: ['rsk-6', 'rsk-8', 'ca-1', 'ca-6'],
    coverage: 'partial',
    uncovered:
      'Board APPROVAL of the A.I. strategy and risk appetite, as distinct from board oversight of A.I. risk; the allocation of pre-deployment approval and post-deployment monitoring duties across the three lines of defence; and senior management re-testing the strategy against the prevailing risk landscape. No question asks whether an A.I. governance committee exists, who sits on it, or whether its decisions are minuted.',
    suggestedQuestion:
      'Has the board approved an A.I. strategy and risk appetite, and are pre-deployment approval and post-deployment monitoring responsibilities allocated across the first, second and third lines of defence? (compliance / boolean, weight 3)',
  },
  {
    controlId: 'HKMA-A-2',
    questionIds: ['inv-3', 'ho-1', 'ho-2', 'ho-3', 'ho-4', 'ho-5', 'ho-6', 'ho-7', 'ho-8', 'aa-1', 'aa-7'],
    coverage: 'covered',
  },
  {
    controlId: 'HKMA-A-3',
    questionIds: ['inv-1', 'inv-2', 'inv-4', 'inv-5', 'inv-6', 'inv-7', 'inv-8', 'sha-1', 'sha-2', 'sha-4', 'sha-5', 'sha-6'],
    coverage: 'covered',
  },

  // ── R. Resilience ──
  {
    controlId: 'HKMA-R-4',
    // `inv-2` is deliberately NOT here even though it asks about risk classification: it
    // asks for the EU AI Act's four-tier taxonomy, and that answer says nothing about
    // whether a materiality assessment calibrates review rigour. It is mapped to A.3,
    // whose inventory attributes include a risk classification, which it does evidence.
    questionIds: ['rsk-1', 'rsk-7'],
    coverage: 'partial',
    uncovered:
      'Whether the materiality assessment DETERMINES the rigour of review and approval before deployment, and whether material or higher-risk use cases carry senior management sign-off with demonstrable effective challenge from the control and audit functions.',
    suggestedQuestion:
      'Does a documented materiality assessment set the required review depth and approval authority per use case, and do material use cases carry senior management sign-off with recorded challenge from risk and audit? (compliance / boolean, weight 3)',
  },
  {
    controlId: 'HKMA-R-4.1',
    questionIds: ['mdl-1', 'mdl-4', 'mdl-6', 'fb-1', 'ss-2'],
    coverage: 'partial',
    uncovered:
      'Whether residual risks are documented and formally accepted by the approving authority before deployment or continued use, and whether pre-deployment testing covers output variability under STRESSED as well as representative conditions.',
    suggestedQuestion:
      'Are residual risks from pre-deployment testing documented and accepted in writing by the approving authority, and does testing cover output variability under stressed as well as representative conditions? (compliance / boolean, weight 3)',
  },
  {
    controlId: 'HKMA-R-4.2',
    questionIds: ['mdl-2', 'im-1', 'im-4', 'im-7'],
    coverage: 'partial',
    uncovered:
      'The agentic limb the Principle calls out explicitly: whether monitoring covers the INTERMEDIATE STEPS of a process an A.I. carries out rather than only its final outputs. Also the "A.I. versus A.I." case — where A.I. tests or monitors other A.I., whether the weaknesses of both are catered for with human corroborating checks.',
    suggestedQuestion:
      'For AI that takes actions, does monitoring cover the intermediate steps leading to an outcome and not only the final output; and where AI monitors AI, are both systems’ weaknesses catered for with human corroborating checks? (compliance / boolean, weight 3)',
  },
  {
    controlId: 'HKMA-R-4.3',
    questionIds: ['rsk-3', 'mdl-7', 'aa-3', 'aa-4', 'aa-5', 'aa-8', 'im-2', 'im-3', 'im-6', 'im-8'],
    coverage: 'partial',
    uncovered:
      'Whether the kill switch achieves all three limbs the Principle names — prompt suspension, access revocation AND prevention of further actions by the affected model. `aa-3` asks only whether one is in place, and revoking access without stopping in-flight actions does not satisfy §R.4.3. Also whether fallback and recovery arrangements hold sufficient capacity and expertise for severe but plausible scenarios, including third-party failure.',
    suggestedQuestion:
      'Does the kill switch for material use cases achieve prompt suspension, access revocation AND prevention of further actions, and have fallback arrangements been exercised against a severe-but-plausible scenario including third-party failure? (compliance / boolean, weight 3)',
  },
  {
    controlId: 'HKMA-R-4.4',
    questionIds: ['mdl-8', 'aa-6', 'aa-8', 'mag-4', 'im-6', 'ca-2', 'ca-3', 'ca-5', 'ca-6', 'fb-6'],
    coverage: 'partial',
    uncovered:
      'Whether outcome-tracing records capture, for a material generative output, the reference sources, model VERSION, configuration, prompt and the evidence supporting the reasoning — and whether those records are tamper-evident. `ca-2` asks only whether audit trails are maintained, which is a different claim from whether they can be altered afterwards.',
    suggestedQuestion:
      'For material or higher-risk generative outputs, do records capture the model version, configuration, prompt, reference sources and reasoning evidence, and are those records tamper-evident (versioning, delete/overwrite denial, object lock)? (compliance / boolean, weight 3)',
  },
  {
    controlId: 'HKMA-R-5',
    questionIds: ['rsk-1', 'rsk-4', 'rsk-5', 'rsk-8'],
    coverage: 'covered',
  },
  {
    controlId: 'HKMA-R-5.1',
    questionIds: ['dg-1', 'dg-2', 'dg-3', 'dg-4', 'dg-5', 'dg-6'],
    coverage: 'partial',
    uncovered:
      'The contractual bar: whether A.I. service provider contracts prevent re-use of customer personal data or confidential information for model training without specific authorisation. `dg-4` asks about consent for training data the institution holds, not about what a provider may do with it.',
    suggestedQuestion:
      'Do contracts with AI service providers bar re-use of your customer personal data or confidential information for model training without specific authorisation? (compliance / boolean, weight 3)',
  },
  {
    controlId: 'HKMA-R-5.2',
    questionIds: ['rsk-2', 'mdl-5'],
    coverage: 'partial',
    uncovered:
      'Concentration, continuity, substitutability and exit risk for A.I. service providers, and the contract terms the Principle names — audit rights, notification of material changes and incidents, and response and recovery obligations. `rsk-2` and `mdl-5` ask about assessment and monitoring, neither about dependency structure nor about contract content.',
    suggestedQuestion:
      'For each material AI service provider, have concentration, continuity, substitutability and exit been assessed, and do contracts carry audit rights, change and incident notification, and response and recovery obligations? (compliance / boolean, weight 3)',
  },
  {
    controlId: 'HKMA-R-5.3',
    questionIds: ['ss-1', 'ss-2', 'ss-4', 'ss-5', 'ss-6', 'mag-1', 'mag-5', 'mag-6'],
    coverage: 'covered',
  },
  {
    controlId: 'HKMA-R-6',
    questionIds: ['ho-5', 'sha-3'],
    coverage: 'partial',
    uncovered:
      'Whether senior management commits sufficient A.I. talent and capacity against a forward-looking capacity plan, and whether organisation-wide A.I. communication scales with the degree of A.I. use. The two mapped questions cover training only.',
    suggestedQuestion:
      'Is there a forward-looking A.I. talent and capacity plan committed by senior management, scaled to the organisation’s degree of A.I. use? (maturity / scale, weight 2)',
  },

  // ── T. Trust ──
  {
    controlId: 'HKMA-T-7',
    questionIds: ['ss-3', 'ho-4', 'ho-6'],
    coverage: 'partial',
    uncovered:
      'The defined-conditions limb: whether the institution has documented the reliability and safety thresholds at which an output must be WITHHELD, REFERRED for review, or restricted from TRIGGERING AN ACTION. `ss-3` asks whether guardrails exist, not what threshold routes an output away from acting. Also whether outputs with material customer impact are anchored in reliable reference sources.',
    suggestedQuestion:
      'Are the reliability and safety thresholds documented at which an AI output must be withheld, referred for human review, or blocked from triggering an action — and are material customer-facing outputs anchored in reliable reference sources? (compliance / boolean, weight 3)',
  },
  {
    controlId: 'HKMA-T-8',
    questionIds: ['mdl-3', 'te-1', 'te-3', 'te-4', 'te-5', 'te-6'],
    coverage: 'covered',
  },
  {
    controlId: 'HKMA-T-9',
    questionIds: ['fb-1', 'fb-2', 'fb-3', 'fb-4', 'fb-5', 'fb-6', 'fb-7', 'te-2'],
    coverage: 'partial',
    uncovered:
      'The redress limb: whether an affected party can seek clarification, review or re-assessment of an A.I.-driven decision, with a human reviewer empowered to challenge and correct the outcome. Bias monitoring (`fb-*`) and disclosure of A.I. use to consumers (`te-2`) are covered; the route to review is asked by nothing. `te-1` explains a decision to an affected individual, which is not the same as letting them contest it.',
    suggestedQuestion:
      'Can a customer affected by an AI-driven decision request clarification, review or re-assessment, and is the human reviewer empowered to overturn the outcome? (compliance / boolean, weight 3)',
  },

  // ── Annex C: concept note, NOT a supervisory requirement ──
  {
    controlId: 'HKMA-C-A',
    questionIds: ['aa-1', 'aa-7'],
    coverage: 'partial',
    uncovered:
      'Whether an agent’s authorised scope of autonomy is anchored to a documented BUSINESS INTENT, with the business function rather than the technology function as accountable owner, and whether the agent’s actions are assessed for continued consistency with that intent.',
    suggestedQuestion:
      'Is each agent’s authorised scope of autonomy derived from a documented business intent owned by the business function, and are its actions assessed for continued consistency with that intent? (compliance / boolean, weight 2)',
  },
  {
    controlId: 'HKMA-C-B',
    questionIds: ['inv-1', 'inv-5', 'mag-7'],
    coverage: 'partial',
    uncovered:
      'Component lineage for MATERIAL agents across models, data, tools, infrastructure and third-party services. `inv-5` captures data sources and model versions as inventory attributes; nothing asks for the tool, infrastructure and third-party edges, and nothing applies a materiality filter over agents.',
    suggestedQuestion:
      'For agents performing material business functions, is a component lineage maintained across models, data, tools, infrastructure and third-party services? (capability / boolean, weight 2)',
  },
  {
    controlId: 'HKMA-C-C',
    questionIds: ['aa-3', 'aa-5', 'ho-7'],
    coverage: 'partial',
    uncovered:
      'The EX-ANTE checkpoint: whether an intervention point is built into the agentic workflow BEFORE an action with material customer implications is carried out, as distinct from the ex-post stop `aa-3` and `aa-5` cover. `ho-7` measures achievable intervention SPEED, not whether such a checkpoint exists.',
    suggestedQuestion:
      'Are intervention checkpoints built into agentic workflows ahead of actions with material customer implications, so the action is held rather than reversed? (compliance / boolean, weight 2)',
  },
  {
    controlId: 'HKMA-C-D',
    questionIds: ['aa-4', 'mag-1', 'mag-2', 'mag-3', 'mag-5', 'mag-6'],
    coverage: 'covered',
  },
];

/**
 * Frameworks for which a control-level mapping has been done.
 *
 * Only HKMA ART today. A framework absent from here gets `null` from
 * `FRAMEWORK_CONTROL_COVERAGE`, which a renderer must read as "control-level coverage NOT
 * STATED" — never as "fully covered" and never as zero.
 */
const CONTROL_MAPS: Partial<Record<FrameworkId, ControlQuestionMapping[]>> = {
  HKMA_ART: HKMA_ART_CONTROL_MAP,
};

/** Every question id the wizard defines, with the frameworks it is scoped to. */
function questionFrameworkIndex(): Map<string, Set<string>> {
  const index = new Map<string, Set<string>>();
  for (const domain of GOVERNANCE_DOMAINS) {
    for (const question of domain.questions) {
      index.set(question.id, new Set(question.frameworks ?? []));
    }
  }
  return index;
}

function catalogControlIds(catalogId: string): string[] | null {
  const fw = COMPLIANCE_CENTER_FRAMEWORKS.find((f) => f.id === catalogId);
  if (!fw) return null;
  return fw.categories.flatMap((cat) => cat.controls.map((c) => c.id));
}

/** The derived, per-framework control-coverage statement. */
export interface FrameworkControlCoverage {
  frameworkId: FrameworkId;
  catalogId: string;
  /** Controls in the catalog. The denominator, read from `mockData`, never transcribed. */
  controlsTotal: number;
  /** Controls a question asks substantially what the control asks. */
  controlsCovered: number;
  /** Controls where a question asks one limb and the rest is named as a gap. */
  controlsPartial: number;
  /**
   * Controls no question evidences. EXCLUDED from `controlsCovered`, never folded in as
   * a zero.
   */
  controlsUnmapped: number;
  /** Catalog controls the mapping does not mention at all — a reconciliation hole. */
  controlsUnstated: string[];
  /** Mapping entries naming a control the catalog does not have. */
  controlsUnknown: string[];
  /** Every control that is not `covered`, in catalog order, with its gap and fix. */
  gaps: { controlId: string; coverage: 'partial' | 'none'; uncovered: string; suggestedQuestion: string }[];
}

/**
 * A mapping that cites a question which does not exist, or which exists but is not scoped
 * to the framework.
 *
 * Derived, and asserted empty by the tests. This is the machine check behind "no mapping
 * claims a control that has no question": a mapping row can only survive if every id it
 * names resolves to a real question carrying that framework in its `frameworks` array.
 */
export const MAPPING_DEFECTS: { frameworkId: FrameworkId; controlId: string; questionId: string; reason: string }[] =
  (() => {
    const index = questionFrameworkIndex();
    const out: { frameworkId: FrameworkId; controlId: string; questionId: string; reason: string }[] = [];
    for (const [fwKey, map] of Object.entries(CONTROL_MAPS)) {
      const frameworkId = fwKey as FrameworkId;
      for (const entry of map ?? []) {
        for (const questionId of entry.questionIds) {
          const scoped = index.get(questionId);
          if (scoped === undefined) {
            out.push({ frameworkId, controlId: entry.controlId, questionId, reason: 'no such question' });
          } else if (!scoped.has(frameworkId)) {
            out.push({
              frameworkId,
              controlId: entry.controlId,
              questionId,
              reason: 'question exists but is not scoped to this framework',
            });
          }
        }
      }
    }
    return out;
  })();

/**
 * Control-level coverage per framework, derived at import time.
 *
 * `null` for the eleven frameworks with no control map. Counts come from the catalog and
 * the mapping, so scoping one more question to a framework changes them without anyone
 * editing a number.
 */
export const FRAMEWORK_CONTROL_COVERAGE: Record<FrameworkId, FrameworkControlCoverage | null> = (() => {
  const out = {} as Record<FrameworkId, FrameworkControlCoverage | null>;
  for (const fw of REGULATORY_FRAMEWORKS) {
    const map = CONTROL_MAPS[fw.id];
    const catalogId = WIZARD_TO_CATALOG_FRAMEWORK[fw.id];
    if (!map || catalogId === null) {
      out[fw.id] = null;
      continue;
    }
    const catalogIds = catalogControlIds(catalogId) ?? [];
    const byId = new Map(map.map((m) => [m.controlId, m]));
    out[fw.id] = {
      frameworkId: fw.id,
      catalogId,
      controlsTotal: catalogIds.length,
      controlsCovered: map.filter((m) => m.coverage === 'covered').length,
      controlsPartial: map.filter((m) => m.coverage === 'partial').length,
      controlsUnmapped: map.filter((m) => m.coverage === 'none').length,
      controlsUnstated: catalogIds.filter((id) => !byId.has(id)),
      controlsUnknown: map.map((m) => m.controlId).filter((id) => !catalogIds.includes(id)),
      gaps: catalogIds
        .map((id) => byId.get(id))
        .filter(
          // Narrows to the two arms that CARRY `uncovered` and `suggestedQuestion`, so the
          // object below reads them without a cast. The `covered` arm has no such fields,
          // which is the whole point of the union.
          (m): m is Extract<ControlQuestionMapping, { coverage: 'partial' | 'none' }> =>
            m !== undefined && m.coverage !== 'covered',
        )
        .map((m) => ({
          controlId: m.controlId,
          coverage: m.coverage,
          uncovered: m.uncovered,
          suggestedQuestion: m.suggestedQuestion,
        })),
    };
  }
  return out;
})();

/**
 * One line for the framework checkbox stating control-level coverage.
 *
 * Deliberately leads with the weakest true statement. "6 of 20 controls fully evidenced"
 * is the number a reviewer needs; "HKMA ART is assessable" is the number that misleads.
 * An unmapped control is reported in its own clause rather than added to either side.
 *
 * THE ASYMMETRY THIS ALSO CLOSES
 * ------------------------------
 * Only HKMA ART has a control-level map, so an earlier draft of this function returned
 * `null` for the other eleven and their rows showed no control line at all. That made HKMA
 * ART — the one framework whose coverage has actually been counted — look WORSE than
 * EU AI Act, whose control-level coverage is simply unmeasured. Silence read as a pass.
 * A framework with a catalog but no map now says so explicitly, and `null` is reserved for
 * the case where there is no catalog to reconcile against, which `frameworkCoverageNote`
 * already discloses in its own words.
 */
export function frameworkControlCoverageNote(
  coverage: FrameworkControlCoverage | null,
  framework?: FrameworkCoverage,
): string | null {
  if (coverage === null) {
    if (framework === undefined) return null;
    if (framework.catalogControls === null || framework.catalogControls === 0) return null;
    return `Control-level coverage NOT reconciled: it is not known how many of these ${framework.catalogControls} controls a question here actually asks about. Do not read this as full coverage.`;
  }
  const parts = [
    `${coverage.controlsCovered} of ${coverage.controlsTotal} controls fully evidenced by a question here`,
  ];
  if (coverage.controlsPartial > 0) {
    parts.push(`${coverage.controlsPartial} partially, with the missing limb named`);
  }
  // Never "0 unmapped" — an absent bucket is reported by its absence, and a present one is
  // the thing a reviewer must see.
  if (coverage.controlsUnmapped > 0) {
    parts.push(`${coverage.controlsUnmapped} with NO question at all`);
  }
  if (coverage.controlsUnstated.length > 0) {
    parts.push(`${coverage.controlsUnstated.length} not yet reconciled against this wizard`);
  }
  return `${parts.join('; ')}.`;
}

/**
 * The measured reach of one framework through the wizard, as a sentence.
 *
 * NEVER returns `null`. Reach is worth stating for EU AI Act (13 of 14 domains) exactly as
 * much as for APRA CPG 235 (1 of 14), and a helper that fell silent on the broad ones
 * would make silence the reassuring arm — the same asymmetry
 * `frameworkControlCoverageNote` had to close. The caller decides the styling; this
 * decides the facts.
 *
 * It states no severity and applies no threshold. "1 of 14 governance domains" is a
 * measurement; "thin coverage" would be a verdict, and which depth is acceptable for which
 * framework is not this module's call. The fraction is left to speak for itself.
 */
export function frameworkReachNote(coverage: FrameworkCoverage): string {
  const parts = [
    `Reaches ${coverage.domainCount} of ${coverage.domainsTotal} governance domains`,
  ];
  if (coverage.questionsReachable === 0) {
    // The one hard arm. Stated first and absolutely, because every other number below is
    // meaningless when none of them is about the framework the user picked.
    return `Selecting this alone puts NO question scoped to it to you — it reaches ${coverage.domainCount} of ${coverage.domainsTotal} governance domains and ${coverage.questionCount} questions cite it, but none of those two sets overlap. An assessment run on this selection is not an assessment of this framework.`;
  }
  parts.push(`${coverage.questionsReachable} question${coverage.questionsReachable === 1 ? '' : 's'} scoped to it are asked`);
  const unscoped = coverage.questionsInScopedDomains - coverage.questionsReachable;
  if (unscoped > 0) {
    parts.push(
      `alongside ${unscoped} that ${unscoped === 1 ? 'comes' : 'come'} in with those domains and ${unscoped === 1 ? 'is' : 'are'} scoped elsewhere`,
    );
  }
  const unreachable = coverage.questionCount - coverage.questionsReachable;
  if (unreachable > 0) {
    // Never silently drop the difference: the declared count is what the chip used to
    // promise, and a reader comparing surfaces is entitled to the reconciliation.
    parts.push(
      `${unreachable} further question${unreachable === 1 ? '' : 's'} cite${unreachable === 1 ? 's' : ''} it but sit${unreachable === 1 ? 's' : ''} in domains this selection does not open`,
    );
  }
  return `${parts.join('; ')}.`;
}

/**
 * One short sentence for the framework checkbox, naming what the selection will and will
 * not get the user.
 *
 * Returns `null` only for the fully-supported case, where there is nothing to disclose.
 */
export function frameworkCoverageNote(coverage: FrameworkCoverage): string | null {
  switch (coverage.support) {
    case 'assessable-and-attestable':
      return null;
    case 'assessable-only':
      return `No control catalog — the Compliance Center cannot attest against this framework, so its gaps cannot be evidenced there.`;
    case 'attestable-only':
      return `${coverage.catalogControls} controls in the Compliance Center, but no assessment question is scoped to this framework — selecting it adds nothing to this wizard.`;
    case 'unsupported':
      return `Not assessable here and not attestable in the Compliance Center — no question and no control catalog is scoped to it.`;
  }
}
