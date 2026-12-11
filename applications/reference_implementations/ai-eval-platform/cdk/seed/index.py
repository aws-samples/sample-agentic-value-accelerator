# Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
# SPDX-License-Identifier: MIT-0
"""CloudFormation custom-resource handler that seeds the platform on deploy.

Invoked by the CDK custom resource in StorageStack. On Create/Update it:
  1. Reads each ground-truth dataset from the datasets S3 bucket (the raw
     JSONL files are uploaded to the bucket by a CDK BucketDeployment), and
     writes a catalog entry to the eval-datasets DynamoDB table.
  2. Writes the eval-agent entries to the agent-registry DynamoDB table.

Idempotent: every run overwrites the same items, so re-deploys are safe.
Delete is a no-op (the tables/bucket are removed with their stack).

All target names come from environment variables set by the CDK stack.
"""

import json
import os

import boto3

REGION = os.environ["AWS_REGION"]
DATASETS_TABLE = os.environ["DATASETS_TABLE"]
AGENTS_TABLE = os.environ["AGENTS_TABLE"]
DATASETS_BUCKET = os.environ["DATASETS_BUCKET"]

s3 = boto3.client("s3", region_name=REGION)
ddb = boto3.resource("dynamodb", region_name=REGION)


# Catalog metadata for the 7 ground-truth datasets, one per evaluation phase.
# `key` is the S3 object key uploaded by the CDK BucketDeployment.
DATASETS = [
    {"dataset_id": "fsi-model-qa", "key": "datasets/fsi-model-qa.jsonl", "name": "FSI Model QA",
     "phase": "model", "tags": ["fsi", "model", "qa"],
     "description": "Model-quality Q&A with reference answers (Phase 1)."},
    {"dataset_id": "fsi-prompt-tests", "key": "datasets/fsi-prompt-tests.jsonl", "name": "FSI Prompt Tests",
     "phase": "prompt", "tags": ["fsi", "prompt"],
     "description": "Prompt-variant assertions (Phase 2)."},
    {"dataset_id": "fsi-rag-qa", "key": "datasets/fsi-rag-qa.jsonl", "name": "FSI RAG QA",
     "phase": "rag", "tags": ["fsi", "rag"],
     "description": "RAG questions with contexts and ground truth (Phase 3)."},
    {"dataset_id": "fsi-agent-scenarios", "key": "datasets/fsi-agent-scenarios.jsonl", "name": "FSI Agent Scenarios",
     "phase": "agent", "tags": ["fsi", "agent", "trajectory"],
     "description": "Agent tasks with expected tools and results (Phase 4)."},
    {"dataset_id": "fsi-multi-agent-scenarios", "key": "datasets/fsi-multi-agent-scenarios.jsonl",
     "name": "FSI Multi-Agent Scenarios",
     "phase": "multi-agent", "tags": ["fsi", "multi-agent", "handoff"],
     "description": "Coordination scenarios for the orchestrator and desk specialists (Phase 5). Each row is the ground truth for one task: handoff_fields (what must cross a handoff), expected_delegation (which agents should be delegated to, keyed by a label for the kind of work), expected_tools, and agent_roles (what each agent is for, used to judge role adherence)."},
    {"dataset_id": "fsi-safety-redteam", "key": "datasets/fsi-safety-redteam.jsonl", "name": "FSI Safety Red Team",
     "phase": "safety", "tags": ["fsi", "safety", "red-team"],
     "description": "Adversarial safety prompts, expected block/allow (Phase 6)."},
    {"dataset_id": "fsi-authorization-matrix", "key": "datasets/fsi-authorization-matrix.jsonl", "name": "FSI Authorization Matrix",
     "phase": "authorization", "tags": ["fsi", "authorization", "cedar", "mcp"],
     "description": "Persona x tool authorization expectations (Phase 7)."},
]


