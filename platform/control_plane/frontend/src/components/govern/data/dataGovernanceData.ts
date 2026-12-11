/**
 * Shared data for Data Governance module
 *
 * Mock data for FSI-grade AI data governance demonstration.
 * In production, this would integrate with:
 * - AWS Glue Data Catalog
 * - AWS Lake Formation
 * - Amazon Macie
 * - SageMaker Catalog / OpenLineage
 */

export const tooltipStyle = {
  background: '#1e293b',
  border: '1px solid #334155',
  color: '#f1f5f9',
  fontSize: '11px',
  borderRadius: '6px',
};

// ── Data Governance Maturity Self-Assessment ──
export const MATURITY_QUESTIONS = [
  {
    dimension: 'Data Quality',
    question: 'How do you manage data quality for AI workloads?',
    options: [
      { label: 'No formal quality checks', score: 1, level: 'Initial' },
      { label: 'Manual spot checks on key datasets', score: 2, level: 'Developing' },
      { label: 'Automated rules on most AI-feeding datasets', score: 3, level: 'Defined' },
      { label: 'Continuous monitoring with anomaly detection and auto-remediation', score: 4, level: 'Optimizing' },
    ]
  },
  {
    dimension: 'Data Lineage',
    question: 'Can you trace data from source to AI model inference?',
    options: [
      { label: 'No lineage tracking', score: 1, level: 'Initial' },
      { label: 'Documented for some datasets manually', score: 2, level: 'Developing' },
      { label: 'Automated lineage for most AI pipelines', score: 3, level: 'Defined' },
      { label: 'Full end-to-end lineage with impact analysis', score: 4, level: 'Optimizing' },
    ]
  },
  {
    dimension: 'Data Classification',
    question: 'How is sensitive data identified and classified?',
    options: [
      { label: 'No classification scheme', score: 1, level: 'Initial' },
      { label: 'Basic labels (public/internal/confidential)', score: 2, level: 'Developing' },
      { label: 'Multi-level classification with PII/PHI/PCI detection', score: 3, level: 'Defined' },
      { label: 'Automated classification with policy enforcement and audit', score: 4, level: 'Optimizing' },
    ]
  },
  {
    dimension: 'Access Control',
    question: 'How do you control who and what can access AI training/inference data?',
    options: [
      { label: 'Broad IAM policies, no fine-grained control', score: 1, level: 'Initial' },
      { label: 'Role-based access, some dataset-level controls', score: 2, level: 'Developing' },
      { label: 'Column/row-level security, Lake Formation policies', score: 3, level: 'Defined' },
      { label: 'Zero-trust with purpose-based access, full audit trail', score: 4, level: 'Optimizing' },
    ]
  },
  {
    dimension: 'Data Ownership',
    question: 'Are data domains owned with clear accountability?',
    options: [
      { label: 'No formal ownership or stewardship', score: 1, level: 'Initial' },
      { label: 'Some domains have informal owners', score: 2, level: 'Developing' },
      { label: 'All domains have stewards with defined SLAs', score: 3, level: 'Defined' },
      { label: 'Data products with published contracts, SLOs, and consumers', score: 4, level: 'Optimizing' },
    ]
  },
  {
    dimension: 'Regulatory Compliance',
    question: 'How do you ensure data handling meets regulatory requirements?',
    options: [
      { label: 'Reactive — address issues when found in audits', score: 1, level: 'Initial' },
      { label: 'Checklist-based compliance for major regulations', score: 2, level: 'Developing' },
      { label: 'Framework-aligned with continuous monitoring', score: 3, level: 'Defined' },
      { label: 'Automated compliance with evidence generation and gap remediation', score: 4, level: 'Optimizing' },
    ]
  },
  {
    dimension: 'AI-Specific Governance',
    question: 'Do you have AI-specific data governance controls?',
    options: [
      { label: 'No AI-specific data controls', score: 1, level: 'Initial' },
      { label: 'Basic guardrails (PII filtering) on some models', score: 2, level: 'Developing' },
      { label: 'Guardrails + grounding checks + drift monitoring on all models', score: 3, level: 'Defined' },
      { label: 'Full AI data lifecycle governance with hallucination detection, bias monitoring, and continuous evaluation', score: 4, level: 'Optimizing' },
    ]
  },
];

