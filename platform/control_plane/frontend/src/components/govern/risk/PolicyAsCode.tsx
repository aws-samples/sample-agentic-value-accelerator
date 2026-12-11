/**
 * PolicyAsCode — policy engines this platform can describe, and the one it can measure.
 *
 * ## ONE of the five engines has a backend. Four do not.
 *
 * The engine roster below used to be five equal-looking pills over one undifferentiated
 * list of hand-written policy text — Rego, Sentinel, Checkov, AVA rules AND a literal
 * Cedar policy (`permit (principal in Agent::"customer-service", ...)`) that existed
 * nowhere in AWS. Meanwhile `governVerifiedPermissionsApi.stores()` was fully written in
 * `api/client.ts`, read the account's real Amazon Verified Permissions estate, and had
 * ZERO consumers. So the only engine with a real, readable substrate was the one being
 * illustrated with invented source code.
 *
 * The Cedar engine now renders `GET /govern/verified-permissions/stores`:
 * store roster, policy population, the permit/forbid effect split, schema presence and
 * identity-source count. The invented Cedar policy text is deleted rather than re-badged
 * — a Demo pill over fabricated Cedar does not make it a reference design, it makes it a
 * plausible-looking policy a reader may go looking for.
 *
 * Sentinel / OPA / Checkov / AVA Native keep their seeded policies because they are
 * genuine, useful reference designs — but they are labelled as such individually, next to
 * the engine and next to the list, so no engine inherits Cedar's Live badge by sitting in
 * the same grid.
 *
 * ## WHAT THE CEDAR PANEL MUST NEVER SAY
 *
 * The endpoint reports a policy POPULATION: how many stores exist, how many policies they
 * hold, each policy's declared Cedar effect, whether a schema is published, how many
 * identity sources are attached. It reports NOTHING about evaluation — not one
 * `IsAuthorized` call, not one decision, not one request path. So this panel states
 * counts and nothing else: no "enforced", no "active", no violation count, no pass/fail.
 * If the payload is silent about enforcement, the UI is silent about enforcement.
 *
 * ## TWO CEDAR SURFACES, AND ONLY ONE IS THIS PANEL'S — CORRECTED 2026-10-23
 *
 * This comment used to continue: "On this deployment the Cedar layer is in fact on no
 * request path at all." That is now false AS WRITTEN, because it says "the Cedar layer"
 * when this deployment has two unrelated ones:
 *
 *   1. Amazon Verified Permissions — what THIS panel renders. Still on no request path.
 *      AVA makes ZERO `IsAuthorized` calls repo-wide, and `IsAuthorized` is the AVP API,
 *      so for this panel's own subject the old sentence was and remains correct. Keep
 *      stating counts and nothing else.
 *   2. The AgentCore policy engine (`bedrock-agentcore`) — a DIFFERENT AWS service, now
 *      rendered by `AgentCorePolicyEnginePanel` further down this file as its OWN card.
 *      It IS attached: `GET /api/v1/policies/engines` returns `PolicyEngine_P1-y_2qsnuwtp`,
 *      status `ACTIVE`, on gateway `ai-trust-platform-gateway-nb15y905zj`,
 *      `mode: ENFORCE`, 2 policies — with real decisions in CloudWatch over the trailing
 *      60 days (`AuthorizeAction` 1 allow / 5 deny, `PartiallyAuthorizeActions` 8 allow /
 *      16 deny).
 *
 * Two symmetric mistakes to avoid. Do NOT borrow surface 2's enforcement to badge
 * surface 1 — they share a policy language and nothing else. And do NOT describe
 * surface 2 as "Cedar enforces" either, because that is the same misstatement pointing
 * the other way: 24 decisions in 60 days, on exactly TWO days, both coinciding with
 * AVA's own attach work, so no production traffic traverses it; the gateway's
 * `authorizerType` is NONE; and every one of those decisions was made by AWS inside the
 * gateway, not by AVA. Observer, not enforcer. `AgentCoreNonEnforcementCaveats` renders
 * all three of those facts on screen; they are the reason that panel is safe to show.
 *
 * (The decision counts above came from a direct CloudWatch read, not from an AVA
 * endpoint. That is STILL true and is the one thing surface 2's new route does NOT fix:
 * `GET /govern/agentcore/policy-engines` reports the engine roster, the policy population
 * and each policy's `enforcementMode`, and deliberately carries no decision count — so a
 * reader cannot mistake the inventory for an enforcement record.)
 *
 * ## THE PARTIAL READ IS NOT A ZERO
 *
 * `ListPolicyStores` succeeding only makes the store ROSTER real. The backend fans out
 * `ListPolicies` / `GetSchema` / `ListIdentitySources` per store, and when any of those is
 * denied it sets `live: false` and `source: 'verifiedpermissions-partial'` precisely
 * because `total_policies` is a non-Optional int it would otherwise have to publish as 0.
 * "We could not read the policies" and "there are no policies" are different claims. This
 * component therefore reads `source` and `live` BEFORE any count reaches the DOM, and the
 * partial branch withholds every count instead of painting the defaults.
 *
 * `GetPolicyStore` is handled differently on purpose: it only fills Optional fields
 * (cedar version, validation mode, deletion protection), so a failure there leaves them
 * honestly unknown and keeps `live: true`. Those three render NOT_MEASURED when null —
 * never "none", never "off".
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import { Icon, type IconName } from '../icons';
import { LiveDataBadge, MockDataBadge, PendingDataBadge } from '../DataSourceIndicator';
import { MiniStatCard } from '../StatCard';
import { NOT_MEASURED, NotMeasuredChip } from '../KpiProvenance';
import LiveHeader from '../LiveHeader';
// Pure, jsdom-free and unit-tested. The nullable sums are what stop a REFUSED policy read
// from rendering as an engine that holds no policies. See the module header.
import { numOrNull, tallyEnforcement } from './agentCorePolicyEngineDerive';
import {
  governAgentCoreApi,
  governVerifiedPermissionsApi,
  type AwsPolicyEnginesListResponse,
  type AwsVerifiedPermissionsStoresResponse,
} from '../../../api/client';

interface PolicyRule {
  id: string;
  name: string;
  /**
   * No `'cedar'` member, on purpose. `MOCK_POLICIES` is the SEEDED set, and Cedar is the
   * one engine with a live AWS read — so a hand-written Cedar rule in this list is a
   * fabricated row about a real, inspectable AWS resource. Dropping the member makes that
   * a compile error rather than a review catch.
   */
  engine: 'sentinel' | 'opa' | 'checkov' | 'ava';
  category: 'risk' | 'compliance' | 'security' | 'cost' | 'data';
  severity: 'advisory' | 'soft-mandatory' | 'hard-mandatory';
  description: string;
  code: string;
  status: 'active' | 'testing' | 'disabled';
  lastTriggered?: string;
  violations: number;
}

interface PolicyExecution {
  id: string;
  policyId: string;
  policyName: string;
  agentId: string;
  agentName: string;
  result: 'pass' | 'fail' | 'warn';
  timestamp: string;
  details: string;
  remediation?: string;
}

interface PolicyEngine {
  id: string;
  name: string;
  icon: IconName;
  color: string;
  description: string;
  /**
   * The AWS read that backs this engine, or `null` when nothing in this build can see it.
   * Drives the per-engine badge: exactly one engine may wear a Live pill, and it wears it
   * because of this field rather than because of where it sits in the row.
   */
  backing: string | null;
}

const POLICY_ENGINES: PolicyEngine[] = [
  { id: 'sentinel', name: 'HashiCorp Sentinel', icon: 'building-office', color: '#7B42BC', description: 'Terraform policy enforcement', backing: null },
  { id: 'opa', name: 'Open Policy Agent', icon: 'document-text', color: '#566366', description: 'Rego-based policy decisions', backing: null },
  { id: 'cedar', name: 'AWS Cedar', icon: 'cube', color: '#FF9900', description: 'Amazon Verified Permissions policy stores', backing: 'verifiedpermissions:ListPolicyStores + ListPolicies' },
  { id: 'checkov', name: 'Checkov', icon: 'check-circle', color: '#5C4EE5', description: 'IaC security scanning', backing: null },
  { id: 'ava', name: 'AVA Native', icon: 'cpu-chip', color: '#4F46E5', description: 'Built-in governance rules', backing: null },
];

/** The one engine that is read from AWS. Everything else in the roster is a design. */
const LIVE_ENGINE_ID = 'cedar';

/**
 * Reference policy designs for the four engines with no backend in this build.
 *
 * Deliberately contains NO `engine: 'cedar'` entry. It used to hold `pol-003`
 * "PII Data Access Guard" — a literal `permit (principal in Agent::"customer-service",
 * ...)` / `forbid (...)` pair that was never in any policy store on this account. Cedar
 * is the one engine AVA can actually read, so showing it invented source code was the
 * single most misleading row on the screen: a reader could reasonably go hunting in
 * Verified Permissions for a policy that does not exist. The Cedar panel above now reads
 * the real store instead, and `MOCK_POLICIES` stays the seeded set only.
 */
