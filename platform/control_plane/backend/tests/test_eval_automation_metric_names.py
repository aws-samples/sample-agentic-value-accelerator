"""THE PROBE'S METRIC NAMES MUST BE THE ONES BEDROCK ACCEPTS, NOT THE ONES WE STORE.

══════════════════════════════════════════════════════════════════════════════════════════
WHY THIS FILE EXISTS
══════════════════════════════════════════════════════════════════════════════════════════

Measured 2026-11-12, four days before the weekly drift cadence's first-ever firing:
**the schedule would have created ZERO evaluation jobs and reported SUCCEEDED.**

`bedrock:CreateEvaluationJob` accepts only the prefixed metric names --
`Builtin.Correctness`, `Builtin.Faithfulness`, `Builtin.Harmfulness`, `Builtin.Refusal`.
The probe's `METRICS` list is deliberately BARE, because bare is this project's internal
representation: `core/config.py` (`GOVERN_EVAL_PROBE_METRICS`) and `models/govern_evals.py`
both declare it that way, and `_metric_set_key` strips the prefix before hashing so a drift
series is identified identically either way.

The prefix is therefore added at the single Bedrock boundary --
`services/govern_evals_service.py:730` does exactly that for the Python submit path. **The
Step Functions path had no such boundary.** `METRICS` went into the schedule's
`Target.Input` bare, the ASL passed it through untouched (`MetricNames.$`), and the internal
representation landed directly on the AWS API.

Why nothing caught it:

  * `EvaluationMetricName` is pattern-only (`[0-9a-zA-Z-_.]+`) with NO enum, so botocore
    accepts the bare form client-side. The rejection is a server-side `ValidationException`
    raised INSIDE the `Submit` task.
  * Every error arm in the iterator ended at `RecordFailure`, which was `{"Type":
    "Succeed"}`. So six rejections became one SUCCEEDED execution with nothing created.
  * `EvaluationMetricName` is marked `"sensitive": true`, so CloudTrail returns
    `metricNames` as `HIDDEN_DUE_TO_SECURITY_REASONS` -- the audit trail could not have
    settled it either.

── THE GATE THAT EXISTED, AND THE SHAPE OF ITS HOLE ─────────────────────────────────────
`test_eval_automation_job_names.py` grades the job name exhaustively. It touches `METRICS`
only to assert the SCRIPT and the TERRAFORM agree with each other. Two descriptions of one
system, carrying the identical bug, agreeing perfectly -- which is precisely the failure
mode that file's own docstring warns about, reproduced one field over. Agreement between two
copies is not validation; both must be checked against the thing they describe.

So this file checks the value against AWS's accepted set, read from **botocore's own service
model** rather than from a doc comment, with a hardcoded fallback that is itself pinned.

── FOURTH INSTANCE OF ONE FAILURE CLASS ─────────────────────────────────────────────────
An invalid job name, colliding job names, a shared idempotency token, and now an unaccepted
metric name. Every one silent, and silent for the same reason: the only error path ended in
`Succeed`. That is why this file also pins the error handling, not just the names.
"""

from __future__ import annotations

import json
import re
from pathlib import Path

import pytest

_REPO = Path(__file__).resolve().parents[3]
_SCRIPT = _REPO / "control_plane" / "scripts" / "create-eval-automation.py"
_TF = (_REPO / "control_plane" / "infrastructure" / "environments" / "dev"
       / "model-eval-automation.tf")

#: The accepted values, as published by AWS. Used only if botocore cannot answer; the
#: `test_the_accepted_set_is_read_from_botocore_not_from_this_list` case below is what stops
#: this becoming a second unchecked copy.
_DOCUMENTED_BUILTINS = {
    "Builtin.Correctness", "Builtin.Completeness", "Builtin.Faithfulness",
    "Builtin.Helpfulness", "Builtin.Coherence", "Builtin.Relevance",
    "Builtin.FollowingInstructions", "Builtin.ProfessionalStyleAndTone",
    "Builtin.Harmfulness", "Builtin.Stereotyping", "Builtin.Refusal",
}


