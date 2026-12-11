"""LOOP 1: the E2E lifecycle validator. Walks a SYNTHETIC probe use case through the stage
axis against the LIVE demo account, recording what the governance surfaces say at each stage,
and reverts everything it wrote.

Dry-run by default. `--walk` creates, walks and reverts.

WHY THIS EXISTS. Nothing has ever driven a use case through the full axis, so the gate engine's
behaviour past the pre-governance band has never been observed against real stores - only
against fixtures. This produces the stage-by-surface matrix that does not exist.

**THE POPULATION CLAIM THAT USED TO BE HERE WAS WRONG TWICE OVER, corrected 2026-12-01.** It
read "All 24 use cases in the live account sit at Ideation". Measured:

  * **24 is the LIFECYCLE ROW count**, not a use-case count. The registries hold 14
    (`ava-cp-dev-110193-prioritization`, which the deployed task definition names) and 10
    (`fsi-control-plane-prioritization`, the code default a local stack falls back to).
  * They do NOT all sit at Ideation: **16 of 24 do.** The rest are Prove Value 3, Prototype 2,
    Submitted 2, Threat Modeled 1 - so **21 of 24 are pre-governance and only 3 have crossed
    into the governed band**, none past Threat Modeled. The sharp version of the original
    point survives; the number supporting it did not.
  * **ONE OPERATIONS TABLE SERVES BOTH REGISTRIES.** Proven by intersecting the id SETS rather
    than comparing counts: of the 24 lifecycle ids, 14 are in the deployed registry and 10 in
    the code-default one, with **zero orphans and zero overlap between the registries**. The
    deployed app reads prioritization from its task-def env and operations from a code default
    it has no env var for, which is how one table came to hold both populations. A figure from
    this script is therefore about whichever registry `PRIORITIZATION_TABLE_NAME` names, while
    the lifecycle rows it walks past belong to both.

WHAT IT WILL PROVE, predicted before running so the result cannot be dressed up as a discovery:
a clean traversal is IMPOSSIBLE. **4 of 31** requirements have no AVA signal (this said 6
until REQ-28 and REQ-18 were wired), across 4 of the 8 gates. Promotion is not readiness-
ENFORCED, so the walk will SUCCEED mechanically while those gates stay `unmeasurable`. The
output is a map of exactly which requirement goes quiet where.

**BUT PROMOTION IS NOW POLICY-EVALUATED, WHICH CHANGES WHAT THIS SCRIPT WRITES.** `transition()`
evaluates the promotion-readiness policy and records ONE decision row per transition. Advisory,
so nothing is refused and the walk still completes - but a 13-stage walk now creates 13 rows
this script must revert, and the two-entry manifest did not mention them. See the revert note
below; that was a real leak for the length of one commit.

## The honesty rules this script is built around

- **A SYNTHETIC ROW IS A MEASUREMENT INSTRUMENT, NEVER DATA.** The probe is named
  unmistakably, every transition reason says it is a probe, it is reverted, and the matrix
  records that the estate contained one extra use case while it ran. The precedent is
  CLAUDE.md's guardrail efficacy measured "on a THROWAWAY guardrail created and deleted"
  rather than by weakening a live control.
- **`unmeasurable` IS NOT ONE THING.** `UnmeasurableKind` has six members. The matrix records
  the KIND, because `no-signal` (AVA cannot measure this requirement at all - the real
  finding) and `read-failed` / `not-requested` (a store this probe did not wire) are different
  facts, and collapsing them would turn a wiring choice of mine into a governance finding.
- **PRODUCTION WIRING, NOT A SECOND CONSTRUCTION.** The gate service comes from the route's
  own `get_gate_service()`. That builder's comments warn explicitly that a second construction
  "could come to disagree - which does not fail loudly, it reports every use case as untiered".
  A probe built on a different wiring would measure the probe's wiring, not the product's.
- **REVERT IS PRECISE AND MANIFESTED.** The lifecycle store is APPEND-ONLY with no delete
  method, so its row is removed with a direct `delete_item` keyed exactly
  `{pk: "USECASE_LIFECYCLE", sk: <probe id>}` - confirmed from the source
  (`PK_USE_CASE_LIFECYCLE`, `sk = lc.use_case_id`) AND from live rows. One row per use case,
  because the history lives inside it.
  **AND THE PROMOTION DECISION ROWS, added 2026-12-01 because they were a real leak.** The
  policy writes `{pk: "USECASE_PROMOTION_DECISION", sk: "<uc-id>#<iso>#<decision-id>"}` per
  transition. The sk carries a timestamp and a uuid this script never sees, so they are found
  by `begins_with` on the probe's own id - which cannot reach another use case's rows, since
  every key starts with its own `uc-` anchor - and the query is paginated, because a
  single-page delete that silently leaves the remainder is the defect shape this file exists
  to avoid. Nothing else is ever deleted.
  **Left behind, those rows would be counted by `/promotion-decisions` and by the
  counterfactual** - so the probe would be contributing to the very figures it exists to
  measure honestly. That is the strongest form of the synthetic-row rule being violated, and
  it was introduced by a change elsewhere rather than here, which is why the verification
  below now counts them from a FRESH read instead of trusting the delete loop's own tally.

## The axis, and why one probe cannot cover 14 stages

`Suspended` and `Decommissioned` are TERMINAL - zero outgoing transitions - so entering either
ends the walk. One probe covers the 12-stage main path plus ONE terminal. A second minimal
probe covers the other. Two probes is a deviation from "one", and the alternative is a matrix
with a permanent hole.
"""