const MOCK_POLICIES: PolicyRule[] = [
  {
    id: 'pol-001',
    name: 'Agent Risk Threshold',
    engine: 'ava',
    category: 'risk',
    severity: 'hard-mandatory',
    description: 'Block deployment if agent overall risk score exceeds threshold',
    status: 'active',
    violations: 3,
    lastTriggered: '2026-06-14',
    code: `# AVA Risk Policy
rule "agent_risk_threshold" {
  description = "Block high-risk agents from production"

  condition = agent.risk_score <= 70

  enforcement = "hard-mandatory"

  message = "Agent risk score {agent.risk_score} exceeds threshold of 70"
}`,
  },
  {
    id: 'pol-002',
    name: 'Autonomy Level Approval',
    engine: 'opa',
    category: 'risk',
    severity: 'soft-mandatory',
    description: 'Require executive approval for fully autonomous agents',
    status: 'active',
    violations: 1,
    lastTriggered: '2026-06-12',
    code: `# OPA Rego Policy - Autonomy Governance
package ava.agent.autonomy

import future.keywords.if
import future.keywords.in

default allow := false

# Allow non-autonomous agents without approval
allow if {
  input.agent.autonomy_level != "fully-autonomous"
}

# Allow fully autonomous with executive approval
allow if {
  input.agent.autonomy_level == "fully-autonomous"
  executive_approved
}

executive_approved if {
  some approval in input.approvals
  approval.role == "executive"
  approval.status == "approved"
  time.parse_rfc3339_ns(approval.timestamp) > time.now_ns() - (30 * 24 * 60 * 60 * 1000000000)
}

violation[result] if {
  input.agent.autonomy_level == "fully-autonomous"
  not executive_approved
  result := {
    "msg": "Fully autonomous agents require executive approval within 30 days",
    "severity": "soft-mandatory",
    "remediation": "Request approval via the Human Oversight tab in Agent Registry"
  }
}`,
  },
  {
    id: 'pol-004',
    name: 'Tool Blast Radius Limit',
    engine: 'sentinel',
    category: 'security',
    severity: 'soft-mandatory',
    description: 'Limit critical blast radius tools to supervised agents',
    status: 'active',
    violations: 2,
    lastTriggered: '2026-06-13',
    code: `# HashiCorp Sentinel Policy
import "tfplan/v2" as tfplan

# Deny critical blast radius tools for autonomous agents
main = rule {
  all tfplan.resources as _, resources {
    all resources as _, r {
      r.values.agent_config.autonomy_level in ["supervised", "semi-autonomous"] or
      all r.values.agent_config.tools as tool {
        tool.blast_radius != "critical"
      }
    }
  }
}`,
  },
  {
    id: 'pol-005',
    name: 'HRAIS Assessment Required',
    engine: 'ava',
    category: 'compliance',
    severity: 'hard-mandatory',
    description: 'Require passing HRAIS assessment for EU AI Act compliance',
    status: 'active',
    violations: 1,
    lastTriggered: '2026-06-10',
    code: `# AVA Compliance Policy
rule "hrais_required" {
  description = "EU AI Act HRAIS assessment must pass"

  condition = and(
    agent.hrais_assessment.completed == true,
    agent.hrais_assessment.residual_risk <= "medium",
    agent.hrais_assessment.all_controls_implemented == true
  )

  enforcement = "hard-mandatory"

  message = "HRAIS assessment required for EU AI Act compliance"

  remediation = "Complete HRAIS assessment in Risk Management > HRAIS tab"
}`,
  },
  {
    id: 'pol-006',
    name: 'Cost Guardrail Enforcement',
    engine: 'checkov',
    category: 'cost',
    severity: 'advisory',
    description: 'Ensure cost controls are configured for agent deployments',
    status: 'testing',
    violations: 0,
    code: `# Checkov Custom Check
from checkov.common.models.enums import CheckResult
from checkov.terraform.checks.resource.base_resource_check import BaseResourceCheck

class AgentCostGuardrails(BaseResourceCheck):
    def __init__(self):
        name = "Ensure agent has cost guardrails configured"
        id = "AVA_AGENT_001"
        supported_resources = ["aws_bedrock_agent"]
        categories = ["cost"]
        super().__init__(name=name, id=id,
                        supported_resources=supported_resources)

    def scan_resource_conf(self, conf):
        if "guardrails" in conf:
            guardrails = conf["guardrails"][0]
            if guardrails.get("cost_limit"):
                return CheckResult.PASSED
        return CheckResult.FAILED`,
  },
  // ─────────────────────────── Additional OPA Policies ───────────────────────────
  {
    id: 'pol-007',
    name: 'Tool Permission Boundaries',
    engine: 'opa',
    category: 'security',
    severity: 'hard-mandatory',
    description: 'Enforce tool-level permissions based on agent classification and environment',
    status: 'active',
    violations: 4,
    lastTriggered: '2026-06-15',
    code: `# OPA Rego Policy - Tool Permission Boundaries
package ava.agent.tools

import future.keywords.if
import future.keywords.in
import future.keywords.contains

default allow := false

# Define dangerous tools that require elevated permissions
dangerous_tools := {
  "account_blocker", "payment_processor", "data_exporter",
  "system_executor", "credential_manager", "config_modifier"
}

# Define tool categories by blast radius
critical_blast_radius := {"account_blocker", "payment_processor", "system_executor"}
high_blast_radius := {"data_exporter", "credential_manager", "config_modifier"}

# Allow if no dangerous tools requested
allow if {
  tools_requested := {t | t := input.agent.tools[_].name}
  count(tools_requested & dangerous_tools) == 0
}

# Allow dangerous tools only with proper controls
allow if {
  tools_requested := {t | t := input.agent.tools[_].name}
  count(tools_requested & dangerous_tools) > 0
  has_required_controls
  environment_appropriate
}

has_required_controls if {
  input.agent.guardrails_enabled == true
  input.agent.audit_logging == true
  input.agent.human_in_loop == true
}

environment_appropriate if {
  input.deployment.environment != "production"
}

environment_appropriate if {
  input.deployment.environment == "production"
  input.agent.classification in ["tier-1", "tier-2"]
  count(input.approvals) >= 2
}

# Specific violations
violation contains result if {
  some tool in input.agent.tools
  tool.name in critical_blast_radius
  input.agent.human_in_loop != true
  result := {
    "msg": sprintf("Tool '%s' requires human-in-the-loop controls", [tool.name]),
    "tool": tool.name,
    "severity": "hard-mandatory"
  }
}

violation contains result if {
  some tool in input.agent.tools
  tool.name in dangerous_tools
  not input.agent.guardrails_enabled
  result := {
    "msg": sprintf("Tool '%s' requires Bedrock Guardrails enabled", [tool.name]),
    "tool": tool.name,
    "severity": "hard-mandatory"
  }
}`,
  },
  {
    id: 'pol-008',
    name: 'MCP Server Allowlist',
    engine: 'opa',
    category: 'security',
    severity: 'hard-mandatory',
    description: 'Only allow pre-approved MCP servers from the security registry',
    status: 'active',
    violations: 2,
    lastTriggered: '2026-06-14',
    code: `# OPA Rego Policy - MCP Server Allowlist
package ava.agent.mcp

import future.keywords.if
import future.keywords.in
import future.keywords.contains

default allow := false

# Approved MCP servers from security registry
approved_mcp_servers := {
  "mcp-database-readonly",
  "mcp-database-readwrite",
  "mcp-servicenow",
  "mcp-salesforce",
  "mcp-slack-notifications",
  "mcp-github-readonly",
  "mcp-aws-bedrock-kb"
}

# High-risk MCP servers requiring additional approval
high_risk_mcp := {
  "mcp-database-readwrite",
  "mcp-payment-gateway",
  "mcp-external-api"
}

allow if {
  all_servers_approved
  high_risk_servers_have_approval
}

all_servers_approved if {
  every server in input.agent.mcp_servers {
    server.id in approved_mcp_servers
  }
}

high_risk_servers_have_approval if {
  requested_high_risk := {s.id | s := input.agent.mcp_servers[_]; s.id in high_risk_mcp}
  count(requested_high_risk) == 0
}

high_risk_servers_have_approval if {
  requested_high_risk := {s.id | s := input.agent.mcp_servers[_]; s.id in high_risk_mcp}
  count(requested_high_risk) > 0
  input.security_review.status == "approved"
  input.security_review.reviewer_role in ["security-lead", "ciso"]
}

# Violations
violation contains result if {
  some server in input.agent.mcp_servers
  not server.id in approved_mcp_servers
  result := {
    "msg": sprintf("MCP server '%s' is not in the approved allowlist", [server.id]),
    "server": server.id,
    "severity": "hard-mandatory",
    "remediation": "Submit MCP server for security review in the MCP Servers tab of Agent Registry"
  }
}

violation contains result if {
  some server in input.agent.mcp_servers
  server.id in high_risk_mcp
  not input.security_review.status == "approved"
  result := {
    "msg": sprintf("High-risk MCP server '%s' requires security review", [server.id]),
    "server": server.id,
    "severity": "hard-mandatory"
  }
}`,
  },
  {
    id: 'pol-009',
    name: 'Data Classification Boundaries',
    engine: 'opa',
    category: 'data',
    severity: 'hard-mandatory',
    description: 'Enforce data access based on classification levels and agent clearance',
    status: 'active',
    violations: 0,
    code: `# OPA Rego Policy - Data Classification Boundaries
package ava.agent.data

import future.keywords.if
import future.keywords.in
import future.keywords.contains

default allow := false

# Classification hierarchy (higher number = more sensitive)
classification_levels := {
  "public": 1,
  "internal": 2,
  "confidential": 3,
  "restricted": 4,
  "pii": 5,
  "phi": 5,
  "pci": 5
}

# Agent clearance levels
clearance_levels := {
  "basic": 2,
  "elevated": 3,
  "privileged": 4,
  "pii-certified": 5
}

allow if {
  every ds in input.agent.data_sources {
    agent_can_access(ds)
  }
}

agent_can_access(data_source) if {
  agent_clearance := clearance_levels[input.agent.clearance]
  data_classification := classification_levels[data_source.classification]
  agent_clearance >= data_classification
}

# PII requires explicit certification
agent_can_access(data_source) if {
  data_source.classification in ["pii", "phi"]
  input.agent.pii_certified == true
  input.agent.data_handling_training_completed == true
}

# PCI requires PCI-DSS compliance
agent_can_access(data_source) if {
  data_source.classification == "pci"
  input.agent.pci_compliant == true
  input.deployment.environment_pci_certified == true
}

# Violations with specific guidance
violation contains result if {
  some ds in input.agent.data_sources
  ds.classification in ["pii", "phi"]
  not input.agent.pii_certified
  result := {
    "msg": sprintf("Agent requires PII certification to access '%s'", [ds.name]),
    "data_source": ds.name,
    "classification": ds.classification,
    "severity": "hard-mandatory",
    "remediation": "Complete PII handling training and certification"
  }
}

violation contains result if {
  some ds in input.agent.data_sources
  not agent_can_access(ds)
  result := {
    "msg": sprintf("Agent clearance '%s' insufficient for '%s' data", [input.agent.clearance, ds.classification]),
    "data_source": ds.name,
    "required_clearance": ds.classification,
    "agent_clearance": input.agent.clearance,
    "severity": "hard-mandatory"
  }
}`,
  },
  {
    id: 'pol-010',
    name: 'Chain Depth & Cascade Risk',
    engine: 'opa',
    category: 'risk',
    severity: 'soft-mandatory',
    description: 'Limit agent chain depth and require circuit breakers for cascade risk',
    status: 'active',
    violations: 1,
    lastTriggered: '2026-06-13',
    code: `# OPA Rego Policy - Chain Depth & Cascade Risk
package ava.agent.chain

import future.keywords.if
import future.keywords.in

default allow := false

# Maximum allowed chain depth by environment
max_chain_depth := {
  "development": 5,
  "staging": 4,
  "production": 3
}

# Cascade risk thresholds
cascade_risk_thresholds := {
  "development": 80,
  "staging": 60,
  "production": 50
}

allow if {
  chain_depth_ok
  cascade_risk_ok
  has_circuit_breakers
}

chain_depth_ok if {
  env := input.deployment.environment
  input.agent.chain_depth <= max_chain_depth[env]
}

cascade_risk_ok if {
  env := input.deployment.environment
  input.agent.cascade_risk_score <= cascade_risk_thresholds[env]
}

# Circuit breakers required for multi-agent chains
has_circuit_breakers if {
  input.agent.chain_depth <= 1
}

has_circuit_breakers if {
  input.agent.chain_depth > 1
  input.agent.circuit_breaker_enabled == true
  input.agent.circuit_breaker_config.failure_threshold > 0
  input.agent.circuit_breaker_config.timeout_seconds > 0
}

# Calculate cascade risk (simplified)
calculated_cascade_risk := risk if {
  base_risk := input.agent.risk_score
  depth := input.agent.chain_depth
  human_gates := input.agent.human_gates
  mitigation := 1 - (human_gates * 0.2)
  # Rego has no exponent operator; approximate depth amplification linearly
  depth_factor := 1 + (depth * 0.15)
  risk := base_risk * depth_factor * mitigation
}

violation contains result if {
  env := input.deployment.environment
  input.agent.chain_depth > max_chain_depth[env]
  result := {
    "msg": sprintf("Chain depth %d exceeds maximum %d for %s", [input.agent.chain_depth, max_chain_depth[env], env]),
    "severity": "soft-mandatory",
    "remediation": "Reduce chain depth or add human-in-the-loop gates"
  }
}

violation contains result if {
  input.agent.chain_depth > 1
  not input.agent.circuit_breaker_enabled
  result := {
    "msg": "Multi-agent chains require circuit breakers",
    "severity": "soft-mandatory",
    "remediation": "Enable circuit breaker with appropriate thresholds"
  }
}

violation contains result if {
  env := input.deployment.environment
  calculated_cascade_risk > cascade_risk_thresholds[env]
  result := {
    "msg": sprintf("Cascade risk %d exceeds threshold %d", [calculated_cascade_risk, cascade_risk_thresholds[env]]),
    "calculated_risk": calculated_cascade_risk,
    "severity": "soft-mandatory"
  }
}`,
  },
  {
    id: 'pol-011',
    name: 'Human Oversight Requirements',
    engine: 'opa',
    category: 'compliance',
    severity: 'hard-mandatory',
    description: 'Enforce EU AI Act Article 14 human oversight for high-risk AI systems',
    status: 'active',
    violations: 0,
    code: `# OPA Rego Policy - Human Oversight (EU AI Act Article 14)
package ava.agent.oversight

import future.keywords.if
import future.keywords.in
import future.keywords.contains

default allow := false

# High-risk domains requiring human oversight
high_risk_domains := {
  "credit-decisions", "employment", "law-enforcement",
  "education", "healthcare", "benefits-eligibility"
}

# Actions requiring human confirmation
critical_actions := {
  "approve_loan", "deny_application", "terminate_account",
  "submit_regulatory", "execute_trade", "block_customer"
}

allow if {
  not is_high_risk_system
}

allow if {
  is_high_risk_system
  has_human_oversight
  has_intervention_capability
  has_audit_trail
}

is_high_risk_system if {
  input.agent.domain in high_risk_domains
}

is_high_risk_system if {
  some action in input.agent.available_actions
  action in critical_actions
}

has_human_oversight if {
  input.agent.human_oversight.enabled == true
  input.agent.human_oversight.reviewer_assigned == true
  input.agent.human_oversight.review_frequency in ["real-time", "daily", "per-decision"]
}

has_intervention_capability if {
  input.agent.controls.kill_switch_enabled == true
  input.agent.controls.pause_capability == true
  input.agent.controls.override_mechanism == true
}

has_audit_trail if {
  input.agent.logging.decision_logging == true
  input.agent.logging.input_output_capture == true
  input.agent.logging.retention_days >= 365
}

# Violations
violation contains result if {
  is_high_risk_system
  not has_human_oversight
  result := {
    "msg": "High-risk AI system requires human oversight per EU AI Act Article 14",
    "domain": input.agent.domain,
    "severity": "hard-mandatory",
    "remediation": "Configure human oversight in agent settings"
  }
}

violation contains result if {
  is_high_risk_system
  not input.agent.controls.kill_switch_enabled
  result := {
    "msg": "High-risk system requires kill switch capability",
    "severity": "hard-mandatory",
    "remediation": "Enable emergency stop controls"
  }
}

violation contains result if {
  is_high_risk_system
  not has_audit_trail
  result := {
    "msg": "High-risk system requires comprehensive audit logging",
    "severity": "hard-mandatory",
    "remediation": "Enable decision logging with 365-day retention"
  }
}`,
  },
  {
    id: 'pol-012',
    name: 'Network Egress Controls',
    engine: 'opa',
    category: 'security',
    severity: 'hard-mandatory',
    description: 'Control agent network access to external endpoints',
    status: 'active',
    violations: 1,
    lastTriggered: '2026-06-16',
    code: `# OPA Rego Policy - Network Egress Controls
package ava.agent.network

import future.keywords.if
import future.keywords.in
import future.keywords.contains

default allow := false

# Approved external domains by category
approved_domains := {
  "aws": {"*.amazonaws.com", "*.aws.amazon.com"},
  "ai-providers": {"api.anthropic.com", "api.openai.com"},
  "enterprise": {"*.salesforce.com", "*.servicenow.com"},
  "monitoring": {"*.datadoghq.com", "*.newrelic.com"}
}

# Blocked domains (malware, data exfiltration risk)
blocked_domains := {
  "*.pastebin.com", "*.transfer.sh", "*.file.io",
  "*.ngrok.io", "*.localtunnel.me"
}

# Protocols allowed for egress
allowed_protocols := {"https", "wss", "grpc"}

allow if {
  all_endpoints_approved
  no_blocked_domains
  protocols_approved
}

all_endpoints_approved if {
  every endpoint in input.agent.network.egress_endpoints {
    endpoint_approved(endpoint)
  }
}

endpoint_approved(endpoint) if {
  some category, patterns in approved_domains
  some pattern in patterns
  glob.match(pattern, [], endpoint.domain)
}

no_blocked_domains if {
  every endpoint in input.agent.network.egress_endpoints {
    not is_blocked(endpoint.domain)
  }
}

is_blocked(domain) if {
  some pattern in blocked_domains
  glob.match(pattern, [], domain)
}

protocols_approved if {
  every endpoint in input.agent.network.egress_endpoints {
    endpoint.protocol in allowed_protocols
  }
}

# Violations
violation contains result if {
  some endpoint in input.agent.network.egress_endpoints
  not endpoint_approved(endpoint)
  result := {
    "msg": sprintf("External endpoint '%s' is not in approved list", [endpoint.domain]),
    "domain": endpoint.domain,
    "severity": "hard-mandatory",
    "remediation": "Submit domain for security review"
  }
}

violation contains result if {
  some endpoint in input.agent.network.egress_endpoints
  is_blocked(endpoint.domain)
  result := {
    "msg": sprintf("Domain '%s' is blocked for security reasons", [endpoint.domain]),
    "domain": endpoint.domain,
    "severity": "hard-mandatory"
  }
}

violation contains result if {
  some endpoint in input.agent.network.egress_endpoints
  not endpoint.protocol in allowed_protocols
  result := {
    "msg": sprintf("Protocol '%s' not allowed for egress", [endpoint.protocol]),
    "protocol": endpoint.protocol,
    "allowed": allowed_protocols,
    "severity": "hard-mandatory"
  }
}`,
  },
  {
    id: 'pol-013',
    name: 'Model & Provider Governance',
    engine: 'opa',
    category: 'compliance',
    severity: 'soft-mandatory',
    description: 'Enforce approved model versions and providers for production use',
    status: 'active',
    violations: 0,
    code: `# OPA Rego Policy - Model & Provider Governance
package ava.agent.model

import future.keywords.if
import future.keywords.in
import future.keywords.contains

default allow := false

# Approved models by environment
approved_models := {
  "production": {
    "anthropic.claude-3-5-sonnet-20241022-v2:0",
    "anthropic.claude-3-5-haiku-20241022-v1:0",
    "amazon.nova-pro-v1:0",
    "amazon.nova-lite-v1:0"
  },
  "staging": {
    "anthropic.claude-3-5-sonnet-20241022-v2:0",
    "anthropic.claude-3-5-haiku-20241022-v1:0",
    "anthropic.claude-3-opus-20240229-v1:0",
    "amazon.nova-pro-v1:0",
    "amazon.nova-lite-v1:0",
    "amazon.nova-micro-v1:0"
  },
  "development": {
    "anthropic.claude-3-5-sonnet-20241022-v2:0",
    "anthropic.claude-3-5-haiku-20241022-v1:0",
    "anthropic.claude-3-opus-20240229-v1:0",
    "amazon.nova-pro-v1:0",
    "amazon.nova-lite-v1:0",
    "amazon.nova-micro-v1:0",
    "anthropic.claude-3-haiku-20240307-v1:0",
    "meta.llama3-1-70b-instruct-v1:0"
  }
}

# Models requiring additional controls
high_capability_models := {
  "anthropic.claude-3-opus-20240229-v1:0",
  "anthropic.claude-3-5-sonnet-20241022-v2:0"
}

allow if {
  model_approved
  provider_controls_met
}

model_approved if {
  env := input.deployment.environment
  input.agent.model_id in approved_models[env]
}

provider_controls_met if {
  not input.agent.model_id in high_capability_models
}

provider_controls_met if {
  input.agent.model_id in high_capability_models
  input.agent.guardrails_enabled == true
  input.agent.token_limit_configured == true
  input.agent.cost_monitoring_enabled == true
}

# Violations
violation contains result if {
  env := input.deployment.environment
  not input.agent.model_id in approved_models[env]
  result := {
    "msg": sprintf("Model '%s' not approved for %s", [input.agent.model_id, env]),
    "model": input.agent.model_id,
    "environment": env,
    "severity": "soft-mandatory",
    "remediation": "Use an approved model or submit for review"
  }
}

violation contains result if {
  input.agent.model_id in high_capability_models
  not input.agent.guardrails_enabled
  result := {
    "msg": sprintf("High-capability model '%s' requires guardrails", [input.agent.model_id]),
    "model": input.agent.model_id,
    "severity": "soft-mandatory"
  }
}`,
  },
  {
    id: 'pol-014',
    name: 'Prompt Injection Defense',
    engine: 'opa',
    category: 'security',
    severity: 'hard-mandatory',
    description: 'Require prompt injection defenses for customer-facing agents',
    status: 'active',
    violations: 0,
    code: `# OPA Rego Policy - Prompt Injection Defense
package ava.agent.security.injection

import future.keywords.if
import future.keywords.in

default allow := false

# Agent types that accept external input
external_input_agents := {
  "customer-facing", "api-exposed", "email-processing",
  "document-processing", "chat-interface"
}

allow if {
  not accepts_external_input
}

allow if {
  accepts_external_input
  has_injection_defenses
}

accepts_external_input if {
  input.agent.type in external_input_agents
}

accepts_external_input if {
  input.agent.input_sources[_].type == "external"
}

has_injection_defenses if {
  input.agent.security.input_validation_enabled == true
  input.agent.security.prompt_injection_detection == true
  input.agent.security.instruction_hierarchy_enforced == true
  input.agent.guardrails_enabled == true
}

# Calculate defense coverage score
defense_score := score if {
  checks := [
    input.agent.security.input_validation_enabled,
    input.agent.security.prompt_injection_detection,
    input.agent.security.instruction_hierarchy_enforced,
    input.agent.security.output_filtering_enabled,
    input.agent.guardrails_enabled
  ]
  passed := count([c | c := checks[_]; c == true])
  score := (passed / count(checks)) * 100
}

violation contains result if {
  accepts_external_input
  not has_injection_defenses
  result := {
    "msg": "Customer-facing agent requires prompt injection defenses",
    "defense_score": defense_score,
    "severity": "hard-mandatory",
    "remediation": "Enable input validation, injection detection, and guardrails"
  }
}

violation contains result if {
  accepts_external_input
  defense_score < 80
  result := {
    "msg": sprintf("Defense coverage score %d%% below 80%% threshold", [defense_score]),
    "defense_score": defense_score,
    "severity": "soft-mandatory"
  }
}`,
  },
  {
    id: 'pol-015',
    name: 'Memory & Context Isolation',
    engine: 'opa',
    category: 'security',
    severity: 'soft-mandatory',
    description: 'Enforce memory isolation and context hygiene for multi-tenant agents',
    status: 'testing',
    violations: 0,
    code: `# OPA Rego Policy - Memory & Context Isolation
package ava.agent.memory

import future.keywords.if
import future.keywords.in

default allow := false

allow if {
  not is_multi_tenant
}

allow if {
  is_multi_tenant
  has_session_isolation
  has_memory_hygiene
}

is_multi_tenant if {
  input.agent.deployment_model == "multi-tenant"
}

is_multi_tenant if {
  count(input.agent.tenant_ids) > 1
}

has_session_isolation if {
  input.agent.memory.session_isolation == true
  input.agent.memory.tenant_partitioning == true
  input.agent.memory.context_window_isolation == true
}

has_memory_hygiene if {
  input.agent.memory.auto_flush_enabled == true
  input.agent.memory.flush_interval_hours <= 24
  input.agent.memory.pii_scrubbing == true
}

# Memory retention limits by data type
max_retention := {
  "conversation": 24,
  "user_preferences": 168,
  "task_context": 4
}

violation contains result if {
  is_multi_tenant
  not has_session_isolation
  result := {
    "msg": "Multi-tenant agent requires session isolation",
    "severity": "soft-mandatory",
    "remediation": "Enable session and tenant partitioning"
  }
}

violation contains result if {
  is_multi_tenant
  input.agent.memory.flush_interval_hours > 24
  result := {
    "msg": sprintf("Memory flush interval %d hours exceeds 24-hour maximum", [input.agent.memory.flush_interval_hours]),
    "severity": "soft-mandatory"
  }
}

violation contains result if {
  is_multi_tenant
  not input.agent.memory.pii_scrubbing
  result := {
    "msg": "Multi-tenant agent requires PII scrubbing in memory",
    "severity": "hard-mandatory"
  }
}`,
  },
];

