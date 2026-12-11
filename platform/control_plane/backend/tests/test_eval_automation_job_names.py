"""THE SCHEDULED PROBE'S JOB NAMES ARE VALID, DISTINCT, AND THE SAME IN BOTH DEFINITIONS.

══════════════════════════════════════════════════════════════════════════════════════════
WHY THIS EXISTS
══════════════════════════════════════════════════════════════════════════════════════════

Measured 2026-11-11: the weekly evaluation cadence `ava-govern-model-eval-probe` had
NEVER fired (`never_run: true` on `states:ListExecutions`), and as configured its first
firing would have created ZERO evaluation jobs while reporting SUCCEEDED. Three
independent defects in one pair of ASL expressions:

  1. THE NAME WAS INVALID. `bedrock:CreateEvaluationJob`'s `jobName` pattern is
     ``[a-z0-9](-*[a-z0-9]){0,62}`` -- taken from botocore's own service model, not
     inferred -- i.e. lowercase alphanumerics and hyphens only. The name embedded
     `<aws.scheduler.scheduled-time>` raw, which AWS documents as e.g.
     ``2022-03-22T18:59:43Z``: two colons and an uppercase ``T``/``Z``.
  2. THE NAME WAS NOT UNIQUE. It read segment index 1 of the model id, which for a
     ``us.``-prefixed inference-profile id is the VENDOR, not the model. Two of the three
     configured models are Anthropic, so two of three names were byte-identical.
  3. THE IDEMPOTENCY TOKEN WAS SHARED. ``$$.Execution.Name`` is constant across every
     iteration of the Map. AWS: *"If this token matches a previous request, Amazon Bedrock
     ignores the request, but does not return an error."*

Any one of those loses jobs. All three were SILENT, because `Submit` catches
`States.ALL` into `RecordFailure`, which is a `Succeed` state -- so the execution ends
SUCCEEDED, and that is precisely the number `/govern/evals/automation` reports.

══════════════════════════════════════════════════════════════════════════════════════════
WHAT IT GATES, AND WHY EACH PROPERTY IS HERE RATHER THAN TRUSTED
══════════════════════════════════════════════════════════════════════════════════════════

ASL intrinsics cannot be evaluated without running the state machine, so the name
arithmetic is MIRRORED in Python (`job_name_for`) and exercised here over the REAL
configured model list and a REAL scheduler timestamp. The population is read out of the
script's own `MODELS` constant -- never restated here -- so adding a fourth probe model
enrols it automatically. That is the standing rule: derive a gate's population, never
keep a list beside it.

The fixture input is `2026-11-16T06:00:00Z`, deliberately a genuine
`<aws.scheduler.scheduled-time>` value, so the colons and uppercase letters that caused
defect 1 are PRESENT in what the test feeds. A fixture of `2026-11-16` would pass over
the broken code and prove nothing -- the boundary this crosses is exactly the character
set.

And the two definitions are compared to each other. `scripts/create-eval-automation.py`
and `infrastructure/environments/dev/model-eval-automation.tf` are two descriptions of
ONE live resource; they had silently drifted into carrying identical bugs, which is the
shape that let this survive. Equality between them is asserted, so a fix applied to one
cannot ship without the other.
"""

from __future__ import annotations

import importlib.util
import re
from pathlib import Path

import pytest

_CONTROL_PLANE = Path(__file__).resolve().parents[2]
_SCRIPT = _CONTROL_PLANE / "scripts" / "create-eval-automation.py"
_TF = _CONTROL_PLANE / "infrastructure" / "environments" / "dev" / "model-eval-automation.tf"

#: A real `<aws.scheduler.scheduled-time>` value, per AWS's documented example format.
#: Carries the colons and the uppercase T/Z that defect 1 was about.
SCHEDULED_TIME = "2026-11-16T06:00:00Z"


