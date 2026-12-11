// Operations Hub - Tab Components
//
// `OpsOverview` was exported here and is DELETED (2026-10-26). It was the
// one-page-for-three-personas dashboard that `/govern/operations` used to default to, and
// the persona split (operator / assurance / executive) exists to replace it. It had been
// unmounted but left on disk, which made it ~2,700 lines of code that nothing rendered,
// still carrying stale claims about hook stubs that had since been fixed. Do not re-add
// it: mounting it would restore the ~55 requests it issued on every persona-neutral
// arrival at the hub, which is the exact cost `OperationsLanding`'s zero-fetch chooser
// was built to remove.
export { default as FleetHealth } from './FleetHealth';
export { default as IncidentManagement } from './IncidentManagement';
export { default as OnCallCenter } from './OnCallCenter';
export { default as ChangeManagement } from './ChangeManagement';
export { default as AlertCenter } from './AlertCenter';
export { default as SLACenter } from './SLACenter';
export { default as RunbookCenter } from './RunbookCenter';
export { default as CapacityPlanning } from './CapacityPlanning';
export { default as AgenticEndpoints } from './AgenticEndpoints';
export { default as OpsCompliance } from './OpsCompliance';
export { default as AuditEvidence } from './AuditEvidence';
export { default as OpsMetrics } from './OpsMetrics';
export { default as ReportsCenter } from './ReportsCenter';
export { default as ControlTrends } from './ControlTrends';
export { default as AttestationWorkflow } from './AttestationWorkflow';
export { default as RemediationPlaybooks } from './RemediationPlaybooks';
export { default as AgentResourceInventory } from './AgentResourceInventory';
export { default as FrameworkReportsModule } from './FrameworkReportsModule';

// Live data hooks for Reports
export {
  useAgentResourceData,
  useFrameworkCompliance,
  useReportsDataSummary,
  type AgentResourceSummary,
  type GuardrailSummary,
  type FrameworkComplianceSummary,
  type ReportsDataSummary,
  type DataSourceInfo,
} from './useReportsLiveData';

// API Hooks for live data
export {
  // Fleet Health hooks
  useFleetStatus,
  useFleetAgents,
  useAgentDetail,
  // Incident hooks
  useIncidents,
  useIncidentDetail,
  useIncidentMutations,
  // Alert hooks
  useActiveAlerts,
  useAlertRules,
  useAlertMutations,
  // SLA hooks
  useSLAs,
  useSLABreaches,
  useSLACompliance,
  // On-Call hooks
  useOnCall,
  useEscalationPolicies,
  // Change Management hooks
  useChanges,
  usePendingApprovals,
  useChangeMutations,
  // Metrics hooks
  useOpsMetrics,
  useOpsTrends,
  // Capacity hooks
  useCapacityQuotas,
  useCapacityAlerts,
  // Agentic Endpoints (EUC) hooks
  useEucInventory,
  // Composite hooks
  useOpsOverview,
  // Types
  type EucInventoryResponse,
  type EucAgentRecord,
  type EucAgentCapability,
  type EucEndpoint,
  type EucCoverage,
  type EucCapability,
  type SdlcProvenance,
  type CollectorSource,
  type IdentityConfidence,
  type PermissionState,
  type SanctionState,
  type UseApiResult,
  type UseApiResultWithMutations,
  type FleetAgentFilters,
  type IncidentFilters,
  type AlertFilters,
  type ChangeFilters,
} from './useOperationsApi';
