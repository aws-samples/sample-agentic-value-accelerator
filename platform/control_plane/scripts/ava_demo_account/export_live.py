"""Read the live account into a portable manifest. STRICTLY READ-ONLY.

Every function here issues List/Describe/Get/Scan calls and nothing else. The export half
of this tool must be safe to run against production at any time, by anyone, with no flag —
which is why there is no `--apply` in this module and no code path that writes.

WHAT IT REFUSES TO READ, and the refusal is structural rather than remembered:
`guards.assert_no_secret_reads` parses this module's AST and fails the build if a
secret-value call appears in it. Secret NAMES are configuration and are carried; values
are never read, so they cannot leak into the manifest, a log, or a transcript.

EVERY FAILURE BECOMES A NAMED GAP, never a silent omission. A section missing because a
service is not enabled and a section missing because the exporter crashed need different
responses from whoever runs the seed, so `manifest.add_gap` records which.
"""
from __future__ import annotations

import logging
from typing import Any, Dict, List

from .manifest import Manifest, tokenise

logger = logging.getLogger(__name__)

#: DynamoDB tables AVA owns. Prefix-matched rather than listed, so a table added to the
#: control plane is exported without editing this file.
TABLE_PREFIX = "fsi-control-plane-"

# ══════════════════════════════════════════════════════════════════════════════════════════
# WHAT IS DELIBERATELY NOT COPIED, AND WHY — measured against the live account 2026-11-18
# ══════════════════════════════════════════════════════════════════════════════════════════
#
# A first run of `discover` proposed creating 236 things, and the great majority were NOISE
# rather than estate. Two families, both of which AWS creates on demand in whatever account
# you use the service in:
#
#   90 of 103 IAM roles were AWS/console-generated:
#       23  Amazon-Bedrock-IAM-Role-<timestamp>            console "create role" for Bedrock
#       22  AmazonSageMakerBedrockModelConsumptionRole-*    SageMaker auto-creates per model
#       12  AmazonBedrockAgentCoreSDKRuntime-*             the AgentCore SDK creates these
#       11  AmazonBedrockAgentCoreSDKCodeBuild-*           likewise
#        5  ...VideoConsumptionRole-*, 4 KnowledgeBase, 2 Agents execution roles
#
#   47 log groups were `/aws/vendedlogs/`, which are SERVICE-MANAGED: AgentCore and Step
#       Functions create them when a runtime or state machine actually runs.
#
# COPYING EITHER IS WORSE THAN SKIPPING IT. A copied `AmazonSageMakerBedrockModelConsumptionRole-7c91...`
# in the demo account trusts nothing useful and grants access to resources that do not
# exist there; a pre-created empty `/aws/vendedlogs/` group is a shell that the real
# service would have made correctly on first use. And AVA'S OWN ACCESS DOES NOT COME FROM
# THESE AT ALL — it comes from the `ava-govern-role.yaml` CloudFormation stack, which the
# `access` command deploys and then verifies grant-by-grant.
#
# So the filters below are narrow and POSITIVE (what AVA owns) rather than broad and
# negative (everything that mentions Bedrock). A negative filter would have to be extended
# every time AWS invents another auto-created role family.

#: Roles AVA itself owns. POSITIVE match: a role is copied only if it is recognisably ours.
AVA_ROLE_PREFIXES = ("AVAGovern", "AVAGovernTask", "ava-", "AVA-")

#: Log-group prefixes that are SERVICE-MANAGED and must not be pre-created.
SERVICE_MANAGED_LOG_PREFIXES = ("/aws/vendedlogs/",)

#: Scan cap per table. Measured 2026-11-18: the whole estate is 265 items over 23 tables,
#: so this is a runaway guard rather than a real limit. If it ever binds, the manifest
#: says so as a gap instead of silently carrying a partial table — a partially-seeded
#: table is worse than an empty one, because it looks complete.
SCAN_LIMIT = 5000


def _scan_all(ddb, table: str) -> tuple[List[Dict], bool]:
    """-> (items, truncated). Paginates; `truncated` is True if SCAN_LIMIT bound."""
    items: List[Dict] = []
    kwargs: Dict[str, Any] = {"TableName": table}
    while True:
        resp = ddb.scan(**kwargs)
        items.extend(resp.get("Items", []))
        key = resp.get("LastEvaluatedKey")
        if not key or len(items) >= SCAN_LIMIT:
            return items, bool(key) and len(items) >= SCAN_LIMIT
        kwargs["ExclusiveStartKey"] = key