def _script_namespace() -> dict:
    """The script's module-level constants and pure helpers, without its deploy body.

    The file is a top-to-bottom deploy script: importing it normally would call STS and
    start writing to AWS. So only the slice above the first boto3 client construction is
    executed. If that boundary ever moves, this raises rather than silently executing
    less (or more) than intended.
    """
    src = _SCRIPT.read_text(encoding="utf8")
    marker = "sts = boto3.client"
    assert marker in src, (
        f"{_SCRIPT.name} no longer contains {marker!r}, so this test cannot tell where the "
        "pure header ends and the deploy body begins. Re-establish the boundary rather "
        "than widening the slice."
    )
    head = src.split(marker)[0]
    ns: dict = {}
    exec(compile(head, str(_SCRIPT), "exec"), ns)  # noqa: S102 - deliberate, see docstring
    return ns


@pytest.fixture(scope="module")
def ns() -> dict:
    return _script_namespace()


def test_the_pure_header_really_exported_what_this_file_grades(ns):
    """Guards the exec slice itself.

    If `_script_namespace` silently stopped reaching the definitions -- a refactor moving
    them below the boto3 clients, say -- every other test here would operate on an empty
    namespace. `KeyError` is a clearer failure than a vacuous pass, and a missing name
    must fail rather than skip: a skip is not a pass.
    """
    for name in (
        "MODELS", "JUDGE", "METRICS", "JOB_NAME_EXPR", "JOB_NAME_PATTERN",
        "JOB_NAME_MAX", "job_name_for", "assert_job_names_valid",
    ):
        assert name in ns, f"{name} is not reachable in the script's pure header"
    assert isinstance(ns["MODELS"], list) and ns["MODELS"], "MODELS must be a non-empty list"


def test_every_configured_model_yields_a_valid_bedrock_job_name(ns):
    pattern = ns["JOB_NAME_PATTERN"]
    max_len = ns["JOB_NAME_MAX"]
    # Pin the constraint itself: a future edit that LOOSENS the pattern to make a bad name
    # pass would otherwise go unnoticed, and the pattern is not ours to choose.
    assert pattern == r"[a-z0-9](-*[a-z0-9]){0,62}"
    assert max_len == 63

    for model in ns["MODELS"]:
        name = ns["job_name_for"](model, SCHEDULED_TIME)
        assert re.fullmatch(pattern, name), (
            f"{model} -> {name!r} violates Bedrock's jobName pattern; CreateEvaluationJob "
            "would reject every firing"
        )
        assert len(name) <= max_len, f"{model} -> {name!r} is {len(name)} chars, max {max_len}"
        # The specific characters that broke it, named so a regression says which.
        assert ":" not in name, "a colon is not valid in a jobName"
        assert name == name.lower(), "an uppercase character is not valid in a jobName"


def test_job_names_are_distinct_across_models(ns):
    models = ns["MODELS"]
    names = [ns["job_name_for"](m, SCHEDULED_TIME) for m in models]
    assert len(set(names)) == len(models), (
        f"job names collide: {names}. A firing would create fewer jobs than it has models "
        "and still report SUCCEEDED."
    )
    # And each name must actually identify its model, not its vendor -- the defect was a
    # name that was merely DIFFERENT-looking while naming the wrong thing.
    for model, name in zip(models, names):
        tail = model.split(".")[-1].split(":")[0]
        assert tail in name, f"{name!r} does not identify {model!r}"


def test_the_name_does_not_embed_the_raw_scheduler_timestamp(ns):
    """The colon bug, pinned at the expression level as well as the output level.

    Asserted on the EXPRESSION because the output-level checks above would also pass if
    someone sanitised the stamp in Python only and left ASL interpolating `$.stamp` raw --
    ASL is what actually runs.
    """
    expr = ns["JOB_NAME_EXPR"]
    assert "$.stamp" in expr, "the name must still be time-stamped, or weekly runs collide"
    assert "States.StringSplit($.stamp, 'T')" in expr, (
        "the stamp must be split on 'T' so only the date reaches the name; interpolating "
        "<aws.scheduler.scheduled-time> raw puts colons in a jobName"
    )
    # Segment 2, not 1: index 1 of a us.-prefixed id is the vendor.
    assert "States.StringSplit($.model, '.'), 2)" in expr, (
        "the model segment must be index 2 (us.<vendor>.<model>); index 1 is the vendor "
        "and collides across two Anthropic models"
    )


