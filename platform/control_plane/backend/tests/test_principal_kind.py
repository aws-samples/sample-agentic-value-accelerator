"""WHAT KIND of principal is spending, and what does that verdict rest on?

WHY THIS CLASSIFIER EXISTS -- it is a finding, not a feature request. Measured across both
spend regions over 30 days on 2026-11-18, by token share:

    39.7%  a HUMAN IAM user (19,219 calls, 11.0M tokens)
    33.4%  AVA's OWN governance tooling (44 eval-role callers)
    24.2%  a Bedrock console/service role
     2.2%  an actual Lambda workload
     0.0%  AgentCore runtimes -- the governed fleet (13 callers, 8,196 tokens)

97.3% of Bedrock spend was not driven by any business use case, so asking an operator to
hand-map 677 `bedrock_evaluation_<random>` sessions to use cases would be a mapping
feature for a population with nothing to map.

THE PROPERTY THAT MAKES THIS PUBLISHABLE: the kind is INFERRED while the cost and tokens
beside it are MEASURED, so every classification carries the BASIS it rests on. Publishing
an inference next to a measurement under one badge is this repo's cardinal defect.
"""

from __future__ import annotations

import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "src"))

from core.caller_attribution import (  # noqa: E402
    BASIS_CONVENTION,
    BASIS_NONE,
    BASIS_STRUCTURAL,
    CLAIMABLE_KINDS,
    KIND_AGENT_RUNTIME,
    KIND_EVAL_JOB,
    KIND_HUMAN,
    KIND_META,
    KIND_PLATFORM_TOOLING,
    KIND_SERVICE_ROLE,
    KIND_UNKNOWN,
    KIND_WORKLOAD,
    CallerAttribution,
    classify_principal,
    rollup_by_kind,
    split_identity,
)

ACCT = "123456789012"


def arn(role: str, session: str = "") -> str:
    base = f"arn:aws:sts::{ACCT}:assumed-role/{role}"
    return f"{base}/{session}" if session else base


# ───────── the real identity shapes from the reference account ─────────


@pytest.mark.parametrize("identity,kind,basis", [
    # STRUCTURAL -- the ARN grammar says it, and a rename cannot change that.
    (f"arn:aws:iam::{ACCT}:user/gs1", KIND_HUMAN, BASIS_STRUCTURAL),
    (f"arn:aws:iam::{ACCT}:root", KIND_HUMAN, BASIS_STRUCTURAL),
    (f"arn:aws:sts::{ACCT}:federated-user/alice", KIND_HUMAN, BASIS_STRUCTURAL),
    # CONVENTION -- a chosen name says it, and a rename breaks it silently.
    (arn("AVAGovernModelEvalRole", "creds-for-bedrock-client"),
     KIND_PLATFORM_TOOLING, BASIS_CONVENTION),
    (arn("AVAGovernModelEvalRole", "bedrock_evaluation_aJe3V6xLmK"),
     KIND_EVAL_JOB, BASIS_CONVENTION),
    (arn("Amazon-Bedrock-IAM-Role-20260209T092837", "creds-for-bedrock-client"),
     KIND_SERVICE_ROLE, BASIS_CONVENTION),
    (arn("ai-trust-platform-api-lambda-role", "ai-trust-production-workload"),
     KIND_WORKLOAD, BASIS_CONVENTION),
    (arn("SomeRuntimeRole", "BedrockAgentCore-abc123"),
     KIND_AGENT_RUNTIME, BASIS_CONVENTION),
])
def test_the_real_identity_shapes_classify_with_the_right_basis(identity, kind, basis):
    """Every one of these is a shape measured on the live account, not an invention.

    The BASIS is asserted alongside the kind on purpose: getting the label right while
    claiming structural certainty for a naming guess would be the quiet half of the defect
    this classifier is built to avoid.
    """
    got_kind, got_basis, detail = classify_principal(identity)
    assert got_kind == kind
    assert got_basis == basis
    assert detail, "a classification must say why"


def test_AN_UNRECOGNISED_ROLE_IS_UNKNOWN_AND_NEVER_A_WORKLOAD():
    """THE SINGLE MOST TEMPTING LINE IN THE CLASSIFIER, and the one that must not exist.

    Defaulting the fall-through to `workload` would file every principal we failed to
    recognise into the one bucket a customer acts on, inflating "application workload" with
    our own ignorance. The UNKNOWN bucket being visible is what the editable rule store
    exists to shrink -- hiding it would remove the reason to build that at all.
    """
    kind, basis, detail = classify_principal(arn("MysteryRole", "some-session"))
    assert kind == KIND_UNKNOWN
    assert kind != KIND_WORKLOAD
    assert basis == BASIS_NONE
    assert "MysteryRole" in detail, "name the thing we could not classify"