def export_dynamodb(session, region: str, m: Manifest) -> None:
    """AVA's own state. The single biggest win: small, fast, and it is most of the UI.

    Exports the RAW DynamoDB wire format (`{"S": "x"}` rather than `"x"`) deliberately, so
    the seed can `put_item` it back without a type round-trip. A convert-out/convert-in
    pass is where an `N` becomes a float and a `B` becomes mangled.
    """
    ddb = session.client("dynamodb", region_name=region)
    out: Dict[str, Any] = {"region": region, "tables": {}}
    try:
        names = [n for n in ddb.list_tables().get("TableNames", [])
                 if n.startswith(TABLE_PREFIX)]
    except Exception as e:  # noqa: BLE001
        m.add_gap("dynamodb_tables", f"could not list tables: {type(e).__name__}: {e}")
        return
    for name in sorted(names):
        try:
            desc = ddb.describe_table(TableName=name)["Table"]
            items, truncated = _scan_all(ddb, name)
        except Exception as e:  # noqa: BLE001
            m.add_gap("dynamodb_tables", f"{name}: {type(e).__name__}: {e}")
            continue
        if truncated:
            m.add_gap("dynamodb_tables",
                      f"{name}: more than {SCAN_LIMIT} items; export is PARTIAL and must "
                      f"not be seeded as if complete")
        out["tables"][name] = {
            "key_schema": desc.get("KeySchema", []),
            "attribute_definitions": desc.get("AttributeDefinitions", []),
            "billing_mode": (desc.get("BillingModeSummary") or {}).get(
                "BillingMode", "PAY_PER_REQUEST"),
            "global_secondary_indexes": [
                {"IndexName": g["IndexName"], "KeySchema": g["KeySchema"],
                 "Projection": g["Projection"]}
                for g in desc.get("GlobalSecondaryIndexes", []) or []
            ],
            "items": items,
            "item_count": len(items),
        }
    m.sections["dynamodb_tables"] = out


def export_guardrails(session, region: str, m: Manifest) -> None:
    """Guardrail CONFIGS, which are fully re-creatable from their description."""
    br = session.client("bedrock", region_name=region)
    rails: List[Dict] = []
    try:
        summaries = br.list_guardrails().get("guardrails", [])
    except Exception as e:  # noqa: BLE001
        m.add_gap("bedrock_guardrails", f"list failed: {type(e).__name__}: {e}")
        return
    for s in summaries:
        try:
            g = br.get_guardrail(guardrailIdentifier=s["id"], guardrailVersion="DRAFT")
        except Exception as e:  # noqa: BLE001
            m.add_gap("bedrock_guardrails", f"{s.get('name')}: {type(e).__name__}")
            continue
        rails.append({
            "name": g.get("name"),
            "description": g.get("description"),
            "blockedInputMessaging": g.get("blockedInputMessaging"),
            "blockedOutputsMessaging": g.get("blockedOutputsMessaging"),
            "topicPolicyConfig": g.get("topicPolicy"),
            "contentPolicyConfig": g.get("contentPolicy"),
            "wordPolicyConfig": g.get("wordPolicy"),
            "sensitiveInformationPolicyConfig": g.get("sensitiveInformationPolicy"),
            "contextualGroundingPolicyConfig": g.get("contextualGroundingPolicy"),
        })
    m.sections["bedrock_guardrails"] = {"region": region, "guardrails": rails}


def export_inference_profiles(session, region: str, m: Manifest) -> None:
    """AVA's application inference profiles, and the model each wraps.

    The MODEL is what matters for re-creation: a profile's `copyFrom` must name a real
    system profile or foundation model in the TARGET account, so the seed resolves that
    there rather than carrying a source ARN that would not exist.
    """
    br = session.client("bedrock", region_name=region)
    profiles: List[Dict] = []
    try:
        summaries = br.list_inference_profiles(
            typeEquals="APPLICATION", maxResults=100
        ).get("inferenceProfileSummaries", [])
    except Exception as e:  # noqa: BLE001
        m.add_gap("inference_profiles", f"list failed: {type(e).__name__}: {e}")
        return
    for s in summaries:
        name = s.get("inferenceProfileName", "")
        if not name.startswith("ava-"):
            continue  # a customer's own profile is not ours to recreate
        profiles.append({
            "name": name,
            "description": s.get("description"),
            "status": s.get("status"),
            "models": [m_.get("modelArn", "").split("/")[-1]
                       for m_ in s.get("models", []) or []],
        })
    m.sections["inference_profiles"] = {"region": region, "profiles": profiles}