const MOCK_EXECUTIONS: PolicyExecution[] = [
  { id: 'exec-001', policyId: 'pol-001', policyName: 'Agent Risk Threshold', agentId: 'agent-003', agentName: 'DevOps Deployment Agent', result: 'fail', timestamp: '2026-06-14T10:23:00Z', details: 'Risk score 92 exceeds threshold 70', remediation: 'Reduce tool permissions or add compensating controls' },
  { id: 'exec-002', policyId: 'pol-002', policyName: 'Autonomy Level Approval', agentId: 'agent-003', agentName: 'DevOps Deployment Agent', result: 'warn', timestamp: '2026-06-14T10:23:00Z', details: 'Fully autonomous agent pending executive approval', remediation: 'Request approval from executive sponsor' },
  { id: 'exec-003', policyId: 'pol-007', policyName: 'Tool Permission Boundaries', agentId: 'agent-004', agentName: 'Fraud Detection Agent', result: 'fail', timestamp: '2026-06-15T09:15:00Z', details: 'Tool "account_blocker" requires human-in-the-loop controls', remediation: 'Enable human oversight for critical tools' },
  { id: 'exec-004', policyId: 'pol-008', policyName: 'MCP Server Allowlist', agentId: 'agent-005', agentName: 'Integration Agent', result: 'fail', timestamp: '2026-06-14T16:30:00Z', details: 'MCP server "mcp-custom-api" not in approved allowlist', remediation: 'Submit MCP server for security review' },
  { id: 'exec-005', policyId: 'pol-001', policyName: 'Agent Risk Threshold', agentId: 'agent-002', agentName: 'Trading Compliance Agent', result: 'pass', timestamp: '2026-06-12T14:15:00Z', details: 'Risk score 68 within acceptable range', remediation: undefined },
  // exec-006 is deleted, not re-badged. It read: pol-003 "PII Data Access Guard" (Cedar),
  // Customer Service Agent, result PASS, "Agent has required PII certification". That is a
  // fabricated Cedar AUTHORIZATION DECISION — the precise claim the Verified Permissions
  // payload makes no statement about, on a layer that is on no request path in this
  // deployment. An invented pass for a real authZ engine is the worst row on the page: it
  // reads as evidence a control fired. The four surviving engines have no AWS substrate, so
  // their illustrative executions remain illustrative; Cedar's could be mistaken for proof.
  { id: 'exec-007', policyId: 'pol-010', policyName: 'Chain Depth & Cascade Risk', agentId: 'agent-006', agentName: 'Multi-Agent Orchestrator', result: 'warn', timestamp: '2026-06-13T11:45:00Z', details: 'Chain depth 4 exceeds production maximum 3', remediation: 'Reduce chain depth or add human-in-the-loop gates' },
  { id: 'exec-008', policyId: 'pol-011', policyName: 'Human Oversight Requirements', agentId: 'agent-007', agentName: 'Credit Decision Agent', result: 'pass', timestamp: '2026-06-16T08:00:00Z', details: 'Human oversight configured with real-time review', remediation: undefined },
  { id: 'exec-009', policyId: 'pol-012', policyName: 'Network Egress Controls', agentId: 'agent-008', agentName: 'External API Agent', result: 'fail', timestamp: '2026-06-16T14:22:00Z', details: 'Domain "api.untrusted-service.com" not in approved list', remediation: 'Submit domain for security review' },
  { id: 'exec-010', policyId: 'pol-014', policyName: 'Prompt Injection Defense', agentId: 'agent-001', agentName: 'Customer Service Agent', result: 'pass', timestamp: '2026-06-15T10:00:00Z', details: 'Defense coverage score 100%', remediation: undefined },
  { id: 'exec-011', policyId: 'pol-005', policyName: 'HRAIS Assessment Required', agentId: 'agent-002', agentName: 'Trading Compliance Agent', result: 'fail', timestamp: '2026-06-10T16:45:00Z', details: 'HRAIS assessment incomplete - missing control documentation', remediation: 'Complete control evidence in HRAIS Assessment' },
  { id: 'exec-012', policyId: 'pol-013', policyName: 'Model & Provider Governance', agentId: 'agent-009', agentName: 'Research Assistant', result: 'warn', timestamp: '2026-06-14T13:00:00Z', details: 'High-capability model requires guardrails', remediation: 'Enable Bedrock Guardrails for Claude Opus' },
];

