"""The resource registry: everything the demo account needs, and what cannot be given.

══════════════════════════════════════════════════════════════════════════════════════════
THE REGISTRY IS TOTAL ON PURPOSE
══════════════════════════════════════════════════════════════════════════════════════════

Every kind AVA reads appears here exactly once, INCLUDING the ones that cannot be
replicated — those carry `replicable=False` and the reason. A kind that is simply absent
from a hand-kept list is how a demo ends up missing a surface nobody noticed was missing,
and this repo has 29 recorded instances of a hand-kept list silently shrinking.

So `assert_registry_covers_services()` checks the registry against the AWS services the
backend actually calls, derived by an AST walk of `src/` rather than from a list typed
here. A new `aws_clients.client("newservice")` in the backend makes that check fail until
someone writes down what the demo account needs for it.

══════════════════════════════════════════════════════════════════════════════════════════
THE THREE THINGS THAT CANNOT BE GIVEN, VERIFIED AGAINST AWS DOCS 2026-11-18
══════════════════════════════════════════════════════════════════════════════════════════

  COST EXPLORER      There is no write API. It cannot even be ENABLED via API; current
                     month data appears ~24h after enabling; it only ever reflects real
                     metered usage. The `activity` module generates real spend instead.
  INVOCATION HISTORY `PutLogEvents` rejects "events older than 14 days", so a 30-day
                     history cannot be written. Real recent traffic instead.
  METRIC HISTORY     `PutMetricData` accepts two weeks back, but points 24h or older
                     "can take at least 48 hours to become available" to GetMetricData —
                     so a backfill is not visible in time for a demo even where it is
                     accepted.

Writing synthetic rows for any of these would put invented numbers under a Live badge,
which is the exact defect the whole Govern branch was built to remove. The honest
alternative — real, small, recent activity — is what `activity.py` does.
"""
from __future__ import annotations

import ast
from dataclasses import dataclass, field
from pathlib import Path
from typing import Callable, Dict, List, Optional

#: Outcome vocabulary for one seeded kind. MEASURED verdicts say what happened; `failed`
#: carries the reason. `found` and `created` are kept apart because "it was already there"
#: and "we made it" are different facts an operator needs when a demo misbehaves.
OUTCOME_FOUND = "found"
OUTCOME_CREATED = "created"
OUTCOME_SKIPPED = "skipped"
OUTCOME_FAILED = "failed"
OUTCOME_DRY_RUN = "would-create"


@dataclass
class SeedResult:
    kind: str
    outcome: str
    detail: str = ""
    count: int = 0


@dataclass
class ResourceKind:
    """One replicable (or explicitly un-replicable) piece of the demo estate."""

    key: str
    #: The AWS service names this kind covers, matching `aws_clients.client("<name>")`.
    services: tuple
    #: Which AVA surface goes dark without it. Written so a gap report is actionable
    #: rather than a list of API names.
    powers: str
    replicable: bool = True
    #: Required when `replicable=False`. Why it cannot be given, and what to do instead.
    reason: str = ""
    #: Set when the kind needs an account-level enablement a script cannot perform.
    manual_prereq: str = ""
    export: Optional[Callable] = None
    seed: Optional[Callable] = None


