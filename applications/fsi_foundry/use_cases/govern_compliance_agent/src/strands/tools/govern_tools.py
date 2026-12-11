"""
Govern Tools for Strands Agents.

Tools for accessing Govern services (agents, guardrails, enforcement, security)
from Strands agent implementations.
"""

import json
import os
from strands.tools.decorator import tool
import structlog

logger = structlog.get_logger()


def _get_region():
    return os.getenv("AWS_REGION", "us-east-1")


def _get_table_name():
    return os.getenv("GOVERN_TABLE_NAME", "ava-govern-dev")


# Accepted values for the `severity_filter` argument of the two findings tools. An
# unrecognised value is REJECTED rather than falling through to "all": the predecessor's
# if/elif chain treated `severity_filter="medium"` as "all" and returned every finding
# under a payload that still echoed the caller's filter, so the tool answered a question
# nobody asked and said it had answered theirs.
_SEVERITY_FILTERS = ("all", "high", "critical")

# severity_filter -> the severity LABELS it keeps. Both services label findings with the
# same vocabulary (CRITICAL / HIGH / MEDIUM / LOW), so one map serves both.
_SEVERITY_LABELS = {
    "critical": ("CRITICAL",),
    "high": ("CRITICAL", "HIGH"),
}


def _mask(text):
    """Mask an error or free-text string before it reaches a tool payload or a log.

    ARNs FIRST, then bare account ids. Masking the account id first replaces the 12-digit
    segment an ARN regex anchors on, so the ARN then fails to match and the role and
    session names survive into the response. Do not reorder.
    """
    from core.security_utils import mask_account_id, mask_arn_in_text

    return mask_account_id(mask_arn_in_text(text))


def _mask_record(record):
    """Mask every string value in a dumped finding record before it leaves the tool.

    A boundary defence, not a substitute for masking in the service. GovernGuardDutyAIService
    masks the account id and the title but passes `resource_id` through untouched, and an S3
    bucket or IAM role name routinely EMBEDS a 12-digit account id in the resource name
    itself. Idempotent, so records that were already masked upstream are unaffected.
    """
    return {k: (_mask(v) if isinstance(v, str) else v) for k, v in record.items()}


def _partition_by_severity(findings, severity_filter):
    """Split findings into (kept, excluded_known, excluded_unknown) for a severity filter.

    Three buckets, and they partition the input: kept + excluded_known + excluded_unknown
    == len(findings). The third bucket is the one that matters and the one the predecessor
    did not have. A finding whose severity label is absent is not known to be CRITICAL and
    not known not to be, so a severity filter can neither include nor exclude it on the
    evidence. Dropping it into the "does not match" pile - which a bare
    `f.severity in labels` test does - deletes it from the caller's view and makes the
    reported total silently smaller than the measured one.
    """
    if severity_filter == "all":
        return list(findings), 0, 0

    labels = _SEVERITY_LABELS[severity_filter]
    kept, excluded_known, excluded_unknown = [], 0, 0
    for f in findings:
        severity = getattr(f, "severity", None)
        if severity is None:
            excluded_unknown += 1
        elif severity in labels:
            kept.append(f)
        else:
            excluded_known += 1
    return kept, excluded_known, excluded_unknown


def _reject_bad_args(severity_filter, days):
    """Validated (severity_filter, days), or a JSON error payload string to return as-is.

    Returns `(sev, days, None)` on success and `(None, None, payload)` on rejection. An
    out-of-range argument is refused before any AWS call, because the alternative - clamping
    it - makes the window the caller asked for and the window actually applied two different
    numbers with nothing in the payload saying so.
    """
    sev = (severity_filter or "all").strip().lower()
    if sev not in _SEVERITY_FILTERS:
        return None, None, json.dumps({
            "error": (
                f"severity_filter must be one of {list(_SEVERITY_FILTERS)}, "
                f"got {severity_filter!r}"
            ),
            "severity_filter_applied": None,
        }, indent=2)
    # `isinstance(True, int)` is True in Python, so bools are excluded explicitly.
    if isinstance(days, bool) or not isinstance(days, int) or days < 1:
        return None, None, json.dumps({
            "error": f"days must be a positive integer, got {days!r}",
            "window_days_applied": None,
        }, indent=2)
    return sev, days, None


