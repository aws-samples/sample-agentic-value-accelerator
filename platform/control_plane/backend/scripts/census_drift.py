"""LOOP 3: the census drift watch. READ-ONLY. Re-measures the integration census against the
live demo account and reports only what CHANGED.

    python .scratch_census_drift.py            # measure and diff against the baseline
    python .scratch_census_drift.py --accept    # measure and ADOPT the result as the new baseline

WHY THIS EXISTS. Every number in the backlog was a ONE-OFF measurement. "0 of 63 deployments
anchored" was true at 17:00 on 2026-11-30 and nothing watches it. This converts the census into
a time series with an alarm on drift, which is the difference between having measured something
once and observing it.

## Design rules

- **READ-ONLY. No writes, no deletes, no tags, no redeploys.** Every AWS call here is a scan,
  a describe or a list.
- **REPORT DELTAS, NOT STATE.** A tick that prints the whole census every time trains the
  reader to skim it. Silence means nothing moved, and that is the useful signal.
- **A SYNTHETIC PROBE ROW IS EXCLUDED FROM EVERY FIGURE AND REPORTED SEPARATELY.** The E2E
  probe creates a use case named `ZZ-PROBE DO NOT GOVERN`. If a census ran while one existed,
  the honest answer is "14 use cases, plus 1 probe row that is not one of them" - never 15.
  A probe counted into a published figure is the exact failure the probe's own design forbids.
- **A FAILED READ IS NOT A ZERO.** Every metric carries whether it was READ. A scan that threw
  reports `None`, and `None` is never diffed as a change to 0 - it is reported as unreadable.
  Otherwise a transient AWS error becomes "all 63 anchors disappeared overnight".
- **TRUNCATION IS A FAILED READ.** An `aws dynamodb scan` silently truncated at ~208KB earlier
  today and only a JSON parse error caught it. Every scan here paginates and asserts it
  consumed the whole table, or reports the metric unreadable.
"""

from __future__ import annotations

import json
import os
import sys
from datetime import datetime
from pathlib import Path
from typing import Any, Dict, Optional

#: The default profile, applied INSIDE `_session()` rather than at module scope.
#:
#: THIS WAS `os.environ.setdefault("AWS_PROFILE", "ava-demo")` AT IMPORT TIME, AND IT BROKE AN
#: UNRELATED TEST. `tests/test_census_drift_watch.py` imports this module by executing it
#: (`scripts/` is not a package), so the env write landed in the pytest process and OUTLIVED
#: the file - `test_govern_model_enforcement_plan.py::test_enforced_and_attached_are_literal_
#: false_not_computed` then failed in the full suite while passing in isolation. Bisected by
#: running each new test file immediately before it.
#:
#: Exactly the defect I had just fixed in `e2e_lifecycle_probe.py` (AWS called at import time)
#: and left standing here. A module that mutates global state on import is not importable, and
#: "importable" is a property a test needs even when a human only ever runs it as a script.
DEFAULT_PROFILE = "ava-demo"
#: RESOLVED FROM `__file__`, NOT FROM THE CWD. This script is meant to be re-run on a cadence,
#: including from a scheduler whose working directory is nobody's choice. A relative path works
#: from `backend/` and silently writes a SECOND baseline somewhere else from anywhere else -
#: and a drift watch with two baselines reports no drift forever.
#: `parents[4]`, VERIFIED BY PRINTING THEM, not counted in my head. The first version used
#: `parents[3]`, which is `platform/` - so it wrote a SECOND baseline at
#: `platform/.claude/census-baseline.json`, reported "no baseline existed", and would then
#: have compared against itself forever. The bug this comment warns about, committed in the
#: same edit as the warning.
#:
#: scripts -> backend -> control_plane -> platform -> REPO ROOT
_REPO = Path(__file__).resolve().parents[4]
BASELINE = _REPO / ".claude" / "census-baseline.json"
if not (_REPO / ".git").exists():  # pragma: no cover - a guard, not a feature
    raise SystemExit(
        f"refusing to run: {_REPO} is not the repo root (no .git), so the baseline path is "
        f"wrong and this would silently create a second baseline and report no drift forever"
    )
REGION = "us-east-1"
PROBE_MARKER = "ZZ-PROBE"


