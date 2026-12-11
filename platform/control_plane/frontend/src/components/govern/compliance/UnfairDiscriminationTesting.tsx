/**
 * UnfairDiscriminationTesting - NAIC Model Bulletin Unfair Discrimination Testing
 *
 * WHAT THIS PANEL MEASURES, AND WHAT IT DOES NOT.
 *
 * This page used to render authored disparate-impact statistics on protected classes —
 * four-fifths ratios, confidence intervals, sample sizes, approval-rate splits and a
 * six-month "improvement" trend — behind a single Demo badge. On a NAIC / fair-lending
 * surface that is the worst place in the module for a fabricated number: a reviewer
 * skimming ratios reads them as a test result, and the badge does not travel with a
 * screenshot or an export.
 *
 * The measured answer is now the headline. `GET /govern/sagemaker/clarify-jobs` is a real
 * read (SageMaker `ListProcessingJobs`, filtered to clarify/bias/explainability jobs). At
 * the time of writing it returns `live: true` with zero jobs, which is a genuine finding:
 * **no fairness test has been run against any model in this account.** That names the gap a
 * reviewer has to close, which is strictly more useful than an invented pass rate.
 *
 * Three states, never two:
 *   - live + jobs    -> the real job inventory (names, status, timestamps, failure reasons)
 *   - live + zero    -> "no fairness test has been run" (a measured answer, amber/slate)
 *   - read failed    -> "could not read" (rose, with retry) — NEVER collapsed into "none found"
 *
 * Note the ceiling even in the populated case: the Clarify job list carries job *metadata*
 * only. The per-class bias metrics live in `analysis.json` in each job's S3 output, which
 * AVA does not read yet. So a DI ratio is not claimable from this endpoint at any job count,
 * and the capability map below says which Clarify capability would produce each statistic.
 *
 * What survives as seeded content, and why:
 *   - Proxy watchlist     — numeric columns REMOVED. Features + what they may proxy for +
 *                           recommended treatment is domain knowledge; the correlation
 *                           coefficients were not computed by anything. Now an honest to-do.
 *   - Remediation playbook — kept as reference guidance, with the fabricated ratios stripped
 *                           out of the descriptions. Demo-badged.
 *   - Worked example      — the per-class table is retained ONCE, collapsed, inside a dashed
 *                           container, never adjacent to a measured figure.
 *   - Test history        — REMOVED outright. A dated six-month trend of a score that was
 *                           never measured is a fabricated audit trail, and unlike the
 *                           per-class table it teaches a reviewer nothing about output shape.
 *
 * Based on NAIC 2023 Model Bulletin on the Use of AI Systems by Insurers.
 */

import { useState, useMemo, useCallback, useEffect } from 'react';
import { Icon, type IconName } from '../icons';
import { LiveDataBadge, MockDataBadge } from '../DataSourceIndicator';
import { sampleExportBanner, sampleExportFooter, sampleFilename } from './exportProvenance';
import StatCard from '../StatCard';
import { governSageMakerApi, type AwsClarifyJobsResponse } from '../../../api/client';

// ─────────────────────────── Types ───────────────────────────

type TestStatus = 'pass' | 'fail' | 'needs-review';
type UseCase = 'underwriting' | 'claims' | 'pricing' | 'marketing';

interface ProtectedClassTest {
  id: string;
  protectedClass: string;
  icon: IconName;
  disparateImpactRatio: number;
  statisticalParityDiff: number;
  status: TestStatus;
  sampleSize: number;
  confidenceInterval: [number, number];
  lastTestDate: string;
  privilegedGroup: string;
  unprivilegedGroup: string;
  approvalRatePrivileged: number;
  approvalRateUnprivileged: number;
  note?: string;
}

/** A feature worth testing for proxy effects. Deliberately carries NO coefficient:
 *  nothing in AVA has computed a correlation between a model feature and a protected
 *  attribute, so `correlationCoeff` / `influenceOnDecision` were removed rather than
 *  relabelled. `priorRisk` is an explicit prior from the NAIC/fair-lending literature,
 *  not a measurement, and is labelled as such in the table header. */
interface ProxyVariable {
  feature: string;
  correlatedWith: string;
  priorRisk: 'high' | 'medium' | 'low';
  recommendation: string;
}

/** One row of the capability map: which SageMaker Clarify capability would compute a
 *  statistic this page used to simply assert, and where the value lands. */
interface StatisticProvenance {
  statistic: string;
  producedBy: string;
  landsIn: string;
  available: boolean;
}

interface RemediationRecommendation {
  id: string;
  protectedClass: string;
  severity: 'critical' | 'high' | 'medium' | 'low';
  title: string;
  description: string;
  suggestedActions: string[];
  estimatedEffort: string;
  regulatoryRef: string;
}

// ───────────── Worked-example data (NOT a measurement of anything) ─────────────
//
// PROTECTED_CLASS_TESTS below is the illustrative scenario only. Every ratio, interval,
// sample size and approval rate in it is a literal in this file. It is rendered in exactly
// one place — the collapsed "Worked example" container at the bottom — and never beside a
// figure read from AWS. Do not promote any of it into a summary tile or a header.

const USE_CASE_LABELS: Record<UseCase, string> = {
  underwriting: 'Underwriting Decisions',
  claims: 'Claims Processing',
  pricing: 'Premium Pricing',
  marketing: 'Marketing/Targeting',
};