# =============================================================================
# Read-only discovery tools
# =============================================================================

@tool
def list_agents_tool(include_runtimes: bool = True, region: str = "") -> str:
    """
    List all agents (Bedrock agents and AgentCore runtimes).

    Returns agent metadata including guardrail assignments and autonomy tiers.

    Args:
        include_runtimes: Include AgentCore runtimes (default: True)
        region: AWS region (default: us-east-1)

    Returns:
        JSON with list of agents, their guardrails, and autonomy tiers
    """
    from services.govern_agentcore_service import GovernAgentCoreService

    region = region or _get_region()
    svc = GovernAgentCoreService(region=region, table_name=_get_table_name())

    try:
        result = svc.discover_agents()
        return json.dumps({
            "agents": [a.model_dump() for a in result.agents],
            "total_bedrock_agents": result.total_bedrock_agents,
            "total_agentcore_runtimes": result.total_agentcore_runtimes,
            "live": result.live,
        }, indent=2, default=str)
    except Exception as e:
        logger.error("list_agents_error", error=str(e))
        return json.dumps({"error": str(e)})


@tool
def list_guardrails_tool(days: int = 30, region: str = "") -> str:
    """
    List all Bedrock guardrails with telemetry data.

    Returns guardrails with invocation counts and intervention rates.

    Args:
        days: Number of days of telemetry to include (default: 30)
        region: AWS region (default: us-east-1)

    Returns:
        JSON with guardrail list, telemetry, and counts
    """
    from services.govern_guardrails_service import GovernGuardrailsService

    region = region or _get_region()
    svc = GovernGuardrailsService(region=region)

    try:
        result = svc.get_telemetry(days=days)
        return json.dumps({
            "guardrails": [g.model_dump() for g in result.guardrails],
            "total_guardrails": result.total_guardrails,
            "total_invocations": result.total_invocations,
            "total_interventions": result.total_interventions,
            "window_days": result.window_days,
            "live": result.live,
        }, indent=2, default=str)
    except Exception as e:
        logger.error("list_guardrails_error", error=str(e))
        return json.dumps({"error": str(e)})


@tool
def list_models_tool(region: str = "") -> str:
    """
    List all models in the Model Inventory with governance metadata.

    Returns models with revalidation status, provenance, and metrics.

    Args:
        region: AWS region (default: us-east-1)

    Returns:
        JSON with model list and governance metadata
    """
    from services.govern_model_inventory_service import GovernModelInventoryService

    region = region or _get_region()
    svc = GovernModelInventoryService(region=region, table_name=_get_table_name())

    try:
        result = svc.list_models()
        return json.dumps({
            "models": [m.model_dump() for m in result.models],
            "total_models": result.total_models,
            "live": result.live,
        }, indent=2, default=str)
    except Exception as e:
        logger.error("list_models_error", error=str(e))
        return json.dumps({"error": str(e)})


# =============================================================================
# Security tools
# =============================================================================

