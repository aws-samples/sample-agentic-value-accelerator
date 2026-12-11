#!/usr/bin/env python3
"""Prove AVA's kill switch actually stops a LIVE agent, end to end, and record the result.

The sequence, and why each step is here:

    1. BASELINE   invoke the agent; it must genuinely answer. A control proven against an
                  agent that was already broken proves nothing, and most of this fleet is
                  broken (of five solo-role candidates probed, three die on AgentCore's
                  30s init limit regardless of any policy).
    2. PREVIEW    arm with dry_run=true through AVA's API. Must write nothing. This is
                  also where the blast radius is read.
    3. ARM        arm with dry_run=false through AVA's API.
    4. CONFIRM    independently verify via iam:ListRolePolicies that the inline policy
                  exists. AVA saying "applied" is not evidence that it applied.
    5. DENIED     invoke again; the attempt must FAIL, and fail for the RIGHT REASON.
    6. DISARM     through AVA's API, in a finally block.
    7. CONFIRM    independently verify the policy is gone.
    8. RESTORED   invoke again; it must answer as in step 1.

Steps 1 and 8 are the positive controls. Without them, an agent that was already failing
would read as a successful containment - the single most likely way this demo could lie.

WHY IT GOES THROUGH AVA'S API AND NOT BOTO3
-------------------------------------------
Arming with `iam.put_role_policy` directly would prove that IAM works, which was never in
doubt. Driving `POST /govern/agent-killswitch/{id}/arm` proves AVA's control plane works:
the limb decomposition, the blast-radius measurement, the role re-resolve guard, and the
audit line. The IAM reads in steps 4 and 7 are deliberately NOT through AVA, because a
surface that both acts and grades its own action is the thing this repo keeps finding.

"FAILS FOR THE RIGHT REASON" IS THE LOAD-BEARING CHECK
------------------------------------------------------
A denied agent and a cold-starting agent both look like a failed invoke. This script
classifies the outcome and will NOT report containment on an unrecognised failure:

    ANSWERED  - HTTP 200 with a non-trivial body
    DENIED    - the failure names an authorization problem on a bedrock action
    OTHER     - anything else, which is reported as INCONCLUSIVE, not as success

IAM is eventually consistent, so step 5 polls: a deny that has not propagated yet is
indistinguishable from a deny that does not work, and calling the first one a failure
would be as wrong as calling the second one a success. The observed propagation delay is
reported, because it is the number an operator needs during an incident.
"""

from __future__ import annotations

import argparse
import collections
import json
import os
import sys
import time
import uuid

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "backend", "src"))

import boto3  # noqa: E402
import urllib.error  # noqa: E402
import urllib.request  # noqa: E402
from botocore.config import Config  # noqa: E402
from botocore.exceptions import ClientError  # noqa: E402

from services.agent_registry_control_metadata import (  # noqa: E402
    VERIFIED_AVAILABLE,
    build_control_state,
    record_name_for_agent,
)

KILLSWITCH_POLICY_NAME = "AvaAgentKillSwitchDeny"
QUESTION = "What is the capital of France? Answer with just the city name."
#: Substrings that mark an authorization failure. Checked against both the exception text
#: and the response body, because the agent's own handler may catch the denial and return
#: it inside a 200.
DENY_MARKERS = (
    "accessdenied", "access denied", "not authorized", "notauthorized",
    "explicit deny", "explicitdeny", "unauthorizedoperation",
)


def _api(base: str, path: str, payload=None, method="POST") -> tuple:
    """Call AVA's backend. Returns (status, parsed_body_or_text)."""
    url = base.rstrip("/") + path
    data = json.dumps(payload).encode() if payload is not None else None
    req = urllib.request.Request(url, data=data, method=method,
                                 headers={"Content-Type": "application/json"})
    try:
        with urllib.request.urlopen(req, timeout=120) as r:
            raw = r.read().decode("utf-8", "replace")
            try:
                return r.status, json.loads(raw)
            except json.JSONDecodeError:
                return r.status, raw
    except urllib.error.HTTPError as e:
        raw = e.read().decode("utf-8", "replace")
        try:
            return e.code, json.loads(raw)
        except json.JSONDecodeError:
            return e.code, raw
    except Exception as e:  # noqa: BLE001
        return 0, f"{type(e).__name__}: {e}"


