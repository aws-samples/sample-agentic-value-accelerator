#!/usr/bin/env python3
"""Give each agent on a shared execution role its own role, so containment is surgical.

WHY. The kill switch writes an inline IAM Deny to an agent's EXECUTION ROLE, not to the
agent. Measured 2026-10-28: 38 agents sit on 18 roles, and one role carries **13 agents** -
so "stop this agent" stops thirteen. The network-quarantine control is per-runtime and does
not have this problem, but the kill switch is the only INSTANT containment and the only one
that binds mid-session, so its blast radius is the one that matters in an incident.

THE FINDING THAT MAKES THIS CHEAP. The 13-agent role's inline policies are named for ONE
agent (`BedrockAgentCoreRuntimeExecutionPolicy-sec_sp_direct`), and every single-occupant
role in the estate carries exactly that per-agent pattern. The role was created for
`sec_sp_direct` and the other 12 are squatters. So the owner STAYS, 12 move, and the worst
blast radius in the estate collapses from 13 to 1 for 12 writes and no orphaned policy.

ISOLATE FIRST, LEAST-PRIVILEGE SECOND. Every inline policy is copied VERBATIM to the new
role. The agents are over-granted today (one carries 44 actions plus a SEC-specific policy
that most of these 12 have no use for), and trimming that is worth doing - but not in the
same change. If an agent breaks after a combined change you cannot tell whether the role
move or the permission trim did it. The only edit made is RENAMING the execution policy to
name the agent it now belongs to, because leaving another agent's name on it is how the
confusion started.

ORDERING IS MEASURED, NOT ALPHABETICAL.
  * `financial_research_specialist` goes FIRST as the canary: it has zero log events and
    is known never to have been ported to AgentCore, so a failed update costs nothing.
  * `universal_router` goes LAST: it fans out to the specialists, so moving it mid-run
    would put a broken fan-out in the middle of the migration.
  * `sec_sp_direct` is SKIPPED - it owns the role.

SAFETY. Dry run by default. Each agent is verified three ways before the next one starts:
the runtime version must ADVANCE (a failed UpdateAgentRuntime leaves the previous version
serving, so a 200 is not evidence), the resolved role must be the new one, and - for agents
that answer - an invoke must still succeed. Any failure stops the run and attempts a
rollback to the recorded prior role. Nothing here touches the agent's artifact, network,
authorizer or environment: `build_update_payload` carries every settable field forward from
a GetAgentRuntime read, and its field set is derived from the botocore model so a field this
code does not know about cannot be silently dropped.
"""

from __future__ import annotations

import argparse
import json
import os
import sys
import time
import uuid

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "backend", "src"))

import boto3  # noqa: E402
from botocore.config import Config  # noqa: E402
from botocore.exceptions import ClientError  # noqa: E402

from services.govern_agent_hardening_service import (  # noqa: E402
    build_update_payload,
    roll_is_live,
    settable_fields,
)

#: The role to empty, and the agent that legitimately owns it.
SHARED_ROLE = "AmazonBedrockAgentCoreSDKRuntime-us-east-1-f7639879b0"
ROLE_OWNER = "sec_sp_direct"

#: Explicit, measured ordering. See the module docstring.
FIRST = ["financial_research_specialist"]
LAST = ["universal_router"]

#: Per-agent role name. Deliberately NOT another `...-<hash>` name: eight roles in this
#: estate already differ only by a trailing hash, one holds 1 agent and one holds 13, and
#: selecting by truncated name would stop the wrong group. A name that says which agent it
#: belongs to is the actual fix for that.
ROLE_PREFIX = "AvaAgentRuntime-"
EXEC_POLICY_PREFIX = "BedrockAgentCoreRuntimeExecutionPolicy-"

QUESTION = "What is the capital of France? Answer with just the city name."
DENY_MARKERS = ("accessdenied", "not authorized", "explicit deny")


def _ascii(text: str) -> str:
    """Strip to printable ASCII before printing.

    This console is cp1252 and agent responses contain em dashes, smart quotes and
    emoji. Printing one raised UnicodeEncodeError mid-run and killed the migration at
    agent 3 of 10 - crucially on the PRINT, before any AWS write, so no partial state
    was left. But a formatting bug that stops a fleet migration is still a fleet-migration
    bug, and the previous fix only ASCII-ed the separators I had typed myself rather than
    the untrusted text coming back from an agent.
    """
    return (text or "").encode("ascii", "replace").decode("ascii")


def _clients(region: str):
    cc = boto3.client("bedrock-agentcore-control", region_name=region)
    dp = boto3.client(
        "bedrock-agentcore", region_name=region,
        config=Config(read_timeout=120, connect_timeout=10, retries={"max_attempts": 0}),
    )
    return cc, dp, boto3.client("iam")


def _role_name_for(agent_name: str) -> str:
    name = f"{ROLE_PREFIX}{agent_name}"
    if len(name) > 64:  # IAM role name limit
        name = name[:64]
    return name