def test_an_empty_identity_is_unknown_not_crashing():
    kind, basis, _ = classify_principal("")
    assert (kind, basis) == (KIND_UNKNOWN, BASIS_NONE)


def test_the_SESSION_beats_the_ROLE_because_one_role_serves_several_kinds():
    """Measured on the reference account: `AVAGovernModelEvalRole` appears BOTH as
    `creds-for-bedrock-client` (platform tooling) and as `bedrock_evaluation_<id>` (44 eval
    jobs). A role-only classifier cannot tell them apart and would file all 44 as tooling,
    merging governance overhead with the eval workload it pays for.
    """
    tooling = classify_principal(arn("AVAGovernModelEvalRole", "creds-for-bedrock-client"))
    evaljob = classify_principal(arn("AVAGovernModelEvalRole", "bedrock_evaluation_xyz"))
    assert tooling[0] == KIND_PLATFORM_TOOLING
    assert evaljob[0] == KIND_EVAL_JOB
    assert tooling[0] != evaljob[0], "same role, different kinds -- the session decides"


def test_split_identity_separates_role_from_session():
    assert split_identity(arn("Role", "sess")) == ("Role", "sess")
    assert split_identity(arn("Role")) == ("Role", "")
    assert split_identity("") == ("", "")
    # A non-assumed-role ARN has no session, and must not fabricate one.
    assert split_identity(f"arn:aws:iam::{ACCT}:user/gs1")[1] == ""


# ───────── the kind registry is total, and claimability is derived ─────────


def test_every_kind_the_classifier_can_return_has_metadata():
    """A kind with no entry would render as a blank label and silently become "other".

    This is the hand-kept-list defect this repo has 29 recorded instances of, so the
    population is the classifier's own output over every shape the suite exercises, not a
    list retyped here.
    """
    shapes = [
        f"arn:aws:iam::{ACCT}:user/gs1",
        f"arn:aws:iam::{ACCT}:root",
        arn("AVAGovernModelEvalRole", "creds-for-bedrock-client"),
        arn("AVAGovernModelEvalRole", "bedrock_evaluation_x"),
        arn("Amazon-Bedrock-IAM-Role-20260209T092837", "s"),
        arn("my-lambda-role", "s"),
        arn("R", "BedrockAgentCore-x"),
        arn("MysteryRole", "s"),
        "",
    ]
    produced = {classify_principal(s)[0] for s in shapes}
    assert produced <= set(KIND_META), f"kinds with no metadata: {produced - set(KIND_META)}"
    for kind in produced:
        meta = KIND_META[kind]
        assert meta["label"], kind
        assert meta["why"], f"{kind} must say why it exists"
        assert isinstance(meta["claimable"], bool)


def test_claimability_is_DERIVED_from_the_registry_not_a_second_list():
    """Two hand-kept lists drift. `CLAIMABLE_KINDS` is a comprehension over KIND_META, so
    flipping one `claimable` flag needs exactly one edit."""
    assert CLAIMABLE_KINDS == frozenset(k for k, m in KIND_META.items() if m["claimable"])
    # The judgement itself, asserted so a silent flip is visible in a diff.
    assert KIND_WORKLOAD in CLAIMABLE_KINDS
    assert KIND_AGENT_RUNTIME in CLAIMABLE_KINDS
    assert KIND_HUMAN not in CLAIMABLE_KINDS, "a person is not a business use case"
    assert KIND_EVAL_JOB not in CLAIMABLE_KINDS, "governance overhead, not the use case under test"
    assert KIND_PLATFORM_TOOLING not in CLAIMABLE_KINDS
    assert KIND_SERVICE_ROLE not in CLAIMABLE_KINDS


# ───────── the rollup is an accounting identity ─────────


def _caller(identity: str, cost: float, tokens: int = 10, calls: int = 1):
    kind, basis, detail = classify_principal(identity)
    c = CallerAttribution(
        identity=identity, tokens_by_model={"m": tokens}, invocations=calls,
        principal_kind=kind, kind_basis=basis, kind_detail=detail,
    )
    c.cost_usd = cost
    return c


