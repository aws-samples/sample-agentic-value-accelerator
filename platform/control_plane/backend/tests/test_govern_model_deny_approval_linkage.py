"""STAGE 5 -> STAGE 7: approval state must reach the thing that actually denies.

══════════════════════════════════════════════════════════════════════════════════════════
THE CLAIM THIS FILE EXISTS TO PIN
══════════════════════════════════════════════════════════════════════════════════════════

The model module presents a seven-stage control loop. Stage 5 is APPROVE and stage 7 is
ENFORCE, and `frontend/src/components/govern/loop/stageActDerive.ts` says of stage 5, in
its own words: "Recording an approval restricts nothing - the stage that would PREVENT an
unapproved model from being invoked is stage 7."

So the loop's integrity rests on ONE linkage: a model the approval store says is NOT
approved must reach the set stage 7 would actually deny. Not "the service reads approval
state" -- that was already greppable, and it is not the same claim. The chain that has to
hold, measured in `govern_model_enforcement_service.py` on 2026-11-12:

    rule_selects(rule, gate_verdict, approved)        :523-525   approval read HERE
      -> denied.append(_mk(...))                      :531
      -> denied_ids = [d.model_id for d in denied]    :566
      -> deny_policy_document(denied_ids)             :567   the Resource[] IAM would see
      -> _partition_principals(..., denied_ids, ...)  :661   -> per-role `models`  :874
      -> plan_idempotency_key(rule, denied_ids, ...)  :684   the handle an apply keys on

Every link in that chain was uncovered. `test_govern_model_enforcement_plan.py:376`
asserts that an unapproved model lands in `models_denied`, and stops there -- it never
asks whether the model's ARN reaches `policy_document`, whether the role that invoked it
carries it in `AffectedPrincipal.models`, or whether a key is issued. The thing IAM would
be handed was asserted under the gate-verdict rule only.

── AND THE HALF THAT MATTERS MORE ──────────────────────────────────────────────────────────

AN EMPTY DENY SET AND A REFUSAL ARE DIFFERENT ANSWERS, AND ON THIS SURFACE THEY ARE
BYTE-IDENTICAL IN THE DENY SET. When the approval store does not answer, the plan produces
`models_denied == []` and `policy_document is None` -- exactly what a clean, fully-approved
estate produces. The two are distinguishable ONLY by `plan_complete`, `idempotency_key`,
`models_undecidable` and `plan_incomplete_reasons`. A reader who looks at the deny set and
nothing else cannot tell "we checked and everything is approved" from "we could not check".
`test_the_two_empty_deny_sets_are_EQUAL_and_only_the_refusal_separates_them` asserts that
equality on purpose, so the trap is stated in the suite rather than only in a comment.

── TWO INDEPENDENT GUARDS, SO TWO INDEPENDENT GATES ───────────────────────────────────────

The refusal has belt AND braces, and only one of them was reachable by the obvious fixture:

  1. PER ROW. The spine couples the flag to the row --
     `approved = approvals.get(cid, False) if approvals_measured else None`
     (`govern_model_onboarding_service.py:410`) -- so an unmeasured read makes every row
     `approved is None`, and `rule_selects` routes each to `models_undecidable`
     (`models/govern_model_enforcement.py:1123-1127`). Nothing is denied.
  2. PLAN LEVEL, independent of the rows.
     `if not approvals_measured and rule != DenyPolicyRule.GATE_VERDICT_FAIL.value`
     (`govern_model_enforcement_service.py:560-564`) appends an incompleteness regardless
     of what any row says.

Guard 2 is the one that survives a spine regression, and the repo has already recorded that
exact regression shape twice (`or 0` / `or False` turning "not measured" into a measured
zero). `test_a_regressed_spine_that_reports_a_measured_absence_on_an_UNREAD_store_still_refuses`
crosses it: rows carrying `approved=False` while the flag says the store never answered.
That fixture is a shape the real spine CANNOT produce today, which is the point -- guard 2
exists for the day it can, and with guard 1 satisfied it is the only thing left standing.

── THE POPULATION IS DERIVED, NOT LISTED ──────────────────────────────────────────────────

Which rules are approval-sensitive is DERIVED by probing `rule_selects`, not declared: a
rule is sensitive iff flipping `approved` while holding the gate verdict at "pass" changes
its verdict. The declared membership is then asserted against the derivation AND pinned by
exact name and cardinality, so a fourth `DenyPolicyRule` member cannot be added without
either enrolling itself in the linkage gates below or failing the accounting identity.
Before this file, all 19 rule references in `tests/` were hand-written literals and a new
member would have been covered by nothing.
"""

