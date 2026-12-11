/**
 * Guards the two defects fixed in the compliance catalog on 2026-10-23, both of which are
 * one-line regressions to re-introduce and invisible on screen once introduced.
 *
 * SCOPE NOTE, 2026-10-26: `aws-rai-lens` is no longer the exception this file was written
 * to describe — it is now the RULE. All 826 catalog statuses became `not-started`, so the
 * 649 seeded passes that made this framework's 35 corrected rows stand out are gone, and
 * the `tallyChecklist([raiLens])` assertions below no longer DISTINGUISH this framework
 * from the other fourteen. They are kept rather than deleted because they still pin the
 * thing that matters locally: that nothing re-seeds a pass here, and that the exclusion
 * leaves the numerator and the denominator together. The catalog-wide version of the same
 * invariant, with its paired presence assertions, lives in
 * `test_catalog_statuses_are_unassessed.test.ts`. Part 2 below is UNAFFECTED — the 46
 * `autoDetectSource` declarations were deliberately left intact by that change.
 *
 * 1. AWS RAI LENS MUST NOT CARRY A PASS. `aws-rai-lens` used to carry 31 `pass` + 4
 *    `in-progress` SEEDED literals, which rendered as `31/35 passing` and an `89% checklist
 *    marked compliant` headline, while GET /govern/compliance/posture reported
 *    `pass_count: 0, assessed_count: 0, not_started_count: 35` for the same framework. Two
 *    surfaces of one product contradicting each other on a responsible-AI claim. Nothing
 *    could ever have corrected those literals: no control declared an `autoDetectSource`,
 *    `useControlEvaluation.mergeControl` returns early when that field is absent, and the
 *    persisted scanner wrote no RAI id, so the merged framework equalled the literal
 *    whatever AWS said.
 *
 *    The fix was to make all 35 `not-started`, which is EXCLUSION rather than a zero:
 *    every checklist denominator in the Compliance Center is `total - notStarted`, so the
 *    rows leave the numerator and the denominator together. The assertions below are on
 *    that exclusion over the RAW catalog, not on the string "not-started", so they are
 *    unaffected by the twelve controls now joined to a live measurement - a joined row
 *    enters the denominators at MERGE time, and `tallyChecklist` here reads the literals.
 *
 * 2. A DECLARED `autoDetectSource` IS AN ASSERTION. POST /govern/controls/evaluate
 *    dispatches on that string into evaluators that never read `control_id`, so one source
 *    answers every control naming it with one identical existence string. 64 off-point
 *    declarations were deleted; 34 survived, and 12 `rai-posture` declarations were added
 *    afterwards. The exact surviving set is pinned here because the deleted ones are each a
 *    single word on a single line, nothing in CI regenerates them, and a re-added one draws
 *    a green live verdict on a page where nothing measured the control. See the
 *    `autoDetectSource` doc comment in mockData.ts for the per-source reasoning, including
 *    why `rai-posture` is exempt from the existence test (it is the one evaluator that
 *    dispatches on `control_id` and declines the controls it has no claim for).
 */

import { describe, it, expect } from 'vitest';
import { tallyChecklist } from '../components/govern/controlBasis';
import {
  COMPLIANCE_CENTER_FRAMEWORKS,
  COMPLIANCE_FRAMEWORKS,
} from '../components/govern/mockData';

const raiLens = COMPLIANCE_CENTER_FRAMEWORKS.find((fw) => fw.id === 'aws-rai-lens');

/**
 * Every `(framework_id, control_id) -> source` the catalog is allowed to declare.
 *
 * 40 of these are pairs `run_auto_detection` in govern_compliance_service.py actually
 * writes (28 plus the 12 aws-rai-lens rows), so the checklist tab and the stored
 * attestation reach the same control through the same AWS read. The other 6 are kept
 * deliberately because their evaluator is on point for the control's claim:
 *   - eu-ai-act/Art.12 ("logging enabled") <- `_evaluate_cloudtrail` measures
 *     `GetTrailStatus.IsLogging`, and FAILS on a stopped trail.
 *   - sr26-2/AI-1, owasp LLM02-3 + LLM09-1, finos AIR-OP-004 + AIR-OP-020 <-
 *     `_evaluate_bedrock_guardrails`, the only evaluator that is not an existence probe:
 *     it joins per-agent attachment across the fleet and is capped below PASS.
 */