def test_the_rollup_sums_to_the_same_total_as_the_rows():
    """A rollup that can disagree with the rows it summarises is how one screen shows two
    different totals -- already recorded here as three cost windows rendered at once, all
    badged Live."""
    callers = [
        _caller(f"arn:aws:iam::{ACCT}:user/gs1", 2129.81),
        _caller(arn("AVAGovernModelEvalRole", "creds-for-bedrock-client"), 8.23),
        _caller(arn("AVAGovernModelEvalRole", "bedrock_evaluation_a"), 3.47),
        _caller(arn("AVAGovernModelEvalRole", "bedrock_evaluation_b"), 3.45),
        _caller(arn("MysteryRole", "s"), 1.00),
    ]
    rolled = rollup_by_kind(callers)
    assert sum(r["cost_usd"] for r in rolled) == pytest.approx(
        sum(c.cost_usd for c in callers)
    )
    assert sum(r["callers"] for r in rolled) == len(callers)
    assert sum(r["tokens"] for r in rolled) == sum(c.tokens_total for c in callers)
    assert sum(r["invocations"] for r in rolled) == sum(c.invocations for c in callers)


def test_the_rollup_groups_the_two_eval_jobs_together_and_keeps_tooling_apart():
    callers = [
        _caller(arn("AVAGovernModelEvalRole", "bedrock_evaluation_a"), 3.00),
        _caller(arn("AVAGovernModelEvalRole", "bedrock_evaluation_b"), 4.00),
        _caller(arn("AVAGovernModelEvalRole", "creds-for-bedrock-client"), 8.00),
    ]
    by = {r["kind"]: r for r in rollup_by_kind(callers)}
    assert by[KIND_EVAL_JOB]["callers"] == 2
    assert by[KIND_EVAL_JOB]["cost_usd"] == pytest.approx(7.00)
    assert by[KIND_PLATFORM_TOOLING]["callers"] == 1
    assert by[KIND_PLATFORM_TOOLING]["cost_usd"] == pytest.approx(8.00)


def test_the_rollup_is_ordered_by_cost_so_the_biggest_kind_is_first():
    callers = [
        _caller(arn("MysteryRole", "s"), 1.00),
        _caller(f"arn:aws:iam::{ACCT}:user/gs1", 999.00),
    ]
    rolled = rollup_by_kind(callers)
    assert rolled[0]["kind"] == KIND_HUMAN
    assert [r["cost_usd"] for r in rolled] == sorted(
        [r["cost_usd"] for r in rolled], reverse=True
    )


def test_each_kind_publishes_its_BASIS_MIX_so_confidence_is_not_uniform():
    """A bucket assembled from ARN structure and one assembled from our own naming do not
    deserve equal confidence, and a reader cannot tell them apart from the label."""
    callers = [
        _caller(f"arn:aws:iam::{ACCT}:user/gs1", 10.0),
        _caller(f"arn:aws:iam::{ACCT}:root", 5.0),
        _caller(arn("AVAGovernModelEvalRole", "creds-for-bedrock-client"), 1.0),
    ]
    by = {r["kind"]: r for r in rollup_by_kind(callers)}
    assert by[KIND_HUMAN]["basis_mix"] == {BASIS_STRUCTURAL: 2}
    assert by[KIND_PLATFORM_TOOLING]["basis_mix"] == {BASIS_CONVENTION: 1}


def test_an_unapportioned_caller_contributes_zero_to_the_rollup_without_crashing():
    """`cost_usd` is None when apportionment did not run. A rollup has to sum something, and
    treating None as 0.0 HERE is not the null-is-zero defect -- the row-level distinction is
    preserved on the row, which is what a reader inspects."""
    c = _caller(arn("MysteryRole", "s"), 0.0)
    c.cost_usd = None
    rolled = rollup_by_kind([c])
    assert rolled[0]["cost_usd"] == pytest.approx(0.0)
    assert rolled[0]["callers"] == 1


def test_a_kind_the_registry_does_not_know_is_folded_into_UNKNOWN_not_dropped():
    """Defensive: a row carrying a kind string from an older deploy must not vanish from
    the rollup, because a caller that disappears between the rows and the summary is how a
    partial total reads as a complete one."""
    c = _caller(arn("MysteryRole", "s"), 7.0)
    c.principal_kind = "some-future-kind"
    rolled = rollup_by_kind([c])
    assert len(rolled) == 1
    assert rolled[0]["kind"] == KIND_UNKNOWN
    assert rolled[0]["cost_usd"] == pytest.approx(7.0)
