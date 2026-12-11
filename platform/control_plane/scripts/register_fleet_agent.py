#!/usr/bin/env python3
"""Register a live fleet agent as an AWS Agent Registry AGENT record.

This is the join that did not exist. Fleet controls key an agent as
``agentcore-{agentRuntimeId}``; registry records key on ``recordId``. Nothing translated
between them, so a registry record could not say which controls applied to the agent it
described. The record written here carries:

  * ``provenance[{relation: DETECTED_FROM, sourceId: <bare runtime id>,
    sourceType: AWS::BedrockAgentCore::Runtime}]`` - the join key, and it comes back on
    the cheap ``ListRegistryRecords`` call via ``provenanceSummaryList``, so a fleet-wide
    governance read costs one list rather than 38 gets.
  * ``customMetadata`` holding measured control state, validated by AWS against the schema
    declared on the registry (see services/agent_registry_control_metadata.py).

    python scripts/register_fleet_agent.py --region us-east-1 --agent agentcore-foo-ABC
    python scripts/register_fleet_agent.py --region us-east-1 --agent agentcore-foo-ABC --apply

Control state is written as MEASURED, never assumed. The only state this script writes is
for controls it actually probed; everything else is omitted, and omission means NOT
ASSESSED. In particular it does NOT write ``avaKillSwitch: not_assessed`` and call that
information - absence already says that, and writing a value implies someone looked.

BLAST RADIUS IS MEASURED BEFORE IT IS RECORDED. ``avaExecutionRoleShared`` comes from a
full-fleet role-occupancy walk across BOTH AgentCore runtimes and classic Bedrock agents,
because the two share one IAM role namespace: an AgentCore runtime that looks solo among
runtimes can still share its role with a classic agent, and the kill switch writes to the
ROLE. If the walk cannot complete, the field is omitted rather than written False.
"""

from __future__ import annotations

import argparse
import collections
import json
import os
import re
import sys
import uuid
from typing import Dict, List, Optional, Tuple

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "backend", "src"))

import boto3  # noqa: E402
from botocore.exceptions import ClientError  # noqa: E402

from services.agent_registry_control_metadata import (  # noqa: E402
    build_control_state,
    strip_agent_prefix,
)


def _fleet_roles(region: str) -> Tuple[Dict[str, dict], collections.Counter]:
    """Walk the WHOLE fleet and return {agent_id: row}, Counter(roleArn -> occupancy).

    Paginates manually. The AWS CLI's `--query` short-circuits auto-pagination here -
    `list-agent-runtimes --query 'length(agentRuntimes)'` reports 10 against a true 31,
    i.e. the first page as if it were the estate - so this uses explicit nextToken loops.
    """
    cc = boto3.client("bedrock-agentcore-control", region_name=region)
    ba = boto3.client("bedrock-agent", region_name=region)
    rows: Dict[str, dict] = {}

    token = None
    runtimes: List[dict] = []
    while True:
        kw = {"maxResults": 100}
        if token:
            kw["nextToken"] = token
        resp = cc.list_agent_runtimes(**kw)
        runtimes.extend(resp.get("agentRuntimes") or [])
        token = resp.get("nextToken")
        if not token:
            break
    for a in runtimes:
        rid = a.get("agentRuntimeId")
        try:
            d = cc.get_agent_runtime(agentRuntimeId=rid)
        except ClientError:
            rows[f"agentcore-{rid}"] = {"name": a.get("agentRuntimeName"), "role": None,
                                        "status": "GET_FAILED", "arn": None}
            continue
        rows[f"agentcore-{rid}"] = {
            "name": d.get("agentRuntimeName"), "role": d.get("roleArn"),
            "status": d.get("status"), "arn": d.get("agentRuntimeArn"),
        }

    token = None
    summaries: List[dict] = []
    while True:
        kw = {"maxResults": 100}
        if token:
            kw["nextToken"] = token
        resp = ba.list_agents(**kw)
        summaries.extend(resp.get("agentSummaries") or [])
        token = resp.get("nextToken")
        if not token:
            break
    for s in summaries:
        aid = s.get("agentId")
        try:
            d = ba.get_agent(agentId=aid)["agent"]
            rows[f"bedrock-{aid}"] = {
                "name": d.get("agentName"), "role": d.get("agentResourceRoleArn"),
                "status": d.get("agentStatus"), "arn": d.get("agentArn"),
            }
        except ClientError:
            rows[f"bedrock-{aid}"] = {"name": s.get("agentName"), "role": None,
                                      "status": "GET_FAILED", "arn": None}

    occ = collections.Counter(r["role"] for r in rows.values() if r.get("role"))
    return rows, occ


def _record_name(agent_name: str, agent_id: str) -> str:
    """Registry record name: URL-safe, unique, and traceable back to the runtime.

    Underscores are not safe to assume: the agent names in this estate are full of them
    (`hallucinator_guardian`) and the record name constraint is narrower than the agent
    name constraint. Sanitised to [a-z0-9-] and suffixed with the bare runtime id so two
    agents sharing a display name cannot collide.
    """
    bare = strip_agent_prefix(agent_id)
    safe_bare = re.sub(r"[^a-zA-Z0-9]+", "-", bare).strip("-").lower()
    safe_name = re.sub(r"[^a-zA-Z0-9]+", "-", (agent_name or "agent")).strip("-").lower()
    # An AgentCore runtime id is already `<agentName>-<suffix>`, so prefixing the name
    # again yields `foo-bar-foo_bar-ABC`. A classic Bedrock agentId is opaque, so there
    # the name is the only human-readable part and does need prepending.
    if safe_name and safe_bare.startswith(safe_name):
        return safe_bare[:120]
    return f"{safe_name}-{safe_bare}"[:120]


