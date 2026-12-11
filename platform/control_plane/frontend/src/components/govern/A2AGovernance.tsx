/**
 * A2AGovernance — Agent-to-Agent Communication Governance
 *
 * Configures trust relationships and communication policies between agents:
 * - A2A trust policies (which agents can invoke which)
 * - Communication protocols and contracts
 * - Cross-application boundary controls
 * - Message validation schemas
 * - Inter-agent audit trails
 *
 * AWS Integration:
 * - Amazon Bedrock Agents: Multi-agent collaboration, supervisor patterns
 * - AWS Step Functions: Agent orchestration, distributed workflows
 * - Amazon EventBridge: Event-driven agent communication, schema registry
 * - Amazon SNS/SQS: Message validation, dead letter queues
 * - AWS IAM: Cross-agent authorization, assume role patterns
 * - Amazon API Gateway: Request validation between agents
 */

import { useEffect, useState } from 'react';
import { Icon, type IconName } from './icons';
import UnifiedGuide, { A2A_GUIDE } from './UnifiedGuide';
import { rowButtonProps } from './a11y';
import A2ATrustEvaluator from './A2ATrustEvaluator';
import { MockDataBadge, LiveDataBadge } from './DataSourceIndicator';
import {
  governA2AApi,
  governAgentCoreApi,
  type TrustPolicy,
  type A2AAgentIdentity,
} from '../../api/client';
import { settle, type ReadOutcome } from './data/dataGovernanceDerive';
import {
  deriveArrayState,
  deriveIdentityProvenance,
  identitiesMayClaimLive,
  looksBatchSeeded,
  arrayCount,
  type ArrayState,
  type IdentityProvenance,
} from './assetReadState';
import { AGENT_SCOPE_META, SCOPE_LEVELS, SCOPE_TAILWIND, type AgentScopeLevel } from './autonomyLadder';

// ─────────────────────────── Types ───────────────────────────

interface AgentNode {
  id: string;
  name: string;
  type: 'orchestrator' | 'worker' | 'supervisor' | 'specialist';
  application: string;
  trustLevel: 'high' | 'medium' | 'low' | 'untrusted';
}

interface A2ATrustPolicy {
  id: string;
  name: string;
  description: string;
  sourceAgent: string;
  targetAgent: string;
  allowedActions: string[];
  dataClassifications: string[];
  requiresAuthentication: boolean;
  requiresEncryption: boolean;
  maxChainDepth: number;
  rateLimit: number;
  status: 'active' | 'testing' | 'disabled';
}

interface CommunicationProtocol {
  id: string;
  name: string;
  description: string;
  messageSchema: string;
  validationRules: string[];
  awsService: 'eventbridge' | 'sns' | 'sqs' | 'api-gateway' | 'step-functions';
  dlqEnabled: boolean;
  retryPolicy: { maxRetries: number; backoffSeconds: number };
}

interface A2AEvent {
  id: string;
  timestamp: string;
  sourceAgent: string;
  targetAgent: string;
  action: string;
  status: 'success' | 'denied' | 'failed' | 'rate-limited';
  latencyMs: number;
  policyApplied?: string;
  reason?: string;
}

// ─────────────────────────── Mock Data ───────────────────────────

const AGENT_NODES: AgentNode[] = [
  { id: 'agent-orchestrator', name: 'Main Orchestrator', type: 'orchestrator', application: 'Core Platform', trustLevel: 'high' },
  { id: 'agent-supervisor', name: 'Risk Supervisor', type: 'supervisor', application: 'Risk Management', trustLevel: 'high' },
  { id: 'agent-fraud', name: 'Fraud Detection Agent', type: 'specialist', application: 'Fraud Prevention', trustLevel: 'medium' },
  { id: 'agent-kyc', name: 'KYC Verification Agent', type: 'specialist', application: 'Compliance', trustLevel: 'medium' },
  { id: 'agent-credit', name: 'Credit Decision Agent', type: 'specialist', application: 'Lending', trustLevel: 'medium' },
  { id: 'agent-support', name: 'Customer Support Agent', type: 'worker', application: 'CX Platform', trustLevel: 'low' },
  { id: 'agent-external', name: 'Third-Party Data Agent', type: 'worker', application: 'External', trustLevel: 'untrusted' },
];

const A2A_TRUST_POLICIES: A2ATrustPolicy[] = [
  {
    id: 'trust-001',
    name: 'Orchestrator to Specialists',
    description: 'Main orchestrator can invoke any specialist agent for task delegation',
    sourceAgent: 'agent-orchestrator',
    targetAgent: '*-specialist',
    allowedActions: ['invoke', 'query', 'delegate'],
    dataClassifications: ['public', 'internal', 'confidential'],
    requiresAuthentication: true,
    requiresEncryption: true,
    maxChainDepth: 3,
    rateLimit: 100,
    status: 'active',
  },
  {
    id: 'trust-002',
    name: 'Supervisor Override',
    description: 'Risk supervisor can halt or override any agent decision',
    sourceAgent: 'agent-supervisor',
    targetAgent: '*',
    allowedActions: ['halt', 'override', 'audit', 'query'],
    dataClassifications: ['public', 'internal', 'confidential', 'restricted'],
    requiresAuthentication: true,
    requiresEncryption: true,
    maxChainDepth: 5,
    rateLimit: 1000,
    status: 'active',
  },
  {
    id: 'trust-003',
    name: 'Fraud to KYC Collaboration',
    description: 'Fraud agent can request identity verification from KYC agent',
    sourceAgent: 'agent-fraud',
    targetAgent: 'agent-kyc',
    allowedActions: ['verify_identity', 'query_history'],
    dataClassifications: ['internal', 'confidential'],
    requiresAuthentication: true,
    requiresEncryption: true,
    maxChainDepth: 2,
    rateLimit: 50,
    status: 'active',
  },
  {
    id: 'trust-004',
    name: 'Credit to Fraud Check',
    description: 'Credit agent must consult fraud agent before approving high-value applications',
    sourceAgent: 'agent-credit',
    targetAgent: 'agent-fraud',
    allowedActions: ['fraud_check', 'risk_score'],
    dataClassifications: ['internal', 'confidential'],
    requiresAuthentication: true,
    requiresEncryption: true,
    maxChainDepth: 1,
    rateLimit: 200,
    status: 'active',
  },
  {
    id: 'trust-005',
    name: 'External Agent Sandbox',
    description: 'Third-party agents restricted to public data only with limited actions',
    sourceAgent: 'agent-external',
    targetAgent: 'agent-orchestrator',
    allowedActions: ['query'],
    dataClassifications: ['public'],
    requiresAuthentication: true,
    requiresEncryption: true,
    maxChainDepth: 1,
    rateLimit: 10,
    status: 'active',
  },
  {
    id: 'trust-006',
    name: 'Support Agent Boundaries',
    description: 'Customer support agent limited to non-sensitive customer interactions',
    sourceAgent: 'agent-support',
    targetAgent: 'agent-kyc',
    allowedActions: ['query_status'],
    dataClassifications: ['public', 'internal'],
    requiresAuthentication: true,
    requiresEncryption: false,
    maxChainDepth: 1,
    rateLimit: 100,
    status: 'testing',
  },
];

const COMMUNICATION_PROTOCOLS: CommunicationProtocol[] = [
  {
    id: 'proto-001',
    name: 'Agent Invocation Protocol',
    description: 'Standard protocol for synchronous agent-to-agent invocation',
    awsService: 'step-functions',
    messageSchema: `{
  "type": "object",
  "properties": {
    "correlationId": { "type": "string", "format": "uuid" },
    "sourceAgentId": { "type": "string" },
    "targetAgentId": { "type": "string" },
    "action": { "type": "string" },
    "payload": { "type": "object" },
    "timestamp": { "type": "string", "format": "date-time" },
    "traceId": { "type": "string" }
  },
  "required": ["correlationId", "sourceAgentId", "targetAgentId", "action"]
}`,
    validationRules: [
      'correlationId must be unique per request',
      'sourceAgentId must be registered in agent registry',
      'action must be allowed per trust policy',
      'payload size must not exceed 256KB',
    ],
    dlqEnabled: true,
    retryPolicy: { maxRetries: 3, backoffSeconds: 5 },
  },
  {
    id: 'proto-002',
    name: 'Event-Driven Notification',
    description: 'Asynchronous agent notifications via EventBridge',
    awsService: 'eventbridge',
    messageSchema: `{
  "type": "object",
  "properties": {
    "version": { "type": "string", "const": "1.0" },
    "source": { "type": "string", "pattern": "^agent\\\\." },
    "detail-type": { "type": "string" },
    "detail": {
      "type": "object",
      "properties": {
        "agentId": { "type": "string" },
        "eventType": { "type": "string" },
        "severity": { "enum": ["info", "warning", "critical"] },
        "data": { "type": "object" }
      }
    }
  }
}`,
    validationRules: [
      'source must match agent registration',
      'detail-type must be registered in schema registry',
      'severity determines routing priority',
    ],
    dlqEnabled: true,
    retryPolicy: { maxRetries: 5, backoffSeconds: 10 },
  },
  {
    id: 'proto-003',
    name: 'API Gateway Contract',
    description: 'REST API contract for external agent integrations',
    awsService: 'api-gateway',
    messageSchema: `{
  "openapi": "3.0.0",
  "paths": {
    "/agents/{agentId}/invoke": {
      "post": {
        "requestBody": {
          "content": {
            "application/json": {
              "schema": { "$ref": "#/components/schemas/InvokeRequest" }
            }
          }
        },
        "responses": {
          "200": { "description": "Success" },
          "403": { "description": "Trust policy denied" },
          "429": { "description": "Rate limit exceeded" }
        }
      }
    }
  }
}`,
    validationRules: [
      'Request must include valid API key or IAM signature',
      'agentId path parameter must match registered agent',
      'Content-Type must be application/json',
      'Request body must pass JSON Schema validation',
    ],
    dlqEnabled: false,
    retryPolicy: { maxRetries: 2, backoffSeconds: 1 },
  },
];