from __future__ import annotations

import json
from typing import Dict, List, Optional, Set, Tuple

import pytest

from models.govern_model_enforcement import (
    MODEL_DENY_POLICY_NAME,
    RULE_DESCRIBE,
    ApplyRefusal,
    DenyPolicyRule,
    ModelDenyPlanResponse,
    SelectedBy,
    apply_refusals,
    foundation_model_arn,
    rule_selects,
)
from models.govern_model_onboarding import ModelOnboardingResponse, ModelOnboardingRow
from services import govern_model_enforcement_service as svc_mod
from services.govern_model_enforcement_service import GovernModelEnforcementService

# ════════════════════════════════════ the estate ════════════════════════════════════
#
# Both models carry gate_verdict="pass" and decommissioned=False DELIBERATELY. The gate arm
# and the enforced-retirement arm both reach `models_denied` too, so a fixture that let
# either fire would make these gates pass without approval state being consulted at all --
# the fixture-does-not-cross-the-branch failure this repo has written down five times.
# With both arms silenced, APPROVAL IS THE ONLY THING THAT CAN SELECT A MODEL HERE.

UNAPPROVED = "anthropic.claude-unapproved-v1:0"
APPROVED = "anthropic.claude-approved-v1:0"

#: A role that is inside the deployed write grant, is not AVA's own, and is not an AWS
#: default service role -- so it reaches `in_plan`. Asserted, not assumed, in
#: `test_the_fixture_role_really_is_in_plan_so_the_linkage_tests_are_not_vacuous`.
CALLER_ROLE = "AmazonBedrockAgentCoreSDKRuntime-us-east-1-aaa"


def _row(
    model_id: str,
    *,
    approved: Optional[bool],
    in_use: Optional[bool] = True,
    invocations: Optional[int] = 7,
    gate: str = "pass",
) -> ModelOnboardingRow:
    return ModelOnboardingRow(
        model_id=model_id,
        gate_verdict=gate,
        approved=approved,
        in_use=in_use,
        invocations=invocations,
        stage="in_use",
        decommissioned=False,
    )


def _spine(rows, *, live=True, approvals=True, invocations=True, retirements=True):
    return ModelOnboardingResponse(
        rows=list(rows),
        live=live,
        source="test-spine",
        approvals_measured=approvals,
        invocations_measured=invocations,
        decommissions_measured=retirements,
    )


def _plan(
    monkeypatch,
    rows,
    *,
    rule: str,
    approvals: bool = True,
    invoked: Optional[Dict[str, List[str]]] = None,
) -> ModelDenyPlanResponse:
    """A real `build_plan` with every AWS read stubbed. No AWS call is made in this file.

    `invoked` is the invocation-log half: `{role: [model_id, ...]}`. It defaults to ONE role
    that invoked BOTH models, so the per-principal filter at
    `govern_model_enforcement_service.py:874` (`m for m in log_roles[name] if m in
    denied_set`) is actually exercised. A role that invoked only the denied model would
    leave that filter untested -- its output would be correct by construction.
    """
    if invoked is None:
        invoked = {CALLER_ROLE: [UNAPPROVED, APPROVED]}
    svc = GovernModelEnforcementService(region="us-east-1")
    traffic = svc_mod._LogTraffic(
        counts={role: {m: 3 for m in models} for role, models in invoked.items()},
        unidentified_model_roles=frozenset(),
    )
    monkeypatch.setattr(
        svc, "_own_role_name", lambda: ("AVAGovernModelEvalRole", None, False)
    )
    monkeypatch.setattr(
        svc, "_discover_from_logs", lambda: (invoked, None, False, 0, traffic)
    )
    monkeypatch.setattr(svc, "_discover_fleet", lambda: ({}, None))
    return svc.build_plan(rule, _spine(rows, approvals=approvals))


