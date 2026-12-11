"""Attribution must apportion per MODEL, refuse to guess, and never lose a dollar.

These are the three properties that make a derived figure publishable at all. Each one
corresponds to a defect this repo has already shipped once:

  * PER MODEL, NOT BLENDED -- `govern_cost_service` published a fleet blended
    $/invocation into every agent row as though it were a per-agent measurement.
  * REFUSE RATHER THAN GUESS -- `use_case_scope`'s classifier exists because a DENIED tag
    read was being counted as an untagged agent, i.e. unknown rendered as absent.
  * NEVER LOSE A DOLLAR -- untagged Cost Explorer groups were `continue`d, so $27,613.24
    of measured spend rendered as $0.00 on the FinOps surface.
"""

from __future__ import annotations

import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "src"))

from core.caller_attribution import (  # noqa: E402
    MAP_CONFLICT,
    MAP_INVALID,
    MAP_MATCHED,
    MAP_MEASURED,
    MAP_UNMAPPED,
    MAP_UNMEASURED,
    MAP_UNREADABLE,
    TIER_DERIVED,
    TIER_EXACT,
    TIER_METERED,
    TIER_RANK,
    TOKEN_BASIS_NOTE,
    CallerAttribution,
    CallerRule,
    apportion,
    classify_caller,
    derive_rules_from_profiles,
    reconcile,
    shorten_identity,
    KIND_WORKLOAD,
    KIND_HUMAN,
    KIND_UNKNOWN,
    KIND_PLATFORM_TOOLING,
    KIND_KUBERNETES,
    parse_kubernetes_workload,
    resolve_principal_kind,
    rollup_kubernetes_by_workload,
    K8S_UNDETERMINED,
    BASIS_DECLARED,
    KIND_META,
    CLAIMABLE_KINDS,
    OVERRIDABLE_KINDS,
    MAP_NOT_CLAIMABLE,
    classify_principal,
)

ROLE = "arn:aws:sts::123456789012:assumed-role/ai-trust-platform-api-lambda-role"
PROD = f"{ROLE}/ai-trust-production-workload"
EVAL = f"{ROLE}/ai-trust-hallucination-eval"


# ───────────────────── apportionment: per model, never blended ─────────────────────


def test_a_caller_is_charged_ITS_OWN_models_prices_not_a_blend():
    """THE PROPERTY THAT MAKES THIS DEFENSIBLE.

    Two models whose per-token price differs by 1.5x here (and by an order of magnitude in
    reality: Nova Micro vs Claude Opus). Caller `a` used only the cheap model. A blended
    split on total tokens would charge it at the fleet average and overstate its cost.

        nova: $40 over 4000 tokens      a: 1000 nova
        opus: $60 over  100 tokens      b: 3000 nova + 100 opus

        a = 40 * (1000/4000)                      = $10
        b = 40 * (3000/4000) + 60 * (100/100)     = $90

    A blended rate would give a = 100 * (1000/4100) = $24.39 -- 2.4x too much.
    """
    a = CallerAttribution(identity="a", tokens_by_model={"nova": 1000})
    b = CallerAttribution(identity="b", tokens_by_model={"nova": 3000, "opus": 100})
    callers, _ = apportion([a, b], {"nova": 40.0, "opus": 60.0})
    assert a.cost_usd == pytest.approx(10.0)
    assert b.cost_usd == pytest.approx(90.0)
    # And explicitly NOT the blended answer, so this cannot pass if someone "simplifies"
    # the loop into a single total-token division.
    assert a.cost_usd != pytest.approx(100.0 * (1000 / 4100), abs=0.01)


def test_cost_with_NO_measured_tokens_is_unapportionable_not_discarded():
    """A model Cost Explorer charges for but the log never saw.

    Dropping it is the $27,613-renders-as-$0 defect. It must leave the apportionment AND
    stay in the reconciliation.
    """
    a = CallerAttribution(identity="a", tokens_by_model={"nova": 10})
    callers, diag = apportion([a], {"nova": 5.0, "ghost-model": 7.0})
    assert a.cost_usd == pytest.approx(5.0), "only the model it used"
    assert diag["unapportionable_usd"] == pytest.approx(7.0), "the rest is NAMED, not lost"


def test_the_accounting_identity_balances_and_says_so():
    a = CallerAttribution(identity="a", tokens_by_model={"m": 1})
    b = CallerAttribution(identity="b", tokens_by_model={"m": 3})
    cost = {"m": 100.0, "unseen": 7.0}
    callers, diag = apportion([a, b], cost)
    ok, statement = reconcile(callers, cost, diag)
    assert ok is True
    assert "$100.00 apportioned" in statement
    assert "$7.00 unapportionable" in statement
    assert "$107.00 measured" in statement


def test_a_BROKEN_apportionment_is_refused_rather_than_published():
    """The identity is a gate on the response, not decoration.

    Simulating money going missing between measurement and split: the statement must say
    so in terms a surface can refuse to render.
    """
    a = CallerAttribution(identity="a", tokens_by_model={"m": 1})
    ok, statement = reconcile([a], {"m": 100.0}, {"apportioned_usd": 60.0, "unapportionable_usd": 0.0})
    assert ok is False
    assert "OUT BY" in statement
    assert "do not publish as attribution" in statement