@tool
def list_guardduty_findings_tool(
    severity_filter: str = "all", days: int = 30, limit: int = 50, region: str = ""
) -> str:
    """
    List active GuardDuty findings related to AI workloads.

    Filters for findings affecting Bedrock, SageMaker and other AI/ML services.

    IMPORTANT: `days` is NOT APPLIED. The underlying read
    (GovernGuardDutyAIService.get_findings) takes no time window - it lists findings on
    `service.archived=false` only - so these are active findings of ANY age. The payload
    says so in `window_days_applied: null` and `window_note`; do not present the result as
    a count over the requested window.

    Args:
        severity_filter: "all", "high" (CRITICAL+HIGH) or "critical" (CRITICAL only).
            Any other value is rejected rather than silently treated as "all".
        days: Requested look-back window. Accepted and echoed, but NOT applied - see above.
        limit: Maximum findings the underlying read returns. Default: 50. The read is
            bounded by this, so `counts_are_floors` goes true when the bound was reached.
        region: AWS region (default: us-east-1)

    Returns:
        JSON. `findings` and every count are null when GuardDuty could not be read - null
        means unmeasured and is never the same claim as 0. When measured,
        `total_ai_findings` partitions as returned_findings + excluded_by_severity_filter
        + excluded_severity_unknown.
    """
    from dataclasses import asdict, is_dataclass

    sev, days, rejection = _reject_bad_args(severity_filter, days)
    if rejection is not None:
        return rejection
    if isinstance(limit, bool) or not isinstance(limit, int) or limit < 1:
        return json.dumps({
            "error": f"limit must be a positive integer, got {limit!r}",
        }, indent=2)

    from services.govern_guardduty_ai_service import GovernGuardDutyAIService

    region = region or _get_region()
    svc = GovernGuardDutyAIService(region=region)

    # `days` has nowhere to go. Stated in the payload rather than dropped: a tool that
    # accepts days=30 and returns an all-time count is a fabrication even when every
    # individual number in it is real.
    window_note = (
        "`days` was NOT applied. guardduty:ListFindings is filtered here on "
        "service.archived=false only and GovernGuardDutyAIService.get_findings exposes no "
        "time window, so these are active findings of any age rather than the last "
        f"{days} day(s). Applying the window needs a FindingCriteria date criterion in "
        "that service."
    )

    try:
        result = svc.get_findings(limit=limit)
    except Exception as e:
        logger.error("guardduty_error", error=_mask(str(e)))
        return json.dumps({
            "error": _mask(str(e)),
            "error_type": type(e).__name__,
            "findings": None,
            "total_ai_findings": None,
            "window_days_requested": days,
            "window_days_applied": None,
            "live": False,
        }, indent=2)

    if not result.live:
        # The service hands back total=0 / findings=[] on an unreachable GuardDuty and on a
        # region with no detector. Both are unmeasured, so neither may leave this tool as a
        # zero: nulled out here at the boundary, with the service's own note carried through.
        return json.dumps({
            "findings": None,
            "severity_filter_applied": sev,
            "window_days_requested": days,
            "window_days_applied": None,
            "window_note": window_note,
            "total_ai_findings": None,
            "returned_findings": None,
            "excluded_by_severity_filter": None,
            "excluded_severity_unknown": None,
            "by_severity": None,
            "by_category": None,
            "findings_limit": limit,
            "counts_are_floors": None,
            "live": False,
            "source": result.source,
            "note": _mask(result.note),
        }, indent=2)

    kept, excluded_known, excluded_unknown = _partition_by_severity(result.findings, sev)

    def _dump(f):
        return _mask_record(asdict(f) if is_dataclass(f) else f.model_dump())

    return json.dumps({
        "findings": [_dump(f) for f in kept],
        "severity_filter_applied": sev,
        "window_days_requested": days,
        "window_days_applied": None,
        "window_note": window_note,
        "total_ai_findings": result.total,
        "returned_findings": len(kept),
        "excluded_by_severity_filter": excluded_known,
        "excluded_severity_unknown": excluded_unknown,
        "by_severity": {s.severity: s.count for s in result.by_severity},
        "by_category": {c.category: c.count for c in result.by_category},
        "findings_limit": limit,
        # The underlying read truncates to `limit` and reports total=len(findings), so a
        # full page is the only in-band signal that more existed.
        "counts_are_floors": result.total >= limit,
        "live": result.live,
        "source": result.source,
        "note": _mask(result.note),
    }, indent=2, default=str)