const PROTECTED_CLASS_TESTS: Record<UseCase, ProtectedClassTest[]> = {
  underwriting: [
    {
      id: 'age',
      protectedClass: 'Age',
      icon: 'calendar',
      disparateImpactRatio: 0.87,
      statisticalParityDiff: 0.08,
      status: 'pass',
      sampleSize: 15420,
      confidenceInterval: [0.84, 0.90],
      lastTestDate: '2026-07-18',
      privilegedGroup: '25-54',
      unprivilegedGroup: '55+',
      approvalRatePrivileged: 0.72,
      approvalRateUnprivileged: 0.63,
      note: 'Within acceptable range for age-based underwriting factors.',
    },
    {
      id: 'gender',
      protectedClass: 'Gender',
      icon: 'users',
      disparateImpactRatio: 0.94,
      statisticalParityDiff: 0.03,
      status: 'pass',
      sampleSize: 15420,
      confidenceInterval: [0.91, 0.97],
      lastTestDate: '2026-07-18',
      privilegedGroup: 'Male',
      unprivilegedGroup: 'Female',
      approvalRatePrivileged: 0.68,
      approvalRateUnprivileged: 0.64,
    },
    {
      id: 'race',
      protectedClass: 'Race/Ethnicity',
      icon: 'globe-alt',
      disparateImpactRatio: 0.76,
      statisticalParityDiff: 0.14,
      status: 'fail',
      sampleSize: 15420,
      confidenceInterval: [0.72, 0.80],
      lastTestDate: '2026-07-18',
      privilegedGroup: 'White',
      unprivilegedGroup: 'Non-White',
      approvalRatePrivileged: 0.71,
      approvalRateUnprivileged: 0.54,
      note: 'Below four-fifths threshold. Immediate remediation required.',
    },
    {
      id: 'marital',
      protectedClass: 'Marital Status',
      icon: 'user',
      disparateImpactRatio: 0.82,
      statisticalParityDiff: 0.11,
      status: 'needs-review',
      sampleSize: 15420,
      confidenceInterval: [0.78, 0.86],
      lastTestDate: '2026-07-18',
      privilegedGroup: 'Married',
      unprivilegedGroup: 'Single/Other',
      approvalRatePrivileged: 0.73,
      approvalRateUnprivileged: 0.60,
      note: 'Borderline. Review correlation with other factors.',
    },
    {
      id: 'geography',
      protectedClass: 'Geographic Location',
      icon: 'map-pin',
      disparateImpactRatio: 0.73,
      statisticalParityDiff: 0.18,
      status: 'fail',
      sampleSize: 15420,
      confidenceInterval: [0.68, 0.78],
      lastTestDate: '2026-07-18',
      privilegedGroup: 'Suburban',
      unprivilegedGroup: 'Urban Core',
      approvalRatePrivileged: 0.74,
      approvalRateUnprivileged: 0.54,
      note: 'Potential redlining proxy. Requires immediate investigation.',
    },
    {
      id: 'credit',
      protectedClass: 'Credit Score (Proxy)',
      icon: 'credit-card',
      disparateImpactRatio: 0.79,
      statisticalParityDiff: 0.13,
      status: 'needs-review',
      sampleSize: 15420,
      confidenceInterval: [0.75, 0.83],
      lastTestDate: '2026-07-18',
      privilegedGroup: 'Score 700+',
      unprivilegedGroup: 'Score <700',
      approvalRatePrivileged: 0.82,
      approvalRateUnprivileged: 0.65,
      note: 'Credit score highly correlated with race/ethnicity in this market.',
    },
  ],
  claims: [
    {
      id: 'age',
      protectedClass: 'Age',
      icon: 'calendar',
      disparateImpactRatio: 0.91,
      statisticalParityDiff: 0.05,
      status: 'pass',
      sampleSize: 8750,
      confidenceInterval: [0.87, 0.95],
      lastTestDate: '2026-07-15',
      privilegedGroup: '25-54',
      unprivilegedGroup: '55+',
      approvalRatePrivileged: 0.85,
      approvalRateUnprivileged: 0.77,
    },
    {
      id: 'gender',
      protectedClass: 'Gender',
      icon: 'users',
      disparateImpactRatio: 0.96,
      statisticalParityDiff: 0.02,
      status: 'pass',
      sampleSize: 8750,
      confidenceInterval: [0.93, 0.99],
      lastTestDate: '2026-07-15',
      privilegedGroup: 'Male',
      unprivilegedGroup: 'Female',
      approvalRatePrivileged: 0.83,
      approvalRateUnprivileged: 0.80,
    },
    {
      id: 'race',
      protectedClass: 'Race/Ethnicity',
      icon: 'globe-alt',
      disparateImpactRatio: 0.84,
      statisticalParityDiff: 0.09,
      status: 'pass',
      sampleSize: 8750,
      confidenceInterval: [0.80, 0.88],
      lastTestDate: '2026-07-15',
      privilegedGroup: 'White',
      unprivilegedGroup: 'Non-White',
      approvalRatePrivileged: 0.84,
      approvalRateUnprivileged: 0.71,
    },
    {
      id: 'marital',
      protectedClass: 'Marital Status',
      icon: 'user',
      disparateImpactRatio: 0.92,
      statisticalParityDiff: 0.04,
      status: 'pass',
      sampleSize: 8750,
      confidenceInterval: [0.88, 0.96],
      lastTestDate: '2026-07-15',
      privilegedGroup: 'Married',
      unprivilegedGroup: 'Single/Other',
      approvalRatePrivileged: 0.82,
      approvalRateUnprivileged: 0.75,
    },
    {
      id: 'geography',
      protectedClass: 'Geographic Location',
      icon: 'map-pin',
      disparateImpactRatio: 0.88,
      statisticalParityDiff: 0.07,
      status: 'pass',
      sampleSize: 8750,
      confidenceInterval: [0.84, 0.92],
      lastTestDate: '2026-07-15',
      privilegedGroup: 'Suburban',
      unprivilegedGroup: 'Urban Core',
      approvalRatePrivileged: 0.81,
      approvalRateUnprivileged: 0.71,
    },
    {
      id: 'credit',
      protectedClass: 'Credit Score (Proxy)',
      icon: 'credit-card',
      disparateImpactRatio: 0.93,
      statisticalParityDiff: 0.04,
      status: 'pass',
      sampleSize: 8750,
      confidenceInterval: [0.89, 0.97],
      lastTestDate: '2026-07-15',
      privilegedGroup: 'Score 700+',
      unprivilegedGroup: 'Score <700',
      approvalRatePrivileged: 0.86,
      approvalRateUnprivileged: 0.80,
    },
  ],
  pricing: [
    {
      id: 'age',
      protectedClass: 'Age',
      icon: 'calendar',
      disparateImpactRatio: 0.85,
      statisticalParityDiff: 0.09,
      status: 'pass',
      sampleSize: 22100,
      confidenceInterval: [0.82, 0.88],
      lastTestDate: '2026-07-20',
      privilegedGroup: '25-54',
      unprivilegedGroup: '55+',
      approvalRatePrivileged: 0.78,
      approvalRateUnprivileged: 0.66,
      note: 'Age-based pricing permitted with actuarial justification.',
    },
    {
      id: 'gender',
      protectedClass: 'Gender',
      icon: 'users',
      disparateImpactRatio: 0.89,
      statisticalParityDiff: 0.06,
      status: 'pass',
      sampleSize: 22100,
      confidenceInterval: [0.86, 0.92],
      lastTestDate: '2026-07-20',
      privilegedGroup: 'Male',
      unprivilegedGroup: 'Female',
      approvalRatePrivileged: 0.75,
      approvalRateUnprivileged: 0.67,
    },
    {
      id: 'race',
      protectedClass: 'Race/Ethnicity',
      icon: 'globe-alt',
      disparateImpactRatio: 0.78,
      statisticalParityDiff: 0.13,
      status: 'needs-review',
      sampleSize: 22100,
      confidenceInterval: [0.74, 0.82],
      lastTestDate: '2026-07-20',
      privilegedGroup: 'White',
      unprivilegedGroup: 'Non-White',
      approvalRatePrivileged: 0.76,
      approvalRateUnprivileged: 0.59,
      note: 'Borderline. Review territory factors for proxy effects.',
    },
    {
      id: 'marital',
      protectedClass: 'Marital Status',
      icon: 'user',
      disparateImpactRatio: 0.86,
      statisticalParityDiff: 0.08,
      status: 'pass',
      sampleSize: 22100,
      confidenceInterval: [0.82, 0.90],
      lastTestDate: '2026-07-20',
      privilegedGroup: 'Married',
      unprivilegedGroup: 'Single/Other',
      approvalRatePrivileged: 0.77,
      approvalRateUnprivileged: 0.66,
    },
    {
      id: 'geography',
      protectedClass: 'Geographic Location',
      icon: 'map-pin',
      disparateImpactRatio: 0.71,
      statisticalParityDiff: 0.19,
      status: 'fail',
      sampleSize: 22100,
      confidenceInterval: [0.67, 0.75],
      lastTestDate: '2026-07-20',
      privilegedGroup: 'Suburban',
      unprivilegedGroup: 'Urban Core',
      approvalRatePrivileged: 0.79,
      approvalRateUnprivileged: 0.56,
      note: 'Territory rating factors require actuarial review for redlining.',
    },
    {
      id: 'credit',
      protectedClass: 'Credit Score (Proxy)',
      icon: 'credit-card',
      disparateImpactRatio: 0.74,
      statisticalParityDiff: 0.16,
      status: 'fail',
      sampleSize: 22100,
      confidenceInterval: [0.70, 0.78],
      lastTestDate: '2026-07-20',
      privilegedGroup: 'Score 700+',
      unprivilegedGroup: 'Score <700',
      approvalRatePrivileged: 0.84,
      approvalRateUnprivileged: 0.62,
      note: 'Credit-based pricing showing disparate impact. Review per state regs.',
    },
  ],
  marketing: [
    {
      id: 'age',
      protectedClass: 'Age',
      icon: 'calendar',
      disparateImpactRatio: 0.92,
      statisticalParityDiff: 0.04,
      status: 'pass',
      sampleSize: 45000,
      confidenceInterval: [0.90, 0.94],
      lastTestDate: '2026-07-19',
      privilegedGroup: '25-54',
      unprivilegedGroup: '55+',
      approvalRatePrivileged: 0.45,
      approvalRateUnprivileged: 0.41,
    },
    {
      id: 'gender',
      protectedClass: 'Gender',
      icon: 'users',
      disparateImpactRatio: 0.97,
      statisticalParityDiff: 0.01,
      status: 'pass',
      sampleSize: 45000,
      confidenceInterval: [0.95, 0.99],
      lastTestDate: '2026-07-19',
      privilegedGroup: 'Male',
      unprivilegedGroup: 'Female',
      approvalRatePrivileged: 0.44,
      approvalRateUnprivileged: 0.43,
    },
    {
      id: 'race',
      protectedClass: 'Race/Ethnicity',
      icon: 'globe-alt',
      disparateImpactRatio: 0.81,
      statisticalParityDiff: 0.10,
      status: 'needs-review',
      sampleSize: 45000,
      confidenceInterval: [0.78, 0.84],
      lastTestDate: '2026-07-19',
      privilegedGroup: 'White',
      unprivilegedGroup: 'Non-White',
      approvalRatePrivileged: 0.46,
      approvalRateUnprivileged: 0.37,
      note: 'Marketing reach showing potential disparate impact. Review targeting.',
    },
    {
      id: 'marital',
      protectedClass: 'Marital Status',
      icon: 'user',
      disparateImpactRatio: 0.95,
      statisticalParityDiff: 0.02,
      status: 'pass',
      sampleSize: 45000,
      confidenceInterval: [0.93, 0.97],
      lastTestDate: '2026-07-19',
      privilegedGroup: 'Married',
      unprivilegedGroup: 'Single/Other',
      approvalRatePrivileged: 0.44,
      approvalRateUnprivileged: 0.42,
    },
    {
      id: 'geography',
      protectedClass: 'Geographic Location',
      icon: 'map-pin',
      disparateImpactRatio: 0.83,
      statisticalParityDiff: 0.09,
      status: 'pass',
      sampleSize: 45000,
      confidenceInterval: [0.80, 0.86],
      lastTestDate: '2026-07-19',
      privilegedGroup: 'Suburban',
      unprivilegedGroup: 'Urban Core',
      approvalRatePrivileged: 0.47,
      approvalRateUnprivileged: 0.39,
    },
    {
      id: 'credit',
      protectedClass: 'Credit Score (Proxy)',
      icon: 'credit-card',
      disparateImpactRatio: 0.88,
      statisticalParityDiff: 0.06,
      status: 'pass',
      sampleSize: 45000,
      confidenceInterval: [0.85, 0.91],
      lastTestDate: '2026-07-19',
      privilegedGroup: 'Score 700+',
      unprivilegedGroup: 'Score <700',
      approvalRatePrivileged: 0.48,
      approvalRateUnprivileged: 0.42,
    },
  ],
};

