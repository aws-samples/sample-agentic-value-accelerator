# Govern Compliance Agent Use Case

## Overview

The Govern Compliance Agent audits the AVA platform's own governance posture from inside
AgentCore: it checks deployed agents for guardrail and policy coverage, scans GuardDuty and
Security Hub for findings on AI workloads, looks for model and configuration drift, and plans
remediation behind approval gates.

It is structurally unlike the other use cases in this directory. It has no sample data and no
S3 retriever; its agents call the control plane's own `Govern*` services through purpose-built
tools, several of which can write. It also ships its own `test_local.py` and
`invoke_agentcore.py` instead of a `scripts/use_cases/<name>/test/test_agentcore.sh`, and it
is not listed in `docs/use_cases/use_case_registry.md`.

Read the "Framework divergence" and "Not Implemented" sections before relying on any output
from this agent. The two framework arms expose incompatible request and response models, and
a substantial amount of the advertised behaviour is placeholder.

## Architecture

```mermaid
graph TB
    Request[Audit Request] --> Audit[Audit Phase]
    Audit --> Policy[Policy Auditor]
    Audit --> Security[Security Scanner]
    Audit --> Drift[Drift Detector]
    Policy --> Gate{include_remediation<br/>and issues found}
    Security --> Gate
    Drift --> Gate
    Gate -->|yes| Planner[Remediation Planner]
    Gate -->|no| Synth[Synthesize]
    Planner --> Synth
    Synth --> Response[Compliance Audit Response]
```

Two framework implementations live under `src/`, selected by `AGENT_FRAMEWORK`
(`langchain_langgraph` default, `strands` alternative). Both expose
`run_compliance_audit(request)`, but unlike every other use case here, the two arms do
**not** share a model shape. See Framework divergence.

The tool layers also differ in kind, not just in wiring. The LangGraph arm has five tool
modules (`agentcore_tools`, `security_tools`, `enforcement_tools`, `guardrail_tools`,
`control_plane_tools`) exposing thirteen tools. The Strands arm has one module
(`govern_tools`) exposing nine.

## Agents

### Policy Auditor

Checks deployed agents against governance policy. Flags an agent without a guardrail as
CRITICAL, autonomy L3+ without explicit approval as HIGH, and missing enforcement policies
for high-risk agents as MEDIUM.

LangGraph tools: `list_agents_tool`, `get_agent_posture_tool`, `list_guardrails_tool`,
`list_policies_tool`, `evaluate_enforcement_tool`.
Strands tools: `list_agents_tool`, `list_guardrails_tool`, `evaluate_enforcement_tool`.

### Security Scanner

Scans AWS security posture for AI workloads and correlates findings with deployed agents.
Looks for prompt injection, data exfiltration, unauthorized model access, credential
compromise and model abuse patterns.

LangGraph tools: `get_guardduty_findings_tool`, `get_security_hub_inventory_tool`,
`list_agents_tool`, `get_agent_metrics_tool`.
Strands tools: `list_guardduty_findings_tool`, `list_securityhub_findings_tool`.

### Drift Detector

Intended to monitor model revalidation schedules, performance drift, provenance integrity and
privacy configuration drift.

LangGraph tools: `list_agents_tool`, `get_agent_metrics_tool`, `list_guardrails_tool`,
`get_guardrail_tool`. It has no model inventory tool, and its own input prompt says so
explicitly: "Note: In a full implementation, this would also check: Model revalidation dates
against policy, Differential privacy settings against baselines, Eval score trends over
time." On this arm the agent can only reason about CloudWatch metrics and guardrail
telemetry.

Strands tools: `list_models_tool` and nothing else — and that tool cannot run. See Not
Implemented.

### Remediation Planner

Plans actions against the violations handed to it and, when authorized, executes them.
Declared approval model:

| Action | Risk | Approval |
|--------|------|----------|
| Assign existing guardrail (L2 or below) | Medium | Auto |
| Update autonomy tier downward | Medium | Auto |
| Trigger model revalidation | Low | Auto |
| Create enforcement policy | High | Human required |
| Increase autonomy tier | High | Human required |
| Pause agent runtime | Critical | Human required |

This ladder is **prose in the system prompt**, not enforced code. Nothing in the orchestrator
inspects a proposed action against it, and nothing checks an agent's tier before permitting an
action. The gate that does exist is the `dry_run` default on each write tool.

LangGraph tools: `list_guardrails_tool`, `get_guardrail_tool`, `evaluate_enforcement_tool`,
`create_policy_tool`, `update_agent_guardrail_tool`, `pause_agent_runtime_tool`,
`trigger_revalidation_tool`.
Strands tools: `assign_guardrail_tool`, `create_policy_tool`, `update_autonomy_tool`.

## Framework divergence

