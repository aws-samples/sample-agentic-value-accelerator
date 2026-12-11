"""The evaluation judge routes through an inference profile, and NEVER breaks if it cannot.

WHY: `core/inference_profiles.attribution_is_live` has said since it was written that "the
agents must pass the profile ARN where they currently pass a model id". Nothing did —
measured 2026-11-18, 16 ACTIVE AVA profiles and ZERO CloudWatch series dimensioned by one.
This is the caller half, and it is now PROVEN end to end: a real invocation through the
resolved ARN came back out of `/aws/bedrock/model-invocations` with
`modelId: arn:...:application-inference-profile/<id>`, which is what lets Cost Explorer
group that spend exactly (Tier 1) instead of apportioning it (Tier 3).

TWO PROPERTIES OUTRANK THE ATTRIBUTION, and both are about not breaking evaluations:

  1. AN EXPLICIT `model_id` IS PASSED THROUGH UNCHANGED. A caller naming a model must get
     that model. Substituting a profile ARN would change which model scored the case, and
     every score in the product is downstream of that.
  2. ANY FAILURE FALLS BACK TO THE BARE MODEL ID. Attribution is a reporting nicety;
     running the evaluation is the job. A profile read that throws must not fail a run.
"""

from __future__ import annotations

import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "src"))

from core import aws_clients  # noqa: E402
import services.evaluation_runner as runner  # noqa: E402

PROFILE_ARN = (
    "arn:aws:bedrock:us-east-1:123456789012:application-inference-profile/abc123"
)


@pytest.fixture(autouse=True)
def clear_cache():
    """The target is cached per PROCESS, so it must be cleared between tests or the first
    test's answer silently becomes every later test's answer.

    It lives in `aws_clients`' shared handle table now (keyed on the credential epoch, via
    `process_cached`), so clearing means clearing that -- not a local global. Reaching into
    `_handles` is deliberate: the alternative is a test-only reset function in production
    code, and this fixture is the only thing that needs it.
    """
    aws_clients._handles.clear()
    yield
    aws_clients._handles.clear()


def fake_bedrock(profiles, raises=None):
    class C:
        def list_inference_profiles(self, **kw):
            if raises:
                raise raises
            return {"inferenceProfileSummaries": profiles}
    return C()


def matching_profile():
    return {
        "inferenceProfileName": f"ava-{runner.JUDGE_AGENT_ID}-us-anthropic-claude-sonnet-4-6",
        "inferenceProfileArn": PROFILE_ARN,
        "status": "ACTIVE",
        "models": [{
            "modelArn": "arn:aws:bedrock:us-east-1::foundation-model/"
                        + runner.JUDGE_MODEL_ID.split(".", 1)[1],
        }],
    }


# ───────────────────────── resolution ─────────────────────────


def test_it_routes_through_a_matching_profile(monkeypatch):
    monkeypatch.setattr(aws_clients, "client",
                        lambda *a, **k: fake_bedrock([matching_profile()]))
    target, why = runner.judge_invocation_target("us-east-1")
    assert target == PROFILE_ARN
    assert "names agent" in why


def test_with_NO_matching_profile_it_falls_back_and_says_why(monkeypatch):
    """The live state before a profile was created for the judge's model: the only AVA eval
    profile wrapped `claude-sonnet-5` while the judge invokes `claude-sonnet-4-6`."""
    other = {
        "inferenceProfileName": "ava-ava_strands_eval-us-anthropic-claude-sonnet-5",
        "inferenceProfileArn": "arn:aws:bedrock:us-east-1:123456789012:application-inference-profile/other",
        "status": "ACTIVE",
        "models": [{"modelArn": "x/anthropic.claude-sonnet-5"}],
    }
    monkeypatch.setattr(aws_clients, "client", lambda *a, **k: fake_bedrock([other]))
    target, why = runner.judge_invocation_target("us-east-1")
    assert target == runner.JUDGE_MODEL_ID, "the bare model id, not another model's profile"
    assert "no ACTIVE AVA inference profile wraps" in why


def test_A_FAILED_PROFILE_READ_NEVER_BREAKS_AN_EVALUATION(monkeypatch):
    """Attribution is a reporting nicety; running the evaluation is the job.

    Asserted on a bare `Exception` because the except arm is deliberately broad -- any
    failure here must degrade to the bare model id rather than propagate into a run.
    """
    monkeypatch.setattr(
        aws_clients, "client",
        lambda *a, **k: fake_bedrock([], raises=RuntimeError("denied")))
    target, why = runner.judge_invocation_target("us-east-1")
    assert target == runner.JUDGE_MODEL_ID
    assert "inference-profile read failed" in why
    assert "RuntimeError" in why, "name the failure so it is diagnosable"


