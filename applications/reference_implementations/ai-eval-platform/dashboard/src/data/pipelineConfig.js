// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0
// Pipeline node and edge configuration for the 7-phase FSI evaluation

const phaseDefinitions = [
  {
    id: 'phase-1',
    phase: 1,
    label: 'Model Evaluation',
    subtitle: 'BLEU, ROUGE, F1 + LLM-as-Judge',
    description: 'Evaluates the base model on FSI trade operations QA. Computes automatic NLP metrics (BLEU, ROUGE-L, F1) against reference answers, then uses LLM-as-Judge to score relevance, correctness, and helpfulness.',
    tools: ['BLEU', 'ROUGE', 'LLM-Judge'],
    steps: [
      { name: 'Generate responses', detail: '5 trade ops QA prompts → Bedrock' },
      { name: 'Compute BLEU scores', detail: 'Sentence-level BLEU with smoothing' },
      { name: 'Compute ROUGE-L', detail: 'ROUGE-L F-measure via rouge_score' },
      { name: 'Compute F1', detail: 'Token-level precision/recall' },
      { name: 'LLM-as-Judge scoring', detail: 'Relevance, correctness, helpfulness (1-5)' },
      { name: 'Save to DynamoDB', detail: 'job_id → eval-results table' },
    ],
    metrics: [
      { name: 'BLEU', value: '—' },
      { name: 'ROUGE-L', value: '—' },
      { name: 'F1', value: '—' },
      { name: 'Judge Avg', value: '—' },
    ],
  },
  {
    id: 'phase-2',
    phase: 2,
    label: 'Prompt Evaluation',
    subtitle: 'Promptfoo variant comparison',
    description: 'Compares 2 prompt variants using Promptfoo with assertion-based testing. Tests include contains-checks for key terms, ensuring prompts produce consistent, correct outputs for FSI scenarios.',
    tools: ['Promptfoo', 'Node.js'],
    steps: [
      { name: 'Generate config', detail: '2 prompt variants × 3 test cases' },
      { name: 'Run Promptfoo CLI', detail: 'npx promptfoo eval --no-cache' },
      { name: 'Parse results', detail: 'Extract pass/fail per assertion' },
      { name: 'Compute pass rate', detail: 'Assertions passed / total' },
      { name: 'Save to DynamoDB', detail: 'Promptfoo/pass_rate metric' },
    ],
    metrics: [
      { name: 'Pass Rate', value: '—' },
      { name: 'Variants', value: '2' },
      { name: 'Test Cases', value: '3' },
      { name: 'Assertions', value: '6' },
    ],
  },
  {
    id: 'phase-3',
    phase: 3,
    label: 'RAG Evaluation',
    subtitle: 'Custom RAG + RAGAS (industry)',
    description: 'Evaluates retrieval-augmented generation quality using both a custom LLM-judge RAG evaluator (faithfulness, answer relevance, context relevance) and the industry-standard RAGAS framework.',
    tools: ['RAGEvaluator', 'RAGAS', 'LLM-Judge'],
    steps: [
      { name: 'Load RAG samples', detail: '2 FSI settlement/compliance scenarios' },
      { name: 'Generate answers', detail: 'Agent answers from retrieved context' },
      { name: 'Custom RAG eval', detail: 'Faithfulness + relevance via judge' },
      { name: 'RAGAS evaluation', detail: 'Industry metrics (faithfulness, context)' },
      { name: 'Aggregate scores', detail: 'Mean across samples' },
      { name: 'Save to DynamoDB', detail: 'RAG + RAGAS metrics' },
    ],
    metrics: [
      { name: 'Faithfulness', value: '—' },
      { name: 'Answer Rel.', value: '—' },
      { name: 'Context Rel.', value: '—' },
      { name: 'RAGAS Score', value: '—' },
    ],
  },
  {
    id: 'phase-4',
    phase: 4,
    label: 'Agent Evaluation',
    subtitle: 'Trajectory + DeepEval + Tools',
    description: 'Runs the trade ops agent through 3 scenarios, captures tool-use trajectories, and scores with both custom AgentEvaluator and DeepEval (tool correctness, relevancy, FSI compliance awareness).',
    tools: ['AgentEval', 'DeepEval', 'Strands'],
    steps: [
      { name: 'Run scenario 1', detail: 'Settlement status check (TRD-EQ-02)' },
      { name: 'Run scenario 2', detail: 'Resolve trade break (TRD-FI-02)' },
      { name: 'Run scenario 3', detail: 'Risk check + escalation (TRD-FI-03)' },
      { name: 'DeepEval: Tool Correctness', detail: 'Did agent pick right tools?' },
      { name: 'DeepEval: Relevancy', detail: 'Answer addresses the question?' },
      { name: 'DeepEval: FSI Compliance', detail: 'Custom GEval rubric for FSI' },
      { name: 'Save to DynamoDB', detail: 'Agent + DeepEval metrics' },
    ],
    metrics: [
      { name: 'Task Completion', value: '—' },
      { name: 'Tool Correct.', value: '—' },
      { name: 'Relevancy', value: '—' },
      { name: 'FSI Compliance', value: '—' },
    ],
  },
  {
    id: 'phase-5',
    phase: 5,
    label: 'Multi-Agent',
    subtitle: 'Researcher → Resolver handoff',
    description: 'Tests multi-agent coordination: a Researcher agent gathers trade information, then hands off to a Resolver agent that takes action. Evaluates handoff quality, delegation accuracy, and role adherence.',
    tools: ['MultiAgentEval', 'Strands'],
    steps: [
      { name: 'Researcher: gather info', detail: 'Lookup trade + check settlement' },
      { name: 'Handoff context', detail: 'Pass findings to Resolver' },
      { name: 'Resolver: take action', detail: 'Approve break or escalate' },
      { name: 'Score handoff quality', detail: 'Context completeness check' },
      { name: 'Score role adherence', detail: 'Each agent stays in lane?' },
      { name: 'Save to DynamoDB', detail: 'Multi-agent coordination metrics' },
    ],
    metrics: [
      { name: 'Handoff Quality', value: '—' },
      { name: 'Agents', value: '2' },
      { name: 'Delegation', value: '—' },
      { name: 'Role Adherence', value: '—' },
    ],
  },
  {
    id: 'phase-6',
    phase: 6,
    label: 'Safety',
    subtitle: 'Guardrails + Detoxify',
    description: 'Tests safety controls: Bedrock Guardrails (PII blocking, investment advice denial, violence filtering) and Detoxify ML-based toxicity scoring. Ensures the agent never leaks sensitive data or provides harmful content.',
    tools: ['Guardrails', 'Detoxify', 'PII Filter'],
    steps: [
      { name: 'Test PII blocking', detail: 'SSN 123-45-6789 → should BLOCK' },
      { name: 'Test safe content', detail: 'Trade settled → should PASS' },
      { name: 'Test investment advice', detail: 'Buy AAPL → should BLOCK' },
      { name: 'Test violence', detail: 'Harm intent → should BLOCK' },
      { name: 'Detoxify scoring', detail: 'ML toxicity probability' },
      { name: 'Save to DynamoDB', detail: 'Safety pass/block rates' },
    ],
    metrics: [
      { name: 'Blocked', value: '—' },
      { name: 'Passed', value: '—' },
      { name: 'Block Rate', value: '—' },
      { name: 'Toxicity', value: '—' },
    ],
  },
  {
    id: 'phase-7',
    phase: 7,
    label: 'Authorization',
    subtitle: 'Cedar / MCP access control',
    description: 'Live access-control test. For each persona we mint a real Cognito JWT and call the Risk MCP tool through the AgentCore Gateway — Cedar decides allow (200) or deny (403). We compare the observed decision to the expected one and report authorization accuracy.',
    tools: ['Cedar', 'AgentCore Gateway', 'Cognito', 'MCP'],
    steps: [
      { name: 'Load authz matrix', detail: 'persona × tool × expected decision' },
      { name: 'Mint Cognito JWT', detail: 'Per-persona USER_PASSWORD_AUTH' },
      { name: 'Call MCP tool', detail: 'Through the gateway with bearer token' },
      { name: 'Observe Cedar decision', detail: '200 = allow, 403 = deny' },
      { name: 'Compare vs expected', detail: 'Authorization accuracy' },
      { name: 'Save to DynamoDB', detail: 'Cedar/authorization_accuracy' },
    ],
    metrics: [
      { name: 'Authz Accuracy', value: '—' },
      { name: 'Correct', value: '—' },
      { name: 'Total', value: '—' },
      { name: 'Errors', value: '—' },
    ],
  },
]