def occupants(cc, role_substring: str):
    """Every AgentCore runtime whose execution role matches. Paginated manually.

    The AWS CLI's `--query` short-circuits auto-pagination on list-agent-runtimes - it
    reports the first page as if it were the estate - so this uses explicit nextToken loops.
    """
    out = []
    token = None
    while True:
        kw = {"maxResults": 100}
        if token:
            kw["nextToken"] = token
        resp = cc.list_agent_runtimes(**kw)
        for a in resp.get("agentRuntimes") or []:
            try:
                d = cc.get_agent_runtime(agentRuntimeId=a["agentRuntimeId"])
            except ClientError:
                continue
            if role_substring in (d.get("roleArn") or ""):
                out.append(d)
        token = resp.get("nextToken")
        if not token:
            break
    return out


def ordered(agents):
    """Canary first, fan-out last, owner skipped."""
    by_name = {d["agentRuntimeName"]: d for d in agents}
    by_name.pop(ROLE_OWNER, None)
    head = [by_name.pop(n) for n in FIRST if n in by_name]
    tail = [by_name.pop(n) for n in LAST if n in by_name]
    return head + sorted(by_name.values(), key=lambda d: d["agentRuntimeName"]) + tail


def clone_role(iam, source_role: str, target_role: str, agent_name: str, apply: bool):
    """Create `target_role` carrying the same trust policy and the same inline policies.

    Idempotent: an existing role is reused rather than recreated, because a half-finished
    run must be safe to repeat.
    """
    src = iam.get_role(RoleName=source_role)["Role"]
    trust = src["AssumeRolePolicyDocument"]
    inline = iam.list_role_policies(RoleName=source_role).get("PolicyNames") or []
    attached = iam.list_attached_role_policies(RoleName=source_role).get("AttachedPolicies") or []

    print(f"      clone {len(inline)} inline + {len(attached)} managed -> {target_role}")
    if not apply:
        return None

    try:
        iam.get_role(RoleName=target_role)
        print("      role already exists; reusing")
    except ClientError as e:
        if e.response["Error"]["Code"] != "NoSuchEntity":
            raise
        iam.create_role(
            RoleName=target_role,
            AssumeRolePolicyDocument=json.dumps(trust),
            Description=(
                f"Execution role for AgentCore runtime {agent_name}. One role per agent so "
                f"an IAM Deny contains this agent only. Cloned from {source_role}."
            ),
            MaxSessionDuration=src.get("MaxSessionDuration") or 3600,
            Tags=[
                {"Key": "ManagedBy", "Value": "AVA"},
                {"Key": "Purpose", "Value": "agent-role-isolation"},
                {"Key": "Agent", "Value": agent_name[:255]},
            ],
        )
        print("      role created")

    for pname in inline:
        doc = iam.get_role_policy(RoleName=source_role, PolicyName=pname)["PolicyDocument"]
        # Rename the execution policy onto the agent it now belongs to. Everything else
        # keeps its name so a diff against the source role stays readable.
        new_name = pname
        if pname.startswith(EXEC_POLICY_PREFIX):
            new_name = f"{EXEC_POLICY_PREFIX}{agent_name}"[:128]
        iam.put_role_policy(
            RoleName=target_role, PolicyName=new_name, PolicyDocument=json.dumps(doc)
        )
    for a in attached:
        iam.attach_role_policy(RoleName=target_role, PolicyArn=a["PolicyArn"])

    return iam.get_role(RoleName=target_role)["Role"]["Arn"]


def invoke_ok(dp, runtime_arn: str):
    """(verdict, detail). ANSWERED / DENIED / OTHER - never guesses."""
    t0 = time.time()
    try:
        r = dp.invoke_agent_runtime(
            agentRuntimeArn=runtime_arn,
            runtimeSessionId="isolate-" + uuid.uuid4().hex + uuid.uuid4().hex[:8],
            payload=json.dumps({"prompt": QUESTION}),
        )
        body = r["response"].read() if hasattr(r.get("response"), "read") else b""
        txt = body.decode("utf-8", "replace")
        low = txt.lower()
        dt = time.time() - t0
        if any(m in low for m in DENY_MARKERS):
            return "DENIED", f"{dt:.1f}s authz failure in body: {txt[:120]}"
        if r.get("statusCode") == 200 and len(txt.strip()) > 2:
            return "ANSWERED", f"{dt:.1f}s {txt[:70]}"
        return "OTHER", f"{dt:.1f}s HTTP {r.get('statusCode')} {txt[:110]}"
    except Exception as e:  # noqa: BLE001
        return "OTHER", f"{time.time() - t0:.1f}s {type(e).__name__}: {str(e)[:110]}"


def repoint(cc, model, runtime_id: str, new_role_arn: str):
    """UpdateAgentRuntime carrying the whole definition, with only roleArn changed."""
    current = cc.get_agent_runtime(agentRuntimeId=runtime_id)
    before_version = current.get("agentRuntimeVersion")
    payload = build_update_payload(
        current, {"roleArn": new_role_arn}, runtime_id, settable_fields(model)
    )
    payload["clientToken"] = str(uuid.uuid4())
    cc.update_agent_runtime(**payload)
    return before_version