The two arms are not interchangeable. A client written against one will not read the other's
response.

| | `langchain_langgraph` (default) | `strands` |
|---|---|---|
| `scope` type | plain `str` | `AuditScope` enum |
| Agent filter field | `agent_ids` | `target_agents` |
| `dry_run` default | `False` | `True` |
| Timestamps | `started_at` / `completed_at` | `timestamp` |
| Violation counts | `violations_found`, `critical_count`, `high_count`, `medium_count`, `low_count` | `findings_by_severity` dict |
| Remediation field | `remediation_plan`, `actions_taken`, `actions_pending_approval` | `remediations` |
| Honesty triple | `live`, `sources`, `note` | absent |
| `models_scanned` | absent | present |
| `raw_analysis` | absent | present |

The use-case README documents the **Strands** shape (`target_agents`, `dry_run` default
`True`, `timestamp`, `remediations`, `models_scanned`, `findings_by_severity`,
`raw_analysis`) while the code default is `langchain_langgraph`. The README's Request and
Response tables therefore do not describe the default deployment.

## Deployment

```bash
USE_CASE_ID=govern_compliance_agent ./scripts/deploy/full/deploy_agentcore.sh
```

Environment variables read at runtime:

- `AWS_REGION` — default `us-east-1`
- `GOVERN_TABLE_NAME` — default `ava-govern-dev`
- `AGENT_FRAMEWORK` — `langchain_langgraph` (default) or `strands`

## Testing

There is no `scripts/use_cases/govern_compliance_agent/test/test_agentcore.sh`; this is the
only use case in the directory without one. Two scripts ship in the use-case directory
instead.

```bash
# Local, against the LangGraph arm (needs the control plane services importable)
cd applications/fsi_foundry
python -m use_cases.govern_compliance_agent.test_local

# List AgentCore runtimes
python use_cases/govern_compliance_agent/invoke_agentcore.py --list-runtimes

# Invoke a deployed runtime
python use_cases/govern_compliance_agent/invoke_agentcore.py --runtime-arn <arn> --scope all
```

`test_local.py`'s `main()` runs only the individual tool checks and the Policy Auditor. The
Security Scanner test and the full-orchestrator test are present but commented out, so a
clean run of this script does not exercise `run_compliance_audit` at all.

## API Reference

The request and response below are the **LangGraph** (default) shape. For the Strands shape,
see Framework divergence.

### Request

`ComplianceAuditRequest`

```json
{
  "scope": "all",
  "agent_ids": null,
  "include_remediation": true,
  "auto_remediate": false,
  "dry_run": false
}
```

`scope` accepts `all`, `agents`, `security`, `drift`, `privacy`. It is an unvalidated `str`
on this arm, so an unrecognized value is accepted and silently runs no audit agents.

### Response

`ComplianceAuditResponse`

```json
{
  "audit_id": "a1b2c3d4",
  "scope": "all",
  "started_at": "2026-03-25T00:00:00Z",
  "completed_at": "2026-03-25T00:00:00Z",
  "agents_scanned": 0,
  "violations_found": 3,
  "critical_count": 1,
  "high_count": 2,
  "medium_count": 0,
  "low_count": 0,
  "violations": [],
  "remediation_plan": null,
  "actions_taken": [],
  "actions_pending_approval": [],
  "summary": "One agent is missing guardrail coverage...",
  "recommendations": ["Assign guardrail to runtime X"],
  "live": true,
  "sources": ["policy_auditor", "security_scanner", "drift_detector"],
  "note": null
}
```

The `violations: []`, `remediation_plan: null`, `actions_taken: []`,
`actions_pending_approval: []` and `agents_scanned: 0` values above are not an abbreviated
example. Those five fields are never assigned on this arm; they always return the values
shown. The severity counts are the synthesis LLM's own self-reported tallies, so
`violations_found: 3` against `violations: []` is the normal response, not a contradiction to
be debugged.

## Not Implemented

This is the longest such section in this directory, and the items are load-bearing. An
operator reading a response from this agent needs all of them.

### Response fields that are never populated (LangGraph arm)

- **`violations` is always `[]`.** `Violation`, `ViolationSeverity` and `ViolationCategory`
  are imported into `langchain_langgraph/orchestrator.py` and never constructed. Only the
  Strands arm builds `Violation` objects.
- **`remediation_plan` is always `null`**, and `actions_taken` /
  `actions_pending_approval` are always `[]`. The `RemediationPlan` and `RemediationAction`
  models exist and are never instantiated on this arm. The Remediation Planner's output is
  not returned in any field — it reaches the synthesis prompt and is then dropped.