const A2A_EVENTS: A2AEvent[] = [
  { id: 'evt-001', timestamp: '2026-06-22T14:35:00Z', sourceAgent: 'agent-orchestrator', targetAgent: 'agent-fraud', action: 'invoke', status: 'success', latencyMs: 245, policyApplied: 'trust-001' },
  { id: 'evt-002', timestamp: '2026-06-22T14:34:00Z', sourceAgent: 'agent-fraud', targetAgent: 'agent-kyc', action: 'verify_identity', status: 'success', latencyMs: 890, policyApplied: 'trust-003' },
  { id: 'evt-003', timestamp: '2026-06-22T14:33:00Z', sourceAgent: 'agent-external', targetAgent: 'agent-credit', action: 'invoke', status: 'denied', latencyMs: 12, reason: 'No trust policy exists for this agent pair' },
  { id: 'evt-004', timestamp: '2026-06-22T14:32:00Z', sourceAgent: 'agent-credit', targetAgent: 'agent-fraud', action: 'fraud_check', status: 'success', latencyMs: 156, policyApplied: 'trust-004' },
  { id: 'evt-005', timestamp: '2026-06-22T14:31:00Z', sourceAgent: 'agent-support', targetAgent: 'agent-kyc', action: 'query_pii', status: 'denied', latencyMs: 8, reason: 'Action not allowed: query_pii not in allowedActions' },
  { id: 'evt-006', timestamp: '2026-06-22T14:30:00Z', sourceAgent: 'agent-external', targetAgent: 'agent-orchestrator', action: 'query', status: 'rate-limited', latencyMs: 5, reason: 'Rate limit exceeded: 10 req/min' },
  { id: 'evt-007', timestamp: '2026-06-22T14:29:00Z', sourceAgent: 'agent-supervisor', targetAgent: 'agent-credit', action: 'audit', status: 'success', latencyMs: 78, policyApplied: 'trust-002' },
];

// A2A_EVENTS is a fixed illustrative snapshot, not a rolling feed — every event
// carries the same hardcoded date. So the header tiles describe the fixture's own
// window ("2026-06-22 sample · 7 events") instead of claiming "Last 24 hours" of
// live traffic, and the latency tile computes a real P50 over the fixture rather
// than showing an unrelated literal.
const A2A_EVENT_DAYS = Array.from(new Set(A2A_EVENTS.map(e => e.timestamp.slice(0, 10)))).sort();
const A2A_EVENT_WINDOW_LABEL =
  `${A2A_EVENT_DAYS[0]}${A2A_EVENT_DAYS.length > 1 ? ` to ${A2A_EVENT_DAYS[A2A_EVENT_DAYS.length - 1]}` : ''}`
  + ` sample · ${A2A_EVENTS.length} events`;
const A2A_P50_LATENCY_MS = (() => {
  const sorted = A2A_EVENTS.map(e => e.latencyMs).sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)];
})();

// ─────────────────────────── AWS Integration Info ───────────────────────────

const AWS_A2A_PATTERNS: { id: string; name: string; service: string; description: string; icon: IconName; color: string; useCase: string; configExample: string }[] = [
  {
    id: 'bedrock-multi-agent',
    name: 'Bedrock Multi-Agent Collaboration',
    service: 'Amazon Bedrock Agents',
    description: 'Orchestrate multiple specialized agents with a supervisor pattern. Each agent handles specific tasks, coordinated by a primary orchestrator.',
    icon: 'cpu-chip',
    color: '#FF9900',
    useCase: 'Complex workflows requiring multiple AI capabilities (fraud check + KYC + credit decision)',
    configExample: `// Bedrock Agent with Multi-Agent Collaboration
{
  "agentName": "OrchestratorAgent",
  "agentCollaboration": "SUPERVISOR_ROUTER",
  "subAgents": [
    {
      "agentAliasArn": "arn:aws:bedrock:...:agent-alias/fraud-agent",
      "agentDescription": "Fraud detection specialist",
      "relayConversationHistory": "TO_COLLABORATOR"
    },
    {
      "agentAliasArn": "arn:aws:bedrock:...:agent-alias/kyc-agent",
      "agentDescription": "KYC verification specialist"
    }
  ]
}`,
  },
  {
    id: 'step-functions-orchestration',
    name: 'Step Functions Orchestration',
    service: 'AWS Step Functions',
    description: 'Orchestrate agent invocations with explicit control flow, parallel execution, and error handling.',
    icon: 'arrow-path',
    color: '#E91E63',
    useCase: 'Deterministic agent workflows with retry logic and timeout controls',
    configExample: `// Step Functions Agent Chain
{
  "StartAt": "FraudCheck",
  "States": {
    "FraudCheck": {
      "Type": "Task",
      "Resource": "arn:aws:states:::bedrock:invokeAgent",
      "Parameters": {
        "agentId": "fraud-agent",
        "agentAliasId": "TSTALIASID",
        "sessionId.$": "$.sessionId",
        "inputText.$": "$.fraudCheckRequest"
      },
      "ResultPath": "$.fraudResult",
      "Next": "CheckFraudScore",
      "Retry": [{ "ErrorEquals": ["States.ALL"], "MaxAttempts": 3 }]
    },
    "CheckFraudScore": {
      "Type": "Choice",
      "Choices": [{
        "Variable": "$.fraudResult.riskScore",
        "NumericGreaterThan": 70,
        "Next": "HumanReview"
      }],
      "Default": "CreditDecision"
    }
  }
}`,
  },
  {
    id: 'eventbridge-events',
    name: 'EventBridge Agent Events',
    service: 'Amazon EventBridge',
    description: 'Decouple agent communication via events. Schema registry validates message contracts between agents.',
    icon: 'bolt',
    color: '#8B5CF6',
    useCase: 'Loosely-coupled agent notifications and async workflows',
    configExample: `// EventBridge Schema for Agent Events
{
  "SchemaName": "agent-decision-event",
  "Type": "JSONSchemaDraft4",
  "Content": {
    "$schema": "http://json-schema.org/draft-04/schema#",
    "type": "object",
    "properties": {
      "agentId": { "type": "string" },
      "decision": { "type": "string", "enum": ["approve", "deny", "escalate"] },
      "confidence": { "type": "number", "minimum": 0, "maximum": 1 },
      "correlationId": { "type": "string" }
    },
    "required": ["agentId", "decision", "correlationId"]
  }
}

// EventBridge Rule for Agent Routing
{
  "Name": "RouteAgentDecisions",
  "EventPattern": {
    "source": ["agent.fraud", "agent.credit"],
    "detail-type": ["AgentDecision"],
    "detail": {
      "decision": ["escalate"]
    }
  },
  "Targets": [{
    "Arn": "arn:aws:lambda:...:HumanReviewHandler"
  }]
}`,
  },
  {
    id: 'iam-cross-agent',
    name: 'IAM Cross-Agent Authorization',
    service: 'AWS IAM',
    description: 'Use IAM roles and trust policies to control which agents can invoke which other agents.',
    icon: 'shield-check',
    color: '#10B981',
    useCase: 'Fine-grained authorization between agent execution roles',
    configExample: `// IAM Trust Policy for Agent A invoking Agent B
{
  "Version": "2012-10-17",
  "Statement": [{
    "Effect": "Allow",
    "Principal": {
      "AWS": "arn:aws:iam::123456789012:role/FraudAgentRole"
    },
    "Action": "sts:AssumeRole",
    "Condition": {
      "StringEquals": {
        "aws:SourceArn": "arn:aws:bedrock:...:agent/fraud-agent"
      }
    }
  }]
}

// IAM Permission Policy for Cross-Agent Invocation
{
  "Version": "2012-10-17",
  "Statement": [{
    "Effect": "Allow",
    "Action": "bedrock:InvokeAgent",
    "Resource": [
      "arn:aws:bedrock:...:agent/kyc-agent",
      "arn:aws:bedrock:...:agent-alias/kyc-agent/*"
    ],
    "Condition": {
      "ForAllValues:StringEquals": {
        "bedrock:AgentAliasTag/TrustLevel": ["high", "medium"]
      }
    }
  }]
}`,
  },
  {
    id: 'sqs-dlq',
    name: 'SQS Dead Letter Queues',
    service: 'Amazon SQS',
    description: 'Capture failed agent-to-agent messages for analysis and replay. Essential for reliability and debugging.',
    icon: 'inbox-stack',
    color: '#3B82F6',
    useCase: 'Message reliability, failed communication analysis, replay capabilities',
    configExample: `// SQS Queue with DLQ for Agent Messages
{
  "QueueName": "agent-messages",
  "Attributes": {
    "RedrivePolicy": {
      "deadLetterTargetArn": "arn:aws:sqs:...:agent-messages-dlq",
      "maxReceiveCount": 3
    },
    "MessageRetentionPeriod": "1209600"
  }
}

// CloudWatch Alarm for DLQ Monitoring
{
  "AlarmName": "AgentMessageFailures",
  "MetricName": "ApproximateNumberOfMessagesVisible",
  "Namespace": "AWS/SQS",
  "Dimensions": [{
    "Name": "QueueName",
    "Value": "agent-messages-dlq"
  }],
  "Threshold": 10,
  "ComparisonOperator": "GreaterThanThreshold",
  "AlarmActions": ["arn:aws:sns:...:ops-alerts"]
}`,
  },
];

