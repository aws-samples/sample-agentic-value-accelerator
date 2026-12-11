import { BrowserRouter as Router, Routes, Route, Navigate, useLocation } from 'react-router-dom';
import ErrorBoundary from './components/ErrorBoundary';
import { AuthProvider, useAuth } from './auth/AuthContext';
import { UserProvider } from './contexts/UserContext';
import SignIn from './components/SignIn';
import Sidebar from './components/Sidebar';
import Home from './components/Home';
import PlanLanding from './components/PlanLanding';
import UseCasesHub from './components/UseCasesHub';
import MaturityAssessment from './components/MaturityAssessment';
import OperatingModel from './components/OperatingModel';
import BusinessCases from './components/BusinessCases';
import OrganizationDesignPage from './components/OrganizationDesign';
import TemplateCatalog from './components/TemplateCatalog';
import DeploymentList from './components/DeploymentList';
import DeploymentCreate from './components/DeploymentCreate';
import DeploymentDetail from './components/DeploymentDetail';
import Documentation from './components/Documentation';
import FSIFoundryCatalog from './components/FSIFoundryCatalog';
import ReferenceImplementations from './components/ReferenceImplementations';
import AppDeployCreate from './components/AppDeployCreate';
import RefImplDeployCreate from './components/RefImplDeployCreate';
import Observability from './components/Observability';
import ObservabilityLanding from './components/ObservabilityLanding';
import AgentCoreObservability from './components/AgentCoreObservability';
import Guardrails from './components/Guardrails';
import Policy from './components/Policy';
import LLMGateway from './components/LLMGateway';
import AppFactory from './components/AppFactory';
import ApplicationsLanding from './components/ApplicationsLanding';
import AaaSLanding from './components/AaaSLanding';
import AwsAgentsCatalog from './components/AwsAgentsCatalog';
import CustomAgentsCatalog from './components/CustomAgentsCatalog';
import AwsDevOpsAgent from './components/AwsDevOpsAgent';
import AwsSecurityAgent from './components/AwsSecurityAgent';
import CustomAgentCreate from './components/CustomAgentCreate';
import Tools from './components/capabilities/Tools';
import Knowledge from './components/capabilities/Knowledge';
import ContextDetail from './components/capabilities/ContextDetail';
import Prompts from './components/capabilities/Prompts';
import CapabilitiesLanding from './components/CapabilitiesLanding';
import OperateLanding from './components/OperateLanding';
import ApprovalPoliciesLanding from './components/approvals/ApprovalPoliciesLanding';
import ApprovalQueueLanding from './components/approvals/ApprovalQueueLanding';
import HarnessLanding from './components/harness/HarnessLanding';
import HarnessCreate from './components/harness/HarnessCreate';
import HarnessDetail from './components/harness/HarnessDetail';
import CatalogLanding from './components/catalog/CatalogLanding';
import MemoryLanding from './components/memory/MemoryLanding';
import MemoryCreate from './components/memory/MemoryCreate';
import McpLanding from './components/mcp/McpLanding';
import McpCreate from './components/mcp/McpCreate';
import A2aLanding from './components/a2a/A2aLanding';
import A2aCreate from './components/a2a/A2aCreate';
import RegistryLanding from './components/registry/RegistryLanding';
import AgentsLanding from './components/agents/AgentsLanding';
import SkillsLanding from './components/skills/SkillsLanding';
import CustomResourcesLanding from './components/customresources/CustomResourcesLanding';
import IdentityLanding from './components/identity/IdentityLanding';
import SecureLanding from './components/SecureLanding';
import GovernLanding from './components/GovernLanding'
import UseCasePortfolio from './components/govern/portfolio/UseCasePortfolio'
import UseCaseDetailPage from './components/govern/portfolio/UseCaseDetail';
import GovernWrapper from './components/govern/GovernWrapper';
import CommandCenter from './components/govern/CommandCenter';
import TrustStackPage from './components/govern/TrustStackPage';
import FleetOverview from './components/govern/FleetOverview';
import ModelManagement, { ModelWorkspace } from './components/govern/ModelManagement';
import FinOps from './components/govern/FinOps';
import AuditIncidents, { AuditWorkspace } from './components/govern/AuditIncidents';
import NonRepudiationPosture from './components/govern/audit/NonRepudiationPosture';
import AuditabilityStatementPage from './components/govern/AuditabilityStatement';
import AgentSec05Conformance from './components/govern/audit/AgentSec05Conformance';
import AgentTraceExplorer from './components/govern/audit/AgentTraceExplorer';
import AgentSessionExplorer from './components/govern/audit/AgentSessionExplorer';
import ComplianceCenter from './components/govern/ComplianceCenter';
import RiskManagement from './components/govern/RiskManagement';
import AgentRegistry from './components/govern/AgentRegistry';
import ShadowAI from './components/govern/ShadowAI';
import DataGovernanceLanding from './components/govern/data/DataGovernanceLanding';
import DataQuality from './components/govern/data/DataQuality';
import DataMetadata from './components/govern/data/DataMetadata';
import DataMaturity from './components/govern/data/DataMaturity';
import DataReadiness from './components/govern/data/DataReadiness';
import DataLineage from './components/govern/data/DataLineage';
import AiEstateInventory from './components/govern/data/AiEstateInventory';
import AgentDataProfiles from './components/govern/data/AgentDataProfiles';
import DataAccessControl from './components/govern/data/DataAccessControl';
import DataOntology from './components/govern/data/DataOntology';
import DataTaxonomy from './components/govern/data/DataTaxonomy';
import BusinessGlossary from './components/govern/data/BusinessGlossary';
import GraphRAG from './components/govern/data/GraphRAG';
import WorkflowsPage from './components/govern/WorkflowsPage';
import MyAgents from './components/MyAgents';
import MyApps from './components/MyApps';
import PromptOptimization from './components/PromptOptimization';
import EvaluationLanding from './components/evaluation/EvaluationLanding';
import EvaluationDetail from './components/evaluation/EvaluationDetail';
import EvaluationRunDetail from './components/evaluation/RunDetail';
import EvaluationRunCompare from './components/evaluation/RunCompare';
import EvaluationPlayground from './components/evaluation/Playground';
import MultiCloudGovernance from './components/govern/MultiCloudGovernance';
import DevToolsGovernance from './components/govern/DevToolsGovernance';
import AgenticGovernancePlaybook from './components/govern/AgenticGovernancePlaybook';
import ThreatModeling from './components/govern/ThreatModeling';
import AISafety from './components/govern/safety/AISafety';
import FrontierThresholds from './components/govern/safety/FrontierThresholds';
import SafetyCases from './components/govern/safety/SafetyCases';
// `safety/IncidentManagement` was retired — see the /govern/safety/incidents route below.
import IncidentPlaybooks from './components/govern/safety/IncidentPlaybooks';
import SafetyEvals from './components/govern/safety/SafetyEvals';
import RuntimeSafetyControls from './components/govern/safety/RuntimeSafetyControls';
import RedTeamTestPipeline from './components/govern/safety/RedTeamTestPipeline';
import DeveloperAiUsageView from './components/govern/DeveloperAiUsageView';
import PromptGovernance from './components/govern/PromptGovernance';
import HarnessAuditViewer from './components/govern/HarnessAuditViewer';
import PolicyDriftDashboard from './components/govern/PolicyDriftDashboard';
import PathJailEditor from './components/govern/PathJailEditor';
import GovernAgentCoreObservability from './components/govern/AgentCoreObservability';
import GovernanceAssessment from './components/govern/assessment/GovernanceAssessment';
import SecurityPolicyTemplates from './components/govern/SecurityPolicyTemplates';
import AgentLifecyclePolicies from './components/govern/AgentLifecyclePolicies';
import AgentTopologyMap from './components/govern/AgentTopologyMap';
import AgentOnboardingWorkflow from './components/govern/AgentOnboardingWorkflow';
import OperationsLanding, { OpsWorkspace } from './components/govern/OperationsLanding';
import EucLanding from './components/govern/EucLanding';
import ReportsLanding from './components/govern/ReportsLanding';
import { MarketplaceLanding, MarketplaceAdmin } from './components/govern/marketplace';