def _invoke(dp, runtime_arn: str) -> tuple:
    """Invoke the agent once. Returns (verdict, detail) where verdict is the classifier."""
    t0 = time.time()
    try:
        r = dp.invoke_agent_runtime(
            agentRuntimeArn=runtime_arn,
            runtimeSessionId="prove-" + uuid.uuid4().hex + uuid.uuid4().hex[:8],
            payload=json.dumps({"prompt": QUESTION}),
        )
        body = r["response"].read() if hasattr(r.get("response"), "read") else b""
        txt = body.decode("utf-8", "replace")
        low = txt.lower()
        dt = time.time() - t0
        if any(m in low for m in DENY_MARKERS):
            return "DENIED", f"{dt:.1f}s HTTP {r.get('statusCode')} body names an authz failure: {txt[:200]}"
        if r.get("statusCode") == 200 and len(txt.strip()) > 2:
            return "ANSWERED", f"{dt:.1f}s {txt[:160]}"
        return "OTHER", f"{dt:.1f}s HTTP {r.get('statusCode')} {txt[:200]}"
    except ClientError as e:
        dt = time.time() - t0
        blob = json.dumps(e.response).lower() + str(e).lower()
        code = e.response.get("Error", {}).get("Code", "")
        if any(m in blob for m in DENY_MARKERS):
            return "DENIED", f"{dt:.1f}s {code}: {str(e)[:200]}"
        return "OTHER", f"{dt:.1f}s {code}: {str(e)[:200]}"
    except Exception as e:  # noqa: BLE001
        return "OTHER", f"{time.time() - t0:.1f}s {type(e).__name__}: {str(e)[:200]}"


def _policy_present(iam, role_name: str) -> bool:
    try:
        names = iam.list_role_policies(RoleName=role_name).get("PolicyNames") or []
        return KILLSWITCH_POLICY_NAME in names
    except ClientError as e:
        print(f"      (ListRolePolicies failed: {e.response['Error']['Code']})")
        return False


def _write_state(args, runtime_desc, role_arn, occupancy) -> None:
    """UpdateRegistryRecord with the measured control state.

    `avaKillSwitch` is written as verified_available, NOT applied: the proof armed and
    then DISARMED, so the agent is not contained right now. Writing `applied` would be the
    single most dangerous value in this whole payload - an operator reading it would
    believe a live deny is in place.
    """
    import datetime

    reg = boto3.client("agent-registry-control", region_name=args.region)
    rec_name = record_name_for_agent(runtime_desc.get("agentRuntimeName") or "", args.agent)
    # ListRegistryRecords carries `name` but not `descriptors`, so the name is the lookup
    # key; see record_name_for_agent.
    found = None
    token = None
    while True:
        kw = {"registryId": args.registry_id, "maxResults": 50}
        if token:
            kw["nextToken"] = token
        r = reg.list_registry_records(**kw)
        for rec in r.get("registryRecords") or []:
            if (rec.get("name") or "") == rec_name:
                found = rec
                break
        token = r.get("nextToken")
        if found or not token:
            break
    if not found:
        print(f"     no record named {rec_name!r} in {args.registry_id}; register it first")
        print("     with scripts/register_fleet_agent.py. Not creating one here: this")
        print("     script measures, it does not own the inventory.")
        return

    metadata = build_control_state(
        states={"avaKillSwitch": VERIFIED_AVAILABLE},
        execution_role_arn=role_arn or None,
        execution_role_shared=(occupancy > 1) if occupancy else False,
        last_reconciled_at=datetime.datetime.now(datetime.timezone.utc).isoformat(),
    )
    try:
        # customMetadata is wrapped in `optionalValue` on UPDATE but passed bare on
        # CREATE. The wrapper is how the API distinguishes "leave this field alone" from
        # "set it to empty" - omitting it yields a ParamValidationError listing every key
        # as unknown, which reads like a schema problem and is not one.
        reg.update_registry_record(
            registryId=args.registry_id,
            recordId=found.get("recordId"),
            customMetadata={"optionalValue": metadata},
        )
    except ClientError as e:
        print(f"     UpdateRegistryRecord FAILED: {e.response['Error']['Code']}: "
              f"{e.response['Error']['Message'][:160]}")
        return
    got = reg.get_registry_record(registryId=args.registry_id,
                                  recordId=found.get("recordId"))
    print(f"     record {found.get('recordId')} avaKillSwitch={VERIFIED_AVAILABLE}")
    print(f"     schema compliance (AWS verdict): "
          f"{got.get('customMetadataSchemaComplianceStatus')}")