def _resources(plan: ModelDenyPlanResponse) -> List[str]:
    """The `Resource` list IAM would actually be handed, or [] when no document rendered.

    Read out of the document rather than recomputed from `models_denied`: recomputing it
    here would be a second derivation that cannot disagree with the first, which is the
    whole defect this file is gating against.
    """
    if plan.policy_document is None:
        return []
    statements = plan.policy_document["Statement"]
    assert len(statements) == 1, "one Deny statement, or this accessor is reading the wrong one"
    return list(statements[0]["Resource"])


# ═════════════════════ THE POPULATION, DERIVED FROM THE RULE ENUM ═════════════════════


def _approval_sensitivity() -> Tuple[Set[str], Set[str], Set[str]]:
    """`(sensitive, blind, unjudgeable)` over every `DenyPolicyRule`, DERIVED by probing.

    A rule is approval-sensitive iff flipping `approved` between a measured False and a
    measured True -- with the gate verdict held at "pass" so the gate arm cannot fire --
    changes whether the model is selected. Nothing here reads a rule's NAME, so a fourth
    member enrols itself.

    `ValueError` IS CAUGHT AND BUCKETED rather than raised. `rule_selects` raises for a rule
    it does not handle (`models/govern_model_enforcement.py:1144`), and this runs at IMPORT
    time -- so letting it escape turns a new enum member into a pytest COLLECTION ERROR for
    the whole module instead of one named assertion. Measured: mutation M17 (adding a fourth
    member) reported "1 error" and zero tests, which is red but unreadable, and under
    `--continue-on-collection-errors` is exactly the shape CLAUDE.md records as "a
    suppressed module reports as a green suite" if anyone ever narrows that flag.
    """
    sensitive: Set[str] = set()
    blind: Set[str] = set()
    unjudgeable: Set[str] = set()
    for member in DenyPolicyRule:
        try:
            denied_when_unapproved = rule_selects(member.value, "pass", False)[0]
            denied_when_approved = rule_selects(member.value, "pass", True)[0]
        except ValueError:
            unjudgeable.add(member.value)
            continue
        if denied_when_unapproved != denied_when_approved:
            sensitive.add(member.value)
        else:
            blind.add(member.value)
    return sensitive, blind, unjudgeable


APPROVAL_SENSITIVE_RULES, APPROVAL_BLIND_RULES, UNJUDGEABLE_RULES = _approval_sensitivity()


def test_every_deny_rule_is_classified_exactly_once_and_the_membership_is_pinned():
    """The accounting identity, plus a cardinality pin so shrinking shows up in a diff.

    The identity alone is not enough: both sets could shrink together if a member were
    deleted from the enum, and the union would still equal the enum. So the exact names and
    the exact count are pinned beside it -- the only device left when the population IS the
    declaration (CLAUDE.md's rule for a list that can have no independent source).
    """
    all_rules = {m.value for m in DenyPolicyRule}
    assert UNJUDGEABLE_RULES == set(), (
        f"{sorted(UNJUDGEABLE_RULES)} is a DenyPolicyRule member that `rule_selects` "
        "raises on, so the plan route would 500 rather than refuse. Handle it there first."
    )
    assert APPROVAL_SENSITIVE_RULES | APPROVAL_BLIND_RULES == all_rules, (
        "every rule must be classified; an unclassified one is covered by nothing below"
    )
    assert not (APPROVAL_SENSITIVE_RULES & APPROVAL_BLIND_RULES), "no rule is both"
    assert len(all_rules) == 3, (
        "a fourth deny rule was added. Classify it: if it reads approval state it must be "
        "enrolled in the linkage gates in this file; if it does not, it belongs with "
        "gate_verdict_fail. Do not just bump this number."
    )
    assert APPROVAL_SENSITIVE_RULES == {
        DenyPolicyRule.NO_RECORDED_APPROVAL.value,
        DenyPolicyRule.NO_APPROVAL_OR_GATE_FAIL.value,
    }
    assert APPROVAL_BLIND_RULES == {DenyPolicyRule.GATE_VERDICT_FAIL.value}


def test_the_approval_sensitive_set_is_not_empty_so_the_parametrize_below_is_not_vacuous():
    # A parametrize over an empty set collects ZERO tests and reports green. That is the
    # shape that would silently delete every linkage gate in this file.
    assert APPROVAL_SENSITIVE_RULES, "no approval-sensitive rule means stage 7 ignores stage 5"
    assert len(APPROVAL_SENSITIVE_RULES) == 2