- **`agents_scanned` is always `0`.** Never assigned.
- **`live: true` is hardcoded**, and `sources` is a hardcoded three-element literal. Neither
  reflects what actually happened: a `scope="security"` audit runs only the Security Scanner
  yet still reports all three sources, and `live` stays `true` even when every underlying AWS
  read failed. This conflicts with the platform convention that `live` / `source` / `note`
  are a measured honesty triple. The tools underneath are careful about this (see below); the
  orchestrator discards their verdict.

### Request fields that are accepted and ignored

- **`agent_ids` (LangGraph) and `target_agents` (Strands) are never read.** Both are declared
  on the request model and referenced nowhere else. A targeted audit is not possible; every
  invocation audits everything the tools return.
- **`dry_run` is never read by the LangGraph orchestrator.** It appears only as interpolated
  prose inside the Remediation Planner's input text ("PLANNING MODE: dry_run=True for all
  actions"), which the model may or may not honour when it chooses tool arguments. The actual
  protection is each write tool's own `dry_run: bool = True` default parameter. The Strands
  arm does thread `request.dry_run` through to `plan_remediation`, but it too arrives as
  prose.

### Scopes that do nothing

- **`scope="privacy"` runs no audit agents on the LangGraph arm.** The scope guards are
  `("all", "agents", "policy")`, `("all", "security")` and `("all", "drift")`; `"privacy"`
  matches none, so the task list is empty, `asyncio.gather()` is called on nothing, and all
  three result fields stay `None`. The audit returns a summary synthesized from no data.
  `privacy` is nonetheless offered in the config `default_scope` comment, the
  `ViolationCategory` enum, and as an `invoke_agentcore.py --scope` choice.
- **`scope="privacy"` on the Strands arm silently runs the Policy Auditor** instead, via the
  `else` branch. There is no privacy check in either arm.

### Violation detection is substring matching, not detection

- **LangGraph.** `_remediation_phase_node` tests `"missing guardrail" in analysis.lower()`,
  `"critical" in analysis.lower()` and `"overdue" in analysis.lower()` against the agents'
  free-text output, and on a hit appends a violation whose `resource_id` is the literal string
  `"detected-in-policy-audit"`, `"detected-in-security-scan"` or
  `"detected-in-drift-detection"`. No resource is identified. The code comment says so:
  "Simple extraction - in production would be more structured".
- **The remediation gate is keyword matching on a JSON dump.** `_should_remediate` searches
  the serialized agent results for any of `violation`, `critical`, `missing`, `overdue`,
  `finding`, `error`. Because an agent failure is stored as `{"agent": name, "error": str(e)}`,
  a crashed audit agent reliably triggers the remediation phase.
- **Strands.** `_extract_violations` tests for `"violation"` or `"finding"` in the prose and
  appends `analysis[:500]` — a 500-character prefix of the agent's narrative — as the
  "violation". Downstream, every `Violation` built from the synthesis is hardcoded to
  `violation_type=ViolationType.POLICY_VIOLATION` regardless of which agent found it, so the
  six other `ViolationType` members are unreachable.
- **Strands `agents_scanned` and `models_scanned` are read from synthesis keys that are not in
  the synthesis schema.** The schema requests `summary`, `compliance_score`, `violations`,
  `remediations`; the code then reads `structured.get("agents_scanned", 0)` and
  `structured.get("models_scanned", 0)`. Both are therefore `0` unless the model volunteers
  those keys unprompted.

### Tools that cannot run (Strands arm)

Three of the nine Strands tools raise before reaching their `try` block, so the tool's own
error handling never sees it.

- **`list_models_tool` imports a module that does not exist.** It does
  `from services.govern_model_inventory_service import GovernModelInventoryService`;
  there is no `govern_model_inventory_service.py` anywhere in the repository. The import sits
  in the function body but outside the `try`, so the tool loads, registers and advertises
  itself, then raises `ModuleNotFoundError` on first call. `govern_tools.py` already carries a
  comment describing exactly this failure mode from a previous occurrence. **This is the Drift
  Detector's only tool**, so the Strands Drift Detector has no working data source at all.
- **`GovernAgentCoreService` is constructed with an argument it does not accept.**
  `list_agents_tool`, `assign_guardrail_tool` and `update_autonomy_tool` all call
  `GovernAgentCoreService(region=region, table_name=_get_table_name())`, but that class's
  `__init__` signature is `(self, region: str = "us-east-1")`. Each construction is outside
  the `try`, so a `TypeError` propagates. The LangGraph equivalent passes only `region` and is
  correct.
- **Three service methods do not exist.** `svc.discover_agents()` (`list_agents_tool`),
  `svc.assign_guardrail()` (`assign_guardrail_tool`) and `svc.update_autonomy_tier()`
  (`update_autonomy_tool`) are not defined on `GovernAgentCoreService`. The method that does
  exist is `get_agents()`, which the LangGraph tool uses. In practice the `TypeError` above
  fires first, so these are latent rather than observed.

