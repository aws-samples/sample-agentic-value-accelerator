"""Security tools — GuardDuty and Security Hub integration.

Wraps GovernGuardDutyAIService and GovernSecurityHubAIService for use as LangChain tools.
"""

import json
from langchain_core.tools import tool

from core.security_utils import mask_account_id, mask_arn_in_text
from services.govern_guardduty_ai_service import GovernGuardDutyAIService
from services.govern_security_hub_ai_service import GovernSecurityHubAIService


def _mask_record(record):
    """Mask every string value in a dumped finding record before it leaves the tool.

    A boundary defence, not a substitute for masking in the service.
    GovernGuardDutyAIService masks the account id and the title but passes `resource_id`
    through untouched, and an S3 bucket or IAM role name routinely EMBEDS a 12-digit account
    id in the resource name itself.

    ARNs are masked BEFORE bare account ids, and the order is load-bearing: the ARN regex
    anchors on the literal 12-digit account segment, so masking account ids first makes
    every ARN stop matching and leaves `assumed-role/<role>/<session>` exposed.
    """
    def _mask(value):
        return mask_account_id(mask_arn_in_text(value))

    return {k: (_mask(v) if isinstance(v, str) else v) for k, v in record.items()}


@tool
def get_guardduty_findings_tool(region: str = "us-east-1", limit: int = 50) -> str:
    """Get AI-related security findings from GuardDuty.

    Fetches active GuardDuty findings filtered for AI/ML services (Bedrock, SageMaker, etc).
    Findings are categorized by severity and AI-specific threat type.

    Categories include:
    - unauthorized_access: Unauthorized API calls or access attempts
    - data_exfiltration: Potential data theft from AI systems
    - credential_access: Compromised credentials used with AI services
    - model_abuse: Suspicious model invocation patterns
    - prompt_injection: Potential prompt injection attacks
    - anomalous_behavior: Unusual activity patterns

    Args:
        region: AWS region to query (default: us-east-1)
        limit: Maximum findings to return (default: 50)

    Returns:
        JSON with findings, severity counts, and category breakdown. `findings` and `total`
        are null when GuardDuty could not be read - null means unmeasured and is never the
        same claim as 0. `total_is_floor` says whether the `limit` bound was reached.
    """
    svc = GovernGuardDutyAIService(region=region)
    result = svc.get_findings(limit=limit)

    if not result.live:
        # GovernGuardDutyAIService returns total=0 / findings=[] both for an unreachable
        # GuardDuty and for a region with no detector. Neither is a measured zero, so
        # neither may leave this tool as one: nulled at the boundary, with the service's
        # own note carried through to say why.
        return json.dumps({
            "findings": None,
            "total": None,
            "by_severity": None,
            "by_category": None,
            "total_is_floor": None,
            "findings_limit": limit,
            "live": False,
            "source": result.source,
            "note": result.note,
        }, indent=2)

    return json.dumps({
        "findings": [_mask_record(f.model_dump()) for f in result.findings],
        "total": result.total,
        "by_severity": [s.model_dump() for s in result.by_severity],
        "by_category": [c.model_dump() for c in result.by_category],
        # The underlying read truncates to `limit` and sets total=len(findings), so a full
        # page is the only in-band signal that more findings existed beyond the bound.
        "total_is_floor": result.total >= limit,
        "findings_limit": limit,
        "live": result.live,
        "source": result.source,
        "note": result.note,
    }, indent=2)


@tool
def get_security_hub_inventory_tool(region: str = "us-east-1") -> str:
    """Get AI asset inventory from Security Hub.

    Discovers AI workloads in the AWS account:
    - Bedrock models, agents, guardrails, knowledge bases
    - SageMaker endpoints and models

    `with_findings` and `critical_high` are counts of ACTIVE Security Hub FINDINGS on AI
    resources, not counts of assets, and the two are routinely far apart because one
    resource carries many findings - measured on this account: 145 assets, 562 findings.
    For the findings themselves, with a look-back window, use GovernSecurityHubAIService.
    get_ai_findings.

    A null count is a category that could not be READ - unmeasured - and is a different
    fact from 0, which means the category answered and is empty. `total` sums only the
    categories that answered, so when `degraded` is true it is an undercount by an unknown
    amount, and when `complete` is false it is a floor.

    Args:
        region: AWS region to query (default: us-east-1)

    Returns:
        JSON with asset counts and findings summary
    """
    svc = GovernSecurityHubAIService(region=region)
    result = svc.get_ai_inventory()

    return json.dumps({
        "total": result.total,
        "bedrock_models": result.bedrock_models,
        "bedrock_agents": result.bedrock_agents,
        "bedrock_guardrails": result.bedrock_guardrails,
        "bedrock_knowledge_bases": result.bedrock_knowledge_bases,
        "sagemaker_endpoints": result.sagemaker_endpoints,
        "sagemaker_models": result.sagemaker_models,
        "with_findings": result.with_findings,
        "critical_high": result.critical_high,
        # Both were dropped, which left `total` looking like an exact count in every case.
        # `complete=False` means it is a floor; `degraded=True` means a category was
        # excluded entirely and the shortfall is unknown.
        "complete": result.complete,
        "degraded": result.degraded,
        "live": result.live,
        "source": result.source,
        "note": result.note,
    }, indent=2)