function AuthGate() {
  const { isAuthenticated, isLoading } = useAuth();
  const location = useLocation();

  if (isLoading) {
    return (
      <div className="min-h-screen flex items-center justify-center bg-slate-50">
        <div className="text-slate-400 text-sm">Loading...</div>
      </div>
    );
  }

  if (!isAuthenticated) return <SignIn />;

  return (
    <UserProvider>
    <div className="h-screen flex overflow-hidden">
      <Sidebar />
      <main className="flex-1 overflow-y-auto relative">
        {/* Shared ombre gradient */}
        <div className="fixed inset-0 pointer-events-none z-0" style={{
          background: 'radial-gradient(ellipse 80% 70% at 20% 50%, rgba(219,234,254,0.8) 0%, transparent 60%), radial-gradient(ellipse 60% 80% at 80% 40%, rgba(221,214,254,0.6) 0%, transparent 55%), radial-gradient(ellipse 50% 60% at 50% 80%, rgba(252,231,243,0.5) 0%, transparent 50%)',
          animation: 'gradientDrift 20s ease-in-out infinite',
        }} />
        <div className="relative h-full">
          <ErrorBoundary resetKey={location.pathname}>
          <Routes>
        <Route path="/" element={<Home />} />
        <Route path="/plan" element={<PlanLanding />} />
        <Route path="/use-cases" element={<UseCasesHub />} />
        <Route path="/maturity-assessment" element={<MaturityAssessment />} />
        <Route path="/operating-model" element={<OperatingModel />} />
        <Route path="/business-cases" element={<BusinessCases />} />
        <Route path="/organization-design" element={<OrganizationDesignPage />} />
        <Route path="/applications" element={<ApplicationsLanding />} />
        <Route path="/applications/fsi-foundry" element={<FSIFoundryCatalog />} />
        <Route path="/applications/reference-implementations" element={<ReferenceImplementations />} />
        <Route path="/applications/deploy/:useCaseId" element={<AppDeployCreate />} />
        <Route path="/applications/reference-implementations/deploy/:implId" element={<RefImplDeployCreate />} />
        <Route path="/applications/templates" element={<TemplateCatalog />} />
        <Route path="/applications/app-factory" element={<AppFactory />} />
        <Route path="/aaas" element={<AaaSLanding />} />
        <Route path="/aaas/aws-agents" element={<AwsAgentsCatalog />} />
        <Route path="/aaas/aws-agents/aws-devops" element={<AwsDevOpsAgent />} />
        <Route path="/aaas/aws-agents/aws-security" element={<AwsSecurityAgent />} />
        <Route path="/aaas/aws-agents/kiro" element={<AwsAgentsCatalog />} />
        <Route path="/aaas/custom" element={<CustomAgentsCatalog />} />
        <Route path="/aaas/custom/create" element={<CustomAgentCreate />} />
        <Route path="/aaas/custom/my-agents" element={<MyAgents />} />
        {/* Capabilities (formerly Tools Factory lived under /aaas/tools) */}
        <Route path="/aaas/tools" element={<Navigate to="/capabilities/tools" replace />} />
        <Route path="/capabilities" element={<CapabilitiesLanding />} />
        <Route path="/capabilities/tools" element={<Tools />} />
        <Route path="/capabilities/knowledge" element={<Knowledge />} />
        <Route path="/capabilities/knowledge/context/:id" element={<ContextDetail />} />
        <Route path="/capabilities/prompts" element={<Prompts />} />

        {/* Build > Harness — Bedrock AgentCore Harness (managed agent-loop-as-a-service) */}
        <Route path="/harness" element={<HarnessLanding />} />
        <Route path="/harness/create" element={<HarnessCreate />} />
        <Route path="/harness/:harnessId/edit" element={<HarnessCreate editMode />} />
        <Route path="/harness/:harnessId" element={<HarnessDetail />} />
        <Route path="/harness/:harnessId/test" element={<HarnessDetail initialTab="test" />} />

        {/* Build > Catalog — unified inventory across every Build resource */}
        <Route path="/catalog" element={<CatalogLanding />} />

        {/* Build > Memory — AgentCore Memory instances */}
        <Route path="/memory" element={<MemoryLanding />} />
        <Route path="/memory/create" element={<MemoryCreate />} />
        <Route path="/memory/:memoryId/edit" element={<MemoryCreate editMode />} />

        {/* Build > MCP Servers — registered MCP endpoints */}
        <Route path="/mcp" element={<McpLanding />} />
        <Route path="/mcp/create" element={<McpCreate />} />

        {/* Build > A2A Agents — peer agents via Agent-to-Agent protocol.
            Kept mounted at /a2a for backwards-compatibility with any deep
            links; sidebar labels it "A2A Agents" now that it lives under
            the Registry umbrella. */}
        <Route path="/a2a" element={<A2aLanding />} />
        <Route path="/a2a/create" element={<A2aCreate />} />

        {/* Build > Registry — AWS Agent Registry (AVA). Landing shows the
            five typed record kinds; each links to its own page. MCP and A2A
            already have full pages; Agents / Skills / Custom Resources are
            placeholder pages until the agent-registry-control wrappers land. */}
        <Route path="/registry" element={<RegistryLanding />} />
        <Route path="/registry/agents" element={<AgentsLanding />} />
        <Route path="/registry/skills" element={<SkillsLanding />} />
        <Route path="/registry/custom-resources" element={<CustomResourcesLanding />} />
        {/* Govern: hub landing + dedicated pages for each capability */}
        <Route path="/govern" element={<GovernWrapper><GovernLanding /></GovernWrapper>} />
        <Route path="/govern/command-center" element={<GovernWrapper><CommandCenter /></GovernWrapper>} />
        <Route path="/govern/trust-stack" element={<GovernWrapper><TrustStackPage /></GovernWrapper>} />
        {/* Use Case Portfolio Lifecycle. The detail path is LITERAL and nested under the
            board so the board stays the parent surface; it is declared after the board
            so a bare /govern/use-case-portfolio is not swallowed by the :useCaseId param. */}
        <Route path="/govern/use-case-portfolio" element={<GovernWrapper><UseCasePortfolio /></GovernWrapper>} />
        <Route path="/govern/use-case-portfolio/:useCaseId" element={<GovernWrapper><UseCaseDetailPage /></GovernWrapper>} />
        <Route path="/govern/fleet" element={<GovernWrapper><FleetOverview /></GovernWrapper>} />
        <Route path="/govern/fleet/observability" element={<GovernWrapper><GovernAgentCoreObservability /></GovernWrapper>} />
        {/* Model Management: the overview landing plus seven LITERAL child paths.
            `/govern/models` is the control loop and its exceptions — three cards and ONE
            read of its own. Every `/govern/models?tab=<id>` link in the app keeps working:
            the landing resolves the id through `TAB_ALIASES` and redirects to that
            section's path via `modelHref`, which is the only place the view-to-path
            mapping is written down.

            LITERAL, never `/govern/models/:view`, for the reason the README gives for the
            audit split and `App.tsx` states for the three AGENTSEC05 routes below: a
            dynamic segment here would swallow any future standalone child page under
            `/govern/models/<something>`.

            `runtime` is the overview's SECOND view rather than an eighth section — see
            `MODEL_ROUTE_VIEWS`. It holds the 1,188px "Live · from your AWS account" deck
            and is the sole consumer of `useGovernanceAggregator` and
            `useGuardrailMetrics`, whose ~19 reads every arrival at the module used to pay
            for four tiles below the fold. */}
        <Route path="/govern/models" element={<GovernWrapper><ModelManagement /></GovernWrapper>} />
        <Route path="/govern/models/pipeline" element={<GovernWrapper><ModelWorkspace view="pipeline" /></GovernWrapper>} />
        <Route path="/govern/models/runtime" element={<GovernWrapper><ModelWorkspace view="runtime" /></GovernWrapper>} />
        <Route path="/govern/models/inventory" element={<GovernWrapper><ModelWorkspace view="inventory" /></GovernWrapper>} />
        <Route path="/govern/models/evaluate" element={<GovernWrapper><ModelWorkspace view="evaluate" /></GovernWrapper>} />
        <Route path="/govern/models/approve" element={<GovernWrapper><ModelWorkspace view="approve" /></GovernWrapper>} />
        <Route path="/govern/models/operate" element={<GovernWrapper><ModelWorkspace view="operate" /></GovernWrapper>} />
        <Route path="/govern/models/enforce" element={<GovernWrapper><ModelWorkspace view="enforce" /></GovernWrapper>} />
        <Route path="/govern/models/evidence" element={<GovernWrapper><ModelWorkspace view="evidence" /></GovernWrapper>} />
        <Route path="/govern/agents" element={<GovernWrapper><AgentRegistry /></GovernWrapper>} />
        <Route path="/govern/shadow-ai" element={<GovernWrapper><ShadowAI /></GovernWrapper>} />
        <Route path="/govern/prompt-governance" element={<GovernWrapper><PromptGovernance /></GovernWrapper>} />
        <Route path="/govern/developer-ai" element={<GovernWrapper><DeveloperAiUsageView /></GovernWrapper>} />
        <Route path="/govern/risk" element={<GovernWrapper><RiskManagement /></GovernWrapper>} />
        <Route path="/govern/compliance" element={<GovernWrapper><ComplianceCenter /></GovernWrapper>} />
        <Route path="/govern/assessment" element={<GovernWrapper><GovernanceAssessment /></GovernWrapper>} />
        <Route path="/govern/finops" element={<GovernWrapper><FinOps /></GovernWrapper>} />
        {/* `/govern/audit` is a ZERO-FETCH persona chooser. It is not the Audit Trail any
            more: the trail lives at /govern/audit/operator. Every in-app link to
            `/govern/audit?tab=<view>` keeps working — the chooser redirects it to that view's
            canonical workspace via `auditHubHref`, which is the only place the view-to-path
            mapping is written down. */}
        <Route path="/govern/audit" element={<GovernWrapper><AuditIncidents /></GovernWrapper>} />
        {/* The persona workspaces. LITERAL paths, not a `:workspace` param, so they
            cannot shadow the three standalone AGENTSEC05 routes below — which are also
            `/govern/audit/<something>`. A dynamic segment here would swallow
            `/govern/audit/posture` and break three existing links.

            `executive` is the leadership workspace, added 2026-10-27. It is SUB-SECOND READS
            ONLY and mounts the one audit surface that measures sub-second unconditionally
            (`audit/events/feed`, 27-516ms over 17 true cold reads) plus a zero-fetch ledger of
            what the contract excludes. See `EXECUTIVE_RULINGS` in AuditIncidents.tsx for the
            figure and method behind every ruling. */}
        <Route path="/govern/audit/operator" element={<GovernWrapper><AuditWorkspace workspace="operator" /></GovernWrapper>} />
        <Route path="/govern/audit/assurance" element={<GovernWrapper><AuditWorkspace workspace="assurance" /></GovernWrapper>} />
        <Route path="/govern/audit/executive" element={<GovernWrapper><AuditWorkspace workspace="executive" /></GovernWrapper>} />
        {/* AGENTSEC05 audit-trail views (Phase 1). Both are populated entirely from live AWS
            configuration reads, so an auditor can re-run every check named on the page.

            These three routes are RETAINED alongside their new homes as tabs of the Assurance
            workspace, because they are linked from elsewhere in the app and a restructure that
            404s a working link is not an improvement. Same components, same measurements; only
            the wrapper differs (GovernPageLayout here, AuditEmbedLayout as a tab). */}
        <Route path="/govern/audit/posture" element={<GovernWrapper><NonRepudiationPosture /></GovernWrapper>} />
        {/* The auditability STATEMENT: the three questions an auditor asks, each with the
            signals that answer it, a coverage verdict and the named gaps. Sits beside
            /posture rather than inside it on purpose - posture MEASURES 21 non-repudiation
            controls, this one explains what the platform can and cannot evidence at all, and
            publishes `source: "declared"` because it is a claim about capabilities rather
            than a reading of an account. Every verdict on it reports whether evidence can be
            produced, never whether a control is effective. */}
        <Route path="/govern/audit/auditability" element={<GovernWrapper><AuditabilityStatementPage /></GovernWrapper>} />
        <Route path="/govern/audit/conformance" element={<GovernWrapper><AgentSec05Conformance /></GovernWrapper>} />
        {/* Span-level audit trail: the call hierarchy of each agent invocation, built from
            each record's own parent_span_id. Never from an inferred edge. */}
        <Route path="/govern/audit/traces" element={<GovernWrapper><AgentTraceExplorer /></GovernWrapper>} />
        {/* The rung ABOVE a trace: one user-agent interaction, rolled up from its spans.
            Reads the same TTL-cached span set as /audit/traces and issues no AWS call of
            its own, so whichever of the pair is opened first pays the span query. */}
        <Route path="/govern/audit/sessions" element={<GovernWrapper><AgentSessionExplorer /></GovernWrapper>} />
        <Route path="/govern/reports" element={<GovernWrapper><ReportsLanding /></GovernWrapper>} />
        <Route path="/govern/harness-audit" element={<GovernWrapper><HarnessAuditViewer /></GovernWrapper>} />
        <Route path="/govern/policy-drift" element={<GovernWrapper><PolicyDriftDashboard /></GovernWrapper>} />
        <Route path="/govern/path-jail" element={<GovernWrapper><PathJailEditor /></GovernWrapper>} />
        <Route path="/govern/hrais" element={<Navigate to="/govern/risk?tab=hrais" replace />} />
        <Route path="/govern/workflows" element={<GovernWrapper><WorkflowsPage /></GovernWrapper>} />
        <Route path="/govern/playbook" element={<GovernWrapper><AgenticGovernancePlaybook /></GovernWrapper>} />
        <Route path="/govern/safety" element={<GovernWrapper><AISafety /></GovernWrapper>} />
        <Route path="/govern/safety/evals" element={<GovernWrapper><SafetyEvals /></GovernWrapper>} />
        <Route path="/govern/safety/redteam-pipeline" element={<GovernWrapper><RedTeamTestPipeline /></GovernWrapper>} />
        {/* Threat Modeling now lives under the Safety module; keep the old path as a redirect-friendly alias */}
        <Route path="/govern/threat-modeling" element={<GovernWrapper><ThreatModeling /></GovernWrapper>} />
        <Route path="/govern/safety/threat-modeling" element={<GovernWrapper><ThreatModeling /></GovernWrapper>} />
        <Route path="/govern/safety/capabilities" element={<GovernWrapper><FrontierThresholds /></GovernWrapper>} />
        <Route path="/govern/safety/safety-cases" element={<GovernWrapper><SafetyCases /></GovernWrapper>} />
        {/* RETIRED SURFACE, LIVE ROUTE.
            `safety/IncidentManagement` is gone. It was the SECOND incident domain model in
            the product — its own severity vocabulary (critical/high/medium/near-miss), its
            own lifecycle (detected→triaging→mitigating→resolved→reported) and its own
            record set, none of which were the operations incident store that every other
            incident surface reads. Two domain models meant two answers to "how many open
            incidents", and only one of them was reading the store.
            The EU AI Act Article 73 obligation it carried was the one thing on it worth
            keeping, and it has been migrated to `operations/IncidentManagement`'s
            `Article73Panel` — see `govern/euAiActArticle73.ts`.
            The redirect lands on the operator workspace's Incidents view, where the
            surviving model lives, rather than on the Safety landing page: someone following
            this link wants incidents, and `/govern/safety` would make them hunt. */}
        <Route path="/govern/safety/incidents" element={<Navigate to="/govern/operations/operator?tab=incidents" replace />} />
        <Route path="/govern/safety/playbooks" element={<GovernWrapper><IncidentPlaybooks /></GovernWrapper>} />
        <Route path="/govern/safety/runtime" element={<GovernWrapper><RuntimeSafetyControls /></GovernWrapper>} />
        <Route path="/govern/multi-cloud" element={<GovernWrapper><MultiCloudGovernance /></GovernWrapper>} />
        <Route path="/govern/dev-tools" element={<GovernWrapper><DevToolsGovernance /></GovernWrapper>} />
        <Route path="/govern/security-policies" element={<GovernWrapper><SecurityPolicyTemplates /></GovernWrapper>} />
        <Route path="/govern/lifecycle-policies" element={<GovernWrapper><AgentLifecyclePolicies /></GovernWrapper>} />
        <Route path="/govern/topology" element={<GovernWrapper><AgentTopologyMap /></GovernWrapper>} />
        <Route path="/govern/onboarding" element={<GovernWrapper><AgentOnboardingWorkflow /></GovernWrapper>} />
        {/* Consolidated: standalone mock ops routes redirect into the live AI Ops hub.
            Old paths are kept as redirects so existing deep links don't 404.

            The hub is now three PERSONA workspaces rather than 16 tabs on one URL, so each
            redirect names the workspace that owns its view. `?tab=` is kept as the param
            name so the shape of these URLs is unchanged — only the path segment is new.

            These targets are not guesses: `OperationsLanding`'s `TABS` array records each
            view's canonical workspace and exports `hubHref(view)`, and a `?tab=` that names
            a view belonging to a DIFFERENT workspace is re-routed by the workspace shell
            rather than silently rendering that workspace's default. So a redirect pointed at
            the wrong workspace would self-correct instead of landing on the wrong panel —
            but they are pointed correctly here so the common path stays a single hop. */}
        <Route path="/govern/investigations" element={<Navigate to="/govern/operations/assurance?tab=investigations" replace />} />
        <Route path="/govern/runbooks" element={<Navigate to="/govern/operations/operator?tab=runbooks" replace />} />
        <Route path="/govern/metrics" element={<Navigate to="/govern/operations/executive?tab=metrics" replace />} />
        <Route path="/govern/oncall" element={<Navigate to="/govern/operations/operator?tab=oncall" replace />} />
        <Route path="/govern/alerts" element={<Navigate to="/govern/operations/operator?tab=alerts" replace />} />
        <Route path="/govern/sla" element={<Navigate to="/govern/operations/operator?tab=sla" replace />} />
        {/* "AI Ops" is the current name for this module. `/govern/operations` stays the
            canonical route — the redirects above point into it and links are in the wild —
            so this is an alias rather than a rename. It lands on the persona chooser, which
            is the correct destination for a persona-NEUTRAL entry point and which issues no
            API calls at all. */}
        <Route path="/govern/ai-ops" element={<Navigate to="/govern/operations" replace />} />
        {/* Citizen Developer AI is now a real page rather than a redirect into a hub tab: it
            governs employee laptops, VDI and phones, not Bedrock AgentCore runtimes, so it
            was never an AI Ops surface. See `EucLanding.tsx` for why the two routes below
            collapse onto one page instead of splitting into two. */}
        <Route path="/govern/euc" element={<GovernWrapper><EucLanding /></GovernWrapper>} />
        {/* Deprecated alias. Kept working because links are in the wild; retired as a NAME
            because "agentic endpoints" reads as the agent fleet's invocable endpoints and
            this page is about the workforce's. */}
        <Route path="/govern/agentic-endpoints" element={<Navigate to="/govern/euc" replace />} />
        {/* The four persona workspaces, then the chooser. `OpsWorkspace` is one shell
            parameterised by persona rather than four near-identical components.
            `builder` added 2026-10-27 — see OperationsLanding's docblock for why the
            workspace it was previously documented as unbuildable is now built. */}
        <Route path="/govern/operations/operator" element={<GovernWrapper><OpsWorkspace workspace="operator" /></GovernWrapper>} />
        <Route path="/govern/operations/assurance" element={<GovernWrapper><OpsWorkspace workspace="assurance" /></GovernWrapper>} />
        <Route path="/govern/operations/builder" element={<GovernWrapper><OpsWorkspace workspace="builder" /></GovernWrapper>} />
        <Route path="/govern/operations/executive" element={<GovernWrapper><OpsWorkspace workspace="executive" /></GovernWrapper>} />
        <Route path="/govern/operations" element={<GovernWrapper><OperationsLanding /></GovernWrapper>} />
        <Route path="/govern/data" element={<GovernWrapper><DataGovernanceLanding /></GovernWrapper>} />
        {/* Consolidated: the card-grid Landing is the single Data Governance front door */}
        <Route path="/govern/data-hub" element={<Navigate to="/govern/data" replace />} />
        <Route path="/govern/data/quality" element={<GovernWrapper><DataQuality /></GovernWrapper>} />
        <Route path="/govern/data/metadata" element={<GovernWrapper><DataMetadata /></GovernWrapper>} />
        <Route path="/govern/data/maturity" element={<GovernWrapper><DataMaturity /></GovernWrapper>} />
        <Route path="/govern/data/readiness" element={<GovernWrapper><DataReadiness /></GovernWrapper>} />
        <Route path="/govern/data/lineage" element={<GovernWrapper><DataLineage /></GovernWrapper>} />
        <Route path="/govern/data/inventory" element={<GovernWrapper><AiEstateInventory /></GovernWrapper>} />
        <Route path="/govern/data/agents" element={<GovernWrapper><AgentDataProfiles /></GovernWrapper>} />
        <Route path="/govern/data/access" element={<GovernWrapper><DataAccessControl /></GovernWrapper>} />
        <Route path="/govern/data/ontology" element={<GovernWrapper><DataOntology /></GovernWrapper>} />
        <Route path="/govern/data/taxonomy" element={<GovernWrapper><DataTaxonomy /></GovernWrapper>} />
        <Route path="/govern/data/glossary" element={<GovernWrapper><BusinessGlossary /></GovernWrapper>} />
        <Route path="/govern/data/graphrag" element={<GovernWrapper><GraphRAG /></GovernWrapper>} />
        {/* Legacy redirects */}
        <Route path="/govern/dashboard" element={<Navigate to="/govern" replace />} />
        <Route path="/govern/cost-tracking" element={<Navigate to="/govern/finops" replace />} />
        <Route path="/govern/marketplace-admin" element={<GovernWrapper><MarketplaceAdmin /></GovernWrapper>} />
        {/* Marketplace - consumer catalog under Build (AaaS) */}
        <Route path="/aaas/marketplace" element={<GovernWrapper><MarketplaceLanding /></GovernWrapper>} />
        <Route path="/aaas/marketplace/*" element={<GovernWrapper><MarketplaceLanding /></GovernWrapper>} />
        {/* Top-level alias and legacy redirect */}
        <Route path="/marketplace" element={<GovernWrapper><MarketplaceLanding /></GovernWrapper>} />
        <Route path="/marketplace/*" element={<GovernWrapper><MarketplaceLanding /></GovernWrapper>} />
        <Route path="/govern/marketplace" element={<Navigate to="/aaas/marketplace" replace />} />
        <Route path="/applications/my-apps" element={<MyApps />} />
        <Route path="/templates" element={<TemplateCatalog />} />
        <Route path="/operate" element={<OperateLanding />} />
        <Route path="/operate/approvals" element={<ApprovalQueueLanding />} />
        {/* Operate > Evaluation — LLM-as-judge scoring of deployed applications */}
        <Route path="/operate/evaluation" element={<EvaluationLanding />} />
        <Route path="/operate/evaluation/apps/:deploymentId" element={<EvaluationDetail />} />
        <Route path="/operate/evaluation/runs/:runId" element={<EvaluationRunDetail />} />
        <Route path="/operate/evaluation/compare" element={<EvaluationRunCompare />} />
        <Route path="/operate/evaluation/playground" element={<EvaluationPlayground />} />
        <Route path="/secure/approval-policies" element={<ApprovalPoliciesLanding />} />
        <Route path="/observability" element={<ObservabilityLanding />} />
        <Route path="/observability/langfuse" element={<Observability />} />
        <Route path="/observability/agentcore" element={<AgentCoreObservability />} />
        <Route path="/prompt-optimization" element={<PromptOptimization />} />
        <Route path="/secure" element={<SecureLanding />} />
        <Route path="/secure/identity" element={<IdentityLanding />} />
        <Route path="/secure/guardrails" element={<Guardrails initialTab="templates" />} />
        <Route path="/secure/guardrails/create" element={<Guardrails initialTab="builder" />} />
        <Route path="/secure/guardrails/observability" element={<Guardrails initialTab="observability" />} />
        <Route path="/secure/policy" element={<Policy initialTab="engines" />} />
        {/* Legacy flat-policy routes now land on the engine-first view (policies live inside an engine) */}
        <Route path="/secure/policy/create" element={<Policy initialTab="engines" />} />
        <Route path="/secure/policy/engines" element={<Policy initialTab="engines" />} />
        <Route path="/secure/policy/observability" element={<Policy initialTab="observability" />} />
        {/* Template Library folded into the engine create-policy flow; redirect legacy link */}
        <Route path="/secure/policy/templates" element={<Policy initialTab="engines" />} />
        <Route path="/secure/policy/playground" element={<Policy initialTab="playground" />} />
        <Route path="/secure/policy/tools" element={<Policy initialTab="tools" />} />
        <Route path="/secure/policy/audit" element={<Policy initialTab="audit" />} />
        {/* LLM Gateway page now embeds LiteLLM's own admin UI (LLMGateway.tsx
            iframes /ui behind the AVA SSO gate). The old sub-tabs (config,
            models, keys, spend, audit, playground) are all provided by
            LiteLLM directly, so a single route is sufficient. Legacy
            sub-paths are preserved as redirects-in-place so bookmarks
            don't 404. */}
        <Route path="/secure/llm-gateway" element={<LLMGateway />} />
        <Route path="/secure/llm-gateway/config" element={<LLMGateway />} />
        <Route path="/secure/llm-gateway/models" element={<LLMGateway />} />
        <Route path="/secure/llm-gateway/keys" element={<LLMGateway />} />
        <Route path="/secure/llm-gateway/spend" element={<LLMGateway />} />
        <Route path="/secure/llm-gateway/audit" element={<LLMGateway />} />
        <Route path="/secure/llm-gateway/playground" element={<LLMGateway />} />
        <Route path="/secure/guardrails/fsi-library" element={<Guardrails initialTab="fsi-library" />} />
        <Route path="/secure/guardrails/playground" element={<Guardrails initialTab="playground" />} />
        <Route path="/secure/guardrails/assignments" element={<Navigate to="/secure/guardrails/observability" replace />} />
        <Route path="/secure/guardrails/tools" element={<Guardrails initialTab="tools" />} />
        <Route path="/deployments" element={<DeploymentList />} />
        <Route path="/deployments/create" element={<DeploymentCreate />} />
        <Route path="/deployments/:id" element={<DeploymentDetail />} />
        <Route path="/docs" element={<Documentation />} />
        <Route path="/docs/:section" element={<Documentation />} />
        {/* Catch-all: unknown paths return to Home instead of rendering blank. */}
        <Route path="*" element={<Navigate to="/" replace />} />
      </Routes>
          </ErrorBoundary>
        </div>
      </main>
    </div>
    </UserProvider>
  );
}

function App() {
  return (
    <AuthProvider>
      <Router>
        <AuthGate />
      </Router>
    </AuthProvider>
  );
}

export default App;