from __future__ import annotations

import json
import os
import sys
import traceback
from datetime import datetime
from pathlib import Path

#: MODULE SCOPE, NOT INSIDE THE REVERT, and the reason is specific rather than stylistic. The
#: `begins_with` query that deletes the probe's promotion-decision rows runs inside an
#: `except Exception` block. A `NameError` from a missing import there would be SWALLOWED and
#: printed as "FAILED to delete the promotion decision rows" - indistinguishable from an AWS
#: permissions failure, with the rows left behind and the message blaming the remote. A broad
#: `except` around code with an unresolved name converts a local bug into a plausible remote
#: one, so the name is resolved at import where it fails loudly and immediately.
from boto3.dynamodb.conditions import Key

#: LOCATION-INDEPENDENT, because a probe that only works from one cwd is a probe nobody runs
#: twice. `src` on sys.path must be the BACKEND's src, not whatever `src` happens to sit beside
#: the caller's working directory - importing a different tree would silently measure different
#: code. The `.git` check below is the same guard the census watch carries, for the same reason:
#: an off-by-one in a `parents[]` index produced a second baseline and no error.
_BACKEND = Path(__file__).resolve().parents[1]
_REPO = Path(__file__).resolve().parents[4]
if not (_REPO / ".git").exists():  # pragma: no cover - a guard, not a feature
    raise SystemExit(f"refusing to run: {_REPO} is not the repo root (no .git)")
sys.path.insert(0, str(_BACKEND / "src"))

os.environ.setdefault("AWS_PROFILE", "ava-demo")
os.environ["AWS_REGION"] = "us-east-1"
os.environ["AWS_DEFAULT_REGION"] = "us-east-1"