def test_the_reason_is_never_empty_in_any_branch(monkeypatch):
    for client in (
        lambda *a, **k: fake_bedrock([matching_profile()]),
        lambda *a, **k: fake_bedrock([]),
        lambda *a, **k: fake_bedrock([], raises=ValueError("x")),
    ):
        aws_clients._handles.clear()
        monkeypatch.setattr(aws_clients, "client", client)
        _t, why = runner.judge_invocation_target("us-east-1")
        assert why and why.strip()


def test_the_profile_read_happens_ONCE_per_process(monkeypatch):
    """`ListInferenceProfiles` must not run per invocation -- the judge runs per CASE, and
    an evaluation is many cases."""
    calls = {"n": 0}

    class C:
        def list_inference_profiles(self, **kw):
            calls["n"] += 1
            return {"inferenceProfileSummaries": [matching_profile()]}

    monkeypatch.setattr(aws_clients, "client", lambda *a, **k: C())
    for _ in range(5):
        runner.judge_invocation_target("us-east-1")
    assert calls["n"] == 1, f"read {calls['n']} times, expected 1"


# ───────────────────────── the call sites ─────────────────────────


def test_an_EXPLICIT_model_id_is_NEVER_rerouted(monkeypatch):
    """THE PROPERTY THAT PROTECTS EVERY EVALUATION SCORE IN THE PRODUCT.

    A caller naming a model must get that model. If `judge_case` substituted a profile ARN
    over an explicit argument, a test harness pinning a specific judge model would silently
    be scored by a different one.

    Driven through the real `judge_case`, with a stub client that records what it was
    handed -- asserting the signature default alone would not prove the call site honours
    it.
    """
    seen = {}

    class StubClient:
        def converse(self, **kw):
            seen["modelId"] = kw["modelId"]
            return {"output": {"message": {"content": [
                {"text": '{"score": 80, "reasoning": "ok"}'}]}},
                "usage": {"inputTokens": 1, "outputTokens": 1}}

    # A profile DOES match, so a reroute would be possible -- that is what makes this a
    # real test rather than a vacuous one.
    monkeypatch.setattr(aws_clients, "client",
                        lambda *a, **k: fake_bedrock([matching_profile()]))
    spec = runner.EvaluatorSpec(
        id="e1", name="n", category="c", gate="hard", threshold=70.0,
        kind="judge", rubric="r",
    )
    runner.judge_case(
        case_input="i", expected="e", response="r", spec=spec,
        region="us-east-1", model_id="us.anthropic.claude-opus-4-8",
        client=StubClient(),
    )
    assert seen["modelId"] == "us.anthropic.claude-opus-4-8"
    assert seen["modelId"] != PROFILE_ARN, "an explicit model must never be rerouted"


def test_the_DEFAULT_path_does_resolve_a_profile(monkeypatch):
    """Crosses the other side of the same branch, so the passthrough test above cannot pass
    by the resolution never happening at all."""
    seen = {}

    class StubClient:
        def converse(self, **kw):
            seen["modelId"] = kw["modelId"]
            return {"output": {"message": {"content": [
                {"text": '{"score": 80, "reasoning": "ok"}'}]}},
                "usage": {"inputTokens": 1, "outputTokens": 1}}

    monkeypatch.setattr(aws_clients, "client",
                        lambda *a, **k: fake_bedrock([matching_profile()]))
    spec = runner.EvaluatorSpec(
        id="e1", name="n", category="c", gate="hard", threshold=70.0,
        kind="judge", rubric="r",
    )
    runner.judge_case(
        case_input="i", expected="e", response="r", spec=spec,
        region="us-east-1", client=StubClient(),
    )
    assert seen["modelId"] == PROFILE_ARN


def test_the_default_falls_back_to_the_bare_model_when_nothing_matches(monkeypatch):
    seen = {}

    class StubClient:
        def converse(self, **kw):
            seen["modelId"] = kw["modelId"]
            return {"output": {"message": {"content": [
                {"text": '{"score": 80, "reasoning": "ok"}'}]}},
                "usage": {"inputTokens": 1, "outputTokens": 1}}

    monkeypatch.setattr(aws_clients, "client", lambda *a, **k: fake_bedrock([]))
    spec = runner.EvaluatorSpec(
        id="e1", name="n", category="c", gate="hard", threshold=70.0,
        kind="judge", rubric="r",
    )
    runner.judge_case(
        case_input="i", expected="e", response="r", spec=spec,
        region="us-east-1", client=StubClient(),
    )
    assert seen["modelId"] == runner.JUDGE_MODEL_ID


def test_the_judge_agent_id_is_stable_because_the_profile_name_encodes_it():
    """`profile_name(agent_id, model_id)` is a pure function of its inputs, so renaming
    this constant orphans the profile that was created for it -- the resolver would then
    fall back and attribution would silently stop."""
    from core.inference_profiles import profile_name

    assert runner.JUDGE_AGENT_ID == "evaluation_judge"
    assert profile_name(runner.JUDGE_AGENT_ID, runner.JUDGE_MODEL_ID) == (
        "ava-evaluation_judge-us-anthropic-claude-sonnet-4-6"
    )