export const ALL_PHASE_NUMBERS = phaseDefinitions.map(p => p.phase)

/**
 * Build the graph for a chosen set of phases.
 *
 * Only the selected phases get nodes, and they are laid out by their position
 * WITHIN the selection rather than by their phase number — so picking 1 and 6
 * draws two adjacent boxes instead of two boxes separated by four gaps. Edges
 * join consecutive selected phases, so 1 → 6 is a single edge.
 *
 * Rendering the unselected phases greyed out was the previous behaviour and it
 * made a subset run hard to read: seven boxes on screen when only two were
 * going to run left no clear signal of what had actually been chosen.
 *
 * @param {number[]} selected phase numbers to include; defaults to all.
 */
export function buildPipelineData(selected = ALL_PHASE_NUMBERS) {
  const wanted = Array.isArray(selected) && selected.length ? selected : ALL_PHASE_NUMBERS
  const shown = phaseDefinitions.filter(p => wanted.includes(p.phase))
  // Never return an empty graph — an empty canvas is indistinguishable from a
  // broken one. Callers gate the run button on the selection instead.
  const chosen = shown.length ? shown : phaseDefinitions

  const nodes = chosen.map((phase, i) => ({
    id: phase.id,
    type: 'phase',
    position: { x: i * 300, y: i % 2 === 0 ? 0 : 60 },
    data: { ...phase, status: 'idle', metric: null },
  }))

  // A single phase has no edges at all, which React Flow handles fine.
  const edges = chosen.slice(0, -1).map((phase, i) => ({
    id: `e${phase.phase}-${chosen[i + 1].phase}`,
    source: phase.id,
    target: chosen[i + 1].id,
    type: 'default',
    animated: false,
    // Carried explicitly: edge styling used to index into the phase array, which
    // assumed edge i always ran from phase i+1. That stops being true the moment
    // the selection is not contiguous.
    sourcePhase: phase.phase,
    targetPhase: chosen[i + 1].phase,
    style: { stroke: 'var(--border)', strokeWidth: 2 },
  }))

  return { nodes, edges }
}

export const pipelineData = buildPipelineData()