const ALLOWED_AUTO_DETECT: ReadonlyArray<readonly [string, string, string]> = [
  ['sr26-2', 'USE-2', 'cloudwatch'],
  ['sr26-2', 'GOV-1', 'bedrock-agents'],
  ['sr26-2', 'AI-1', 'bedrock-guardrails'],
  ['nist-ai-rmf', 'NIST-GV-1.6', 'bedrock-agents'],
  ['nist-ai-rmf', 'NIST-MS-1.1', 'cloudwatch'],
  // Its checklist source DELIBERATELY differs from what the scanner writes (`cloudtrail`),
  // so the stored non-passing row can overwrite the fabricated pass an existence check
  // persisted here. Do not "fix" this one to match.
  ['nist-ai-rmf', 'NIST-MG-3.1', 'config-rules'],
  ['eu-ai-act', 'Art.12', 'cloudtrail'],
  ['owasp-llm-top10', 'LLM01-1', 'bedrock-guardrails'],
  ['owasp-llm-top10', 'LLM02-1', 'bedrock-guardrails'],
  ['owasp-llm-top10', 'LLM02-3', 'bedrock-guardrails'],
  ['owasp-llm-top10', 'LLM03-1', 'bedrock-agents'],
  ['owasp-llm-top10', 'LLM07-1', 'secrets-manager'],
  ['owasp-llm-top10', 'LLM08-1', 'iam'],
  ['owasp-llm-top10', 'LLM09-1', 'bedrock-guardrails'],
  ['owasp-llm-top10', 'LLM10-1', 'api-gateway'],
  ['owasp-llm-top10', 'LLM10-2', 'cost-explorer'],
  ['finos-air', 'AIR-OP-004', 'bedrock-guardrails'],
  ['finos-air', 'AIR-OP-005', 'bedrock-agents'],
  ['finos-air', 'AIR-OP-014', 'cloudwatch'],
  ['finos-air', 'AIR-OP-019', 'cloudwatch'],
  ['finos-air', 'AIR-OP-020', 'bedrock-guardrails'],
  ['finos-air', 'AIR-SEC-010', 'bedrock-guardrails'],
  ['finos-air', 'AIR-PREV-003', 'bedrock-guardrails'],
  ['finos-air', 'AIR-PREV-012', 'iam'],
  ['finos-air', 'AIR-PREV-017', 'bedrock-guardrails'],
  ['finos-air', 'AIR-DET-001', 'cloudtrail'],
  ['finos-air', 'AIR-DET-004', 'cloudwatch'],
  ['finos-air', 'AIR-DET-009', 'cloudwatch'],
  ['hkma-art', 'HKMA-A-3', 'agent-inventory'],
  ['hkma-art', 'HKMA-R-4.4', 'audit-posture'],
  ['hkma-art', 'HKMA-R-5.1', 'macie'],
  ['hkma-art', 'HKMA-R-5.3', 'bedrock-guardrails'],
  ['hkma-art', 'HKMA-T-7', 'bedrock-guardrails'],
  // ADDED 2026-10-29, hkma-art 6 probes -> 10. Each source below was verified to have real
  // backend dispatch in BOTH govern_compliance_service.py and govern_controls_service.py
  // before being allowlisted here - a declaration with no evaluator is exactly the unearned
  // pass this file exists to block, so the check was "does the backend dispatch it", not
  // "does the catalog declare it".
  //
  // HKMA-R-4.3 is the one that matters. It is the kill-switch control, it was the ONLY
  // unprobed control in the stakeholder's "human-on-the-loop / kill switch" theme, and it
  // was sitting at `pass` on a human attestation - green for the wrong reason on the exact
  // row an examiner opens to test "can you stop it?". The capability behind it is now the
  // most strongly evidenced thing in the product: armed, denied on Converse at 9.5s,
  // disarmed, answering again, with iam:ListRolePolicies read independently of AVA.
  ['hkma-art', 'HKMA-A-2', 'owner-accountability'],
  ['hkma-art', 'HKMA-R-4.1', 'testing-assurance'],
  ['hkma-art', 'HKMA-R-4.2', 'ai-monitoring'],
  ['hkma-art', 'HKMA-R-4.3', 'agent-killswitch'],
  ['hkma-art', 'HKMA-R-5.2', 'third-party-risk'],
  // The twelve aws-rai-lens controls joined to the eight-dimension Responsible-AI posture.
  // These are the only declarations in the catalog whose evaluator dispatches on
  // `control_id`: `_evaluate_rai_posture` resolves the control in
  // core/rai_control_verdicts.CLAIMS_BY_CONTROL, which names one GRADING signal each, and
  // returns no verdict for a control it has no claim for. Each pair is also written by
  // `run_auto_detection` under the same source, from the same derivation, so the rendered
  // verdict and the stored attestation cannot differ. None can reach a PASS.
  ['aws-rai-lens', 'RAI-GOV-2', 'rai-posture'],
  ['aws-rai-lens', 'RAI-FAIR-1', 'rai-posture'],
  ['aws-rai-lens', 'RAI-FAIR-3', 'rai-posture'],
  ['aws-rai-lens', 'RAI-EXP-1', 'rai-posture'],
  ['aws-rai-lens', 'RAI-EXP-2', 'rai-posture'],
  ['aws-rai-lens', 'RAI-PRIV-1', 'rai-posture'],
  ['aws-rai-lens', 'RAI-ROB-2', 'rai-posture'],
  ['aws-rai-lens', 'RAI-ROB-3', 'rai-posture'],
  ['aws-rai-lens', 'RAI-TRANS-1', 'rai-posture'],
  ['aws-rai-lens', 'RAI-TRANS-4', 'rai-posture'],
  ['aws-rai-lens', 'RAI-CTRL-2', 'rai-posture'],
  ['aws-rai-lens', 'RAI-CTRL-4', 'rai-posture'],
];

