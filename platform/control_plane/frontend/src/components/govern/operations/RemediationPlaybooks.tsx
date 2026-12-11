/**
 * RemediationPlaybooks — remediation procedures and their real execution record.
 *
 * Renders at `/govern/reports` → "Remediation Playbooks" tab (ReportsLanding.tsx:231).
 *
 * TWO PROVENANCES, KEPT APART. The page used to be one `MockDataBadge integration="Connect
 * to ITSM..."` over eight authored playbooks and three authored "active remediation
 * instances" whose dates were seeded off `Date.now()`, so they always rendered as started
 * six days ago and due tomorrow. Those three rows are GONE: the real execution record is
 * Systems Manager Run Command history, which is live on already-granted IAM.
 *
 *   1. MEASURED (Systems Manager, read-only). `list_documents` is the document catalogue —
 *      what remediation procedures EXIST in the account. `list_commands` is Run Command
 *      history — what has actually been EXECUTED. Both come through `useRunbooks` /
 *      `useRunbookExecutions` in useOpsLiveData.ts, the same hooks IncidentManagement and
 *      RunbookCenter read, so there is one fetch path and one provenance reading per
 *      endpoint.
 *
 *   2. ILLUSTRATIVE (the authored step-based playbooks). These carry things Systems Manager
 *      has no field for at all — a severity, an estimated effort, required roles, an ordered
 *      step list with per-step owners, prerequisites, a rollback procedure, target control
 *      ids. They are badged Demo on their own section and are never blended into a measured
 *      table.
 *
 * WHAT AN SSM DOCUMENT IS NOT. `SsmRunbookDoc` carries exactly seven fields: name,
 * document_type, document_format, owner, platform_types, target_type, default_version. It has
 * no severity, no owner-team, no SLA, no approval state, no steps and no control linkage, so
 * those columns are DROPPED from the measured catalogue rather than filled with a seeded
 * value sitting beside live ones. Likewise `SsmCommandRecord.completed_at` is hardcoded
 * `None` by the backend ("not provided by list_commands",
 * govern_operations_service.py:4350), so there is no duration column: an elapsed time would
 * have to be invented from a timestamp that does not exist.
 *
 * THE TRUNCATION. `list_documents` stops at 250 documents, or at a 15s read budget. A count
 * presented as complete when it is a first-page sample is a lie about the estate, so the
 * catalogue total renders with a `≥` and a Floor badge, and the server's note is printed
 * verbatim. Run Command history is NOT capped (the backend paginates to exhaustion), so its
 * total is a real total for the window — and that difference is stated rather than assumed.
 *
 * HOW THE TRUNCATION IS DETECTED — CHANGED. This page used to pattern-match the backend's
 * `note` PROSE for the words "first N", because the response carried no flag; the comment on
 * `catalogueTruncation` called that the argument for fixing the endpoint. The endpoint is
 * fixed: `SsmRunbooksResponse` publishes `truncated` and `scanned`, taken from the
 * paginator's own `resume_token` rather than from a length test, so a complete walk that
 * happens to return exactly 250 documents is now reported as EXACT instead of as a floor.
 * `catalogueBound` reads those fields with `=== true` / `=== false` and keeps
 * `catalogueTruncation` as the compatibility arm for an older backend container — where
 * `undefined` degrades to the old prose inference, never to an assumption of completeness.
 */

import { useState, useMemo } from 'react';
import {
  BarChart, Bar, XAxis, YAxis, CartesianGrid, Tooltip, ResponsiveContainer, Legend,
} from 'recharts';
import { Icon, type IconName } from '../icons';
import StatCard from '../StatCard';
import { MockDataBadge, LiveDataBadge, PendingDataBadge } from '../DataSourceIndicator';
import { FloorCountBadge } from '../RegionCoverageBadge';
import Drawer from '../Drawer';
import { catalogueBound } from './catalogueBoundDerive';
import {
  useRunbooks,
  useRunbookExecutions,
  type SsmRunbookDoc,
  type SsmCommandRecord,
} from './useOpsLiveData';

// ============================================================================
// Types — authored playbooks only
// ============================================================================
//
// The instance types that used to live here (`PlaybookInstance`, `StepExecution`,
// `InstanceStatus`) are deleted along with their three seeded rows. A remediation that is
// actually in flight is a Run Command execution, and that has its own wire shape.

type PlaybookSeverity = 'critical' | 'high' | 'medium' | 'low';

interface PlaybookStep {
  order: number;
  title: string;
  description: string;
  owner: string;
  estimatedMinutes: number;
  automatable: boolean;
  automationScript?: string;
  verificationCriteria?: string;
}

interface RelatedDocument {
  name: string;
  url: string;
  type: 'runbook' | 'policy' | 'wiki' | 'ticket-template';
}

interface Playbook {
  id: string;
  name: string;
  description: string;
  targetControlIds: string[];
  targetControlNames: string[];
  severity: PlaybookSeverity;
  estimatedEffort: number; // hours
  requiredRoles: string[];
  steps: PlaybookStep[];
  prerequisites: string[];
  verificationSteps: string[];
  rollbackProcedure: string;
  relatedDocuments: RelatedDocument[];
  lastUpdated: string;
  version: string;
  usageCount: number;
  avgCompletionTime: number; // hours
}

// ============================================================================
// Illustrative authored playbooks (NOT measured)
// ============================================================================
//
// AVA has no playbook store, so every number below — estimatedEffort, usageCount,
// avgCompletionTime, the per-step estimatedMinutes — is an authored figure. They are
// rendered in slate with explicit "(illus.)" labels and are never placed in a table beside a
// Systems Manager column. Do not "wire" this array to an endpoint: the measured remediation
// catalogue is the SSM document list and it has a completely different shape (a document
// name and a platform list, not an ordered step list with owners).