// ─────────────────────────── Component ───────────────────────────

type TabId = 'identities' | 'trust-policies' | 'protocols' | 'topology' | 'audit' | 'aws-patterns';

const TABS: { id: TabId; label: string; icon: IconName }[] = [
  { id: 'identities', label: 'Registered Identities', icon: 'user' },
  { id: 'trust-policies', label: 'Trust Policies', icon: 'shield-check' },
  { id: 'topology', label: 'Agent Topology', icon: 'share' },
  { id: 'protocols', label: 'Protocols', icon: 'document-text' },
  { id: 'audit', label: 'Audit Trail', icon: 'clipboard-list' },
  { id: 'aws-patterns', label: 'AWS Patterns', icon: 'cloud' },
];

const trustLevelColors: Record<AgentNode['trustLevel'], string> = {
  high: 'bg-emerald-100 text-emerald-700 border-emerald-200',
  medium: 'bg-amber-100 text-amber-700 border-amber-200',
  low: 'bg-orange-100 text-orange-700 border-orange-200',
  untrusted: 'bg-rose-100 text-rose-700 border-rose-200',
};

const agentTypeIcons: Record<AgentNode['type'], IconName> = {
  orchestrator: 'cpu-chip',
  supervisor: 'eye',
  specialist: 'beaker',
  worker: 'wrench-screwdriver',
};

const statusColors: Record<A2AEvent['status'], string> = {
  success: 'bg-emerald-100 text-emerald-700',
  denied: 'bg-rose-100 text-rose-700',
  failed: 'bg-red-100 text-red-700',
  'rate-limited': 'bg-amber-100 text-amber-700',
};

// Normalized policy shape rendered by the Trust Policies tab. Live policies
// (DynamoDB, via governA2AApi.listPolicies) and the mock A2A_TRUST_POLICIES both
// map into this shape. Provider-specific fields are optional so the card only
// renders what the source actually provides — no fabricated rate limits / chain
// depth appear under a Live badge.
interface DisplayPolicy {
  id: string;
  name: string;
  description: string;
  sourceAgent: string;
  targetAgent: string;
  allowedActions: string[];
  status: 'active' | 'testing' | 'disabled';
  dataClassifications?: string[];
  requiresAuthentication?: boolean;
  requiresEncryption?: boolean;
  maxChainDepth?: number;
  rateLimit?: number;
  effect?: string;
  maxDelegatedAutonomy?: number;
}

function mockPolicyToDisplay(p: A2ATrustPolicy): DisplayPolicy {
  return { ...p };
}

/**
 * Provenance verdict rendered as a chip. Four outcomes, four visuals — in
 * particular `unverified` is NOT green: an unprovable claim is not a measurement,
 * and badging it Live is exactly the defect this chip exists to prevent.
 */
function ProvenanceChip({ p, fleetLoading }: { p: IdentityProvenance; fleetLoading: boolean }) {
  // The Live branch is gated on the shared predicate, not on a local reading of
  // the verdict, so there is exactly one place that decides when these rows may
  // wear a green badge.
  if (identitiesMayClaimLive(p)) {
    return (
      <LiveDataBadge
        source="DynamoDB a2a-trust registry"
        detail={
          `${p.fleetBacked} of ${p.registered} registered identities correspond to an agent `
          + `actually discovered in AWS (${p.fleetTotal} discovered). Matched on agent id, `
          + 'with the AgentCore runtime suffix stripped.'
        }
      />
    );
  }
  if (p.verdict === 'seeded') {
    return (
      <MockDataBadge
        integration={
          `Seeded registry rows. All ${p.registered} identities were read from AVA's own `
          + `DynamoDB table, and none of them matches any of the ${p.fleetTotal} agents `
          + 'discovered in AWS. Register the real fleet to make this inventory live.'
        }
      />
    );
  }
  if (p.verdict === 'unverified') {
    return (
      <span
        className="inline-flex items-center gap-1 text-[9px] px-1.5 py-0.5 rounded bg-slate-100 text-slate-600 border border-slate-300 cursor-help"
        title={
          fleetLoading
            ? 'The registry answered. Still reading the AgentCore agent inventory to establish '
              + 'which of these rows correspond to agents that exist in AWS.'
            : 'The registry answered, but the AgentCore fleet could not be read, so whether these '
              + 'rows describe real agents is unknown. Not badged Live: an unprovable claim is not a measurement.'
        }
      >
        <Icon name="information-circle" className="w-3 h-3" />
        {fleetLoading ? 'Checking provenance…' : 'Provenance unverified'}
      </span>
    );
  }
  return null;
}

/**
 * One measured tile. `value === null` means nobody measured it, and that prints
 * an em dash plus the reason — never a zero.
 */
function MeasuredTile({
  label, value, reason, detail, tone = 'text-slate-900',
}: { label: string; value: number | null; reason: string; detail?: string; tone?: string }) {
  return (
    <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 shadow-sm p-4">
      <div className="text-xs text-slate-500 mb-1">{label}</div>
      {value == null ? (
        <>
          <div className="text-2xl font-bold text-slate-300">—</div>
          <div className="text-[10px] text-slate-400 mt-1">{reason}</div>
        </>
      ) : (
        <>
          <div className={`text-2xl font-bold ${tone}`}>{value}</div>
          {detail && <div className="text-[10px] text-slate-400 mt-1">{detail}</div>}
        </>
      )}
    </div>
  );
}

function livePolicyToDisplay(p: TrustPolicy): DisplayPolicy {
  return {
    id: p.policy_id,
    name: p.name,
    description: `Effect: ${p.effect}${p.max_delegated_autonomy != null ? ` • max delegated autonomy L${p.max_delegated_autonomy}` : ''}`,
    sourceAgent: p.source_pattern,
    targetAgent: p.target_pattern,
    allowedActions: p.allowed_actions,
    status: p.enabled ? 'active' : 'disabled',
    effect: p.effect,
    maxDelegatedAutonomy: p.max_delegated_autonomy,
  };
}