/**
 * The aws-rai-lens controls that must stay unjoined, and why each one is not an oversight.
 *
 * RAI-ROB-1 ("Adversarial testing conducted") and RAI-TRANS-5 ("Version history and
 * changelog maintained") are the two that look measurable from the posture surface and are
 * not: the only signal that speaks to ROB-1 is `bedrock-eval-safety-metrics`, a CONTEXT
 * signal whose denominator is the models the customer chose to evaluate rather than the
 * governed estate, and TRANS-5 has no signal at all. The other 21 are process,
 * documentation and contractual obligations.
 */
const RAI_LENS_DELIBERATELY_UNJOINED = [
  'RAI-GOV-1', 'RAI-GOV-3', 'RAI-GOV-4', 'RAI-GOV-5',
  'RAI-FAIR-2', 'RAI-FAIR-4', 'RAI-FAIR-5',
  'RAI-EXP-3', 'RAI-EXP-4', 'RAI-EXP-5',
  'RAI-PRIV-2', 'RAI-PRIV-3', 'RAI-PRIV-4', 'RAI-PRIV-5',
  'RAI-ROB-1', 'RAI-ROB-4', 'RAI-ROB-5',
  'RAI-TRANS-2', 'RAI-TRANS-3', 'RAI-TRANS-5',
  'RAI-CTRL-1', 'RAI-CTRL-3', 'RAI-CTRL-5',
];

function declaredAutoDetect(): string[] {
  const out: string[] = [];
  COMPLIANCE_CENTER_FRAMEWORKS.forEach((fw) => {
    fw.categories.forEach((cat) => {
      cat.controls.forEach((ctrl) => {
        if (ctrl.autoDetectSource) out.push(`${fw.id}|${ctrl.id}|${ctrl.autoDetectSource}`);
      });
    });
  });
  return out.sort();
}