#: Services the backend calls that need NOTHING in the demo account, with the reason.
#: Separated from the registry so "covered by a kind" and "deliberately not needed" are
#: distinguishable — folding them together would let a real gap hide as an exemption.
NOT_NEEDED: Dict[str, str] = {
    "sts": "identity only; every account has it",
    "bedrock-runtime": "the invocation API itself; nothing to provision",
    "sagemaker-runtime": "invocation API; nothing to provision",
    "ce": "no write API exists — see the module docstring",
    "budgets": "created by the seeder as part of cost setup if requested",
    "support": "read-only service health; nothing to provision",
    "health": "read-only service health; nothing to provision",
    "service-quotas": "account quotas are not provisionable by this tool",
    "compute-optimizer": "derives from real usage over days; activity generation covers it",
    "cloudcontrol": "a generic control-plane proxy, not a resource store",
    "resourcegroupstaggingapi": "a read API over other services' tags",
    "organizations": "an org structure cannot be fabricated for a standalone demo account",
    "identitystore": "IAM Identity Center requires org-level setup, not scriptable here",
    "sso-admin": "same as identitystore",
    "athena": "query engine; the demo reads no Athena workgroup today",
    "glue": "catalog used only by Security Lake paths, which are not replicable",
    "lakeformation": "requires Security Lake, which is not replicable",
    "securitylake": "requires org-level enablement and real log ingestion",
    "detective": "requires GuardDuty history; cannot be fabricated",
    "route53resolver": "DNS firewall config not read by any Govern surface today",
    "verifiedpermissions": "Cedar policy store; the Cedar surfaces enforce nothing today",
    "codecommit": "source repos are not part of the demo estate",
    "scheduler": "EventBridge Scheduler entries are created by the app, not seeded",
    "events": "EventBridge rules are created by the app, not seeded",
    "stepfunctions": "state machines belong to reference implementations, not the demo",
    "apigateway": "no Govern surface reads an API Gateway today",
    "cognito-idp": "auth is dev-bypass in the demo; a user pool is a deploy concern",
    "ecs": "the control plane's own runtime, a deploy concern not a seed concern",
    "ec2": "read for VPC posture only; a default VPC suffices",
    "kms": "keys are created by the hardening script, not seeded from the source",
    "ssm": "parameters may hold secrets; names only, and nothing reads them today",
    "secretsmanager": "SECRET VALUES ARE NEVER COPIED — see guards.FORBIDDEN_CALLS",
    "xray": "traces come from real invocations; activity generation covers it",
    "cloudtrail": "a trail is created by the seeder; its HISTORY cannot be backfilled",
    "auditmanager": "assessments require a framework subscription; manual prereq",
    "backup": "no Govern surface reads a backup vault today",
    "accessanalyzer": "an analyzer is created by the seeder if requested",
    "bcm-data-exports": "CUR 2.0 export is a separate, operator-level decision",
    "config": "requires a recorder + delivery channel; manual prereq, see REGISTRY",
    "macie2": "requires enablement and real S3 scanning; manual prereq",
    "guardduty": "requires enablement; findings cannot be fabricated usefully",
    "inspector2": "requires enablement and real workloads to scan",
    # ── the three the coverage check caught that I had missed, which is the check
    # earning its place: I would not have thought of any of them unprompted. ──
    "securityagent": "AWS Continuum's security agent. Calls succeed in the source account "
                     "but this is a managed service with no resource to seed — and AVA "
                     "must NEVER initiate a pentest against a demo account, so the only "
                     "safe posture is to provision nothing here.",
    "continuum": "AWS Continuum proper. NOT PRESENT IN BOTO3 on this estate — "
                 "`get_available_regions` returns [] for it even though the sibling "
                 "service's calls succeed — so there is nothing a script can create.",
    "agent-registry-control": "An agent-registry control plane read by the registry "
                              "surfaces. No creatable resource is exercised by AVA today; "
                              "if that changes this entry must become a REGISTRY kind.",
}