def export_invocation_logging(session, region: str, m: Manifest) -> None:
    """The Bedrock logging CONFIG — the prerequisite for any activity generation.

    Carried because the demo account must have this on BEFORE traffic is generated, or the
    traffic is not recorded and the whole run produces nothing readable. That ordering is
    the most likely way to waste a pre-warm window.
    """
    br = session.client("bedrock", region_name=region)
    try:
        cfg = br.get_model_invocation_logging_configuration().get("loggingConfig") or {}
    except Exception as e:  # noqa: BLE001
        m.add_gap("bedrock_invocation_logging", f"{type(e).__name__}: {e}")
        return
    cw = cfg.get("cloudWatchConfig") or {}
    m.sections["bedrock_invocation_logging"] = {
        "region": region,
        "textDataDeliveryEnabled": cfg.get("textDataDeliveryEnabled"),
        "imageDataDeliveryEnabled": cfg.get("imageDataDeliveryEnabled"),
        "embeddingDataDeliveryEnabled": cfg.get("embeddingDataDeliveryEnabled"),
        "videoDataDeliveryEnabled": cfg.get("videoDataDeliveryEnabled"),
        "log_group": cw.get("logGroupName"),
        "s3_bucket": (cfg.get("s3Config") or {}).get("bucketName"),
        # The role ARN is tokenised, so the seed creates/uses a TARGET role rather than
        # pointing the demo account's logging at a live account's role.
        "role_arn": cw.get("roleArn"),
    }


def export_log_groups(session, region: str, m: Manifest) -> None:
    """Log group names, retention and whether a CMK is attached.

    Retention and encryption are carried so the demo account starts hardened rather than
    needing the fix that was applied to the source account on 2026-11-18, where one group
    had NO retention policy and was holding prompt bodies forever.
    """
    logs = session.client("logs", region_name=region)
    groups: List[Dict] = []
    skipped_service_managed: List[str] = []
    try:
        paginator = logs.get_paginator("describe_log_groups")
        for page in paginator.paginate():
            for g in page.get("logGroups", []):
                name = g["logGroupName"]
                if name.startswith(SERVICE_MANAGED_LOG_PREFIXES):
                    # SERVICE-MANAGED. AgentCore and Step Functions create these when a
                    # runtime or state machine actually runs, correctly configured. 47 of
                    # them in the source account; pre-creating empty shells is noise.
                    skipped_service_managed.append(name)
                    continue
                if not (name.startswith("/aws/bedrock") or "ava" in name.lower()
                        or "agentcore" in name.lower()):
                    continue
                groups.append({
                    "name": name,
                    "retentionInDays": g.get("retentionInDays"),
                    "has_cmk": bool(g.get("kmsKeyId")),
                    "storedBytes": g.get("storedBytes", 0),
                })
    except Exception as e:  # noqa: BLE001
        m.add_gap("log_groups", f"{type(e).__name__}: {e}")
        return
    m.sections["log_groups"] = {
        "region": region,
        "groups": groups,
        # COUNTED AND NAMED, not silently dropped. An operator comparing the two accounts
        # needs to know these exist in the source and were skipped on purpose.
        "service_managed_skipped": len(skipped_service_managed),
    }


def export_iam_roles(session, region: str, m: Manifest) -> None:
    """Role NAMES, trust policies and attached-policy names.

    INLINE POLICY DOCUMENTS ARE CARRIED; MANAGED POLICY ARNs ARE CARRIED BY NAME. An
    AWS-managed ARN resolves in any account, but a CUSTOMER-managed one does not, so it is
    recorded as a gap for the seed rather than written as an ARN that would fail to attach.
    """
    iam = session.client("iam")
    roles: List[Dict] = []
    skipped_not_ours = 0
    try:
        paginator = iam.get_paginator("list_roles")
        for page in paginator.paginate():
            for r in page.get("Roles", []):
                name = r["RoleName"]
                # POSITIVE MATCH ON WHAT AVA OWNS. The previous filter was
                # `"Bedrock" in name`, which pulled in 90 AWS/console-generated roles —
                # see the block comment at the top of this file for the families and why
                # copying them is worse than skipping them. A negative filter would need
                # extending every time AWS invents another auto-created role family.
                if not name.startswith(AVA_ROLE_PREFIXES):
                    skipped_not_ours += 1
                    continue
                entry: Dict[str, Any] = {
                    "name": name,
                    "description": r.get("Description", ""),
                    "assume_role_policy": r.get("AssumeRolePolicyDocument"),
                    "inline_policies": {},
                    "managed_policy_arns": [],
                }
                try:
                    for pn in iam.list_role_policies(RoleName=name).get("PolicyNames", []):
                        entry["inline_policies"][pn] = iam.get_role_policy(
                            RoleName=name, PolicyName=pn)["PolicyDocument"]
                    for ap in iam.list_attached_role_policies(
                            RoleName=name).get("AttachedPolicies", []):
                        entry["managed_policy_arns"].append(ap["PolicyArn"])
                except Exception as e:  # noqa: BLE001
                    m.add_gap("iam_roles", f"{name}: policies unreadable ({type(e).__name__})")
                roles.append(entry)
    except Exception as e:  # noqa: BLE001
        m.add_gap("iam_roles", f"{type(e).__name__}: {e}")
        return
    m.sections["iam_roles"] = {
        "roles": roles,
        # NAMED so the skip is visible: 90 of 103 roles in the source account are
        # AWS/console-generated and deliberately not ours to copy.
        "not_ours_skipped": skipped_not_ours,
    }