describe('aws-rai-lens carries no unearned pass', () => {
  it('is present in the catalog with its full 35 controls', () => {
    expect(raiLens).toBeDefined();
    const controls = raiLens!.categories.flatMap((c) => c.controls);
    // 35 is the published size of the AWS Well-Architected Responsible AI Lens control set
    // and is also what the posture endpoint reports as `total_controls`. The framework must
    // not shrink to make a ratio look better.
    expect(controls).toHaveLength(35);
  });

  it('contributes nothing to either side of the checklist ratio', () => {
    const tally = tallyChecklist([raiLens!]);
    expect(tally.total).toBe(35);
    // The numerator.
    expect(tally.pass).toBe(0);
    // The denominator. `applicable` is `total - notStarted`, which is the same expression
    // ComplianceCenter's `pct` and its framework-selector tile use, so 0 here means the
    // rows are excluded from both rather than counted as failures.
    expect(tally.applicable).toBe(0);
    // Nothing is claimed as in-flight or as a measured gap either. A seeded `in-progress`
    // asserts that work is underway and a seeded `fail` asserts a measured negative; on an
    // unassessed control both are fabrications, in opposite directions.
    expect(tally.inProgress).toBe(0);
    expect(tally.fail).toBe(0);
  });

  it('declares rai-posture on exactly the twelve controls that have a measurement', () => {
    const declared = raiLens!.categories
      .flatMap((c) => c.controls)
      .filter((ctrl) => ctrl.autoDetectSource);
    // Until the on-point evaluator existed this list had to be EMPTY, because any
    // declaration would have routed the control to a GENERIC per-source evaluator that
    // ignores `control_id` and answers every control naming it with one existence string.
    // `rai-posture` is the one evaluator that resolves the control first and declines the
    // ones it has no measurement for, so the correct assertion is no longer "none" but
    // "exactly these, all from that source".
    expect(declared.every((ctrl) => ctrl.autoDetectSource === 'rai-posture')).toBe(true);
    expect(declared.map((c) => c.id).sort()).toEqual(
      ALLOWED_AUTO_DETECT.filter(([fw]) => fw === 'aws-rai-lens')
        .map(([, id]) => id)
        .sort()
    );
  });

  it('leaves the other 23 controls declaring nothing', () => {
    const undeclared = raiLens!.categories
      .flatMap((c) => c.controls)
      .filter((ctrl) => !ctrl.autoDetectSource)
      .map((ctrl) => ctrl.id);
    // Pinned as an explicit list rather than as a count: the thing worth catching is a
    // specific control acquiring a source it has no measurement for, and RAI-ROB-1 /
    // RAI-TRANS-5 are the two most likely to be added by someone reading the pillar names.
    expect(undeclared.sort()).toEqual([...RAI_LENS_DELIBERATELY_UNJOINED].sort());
  });

  it('carries no seeded remediation deadline', () => {
    const withDueDate = raiLens!.categories
      .flatMap((c) => c.controls)
      .filter((ctrl) => ctrl.dueDate);
    // A due date on a control nobody assessed invents a programme of work, and it also
    // feeds ComplianceCenter's cross-framework "upcoming due dates" list.
    expect(withDueDate.map((c) => c.id)).toEqual([]);
  });

  it('rolls up to the executive summary as unscored, never as on-track', () => {
    const entry = COMPLIANCE_FRAMEWORKS.find((f) => f.name === raiLens!.shortName);
    expect(entry).toBeDefined();
    expect(entry!.covered).toBe(0);
    expect(entry!.total).toBe(0);
    // `on-track` paints an emerald bar on the Governance Command Center. A framework with
    // nothing assessed must never reach it.
    expect(entry!.status).not.toBe('on-track');
  });
});

describe('autoDetectSource declarations stay pinned to the on-point set', () => {
  it('declares exactly the allowed (framework, control, source) triples', () => {
    const expected = ALLOWED_AUTO_DETECT.map(([fw, id, src]) => `${fw}|${id}|${src}`).sort();
    expect(declaredAutoDetect()).toEqual(expected);
  });

  it('names no source outside the backend dispatch table', () => {
    // The 12 evaluators in govern_controls_service.py's `evaluators` dict (13 keys -
    // `config` and `config-rules` share one), plus the three
    // the PERSISTED scanner writes but POST /evaluate has no evaluator for. Those three
    // return `unknown`, which the row renderer already distinguishes from a measurement.
    const dispatchable = new Set([
      'cloudtrail',
      'cloudwatch',
      'bedrock-guardrails',
      'bedrock-agents',
      'config',
      'config-rules',
      'sagemaker',
      'iam',
      'glue',
      'agent-inventory',
      'audit-posture',
      // Added with the hkma-art probes above; each verified to dispatch in the backend.
      'owner-accountability',
      'agent-killswitch',
      'ai-monitoring',
      'testing-assurance',
      'third-party-risk',
      'macie',
      'rai-posture',
      'secrets-manager',
      'api-gateway',
      'cost-explorer',
    ]);
    const unknown = declaredAutoDetect()
      .map((row) => row.split('|')[2])
      .filter((src) => !dispatchable.has(src));
    expect(unknown).toEqual([]);
  });

  it('no longer declares a probe for the two frameworks whose every declaration was off point', () => {
    // cri-fs-ai-rmf had 41 and naic-ai had 2; none of the 43 was evidenceable by the
    // generic evaluator its control nominated. Measured live: `sagemaker` passed "Bias
    // detection metrics are computed" on "1 models registered, 1 endpoints (1 in-service)",
    // and `cloudwatch` passed "Loss ratio impact monitoring for AI-influenced pricing" on
    // "76 CloudWatch alarms configured".
    (['cri-fs-ai-rmf', 'naic-ai'] as const).forEach((fwId) => {
      const fw = COMPLIANCE_CENTER_FRAMEWORKS.find((f) => f.id === fwId);
      expect(fw).toBeDefined();
      const declared = fw!.categories
        .flatMap((c) => c.controls)
        .filter((ctrl) => ctrl.autoDetectSource)
        .map((ctrl) => ctrl.id);
      expect(declared).toEqual([]);
    });
  });
});