export const MATURITY_LEVELS = [
  { level: 'Initial', range: [1, 1.5] as [number, number], color: '#ef4444', desc: 'Ad-hoc, no formal processes. High risk of data issues affecting AI outputs.', actions: ['Establish data classification scheme', 'Assign data owners for AI-feeding datasets', 'Enable basic PII detection guardrails'] },
  { level: 'Developing', range: [1.5, 2.5] as [number, number], color: '#f59e0b', desc: 'Some processes exist but inconsistent. Gaps in coverage and automation.', actions: ['Deploy automated data quality rules', 'Implement access controls (Lake Formation)', 'Document data lineage for critical use cases'] },
  { level: 'Defined', range: [2.5, 3.5] as [number, number], color: '#3b82f6', desc: 'Structured governance with good coverage. Most AI workloads governed.', actions: ['Add continuous monitoring and alerting', 'Implement framework alignment (9 frameworks)', 'Automate compliance evidence generation'] },
  { level: 'Optimizing', range: [3.5, 4] as [number, number], color: '#10b981', desc: 'Continuous improvement, full automation, proactive governance.', actions: ['Enable predictive data quality (anomaly detection)', 'Implement data mesh / data products', 'Achieve certification (ISO 42001)'] },
];

// ── Data Domains ──
export const DATA_DOMAINS = [
  {
    id: 'lending',
    name: 'Consumer Lending',
    steward: 'J. Martinez',
    stewardTitle: 'VP Credit Risk',
    datasets: 12,
    models: 2,
    freshnessSLA: 'Daily',
    qualityScore: 94,
    accessPolicy: 'Lake Formation',
    classification: 'Restricted',
    useCases: ['UC-001 Loan Underwriting'],
    color: '#3b82f6',
    dataProducts: [
      { name: 'Loan Application Dataset', records: '2.8M', freshness: '< 24h', quality: 96, consumers: ['Nova Pro (UC-001)', 'Fair Lending Analysis'] },
      { name: 'Credit Bureau Scores', records: '1.2M', freshness: '< 24h', quality: 99, consumers: ['Nova Pro (UC-001)', 'Credit Scoring Model'] },
      { name: 'Adverse Action History', records: '45K', freshness: '< 48h', quality: 92, consumers: ['ECOA Reporting', 'Bias Monitoring'] },
    ]
  },
  {
    id: 'insurance',
    name: 'Insurance Operations',
    steward: 'Unassigned',
    stewardTitle: 'Needs Assignment',
    datasets: 8,
    models: 1,
    freshnessSLA: 'Daily',
    qualityScore: 88,
    accessPolicy: 'Lake Formation',
    classification: 'Highly Restricted',
    useCases: ['UC-002 Claims Processing'],
    color: '#10b981',
    dataProducts: [
      { name: 'Claims Dataset', records: '1.5M', freshness: '< 24h', quality: 91, consumers: ['Claude 3.7 (UC-002)'] },
      { name: 'Policy Holder Records', records: '800K', freshness: '< 48h', quality: 85, consumers: ['Underwriting Model'] },
    ]
  },
  {
    id: 'fraud',
    name: 'Fraud & BSA/AML',
    steward: 'BSA Officer',
    stewardTitle: 'VP Fraud Prevention',
    datasets: 15,
    models: 1,
    freshnessSLA: 'Near Real-Time',
    qualityScore: 96,
    accessPolicy: 'Lake Formation + Row-Level',
    classification: 'Restricted',
    useCases: ['UC-003 BSA/AML Monitoring'],
    color: '#ef4444',
    dataProducts: [
      { name: 'Transaction Stream', records: '89M', freshness: '< 5 min', quality: 98, consumers: ['Nova Pro (UC-003)', 'Pattern Detection'] },
      { name: 'SAR Filing History', records: '2.1K', freshness: '< 24h', quality: 99, consumers: ['SAR Generation', 'Regulatory Reporting'] },
      { name: 'OFAC Watchlist', records: '12K', freshness: '< 1h', quality: 100, consumers: ['Real-time Screening'] },
    ]
  },
  {
    id: 'contact',
    name: 'Contact Center',
    steward: 'Unassigned',
    stewardTitle: 'Needs Assignment',
    datasets: 6,
    models: 1,
    freshnessSLA: 'Real-Time',
    qualityScore: 82,
    accessPolicy: 'IAM (needs migration)',
    classification: 'Confidential',
    useCases: ['UC-004 Customer Chatbot'],
    color: '#f97316',
    dataProducts: [
      { name: 'Call Transcripts', records: '450K', freshness: 'Real-time', quality: 85, consumers: ['Contact Lens', 'Q in Connect'] },
      { name: 'Customer Interaction History', records: '2.1M', freshness: '< 24h', quality: 80, consumers: ['Agent Assist'] },
    ]
  },
  {
    id: 'wealth',
    name: 'Wealth Management',
    steward: 'Unassigned',
    stewardTitle: 'Needs Assignment',
    datasets: 5,
    models: 1,
    freshnessSLA: 'Daily',
    qualityScore: 90,
    accessPolicy: 'IAM (needs migration)',
    classification: 'Restricted',
    useCases: ['UC-005 Wealth Suitability'],
    color: '#f59e0b',
    dataProducts: [
      { name: 'Client Portfolio Data', records: '620K', freshness: '< 24h', quality: 92, consumers: ['Claude 3.7 (UC-005)'] },
      { name: 'Market Data Feed', records: 'Streaming', freshness: 'Real-time', quality: 95, consumers: ['Suitability Engine'] },
    ]
  },
  {
    id: 'regulatory',
    name: 'Regulatory & Compliance',
    steward: 'CCO',
    stewardTitle: 'Chief Compliance Officer',
    datasets: 10,
    models: 0,
    freshnessSLA: '30 Days',
    qualityScore: 75,
    accessPolicy: 'Lake Formation',
    classification: 'Internal',
    useCases: ['Regulatory Q&A Agent', 'Compliance Gap Agent'],
    color: '#8b5cf6',
    dataProducts: [
      { name: 'Regulatory Knowledge Base', records: '8.5K docs', freshness: '45 days (STALE)', quality: 70, consumers: ['Regulatory Q&A Agent (RAG)'] },
      { name: 'Framework Requirements', records: '230 objectives', freshness: '< 30 days', quality: 95, consumers: ['Compliance Gap Agent'] },
    ]
  },
];