REGISTRY: List[ResourceKind] = [
    # ── replicable, and the highest value for the least risk ──
    ResourceKind(
        key="dynamodb_tables",
        services=("dynamodb",),
        powers="Almost all of AVA's own state: compliance attestations, the audit feed, "
               "approvals, use cases, marketplace, operations incidents, a2a trust. "
               "Measured 2026-11-18: 265 items / 387 KB over 23 tables, 13 empty — so "
               "this is small, fast, and the single biggest win.",
    ),
    ResourceKind(
        key="iam_roles",
        services=("iam",),
        powers="The deny-plan preview, the IAM inventory gate, and the enforcement "
               "surfaces, which enumerate roles and simulate policies against them.",
    ),
    ResourceKind(
        key="bedrock_guardrails",
        services=("bedrock",),
        powers="Guardrail coverage, the prompt-governance spot check, and guardrail "
               "efficacy. Guardrails are fully creatable from their config.",
    ),
    ResourceKind(
        key="inference_profiles",
        services=("bedrock",),
        powers="Tier 1 EXACT cost attribution. 16 exist in the source account; they are "
               "cheap to create and are what makes per-agent spend groupable in Cost "
               "Explorer once traffic flows through them.",
    ),
    ResourceKind(
        key="bedrock_invocation_logging",
        services=("bedrock", "logs"),
        powers="EVERYTHING time-series: the invocation log underpins caller attribution, "
               "the model-in-use predicate, EOL exposure and the agentic span ladder. "
               "Must be configured BEFORE activity generation or the traffic is not "
               "recorded and the run produces nothing.",
    ),
    ResourceKind(
        key="log_groups",
        services=("logs",),
        powers="The invocation log group plus per-agent AgentCore groups. Created with "
               "retention and a CMK from the start, rather than hardened afterwards.",
    ),
    ResourceKind(
        key="s3_evidence",
        services=("s3",),
        powers="The Evidence tab and audit artefacts. Object Lock needs care: a demo "
               "bucket in GOVERNANCE mode cannot have its objects deleted, so re-seeding "
               "is additive.",
    ),
    ResourceKind(
        key="cloudwatch_alarms",
        services=("cloudwatch",),
        powers="The EOL-alarm apply arm's evidence and the operations surfaces.",
    ),
    ResourceKind(
        key="securityhub_findings",
        services=("securityhub",),
        powers="Security posture surfaces. Uniquely among the security services, Security "
               "Hub HAS an import API (`BatchImportFindings`), so real finding SHAPES can "
               "be carried across — the only security service where that is true.",
        manual_prereq="Security Hub must be enabled in the target account and region.",
    ),
    ResourceKind(
        key="bedrock_agents",
        services=("bedrock-agent",),
        powers="The agent registry and fleet surfaces.",
        manual_prereq="Needs Bedrock model access granted per-model in the target account.",
    ),
    ResourceKind(
        key="agentcore_runtimes",
        services=("bedrock-agentcore-control", "bedrock-agentcore"),
        powers="The agentic fleet, span ladder and kill-switch surfaces.",
        replicable=False,
        reason="An AgentCore runtime references a CONTAINER IMAGE in ECR. A script cannot "
               "conjure the image, and the source account's 31 runtimes point at images "
               "this tool has no way to rebuild. Deploy the fleet into the demo account "
               "with its own pipeline, then re-run `verify`.",
    ),
    ResourceKind(
        key="sagemaker_monitoring",
        services=("sagemaker",),
        powers="Model Monitor drift artefacts on the model-monitoring surface.",
        replicable=False,
        reason="Model Monitor artefacts are OUTPUTS of a monitoring schedule run against a "
               "real endpoint. Copying the S3 artefacts without the schedule would render "
               "a drift figure with no job behind it — a fabricated measurement, which the "
               "freshness gate on that tile would then correctly flag as stale evidence.",
    ),
    ResourceKind(
        key="knowledge_bases",
        services=("bedrock-agent",),
        powers="The knowledge-base surfaces.",
        replicable=False,
        reason="A knowledge base needs a vector store (OpenSearch Serverless or Aurora) "
               "and an ingestion run over real documents. That is a deployment, not a "
               "seed, and costs materially more than the rest of this tool combined.",
    ),

    # ── the three verified-impossible ones ──
    ResourceKind(
        key="cost_explorer_history",
        services=("ce",),
        powers="FinOps, caller attribution, by-model and by-region cost, budgets vs actual.",
        replicable=False,
        reason="THERE IS NO WRITE API. Cost Explorer cannot be enabled via API, current "
               "month data appears ~24h after enabling, and it only ever reflects real "
               "metered usage. Use `activity --pre-warm` to generate real spend, and "
               "expect a 24-72h lead time before a demo.",
        manual_prereq="Enable Cost Explorer in the target account's console (API cannot).",
    ),
    ResourceKind(
        key="invocation_log_history",
        services=("logs",),
        powers="The 30-day invocation history behind attribution and model-in-use.",
        replicable=False,
        reason="`PutLogEvents` rejects events older than 14 days (AWS API reference), so "
               "the source account's 25,439-record history cannot be written. "
               "`activity` generates real recent traffic instead, which renders Live for "
               "the right reason.",
    ),
    ResourceKind(
        key="metric_history",
        services=("cloudwatch",),
        powers="Trend charts and the invocation-rate series.",
        replicable=False,
        reason="`PutMetricData` accepts timestamps two weeks back, but points 24h or older "
               "'can take at least 48 hours to become available' to GetMetricData — so a "
               "backfill is not visible in time for a demo even where accepted.",
    ),
]