const SEVERITY_STYLES = {
  'advisory': { bg: '#dbeafe', text: '#1e40af', label: 'Advisory' },
  'soft-mandatory': { bg: '#fef3c7', text: '#92400e', label: 'Soft Mandatory' },
  'hard-mandatory': { bg: '#fee2e2', text: '#991b1b', label: 'Hard Mandatory' },
};

const RESULT_STYLES = {
  pass: { bg: '#dcfce7', text: '#166534', icon: 'check' },
  fail: { bg: '#fee2e2', text: '#991b1b', icon: 'x-mark' },
  warn: { bg: '#fef3c7', text: '#92400e', icon: 'exclamation-triangle' },
} as const;

// ────────────────────────────────────────────────────────────────────────────────
// AWS Cedar — Amazon Verified Permissions (the one live engine)
// ────────────────────────────────────────────────────────────────────────────────

/**
 * Fetch the account's Verified Permissions policy stores.
 *
 * Local to this file rather than added to a shared hooks module, following the
 * `useAwsHealthEvents` precedent in `operations/HealthEvents.tsx`: the panel is meant to
 * be mountable anywhere in Govern, so it takes no `DataSourceProvider` context dependency.
 *
 * `live` comes from the PAYLOAD's own `live` key and defaults to FALSE when absent. A
 * resolved promise is not evidence of live data — this endpoint returns HTTP 200 with
 * `live: false` for both the partial-read and the unreachable cases.
 */
function useVerifiedPermissionsStores() {
  const [loading, setLoading] = useState(true);
  const [data, setData] = useState<AwsVerifiedPermissionsStoresResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const mountedRef = useRef(true);

  const refetch = useCallback(() => {
    setLoading(true);
    setError(null);
    governVerifiedPermissionsApi
      .stores()
      .then((result) => {
        if (!mountedRef.current) return;
        setData(result);
      })
      .catch((err: unknown) => {
        if (!mountedRef.current) return;
        setData(null);
        setError(err instanceof Error ? err.message : 'Unknown error');
      })
      .finally(() => {
        if (mountedRef.current) setLoading(false);
      });
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    refetch();
    return () => {
      mountedRef.current = false;
    };
  }, [refetch]);

  return { loading, data, error, live: Boolean(data?.live), refetch };
}

/** Card chrome shared by every branch, so the panel reads identically in all five states. */
function CedarShell({ children, right }: { children: React.ReactNode; right?: React.ReactNode }) {
  return (
    <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 shadow-sm p-5">
      <div className="flex items-start justify-between gap-3 mb-3">
        <div className="flex items-center gap-2.5">
          <div className="p-1.5 rounded-lg bg-amber-50 border border-amber-100">
            <Icon name="cube" className="w-4 h-4 text-amber-600" />
          </div>
          <div>
            <h3 className="text-sm font-semibold text-slate-900">AWS Cedar &middot; Amazon Verified Permissions</h3>
            <p className="text-xs text-slate-500">
              The account's real Cedar policy stores — store roster, policy population and
              effect split, read from AWS.
            </p>
          </div>
        </div>
        {right}
      </div>
      {children}
    </div>
  );
}

/**
 * The standing scope limit, rendered in EVERY populated branch rather than once at the top
 * of the page. This panel sits in a screen whose other four engines are described as
 * "enforced at deployment time via CI/CD", so the distinction has to travel with the card.
 */
function NotAnEnforcementClaim() {
  return (
    <div className="mt-4 flex items-start gap-2 text-[11px] text-slate-500 border-t border-slate-200/70 pt-3">
      <Icon name="information-circle" className="w-3.5 h-3.5 mt-0.5 shrink-0 text-slate-400" />
      <span>
        This is a policy <strong className="font-semibold">population</strong>, not an
        enforcement record. The endpoint lists stores, policies and their declared Cedar
        effect; it makes no <code className="text-[10px] bg-slate-100 px-1 py-0.5 rounded">IsAuthorized</code>{' '}
        call and returns no decisions, no request paths and no violation counts. Nothing
        here says these policies are evaluated on any request.{' '}
        <span className="inline-flex align-middle">
          <NotMeasuredChip title="Decisions, allow/deny rates and enforcement coverage are absent from this payload. They are not zero and not missing values AVA failed to collect — the endpoint does not report them." />
        </span>
      </span>
    </div>
  );
}