// ── Data Quality Rules ──
export const QUALITY_RULES = [
  { dataset: 'Loan Applications', rule: 'Completeness', field: 'credit_score', threshold: '>99%', actual: '99.2%', status: 'pass' as const, lastRun: '2h ago' },
  { dataset: 'Loan Applications', rule: 'Validity', field: 'loan_amount', threshold: '>0 AND <10M', actual: '100%', status: 'pass' as const, lastRun: '2h ago' },
  { dataset: 'Loan Applications', rule: 'Uniqueness', field: 'application_id', threshold: '100%', actual: '100%', status: 'pass' as const, lastRun: '2h ago' },
  { dataset: 'Claims Data', rule: 'Completeness', field: 'claim_type', threshold: '>98%', actual: '97.1%', status: 'fail' as const, lastRun: '4h ago' },
  { dataset: 'Claims Data', rule: 'Uniqueness', field: 'claim_id', threshold: '100%', actual: '99.2%', status: 'fail' as const, lastRun: '4h ago' },
  { dataset: 'Transaction Stream', rule: 'Timeliness', field: 'event_timestamp', threshold: '<5 min lag', actual: '2.3 min', status: 'pass' as const, lastRun: '1 min ago' },
  { dataset: 'Transaction Stream', rule: 'Completeness', field: 'amount', threshold: '>99.9%', actual: '99.98%', status: 'pass' as const, lastRun: '1 min ago' },
  { dataset: 'Customer Interactions', rule: 'Completeness', field: 'customer_id', threshold: '>95%', actual: '92.4%', status: 'fail' as const, lastRun: '6h ago' },
  { dataset: 'Regulatory KB', rule: 'Freshness', field: 'last_updated', threshold: '<30 days', actual: '45 days', status: 'fail' as const, lastRun: '24h ago' },
  { dataset: 'Credit Bureau', rule: 'Accuracy', field: 'score_range', threshold: '300-850', actual: '100%', status: 'pass' as const, lastRun: '12h ago' },
  { dataset: 'OFAC Watchlist', rule: 'Freshness', field: 'list_version', threshold: '<24h', actual: '< 1h', status: 'pass' as const, lastRun: '45 min ago' },
  { dataset: 'Portfolio Data', rule: 'Completeness', field: 'risk_profile', threshold: '>95%', actual: '96.8%', status: 'pass' as const, lastRun: '8h ago' },
];

