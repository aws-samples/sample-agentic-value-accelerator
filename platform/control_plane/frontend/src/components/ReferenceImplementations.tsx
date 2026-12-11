import { useState, useEffect } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { deploymentsApi } from '../api/client';
import { openFsiApp } from '../lib/fsiAppLink';
import type { Deployment } from '../types';

export interface RefImplPrerequisite {
  title: string;
  reason: string;
  // Multi-line shell command operators should run once per account/region before first deploy.
  command: string;
  docs_url?: string;
}

export interface RefImplConfig {
  id: string;
  name: string;
  domain: string;
  description: string;
  status: string;
  color: string;
  features: string[];
  agents: string[];
  frameworks: { id: string; name: string }[];
  deployment_patterns: { id: string; name: string; description: string }[];
  parameters: { name: string; type: string; description: string; required: boolean; default?: string; input_type?: string; help_url?: string }[];
  tags: string[];
  prerequisites?: RefImplPrerequisite[];
  hidden?: boolean;
}

const IMPLEMENTATIONS: RefImplConfig[] = [
  {
    id: 'agent-safety',
    name: 'Agent Safety Controls',
    domain: 'Platform & Governance',
    description: 'Human-in-the-loop safety toolkit for AgentCore — centralized dashboard with cost, evaluation, and observability signals, plus a kill switch (IAM deny policy) and per-session intervention controls. Auto-provisions budgets, evaluation configs, and anomaly alarms per agent.',
    status: 'Available',
    color: 'blue',
    features: ['Unified signals dashboard', 'Kill switch (IAM deny)', 'Per-session controls', 'Auto budgets + alarms', 'Audit trail'],
    agents: ['Auto Budget Lambda', 'Auto Eval Lambda', 'Auto Obs Lambda', 'Session Reporter', 'Kill Switch'],
    frameworks: [{ id: 'strands', name: 'Strands Agents SDK' }],
    deployment_patterns: [{ id: 'bash', name: 'Bash orchestration', description: 'Modular deploy-all.sh across dashboard, cost/eval/obs controls, and sample agent' }],
    parameters: [],
    tags: ['safety', 'governance', 'hil', 'agentcore', 'cognito', 'cloudfront'],
    hidden: false,
  },
  {
    id: 'market-surveillance',
    name: 'Market Surveillance',
    domain: 'Capital Markets',
    description: 'AI-powered surveillance system for detecting and investigating suspicious trading patterns in Fixed Income markets using multi-agent orchestration on AWS Bedrock AgentCore.',
    status: 'Available',
    color: 'violet',
    features: ['Trade pattern detection', '29 decision tree rules', 'Audit-ready reports', 'Configuration-driven workflows', 'Cognito auth'],
    agents: ['Coordinator', 'Data Discovery', 'Enrichment', 'Rule Evaluation'],
    frameworks: [{ id: 'strands', name: 'Strands Agents SDK' }],
    deployment_patterns: [{ id: 'terraform', name: 'Terraform', description: 'Multi-module Terraform deployment (Foundations + App Infrastructure)' }],
    parameters: [],
    tags: ['surveillance', 'capital-markets', 'compliance', 'fixed-income', 'agentcore'],
    prerequisites: [
      {
        title: 'Route AgentCore traces through CloudWatch Logs',
        reason: 'The Terraform module provisions an aws_cloudwatch_log_delivery for AgentCore traces. X-Ray must be pointed at CloudWatch Logs and allowed to write to the aws/spans log group first. This is an account+region one-time setup — CodeBuild\'s role does not have these permissions.',
        command: 'ACCOUNT=$(aws sts get-caller-identity --query Account --output text) && REGION=us-east-1 && aws logs put-resource-policy \\\n  --region $REGION \\\n  --policy-name AWSServiceRoleForXRayLogs \\\n  --policy-document "{\\"Version\\":\\"2012-10-17\\",\\"Statement\\":[{\\"Effect\\":\\"Allow\\",\\"Principal\\":{\\"Service\\":\\"xray.amazonaws.com\\"},\\"Action\\":\\"logs:PutLogEvents\\",\\"Resource\\":\\"arn:aws:logs:$REGION:$ACCOUNT:log-group:aws/spans:*\\"}]}" && \\\naws xray update-trace-segment-destination --destination CloudWatchLogs --region $REGION',
        docs_url: 'https://docs.aws.amazon.com/xray/latest/devguide/xray-trace-segment-destination.html',
      },
    ],
  },
  {
    id: 'shopping-concierge-agent',
    name: 'Shopping Concierge Agent',
    domain: 'Agentic Payments',
    description: 'AI-powered concierge with shopping assistance, product search, cart management, and mock payment support. Built with Strands SDK, MCP tools, and AWS Bedrock AgentCore.',
    status: 'Available',
    color: 'blue',
    features: ['Product search & recommendations', 'Cart & payment', 'Conversation memory', 'Real-time streaming', 'Cognito auth'],
    agents: ['Shopping Assistant', 'Payment Agent'],
    frameworks: [{ id: 'strands', name: 'Strands Agents SDK' }],
    deployment_patterns: [{ id: 'cdk', name: 'AWS CDK', description: 'Multi-stack CDK deployment (Amplify + MCP Servers + Agent + Frontend)' }],
    parameters: [
      { name: 'serp_api_key', type: 'string', description: 'SERP API key for product search (optional)', required: false, default: '', input_type: 'password', help_url: 'https://serpapi.com/users/sign_up' },
    ],
    tags: ['shopping', 'payments', 'concierge', 'strands', 'mcp', 'amplify', 'agentcore'],
  },
  {
    id: 'case-management',
    name: 'Case Management',
    domain: 'Fraud & Compliance',
    description: 'AI-powered fraud detection and case management platform. Real-time transaction scoring, pattern recognition (smurfing, velocity, mule accounts), and natural-language investigation powered by Claude Sonnet 4 on Bedrock.',
    status: 'Available',
    color: 'violet',
    features: ['Real-time fraud scoring', 'Pattern recognition', 'Natural-language investigation', 'Three-tier decision engine', 'CloudFront + OAC'],
    agents: ['Fraud Analyst', 'SAR Report Agent'],
    frameworks: [{ id: 'strands', name: 'Strands Agents SDK' }],
    deployment_patterns: [{ id: 'bash', name: 'Bash + CDK', description: 'Bash orchestration with CDK for optional AgentCore SAR stack' }],
    parameters: [],
    tags: ['fraud', 'case-management', 'dynamodb', 'bedrock', 'cloudfront', 'agentcore'],
  },
  {
    // `id` is an identifier, not a label: it selects the source directory, the template
    // metadata and every derived AWS resource name. Renaming the app is a display change only.
    id: 'kyc-governance-insights',
    name: 'KYC - Controlled Quality Output',
    domain: 'Risk & Compliance',
    description: 'Governed KYC assessment for corporate banking onboarding. Two specialist agents produce credit and compliance findings, then a non-bypassable governance layer applies deterministic financial checks, sanctions/PEP screening, a three-layer policy cascade (ORG/APP/REQUEST) and an LLM-as-Judge quality score to reach the final APPROVE / ESCALATE / DECLINE / BLOCK decision. Ships a two-mode console: a guided walkthrough for presenters and a full governance console (fleet, evaluations, earned autonomy).',
    status: 'Available',
    color: 'emerald',
    features: ['Non-bypassable governance layer', 'Deterministic ratio recomputation', 'Sanctions / PEP screening', 'Three-layer policy cascade', 'LLM-as-Judge scoring', 'Basic + Advanced console'],
    agents: ['Credit Analyst', 'Compliance Officer', 'Supervisor / Orchestrator'],
    // LangGraph only. The Strands implementation was removed from this reference
    // implementation, so offering it here would build an image whose use-case source path
    // does not exist. The deploy form hides the picker when there is a single framework.
    frameworks: [
      { id: 'langchain_langgraph', name: 'LangGraph' },
    ],
    deployment_patterns: [{ id: 'terraform', name: 'Terraform + CloudFormation', description: 'Self-contained AgentCore runtime (Terraform infra/runtime/ui) plus CloudFormation stacks for the governance microservices and console services' }],
    parameters: [
      { name: 'project_name', type: 'string', description: 'Project name prefix for all resources', required: false, default: 'kyc-governance-insights' },
      { name: 'aws_region', type: 'string', description: 'AWS region to deploy into', required: false, default: 'us-east-1' },
      { name: 'governance_mode', type: 'string', description: 'external = deployed governance services are authoritative and failures fail closed; local = in-process equivalents for dev', required: false, default: 'external' },
      { name: 'governance_ssm_prefix', type: 'string', description: 'SSM prefix the governance stacks publish their Lambda function names to. The runtime resolves the 5 function names from here and invokes them directly with IAM auth, so there is no public endpoint and no account-specific value is committed.', required: false, default: '/kyc-gov/demo' },
    ],
    tags: ['kyc', 'aml', 'governance', 'sanctions', 'pep', 'cedar', 'verified-permissions', 'bedrock-guardrails', 'agentcore', 'terraform'],
    prerequisites: [
      {
        title: 'Deploy the governance services before the agent runtime',
        reason: 'The agent runtime resolves the five governance Lambda function names from SSM under governance_ssm_prefix. With governance_mode=external (the default) a runtime holding blank names fails CLOSED — every assessment returns ESCALATE instead of APPROVE. The bundled deploy.sh enforces this order and aborts if fewer than five function names are published; run it rather than deploying the runtime on its own.',
        command: 'cd applications/reference_implementations/kyc-governance-insights && ./deploy.sh --region us-east-1',
      },
    ],
  },
  {
    id: 'merchant-onboarding',
    name: 'Merchant Onboarding',
    domain: 'Payments',
    description: 'AI-powered merchant onboarding platform with document processing (Textract OCR), OFAC sanctions screening, fraud risk assessment, and a three-gate Human-in-the-Loop approval workflow. Built with Strands Agents SDK and AWS Bedrock.',
    status: 'Available',
    color: 'teal',
    features: ['Document OCR (Textract)', 'OFAC sanctions screening', 'AI fraud risk assessment', 'Human-in-the-Loop (3 gates)', 'KYB / KYC workflow'],
    agents: ['Document Processor', 'Compliance Checker', 'Onboarding Agent'],
    frameworks: [{ id: 'strands', name: 'Strands Agents SDK' }],
    deployment_patterns: [{ id: 'cdk', name: 'AWS CDK', description: 'Multi-stack CDK deployment (DynamoDB + S3 + Lambda + Bedrock Agent + Frontend)' }],
    parameters: [
      { name: 'project_name', type: 'string', description: 'Project name prefix for all resources', required: false, default: 'merchant-onboarding' },
      { name: 'aws_region', type: 'string', description: 'AWS region to deploy into', required: false, default: 'us-east-2' },
      { name: 'sanctions_api_key', type: 'string', description: 'sanctions.network API key for OFAC screening (optional — mock used if not set)', required: false, default: '', input_type: 'password', help_url: 'https://sanctions.network' },
    ],
    tags: ['merchant-onboarding', 'payments', 'kyc', 'kyb', 'compliance', 'ofac', 'human-in-the-loop', 'bedrock', 'textract', 'cdk'],
  },
  {
    id: 'sales-recommend',
    name: 'Investment Research and Risk Accelerator',
    domain: 'Capital Markets',
    description: 'AI-powered AWS solution recommendation agent for non-technical business leaders. RAG against a curated solution catalog with interactive clarifying questions and business-outcome-first highlights. Self-contained: the stack creates its own Bedrock Knowledge Base (OpenSearch Serverless + S3) and auto-populates the catalog from a repo list via CodeBuild. Single Strands agent on Bedrock AgentCore, Next.js UI on ECS Fargate behind CloudFront basic auth.',
    status: 'Available',
    color: 'teal',
    features: ['Self-provisioned Knowledge Base', 'Auto-generated catalog (repo → profile)', 'RAG over solution catalog', 'Interactive clarifying questions', 'CloudFront basic auth'],
    agents: ['Solutions Advisor', 'Wiki Generator (catalog builder)'],
    frameworks: [{ id: 'strands', name: 'Strands Agents SDK' }],
    deployment_patterns: [{ id: 'terraform', name: 'Terraform', description: 'Single-root Terraform (KB + wiki-generator + AgentCore + ECS Fargate + CloudFront), driven by the headless root deploy.sh' }],
    parameters: [],
    tags: ['sales', 'rag', 'streaming', 'interactive', 'strands', 'agentcore', 'knowledge-base', 'opensearch-serverless', 'ecs-fargate', 'cloudfront'],
    hidden: false,
  },
  {
    id: 'agentcore-in-a-box',
    name: 'AgentCore in a Box',
    domain: 'Multi-Vertical Demo',
    description: 'Grab-and-go Amazon Bedrock AgentCore demo. One command deploys four verticalized 11-agent desks (Capital Markets, Insurance, Banking, FinTech) on one shared platform, wiring 12 of the 13 AgentCore primitives live (Gateway, Policy, Identity, Browser, Code Interpreter, Memory, Runtime, Evaluations, Registry, Harness, Optimization, Observability). Includes a live admin RBAC governance layer enforced at four independent layers (Runtime pre-check, Gateway interceptor, Cedar policy, IAM Deny backstop).',
    status: 'Available',
    color: 'indigo',
    features: [
      '4 verticalized 11-agent desks',
      '12 of 13 AgentCore primitives live',
      'Admin RBAC + Cedar policy',
      '3LO + M2M + API-key identity',
      'Governance Graph + approval workflow',
    ],
    agents: ['Investment Committee', 'Underwriting Committee', 'Credit Committee', 'Risk & Growth Council', 'Meridian Express (config-only)'],
    frameworks: [{ id: 'strands', name: 'Strands Agents SDK' }],
    deployment_patterns: [{ id: 'cdk', name: 'AWS CDK', description: 'CDK (TypeScript) + AgentCore control-plane CLI orchestrated by deploy.sh; ARM64 agent container pushed to ECR' }],
    parameters: [
      { name: 'project_name', type: 'string', description: 'Project name prefix for all resources', required: false, default: 'agentcore-in-a-box' },
      { name: 'aws_region', type: 'string', description: 'AWS region to deploy into (must be AgentCore-available)', required: true },
    ],
    tags: ['agentcore', 'multi-agent', 'governance', 'rbac', 'cedar', 'strands', 'cdk', 'cognito', 'demo', 'capital-markets', 'insurance', 'banking', 'fintech'],
  },
  {
    id: 'ai-eval-platform',
    name: 'AI Agent Evaluation Platform — FSI',
    domain: 'Evaluation & Governance',
    description: 'Seven-phase evaluation pipeline for FSI agents on Bedrock AgentCore: model quality (BLEU/ROUGE/judge), prompt variants (Promptfoo), grounded RAG, deployed-agent trajectories, multi-agent coordination, Bedrock Guardrail safety, and Cedar-ENFORCE authorization through an MCP gateway. Ships a React dashboard (private CloudFront, AVA FSI SSO at the edge + API), FastAPI Lambda, 6 AgentCore runtimes, self-hosted Langfuse v3, and seeded datasets + registry records.',
    status: 'Available',
    color: 'amber',
    features: [
      '7-phase eval pipeline (model → prompt → RAG → agent → multi-agent → safety → authz)',
      '6 AgentCore runtimes (runner, SUT, Risk MCP, orchestrator + 2 specialists)',
      'Cedar ENFORCE on MCP gateway (Cognito CUSTOM_JWT)',
      'Self-hosted Langfuse v3 with trace deep-links',
      'AVA FSI SSO at CF edge + API Lambda authorizer',
    ],
    agents: ['Eval Runner', 'Trade-Ops Agent', 'Orchestrator', 'Equities Specialist', 'Fixed Income Specialist', 'Risk MCP Server'],
    frameworks: [{ id: 'strands', name: 'Strands Agents SDK' }],
    deployment_patterns: [{ id: 'cdk', name: 'AWS CDK + agentcore CLI', description: '8 CDK stacks (network, storage, auth, guardrail, Langfuse, api, dashboard, waf) + 6 agentcore deploys + Phase 7 Cedar gateway, orchestrated by scripts/deploy.sh' }],
    parameters: [
      { name: 'project_name', type: 'string', description: 'Project name prefix for all resources (lets a second isolated copy coexist)', required: false, default: 'ai-eval-fsi' },
      { name: 'aws_region', type: 'string', description: 'AWS region to deploy into (CloudFront WAF is always pinned to us-east-1)', required: false, default: 'us-east-1' },
    ],
    tags: ['evaluation', 'fsi', 'agentcore', 'strands', 'langfuse', 'cedar', 'mcp', 'bedrock-guardrails', 'cloudfront', 'cdk', 'ava-sso'],
    hidden: false,
  },
];