def export_alarms(session, region: str, m: Manifest) -> None:
    alarms: List[Dict] = []
    cw = session.client("cloudwatch", region_name=region)
    try:
        paginator = cw.get_paginator("describe_alarms")
        for page in paginator.paginate(AlarmNamePrefix="AVA-"):
            for a in page.get("MetricAlarms", []):
                alarms.append({
                    "name": a["AlarmName"], "description": a.get("AlarmDescription"),
                    "namespace": a.get("Namespace"), "metric": a.get("MetricName"),
                    "statistic": a.get("Statistic"), "period": a.get("Period"),
                    "threshold": a.get("Threshold"),
                    "comparison": a.get("ComparisonOperator"),
                    "evaluation_periods": a.get("EvaluationPeriods"),
                    "dimensions": a.get("Dimensions", []),
                    # Deliberately NOT carried: AlarmActions. A source SNS topic ARN would
                    # not exist in the target, and silently dropping the action is better
                    # than an alarm that fails to create — but it means demo alarms notify
                    # nobody, which `verify` reports rather than hides.
                })
    except Exception as e:  # noqa: BLE001
        m.add_gap("cloudwatch_alarms", f"{type(e).__name__}: {e}")
        return
    m.sections["cloudwatch_alarms"] = {"region": region, "alarms": alarms,
                                       "actions_dropped": True}


EXPORTERS = {
    "dynamodb_tables": export_dynamodb,
    "bedrock_guardrails": export_guardrails,
    "inference_profiles": export_inference_profiles,
    "bedrock_invocation_logging": export_invocation_logging,
    "log_groups": export_log_groups,
    "iam_roles": export_iam_roles,
    "cloudwatch_alarms": export_alarms,
}


def run_export(session, regions: List[str], table_region: str, account_id: str) -> Manifest:
    """Export every section. Regional kinds run per region; global ones run once."""
    m = Manifest(source_region=regions[0] if regions else "")
    # DynamoDB lives in the control-plane table region (tier 1), which is a SEPARATE
    # parameter from the govern region (tier 2) even when the two resolve to the same value.
    #
    # Corrected 2026-12-08: this said the table region "DIFFERS from the govern region on
    # this deployment (us-east-2 vs us-east-1)". The control-plane half was false. The
    # deployed control plane reads us-east-1 - measured 2026-12-07 from task definition
    # ava-cp-dev-110193-task:28 (all 4 running tasks on that revision set
    # AWS_REGION=us-east-1); not independently re-verified here - and both Terraform roots
    # default aws_region to us-east-1 (infrastructure/variables.tf:4,
    # environments/dev/variables.tf:59, read 2026-12-08). So on this deployment the two
    # COINCIDE at us-east-1. us-east-2 is the local-compose region only.
    #
    # Reading the tables from the wrong region is still the hazard, and it is worse than the
    # ResourceNotFoundException this comment used to promise: the fsi-control-plane-* tables
    # now exist in BOTH us-east-1 and us-east-2 with DIVERGED contents and overlapping item
    # ids, so a wrong-region Scan returns plausible, self-consistent, wrong rows instead of
    # raising. Pass --table-region explicitly for anything other than the deployment.
    export_dynamodb(session, table_region, m)
    export_iam_roles(session, regions[0], m)
    for region in regions:
        for key in ("bedrock_guardrails", "inference_profiles",
                    "bedrock_invocation_logging", "log_groups", "cloudwatch_alarms"):
            section_key = f"{key}:{region}"
            sub = Manifest()
            EXPORTERS[key](session, region, sub)
            if key in sub.sections:
                m.sections[section_key] = sub.sections[key]
            for gap in sub.gaps:
                m.add_gap(f"{gap['section']}:{region}", gap["reason"])
    # Tokenise LAST, over the whole structure, so no exporter has to remember to do it.
    m.sections = tokenise(m.sections, account_id, regions[0] if regions else "")
    return m