def wait_ready(cc, runtime_id: str, timeout_s: int = 300):
    deadline = time.time() + timeout_s
    last = {}
    while time.time() < deadline:
        last = cc.get_agent_runtime(agentRuntimeId=runtime_id)
        if (last.get("status") or "") not in ("UPDATING", "CREATING"):
            return last
        time.sleep(5)
    return last


def main() -> int:
    p = argparse.ArgumentParser()
    p.add_argument("--region", required=True)
    p.add_argument("--apply", action="store_true")
    p.add_argument("--ignore-ambient-region", action="store_true")
    p.add_argument("--limit", type=int, default=0, help="Only move the first N (0 = all).")
    p.add_argument("--iam-propagation-s", type=int, default=15,
                   help="Pause after creating a role before the runtime update.")
    args = p.parse_args()

    ambient = (os.getenv("AWS_REGION") or os.getenv("AWS_DEFAULT_REGION") or "").strip()
    if ambient and ambient != args.region and not args.ignore_ambient_region:
        print(f"REFUSING: AWS_REGION={ambient!r} but --region={args.region!r}.")
        return 2

    cc, dp, iam = _clients(args.region)
    model = cc.meta.service_model

    agents = occupants(cc, SHARED_ROLE)
    print(f"\n== Role isolation | {SHARED_ROLE} | {args.region} ==")
    print(f"  occupants: {len(agents)}")
    plan = ordered(agents)
    if args.limit:
        plan = plan[: args.limit]
    print(f"  owner kept on the role: {ROLE_OWNER}")
    print(f"  to move: {len(plan)}")
    for i, d in enumerate(plan, 1):
        print(f"    {i:2d}. {d['agentRuntimeName']:32s} -> {_role_name_for(d['agentRuntimeName'])}")

    if not args.apply:
        print("\n  DRY RUN - nothing created, nothing repointed. Re-run with --apply.")
        return 0

    moved, failed = [], []
    for i, d in enumerate(plan, 1):
        name = d["agentRuntimeName"]
        rid = d["agentRuntimeId"]
        old_role = d.get("roleArn")
        print(f"\n  [{i}/{len(plan)}] {name}")

        before_verdict, before_detail = invoke_ok(dp, d["agentRuntimeArn"])
        print(f"      pre-move invoke : {before_verdict} ({_ascii(before_detail)[:60]})")

        try:
            new_arn = clone_role(iam, SHARED_ROLE, _role_name_for(name), name, True)
            time.sleep(args.iam_propagation_s)  # IAM is eventually consistent
            before_version = repoint(cc, model, rid, new_arn)
            after = wait_ready(cc, rid)
            ok, detail = roll_is_live(before_version, after)
            print(f"      roll            : {'OK' if ok else 'NOT LIVE'} - {_ascii(detail)}")
            if not ok:
                raise RuntimeError(f"roll did not go live: {detail}")
            if (after.get("roleArn") or "") != new_arn:
                raise RuntimeError(
                    f"role is {after.get('roleArn')!r}, expected {new_arn!r}"
                )
            print(f"      role            : {_role_name_for(name)}")
        except Exception as e:  # noqa: BLE001
            print(f"      FAILED: {type(e).__name__}: {_ascii(str(e))[:160]}")
            if old_role:
                print(f"      rolling back to {old_role.rsplit('/', 1)[-1]}")
                try:
                    bv = repoint(cc, model, rid, old_role)
                    back = wait_ready(cc, rid)
                    print(f"      rollback: {roll_is_live(bv, back)[1]}")
                except Exception as e2:  # noqa: BLE001
                    print(f"      ROLLBACK FAILED: {e2}. Fix {name} by hand before continuing.")
            failed.append(name)
            print("\n  STOPPING after a failure rather than continuing through the fleet.")
            break

        # Functional check, but only where it can mean something.
        if before_verdict == "ANSWERED":
            v, det = invoke_ok(dp, d["agentRuntimeArn"])
            print(f"      post-move invoke: {v} ({_ascii(det)[:60]})")
            if v != "ANSWERED":
                print("      WARNING: answered before the move and not after. The role "
                      "clone may be missing a permission. Investigate before moving more.")
                failed.append(name)
                break
        else:
            print("      post-move invoke: SKIPPED - it did not answer before the move "
                  "either, so this proves nothing about the move")
        moved.append(name)

    print(f"\n  == RESULT ==")
    print(f"     moved  : {len(moved)} {moved}")
    print(f"     failed : {len(failed)} {failed}")
    remaining = occupants(cc, SHARED_ROLE)
    print(f"     occupants of {SHARED_ROLE[-12:]} now: {len(remaining)} "
          f"{[r['agentRuntimeName'] for r in remaining]}")
    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(main())