def _session():
    """A boto3 session, resolving the profile WITHOUT writing to `os.environ`.

    `os.environ.get(..., DEFAULT_PROFILE)` rather than `setdefault`: reading an override is the
    whole requirement, and writing one back makes this module unimportable without side effects.
    See the note on `DEFAULT_PROFILE`.
    """
    import boto3

    return boto3.Session(
        profile_name=os.environ.get("AWS_PROFILE") or DEFAULT_PROFILE,
        region_name=REGION,
    )


def _scan_all(ddb, table: str, **kw) -> Optional[list]:
    """Every page, or None. PAGINATES rather than trusting one call.

    A single `scan` returns at most 1MB and sets `LastEvaluatedKey`; ignoring it undercounts
    silently. The AWS CLI also truncated a redirect mid-value earlier today, which is why this
    uses boto3 and checks the key rather than parsing CLI output.
    """
    items: list = []
    start = None
    try:
        while True:
            if start:
                kw["ExclusiveStartKey"] = start
            resp = ddb.scan(TableName=table, **kw)
            items.extend(resp.get("Items", []))
            start = resp.get("LastEvaluatedKey")
            if not start:
                return items
    except Exception as exc:  # noqa: BLE001
        print(f"    ! {table} unreadable: {type(exc).__name__}")
        return None


def measure() -> Dict[str, Any]:
    sess = _session()
    ddb = sess.client("dynamodb")
    m: Dict[str, Any] = {"measured_at": datetime.now().isoformat(timespec="seconds")}

    # ── use cases, with the probe separated out rather than counted in ──
    uc = _scan_all(ddb, "ava-cp-dev-110193-prioritization")
    if uc is None:
        m["use_cases"] = None
        m["probe_rows"] = None
        m["use_case_ids"] = None
    else:
        probes = [i for i in uc if PROBE_MARKER in (i.get("name", {}).get("S") or "")]
        real = [i for i in uc if i not in probes]
        m["use_cases"] = len(real)
        m["probe_rows"] = len(probes)
        m["use_case_ids"] = sorted(
            i["use_case_id"]["S"] for i in real if i.get("use_case_id", {}).get("S")
        )

    # ── lifecycle records, and how many of the app's use cases have one ──
    ops = _scan_all(ddb, "fsi-control-plane-govern-operations")
    if ops is None:
        m["lifecycle_records"] = None
        m["use_cases_with_stage"] = None
        m["stage_distribution"] = None
    else:
        lcs = {
            i["sk"]["S"]: i
            for i in ops
            if i.get("pk", {}).get("S") == "USECASE_LIFECYCLE" and i.get("sk", {}).get("S")
        }
        m["lifecycle_records"] = len(lcs)
        ids = set(m["use_case_ids"] or [])
        m["use_cases_with_stage"] = len(ids & set(lcs))
        dist: Dict[str, int] = {}
        for uid in ids & set(lcs):
            try:
                blob = json.loads(lcs[uid]["data"]["S"])
                st = blob.get("stage") or "?"
            except Exception:  # noqa: BLE001
                st = "unparseable"
            dist[st] = dist.get(st, 0) + 1
        m["stage_distribution"] = dict(sorted(dist.items()))

    # ── the Build and Plan joins ──
    dep = _scan_all(ddb, "ava-cp-dev-110193-deployments", ProjectionExpression="deployment_id,scope_use_case_id")
    m["deployments"] = None if dep is None else len(dep)
    m["deployments_anchored"] = (
        None if dep is None else sum(1 for i in dep if i.get("scope_use_case_id", {}).get("S"))
    )

    bc = _scan_all(ddb, "ava-cp-dev-110193-business-cases")
    if bc is None:
        m["business_cases"] = None
        m["business_cases_anchored"] = None
    else:
        # 8 ROWS = 4 `BC#<id>`/LATEST records + 4 `BCNAME#<name>`/REF index rows. Counting rows
        # reports 8 business cases and there are 4.
        recs = [i for i in bc if (i.get("pk", {}).get("S") or "").startswith("BC#")]
        m["business_cases"] = len(recs)
        m["business_cases_anchored"] = sum(
            1 for i in recs if i.get("scope_use_case_id", {}).get("S")
        )

    # ── the fleet tag join ──
    try:
        c = sess.client("bedrock-agentcore-control")
        runtimes = []
        for page in c.get_paginator("list_agent_runtimes").paginate():
            runtimes.extend(page.get("agentRuntimes", []))
        tagged = 0
        errs = 0
        for r in runtimes:
            arn = r.get("agentRuntimeArn")
            if not arn:
                continue
            try:
                if (c.list_tags_for_resource(resourceArn=arn).get("tags") or {}).get("ava:use-case-id"):
                    tagged += 1
            except Exception:  # noqa: BLE001
                errs += 1
        m["runtimes"] = len(runtimes)
        m["runtimes_tagged"] = tagged
        m["runtime_tag_read_errors"] = errs
    except Exception as exc:  # noqa: BLE001
        print(f"    ! agentcore unreadable: {type(exc).__name__}")
        m["runtimes"] = None
        m["runtimes_tagged"] = None
        m["runtime_tag_read_errors"] = None

    # ── the two-table-family split: has it started to overlap? ──
    other = _scan_all(ddb, "fsi-control-plane-prioritization", ProjectionExpression="use_case_id")
    if other is None or m.get("use_case_ids") is None:
        m["uc_table_overlap"] = None
    else:
        oth = {i["use_case_id"]["S"] for i in other if i.get("use_case_id", {}).get("S")}
        m["uc_table_overlap"] = len(set(m["use_case_ids"]) & oth)

    return m