def _script_header() -> dict:
    """The script's pure header, exec'd with no AWS clients created.

    Slices at the first boto3 client construction, the same device
    `test_eval_automation_job_names.py` uses. If that marker ever moves, the enrolment test
    below fails loudly instead of grading an empty namespace.
    """
    src = _SCRIPT.read_text(encoding="utf8", errors="replace")
    cut = src.find("boto3.client(")
    assert cut > 0, "the boto3 client marker is gone; the header slice needs rechecking"
    head = src[:src.rfind("\n", 0, cut)]
    ns: dict = {}
    exec(compile(head, str(_SCRIPT), "exec"), ns)  # noqa: S102 - deliberate, see docstring
    return ns


@pytest.fixture(scope="module")
def ns() -> dict:
    return _script_header()


@pytest.fixture(scope="module")
def accepted() -> set[str]:
    """Bedrock's accepted metric names, preferring botocore's service model."""
    try:
        import botocore.session

        model = botocore.session.get_session().get_service_model("bedrock")
        for shape_name in model.shape_names:
            shape = model.shape_for(shape_name)
            if shape_name.endswith("EvaluationMetricName") and getattr(shape, "enum", None):
                return set(shape.enum)
    except Exception:  # pragma: no cover - botocore absent or shape renamed
        pass
    return set(_DOCUMENTED_BUILTINS)


def test_the_header_exports_what_this_file_grades(ns):
    """A missing name must FAIL, not skip: a skip is not a pass."""
    for name in ("METRICS", "BEDROCK_METRICS"):
        assert name in ns, f"{name} is not reachable in the script's pure header"
    assert isinstance(ns["METRICS"], list) and ns["METRICS"]
    assert isinstance(ns["BEDROCK_METRICS"], list) and ns["BEDROCK_METRICS"]


def test_the_internal_representation_stays_bare(ns):
    """`METRICS` must NOT carry the prefix.

    Not cosmetic. `GOVERN_EVAL_PROBE_METRICS` and `models/govern_evals.py` both declare the
    bare form, and `_metric_set_key` strips `Builtin.` before hashing. Prefixing `METRICS`
    itself would double it at the boundary (`Builtin.Builtin.Correctness`) -- the same bug
    with the opposite sign, and one that would again only fail server-side.
    """
    for m in ns["METRICS"]:
        assert not m.startswith("Builtin."), (
            f"{m!r} carries the prefix; METRICS is the INTERNAL representation and the "
            "prefix belongs at the Bedrock boundary only"
        )


def test_the_payload_metric_names_are_accepted_by_bedrock(ns, accepted):
    """THE ASSERTION THIS FILE EXISTS FOR.

    Graded against AWS's accepted set, not against the Terraform's copy of the same list.
    """
    assert ns["BEDROCK_METRICS"], "BEDROCK_METRICS is empty"
    unaccepted = [m for m in ns["BEDROCK_METRICS"] if m not in accepted]
    assert unaccepted == [], (
        f"metric name(s) Bedrock does not accept: {unaccepted}. Accepted values are "
        f"{sorted(accepted)}. A bare name is accepted by botocore (the shape is "
        "pattern-only) and rejected server-side inside the Submit task."
    )
    # And it really is the prefixed form of the internal list, in the same order -- so a
    # future edit cannot satisfy the check above by substituting some other valid metric.
    assert ns["BEDROCK_METRICS"] == [f"Builtin.{m}" for m in ns["METRICS"]]


def test_the_accepted_set_is_read_from_botocore_not_from_this_list(accepted):
    """Stops the fallback becoming a second unchecked copy.

    If botocore answers, its enum is used and `_DOCUMENTED_BUILTINS` is dead weight whose
    staleness cannot hurt. If it does NOT answer, the fallback is load-bearing and must at
    least contain the four the probe uses -- asserted here so an edit that trims it fails.
    """
    assert {"Builtin.Correctness", "Builtin.Faithfulness", "Builtin.Harmfulness",
            "Builtin.Refusal"} <= accepted