export default function ReferenceImplementations() {
  const navigate = useNavigate();
  const [search, setSearch] = useState('');
  const [deployments, setDeployments] = useState<Record<string, Deployment>>({});

  useEffect(() => {
    deploymentsApi.list().then(deps => {
      const map: Record<string, Deployment> = {};
      for (const d of deps) {
        if (d.status === 'deployed' && IMPLEMENTATIONS.some(impl => impl.id === d.template_id)) {
          if (!map[d.template_id] || d.updated_at > map[d.template_id].updated_at) map[d.template_id] = d;
        }
      }
      setDeployments(map);
    }).catch(() => {});
  }, []);

  const filtered = IMPLEMENTATIONS.filter(impl =>
    !impl.hidden && (
      !search || impl.name.toLowerCase().includes(search.toLowerCase())
      || impl.description.toLowerCase().includes(search.toLowerCase())
      || impl.domain.toLowerCase().includes(search.toLowerCase())
    )
  );

  return (
    <div className="min-h-[calc(100vh-4rem)] relative">
      {/* Ombre gradient background */}
      <div className="absolute inset-0 pointer-events-none" style={{
        background: 'radial-gradient(ellipse 80% 70% at 20% 50%, rgba(219,234,254,0.8) 0%, transparent 60%), radial-gradient(ellipse 60% 80% at 80% 40%, rgba(221,214,254,0.6) 0%, transparent 55%), radial-gradient(ellipse 50% 60% at 50% 80%, rgba(252,231,243,0.5) 0%, transparent 50%)',
        animation: 'gradientDrift 20s ease-in-out infinite',
      }} />
      <div className="relative max-w-7xl mx-auto px-6 py-10">
      <div className="mb-8 animate-fade-in">
        <Link to="/applications" className="text-sm text-slate-400 hover:text-slate-600 transition-colors font-medium">&larr; Back to Applications</Link>
        <h1 className="text-3xl font-semibold text-slate-900 tracking-tight mt-3">Reference Implementations</h1>
        <p className="text-slate-500 mt-2 max-w-2xl">End-to-end full-stack solutions for specific FSI use cases. Complete architectures with infrastructure, backend, and frontend.</p>
      </div>

      {/* How it works */}
      <div className="card bg-violet-50/50 border-violet-200/60 mb-6 animate-fade-in stagger-1">
        <div className="flex items-start gap-3">
          <div className="w-8 h-8 rounded-xl bg-violet-100 flex items-center justify-center flex-shrink-0 mt-0.5">
            <svg className="w-4 h-4 text-violet-600" fill="none" viewBox="0 0 24 24" stroke="currentColor"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.5} d="M9 12l2 2 4-4m7.938-4.014A9.956 9.956 0 0112 2C6.477 2 2 6.477 2 12s4.477 10 10 10 10-4.477 10-10c0-1.628-.388-3.165-1.076-4.524" /></svg>
          </div>
          <div>
            <p className="text-sm text-violet-900 font-semibold">How Reference Implementation deployment works</p>
            <p className="text-sm text-violet-700/80 mt-1">Reference implementations are <strong>complete full-stack applications</strong> with frontend UI, backend APIs, and infrastructure — each tailored to a specific FSI use case. They are deployed via CI/CD pipeline.</p>
          </div>
        </div>
      </div>

      {/* Search */}
      <div className="relative mb-8 animate-fade-in stagger-1">
        <svg className="absolute left-4 top-1/2 -translate-y-1/2 w-5 h-5 text-slate-400 pointer-events-none" fill="none" viewBox="0 0 24 24" stroke="currentColor">
          <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.5} d="M21 21l-6-6m2-5a7 7 0 11-14 0 7 7 0 0114 0z" />
        </svg>
        <input type="text" placeholder="Search reference implementations..." value={search} onChange={e => setSearch(e.target.value)}
          className="w-full py-3 bg-white border border-slate-200 rounded-lg text-slate-800 text-sm outline-none transition-all duration-150 focus:border-blue-400 pr-4"
          style={{ paddingLeft: '2.75rem' }} />
      </div>

      <div className="grid grid-cols-1 md:grid-cols-2 gap-5 animate-fade-in stagger-2">
        {filtered.map(impl => (
          <div key={impl.id} className="card hover:border-blue-200 transition-all flex flex-col group">
            <div className="flex items-center justify-between mb-4">
              <span className={`text-xs font-semibold px-3 py-1 rounded-lg ${
                impl.color === 'violet' ? 'bg-violet-50 text-violet-700 border border-violet-200' :
                impl.color === 'blue' ? 'bg-blue-50 text-blue-700 border border-blue-200' :
                'bg-teal-50 text-teal-700 border border-teal-200'
              }`}>
                {impl.domain}
              </span>
              <span className={`text-xs font-semibold px-3 py-1 rounded-lg ${
                impl.status === 'Available' ? 'bg-emerald-50 text-emerald-700 border border-emerald-200' :
                'bg-slate-50 text-slate-500 border border-slate-200'
              }`}>{impl.status}</span>
            </div>
            <h3 className="text-xl font-bold text-slate-900 mb-2 group-hover:text-blue-700 transition-colors">{impl.name}</h3>
            <p className="text-sm text-slate-500 mb-5 flex-1 leading-relaxed">{impl.description}</p>

            <div className="mb-4">
              <h4 className="text-xs font-semibold text-slate-400 uppercase tracking-wide mb-2">Agents</h4>
              <div className="flex flex-wrap gap-1.5">
                {impl.agents.map(a => (
                  <span key={a} className="text-xs px-2.5 py-1 bg-blue-50 text-blue-600 rounded-lg font-medium">{a}</span>
                ))}
              </div>
            </div>

            <div className="mb-4">
              <h4 className="text-xs font-semibold text-slate-400 uppercase tracking-wide mb-2">Features</h4>
              <div className="flex flex-wrap gap-1.5">
                {impl.features.map(f => (
                  <span key={f} className="text-xs px-2.5 py-1 bg-slate-50 text-slate-600 rounded-lg border border-slate-200">{f}</span>
                ))}
              </div>
            </div>

            {(() => {
              const dep = deployments[impl.id];
              if (!dep && impl.status === 'Available') {
                return (
                  <div className="flex gap-2.5 pt-4 border-t border-slate-100">
                    <button onClick={() => navigate('/docs/ref-impl-overview')} className="btn-secondary text-xs flex-1 py-2">View Documentation</button>
                    <button
                      onClick={() => navigate(`/applications/reference-implementations/deploy/${impl.id}`, { state: { impl } })}
                      title="Deploy this reference implementation"
                      className="text-xs flex-1 py-2 px-4 rounded-lg bg-blue-600 text-white font-medium text-center hover:bg-blue-700 transition-colors">
                      Deploy
                    </button>
                  </div>
                );
              }
              if (!dep) {
                return (
                  <div className="flex gap-2.5 pt-4 border-t border-slate-100">
                    <button onClick={() => navigate('/docs/ref-impl-overview')} className="btn-secondary text-xs flex-1 py-2">View Documentation</button>
                    <button disabled className="text-xs flex-1 py-2 px-4 rounded-lg bg-slate-100 text-slate-400 font-medium cursor-not-allowed">Coming Soon</button>
                  </div>
                );
              }
              // Reference apps advertise their frontend URL under a few different
              // keys depending on how their template declares outputs:
              //   - ui_url / app_url            — the modern FSI Foundry standard
              //   - AmplifyUrl                  — Amplify-hosted apps (legacy)
              //   - dashboard_url               — agent-safety's bash-orchestrated deploy
              //   - cloudfront_url / frontend_url — occasional variants
              // We accept any of them so the "Open App" button appears for every
              // app that actually has a URL to open.
              const o = dep.outputs || {};
              const frontendUrl =
                o.ui_url || o.app_url || o.AmplifyUrl
                || o.dashboard_url
                || o.cloudfront_url || o.frontend_url;
              const diff = Date.now() - new Date(dep.updated_at).getTime();
              const mins = Math.floor(diff / 60000);
              const deployedAgo = mins < 60 ? `${mins}m ago` : mins < 1440 ? `${Math.floor(mins / 60)}h ago` : `${Math.floor(mins / 1440)}d ago`;
              return (
                <div className="pt-3 border-t border-slate-100 space-y-2">
                  <div className="flex items-center gap-1.5">
                    <span className="w-1.5 h-1.5 rounded-full bg-emerald-500 flex-shrink-0"></span>
                    <span className="text-xs text-emerald-700 font-medium">Deployed {deployedAgo}</span>
                  </div>
                  <div className="grid grid-cols-2 gap-2">
                    <button onClick={() => navigate(`/deployments/${dep.deployment_id}`)} title="View latest successful deployment details"
                      className={`btn-secondary text-[11px] py-2 ${frontendUrl ? '' : 'col-span-2'}`}>
                      View Deployment
                    </button>
                    {frontendUrl ? (
                      <>
                        <button onClick={() => openFsiApp(frontendUrl)}
                          className="text-[11px] py-2 rounded-lg font-medium bg-blue-50 text-blue-700 border border-blue-200 hover:bg-blue-100 hover:border-blue-300 transition-colors inline-flex items-center justify-center gap-1.5">
                          Open App
                          <svg className="w-3 h-3 flex-shrink-0" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                            <path strokeLinecap="round" strokeLinejoin="round" d="M13.5 6H5.25A2.25 2.25 0 003 8.25v10.5A2.25 2.25 0 005.25 21h10.5A2.25 2.25 0 0018 18.75V10.5m-10.5 6L21 3m0 0h-5.25M21 3v5.25" />
                          </svg>
                        </button>
                        <button onClick={() => navigate('/docs/ref-impl-overview')} className="btn-secondary text-[11px] py-2">View Documentation</button>
                        <button
                          onClick={() => navigate(`/applications/reference-implementations/deploy/${impl.id}`, { state: { impl } })}
                          title="Redeploy this reference implementation"
                          className="btn-primary text-[11px] py-2">Redeploy</button>
                      </>
                    ) : (
                      <>
                        <button onClick={() => navigate('/docs/ref-impl-overview')} className="btn-secondary text-[11px] py-2">View Documentation</button>
                        <button
                          onClick={() => navigate(`/applications/reference-implementations/deploy/${impl.id}`, { state: { impl } })}
                          title="Redeploy this reference implementation"
                          className="btn-primary text-[11px] py-2">Redeploy</button>
                      </>
                    )}
                  </div>
                </div>
              );
            })()}
          </div>
        ))}
      </div>

      {filtered.length === 0 && (
        <div className="text-center py-20 text-slate-400">No implementations matching "{search}"</div>
      )}
      </div>
    </div>
  );
}