@pytest.mark.parametrize("rule", sorted({m.value for m in DenyPolicyRule}))
def test_every_rule_in_the_enum_is_judgeable_and_describable(rule):
    """A member the plan cannot serve is worse than a missing one: `RULE_DESCRIBE[rule]`
    is an unguarded subscript at `govern_model_enforcement_service.py:700`, so an
    unenrolled rule 500s the route rather than refusing it.
    """
    assert rule in RULE_DESCRIBE, "RULE_DESCRIBE must be TOTAL over DenyPolicyRule"
    assert len(RULE_DESCRIBE[rule]) > 80, "a describe short enough to be a label is a stub"
    # Raises ValueError for an unhandled rule (models/govern_model_enforcement.py:1144).
    for approved in (True, False, None):
        for gate in ("pass", "fail", "undecidable", "not_evaluated"):
            selected, reason, undec = rule_selects(rule, gate, approved)
            assert not (selected and undec), "selected AND undecidable is an incoherent verdict"
            assert bool(selected) == (reason is not None)


# ═════════════════════ THE LINKAGE: UNAPPROVED REACHES WHAT DENIES ═════════════════════


def test_the_fixture_role_really_is_in_plan_so_the_linkage_tests_are_not_vacuous(monkeypatch):
    """If `CALLER_ROLE` were excluded, every per-principal assertion below would be
    asserting over an empty list and would pass against any mutation of :874.
    """
    p = _plan(
        monkeypatch,
        [_row(UNAPPROVED, approved=False)],
        rule=DenyPolicyRule.NO_RECORDED_APPROVAL.value,
    )
    assert p.affected_principals is not None
    assert [x.role for x in p.affected_principals] == [CALLER_ROLE]
    assert p.affected_principals[0].in_plan is True
    assert p.affected_principals[0].exclusion_reason is None
    assert p.principals_in_plan == 1


@pytest.mark.parametrize("rule", sorted(APPROVAL_SENSITIVE_RULES))
def test_an_unapproved_model_reaches_the_deny_set_the_DOCUMENT_and_the_PRINCIPAL(
    monkeypatch, rule
):
    """THE WHOLE CHAIN, under every approval-sensitive rule, in one plan.

    Both models are in the fixture and the role invoked both, so each assertion crosses the
    branch rather than sitting on one side of it: the document must carry exactly one ARN,
    and the role's model list must carry exactly one id.
    """
    p = _plan(
        monkeypatch,
        [_row(UNAPPROVED, approved=False), _row(APPROVED, approved=True)],
        rule=rule,
    )

    # 1. the plan's deny set
    assert [d.model_id for d in p.models_denied] == [UNAPPROVED]
    denied = p.models_denied[0]
    assert denied.selected_by == SelectedBy.RULE.value, (
        "selected by the STATED RULE, not by the unconditional retirement arm -- otherwise "
        "this passes without approval state being read"
    )
    assert denied.approved is False, "the row's measured approval state is carried through"
    assert "answered and holds no approval" in (denied.reason or "")
    assert p.models_denied_by_rule == 1
    assert p.models_undecidable == [], "a measured False is decidable"

    # 2. the document -- the bytes IAM would evaluate. An accounting identity, so the
    #    approved model being absent is asserted as hard as the unapproved one being present.
    assert _resources(p) == [foundation_model_arn(UNAPPROVED)]
    assert foundation_model_arn(APPROVED) not in _resources(p)
    assert p.undenyable == [], "both ids render, so nothing is silently uncovered"

    # 3. the principal -- what the role would lose. Crosses the `m in denied_set` filter.
    principal = p.affected_principals[0]
    assert principal.models == [UNAPPROVED], (
        "the role invoked BOTH models; only the denied one is in its stopped list"
    )
    assert principal.in_plan is True

    # 4. production impact, and the handle an apply keys on
    assert denied.denied_in_production is True
    assert p.models_in_use_denied == 1
    assert p.models_total == 2, "the denominator is what makes the 1 readable"
    assert p.plan_complete is True
    assert p.idempotency_key and p.idempotency_key.startswith("mdp-")