#: Metrics worth an alarm when they move, and what a move MEANS. A metric with no stated
#: meaning gets skimmed; this is what turns a number into a signal.
MEANING = {
    "use_cases": "use cases in the table the deployed app reads",
    "probe_rows": "SYNTHETIC probe rows present (should be 0 between probe runs)",
    "lifecycle_records": "lifecycle records in the operations table",
    "use_cases_with_stage": "of the app's use cases, how many have a governed stage",
    "deployments": "deployment records",
    "deployments_anchored": "deployments carrying scope_use_case_id (the Build join)",
    "business_cases": "business-case RECORDS (not rows - the table holds 2x)",
    "business_cases_anchored": "business cases carrying scope_use_case_id (the Plan join)",
    "runtimes": "AgentCore runtimes",
    "runtimes_tagged": "runtimes carrying ava:use-case-id (the fleet join)",
    "runtime_tag_read_errors": "tag reads that FAILED (non-zero means coverage is understated)",
    "uc_table_overlap": "ids shared by the two prioritization tables (0 = still disjoint)",
}


def diff_census(base: Dict[str, Any], cur: Dict[str, Any]):
    """(deltas, unreadable, stage_moves) - PURE, so the safety rules can be gated.

    EXTRACTED FROM `main()` SO IT CAN BE TESTED. Inline, the three rules below were enforced by
    nothing, and two of them are the difference between a useful watch and an alarming one.

    RULE 1 - A FAILED READ IS NOT A ZERO, AND IS NOT A DELTA AT ALL. `cur[k] is None` means the
    store could not be read this tick. It goes to `unreadable` and is NEVER compared, because
    diffing it would turn one transient AWS error into "all 63 deployment anchors vanished
    overnight" - a false catastrophe that is indistinguishable from a real one.

    RULE 2 - A BASELINE THAT WAS UNREADABLE IS A DELTA WHEN IT BECOMES READABLE. `base[k] is
    None` with a readable `cur[k]` is reported as `unreadable -> <value>`, not silently
    accepted. The transition from "we could not see this" to "we can" is information.

    RULE 3 - THE STAGE DISTRIBUTION IS DIFFED PER STAGE, not as a whole dict. Two use cases
    moving in opposite directions leaves the dict a different shape but the same size, and a
    whole-object comparison reports "changed" without saying what moved. Missing keys count as
    0 on both sides, so a stage appearing or disappearing is a move rather than a KeyError.
    """
    deltas = []
    unreadable = []
    for k in MEANING:
        b, c = base.get(k), cur.get(k)
        if c is None:
            unreadable.append(k)
            continue
        if b is None:
            deltas.append((k, "unreadable", c))
            continue
        if b != c:
            deltas.append((k, b, c))

    sb, sc = base.get("stage_distribution"), cur.get("stage_distribution")
    stage_moves = []
    if isinstance(sb, dict) and isinstance(sc, dict):
        for st in sorted(set(sb) | set(sc)):
            if sb.get(st, 0) != sc.get(st, 0):
                stage_moves.append((st, sb.get(st, 0), sc.get(st, 0)))
    return deltas, unreadable, stage_moves