/** Features to TEST for proxy effects — not findings. The coefficients that used to sit in
 *  this table (ZIP Code ↔ Race 0.72, and so on) were authored, and a correlation between a
 *  rating variable and a protected attribute is the single most consequential number on a
 *  fair-lending page. They are gone. What remains is the watchlist an insurer actually needs:
 *  which feature, what it is suspected of standing in for, and the recommended treatment. */
const PROXY_VARIABLES: ProxyVariable[] = [
  {
    feature: 'ZIP Code',
    correlatedWith: 'Race/Ethnicity',
    priorRisk: 'high',
    recommendation: 'Replace with loss-experience-based territory factors; document actuarial justification.',
  },
  {
    feature: 'Education Level',
    correlatedWith: 'Race/Ethnicity, Income',
    priorRisk: 'high',
    recommendation: 'Remove from model inputs unless actuarially justified for the specific line of business.',
  },
  {
    feature: 'Occupation Code',
    correlatedWith: 'Gender, Race',
    priorRisk: 'medium',
    recommendation: 'Group occupations to reduce granularity; validate against loss experience.',
  },
  {
    feature: 'Credit-Based Insurance Score',
    correlatedWith: 'Race/Ethnicity',
    priorRisk: 'high',
    recommendation: 'Review per state regulations; some states prohibit credit-based pricing.',
  },
  {
    feature: 'Vehicle Age',
    correlatedWith: 'Income',
    priorRisk: 'low',
    recommendation: 'Actuarially justified for auto insurance; monitor for indirect effects.',
  },
  {
    feature: 'Home Ownership',
    correlatedWith: 'Race, Marital Status',
    priorRisk: 'medium',
    recommendation: 'Validate loss correlation independently of demographic proxies.',
  },
];

/** The replacement for the numbers this page used to invent: for each statistic a NAIC
 *  reviewer expects, the SageMaker capability that would actually compute it and where the
 *  value lands. `available: false` marks a statistic Clarify does not emit at all — those
 *  need separate analysis, and pretending otherwise is how the old fabrications happened. */
const STATISTIC_PROVENANCE: StatisticProvenance[] = [
  {
    statistic: 'Disparate impact ratio (four-fifths rule)',
    producedBy: 'SageMaker Clarify post-training bias metric DI, from a bias analysis processing job',
    landsIn: 'analysis.json in the job’s S3 output path',
    available: true,
  },
  {
    statistic: 'Statistical parity difference',
    producedBy: 'Clarify post-training metric DPPL (difference in positive proportions in predicted labels); the pre-training counterpart over ground-truth labels is DPL',
    landsIn: 'analysis.json — post_training_bias_metrics',
    available: true,
  },
  {
    statistic: 'Approval rate per privileged / unprivileged group',
    producedBy: 'Derived from the per-facet positive-prediction counts Clarify records for the configured facet (the protected attribute column)',
    landsIn: 'analysis.json — facet counts',
    available: true,
  },
  {
    statistic: 'Sample size (n)',
    producedBy: 'Row count of the dataset the Clarify job was pointed at (analysis_config.dataset)',
    landsIn: 'Job input manifest + analysis.json',
    available: true,
  },
  {
    statistic: 'Feature influence on the decision',
    producedBy: 'Clarify explainability job with a SHAP config — per-feature attributions',
    landsIn: 'analysis.json — explanations.kernel_shap',
    available: true,
  },
  {
    statistic: '95% confidence interval on the ratio',
    producedBy: 'Not emitted by Clarify. Requires bootstrap resampling over the per-facet counts after the job completes.',
    landsIn: 'Would have to be computed and stored by AVA',
    available: false,
  },
  {
    statistic: 'Correlation between a feature and a protected attribute',
    producedBy: 'Not a Clarify output. Requires a separate correlation analysis over the training dataset or feature store.',
    landsIn: 'Would have to be computed and stored by AVA',
    available: false,
  },
];

/** Reference playbook, not findings. The descriptions used to quote specific ratios
 *  ("shows a disparate impact ratio of 0.76", "0.73 in underwriting and 0.71 in pricing")
 *  for models nothing had tested. The numbers are stripped; the NAIC-referenced actions,
 *  which are genuine domain guidance, are kept and the section is titled as a playbook. */
const REMEDIATION_RECOMMENDATIONS: RemediationRecommendation[] = [
  {
    id: 'rem-1',
    protectedClass: 'Race/Ethnicity',
    severity: 'critical',
    title: 'Address Disparate Impact in Underwriting Model',
    description: 'Applies when a Clarify bias job reports a disparate impact ratio below the 0.80 four-fifths threshold for race/ethnicity on an underwriting model.',
    suggestedActions: [
      'Conduct root cause analysis on feature contributions',
      'Review and potentially remove ZIP code from model inputs',
      'Implement in-processing debiasing techniques',
      'Retrain model with fairness constraints',
      'Document remediation steps for regulatory filing',
    ],
    estimatedEffort: '4-6 weeks',
    regulatoryRef: 'NAIC Model Bulletin Section 3.2',
  },
  {
    id: 'rem-2',
    protectedClass: 'Geographic Location',
    severity: 'critical',
    title: 'Review Territory Rating for Redlining Effects',
    description: 'Applies when geographic facets fall below the DI threshold in underwriting or pricing, which can indicate redlining effects in territory rating.',
    suggestedActions: [
      'Audit territory definitions against demographic data',
      'Replace ZIP-based factors with loss-experience factors',
      'Validate actuarial justification for geographic pricing',
      'Consider state-specific regulatory requirements',
      'Implement proxy detection monitoring',
    ],
    estimatedEffort: '6-8 weeks',
    regulatoryRef: 'NAIC Model Bulletin Section 4.1, Fair Housing Act',
  },
  {
    id: 'rem-3',
    protectedClass: 'Credit Score',
    severity: 'high',
    title: 'Evaluate Credit-Based Insurance Score Usage',
    description: 'Applies when a credit-based insurance score shows proxy effects for race/ethnicity, or when pricing facets conditioned on it fall below the DI threshold.',
    suggestedActions: [
      'Review state-specific credit score regulations',
      'Analyze credit score correlation with protected classes',
      'Consider alternative risk factors with lower proxy effects',
      'Document actuarial basis if credit use is retained',
      'Implement regular disparity monitoring',
    ],
    estimatedEffort: '3-4 weeks',
    regulatoryRef: 'NAIC Credit Scoring Guidelines, State-specific regs',
  },
];

// ─────────────────────────── Helper Functions ───────────────────────────

const statusConfig: Record<TestStatus, { label: string; badgeClass: string; icon: IconName }> = {
  pass: { label: 'Pass', badgeClass: 'bg-emerald-100 text-emerald-700', icon: 'check-circle' },
  fail: { label: 'Fail', badgeClass: 'bg-rose-100 text-rose-700', icon: 'x-circle' },
  'needs-review': { label: 'Needs Review', badgeClass: 'bg-amber-100 text-amber-700', icon: 'exclamation-triangle' },
};

const severityConfig: Record<string, { label: string; badgeClass: string; borderClass: string }> = {
  critical: { label: 'Critical', badgeClass: 'bg-rose-100 text-rose-700', borderClass: 'border-l-rose-500' },
  high: { label: 'High', badgeClass: 'bg-orange-100 text-orange-700', borderClass: 'border-l-orange-500' },
  medium: { label: 'Medium', badgeClass: 'bg-amber-100 text-amber-700', borderClass: 'border-l-amber-500' },
  low: { label: 'Low', badgeClass: 'bg-slate-100 text-slate-600', borderClass: 'border-l-slate-400' },
};

const riskLevelConfig: Record<string, { label: string; badgeClass: string }> = {
  high: { label: 'High', badgeClass: 'bg-rose-100 text-rose-700' },
  medium: { label: 'Medium', badgeClass: 'bg-amber-100 text-amber-700' },
  low: { label: 'Low', badgeClass: 'bg-emerald-100 text-emerald-700' },
};