@pytest.mark.parametrize("rule", sorted(APPROVAL_SENSITIVE_RULES))
def test_an_APPROVED_model_reaches_none_of_them(monkeypatch, rule):
    """THE OTHER SIDE. A plan over approved models only must deny nothing -- and must still
    be COMPLETE and carry a key, because "we checked and it is fine" is a measured answer.
    """
    p = _plan(
        monkeypatch,
        [_row(APPROVED, approved=True), _row("anthropic.claude-also-ok-v1:0", approved=True)],
        rule=rule,
    )
    assert p.models_denied == []
    assert p.models_denied_by_rule == 0
    assert _resources(p) == []
    assert p.policy_document is None, "no selection renders NO document, not a wildcard one"
    assert p.affected_principals[0].models == []
    assert p.models_in_use_denied == 0, (
        "a MEASURED zero: the invocation read answered, so 0 is a finding not a gap"
    )
    assert p.models_undecidable == []
    assert p.plan_complete is True, "nothing failed to read; the estate is simply clean"
    assert p.idempotency_key is not None


@pytest.mark.parametrize("rule", sorted(APPROVAL_SENSITIVE_RULES))
def test_flipping_ONE_models_approval_flips_exactly_that_ARN_in_the_document(
    monkeypatch, rule
):
    """The derivative, not just the value. Two plans over the SAME estate differing only in
    one model's approval flag must differ in the document by exactly that model's ARN.

    This is the assertion a constant-folded deny set cannot satisfy: a service that returned
    a fixed list, or one that ignored `approved` entirely, passes the two tests above only
    by coincidence of fixture choice but can never pass this one.
    """
    both_approved = _plan(
        monkeypatch,
        [_row(UNAPPROVED, approved=True), _row(APPROVED, approved=True)],
        rule=rule,
    )
    one_revoked = _plan(
        monkeypatch,
        [_row(UNAPPROVED, approved=False), _row(APPROVED, approved=True)],
        rule=rule,
    )
    assert set(_resources(one_revoked)) - set(_resources(both_approved)) == {
        foundation_model_arn(UNAPPROVED)
    }
    assert set(_resources(both_approved)) - set(_resources(one_revoked)) == set()
    assert one_revoked.idempotency_key != both_approved.idempotency_key, (
        "the deny set changed, so the apply handle must change with it"
    )


def test_an_unapproved_model_NOT_in_production_is_STILL_denied(monkeypatch):
    """A correction to the obvious reading of stage 7, pinned so it is not 'fixed' later.

    `rule_selects` takes no `in_use` argument at all
    (`models/govern_model_enforcement.py:1097-1101`), so usage is NOT a precondition of
    selection. An unapproved model nobody is calling is still denied; `in_use` only decides
    `denied_in_production` and the `models_in_use_denied` count. That is the wider and safer
    predicate, and narrowing it to in-use-only would leave an unapproved model invocable on
    the grounds that nobody had invoked it YET.
    """
    p = _plan(
        monkeypatch,
        [_row(UNAPPROVED, approved=False, in_use=False, invocations=0)],
        rule=DenyPolicyRule.NO_RECORDED_APPROVAL.value,
        invoked={CALLER_ROLE: []},
    )
    assert [d.model_id for d in p.models_denied] == [UNAPPROVED]
    assert _resources(p) == [foundation_model_arn(UNAPPROVED)]
    assert p.models_denied[0].denied_in_production is False
    assert p.models_in_use_denied == 0, "denied, and measured to stop no live traffic"


# ═══════════ THE PAIR THAT MATTERS: AN EMPTY DENY SET IS NOT A REFUSAL ═══════════