def test_an_apportioned_zero_is_0_and_an_unrun_apportionment_is_None():
    """null-is-not-zero, applied to cost.

    A caller that was apportioned and came out at zero is a MEASUREMENT. A caller whose
    cost was never computed is not. Collapsing them would publish "this use case is free".
    """
    fresh = CallerAttribution(identity="x", tokens_by_model={"m": 5})
    assert fresh.cost_usd is None, "apportionment has not run"
    apportion([fresh], {"other-model": 10.0})
    assert fresh.cost_usd == 0.0, "it ran, and the honest answer is zero"


def test_the_token_basis_imprecision_is_stated():
    """Input and output tokens are priced differently and this splits on their sum.

    Stating it is the difference between an approximation and a wrong number.
    """
    assert "Input and output tokens are priced differently" in TOKEN_BASIS_NOTE
    assert "apportionment of a measured total" in TOKEN_BASIS_NOTE
    assert "not a measurement of one caller's bill" in TOKEN_BASIS_NOTE


# ───────────────────── classification: refuse rather than guess ─────────────────────


def test_a_more_specific_rule_wins_over_the_role_level_one():
    """One role commonly serves several workloads.

    Measured on the reference account: `ai-trust-platform-api-lambda-role` appears with
    BOTH `ai-trust-production-workload` (8,971 invocations) and
    `ai-trust-hallucination-eval` (600) -- different use cases sharing one role. Keying
    only on the role would merge a production workload with an eval harness.
    """
    rules = [
        CallerRule(pattern="ai-trust-platform-api-lambda-role", use_case_id="platform", specificity=1),
        CallerRule(pattern="ai-trust-production-workload", use_case_id="checkout", specificity=10),
    ]
    assert classify_caller(PROD, rules, KIND_WORKLOAD)[0] == "checkout"
    assert classify_caller(EVAL, rules, KIND_WORKLOAD)[0] == "platform"


def test_two_equally_specific_rules_naming_different_use_cases_are_REFUSED():
    """Not resolved by list order. Order is not a decision anyone made, and this
    apportions real money."""
    rules = [
        CallerRule(pattern="production", use_case_id="alpha", specificity=5),
        CallerRule(pattern="workload", use_case_id="beta", specificity=5),
    ]
    uc, source, detail = classify_caller(PROD, rules, KIND_WORKLOAD)
    assert uc is None
    assert source == MAP_CONFLICT
    assert "different use cases" in detail


def test_equally_specific_rules_agreeing_is_NOT_a_conflict():
    """Crosses the branch: two rules may both match as long as they name the same thing."""
    rules = [
        CallerRule(pattern="production", use_case_id="same", specificity=5),
        CallerRule(pattern="workload", use_case_id="same", specificity=5),
    ]
    uc, source, _ = classify_caller(PROD, rules, KIND_WORKLOAD)
    assert uc == "same"
    assert source == MAP_MATCHED


def test_an_UNREADABLE_rule_set_is_not_the_same_as_nothing_matching():
    """The distinction `use_case_scope` exists to preserve.

    `None` means we could not read the rules, so attribution is UNKNOWN. An empty list
    means we read them and nobody claimed this caller. Reporting the first as the second
    would publish "unattributed" over an estate we failed to evaluate.
    """
    assert classify_caller(PROD, None, KIND_WORKLOAD)[1] == MAP_UNREADABLE
    assert classify_caller(PROD, [], KIND_WORKLOAD)[1] == MAP_UNMAPPED
    assert MAP_UNREADABLE in MAP_UNMEASURED
    assert MAP_UNMAPPED in MAP_MEASURED


def test_a_matched_rule_with_a_MALFORMED_id_claims_nothing():
    rules = [CallerRule(pattern="production", use_case_id="   ", specificity=1)]
    uc, source, detail = classify_caller(PROD, rules, KIND_WORKLOAD)
    assert uc is None
    assert source == MAP_INVALID
    assert "malformed" in detail


def test_an_UNPARSEABLE_pattern_cannot_claim_a_caller():
    """A customer-entered regex is untrusted input. A bad one must be inert, not fatal --
    and must not match everything by accident."""
    rules = [CallerRule(pattern="([unclosed", use_case_id="nope", specificity=99)]
    uc, source, _ = classify_caller(PROD, rules, KIND_WORKLOAD)
    assert uc is None
    assert source == MAP_UNMAPPED


def test_an_empty_identity_is_unmapped_not_crashing():
    assert classify_caller("", [CallerRule(pattern=".", use_case_id="x")], KIND_WORKLOAD)[1] == MAP_UNMAPPED


# ───────────────────── identity hygiene ─────────────────────