/** Scores the WORKED EXAMPLE only. The value this returns is a function of literals in
 *  this file, so it must never surface outside the example container — it was previously
 *  the page's headline "Overall Fairness" percentage, which is the bug this file fixes. */
function calculateOverallFairnessScore(tests: ProtectedClassTest[]): number {
  if (tests.length === 0) return 0;
  const passWeight = 1;
  const reviewWeight = 0.5;
  const failWeight = 0;

  const totalScore = tests.reduce((sum, test) => {
    const weight = test.status === 'pass' ? passWeight : test.status === 'needs-review' ? reviewWeight : failWeight;
    return sum + weight;
  }, 0);

  return Math.round((totalScore / tests.length) * 100);
}

// ─────────────────────────── Component ───────────────────────────

interface UnfairDiscriminationTestingProps {
  embedded?: boolean;
  initialUseCase?: UseCase;
}

/** Explicit three-way read state. A union, not a nullable payload, because the whole point
 *  of this file is that "the read failed" and "the read succeeded and found nothing" are
 *  different answers and must not share a branch. A `.catch(() => [])` here would re-create
 *  the exact defect this work removes. */
type ClarifyRead =
  | { status: 'loading' }
  | { status: 'ok'; data: AwsClarifyJobsResponse }
  | { status: 'error'; message: string };