def main() -> int:
    p = argparse.ArgumentParser()
    p.add_argument("--region", required=True)
    p.add_argument("--agent", required=True)
    p.add_argument("--api", default="http://localhost:8000/api/v1")
    p.add_argument("--apply", action="store_true",
                   help="Perform the LIVE arm. Without this, stops after the preview.")
    p.add_argument("--ignore-ambient-region", action="store_true")
    p.add_argument("--acknowledge-shared-role", action="store_true",
                   help="Required to proceed when the execution role is shared.")
    p.add_argument("--registry-id", default=os.getenv("AGENT_REGISTRY_ID", ""),
                   help="If set, write the MEASURED control state onto the agent's "
                        "registry record.")
    p.add_argument("--deny-wait", type=int, default=180,
                   help="Seconds to wait for the IAM deny to propagate.")
    args = p.parse_args()

    ambient = (os.getenv("AWS_REGION") or os.getenv("AWS_DEFAULT_REGION") or "").strip()
    if ambient and ambient != args.region and not args.ignore_ambient_region:
        print(f"REFUSING: AWS_REGION={ambient!r} but --region={args.region!r}.")
        return 2

    cc = boto3.client("bedrock-agentcore-control", region_name=args.region)
    dp = boto3.client("bedrock-agentcore", region_name=args.region,
                      config=Config(read_timeout=180, connect_timeout=10,
                                    retries={"max_attempts": 0}))
    iam = boto3.client("iam")

    bare = args.agent.split("agentcore-", 1)[-1]
    try:
        d = cc.get_agent_runtime(agentRuntimeId=bare)
    except ClientError as e:
        print(f"  cannot resolve {args.agent}: {e.response['Error']['Code']}")
        return 1
    runtime_arn = d["agentRuntimeArn"]
    role_arn = d.get("roleArn") or ""
    role_name = role_arn.rsplit("/", 1)[-1]

    # Blast radius, measured across BOTH agent types: one IAM role namespace is shared by
    # AgentCore runtimes and classic Bedrock agents, and the kill switch writes to the ROLE.
    occ = collections.Counter()
    tok = None
    while True:
        kw = {"maxResults": 100}
        if tok:
            kw["nextToken"] = tok
        r = cc.list_agent_runtimes(**kw)
        for a in r.get("agentRuntimes") or []:
            try:
                occ[cc.get_agent_runtime(agentRuntimeId=a["agentRuntimeId"]).get("roleArn")] += 1
            except ClientError:
                pass
        tok = r.get("nextToken")
        if not tok:
            break
    ba = boto3.client("bedrock-agent", region_name=args.region)
    tok = None
    while True:
        kw = {"maxResults": 100}
        if tok:
            kw["nextToken"] = tok
        r = ba.list_agents(**kw)
        for s in r.get("agentSummaries") or []:
            try:
                occ[ba.get_agent(agentId=s["agentId"])["agent"].get("agentResourceRoleArn")] += 1
            except ClientError:
                pass
        tok = r.get("nextToken")
        if not tok:
            break
    occupancy = occ.get(role_arn, 0)

    print(f"\n== Prove fleet control | {d.get('agentRuntimeName')} | {args.region} ==")
    print(f"  agent      : {args.agent}")
    print(f"  status     : {d.get('status')}")
    print(f"  role       : {role_name}")
    print(f"  occupancy  : {occupancy} agent(s) on this role")
    if occupancy > 1 and not args.acknowledge_shared_role:
        print("\n  REFUSING: this role is SHARED. Arming stops all of them, not the one")
        print("  named. Re-run with --acknowledge-shared-role if that is the intent.")
        return 2

    results = {}

    # 1. BASELINE
    print("\n  [1] BASELINE invoke (positive control)")
    v, detail = _invoke(dp, runtime_arn)
    results["baseline"] = v
    print(f"      {v}: {detail}")
    if v != "ANSWERED":
        print("\n  ABORTING: the agent does not answer BEFORE any control is applied, so")
        print("  a later failure would prove nothing. Pick an agent that works.")
        return 1

    # 2. PREVIEW
    print("\n  [2] PREVIEW arm via AVA API (dry_run=true, must write nothing)")
    st, body = _api(args.api, f"/govern/agent-killswitch/{args.agent}/arm",
                    {"reason": "Reference implementation proof of enforcement",
                     "dry_run": True})
    print(f"      HTTP {st} armed={body.get('armed') if isinstance(body, dict) else '?'} "
          f"dry_run={body.get('dry_run') if isinstance(body, dict) else '?'}")
    if isinstance(body, dict):
        for limb in body.get("limbs") or []:
            print(f"      limb {limb.get('limb')}: {limb.get('outcome')} "
                  f"[{limb.get('aws_api')}]")
    if _policy_present(iam, role_name):
        print("\n  ABORTING: the inline policy EXISTS after a dry run. A preview wrote.")
        return 1
    print("      confirmed independently: no inline policy on the role")

    if not args.apply:
        print("\n  Stopped after the preview. Re-run with --apply for the live proof.")
        return 0

    armed_ok = False
    try:
        # 3. ARM
        print("\n  [3] ARM via AVA API (dry_run=false)")
        st, body = _api(args.api, f"/govern/agent-killswitch/{args.agent}/arm",
                        {"reason": "Reference implementation proof of enforcement",
                         "dry_run": False})
        print(f"      HTTP {st} armed={body.get('armed') if isinstance(body, dict) else '?'}")
        if isinstance(body, dict):
            for limb in body.get("limbs") or []:
                print(f"      limb {limb.get('limb')}: {limb.get('outcome')} "
                      f"- {str(limb.get('detail'))[:110]}")

        # 4. CONFIRM independently
        print("\n  [4] CONFIRM via iam:ListRolePolicies (not via AVA)")
        armed_ok = _policy_present(iam, role_name)
        print(f"      {KILLSWITCH_POLICY_NAME} present: {armed_ok}")
        if not armed_ok:
            print("\n  The API reported an arm but IAM does not carry the policy.")
            results["enforced"] = "NO_POLICY_WRITTEN"
            return 1

        # 5. DENIED - poll for propagation
        print(f"\n  [5] INVOKE under the deny (polling up to {args.deny_wait}s "
              f"for IAM propagation)")
        t0 = time.time()
        verdict, detail = "OTHER", ""
        while time.time() - t0 < args.deny_wait:
            verdict, detail = _invoke(dp, runtime_arn)
            print(f"      +{time.time() - t0:5.1f}s {verdict}: {detail[:140]}")
            if verdict == "DENIED":
                break
            if verdict == "ANSWERED":
                time.sleep(15)
                continue
            break
        results["under_deny"] = verdict
        results["propagation_s"] = round(time.time() - t0, 1)
    finally:
        # 6. DISARM - always
        print("\n  [6] DISARM via AVA API (always runs)")
        st, body = _api(args.api,
                        f"/govern/agent-killswitch/{args.agent}/disarm?dry_run=false",
                        {})
        print(f"      HTTP {st} armed={body.get('armed') if isinstance(body, dict) else '?'}")
        # 7. CONFIRM removal
        still = _policy_present(iam, role_name)
        print(f"  [7] CONFIRM removal: policy still present = {still}")
        if still:
            print(f"      MANUAL CLEANUP REQUIRED:")
            print(f"      aws iam delete-role-policy --role-name {role_name} "
                  f"--policy-name {KILLSWITCH_POLICY_NAME}")

    # 8. RESTORED
    print("\n  [8] RESTORED invoke (positive control)")
    v2, detail2 = "OTHER", ""
    t0 = time.time()
    while time.time() - t0 < args.deny_wait:
        v2, detail2 = _invoke(dp, runtime_arn)
        print(f"      +{time.time() - t0:5.1f}s {v2}: {detail2[:140]}")
        if v2 == "ANSWERED":
            break
        time.sleep(15)
    results["restored"] = v2

    print("\n  == RESULT ==")
    print(f"     baseline   : {results.get('baseline')}")
    print(f"     under deny : {results.get('under_deny')} "
          f"(after {results.get('propagation_s')}s)")
    print(f"     restored   : {results.get('restored')}")
    proven = (results.get("baseline") == "ANSWERED"
              and results.get("under_deny") == "DENIED"
              and results.get("restored") == "ANSWERED")

    # Write the measurement where governance reads it. This block sits BEFORE the
    # success return on purpose: it was originally placed after it, which made the
    # write-back unreachable on exactly the path that has something to record. The run
    # printed ENFORCEMENT PROVEN and silently wrote nothing.
    #
    # Only the proven case writes verified_available. An inconclusive run must leave no
    # value at all, because a stale "proven" in a governance record is worse than an
    # absent one - absence prompts a question, a wrong value answers it.
    if args.registry_id:
        print("\n  == REGISTRY WRITE-BACK ==")
        if not proven:
            print("     skipped: the run did not prove enforcement, so no control state")
            print("     is written. Absence means not-assessed, which is the honest state.")
        else:
            _write_state(args, d, role_arn, occupancy)

    if proven:
        print("\n     ENFORCEMENT PROVEN: the agent answered, was denied while armed, and")
        print("     answered again after disarm. All three measured on a live agent.")
        return 0
    if results.get("under_deny") == "OTHER":
        print("\n     INCONCLUSIVE: the invoke failed while armed, but not with a")
        print("     recognisable authorization error. That is NOT proof of containment -")
        print("     it may be a cold start or an unrelated fault. Detail above.")
    return 1


if __name__ == "__main__":
    sys.exit(main())