# ─────────────────────────────────────────────────────────────────────────────────────────
# MIRROR THE DEPLOYED TASK DEFINITION'S TABLE ENV EXACTLY, read from AWS rather than typed.
#
# WHY, AND THE FALSE FINDING THIS PREVENTS. The first version set only PRIORITIZATION and
# BUSINESS_CASES. Every other store fell back to its CODE DEFAULT - and the evaluations
# default, `fsi-control-plane-evaluations`, DOES NOT EXIST in this account
# (ResourceNotFoundException; the real table is `ava-cp-dev-110193-evaluations`, which the
# deployed task definition sets). So REQ-13/14/16 came back `read-failed` and the matrix was
# one step from publishing "the evaluations store is broken in the deployed demo" - which is
# false. It was broken in MY PROBE.
#
# Reading the env from the live task definition means the matrix describes the DEPLOYED
# configuration rather than whichever subset of table names I remembered to set. A probe that
# measures its own misconfiguration and reports it as a platform finding is worse than no
# probe, because the finding is specific, plausible, and wrong.
# ─────────────────────────────────────────────────────────────────────────────────────────
def _mirror_deployed_env() -> int:
    import boto3

    sess = boto3.Session(profile_name=os.environ["AWS_PROFILE"], region_name="us-east-1")
    td = sess.client("ecs").describe_task_definition(
        taskDefinition="ava-cp-dev-110193-task"
    )["taskDefinition"]
    env = td["containerDefinitions"][0].get("environment", [])
    n = 0
    for e in env:
        # TABLE names only. Deliberately NOT the whole env: that carries endpoints, feature
        # flags and secret-shaped values, and this probe has no business adopting them.
        if "TABLE" in e["name"]:
            os.environ[e["name"]] = e["value"]
            n += 1
    return n


#: NOT CALLED AT IMPORT TIME, and the first version was - which made `--dry-run` require live
#: AWS credentials and fail with `ExpiredTokenException` the moment the session's token lapsed.
#: A dry run whose whole purpose is "show me what you would do without touching anything"
#: must not need a credential. Mirrored inside `main()`, and only for a real walk.
_MIRRORED = 0

OPS_TABLE = "fsi-control-plane-govern-operations"
REGION = "us-east-1"
#: The revert manifest. Anchored to the backend dir, not the cwd: if a run crashes and somebody
#: has to clean up by hand, the manifest must be findable without knowing where it was launched
#: from. It stays gitignored (`.scratch_*`) because it names live rows.
MANIFEST = _BACKEND / ".scratch_e2e_probe_manifest.json"
#: SEPARATE FILES PER TERMINAL, so the short Suspended walk cannot clobber the 13-stage
#: matrix. Overwriting a 13-stage matrix with a 2-stage one would look like the main walk had
#: regressed to covering almost nothing.
_SUSPENDED_RUN = "--suspended" in sys.argv
_SUFFIX = "-suspended" if _SUSPENDED_RUN else ""
MATRIX_MD = _REPO / ".claude" / f"e2e-lifecycle-matrix{_SUFFIX}.md"
MATRIX_JSON = _REPO / ".claude" / f"e2e-lifecycle-matrix{_SUFFIX}.json"

PROBE_NAME_PREFIX = "ZZ-PROBE DO NOT GOVERN - AVA pipeline validator"
REASON = (
    "SYNTHETIC PROBE TRANSITION, not a governance decision. This use case exists only to "
    "exercise the stage axis and is deleted when the probe finishes. If you are reading this "
    "in a live store, the probe did not clean up - delete this row."
)


def _manifest(update: dict) -> None:
    cur = {}
    if MANIFEST.exists():
        cur = json.loads(MANIFEST.read_text(encoding="utf-8"))
    cur.update(update)
    MANIFEST.write_text(json.dumps(cur, indent=2), encoding="utf-8")