@pytest.mark.parametrize("rule", sorted(APPROVAL_SENSITIVE_RULES))
def test_an_UNANSWERED_approval_store_REFUSES_rather_than_denying_nothing(monkeypatch, rule):
    p = _plan(
        monkeypatch,
        [_row(UNAPPROVED, approved=None), _row(APPROVED, approved=None)],
        rule=rule,
        approvals=False,
    )
    # The deny set IS empty -- that is not the failure, it is the hazard.
    assert p.models_denied == []
    assert p.policy_document is None

    # The refusal is the only thing that distinguishes this from a clean estate.
    assert p.plan_complete is False, (
        "an unread approval store must REFUSE. A complete plan with an empty deny set "
        "publishes 'nothing to deny' over a read that never happened."
    )
    assert p.idempotency_key is None, "no apply handle may be issued over an unread input"
    assert sorted(u.model_id for u in p.models_undecidable) == sorted([APPROVED, UNAPPROVED]), (
        "every row is UNDECIDABLE, not cleared -- the population is published, not dropped"
    )
    # Each row must say WHICH read failed. Both rules word it differently -- the narrow one
    # says the state is "UNKNOWN -- not absent", the union one says the row "cannot be
    # judged" -- so the common requirement is that the APPROVAL READ is named as the cause.
    # A generic "not measured" would leave the reader guessing which of four reads it was.
    assert all("approval read did not answer" in u.reason for u in p.models_undecidable)

    # Both guards must be AUDIBLE, each in its own sentence. Guard 1 reports the rows;
    # guard 2 reports the store. One of them alone would leave the other free to be deleted.
    reasons = p.plan_incomplete_reasons
    assert any("models_undecidable" in r for r in reasons), "guard 1 (per row) must be stated"
    assert any(
        "approval store did not answer" in r and "primary input is UNKNOWN" in r
        for r in reasons
    ), "guard 2 (plan level, govern_model_enforcement_service.py:560) must be stated"

    # And it must be terminal at the apply boundary, not merely cosmetic on the plan.
    codes = [c for c, _ in apply_refusals(
        plan_complete=p.plan_complete,
        plan_key=p.idempotency_key,
        submitted_key=p.idempotency_key,
        target_roles=[CALLER_ROLE],
        reason="denying models whose approval state could not be read",
        dry_run=False,
        armability={CALLER_ROLE: "allowed"},
        eval_capability={CALLER_ROLE: "cannot_create"},
        caller_role_name="AVAGovernModelEvalRole",
    )]
    assert ApplyRefusal.PLAN_INCOMPLETE.value in codes
    assert ApplyRefusal.IDEMPOTENCY_MISMATCH.value in codes, (
        "no key was issued, so the confirm step has nothing to match either"
    )


@pytest.mark.parametrize("rule", sorted(APPROVAL_SENSITIVE_RULES))
def test_the_two_empty_deny_sets_are_EQUAL_and_only_the_refusal_separates_them(
    monkeypatch, rule
):
    """THE TRAP, STATED AS AN ASSERTION.

    A clean all-approved estate and an unreadable approval store produce the SAME deny set
    and the SAME (absent) document. Anything downstream that reads only the deny set cannot
    tell them apart. This asserts the equality -- so nobody later "fixes" one of these
    surfaces by making the deny set carry the signal -- and then asserts that the four
    fields which DO carry it all disagree.
    """
    clean = _plan(
        monkeypatch,
        [_row(UNAPPROVED, approved=True), _row(APPROVED, approved=True)],
        rule=rule,
    )
    unread = _plan(
        monkeypatch,
        [_row(UNAPPROVED, approved=None), _row(APPROVED, approved=None)],
        rule=rule,
        approvals=False,
    )

    assert clean.models_denied == unread.models_denied == []
    assert clean.policy_document is unread.policy_document is None
    assert _resources(clean) == _resources(unread) == []

    # ...and every field that is allowed to carry the difference does.
    assert (clean.plan_complete, unread.plan_complete) == (True, False)
    assert clean.idempotency_key is not None and unread.idempotency_key is None
    assert clean.models_undecidable == [] and len(unread.models_undecidable) == 2
    assert clean.plan_incomplete_reasons == [] and unread.plan_incomplete_reasons


def test_a_regressed_spine_that_reports_a_measured_absence_on_an_UNREAD_store_still_refuses(
    monkeypatch,
):
    """GUARD 2 ALONE, with guard 1 removed from play.

    `approvals_measured=False` with rows carrying `approved=False` is a shape the real spine
    cannot produce today -- `govern_model_onboarding_service.py:410` makes the flag and the
    rows agree. It is exactly the shape an `or False` regression WOULD produce, and this
    repo has recorded that regression class twice (`or 0`, and its string form). If it ever
    lands, guard 1 is satisfied -- the rows look measured, so they are denied -- and
    `govern_model_enforcement_service.py:560` is the only thing left refusing.

    So this gate asserts the denial AND the refusal together: the models are selected, and
    the plan still hands out no apply handle.
    """
    p = _plan(
        monkeypatch,
        [_row(UNAPPROVED, approved=False)],
        rule=DenyPolicyRule.NO_RECORDED_APPROVAL.value,
        approvals=False,
    )
    assert [d.model_id for d in p.models_denied] == [UNAPPROVED], (
        "guard 1 does NOT fire here: the row claims a measured absence, so it is selected"
    )
    assert p.models_undecidable == [], "nothing is undecidable, so guard 1 says nothing"
    assert p.plan_complete is False, (
        "guard 2 must refuse on the FLAG alone, with no undecidable row to lean on"
    )
    assert p.idempotency_key is None
    assert any(
        "approval store did not answer" in r for r in p.plan_incomplete_reasons
    ), "and it must say WHY, in its own sentence"