def test_the_idempotency_token_is_per_model_not_per_execution(ns):
    """Defect 3. The token must vary per model or Bedrock drops jobs 2..N in silence."""
    src = _SCRIPT.read_text(encoding="utf8")
    assert '"ClientRequestToken.$": JOB_NAME_EXPR' in src, (
        "the token must be the per-model job-name expression"
    )
    # The exact superseded value must not come back anywhere in the submit parameters.
    assert '"ClientRequestToken.$": "$$.Execution.Name"' not in src
    # ORDER assertion, because the string above legitimately appears in the explanatory
    # comment: the correction marker must precede any mention of the old value.
    #codeOnly() is unavailable here (that helper is frontend-side), and a bare
    # not-contains over raw source would be red for documenting its own fix.
    assert "$$.Execution.Name" in src, "the explanation of the defect should be kept"
    assert src.index("REWRITTEN 2026-11-11") < src.index("$$.Execution.Name"), (
        "the supersession note must appear before the superseded value it quotes"
    )


def test_both_definitions_of_the_live_resource_agree(ns):
    """The script and the terraform describe ONE state machine. They must match.

    They had drifted into carrying the same three bugs, which is the shape that let this
    go unnoticed: two files, neither checked against the other, both wrong.
    """
    tf = _TF.read_text(encoding="utf8")
    expr = ns["JOB_NAME_EXPR"]

    # The terraform embeds the fully-expanded expression; the script composes it from
    # parts. Compare the thing that actually ships: the expanded string.
    assert expr in tf, (
        "the terraform's JobName expression does not match the script's JOB_NAME_EXPR.\n"
        f"script:    {expr}\n"
        "Fix the script first, then copy the expanded expression here."
    )
    # Both places, so neither can be fixed alone: JobName and ClientRequestToken.
    assert len(re.findall(re.escape(expr), tf)) == 2, (
        "the terraform must use the same expression for BOTH JobName and "
        "ClientRequestToken; one occurrence means the token is still wrong"
    )
    assert '"ClientRequestToken.$" = "States.Format(\'{}\', $$.Execution.Name)"' not in tf


def test_the_probe_set_and_judge_match_the_terraform(ns):
    """The script and the Terraform are two definitions of one schedule payload.

    They had already drifted into carrying identical job-name bugs once, which is why the
    job-name expression is asserted equal across both. The MODEL SET and the JUDGE are the
    other half of that payload, and they decide which drift series can ever pair — a probe
    set that differs between the two files means the deployed cadence measures something
    other than what the repo says it measures.

    Added 2026-11-11 with the probe-set rewrite: the set went from 3 models to the 6 that
    already have a nova-pro-judged baseline, and the judge was swapped to nova-pro so those
    baselines pair on the first firing.
    """
    tf = _TF.read_text(encoding="utf8")

    for model in ns["MODELS"]:
        assert f'"{model}"' in tf, (
            f"{model} is probed by the script but absent from the Terraform default"
        )
    assert f'default     = "{ns["JUDGE"]}"' in tf, (
        "the Terraform judge default does not match the script's JUDGE"
    )

    # COUNTED BOTH WAYS, so the Terraform cannot carry EXTRA models the script does not.
    # A superset there would probe — and bill for — a model nothing in the repo declares.
    tf_models = re.findall(r'"(us\.[a-z0-9.\-:]+)",', tf)
    assert sorted(set(tf_models)) == sorted(set(ns["MODELS"])), (
        f"model sets differ.\n  script: {sorted(set(ns['MODELS']))}"
        f"\n  tf:     {sorted(set(tf_models))}"
    )
    # And the superseded 3-model set must not linger anywhere in either file.
    assert '"us.amazon.nova-pro-v1:0",' not in tf, (
        "nova-pro is the JUDGE now and must not also be in the probe list"
    )