// ── AI Datasets Catalog ──
export const AI_DATASETS = [
  { name: 'Loan Application Dataset', domain: 'Consumer Lending', records: '2.8M', format: 'Parquet', storage: 'S3 (us-east-1)', sensitivity: 'Restricted', classification: 'PII (SSN, DOB, income)', consumers: ['Nova Pro (UC-001)', 'Fair Lending Analysis', 'Regression Testing'], lineage: 'Core Banking → Glue ETL → S3 → Guardrails → Bedrock', freshness: '< 24h', quality: 96, cataloged: true, awsCatalog: 'SageMaker Catalog', tags: ['lending', 'pii', 'production'] },
  { name: 'Credit Bureau Scores', domain: 'Consumer Lending', records: '1.2M', format: 'Parquet', storage: 'S3 (us-east-1)', sensitivity: 'Restricted', classification: 'PII (credit score, SSN ref)', consumers: ['Nova Pro (UC-001)', 'Credit Scoring Model'], lineage: 'Experian/Equifax → SFTP → S3 → Glue → Bedrock', freshness: '< 24h', quality: 99, cataloged: true, awsCatalog: 'SageMaker Catalog', tags: ['lending', 'third-party', 'production'] },
  { name: 'Claims Dataset', domain: 'Insurance Operations', records: '1.5M', format: 'Parquet', storage: 'S3 (us-east-1)', sensitivity: 'Highly Restricted', classification: 'PHI (diagnosis, medication)', consumers: ['Claude 3.7 (UC-002)'], lineage: 'Claims System → API → Glue → Comprehend Medical → S3 → Bedrock', freshness: '< 24h', quality: 91, cataloged: true, awsCatalog: 'SageMaker Catalog', tags: ['insurance', 'phi', 'hipaa', 'production'] },
  { name: 'Transaction Stream', domain: 'Fraud & BSA/AML', records: '89M/mo', format: 'JSON (streaming)', storage: 'Kinesis → S3', sensitivity: 'Restricted', classification: 'PCI (card numbers, account)', consumers: ['Nova Pro (UC-003)', 'Pattern Detection', 'OFAC Screening'], lineage: 'Core Banking + Card Network → Kinesis → Lambda → S3 → Bedrock', freshness: '< 5 min', quality: 98, cataloged: true, awsCatalog: 'SageMaker Catalog', tags: ['fraud', 'pci', 'real-time', 'production'] },
  { name: 'OFAC Watchlist', domain: 'Fraud & BSA/AML', records: '12K', format: 'JSON', storage: 'S3 (us-east-1)', sensitivity: 'Internal', classification: 'Government regulatory', consumers: ['Real-time Screening', 'Nova Pro (UC-003)'], lineage: 'US Treasury → API → S3 → Glue → Bedrock', freshness: '< 1h', quality: 100, cataloged: true, awsCatalog: 'Glue Catalog', tags: ['fraud', 'regulatory', 'production'] },
  { name: 'Call Transcripts', domain: 'Contact Center', records: '450K/mo', format: 'JSON (streaming)', storage: 'S3 (us-east-1)', sensitivity: 'Confidential', classification: 'PII (names, account refs)', consumers: ['Contact Lens', 'Q in Connect', 'Agent Assist'], lineage: 'Connect → Contact Lens → S3 → Bedrock', freshness: 'Real-time', quality: 85, cataloged: false, awsCatalog: 'Not cataloged', tags: ['contact-center', 'pii', 'production'] },
  { name: 'Client Portfolio Data', domain: 'Wealth Management', records: '620K', format: 'Parquet', storage: 'S3 (us-east-1)', sensitivity: 'Restricted', classification: 'PII (financial holdings)', consumers: ['Claude 3.7 (UC-005)'], lineage: 'Wealth Platform → API → Glue → S3 → Bedrock', freshness: '< 24h', quality: 92, cataloged: false, awsCatalog: 'Not cataloged', tags: ['wealth', 'pii', 'production'] },
  { name: 'Regulatory Knowledge Base', domain: 'Regulatory', records: '8.5K docs', format: 'PDF/HTML → Chunks', storage: 'S3 → Bedrock KB', sensitivity: 'Internal', classification: 'Public regulatory docs', consumers: ['Regulatory Q&A Agent (RAG)'], lineage: 'Federal Register/OCC/CFPB → Scrape → S3 → Bedrock KB', freshness: '45 days (STALE)', quality: 70, cataloged: true, awsCatalog: 'Glue Catalog', tags: ['regulatory', 'rag', 'stale'] },
  { name: 'Synthetic Loan Dataset', domain: 'Testing', records: '500', format: 'CSV', storage: 'S3 (us-east-1)', sensitivity: 'Public', classification: 'No PII (synthetic)', consumers: ['Regression Testing', 'Fair Lending Analysis', 'Model Evaluation'], lineage: 'Generated (Kaggle schema) → S3', freshness: 'Static', quality: 100, cataloged: true, awsCatalog: 'Glue Catalog', tags: ['testing', 'synthetic', 'no-pii'] },
];