def main() -> int:
    global _MIRRORED
    walk = "--walk" in sys.argv
    if walk:
        # Only a real walk needs the deployed table names, and only a real walk needs a
        # credential. Doing this here rather than at import keeps the dry run offline.
        _MIRRORED = _mirror_deployed_env()
    # `--suspended` runs the SHORT walk: Ideation -> Suspended. Both terminals cannot be seen
    # by one probe because each has zero outgoing transitions, so the only way to cover the
    # 14th stage is a second probe. `Ideation -> Suspended` is legal, so the short walk is two
    # stages rather than thirteen - no reason to re-walk the main path to reach a terminal.
    suspended_only = "--suspended" in sys.argv

    from models.govern_use_case_lifecycle import (
        LIFECYCLE_STAGES,
        LifecycleStage,
        LifecycleTransitionRequest,
    )
    from models.prioritization import UseCaseCreate
    from api.routes.govern_use_case_portfolio import (
        get_gate_service,
        get_lifecycle_service,
    )
    from api.routes.prioritization import get_service as get_prioritization_service
    from core import aws_clients
    from core.ttl_cache import clear_all

    S = LifecycleStage
    # The 12-stage main path. Ideation is reached by CREATE, not by a transition.
    MAIN = [
        S.PROTOTYPE, S.PROVE_VALUE, S.SUBMITTED, S.RISK_ASSESSED, S.THREAT_MODELED,
        S.EVALUATED, S.REVIEWED, S.APPROVED, S.ONBOARDING, S.DEPLOYED, S.REVALIDATED,
    ]
    TERMINAL = S.SUSPENDED if suspended_only else S.DECOMMISSIONED
    if suspended_only:
        MAIN = []  # Ideation -> Suspended directly; the main path is not needed to reach it.
    print(f"=== axis: {len(LIFECYCLE_STAGES)} stages; walk covers Ideation + {len(MAIN)} + 1 terminal ===")
    print(f"  mirrored {_MIRRORED} TABLE env vars from the deployed task definition")

    if not walk:
        print("  DRY RUN. Would:")
        print(f"    1. create a use case named {PROBE_NAME_PREFIX!r} (enters at Ideation)")
        print("    2. read readiness at Ideation")
        for s in MAIN:
            print(f"    -> transition to {s.value}, read readiness")
        print("    -> transition to Decommissioned, read readiness")
        # NAMES ALL THREE DELETIONS. A dry run exists to answer "what would you touch", so a
        # plan that understates it by one table is worse than no plan - the reader approves a
        # smaller action than the one that runs.
        print(
            "    3. delete the lifecycle row, every promotion-decision row for this probe "
            "(pk=USECASE_PROMOTION_DECISION, sk begins_with '<probe id>#'), and the use "
            "case; then verify all three absent from a FRESH read"
        )
        print(f"    matrix -> {MATRIX_MD}")
        print("\n  Re-run with --walk.")
        return 0

    pri = get_prioritization_service()
    gate = get_gate_service()
    lc = get_lifecycle_service()
    stamp = datetime.utcnow().strftime("%Y-%m-%dT%H%M%SZ")
    uc_id = None
    cells = []

    try:
        created = pri.create(
            UseCaseCreate(
                name=f"{PROBE_NAME_PREFIX} {stamp}",
                description=(
                    "Synthetic probe for the E2E lifecycle validator. Not a real use case. "
                    "Deleted automatically when the probe finishes."
                ),
            ),
            created_by="e2e-lifecycle-probe",
        )
        uc_id = created.use_case_id
        _manifest({
            "probe_use_case_id": uc_id,
            "created_at": stamp,
            "prioritization_table": os.environ["PRIORITIZATION_TABLE_NAME"],
            "operations_table": OPS_TABLE,
            "region": REGION,
            "to_delete": [
                {"table": os.environ["PRIORITIZATION_TABLE_NAME"], "use_case_id": uc_id},
                {"table": OPS_TABLE, "pk": "USECASE_LIFECYCLE", "sk": uc_id},
                # ADDED 2026-12-01, AND IT WAS A REAL LEAK FOR THE LENGTH OF ONE COMMIT.
                # `transition()` now evaluates the promotion-readiness policy and writes ONE
                # `USECASE_PROMOTION_DECISION` row per transition. So a 13-stage walk leaves
                # THIRTEEN rows the old two-entry manifest never mentioned - in a table this
                # probe shares with the real estate, and about a use case that does not exist
                # once the walk reverts.
                #
                # That breaks the rule this script is built around: a synthetic row is a
                # measurement instrument, never data, and it must be reverted COMPLETELY. A
                # leftover decision row would be counted by `/promotion-decisions` and by the
                # counterfactual, so the probe would be contributing to the very figures it
                # exists to measure honestly.
                #
                # The sk is a PREFIX, not an exact key: the real key is
                # `<uc-id>#<iso>#<decision-id>` and neither the timestamp nor the id is known
                # in advance. Recorded as `sk_prefix` so a hand cleanup from this manifest
                # knows it is querying, not deleting one row.
                {
                    "table": OPS_TABLE,
                    "pk": "USECASE_PROMOTION_DECISION",
                    "sk_prefix": f"{uc_id}#",
                },
            ],
        })
        print(f"  created {uc_id}  (manifest written BEFORE any further write)")

        def record(stage_label: str) -> None:
            # CLEAR THE TTL CACHES BEFORE EVERY READ, and the first version of this probe did
            # not - which made its whole matrix worthless while looking completely plausible.
            # `all_lifecycles()` is `get_or_load`-cached with `_TTL_LIFECYCLE = 30` and the
            # portfolio layer caches its own governance map. The walk does 13 transitions and
            # reads in a few seconds, well inside the TTL, so EVERY readiness read was served
            # the snapshot taken before the first transition: all 13 cells came back
            # `current_stage: Ideation`, `requirements_apply: False`, 0 requirements. The
            # transitions had all succeeded; the reader never saw them.
            #
            # A stale read here is worse than a crash, because `requirements_apply: False`
            # with a well-written `not_applicable_reason` is exactly what a correct
            # pre-governance answer looks like. The matrix would have published "no gate
            # applies at Deployed" and been believed.
            clear_all()
            r = gate.get_readiness(uc_id)
            reqs = [
                {
                    "id": q.id,
                    "verdict": q.verdict.value,
                    "unmeasurable_kind": q.unmeasurable_kind.value if q.unmeasurable_kind else None,
                }
                for q in r.requirements
            ]
            cells.append({
                "stage": stage_label,
                "current_stage": r.current_stage.value if r.current_stage else None,
                "next_stage": r.next_stage.value if r.next_stage else None,
                "band": r.band,
                "approver": r.approver,
                "requirements_apply": r.requirements_apply,
                "not_applicable_reason": r.not_applicable_reason,
                "ready": r.ready,
                "met": r.met_count,
                "unmet": r.unmet_count,
                "unmeasurable": r.unmeasurable_count,
                "total": r.total_requirements,
                "readiness_pct": r.readiness_pct,
                "readiness_basis": r.readiness_basis,
                "live": r.live,
                "source": r.source,
                "requirements": reqs,
            })
            kinds = sorted({q["unmeasurable_kind"] for q in reqs if q["unmeasurable_kind"]})
            print(
                f"  {stage_label:16} apply={str(r.requirements_apply):5} ready={str(r.ready):5} "
                f"met={r.met_count} unmet={r.unmet_count} unmeas={r.unmeasurable_count}/"
                f"{r.total_requirements} kinds={kinds}"
            )

        record("Ideation")
        for stage in MAIN + [TERMINAL]:
            lc.transition(
                uc_id,
                LifecycleTransitionRequest(
                    to_stage=stage, actor="e2e-lifecycle-probe", reason=REASON
                ),
            )
            record(stage.value)

    except Exception:
        print("  WALK FAILED mid-way; the revert below still runs")
        traceback.print_exc()
    finally:
        # REVERT IN A `finally`, so a crash mid-walk does not leave a probe row in the estate.
        if uc_id:
            print("\n=== REVERT ===")
            removed = {"lifecycle": False, "use_case": False, "decisions": 0}
            try:
                tbl = aws_clients.resource("dynamodb", REGION).Table(OPS_TABLE)
                tbl.delete_item(Key={"pk": "USECASE_LIFECYCLE", "sk": uc_id})
                removed["lifecycle"] = True
                print(f"  deleted lifecycle row  pk=USECASE_LIFECYCLE sk={uc_id}")
            except Exception as exc:  # noqa: BLE001
                print(f"  FAILED to delete the lifecycle row: {exc!r}")
            try:
                # THE PROMOTION DECISION ROWS. One per transition, written by the policy that
                # `transition()` now evaluates - so a 13-stage walk produces 13 of them.
                #
                # QUERIED RATHER THAN CONSTRUCTED, because the sort key carries a timestamp
                # and a uuid this script never sees. `begins_with` on the probe's own id is
                # exactly the scoping the key was designed for, and it cannot reach another
                # use case's rows: every key starts with its own `uc-` anchor.
                #
                # Paginated. A walk writes ~13 rows so one page is enough today, but a
                # single-page delete that silently leaves the remainder is the shape of
                # defect this whole file exists to avoid.
                tbl = aws_clients.resource("dynamodb", REGION).Table(OPS_TABLE)
                kwargs = {
                    "KeyConditionExpression": (
                        Key("pk").eq("USECASE_PROMOTION_DECISION")
                        & Key("sk").begins_with(f"{uc_id}#")
                    ),
                }
                while True:
                    page = tbl.query(**kwargs)
                    for item in page.get("Items", []):
                        tbl.delete_item(Key={"pk": item["pk"], "sk": item["sk"]})
                        removed["decisions"] += 1
                    if "LastEvaluatedKey" not in page:
                        break
                    kwargs["ExclusiveStartKey"] = page["LastEvaluatedKey"]
                print(f"  deleted decision rows  {removed['decisions']}")
            except Exception as exc:  # noqa: BLE001
                print(f"  FAILED to delete the promotion decision rows: {exc!r}")
            try:
                pri.delete(uc_id)
                removed["use_case"] = True
                print(f"  deleted use case       {uc_id}")
            except Exception as exc:  # noqa: BLE001
                print(f"  FAILED to delete the use case: {exc!r}")
            _manifest({"reverted": removed})

            # VERIFY INDEPENDENTLY, not from the delete calls' own success.
            #
            # CLEAR THE CACHE FIRST, AND THE FIRST VERSION DID NOT - so it reported
            # "*** REVERT INCOMPLETE - a synthetic row is in the live estate ***" for a row
            # that had in fact been deleted. `all_lifecycles()` is `get_or_load`-cached and
            # the final readiness read of the walk had just repopulated it, so the check read
            # the snapshot from BEFORE the delete. A direct uncached `get_item` on both probe
            # ids confirmed the table was clean.
            #
            # A FALSE "revert incomplete" IS NOT A HARMLESS OVER-WARNING. It sends somebody
            # hunting a row that does not exist, and the second time it cries wolf the alarm
            # stops being read - which is the one alarm that must work, because the thing it
            # guards is a synthetic row polluting every published figure.
            clear_all()
            still_uc = pri.get(uc_id) is not None
            recs, _unp, src = lc.all_lifecycles()
            still_lc = uc_id in recs
            # THE DECISION ROWS ARE VERIFIED BY A FRESH QUERY, not by the counter above.
            # `removed["decisions"]` is the delete loop's own account of itself, which is
            # exactly what this block exists not to trust - and the delete runs inside a
            # broad `except`, so a partial failure would leave rows behind while the counter
            # still reported whatever it managed before raising.
            still_decisions = -1
            try:
                tbl = aws_clients.resource("dynamodb", REGION).Table(OPS_TABLE)
                left = tbl.query(
                    KeyConditionExpression=(
                        Key("pk").eq("USECASE_PROMOTION_DECISION")
                        & Key("sk").begins_with(f"{uc_id}#")
                    ),
                    Select="COUNT",
                )
                still_decisions = int(left.get("Count", 0))
            except Exception as exc:  # noqa: BLE001
                # -1 means UNVERIFIED, which is neither clean nor dirty. Reported as its own
                # state rather than folded into 0: "no rows remain" and "we could not find
                # out whether any remain" are opposite claims about a synthetic row in a
                # live estate, and the whole point of this block is the second one.
                print(f"  FAILED to verify the decision rows: {exc!r}")
            print(
                f"  verify: use case still present={still_uc}  "
                f"lifecycle row still present={still_lc}  "
                f"decision rows left={still_decisions if still_decisions >= 0 else 'UNVERIFIED'}  "
                f"(store={src!r})"
            )
            if still_uc or still_lc or still_decisions != 0:
                print("  *** REVERT INCOMPLETE - a synthetic row is in the live estate ***")
            _manifest({
                "verified_absent": {
                    "use_case": not still_uc,
                    "lifecycle": not still_lc,
                    # None, not False, when the read failed: absence is UNKNOWN there.
                    "decisions": (still_decisions == 0) if still_decisions >= 0 else None,
                }
            })

    if cells:
        MATRIX_JSON.parent.mkdir(parents=True, exist_ok=True)
        MATRIX_JSON.write_text(json.dumps({"captured_at": stamp, "cells": cells}, indent=2), encoding="utf-8")
        _write_markdown(cells, stamp)
        print(f"\n  matrix -> {MATRIX_MD}  and  {MATRIX_JSON}")
    return 0