def test_the_account_id_never_survives_into_a_rendered_identity():
    """This repo treats a bare 12-digit account id in a payload as a leak, and every
    caller ARN carries one."""
    short = shorten_identity(PROD)
    assert "123456789012" not in short
    assert short == "ai-trust-platform-api-lambda-role/ai-trust-production-workload"
    assert shorten_identity("arn:aws:iam::123456789012:user/gs1") == "user/gs1"
    assert "123456789012" not in shorten_identity("arn:aws:iam::123456789012:user/gs1")


@pytest.mark.parametrize("arn", [
    "arn:aws:iam::123456789012:role/SomeRole",
    "arn:aws:sts::123456789012:federated-user/alice",
    "arn:aws:iam::123456789012:root",
])
def test_the_account_id_is_masked_on_the_FALL_THROUGH_identity_shapes_too(arn: str):
    """THE GATE HOLE A MUTATION FOUND, and it was a real latent leak path.

    Deleting the `re.sub` that masks the account id left the whole suite GREEN, because
    every shape the tests covered went through the `assumed-role/` or `:user/` branch --
    and both of those SPLIT on a marker that happens to sit after the account id, so the
    split removes it whether or not the mask ran.

    The mask is only load-bearing on the FALL-THROUGH return, which nothing exercised. A
    plain role ARN, a federated user and an account root all land there, and all three
    carry an account id this repo treats as a leak if it reaches a payload. Three real
    AWS identity shapes were one deleted line away from publishing one.
    """
    out = shorten_identity(arn)
    assert "123456789012" not in out, out


def test_an_absent_identity_renders_as_an_explicit_marker():
    assert shorten_identity("") == "(no identity)"
    assert shorten_identity(None) == "(no identity)"  # type: ignore[arg-type]


# ───────────────────── zero-config bootstrap ─────────────────────


def test_rules_are_derived_from_AVA_s_own_profile_naming_convention():
    """A customer who has provisioned profiles gets a non-empty rule set for free.

    `core/inference_profiles.profile_name()` builds `ava-<agent_id>-<model>`, so the
    profile name already encodes the use case -- these are the real names from the
    reference account.
    """
    rules = derive_rules_from_profiles([
        "ava-compliance_gap_analysis-us-amazon-nova-pro-v1-0",
        "ava-customer_care_teammate-us-amazon-nova-pro-v1-0",
        "not-an-ava-profile",
        "",
    ])
    ids = {r.use_case_id for r in rules}
    assert ids == {"compliance_gap_analysis", "customer_care_teammate"}
    # The model segment must be trimmed, or the rule would only match a caller that
    # mentions the model as well as the use case.
    assert all("nova" not in r.use_case_id for r in rules)


def test_derived_rules_are_the_WEAKEST_specificity_so_a_customer_rule_wins():
    """These are a convention-based guess. An explicit customer rule must beat them."""
    derived = derive_rules_from_profiles(["ava-checkout-us-amazon-nova-pro-v1-0"])
    assert derived and all(r.specificity == 0 for r in derived)
    customer = CallerRule(pattern="checkout", use_case_id="real-checkout", specificity=1)
    uc, source, _ = classify_caller("role/checkout-session", [*derived, customer], KIND_WORKLOAD)
    assert uc == "real-checkout"
    assert source == MAP_MATCHED


# ───────────────────── the tier ladder ─────────────────────


def test_the_tiers_are_ranked_so_a_figure_cannot_be_silently_downgraded():
    """A surface must be able to compare two rows' confidence without hardcoding names,
    and a DERIVED figure must never outrank a METERED or EXACT one."""
    assert TIER_RANK[TIER_EXACT] > TIER_RANK[TIER_METERED] > TIER_RANK[TIER_DERIVED]


def test_this_module_only_ever_produces_the_DERIVED_tier():
    """It apportions a measured total; it never meters a caller. Defaulting to anything
    stronger would let an approximation render where a reader expects real dollars."""
    c = CallerAttribution(identity="x")
    assert c.tier == TIER_DERIVED


# ═══════════════════════════════════════════════════════════════════════════════
# Claimability: a declared flag that was enforced nowhere until 2026-11-23
# ═══════════════════════════════════════════════════════════════════════════════

_RULE = [CallerRule(pattern=".", use_case_id="uc-checkout", specificity=9)]
_OVERHEAD_RULE = [
    CallerRule(pattern=".", use_case_id="uc-checkout", specificity=9, claims_overhead=True)
]


def test_a_rule_cannot_claim_a_persons_spend():
    """The protection KIND_HUMAN's `claimable: False` always promised and never delivered.

    KIND_META has said since it was written that human spend is "a person developing or
    testing, not a business use case, so a use-case rule should not claim it". Measured
    2026-11-23: nothing imported CLAIMABLE_KINDS and `classify_caller` never saw the kind,
    so a rule claimed a human exactly as readily as a workload. A declared intent with no
    mechanism -- the same shape as an IAM template naming an action no deployed role holds.
    """
    uc, source, detail = classify_caller("arn:aws:iam::123456789012:user/alice", _RULE, KIND_HUMAN)
    assert uc is None, "a person is not a business use case"
    assert source == MAP_NOT_CLAIMABLE
    assert "Human" in detail and "rule(s) claim this caller" in detail, detail