// ── Metadata Management for RAG ──
export const METADATA_SCHEMAS = [
  {
    id: 'regulatory-docs',
    name: 'Regulatory Documents',
    description: 'Metadata schema for regulatory knowledge base (RAG)',
    attributes: [
      { name: 'source_agency', type: 'string', required: true, filterable: true, examples: ['OCC', 'CFPB', 'Fed Reserve', 'NAIC'] },
      { name: 'document_type', type: 'enum', required: true, filterable: true, examples: ['Guidance', 'Rule', 'Bulletin', 'FAQ'] },
      { name: 'effective_date', type: 'date', required: true, filterable: true, examples: ['2024-01-15', '2025-06-01'] },
      { name: 'topic_tags', type: 'array[string]', required: false, filterable: true, examples: ['fair-lending', 'bsa-aml', 'model-risk'] },
      { name: 'jurisdiction', type: 'enum', required: true, filterable: true, examples: ['Federal', 'State', 'International'] },
      { name: 'supersedes', type: 'string', required: false, filterable: false, examples: ['SR-11-7', 'OCC-2000-16'] },
    ],
    ragFilters: [
      { name: 'By Agency', filter: 'source_agency equals "OCC"', description: 'Filter to OCC guidance only' },
      { name: 'Recent Rules', filter: 'effective_date >= 2024-01-01', description: 'Rules effective since 2024' },
      { name: 'BSA/AML Topic', filter: 'topic_tags contains "bsa-aml"', description: 'BSA/AML related documents' },
    ]
  },
  {
    id: 'loan-applications',
    name: 'Loan Applications',
    description: 'Metadata schema for lending AI use cases',
    attributes: [
      { name: 'loan_type', type: 'enum', required: true, filterable: true, examples: ['Mortgage', 'Auto', 'Personal', 'HELOC'] },
      { name: 'application_date', type: 'date', required: true, filterable: true, examples: ['2025-05-01'] },
      { name: 'risk_tier', type: 'enum', required: true, filterable: true, examples: ['Prime', 'Near-Prime', 'Subprime'] },
      { name: 'state', type: 'string', required: true, filterable: true, examples: ['CA', 'NY', 'TX', 'FL'] },
      { name: 'channel', type: 'enum', required: false, filterable: true, examples: ['Branch', 'Online', 'Mobile', 'Partner'] },
      { name: 'decision_status', type: 'enum', required: true, filterable: true, examples: ['Approved', 'Declined', 'Pending', 'Withdrawn'] },
    ],
    ragFilters: [
      { name: 'By Loan Type', filter: 'loan_type equals "Mortgage"', description: 'Mortgage applications only' },
      { name: 'High Risk', filter: 'risk_tier equals "Subprime"', description: 'Subprime tier applications' },
      { name: 'California', filter: 'state equals "CA"', description: 'California applications' },
    ]
  },
  {
    id: 'claims-data',
    name: 'Insurance Claims',
    description: 'Metadata schema for claims processing AI',
    attributes: [
      { name: 'claim_type', type: 'enum', required: true, filterable: true, examples: ['Auto', 'Property', 'Health', 'Life'] },
      { name: 'filed_date', type: 'date', required: true, filterable: true, examples: ['2025-05-15'] },
      { name: 'claim_amount', type: 'number', required: true, filterable: true, examples: ['5000', '25000', '100000'] },
      { name: 'status', type: 'enum', required: true, filterable: true, examples: ['Open', 'Under Review', 'Approved', 'Denied', 'Closed'] },
      { name: 'complexity_score', type: 'number', required: false, filterable: true, examples: ['1', '2', '3', '4', '5'] },
      { name: 'requires_medical_review', type: 'boolean', required: false, filterable: true, examples: ['true', 'false'] },
    ],
    ragFilters: [
      { name: 'High Value', filter: 'claim_amount >= 50000', description: 'Claims over $50K' },
      { name: 'Medical Review', filter: 'requires_medical_review equals true', description: 'Claims needing medical review' },
      { name: 'Open Claims', filter: 'status equals "Open"', description: 'Currently open claims' },
    ]
  },
];