def _write_markdown(cells: list, stamp: str) -> None:
    all_ids = []
    for c in cells:
        for q in c["requirements"]:
            if q["id"] not in all_ids:
                all_ids.append(q["id"])
    all_ids.sort()

    L = []
    L.append("# E2E lifecycle matrix: what every gate requirement says at every stage")
    L.append("")
    L.append(f"Captured **{stamp}** against the LIVE demo account by")
    L.append("`backend/.scratch_e2e_lifecycle_probe.py`, using the route's own")
    L.append("`get_gate_service()` so the wiring is the product's and not the probe's.")
    L.append("")
    L.append("## How this was measured, and what it is not")
    L.append("")
    L.append("A **synthetic probe use case** was created, walked through the stage axis, read at")
    L.append("each stage, and then DELETED. It is a measurement instrument, not data: while it")
    L.append("existed the estate held one extra use case, and every figure in this file describes")
    L.append("the PROBE, never the estate. No real use case was transitioned.")
    L.append("")
    L.append("`Suspended` and `Decommissioned` are terminal with zero outgoing transitions, so one")
    L.append("probe cannot observe both. This walk covers the main path plus `Decommissioned`.")
    L.append("")
    L.append("**`unmeasurable` is not one thing.** The kind is recorded because `no-signal` means")
    L.append("AVA cannot measure that requirement at all - a real and permanent finding - while")
    L.append("`read-failed` or `not-requested` would mean a store this probe did not wire. Reading")
    L.append("them as the same thing turns a wiring choice into a governance finding.")
    L.append("")
    L.append("## Per-stage summary")
    L.append("")
    L.append("| stage | gate applies | ready | met | unmet | unmeasurable | of | approver |")
    L.append("|---|---|---|---|---|---|---|---|")
    for c in cells:
        L.append(
            f"| {c['stage']} | {'yes' if c['requirements_apply'] else 'no'} | "
            f"{'YES' if c['ready'] else 'no'} | {c['met']} | {c['unmet']} | "
            f"{c['unmeasurable']} | {c['total']} | {c['approver'] or '-'} |"
        )
    L.append("")
    L.append("## Requirement by stage")
    L.append("")
    L.append("`met` / `UNMET` / `unmeas:<kind>` / blank = the requirement does not apply at that stage.")
    L.append("")
    header = "| requirement | " + " | ".join(c["stage"] for c in cells) + " |"
    L.append(header)
    L.append("|---" * (len(cells) + 1) + "|")
    for rid in all_ids:
        row = [rid]
        for c in cells:
            q = next((x for x in c["requirements"] if x["id"] == rid), None)
            if q is None:
                row.append("")
            elif q["verdict"] == "met":
                row.append("met")
            elif q["verdict"] == "unmet":
                row.append("**UNMET**")
            else:
                row.append(f"unmeas:{q['unmeasurable_kind'] or '?'}")
        L.append("| " + " | ".join(row) + " |")
    L.append("")
    MATRIX_MD.parent.mkdir(parents=True, exist_ok=True)
    MATRIX_MD.write_text("\n".join(L) + "\n", encoding="utf-8")


if __name__ == "__main__":
    sys.exit(main())