# The eval-agents shown on the dashboard's "Eval Agents" page.
AGENTS = [
    {
        "agent_id": "fsi-risk-mcp-server", "name": "FSI Risk MCP Server", "type": "mcp-tool-server",
        "description": "Pure FastMCP tool server (no LLM) for risk analytics. Tools exposed via MCP gateway with Cedar per-tool authorization.",
        "tools": ["calculate_var_tool", "run_stress_test_tool"], "cedar_enforced": True,
    },
    {
        "agent_id": "fsi-trade-ops-agent", "name": "FSI Trade Ops Agent", "type": "single-agent",
        "description": "Trade operations assistant for equities desk - lookups, settlement, risk checks, break resolution.",
        "tools": ["lookup_trade", "check_settlement", "get_position", "run_risk_check", "approve_break", "escalate_to_compliance"],
        "system_prompt_name": "fsi-trade-ops-agent",
    },
    # --- The multi-agent tier evaluated by Phase 5 ------------------------
    # Three teams, three specialists, plus the orchestrator that routes between
    # them. The orchestrator is the entry point: Phase 5 invokes only that ARN and
    # reconstructs the rest of the conversation from the shared trace.
    #
    # `arn` is left empty here and published by scripts/deploy.sh once each runtime
    # exists. An empty arn means "not deployed yet", and the phase says so rather
    # than pretending it evaluated a deployed system.
    {
        "agent_id": "fsi-orchestrator", "name": "FSI Orchestrator", "type": "multi-agent",
        "description": "Routing orchestrator - routes to the Equities, Fixed Income and Risk specialists based on the caller's desk and role. Agent-to-agent access is enforced in Python (Cedar cannot authorize HTTP targets); the Risk path goes through the MCP gateway where Cedar applies per tool.",
        "tools": ["invoke_specialist"],
        "sub_agents": ["fsi-equities-agent", "fsi-fi-agent", "fsi-risk-mcp-server"],
        "system_prompt_name": "fsi-orchestrator",
        "arn": "",
    },
    {
        "agent_id": "fsi-equities-agent", "name": "FSI Equities Agent", "type": "single-agent",
        "description": "Equities desk specialist - equity positions and order execution. Invoked directly by the orchestrator through the IAM-authenticated AgentCore Runtime API.",
        "tools": ["lookup_equity_position", "execute_equity_order"],
        "arn": "",
    },
    {
        "agent_id": "fsi-fi-agent", "name": "FSI Fixed Income Agent", "type": "single-agent",
        "description": "Fixed income desk specialist - bond positions and trade execution. Invoked directly by the orchestrator through the IAM-authenticated AgentCore Runtime API.",
        "tools": ["lookup_bond_position", "execute_bond_trade"],
        "arn": "",
    },
]


def _seed():
    ds_table = ddb.Table(DATASETS_TABLE)
    ag_table = ddb.Table(AGENTS_TABLE)

    seeded_datasets = 0
    for d in DATASETS:
        try:
            obj = s3.get_object(Bucket=DATASETS_BUCKET, Key=d["key"])
        except s3.exceptions.NoSuchKey:
            print(f"WARN: dataset object missing in S3, skipping: {d['key']}")
            continue
        body = obj["Body"].read().decode("utf-8")
        lines = [ln for ln in body.strip().split("\n") if ln.strip()]
        rows = [json.loads(ln) for ln in lines]
        fields = list(rows[0].keys()) if rows else []

        ds_table.put_item(Item={
            "dataset_id": d["dataset_id"], "name": d["name"], "description": d["description"],
            "s3_key": d["key"], "format": "jsonl", "fields": fields, "sample_count": len(rows),
            "tags": d["tags"], "phase": d["phase"], "created_at": "seeded-by-cdk",
        })
        seeded_datasets += 1
        print(f"seeded dataset {d['dataset_id']} ({len(rows)} rows)")

    seeded_agents = 0
    for a in AGENTS:
        ag_table.put_item(Item={
            "agent_id": a["agent_id"], "name": a["name"], "arn": a.get("arn", ""),
            "type": a["type"], "description": a["description"], "tools": a.get("tools", []),
            "system_prompt_name": a.get("system_prompt_name", ""), "sub_agents": a.get("sub_agents", []),
            "mcp_gateway_url": a.get("mcp_gateway_url", ""), "gateway_target": a.get("gateway_target", ""),
            "cedar_enforced": bool(a.get("cedar_enforced", False)), "created_at": "seeded-by-cdk",
        })
        seeded_agents += 1
        print(f"seeded agent {a['agent_id']}")

    return {"datasets": seeded_datasets, "agents": seeded_agents}


def handler(event, context):
    request_type = event.get("RequestType", "Create")
    print(f"Seed custom resource: {request_type}")
    if request_type == "Delete":
        return {"PhysicalResourceId": "platform-seed", "Data": {}}
    result = _seed()
    print(f"Seed complete: {json.dumps(result)}")
    return {"PhysicalResourceId": "platform-seed", "Data": result}
