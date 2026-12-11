#!/usr/bin/env python
"""Backfill the `ava:use-case-id` tag onto already-deployed agents.

WHY THIS NEEDS AN OPERATOR AND CANNOT BE DERIVED
------------------------------------------------
The tag is written at deploy time (DeploymentService and the
deployment_success_hook Lambda), so agents deployed BEFORE that landed carry no
tag and show up in `FleetSummary.not_in_inventory` - the shadow-A.I. count.

There is no data to backfill them FROM, so an operator supplies the mapping.

MEASURED 2026-10-26 - A SNAPSHOT, NOT CURRENT STATE. SEE THE 2026-11-29 BLOCK BELOW
-----------------------------------------------------------------------------------
The paragraph that used to be here said "5 registered use cases, all FSI business
initiatives, with no name/tag/attribute relating them to the 38 agents". That was
true when written and was wrong in both halves by 2026-10-26. This block was
headed "Current measured state", which is the defect being corrected: it is a
state measured on 2026-10-26, and every figure in it below belongs to that date.

  * 10 registered use cases, not 5 (2026-10-26). Five GRC use cases were added
    that DO correspond to the fleet: "GRC: Regulatory Framework Advisory",
    "GRC: Security Operations Triage and Remediation", "GRC: Continuous
    Compliance Monitoring", "GRC: Regulatory Intelligence and Review" and
    "GRC: AI Output Assurance". The original five FSI initiatives (Agentic KYC
    Refresh, Credit Memo Drafting, Payment Fraud Scoring Refresh, Trade
    Surveillance Copilot, Adverse Media Summarisation) remain and still bind
    to nothing on the estate.
  * 30 of 38 agents ALREADY CARRIED the tag ON 2026-10-26: 23 of 31 AgentCore
    runtimes and 7 of 7 classic Bedrock agents. Every value was a well-formed
    `uc-` id and every one resolved to a REGISTERED use case - no dangling
    references. THIS FIGURE IS NO LONGER REPRODUCIBLE; see below.
  * The 8 untagged runtimes ON 2026-10-26 were agenticdetectiveprobe_telemetryprobe,
    agenticdetectiveprobe_telemetryprobe311, ava_strands_eval,
    harness_harness_678zx, customer_care_teammate, customer_simulator,
    financial_research_specialist and universal_router. Four were test/eval
    harnesses and probes; the other four had no corresponding registered use
    case. They were UNATTRIBUTABLE, not pending - see below. Do NOT treat this
    list as a work queue today: the runtimes have since been recreated, so
    re-derive the untagged set with `--list` before binding anything.
  * 0 rows in the deployments table, so no deployment->use-case mapping exists.
    Re-measured 2026-11-24 and still 0; NOT re-measured on 2026-11-29. The
    companion half - all use cases still have `foundry_slug = None` - carries
    its 2026-10-26 date and has not been re-measured since. Both derivation
    routes were empty on their own last reads, which is why this script still
    refuses to guess.

RE-MEASURED 2026-11-29 - THE TAG COUNT IS NOW A MEASURED ZERO
-------------------------------------------------------------
Measured live in us-east-1 by paginating `bedrock-agentcore-control:ListAgentRuntimes`
and calling `ListTagsForResource` on every runtime returned: 55 runtimes, 0 carrying
`ava:use-case-id`, and 0 tag reads denied or errored.

THE ZERO-ERRORS FIGURE IS THE LOAD-BEARING ONE. It is what makes this a MEASURED ZERO
rather than a gap in the read, so the count is NOT a floor - the estate is honestly
unattributed end to end, which is a shadow-A.I. finding rather than a broken join.
Corroborated independently by `src/services/use_case_agent_join.py:225-243`, which
records the same answer from 2026-11-25 (55 agents, `scope_live` True on all 55,
`scope_source` `tags-absent` on all 55).

READ THE BOUNDARY OF THAT MEASUREMENT BEFORE QUOTING IT. The predicate paginates
`ListAgentRuntimes` only, so the 55 are AgentCore runtimes and the 7 classic Bedrock
agents of the 2026-10-26 block were NOT part of this read. "0 of 55 runtimes" is the
honest statement; "0 of 62 agents" is not, and neither is any restatement of the
2026-10-26 fleet total of 38 as though it were still the denominator.

The 30-of-38 reading was REAL when taken. The runtimes were recreated between the two
reads; no cause beyond that is asserted here, and in particular this is NOT evidence
that the deploy-time tag write is broken - the runtimes measured on 2026-11-29 are not
the ones measured on 2026-10-26, and most were never deployed through that path.

Do not "finish" the backfill by assigning the remaining 8 to the nearest-sounding
use case. `financial_research_specialist` is not "Credit Memo Drafting" and a
telemetry probe is not a business initiative. An unattributable agent is a real
finding the product should show; a wrongly-attributed one is a false clean bill.

So this script REFUSES TO GUESS. It applies a mapping an operator supplies, and
it validates that mapping hard. Inferring a binding from a name similarity would
make `in_inventory` look healthy while asserting an accountability chain nobody
declared - which is the defect class this whole effort exists to remove. An
untagged agent is a true finding; a wrongly-tagged agent is a false clean bill.

WHAT IT VALIDATES BEFORE WRITING ANYTHING
-----------------------------------------
  1. The use case id is well formed (`uc-` + 10 lowercase hex).
  2. The use case EXISTS in the prioritization table. A tag pointing at an
     unregistered id is a dangling reference, which the fleet service reports as
     its own distinct finding - worse than no tag, because it looks bound.
  3. The agent exists on the estate, and the mapping names no unknown agent.

USAGE
-----
    # See what is on the estate and what you can bind it to:
    PYTHONPATH=src python scripts/backfill_use_case_tags.py --list

    # Dry run (the default) - validates and prints the plan, writes nothing:
    PYTHONPATH=src python scripts/backfill_use_case_tags.py \
        --map soctriage_soctriage=uc-bbfc9d6a7e \
        --map gdpr_specialist=uc-c6b2d93791

    # Or from a file: {"soctriage_soctriage": "uc-bbfc9d6a7e", ...}
    PYTHONPATH=src python scripts/backfill_use_case_tags.py --map-file bindings.json

    # Arm it:
    PYTHONPATH=src python scripts/backfill_use_case_tags.py --map-file bindings.json --apply

Idempotent: TagResource overwrites, and an agent already carrying the intended
value is reported as unchanged rather than rewritten. Safe to re-run.

Requires `bedrock-agentcore:TagResource` / `bedrock-agent:TagResource` and
`ListTagsForResource` on both platforms.
"""

