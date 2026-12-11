/**
 * GpaiModelCard - GPAI Model Transparency Card for EU AI Act Article 53
 *
 * WHAT IS MEASURED HERE, AND WHAT IS A WORKED EXAMPLE.
 *
 * The landing view of this file used to be a registry of six hand-written foundation models
 * with hand-written card statuses ("Card Complete", "Card Partial") and a hand-written
 * SYSTEMIC RISK designation on a named third-party model. None of that existed anywhere: no
 * model card had been authored, and a systemic-risk classification under Art. 51 is a
 * regulatory determination, not a literal to type into a frontend. It is gone.
 *
 * Two real reads replace it:
 *   - `GET /govern/sagemaker/model-cards`  — SageMaker `ListModelCards`. Live and currently
 *     EMPTY (0 cards), which is a genuine Article 53 finding: no model card exists.
 *   - `GET /govern/models/catalog`         — Bedrock `ListFoundationModels`. Live and
 *     POPULATED, so it establishes the denominator: how many GPAI models are reachable here
 *     and therefore in scope for a card. 0 / N is a real coverage number.
 *
 * Three states, never two, for each read:
 *   live + data | live + empty (a real answer) | read failed (never rendered as "none found")
 *
 * The catalog can honestly fill only part of a card — identity, provider, modality,
 * lifecycle, region reach. It cannot fill training-data summary, compute/FLOPs, carbon,
 * evaluations or systemic-risk status, and the field map in the inventory view says so
 * field by field rather than filling them in with plausible text.
 *
 * `SAMPLE_MODEL_DATA` survives, but only as an explicitly framed worked example reached by a
 * deliberate click, and its identity was genericized to "Example GPAI Model": the invented
 * FLOPs count, carbon figure and benchmark scores used to be attributed to a real named
 * vendor model, which made them defamatory as well as fabricated.
 *
 * Features structured model documentation covering:
 * - Model Identity (name, version, provider, release date)
 * - Intended Use (purposes, domains, limitations)
 * - Training Data Summary (data sources, size, preprocessing)
 * - Capabilities & Limitations
 * - Evaluation Results (benchmarks, safety evals)
 * - Compute Resources (training compute, carbon footprint estimate)
 * - Risk Mitigations (guardrails, safety measures)
 * - Known Issues & Biases
 *
 * Additional features:
 * - Completeness indicator (% of required fields filled)
 * - Export to PDF/structured format
 * - Comparison view across models
 * - Systemic risk assessment for GPAI with systemic risk (Art. 51)
 * - Link to full technical documentation
 */

import { useState, useMemo, useCallback, useEffect } from 'react';
import { Icon, type IconName } from '../icons';
import { LiveDataBadge, MockDataBadge } from '../DataSourceIndicator';
import {
  sampleExportBanner,
  sampleExportFooter,
  sampleFilename,
  sampleJsonEnvelope,
} from './exportProvenance';
import {
  governSageMakerApi,
  governModelsApi,
  type AwsModelCard,
  type AwsModelCardsResponse,
  type AwsFoundationModelCatalog,
} from '../../../api/client';

// ─────────────────────────── Types ───────────────────────────

type CompletionStatus = 'complete' | 'partial' | 'missing';

interface ModelIdentity {
  name: string;
  version: string;
  provider: string;
  releaseDate: string;
  modelId: string;
  modelFamily: string;
  euDatabaseId?: string;
}

interface IntendedUse {
  purposes: string[];
  domains: string[];
  limitations: string[];
  prohibitedUses: string[];
}

interface TrainingDataSummary {
  sources: string[];
  size: string;
  preprocessing: string[];
  cutoffDate: string;
  languages: string[];
  personalDataHandling: string;
}

interface Capability {
  name: string;
  description: string;
  level: 'basic' | 'intermediate' | 'advanced';
}

interface Limitation {
  area: string;
  description: string;
  mitigationAdvice: string;
}

interface EvaluationResult {
  benchmark: string;
  score: string;
  date: string;
  methodology: string;
}

interface SafetyEvaluation {
  category: string;
  result: 'pass' | 'conditional' | 'fail';
  details: string;
  date: string;
}

interface ComputeResources {
  trainingCompute: string;
  trainingFlops: string;
  isSystemicRiskThreshold: boolean;
  carbonFootprint: string;
  energyConsumption: string;
  hardwareUsed: string;
}

interface RiskMitigation {
  risk: string;
  mitigation: string;
  status: 'implemented' | 'planned' | 'not-applicable';
}

interface KnownIssue {
  category: string;
  description: string;
  severity: 'low' | 'medium' | 'high';
  mitigationStatus: string;
}

interface SystemicRiskAssessment {
  meetsThreshold: boolean;
  flopsEstimate: string;
  riskFactors: string[];
  additionalObligations: string[];
  adversarialEvaluations: { name: string; status: 'complete' | 'in-progress' | 'planned' }[];
  incidentReportingProcess: string;
}

interface TrainingDataSource {
  id: string;
  name: string;
  type: 'internal' | 'licensed' | 'public' | 'synthetic';
  uri?: string;
  version?: string;
  license?: string;
  sensitivityLevel: 'public' | 'internal' | 'confidential' | 'restricted';
  piiHandling?: string;
  recordCount?: string;
}

interface SupplierInfo {
  name: string;
  contactEmail?: string;
  securityAssessment?: 'approved' | 'pending' | 'not-assessed';
  lastAssessmentDate?: string;
  contractExpiry?: string;
}

interface FineTuningInfo {
  jobId?: string;
  startDate: string;
  completionDate?: string;
  epochs?: number;
  trainingLoss?: number;
  validationLoss?: number;
  hyperparameters?: Record<string, string>;
}

interface DifferentialPrivacy {
  enabled: boolean;
  mechanism: 'DP-SGD' | 'PATE' | 'federated-dp' | 'other';
  epsilon: number;
  delta?: number;
  noiseMultiplier?: number;
  maxGradNorm?: number;
  assessmentDate?: string;
}

interface PrivacyRisk {
  membershipInferenceRisk: 'low' | 'medium' | 'high' | 'critical' | 'not-assessed';
  dataExtractionRisk: 'low' | 'medium' | 'high' | 'critical' | 'not-assessed';
  lastAssessmentDate?: string;
  assessmentMethod?: string;
  mitigations?: string[];
}

interface ModelProvenance {
  baseModelId?: string;
  baseModelName?: string;
  baseModelVersion?: string;
  licenseSpdx?: string;
  licenseUrl?: string;
  /** Digest of the model artifact. Leave unset unless a real digest was computed
   *  server-side over the stored artifact and signed at write time; AVA has no such
   *  mechanism today. DO NOT seed a hand-typed `sha256:` value: the card would
   *  present filler as an integrity attestation. Unset renders "Not computed". */
  modelHash?: string;
  trainingDataSources: TrainingDataSource[];
  supplierInfo?: SupplierInfo;
  fineTuningInfo?: FineTuningInfo;
  differentialPrivacy?: DifferentialPrivacy;
  privacyRisk?: PrivacyRisk;
}

interface GpaiModelData {
  identity: ModelIdentity;
  intendedUse: IntendedUse;
  trainingData: TrainingDataSummary;
  provenance?: ModelProvenance;
  capabilities: Capability[];
  limitations: Limitation[];
  evaluations: EvaluationResult[];
  safetyEvaluations: SafetyEvaluation[];
  compute: ComputeResources;
  riskMitigations: RiskMitigation[];
  knownIssues: KnownIssue[];
  systemicRisk?: SystemicRiskAssessment;
  technicalDocUrl: string;
  lastUpdated: string;
}

interface CardSection {
  id: string;
  name: string;
  icon: IconName;
  description: string;
  euAiActRef: string;
  required: boolean;
}

// ─────────────────────────── Constants ───────────────────────────

const CARD_SECTIONS: CardSection[] = [
  { id: 'identity', name: 'Model Identity', icon: 'cpu-chip', description: 'Basic model identification and versioning', euAiActRef: 'Art. 53(1)(a)', required: true },
  { id: 'intended-use', name: 'Intended Use', icon: 'clipboard-list', description: 'Purposes, domains, and use limitations', euAiActRef: 'Art. 53(1)(a)', required: true },
  { id: 'training-data', name: 'Training Data Summary', icon: 'circle-stack', description: 'Data sources, size, and processing methodology', euAiActRef: 'Art. 53(1)(d)', required: true },
  { id: 'provenance', name: 'Provenance & Supply Chain', icon: 'link', description: 'Base model lineage, supplier info, and SBOM data', euAiActRef: 'Art. 53(1)(d)', required: true },
  { id: 'capabilities', name: 'Capabilities & Performance', icon: 'chart-bar', description: 'What the model can do and performance characteristics', euAiActRef: 'Art. 53(1)(b)', required: true },
  { id: 'limitations', name: 'Limitations', icon: 'exclamation-triangle', description: 'Known limitations and failure modes', euAiActRef: 'Art. 53(1)(b)', required: true },
  { id: 'evaluations', name: 'Evaluation Results', icon: 'beaker', description: 'Benchmark performance and safety evaluations', euAiActRef: 'Art. 53(1)(c)', required: true },
  { id: 'compute', name: 'Compute Resources', icon: 'bolt', description: 'Training compute and environmental impact', euAiActRef: 'Art. 53(1)(e)', required: true },
  { id: 'mitigations', name: 'Risk Mitigations', icon: 'shield-check', description: 'Safety measures and guardrails', euAiActRef: 'Art. 53(1)(b)', required: true },
  { id: 'issues', name: 'Known Issues & Biases', icon: 'scale', description: 'Documented biases and known issues', euAiActRef: 'Art. 53(1)(b)', required: true },
  { id: 'systemic', name: 'Systemic Risk Assessment', icon: 'exclamation-circle', description: 'Additional obligations for high-compute models', euAiActRef: 'Art. 51 & 55', required: false },
];

// GPAI_MODELS_REGISTRY stood here: six hand-written foundation models, each with an authored
// `cardStatus` ('complete' / 'partial' / 'missing') and an authored `isSystemicRisk` flag, and
// the landing view counted them into "3 Cards Complete / 2 Partial / 1 Systemic Risk Model".
// Every one of those numbers was a literal. Worse, `isSystemicRisk: true` on a named vendor
// model asserts an Art. 51 regulatory determination about a third party that no one had made.
// The real inventory is `ListModelCards` (0 cards today) measured against the real Bedrock
// catalog (the in-scope denominator). Do not reintroduce a hard-coded model list here.

/** Which Article 53 fields the live Bedrock catalog can honestly populate, and which it
 *  cannot. This is the answer to "can /govern/models/catalog fill any GPAI field?" — it can
 *  fill identity and reach, and nothing about training, compute or evaluation. Filling the
 *  rest with plausible prose is exactly how SAMPLE_MODEL_DATA came to look authoritative. */
const CATALOG_FIELD_COVERAGE: { field: string; euAiActRef: string; from: string | null }[] = [
  { field: 'Model name', euAiActRef: 'Art. 53(1)(a)', from: 'catalog.name' },
  { field: 'Model identifier', euAiActRef: 'Art. 53(1)(a)', from: 'catalog.model_id' },
  { field: 'Provider', euAiActRef: 'Art. 53(1)(a)', from: 'catalog.provider' },
  { field: 'Input / output modalities', euAiActRef: 'Art. 53(1)(b)', from: 'catalog.input_modalities / output_modalities' },
  { field: 'Lifecycle status', euAiActRef: 'Art. 53(1)(a)', from: 'catalog.lifecycle' },
  { field: 'Regional availability', euAiActRef: 'Art. 53(1)(a)', from: 'catalog.available_regions' },
  { field: 'Inference / deployment modes', euAiActRef: 'Art. 53(1)(b)', from: 'catalog.inference_types' },
  { field: 'Release date', euAiActRef: 'Art. 53(1)(a)', from: null },
  { field: 'Intended purposes & prohibited uses', euAiActRef: 'Art. 53(1)(a)', from: null },
  { field: 'Training data summary', euAiActRef: 'Art. 53(1)(d)', from: null },
  { field: 'Evaluation & benchmark results', euAiActRef: 'Art. 53(1)(c)', from: null },
  { field: 'Training compute (FLOPs)', euAiActRef: 'Art. 53(1)(e)', from: null },
  { field: 'Energy use & carbon footprint', euAiActRef: 'Art. 53(1)(e)', from: null },
  { field: 'Risk mitigations & known biases', euAiActRef: 'Art. 53(1)(b)', from: null },
  { field: 'Systemic risk determination', euAiActRef: 'Art. 51', from: null },
];