def test_the_overhead_override_cannot_claim_a_person_or_an_unknown():
    """`claims_overhead` must not reopen the case it was introduced beside.

    The override exists so platform overhead can be charged to a cost center, which is a
    legitimate pattern that worked before enforcement. It is deliberately scoped to kinds
    that are KNOWN and NOT A PERSON: a human is never claimable, and an UNRECOGNISED
    principal might BE a person, so the honest move there is to classify it rather than
    wave it through. Without this test the override would be a universal bypass.
    """
    for kind in (KIND_HUMAN, KIND_UNKNOWN):
        uc, source, detail = classify_caller("whatever", _OVERHEAD_RULE, kind)
        assert uc is None, f"claims_overhead must not claim {kind}"
        assert source == MAP_NOT_CLAIMABLE
        assert "no override may claim" in detail, detail
    assert KIND_HUMAN not in OVERRIDABLE_KINDS
    assert KIND_UNKNOWN not in OVERRIDABLE_KINDS


def test_the_overhead_override_does_claim_real_overhead():
    """And it has to actually work, or the capability was removed rather than gated."""
    uc, source, _ = classify_caller("whatever", _OVERHEAD_RULE, KIND_PLATFORM_TOOLING)
    assert uc == "uc-checkout", "platform overhead is chargeable when the rule says so"
    assert source == MAP_MATCHED

    # Without the flag the same rule is refused, and the message points at the flag rather
    # than leaving the operator to guess.
    uc2, source2, detail2 = classify_caller("whatever", _RULE, KIND_PLATFORM_TOOLING)
    assert uc2 is None and source2 == MAP_NOT_CLAIMABLE
    assert "claims_overhead" in detail2, detail2


def test_a_rule_that_did_not_opt_in_cannot_claim_overhead_by_winning_specificity():
    """The narrowing to overriding rules is load-bearing, not tidiness.

    A high-specificity rule WITHOUT the flag sitting beside a low-specificity rule WITH it
    must not win the contest and claim overhead it never opted into -- otherwise the flag
    is advisory and the most specific rule always decides.
    """
    rules = [
        CallerRule(pattern=".", use_case_id="uc-opted-in", specificity=1, claims_overhead=True),
        CallerRule(pattern=".", use_case_id="uc-did-not", specificity=99),
    ]
    uc, source, _ = classify_caller("whatever", rules, KIND_PLATFORM_TOOLING)
    assert uc == "uc-opted-in", (
        "the opted-in rule must claim it even at lower specificity; otherwise a rule that "
        "never asked for overhead silently gets it"
    )
    assert source == MAP_MATCHED


def test_an_unclaimable_kind_is_a_MEASURED_outcome_not_a_failure():
    """We know what the caller is and we know the answer is no. That is a measurement.

    If MAP_NOT_CLAIMABLE were outside MAP_MEASURED it would read as "could not determine",
    and a surface gating on measured-ness would drop the row instead of showing the refusal
    -- turning an answer into an absence.
    """
    assert MAP_NOT_CLAIMABLE in MAP_MEASURED
    assert MAP_NOT_CLAIMABLE not in MAP_UNMEASURED


def test_an_sso_session_is_a_person():
    """An Identity Center session is the common way a human authenticates, and it read
    `unknown` until 2026-11-23.

    Measured on the reference account that day: over 100 days the invocation log carried
    SEVEN distinct identities and not one was a `:user/` ARN, while a real employee session
    was present and classified KIND_UNKNOWN. So the three structural human checks matched
    nothing real -- human detection was dead against live data while the one actual human
    sat in the claimable bucket.

    `AWSReservedSSO_` is a role-name prefix AWS reserves and creates, so a customer cannot
    name a role that way; this is structural despite being a name match, and it is already
    how govern_identity_center_service and govern_accountability identify a human actor.
    """
    arn = ("arn:aws:sts::123456789012:assumed-role/"
           "AWSReservedSSO_AdministratorAccess_1a2b3c/alice@example.com")
    kind, basis, detail = classify_principal(arn)
    assert kind == KIND_HUMAN, f"an SSO session is a person, got {kind}"
    assert basis == "arn-structure", (
        f"AWS reserves this prefix, so it cannot be renamed away: basis was {basis}"
    )
    assert "Identity Center" in detail

    # And it must not be claimable, which is the whole point of detecting it.
    assert kind not in CLAIMABLE_KINDS


def test_every_non_claimable_kind_declares_whether_it_can_be_overridden():
    """An accounting identity, so a NEW kind cannot default into either bucket.

    `.get(kind, False)` would let a kind added later silently become non-overridable, and
    `.get(kind, True)` would silently make it overridable. The module raises at import
    instead, which is why there is no third state to test here.
    """
    non_claimable = {k for k in KIND_META if k not in CLAIMABLE_KINDS}
    assert non_claimable, "the fixture is meaningless if every kind is claimable"
    # Every non-claimable kind is on exactly one side of the override line.
    assert OVERRIDABLE_KINDS <= non_claimable, (
        "a claimable kind cannot also be 'overridable' - that would be two ways to say yes"
    )
    never = non_claimable - OVERRIDABLE_KINDS
    assert KIND_HUMAN in never and KIND_UNKNOWN in never