from __future__ import annotations

import argparse
import json
import logging
import sys
from typing import Dict, List, Optional, Tuple

import boto3
from boto3.dynamodb.conditions import Attr
from botocore.exceptions import BotoCoreError, ClientError

sys.path.insert(0, "src")

from core.security_utils import mask_arn  # noqa: E402
from core.use_case_scope import AGENT_USE_CASE_TAG, UC_ID_RE  # noqa: E402

log = logging.getLogger("backfill")

#: Per-platform tag clients. Both platforms support ListTagsForResource and
#: TagResource on their own resource ARNs; the service differs, so the client does.
_AGENTCORE = "bedrock-agentcore-control"
_CLASSIC = "bedrock-agent"


def _registered_use_cases(table: str, region: str) -> Tuple[Dict[str, str], bool]:
    """`({uc_id: name}, live)` from the prioritization table.

    `live=False` when the table could not be read. That matters: without it,
    validation would reject every mapping as "unregistered" and an operator would
    conclude their ids were wrong rather than that the check never ran.
    """
    out: Dict[str, str] = {}
    try:
        t = boto3.resource("dynamodb", region_name=region).Table(table)
        tok = None
        while True:
            kw = {"FilterExpression": Attr("pk").begins_with("USECASE#")}
            if tok:
                kw["ExclusiveStartKey"] = tok
            r = t.scan(**kw)
            for item in r.get("Items", []):
                uc = item.get("use_case_id")
                if not uc:
                    continue
                name = ""
                if item.get("data"):
                    try:
                        name = (json.loads(item["data"]) or {}).get("name", "")
                    except (TypeError, ValueError):
                        name = ""
                out[str(uc)] = name
            tok = r.get("LastEvaluatedKey")
            if not tok:
                break
        return out, True
    except (BotoCoreError, ClientError) as e:
        log.error("could not read %s in %s: %s", table, region, e)
        return {}, False