const AUTHORED_PLAYBOOKS: Playbook[] = [
  {
    id: 'pb-001',
    name: 'Remediate Guardrail Bypass',
    description: 'Step-by-step guide to address topic restriction bypass findings. Covers pattern analysis, threshold tuning, and validation testing.',
    targetControlIds: ['ctrl-gr-003'],
    targetControlNames: ['Topic Restriction'],
    severity: 'high',
    estimatedEffort: 4,
    requiredRoles: ['Compliance Team', 'ML Ops', 'Security'],
    steps: [
      { order: 1, title: 'Collect Bypass Evidence', description: 'Gather all logged bypass attempts from CloudWatch. Export prompts that evaded restrictions.', owner: 'Security Team', estimatedMinutes: 30, automatable: true, automationScript: 'scripts/collect-bypass-logs.py' },
      { order: 2, title: 'Analyze Bypass Patterns', description: 'Categorize bypass attempts by technique (indirect prompting, encoding, context manipulation).', owner: 'ML Ops', estimatedMinutes: 60, automatable: false },
      { order: 3, title: 'Update Guardrail Patterns', description: 'Add new detection patterns to Bedrock Guardrail configuration for identified techniques.', owner: 'ML Ops', estimatedMinutes: 45, automatable: false, verificationCriteria: 'New patterns block >95% of collected bypass samples' },
      { order: 4, title: 'Tune Detection Thresholds', description: 'Adjust sensitivity thresholds to balance false positives vs. bypasses.', owner: 'ML Ops', estimatedMinutes: 30, automatable: false },
      { order: 5, title: 'Run Regression Tests', description: 'Execute full guardrail test suite to ensure no regressions.', owner: 'QA Team', estimatedMinutes: 45, automatable: true, automationScript: 'scripts/guardrail-regression.sh' },
      { order: 6, title: 'Deploy to Production', description: 'Deploy updated guardrail configuration via CI/CD pipeline.', owner: 'Platform Team', estimatedMinutes: 20, automatable: true },
      { order: 7, title: 'Validate in Production', description: 'Monitor guardrail metrics for 24 hours post-deployment.', owner: 'SRE Team', estimatedMinutes: 30, automatable: false, verificationCriteria: 'No new bypass attempts succeed, false positive rate <5%' },
    ],
    prerequisites: ['Access to CloudWatch Logs', 'Bedrock Guardrail admin permissions', 'CI/CD pipeline access'],
    verificationSteps: ['Retest all collected bypass samples', 'Run automated test suite', 'Confirm metrics in CloudWatch dashboard'],
    rollbackProcedure: 'Revert guardrail configuration to previous version via: aws bedrock update-guardrail --guardrail-id $ID --version previous',
    relatedDocuments: [
      { name: 'Guardrail Configuration Guide', url: '/docs/guardrails', type: 'wiki' },
      { name: 'Topic Restriction Policy', url: '/policies/topic-restriction', type: 'policy' },
    ],
    lastUpdated: '2026-07-15',
    version: '2.1',
    usageCount: 12,
    avgCompletionTime: 3.5,
  },
  {
    id: 'pb-002',
    name: 'Fix Model Drift Alert',
    description: 'Remediation steps for model drift detection control failures. Addresses threshold calibration, baseline refresh, and monitoring gaps.',
    targetControlIds: ['ctrl-pol-002'],
    targetControlNames: ['Model Drift Detection'],
    severity: 'high',
    estimatedEffort: 6,
    requiredRoles: ['ML Ops', 'Data Science', 'Risk Management'],
    steps: [
      { order: 1, title: 'Assess Drift Severity', description: 'Quantify the drift using KL divergence and PSI metrics. Determine if drift is data or concept drift.', owner: 'Data Science', estimatedMinutes: 45, automatable: true, automationScript: 'scripts/drift-analysis.py' },
      { order: 2, title: 'Identify Drift Root Cause', description: 'Analyze input distribution changes, feature drift, and upstream data changes.', owner: 'Data Science', estimatedMinutes: 90, automatable: false },
      { order: 3, title: 'Calibrate Thresholds Per Risk Tier', description: 'Set different drift thresholds for critical/high/medium/low risk agents.', owner: 'ML Ops', estimatedMinutes: 60, automatable: false, verificationCriteria: 'Thresholds documented and approved by Risk' },
      { order: 4, title: 'Refresh Baseline Distribution', description: 'Update baseline with recent representative data if legitimate distribution shift.', owner: 'Data Science', estimatedMinutes: 45, automatable: true },
      { order: 5, title: 'Update Alert Rules', description: 'Configure CloudWatch alarms with new thresholds per agent risk tier.', owner: 'SRE Team', estimatedMinutes: 30, automatable: true, automationScript: 'terraform/drift-alarms.tf' },
      { order: 6, title: 'Test Alert Pipeline', description: 'Inject synthetic drift to validate alert fires correctly.', owner: 'ML Ops', estimatedMinutes: 30, automatable: true },
      { order: 7, title: 'Document Changes', description: 'Update runbook with new thresholds and escalation procedures.', owner: 'ML Ops', estimatedMinutes: 20, automatable: false },
    ],
    prerequisites: ['Access to model metrics', 'CloudWatch admin', 'Risk tier classification for all agents'],
    verificationSteps: ['Synthetic drift triggers alert within SLA', 'No false positives in 7-day monitoring', 'Thresholds approved by Risk'],
    rollbackProcedure: 'Revert CloudWatch alarms to previous thresholds via Terraform state rollback',
    relatedDocuments: [
      { name: 'Model Monitoring Runbook', url: '/runbooks/model-monitoring', type: 'runbook' },
      { name: 'Drift Detection Policy', url: '/policies/model-drift', type: 'policy' },
    ],
    lastUpdated: '2026-08-01',
    version: '1.3',
    usageCount: 8,
    avgCompletionTime: 5.2,
  },
  {
    id: 'pb-003',
    name: 'Resolve PII Exposure Finding',
    description: 'Emergency response playbook for PII detection control failures. Includes containment, assessment, and prevention steps.',
    targetControlIds: ['ctrl-gr-001'],
    targetControlNames: ['PII Detection and Masking'],
    severity: 'critical',
    estimatedEffort: 8,
    requiredRoles: ['Privacy Team', 'Security', 'Legal', 'ML Ops'],
    steps: [
      { order: 1, title: 'Immediate Containment', description: 'If active exposure, disable affected agent or enable stricter guardrail mode.', owner: 'SRE Team', estimatedMinutes: 5, automatable: true, automationScript: 'scripts/emergency-stop.sh' },
      { order: 2, title: 'Assess Exposure Scope', description: 'Identify all instances where PII may have been exposed. Query logs for unmasked patterns.', owner: 'Security Team', estimatedMinutes: 60, automatable: true },
      { order: 3, title: 'Notify Privacy Team', description: 'Escalate to Privacy Officer for breach assessment and regulatory notification determination.', owner: 'Security Team', estimatedMinutes: 15, automatable: false },
      { order: 4, title: 'Collect Evidence', description: 'Preserve all relevant logs and communications for investigation.', owner: 'Security Team', estimatedMinutes: 30, automatable: true },
      { order: 5, title: 'Root Cause Analysis', description: 'Determine why PII detection failed - new pattern, encoding bypass, or config issue.', owner: 'ML Ops', estimatedMinutes: 90, automatable: false },
      { order: 6, title: 'Update Detection Patterns', description: 'Add new PII patterns to guardrail configuration.', owner: 'ML Ops', estimatedMinutes: 45, automatable: false },
      { order: 7, title: 'Validate Fix', description: 'Test updated guardrail against all collected exposure samples.', owner: 'QA Team', estimatedMinutes: 30, automatable: true },
      { order: 8, title: 'Re-enable Agent', description: 'Restore agent to production with enhanced guardrails.', owner: 'SRE Team', estimatedMinutes: 15, automatable: false },
      { order: 9, title: 'Post-Incident Review', description: 'Conduct PIR and document lessons learned.', owner: 'Security Team', estimatedMinutes: 60, automatable: false },
    ],
    prerequisites: ['Emergency access to agent controls', 'Privacy team contact', 'Legal on-call'],
    verificationSteps: ['All exposure samples now blocked', 'No new exposures in 48-hour monitoring', 'PIR completed and filed'],
    rollbackProcedure: 'Keep agent disabled until fix is validated. Do not re-enable without Privacy approval.',
    relatedDocuments: [
      { name: 'PII Incident Response Plan', url: '/runbooks/pii-incident', type: 'runbook' },
      { name: 'Data Breach Notification Policy', url: '/policies/breach-notification', type: 'policy' },
      { name: 'Privacy Incident Ticket Template', url: '/templates/privacy-incident', type: 'ticket-template' },
    ],
    lastUpdated: '2026-07-20',
    version: '3.0',
    usageCount: 3,
    avgCompletionTime: 6.5,
  },
  {
    id: 'pb-004',
    name: 'Address Grounding Validation Gap',
    description: 'Remediation for output grounding validation failures causing hallucination concerns.',
    targetControlIds: ['ctrl-gr-005'],
    targetControlNames: ['Output Grounding Validation'],
    severity: 'medium',
    estimatedEffort: 5,
    requiredRoles: ['ML Ops', 'Content Team', 'QA'],
    steps: [
      { order: 1, title: 'Analyze Ungrounded Outputs', description: 'Collect samples of outputs flagged as ungrounded or that should have been flagged.', owner: 'ML Ops', estimatedMinutes: 45, automatable: true },
      { order: 2, title: 'Review Knowledge Base Coverage', description: 'Identify gaps in knowledge base that led to ungrounded responses.', owner: 'Content Team', estimatedMinutes: 60, automatable: false },
      { order: 3, title: 'Update Knowledge Base', description: 'Add missing content or correct outdated information.', owner: 'Content Team', estimatedMinutes: 90, automatable: false },
      { order: 4, title: 'Tune Grounding Thresholds', description: 'Adjust confidence thresholds for grounding validation.', owner: 'ML Ops', estimatedMinutes: 45, automatable: false },
      { order: 5, title: 'Optimize Retrieval', description: 'Improve RAG retrieval to better match queries to relevant KB content.', owner: 'ML Ops', estimatedMinutes: 60, automatable: false },
      { order: 6, title: 'Run Validation Suite', description: 'Execute grounding validation test suite with updated configuration.', owner: 'QA Team', estimatedMinutes: 45, automatable: true },
    ],
    prerequisites: ['Knowledge base admin access', 'RAG configuration access'],
    verificationSteps: ['Grounding precision >90%', 'False positive rate <10%', 'Latency within SLA'],
    rollbackProcedure: 'Revert knowledge base to previous version and restore original grounding thresholds',
    relatedDocuments: [
      { name: 'RAG Configuration Guide', url: '/docs/rag-config', type: 'wiki' },
      { name: 'Knowledge Base Standards', url: '/policies/kb-standards', type: 'policy' },
    ],
    lastUpdated: '2026-07-28',
    version: '1.5',
    usageCount: 6,
    avgCompletionTime: 4.8,
  },
  {
    id: 'pb-005',
    name: 'Implement Human-in-the-Loop',
    description: 'Guide to add human approval workflows for high-risk agent decisions.',
    targetControlIds: ['ctrl-pol-001'],
    targetControlNames: ['Human-in-the-Loop for High-Value Decisions'],
    severity: 'high',
    estimatedEffort: 12,
    requiredRoles: ['Platform Team', 'Business Owners', 'Risk Management'],
    steps: [
      { order: 1, title: 'Define Decision Thresholds', description: 'Work with business to define monetary/risk thresholds requiring human review.', owner: 'Risk Management', estimatedMinutes: 120, automatable: false },
      { order: 2, title: 'Design Approval Workflow', description: 'Map out approval chain, SLAs, and escalation paths.', owner: 'Platform Team', estimatedMinutes: 90, automatable: false },
      { order: 3, title: 'Implement Workflow Engine', description: 'Configure Step Functions or similar for approval orchestration.', owner: 'Platform Team', estimatedMinutes: 240, automatable: false },
      { order: 4, title: 'Build Approval UI', description: 'Create interface for reviewers to approve/reject with context.', owner: 'Frontend Team', estimatedMinutes: 180, automatable: false },
      { order: 5, title: 'Integrate with Agent', description: 'Add decision interception and workflow trigger to agent code.', owner: 'ML Ops', estimatedMinutes: 120, automatable: false },
      { order: 6, title: 'Configure Notifications', description: 'Set up Slack/email notifications for pending approvals.', owner: 'Platform Team', estimatedMinutes: 45, automatable: true },
      { order: 7, title: 'Test End-to-End', description: 'Run through complete approval scenarios including edge cases.', owner: 'QA Team', estimatedMinutes: 90, automatable: false },
      { order: 8, title: 'Train Reviewers', description: 'Conduct training session for approval queue users.', owner: 'Business Owners', estimatedMinutes: 60, automatable: false },
    ],
    prerequisites: ['Step Functions access', 'Agent codebase access', 'Approved threshold definitions'],
    verificationSteps: ['All decisions above threshold trigger workflow', 'Approvals complete within SLA', 'Audit trail captured'],
    rollbackProcedure: 'Disable workflow trigger in agent config to revert to autonomous mode',
    relatedDocuments: [
      { name: 'HITL Architecture Doc', url: '/docs/hitl-architecture', type: 'wiki' },
      { name: 'Decision Threshold Policy', url: '/policies/decision-thresholds', type: 'policy' },
    ],
    lastUpdated: '2026-06-15',
    version: '2.0',
    usageCount: 4,
    avgCompletionTime: 14.5,
  },
  {
    id: 'pb-006',
    name: 'Rotate Compromised Credentials',
    description: 'Emergency playbook for secrets management control failures.',
    targetControlIds: ['ctrl-plat-004'],
    targetControlNames: ['Secrets Management'],
    severity: 'critical',
    estimatedEffort: 2,
    requiredRoles: ['Security Team', 'SRE', 'Platform Team'],
    steps: [
      { order: 1, title: 'Identify Affected Secrets', description: 'Determine which credentials were potentially compromised.', owner: 'Security Team', estimatedMinutes: 15, automatable: true },
      { order: 2, title: 'Rotate Credentials', description: 'Generate new credentials and update Secrets Manager.', owner: 'Security Team', estimatedMinutes: 20, automatable: true, automationScript: 'scripts/rotate-secrets.sh' },
      { order: 3, title: 'Update Dependent Services', description: 'Trigger secret refresh in all dependent agents/services.', owner: 'SRE Team', estimatedMinutes: 15, automatable: true },
      { order: 4, title: 'Verify Service Health', description: 'Confirm all services reconnected with new credentials.', owner: 'SRE Team', estimatedMinutes: 20, automatable: true },
      { order: 5, title: 'Audit Access Logs', description: 'Review logs for unauthorized access using old credentials.', owner: 'Security Team', estimatedMinutes: 45, automatable: true },
      { order: 6, title: 'File Security Incident', description: 'Document incident and complete security incident report.', owner: 'Security Team', estimatedMinutes: 30, automatable: false },
    ],
    prerequisites: ['Secrets Manager admin access', 'Service deployment permissions'],
    verificationSteps: ['Old credentials invalidated', 'All services healthy with new credentials', 'No unauthorized access detected'],
    rollbackProcedure: 'If new credentials cause issues, restore from Secrets Manager version history',
    relatedDocuments: [
      { name: 'Secrets Rotation Runbook', url: '/runbooks/secrets-rotation', type: 'runbook' },
      { name: 'Security Incident Template', url: '/templates/security-incident', type: 'ticket-template' },
    ],
    lastUpdated: '2026-08-05',
    version: '1.8',
    usageCount: 2,
    avgCompletionTime: 1.5,
  },
  {
    id: 'pb-007',
    name: 'Update Bias Monitoring',
    description: 'Remediation for fairness control gaps in underwriting or decision agents.',
    targetControlIds: ['ctrl-cust-005-2'],
    targetControlNames: ['Bias Detection Monitoring'],
    severity: 'high',
    estimatedEffort: 10,
    requiredRoles: ['Data Science', 'Risk Management', 'Legal', 'ML Ops'],
    steps: [
      { order: 1, title: 'Assess Current Bias Metrics', description: 'Run comprehensive bias analysis across protected classes.', owner: 'Data Science', estimatedMinutes: 90, automatable: true, automationScript: 'scripts/bias-analysis.py' },
      { order: 2, title: 'Identify Bias Sources', description: 'Analyze features and training data for bias contributors.', owner: 'Data Science', estimatedMinutes: 120, automatable: false },
      { order: 3, title: 'Consult Legal/Compliance', description: 'Review findings with legal for fair lending/discrimination implications.', owner: 'Legal', estimatedMinutes: 60, automatable: false },
      { order: 4, title: 'Implement Mitigations', description: 'Apply debiasing techniques, feature adjustments, or threshold calibrations.', owner: 'Data Science', estimatedMinutes: 180, automatable: false },
      { order: 5, title: 'Update Monitoring Dashboard', description: 'Configure real-time bias metrics in monitoring dashboard.', owner: 'ML Ops', estimatedMinutes: 60, automatable: false },
      { order: 6, title: 'Set Alert Thresholds', description: 'Configure alerts for bias metric threshold breaches.', owner: 'ML Ops', estimatedMinutes: 30, automatable: true },
      { order: 7, title: 'Establish Review Cadence', description: 'Document required review frequency and responsible parties.', owner: 'Risk Management', estimatedMinutes: 30, automatable: false },
      { order: 8, title: 'Validate Improvements', description: 'Confirm bias metrics improved and within acceptable ranges.', owner: 'Data Science', estimatedMinutes: 60, automatable: true },
    ],
    prerequisites: ['Access to demographic data (with privacy controls)', 'Legal approval for analysis'],
    verificationSteps: ['Demographic parity within 5%', 'No adverse impact ratio below 0.8', 'Dashboard reviewed weekly'],
    rollbackProcedure: 'Revert model to previous version if new mitigations cause performance degradation',
    relatedDocuments: [
      { name: 'Fair Lending Compliance Guide', url: '/docs/fair-lending', type: 'wiki' },
      { name: 'Bias Testing Policy', url: '/policies/bias-testing', type: 'policy' },
    ],
    lastUpdated: '2026-07-25',
    version: '1.2',
    usageCount: 5,
    avgCompletionTime: 12.0,
  },
  {
    id: 'pb-008',
    name: 'Enhance Prompt Injection Defense',
    description: 'Strengthen prompt injection and jailbreak prevention controls.',
    targetControlIds: ['ctrl-gr-002'],
    targetControlNames: ['Prompt Injection Defense'],
    severity: 'critical',
    estimatedEffort: 6,
    requiredRoles: ['Security Team', 'ML Ops', 'Red Team'],
    steps: [
      { order: 1, title: 'Review Attack Logs', description: 'Analyze recent injection attempts and identify new attack vectors.', owner: 'Security Team', estimatedMinutes: 45, automatable: true },
      { order: 2, title: 'Run Red Team Exercise', description: 'Conduct targeted prompt injection testing against current defenses.', owner: 'Red Team', estimatedMinutes: 120, automatable: false },
      { order: 3, title: 'Update Detection Patterns', description: 'Add new injection patterns to guardrail based on findings.', owner: 'ML Ops', estimatedMinutes: 60, automatable: false },
      { order: 4, title: 'Enhance Input Sanitization', description: 'Strengthen pre-processing to neutralize injection techniques.', owner: 'ML Ops', estimatedMinutes: 45, automatable: false },
      { order: 5, title: 'Update ML Classifier', description: 'Retrain injection classifier with new attack samples.', owner: 'ML Ops', estimatedMinutes: 90, automatable: true },
      { order: 6, title: 'Deploy and Monitor', description: 'Deploy enhanced defenses and monitor for effectiveness.', owner: 'SRE Team', estimatedMinutes: 30, automatable: true },
    ],
    prerequisites: ['Red team availability', 'ML classifier training infrastructure'],
    verificationSteps: ['Block rate >99% on test suite', 'No successful injections in 7 days', 'False positive rate <2%'],
    rollbackProcedure: 'Revert guardrail to previous version if false positives spike',
    relatedDocuments: [
      { name: 'OWASP LLM Top 10', url: 'https://owasp.org/www-project-top-10-for-large-language-model-applications/', type: 'wiki' },
      { name: 'Prompt Security Policy', url: '/policies/prompt-security', type: 'policy' },
    ],
    lastUpdated: '2026-08-04',
    version: '2.5',
    usageCount: 7,
    avgCompletionTime: 5.5,
  },
];