def test_the_gate_verdict_rule_does_NOT_refuse_on_an_unread_approval_store(monkeypatch):
    """THE OTHER SIDE OF THE `rule != GATE_VERDICT_FAIL` CONDITION at :560.

    The narrow default never consults approval, so an unread approval store is not a missing
    input FOR IT and must not refuse it. Without this, inverting that `!=` to `==` -- or
    dropping the rule check entirely -- is invisible: the approval-rule gates above would
    still be red-for-the-right-reason via guard 1's undecidable rows.
    """
    p = _plan(
        monkeypatch,
        [_row(UNAPPROVED, approved=None, gate="fail"), _row(APPROVED, approved=None)],
        rule=DenyPolicyRule.GATE_VERDICT_FAIL.value,
        approvals=False,
    )
    assert [d.model_id for d in p.models_denied] == [UNAPPROVED], "selected on the gate alone"
    assert p.models_undecidable == [], "the gate rule never asks about approval"
    assert not any(
        "approval store did not answer" in r for r in p.plan_incomplete_reasons
    ), "an input this rule does not read is not a missing input for it"
    assert p.plan_complete is True
    assert p.idempotency_key is not None


# ═══════════ AND IT MUST BE TERMINAL AT THE WRITE, NOT ONLY ON THE RESPONSE ═══════════


class _FakeIam:
    """Records every write. An unwanted `put_role_policy` is VISIBLE as data.

    Asserting the response is not enough: the response is computed AFTER the call, so
    `enforced: False` beside a completed write is the exact failure this records.
    """

    def __init__(self):
        self.writes: List[dict] = []

    def list_attached_role_policies(self, **_):
        return {"AttachedPolicies": []}

    def list_role_policies(self, **_):
        return {"PolicyNames": ["inline-one"]}

    def get_role_policy(self, **_):
        # No bedrock:CreateEvaluationJob, so the role is deny-safe and the eval-capability
        # exclusion does not pre-empt the refusal under test.
        return {"PolicyDocument": {"Statement": [{"Effect": "Allow", "Action": "s3:GetObject"}]}}

    def simulate_principal_policy(self, **_):
        return {"EvaluationResults": [{"EvalDecision": "allowed"}]}

    def put_role_policy(self, **kwargs):
        self.writes.append(kwargs)
        return {}


class _FakeSts:
    def get_caller_identity(self):
        return {"Arn": "arn:aws:iam::123456789012:role/AVAGovernModelEvalRole"}


def _wired(monkeypatch, rows, *, rule, approvals):
    iam = _FakeIam()
    sts = _FakeSts()
    monkeypatch.setattr(
        svc_mod.aws_clients,
        "client",
        lambda name, region=None, *a, **k: iam if name == "iam" else sts,
    )
    svc = GovernModelEnforcementService(region="us-east-1")
    invoked = {CALLER_ROLE: [UNAPPROVED, APPROVED]}
    traffic = svc_mod._LogTraffic(
        counts={CALLER_ROLE: {UNAPPROVED: 3, APPROVED: 9}},
        unidentified_model_roles=frozenset(),
    )
    monkeypatch.setattr(
        svc, "_own_role_name", lambda: ("AVAGovernModelEvalRole", None, False)
    )
    monkeypatch.setattr(
        svc, "_discover_from_logs", lambda: (invoked, None, False, 0, traffic)
    )
    monkeypatch.setattr(svc, "_discover_fleet", lambda: ({}, None))
    return svc, iam, _spine(rows, approvals=approvals)