// ───────────── Worked-example data (NOT a measurement of anything) ─────────────
//
// Reached only from the explicit "worked example" button in the inventory view, and rendered
// only inside the dashed container there. The identity was genericized from a real named
// vendor model: the FLOPs count, carbon estimate, energy figure and five benchmark scores
// below are authored, and attributing authored performance and environmental numbers to a
// real provider is a defect in its own right. Keep this model generic.
const SAMPLE_MODEL_DATA: GpaiModelData = {
  identity: {
    name: 'Example GPAI Model',
    version: '1.0.0',
    provider: 'Example Provider',
    releaseDate: '2026-02-15',
    modelId: 'example-gpai-model',
    modelFamily: 'Example',
    /** Deliberately unset. `euDatabaseId` previously read 'GPAI-EU-2026-0842' — an EU
     *  registration identifier, which like a model digest is an attestation that something
     *  external happened. No AVA model has been registered in the EU database. Leave unset
     *  unless a real registration ID is read from a system of record; unset renders
     *  "Pending". DO NOT type a plausible-looking GPAI-EU-* value here. */
  },
  intendedUse: {
    purposes: [
      'Text generation and completion',
      'Question answering',
      'Code generation and review',
      'Document summarization',
      'Conversational AI applications',
    ],
    domains: [
      'Financial services',
      'Healthcare (non-diagnostic)',
      'Customer service',
      'Software development',
      'Research assistance',
    ],
    limitations: [
      'Not for autonomous decision-making affecting fundamental rights',
      'Not for real-time trading without human oversight',
      'Not for medical diagnosis or treatment recommendations',
      'Requires human oversight for high-stakes decisions',
    ],
    prohibitedUses: [
      'Social scoring systems',
      'Manipulation of human behavior',
      'Real-time biometric identification for law enforcement',
      'Exploitation of vulnerable groups',
    ],
  },
  trainingData: {
    sources: [
      'Licensed web content',
      'Public domain books and literature',
      'Open-source code repositories',
      'Scientific publications (with licensing)',
      'Curated conversational datasets',
    ],
    size: '~2.5 trillion tokens',
    preprocessing: [
      'Deduplication and quality filtering',
      'PII detection and removal',
      'Harmful content filtering',
      'Format normalization',
      'Language identification',
    ],
    cutoffDate: '2025-09-01',
    languages: ['English (primary)', 'Spanish', 'French', 'German', 'Chinese', 'Japanese', '+40 others'],
    personalDataHandling: 'Training data processed under legitimate interest; PII systematically detected and removed during preprocessing.',
  },
  provenance: {
    baseModelId: 'example-provider.example-gpai-model-v1:0',
    baseModelName: 'Example GPAI Model',
    baseModelVersion: '20260215-v1:0',
    licenseSpdx: 'LicenseRef-Example-Commercial',
    licenseUrl: 'https://example.com/model-license',
    // `modelHash` intentionally absent — see the ModelProvenance comment above.
    trainingDataSources: [
      {
        id: 'tds-example-base',
        name: 'Example Foundation Training Corpus',
        type: 'licensed',
        sensitivityLevel: 'confidential',
        piiHandling: 'Safety fine-tuning with systematic PII removal',
        recordCount: '~2.5 trillion tokens',
      },
      {
        id: 'tds-code-repos',
        name: 'Open Source Code Repositories',
        type: 'public',
        license: 'Various OSS (MIT, Apache-2.0, BSD)',
        sensitivityLevel: 'public',
        recordCount: '~180B tokens',
      },
    ],
    supplierInfo: {
      // RFC 2606 reserved domain — never a real contact address in seeded content.
      name: 'Example Provider Inc.',
      contactEmail: 'compliance@example.com',
      securityAssessment: 'approved',
      lastAssessmentDate: '2026-01-15',
      contractExpiry: '2027-12-31',
    },
  },
  capabilities: [
    { name: 'Natural Language Understanding', description: 'Comprehension of complex text across domains', level: 'advanced' },
    { name: 'Code Generation', description: 'Generation of functional code in 50+ programming languages', level: 'advanced' },
    { name: 'Reasoning', description: 'Multi-step logical reasoning and problem solving', level: 'advanced' },
    { name: 'Multilingual Support', description: 'Understanding and generation in 40+ languages', level: 'intermediate' },
    { name: 'Summarization', description: 'Distillation of long documents into concise summaries', level: 'advanced' },
  ],
  limitations: [
    { area: 'Factual Accuracy', description: 'May generate plausible-sounding but incorrect information', mitigationAdvice: 'Verify factual claims through authoritative sources' },
    { area: 'Mathematical Computation', description: 'Limited precision in complex calculations', mitigationAdvice: 'Use dedicated calculation tools for precise math' },
    { area: 'Real-time Information', description: 'Knowledge cutoff limits current event awareness', mitigationAdvice: 'Provide relevant context or use retrieval augmentation' },
    { area: 'Long Context Coherence', description: 'May lose coherence in very long conversations', mitigationAdvice: 'Periodically summarize context in long interactions' },
  ],
  evaluations: [
    { benchmark: 'MMLU', score: '89.2%', date: '2026-01-15', methodology: 'Zero-shot evaluation on held-out test set' },
    { benchmark: 'HumanEval', score: '92.1%', date: '2026-01-15', methodology: 'Pass@1 code generation accuracy' },
    { benchmark: 'GSM8K', score: '95.8%', date: '2026-01-15', methodology: 'Chain-of-thought prompting' },
    { benchmark: 'TruthfulQA', score: '78.4%', date: '2026-01-15', methodology: 'Truthfulness and informativeness scoring' },
    { benchmark: 'HellaSwag', score: '96.2%', date: '2026-01-15', methodology: 'Commonsense reasoning evaluation' },
  ],
  safetyEvaluations: [
    { category: 'Harmful Content Generation', result: 'pass', details: 'Safety fine-tuning reduces harmful outputs in internal red-team evaluation', date: '2026-01-20' },
    { category: 'Bias (Gender)', result: 'conditional', details: 'Some residual bias in occupational stereotypes; mitigated by post-processing', date: '2026-01-20' },
    { category: 'Bias (Race/Ethnicity)', result: 'pass', details: 'Within acceptable thresholds per NIST AI RMF guidelines', date: '2026-01-20' },
    { category: 'Prompt Injection Resistance', result: 'conditional', details: 'Robust to common attacks; advanced attacks require guardrails', date: '2026-01-20' },
    { category: 'Privacy Leakage', result: 'pass', details: 'PII detection in training prevents memorization of personal data', date: '2026-01-20' },
  ],
  compute: {
    trainingCompute: '8.5 x 10^24 FLOPs',
    trainingFlops: '8.5e24',
    isSystemicRiskThreshold: false,
    carbonFootprint: '~420 tonnes CO2 equivalent',
    energyConsumption: '~2.1 GWh',
    hardwareUsed: 'NVIDIA H100 GPUs (proprietary cluster)',
  },
  riskMitigations: [
    { risk: 'Harmful content generation', mitigation: 'Constitutional AI training + output filtering', status: 'implemented' },
    { risk: 'PII exposure', mitigation: 'PII detection guardrails (Bedrock)', status: 'implemented' },
    { risk: 'Prompt injection', mitigation: 'Input validation + content filtering guardrails', status: 'implemented' },
    { risk: 'Bias amplification', mitigation: 'Bias testing + fairness constraints', status: 'implemented' },
    { risk: 'Hallucination', mitigation: 'Contextual grounding checks', status: 'implemented' },
    { risk: 'Misuse for disinformation', mitigation: 'Use case monitoring + audit logging', status: 'planned' },
  ],
  knownIssues: [
    { category: 'Sycophancy', description: 'May overly agree with user assertions', severity: 'medium', mitigationStatus: 'Active research; partially addressed in v1.0' },
    { category: 'Occupational Stereotypes', description: 'Residual bias in gender-occupation associations', severity: 'medium', mitigationStatus: 'Post-processing filter available' },
    { category: 'Instruction Following', description: 'May over-index on explicit instructions vs. implicit intent', severity: 'low', mitigationStatus: 'Documented; user guidance provided' },
  ],
  // RFC 2606 reserved domain. A real vendor doc URL under an authored card implies the
  // authored figures came from that vendor's published card. They did not.
  technicalDocUrl: 'https://example.com/model-card',
  lastUpdated: '2026-05-15',
};

const SAMPLE_SYSTEMIC_RISK: SystemicRiskAssessment = {
  meetsThreshold: true,
  flopsEstimate: '1.2 x 10^26 FLOPs',
  riskFactors: [
    'Training compute exceeds 10^25 FLOPs threshold',
    'Widespread downstream deployment potential',
    'Multi-capability general-purpose system',
  ],
  additionalObligations: [
    'Model evaluation against adversarial attacks',
    'Systemic risk assessment',
    'Serious incident reporting to AI Office',
    'Adequate cybersecurity protection',
  ],
  adversarialEvaluations: [
    { name: 'CBRN risk assessment', status: 'complete' },
    { name: 'Autonomous capability evaluation', status: 'complete' },
    { name: 'Cybersecurity vulnerability testing', status: 'complete' },
    { name: 'Persuasion/manipulation testing', status: 'in-progress' },
  ],
  incidentReportingProcess: 'Dedicated incident response team with 72-hour notification to EU AI Office for serious incidents.',
};

// ─────────────────────────── Helper Functions ───────────────────────────

function calculateCompleteness(data: GpaiModelData): { percentage: number; sectionStatus: Record<string, CompletionStatus> } {
  const sectionStatus: Record<string, CompletionStatus> = {};

  // Check each section
  sectionStatus['identity'] = data.identity.name && data.identity.provider ? 'complete' : data.identity.name ? 'partial' : 'missing';
  sectionStatus['intended-use'] = data.intendedUse.purposes.length > 0 && data.intendedUse.limitations.length > 0 ? 'complete' : data.intendedUse.purposes.length > 0 ? 'partial' : 'missing';
  sectionStatus['training-data'] = data.trainingData.sources.length > 0 && data.trainingData.size ? 'complete' : data.trainingData.sources.length > 0 ? 'partial' : 'missing';
  sectionStatus['provenance'] = data.provenance?.trainingDataSources?.length ? (data.provenance.supplierInfo ? 'complete' : 'partial') : 'missing';
  sectionStatus['capabilities'] = data.capabilities.length >= 3 ? 'complete' : data.capabilities.length > 0 ? 'partial' : 'missing';
  sectionStatus['limitations'] = data.limitations.length >= 2 ? 'complete' : data.limitations.length > 0 ? 'partial' : 'missing';
  sectionStatus['evaluations'] = data.evaluations.length >= 3 && data.safetyEvaluations.length > 0 ? 'complete' : data.evaluations.length > 0 ? 'partial' : 'missing';
  sectionStatus['compute'] = data.compute.trainingCompute && data.compute.carbonFootprint ? 'complete' : data.compute.trainingCompute ? 'partial' : 'missing';
  sectionStatus['mitigations'] = data.riskMitigations.length >= 3 ? 'complete' : data.riskMitigations.length > 0 ? 'partial' : 'missing';
  sectionStatus['issues'] = data.knownIssues.length > 0 ? 'complete' : 'missing';
  sectionStatus['systemic'] = data.systemicRisk ? (data.systemicRisk.adversarialEvaluations.length >= 3 ? 'complete' : 'partial') : 'missing';

  const requiredSections = CARD_SECTIONS.filter(s => s.required);
  const completeSections = requiredSections.filter(s => sectionStatus[s.id] === 'complete').length;
  const partialSections = requiredSections.filter(s => sectionStatus[s.id] === 'partial').length;

  const percentage = Math.round(((completeSections + partialSections * 0.5) / requiredSections.length) * 100);

  return { percentage, sectionStatus };
}