function CedarPolicyStorePanel() {
  const { loading, data, error, live, refetch } = useVerifiedPermissionsStores();

  // ── 1. Loading ──────────────────────────────────────────────────────────────
  if (loading && !data) {
    return (
      <CedarShell>
        <div className="animate-pulse space-y-3">
          <div className="grid grid-cols-2 md:grid-cols-5 gap-3">
            {[0, 1, 2, 3, 4].map((i) => <div key={i} className="h-16 bg-slate-200 rounded-lg" />)}
          </div>
          <div className="h-20 bg-slate-200 rounded-lg" />
        </div>
      </CedarShell>
    );
  }

  // ── 2. AVA's own call did not complete ──────────────────────────────────────
  // Kept distinct from the AWS-side degrades below: this is a transport failure and must
  // not borrow copy that blames IAM or the region.
  if (error || !data) {
    return (
      <CedarShell right={<LiveDataBadge source="Amazon Verified Permissions" live={false} />}>
        <div className="flex items-start gap-3 p-4 rounded-lg bg-slate-50 border border-slate-200">
          <Icon name="exclamation-triangle" className="w-4 h-4 text-slate-400 mt-0.5 shrink-0" />
          <div className="text-xs text-slate-600 space-y-1">
            <p className="font-medium text-slate-700">The Cedar policy stores could not be read.</p>
            <p className="text-slate-500">
              <code className="text-[10px] bg-slate-100 px-1 py-0.5 rounded">GET /govern/verified-permissions/stores</code>{' '}
              did not return a result{error ? `: ${error}` : '.'}
            </p>
            <p className="text-slate-500">
              No store or policy count is shown, because none was measured. This is a failed
              read, not an empty account.
            </p>
          </div>
        </div>
        <button
          type="button"
          onClick={refetch}
          className="mt-3 inline-flex items-center gap-1.5 px-2.5 py-1.5 text-[11px] font-medium text-slate-600 bg-white border border-slate-200 rounded-lg hover:bg-slate-50 transition-colors"
        >
          <Icon name="arrow-path" className="w-3 h-3" />
          Retry
        </button>
      </CedarShell>
    );
  }

  // ── 3. PARTIAL READ — `source` is tested before any count ───────────────────
  // The store roster is real; at least one per-store ListPolicies / GetSchema /
  // ListIdentitySources was refused. The payload still carries total_policies: 0 and
  // schema_present: false as model defaults, so rendering the tiles here would publish
  // "0 policies" for stores whose policies AVA was never allowed to count.
  if (data.source === 'verifiedpermissions-partial') {
    return (
      <CedarShell right={<LiveDataBadge source="Amazon Verified Permissions (partial read)" live={false} />}>
        <div className="flex items-start gap-3 p-4 rounded-lg bg-amber-50/70 border border-amber-200">
          <Icon name="lock-closed" className="w-4 h-4 text-amber-600 mt-0.5 shrink-0" />
          <div className="text-xs space-y-1.5">
            <p className="font-medium text-amber-900">
              {data.total_stores.toLocaleString()} Cedar policy store
              {data.total_stores === 1 ? '' : 's'} found, but the per-store reads did not all
              complete.
            </p>
            <p className="text-amber-800/80">
              <code className="text-[10px] bg-amber-100/70 px-1 py-0.5 rounded">ListPolicyStores</code>{' '}
              answered, so the roster above is measured. A per-store{' '}
              <code className="text-[10px] bg-amber-100/70 px-1 py-0.5 rounded">ListPolicies</code>,{' '}
              <code className="text-[10px] bg-amber-100/70 px-1 py-0.5 rounded">GetSchema</code> or{' '}
              <code className="text-[10px] bg-amber-100/70 px-1 py-0.5 rounded">ListIdentitySources</code>{' '}
              was refused, so the policy, permit/forbid, schema and identity-source counts
              are withheld entirely rather than shown as the zeros the response defaults to.
            </p>
            {data.note && <p className="text-amber-700/70 text-[11px]">{data.note}</p>}
          </div>
        </div>
        {data.stores.length > 0 && (
          <div className="mt-3">
            <div className="text-[10px] uppercase tracking-wider text-slate-400 font-semibold mb-1.5">
              Stores found (identifiers only — no counts were measured)
            </div>
            <div className="flex flex-wrap gap-1.5">
              {data.stores.map((s) => (
                <code key={s.policy_store_id} className="text-[10px] bg-slate-100 text-slate-600 px-1.5 py-0.5 rounded font-mono">
                  {s.policy_store_id}
                </code>
              ))}
            </div>
          </div>
        )}
        <NotAnEnforcementClaim />
      </CedarShell>
    );
  }

  // ── 4. Any other non-live answer ('unavailable-fallback', or a payload that simply
  //       does not claim liveness). Also silent about counts.
  if (!live) {
    return (
      <CedarShell right={<LiveDataBadge source="Amazon Verified Permissions" live={false} />}>
        <div className="flex items-start gap-3 p-4 rounded-lg bg-slate-50 border border-slate-200">
          <Icon name="no-symbol" className="w-4 h-4 text-slate-400 mt-0.5 shrink-0" />
          <div className="text-xs text-slate-600 space-y-1">
            <p className="font-medium text-slate-700">
              Amazon Verified Permissions did not answer for this account.
            </p>
            <p className="text-slate-500">
              The payload reported{' '}
              <code className="text-[10px] bg-slate-100 px-1 py-0.5 rounded">source: {data.source || 'unknown'}</code>{' '}
              and did not claim live data, so its counts are withheld rather than rendered as
              zeros.
            </p>
            {data.note && <p className="text-slate-500 text-[11px]">{data.note}</p>}
          </div>
        </div>
        <NotAnEnforcementClaim />
      </CedarShell>
    );
  }

  // ── 5. Live and complete. Only now may a number be rendered. ────────────────
  const stores = data.stores ?? [];
  const totalPolicies = data.total_policies;
  // Cedar's only effects are Permit and Forbid, but the backend counts them by matching the
  // string, so anything it did not recognise is neither. Derive the remainder instead of
  // assuming permit + forbid == total; a silent gap would otherwise disappear.
  const otherEffect = Math.max(0, totalPolicies - data.total_permit - data.total_forbid);
  const permitPct = totalPolicies > 0 ? (data.total_permit / totalPolicies) * 100 : 0;
  const forbidPct = totalPolicies > 0 ? (data.total_forbid / totalPolicies) * 100 : 0;
  const otherPct = totalPolicies > 0 ? (otherEffect / totalPolicies) * 100 : 0;

  return (
    <CedarShell
      right={
        <div className="flex items-center gap-2">
          <LiveDataBadge
            source={data.source}
            live={live}
            detail="Real Amazon Verified Permissions policy stores — store roster, policy population and Cedar effect split."
          />
          <button
            type="button"
            onClick={refetch}
            className="p-1 text-slate-400 hover:text-slate-600 hover:bg-slate-100 rounded transition-colors"
            title="Re-read Amazon Verified Permissions"
          >
            <Icon name="arrow-path" className="w-3.5 h-3.5" />
          </button>
        </div>
      }
    >
      <LiveHeader
        live={live}
        label="Live · Amazon Verified Permissions"
        caption="GET /govern/verified-permissions/stores · ListPolicyStores + ListPolicies + GetSchema + ListIdentitySources"
      />

      {stores.length === 0 ? (
        /* A live, measured zero — stated as a measurement, with the call named, rather than
           an empty grid the reader has to interpret.

           THIS PROSE IS HONEST HERE, AND THE IDENTICAL SENTENCE IN THE AGENTCORE PANEL
           BELOW WAS NOT — the difference is the `if (!live) return …` arm above, which
           takes every non-live payload before this branch can be reached, so
           `stores.length === 0` here really does mean a successful read of an empty roster.
           The AgentCore panel had no such arm and tested only the length, so it asserted
           that `ListPolicyEngines` "answered" on reads where it returned an error.
           Checked 2026-11-20; do not delete the early return above without moving this
           claim behind an explicit liveness test. Pinned at both ends by
           tests/test_live_gate_posture_and_attribution.test.ts. */
        <div className="flex items-start gap-3 p-4 rounded-lg bg-slate-50 border border-slate-200">
          <Icon name="check-badge" className="w-4 h-4 text-slate-400 mt-0.5 shrink-0" />
          <div className="text-xs text-slate-600 space-y-1">
            <p className="font-medium text-slate-700">No Cedar policy stores exist in this region.</p>
            <p className="text-slate-500">
              <code className="text-[10px] bg-slate-100 px-1 py-0.5 rounded">ListPolicyStores</code>{' '}
              answered and returned an empty roster, so this is a measured zero rather than a
              missing read. It will populate when a Verified Permissions policy store is
              created in the governed region.
            </p>
          </div>
        </div>
      ) : (
        <>
          {/* Literal grid classes — StatCardGrid interpolates `grid-cols-${n}`, which
              Tailwind never emits, so it ships an unstyled grid. */}
          <div className="grid grid-cols-2 md:grid-cols-5 gap-3">
            <MiniStatCard
              label="Policy stores"
              value={data.total_stores.toLocaleString()}
              variant="default"
              title="Verified Permissions policy stores returned by ListPolicyStores for the governed region."
              sub="governed region"
            />
            <MiniStatCard
              label="Policies"
              value={totalPolicies.toLocaleString()}
              variant="default"
              title="Static + template-linked policies summed across every store. A count of what EXISTS — not of anything evaluated."
              sub="static + template-linked"
            />
            <MiniStatCard
              label="Permit"
              value={data.total_permit.toLocaleString()}
              // Not 'success'. A permit is not good news and a forbid is not bad news —
              // which effect is correct depends entirely on the policy. Colouring the
              // split would grade it.
              variant="default"
              title="Policies whose declared Cedar effect is Permit. Neither good nor bad on its own."
              sub={totalPolicies > 0 ? `${permitPct.toFixed(0)}% of policies` : undefined}
            />
            <MiniStatCard
              label="Forbid"
              value={data.total_forbid.toLocaleString()}
              variant="default"
              title="Policies whose declared Cedar effect is Forbid. In Cedar a Forbid always overrides a Permit — but only when the policy is evaluated, which this payload does not report."
              sub={totalPolicies > 0 ? `${forbidPct.toFixed(0)}% of policies` : undefined}
            />
            <MiniStatCard
              label="Stores with schema"
              value={`${data.stores_with_schema.toLocaleString()} / ${data.total_stores.toLocaleString()}`}
              variant="default"
              title="Stores with a published Cedar schema (GetSchema returned one). A store can hold policies without a schema; the schema is what makes validation possible."
              sub="GetSchema"
            />
          </div>

          {/* Effect split. A proportion meter, not a chart: two measured parts of one
              total read better as a single bar than as a two-category plot. */}
          {totalPolicies > 0 && (
            <div className="mt-5">
              <div className="flex items-center justify-between gap-2 mb-1.5">
                <h4 className="text-xs font-semibold text-slate-700">Declared Cedar effect</h4>
                <span className="text-[10px] text-slate-400">
                  {data.total_permit.toLocaleString()} permit &middot; {data.total_forbid.toLocaleString()} forbid
                  {otherEffect > 0 ? ` · ${otherEffect.toLocaleString()} unrecognised` : ''}
                </span>
              </div>
              <div className="flex h-2.5 w-full rounded-full overflow-hidden bg-slate-100">
                <div
                  className="h-full bg-sky-400"
                  style={{ width: `${permitPct}%` }}
                  title={`${data.total_permit.toLocaleString()} Permit policies (${permitPct.toFixed(1)}%)`}
                />
                <div
                  className="h-full bg-indigo-500"
                  style={{ width: `${forbidPct}%` }}
                  title={`${data.total_forbid.toLocaleString()} Forbid policies (${forbidPct.toFixed(1)}%)`}
                />
                {otherEffect > 0 && (
                  <div
                    className="h-full bg-slate-300"
                    style={{ width: `${otherPct}%` }}
                    title={`${otherEffect.toLocaleString()} policies whose effect string was not Permit or Forbid`}
                  />
                )}
              </div>
              <div className="flex items-center gap-3 mt-1.5 text-[10px] text-slate-500">
                <span className="inline-flex items-center gap-1"><span className="w-2 h-2 rounded-full bg-sky-400" />Permit</span>
                <span className="inline-flex items-center gap-1"><span className="w-2 h-2 rounded-full bg-indigo-500" />Forbid</span>
                {otherEffect > 0 && (
                  <span className="inline-flex items-center gap-1"><span className="w-2 h-2 rounded-full bg-slate-300" />Effect not recognised</span>
                )}
              </div>
            </div>
          )}

          {/* Per-store detail. Policy-store identifiers only — the backend masks the ARN to
              its resource tail, so no account id is ever in this table. */}
          <div className="mt-5 overflow-x-auto -mx-1">
            <table className="w-full text-xs">
              <thead>
                <tr className="text-left text-[10px] uppercase tracking-wider text-slate-400 border-b border-slate-200">
                  <th scope="col" className="px-2 py-1.5 font-semibold">Policy store</th>
                  <th scope="col" className="px-2 py-1.5 font-semibold text-right">Policies</th>
                  <th scope="col" className="px-2 py-1.5 font-semibold text-right">Permit</th>
                  <th scope="col" className="px-2 py-1.5 font-semibold text-right">Forbid</th>
                  <th scope="col" className="px-2 py-1.5 font-semibold">Schema</th>
                  <th scope="col" className="px-2 py-1.5 font-semibold text-right">Identity sources</th>
                  <th scope="col" className="px-2 py-1.5 font-semibold">Cedar</th>
                  <th scope="col" className="px-2 py-1.5 font-semibold">Validation</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {stores.map((s) => (
                  <tr key={s.policy_store_id} className="hover:bg-slate-50/70">
                    <td className="px-2 py-1.5 font-mono text-[10px] text-slate-700 whitespace-nowrap">
                      {s.policy_store_id}
                    </td>
                    <td className="px-2 py-1.5 text-right tabular-nums font-medium text-slate-800">
                      {s.total_policies.toLocaleString()}
                    </td>
                    <td className="px-2 py-1.5 text-right tabular-nums text-slate-600">
                      {s.permit_count.toLocaleString()}
                    </td>
                    <td className="px-2 py-1.5 text-right tabular-nums text-slate-600">
                      {s.forbid_count.toLocaleString()}
                    </td>
                    <td className="px-2 py-1.5 whitespace-nowrap">
                      {s.schema_present ? (
                        <span
                          className="inline-flex items-center gap-1 text-[10px] px-1.5 py-0.5 rounded border bg-slate-50 text-slate-600 border-slate-200"
                          title={
                            s.schema_namespaces.length > 0
                              ? `Namespaces: ${s.schema_namespaces.join(', ')}`
                              : 'A schema is published but GetSchema reported no namespaces.'
                          }
                        >
                          <Icon name="check" className="w-2.5 h-2.5" />
                          {s.schema_namespaces.length > 0 ? s.schema_namespaces.join(', ') : 'published'}
                        </span>
                      ) : (
                        /* A measured absence, not a failed read: GetSchema returning
                           ResourceNotFoundException IS the answer "no schema attached", and
                           the backend keeps live=true for exactly that case. */
                        <span className="text-[10px] text-slate-400" title="GetSchema returned ResourceNotFoundException — the store exists with no schema attached. A measured absence, not an unread field.">
                          none attached
                        </span>
                      )}
                    </td>
                    <td className="px-2 py-1.5 text-right tabular-nums text-slate-600">
                      {/* A measured zero. Rendered as 0 with its meaning on hover, never as
                          an em dash — ListIdentitySources answered. */}
                      <span
                        className={s.identity_source_count === 0 ? 'text-slate-400' : ''}
                        title={
                          s.identity_source_count === 0
                            ? 'ListIdentitySources answered with an empty list: no Cognito or OIDC token provider is attached to this store. A measured zero, not an unread field.'
                            : 'Cognito / OIDC token providers attached to this store.'
                        }
                      >
                        {s.identity_source_count.toLocaleString()}
                      </span>
                    </td>
                    {/* cedar_version and validation_mode come from GetPolicyStore, which is
                        Optional-only enrichment: a failure there keeps live=true and leaves
                        these honestly unknown. NOT_MEASURED, never "off" or "v0". */}
                    <td className="px-2 py-1.5 whitespace-nowrap text-slate-600">
                      {s.cedar_version ?? (
                        <span className="text-slate-400" title="GetPolicyStore did not report a Cedar version for this store. Unknown, not absent.">{NOT_MEASURED}</span>
                      )}
                    </td>
                    <td className="px-2 py-1.5 whitespace-nowrap text-slate-600">
                      {s.validation_mode ?? (
                        <span className="text-slate-400" title="GetPolicyStore did not report a validation mode for this store. Unknown, not absent.">{NOT_MEASURED}</span>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          {data.total_identity_sources === 0 && (
            <p className="mt-3 text-[11px] text-slate-500 flex items-start gap-1.5">
              <Icon name="information-circle" className="w-3.5 h-3.5 mt-0.5 shrink-0 text-slate-400" />
              <span>
                No identity sources are attached to any store — a measured zero from{' '}
                <code className="text-[10px] bg-slate-100 px-1 py-0.5 rounded">ListIdentitySources</code>.
                Without one, a caller has to supply principal and entity attributes on every
                authorization request rather than having them read from a Cognito or OIDC token.
              </span>
            </p>
          )}

          {data.note && (
            <p className="mt-2 text-[11px] text-slate-500 flex items-start gap-1.5">
              <Icon name="information-circle" className="w-3.5 h-3.5 mt-0.5 shrink-0 text-slate-400" />
              {data.note}
            </p>
          )}
        </>
      )}

      <NotAnEnforcementClaim />
    </CedarShell>
  );
}

// ───────────────────────────────────────────────────────────────────────────────
// SURFACE 2: the AgentCore policy engine. A DIFFERENT AWS SERVICE.
// ───────────────────────────────────────────────────────────────────────────────
//
// Read the "TWO CEDAR SURFACES" section of this file's header before touching anything
// below. The panel above renders Amazon Verified Permissions; this one renders
// `bedrock-agentcore`'s policy engine. They share the Cedar policy language and NOTHING
// else — not an API, not a resource, not a request path. The two symmetric mistakes the
// header names are both still mistakes:
//
//   * Do NOT borrow this panel's enforcement modes to badge the Verified Permissions panel.
//   * Do NOT describe THIS surface as "Cedar enforces our traffic" either. That is the same
//     misstatement pointing the other way, and `AgentCoreNonEnforcementCaveats` below is
//     what keeps it off the screen. Those caveats are load-bearing, not decoration: delete
//     one and this panel starts implying something nothing measured.
//
// Why it is wired here at all. `GET /govern/agentcore/policy-engines` had ZERO call sites
// in the frontend — the route's name collides with AVA's own `/api/v1/policies/engines`,
// which IS consumed, which is plausibly why the orphan went unnoticed. The header comment
// in this very file documented the AgentCore engine's state and said there was no route
// reporting it. There is now, and it reports the thing that actually matters: the engine
// held 2 policies at `enforcementMode: ACTIVE` and the old payload carried engine-level
// fields only, so any surface reading it could have said "1 engine, ACTIVE" and nothing
// about enforcement at all.

/**
 * The AgentCore policy-engine fields this panel reads, declared locally.
 *
 * `AwsPolicyEngine` / `AwsPolicyEnginesListResponse` in `api/client.ts` predate the
 * `ListPolicySummaries` fold-in; that file is contended, so the canonical declaration is
 * handed over separately. Every field here is OPTIONAL and that is not laziness: this
 * bundle is built on the host and the backend ships in its own container image, so the
 * frontend being the newer of the two is the normal case. `undefined` means "this backend
 * does not report it" and renders as unknown — never as zero, and never as "not enforcing".
 */
type AgentCorePolicySummaryFields = {
  policy_id?: string;
  name?: string;
  status?: string | null;
  enforcement_mode?: string | null;
};
type AgentCoreEngineFields = {
  policies?: AgentCorePolicySummaryFields[];
  policies_read?: boolean;
  policy_count?: number | null;
  enforcing_policy_count?: number | null;
  log_only_policy_count?: number | null;
  unknown_mode_policy_count?: number | null;
  policies_truncated?: boolean;
};
type AgentCorePolicyEnginesFields = {
  total_policies?: number | null;
  total_enforcing_policies?: number | null;
  engines_with_unread_policies?: number;
};

// `Omit` on `policy_engines` rather than an intersection: intersecting an array property
// yields `A[] & (A & B)[]`, and element access then resolves against the first member, so
// the widened fields stay invisible. Omitting and re-declaring is the only spelling that
// actually widens the element type.
type AgentCoreEngine = AwsPolicyEnginesListResponse['policy_engines'][number] & AgentCoreEngineFields;
type AgentCoreEnginesResponse = Omit<AwsPolicyEnginesListResponse, 'policy_engines'>
  & AgentCorePolicyEnginesFields
  & { policy_engines: AgentCoreEngine[] };

/**
 * What the engine roster actually says. THREE states, and two of them used to render the
 * same sentence.
 *
 * ════════════════════════════════════════════════════════════════════════════════════════
 * THE DEFECT: THE PANEL RENDERED PROSE THAT DENIED THE EXACT CONDITION THAT HELD
 * ════════════════════════════════════════════════════════════════════════════════════════
 *
 * The empty-roster arm read, verbatim:
 *
 *   "`ListPolicyEngines` answered and returned an empty roster, so this is a measured zero
 *    rather than a missing read."
 *
 * …and it was reached on `engines.length === 0` alone, with `live` consulted nowhere. Both
 * degrade paths in `backend/src/services/govern_agentcore_service.py` return exactly
 * `policy_engines=[], total=0, live=False, source="unavailable"` — `:4478` on a paged list
 * failure and `:4637` on `ClientError` / `BotoCoreError` (both re-grepped 2026-11-20; grep
 * the construction rather than trusting these coordinates, they drift). So on an AccessDenied,
 * a throttle or a timeout this surface asserted, in the affirmative, that the call it had
 * NOT made had answered.
 *
 * That is worse than a wrong number. A number under a bad badge can at least be doubted;
 * this is a sentence constructed to pre-empt the doubt, and it names the API as the source
 * of its own confidence.
 *
 * AND THE ACTIONABLE REASON WAS SUPPRESSED PRECISELY WHEN IT MATTERED. `data.note` — which
 * on the paged-list path is `denial_note(...)` and carries the AWS ERROR CODE — rendered
 * only inside the `engines.length > 0` branch, so the one text that says which grant to
 * fix was unreachable from the only state where it is needed.
 *
 * Exported as a predicate because this repo's record is that a source assertion gets
 * satisfied by the comment describing the line; a gate can drive this instead of grepping
 * the two paragraphs apart.
 */
export type PolicyRosterState = 'unread' | 'measured-empty' | 'populated';

export function policyRosterState(
  data: { live?: boolean; policy_engines?: unknown[] | null } | null | undefined,
): PolicyRosterState {
  if (!data) return 'unread';
  // ORDER MATTERS, AND THIS IS NOT THE OBVIOUS ORDER. A roster with rows in it is
  // `populated` EVEN IF `live` is false, deliberately: those rows exist, each one already
  // carries its own per-engine unknowns, and the panel's badge and header are already gated
  // on `live`. Testing `live` first would have suppressed a readable roster to fix a
  // problem that only exists when the list is empty — an over-correction that destroys
  // real data, which is the mirror of the defect being fixed.
  if ((data.policy_engines?.length ?? 0) > 0) return 'populated';
  // Empty. Now `live` decides which of two completely different facts this is, and it is
  // `!== true` rather than a falsy check: a payload that OMITS the flag has made no claim
  // of a successful read, and "no claim" must never be upgraded into one.
  return data.live === true ? 'measured-empty' : 'unread';
}

function useAgentCorePolicyEngines() {
  const [loading, setLoading] = useState(true);
  const [data, setData] = useState<AgentCoreEnginesResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const mountedRef = useRef(true);

  const refetch = useCallback(() => {
    setLoading(true);
    setError(null);
    governAgentCoreApi
      .policyEngines()
      .then((result) => {
        if (!mountedRef.current) return;
        setData(result as AgentCoreEnginesResponse);
      })
      .catch((err: unknown) => {
        if (!mountedRef.current) return;
        setData(null);
        setError(err instanceof Error ? err.message : 'Unknown error');
      })
      .finally(() => {
        if (mountedRef.current) setLoading(false);
      });
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    refetch();
    return () => {
      mountedRef.current = false;
    };
  }, [refetch]);

  return { loading, data, error, live: Boolean(data?.live), refetch };
}

/** Card chrome. Deliberately a different icon and colour from CedarShell: two services. */
function AgentCoreShell({ children, right }: { children: React.ReactNode; right?: React.ReactNode }) {
  return (
    <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 shadow-sm p-5">
      <div className="flex items-start justify-between gap-3 mb-3">
        <div className="flex items-center gap-2.5">
          <div className="p-1.5 rounded-lg bg-slate-100 border border-slate-200">
            <Icon name="lock-closed" className="w-4 h-4 text-slate-600" />
          </div>
          <div>
            <h3 className="text-sm font-semibold text-slate-900">
              AgentCore Policy Engine <span className="font-normal text-slate-400">· bedrock-agentcore</span>
            </h3>
            <p className="text-xs text-slate-500">
              A <strong className="font-semibold">different AWS service</strong> from the
              Verified Permissions panel above. Engine roster, policy population and each
              policy's declared enforcement mode, read from AWS.
            </p>
          </div>
        </div>
        {right}
      </div>
      {children}
    </div>
  );
}

/**
 * The caveats that stop this panel from reading as "Cedar enforces our traffic".
 *
 * Every clause is a measured fact, and each one closes a different inference:
 *
 *   - 24 decisions in 60 days, on exactly two days, both coinciding with AVA's own attach
 *     work → the engine is attached, and no production traffic traverses it. Without this,
 *     "2 policies ACTIVE" invites the reader to assume a stream of enforced requests.
 *   - The gateway's `authorizerType` is NONE → nothing authenticates the caller before the
 *     policy engine is consulted, so an ACTIVE policy is not an access-control boundary.
 *   - AVA makes ZERO `IsAuthorized` calls repo-wide → the enforcement is AWS's, inside the
 *     gateway. AVA is a pure observer and cannot claim the decision as its own control.
 *
 * The decision counts came from a direct CloudWatch read, NOT from an AVA endpoint, and
 * they are stated as of their measurement date rather than live — which is why they sit in
 * prose under a NotMeasuredChip and not in a MiniStatCard where they would look fresh.
 */
function AgentCoreNonEnforcementCaveats() {
  return (
    <div className="mt-4 space-y-2 border-t border-slate-200/70 pt-3">
      <div className="flex items-start gap-2 text-[11px] text-slate-500">
        <Icon name="information-circle" className="w-3.5 h-3.5 mt-0.5 shrink-0 text-slate-400" />
        <span>
          An <code className="text-[10px] bg-slate-100 px-1 py-0.5 rounded">enforcementMode</code>{' '}
          of <strong className="font-semibold">ACTIVE</strong> means a policy is{' '}
          <strong className="font-semibold">capable</strong> of returning a deny. It is not
          evidence that any request was evaluated. This payload carries{' '}
          <strong className="font-semibold">no decision count</strong>.{' '}
          <span className="inline-flex align-middle">
            <NotMeasuredChip title="Decisions, allow/deny rates and enforcement coverage are absent from GET /govern/agentcore/policy-engines. They are not zero and not values AVA failed to collect — no AVA route reports them." />
          </span>
        </span>
      </div>
      <div className="flex items-start gap-2 text-[11px] text-slate-500">
        <Icon name="exclamation-triangle" className="w-3.5 h-3.5 mt-0.5 shrink-0 text-amber-500" />
        <span>
          <strong className="font-semibold text-slate-600">No production traffic traverses this engine.</strong>{' '}
          A direct CloudWatch read (not an AVA endpoint — there is no route for it) found{' '}
          <strong className="font-semibold">24 decisions in 60 days, on exactly two days</strong>,
          both coinciding with AVA's own attach work. The gateway's{' '}
          <code className="text-[10px] bg-slate-100 px-1 py-0.5 rounded">authorizerType</code>{' '}
          is <strong className="font-semibold">NONE</strong>, so nothing authenticates a
          caller before the engine is consulted.
        </span>
      </div>
      <div className="flex items-start gap-2 text-[11px] text-slate-500">
        <Icon name="eye" className="w-3.5 h-3.5 mt-0.5 shrink-0 text-slate-400" />
        <span>
          <strong className="font-semibold text-slate-600">AVA is an observer, not the enforcer.</strong>{' '}
          AVA makes <strong className="font-semibold">zero</strong>{' '}
          <code className="text-[10px] bg-slate-100 px-1 py-0.5 rounded">IsAuthorized</code>{' '}
          calls anywhere in the repository. Every decision this engine has made was made by
          AWS inside the gateway. Nothing here is AVA enforcing AVA's traffic.
        </span>
      </div>
      <div className="flex items-start gap-2 text-[11px] text-slate-500">
        <Icon name="cube" className="w-3.5 h-3.5 mt-0.5 shrink-0 text-slate-400" />
        <span>
          Not the same service as the Verified Permissions panel above. They share the Cedar
          policy language and nothing else — neither panel's posture may be read onto the
          other.
        </span>
      </div>
    </div>
  );
}

function AgentCorePolicyEnginePanel() {
  const { loading, data, error, live, refetch } = useAgentCorePolicyEngines();

  // ── 1. In flight. `loading && !data`, never bare `loading`, so a refetch does not blank
  //       a populated panel back to skeletons. ──
  if (loading && !data) {
    return (
      <AgentCoreShell right={<PendingDataBadge />}>
        <div className="animate-pulse space-y-3">
          <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
            {[0, 1, 2, 3].map((i) => <div key={i} className="h-16 bg-slate-200 rounded-lg" />)}
          </div>
          <div className="h-16 bg-slate-200 rounded-lg" />
        </div>
      </AgentCoreShell>
    );
  }

  // ── 2. The read did not complete. NOT an empty estate. ──
  if (error || !data) {
    return (
      <AgentCoreShell right={<LiveDataBadge source="AgentCore policy engines" live={false} />}>
        <div className="flex items-start gap-3 p-4 rounded-lg bg-slate-50 border border-slate-200">
          <Icon name="exclamation-triangle" className="w-4 h-4 text-slate-400 mt-0.5 shrink-0" />
          <div className="text-xs text-slate-600 space-y-1">
            <p className="font-medium text-slate-700">The AgentCore policy engines could not be read.</p>
            <p className="text-slate-500">
              Nothing is known about the engine roster or its policies — this is an absent
              read, not an account without policy engines.
              {error ? <> Transport error: <span className="font-mono text-[10px]">{error}</span></> : null}
            </p>
          </div>
        </div>
      </AgentCoreShell>
    );
  }

  const engines = data.policy_engines ?? [];
  // `live` is read HERE, not just by the badge. An empty roster means two opposite things
  // depending on it, and the panel used to render only one of them. See `policyRosterState`.
  const rosterState = policyRosterState(data);
  // Response-level totals when the backend publishes them; otherwise re-derived from the
  // per-engine rows, which is the arm an older backend container lands on. Both paths keep
  // null for "unread" rather than collapsing to 0 — see agentCorePolicyEngineDerive.
  const tally = tallyEnforcement(engines);
  const totalPolicies = numOrNull(data.total_policies) ?? tally.policies;
  const totalEnforcing = numOrNull(data.total_enforcing_policies) ?? tally.enforcing;
  const totalLogOnly = tally.logOnly;
  const unread = numOrNull(data.engines_with_unread_policies)
    ?? (tally.engines - tally.enginesRead);
  // The backend may be older than this bundle: then there is no policy population at all,
  // only the engine roster. Said out loud rather than rendered as zero policies.
  const reportsPolicies = totalPolicies !== null || engines.some(e => e.policies_read === true);

  return (
    <AgentCoreShell
      right={
        <div className="flex items-center gap-1.5">
          <LiveDataBadge
            source={data.source}
            live={live}
            detail="AgentCore policy engines and their Cedar policies, with each policy's declared enforcement mode. Inventory only — no decisions."
          />
          <button
            type="button"
            onClick={refetch}
            className="p-1 text-slate-400 hover:text-slate-600 hover:bg-slate-100 rounded transition-colors"
            title="Re-read AgentCore policy engines"
          >
            <Icon name="arrow-path" className="w-3.5 h-3.5" />
          </button>
        </div>
      }
    >
      <LiveHeader
        live={live}
        label="Live · AgentCore policy engines"
        caption="GET /govern/agentcore/policy-engines · ListPolicyEngines + ListPolicySummaries"
      />

      {/* ── THE ROSTER COULD NOT BE READ. NOT an account without policy engines. ──
          SPLIT OUT 2026-11-20. This case used to fall into the measured-zero arm below and
          render, affirmatively, that `ListPolicyEngines` "answered and returned an empty
          roster" — on a read where it answered with an error. See `policyRosterState` for
          the two service lines that produce `live: False` with an empty list, and for why
          this is the sharpest instance of the defect class on this surface: the sentence
          was built to foreclose exactly the doubt that was warranted.

          The server's OWN note is rendered here, verbatim and first, because on the paged
          -list path it is `denial_note(...)` and carries the AWS error code — the only
          actionable text in the whole payload, and it was previously reachable only from
          the branch where engines EXIST. */}
      {rosterState === 'unread' ? (
        <div className="flex items-start gap-3 p-4 rounded-lg bg-amber-50 border border-amber-200">
          <Icon name="exclamation-triangle" className="w-4 h-4 text-amber-500 mt-0.5 shrink-0" />
          <div className="text-xs space-y-1">
            <p className="font-medium text-amber-900">
              The AgentCore policy engine roster could not be read.
            </p>
            {data.note && <p className="text-amber-800 font-mono text-[10px] break-words">{data.note}</p>}
            <p className="text-amber-800">
              This response reports{' '}
              <code className="text-[10px] bg-amber-100 px-1 py-0.5 rounded">live: false</code>{' '}
              with an empty engine list, which is a FAILED READ and not a measured zero. It
              is <strong className="font-semibold">not</strong> a finding that this account
              has no policy engine, and not a finding that nothing is enforced — nothing was
              looked at.
            </p>
          </div>
        </div>
      ) : rosterState === 'measured-empty' ? (
        <div className="flex items-start gap-3 p-4 rounded-lg bg-slate-50 border border-slate-200">
          <Icon name="check-badge" className="w-4 h-4 text-slate-400 mt-0.5 shrink-0" />
          <div className="text-xs text-slate-600 space-y-1">
            <p className="font-medium text-slate-700">No AgentCore policy engine exists in the governed region.</p>
            <p className="text-slate-500">
              <code className="text-[10px] bg-slate-100 px-1 py-0.5 rounded">ListPolicyEngines</code>{' '}
              answered and returned an empty roster, so this is a measured zero rather than a
              missing read.
            </p>
            {/* The note also renders on the MEASURED arm now. It was only ever rendered
                where engines exist, so a caveat about a genuinely empty roster was dropped
                too — the same "a note that reaches the payload and not the screen" defect,
                in its less dangerous direction. */}
            {data.note && <p className="text-slate-400 font-mono text-[10px] break-words">{data.note}</p>}
          </div>
        </div>
      ) : (
        <>
          {/* No emerald anywhere in this grid. "2 policies ACTIVE" is not good news or bad
              news — whether an ACTIVE deny policy is correct depends entirely on the policy,
              and colouring it would grade an inventory. Zero and unknown are slate. */}
          <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
            <MiniStatCard
              label="Policy engines"
              value={data.total.toLocaleString()}
              variant="default"
              title="AgentCore policy engines returned by ListPolicyEngines for the governed region."
              sub="governed region"
            />
            <MiniStatCard
              label="Policies"
              value={totalPolicies === null ? NOT_MEASURED : totalPolicies.toLocaleString()}
              variant="default"
              title={
                totalPolicies === null
                  ? 'ListPolicySummaries did not answer for any engine, or this backend does not report a policy population. Unknown — not zero.'
                  : 'Policies summed across the engines whose ListPolicySummaries read answered. A count of what EXISTS.'
              }
              sub={reportsPolicies ? 'ListPolicySummaries' : 'not reported by this backend'}
            />
            <MiniStatCard
              label="Mode ACTIVE"
              value={totalEnforcing === null ? NOT_MEASURED : totalEnforcing.toLocaleString()}
              variant="default"
              title="Policies at enforcementMode ACTIVE — capable of returning a deny to the caller. NOT a count of requests denied, evaluated, or even attempted."
              sub="capable of denying"
            />
            <MiniStatCard
              label="Mode LOG_ONLY"
              value={totalLogOnly === null ? NOT_MEASURED : totalLogOnly.toLocaleString()}
              variant="default"
              title="Policies at enforcementMode LOG_ONLY: the decision is recorded and the request proceeds. These deny nothing by design."
              sub="decision logged, request proceeds"
            />
          </div>

          {unread > 0 && (
            <div className="mt-3 flex items-start gap-2 rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-[11px] text-amber-800">
              <Icon name="exclamation-triangle" className="w-3.5 h-3.5 mt-0.5 shrink-0 text-amber-500" />
              <span>
                Policies were not read for <strong className="font-semibold">{unread}</strong> of{' '}
                <strong className="font-semibold">{engines.length}</strong> engine(s), so the
                policy totals above are <strong className="font-semibold">floors</strong>. Those
                engines report their policy counts as unknown, not as zero.
              </span>
            </div>
          )}

          {/* Engine roster. Status and enforcement are shown in SEPARATE columns because
              they are separate axes: a policy can be `status: ACTIVE` (the resource exists)
              and `enforcementMode: LOG_ONLY` (it denies nothing), and collapsing the two
              into one "active" word is how an inventory starts reading as a control. */}
          <div className="mt-4 overflow-x-auto">
            <table className="w-full text-xs">
              <thead>
                <tr className="text-left text-[10px] uppercase tracking-wide text-slate-400 border-b border-slate-200">
                  <th className="py-2 pr-3 font-medium">Engine</th>
                  <th className="py-2 pr-3 font-medium">Resource status</th>
                  <th className="py-2 pr-3 font-medium">Policies</th>
                  <th className="py-2 pr-3 font-medium">Enforcement modes</th>
                </tr>
              </thead>
              <tbody>
                {engines.map((e) => {
                  const read = e.policies_read === true;
                  const count = numOrNull(e.policy_count);
                  const enforcing = numOrNull(e.enforcing_policy_count);
                  const logOnly = numOrNull(e.log_only_policy_count);
                  const unknownMode = numOrNull(e.unknown_mode_policy_count);
                  return (
                    <tr key={e.policy_engine_id || e.name} className="border-b border-slate-100 last:border-0 align-top">
                      <td className="py-2 pr-3">
                        <div className="font-medium text-slate-800">{e.name}</div>
                        <div className="font-mono text-[10px] text-slate-400 break-all">{e.policy_engine_id}</div>
                      </td>
                      <td className="py-2 pr-3">
                        {/* Slate, not emerald. This is a lifecycle state, not a verdict. */}
                        <span className="inline-flex items-center px-1.5 py-0.5 rounded border text-[10px] font-semibold bg-slate-100 border-slate-200 text-slate-600">
                          {e.status}
                        </span>
                        <div className="text-[10px] text-slate-400 mt-1">resource lifecycle, not enforcement</div>
                      </td>
                      <td className="py-2 pr-3 text-slate-700">
                        {count === null ? (
                          <span
                            className="text-slate-400 cursor-help"
                            title="ListPolicySummaries was not reached or was refused for this engine. Unknown — not zero, which would say the engine holds no policies."
                          >
                            {NOT_MEASURED} unknown
                          </span>
                        ) : (
                          <>
                            {e.policies_truncated === true ? '≥' : ''}{count}
                            {e.policies_truncated === true && (
                              <span className="ml-1 text-[10px] text-amber-700">(floor)</span>
                            )}
                          </>
                        )}
                      </td>
                      <td className="py-2 pr-3">
                        {!read ? (
                          <span className="text-slate-400">{NOT_MEASURED} unread</span>
                        ) : (
                          <div className="space-y-0.5 text-[11px]">
                            <div className="text-slate-700">
                              <span className="font-semibold">{enforcing ?? NOT_MEASURED}</span> ACTIVE
                              <span className="text-slate-400"> · can return a deny</span>
                            </div>
                            <div className="text-slate-700">
                              <span className="font-semibold">{logOnly ?? NOT_MEASURED}</span> LOG_ONLY
                              <span className="text-slate-400"> · denies nothing</span>
                            </div>
                            {unknownMode !== null && unknownMode > 0 && (
                              <div
                                className="text-slate-500 cursor-help"
                                title="AWS did not report an enforcementMode for these policies. Held out of both sides of the split rather than folded into either."
                              >
                                <span className="font-semibold">{unknownMode}</span> mode not reported
                              </div>
                            )}
                          </div>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>

          {data.note && (
            <div className="mt-3 text-[11px] text-slate-500 font-mono opacity-80 break-words">
              Server note: {data.note}
            </div>
          )}
        </>
      )}

      <AgentCoreNonEnforcementCaveats />
    </AgentCoreShell>
  );
}

export default function PolicyAsCode() {
  const [selectedEngine, setSelectedEngine] = useState<string | 'all'>('all');
  const [selectedPolicy, setSelectedPolicy] = useState<PolicyRule | null>(null);
  const [activeTab, setActiveTab] = useState<'policies' | 'executions' | 'integration'>('policies');

  const filteredPolicies = selectedEngine === 'all'
    ? MOCK_POLICIES
    : MOCK_POLICIES.filter(p => p.engine === selectedEngine);

  const stats = {
    total: MOCK_POLICIES.length,
    active: MOCK_POLICIES.filter(p => p.status === 'active').length,
    violations: MOCK_POLICIES.reduce((sum, p) => sum + p.violations, 0),
    hardMandatory: MOCK_POLICIES.filter(p => p.severity === 'hard-mandatory').length,
  };

  return (
    <div className="space-y-6">

      {/* Header */}
      <div className="flex items-center justify-between">
        <div>
          <div className="flex items-center gap-2">
            <h2 className="text-lg font-semibold text-slate-900">Policy as Code</h2>
          </div>
          <p className="text-sm text-slate-500">
            Policy engines this platform can describe. One of the five — AWS Cedar — is read
            from AWS; the other four are reference designs with no backend in this build, and
            each is labelled individually.
          </p>
        </div>
        <button
          type="button"
          disabled
          title="Planned — authoring new policies is not available in this build"
          className="px-4 py-2 bg-slate-100 text-slate-400 text-sm font-medium rounded-lg cursor-not-allowed flex items-center gap-2"
        >
          <Icon name="plus" className="w-4 h-4" />
          New Policy
          <span className="text-[10px] px-1.5 py-0.5 rounded bg-slate-200 text-slate-500 font-medium">Planned</span>
        </button>
      </div>

      {/* Stats — the SEEDED set only.
          These four tiles sum MOCK_POLICIES, which no longer contains any Cedar entry. They
          are scoped and badged as the reference-design set so the real Cedar counts in the
          panel below can never be read as part of the same total: 15 seeded designs and 49
          real Verified Permissions policies are different populations and must not add up.
          "Active" and "Total Violations" are attributes of the seeded fixtures, not
          measurements — which is exactly why they stay behind a Demo badge. */}
      <div>
        <div className="flex items-center gap-2 mb-2">
          <h3 className="text-xs font-semibold text-slate-700 uppercase tracking-wide">Reference policy designs</h3>
          <MockDataBadge integration="No backend for Sentinel / OPA / Checkov / AVA Native in this build — these are seeded designs" />
          <span className="text-[10px] text-slate-400">Sentinel &middot; OPA &middot; Checkov &middot; AVA Native &mdash; excludes Cedar</span>
        </div>
        <div className="grid grid-cols-2 md:grid-cols-4 gap-4">
          <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 shadow-sm p-4">
            <div className="text-2xl font-bold text-slate-900">{stats.total}</div>
            <div className="text-xs text-slate-500">Seeded policy designs</div>
          </div>
          <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 shadow-sm p-4">
            {/* Slate, not emerald. "Active" is a field on a fixture, not an observed state
                of a running engine, so it must not be coloured as a healthy measurement. */}
            <div className="text-2xl font-bold text-slate-900">{stats.active}</div>
            <div className="text-xs text-slate-500">Marked active in the fixture</div>
          </div>
          <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 shadow-sm p-4">
            <div className="text-2xl font-bold text-slate-900">{stats.violations}</div>
            <div className="text-xs text-slate-500">Illustrative violations</div>
          </div>
          <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 shadow-sm p-4">
            <div className="text-2xl font-bold text-slate-900">{stats.hardMandatory}</div>
            <div className="text-xs text-slate-500">Hard mandatory (design intent)</div>
          </div>
        </div>
      </div>

      {/* Engine Filters — each pill carries its own provenance marker, so the one engine
          with an AWS read is distinguishable from the four without one at a glance rather
          than by reading the list underneath. */}
      <div>
        <div className="flex flex-wrap gap-2">
          <button
            onClick={() => setSelectedEngine('all')}
            className={`px-3 py-1.5 rounded-lg text-sm font-medium transition-all ${
              selectedEngine === 'all'
                ? 'bg-slate-900 text-white'
                : 'bg-white border border-slate-200 text-slate-600 hover:bg-slate-50'
            }`}
          >
            All Engines
          </button>
          {POLICY_ENGINES.map(engine => {
            const isLiveEngine = engine.id === LIVE_ENGINE_ID;
            const selected = selectedEngine === engine.id;
            return (
              <button
                key={engine.id}
                onClick={() => setSelectedEngine(engine.id)}
                title={
                  engine.backing
                    ? `${engine.description} — read from AWS via ${engine.backing}.`
                    : `${engine.description} — reference design only. Nothing in this build reads a ${engine.name} engine, so its policies below are illustrative.`
                }
                className={`px-3 py-1.5 rounded-lg text-sm font-medium transition-all flex items-center gap-1.5 ${
                  selected
                    ? 'text-white'
                    : 'bg-white border border-slate-200 text-slate-600 hover:bg-slate-50'
                }`}
                style={selected ? { backgroundColor: engine.color } : {}}
              >
                <Icon name={engine.icon} className="w-4 h-4" />
                {engine.name}
                <span
                  className={`text-[9px] px-1 py-0.5 rounded font-semibold ${
                    selected
                      ? 'bg-white/25 text-white'
                      : isLiveEngine
                        ? 'bg-emerald-50 text-emerald-600 border border-emerald-200'
                        : 'bg-amber-50 text-amber-600 border border-dashed border-amber-300'
                  }`}
                >
                  {isLiveEngine ? 'AWS' : 'Demo'}
                </span>
              </button>
            );
          })}
        </div>
        <p className="mt-2 text-[11px] text-slate-500">
          AWS Cedar reads this account's Amazon Verified Permissions policy stores.
          HashiCorp Sentinel, Open Policy Agent, Checkov and AVA Native have no engine, no
          evaluation endpoint and no stored policies in this build &mdash; their entries are
          design references, which is why they are badged separately rather than sharing a
          page-level status.
        </p>
      </div>

      {/* Tabs */}
      <div role="tablist" aria-label="Policy as code tabs" className="flex gap-1 p-1 bg-slate-100/80 rounded-xl w-fit">
        {(['policies', 'executions', 'integration'] as const).map(tab => (
          <button
            key={tab}
            role="tab"
            aria-selected={activeTab === tab}
            onClick={() => setActiveTab(tab)}
            className={`px-4 py-2 rounded-lg text-sm font-medium transition-all capitalize ${
              activeTab === tab
                ? 'bg-white text-slate-900 shadow-sm'
                : 'text-slate-600 hover:text-slate-900'
            }`}
          >
            {tab}
          </button>
        ))}
      </div>

      {activeTab === 'policies' && (
        <div className="space-y-6">
        {/* AWS Cedar — the live engine. Rendered above the seeded list, and the ONLY thing
            rendered when the Cedar filter is selected: there are no seeded Cedar policies
            to fall back to, by design. */}
        {(selectedEngine === 'all' || selectedEngine === LIVE_ENGINE_ID) && <CedarPolicyStorePanel />}

        {/* The SECOND Cedar surface, and a different AWS service. Rendered under the same
            filter because a reader who selects "Cedar" is asking about Cedar in this
            account and both of these are it — but as its own card with its own badge and
            its own caveats, never merged into the panel above. See
            AgentCorePolicyEnginePanel's own comment block. */}
        {(selectedEngine === 'all' || selectedEngine === LIVE_ENGINE_ID) && <AgentCorePolicyEnginePanel />}

        {selectedEngine === LIVE_ENGINE_ID ? (
          <p className="text-[11px] text-slate-500 flex items-start gap-1.5">
            <Icon name="information-circle" className="w-3.5 h-3.5 mt-0.5 shrink-0 text-slate-400" />
            <span>
              There is no seeded Cedar policy list. Cedar is the one engine AVA can read, so
              its entry is the real store above rather than hand-written policy text.
            </span>
          </p>
        ) : (
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
          {/* Policy List — seeded reference designs for the four engines with no backend. */}
          <div className="space-y-3">
            <div className="flex items-center gap-2">
              <h3 className="text-xs font-semibold text-slate-700 uppercase tracking-wide">
                {selectedEngine === 'all'
                  ? 'Reference designs · Sentinel, OPA, Checkov, AVA Native'
                  : `Reference designs · ${POLICY_ENGINES.find(e => e.id === selectedEngine)?.name ?? selectedEngine}`}
              </h3>
              <MockDataBadge integration="No policy-evaluation endpoint exists for these engines in this build" />
            </div>
            {filteredPolicies.length === 0 && (
              <p className="text-xs text-slate-500 p-3 rounded-lg bg-slate-50 border border-slate-200">
                No seeded designs for this engine.
              </p>
            )}
            {filteredPolicies.map(policy => {
              const engine = POLICY_ENGINES.find(e => e.id === policy.engine);
              const severity = SEVERITY_STYLES[policy.severity];
              return (
                <button
                  key={policy.id}
                  onClick={() => setSelectedPolicy(policy)}
                  className={`w-full text-left p-4 bg-white/80 backdrop-blur-sm rounded-xl border transition-all ${
                    selectedPolicy?.id === policy.id
                      ? 'border-indigo-300 ring-2 ring-indigo-100'
                      : 'border-slate-200/60 hover:border-slate-300'
                  }`}
                >
                  <div className="flex items-start justify-between mb-2">
                    <div className="flex items-center gap-2">
                      {engine && <Icon name={engine.icon} className="w-4 h-4 text-slate-500" />}
                      <span className="font-medium text-slate-900">{policy.name}</span>
                    </div>
                    <span
                      className="text-[10px] px-2 py-0.5 rounded-full font-medium"
                      style={{ backgroundColor: severity.bg, color: severity.text }}
                    >
                      {severity.label}
                    </span>
                  </div>
                  <p className="text-sm text-slate-500 mb-3">{policy.description}</p>
                  <div className="flex items-center gap-3 text-xs">
                    {/* Slate, never emerald. `status` is a field on a seeded fixture; no
                        engine was queried, so colouring it green would read as a measured
                        healthy state for a policy nothing evaluates. */}
                    <span
                      className="px-2 py-0.5 rounded bg-slate-100 text-slate-600"
                      title="Design status recorded in the fixture. Nothing in this build queries a running engine for this policy's state."
                    >
                      {policy.status}
                    </span>
                    {policy.violations > 0 && (
                      <span className="text-slate-500" title="Illustrative violation count from the seeded design. Not a measurement.">
                        {policy.violations} illustrative violations
                      </span>
                    )}
                    {policy.lastTriggered && (
                      <span className="text-slate-400">Last: {policy.lastTriggered}</span>
                    )}
                  </div>
                </button>
              );
            })}
          </div>

          {/* Policy Detail / Code View — a reference design, always. The live Cedar engine
              has no entry here; its real store is the panel above. */}
          {selectedPolicy && (
            <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 shadow-sm overflow-hidden">
              <div className="p-4 border-b border-slate-200/60">
                <div className="flex items-center justify-between mb-2">
                  <div className="flex items-center gap-2">
                    <h3 className="font-semibold text-slate-900">{selectedPolicy.name}</h3>
                    <MockDataBadge integration="Reference policy design — this source is not deployed to any engine" />
                  </div>
                  <span
                    className="text-xs px-2 py-1 rounded-full font-medium"
                    style={{
                      backgroundColor: POLICY_ENGINES.find(e => e.id === selectedPolicy.engine)?.color + '20',
                      color: POLICY_ENGINES.find(e => e.id === selectedPolicy.engine)?.color,
                    }}
                  >
                    {POLICY_ENGINES.find(e => e.id === selectedPolicy.engine)?.name}
                  </span>
                </div>
                <p className="text-sm text-slate-500">{selectedPolicy.description}</p>
              </div>
              <div className="p-4 bg-slate-900 overflow-auto max-h-[400px]">
                <pre className="text-sm text-slate-300 font-mono whitespace-pre-wrap">
                  {selectedPolicy.code}
                </pre>
              </div>
              <div className="p-4 border-t border-slate-200/60 flex justify-end items-center gap-2">
                <button
                  type="button"
                  disabled
                  title="Demo — policy editing is not available in this build"
                  className="px-3 py-1.5 text-sm font-medium text-slate-400 cursor-not-allowed flex items-center gap-1.5"
                >
                  Edit Policy
                  <span className="text-[10px] px-1.5 py-0.5 rounded bg-slate-200 text-slate-500 font-medium">Demo</span>
                </button>
                <button
                  type="button"
                  disabled
                  title="Demo — policy testing is not wired to an engine in this build"
                  className="px-3 py-1.5 text-sm font-medium bg-slate-100 text-slate-400 rounded-lg cursor-not-allowed flex items-center gap-1.5"
                >
                  Test Policy
                  <span className="text-[10px] px-1.5 py-0.5 rounded bg-slate-200 text-slate-500 font-medium">Demo</span>
                </button>
              </div>
            </div>
          )}
        </div>
        )}
        </div>
      )}

      {activeTab === 'executions' && (
        <div className="space-y-3">
        {/* Every row below is a seeded evaluation of a seeded policy. There is no Cedar row:
            the live engine reports a policy population and no decisions at all, so an
            execution record for it would be fabricated evidence that a control fired. */}
        <div className="flex items-center gap-2">
          <h3 className="text-xs font-semibold text-slate-700 uppercase tracking-wide">Illustrative evaluations</h3>
          <MockDataBadge integration="No policy-evaluation endpoint exists in this build — POST /policy/evaluate is a design in the Integration tab" />
          <span className="text-[10px] text-slate-400">reference-design engines only &mdash; Cedar reports no decisions</span>
        </div>
        <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 shadow-sm overflow-hidden">
          <div className="overflow-x-auto">
            <table className="w-full">
              <thead>
                <tr className="bg-slate-50/80">
                  <th scope="col" className="px-4 py-3 text-left text-xs font-semibold text-slate-500 uppercase tracking-wide">Result</th>
                  <th scope="col" className="px-4 py-3 text-left text-xs font-semibold text-slate-500 uppercase tracking-wide">Policy</th>
                  <th scope="col" className="px-4 py-3 text-left text-xs font-semibold text-slate-500 uppercase tracking-wide">Agent</th>
                  <th scope="col" className="px-4 py-3 text-left text-xs font-semibold text-slate-500 uppercase tracking-wide">Details</th>
                  <th scope="col" className="px-4 py-3 text-left text-xs font-semibold text-slate-500 uppercase tracking-wide">Timestamp</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {MOCK_EXECUTIONS.map(exec => {
                  const result = RESULT_STYLES[exec.result];
                  return (
                    <tr key={exec.id} className="hover:bg-slate-50/50">
                      <td className="px-4 py-3">
                        <span
                          className="inline-flex items-center gap-1 px-2 py-1 rounded-full text-xs font-medium"
                          style={{ backgroundColor: result.bg, color: result.text }}
                        >
                          <Icon name={result.icon} className="w-3.5 h-3.5" strokeWidth={2.5} /> {exec.result.toUpperCase()}
                        </span>
                      </td>
                      <td className="px-4 py-3">
                        <span className="text-sm font-medium text-slate-900">{exec.policyName}</span>
                      </td>
                      <td className="px-4 py-3">
                        <span className="text-sm text-slate-600">{exec.agentName}</span>
                      </td>
                      <td className="px-4 py-3">
                        <div className="text-sm text-slate-600 max-w-xs truncate">{exec.details}</div>
                        {exec.remediation && (
                          <div className="text-xs text-indigo-600 mt-0.5">{exec.remediation}</div>
                        )}
                      </td>
                      <td className="px-4 py-3">
                        <span className="text-xs text-slate-400">
                          {new Date(exec.timestamp).toLocaleString()}
                        </span>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </div>
        </div>
      )}

      {activeTab === 'integration' && (
        <div className="space-y-6">
          {/* CI/CD Integration Guide */}
          <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 shadow-sm p-6">
            <div className="flex items-center gap-2 mb-4">
              <h3 className="font-semibold text-slate-900">CI/CD Pipeline Integration</h3>
              <MockDataBadge integration="Proposed design — ava-platform/policy-action and POST /api/v1/policy/evaluate do not exist in this build" />
            </div>
            <p className="text-sm text-slate-600 mb-4">
              A proposed design for integrating AVA policy checks into a deployment pipeline.
              The action and the evaluate endpoint below are not implemented &mdash; no policy
              gate runs in any pipeline today.
            </p>

            <div className="grid grid-cols-1 md:grid-cols-3 gap-4 mb-6">
              <div className="p-4 bg-slate-50 rounded-lg">
                <Icon name="arrow-path" className="w-6 h-6 text-slate-700 mb-2" />
                <div className="font-medium text-slate-900 mb-1">GitHub Actions</div>
                <div className="text-xs text-slate-500">Pre-deployment checks via ava-policy-action</div>
              </div>
              <div className="p-4 bg-slate-50 rounded-lg">
                <Icon name="rocket-launch" className="w-6 h-6 text-slate-700 mb-2" />
                <div className="font-medium text-slate-900 mb-1">GitLab CI</div>
                <div className="text-xs text-slate-500">Policy stage in .gitlab-ci.yml</div>
              </div>
              <div className="p-4 bg-slate-50 rounded-lg">
                <Icon name="bolt" className="w-6 h-6 text-slate-700 mb-2" />
                <div className="font-medium text-slate-900 mb-1">Terraform Cloud</div>
                <div className="text-xs text-slate-500">Sentinel policy sets integration</div>
              </div>
            </div>

            <div className="bg-slate-900 rounded-lg p-4 overflow-auto">
              <div className="text-xs text-slate-400 mb-2"># GitHub Actions Example</div>
              <pre className="text-sm text-emerald-400 font-mono">{`name: Agent Deployment
on: [push]

jobs:
  policy-check:
    runs-on: ubuntu-latest
    steps:
      - uses: ava-platform/policy-action@v1
        with:
          ava-endpoint: \${{ secrets.AVA_API_URL }}
          agent-manifest: ./agent.yaml
          fail-on: hard-mandatory

  deploy:
    needs: policy-check
    runs-on: ubuntu-latest
    steps:
      - run: aws bedrock create-agent ...`}</pre>
            </div>
          </div>

          {/* API Reference */}
          <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 p-6">
            <h3 className="font-semibold text-slate-900 mb-4">Policy Check API</h3>
            <div className="bg-slate-900 rounded-lg p-4 overflow-auto">
              <pre className="text-sm text-slate-300 font-mono">{`POST /api/v1/policy/evaluate

{
  "agent_id": "agent-001",
  "agent_manifest": {
    "name": "Customer Service Agent",
    "autonomy_level": "semi-autonomous",
    "tools": [...],
    "data_access": [...]
  },
  "deployment_target": "production"
}

Response:
{
  "overall_result": "pass",
  "policies_evaluated": 15,
  "results": [
    { "policy": "pol-001", "result": "pass", "details": "Risk score 45 <= 70" },
    { "policy": "pol-002", "result": "pass", "details": "Not fully autonomous" },
    ...
  ],
  "blocking_violations": 0,
  "advisory_violations": 0
}`}</pre>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