# ═══════════════════════════════════════════════════════════════════════════════
# Kubernetes / EKS callers
# ═══════════════════════════════════════════════════════════════════════════════
#
# POD IDENTITY IS NOW MEASURED, not doc-only. A throwaway EKS cluster was stood up on
# 2026-11-23 and _REAL_POD_IDENTITY below is the session EKS actually minted, read from the
# pod's own `sts get-caller-identity` and confirmed byte-identical in
# /aws/bedrock/model-invocations. The eksctl role spellings remain doc-sourced (both appear
# verbatim in AWS blog posts) because eksctl was not installed.

_POD_IDENTITY = (
    "arn:aws:sts::123456789012:assumed-role/MyPodRole/"
    "eks-prod-cluster-web-api-7d9f8b-a1b2c3d4e5f6"
)

# OBSERVED, VERBATIM. Cluster was `ava-attr-validate`, pod was `bedrock-probe-<hash>`:
# EKS truncated BOTH to 10 characters and appended a full dashed UUID. The EKS API
# reference documents only `eks-clustername-podname-randomUUID` and conveys neither the
# truncation nor the dashes.
_REAL_POD_IDENTITY = (
    "arn:aws:sts::123456789012:assumed-role/ava-attr-validate-pod-role/"
    "eks-ava-attr-v-bedrock-pr-1c2abad6-1674-4489-92eb-f05ea213db1b"
)
# AWS's documented example, verbatim.
_EKSCTL_SHORT = (
    "arn:aws:sts::123456789012:assumed-role/"
    "eksctl-irptest-addon-iamsa-default-my-serviceaccount-Role1-U1Y90I1RCZWB/"
    "botocore-session-1700000000"
)
# Also AWS's, and the one that matters: CloudFormation truncated the ns/SA out of it.
_EKSCTL_TRUNCATED = (
    "arn:aws:sts::123456789012:assumed-role/"
    "eksctl-eksworkshop-eksctl-addon-iamserviceac-Role1-1W01ZHLJPJ3TQ/botocore-session-1"
)


def test_an_eks_pod_identity_session_is_a_kubernetes_workload():
    """Structural: EKS generates this session name, so it cannot be renamed away.

    Before this existed every EKS caller classified `unknown` -- which became urgent the
    same day, because `unknown` was made neither claimable nor overridable, so EKS spend
    was unattributable by construction.
    """
    kind, basis, detail = classify_principal(_POD_IDENTITY)
    assert kind == KIND_KUBERNETES
    assert basis == "arn-structure", (
        f"EKS sets this format itself, so it is structural, not convention: {basis}"
    )
    assert "Pod Identity" in detail
    assert KIND_KUBERNETES in CLAIMABLE_KINDS, "a pod is a workload; a use case may claim it"


def test_an_eksctl_irsa_role_is_a_kubernetes_workload_by_convention():
    """IRSA is NOT structurally detectable, so this is convention and says so.

    AssumeRoleWithWebIdentity lets the CALLER choose RoleSessionName -- boto3 defaults to
    `botocore-session-<epoch>` -- so the session carries no signal and only an
    eksctl-created role name hints at Kubernetes.
    """
    for arn in (_EKSCTL_SHORT, _EKSCTL_TRUNCATED):
        kind, basis, _ = classify_principal(arn)
        assert kind == KIND_KUBERNETES, f"eksctl IRSA role not detected: {arn}"
        assert basis == "naming-convention", (
            f"a role NAME is convention -- a rename breaks it silently: {basis}"
        )


def test_web_identity_alone_does_not_make_a_caller_kubernetes():
    """The trap avoided deliberately: OIDC federation is not only used by EKS.

    Keying on "credentials arrived via web identity" would catch all IRSA and also GitHub
    Actions, GitLab CI and every other OIDC federation -- filing CI spend as a Kubernetes
    workload, which is a confident wrong answer rather than a missing one.
    """
    for arn in (
        "arn:aws:sts::123456789012:assumed-role/gha-deploy-role/GitHubActions",
        "arn:aws:sts::123456789012:assumed-role/gitlab-ci-role/gitlab-runner-session",
        # A hand-rolled IRSA role: genuinely Kubernetes, and genuinely undetectable. It
        # stays unknown for an operator to declare rather than being guessed at.
        "arn:aws:sts::123456789012:assumed-role/kyc-inference-sa-role/botocore-session-1",
    ):
        kind, _, _ = classify_principal(arn)
        assert kind != KIND_KUBERNETES, f"must not be inferred as Kubernetes: {arn}"