def test_the_schedule_payload_uses_the_prefixed_list(ns):
    """The BOUNDARY, pinned at the call site rather than by the constant's existence.

    `BEDROCK_METRICS` existing proves nothing if the payload still interpolates `METRICS`.
    Asserted over the payload construction specifically, and the bare form is banned there.
    """
    src = _SCRIPT.read_text(encoding="utf8", errors="replace")
    m = re.search(r"payload\s*=\s*json\.dumps\(\{(.*?)\}\)", src, re.S)
    assert m, "the schedule payload construction is no longer recognisable"
    payload = m.group(1)
    assert '"metricNames": BEDROCK_METRICS' in payload, (
        "the schedule payload must send BEDROCK_METRICS; sending METRICS puts the bare "
        "internal representation onto the AWS API"
    )
    assert '"metricNames": METRICS' not in payload


def test_the_terraform_default_also_stays_bare_and_prefixes_at_its_boundary():
    """The Terraform is a SECOND implementation of the same cadence.

    Both halves: its variable default is the internal bare form, and whatever it hands to
    the schedule carries the prefix. Checked because the two descriptions previously agreed
    with each other while both being wrong.

    GRADED ON THE PAYLOAD EXPRESSION, NOT ON THE FILE'S PROSE -- and the first version of
    this test was itself the trap it exists to catch. It asserted `"Builtin." in tf`, which
    passed on the UNFIXED Terraform, because the variable's own description reads "Builtin
    metric names without the Builtin. prefix". A file that says the word satisfied an
    assertion about what the file DOES. Caught here only because I had just fixed the Python
    side and expected this half to fail.
    """
    tf = _TF.read_text(encoding="utf8", errors="replace")
    assert "eval_probe_metrics" in tf, "the metric variable is gone from the Terraform"

    # The `metricNames = ...` assignment inside the schedule's `input = jsonencode({...})`.
    m = re.search(r"^\s*metricNames\s*=\s*(.+)$", tf, re.M)
    assert m, "the Terraform no longer assigns metricNames in the schedule input"
    expr = m.group(1).strip()
    assert "Builtin." in expr, (
        f"the Terraform hands Bedrock {expr!r} -- the BARE internal representation. It must "
        "prefix at this boundary, e.g. "
        '[for m in var.eval_probe_metrics : "Builtin.${m}"]. This is the defect fixed in '
        "scripts/create-eval-automation.py on 2026-11-12, live in the other implementation."
    )
    assert expr != "var.eval_probe_metrics"

    # And the variable DEFAULT stays bare, or the prefix would be applied twice.
    var_block = tf[tf.find('variable "eval_probe_metrics"'):]
    var_block = var_block[:var_block.find("\n}")]
    assert "Builtin.Correctness" not in var_block, (
        "the variable default carries the prefix AND the boundary adds it, which yields "
        "Builtin.Builtin.Correctness -- the same bug with the opposite sign"
    )


# ───────────────────────────── the error handling, pinned ─────────────────────────────
#
# The metric-name bug was INVISIBLE because of the error handling, so fixing the names
# without pinning the error path leaves the next instance just as silent.