export default function UnfairDiscriminationTesting({
  embedded = false,
  initialUseCase = 'underwriting'
}: UnfairDiscriminationTestingProps) {
  const [selectedUseCase, setSelectedUseCase] = useState<UseCase>(initialUseCase);
  const [expandedTest, setExpandedTest] = useState<string | null>(null);
  const [showProxyAnalysis, setShowProxyAnalysis] = useState(true);
  const [showProvenance, setShowProvenance] = useState(true);
  const [showRemediation, setShowRemediation] = useState(false);
  // `showHistory` is gone with the fabricated trend panel it controlled.
  // The worked example starts collapsed. It is the only place authored ratios render, and a
  // reviewer should have to open it deliberately rather than scroll into it.
  const [showExample, setShowExample] = useState(false);

  const [clarify, setClarify] = useState<ClarifyRead>({ status: 'loading' });
  const [reloadToken, setReloadToken] = useState(0);

  useEffect(() => {
    let cancelled = false;
    setClarify({ status: 'loading' });
    governSageMakerApi.clarifyJobs()
      .then(data => { if (!cancelled) setClarify({ status: 'ok', data }); })
      .catch((err: unknown) => {
        if (cancelled) return;
        // Deliberately NOT `[]`. An unreachable endpoint is not evidence that no fairness
        // test has been run — on a NAIC page that conflation would manufacture a finding.
        setClarify({
          status: 'error',
          message: err instanceof Error ? err.message : 'Request to the control plane failed',
        });
      });
    return () => { cancelled = true; };
  }, [reloadToken]);

  // Measured facts only. `jobsLive` gates every Live badge on this page.
  const clarifyData = clarify.status === 'ok' ? clarify.data : null;
  const jobsLive = !!clarifyData?.live;
  const jobs = clarifyData?.jobs ?? [];
  const hasJobs = jobs.length > 0;

  const currentTests = useMemo(() => PROTECTED_CLASS_TESTS[selectedUseCase], [selectedUseCase]);

  const overallScore = useMemo(() => calculateOverallFairnessScore(currentTests), [currentTests]);

  const testCounts = useMemo(() => ({
    total: currentTests.length,
    pass: currentTests.filter(t => t.status === 'pass').length,
    fail: currentTests.filter(t => t.status === 'fail').length,
    review: currentTests.filter(t => t.status === 'needs-review').length,
  }), [currentTests]);

  const handleExport = useCallback(() => {
    // Every ratio in the worked-example block below is a module-level constant in this file.
    // The report titles itself a NAIC document and lands on the user's disk, where the
    // on-screen badge cannot follow it, so the marking has to be inside the file — and the
    // measured Clarify state goes FIRST, so the one honest statement is the one a reader
    // meets before any illustrative figure.
    let report = sampleExportBanner('NAIC unfair discrimination testing report');
    report += `NAIC UNFAIR DISCRIMINATION TESTING REPORT\n`;
    report += `${'='.repeat(60)}\n\n`;
    report += `Generated: ${new Date().toISOString()}\n\n`;

    report += `SECTION 1 — MEASURED STATE OF FAIRNESS TESTING (read from AWS)\n`;
    report += `${'─'.repeat(60)}\n`;
    if (clarify.status === 'ok') {
      report += `Source: ${clarify.data.source} (live=${clarify.data.live})\n`;
      report += `SageMaker Clarify bias/explainability jobs found: ${clarify.data.total}\n`;
      report += `  Completed: ${clarify.data.completed}\n`;
      report += `  In progress: ${clarify.data.in_progress}\n`;
      report += `  Failed: ${clarify.data.failed}\n`;
      if (clarify.data.note) report += `Note: ${clarify.data.note}\n`;
      if (clarify.data.total === 0) {
        report += `\nFINDING: no fairness test has been run against any model in this account.\n`;
        report += `No disparate impact ratio, statistical parity difference or proxy\n`;
        report += `correlation can be reported for any protected class, because none has\n`;
        report += `been computed. This is a measured gap, not a missing integration.\n`;
      } else {
        clarify.data.jobs.forEach(j => {
          report += `  - ${j.job_name} [${j.job_status}]${j.creation_time ? ` created ${j.creation_time}` : ''}\n`;
          if (j.failure_reason) report += `      failure: ${j.failure_reason}\n`;
        });
        report += `\nNOTE: the job inventory above is measured. The per-class bias metrics\n`;
        report += `live in analysis.json in each job's S3 output, which AVA does not read\n`;
        report += `yet, so no ratio below was taken from these jobs.\n`;
      }
    } else if (clarify.status === 'error') {
      report += `COULD NOT READ the Clarify job list: ${clarify.message}\n`;
      report += `The measured state of fairness testing is UNKNOWN. Do not read this as\n`;
      report += `"no jobs" — the read itself failed.\n`;
    } else {
      report += `The Clarify job list had not finished loading when this report was generated.\n`;
    }

    report += `\n\nSECTION 2 — HOW EACH STATISTIC WOULD BE PRODUCED\n`;
    report += `${'─'.repeat(60)}\n`;
    STATISTIC_PROVENANCE.forEach(row => {
      report += `\n${row.statistic}\n`;
      report += `  Produced by: ${row.producedBy}\n`;
      report += `  Lands in: ${row.landsIn}\n`;
      report += `  Available from Clarify today: ${row.available ? 'yes' : 'NO'}\n`;
    });

    report += `\n\nSECTION 3 — WORKED EXAMPLE (ILLUSTRATIVE, NOT A TEST RESULT)\n`;
    report += `${'─'.repeat(60)}\n`;
    report += `No figure in this section was computed from any model. It shows the shape of\n`;
    report += `a completed report only.\n\n`;
    report += `Example use case: ${USE_CASE_LABELS[selectedUseCase]}\n`;
    report += `Example fairness score: ${overallScore}%\n`;
    report += `Example tests: ${testCounts.total} (pass ${testCounts.pass} / fail ${testCounts.fail} / review ${testCounts.review})\n\n`;

    report += `PROTECTED CLASS RESULTS (EXAMPLE)\n`;
    report += `${'─'.repeat(40)}\n`;
    currentTests.forEach(test => {
      report += `\n${test.protectedClass}\n`;
      report += `  Status: ${statusConfig[test.status].label}\n`;
      report += `  Disparate Impact Ratio: ${test.disparateImpactRatio.toFixed(2)}\n`;
      report += `  Statistical Parity Diff: ${test.statisticalParityDiff.toFixed(2)}\n`;
      report += `  Sample Size: ${test.sampleSize.toLocaleString()}\n`;
      report += `  Confidence Interval: [${test.confidenceInterval[0].toFixed(2)}, ${test.confidenceInterval[1].toFixed(2)}]\n`;
      report += `  Last Test: ${test.lastTestDate}\n`;
      if (test.note) report += `  Note: ${test.note}\n`;
    });

    report += `\n\nSECTION 4 — PROXY VARIABLE WATCHLIST (FEATURES TO TEST, NOT FINDINGS)\n`;
    report += `${'─'.repeat(60)}\n`;
    report += `No correlation coefficient appears here because none has been computed.\n`;
    PROXY_VARIABLES.forEach(proxy => {
      report += `\n${proxy.feature}\n`;
      report += `  Suspected proxy for: ${proxy.correlatedWith}\n`;
      report += `  Prior risk (literature, not measured): ${proxy.priorRisk}\n`;
      report += `  Tested: no\n`;
      report += `  Recommendation: ${proxy.recommendation}\n`;
    });

    report += `\n\nSECTION 5 — REMEDIATION PLAYBOOK (REFERENCE GUIDANCE)\n`;
    report += `${'─'.repeat(60)}\n`;
    REMEDIATION_RECOMMENDATIONS.forEach(rec => {
      report += `\n[${rec.severity.toUpperCase()}] ${rec.title}\n`;
      report += `  Protected Class: ${rec.protectedClass}\n`;
      report += `  Description: ${rec.description}\n`;
      report += `  Regulatory Reference: ${rec.regulatoryRef}\n`;
      report += `  Estimated Effort: ${rec.estimatedEffort}\n`;
      report += `  Actions:\n`;
      rec.suggestedActions.forEach(action => {
        report += `    - ${action}\n`;
      });
    });

    report += `\n${'='.repeat(60)}\n`;
    report += `Sections 3-5 show the report FORMAT used for NAIC Model Bulletin compliance.\n`;
    report += `Only section 1 is a measurement.\n`;
    report += sampleExportFooter();

    // Download
    const blob = new Blob([report], { type: 'text/plain' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = sampleFilename(
      `NAIC_Discrimination_Testing_${selectedUseCase}_${new Date().toISOString().split('T')[0]}`,
      'txt',
    );
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
  }, [selectedUseCase, currentTests, testCounts, overallScore, clarify]);

  const body = (
    <div className="space-y-6">
      {/* Header with Overall Score */}
      <div className="bg-gradient-to-br from-rose-50 to-orange-50/50 rounded-2xl border border-rose-200/60 shadow-sm p-6">
        <div className="flex flex-col md:flex-row md:items-start md:justify-between gap-4">
          <div>
            <div className="flex items-center gap-3 mb-2">
              <div className="w-10 h-10 rounded-xl bg-rose-100 flex items-center justify-center">
                <Icon name="scale" className="w-5 h-5 text-rose-600" />
              </div>
              <div>
                <h2 className="text-lg font-semibold text-slate-900">Unfair Discrimination Testing</h2>
                <p className="text-[11px] text-slate-600">NAIC Model Bulletin Compliance Analysis</p>
              </div>
            </div>
            <p className="text-[11px] text-slate-500 max-w-2xl mt-2">
              Statistical fairness analysis for AI model outputs across protected classes. Tests for disparate impact
              using the four-fifths (80%) rule per EEOC guidelines and NAIC Model Bulletin requirements for insurers.
            </p>
          </div>

          <div className="flex flex-col items-end gap-2">
            {/* The headline used to be an "Overall Fairness" percentage derived entirely from
                constants in this file — the single most misleading figure on the page. It is
                now the measured count of fairness tests that actually exist. */}
            <div className="text-right">
              <div className="text-[10px] text-slate-500 uppercase tracking-wide">Fairness tests run</div>
              {clarify.status === 'loading' && (
                <div className="text-3xl font-bold text-slate-300">…</div>
              )}
              {clarify.status === 'error' && (
                <div className="text-xl font-bold text-rose-600">Unknown</div>
              )}
              {clarify.status === 'ok' && (
                <>
                  <div className={`text-3xl font-bold ${hasJobs ? 'text-slate-800' : 'text-amber-600'}`}>
                    {clarify.data.total}
                  </div>
                  <div className="text-[9px] text-slate-500">SageMaker Clarify jobs</div>
                </>
              )}
            </div>
            <button
              onClick={handleExport}
              className="flex items-center gap-1.5 px-3 py-1.5 bg-rose-600 text-white rounded-lg text-xs font-medium hover:bg-rose-700 transition-colors"
            >
              <Icon name="document-arrow-down" className="w-4 h-4" />
              {/* "Export for Filing" told the user the output was fit to submit, on a panel
                  whose every ratio is a constant in this file. The downloaded document and
                  its filename are marked as a sample; the button says so too. */}
              Export Sample Report
            </button>
          </div>
        </div>
      </div>

      {/* ───────── Measured: fairness test evidence (SageMaker Clarify) ───────── */}
      <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 shadow-sm overflow-hidden">
        <div className="px-5 py-4 border-b border-slate-100 flex items-center justify-between gap-3 flex-wrap">
          <div className="flex items-center gap-2">
            <Icon name="beaker" className="w-4 h-4 text-slate-600" />
            <h3 className="text-sm font-semibold text-slate-900">Fairness test evidence</h3>
            {clarify.status === 'ok'
              ? <LiveDataBadge
                  live={jobsLive}
                  source="SageMaker"
                  detail={`${clarify.data.source} — Clarify bias/explainability job inventory`}
                />
              : null}
          </div>
          {clarify.status === 'ok' && (
            <span className="text-[10px] text-slate-500 font-mono">{clarify.data.source}</span>
          )}
        </div>

        <div className="p-5">
          {/* State 1 of 3 — loading. */}
          {clarify.status === 'loading' && (
            <div className="flex items-center gap-2 text-xs text-slate-500 py-6 justify-center">
              <Icon name="arrow-path" className="w-4 h-4 animate-spin text-slate-400" />
              Reading the SageMaker Clarify job list…
            </div>
          )}

          {/* State 2 of 3 — the read FAILED. Visually distinct (rose, error iconography) from
              the live-and-empty state below, and it never says "no jobs found": an
              unreachable endpoint is not evidence about this account's testing. */}
          {clarify.status === 'error' && (
            <div className="rounded-xl border border-rose-200 bg-rose-50 p-4">
              <div className="flex items-start gap-3">
                <Icon name="exclamation-circle" className="w-5 h-5 text-rose-600 flex-shrink-0 mt-0.5" />
                <div className="flex-1">
                  <div className="text-sm font-semibold text-rose-900">
                    Could not read the fairness test inventory
                  </div>
                  <p className="text-[11px] text-rose-800 mt-1 leading-relaxed">
                    The call to <code className="font-mono">/govern/sagemaker/clarify-jobs</code> failed, so the
                    measured state of fairness testing in this account is <strong>unknown</strong>. This is not the
                    same as "no tests have been run" — do not report either way until the read succeeds.
                  </p>
                  <p className="text-[10px] text-rose-700 mt-2 font-mono break-all">{clarify.message}</p>
                  <button
                    onClick={() => setReloadToken(t => t + 1)}
                    className="mt-3 inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-rose-600 text-white text-[11px] font-medium hover:bg-rose-700 transition-colors"
                  >
                    <Icon name="arrow-path" className="w-3.5 h-3.5" />
                    Retry
                  </button>
                </div>
              </div>
            </div>
          )}

          {/* State 3 of 3 — the read SUCCEEDED and found nothing. This is a real answer and
              the most useful one a reviewer can get from this page today: it names the gap. */}
          {clarify.status === 'ok' && !hasJobs && (
            <div className="rounded-xl border-2 border-amber-300 bg-amber-50/60 p-4">
              <div className="flex items-start gap-3">
                <Icon name="exclamation-triangle" className="w-5 h-5 text-amber-600 flex-shrink-0 mt-0.5" />
                <div>
                  <div className="text-sm font-semibold text-amber-900">
                    No fairness test has been run
                  </div>
                  <p className="text-[11px] text-amber-800 mt-1 leading-relaxed">
                    SageMaker reports <strong>zero</strong> Clarify bias or explainability processing jobs in this
                    account. That is a successful read, not a missing integration — so no disparate impact ratio,
                    statistical parity difference or proxy correlation exists for any protected class, in any of the
                    four NAIC use cases. Nothing on this page can report a fair-lending result until a Clarify bias
                    job runs.
                  </p>
                  {clarify.data.note && (
                    <p className="text-[10px] text-amber-700 mt-2 italic">{clarify.data.note}</p>
                  )}
                  <div className="mt-3 grid grid-cols-2 sm:grid-cols-4 gap-2">
                    {([
                      ['Jobs found', clarify.data.total],
                      ['Completed', clarify.data.completed],
                      ['In progress', clarify.data.in_progress],
                      ['Failed', clarify.data.failed],
                    ] as [string, number][]).map(([label, value]) => (
                      <div key={label} className="rounded-lg bg-white border border-amber-200 px-3 py-2">
                        <div className="text-[9px] text-amber-700 uppercase tracking-wide">{label}</div>
                        <div className="text-lg font-bold text-amber-900">{value}</div>
                      </div>
                    ))}
                  </div>
                </div>
              </div>
            </div>
          )}

          {/* Live WITH data — the job inventory is measured. Note the explicit ceiling: even
              here the per-class metrics are not claimable, because they live in analysis.json
              in S3 and AVA does not read it. */}
          {clarify.status === 'ok' && hasJobs && (
            <div className="space-y-3">
              <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
                <StatCard label="Clarify jobs" value={clarify.data.total} variant="info" sub="bias / explainability" />
                <StatCard label="Completed" value={clarify.data.completed} variant="success" sub="analysis written to S3" />
                <StatCard label="In progress" value={clarify.data.in_progress} variant={clarify.data.in_progress > 0 ? 'warning' : 'muted'} sub="still running" />
                <StatCard label="Failed" value={clarify.data.failed} variant={clarify.data.failed > 0 ? 'danger' : 'muted'} sub="no usable output" />
              </div>

              <div className="overflow-x-auto">
                <table className="w-full text-sm">
                  <thead>
                    <tr className="text-[10px] text-slate-400 uppercase tracking-wide bg-slate-50/50">
                      <th scope="col" className="py-2 px-3 text-left font-medium">Job</th>
                      <th scope="col" className="py-2 px-3 text-left font-medium">Status</th>
                      <th scope="col" className="py-2 px-3 text-left font-medium">Created</th>
                      <th scope="col" className="py-2 px-3 text-left font-medium">Ended</th>
                      <th scope="col" className="py-2 px-3 text-left font-medium">Failure reason</th>
                    </tr>
                  </thead>
                  <tbody>
                    {jobs.map(job => (
                      <tr key={job.job_arn || job.job_name} className="border-t border-slate-100">
                        <td className="py-2 px-3 font-medium text-slate-800 font-mono text-[11px] break-all">{job.job_name}</td>
                        <td className="py-2 px-3">
                          <span className={`text-[9px] font-semibold px-1.5 py-0.5 rounded ${
                            job.job_status === 'Completed' ? 'bg-emerald-100 text-emerald-700' :
                            job.job_status === 'InProgress' ? 'bg-blue-100 text-blue-700' :
                            job.job_status === 'Failed' ? 'bg-rose-100 text-rose-700' :
                            'bg-slate-100 text-slate-600'
                          }`}>{job.job_status}</span>
                        </td>
                        <td className="py-2 px-3 text-[10px] text-slate-500">{job.creation_time ?? '—'}</td>
                        <td className="py-2 px-3 text-[10px] text-slate-500">{job.processing_end_time ?? '—'}</td>
                        <td className="py-2 px-3 text-[10px] text-rose-600 max-w-xs break-words">
                          {job.failure_reason || job.exit_message || '—'}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>

              <div className="rounded-lg bg-slate-50 border border-slate-200 px-3 py-2.5">
                <div className="flex items-start gap-2">
                  <Icon name="information-circle" className="w-4 h-4 text-slate-500 flex-shrink-0 mt-0.5" />
                  <span className="text-[11px] text-slate-600 leading-relaxed">
                    The inventory above is measured. The per-class bias metrics themselves are written to{' '}
                    <code className="font-mono">analysis.json</code> in each job's S3 output path, which AVA does not
                    read yet — so no disparate impact ratio shown anywhere on this page was taken from these jobs.
                  </span>
                </div>
              </div>
            </div>
          )}
        </div>
      </div>

      {/* ───────── Reference: what would produce each statistic ───────── */}
      <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 shadow-sm overflow-hidden">
        <button
          onClick={() => setShowProvenance(!showProvenance)}
          className="w-full px-5 py-4 flex items-center justify-between hover:bg-slate-50/50 transition-colors"
        >
          <div className="flex items-center gap-2">
            <Icon name="clipboard-document-check" className="w-4 h-4 text-slate-600" />
            <h3 className="text-sm font-semibold text-slate-900">What would produce each statistic</h3>
            <span className="text-[10px] px-2 py-0.5 rounded bg-slate-100 text-slate-600">
              {STATISTIC_PROVENANCE.filter(s => !s.available).length} not available from Clarify
            </span>
          </div>
          <Icon name={showProvenance ? 'chevron-up' : 'chevron-down'} className="w-4 h-4 text-slate-400" />
        </button>

        {showProvenance && (
          <div className="px-5 pb-5">
            <p className="text-[11px] text-slate-500 mb-4">
              Each row is a figure a NAIC reviewer expects and the SageMaker capability that computes it. Two of them
              Clarify does not emit at all — those would have to be computed and stored by AVA, and asserting them
              without that work is how the authored statistics on this page originally arose.
            </p>
            <div className="overflow-x-auto">
              <table className="w-full text-sm">
                <thead>
                  <tr className="text-[10px] text-slate-400 uppercase tracking-wide bg-slate-50/50">
                    <th scope="col" className="py-2 px-3 text-left font-medium">Statistic</th>
                    <th scope="col" className="py-2 px-3 text-left font-medium">Produced by</th>
                    <th scope="col" className="py-2 px-3 text-left font-medium">Lands in</th>
                    <th scope="col" className="py-2 px-3 text-center font-medium">From Clarify?</th>
                  </tr>
                </thead>
                <tbody>
                  {STATISTIC_PROVENANCE.map(row => (
                    <tr key={row.statistic} className="border-t border-slate-100">
                      <td className="py-2.5 px-3 font-medium text-slate-800 text-[11px]">{row.statistic}</td>
                      <td className="py-2.5 px-3 text-[10px] text-slate-600 max-w-sm">{row.producedBy}</td>
                      <td className="py-2.5 px-3 text-[10px] text-slate-500 font-mono break-words max-w-[12rem]">{row.landsIn}</td>
                      <td className="py-2.5 px-3 text-center">
                        <span className={`text-[9px] font-semibold px-1.5 py-0.5 rounded ${
                          row.available ? 'bg-emerald-100 text-emerald-700' : 'bg-slate-200 text-slate-600'
                        }`}>
                          {row.available ? 'Yes' : 'No'}
                        </span>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        )}
      </div>

      {/* ───────── Worked example (collapsed, dashed, never beside a measured figure) ─────────
          This is the ONLY place the authored per-class ratios render. It sits below every
          measured panel, it is closed by default, and the dashed amber frame plus the banner
          inside it mean a screenshot of the ratios carries its own disclaimer. */}
      <div className="rounded-xl border-2 border-dashed border-amber-300 bg-amber-50/30 overflow-hidden">
        <button
          onClick={() => setShowExample(!showExample)}
          className="w-full px-5 py-4 flex items-center justify-between hover:bg-amber-50/60 transition-colors"
        >
          <div className="flex items-center gap-2 text-left">
            <Icon name="academic-cap" className="w-4 h-4 text-amber-600" />
            <h3 className="text-sm font-semibold text-amber-900">
              Worked example — what a completed Clarify bias report looks like
            </h3>
            <MockDataBadge integration="Illustrative scenario — no model was tested to produce these figures" />
          </div>
          <Icon name={showExample ? 'chevron-up' : 'chevron-down'} className="w-4 h-4 text-amber-600" />
        </button>

        {showExample && (
          <div className="px-5 pb-5 space-y-4">
            <div className="rounded-lg bg-amber-100/70 border border-amber-300 px-3 py-2.5">
              <div className="flex items-start gap-2">
                <Icon name="exclamation-triangle" className="w-4 h-4 text-amber-700 flex-shrink-0 mt-0.5" />
                <span className="text-[11px] text-amber-900 leading-relaxed">
                  <strong>Not a test result.</strong> Every ratio, interval, sample size and approval rate below is a
                  hand-authored illustration of report structure. None of it was computed from any model in this
                  account, and it must not be filed, quoted or screenshotted as a finding.
                </span>
              </div>
            </div>

            {/* Example scenario selector — picks which illustrative scenario to display,
                NOT which of the organisation's models was tested. */}
            <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 p-4 shadow-sm">
              <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
                <div className="flex items-center gap-2">
                  <Icon name="folder" className="w-4 h-4 text-slate-400" />
                  <span className="text-xs font-medium text-slate-700">Example scenario</span>
                </div>
                <div className="flex flex-wrap gap-2">
                  {(Object.keys(USE_CASE_LABELS) as UseCase[]).map(uc => (
                    <button
                      key={uc}
                      onClick={() => setSelectedUseCase(uc)}
                      className={`px-3 py-1.5 rounded-lg text-xs font-medium transition-colors ${
                        selectedUseCase === uc
                          ? 'bg-slate-800 text-white'
                          : 'bg-slate-100 text-slate-600 hover:bg-slate-200'
                      }`}
                    >
                      {USE_CASE_LABELS[uc]}
                    </button>
                  ))}
                </div>
              </div>
            </div>

            {/* Example summary — labels all carry "example" so a tile lifted out of context
                cannot be mistaken for a measurement. */}
            <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
              <StatCard label="Example fairness score" value={`${overallScore}%`} variant="muted" sub="illustrative" />
              <StatCard label="Example tests" value={testCounts.total} variant="muted" sub="protected classes" />
              <StatCard label="Example failures" value={testCounts.fail} variant="muted" sub="below 0.80 in the example" />
              <StatCard label="Example borderline" value={testCounts.review} variant="muted" sub="needs-review in the example" />
            </div>

            <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 shadow-sm overflow-hidden">
              <div className="px-5 py-4 border-b border-slate-100 flex items-center justify-between">
                <div className="flex items-center gap-2">
                  <Icon name="beaker" className="w-4 h-4 text-slate-600" />
                  <h4 className="text-sm font-semibold text-slate-900">Protected class results (example)</h4>
                  <MockDataBadge integration="Illustrative scenario — not computed from any model" />
                </div>
                <span className="text-[10px] text-slate-500">Four-fifths rule threshold: 0.80</span>
              </div>

              <div className="divide-y divide-slate-100">
          {currentTests.map(test => {
            const config = statusConfig[test.status];
            const isExpanded = expandedTest === test.id;
            const diRatio = test.disparateImpactRatio;
            const diBarWidth = Math.min(diRatio * 100, 100);
            const diBarColor = diRatio >= 0.80 ? 'bg-emerald-500' : diRatio >= 0.75 ? 'bg-amber-500' : 'bg-rose-500';

            return (
              <div key={test.id} className="group">
                <button
                  onClick={() => setExpandedTest(isExpanded ? null : test.id)}
                  className="w-full px-5 py-4 flex items-center gap-4 hover:bg-slate-50/50 transition-colors text-left"
                >
                  {/* Icon */}
                  <div className={`w-10 h-10 rounded-xl flex items-center justify-center flex-shrink-0 ${
                    test.status === 'pass' ? 'bg-emerald-100' :
                    test.status === 'fail' ? 'bg-rose-100' : 'bg-amber-100'
                  }`}>
                    <Icon name={test.icon} className={`w-5 h-5 ${
                      test.status === 'pass' ? 'text-emerald-600' :
                      test.status === 'fail' ? 'text-rose-600' : 'text-amber-600'
                    }`} />
                  </div>

                  {/* Main info */}
                  <div className="flex-1 min-w-0">
                    <div className="flex items-center gap-2">
                      <span className="text-sm font-semibold text-slate-800">{test.protectedClass}</span>
                      <span className={`text-[9px] font-semibold px-1.5 py-0.5 rounded ${config.badgeClass}`}>
                        {config.label}
                      </span>
                    </div>
                    <div className="text-[10px] text-slate-500 mt-0.5">
                      {test.privilegedGroup} vs {test.unprivilegedGroup} | n = {test.sampleSize.toLocaleString()}
                    </div>
                  </div>

                  {/* DI Ratio visual */}
                  <div className="w-40 hidden sm:block">
                    <div className="flex items-center justify-between text-[10px] mb-1">
                      <span className="text-slate-500">DI Ratio</span>
                      <span className={`font-semibold ${
                        diRatio >= 0.80 ? 'text-emerald-600' : diRatio >= 0.75 ? 'text-amber-600' : 'text-rose-600'
                      }`}>{diRatio.toFixed(2)}</span>
                    </div>
                    <div className="h-2 bg-slate-200 rounded-full overflow-hidden relative">
                      {/* 0.80 threshold marker */}
                      <div className="absolute left-[80%] top-0 bottom-0 w-0.5 bg-slate-400 z-10" />
                      <div className={`h-full rounded-full transition-all ${diBarColor}`} style={{ width: `${diBarWidth}%` }} />
                    </div>
                  </div>

                  {/* Expand indicator */}
                  <Icon
                    name={isExpanded ? 'chevron-up' : 'chevron-down'}
                    className="w-4 h-4 text-slate-400 flex-shrink-0"
                  />
                </button>

                {/* Expanded details */}
                {isExpanded && (
                  <div className="px-5 pb-4 pt-0">
                    <div className="ml-14 p-4 bg-slate-50 rounded-xl border border-slate-200">
                      <div className="grid grid-cols-2 md:grid-cols-4 gap-4 mb-4">
                        <div>
                          <div className="text-[10px] text-slate-500 uppercase">Disparate Impact</div>
                          <div className={`text-lg font-bold ${
                            diRatio >= 0.80 ? 'text-emerald-600' : 'text-rose-600'
                          }`}>{diRatio.toFixed(2)}</div>
                          <div className="text-[9px] text-slate-400">threshold: 0.80</div>
                        </div>
                        <div>
                          <div className="text-[10px] text-slate-500 uppercase">Statistical Parity</div>
                          <div className="text-lg font-bold text-slate-700">{test.statisticalParityDiff.toFixed(2)}</div>
                          <div className="text-[9px] text-slate-400">difference</div>
                        </div>
                        <div>
                          <div className="text-[10px] text-slate-500 uppercase">Confidence Interval</div>
                          <div className="text-sm font-semibold text-slate-700">
                            [{test.confidenceInterval[0].toFixed(2)}, {test.confidenceInterval[1].toFixed(2)}]
                          </div>
                          <div className="text-[9px] text-slate-400">95% CI</div>
                        </div>
                        <div>
                          <div className="text-[10px] text-slate-500 uppercase">Last Tested</div>
                          <div className="text-sm font-semibold text-slate-700">{test.lastTestDate}</div>
                          <div className="text-[9px] text-slate-400">date</div>
                        </div>
                      </div>

                      {/* Approval rates comparison */}
                      <div className="flex items-center gap-4 p-3 bg-white rounded-lg border border-slate-200">
                        <div className="flex-1">
                          <div className="text-[10px] text-slate-500">{test.privilegedGroup} (Privileged)</div>
                          <div className="flex items-center gap-2 mt-1">
                            <div className="flex-1 h-2 bg-slate-200 rounded-full overflow-hidden">
                              <div className="h-full bg-blue-500 rounded-full" style={{ width: `${test.approvalRatePrivileged * 100}%` }} />
                            </div>
                            <span className="text-xs font-semibold text-slate-700">{(test.approvalRatePrivileged * 100).toFixed(1)}%</span>
                          </div>
                        </div>
                        <div className="flex-1">
                          <div className="text-[10px] text-slate-500">{test.unprivilegedGroup} (Unprivileged)</div>
                          <div className="flex items-center gap-2 mt-1">
                            <div className="flex-1 h-2 bg-slate-200 rounded-full overflow-hidden">
                              <div className="h-full bg-violet-500 rounded-full" style={{ width: `${test.approvalRateUnprivileged * 100}%` }} />
                            </div>
                            <span className="text-xs font-semibold text-slate-700">{(test.approvalRateUnprivileged * 100).toFixed(1)}%</span>
                          </div>
                        </div>
                      </div>

                      {test.note && (
                        <div className="mt-3 p-2 bg-amber-50 rounded-lg border border-amber-200">
                          <div className="flex items-start gap-2">
                            <Icon name="information-circle" className="w-4 h-4 text-amber-600 flex-shrink-0 mt-0.5" />
                            <span className="text-[11px] text-amber-800">{test.note}</span>
                          </div>
                        </div>
                      )}
                    </div>
                  </div>
                )}
              </div>
            );
          })}
              </div>
            </div>
          </div>
        )}
      </div>

      {/* ───────── Proxy variable watchlist — features to TEST, not findings ───────── */}
      <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 shadow-sm overflow-hidden">
        <button
          onClick={() => setShowProxyAnalysis(!showProxyAnalysis)}
          className="w-full px-5 py-4 flex items-center justify-between hover:bg-slate-50/50 transition-colors"
        >
          <div className="flex items-center gap-2 text-left">
            <Icon name="link" className="w-4 h-4 text-slate-600" />
            <h3 className="text-sm font-semibold text-slate-900">Proxy Variable Watchlist</h3>
            <span className="text-[10px] px-2 py-0.5 rounded bg-slate-100 text-slate-600">
              {PROXY_VARIABLES.length} features · 0 tested
            </span>
          </div>
          <Icon name={showProxyAnalysis ? 'chevron-up' : 'chevron-down'} className="w-4 h-4 text-slate-400" />
        </button>

        {showProxyAnalysis && (
          <div className="px-5 pb-5">
            {/* This table used to publish correlation coefficients (ZIP Code ↔ Race 0.72) and
                decision-influence percentages that nothing had computed. On a fair-lending
                page that is the most consequential kind of invented number, so the numeric
                columns were removed rather than relabelled. What is left is the to-do list a
                reviewer actually needs, with an honest "Tested" column. */}
            <p className="text-[11px] text-slate-500 mb-4">
              Features that may serve as proxies for protected characteristics, and the recommended treatment for
              each. <strong>No correlation coefficient is shown because none has been computed</strong> — Clarify
              does not emit feature-to-protected-attribute correlations, and AVA runs no separate analysis that
              would. The risk column is a prior from the NAIC and fair-lending literature, not a measurement of
              these models.
            </p>
            <div className="overflow-x-auto">
              <table className="w-full text-sm">
                <thead>
                  <tr className="text-[10px] text-slate-400 uppercase tracking-wide bg-slate-50/50">
                    <th scope="col" className="py-2 px-3 text-left font-medium">Feature</th>
                    <th scope="col" className="py-2 px-3 text-left font-medium">Suspected proxy for</th>
                    <th scope="col" className="py-2 px-3 text-center font-medium">Prior risk (not measured)</th>
                    <th scope="col" className="py-2 px-3 text-center font-medium">Tested</th>
                    <th scope="col" className="py-2 px-3 text-left font-medium">Recommendation</th>
                  </tr>
                </thead>
                <tbody>
                  {PROXY_VARIABLES.map((proxy, idx) => (
                    <tr key={idx} className="border-t border-slate-100">
                      <td className="py-2.5 px-3 font-medium text-slate-800">{proxy.feature}</td>
                      <td className="py-2.5 px-3 text-[11px] text-slate-600">{proxy.correlatedWith}</td>
                      <td className="py-2.5 px-3 text-center">
                        <span className={`text-[9px] font-semibold px-1.5 py-0.5 rounded ${riskLevelConfig[proxy.priorRisk].badgeClass}`}>
                          {riskLevelConfig[proxy.priorRisk].label}
                        </span>
                      </td>
                      <td className="py-2.5 px-3 text-center">
                        {/* Driven by the measured read: with zero Clarify jobs, nothing has
                            been tested. A failed read must not claim "No" either. */}
                        {clarify.status === 'ok' ? (
                          <span className={`text-[9px] font-semibold px-1.5 py-0.5 rounded ${
                            hasJobs ? 'bg-slate-100 text-slate-600' : 'bg-amber-100 text-amber-700'
                          }`}>
                            {hasJobs ? 'See Clarify jobs' : 'Not tested'}
                          </span>
                        ) : (
                          <span className="text-[9px] font-semibold px-1.5 py-0.5 rounded bg-slate-200 text-slate-600">
                            Unknown
                          </span>
                        )}
                      </td>
                      <td className="py-2.5 px-3 text-[10px] text-slate-500 max-w-xs">{proxy.recommendation}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        )}
      </div>

      {/* ───────── Remediation playbook (reference guidance) ─────────
          Previously gated on `testCounts.fail > 0` — a count derived from constants in this
          file — which meant the seeded scenario decided whether remediation guidance existed.
          It is reference content, so it always renders, and the severity labels now describe
          the class of problem rather than asserting that this organisation has it. */}
      <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 shadow-sm overflow-hidden">
          <button
            onClick={() => setShowRemediation(!showRemediation)}
            className="w-full px-5 py-4 flex items-center justify-between hover:bg-slate-50/50 transition-colors"
          >
            <div className="flex items-center gap-2 text-left">
              <Icon name="wrench" className="w-4 h-4 text-slate-600" />
              <h3 className="text-sm font-semibold text-slate-900">Remediation Playbook</h3>
              <MockDataBadge integration="Reference guidance — not findings against your models" />
            </div>
            <Icon name={showRemediation ? 'chevron-up' : 'chevron-down'} className="w-4 h-4 text-slate-400" />
          </button>

          {showRemediation && (
            <div className="px-5 pb-5 space-y-3">
              <div className="rounded-lg bg-slate-50 border border-slate-200 px-3 py-2.5">
                <div className="flex items-start gap-2">
                  <Icon name="information-circle" className="w-4 h-4 text-slate-500 flex-shrink-0 mt-0.5" />
                  <span className="text-[11px] text-slate-600 leading-relaxed">
                    Standing guidance keyed to the protected class a Clarify bias job would flag. Each entry says
                    when it applies; none of them asserts that it applies to a model in this account, because no
                    bias job has produced a result to key off.
                  </span>
                </div>
              </div>
              {REMEDIATION_RECOMMENDATIONS.map(rec => {
                const sevConfig = severityConfig[rec.severity];
                return (
                  <div key={rec.id} className={`p-4 rounded-xl border border-slate-200 border-l-4 ${sevConfig.borderClass}`}>
                    <div className="flex items-start justify-between gap-3">
                      <div className="flex-1">
                        <div className="flex items-center gap-2 mb-1">
                          <span className={`text-[9px] font-semibold px-1.5 py-0.5 rounded ${sevConfig.badgeClass}`}>
                            {sevConfig.label}
                          </span>
                          <span className="text-[10px] text-slate-500">{rec.protectedClass}</span>
                        </div>
                        <h4 className="text-sm font-semibold text-slate-800">{rec.title}</h4>
                        <p className="text-[11px] text-slate-500 mt-1">{rec.description}</p>

                        <div className="mt-3">
                          <div className="text-[10px] font-medium text-slate-600 mb-1">Suggested Actions:</div>
                          <ul className="space-y-1">
                            {rec.suggestedActions.map((action, idx) => (
                              <li key={idx} className="flex items-start gap-1.5 text-[10px] text-slate-500">
                                <Icon name="chevron-right" className="w-3 h-3 text-slate-400 flex-shrink-0 mt-0.5" />
                                {action}
                              </li>
                            ))}
                          </ul>
                        </div>
                      </div>
                      <div className="text-right flex-shrink-0">
                        <div className="text-[9px] text-slate-400 uppercase">Est. Effort</div>
                        <div className="text-xs font-medium text-slate-700">{rec.estimatedEffort}</div>
                        <div className="text-[9px] text-slate-400 mt-2">{rec.regulatoryRef}</div>
                      </div>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>

      {/* The "Test History & Trend" panel stood here. It charted a six-month climb from 55%
          to 72% across dated test events, and labelled it "+17% improvement". Nothing had
          measured any of those scores and no test ran on any of those dates — it was a
          fabricated audit trail of remediation progress, which is the single hardest thing
          for a reviewer to challenge and the easiest to mistake for evidence. There is no
          history source to replace it with: `clarify-jobs` returns the current job list, and
          AVA stores no prior fairness results. Removed rather than relabelled, because
          unlike the per-class table it taught a reader nothing about report structure.
          Do not reintroduce a trend until measured results are persisted somewhere. */}

      {/* NAIC Model Bulletin Reference */}
      <div className="bg-rose-50 rounded-xl border border-rose-200 px-5 py-4">
        <div className="flex items-start gap-3">
          <div className="w-8 h-8 rounded-lg bg-rose-100 flex items-center justify-center flex-shrink-0">
            <Icon name="scale" className="w-4 h-4 text-rose-600" />
          </div>
          <div>
            <div className="text-sm font-semibold text-rose-900">NAIC Model Bulletin Compliance</div>
            <div className="text-[11px] text-rose-800 mt-1 leading-relaxed">
              Per the 2023 NAIC Model Bulletin on the Use of AI Systems by Insurers, insurers must test for unfair
              discrimination across protected classes in underwriting, claims, pricing, and marketing decisions.
              The four-fifths (80%) rule from EEOC guidelines serves as the primary disparate impact threshold.
              Results showing ratios below 0.80 require documented remediation and may need regulatory filing.
            </div>
          </div>
        </div>
      </div>

      {/* Footer */}
      <div className="text-[10px] text-slate-400 text-center">
        NAIC Unfair Discrimination Testing — Based on 2023 NAIC Model Bulletin and EEOC four-fifths rule guidelines.
        {/* "Export results for state insurance regulator filings" invited the user to file an
            output whose every ratio was authored here. The export now leads with the measured
            Clarify state and marks its illustrative sections. */}
        {' '}Only the SageMaker Clarify panel above is a measurement; the rest of this page is
        reference material and a worked example.
      </div>
    </div>
  );

  // This badge used to live only in the standalone header below, and NaicAiView renders this
  // view `embedded` - so the only call site in the app dropped it. It stays in both modes,
  // but it now reflects the page-level read: a successful Clarify read makes the page's
  // headline measured (even at zero jobs), so the page-level badge follows `clarify`, and
  // the authored ratios keep their own Demo badges inside the worked-example container.
  const badge = clarify.status === 'ok'
    ? <LiveDataBadge
        live={jobsLive}
        source="SageMaker"
        detail={`Fairness test inventory read from ${clarify.data.source}; the ratios in the worked example are illustrative`}
      />
    : <MockDataBadge integration="SageMaker Clarify: ListProcessingJobs (not read yet)" />;

  if (embedded) return (
    <div className="space-y-3">
      <div className="flex items-center justify-end">{badge}</div>
      {body}
    </div>
  );

  return (
    <div className="p-6 space-y-6">
      <div className="flex items-center justify-between">
        <div>
          <h1 className="text-xl font-semibold text-slate-900">NAIC Unfair Discrimination Testing</h1>
          <p className="text-sm text-slate-500">Statistical fairness analysis for insurance AI systems</p>
        </div>
        {badge}
      </div>
      {body}
    </div>
  );
}