def test_extraction_is_weaker_than_detection_and_reports_where_it_fails():
    """Naming the namespace is a DIFFERENT claim from naming the kind.

    This is the whole honesty property of the EKS work: detection is confident, extraction
    frequently is not, and a row that cannot name its namespace must say so rather than be
    folded into a neighbouring one.
    """
    # The documented short form parses, and the split is DISCLOSED as a convention.
    w = parse_kubernetes_workload(_EKSCTL_SHORT)
    assert w["cluster"] == "irptest"
    assert w["namespace"] == "default"
    assert w["service_account"] == "my-serviceaccount"
    assert w["note"] and "convention, not a parse" in w["note"], (
        f"the ns/SA split guesses on the first hyphen and must admit it: {w['note']!r}"
    )

    # TRUNCATED: CloudFormation removed the ns/SA, so they are unrecoverable. Returning
    # a captured fragment here would charge the wrong namespace.
    t = parse_kubernetes_workload(_EKSCTL_TRUNCATED)
    assert t["namespace"] is None and t["service_account"] is None
    assert "TRUNCATED" in (t["note"] or ""), t["note"]
    assert "annotation" in (t["note"] or ""), (
        "the note must say where the answer actually lives, not just that it is missing"
    )

    # POD IDENTITY carries no ns/SA at all, and the cluster/pod split is ambiguous because
    # both may contain hyphens. Nothing is invented.
    p = parse_kubernetes_workload(_POD_IDENTITY)
    assert p["namespace"] is None and p["service_account"] is None
    assert p["cluster"] is None, (
        "splitting eks-<cluster>-<pod>-<uuid> on hyphens is a guess: "
        "eks-my-app-prod-web-abcd1234 is two different readings"
    )
    assert "ambiguous" in (p["note"] or ""), p["note"]


# ═══════════════════════════════════════════════════════════════════════════════
# Declared kinds: the two cases inference provably cannot reach
# ═══════════════════════════════════════════════════════════════════════════════

_ISENGARD = "arn:aws:sts::123456789012:assumed-role/Admin/someone-Isengard"
_HAND_IRSA = "arn:aws:sts::123456789012:assumed-role/kyc-inference-sa-role/botocore-session-1"


def test_inference_cannot_reach_a_human_session_or_a_hand_rolled_irsa_role():
    """The premise for the declaration path, asserted so it cannot rot.

    Measured on the reference account 2026-11-23: seven distinct identities in the
    invocation log over 100 days, NOT ONE a `:user/` ARN, and a real employee's
    `assumed-role/Admin/<alias>` session among them. Both shapes below are things a regex
    over an ARN cannot justify calling anything -- and `unknown` is neither claimable nor
    overridable, so without a declaration their spend is unattributable forever.
    """
    for arn in (_ISENGARD, _HAND_IRSA):
        assert classify_principal(arn)[0] == KIND_UNKNOWN, (
            f"if inference ever learns to classify {arn}, this test should be updated "
            "rather than the declaration path removed - but it must be a deliberate change"
        )


def test_an_operator_can_declare_a_session_human_and_it_stops_being_claimable():
    rules = [CallerRule(pattern=r"/Admin/", use_case_id="", declared_kind=KIND_HUMAN,
                        specificity=5, label="Isengard admin sessions are people")]
    kind, basis, detail = resolve_principal_kind(_ISENGARD, rules)
    assert kind == KIND_HUMAN
    assert basis == BASIS_DECLARED, (
        f"a declaration is neither structural nor convention; it must not read as a "
        f"measurement: {basis}"
    )
    assert "operator rule declares" in detail
    assert kind not in CLAIMABLE_KINDS, "declaring a person must PROTECT their spend"
    # And the rule's own label travels, so the reader sees WHO decided and why.
    assert "Isengard admin sessions are people" in detail


def test_an_operator_can_declare_a_hand_rolled_irsa_role_kubernetes_and_make_it_chargeable():
    """The override cuts both ways, which is the point -- and why it is audited.

    Declaring a human protects their spend; declaring a workload makes it chargeable. The
    rule store records `set_by` and refuses an empty author, so both directions are a named
    person's decision rather than an inference.
    """
    rules = [CallerRule(pattern=r"kyc-inference-sa-role", use_case_id="uc-kyc",
                        declared_kind=KIND_KUBERNETES, specificity=5)]
    kind, basis, _ = resolve_principal_kind(_HAND_IRSA, rules)
    assert kind == KIND_KUBERNETES
    assert basis == BASIS_DECLARED
    assert kind in CLAIMABLE_KINDS


def test_a_declared_kind_that_is_not_a_real_kind_is_IGNORED_not_honoured():
    """A typo must degrade to the previous behaviour, never to a wrong answer.

    An unrecognised string in `principal_kind` would flow into KIND_META lookups and land
    on whatever the `.get` default happened to be -- the hand-kept-list defect this repo
    has 29 recorded instances of. The rule still LOADS (so a typo cannot delete a working
    use-case mapping); only its declaration is dropped.
    """
    rules = [CallerRule(pattern=".", use_case_id="x", declared_kind="humann", specificity=9)]
    kind, basis, _ = resolve_principal_kind(_ISENGARD, rules)
    assert kind == KIND_UNKNOWN, f"a typo'd kind must not be honoured, got {kind}"
    assert basis != BASIS_DECLARED
    assert kind in KIND_META, "whatever is returned has to be a real kind"