def registry_by_key() -> Dict[str, ResourceKind]:
    return {k.key: k for k in REGISTRY}


def assert_registry_is_consistent() -> None:
    """Internal consistency: unique keys, and every refusal carries a reason."""
    keys = [k.key for k in REGISTRY]
    dupes = {k for k in keys if keys.count(k) > 1}
    if dupes:
        raise RuntimeError(f"duplicate registry keys: {sorted(dupes)}")
    for kind in REGISTRY:
        if not kind.replicable and not kind.reason.strip():
            raise RuntimeError(
                f"{kind.key} is marked un-replicable with no reason. An unexplained "
                f"refusal is indistinguishable from an oversight."
            )
        if not kind.powers.strip():
            raise RuntimeError(
                f"{kind.key} does not say what it powers, so a gap report naming it "
                f"would not be actionable."
            )


def backend_services(src_root: Path) -> set:
    """Every service name the backend passes to `aws_clients.client|resource`.

    DERIVED BY AST WALK, not from a list typed here. That is the difference between a
    registry that stays true and one that silently stops covering the code: a new
    `aws_clients.client("newservice")` makes the coverage check fail until someone decides
    what the demo account needs for it.
    """
    found = set()
    for path in src_root.rglob("*.py"):
        try:
            tree = ast.parse(path.read_text(encoding="utf-8", errors="replace"))
        except SyntaxError:
            continue
        for node in ast.walk(tree):
            if not isinstance(node, ast.Call):
                continue
            fn = node.func
            if not isinstance(fn, ast.Attribute) or fn.attr not in ("client", "resource"):
                continue
            if not node.args:
                continue
            first = node.args[0]
            if isinstance(first, ast.Constant) and isinstance(first.value, str):
                found.add(first.value)
    return found


def assert_registry_covers_services(src_root: Path) -> None:
    """Every service the backend calls is either in the REGISTRY or in NOT_NEEDED."""
    assert_registry_is_consistent()
    covered = {s for kind in REGISTRY for s in kind.services} | set(NOT_NEEDED)
    missing = backend_services(src_root) - covered
    if missing:
        raise RuntimeError(
            f"{len(missing)} AWS service(s) the backend calls are neither covered by a "
            f"registry kind nor listed in NOT_NEEDED: {sorted(missing)}. Decide what the "
            f"demo account needs for each, rather than discovering it during a demo."
        )
    # The other direction: a NOT_NEEDED entry for a service nothing calls is stale, and a
    # stale exemption is how a real gap hides.
    stale = set(NOT_NEEDED) - backend_services(src_root)
    if stale:
        raise RuntimeError(
            f"NOT_NEEDED lists {sorted(stale)}, which the backend no longer calls. Remove "
            f"them: a stale exemption can mask a service that genuinely needs seeding."
        )