@tool
def list_securityhub_findings_tool(
    severity_filter: str = "all", days: int = 30, region: str = ""
) -> str:
    """
    List ACTIVE Security Hub findings on AI resources, over a real look-back window.

    Covers Bedrock and SageMaker resources. Unlike the GuardDuty tool, `days` IS applied:
    Security Hub itself filters on an `UpdatedAt` DateFilter, so the window narrows the
    population rather than just the sample this call happened to scan.

    Args:
        severity_filter: "all", "high" (CRITICAL+HIGH) or "critical" (CRITICAL only).
            Any other value is rejected rather than silently treated as "all".
        days: Look-back window in days, applied server-side. Must be >= 1. Default: 30
        region: AWS region (default: us-east-1)

    Returns:
        JSON. `findings` and every count are null when the scan could not run - null means
        unmeasured and is never the same claim as 0, so do not report a null as "no
        findings". When measured, `total_ai_findings` partitions as returned_findings +
        excluded_by_severity_filter + excluded_severity_unknown, and `counts_are_floors`
        says whether the scan reached the end of the ACTIVE finding list.
    """
    from dataclasses import asdict

    sev, days, rejection = _reject_bad_args(severity_filter, days)
    if rejection is not None:
        return rejection

    # Real module name. This read `services.govern_securityhub_ai_service` - no underscore
    # between "security" and "hub" - and because the import sits inside the function body
    # it raised ModuleNotFoundError on first CALL rather than at import time, so the tool
    # loaded, registered and advertised itself, and nothing failed until an agent used it.
    from services.govern_security_hub_ai_service import GovernSecurityHubAIService

    region = region or _get_region()
    svc = GovernSecurityHubAIService(region=region)

    try:
        # Was `svc.list_ai_findings(days=days)`, which has never existed on this class.
        result = svc.get_ai_findings(days=days)
    except Exception as e:
        logger.error("securityhub_error", error=_mask(str(e)))
        return json.dumps({
            "error": _mask(str(e)),
            "error_type": type(e).__name__,
            "findings": None,
            "total_ai_findings": None,
            "window_days_requested": days,
            "window_days_applied": None,
            "live": False,
        }, indent=2)

    if result.total is None:
        # Unmeasured: the scan did not happen, or failed mid-walk. Nulls throughout, and
        # `findings: null` rather than `[]` - an empty array under a tool called "list
        # findings" reads as "there are none", the one conclusion this read cannot support.
        return json.dumps({
            "findings": None,
            "severity_filter_applied": sev,
            "window_days_requested": days,
            "window_days_applied": result.window_days,
            "total_ai_findings": None,
            "returned_findings": None,
            "excluded_by_severity_filter": None,
            "excluded_severity_unknown": None,
            "severity_unknown": None,
            "by_severity": None,
            "critical_high": None,
            "findings_scanned": None,
            "counts_are_floors": None,
            "live": result.live,
            "source": result.source,
            "note": _mask(result.note),
        }, indent=2)

    kept, excluded_known, excluded_unknown = _partition_by_severity(result.findings, sev)

    note = result.note
    if excluded_unknown:
        note = (
            f"{note}; {excluded_unknown} matched finding(s) carried no severity label, so "
            f"the '{sev}' filter could neither include nor exclude them on the evidence - "
            "they are reported under excluded_severity_unknown rather than dropped"
        )

    return json.dumps({
        # The service masks these already; re-masking at the boundary is idempotent and
        # means a future field added to AIFinding cannot leak before someone notices.
        "findings": [_mask_record(asdict(f)) for f in kept],
        "severity_filter_applied": sev,
        "window_days_requested": days,
        # Equal to the requested value because the window is real. Both are published so a
        # future read that cannot honour it is a visible difference, not a silent one.
        "window_days_applied": result.window_days,
        "total_ai_findings": result.total,
        "returned_findings": len(kept),
        "excluded_by_severity_filter": excluded_known,
        "excluded_severity_unknown": excluded_unknown,
        "severity_unknown": result.severity_unknown,
        "by_severity": result.by_severity,
        "critical_high": result.critical_high,
        # Findings scanned, not matched. "Security Hub is enabled" is not "findings were
        # read": 0 matches out of 1,800 scanned and 0 out of 2 are different facts.
        "findings_scanned": result.scanned,
        "counts_are_floors": not result.complete,
        "live": result.live,
        "source": result.source,
        "note": _mask(note),
    }, indent=2, default=str)