def classify_quiet_tick(n_unreadable: int, n_total: int):
    """(verdict, exit_code, message) for a tick that found no drift. PURE, so it can be gated.

    THREE OUTCOMES LOOK THE SAME TO A SCHEDULER UNLESS THEY ARE SEPARATED, and the first
    version of this watch collapsed them into one reassuring line. Run under an expired
    credential it reported "NO DRIFT. Every readable metric matches the baseline." - literally
    true, and completely misleading, because the set of readable metrics was EMPTY. A monitor
    whose blind state is indistinguishable from its healthy state is worse than no monitor,
    because somebody is relying on it.

      blind    - NOTHING could be read. Exit 2, so a cron or a pipeline FAILS rather than
                 logging a clean tick forever while measuring nothing.
      partial  - some read, some did not. Exit 0, but the message states what the "no drift"
                 claim does NOT cover.
      clean    - everything read and nothing moved. The only case that earns an unqualified
                 "no drift".
    """
    readable = n_total - n_unreadable
    if readable <= 0:
        return (
            "blind",
            2,
            f"*** BLIND TICK: 0 of {n_total} metrics could be read. This is NOT 'no drift' - "
            f"nothing was measured. Most likely an expired credential (refresh with awssave) "
            f"or no network.",
        )
    if n_unreadable:
        return (
            "partial",
            0,
            f"NO DRIFT across the {readable} metric(s) that could be read. {n_unreadable} "
            f"were UNREADABLE and are not covered by that statement.",
        )
    return ("clean", 0, f"NO DRIFT. All {readable} metrics read and match the baseline.")


def main() -> int:
    accept = "--accept" in sys.argv
    print("=== census drift watch (READ-ONLY) ===")
    cur = measure()

    if not BASELINE.exists():
        BASELINE.parent.mkdir(parents=True, exist_ok=True)
        BASELINE.write_text(json.dumps(cur, indent=2), encoding="utf-8")
        print(f"  no baseline existed - wrote one to {BASELINE}")
        for k, v in cur.items():
            if k in MEANING:
                print(f"    {k:28} {v}")
        return 0

    base = json.loads(BASELINE.read_text(encoding="utf-8"))
    deltas, unreadable, stage_moves = diff_census(base, cur)

    print(f"  baseline {base.get('measured_at')}  ->  now {cur.get('measured_at')}")
    if cur.get("probe_rows"):
        print(f"\n  *** {cur['probe_rows']} SYNTHETIC PROBE ROW(S) PRESENT. They are EXCLUDED from")
        print("      the use-case count above. If a probe is not running, it failed to revert.")
    if unreadable:
        print(f"\n  UNREADABLE this tick (reported, never diffed as a change to 0): {unreadable}")
    if not deltas and not stage_moves:
        # A TOTALLY BLIND TICK MUST NOT READ LIKE A HEALTHY ONE, and the first version of this
        # did. Run with expired credentials, every single metric came back unreadable and the
        # script printed "NO DRIFT. Every readable metric matches the baseline." - which is
        # literally true and completely misleading, because the set of readable metrics was
        # EMPTY. That is the silence-reads-as-health failure this whole watch exists to avoid,
        # committed in the watch itself and found only by running it under a credential
        # expiry I had not planned for.
        verdict, exit_code, message = classify_quiet_tick(len(unreadable), len(MEANING))
        print(f"\n  {message}")
        return exit_code

    print("\n  DRIFT:")
    for k, b, c in deltas:
        print(f"    {k:28} {b} -> {c}    ({MEANING[k]})")
    for st, b, c in stage_moves:
        print(f"    stage[{st:16}] {b} -> {c}")

    if accept:
        BASELINE.write_text(json.dumps(cur, indent=2), encoding="utf-8")
        print(f"\n  --accept: baseline updated to this measurement")
    else:
        print(f"\n  baseline NOT updated. Re-run with --accept to adopt this as the new normal.")
    return 0


if __name__ == "__main__":
    sys.exit(main())