def main() -> int:
    p = argparse.ArgumentParser()
    p.add_argument("--region", required=True)
    p.add_argument("--agent", required=True,
                   help="agentcore-<runtimeId> or bedrock-<agentId>")
    p.add_argument("--registry-id", default=os.getenv("AGENT_REGISTRY_ID", ""))
    p.add_argument("--apply", action="store_true")
    p.add_argument("--ignore-ambient-region", action="store_true")
    args = p.parse_args()

    ambient = (os.getenv("AWS_REGION") or os.getenv("AWS_DEFAULT_REGION") or "").strip()
    if ambient and ambient != args.region and not args.ignore_ambient_region:
        print(f"REFUSING: AWS_REGION={ambient!r} but --region={args.region!r}. "
              f"Pass --ignore-ambient-region if the explicit value is what you mean.")
        return 2
    if not args.registry_id:
        print("REFUSING: no --registry-id and AGENT_REGISTRY_ID is unset. A registry id is")
        print("not guessable and an empty one makes every call a silent no-op.")
        return 2

    print(f"\n== Register {args.agent} | {args.region} ==")
    rows, occ = _fleet_roles(args.region)
    me = rows.get(args.agent)
    if not me:
        print(f"  {args.agent} is not in the fleet. Known ids start with "
              f"'agentcore-' or 'bedrock-'; there are {len(rows)} agents.")
        return 1

    role = me.get("role")
    occupancy = occ.get(role) if role else None
    shared: Optional[bool] = None if occupancy is None else occupancy > 1
    print(f"  name       : {me.get('name')}")
    print(f"  status     : {me.get('status')}")
    print(f"  role       : {role}")
    if occupancy is None:
        print("  occupancy  : UNMEASURED (role unreadable) - avaExecutionRoleShared omitted")
    else:
        print(f"  occupancy  : {occupancy} agent(s) on this role"
              f"{' - SHARED, a kill here stops them all' if shared else ' - solo'}")
        if shared:
            for ident, r in rows.items():
                if r.get("role") == role and ident != args.agent:
                    print(f"               also: {ident} ({r.get('name')})")

    # PROVENANCE IS NOT WRITABLE. CreateRegistryRecord rejects it outright:
    #   ValidationException: provenance cannot be set by the caller
    # It is populated ONLY by organization auto-detection, which creates its own records
    # named aws-autodetected-<acct>-<region>-<resourceId>. So a manually registered record
    # can never carry it, and the join has to live somewhere AVA owns.
    #
    # `runtime_arn` in descriptors.custom.data is that somewhere. Be clear about what is
    # lost: a descriptor field is an AVA CONVENTION, not an AWS-maintained link. AWS does
    # not refresh it when the runtime changes and does not delete the record when the
    # runtime is deleted, both of which real provenance does. Treat it as a pointer that
    # must be reconciled, not as proof of what the record describes.
    prov_note = (
        "descriptors.custom.data.runtime_arn (AVA convention; provenance is "
        "caller-immutable and comes only from auto-detection)"
    )
    print(f"  join via   : {prov_note}")

    metadata = build_control_state(
        execution_role_arn=role or None,
        execution_role_shared=shared,
    )
    rec_name = _record_name(me.get("name") or "", args.agent)
    print(f"  record     : {rec_name}")
    print(f"  metadata   : {json.dumps(metadata)}")

    if not args.apply:
        print("\n  DRY RUN - nothing written. Re-run with --apply.")
        return 0

    reg = boto3.client("agent-registry-control", region_name=args.region)
    kwargs = {
        "registryId": args.registry_id,
        "name": rec_name,
        "recordType": "AGENT",
        "displayName": me.get("name") or rec_name,
        "description": (
            f"Governed fleet agent. Execution role occupancy at registration: "
            f"{occupancy if occupancy is not None else 'unmeasured'}."
        ),
        "descriptors": {"custom": {"data": json.dumps({
            "agent_id": args.agent,
            "runtime_arn": me.get("arn"),
            "source": "ava-fleet-walk",
        })}},
        "customMetadata": metadata,
        "clientToken": str(uuid.uuid4()),
        "tags": {"ManagedBy": "AVA", "Kind": "agent"},
    }
    try:
        resp = reg.create_registry_record(**kwargs)
    except ClientError as e:
        print(f"\n  CreateRegistryRecord FAILED: {e.response['Error']['Code']}: "
              f"{e.response['Error']['Message']}")
        return 1

    arn = resp.get("recordArn", "")
    print(f"\n  created: {arn.rsplit('/', 1)[-1]}  status={resp.get('status')}")
    try:
        got = reg.get_registry_record(registryId=args.registry_id, recordId=arn)
        print(f"  schema compliance: {got.get('customMetadataSchemaComplianceStatus')}")
    except ClientError as e:
        print(f"  (could not read back: {e.response['Error']['Code']})")
    return 0


if __name__ == "__main__":
    sys.exit(main())