# =============================================================================
# Enforcement tools
# =============================================================================

@tool
def evaluate_enforcement_tool(
    agent_id: str,
    action_type: str,
    tool_name: str,
    risk_tier: str = "medium",
    scope_level: int = 2,
) -> str:
    """
    Evaluate whether an action is allowed by enforcement policies.

    Checks the autonomy ladder and explicit policies to determine if an agent
    action would be ALLOW, PAUSE (requires human approval), or DENY.

    Args:
        agent_id: ID of the agent performing the action
        action_type: Type of action (read, write, execute, external, admin)
        tool_name: Name of the tool being used
        risk_tier: Risk level (low, medium, high, critical)
        scope_level: Autonomy scope level (1-4)

    Returns:
        JSON with disposition (allow/pause/deny), reason, and matched policy
    """
    from services.govern_enforcement_service import GovernEnforcementService
    from services.govern_audit_service import GovernAuditService
    from models.govern_enforcement import (
        ActionType, EnforcementMode, EnforcementRequest, RiskTier
    )

    table_name = _get_table_name()
    region = _get_region()
    audit_svc = GovernAuditService(table_name=table_name, region=region)
    svc = GovernEnforcementService(table_name=table_name, audit_service=audit_svc, region=region)

    action_map = {
        "read": ActionType.READ,
        "write": ActionType.WRITE,
        "execute": ActionType.EXECUTE,
        "external": ActionType.EXTERNAL,
        "admin": ActionType.ADMIN,
    }
    risk_map = {
        "low": RiskTier.LOW,
        "medium": RiskTier.MEDIUM,
        "high": RiskTier.HIGH,
        "critical": RiskTier.CRITICAL,
    }

    try:
        req = EnforcementRequest(
            agent_id=agent_id,
            scope_level=scope_level,
            action_type=action_map.get(action_type, ActionType.READ),
            tool=tool_name,
            risk_tier=risk_map.get(risk_tier, RiskTier.MEDIUM),
            source_principal="govern_compliance_agent",
        )
        decision = svc.evaluate(req, mode=EnforcementMode.ADVISORY, dry_run=True)

        return json.dumps({
            "disposition": decision.disposition.value,
            "reason": decision.reason,
            "matched_by": decision.matched_by,
            "agent_id": decision.agent_id,
        }, indent=2)
    except Exception as e:
        logger.error("enforcement_error", error=str(e))
        return json.dumps({"error": str(e)})


# =============================================================================
# Write/remediation tools (require approval gates in orchestrator)
# =============================================================================

@tool
def assign_guardrail_tool(agent_id: str, guardrail_id: str, dry_run: bool = True) -> str:
    """
    Assign a guardrail to an agent.

    WARNING: This modifies agent configuration. Use dry_run=True to preview.

    Args:
        agent_id: The agent to update
        guardrail_id: The guardrail to assign
        dry_run: If True, only preview the change (default: True)

    Returns:
        JSON with result of the assignment
    """
    if dry_run:
        return json.dumps({
            "action": "assign_guardrail",
            "agent_id": agent_id,
            "guardrail_id": guardrail_id,
            "dry_run": True,
            "status": "would_execute",
            "note": "Set dry_run=False to execute",
        }, indent=2)

    from services.govern_agentcore_service import GovernAgentCoreService

    svc = GovernAgentCoreService(region=_get_region(), table_name=_get_table_name())

    try:
        result = svc.assign_guardrail(agent_id=agent_id, guardrail_id=guardrail_id)
        return json.dumps({
            "action": "assign_guardrail",
            "agent_id": agent_id,
            "guardrail_id": guardrail_id,
            "dry_run": False,
            "status": "executed",
            "result": result,
        }, indent=2, default=str)
    except Exception as e:
        logger.error("assign_guardrail_error", error=str(e))
        return json.dumps({"error": str(e), "action": "assign_guardrail"})