def _discover_agents(region: str) -> List[dict]:
    """Every agent on the estate, with its ARN and current use-case tag."""
    agents: List[dict] = []

    ac = boto3.client(_AGENTCORE, region_name=region)
    try:
        for page in ac.get_paginator("list_agent_runtimes").paginate():
            for r in page.get("agentRuntimes", []):
                agents.append({
                    "key": r["agentRuntimeName"],
                    "arn": r["agentRuntimeArn"],
                    "platform": "agentcore-runtime",
                    "service": _AGENTCORE,
                })
    except (BotoCoreError, ClientError) as e:
        log.warning("AgentCore runtimes unavailable in %s: %s", region, e)

    ba = boto3.client(_CLASSIC, region_name=region)
    try:
        for page in ba.get_paginator("list_agents").paginate():
            for a in page.get("agentSummaries", []):
                try:
                    detail = ba.get_agent(agentId=a["agentId"])["agent"]
                except (BotoCoreError, ClientError):
                    continue
                agents.append({
                    "key": a.get("agentName", a["agentId"]),
                    "arn": detail.get("agentArn", ""),
                    "platform": "bedrock-agent",
                    "service": _CLASSIC,
                })
    except (BotoCoreError, ClientError) as e:
        log.warning("Bedrock agents unavailable in %s: %s", region, e)

    # Current tag, so the plan can say unchanged vs would-change vs new.
    for ag in agents:
        ag["current"] = None
        if not ag["arn"]:
            continue
        try:
            tags = boto3.client(ag["service"], region_name=region).list_tags_for_resource(
                resourceArn=ag["arn"]
            ).get("tags") or {}
            for k, v in tags.items():
                if str(k).strip().lower() == AGENT_USE_CASE_TAG:
                    ag["current"] = v
        except (BotoCoreError, ClientError):
            ag["current"] = "?"  # unreadable, distinct from absent
    return agents