def test_two_equally_specific_rules_declaring_different_kinds_are_REFUSED():
    """Order is not a decision anyone made.

    The same rule classify_caller applies to conflicting use-case claims. Picking one would
    reclassify real money on the strength of list position; the inference stands instead and
    the conflict is NAMED so an operator can settle it.
    """
    rules = [
        CallerRule(pattern=".", use_case_id="x", declared_kind=KIND_HUMAN, specificity=5),
        CallerRule(pattern=".", use_case_id="y", declared_kind=KIND_WORKLOAD, specificity=5),
    ]
    kind, basis, detail = resolve_principal_kind(_ISENGARD, rules)
    assert kind == KIND_UNKNOWN and basis != BASIS_DECLARED
    assert "equally specific" in detail and "settle" in detail, detail
    # Both kinds are named, so the operator knows what disagreed.
    assert KIND_HUMAN in detail and KIND_WORKLOAD in detail


def test_the_most_specific_declaration_wins():
    rules = [
        CallerRule(pattern=".", use_case_id="", declared_kind=KIND_WORKLOAD, specificity=1),
        CallerRule(pattern=r"/Admin/", use_case_id="", declared_kind=KIND_HUMAN, specificity=50),
    ]
    assert resolve_principal_kind(_ISENGARD, rules)[0] == KIND_HUMAN


def test_no_rules_means_pure_inference():
    """resolve_principal_kind must not change what inference MEANS, only override it."""
    for arn in (_ISENGARD, _POD_IDENTITY, _EKSCTL_SHORT):
        assert resolve_principal_kind(arn, []) == classify_principal(arn)
        assert resolve_principal_kind(arn, None) == classify_principal(arn)


# ═══════════════════════════════════════════════════════════════════════════════
# Kubernetes rollup: namespace + service account, with a NAMED undetermined bucket
# ═══════════════════════════════════════════════════════════════════════════════

def _k8s_caller(identity: str, cost: float) -> CallerAttribution:
    kind, basis, _ = classify_principal(identity)
    c = CallerAttribution(identity=identity, invocations=10, tokens_by_model={"m": 100})
    c.principal_kind, c.kind_basis, c.cost_usd = kind, basis, cost
    return c


def test_kubernetes_spend_rolls_up_by_namespace_and_service_account():
    """Two pods under one service account are ONE chargeback line, not two.

    The role suffix differs per CloudFormation stack (`-Role1-ABC` vs `-Role1-XYZ`) while
    the namespace and service account are the same, so keying on the identity would split
    one team's spend across rows that look like different workloads.
    """
    callers = [
        _k8s_caller("arn:aws:sts::123456789012:assumed-role/"
                    "eksctl-prod-addon-iamsa-payments-api-sa-Role1-ABC/botocore-session-1", 10.0),
        _k8s_caller("arn:aws:sts::123456789012:assumed-role/"
                    "eksctl-prod-addon-iamsa-payments-api-sa-Role1-XYZ/botocore-session-2", 20.0),
    ]
    rows = rollup_kubernetes_by_workload(callers)
    assert len(rows) == 1, f"one service account is one row, got {[r['workload'] for r in rows]}"
    assert rows[0]["workload"] == "payments/api-sa"
    assert rows[0]["callers"] == 2
    assert rows[0]["cost_usd"] == pytest.approx(30.0)
    assert rows[0]["determined"] is True
    assert rows[0]["note"] is None, "a determined row carries no caveat"


def test_the_undetermined_namespace_bucket_is_NAMED_and_the_total_still_reconciles():
    """Money that vanishes between a total and its split is this module's original sin.

    It once made $27,613 of real spend render as $0.00. So a Kubernetes caller whose
    namespace cannot be recovered is charged to a NAMED bucket -- never dropped, never
    folded into a neighbouring namespace, which would silently inflate someone's bill.

    AND THIS BUCKET IS NOT AN EDGE CASE, which is why it is first-class: of the three ways
    a pod reaches Bedrock, only a SHORT eksctl IRSA role carries a recoverable namespace.
    Pod Identity sessions carry none, and CloudFormation truncates it out of long role
    names. Here it is the LARGEST line.
    """
    callers = [
        # Determined: $30
        _k8s_caller("arn:aws:sts::123456789012:assumed-role/"
                    "eksctl-prod-addon-iamsa-payments-api-sa-Role1-ABC/botocore-session-1", 30.0),
        # Pod Identity -> no namespace in the identity at all: $50
        _k8s_caller("arn:aws:sts::123456789012:assumed-role/MyPodRole/"
                    "eks-prod-web-abc123-a1b2c3d4e5", 50.0),
        # eksctl, TRUNCATED by CloudFormation -> namespace unrecoverable: $40
        _k8s_caller("arn:aws:sts::123456789012:assumed-role/"
                    "eksctl-x-eksctl-addon-iamserviceac-Role1-TRUNC/botocore-session-4", 40.0),
    ]
    rows = rollup_kubernetes_by_workload(callers)
    by_key = {r["workload"]: r for r in rows}

    assert K8S_UNDETERMINED in by_key, (
        f"unkeyable spend must be named, got {list(by_key)}"
    )
    und = by_key[K8S_UNDETERMINED]
    assert und["cost_usd"] == pytest.approx(90.0), (
        f"both unkeyable callers belong here, got {und['cost_usd']}"
    )
    assert und["determined"] is False
    assert und["note"], "the bucket must say WHY it could not be keyed"

    # THE ACCOUNTING IDENTITY: the rollup cannot disagree with the rows it summarises.
    assert sum(float(r["cost_usd"]) for r in rows) == pytest.approx(120.0)

    # Heaviest first, so the largest line is not buried.
    assert rows[0]["workload"] == K8S_UNDETERMINED