@tool
def create_policy_tool(
    name: str,
    description: str,
    agent_id: str,
    action_type: str,
    effect: str,
    reason: str,
    dry_run: bool = True,
) -> str:
    """
    Create a new enforcement policy.

    WARNING: This creates a new policy that affects agent behavior.
    Requires human approval in production.

    Args:
        name: Human-readable policy name
        description: Policy description
        agent_id: Agent ID this policy applies to (or "*" for all)
        action_type: Action type to match
        effect: Policy effect (allow, deny, pause)
        reason: Reason for this policy rule
        dry_run: If True, only preview the policy (default: True)

    Returns:
        JSON with created policy details
    """
    if dry_run:
        return json.dumps({
            "action": "create_policy",
            "name": name,
            "description": description,
            "agent_id": agent_id,
            "effect": effect,
            "dry_run": True,
            "status": "would_execute",
            "note": "Set dry_run=False to execute",
        }, indent=2)

    from services.govern_enforcement_service import GovernEnforcementService
    from services.govern_audit_service import GovernAuditService
    from models.govern_enforcement import (
        EnforcementPolicyCreate, EnforcementRule, Disposition
    )

    table_name = _get_table_name()
    region = _get_region()
    audit_svc = GovernAuditService(table_name=table_name, region=region)
    svc = GovernEnforcementService(table_name=table_name, audit_service=audit_svc, region=region)

    effect_map = {
        "allow": Disposition.ALLOW,
        "deny": Disposition.DENY,
        "pause": Disposition.PAUSE,
    }

    try:
        rule = EnforcementRule(
            agent_id=agent_id if agent_id != "*" else None,
            action_type=action_type,
            effect=effect_map.get(effect.lower(), Disposition.DENY),
            reason=reason,
        )
        policy_create = EnforcementPolicyCreate(
            name=name,
            description=description,
            rules=[rule],
            enabled=True,
        )
        policy = svc.create_policy(policy_create)

        return json.dumps({
            "action": "create_policy",
            "policy_id": policy.policy_id,
            "name": policy.name,
            "dry_run": False,
            "status": "executed",
        }, indent=2)
    except Exception as e:
        logger.error("create_policy_error", error=str(e))
        return json.dumps({"error": str(e), "action": "create_policy"})


@tool
def update_autonomy_tool(
    agent_id: str,
    new_tier: int,
    reason: str,
    dry_run: bool = True,
) -> str:
    """
    Update an agent's autonomy tier.

    WARNING: This changes agent permissions. Increases require human approval.

    Args:
        agent_id: The agent to update
        new_tier: New autonomy tier (1-4)
        reason: Justification for the change
        dry_run: If True, only preview the change (default: True)

    Returns:
        JSON with result of the update
    """
    if dry_run:
        return json.dumps({
            "action": "update_autonomy",
            "agent_id": agent_id,
            "new_tier": new_tier,
            "reason": reason,
            "dry_run": True,
            "status": "would_execute",
            "note": "Set dry_run=False to execute",
        }, indent=2)

    from services.govern_agentcore_service import GovernAgentCoreService

    svc = GovernAgentCoreService(region=_get_region(), table_name=_get_table_name())

    try:
        result = svc.update_autonomy_tier(agent_id=agent_id, new_tier=new_tier, reason=reason)
        return json.dumps({
            "action": "update_autonomy",
            "agent_id": agent_id,
            "new_tier": new_tier,
            "dry_run": False,
            "status": "executed",
            "result": result,
        }, indent=2, default=str)
    except Exception as e:
        logger.error("update_autonomy_error", error=str(e))
        return json.dumps({"error": str(e), "action": "update_autonomy"})