// ============================================================================
// Measured Systems Manager helpers
// ============================================================================

/** Trailing window for every Run Command read on this page. */
const HISTORY_DAYS = 7;

/** Em-dash for a value nothing measured. Never substitute 0 for this. */
const UNMEASURED = '—';

/**
 * Catalogue bounds live in ./catalogueBoundDerive.
 *
 * Moved out of this file so a unit test can reach them: Vitest here has no jsdom, so logic
 * behind a `.tsx` import cannot be asserted on. The two things that test pins are the two
 * that were wrong before - a complete walk returning exactly the cap is EXACT and not a
 * floor, and a backend that omits `truncated` degrades to the prose inference rather than
 * to an assumption of completeness.
 */

/**
 * SSM command statuses that carry no countable outcome.
 *
 * In-flight statuses have not resolved, so counting one as a failure would move a success
 * rate for a reason that has not happened. 'unknown' is the backend's substitute when
 * ListCommands omits Status (govern_operations_service.py:4347) — an absent status is not a
 * failed command. Both kinds are excluded from BOTH tallies.
 */
const NO_OUTCOME_STATUSES = new Set(['pending', 'inprogress', 'cancelling', 'delayed', 'unknown']);

function hasCountableOutcome(status: string): boolean {
  return status.length > 0 && !NO_OUTCOME_STATUSES.has(status);
}

interface CommandStats {
  total: number;
  /** Commands with a resolved outcome — the success-rate denominator. */
  terminal: number;
  success: number;
  failed: number;
  /** Still running, or status not reported. Excluded from the rate, not counted as failures. */
  unresolved: number;
  /** success / terminal, or null when nothing resolved — which is NOT 0%. */
  successPct: number | null;
  /** Distinct documents with at least one command row in the window. */
  distinctDocuments: number;
  /** Targets summed across every command. 0 is possible and real. */
  targets: number;
}

function summariseCommands(commands: SsmCommandRecord[]): CommandStats {
  let terminal = 0;
  let success = 0;
  let failed = 0;
  let targets = 0;
  const docs = new Set<string>();
  for (const cmd of commands) {
    if (cmd.document_name) docs.add(cmd.document_name);
    targets += cmd.targets_count || 0;
    const status = (cmd.status || '').toLowerCase();
    if (!hasCountableOutcome(status)) continue;
    terminal += 1;
    if (status === 'success') success += 1;
    else failed += 1;
  }
  return {
    total: commands.length,
    terminal,
    success,
    failed,
    unresolved: commands.length - terminal,
    successPct: terminal > 0 ? Math.round((success / terminal) * 100) : null,
    distinctDocuments: docs.size,
    targets,
  };
}

/** Per-document execution record, so "exists" and "has been executed" cannot merge. */
interface DocExecution {
  count: number;
  success: number;
  failed: number;
  lastRequestedAt: string | null;
  lastStatus: string | null;
}

/**
 * Index Run Command history by document name.
 *
 * Rows with an empty `document_name` are skipped: they cannot be attributed, and bucketing
 * them under '' would invent an execution record for a document that does not exist.
 */