def test_the_rollup_covers_only_kubernetes_callers():
    """A rollup that quietly included other kinds would double-count against rollup_by_kind."""
    callers = [
        _k8s_caller("arn:aws:sts::123456789012:assumed-role/"
                    "eksctl-prod-addon-iamsa-payments-api-sa-Role1-ABC/botocore-session-1", 10.0),
        _k8s_caller("arn:aws:sts::123456789012:assumed-role/some-lambda-role/x", 99.0),
        _k8s_caller("arn:aws:iam::123456789012:user/alice", 77.0),
    ]
    rows = rollup_kubernetes_by_workload(callers)
    assert sum(float(r["cost_usd"]) for r in rows) == pytest.approx(10.0), (
        "only the Kubernetes caller's spend belongs in a Kubernetes rollup"
    )


def test_an_unapportioned_cost_is_not_counted_as_zero():
    """cost_usd is None until apportionment runs, and None is not 0.0.

    A caller whose cost has not been computed and one that cost nothing are different
    facts; adding None as zero would publish a complete-looking total before the money was
    split.
    """
    c = _k8s_caller("arn:aws:sts::123456789012:assumed-role/"
                    "eksctl-prod-addon-iamsa-payments-api-sa-Role1-ABC/botocore-session-1", 10.0)
    c.cost_usd = None
    rows = rollup_kubernetes_by_workload([c])
    assert len(rows) == 1
    assert rows[0]["cost_usd"] is None, (
        f"an uncosted bucket must report None, not {rows[0]['cost_usd']!r} -- $0.00 on a "
        "chargeback line is a claim that this workload was free"
    )
    # The usage IS still counted: it was measured even though the cost was not.
    assert rows[0]["invocations"] == 10 and rows[0]["callers"] == 1

    # And one costed caller beside an uncosted one gives a real number, not a None that
    # swallows the measurement.
    costed = _k8s_caller("arn:aws:sts::123456789012:assumed-role/"
                         "eksctl-prod-addon-iamsa-payments-api-sa-Role1-XYZ/botocore-session-9", 7.0)
    rows2 = rollup_kubernetes_by_workload([c, costed])
    assert rows2[0]["cost_usd"] == pytest.approx(7.0)


def test_the_real_session_eks_minted_classifies_and_refuses_to_name_a_truncated_cluster():
    """The one doc-only claim in this module, turned into a measurement.

    Stood up a throwaway EKS cluster on 2026-11-23 with the Pod Identity agent, ran a pod
    that called Bedrock, and read what EKS actually minted. The format HELD -- but the
    documented `eks-clustername-podname-randomUUID` is incomplete in a way that matters:

        cluster  ava-attr-validate     -> appeared as `ava-attr-v`
        pod      bedrock-probe-<hash>  -> appeared as `bedrock-pr`

    EKS truncates both to 10 characters and appends a FULL DASHED uuid. So an
    implementation that split the session into cluster and pod would have reported the
    cluster as `ava-attr-v` -- a name no cluster has and `eks describe-cluster` cannot
    resolve, yet plausible enough to put on a chargeback line. Refusing to split is
    therefore not caution, it is correctness, and this test pins that with the real string.
    """
    kind, basis, _ = classify_principal(_REAL_POD_IDENTITY)
    assert kind == KIND_KUBERNETES, (
        f"a session EKS really minted must classify as Kubernetes, got {kind!r}"
    )
    assert basis == "arn-structure"

    w = parse_kubernetes_workload(_REAL_POD_IDENTITY)
    assert w["cluster"] is None, (
        f"the cluster is `ava-attr-validate`; the session only carries `ava-attr-v`, so "
        f"any non-None answer here is wrong rather than partial. Got {w['cluster']!r}"
    )
    assert w["namespace"] is None and w["service_account"] is None

    # Truncation is the specific hazard, so assert the fragment is NOT presented as a name.
    assert "ava-attr-v" not in str(w["cluster"] or ""), "a truncated name must not be published"

    # And it lands in the named bucket rather than a cluster-shaped one.
    c = CallerAttribution(identity=_REAL_POD_IDENTITY, invocations=1,
                          tokens_by_model={"haiku": 10})
    c.principal_kind, c.kind_basis, c.cost_usd = kind, basis, 0.0001
    rows = rollup_kubernetes_by_workload([c])
    assert rows[0]["workload"] == K8S_UNDETERMINED