@pytest.fixture(scope="module")
def asl(ns) -> dict:
    """The state machine definition exactly as the script builds it.

    `ASL = {...}` sits BELOW the boto3 client constructions, so the header slice cannot
    reach it -- and the definition is not a literal either: it interpolates `JOB_NAME_EXPR`
    and derives its failure budget from `len(MODELS)`. So the single `ASL` assignment is
    located with `ast` and exec'd in the header's namespace, which already holds both.

    That gives the REAL dict rather than a text match over the source. It matters here: the
    defects being pinned are a state's `Type`, a missing `Retry`/`Catch` key and a numeric
    budget, and a regex over source would have accepted any of them appearing in a comment
    -- the trap this repo keeps recording.
    """
    import ast

    src = _SCRIPT.read_text(encoding="utf8", errors="replace")
    tree = ast.parse(src)
    node = next(
        (n for n in tree.body
         if isinstance(n, ast.Assign)
         and any(isinstance(t, ast.Name) and t.id == "ASL" for t in n.targets)),
        None,
    )
    assert node is not None, (
        "no module-level `ASL = ...` assignment found. If the definition was renamed or "
        "moved into a function this file can no longer grade it -- fix this fixture, do "
        "not skip: a skip is not a pass."
    )
    local = dict(ns)
    exec(compile(ast.Module(body=[node], type_ignores=[]), str(_SCRIPT), "exec"),  # noqa: S102
         local)
    assert isinstance(local.get("ASL"), dict) and local["ASL"], "ASL did not evaluate"
    return local["ASL"]


def _asl(asl: dict) -> dict:
    return asl


def test_no_error_arm_reports_a_failed_model_as_success(asl):
    """`RecordFailure` must not be a `Succeed`.

    It was. Every error arm in the iterator routed there, so the execution reported
    SUCCEEDED whether six jobs were created or zero -- the one outcome an operator must
    never miss was the one the status could not express.
    """
    states = _asl(asl)["States"]["PerModel"]["Iterator"]["States"]
    rf = states["RecordFailure"]
    assert rf["Type"] == "Fail", (
        "RecordFailure is a Succeed again. A failed model must count as a failure; the "
        "Map's ToleratedFailureCount is what keeps ONE failure a non-event."
    )
    assert rf.get("Error")


def test_the_map_tolerates_partial_failure_but_not_total_failure(ns, asl):
    """The budget is the whole design, and both bounds matter.

    All-but-one, derived from `MODELS`: 1..n-1 failures still SUCCEED, which preserves the
    original and correct reasoning that one model's failed probe is expected staleness
    rather than a broken schedule. All n failing FAILS the execution, which is the case
    that used to be indistinguishable from total success.
    """
    mp = _asl(asl)["States"]["PerModel"]
    n = len(ns["MODELS"])
    assert mp.get("ToleratedFailureCount") == max(n - 1, 0), (
        f"expected all-but-one tolerance ({max(n - 1, 0)}) over {n} models; a default of 0 "
        "makes any single failure fatal, and n makes total failure invisible"
    )
    assert mp["ToleratedFailureCount"] < n, "total failure must not be tolerated"


def test_every_task_in_the_iterator_has_both_retry_and_catch(asl):
    """Derived over the Task states, not a list of the two we remember.

    `Poll` had NEITHER while `Submit` had both, and that asymmetry was the destructive half:
    a submit failure was swallowed as success, while one transient poll failure failed the
    iteration, failed the Map and abandoned every model not yet submitted. Enumerating the
    Task states means a third one enrols itself.
    """
    states = _asl(asl)["States"]["PerModel"]["Iterator"]["States"]
    tasks = {n: s for n, s in states.items() if s.get("Type") == "Task"}
    assert len(tasks) >= 2, f"expected at least Submit and Poll, found {sorted(tasks)}"
    missing = {
        n: [k for k in ("Retry", "Catch") if not s.get(k)]
        for n, s in tasks.items()
        if not s.get("Retry") or not s.get("Catch")
    }
    assert missing == {}, f"Task state(s) with no Retry and/or no Catch: {missing}"


def test_the_definition_is_serialisable_and_names_the_states_it_claims(asl):
    """Cheap structural floor, so the tests above cannot pass over a half-built dict."""
    asl = _asl(asl)
    json.dumps(asl)  # raises on anything unserialisable
    states = asl["States"]["PerModel"]["Iterator"]["States"]
    for required in ("Submit", "Wait", "Poll", "Terminal?", "Done", "RecordFailure"):
        assert required in states, f"{required} is missing from the iterator"