def _parse_mapping(pairs: List[str], path: Optional[str]) -> Dict[str, str]:
    mapping: Dict[str, str] = {}
    if path:
        with open(path, encoding="utf-8") as fh:
            loaded = json.load(fh)
        if not isinstance(loaded, dict):
            raise SystemExit("--map-file must contain a JSON object of agent -> uc-id")
        mapping.update({str(k): str(v) for k, v in loaded.items()})
    for p in pairs or []:
        if "=" not in p:
            raise SystemExit(f"--map expects agent=uc-id, got {p!r}")
        k, v = p.split("=", 1)
        mapping[k.strip()] = v.strip()
    return mapping


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__,
                                 formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--region", default="us-east-1", help="governed fleet region")
    ap.add_argument("--prioritization-table", default="fsi-control-plane-prioritization")
    ap.add_argument("--prioritization-region", default="us-east-2",
                    help="control-plane region (the prioritization table is tier 1)")
    ap.add_argument("--map", action="append", default=[], metavar="AGENT=UC_ID")
    ap.add_argument("--map-file", help="JSON object of agent -> uc-id")
    ap.add_argument("--list", action="store_true", help="show the estate and exit")
    ap.add_argument("--apply", action="store_true",
                    help="actually write the tags. Without this, dry run.")
    args = ap.parse_args()
    logging.basicConfig(level=logging.INFO, format="%(message)s")

    use_cases, uc_live = _registered_use_cases(
        args.prioritization_table, args.prioritization_region)
    agents = _discover_agents(args.region)
    by_key = {a["key"]: a for a in agents}

    if args.list or not (args.map or args.map_file):
        tagged = [a for a in agents if a["current"] and a["current"] != "?"]
        print(f"\n{len(agents)} agent(s) on the estate in {args.region}; "
              f"{len(tagged)} already carry {AGENT_USE_CASE_TAG}\n")
        for a in sorted(agents, key=lambda x: x["key"]):
            cur = a["current"]
            state = "unreadable" if cur == "?" else (cur or "-- untagged --")
            print(f"  {a['key']:46s} {a['platform']:18s} {state}")
        print(f"\n{len(use_cases)} registered use case(s)"
              + ("" if uc_live else "  [TABLE UNREADABLE - validation would reject everything]"))
        for uc, name in sorted(use_cases.items(), key=lambda kv: kv[1]):
            print(f"  {uc}  {name}")
        if not args.list:
            print("\nNothing to do: supply --map or --map-file. This script will not "
                  "infer a binding -\nthe mapping is a governance decision, not a "
                  "derivable fact. See the module docstring.")
        return 0

    mapping = _parse_mapping(args.map, args.map_file)

    # ---- validate the whole mapping BEFORE writing any of it ----
    errors: List[str] = []
    if not uc_live:
        errors.append(
            f"the prioritization table {args.prioritization_table} in "
            f"{args.prioritization_region} could not be read, so no use case id can be "
            "validated. Refusing to write a tag that may dangle.")
    for agent_key, uc_id in mapping.items():
        if not UC_ID_RE.match(uc_id):
            errors.append(f"{agent_key}: {uc_id!r} is not a uc- id (uc- + 10 lowercase hex)")
        elif uc_live and uc_id not in use_cases:
            errors.append(
                f"{agent_key}: {uc_id} is not a REGISTERED use case. A tag pointing at an "
                "unregistered id is a dangling reference, which the fleet reports as its "
                "own finding - worse than no tag, because it looks bound.")
        if agent_key not in by_key:
            errors.append(f"{agent_key}: no such agent in {args.region}")
    if errors:
        print("\nREFUSING TO PROCEED - mapping did not validate:\n")
        for e in errors:
            print(f"  - {e}")
        return 2

    # ---- plan ----
    plan = []
    for agent_key, uc_id in sorted(mapping.items()):
        a = by_key[agent_key]
        if a["current"] == uc_id:
            plan.append((agent_key, uc_id, a, "unchanged"))
        elif a["current"] and a["current"] != "?":
            plan.append((agent_key, uc_id, a, f"REBIND from {a['current']}"))
        else:
            plan.append((agent_key, uc_id, a, "new"))

    print(f"\n{'APPLY' if args.apply else 'DRY RUN'} - "
          f"{len(plan)} binding(s) in {args.region}\n")
    changed = failed = 0
    for agent_key, uc_id, a, state in plan:
        label = f"{agent_key:46s} -> {uc_id}  [{state}]"
        if state == "unchanged":
            print(f"  = {label}")
            continue
        if not args.apply:
            print(f"  + {label}  (would tag {mask_arn(a['arn'])})")
            continue
        try:
            boto3.client(a["service"], region_name=args.region).tag_resource(
                resourceArn=a["arn"], tags={AGENT_USE_CASE_TAG: uc_id})
            changed += 1
            print(f"  + {label}  tagged {mask_arn(a['arn'])}")
        except (BotoCoreError, ClientError) as e:
            failed += 1
            code = (e.response.get("Error", {}).get("Code", "ClientError")
                    if isinstance(e, ClientError) else type(e).__name__)
            print(f"  ! {label}  FAILED {code}")

    if args.apply:
        print(f"\n{changed} tagged, {failed} failed, "
              f"{sum(1 for p in plan if p[3] == 'unchanged')} already correct.")
        if failed:
            print("A failure here is commonly a missing TagResource grant.")
    else:
        print("\nDry run - nothing was written. Re-run with --apply to arm.")
    return 1 if failed else 0


if __name__ == "__main__":
    raise SystemExit(main())