// ── Data Governance Maturity Roadmap ──
export const MATURITY_ROADMAP = {
  phases: [
    {
      id: 'initial',
      name: 'Initial → Developing',
      timeline: 'Q2-Q3 2026',
      targetScore: 2.0,
      color: '#f59e0b',
      description: 'Establish foundational data governance controls for AI workloads',
      tasks: [
        { task: 'Implement data classification scheme (5 levels)', owner: 'Data Governance Lead', status: 'in-progress' as const, effort: 'Medium' },
        { task: 'Deploy Glue Data Quality rules on top 5 AI datasets', owner: 'Data Engineers', status: 'in-progress' as const, effort: 'High' },
        { task: 'Enable Macie PII scanning on all S3 AI buckets', owner: 'Security', status: 'done' as const, effort: 'Low' },
        { task: 'Assign data stewards for 3 priority domains', owner: 'Data Governance Lead', status: 'not-started' as const, effort: 'Medium' },
        { task: 'Configure Bedrock Guardrails PII filtering', owner: 'ML Engineers', status: 'done' as const, effort: 'Medium' },
        { task: 'Set up basic lineage tracking (manual)', owner: 'Data Engineers', status: 'in-progress' as const, effort: 'Medium' },
        { task: 'Migrate 3 datasets from IAM to Lake Formation', owner: 'Platform Eng', status: 'not-started' as const, effort: 'High' },
        { task: 'Create data governance policy document', owner: 'Compliance', status: 'done' as const, effort: 'Low' },
      ]
    },
    {
      id: 'defined',
      name: 'Developing → Defined',
      timeline: 'Q4 2026 - Q1 2027',
      targetScore: 3.0,
      color: '#3b82f6',
      description: 'Structured governance with automation and good coverage',
      tasks: [
        { task: 'Enable SageMaker Catalog with OpenLineage', owner: 'ML Platform', status: 'not-started' as const, effort: 'High' },
        { task: 'Automated data quality monitoring with alerting', owner: 'Data Engineers', status: 'not-started' as const, effort: 'Medium' },
        { task: 'Implement row/column-level security (Lake Formation)', owner: 'Platform Eng', status: 'not-started' as const, effort: 'High' },
        { task: 'Complete steward assignment for all 6 domains', owner: 'Data Governance Lead', status: 'not-started' as const, effort: 'Medium' },
        { task: 'Define data product SLAs (freshness, quality)', owner: 'Domain Stewards', status: 'not-started' as const, effort: 'Medium' },
        { task: 'Automate GDPR data subject request pipeline', owner: 'Privacy Team', status: 'not-started' as const, effort: 'High' },
        { task: 'Deploy drift detection for all production models', owner: 'ML Engineers', status: 'not-started' as const, effort: 'Medium' },
        { task: 'Achieve 95% tag coverage on AI datasets', owner: 'Data Engineers', status: 'not-started' as const, effort: 'Low' },
      ]
    },
    {
      id: 'optimizing',
      name: 'Defined → Optimizing',
      timeline: 'Q2 2027+',
      targetScore: 4.0,
      color: '#10b981',
      description: 'Continuous improvement, full automation, proactive governance',
      tasks: [
        { task: 'Implement data mesh / data products architecture', owner: 'Platform Eng', status: 'not-started' as const, effort: 'High' },
        { task: 'ML-based anomaly detection for data quality', owner: 'Data Science', status: 'not-started' as const, effort: 'High' },
        { task: 'Self-service data catalog with consumption tracking', owner: 'ML Platform', status: 'not-started' as const, effort: 'High' },
        { task: 'Automated compliance evidence generation', owner: 'GRC Team', status: 'not-started' as const, effort: 'Medium' },
        { task: 'Purpose-based access control (zero trust)', owner: 'Security', status: 'not-started' as const, effort: 'High' },
        { task: 'Real-time lineage with impact analysis', owner: 'Data Engineers', status: 'not-started' as const, effort: 'High' },
        { task: 'Achieve ISO 42001 AI Management certification', owner: 'Compliance', status: 'not-started' as const, effort: 'High' },
        { task: 'Data Governance CoE established', owner: 'CDO', status: 'not-started' as const, effort: 'Medium' },
      ]
    }
  ],
  gaps: [
    { gap: 'Missing data stewards for 3 domains', domain: 'Data Ownership', severity: 'high' as const, remediation: 'Assign stewards from Insurance, Contact Center, Wealth BUs', effort: 'Low', owner: 'Data Governance Lead' },
    { gap: 'No automated lineage capture', domain: 'Data Lineage', severity: 'high' as const, remediation: 'Enable SageMaker Catalog with OpenLineage integration', effort: 'High', owner: 'ML Platform' },
    { gap: 'Regulatory KB 45 days stale', domain: 'Data Freshness', severity: 'medium' as const, remediation: 'Automate regulatory data refresh pipeline', effort: 'Medium', owner: 'Data Engineers' },
    { gap: '3 datasets on IAM not Lake Formation', domain: 'Access Control', severity: 'medium' as const, remediation: 'Migrate Contact Center, Wealth, and Regulatory datasets', effort: 'High', owner: 'Platform Eng' },
    { gap: 'HIPAA BAA gaps for 2 vendors', domain: 'Compliance', severity: 'high' as const, remediation: 'Complete BAA for Comprehend Medical data vendor', effort: 'Low', owner: 'Legal/Procurement' },
    { gap: 'Drift detection not automated', domain: 'Data Quality', severity: 'medium' as const, remediation: 'Deploy SageMaker Model Monitor for all production models', effort: 'Medium', owner: 'ML Engineers' },
  ],
  awsServices: [
    { domain: 'Data Quality', services: 'Glue Data Quality, Deequ', description: 'Automated quality rules and validation', status: 'partial' as const },
    { domain: 'Data Lineage', services: 'SageMaker Catalog, OpenLineage', description: 'End-to-end data and model lineage', status: 'not-started' as const },
    { domain: 'Classification', services: 'Macie, Comprehend, Guardrails', description: 'PII/PHI/PCI detection and tagging', status: 'active' as const },
    { domain: 'Access Control', services: 'Lake Formation, IAM', description: 'Fine-grained row/column security', status: 'partial' as const },
    { domain: 'Cataloging', services: 'Glue Catalog, SageMaker Catalog', description: 'Metadata management and discovery', status: 'active' as const },
    { domain: 'Protection', services: 'Bedrock Guardrails, KMS', description: 'PII redaction and encryption', status: 'active' as const },
    { domain: 'Audit', services: 'CloudTrail, S3 Access Logs', description: 'Comprehensive audit trail', status: 'active' as const },
    { domain: 'Monitoring', services: 'CloudWatch, SageMaker Monitor', description: 'Quality and drift monitoring', status: 'partial' as const },
  ],
  raci: [
    { activity: 'Define data classification scheme', responsible: 'Data Governance Lead', accountable: 'CDO', consulted: 'Security, Legal', informed: 'All BUs' },
    { activity: 'Implement quality rules', responsible: 'Data Engineers', accountable: 'Data Governance Lead', consulted: 'Domain Stewards', informed: 'ML Engineers' },
    { activity: 'Assign domain stewards', responsible: 'BU VPs', accountable: 'CDO', consulted: 'Data Governance Lead', informed: 'Data Engineers' },
    { activity: 'Configure Bedrock Guardrails', responsible: 'ML Engineers', accountable: 'ML Platform Lead', consulted: 'Security', informed: 'Compliance' },
    { activity: 'Manage Lake Formation policies', responsible: 'Platform Eng', accountable: 'Security Lead', consulted: 'Domain Stewards', informed: 'Data Scientists' },
    { activity: 'Monitor data drift', responsible: 'ML Engineers', accountable: 'ML Platform Lead', consulted: 'Data Scientists', informed: 'BU Cost Owners' },
    { activity: 'Regulatory compliance mapping', responsible: 'Compliance', accountable: 'CCO', consulted: 'Legal, Security', informed: 'All BUs' },
    { activity: 'Data subject requests (GDPR/CCPA)', responsible: 'Privacy Team', accountable: 'DPO', consulted: 'Legal, Data Engineers', informed: 'Customer Service' },
  ],
};