export default function A2AGovernance() {
  const [activeTab, setActiveTab] = useState<TabId>('identities');
  const [selectedPolicy, setSelectedPolicy] = useState<DisplayPolicy | null>(null);
  const [selectedPattern, setSelectedPattern] = useState<string | null>(null);
  const [auditFilter, setAuditFilter] = useState<'all' | 'success' | 'denied' | 'failed'>('all');
  const [showAddPolicyToast, setShowAddPolicyToast] = useState(false);

  // ── Reads ───────────────────────────────────────────────────────────────────
  //
  // Three endpoints, two shapes, and the reason this is a state machine rather
  // than a pair of booleans:
  //
  //   • POLICIES   GET /govern/a2a-trust/policies    — bare array
  //   • IDENTITIES GET /govern/a2a-trust/identities  — bare array (had NO client
  //     wrapper at all until now; it is the one A2A read that returns real rows)
  //   • FLEET      GET /govern/agentcore/agents      — enveloped, live/source/note
  //
  // Neither A2A endpoint carries a `live` flag, so the only honest liveness
  // signal is whether the request resolved. The policy read previously swallowed
  // its rejection and silently substituted A2A_TRUST_POLICIES, which made a dead
  // store indistinguishable from an empty one. settle() keeps the outcome.
  //
  // The fleet read is NOT about liveness — it is the provenance cross-check. A row
  // in AVA's own DynamoDB table is AVA's configuration; only a row whose agent_id
  // corresponds to an agent AWS actually discovered is inventory.
  const [policyRead, setPolicyRead] = useState<ReadOutcome<TrustPolicy[]> | null>(null);
  const [identityRead, setIdentityRead] = useState<ReadOutcome<A2AAgentIdentity[]> | null>(null);
  // The full outcome, not just the ids: "the fleet is still being read" and "the
  // fleet read failed" both yield no ids, but only the second licenses the UI to
  // say provenance *could not* be checked.
  const [fleetRead, setFleetRead] = useState<ReadOutcome<string[]> | null>(null);
  const [cedarFor, setCedarFor] = useState<string | null>(null);
  const [cedarRead, setCedarRead] = useState<ReadOutcome<{ cedar: string }> | null>(null);

  useEffect(() => {
    // Each read lands independently — the AgentCore fleet call is the slow one
    // (real ListAgents + ListAgentRuntimes) and must not hold the two fast
    // DynamoDB reads hostage.
    //
    // No `cancelled` guard: StrictMode runs this effect twice, and a per-run flag
    // flipped by the first cleanup discards the first response, which on a slow
    // endpoint leaves the panel reading "reading…" with a successful 200 already
    // in hand. Letting whichever read lands first paint matches the rest of the
    // module and is safe — setState on an unmounted component is a no-op in
    // React 18.
    void settle(governA2AApi.listPolicies()).then(setPolicyRead);
    void settle(governA2AApi.listIdentities()).then(setIdentityRead);
    void settle(governAgentCoreApi.agents()).then(fleet =>
      setFleetRead(fleet.ok
        ? { ok: true, value: fleet.value.agents.map(a => a.id) }
        : { ok: false, error: fleet.error }),
    );
  }, []);

  const policyState: ArrayState<TrustPolicy> = deriveArrayState(policyRead);
  const identityState: ArrayState<A2AAgentIdentity> = deriveArrayState(identityRead);
  // null ids (not []) whenever the fleet was not successfully read, so "unknown"
  // stays distinct from "the fleet is empty" inside the derivation.
  const fleetIds = fleetRead?.ok ? fleetRead.value : null;
  const fleetLoading = fleetRead == null;
  const provenance = deriveIdentityProvenance(identityState, fleetIds);
  const batchSeeded = looksBatchSeeded(identityState);

  const policiesLive = policyState.kind === 'measured';
  const policiesFailed = policyState.kind === 'failed';

  // Normalized policy list. The store is the only source rendered under a Live
  // badge; the illustrative set is shown only when the store is genuinely empty,
  // fenced and badged, and NEVER as a stand-in for a failed read.
  const displayPolicies: DisplayPolicy[] = policiesLive
    ? (policyState.kind === 'measured' ? policyState.rows.map(livePolicyToDisplay) : [])
    : [];
  const activePolicies = displayPolicies.filter(p => p.status === 'active').length;
  // `max_delegated_autonomy` is optional on the stored policy — a policy that declares no
  // ceiling carries null, not 0. `Math.max(...map(p => p.maxDelegatedAutonomy ?? 0))`
  // therefore published "0" as the fleet's autonomy ceiling whenever NO policy declared
  // one, which reads as "nothing is allowed to delegate" — the opposite of "nobody set a
  // cap". Only the policies that actually declare a ceiling are eligible.
  const declaredAutonomyCaps = displayPolicies
    .map(p => p.maxDelegatedAutonomy)
    .filter((v): v is number => typeof v === 'number');
  const autonomyCeiling = declaredAutonomyCaps.length > 0 ? Math.max(...declaredAutonomyCaps) : null;

  const loadCedar = (policyId: string) => {
    if (cedarFor === policyId) { setCedarFor(null); return; }
    setCedarFor(policyId);
    setCedarRead(null);
    void settle(governA2AApi.exportCedar(policyId)).then(setCedarRead);
  };

  const readReason = (s: ArrayState<unknown>) =>
    s.kind === 'loading' ? 'reading…' : 'read failed';

  return (
    <div className="space-y-6">
      {/* How to Use Guide */}
      <UnifiedGuide {...A2A_GUIDE} />

      {/* Live delegation-authorization engine (autonomy ceiling) */}
      <A2ATrustEvaluator />

      {/* Header Stats — MEASURED ONLY.
          This strip used to carry a blanket <MockDataBadge/> over five tiles, two
          of which were real (the policy count came from DynamoDB) while three were
          reductions over the seven-event A2A_EVENTS fixture. One badge cannot
          describe both, and a fixture success-rate beside a live policy count
          reads as live. The fixture tiles now live on the Audit Trail tab beside
          the rows they summarise; what is left here is measured or an em dash. */}
      <div className="flex items-center gap-2 mb-2">
        <h2 className="text-sm font-semibold text-slate-900">A2A Governance</h2>
        <span className="text-[10px] text-slate-400">
          Delegation authorization between agents — identities, trust policies, and the autonomy ceiling
        </span>
      </div>
      <div className="grid grid-cols-2 md:grid-cols-4 gap-4">
        <MeasuredTile
          label="Registered identities"
          value={arrayCount(identityState)}
          reason={readReason(identityState)}
          detail={
            provenance.roleBound == null
              ? undefined
              : `${provenance.roleBound} bound to an IAM role`
          }
        />
        <MeasuredTile
          label="Fleet-backed identities"
          value={provenance.fleetBacked}
          reason={fleetIds == null ? (fleetLoading ? 'reading AWS fleet…' : 'fleet read failed') : readReason(identityState)}
          detail={provenance.fleetTotal == null ? undefined : `of ${provenance.fleetTotal} agents discovered in AWS`}
          tone={provenance.fleetBacked === 0 ? 'text-amber-600' : 'text-emerald-600'}
        />
        <MeasuredTile
          label="Trust policies (enabled)"
          value={policiesLive ? activePolicies : null}
          reason={readReason(policyState)}
          detail={`${displayPolicies.length} in the store`}
          tone="text-blue-600"
        />
        <MeasuredTile
          label="Autonomy ceiling cap"
          value={policiesLive ? autonomyCeiling : null}
          reason={
            policiesLive && autonomyCeiling === null && displayPolicies.length > 0
              ? `no cap declared on any of the ${displayPolicies.length} stored policies`
              : readReason(policyState)
          }
          detail={`highest max_delegated_autonomy in force · ${declaredAutonomyCaps.length} of ${displayPolicies.length} policies declare one`}
        />
      </div>

      {/* Tab Navigation */}
      <div role="tablist" aria-label="A2A governance tabs" className="flex gap-1 p-1 bg-slate-100/80 rounded-xl w-fit">
        {TABS.map(tab => (
          <button
            key={tab.id}
            role="tab"
            aria-selected={activeTab === tab.id}
            onClick={() => setActiveTab(tab.id)}
            className={`flex items-center gap-2 px-4 py-2 rounded-lg text-sm font-medium transition-all ${
              activeTab === tab.id
                ? 'bg-white text-slate-900 shadow-sm'
                : 'text-slate-600 hover:text-slate-900 hover:bg-white/50'
            }`}
          >
            <Icon name={tab.icon} className="w-4 h-4" />
            {tab.label}
          </button>
        ))}
      </div>

      {/* Tab Content */}

      {/* ── Registered Identities ──────────────────────────────────────────────
          The scope_level on each row is a real input to the autonomy ceiling:
          evaluate() computes min(source.scope, target.scope, policy cap), and an
          UNregistered id floors to L1. So this table is the missing half of the
          page — A2AGovernance managed policies but never showed the identities
          those policies bind to. */}
      {activeTab === 'identities' && (
        <div className="space-y-4">
          <div className="flex items-start justify-between gap-4">
            <div className="text-sm text-slate-600 max-w-3xl">
              <div className="flex items-center gap-2 flex-wrap">
                <span className="font-medium text-slate-800">Agent identities in the trust registry</span>
                <ProvenanceChip p={provenance} fleetLoading={fleetLoading} />
              </div>
              <p className="text-xs text-slate-500 mt-1">
                Each row binds an agent id to an attested autonomy scope. The delegation
                evaluator reads these: the ceiling for any hop is
                <span className="font-mono text-slate-600"> min(source scope, target scope, policy cap)</span>,
                and an id that is <em>not</em> registered here floors to L1 rather than
                self-asserting the autonomy it requests.
              </p>
            </div>
          </div>

          {identityState.kind === 'loading' && (
            <div className="bg-white rounded-xl border border-slate-200 p-8 text-center text-xs text-slate-400">
              Reading the trust registry…
            </div>
          )}

          {/* A failed read is its own state. It must never render as "no identities
              registered" — that is the opposite finding. */}
          {identityState.kind === 'failed' && (
            <div className="rounded-xl border border-rose-200 bg-rose-50/70 px-4 py-4 flex items-start gap-2">
              <Icon name="exclamation-triangle" className="w-4 h-4 text-rose-500 mt-0.5 shrink-0" />
              <div className="text-xs text-rose-800">
                <span className="font-semibold">Could not read the agent identity registry.</span>{' '}
                No count is shown because none was measured. This is not a statement that no
                identity is registered — and note the consequence for enforcement: with the
                registry unreadable, every delegation evaluated right now floors both parties
                to L1.
                <div className="text-[10px] text-rose-600 font-mono mt-1 break-all">{identityState.error}</div>
              </div>
            </div>
          )}

          {identityState.kind === 'measured' && identityState.rows.length === 0 && (
            <div className="rounded-xl border border-teal-200 bg-teal-50/70 px-4 py-4 flex items-start gap-2">
              <Icon name="information-circle" className="w-4 h-4 text-teal-600 mt-0.5 shrink-0" />
              <div className="text-xs text-teal-900">
                <span className="font-semibold">No agent identities are registered.</span>{' '}
                The registry read succeeded and returned nothing — a real answer, not a missing
                integration. Until identities are registered, every delegation is evaluated with
                both parties floored to L1, so any request above L1 is denied by the ceiling.
              </div>
            </div>
          )}

          {identityState.kind === 'measured' && identityState.rows.length > 0 && (
            <>
              {/* The provenance statement, stated before the rows rather than after.
                  Getting this wrong in either direction is the defect: badging rows
                  from AVA's own store as discovered AWS inventory, or hiding real
                  registered identities as mock. The verdict is derived from a live
                  cross-check against ListAgents/ListAgentRuntimes, not asserted. */}
              {provenance.verdict === 'seeded' && (
                <div className="rounded-xl border border-amber-200 bg-amber-50/70 px-4 py-4 flex items-start gap-2">
                  <Icon name="information-circle" className="w-4 h-4 text-amber-600 mt-0.5 shrink-0" />
                  <div className="text-xs text-amber-900">
                    <span className="font-semibold">
                      These are seeded registry rows, not agents discovered in AWS.
                    </span>
                    <p className="mt-1 text-amber-800">
                      The read itself is real — a DynamoDB scan of AVA&apos;s trust table returned
                      these {provenance.registered} rows. But none of their ids matches any of
                      the {provenance.fleetTotal} agents AgentCore and Bedrock actually report in
                      this account, so they describe AVA&apos;s own configuration rather than the
                      customer&apos;s estate. Two further tells:
                    </p>
                    <ul className="mt-1.5 space-y-0.5 text-amber-800">
                      <li>
                        · {provenance.roleBound} of {provenance.registered} carry an IAM{' '}
                        <span className="font-mono">role_arn</span>, so the scope levels below are
                        not tied to an AWS principal.
                      </li>
                      {batchSeeded && (
                        <li>
                          · every row shares one identical creation timestamp at exact midnight —
                          the signature of a batch insert, not of agents registering over time.
                        </li>
                      )}
                    </ul>
                    <p className="mt-1.5 text-amber-800">
                      They are still useful: the delegation evaluator consumes these scope levels
                      for real, so the autonomy ceiling is demonstrable end to end. To make this
                      inventory live, register the discovered fleet&apos;s ids.
                    </p>
                  </div>
                </div>
              )}

              {provenance.verdict === 'unverified' && (
                <div className="rounded-xl border border-slate-300 bg-slate-50 px-4 py-4 flex items-start gap-2">
                  <Icon name="information-circle" className="w-4 h-4 text-slate-500 mt-0.5 shrink-0" />
                  <div className="text-xs text-slate-700">
                    {fleetLoading ? (
                      <>
                        <span className="font-semibold">Checking provenance…</span>{' '}
                        The registry answered with {provenance.registered} rows. Reading the
                        AgentCore agent inventory to see which of them correspond to agents that
                        actually exist in AWS — the fleet call is a real ListAgents plus
                        ListAgentRuntimes and takes a few seconds.
                      </>
                    ) : (
                      <>
                        <span className="font-semibold">Provenance is unverified.</span>{' '}
                        The registry answered with {provenance.registered} rows, but the AgentCore
                        agent inventory could not be read, so whether these ids correspond to real
                        agents is unknown. Deliberately not badged Live — and deliberately not
                        badged Demo either, since both would be claims nothing measured.
                      </>
                    )}
                  </div>
                </div>
              )}

              <div className="bg-white rounded-xl border border-slate-200 overflow-hidden">
                <table className="w-full text-sm">
                  <thead className="bg-slate-50 border-b border-slate-200">
                    <tr>
                      <th scope="col" className="text-left py-3 px-4 font-medium text-slate-600">Agent ID</th>
                      <th scope="col" className="text-left py-3 px-4 font-medium text-slate-600">Name</th>
                      <th scope="col" className="text-left py-3 px-4 font-medium text-slate-600">Attested scope</th>
                      <th scope="col" className="text-left py-3 px-4 font-medium text-slate-600">IAM role</th>
                      <th scope="col" className="text-left py-3 px-4 font-medium text-slate-600">In AWS fleet</th>
                      <th scope="col" className="text-left py-3 px-4 font-medium text-slate-600">Registered</th>
                    </tr>
                  </thead>
                  <tbody>
                    {identityState.rows.map(ident => {
                      const level = (SCOPE_LEVELS.includes(ident.scope_level as AgentScopeLevel)
                        ? ident.scope_level
                        : null) as AgentScopeLevel | null;
                      const backed = provenance.rows.find(r => r.agent_id === ident.agent_id)?.fleetBacked ?? null;
                      return (
                        <tr key={ident.agent_id} className="border-b border-slate-100 hover:bg-slate-50">
                          <td className="py-3 px-4 text-xs font-mono text-slate-700">{ident.agent_id}</td>
                          <td className="py-3 px-4 text-xs text-slate-700">{ident.name || '—'}</td>
                          <td className="py-3 px-4">
                            {level == null ? (
                              <span className="text-[10px] text-slate-400">
                                unknown level ({String(ident.scope_level)})
                              </span>
                            ) : (
                              <span className={`text-[10px] font-medium px-2 py-0.5 rounded ${SCOPE_TAILWIND[level].light} ${SCOPE_TAILWIND[level].text}`}>
                                L{level} {AGENT_SCOPE_META[level].name}
                              </span>
                            )}
                          </td>
                          <td className="py-3 px-4 text-xs">
                            {ident.role_arn ? (
                              <span className="font-mono text-slate-600 break-all">{ident.role_arn}</span>
                            ) : (
                              <span className="text-slate-400">
                                none — not bound to an AWS principal
                              </span>
                            )}
                          </td>
                          <td className="py-3 px-4 text-xs">
                            {backed == null ? (
                              <span className="text-slate-400">unknown</span>
                            ) : backed ? (
                              <span className="inline-flex items-center gap-1 text-emerald-700">
                                <Icon name="check" className="w-3 h-3" /> discovered
                              </span>
                            ) : (
                              <span className="inline-flex items-center gap-1 text-amber-700">
                                <Icon name="x-mark" className="w-3 h-3" /> registry only
                              </span>
                            )}
                          </td>
                          <td className="py-3 px-4 text-[11px] text-slate-500">
                            {ident.created_at ? ident.created_at.replace('T', ' ').slice(0, 16) : '—'}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>

              {/* Scope distribution — a reduction over measured rows, so it is a
                  real figure regardless of the provenance verdict above. */}
              <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 shadow-sm p-5">
                <h4 className="text-sm font-semibold text-slate-900 mb-3">
                  Attested scope distribution
                </h4>
                <div className="grid grid-cols-4 gap-3">
                  {SCOPE_LEVELS.map(level => {
                    const n = identityState.rows.filter(i => i.scope_level === level).length;
                    return (
                      <div key={level} className={`rounded-lg border p-3 ${SCOPE_TAILWIND[level].light} border-slate-200`}>
                        <div className={`text-2xl font-bold ${SCOPE_TAILWIND[level].text}`}>{n}</div>
                        <div className="text-[11px] font-medium text-slate-700">L{level} {AGENT_SCOPE_META[level].name}</div>
                        <div className="text-[9px] text-slate-500 mt-0.5">{AGENT_SCOPE_META[level].description}</div>
                      </div>
                    );
                  })}
                </div>
                <p className="text-[10px] text-slate-400 mt-3">
                  Counted over the {identityState.rows.length} rows the registry returned. The
                  ceiling binds on the lower of the two parties&apos; scopes, so an L4 identity
                  delegating to an L2 identity is still capped at L2.
                </p>
              </div>
            </>
          )}
        </div>
      )}

      {activeTab === 'trust-policies' && (
        <div className="space-y-4">
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-2 text-sm text-slate-600">
              <span>Define which agents can communicate with each other and what actions are permitted.</span>
              {policiesLive
                ? <LiveDataBadge source="DynamoDB a2a-trust policies" detail="Read from the trust-policy table; these are the policies the delegation evaluator actually matches against." />
                : null}
            </div>
            <button
              onClick={() => {
                setShowAddPolicyToast(true);
                setTimeout(() => setShowAddPolicyToast(false), 3000);
              }}
              className="flex items-center gap-2 px-3 py-1.5 bg-blue-600 text-white text-sm font-medium rounded-lg hover:bg-blue-700 transition-colors"
            >
              <Icon name="plus" className="w-4 h-4" />
              Add Policy
            </button>
            {showAddPolicyToast && (
              <div className="fixed bottom-4 right-4 z-50 bg-slate-900 text-white px-4 py-3 rounded-lg shadow-lg flex items-center gap-2 animate-in slide-in-from-bottom-4">
                <Icon name="information-circle" className="w-5 h-5 text-blue-400" />
                <span className="text-sm">Policy creation coming soon</span>
              </div>
            )}
          </div>

          {/* Read failed. Previously this branch did not exist: the rejection was
              swallowed and A2A_TRUST_POLICIES rendered in its place, so a dead
              store looked like a configured one with six policies. */}
          {policiesFailed ? (
            <div className="rounded-xl border border-rose-200 bg-rose-50/70 px-4 py-4 flex items-start gap-2">
              <Icon name="exclamation-triangle" className="w-4 h-4 text-rose-500 mt-0.5 shrink-0" />
              <div className="text-xs text-rose-800">
                <span className="font-semibold">Could not read the trust policy store.</span>{' '}
                No policies are listed because none were read — this is not a statement that no
                policy is defined. The illustrative policy set is deliberately not substituted
                here; a populated list would hide the outage.
                <div className="text-[10px] text-rose-600 font-mono mt-1 break-all">
                  {policyState.kind === 'failed' ? policyState.error : ''}
                </div>
              </div>
            </div>
          ) : policyState.kind === 'loading' ? (
            <div className="bg-white rounded-xl border border-slate-200 p-8 text-center text-xs text-slate-400">
              Reading the trust policy store…
            </div>
          ) : displayPolicies.length === 0 ? (
            <div className="space-y-4">
              <div className="bg-white rounded-xl border border-slate-200 p-8 text-center">
                <Icon name="shield-check" className="w-10 h-10 text-slate-300 mx-auto mb-3" />
                <div className="text-sm font-semibold text-slate-800">No trust policies defined</div>
                <p className="text-xs text-slate-500 mt-1 max-w-md mx-auto">
                  The A2A trust policy store was read successfully and is empty. Delegation
                  therefore falls back to the built-in baseline (any-to-any, capped at L4), so
                  the autonomy ceiling still binds on the two parties&apos; attested scopes.
                </p>
              </div>
              {/* The illustrative set appears ONLY here — store reachable, store
                  empty — fenced and badged, as a starting point to copy. It is
                  never shown as a substitute for a failed read. */}
              <div className="rounded-xl border-2 border-dashed border-amber-300 bg-amber-50/40 p-4">
                <div className="flex items-center gap-2 mb-2">
                  <Icon name="beaker" className="w-4 h-4 text-amber-600" />
                  <span className="text-sm font-semibold text-amber-900">
                    Example policy set — {A2A_TRUST_POLICIES.length} patterns worth starting from
                  </span>
                  <MockDataBadge integration="A2A trust policy store (empty — these are templates, not configured policies)" />
                </div>
                <div className="space-y-1">
                  {A2A_TRUST_POLICIES.map(mockPolicyToDisplay).map(p => (
                    <div key={p.id} className="bg-white/80 rounded px-3 py-2 text-xs">
                      <span className="font-medium text-slate-800">{p.name}</span>
                      <span className="text-slate-400"> · {p.sourceAgent} → {p.targetAgent}</span>
                      <span className="text-slate-500"> · {p.allowedActions.join(', ') || 'any action'}</span>
                    </div>
                  ))}
                </div>
              </div>
            </div>
          ) : (
          <div className="grid gap-4">
            {displayPolicies.map(policy => (
              <div
                key={policy.id}
                className="bg-white rounded-xl border border-slate-200 p-4 hover:shadow-sm transition-shadow cursor-pointer focus-visible:ring-2 focus-visible:ring-blue-400 focus:outline-none"
                aria-pressed={selectedPolicy?.id === policy.id}
                {...rowButtonProps(() => setSelectedPolicy(selectedPolicy?.id === policy.id ? null : policy), `Trust policy ${policy.name}`)}
              >
                <div className="flex items-start justify-between">
                  <div className="flex-1">
                    <div className="flex items-center gap-2">
                      <h4 className="text-sm font-semibold text-slate-900">{policy.name}</h4>
                      <span className={`text-[10px] font-medium px-2 py-0.5 rounded ${
                        policy.status === 'active' ? 'bg-emerald-100 text-emerald-700' :
                        policy.status === 'testing' ? 'bg-amber-100 text-amber-700' :
                        'bg-slate-100 text-slate-600'
                      }`}>
                        {policy.status}
                      </span>
                    </div>
                    <p className="text-xs text-slate-600 mt-0.5">{policy.description}</p>
                    <div className="flex items-center gap-4 mt-2 text-[10px] text-slate-500">
                      <span className="flex items-center gap-1">
                        <Icon name="arrow-right" className="w-3 h-3" />
                        {policy.sourceAgent} → {policy.targetAgent}
                      </span>
                      <span>Actions: {policy.allowedActions.join(', ')}</span>
                      {policy.effect && <span>Effect: {policy.effect}</span>}
                      {policy.maxDelegatedAutonomy != null && <span>Max autonomy: L{policy.maxDelegatedAutonomy}</span>}
                      {policy.maxChainDepth != null && <span>Max depth: {policy.maxChainDepth}</span>}
                      {policy.rateLimit != null && <span>Rate: {policy.rateLimit}/min</span>}
                    </div>
                  </div>
                  <Icon name="chevron-right" className={`w-4 h-4 text-slate-400 transition-transform ${selectedPolicy?.id === policy.id ? 'rotate-90' : ''}`} />
                </div>

                {selectedPolicy?.id === policy.id && (
                  <div className="mt-4 pt-4 border-t border-slate-100 grid grid-cols-2 md:grid-cols-4 gap-4">
                    <div>
                      <div className="text-[10px] font-semibold text-slate-500 uppercase tracking-wide mb-2">Allowed Actions</div>
                      <div className="space-y-1">
                        {policy.allowedActions.map((action, i) => (
                          <div key={i} className="text-xs text-slate-700 flex items-center gap-1">
                            <Icon name="check" className="w-3 h-3 text-emerald-500" />
                            {action}
                          </div>
                        ))}
                      </div>
                    </div>
                    {policy.effect && (
                      <div>
                        <div className="text-[10px] font-semibold text-slate-500 uppercase tracking-wide mb-2">Delegation</div>
                        <div className="space-y-1 text-xs text-slate-700">
                          <div>Effect: {policy.effect}</div>
                          {policy.maxDelegatedAutonomy != null && <div>Max Autonomy: L{policy.maxDelegatedAutonomy}</div>}
                        </div>
                      </div>
                    )}
                    {policy.dataClassifications && policy.dataClassifications.length > 0 && (
                      <div>
                        <div className="text-[10px] font-semibold text-slate-500 uppercase tracking-wide mb-2">Data Access</div>
                        <div className="space-y-1">
                          {policy.dataClassifications.map((cls, i) => (
                            <div key={i} className="text-xs text-slate-700">{cls}</div>
                          ))}
                        </div>
                      </div>
                    )}
                    {(policy.requiresAuthentication != null || policy.requiresEncryption != null) && (
                      <div>
                        <div className="text-[10px] font-semibold text-slate-500 uppercase tracking-wide mb-2">Security</div>
                        <div className="space-y-1 text-xs text-slate-700">
                          <div className="flex items-center gap-1">
                            {policy.requiresAuthentication ? <Icon name="check" className="w-3 h-3 text-emerald-500" /> : <Icon name="x-mark" className="w-3 h-3 text-rose-500" />}
                            Authentication
                          </div>
                          <div className="flex items-center gap-1">
                            {policy.requiresEncryption ? <Icon name="check" className="w-3 h-3 text-emerald-500" /> : <Icon name="x-mark" className="w-3 h-3 text-rose-500" />}
                            Encryption
                          </div>
                        </div>
                      </div>
                    )}
                    {(policy.maxChainDepth != null || policy.rateLimit != null) && (
                      <div>
                        <div className="text-[10px] font-semibold text-slate-500 uppercase tracking-wide mb-2">Limits</div>
                        <div className="space-y-1 text-xs text-slate-700">
                          {policy.maxChainDepth != null && <div>Chain Depth: {policy.maxChainDepth}</div>}
                          {policy.rateLimit != null && <div>Rate Limit: {policy.rateLimit}/min</div>}
                        </div>
                      </div>
                    )}

                    {/* Cedar export — consumer for governA2AApi.exportCedar, which
                        shipped wrapped and unused. This is the bridge between the
                        trust policy and AgentCore gateway enforcement: the Cedar
                        statement is what a policy engine can actually evaluate,
                        whereas the row above is only AVA's own record. Offered only
                        for store-backed policies, since the endpoint resolves a
                        policy_id and the illustrative ids do not exist in it. */}
                    {policiesLive && (
                      <div className="col-span-2 md:col-span-4 pt-2 border-t border-slate-100">
                        <button
                          onClick={e => { e.stopPropagation(); loadCedar(policy.id); }}
                          className="flex items-center gap-1.5 text-[11px] font-medium text-blue-600 hover:text-blue-700"
                        >
                          <Icon name="code-bracket" className="w-3.5 h-3.5" />
                          {cedarFor === policy.id ? 'Hide Cedar statement' : 'Export as Cedar'}
                        </button>
                        {cedarFor === policy.id && (
                          <div className="mt-2">
                            {cedarRead == null ? (
                              <div className="text-[11px] text-slate-400">Generating Cedar statement…</div>
                            ) : cedarRead.ok ? (
                              <>
                                <pre className="bg-slate-900 text-slate-100 text-[10px] p-3 rounded-lg overflow-x-auto whitespace-pre-wrap">
                                  {cedarRead.value.cedar}
                                </pre>
                                <div className="text-[10px] text-slate-400 mt-1">
                                  Generated by the backend from this policy. Attaching it to an
                                  AgentCore policy engine is what turns the record into enforcement —
                                  nothing on this page enforces it today.
                                </div>
                              </>
                            ) : (
                              <div className="text-[11px] text-rose-700 bg-rose-50 border border-rose-200 rounded px-2 py-1.5">
                                Cedar export failed — no statement is shown rather than an empty
                                block that could read as &quot;this policy has no Cedar form&quot;.
                                <span className="font-mono text-[10px] block mt-0.5 break-all">{cedarRead.error}</span>
                              </div>
                            )}
                          </div>
                        )}
                      </div>
                    )}
                  </div>
                )}
              </div>
            ))}
          </div>
          )}
        </div>
      )}

      {activeTab === 'topology' && (
        <div className="space-y-4">
          {/* The real registry first, when it answered. AGENT_NODES below is a
              seven-node illustration with its own trustLevel vocabulary that maps
              to nothing in the store — it used to be the ONLY topology on the page
              and it was unbadged. */}
          {identityState.kind === 'measured' && identityState.rows.length > 0 && (
            <div className="bg-white rounded-xl border border-slate-200 p-5">
              <div className="flex items-center gap-2 mb-1">
                <h4 className="text-sm font-semibold text-slate-900">Registered trust network</h4>
                <ProvenanceChip p={provenance} fleetLoading={fleetLoading} />
              </div>
              <p className="text-xs text-slate-500 mb-4">
                The {identityState.rows.length} identities the trust store actually holds, grouped
                by attested scope. This is the graph the delegation evaluator reasons over.
              </p>
              <div className="grid grid-cols-4 gap-4">
                {SCOPE_LEVELS.map(level => {
                  const members = identityState.rows.filter(i => i.scope_level === level);
                  return (
                    <div key={level} className={`rounded-lg border-2 border-slate-200 ${SCOPE_TAILWIND[level].light} p-3`}>
                      <div className={`text-xs font-semibold ${SCOPE_TAILWIND[level].text} mb-2`}>
                        L{level} {AGENT_SCOPE_META[level].name}
                      </div>
                      {members.length === 0 ? (
                        <div className="text-[10px] text-slate-400">no identity at this level</div>
                      ) : (
                        <div className="space-y-1">
                          {members.map(m => (
                            <div key={m.agent_id} className="text-[10px] text-slate-700">
                              <div className="font-medium truncate">{m.name || m.agent_id}</div>
                              <div className="font-mono text-slate-500 truncate">{m.agent_id}</div>
                            </div>
                          ))}
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            </div>
          )}

          {identityState.kind === 'failed' && (
            <div className="rounded-xl border border-rose-200 bg-rose-50/70 px-4 py-3 text-xs text-rose-800 flex items-start gap-2">
              <Icon name="exclamation-triangle" className="w-4 h-4 text-rose-500 mt-0.5 shrink-0" />
              <span>
                The registered trust network could not be read, so only the illustrative
                topology below is shown. It is not this account&apos;s agent graph.
              </span>
            </div>
          )}

          <div className="rounded-xl border-2 border-dashed border-amber-300 bg-amber-50/40 p-4">
          <div className="flex items-center gap-2 mb-3">
            <Icon name="beaker" className="w-4 h-4 text-amber-600" />
            <span className="text-sm font-semibold text-amber-900">
              Illustrative topology — a {AGENT_NODES.length}-agent FSI reference estate
            </span>
            <MockDataBadge integration="Agent trust levels (the registry stores an autonomy scope, not a high/medium/low trust level)" />
          </div>
          <p className="text-xs text-amber-800 mb-3 max-w-3xl">
            Hand-drawn, and on a different axis from the registry above: these nodes carry a
            high/medium/low/untrusted <em>trust level</em>, which no AWS or AVA source records.
            Kept as a target-state picture of how an orchestrator, supervisors, specialists, and
            an untrusted third-party agent sit relative to each other.
          </p>
          <div className="bg-white rounded-xl border border-slate-200 p-5">
            <h4 className="text-sm font-semibold text-slate-900 mb-4">Agent Trust Network (reference)</h4>
            <div className="grid grid-cols-4 gap-4">
              {AGENT_NODES.map(agent => (
                <div
                  key={agent.id}
                  className={`p-4 rounded-lg border-2 ${trustLevelColors[agent.trustLevel]}`}
                >
                  <div className="flex items-center gap-2 mb-2">
                    <Icon name={agentTypeIcons[agent.type]} className="w-5 h-5" />
                    <span className="text-sm font-semibold">{agent.name}</span>
                  </div>
                  <div className="text-[10px] space-y-1">
                    <div>Type: {agent.type}</div>
                    <div>App: {agent.application}</div>
                    <div>Trust: {agent.trustLevel}</div>
                  </div>
                </div>
              ))}
            </div>
          </div>

          <div className="bg-white rounded-xl border border-slate-200 p-5">
            <h4 className="text-sm font-semibold text-slate-900 mb-3">Trust Level Definitions</h4>
            <div className="grid grid-cols-4 gap-4 text-xs">
              <div className="p-3 rounded-lg bg-emerald-50 border border-emerald-200">
                <div className="font-semibold text-emerald-800 mb-1">High Trust</div>
                <div className="text-emerald-700">Core platform agents with full access to other agents and all data classifications.</div>
              </div>
              <div className="p-3 rounded-lg bg-amber-50 border border-amber-200">
                <div className="font-semibold text-amber-800 mb-1">Medium Trust</div>
                <div className="text-amber-700">Specialist agents with scoped access to specific agents and confidential data.</div>
              </div>
              <div className="p-3 rounded-lg bg-orange-50 border border-orange-200">
                <div className="font-semibold text-orange-800 mb-1">Low Trust</div>
                <div className="text-orange-700">Worker agents with limited actions and internal data only.</div>
              </div>
              <div className="p-3 rounded-lg bg-rose-50 border border-rose-200">
                <div className="font-semibold text-rose-800 mb-1">Untrusted</div>
                <div className="text-rose-700">External agents sandboxed to public data and query-only actions.</div>
              </div>
            </div>
          </div>
          </div>
        </div>
      )}

      {activeTab === 'protocols' && (
        <div className="space-y-4">
          {/* Reference material, not an inventory read. Labelled so these schemas
              are not mistaken for protocols discovered in the account. */}
          <div className="flex items-center gap-2 text-sm text-slate-600">
            <span>Message schemas and validation rules for agent-to-agent communication.</span>
            <span className="text-[9px] px-1.5 py-0.5 rounded bg-slate-100 text-slate-600 border border-slate-300">
              Reference contracts
            </span>
          </div>
          <p className="text-xs text-slate-500 -mt-2">
            Authored contracts to adopt, not schemas discovered in this account. Nothing here is
            read from an EventBridge schema registry or an API Gateway model.
          </p>

          {COMMUNICATION_PROTOCOLS.map(protocol => (
            <div key={protocol.id} className="bg-white rounded-xl border border-slate-200 p-4">
              <div className="flex items-start justify-between mb-3">
                <div>
                  <div className="flex items-center gap-2">
                    <h4 className="text-sm font-semibold text-slate-900">{protocol.name}</h4>
                    <span className="text-[10px] px-2 py-0.5 rounded bg-blue-100 text-blue-700 font-medium">
                      {protocol.awsService}
                    </span>
                  </div>
                  <p className="text-xs text-slate-600 mt-0.5">{protocol.description}</p>
                </div>
                <div className="flex items-center gap-2 text-[10px]">
                  {protocol.dlqEnabled && (
                    <span className="px-2 py-0.5 rounded bg-emerald-100 text-emerald-700">DLQ Enabled</span>
                  )}
                  <span className="px-2 py-0.5 rounded bg-slate-100 text-slate-600">
                    {protocol.retryPolicy.maxRetries} retries
                  </span>
                </div>
              </div>

              <div className="grid grid-cols-2 gap-4">
                <div>
                  <div className="text-[10px] font-semibold text-slate-500 uppercase tracking-wide mb-2">Message Schema</div>
                  <pre className="bg-slate-900 text-slate-100 text-[10px] p-3 rounded-lg overflow-x-auto max-h-48">
                    {protocol.messageSchema}
                  </pre>
                </div>
                <div>
                  <div className="text-[10px] font-semibold text-slate-500 uppercase tracking-wide mb-2">Validation Rules</div>
                  <div className="space-y-1">
                    {protocol.validationRules.map((rule, i) => (
                      <div key={i} className="flex items-start gap-2 text-xs text-slate-700">
                        <Icon name="check" className="w-3 h-3 text-emerald-500 mt-0.5" />
                        {rule}
                      </div>
                    ))}
                  </div>
                </div>
              </div>
            </div>
          ))}
        </div>
      )}

      {activeTab === 'audit' && (
        <div className="rounded-xl border-2 border-dashed border-amber-300 bg-amber-50/40 p-4 space-y-4">
          {/* These four tiles used to sit in the page headline next to the live
              policy count. They are reductions over A2A_EVENTS — seven hardcoded
              events, all stamped the same day — so they now live beside the rows
              they describe, where the window label and the Demo badge are
              unavoidable. The real delegation decisions the evaluator emits go to
              the audit service (category=a2a); surfacing those is the live path. */}
          <div>
            <div className="flex items-center gap-2">
              <Icon name="beaker" className="w-4 h-4 text-amber-600" />
              <span className="text-sm font-semibold text-amber-900">
                Worked example — {A2A_EVENTS.length} sampled delegation events
              </span>
              <MockDataBadge integration="A2A delegation audit events (governAuditApi, category=a2a)" />
            </div>
            <p className="text-xs text-amber-800 mt-1 max-w-3xl">
              A fixed snapshot ({A2A_EVENT_WINDOW_LABEL}), not a rolling feed and not this
              account&apos;s traffic. Every <code>evaluate</code> call made from the delegation
              evaluator above does append a real audit event; this table shows the shape such a
              feed takes, including the three ways a hop gets refused — no policy, action not
              allow-listed, and rate limit.
            </p>
          </div>
          <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
            {[
              { label: 'Sampled events', value: `${A2A_EVENTS.length}`, note: A2A_EVENT_WINDOW_LABEL },
              {
                label: 'Success rate',
                value: `${Math.round((A2A_EVENTS.filter(e => e.status === 'success').length / A2A_EVENTS.length) * 100)}%`,
                note: 'over the sample',
              },
              { label: 'Denied', value: `${A2A_EVENTS.filter(e => e.status === 'denied').length}`, note: 'policy refusals in the sample' },
              { label: 'P50 latency', value: `${A2A_P50_LATENCY_MS}ms`, note: 'median of the sample' },
            ].map(t => (
              <div key={t.label} className="bg-white/80 rounded-lg border border-amber-200 p-3">
                <div className="text-xs text-slate-500 mb-1">{t.label}</div>
                <div className="text-xl font-bold text-slate-800">{t.value}</div>
                <div className="text-[10px] text-slate-400 mt-0.5">{t.note}</div>
              </div>
            ))}
          </div>
          <div className="flex items-center gap-4">
            <div className="flex items-center gap-2 bg-slate-100 rounded-lg p-1" role="group" aria-label="Filter audit events">
              {(['all', 'success', 'denied', 'failed'] as const).map((filter) => (
                <button
                  key={filter}
                  onClick={() => setAuditFilter(filter)}
                  aria-pressed={auditFilter === filter}
                  className={`px-3 py-1 text-xs font-medium rounded transition-colors ${
                    auditFilter === filter
                      ? 'bg-white shadow-sm text-slate-900'
                      : 'text-slate-600 hover:text-slate-900'
                  }`}
                >
                  {filter.charAt(0).toUpperCase() + filter.slice(1)}
                </button>
              ))}
            </div>
          </div>

          <div className="bg-white rounded-xl border border-slate-200 overflow-hidden">
            <table className="w-full text-sm">
              <thead className="bg-slate-50 border-b border-slate-200">
                <tr>
                  <th scope="col" className="text-left py-3 px-4 font-medium text-slate-600">Timestamp</th>
                  <th scope="col" className="text-left py-3 px-4 font-medium text-slate-600">Source → Target</th>
                  <th scope="col" className="text-left py-3 px-4 font-medium text-slate-600">Action</th>
                  <th scope="col" className="text-center py-3 px-4 font-medium text-slate-600">Status</th>
                  <th scope="col" className="text-right py-3 px-4 font-medium text-slate-600">Latency</th>
                  <th scope="col" className="text-left py-3 px-4 font-medium text-slate-600">Details</th>
                </tr>
              </thead>
              <tbody>
                {A2A_EVENTS.filter(event => auditFilter === 'all' || event.status === auditFilter || (auditFilter === 'failed' && event.status === 'rate-limited')).map(event => (
                  <tr key={event.id} className="border-b border-slate-100 hover:bg-slate-50">
                    <td className="py-3 px-4 text-xs text-slate-500">
                      {new Date(event.timestamp).toLocaleTimeString()}
                    </td>
                    <td className="py-3 px-4">
                      <div className="flex items-center gap-1 text-xs">
                        <span className="font-medium text-slate-700">{event.sourceAgent.replace('agent-', '')}</span>
                        <Icon name="arrow-right" className="w-3 h-3 text-slate-400" />
                        <span className="font-medium text-slate-700">{event.targetAgent.replace('agent-', '')}</span>
                      </div>
                    </td>
                    <td className="py-3 px-4 text-xs text-slate-600">{event.action}</td>
                    <td className="py-3 px-4 text-center">
                      <span className={`text-[10px] font-semibold px-2 py-1 rounded ${statusColors[event.status]}`}>
                        {event.status}
                      </span>
                    </td>
                    <td className="py-3 px-4 text-right text-xs text-slate-500">{event.latencyMs}ms</td>
                    <td className="py-3 px-4 text-xs text-slate-500">
                      {event.policyApplied ? (
                        <span className="text-blue-600">Policy: {event.policyApplied}</span>
                      ) : event.reason ? (
                        <span className="text-rose-600">{event.reason}</span>
                      ) : '—'}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {activeTab === 'aws-patterns' && (
        <div className="space-y-4">
          <div className="flex items-center gap-2 text-sm text-slate-600">
            <span>Implement A2A governance using AWS services for production-grade multi-agent systems.</span>
            <span className="text-[9px] px-1.5 py-0.5 rounded bg-slate-100 text-slate-600 border border-slate-300">
              Reference patterns
            </span>
          </div>

          <div className="grid gap-4">
            {AWS_A2A_PATTERNS.map(pattern => (
              <div
                key={pattern.id}
                className={`bg-white rounded-xl border-2 p-4 cursor-pointer transition-all focus-visible:ring-2 focus-visible:ring-blue-400 focus:outline-none ${
                  selectedPattern === pattern.id
                    ? 'border-blue-500 shadow-md'
                    : 'border-slate-200 hover:border-slate-300 hover:shadow-sm'
                }`}
                aria-pressed={selectedPattern === pattern.id}
                {...rowButtonProps(() => setSelectedPattern(selectedPattern === pattern.id ? null : pattern.id), `AWS pattern ${pattern.name}`)}
              >
                <div className="flex items-start gap-3">
                  <div
                    className="w-10 h-10 rounded-lg flex items-center justify-center"
                    style={{ backgroundColor: `${pattern.color}15` }}
                  >
                    <Icon name={pattern.icon} className="w-5 h-5" style={{ color: pattern.color }} />
                  </div>
                  <div className="flex-1">
                    <div className="flex items-center gap-2">
                      <h4 className="text-sm font-semibold text-slate-900">{pattern.name}</h4>
                      <span className="text-[10px] px-2 py-0.5 rounded bg-orange-100 text-orange-700 font-medium">
                        {pattern.service}
                      </span>
                    </div>
                    <p className="text-xs text-slate-600 mt-0.5">{pattern.description}</p>
                    <div className="mt-2 text-[10px] text-slate-500">
                      <strong>Use case:</strong> {pattern.useCase}
                    </div>
                  </div>
                  <Icon name="chevron-right" className={`w-4 h-4 text-slate-400 transition-transform ${selectedPattern === pattern.id ? 'rotate-90' : ''}`} />
                </div>

                {selectedPattern === pattern.id && (
                  <div className="mt-4 pt-4 border-t border-slate-100">
                    <div className="text-[10px] font-semibold text-slate-500 uppercase tracking-wide mb-2">Configuration Example</div>
                    <pre className="bg-slate-900 text-slate-100 text-[10px] p-3 rounded-lg overflow-x-auto max-h-80">
                      {pattern.configExample}
                    </pre>
                  </div>
                )}
              </div>
            ))}
          </div>

          <div className="bg-emerald-50 border border-emerald-200 rounded-lg p-4 text-sm text-emerald-800">
            <Icon name="check-circle" className="w-5 h-5 inline mr-2" />
            <strong>Best Practice:</strong> Combine multiple patterns for defense in depth — use IAM for authorization,
            EventBridge schemas for contract validation, and SQS DLQs for reliability.
          </div>
        </div>
      )}
    </div>
  );
}