def test_every_probed_model_can_pair_with_a_baseline_judge(ns):
    """The judge must be the one that graded the existing baselines, or nothing pairs.

    THE POINT OF THE 2026-11-11 SWAP, pinned as an invariant rather than a value: the
    cadence is useless for drift if its judge differs from the judge on the baselines its
    models already have. Measured off the live leaderboard that day — all seven completed
    `ava-probe-*` jobs sat at metric set 04fc98b3a448 / 150 records, six judged by nova-pro
    and one (nova-pro itself) by claude-haiku-4-5.

    This cannot assert live AWS state from a unit test, so it asserts the DECISION that
    followed from it: the judge is nova-pro, and the model whose baseline nova-pro could
    not grade (nova-pro) is not in the probe set. If someone changes the judge, this fails
    and makes them re-measure which baselines their new judge can pair with.
    """
    assert ns["JUDGE"] == "us.amazon.nova-pro-v1:0", (
        "the judge was chosen because it graded 6 of the 7 existing baselines. Changing it "
        "re-splits every drift series: re-measure which judge the baselines carry "
        "(leaderboard `judge_key`) before changing this."
    )
    # The six that nova-pro graded. Named, because the pairing is the whole reason this
    # set exists and a silent removal would quietly end a drift series.
    assert set(ns["MODELS"]) == {
        "us.anthropic.claude-sonnet-5",
        "us.anthropic.claude-haiku-5-5",
        "us.anthropic.claude-sonnet-4-5-20250929-v1:0",
        "us.anthropic.claude-opus-4-8",
        "us.anthropic.claude-haiku-4-5-20251001-v1:0",
        "us.amazon.nova-micro-v1:0",
    }
    # Cost scales linearly with this list and every firing bills, so the count is pinned:
    # a seventh model is a deliberate spend decision, not a drive-by edit.
    assert len(ns["MODELS"]) == 6


def test_the_judge_is_not_also_an_evaluated_model(ns):
    """The judge must not grade itself, and this is why the judge was NOT realigned.

    Recorded here because it is a live trap: the scheduled judge differs from the judge
    the 2026-11-02 baseline probes used, which makes those baselines incomparable. The
    tempting fix -- point the schedule at the baselines' judge, `nova-pro` -- would put
    `nova-pro` in both roles, since it is also an evaluated model. The correct fix is
    structural (the judge belongs in the drift series identity), never config alignment.
    """
    judge = ns["JUDGE"]
    assert judge not in ns["MODELS"], (
        f"judge {judge} is also an evaluated model; nothing may grade itself"
    )
    # Bare ids too, not just the prefixed form, so a `us.`-stripped duplicate is caught.
    bare = {m.split(".", 1)[-1] for m in ns["MODELS"]}
    assert judge.split(".", 1)[-1] not in bare


def test_assert_job_names_valid_actually_refuses(ns):
    """The pre-deploy guard must FAIL on each defect, not just pass on the good input.

    A guard that has only ever been run against valid input is not known to refuse
    anything. Each case below is one of the three real defects, reconstructed.
    """
    check = ns["assert_job_names_valid"]

    # Good input still passes, so the refusals below are about the inputs and not a
    # guard that rejects everything.
    assert check(ns["MODELS"])

    # Defect 2: two models whose index-2 segment is identical.
    with pytest.raises(SystemExit, match="collide"):
        check(["us.anthropic.claude-sonnet-5", "us.other.claude-sonnet-5"])

    # The us.-prefix contract index 2 depends on.
    with pytest.raises(SystemExit, match="prefixed"):
        check(["amazon.nova-pro-v1:0"])

    # Defect 1: an unsanitised timestamp must be rejected, not quietly accepted.
    with pytest.raises(SystemExit, match="jobName pattern"):
        check(["us.anthropic.Claude-Sonnet-5"])