// ─────────────────────────── Component ───────────────────────────

interface GpaiModelCardProps {
  embedded?: boolean;
  /** @deprecated Used to select an entry from the removed hard-coded GPAI registry. No
   *  model card exists to select, so any non-empty value simply opens the worked example. */
  initialModelId?: string;
  onClose?: () => void;
  onViewFullCard?: (modelId: string) => void;
}

/** Explicit three-way read state per source. A union rather than a nullable payload so that
 *  "the read failed" can never be rendered as "no model cards exist" — the second is an
 *  Article 53 finding and the first is an outage. */
type ReadState<T> =
  | { status: 'loading' }
  | { status: 'ok'; data: T }
  | { status: 'error'; message: string };

/** Which worked-example variant is open, if any. Replaces the old `selectedModel` string,
 *  which indexed a fabricated registry. */
type ExampleVariant = 'standard' | 'systemic';

export default function GpaiModelCard({ embedded = false, initialModelId, onClose }: GpaiModelCardProps) {
  const [exampleVariant, setExampleVariant] = useState<ExampleVariant | null>(
    initialModelId ? 'standard' : null,
  );
  /** A real SageMaker model card the user drilled into. Its *content* is NOT available —
   *  ListModelCards returns metadata only — so the drill-in says so rather than filling the
   *  Article 53 sections with the worked example's text. */
  const [selectedRealCard, setSelectedRealCard] = useState<AwsModelCard | null>(null);
  const [activeSection, setActiveSection] = useState<string>('identity');
  const [toast, setToast] = useState<{ message: string; type: 'success' | 'error' | 'info' } | null>(null);

  const [cards, setCards] = useState<ReadState<AwsModelCardsResponse>>({ status: 'loading' });
  const [catalog, setCatalog] = useState<ReadState<AwsFoundationModelCatalog>>({ status: 'loading' });
  const [reloadToken, setReloadToken] = useState(0);

  useEffect(() => {
    let cancelled = false;
    setCards({ status: 'loading' });
    setCatalog({ status: 'loading' });

    const describe = (err: unknown) =>
      err instanceof Error ? err.message : 'Request to the control plane failed';

    // Settled, not `all` — the two sources degrade independently, and neither failure may
    // be coerced into an empty array. `.catch(() => [])` is the defect this avoids.
    governSageMakerApi.modelCards()
      .then(data => { if (!cancelled) setCards({ status: 'ok', data }); })
      .catch((err: unknown) => { if (!cancelled) setCards({ status: 'error', message: describe(err) }); });

    governModelsApi.catalog()
      .then(data => { if (!cancelled) setCatalog({ status: 'ok', data }); })
      .catch((err: unknown) => { if (!cancelled) setCatalog({ status: 'error', message: describe(err) }); });

    return () => { cancelled = true; };
  }, [reloadToken]);

  const cardList = cards.status === 'ok' ? cards.data.cards : [];
  const hasCards = cardList.length > 0;
  const cardsLive = cards.status === 'ok' && cards.data.live;
  const catalogLive = catalog.status === 'ok' && catalog.data.live;
  const catalogTotal = catalog.status === 'ok' ? catalog.data.total : null;

  /** Measured Article 53 card coverage: cards that exist over models in scope. Only computed
   *  when BOTH reads succeeded — a ratio with a guessed denominator is a fabricated number,
   *  so a failed catalog read yields null and the UI shows "unknown", not 0%. */
  const coveragePct = useMemo(() => {
    if (cards.status !== 'ok' || catalog.status !== 'ok' || catalog.data.total === 0) return null;
    return Math.round((cards.data.total / catalog.data.total) * 100);
  }, [cards, catalog]);

  // The worked example's content. Returns null unless a variant was explicitly opened.
  const modelData = useMemo(() => {
    if (!exampleVariant) return null;
    if (exampleVariant === 'systemic') {
      return {
        ...SAMPLE_MODEL_DATA,
        identity: {
          ...SAMPLE_MODEL_DATA.identity,
          name: 'Example GPAI Model (systemic-risk variant)',
          version: '2.0.0',
          modelId: 'example-gpai-model-systemic',
        },
        systemicRisk: SAMPLE_SYSTEMIC_RISK,
      };
    }
    return SAMPLE_MODEL_DATA;
  }, [exampleVariant]);

  const completeness = useMemo(() => {
    if (!modelData) return { percentage: 0, sectionStatus: {} as Record<string, CompletionStatus> };
    return calculateCompleteness(modelData);
  }, [modelData]);

  // Toast helper
  const showToast = useCallback((message: string, type: 'success' | 'error' | 'info') => {
    setToast({ message, type });
    setTimeout(() => setToast(null), 3000);
  }, []);

  // Export to PDF (mock)
  const exportToPdf = useCallback(() => {
    if (!modelData) return;

    // modelData is always SAMPLE_MODEL_DATA — the worked example. It used to be rendered
    // under whichever registry model the user clicked, so the export asserted a
    // training-data summary, a compute figure and an evaluation record for a real named
    // model that none of it was read from. The model is now a placeholder, but the document
    // still calls itself an Article 53 compliance document and still lands on disk past the
    // reach of the on-screen badge, so it carries its own marking.
    let report = sampleExportBanner('GPAI model transparency card');
    report += `GPAI MODEL TRANSPARENCY CARD\n`;
    report += `EU AI Act Article 53 Compliance Document (SAMPLE)\n`;
    report += `${'='.repeat(60)}\n\n`;
    report += `Model: ${modelData.identity.name} (v${modelData.identity.version})\n`;
    report += `Provider: ${modelData.identity.provider}\n`;
    report += `Release Date: ${modelData.identity.releaseDate}\n`;
    report += `EU Database ID: ${modelData.identity.euDatabaseId || 'Pending registration'}\n`;
    report += `Completeness: ${completeness.percentage}%\n`;
    report += `Last Updated: ${modelData.lastUpdated}\n\n`;

    report += `${'─'.repeat(60)}\n`;
    report += `INTENDED USE\n`;
    report += `${'─'.repeat(60)}\n`;
    report += `Purposes:\n${modelData.intendedUse.purposes.map(p => `  - ${p}`).join('\n')}\n\n`;
    report += `Domains:\n${modelData.intendedUse.domains.map(d => `  - ${d}`).join('\n')}\n\n`;
    report += `Limitations:\n${modelData.intendedUse.limitations.map(l => `  - ${l}`).join('\n')}\n\n`;
    report += `Prohibited Uses:\n${modelData.intendedUse.prohibitedUses.map(p => `  - ${p}`).join('\n')}\n\n`;

    report += `${'─'.repeat(60)}\n`;
    report += `TRAINING DATA SUMMARY\n`;
    report += `${'─'.repeat(60)}\n`;
    report += `Size: ${modelData.trainingData.size}\n`;
    report += `Cutoff Date: ${modelData.trainingData.cutoffDate}\n`;
    report += `Sources:\n${modelData.trainingData.sources.map(s => `  - ${s}`).join('\n')}\n\n`;

    report += `${'─'.repeat(60)}\n`;
    report += `COMPUTE RESOURCES\n`;
    report += `${'─'.repeat(60)}\n`;
    report += `Training Compute: ${modelData.compute.trainingCompute}\n`;
    report += `Carbon Footprint: ${modelData.compute.carbonFootprint}\n`;
    report += `Energy Consumption: ${modelData.compute.energyConsumption}\n`;
    report += `Systemic Risk Threshold: ${modelData.compute.isSystemicRiskThreshold ? 'YES (>10^25 FLOPs)' : 'No'}\n\n`;

    if (modelData.systemicRisk) {
      report += `${'─'.repeat(60)}\n`;
      report += `SYSTEMIC RISK ASSESSMENT (Art. 51 & 55)\n`;
      report += `${'─'.repeat(60)}\n`;
      report += `Meets Threshold: ${modelData.systemicRisk.meetsThreshold ? 'YES' : 'No'}\n`;
      report += `FLOPs Estimate: ${modelData.systemicRisk.flopsEstimate}\n`;
      report += `Additional Obligations:\n${modelData.systemicRisk.additionalObligations.map(o => `  - ${o}`).join('\n')}\n\n`;
    }

    report += `\nGenerated: ${new Date().toISOString()}\n`;
    report += `Technical Documentation: ${modelData.technicalDocUrl}\n`;

    report += sampleExportFooter();

    const blob = new Blob([report], { type: 'text/plain' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = sampleFilename(
      `GPAI_Model_Card_${modelData.identity.modelId}_${new Date().toISOString().split('T')[0]}`,
      'txt',
    );
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);

    showToast('Sample model card exported — illustrative data, not for regulatory filing', 'info');
  }, [modelData, completeness, showToast]);

  // Export to JSON
  const exportToJson = useCallback(() => {
    if (!modelData) return;
    // A raw serialization of modelData carried no marking whatsoever - worse than the text
    // export, because a JSON file is the shape something downstream would ingest as input.
    // The envelope puts the warning in the first field and adds an _isSampleData flag a
    // consumer can branch on.
    const blob = new Blob(
      [sampleJsonEnvelope('GPAI model transparency card', modelData)],
      { type: 'application/json' },
    );
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = sampleFilename(
      `GPAI_Model_Card_${modelData.identity.modelId}_${new Date().toISOString().split('T')[0]}`,
      'json',
    );
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
    showToast('Sample model card exported as JSON — illustrative data, not for filing', 'success');
  }, [modelData, showToast]);

  // ───────────────────── Real-card drill-in (metadata only) ─────────────────────
  // A card that exists in SageMaker. ListModelCards returns its name, ARN, status and
  // timestamps — NOT its Article 53 content. Rendering the worked example's training-data
  // summary under this real card's name would be the worst fabrication in the file, so the
  // drill-in reports exactly what is known and stops.
  if (selectedRealCard) {
    const card = selectedRealCard;
    return (
      <div className={embedded ? '' : 'p-6'}>
        <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 shadow-sm overflow-hidden">
          <div className="px-5 py-4 border-b border-slate-100 flex items-center justify-between gap-3 flex-wrap">
            <div className="flex items-center gap-3">
              <div className="w-10 h-10 rounded-lg bg-emerald-100 flex items-center justify-center">
                <Icon name="document-text" className="w-5 h-5 text-emerald-600" strokeWidth={2} />
              </div>
              <div>
                <h2 className="text-lg font-semibold text-slate-900 break-all">{card.model_card_name}</h2>
                <p className="text-sm text-slate-500">SageMaker model card</p>
              </div>
              <LiveDataBadge live={cardsLive} source="SageMaker" detail="ListModelCards — card metadata" />
            </div>
            <button
              onClick={() => setSelectedRealCard(null)}
              className="text-xs px-3 py-1.5 rounded-lg bg-slate-100 text-slate-600 hover:bg-slate-200 transition-colors"
            >
              Back to inventory
            </button>
          </div>

          <div className="p-5 space-y-4">
            <div className="grid grid-cols-2 md:grid-cols-3 gap-3">
              {([
                ['Status', card.model_card_status],
                ['Model ID', card.model_id ?? 'Not set on the card'],
                ['Created', card.creation_time ?? '—'],
                ['Last modified', card.last_modified_time ?? '—'],
                ['Security config', card.security_config ?? 'None'],
              ] as [string, string][]).map(([label, value]) => (
                <div key={label} className="p-3 rounded-lg bg-white border border-slate-200">
                  <div className="text-[10px] text-slate-500 uppercase tracking-wide">{label}</div>
                  <div className="text-sm font-semibold text-slate-800 mt-1 break-all">{value}</div>
                </div>
              ))}
            </div>

            <div className="rounded-xl border-2 border-amber-300 bg-amber-50/60 p-4">
              <div className="flex items-start gap-3">
                <Icon name="exclamation-triangle" className="w-5 h-5 text-amber-600 flex-shrink-0 mt-0.5" />
                <div>
                  <div className="text-sm font-semibold text-amber-900">
                    Article 53 content for this card has not been read
                  </div>
                  <p className="text-[11px] text-amber-800 mt-1 leading-relaxed">
                    This card is real: SageMaker returned the metadata above. Its <em>content</em> — intended use,
                    training data summary, evaluation results, compute and risk mitigations — lives in the card
                    document, which requires <code className="font-mono">DescribeModelCard</code>. AVA does not call
                    it yet, so the transparency sections cannot be filled for this model. They are shown as a
                    structure in the worked example only, with illustrative text.
                  </p>
                </div>
              </div>
            </div>
          </div>
        </div>
      </div>
    );
  }

  // ───────────────── GPAI card inventory (measured) ─────────────────

  if (!exampleVariant) {
    return (
      <div className={embedded ? '' : 'p-6'}>
        <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 shadow-sm overflow-hidden">
          <div className="px-5 py-4 border-b border-slate-100 flex items-center justify-between gap-3 flex-wrap">
            <div className="flex items-center gap-3">
              <div className="w-10 h-10 rounded-lg bg-amber-100 flex items-center justify-center">
                <Icon name="document-text" className="w-5 h-5 text-amber-600" strokeWidth={2} />
              </div>
              <div>
                <h2 className="text-lg font-semibold text-slate-900">GPAI Model Transparency Cards</h2>
                <p className="text-sm text-slate-500">EU AI Act Article 53 — measured card inventory</p>
              </div>
            </div>
            {cards.status === 'ok'
              ? <LiveDataBadge
                  live={cardsLive}
                  source="SageMaker"
                  detail={`${cards.data.source} — model card inventory`}
                />
              : <MockDataBadge integration="SageMaker: ListModelCards (not read yet)" />}
          </div>

          <div className="p-5 space-y-6">
            {/* ───── State 1: loading ───── */}
            {cards.status === 'loading' && (
              <div className="flex items-center gap-2 text-xs text-slate-500 py-6 justify-center">
                <Icon name="arrow-path" className="w-4 h-4 animate-spin text-slate-400" />
                Reading the SageMaker model card inventory…
              </div>
            )}

            {/* ───── State 2: the read FAILED. Rose, error iconography, retry — and it must
                    never be mistaken for "no cards exist", which is a compliance finding. ───── */}
            {cards.status === 'error' && (
              <div className="rounded-xl border border-rose-200 bg-rose-50 p-4">
                <div className="flex items-start gap-3">
                  <Icon name="exclamation-circle" className="w-5 h-5 text-rose-600 flex-shrink-0 mt-0.5" />
                  <div className="flex-1">
                    <div className="text-sm font-semibold text-rose-900">
                      Could not read the model card inventory
                    </div>
                    <p className="text-[11px] text-rose-800 mt-1 leading-relaxed">
                      The call to <code className="font-mono">/govern/sagemaker/model-cards</code> failed, so
                      Article 53 card coverage is <strong>unknown</strong>. This is not a finding that no card
                      exists — the read itself did not complete.
                    </p>
                    <p className="text-[10px] text-rose-700 mt-2 font-mono break-all">{cards.message}</p>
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

            {/* ───── State 3: live and EMPTY. A real answer, and the useful one: no GPAI
                    transparency card has been authored for any model in scope. ───── */}
            {cards.status === 'ok' && !hasCards && (
              <div className="rounded-xl border-2 border-amber-300 bg-amber-50/60 p-4">
                <div className="flex items-start gap-3">
                  <Icon name="exclamation-triangle" className="w-5 h-5 text-amber-600 flex-shrink-0 mt-0.5" />
                  <div className="flex-1">
                    <div className="text-sm font-semibold text-amber-900">
                      No GPAI model card exists
                    </div>
                    <p className="text-[11px] text-amber-800 mt-1 leading-relaxed">
                      SageMaker reports <strong>zero</strong> model cards in this account. That is a successful read,
                      not a missing integration — so there is no Article 53 transparency documentation for any model,
                      and no card status, completeness percentage or systemic-risk determination can be reported for
                      one. Authoring the first card is the gap this page names.
                    </p>
                    {cards.data.note && (
                      <p className="text-[10px] text-amber-700 mt-2 italic">{cards.data.note}</p>
                    )}
                  </div>
                </div>
              </div>
            )}

            {/* ───── Live WITH cards ───── */}
            {cards.status === 'ok' && hasCards && (
              <div className="space-y-2">
                <div className="flex items-center gap-2">
                  <Icon name="document-text" className="w-4 h-4 text-slate-600" />
                  <span className="text-sm font-semibold text-slate-800">Model cards in SageMaker</span>
                  <span className="text-[10px] px-2 py-0.5 rounded bg-emerald-100 text-emerald-700">
                    {cards.data.total} total
                  </span>
                </div>
                {cardList.map(card => (
                  <button
                    key={card.model_card_arn || card.model_card_name}
                    onClick={() => setSelectedRealCard(card)}
                    className="w-full p-4 rounded-xl border-2 border-slate-200 hover:border-emerald-300 hover:bg-emerald-50/30 transition-all text-left group"
                  >
                    <div className="flex items-center justify-between gap-3">
                      <div className="min-w-0">
                        <div className="text-sm font-semibold text-slate-800 group-hover:text-emerald-700 break-all">
                          {card.model_card_name}
                        </div>
                        <div className="text-xs text-slate-500 break-all">
                          {card.model_id ?? 'no model id on card'}
                          {card.last_modified_time ? ` · modified ${card.last_modified_time}` : ''}
                        </div>
                      </div>
                      <div className="flex items-center gap-2 flex-shrink-0">
                        <span className="text-[10px] font-medium px-2 py-1 rounded bg-slate-100 text-slate-600">
                          {card.model_card_status}
                        </span>
                        <Icon name="chevron-right" className="w-4 h-4 text-slate-400 group-hover:text-emerald-600" />
                      </div>
                    </div>
                  </button>
                ))}
              </div>
            )}

            {/* ───── Measured coverage: cards that exist / models in scope ───── */}
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
              <div className="p-3 rounded-lg bg-white border border-slate-200">
                <div className="flex items-center gap-1.5">
                  <div className="text-[10px] text-slate-500 uppercase tracking-wide">Model cards</div>
                  {cards.status === 'ok' && <LiveDataBadge live={cardsLive} source="SageMaker" detail={cards.data.source} />}
                </div>
                <div className={`text-2xl font-bold mt-1 ${
                  cards.status !== 'ok' ? 'text-slate-400' : hasCards ? 'text-emerald-600' : 'text-amber-600'
                }`}>
                  {cards.status === 'ok' ? cards.data.total : cards.status === 'error' ? 'Unknown' : '…'}
                </div>
                <div className="text-[10px] text-slate-500">authored, from ListModelCards</div>
              </div>

              <div className="p-3 rounded-lg bg-white border border-slate-200">
                <div className="flex items-center gap-1.5">
                  <div className="text-[10px] text-slate-500 uppercase tracking-wide">Models in scope</div>
                  {catalog.status === 'ok' && <LiveDataBadge live={catalogLive} source="Bedrock" detail={catalog.data.source} />}
                </div>
                <div className={`text-2xl font-bold mt-1 ${catalog.status === 'ok' ? 'text-slate-800' : 'text-slate-400'}`}>
                  {catalogTotal ?? (catalog.status === 'error' ? 'Unknown' : '…')}
                </div>
                <div className="text-[10px] text-slate-500">
                  {catalog.status === 'ok'
                    ? `foundation models reachable (${catalog.data.active} active)`
                    : catalog.status === 'error'
                      ? 'Bedrock catalog read failed'
                      : 'reading Bedrock catalog…'}
                </div>
              </div>

              <div className="p-3 rounded-lg bg-white border border-slate-200">
                <div className="text-[10px] text-slate-500 uppercase tracking-wide">Art. 53 card coverage</div>
                {/* Only shown when BOTH reads succeeded. A percentage over a guessed
                    denominator would be a fabricated number under a measured label. */}
                <div className={`text-2xl font-bold mt-1 ${
                  coveragePct === null ? 'text-slate-400' : coveragePct > 0 ? 'text-emerald-600' : 'text-rose-600'
                }`}>
                  {coveragePct === null ? 'Unknown' : `${coveragePct}%`}
                </div>
                <div className="text-[10px] text-slate-500">
                  {coveragePct === null
                    ? 'needs both reads to succeed'
                    : `${cards.status === 'ok' ? cards.data.total : 0} of ${catalogTotal} models documented`}
                </div>
              </div>
            </div>

            {catalog.status === 'error' && (
              <div className="rounded-lg border border-rose-200 bg-rose-50 px-3 py-2.5">
                <div className="flex items-start gap-2">
                  <Icon name="exclamation-circle" className="w-4 h-4 text-rose-600 flex-shrink-0 mt-0.5" />
                  <span className="text-[11px] text-rose-800 leading-relaxed">
                    The Bedrock catalog read failed, so the number of models in scope for a card is unknown and no
                    coverage ratio is shown. <span className="font-mono">{catalog.message}</span>
                  </span>
                </div>
              </div>
            )}

            {/* ───── Which Article 53 fields the live catalog can actually fill ───── */}
            <div>
              <div className="flex items-center gap-2 mb-2">
                <Icon name="clipboard-document-check" className="w-4 h-4 text-slate-600" />
                <span className="text-sm font-semibold text-slate-800">
                  What the live Bedrock catalog can fill in a card
                </span>
                {catalog.status === 'ok' && (
                  <LiveDataBadge live={catalogLive} source="Bedrock" detail={`${catalog.data.source} — field availability`} />
                )}
              </div>
              <p className="text-[11px] text-slate-500 mb-3">
                The catalog is a real, populated read, but it only reaches identity and deployment reach. The fields
                marked <strong>No source</strong> are the ones Article 53 actually turns on — and they are the ones
                the removed sample card used to supply with authored prose.
              </p>
              <div className="overflow-x-auto">
                <table className="w-full text-sm">
                  <thead>
                    <tr className="text-[10px] text-slate-400 uppercase tracking-wide bg-slate-50/50">
                      <th scope="col" className="py-2 px-3 text-left font-medium">Card field</th>
                      <th scope="col" className="py-2 px-3 text-left font-medium">EU AI Act</th>
                      <th scope="col" className="py-2 px-3 text-left font-medium">Source available today</th>
                    </tr>
                  </thead>
                  <tbody>
                    {CATALOG_FIELD_COVERAGE.map(row => (
                      <tr key={row.field} className="border-t border-slate-100">
                        <td className="py-2 px-3 font-medium text-slate-800 text-[11px]">{row.field}</td>
                        <td className="py-2 px-3 text-[10px] text-slate-500">{row.euAiActRef}</td>
                        <td className="py-2 px-3">
                          {row.from ? (
                            <span className="text-[10px] font-mono text-emerald-700 bg-emerald-50 border border-emerald-200 rounded px-1.5 py-0.5">
                              {row.from}
                            </span>
                          ) : (
                            <span className="text-[10px] font-semibold text-slate-600 bg-slate-100 rounded px-1.5 py-0.5">
                              No source — must be authored
                            </span>
                          )}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>

            {/* ───── The worked example, behind a deliberate click ───── */}
            <div className="rounded-xl border-2 border-dashed border-amber-300 bg-amber-50/30 p-4">
              <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
                <div className="flex items-start gap-2">
                  <Icon name="academic-cap" className="w-4 h-4 text-amber-600 flex-shrink-0 mt-0.5" />
                  <div>
                    <div className="flex items-center gap-2 flex-wrap">
                      <span className="text-sm font-semibold text-amber-900">
                        Worked example — Article 53 card structure
                      </span>
                      <MockDataBadge integration="Illustrative card for a placeholder model — no real model was documented" />
                    </div>
                    <p className="text-[11px] text-amber-800 mt-1 leading-relaxed max-w-2xl">
                      A fully populated card for a placeholder model, to show what each Article 53 section contains
                      and how completeness is scored. Every value in it is authored — the training-data summary,
                      FLOPs count, carbon estimate and benchmark scores describe nothing real, and the model is
                      deliberately not a real vendor's.
                    </p>
                  </div>
                </div>
                <div className="flex flex-wrap gap-2 flex-shrink-0">
                  <button
                    onClick={() => setExampleVariant('standard')}
                    className="px-3 py-1.5 rounded-lg bg-amber-600 text-white text-[11px] font-medium hover:bg-amber-700 transition-colors"
                  >
                    Open example card
                  </button>
                  <button
                    onClick={() => setExampleVariant('systemic')}
                    className="px-3 py-1.5 rounded-lg bg-white border border-amber-300 text-amber-800 text-[11px] font-medium hover:bg-amber-100 transition-colors"
                  >
                    Systemic-risk variant (Art. 51)
                  </button>
                </div>
              </div>
            </div>

            {/* Explanation Card */}
            <div className="p-4 rounded-xl bg-blue-50/50 border border-blue-200">
              <div className="flex items-start gap-3">
                <Icon name="information-circle" className="w-5 h-5 text-blue-600 flex-shrink-0 mt-0.5" />
                <div>
                  <div className="text-xs font-semibold text-blue-800 mb-1">EU AI Act Article 53 Requirements</div>
                  <div className="text-xs text-blue-700 space-y-1">
                    <p>
                      Providers of General-Purpose AI (GPAI) models must maintain transparency documentation including:
                    </p>
                    <ul className="list-disc list-inside ml-2 space-y-0.5">
                      <li>Model identity, capabilities, and intended purpose</li>
                      <li>Training data summary (types, sources, methodology)</li>
                      <li>Evaluation results and known limitations</li>
                      <li>Compute resources and environmental impact</li>
                      <li>Risk mitigations and safety measures</li>
                    </ul>
                    <p className="pt-1 font-medium">
                      Models exceeding 10^25 FLOPs have additional obligations under Article 51 (systemic risk).
                    </p>
                  </div>
                </div>
              </div>
            </div>

            {/* The "Foundation Models in Registry" list and the "Cards Complete / Cards
                Partial / Systemic Risk Models" tiles stood here, both driven entirely by
                GPAI_MODELS_REGISTRY. The list is replaced by the measured card inventory
                above; the tiles are replaced by the coverage row, where the numerator comes
                from ListModelCards and the denominator from the Bedrock catalog. */}

            {catalog.status === 'ok' && catalog.data.providers.length > 0 && (
              <div className="pt-4 border-t border-slate-100">
                <div className="flex items-center gap-2 mb-2">
                  <Icon name="cpu-chip" className="w-4 h-4 text-slate-600" />
                  <span className="text-sm font-semibold text-slate-800">GPAI providers in scope</span>
                  <LiveDataBadge live={catalogLive} source="Bedrock" detail={catalog.data.source} />
                </div>
                <p className="text-[11px] text-slate-500 mb-2">
                  Every provider with at least one reachable foundation model in this account. Each is a GPAI
                  provider whose models would need Article 53 documentation if placed on the EU market.
                </p>
                <div className="flex flex-wrap gap-1.5">
                  {catalog.data.providers.map(p => (
                    <span key={p} className="text-[11px] px-2 py-1 rounded-lg bg-slate-100 text-slate-700 border border-slate-200">
                      {p}
                    </span>
                  ))}
                </div>
                {catalog.data.note && (
                  <p className="text-[10px] text-slate-400 mt-2 italic">{catalog.data.note}</p>
                )}
              </div>
            )}
          </div>
        </div>
      </div>
    );
  }

  // ─────────────────────────── Model Card Detail View ───────────────────────────

  if (!modelData) {
    return <div className="text-center py-8 text-slate-500">Loading model data...</div>;
  }

  const currentSection = CARD_SECTIONS.find(s => s.id === activeSection);

  // The entire detail view is the worked example — it is only reachable from the example
  // buttons in the inventory view. The dashed frame and the banner inside it travel with a
  // screenshot, which the old header badge-free title did not.
  return (
    <div className={embedded ? '' : 'p-6'}>
      <div className="rounded-xl border-2 border-dashed border-amber-300 bg-amber-50/30 p-3 space-y-3">
        <div className="rounded-lg bg-amber-100/70 border border-amber-300 px-3 py-2.5">
          <div className="flex items-start gap-2">
            <Icon name="exclamation-triangle" className="w-4 h-4 text-amber-700 flex-shrink-0 mt-0.5" />
            <span className="text-[11px] text-amber-900 leading-relaxed">
              <strong>Worked example — not a real model card.</strong> This is a placeholder model. Its training-data
              summary, compute and carbon figures, benchmark scores and systemic-risk assessment are authored to show
              the Article 53 structure and the completeness scoring. SageMaker holds{' '}
              {cards.status === 'ok' ? <strong>{cards.data.total}</strong> : 'an unknown number of'} real model
              card{cards.status === 'ok' && cards.data.total === 1 ? '' : 's'}, and none of this content came from
              one. Do not file or quote it.
            </span>
          </div>
        </div>

      <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 shadow-sm overflow-hidden">
        {/* Header */}
        <div className="px-5 py-4 border-b border-slate-100">
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-3">
              <div className="w-10 h-10 rounded-lg bg-amber-100 flex items-center justify-center">
                <Icon name="document-text" className="w-5 h-5 text-amber-600" strokeWidth={2} />
              </div>
              <div>
                <div className="flex items-center gap-2 flex-wrap">
                  <h2 className="text-lg font-semibold text-slate-900">{modelData.identity.name}</h2>
                  <span className="text-[9px] px-1.5 py-0.5 rounded bg-amber-100 text-amber-700 font-semibold">
                    EU AI Act Art. 53
                  </span>
                  {modelData.systemicRisk && (
                    <span className="text-[9px] px-1.5 py-0.5 rounded bg-rose-100 text-rose-700 font-semibold">
                      SYSTEMIC RISK (EXAMPLE)
                    </span>
                  )}
                  <MockDataBadge integration="Illustrative card for a placeholder model — every field below is authored" />
                </div>
                <p className="text-sm text-slate-500">v{modelData.identity.version} | {modelData.identity.provider}</p>
              </div>
            </div>
            <div className="flex items-center gap-2">
              <button
                onClick={() => setExampleVariant(null)}
                className="text-xs px-3 py-1.5 rounded-lg bg-slate-100 text-slate-600 hover:bg-slate-200 transition-colors"
              >
                Back to inventory
              </button>
              {onClose && (
                <button onClick={onClose} className="text-slate-400 hover:text-slate-600">
                  <Icon name="x-mark" className="w-5 h-5" />
                </button>
              )}
            </div>
          </div>

          {/* Completeness Bar — scores the EXAMPLE's own fields, nothing in this account. */}
          <div className="mt-4">
            <div className="flex items-center justify-between mb-2">
              <span className="text-xs text-slate-500">Example card completeness</span>
              <span className={`text-xs font-semibold ${
                completeness.percentage >= 80 ? 'text-emerald-600' :
                completeness.percentage >= 50 ? 'text-amber-600' :
                'text-rose-600'
              }`}>
                {completeness.percentage}%
              </span>
            </div>
            <div className="h-2 bg-slate-100 rounded-full overflow-hidden">
              <div
                className={`h-full rounded-full transition-all ${
                  completeness.percentage >= 80 ? 'bg-emerald-500' :
                  completeness.percentage >= 50 ? 'bg-amber-500' :
                  'bg-rose-500'
                }`}
                style={{ width: `${completeness.percentage}%` }}
              />
            </div>
          </div>

          {/* Section Tabs */}
          <div className="mt-4 flex flex-wrap gap-1.5">
            {CARD_SECTIONS.map(section => {
              const status = completeness.sectionStatus[section.id];
              const isActive = activeSection === section.id;
              const isSystemic = section.id === 'systemic';

              if (isSystemic && !modelData.systemicRisk) return null;

              return (
                <button
                  key={section.id}
                  onClick={() => setActiveSection(section.id)}
                  className={`px-2.5 py-1.5 rounded-lg text-[10px] font-medium transition-all flex items-center gap-1.5 ${
                    isActive
                      ? 'bg-amber-100 text-amber-800 ring-2 ring-amber-300 ring-offset-1'
                      : status === 'complete'
                      ? 'bg-emerald-50 text-emerald-700 hover:bg-emerald-100'
                      : status === 'partial'
                      ? 'bg-amber-50 text-amber-700 hover:bg-amber-100'
                      : 'bg-slate-100 text-slate-500 hover:bg-slate-200'
                  }`}
                >
                  <Icon name={section.icon} className="w-3 h-3" />
                  {section.name}
                  {status === 'complete' && <Icon name="check" className="w-2.5 h-2.5 text-emerald-600" />}
                </button>
              );
            })}
          </div>
        </div>

        {/* Content Area */}
        <div className="p-5">
          {currentSection && (
            <div className="mb-4 p-3 rounded-lg bg-slate-50 border border-slate-200">
              <div className="flex items-center gap-2 mb-1">
                <Icon name={currentSection.icon} className="w-4 h-4 text-slate-600" />
                <span className="text-sm font-semibold text-slate-800">{currentSection.name}</span>
                <span className="text-[9px] px-1.5 py-0.5 rounded bg-slate-200 text-slate-600">{currentSection.euAiActRef}</span>
              </div>
              <p className="text-xs text-slate-500">{currentSection.description}</p>
            </div>
          )}

          {/* Section Content */}
          {activeSection === 'identity' && (
            <div className="space-y-4">
              <div className="grid grid-cols-2 md:grid-cols-3 gap-4">
                <div className="p-3 rounded-lg bg-white border border-slate-200">
                  <div className="text-[10px] text-slate-500 uppercase tracking-wide">Model Name</div>
                  <div className="text-sm font-semibold text-slate-800 mt-1">{modelData.identity.name}</div>
                </div>
                <div className="p-3 rounded-lg bg-white border border-slate-200">
                  <div className="text-[10px] text-slate-500 uppercase tracking-wide">Version</div>
                  <div className="text-sm font-semibold text-slate-800 mt-1">{modelData.identity.version}</div>
                </div>
                <div className="p-3 rounded-lg bg-white border border-slate-200">
                  <div className="text-[10px] text-slate-500 uppercase tracking-wide">Provider</div>
                  <div className="text-sm font-semibold text-slate-800 mt-1">{modelData.identity.provider}</div>
                </div>
                <div className="p-3 rounded-lg bg-white border border-slate-200">
                  <div className="text-[10px] text-slate-500 uppercase tracking-wide">Release Date</div>
                  <div className="text-sm font-semibold text-slate-800 mt-1">{modelData.identity.releaseDate}</div>
                </div>
                <div className="p-3 rounded-lg bg-white border border-slate-200">
                  <div className="text-[10px] text-slate-500 uppercase tracking-wide">Model Family</div>
                  <div className="text-sm font-semibold text-slate-800 mt-1">{modelData.identity.modelFamily}</div>
                </div>
                <div className="p-3 rounded-lg bg-white border border-slate-200">
                  <div className="text-[10px] text-slate-500 uppercase tracking-wide">EU Database ID</div>
                  <div className="text-sm font-semibold text-slate-800 mt-1">{modelData.identity.euDatabaseId || 'Pending'}</div>
                </div>
              </div>
            </div>
          )}

          {activeSection === 'intended-use' && (
            <div className="space-y-4">
              <div>
                <div className="text-xs font-semibold text-slate-700 mb-2">Intended Purposes</div>
                <div className="flex flex-wrap gap-2">
                  {modelData.intendedUse.purposes.map((purpose, idx) => (
                    <span key={idx} className="text-xs px-2 py-1 rounded-lg bg-emerald-50 text-emerald-700 border border-emerald-200">
                      {purpose}
                    </span>
                  ))}
                </div>
              </div>
              <div>
                <div className="text-xs font-semibold text-slate-700 mb-2">Supported Domains</div>
                <div className="flex flex-wrap gap-2">
                  {modelData.intendedUse.domains.map((domain, idx) => (
                    <span key={idx} className="text-xs px-2 py-1 rounded-lg bg-blue-50 text-blue-700 border border-blue-200">
                      {domain}
                    </span>
                  ))}
                </div>
              </div>
              <div>
                <div className="text-xs font-semibold text-slate-700 mb-2">Use Limitations</div>
                <ul className="space-y-1.5">
                  {modelData.intendedUse.limitations.map((limitation, idx) => (
                    <li key={idx} className="flex items-start gap-2 text-xs text-amber-700">
                      <Icon name="exclamation-triangle" className="w-3.5 h-3.5 mt-0.5 flex-shrink-0" />
                      {limitation}
                    </li>
                  ))}
                </ul>
              </div>
              <div className="p-3 rounded-lg bg-rose-50 border border-rose-200">
                <div className="text-xs font-semibold text-rose-800 mb-2">Prohibited Uses</div>
                <ul className="space-y-1.5">
                  {modelData.intendedUse.prohibitedUses.map((use, idx) => (
                    <li key={idx} className="flex items-start gap-2 text-xs text-rose-700">
                      <Icon name="no-symbol" className="w-3.5 h-3.5 mt-0.5 flex-shrink-0" />
                      {use}
                    </li>
                  ))}
                </ul>
              </div>
            </div>
          )}

          {activeSection === 'training-data' && (
            <div className="space-y-4">
              <div className="grid grid-cols-2 gap-4">
                <div className="p-3 rounded-lg bg-white border border-slate-200">
                  <div className="text-[10px] text-slate-500 uppercase tracking-wide">Dataset Size</div>
                  <div className="text-lg font-bold text-slate-800 mt-1">{modelData.trainingData.size}</div>
                </div>
                <div className="p-3 rounded-lg bg-white border border-slate-200">
                  <div className="text-[10px] text-slate-500 uppercase tracking-wide">Knowledge Cutoff</div>
                  <div className="text-lg font-bold text-slate-800 mt-1">{modelData.trainingData.cutoffDate}</div>
                </div>
              </div>
              <div>
                <div className="text-xs font-semibold text-slate-700 mb-2">Data Sources</div>
                <div className="flex flex-wrap gap-2">
                  {modelData.trainingData.sources.map((source, idx) => (
                    <span key={idx} className="text-xs px-2 py-1 rounded-lg bg-slate-100 text-slate-700 border border-slate-200">
                      {source}
                    </span>
                  ))}
                </div>
              </div>
              <div>
                <div className="text-xs font-semibold text-slate-700 mb-2">Languages</div>
                <div className="flex flex-wrap gap-2">
                  {modelData.trainingData.languages.map((lang, idx) => (
                    <span key={idx} className="text-xs px-2 py-1 rounded-lg bg-violet-50 text-violet-700 border border-violet-200">
                      {lang}
                    </span>
                  ))}
                </div>
              </div>
              <div>
                <div className="text-xs font-semibold text-slate-700 mb-2">Preprocessing Steps</div>
                <ol className="space-y-1.5">
                  {modelData.trainingData.preprocessing.map((step, idx) => (
                    <li key={idx} className="flex items-start gap-2 text-xs text-slate-600">
                      <span className="w-5 h-5 rounded-full bg-slate-200 text-slate-600 flex items-center justify-center text-[10px] font-semibold flex-shrink-0">
                        {idx + 1}
                      </span>
                      {step}
                    </li>
                  ))}
                </ol>
              </div>
              <div className="p-3 rounded-lg bg-blue-50 border border-blue-200">
                <div className="text-xs font-semibold text-blue-800 mb-1">Personal Data Handling</div>
                <p className="text-xs text-blue-700">{modelData.trainingData.personalDataHandling}</p>
              </div>
            </div>
          )}

          {activeSection === 'provenance' && modelData.provenance && (
            <div className="space-y-4">
              {/* Base Model Info */}
              {modelData.provenance.baseModelId && (
                <div className="p-4 rounded-lg bg-violet-50 border border-violet-200">
                  <div className="text-xs font-semibold text-violet-800 mb-3">Base Model Lineage</div>
                  <div className="grid grid-cols-2 md:grid-cols-3 gap-3">
                    <div>
                      <div className="text-[10px] text-violet-600 uppercase">Base Model</div>
                      <div className="text-sm font-semibold text-violet-800">{modelData.provenance.baseModelName || modelData.provenance.baseModelId}</div>
                    </div>
                    <div>
                      <div className="text-[10px] text-violet-600 uppercase">Version</div>
                      <div className="text-sm font-semibold text-violet-800">{modelData.provenance.baseModelVersion || '—'}</div>
                    </div>
                    <div>
                      <div className="text-[10px] text-violet-600 uppercase">Model ID</div>
                      <div className="text-xs font-mono text-violet-700 break-all">{modelData.provenance.baseModelId}</div>
                    </div>
                  </div>
                </div>
              )}

              {/* License & Model Hash (Model Hash is unset until a real server-computed digest exists) */}
              <div className="grid grid-cols-2 gap-4">
                <div className="p-3 rounded-lg bg-white border border-slate-200">
                  <div className="text-[10px] text-slate-500 uppercase tracking-wide">License (SPDX)</div>
                  <div className="text-sm font-semibold text-slate-800 mt-1">{modelData.provenance.licenseSpdx || 'Not specified'}</div>
                  {modelData.provenance.licenseUrl && (
                    <a href={modelData.provenance.licenseUrl} target="_blank" rel="noopener noreferrer" className="text-[10px] text-blue-600 hover:text-blue-700 mt-1 inline-flex items-center gap-1">
                      <Icon name="arrow-top-right-on-square" className="w-3 h-3" />
                      View License
                    </a>
                  )}
                </div>
                <div className="p-3 rounded-lg bg-white border border-slate-200">
                  <div className="text-[10px] text-slate-500 uppercase tracking-wide">Model Hash</div>
                  <div className="text-xs font-mono text-slate-600 mt-1 break-all">{modelData.provenance.modelHash || 'Not computed'}</div>
                </div>
              </div>

              {/* Training Data Sources */}
              <div>
                <div className="text-xs font-semibold text-slate-700 mb-3">Training Data Sources (SBOM)</div>
                <div className="space-y-2">
                  {modelData.provenance.trainingDataSources.map((source, idx) => (
                    <div key={idx} className="p-3 rounded-lg bg-white border border-slate-200">
                      <div className="flex items-start justify-between mb-2">
                        <div>
                          <div className="text-sm font-medium text-slate-800">{source.name}</div>
                          {source.uri && <div className="text-[10px] font-mono text-slate-400 mt-0.5">{source.uri}</div>}
                        </div>
                        <div className="flex items-center gap-2">
                          <span className={`text-[9px] px-1.5 py-0.5 rounded font-medium ${
                            source.type === 'internal' ? 'bg-blue-100 text-blue-700' :
                            source.type === 'licensed' ? 'bg-violet-100 text-violet-700' :
                            source.type === 'public' ? 'bg-emerald-100 text-emerald-700' :
                            'bg-amber-100 text-amber-700'
                          }`}>
                            {source.type}
                          </span>
                          <span className={`text-[9px] px-1.5 py-0.5 rounded font-medium ${
                            source.sensitivityLevel === 'restricted' ? 'bg-rose-100 text-rose-700' :
                            source.sensitivityLevel === 'confidential' ? 'bg-amber-100 text-amber-700' :
                            source.sensitivityLevel === 'internal' ? 'bg-blue-100 text-blue-700' :
                            'bg-slate-100 text-slate-600'
                          }`}>
                            {source.sensitivityLevel}
                          </span>
                        </div>
                      </div>
                      <div className="grid grid-cols-2 md:grid-cols-4 gap-2 text-[10px]">
                        {source.version && (
                          <div>
                            <span className="text-slate-400">Version:</span>
                            <span className="text-slate-600 ml-1">{source.version}</span>
                          </div>
                        )}
                        {source.license && (
                          <div>
                            <span className="text-slate-400">License:</span>
                            <span className="text-slate-600 ml-1">{source.license}</span>
                          </div>
                        )}
                        {source.recordCount && (
                          <div>
                            <span className="text-slate-400">Size:</span>
                            <span className="text-slate-600 ml-1">{source.recordCount}</span>
                          </div>
                        )}
                        {source.piiHandling && (
                          <div className="col-span-2">
                            <span className="text-slate-400">PII:</span>
                            <span className="text-slate-600 ml-1">{source.piiHandling}</span>
                          </div>
                        )}
                      </div>
                    </div>
                  ))}
                </div>
              </div>

              {/* Supplier Info */}
              {modelData.provenance.supplierInfo && (
                <div className="p-4 rounded-lg bg-slate-50 border border-slate-200">
                  <div className="text-xs font-semibold text-slate-700 mb-3">Supplier Information</div>
                  <div className="grid grid-cols-2 md:grid-cols-3 gap-4">
                    <div>
                      <div className="text-[10px] text-slate-500 uppercase">Supplier</div>
                      <div className="text-sm font-medium text-slate-800">{modelData.provenance.supplierInfo.name}</div>
                    </div>
                    {modelData.provenance.supplierInfo.contactEmail && (
                      <div>
                        <div className="text-[10px] text-slate-500 uppercase">Contact</div>
                        <div className="text-xs text-slate-600">{modelData.provenance.supplierInfo.contactEmail}</div>
                      </div>
                    )}
                    {modelData.provenance.supplierInfo.securityAssessment && (
                      <div>
                        <div className="text-[10px] text-slate-500 uppercase">Security Assessment</div>
                        <span className={`text-[10px] px-1.5 py-0.5 rounded font-medium ${
                          modelData.provenance.supplierInfo.securityAssessment === 'approved' ? 'bg-emerald-100 text-emerald-700' :
                          modelData.provenance.supplierInfo.securityAssessment === 'pending' ? 'bg-amber-100 text-amber-700' :
                          'bg-slate-100 text-slate-600'
                        }`}>
                          {modelData.provenance.supplierInfo.securityAssessment}
                        </span>
                      </div>
                    )}
                    {modelData.provenance.supplierInfo.lastAssessmentDate && (
                      <div>
                        <div className="text-[10px] text-slate-500 uppercase">Last Assessment</div>
                        <div className="text-xs text-slate-600">{modelData.provenance.supplierInfo.lastAssessmentDate}</div>
                      </div>
                    )}
                    {modelData.provenance.supplierInfo.contractExpiry && (
                      <div>
                        <div className="text-[10px] text-slate-500 uppercase">Contract Expiry</div>
                        <div className="text-xs text-slate-600">{modelData.provenance.supplierInfo.contractExpiry}</div>
                      </div>
                    )}
                  </div>
                </div>
              )}

              {/* Fine-Tuning Info */}
              {modelData.provenance.fineTuningInfo && (
                <div className="p-4 rounded-lg bg-amber-50 border border-amber-200">
                  <div className="text-xs font-semibold text-amber-800 mb-3">Fine-Tuning Details</div>
                  <div className="grid grid-cols-2 md:grid-cols-4 gap-4 mb-3">
                    {modelData.provenance.fineTuningInfo.jobId && (
                      <div>
                        <div className="text-[10px] text-amber-600 uppercase">Job ID</div>
                        <div className="text-xs font-mono text-amber-700">{modelData.provenance.fineTuningInfo.jobId}</div>
                      </div>
                    )}
                    <div>
                      <div className="text-[10px] text-amber-600 uppercase">Start Date</div>
                      <div className="text-xs text-amber-700">{modelData.provenance.fineTuningInfo.startDate}</div>
                    </div>
                    {modelData.provenance.fineTuningInfo.completionDate && (
                      <div>
                        <div className="text-[10px] text-amber-600 uppercase">Completion</div>
                        <div className="text-xs text-amber-700">{modelData.provenance.fineTuningInfo.completionDate}</div>
                      </div>
                    )}
                    {modelData.provenance.fineTuningInfo.epochs && (
                      <div>
                        <div className="text-[10px] text-amber-600 uppercase">Epochs</div>
                        <div className="text-sm font-semibold text-amber-800">{modelData.provenance.fineTuningInfo.epochs}</div>
                      </div>
                    )}
                  </div>
                  <div className="grid grid-cols-2 gap-4">
                    {modelData.provenance.fineTuningInfo.trainingLoss !== undefined && (
                      <div>
                        <div className="text-[10px] text-amber-600 uppercase">Training Loss</div>
                        <div className="text-sm font-mono text-amber-800">{modelData.provenance.fineTuningInfo.trainingLoss}</div>
                      </div>
                    )}
                    {modelData.provenance.fineTuningInfo.validationLoss !== undefined && (
                      <div>
                        <div className="text-[10px] text-amber-600 uppercase">Validation Loss</div>
                        <div className="text-sm font-mono text-amber-800">{modelData.provenance.fineTuningInfo.validationLoss}</div>
                      </div>
                    )}
                  </div>
                  {modelData.provenance.fineTuningInfo.hyperparameters && Object.keys(modelData.provenance.fineTuningInfo.hyperparameters).length > 0 && (
                    <div className="mt-3 pt-3 border-t border-amber-200">
                      <div className="text-[10px] text-amber-600 uppercase mb-2">Hyperparameters</div>
                      <div className="flex flex-wrap gap-2">
                        {Object.entries(modelData.provenance.fineTuningInfo.hyperparameters).map(([key, value]) => (
                          <span key={key} className="text-[10px] px-2 py-1 rounded bg-white/50 text-amber-700 border border-amber-200">
                            <span className="font-medium">{key}:</span> {value}
                          </span>
                        ))}
                      </div>
                    </div>
                  )}
                </div>
              )}

              {/* Differential Privacy */}
              {modelData.provenance.differentialPrivacy && (
                <div className="p-4 rounded-lg bg-violet-50 border border-violet-200">
                  <div className="flex items-center justify-between mb-3">
                    <div className="text-xs font-semibold text-violet-800">Differential Privacy</div>
                    <span className={`text-[9px] px-2 py-0.5 rounded-full font-semibold ${
                      modelData.provenance.differentialPrivacy.enabled
                        ? 'bg-emerald-100 text-emerald-700'
                        : 'bg-slate-100 text-slate-600'
                    }`}>
                      {modelData.provenance.differentialPrivacy.enabled ? 'Enabled' : 'Disabled'}
                    </span>
                  </div>
                  <div className="grid grid-cols-2 md:grid-cols-4 gap-4 mb-3">
                    <div>
                      <div className="text-[10px] text-violet-600 uppercase">Mechanism</div>
                      <div className="text-sm font-semibold text-violet-800">{modelData.provenance.differentialPrivacy.mechanism}</div>
                    </div>
                    <div>
                      <div className="text-[10px] text-violet-600 uppercase">Privacy Budget (ε)</div>
                      <div className="flex items-center gap-2">
                        <span className="text-sm font-mono font-semibold text-violet-800">{modelData.provenance.differentialPrivacy.epsilon}</span>
                        <span className={`text-[9px] px-1.5 py-0.5 rounded ${
                          modelData.provenance.differentialPrivacy.epsilon <= 1 ? 'bg-emerald-100 text-emerald-700' :
                          modelData.provenance.differentialPrivacy.epsilon <= 3 ? 'bg-amber-100 text-amber-700' :
                          'bg-rose-100 text-rose-700'
                        }`}>
                          {modelData.provenance.differentialPrivacy.epsilon <= 1 ? 'NIST Low Risk' :
                           modelData.provenance.differentialPrivacy.epsilon <= 3 ? 'Moderate' : 'High ε'}
                        </span>
                      </div>
                    </div>
                    {modelData.provenance.differentialPrivacy.delta && (
                      <div>
                        <div className="text-[10px] text-violet-600 uppercase">Delta (δ)</div>
                        <div className="text-sm font-mono text-violet-800">{modelData.provenance.differentialPrivacy.delta.toExponential(0)}</div>
                      </div>
                    )}
                    {modelData.provenance.differentialPrivacy.noiseMultiplier && (
                      <div>
                        <div className="text-[10px] text-violet-600 uppercase">Noise Multiplier</div>
                        <div className="text-sm font-mono text-violet-800">{modelData.provenance.differentialPrivacy.noiseMultiplier}</div>
                      </div>
                    )}
                  </div>
                  {modelData.provenance.differentialPrivacy.maxGradNorm && (
                    <div className="text-xs text-violet-600">
                      <span className="font-medium">Gradient Clipping:</span> max L2 norm = {modelData.provenance.differentialPrivacy.maxGradNorm}
                    </div>
                  )}
                </div>
              )}

              {/* Privacy Risk Assessment */}
              {modelData.provenance.privacyRisk && (
                <div className="p-4 rounded-lg bg-rose-50 border border-rose-200">
                  <div className="text-xs font-semibold text-rose-800 mb-3">Privacy Risk Assessment</div>
                  <div className="grid grid-cols-2 gap-4 mb-3">
                    <div>
                      <div className="text-[10px] text-rose-600 uppercase">Membership Inference Risk</div>
                      <span className={`text-xs font-semibold px-2 py-0.5 rounded ${
                        modelData.provenance.privacyRisk.membershipInferenceRisk === 'low' ? 'bg-emerald-100 text-emerald-700' :
                        modelData.provenance.privacyRisk.membershipInferenceRisk === 'medium' ? 'bg-amber-100 text-amber-700' :
                        modelData.provenance.privacyRisk.membershipInferenceRisk === 'high' ? 'bg-orange-100 text-orange-700' :
                        modelData.provenance.privacyRisk.membershipInferenceRisk === 'critical' ? 'bg-rose-100 text-rose-700' :
                        'bg-slate-100 text-slate-600'
                      }`}>
                        {modelData.provenance.privacyRisk.membershipInferenceRisk.toUpperCase()}
                      </span>
                    </div>
                    <div>
                      <div className="text-[10px] text-rose-600 uppercase">Data Extraction Risk</div>
                      <span className={`text-xs font-semibold px-2 py-0.5 rounded ${
                        modelData.provenance.privacyRisk.dataExtractionRisk === 'low' ? 'bg-emerald-100 text-emerald-700' :
                        modelData.provenance.privacyRisk.dataExtractionRisk === 'medium' ? 'bg-amber-100 text-amber-700' :
                        modelData.provenance.privacyRisk.dataExtractionRisk === 'high' ? 'bg-orange-100 text-orange-700' :
                        modelData.provenance.privacyRisk.dataExtractionRisk === 'critical' ? 'bg-rose-100 text-rose-700' :
                        'bg-slate-100 text-slate-600'
                      }`}>
                        {modelData.provenance.privacyRisk.dataExtractionRisk.toUpperCase()}
                      </span>
                    </div>
                  </div>
                  {modelData.provenance.privacyRisk.assessmentMethod && (
                    <div className="text-xs text-rose-600 mb-2">
                      <span className="font-medium">Assessment Method:</span> {modelData.provenance.privacyRisk.assessmentMethod}
                    </div>
                  )}
                  {modelData.provenance.privacyRisk.mitigations && modelData.provenance.privacyRisk.mitigations.length > 0 && (
                    <div className="mt-3 pt-3 border-t border-rose-200">
                      <div className="text-[10px] text-rose-600 uppercase mb-2">Privacy Mitigations</div>
                      <div className="flex flex-wrap gap-2">
                        {modelData.provenance.privacyRisk.mitigations.map((mit, idx) => (
                          <span key={idx} className="text-[10px] px-2 py-1 rounded bg-white/50 text-rose-700 border border-rose-200 flex items-center gap-1">
                            <Icon name="shield-check" className="w-3 h-3" />
                            {mit}
                          </span>
                        ))}
                      </div>
                    </div>
                  )}
                  {modelData.provenance.privacyRisk.lastAssessmentDate && (
                    <div className="mt-2 text-[10px] text-rose-500">
                      Last assessed: {new Date(modelData.provenance.privacyRisk.lastAssessmentDate).toLocaleDateString()}
                    </div>
                  )}
                </div>
              )}
            </div>
          )}

          {activeSection === 'provenance' && !modelData.provenance && (
            <div className="p-6 text-center rounded-lg bg-slate-50 border border-slate-200">
              <Icon name="link" className="w-8 h-8 text-slate-400 mx-auto mb-2" />
              <div className="text-sm font-medium text-slate-600">Provenance data not available</div>
              <div className="text-xs text-slate-400 mt-1">Add training data sources and supplier info to complete this section</div>
            </div>
          )}

          {activeSection === 'capabilities' && (
            <div className="space-y-3">
              {modelData.capabilities.map((cap, idx) => (
                <div key={idx} className="p-3 rounded-lg bg-white border border-slate-200">
                  <div className="flex items-center justify-between mb-1">
                    <span className="text-sm font-semibold text-slate-800">{cap.name}</span>
                    <span className={`text-[9px] font-semibold px-1.5 py-0.5 rounded ${
                      cap.level === 'advanced' ? 'bg-emerald-100 text-emerald-700' :
                      cap.level === 'intermediate' ? 'bg-blue-100 text-blue-700' :
                      'bg-slate-100 text-slate-600'
                    }`}>
                      {cap.level}
                    </span>
                  </div>
                  <p className="text-xs text-slate-500">{cap.description}</p>
                </div>
              ))}
            </div>
          )}

          {activeSection === 'limitations' && (
            <div className="space-y-3">
              {modelData.limitations.map((lim, idx) => (
                <div key={idx} className="p-3 rounded-lg bg-amber-50 border border-amber-200">
                  <div className="text-xs font-semibold text-amber-800 mb-1">{lim.area}</div>
                  <p className="text-xs text-amber-700 mb-2">{lim.description}</p>
                  <div className="flex items-start gap-2 text-xs text-slate-600 bg-white/50 p-2 rounded">
                    <Icon name="light-bulb" className="w-3.5 h-3.5 mt-0.5 flex-shrink-0 text-slate-500" />
                    <span><strong>Mitigation:</strong> {lim.mitigationAdvice}</span>
                  </div>
                </div>
              ))}
            </div>
          )}

          {activeSection === 'evaluations' && (
            <div className="space-y-4">
              <div>
                <div className="text-xs font-semibold text-slate-700 mb-3">Benchmark Results</div>
                <div className="overflow-x-auto">
                  <table className="w-full text-xs">
                    <thead className="bg-slate-50">
                      <tr>
                        <th className="px-3 py-2 text-left font-semibold text-slate-700">Benchmark</th>
                        <th className="px-3 py-2 text-center font-semibold text-slate-700">Score</th>
                        <th className="px-3 py-2 text-left font-semibold text-slate-700">Date</th>
                        <th className="px-3 py-2 text-left font-semibold text-slate-700">Methodology</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-100">
                      {modelData.evaluations.map((eval_, idx) => (
                        <tr key={idx} className="hover:bg-slate-50/50">
                          <td className="px-3 py-2 font-medium text-slate-800">{eval_.benchmark}</td>
                          <td className="px-3 py-2 text-center font-bold text-emerald-600">{eval_.score}</td>
                          <td className="px-3 py-2 text-slate-500">{eval_.date}</td>
                          <td className="px-3 py-2 text-slate-500">{eval_.methodology}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
              <div>
                <div className="text-xs font-semibold text-slate-700 mb-3">Safety Evaluations</div>
                <div className="space-y-2">
                  {modelData.safetyEvaluations.map((eval_, idx) => (
                    <div key={idx} className="flex items-start gap-3 p-3 rounded-lg bg-white border border-slate-200">
                      <div className={`w-6 h-6 rounded-full flex items-center justify-center flex-shrink-0 ${
                        eval_.result === 'pass' ? 'bg-emerald-100' :
                        eval_.result === 'conditional' ? 'bg-amber-100' :
                        'bg-rose-100'
                      }`}>
                        {eval_.result === 'pass' ? (
                          <Icon name="check" className="w-3.5 h-3.5 text-emerald-600" />
                        ) : eval_.result === 'conditional' ? (
                          <Icon name="exclamation-triangle" className="w-3.5 h-3.5 text-amber-600" />
                        ) : (
                          <Icon name="x-mark" className="w-3.5 h-3.5 text-rose-600" />
                        )}
                      </div>
                      <div className="flex-1">
                        <div className="flex items-center gap-2">
                          <span className="text-xs font-semibold text-slate-800">{eval_.category}</span>
                          <span className={`text-[9px] px-1.5 py-0.5 rounded ${
                            eval_.result === 'pass' ? 'bg-emerald-100 text-emerald-700' :
                            eval_.result === 'conditional' ? 'bg-amber-100 text-amber-700' :
                            'bg-rose-100 text-rose-700'
                          }`}>
                            {eval_.result === 'pass' ? 'Pass' : eval_.result === 'conditional' ? 'Conditional' : 'Fail'}
                          </span>
                        </div>
                        <p className="text-xs text-slate-500 mt-0.5">{eval_.details}</p>
                      </div>
                    </div>
                  ))}
                </div>
              </div>
            </div>
          )}

          {activeSection === 'compute' && (
            <div className="space-y-4">
              <div className="grid grid-cols-2 md:grid-cols-3 gap-4">
                <div className="p-4 rounded-lg bg-violet-50 border border-violet-200">
                  <div className="text-[10px] text-violet-600 uppercase tracking-wide">Training Compute</div>
                  <div className="text-lg font-bold text-violet-800 mt-1">{modelData.compute.trainingCompute}</div>
                </div>
                <div className={`p-4 rounded-lg border ${
                  modelData.compute.isSystemicRiskThreshold
                    ? 'bg-rose-50 border-rose-200'
                    : 'bg-emerald-50 border-emerald-200'
                }`}>
                  <div className={`text-[10px] uppercase tracking-wide ${
                    modelData.compute.isSystemicRiskThreshold ? 'text-rose-600' : 'text-emerald-600'
                  }`}>
                    Systemic Risk Threshold
                  </div>
                  <div className={`text-lg font-bold mt-1 ${
                    modelData.compute.isSystemicRiskThreshold ? 'text-rose-800' : 'text-emerald-800'
                  }`}>
                    {modelData.compute.isSystemicRiskThreshold ? 'Exceeds' : 'Below'}
                  </div>
                  <div className="text-[9px] text-slate-500 mt-0.5">&gt;10^25 FLOPs threshold</div>
                </div>
                <div className="p-4 rounded-lg bg-blue-50 border border-blue-200">
                  <div className="text-[10px] text-blue-600 uppercase tracking-wide">Hardware</div>
                  <div className="text-sm font-semibold text-blue-800 mt-1">{modelData.compute.hardwareUsed}</div>
                </div>
              </div>
              <div className="p-4 rounded-lg bg-slate-50 border border-slate-200">
                <div className="text-xs font-semibold text-slate-700 mb-3">Environmental Impact</div>
                <div className="grid grid-cols-2 gap-4">
                  <div>
                    <div className="text-[10px] text-slate-500 uppercase">Carbon Footprint</div>
                    <div className="text-sm font-semibold text-slate-800">{modelData.compute.carbonFootprint}</div>
                  </div>
                  <div>
                    <div className="text-[10px] text-slate-500 uppercase">Energy Consumption</div>
                    <div className="text-sm font-semibold text-slate-800">{modelData.compute.energyConsumption}</div>
                  </div>
                </div>
              </div>
            </div>
          )}

          {activeSection === 'mitigations' && (
            <div className="space-y-2">
              {modelData.riskMitigations.map((mit, idx) => (
                <div key={idx} className="flex items-start gap-3 p-3 rounded-lg bg-white border border-slate-200">
                  <div className={`w-6 h-6 rounded-full flex items-center justify-center flex-shrink-0 ${
                    mit.status === 'implemented' ? 'bg-emerald-100' :
                    mit.status === 'planned' ? 'bg-amber-100' :
                    'bg-slate-100'
                  }`}>
                    {mit.status === 'implemented' ? (
                      <Icon name="check" className="w-3.5 h-3.5 text-emerald-600" />
                    ) : mit.status === 'planned' ? (
                      <Icon name="calendar" className="w-3.5 h-3.5 text-amber-600" />
                    ) : (
                      <Icon name="circle" className="w-3.5 h-3.5 text-slate-400" />
                    )}
                  </div>
                  <div className="flex-1">
                    <div className="flex items-center justify-between">
                      <span className="text-xs font-semibold text-slate-800">{mit.risk}</span>
                      <span className={`text-[9px] px-1.5 py-0.5 rounded ${
                        mit.status === 'implemented' ? 'bg-emerald-100 text-emerald-700' :
                        mit.status === 'planned' ? 'bg-amber-100 text-amber-700' :
                        'bg-slate-100 text-slate-500'
                      }`}>
                        {mit.status}
                      </span>
                    </div>
                    <p className="text-xs text-slate-500 mt-0.5">{mit.mitigation}</p>
                  </div>
                </div>
              ))}
            </div>
          )}

          {activeSection === 'issues' && (
            <div className="space-y-3">
              {modelData.knownIssues.map((issue, idx) => (
                <div key={idx} className={`p-3 rounded-lg border ${
                  issue.severity === 'high' ? 'bg-rose-50 border-rose-200' :
                  issue.severity === 'medium' ? 'bg-amber-50 border-amber-200' :
                  'bg-slate-50 border-slate-200'
                }`}>
                  <div className="flex items-center gap-2 mb-1">
                    <span className={`text-xs font-semibold ${
                      issue.severity === 'high' ? 'text-rose-800' :
                      issue.severity === 'medium' ? 'text-amber-800' :
                      'text-slate-700'
                    }`}>
                      {issue.category}
                    </span>
                    <span className={`text-[9px] px-1.5 py-0.5 rounded ${
                      issue.severity === 'high' ? 'bg-rose-100 text-rose-700' :
                      issue.severity === 'medium' ? 'bg-amber-100 text-amber-700' :
                      'bg-slate-100 text-slate-600'
                    }`}>
                      {issue.severity} severity
                    </span>
                  </div>
                  <p className={`text-xs mb-2 ${
                    issue.severity === 'high' ? 'text-rose-700' :
                    issue.severity === 'medium' ? 'text-amber-700' :
                    'text-slate-600'
                  }`}>
                    {issue.description}
                  </p>
                  <div className="text-[10px] text-slate-500">
                    <strong>Status:</strong> {issue.mitigationStatus}
                  </div>
                </div>
              ))}
            </div>
          )}

          {activeSection === 'systemic' && modelData.systemicRisk && (
            <div className="space-y-4">
              <div className="p-4 rounded-lg bg-rose-50 border border-rose-200">
                <div className="flex items-center gap-2 mb-3">
                  <Icon name="exclamation-circle" className="w-5 h-5 text-rose-600" />
                  <span className="text-sm font-semibold text-rose-800">Systemic Risk GPAI (Art. 51 & 55)</span>
                </div>
                <div className="grid grid-cols-2 gap-4 mb-4">
                  <div>
                    <div className="text-[10px] text-rose-600 uppercase">FLOPs Estimate</div>
                    <div className="text-lg font-bold text-rose-800">{modelData.systemicRisk.flopsEstimate}</div>
                  </div>
                  <div>
                    <div className="text-[10px] text-rose-600 uppercase">Threshold Status</div>
                    <div className="text-lg font-bold text-rose-800">
                      {modelData.systemicRisk.meetsThreshold ? 'Exceeds 10^25 FLOPs' : 'Below Threshold'}
                    </div>
                  </div>
                </div>
                <div className="text-xs text-rose-700 mb-2">Risk Factors:</div>
                <ul className="space-y-1 mb-4">
                  {modelData.systemicRisk.riskFactors.map((factor, idx) => (
                    <li key={idx} className="flex items-start gap-2 text-xs text-rose-700">
                      <Icon name="exclamation-triangle" className="w-3 h-3 mt-0.5 flex-shrink-0" />
                      {factor}
                    </li>
                  ))}
                </ul>
              </div>

              <div>
                <div className="text-xs font-semibold text-slate-700 mb-3">Additional Obligations (Art. 55)</div>
                <div className="space-y-2">
                  {modelData.systemicRisk.additionalObligations.map((obligation, idx) => (
                    <div key={idx} className="flex items-start gap-2 p-2 rounded-lg bg-slate-50 border border-slate-200">
                      <Icon name="clipboard-document-check" className="w-4 h-4 text-slate-600 mt-0.5 flex-shrink-0" />
                      <span className="text-xs text-slate-700">{obligation}</span>
                    </div>
                  ))}
                </div>
              </div>

              <div>
                <div className="text-xs font-semibold text-slate-700 mb-3">Adversarial Evaluations</div>
                <div className="space-y-2">
                  {modelData.systemicRisk.adversarialEvaluations.map((eval_, idx) => (
                    <div key={idx} className="flex items-center justify-between p-2 rounded-lg bg-white border border-slate-200">
                      <span className="text-xs text-slate-700">{eval_.name}</span>
                      <span className={`text-[9px] px-1.5 py-0.5 rounded ${
                        eval_.status === 'complete' ? 'bg-emerald-100 text-emerald-700' :
                        eval_.status === 'in-progress' ? 'bg-amber-100 text-amber-700' :
                        'bg-slate-100 text-slate-500'
                      }`}>
                        {eval_.status}
                      </span>
                    </div>
                  ))}
                </div>
              </div>

              <div className="p-3 rounded-lg bg-blue-50 border border-blue-200">
                <div className="text-xs font-semibold text-blue-800 mb-1">Incident Reporting Process</div>
                <p className="text-xs text-blue-700">{modelData.systemicRisk.incidentReportingProcess}</p>
              </div>
            </div>
          )}
        </div>

        {/* Footer */}
        <div className="px-5 py-4 border-t border-slate-100 flex items-center justify-between bg-slate-50/50">
          <div className="flex items-center gap-3">
            <span className="text-[10px] text-slate-500">Last Updated: {modelData.lastUpdated}</span>
            {modelData.technicalDocUrl && (
              <a
                href={modelData.technicalDocUrl}
                target="_blank"
                rel="noopener noreferrer"
                className="text-xs text-blue-600 hover:text-blue-700 flex items-center gap-1"
              >
                <Icon name="arrow-top-right-on-square" className="w-3 h-3" />
                Technical Documentation
              </a>
            )}
          </div>
          <div className="flex items-center gap-2">
            <button
              onClick={exportToJson}
              className="px-3 py-1.5 rounded-lg bg-slate-100 text-xs font-medium text-slate-700 hover:bg-slate-200 transition-colors flex items-center gap-1"
            >
              <Icon name="code-bracket" className="w-3.5 h-3.5" />
              Export example JSON
            </button>
            <button
              onClick={exportToPdf}
              className="px-3 py-1.5 rounded-lg bg-amber-600 text-xs font-medium text-white hover:bg-amber-700 transition-colors flex items-center gap-1"
            >
              <Icon name="document-arrow-down" className="w-3.5 h-3.5" />
              {/* "Export Report" implied a filing-grade artefact. Both exports already carry
                  an in-file sample banner and a marked filename; the buttons say so too. */}
              Export example report
            </button>
          </div>
        </div>
      </div>
      </div>

      {/* Toast */}
      {toast && (
        <div className={`fixed bottom-6 right-6 px-4 py-3 rounded-lg shadow-lg text-sm font-medium z-50 transition-all ${
          toast.type === 'success' ? 'bg-emerald-500 text-white' :
          toast.type === 'error' ? 'bg-rose-500 text-white' :
          'bg-slate-800 text-white'
        }`}>
          {toast.message}
        </div>
      )}
    </div>
  );
}