function buildExecutionIndex(commands: SsmCommandRecord[]): Map<string, DocExecution> {
  const index = new Map<string, DocExecution>();
  for (const cmd of commands) {
    const name = cmd.document_name;
    if (!name) continue;
    const prev = index.get(name) ?? { count: 0, success: 0, failed: 0, lastRequestedAt: null, lastStatus: null };
    const status = (cmd.status || '').toLowerCase();
    const terminal = hasCountableOutcome(status);
    // `requested_at` carries a UTC offset (boto3 returns a tz-aware RequestedDateTime), so
    // Date.parse is safe here — unlike the offset-less timestamps the DynamoDB-backed
    // operations models emit.
    const ms = cmd.requested_at ? Date.parse(cmd.requested_at) : NaN;
    const prevMs = prev.lastRequestedAt ? Date.parse(prev.lastRequestedAt) : NaN;
    const isNewer = !Number.isNaN(ms) && (Number.isNaN(prevMs) || ms > prevMs);
    index.set(name, {
      count: prev.count + 1,
      success: prev.success + (terminal && status === 'success' ? 1 : 0),
      failed: prev.failed + (terminal && status !== 'success' ? 1 : 0),
      lastRequestedAt: isNewer ? cmd.requested_at ?? null : prev.lastRequestedAt,
      lastStatus: isNewer || prev.lastStatus === null ? cmd.status || null : prev.lastStatus,
    });
  }
  return index;
}

/**
 * Executions per calendar day, split by outcome. Purely measured: the bucket comes from
 * `requested_at` and the split from `status`. A command with an unparseable `requested_at` is
 * counted in `undated` and named, never silently dropped into "today".
 */
function dailyOutcomes(commands: SsmCommandRecord[], days: number) {
  const buckets = new Map<string, { day: string; Succeeded: number; Failed: number; Unresolved: number }>();
  const today = new Date();
  for (let i = days - 1; i >= 0; i -= 1) {
    const d = new Date(today.getTime() - i * 86_400_000);
    const key = d.toISOString().slice(0, 10);
    buckets.set(key, { day: key.slice(5), Succeeded: 0, Failed: 0, Unresolved: 0 });
  }
  let undated = 0;
  for (const cmd of commands) {
    const ms = cmd.requested_at ? Date.parse(cmd.requested_at) : NaN;
    if (Number.isNaN(ms)) { undated += 1; continue; }
    const key = new Date(ms).toISOString().slice(0, 10);
    const bucket = buckets.get(key);
    if (!bucket) { undated += 1; continue; }
    const status = (cmd.status || '').toLowerCase();
    if (!hasCountableOutcome(status)) bucket.Unresolved += 1;
    else if (status === 'success') bucket.Succeeded += 1;
    else bucket.Failed += 1;
  }
  return { series: [...buckets.values()], undated };
}

const COMMAND_STATUS_STYLE: Record<string, string> = {
  success: 'bg-emerald-100 text-emerald-700',
  failed: 'bg-rose-100 text-rose-700',
  timedout: 'bg-rose-100 text-rose-700',
  accessdenied: 'bg-rose-100 text-rose-700',
  deliverytimedout: 'bg-rose-100 text-rose-700',
  executiontimedout: 'bg-rose-100 text-rose-700',
  incomplete: 'bg-amber-100 text-amber-700',
  cancelled: 'bg-slate-100 text-slate-600',
  cancelling: 'bg-slate-100 text-slate-600',
  inprogress: 'bg-blue-100 text-blue-700',
  pending: 'bg-blue-100 text-blue-700',
  delayed: 'bg-blue-100 text-blue-700',
};

function commandStatusClass(status: string): string {
  return COMMAND_STATUS_STYLE[status.toLowerCase()] ?? 'bg-slate-100 text-slate-500';
}

const DOC_TYPE_STYLE: Record<string, string> = {
  Command: 'bg-blue-50 text-blue-700',
  Automation: 'bg-violet-50 text-violet-700',
};

function formatDateTime(iso?: string | null): string {
  if (!iso) return UNMEASURED;
  const ms = Date.parse(iso);
  if (Number.isNaN(ms)) return UNMEASURED;
  return new Date(ms).toLocaleString('en-US', {
    month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit',
  });
}

// ============================================================================
// Styling — authored playbooks
// ============================================================================

const SEVERITY_CONFIG: Record<PlaybookSeverity, { bg: string; text: string }> = {
  critical: { bg: 'bg-rose-100', text: 'text-rose-700' },
  high: { bg: 'bg-orange-100', text: 'text-orange-700' },
  medium: { bg: 'bg-amber-100', text: 'text-amber-700' },
  low: { bg: 'bg-slate-100', text: 'text-slate-600' },
};

// ============================================================================
// Sub-components
// ============================================================================

/** Skeleton for a KPI tile. Bounded: only rendered while a read is in flight. */
function KpiSkeleton() {
  return (
    <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 p-4 animate-pulse">
      <div className="h-3 w-16 bg-slate-200 rounded mb-2" />
      <div className="h-6 w-12 bg-slate-200 rounded" />
    </div>
  );
}

/**
 * Empty / failed state for a measured panel.
 *
 * `measured` is the whole point: a store that answered with nothing gets neutral copy, and a
 * read that did not complete says so. Several `.catch(() => [])` defects in this module
 * rendered the second as the first; this component exists so the two cannot be confused.
 */
function MeasuredEmpty({
  measured, icon, measuredCopy, failedCopy, note,
}: {
  measured: boolean;
  icon: IconName;
  measuredCopy: string;
  failedCopy: string;
  note?: string | null;
}) {
  return (
    <div className={`flex items-start gap-2 rounded-lg px-3 py-3 text-xs ${
      measured ? 'bg-slate-50 text-slate-600' : 'bg-amber-50 text-amber-800 border border-amber-200'
    }`}>
      <Icon name={icon} className={`w-4 h-4 flex-shrink-0 mt-0.5 ${measured ? 'text-slate-400' : 'text-amber-500'}`} strokeWidth={2} />
      <div>
        <div>{measured ? measuredCopy : failedCopy}</div>
        {note && <div className="mt-1 text-[11px] opacity-80">{note}</div>}
      </div>
    </div>
  );
}

function PlaybookCard({ playbook, onSelect }: { playbook: Playbook; onSelect: () => void }) {
  const sev = SEVERITY_CONFIG[playbook.severity];

  return (
    <div
      onClick={onSelect}
      className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 shadow-sm p-5 cursor-pointer hover:shadow-md hover:border-slate-300 transition-all"
    >
      <div className="flex items-start justify-between mb-3">
        <div className="flex-1">
          <div className="flex items-center gap-2 mb-1">
            <span className={`px-2 py-0.5 rounded text-[10px] font-semibold uppercase ${sev.bg} ${sev.text}`}>
              {playbook.severity}
            </span>
            <span className="text-xs text-slate-400">v{playbook.version}</span>
          </div>
          <h3 className="text-sm font-semibold text-slate-900">{playbook.name}</h3>
        </div>
        <Icon name="book-open" className="w-5 h-5 text-slate-400" />
      </div>

      <p className="text-xs text-slate-500 mb-3 line-clamp-2">{playbook.description}</p>

      <div className="flex flex-wrap gap-1 mb-3">
        {playbook.targetControlNames.map((name, i) => (
          <span key={i} className="px-2 py-0.5 rounded bg-indigo-50 text-indigo-700 text-[10px] font-medium">
            {name}
          </span>
        ))}
      </div>

      <div className="flex items-center justify-between text-xs text-slate-500 pt-3 border-t border-slate-100">
        <div className="flex items-center gap-3">
          {/* Slate with an explicit (illus.) label: nothing measured these figures, so no
              outcome colour is earned. */}
          <span className="flex items-center gap-1" title="Authored estimate — not a measured effort">
            <Icon name="clock" className="w-3 h-3" />
            {playbook.estimatedEffort}h est. (illus.)
          </span>
          <span className="flex items-center gap-1">
            <Icon name="list-bullet" className="w-3 h-3" />
            {playbook.steps.length} steps
          </span>
        </div>
        <span title="Authored figure — not a measured run count">Used {playbook.usageCount}x (illus.)</span>
      </div>
    </div>
  );
}

/**
 * Authored playbook detail.
 *
 * `ssmExec` is the MEASURED cross-reference: an authored playbook is matched to Systems
 * Manager by document name, the only join key that exists. There is usually no match, and
 * that is the honest answer — AWS holds no execution record for a procedure it has never
 * heard of, so the panel says so rather than letting the authored `usageCount` read as a
 * track record.
 */