def test_an_unread_approval_store_reaches_put_role_policy_with_NOTHING(monkeypatch):
    """End to end, with `dry_run=False` and a good reason: the write must not happen.

    `dry_run=False` and a valid reason are passed ON PURPOSE -- they are the two refusals a
    caller can clear, so clearing them leaves `plan_incomplete` as the thing under test. A
    dry run would have proven nothing: it refuses everything.
    """
    svc, iam, spine = _wired(
        monkeypatch,
        [_row(UNAPPROVED, approved=None), _row(APPROVED, approved=None)],
        rule=DenyPolicyRule.NO_RECORDED_APPROVAL.value,
        approvals=False,
    )
    # The key the caller submits is itself recomputed server-side; there is no key to
    # submit, which is part of the refusal.
    out = svc.apply(
        DenyPolicyRule.NO_RECORDED_APPROVAL.value,
        spine,
        idempotency_key=None,
        reason="denying every model whose approval state could not be read",
        dry_run=False,
    )
    assert iam.writes == [], "an unread approval store must never reach iam:PutRolePolicy"
    assert out.enforced is False
    assert out.roles_written == 0
    assert ApplyRefusal.PLAN_INCOMPLETE.value in out.refusals
    assert all(o.state != "would_write" for o in out.outcomes), (
        "something other than dry_run refused, so no outcome may read as ready"
    )


def test_a_clean_estate_with_NOTHING_unapproved_also_writes_nothing_but_for_its_own_reason(
    monkeypatch,
):
    """The complement, so the test above is not passing on the wrong refusal.

    An all-approved estate IS complete and DOES get a key, so `plan_incomplete` must be
    absent -- and the write must still not happen, because there is no document to attach.
    Two empty deny sets, two different refusals, one correct non-write each.
    """
    svc, iam, spine = _wired(
        monkeypatch,
        [_row(UNAPPROVED, approved=True), _row(APPROVED, approved=True)],
        rule=DenyPolicyRule.NO_RECORDED_APPROVAL.value,
        approvals=True,
    )
    plan = svc.build_plan(DenyPolicyRule.NO_RECORDED_APPROVAL.value, spine)
    assert plan.plan_complete is True and plan.idempotency_key
    out = svc.apply(
        DenyPolicyRule.NO_RECORDED_APPROVAL.value,
        spine,
        idempotency_key=plan.idempotency_key,
        reason="attaching the deny for every model without a recorded approval",
        dry_run=False,
    )
    assert iam.writes == [], "no model selected means nothing to attach"
    assert ApplyRefusal.PLAN_INCOMPLETE.value not in out.refusals, (
        "this estate read fine; refusing it as incomplete would be the wrong reason"
    )
    assert ApplyRefusal.NO_TARGET_ROLES.value in out.refusals
    assert any("nothing to attach" in d for d in out.refusal_detail)


def test_an_unapproved_model_DOES_reach_put_role_policy_when_every_input_answered(monkeypatch):
    """THE OTHER SIDE OF THE WRITE BOUNDARY, and the reason the two non-writes above mean
    something.

    Without this, every assertion in this file is satisfied by a service that never writes
    at all -- and `iam.writes == []` would be a tautology rather than a refusal. The deny
    document that lands must name exactly the unapproved model, under the plan's own policy
    name.
    """
    svc, iam, spine = _wired(
        monkeypatch,
        [_row(UNAPPROVED, approved=False), _row(APPROVED, approved=True)],
        rule=DenyPolicyRule.NO_RECORDED_APPROVAL.value,
        approvals=True,
    )
    plan = svc.build_plan(DenyPolicyRule.NO_RECORDED_APPROVAL.value, spine)
    out = svc.apply(
        DenyPolicyRule.NO_RECORDED_APPROVAL.value,
        spine,
        idempotency_key=plan.idempotency_key,
        reason="denying the one model the approval store holds no approval for",
        dry_run=False,
    )
    assert out.refusals == [], f"nothing should refuse here: {out.refusal_detail}"
    assert len(iam.writes) == 1, "the approval gap must actually be enforceable"
    write = iam.writes[0]
    assert write["RoleName"] == CALLER_ROLE
    assert write["PolicyName"] == MODEL_DENY_POLICY_NAME
    document = json.loads(write["PolicyDocument"])
    assert document["Statement"][0]["Effect"] == "Deny"
    assert document["Statement"][0]["Resource"] == [foundation_model_arn(UNAPPROVED)], (
        "the bytes IAM receives name the UNAPPROVED model and only it"
    )
    assert out.roles_written == 1