Net effect: on the Strands arm the Policy Auditor loses agent discovery, the Drift Detector
loses everything, and the Remediation Planner's guardrail and autonomy write paths cannot
execute even when authorized. Only the GuardDuty, Security Hub, enforcement-evaluation and
policy-creation tools are functional.

### Write tools that do not write (LangGraph arm)

- **`trigger_revalidation_tool` executes nothing.** With `dry_run=False` it makes no AWS call
  and no database write; it returns `"success": true` with a `revalidation_id` composed as
  `f"reval-{model_id[:8]}-{priority}"` and a `next_steps` list describing what would happen.
  The code comment above the return reads "In production, this would: 1. Create a revalidation
  request in the governance database 2. Trigger the revalidation workflow...". A caller cannot
  distinguish this from a real revalidation by the payload.
- **`pause_agent_runtime_tool` is a placeholder by its own admission.** With `dry_run=False`
  it calls `update_agent_runtime(agentRuntimeId=..., status="PAUSED")` on
  `bedrock-agentcore-control`, directly under the comment "Note: The actual API call depends on
  the AgentCore API shape / This is a placeholder - adjust based on actual AWS API". A
  parameter-validation failure is a `BotoCoreError` subclass and is caught by the handler, so
  the failure surfaces as `"success": false` with an error string rather than an exception.
- **`create_policy_tool` on the LangGraph arm has no `dry_run` parameter.** Every other write
  tool in both arms defaults to `dry_run=True`; this one writes a live enforcement policy the
  moment the model calls it, and returns `"note": "Policy created and active. Agents are now
  subject to this enforcement rule."` The README classifies policy creation as "Human
  Required", and nothing in the code enforces that. The Strands `create_policy_tool` does have
  the `dry_run=True` guard.

### Configuration that is not applied

- **The settings classes are inert.** `GovernComplianceSettings` and
  `get_govern_compliance_settings()` are defined in both arms and never called anywhere in the
  repository. Every threshold the README presents as a config value —
  `revalidation_warning_days=30`, `revalidation_critical_days=90`, `error_rate_warning=0.01`,
  `error_rate_critical=0.05` — is therefore inert. The same numbers do appear as prose inside
  the Drift Detector's prompt, so the model is told about them; no code compares anything
  against them.
- **`max_auto_autonomy_tier`, `require_approval_for_tier_change`,
  `require_guardrail_for_production` and `default_guardrail_id` are likewise never read.**
  There is no code path that refuses to promote above L2 or that falls back to a default
  guardrail.
- **Per-agent model settings are not wired.** `policy_auditor_model`,
  `security_scanner_model`, `drift_detector_model` and `remediation_planner_model` are never
  read. The base framework resolves the model as
  `self.config.model_id or settings.bedrock_model_id or settings.effective_bedrock_model_id`,
  and no agent class sets `model_id`. The README's claim that remediation planning uses a more
  capable Sonnet model while sub-agents use Haiku is **not** what happens: all four agents use
  the same shared platform model.

### Smaller defects

- `test_local.py` reads `data.get('total')` and `data.get('active')` from the guardrails tool
  payload, which returns `total_guardrails` and has no `active` key, so that line prints
  `None` for both.
- `invoke_agentcore.py` parses `--timeout` but only passes it on the `--payload` branch;
  `run_compliance_audit()` takes no timeout parameter, so the flag is ignored for a normal
  audit (the 600-second default in `invoke_runtime` still applies).

## What does work well

Worth recording so the gaps above are not read as a blanket judgement. The read-only security
tools in both arms are unusually careful about not overstating what they measured, and that
behaviour should be preserved in any rework:

- Account ids and ARNs are masked at the tool boundary in both arms, with the ARN regex
  applied **before** the bare-account-id regex because masking account ids first destroys the
  12-digit segment the ARN pattern anchors on.
- An unreachable GuardDuty returns `null` counts rather than `0`, because the underlying
  service cannot distinguish "no detector in this region" from "no findings" and neither is a
  measured zero.
- `list_guardduty_findings_tool` states in its own docstring and in its payload
  (`window_days_applied: null`, plus a `window_note`) that the `days` argument is accepted but
  **not** applied, because the underlying read filters only on `service.archived=false` and
  exposes no time window.
- Severity filtering partitions into kept / excluded-known / excluded-unknown so a finding
  with no severity label is reported rather than silently dropped, and `counts_are_floors`
  flags when a result was truncated by `limit`.
- An unrecognized `severity_filter` is rejected rather than falling through to "all".

## Related Documentation

- [FSI Foundry Overview](../../../README.md)
- [Architecture Patterns](../../foundations/architecture/architecture_patterns.md)
- [Deployment Guide](../../foundations/deployment/deployment_patterns.md)