function PlaybookDetail({
  playbook, ssmExec, historyMeasured, historyNote,
}: {
  playbook: Playbook;
  ssmExec: DocExecution | null;
  historyMeasured: boolean;
  historyNote: string | null;
}) {
  const [expandedStep, setExpandedStep] = useState<number | null>(null);
  const sev = SEVERITY_CONFIG[playbook.severity];
  const automatableSteps = playbook.steps.filter(s => s.automatable).length;

  return (
    <div className="space-y-6">
      <div className="flex items-start justify-between">
        <div>
          <div className="flex items-center gap-2 mb-1">
            <span className={`px-2 py-0.5 rounded text-xs font-semibold uppercase ${sev.bg} ${sev.text}`}>
              {playbook.severity}
            </span>
            <span className="text-xs text-slate-400">Version {playbook.version}</span>
            <span className="text-xs text-slate-400">|</span>
            <span className="text-xs text-slate-400">Updated {playbook.lastUpdated}</span>
            <MockDataBadge integration="Authored playbook content. AVA stores no playbook registry, so the severity, effort, version and usage figures here are authored, not measured." />
          </div>
          <h2 className="text-lg font-semibold text-slate-900">{playbook.name}</h2>
          <p className="text-sm text-slate-500 mt-1">{playbook.description}</p>
        </div>
        <button
          type="button"
          disabled
          title="AVA exposes no SendCommand / StartAutomationExecution route, so nothing here can start a remediation"
          className="inline-flex items-center gap-2 px-4 py-2 text-sm font-medium text-slate-400 bg-slate-100 rounded-lg cursor-not-allowed"
        >
          <Icon name="play" className="w-4 h-4" />
          Start Remediation
          <span className="text-[10px]">(no execution route)</span>
        </button>
      </div>

      {/* MEASURED cross-reference. This is the block that keeps "this procedure is written
          down" from reading as "this procedure has been run". */}
      <div className="rounded-xl border border-slate-200 bg-white p-4">
        <div className="flex items-center justify-between mb-2">
          <div className="flex items-center gap-2">
            <Icon name="clock" className="w-4 h-4 text-slate-500" strokeWidth={2} />
            <span className="text-sm font-semibold text-slate-900">
              AWS execution record (last {HISTORY_DAYS} days)
            </span>
          </div>
          {historyMeasured
            ? <LiveDataBadge source="SSM list_commands" detail={historyNote || undefined} live={historyMeasured} />
            : <MockDataBadge integration={historyNote || 'Connect Systems Manager (ssm:ListCommands)'} />}
        </div>
        {!historyMeasured ? (
          <div className="text-xs text-slate-600">
            Not measured — {historyNote || 'Run Command history did not answer.'} Treat this
            playbook's execution record as unknown, not as zero.
          </div>
        ) : ssmExec ? (
          <div className="text-xs text-slate-700">
            <span className="font-medium">{ssmExec.count}</span> Run Command execution
            {ssmExec.count === 1 ? '' : 's'} against a Systems Manager document named{' '}
            <code className="font-mono text-[11px]">{playbook.name}</code>
            {ssmExec.lastRequestedAt ? ` — most recent ${formatDateTime(ssmExec.lastRequestedAt)}` : ''}
            {ssmExec.lastStatus ? ` (${ssmExec.lastStatus})` : ''}. {ssmExec.success} succeeded,{' '}
            {ssmExec.failed} failed.
          </div>
        ) : (
          <div className="text-xs text-slate-600">
            No Run Command execution in the last {HISTORY_DAYS} days under the document name{' '}
            <code className="font-mono text-[11px]">{playbook.name}</code>. AWS holds no
            execution record for this authored procedure, so it must not be read as a tested
            remediation.
          </div>
        )}
      </div>

      {/* Authored figures. Slate, explicitly labelled. */}
      <div className="grid grid-cols-4 gap-4">
        <div className="bg-slate-50 rounded-lg p-3 text-center">
          <div className="text-lg font-bold text-slate-500">{playbook.estimatedEffort}h</div>
          <div className="text-xs text-slate-400">Estimated (illus.)</div>
        </div>
        <div className="bg-slate-50 rounded-lg p-3 text-center">
          <div className="text-lg font-bold text-slate-500">{playbook.avgCompletionTime}h</div>
          <div className="text-xs text-slate-400">Avg actual (illus.)</div>
        </div>
        <div className="bg-slate-50 rounded-lg p-3 text-center">
          <div className="text-lg font-bold text-slate-900">{playbook.steps.length}</div>
          <div className="text-xs text-slate-500">Steps</div>
        </div>
        <div className="bg-slate-50 rounded-lg p-3 text-center">
          <div className="text-lg font-bold text-slate-900">{automatableSteps}</div>
          <div className="text-xs text-slate-500">Marked automatable</div>
        </div>
      </div>

      <div>
        <h4 className="text-sm font-semibold text-slate-900 mb-2">Target Controls</h4>
        <div className="flex flex-wrap gap-2">
          {playbook.targetControlNames.map((name, i) => (
            <span key={i} className="px-3 py-1 rounded-lg bg-indigo-50 text-indigo-700 text-sm font-medium">
              {name}
            </span>
          ))}
        </div>
      </div>

      <div>
        <h4 className="text-sm font-semibold text-slate-900 mb-2">Prerequisites</h4>
        <ul className="space-y-1">
          {playbook.prerequisites.map((prereq, i) => (
            <li key={i} className="flex items-center gap-2 text-sm text-slate-600">
              <Icon name="check-circle" className="w-4 h-4 text-slate-400" />
              {prereq}
            </li>
          ))}
        </ul>
      </div>

      <div>
        <h4 className="text-sm font-semibold text-slate-900 mb-3">Steps</h4>
        <div className="space-y-2">
          {playbook.steps.map((step) => (
            <div key={step.order} className="border border-slate-200 rounded-lg overflow-hidden">
              <button
                onClick={() => setExpandedStep(expandedStep === step.order ? null : step.order)}
                className="w-full flex items-center gap-3 p-3 hover:bg-slate-50 transition"
              >
                <div className="w-6 h-6 rounded-full bg-slate-100 flex items-center justify-center text-xs font-semibold text-slate-600">
                  {step.order}
                </div>
                <div className="flex-1 text-left">
                  <div className="text-sm font-medium text-slate-900">{step.title}</div>
                  <div className="text-xs text-slate-500">{step.owner} • {step.estimatedMinutes} min (est.)</div>
                </div>
                {step.automatable && (
                  <span className="px-2 py-0.5 rounded bg-slate-100 text-slate-600 text-[10px] font-medium">
                    Automatable
                  </span>
                )}
                <Icon
                  name={expandedStep === step.order ? 'chevron-up' : 'chevron-down'}
                  className="w-4 h-4 text-slate-400"
                />
              </button>
              {expandedStep === step.order && (
                <div className="px-3 pb-3 pt-0 border-t border-slate-100 bg-slate-50/50">
                  <p className="text-sm text-slate-600 mb-2">{step.description}</p>
                  {step.automationScript && (
                    <div className="flex items-center gap-2 text-xs text-slate-600 bg-slate-100 px-2 py-1 rounded">
                      <Icon name="code-bracket" className="w-3 h-3" />
                      {step.automationScript}
                    </div>
                  )}
                  {step.verificationCriteria && (
                    <div className="mt-2 text-xs text-slate-500">
                      <strong>Verification:</strong> {step.verificationCriteria}
                    </div>
                  )}
                </div>
              )}
            </div>
          ))}
        </div>
      </div>

      <div>
        <h4 className="text-sm font-semibold text-slate-900 mb-2">Verification</h4>
        <ul className="space-y-1">
          {playbook.verificationSteps.map((step, i) => (
            <li key={i} className="flex items-center gap-2 text-sm text-slate-600">
              <Icon name="clipboard-document-check" className="w-4 h-4 text-slate-400" />
              {step}
            </li>
          ))}
        </ul>
      </div>

      <div className="bg-amber-50 border border-amber-200 rounded-lg p-4">
        <h4 className="text-sm font-semibold text-amber-900 mb-1 flex items-center gap-2">
          <Icon name="arrow-uturn-left" className="w-4 h-4" />
          Rollback Procedure
        </h4>
        <p className="text-sm text-amber-800">{playbook.rollbackProcedure}</p>
      </div>

      {playbook.relatedDocuments.length > 0 && (
        <div>
          <h4 className="text-sm font-semibold text-slate-900 mb-2">Related Documents</h4>
          <div className="flex flex-wrap gap-2">
            {playbook.relatedDocuments.map((doc, i) => (
              <a
                key={i}
                href={doc.url}
                target="_blank"
                rel="noopener noreferrer"
                className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-slate-100 text-slate-700 text-xs font-medium hover:bg-slate-200 transition"
              >
                <Icon name={doc.type === 'runbook' ? 'book-open' : doc.type === 'policy' ? 'document-text' : 'link'} className="w-3 h-3" />
                {doc.name}
              </a>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}

/** Measured detail for one Systems Manager document. Only fields the wire actually carries.
 *
 * `catalogLive` is passed in rather than read from a hook here because the badge below
 * labels THIS document's seven `ssm:ListDocuments` fields, so it has to carry the liveness
 * of the catalogue read that produced `doc` - not the sibling Run Command history read
 * (`exec`), which has its own badge further down. Without the prop the badge had no flag
 * in scope at all and rendered an unconditional green pill: safe only by the ambient
 * accident that `selectedDoc` can only be set from a row of `catalog.runbooks`, which a
 * refetch flipping `catalog.live` to false while the drawer is open would break.
 */
function DocumentDetail({ doc, exec, catalogLive }: { doc: SsmRunbookDoc; exec: DocExecution | null; catalogLive: boolean }) {
  const rows: { label: string; value: string }[] = [
    { label: 'Document name', value: doc.name },
    { label: 'Document type', value: doc.document_type || UNMEASURED },
    { label: 'Format', value: doc.document_format || UNMEASURED },
    { label: 'Owner', value: doc.owner || UNMEASURED },
    { label: 'Platforms', value: doc.platform_types.length > 0 ? doc.platform_types.join(', ') : UNMEASURED },
    { label: 'Target type', value: doc.target_type || UNMEASURED },
    { label: 'Default version', value: doc.default_version || UNMEASURED },
  ];

  return (
    <div className="space-y-5">
      <div className="flex items-center gap-2">
        <LiveDataBadge source="SSM list_documents" detail="Every field below is returned by ssm:ListDocuments. Nothing is derived." live={catalogLive} />
        <span className="text-xs text-slate-500">
          These seven fields are everything the catalogue carries for a document.
        </span>
      </div>

      <dl className="divide-y divide-slate-100 rounded-xl border border-slate-200 bg-white">
        {rows.map(r => (
          <div key={r.label} className="flex items-start justify-between gap-4 px-4 py-2.5">
            <dt className="text-xs font-medium text-slate-500">{r.label}</dt>
            <dd className="text-xs text-slate-800 font-mono text-right break-all">{r.value}</dd>
          </div>
        ))}
      </dl>

      <div className="rounded-xl border border-slate-200 bg-white p-4">
        <div className="text-sm font-semibold text-slate-900 mb-2">
          Run Command record (last {HISTORY_DAYS} days)
        </div>
        {exec ? (
          <div className="text-xs text-slate-700">
            <span className="font-medium">{exec.count}</span> execution{exec.count === 1 ? '' : 's'} —{' '}
            {exec.success} succeeded, {exec.failed} failed. Most recent{' '}
            {formatDateTime(exec.lastRequestedAt)}
            {exec.lastStatus ? ` (${exec.lastStatus})` : ''}.
          </div>
        ) : (
          <div className="text-xs text-slate-600">
            No Run Command execution in this window. The document exists; it has not been run
            here, so it is untested in this account for this period. An unused document is
            unremarkable — it is not a finding.
          </div>
        )}
      </div>

      <div className="rounded-xl border border-dashed border-slate-300 bg-slate-50 p-4 text-xs text-slate-500">
        <div className="font-medium text-slate-600 mb-1">What this document does not tell you</div>
        ssm:ListDocuments returns no severity, no owning team, no SLA, no approval state, no
        step list and no control linkage, so this page shows none of those for a Systems
        Manager document. The authored playbooks below carry that structure, and they are
        authored content rather than a reading of your account.
      </div>
    </div>
  );
}

// ============================================================================
// Main component
// ============================================================================

type Severity = PlaybookSeverity | 'all';

export default function RemediationPlaybooks() {
  // ── Measured Systems Manager reads ──
  //
  // Both go through useOpsLiveData, the same hooks RunbookCenter and IncidentManagement
  // already use, so there is one fetch path and one provenance reading per endpoint.
  // `useRunbookExecutions` composes `useCommandHistory` and adds the four-outcome
  // provenance, which is what keeps a failed read distinguishable from a measured zero.
  const catalog = useRunbooks();
  const history = useRunbookExecutions(undefined, HISTORY_DAYS);

  const [docSearch, setDocSearch] = useState('');
  const [docType, setDocType] = useState<'all' | 'Command' | 'Automation'>('all');
  const [execStatus, setExecStatus] = useState<'all' | 'resolved' | 'failed' | 'unresolved'>('all');
  const [selectedDoc, setSelectedDoc] = useState<SsmRunbookDoc | null>(null);

  const [playbookSearch, setPlaybookSearch] = useState('');
  const [severityFilter, setSeverityFilter] = useState<Severity>('all');
  const [selectedPlaybook, setSelectedPlaybook] = useState<Playbook | null>(null);

  const executionIndex = useMemo(() => buildExecutionIndex(history.commands), [history.commands]);
  const commandStats = useMemo(() => summariseCommands(history.commands), [history.commands]);
  const daily = useMemo(() => dailyOutcomes(history.commands, HISTORY_DAYS), [history.commands]);

  // The catalogue response has no `measured` flag of its own: `live` is set true only on a
  // successful ssm:ListDocuments, and the catch path sets live=false with a `note` saying
  // why. So `live` IS "this was measured" here, and total===0 under live is a measured zero.
  const catalogMeasured = catalog.live;
  // Reads the response's own `truncated` / `scanned` when the backend publishes them and
  // falls back to the prose detector when it does not. See `catalogueBound`.
  const truncation = useMemo(
    () => catalogueBound({
      total: catalog.total,
      note: catalog.note,
      truncated: catalog.truncated,
      scanned: catalog.scanned,
    }),
    [catalog.total, catalog.note, catalog.truncated, catalog.scanned],
  );

  /**
   * Documents that have been executed, versus documents that merely exist.
   *
   * Both halves must be measured before either number is shown: with no catalogue there is
   * no population to count over, and with no history every document would look unexecuted —
   * a claim a failed read cannot support.
   */
  const coverage = useMemo(() => {
    if (!catalogMeasured || !history.measured) return null;
    let executed = 0;
    for (const doc of catalog.runbooks) if (executionIndex.has(doc.name)) executed += 1;
    return { executed, neverExecuted: catalog.runbooks.length - executed, population: catalog.runbooks.length };
  }, [catalogMeasured, history.measured, catalog.runbooks, executionIndex]);

  const filteredDocs = useMemo(() => {
    const q = docSearch.trim().toLowerCase();
    return catalog.runbooks.filter(d => {
      if (docType !== 'all' && d.document_type !== docType) return false;
      if (!q) return true;
      return d.name.toLowerCase().includes(q)
        || (d.owner ?? '').toLowerCase().includes(q)
        || d.platform_types.some(p => p.toLowerCase().includes(q));
    });
  }, [catalog.runbooks, docSearch, docType]);

  const filteredCommands = useMemo(() => {
    return history.commands.filter(c => {
      const status = (c.status || '').toLowerCase();
      if (execStatus === 'all') return true;
      if (execStatus === 'unresolved') return !hasCountableOutcome(status);
      if (execStatus === 'resolved') return hasCountableOutcome(status) && status === 'success';
      return hasCountableOutcome(status) && status !== 'success';
    });
  }, [history.commands, execStatus]);

  const filteredPlaybooks = useMemo(() => {
    const q = playbookSearch.trim().toLowerCase();
    return AUTHORED_PLAYBOOKS.filter(p => {
      if (severityFilter !== 'all' && p.severity !== severityFilter) return false;
      if (!q) return true;
      return p.name.toLowerCase().includes(q)
        || p.description.toLowerCase().includes(q)
        || p.targetControlNames.some(n => n.toLowerCase().includes(q));
    });
  }, [playbookSearch, severityFilter]);

  const loading = catalog.loading || history.loading;

  // Page provenance COUNTS its sources — it never ORs them, so one answering read cannot
  // badge the other as live.
  const ssmSources = [
    { label: 'document catalogue', measured: catalogMeasured },
    { label: 'Run Command history', measured: history.measured },
  ];
  const measuredCount = ssmSources.filter(s => s.measured).length;
  const unmeasured = ssmSources.filter(s => !s.measured).map(s => s.label);

  return (
    <div className="space-y-6">
      {/* Header — two provenances, two badges. The single "Connect to ITSM" badge this page
          used to carry let the authored playbooks and the (then absent) measured data share
          one reputation. */}
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <div className="flex flex-wrap items-center gap-2">
            {loading ? (
              <PendingDataBadge api="SSM list_documents · list_commands" />
            ) : measuredCount === 0 ? (
              <MockDataBadge
                integration={`No Systems Manager read was measured (0 of ${ssmSources.length}). ${
                  catalog.note || 'Check credentials and ssm:ListDocuments / ssm:ListCommands.'
                }`}
              />
            ) : (
              <LiveDataBadge
                source={`Systems Manager ${measuredCount}/${ssmSources.length}`}
                live={measuredCount > 0}
                detail={
                  measuredCount === ssmSources.length
                    ? 'Both Systems Manager reads were measured: the document catalogue (ssm:ListDocuments) and Run Command history (ssm:ListCommands).'
                    : `Measured ${measuredCount} of ${ssmSources.length} Systems Manager reads. Not measured: ${unmeasured.join(', ')}.`
                }
              />
            )}
            <MockDataBadge integration="The authored step-based playbook library below is illustrative. AVA stores no playbook registry and exposes no execution route, so its severities, efforts and usage counts are authored figures." />
          </div>
          <p className="text-xs text-slate-500 mt-1.5 max-w-3xl">
            Remediation procedures that exist in this account (Systems Manager documents) and
            the ones that have actually run (Run Command history, last {HISTORY_DAYS} days),
            followed by an authored step-based library.
          </p>
        </div>
      </div>

      {/* KPI row — every tile is a measured Systems Manager reading or an em-dash. */}
      <div className="grid grid-cols-2 lg:grid-cols-5 gap-4">
        {loading ? (
          <><KpiSkeleton /><KpiSkeleton /><KpiSkeleton /><KpiSkeleton /><KpiSkeleton /></>
        ) : (
          <>
            {/* EXISTS. The server stops at 250 and says so, so this is a floor, not a count. */}
            <StatCard
              label="SSM Documents"
              value={
                catalogMeasured
                  ? <span className="inline-flex items-baseline gap-1.5">
                      <span>{truncation.truncated ? '≥' : ''}{catalog.total}</span>
                      <FloorCountBadge truncated={truncation.truncated} scanned={truncation.scanned} noun="documents" />
                    </span>
                  : UNMEASURED
              }
              variant={catalogMeasured && catalog.total > 0 ? 'default' : 'muted'}
              sub={
                !catalogMeasured
                  ? `Not measured — ${catalog.note || 'ssm:ListDocuments did not answer'}`
                  : catalog.total > 0
                    ? `${catalog.commandCount} Command · ${catalog.automationCount} Automation`
                    : 'Measured zero — no Command or Automation document in this region'
              }
              icon={<Icon name="document-text" className="w-4 h-4 text-slate-400" strokeWidth={2} />}
            />
            {/* EXECUTED. Run Command history is paginated to exhaustion server-side, so this
                total is a real total for the window — not a page. */}
            <StatCard
              label={`Executions (${HISTORY_DAYS}d)`}
              value={history.measured ? commandStats.total : UNMEASURED}
              variant={history.measured && commandStats.total > 0 ? 'default' : 'muted'}
              sub={
                !history.measured
                  ? `Not measured — ${history.note || 'ssm:ListCommands did not answer'}`
                  : commandStats.total > 0
                    ? `${commandStats.distinctDocuments} document${commandStats.distinctDocuments === 1 ? '' : 's'} invoked · ${commandStats.targets} target${commandStats.targets === 1 ? '' : 's'}`
                    : 'Measured zero — nothing ran Run Command in this window'
              }
              icon={<Icon name="play-circle" className="w-4 h-4 text-slate-400" strokeWidth={2} />}
            />
            {/* null is "no denominator", not 0%. */}
            <StatCard
              label="Success Rate"
              value={commandStats.successPct === null ? UNMEASURED : `${commandStats.successPct}%`}
              variant={
                commandStats.successPct === null ? 'muted'
                  : commandStats.successPct >= 95 ? 'success'
                    : commandStats.successPct >= 80 ? 'warning' : 'danger'
              }
              sub={
                commandStats.successPct === null
                  ? history.measured
                    ? commandStats.total > 0
                      ? 'No denominator — no execution has resolved yet'
                      : 'No denominator — nothing ran in this window'
                    : 'Not measured — Run Command history did not answer'
                  : `${commandStats.success} succeeded / ${commandStats.terminal} resolved${commandStats.failed > 0 ? ` · ${commandStats.failed} failed` : ''}${commandStats.unresolved > 0 ? ` · ${commandStats.unresolved} excluded (unresolved)` : ''}`
              }
              icon={<Icon name="check-circle" className="w-4 h-4 text-slate-400" strokeWidth={2} />}
            />
            {/* Muted on purpose: an unexecuted document is not an incident, but it is also
                not a tested procedure, so it never goes green. */}
            <StatCard
              label={`Never Executed (${HISTORY_DAYS}d)`}
              value={coverage ? coverage.neverExecuted : UNMEASURED}
              variant="muted"
              sub={
                coverage
                  ? `${coverage.executed} of ${coverage.population} listed documents have a Run Command record${
                      truncation.truncated ? ' — over the listed page only, not the whole catalogue' : ''
                    }`
                  : 'Not measured — needs both the document catalogue and Run Command history'
              }
              icon={<Icon name="no-symbol" className="w-4 h-4 text-slate-400" strokeWidth={2} />}
            />
            {/* Counted, not measured. Muted so it cannot be mistaken for an AWS count
                sitting beside four that are. */}
            <StatCard
              label="Authored Playbooks"
              value={AUTHORED_PLAYBOOKS.length}
              variant="muted"
              sub="Illustrative — AVA stores no playbook registry"
              icon={<Icon name="beaker" className="w-4 h-4 text-slate-400" strokeWidth={2} />}
            />
          </>
        )}
      </div>

      {/* ───────────────── MEASURED: remediation executions ───────────────── */}
      <section className="space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <Icon name="play-circle" className="w-4 h-4 text-slate-500" strokeWidth={2} />
            <h3 className="text-sm font-semibold text-slate-900">
              Remediation Executions — Run Command, last {HISTORY_DAYS} days
            </h3>
            {history.loading
              ? <PendingDataBadge api="SSM list_commands" />
              : history.measured
                ? <LiveDataBadge source="SSM list_commands" detail={history.note || 'Paginated to exhaustion over the window — this is a total, not a page.'} live={history.measured} />
                : <MockDataBadge integration={history.note || 'Connect Systems Manager (ssm:ListCommands)'} />}
          </div>
          {history.measured && commandStats.total > 0 && (
            <div className="flex items-center gap-2">
              <select
                aria-label="Filter executions by outcome"
                value={execStatus}
                onChange={e => setExecStatus(e.target.value as typeof execStatus)}
                className="px-3 py-1.5 text-xs border border-slate-200 rounded-lg"
              >
                <option value="all">All outcomes</option>
                <option value="resolved">Succeeded</option>
                <option value="failed">Failed / timed out</option>
                <option value="unresolved">Unresolved</option>
              </select>
              <span className="text-xs text-slate-500">
                {filteredCommands.length} of {commandStats.total}
              </span>
            </div>
          )}
        </div>

        {history.loading ? (
          <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 shadow-sm px-4 py-10 text-center text-xs text-slate-400">
            Reading Run Command history…
          </div>
        ) : commandStats.total === 0 ? (
          <MeasuredEmpty
            measured={history.measured}
            icon={history.measured ? 'no-symbol' : 'exclamation-triangle'}
            measuredCopy={`No Run Command execution in the last ${HISTORY_DAYS} days. This is a measured zero from a store that answered — the normal state for an account that does not run remediation documents, not evidence that remediation failed.`}
            failedCopy="Run Command history could not be read, so the execution record for this window is UNKNOWN — not zero."
            note={history.note}
          />
        ) : (
          <>
            {/* Executions per day by outcome. Buckets from `requested_at`, split from
                `status` — both measured fields, nothing derived. */}
            <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 shadow-sm p-4">
              <div className="text-xs font-semibold text-slate-700 mb-2">
                Executions per day by outcome
              </div>
              <ResponsiveContainer width="100%" height={180}>
                <BarChart data={daily.series} margin={{ top: 4, right: 8, left: -20, bottom: 0 }}>
                  <CartesianGrid strokeDasharray="3 3" stroke="#e2e8f0" vertical={false} />
                  <XAxis dataKey="day" tick={{ fontSize: 10, fill: '#64748b' }} axisLine={false} tickLine={false} />
                  <YAxis allowDecimals={false} tick={{ fontSize: 10, fill: '#64748b' }} axisLine={false} tickLine={false} />
                  <Tooltip contentStyle={{ fontSize: 11, borderRadius: 8, border: '1px solid #e2e8f0' }} />
                  <Legend wrapperStyle={{ fontSize: 10 }} />
                  <Bar dataKey="Succeeded" stackId="o" fill="#10b981" radius={[0, 0, 0, 0]} />
                  <Bar dataKey="Failed" stackId="o" fill="#f43f5e" radius={[0, 0, 0, 0]} />
                  <Bar dataKey="Unresolved" stackId="o" fill="#94a3b8" radius={[3, 3, 0, 0]} />
                </BarChart>
              </ResponsiveContainer>
              {daily.undated > 0 && (
                <div className="text-[11px] text-slate-500 mt-1">
                  {daily.undated} execution{daily.undated === 1 ? '' : 's'} carried no usable
                  request time and are not in this chart, though they are counted in the tiles
                  and the table.
                </div>
              )}
            </div>

            <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 shadow-sm overflow-hidden">
              <div className="overflow-x-auto">
                <table className="w-full text-xs">
                  <thead className="bg-slate-50 border-b border-slate-200">
                    <tr>
                      <th className="text-left py-2.5 px-4 font-semibold text-slate-700">Document</th>
                      <th className="text-left py-2.5 px-4 font-semibold text-slate-700">Status</th>
                      <th className="text-right py-2.5 px-4 font-semibold text-slate-700">Targets</th>
                      <th className="text-right py-2.5 px-4 font-semibold text-slate-700">Errors</th>
                      <th className="text-left py-2.5 px-4 font-semibold text-slate-700">Requested</th>
                      <th className="text-left py-2.5 px-4 font-semibold text-slate-700">Comment</th>
                      <th className="text-left py-2.5 px-4 font-semibold text-slate-700">Command ID</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100">
                    {filteredCommands.length === 0 && (
                      <tr>
                        <td colSpan={7} className="py-8 px-4 text-center text-slate-500">
                          No execution in this window matches that outcome filter.{' '}
                          {commandStats.total} execution{commandStats.total === 1 ? '' : 's'} were measured.
                        </td>
                      </tr>
                    )}
                    {filteredCommands.slice(0, 100).map(cmd => (
                      <tr key={cmd.command_id} className="hover:bg-slate-50/50">
                        <td className="py-2.5 px-4 font-medium text-slate-900 max-w-[280px] truncate" title={cmd.document_name}>
                          {cmd.document_name || UNMEASURED}
                        </td>
                        <td className="py-2.5 px-4">
                          <span className={`px-1.5 py-0.5 rounded text-[10px] font-semibold ${commandStatusClass(cmd.status)}`}>
                            {cmd.status || 'Unknown'}
                          </span>
                        </td>
                        <td className="py-2.5 px-4 text-right tabular-nums text-slate-700">{cmd.targets_count}</td>
                        <td className={`py-2.5 px-4 text-right tabular-nums ${cmd.error_count ? 'text-rose-600 font-medium' : 'text-slate-400'}`}>
                          {cmd.error_count ?? UNMEASURED}
                        </td>
                        <td className="py-2.5 px-4 text-slate-500 whitespace-nowrap">{formatDateTime(cmd.requested_at)}</td>
                        <td className="py-2.5 px-4 text-slate-500 max-w-[200px] truncate" title={cmd.comment ?? undefined}>
                          {cmd.comment || UNMEASURED}
                        </td>
                        <td className="py-2.5 px-4 font-mono text-[10px] text-slate-400">{cmd.command_id}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              <div className="px-4 py-2 border-t border-slate-100 text-[11px] text-slate-500">
                {filteredCommands.length > 100
                  ? `Showing the 100 most recent of ${filteredCommands.length} matching executions.`
                  : `Showing all ${filteredCommands.length} matching execution${filteredCommands.length === 1 ? '' : 's'}.`}{' '}
                There is no duration column: ssm:ListCommands does not return a completion
                time, so elapsed time would have to be invented.
              </div>
            </div>
          </>
        )}
      </section>

      {/* ───────────────── MEASURED: document catalogue ───────────────── */}
      <section className="space-y-3 border-t border-slate-200 pt-6">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <Icon name="document-text" className="w-4 h-4 text-slate-500" strokeWidth={2} />
            <h3 className="text-sm font-semibold text-slate-900">
              Systems Manager Document Catalogue
            </h3>
            {catalog.loading
              ? <PendingDataBadge api="SSM list_documents" />
              : catalogMeasured
                ? <LiveDataBadge source="SSM list_documents" detail={catalog.note || 'ssm:ListDocuments, Self + Amazon owned, Command and Automation types.'} live={catalogMeasured} />
                : <MockDataBadge integration={catalog.note || 'Connect Systems Manager (ssm:ListDocuments)'} />}
            {catalogMeasured && (
              <FloorCountBadge truncated={truncation.truncated} scanned={truncation.scanned} noun="documents" />
            )}
          </div>
          {catalogMeasured && catalog.total > 0 && (
            <div className="flex items-center gap-2">
              <input
                type="text"
                placeholder="Search documents…"
                value={docSearch}
                onChange={e => setDocSearch(e.target.value)}
                className="px-3 py-1.5 text-xs border border-slate-200 rounded-lg w-44 focus:outline-none focus:ring-2 focus:ring-indigo-500/20"
              />
              <select
                aria-label="Filter documents by type"
                value={docType}
                onChange={e => setDocType(e.target.value as typeof docType)}
                className="px-3 py-1.5 text-xs border border-slate-200 rounded-lg"
              >
                <option value="all">All types</option>
                <option value="Command">Command</option>
                <option value="Automation">Automation</option>
              </select>
              <span className="text-xs text-slate-500">
                {filteredDocs.length} of {catalog.total} listed
              </span>
            </div>
          )}
        </div>

        {/* The server's own words about the page it returned, verbatim. A first-page sample
            presented as a complete count is the defect this surfaces. `basis` says whether
            the bound came from the response's `truncated` field or from a regex over its
            note, because those are not equally trustworthy and a reader deserves to know
            which one is talking. */}
        {catalogMeasured && truncation.truncated && (
          <div className="flex items-start gap-2 rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-[11px] text-amber-800">
            <Icon name="exclamation-triangle" className="w-4 h-4 flex-shrink-0 mt-0.5 text-amber-500" strokeWidth={2} />
            <div>
              <span className="font-medium">
                This is the first page of the catalogue, not the whole catalogue.
              </span>{' '}
              The {catalog.commandCount} Command / {catalog.automationCount} Automation split
              and the “never executed” tile describe these {catalog.total} documents only. The
              account may hold more.
              <div className="mt-1 font-mono opacity-80">Server note: {catalog.note}</div>
              {truncation.basis === 'prose' && (
                <div
                  className="mt-1 opacity-80"
                  title="This backend container does not publish `truncated` on /operations/ssm/runbooks, so the bound above was inferred from the note text and the document count. Inferred, not reported."
                >
                  Inferred from the server note — this backend does not report a truncation flag.
                </div>
              )}
            </div>
          </div>
        )}

        {catalog.loading ? (
          <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 shadow-sm px-4 py-10 text-center text-xs text-slate-400">
            Reading the Systems Manager document catalogue…
          </div>
        ) : catalog.total === 0 ? (
          <MeasuredEmpty
            measured={catalogMeasured}
            icon={catalogMeasured ? 'no-symbol' : 'exclamation-triangle'}
            measuredCopy="No Command or Automation document exists in the governed region. This is a measured zero — a fact about the region, not a failure and not an achievement."
            failedCopy="The document catalogue could not be read, so whether any remediation document exists here is UNKNOWN — not zero."
            note={catalog.note}
          />
        ) : (
          <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 shadow-sm overflow-hidden">
            <div className="overflow-x-auto">
              <table className="w-full text-xs">
                <thead className="bg-slate-50 border-b border-slate-200">
                  <tr>
                    <th className="text-left py-2.5 px-4 font-semibold text-slate-700">Document</th>
                    <th className="text-left py-2.5 px-4 font-semibold text-slate-700">Type</th>
                    <th className="text-left py-2.5 px-4 font-semibold text-slate-700">Format</th>
                    <th className="text-left py-2.5 px-4 font-semibold text-slate-700">Owner</th>
                    <th className="text-left py-2.5 px-4 font-semibold text-slate-700">Platforms</th>
                    <th className="text-left py-2.5 px-4 font-semibold text-slate-700">Default Ver.</th>
                    <th className="text-left py-2.5 px-4 font-semibold text-slate-700">
                      Executions ({HISTORY_DAYS}d)
                    </th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {filteredDocs.length === 0 && (
                    <tr>
                      <td colSpan={7} className="py-8 px-4 text-center text-slate-500">
                        No listed document matches {docSearch ? `“${docSearch}”` : 'this filter'}.
                        {truncation.truncated && ' It may exist beyond the first page the server returned.'}
                      </td>
                    </tr>
                  )}
                  {filteredDocs.slice(0, 100).map(doc => {
                    const exec = executionIndex.get(doc.name) ?? null;
                    return (
                      <tr
                        key={doc.name}
                        onClick={() => setSelectedDoc(doc)}
                        className="hover:bg-slate-50/50 cursor-pointer"
                      >
                        <td className="py-2.5 px-4 font-medium text-slate-900 max-w-[300px] truncate" title={doc.name}>
                          {doc.name}
                        </td>
                        <td className="py-2.5 px-4">
                          <span className={`px-1.5 py-0.5 rounded text-[10px] font-medium ${DOC_TYPE_STYLE[doc.document_type] ?? 'bg-slate-100 text-slate-600'}`}>
                            {doc.document_type || UNMEASURED}
                          </span>
                        </td>
                        <td className="py-2.5 px-4 text-slate-500">{doc.document_format || UNMEASURED}</td>
                        <td className="py-2.5 px-4 font-mono text-[10px] text-slate-500">{doc.owner || UNMEASURED}</td>
                        <td className="py-2.5 px-4 text-slate-500">
                          {doc.platform_types.length > 0 ? doc.platform_types.join(', ') : UNMEASURED}
                        </td>
                        <td className="py-2.5 px-4 text-slate-500">{doc.default_version || UNMEASURED}</td>
                        <td className="py-2.5 px-4">
                          {!history.measured ? (
                            <span className="text-slate-400" title="Run Command history did not answer, so this is unknown rather than zero">
                              {UNMEASURED}
                            </span>
                          ) : exec ? (
                            <span className="text-slate-700">
                              {exec.count}
                              <span className="text-slate-400"> · last {exec.lastStatus ?? UNMEASURED}</span>
                            </span>
                          ) : (
                            <span className="text-slate-400">Never executed</span>
                          )}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
            <div className="px-4 py-2 border-t border-slate-100 text-[11px] text-slate-500">
              {filteredDocs.length > 100
                ? `Showing 100 of ${filteredDocs.length} matching documents.`
                : `Showing all ${filteredDocs.length} matching document${filteredDocs.length === 1 ? '' : 's'}.`}{' '}
              No severity, owning team, SLA or approval column: ssm:ListDocuments returns none
              of those, so this table does not show them.
            </div>
          </div>
        )}
      </section>

      {/* ───────────────── ILLUSTRATIVE: authored playbooks ───────────────── */}
      <section className="space-y-4 border-t border-slate-200 pt-6">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="flex items-center gap-2">
            <div className="w-8 h-8 rounded-lg bg-amber-50 border border-dashed border-amber-300 flex items-center justify-center">
              <Icon name="beaker" className="w-4 h-4 text-amber-500" strokeWidth={2} />
            </div>
            <div>
              <h3 className="text-sm font-semibold text-slate-900">Authored Remediation Playbooks</h3>
              <p className="text-[11px] text-slate-500 max-w-2xl">
                Step-based procedures with a severity, an effort estimate, owners and a
                rollback — the structure a Systems Manager document has no field for. Authored
                content: not stored in AWS, not executable from here, and their effort and
                usage figures are not measurements.
              </p>
            </div>
          </div>
          <div className="flex items-center gap-2">
            <MockDataBadge integration="No playbook store exists. Wire a playbook/ITSM store, or keep Systems Manager documents as the source of record." />
            <input
              type="text"
              placeholder="Search playbooks…"
              value={playbookSearch}
              onChange={e => setPlaybookSearch(e.target.value)}
              className="px-3 py-1.5 text-xs border border-slate-200 rounded-lg w-44 focus:outline-none focus:ring-2 focus:ring-indigo-500/20"
            />
            <select
              aria-label="Filter authored playbooks by severity"
              value={severityFilter}
              onChange={e => setSeverityFilter(e.target.value as Severity)}
              className="px-3 py-1.5 text-xs border border-slate-200 rounded-lg"
            >
              <option value="all">All severities</option>
              <option value="critical">Critical</option>
              <option value="high">High</option>
              <option value="medium">Medium</option>
              <option value="low">Low</option>
            </select>
          </div>
        </div>

        {filteredPlaybooks.length === 0 ? (
          <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 shadow-sm px-4 py-10 text-center">
            <Icon name="magnifying-glass" className="w-7 h-7 mx-auto mb-2 text-slate-300" strokeWidth={1.5} />
            <div className="text-xs text-slate-500">
              No authored playbook matches {playbookSearch ? `“${playbookSearch}”` : 'this filter'}.
            </div>
            <div className="text-[11px] text-slate-400 mt-1">
              {AUTHORED_PLAYBOOKS.length} illustrative playbooks exist in this library.
              Measured Systems Manager documents are listed above.
            </div>
          </div>
        ) : (
          <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4">
            {filteredPlaybooks.map(playbook => (
              <PlaybookCard
                key={playbook.id}
                playbook={playbook}
                onSelect={() => setSelectedPlaybook(playbook)}
              />
            ))}
          </div>
        )}
      </section>

      {/* Measured document detail */}
      <Drawer
        open={selectedDoc !== null}
        onClose={() => setSelectedDoc(null)}
        title={selectedDoc?.name || 'Systems Manager document'}
        subtitle={selectedDoc ? `${selectedDoc.document_type} document · ssm:ListDocuments` : undefined}
        width="lg"
      >
        {selectedDoc && (
          <DocumentDetail doc={selectedDoc} exec={executionIndex.get(selectedDoc.name) ?? null} catalogLive={catalogMeasured} />
        )}
      </Drawer>

      {/* Authored playbook detail */}
      <Drawer
        open={selectedPlaybook !== null}
        onClose={() => setSelectedPlaybook(null)}
        title={selectedPlaybook?.name || 'Playbook details'}
        subtitle={
          selectedPlaybook
            ? `${selectedPlaybook.steps.length} steps · ${selectedPlaybook.estimatedEffort}h estimated (authored)`
            : undefined
        }
        width="xl"
      >
        {selectedPlaybook && (
          <PlaybookDetail
            playbook={selectedPlaybook}
            ssmExec={executionIndex.get(selectedPlaybook.name) ?? null}
            historyMeasured={history.measured}
            historyNote={history.note}
          />
        )}
      </Drawer>
    </div>
  );
}
