"""Gates for the model-governance Deny PLAN. Every one was mutation-proven to fail.

The mutations run and their verdicts are recorded in
`docs/ava-govern-model-enforcement-design.md`. The standing repo rule is that a passing
test proves nothing until it has been seen to fail, and that the fixture must CROSS the
boundary the code branches on -- five unfailable gates were written here in one night and
every one was a fixture that sat on one side of a branch. So the three most important
gates below come in PAIRS that sit on opposite sides of the same branch:

    null-vs-empty principals       both reads fail  <->  both reads answer with nothing
    unmeasured-vs-measured         approved is None <->  approved is False
    renderable-vs-not              a real model id  <->  one carrying `*`

A single-sided version of any of those would pass against a mutant.
"""

from __future__ import annotations

import inspect
import json
import os
import re

import pytest

from models.govern_model_enforcement import (
    MODEL_DENY_ACTIONS,
    MODEL_DENY_POLICY_NAME,
    NEVER_DENY_ROLE_PREFIXES,
    NOT_ENFORCED_STATEMENT,
    WRITE_ATTEMPTED_NONE_WRITTEN_STATEMENT,
    WRITE_GRANT_ROLE_PATTERNS,
    DenyPolicyRule,
    ModelDenyPlanResponse,
    PrincipalExclusionReason,
    RetirementDisposition,
    SelectedBy,
    deny_policy_document,
    foundation_model_arn,
    never_deny_reason,
    plan_idempotency_key,
    retirement_disposition,
    rule_selects,
    undenyable_models,
    within_write_grant,
)
from models.govern_model_onboarding import ModelOnboardingResponse, ModelOnboardingRow
from services import govern_model_enforcement_service as svc_mod
from services.govern_model_enforcement_service import GovernModelEnforcementService

# ════════════════════════════════════ fixtures ════════════════════════════════════


def _row(
    model_id,
    *,
    gate="pass",
    approved=True,
    in_use=None,
    invocations=None,
    stage="in_use",
    decommissioned=False,
    decommissioned_at=None,
    decommission_actor=None,
    decommission_reason=None,
    successor=None,
):
    # `decommissioned` defaults to False, not None, so a test that does not care about
    # tombstones exercises the live-candidate path. A None default would silently route
    # every fixture through RETIREMENT_UNKNOWN and make the tombstone gates below pass for
    # the wrong reason.
    return ModelOnboardingRow(
        model_id=model_id, gate_verdict=gate, approved=approved, in_use=in_use,
        invocations=invocations, stage=stage, decommissioned=decommissioned,
        decommissioned_at=decommissioned_at, decommission_actor=decommission_actor,
        decommission_reason=decommission_reason, successor_model_id=successor,
    )


def _spine(rows, *, live=True, approvals=True, invocations=True, retirements=True):
    return ModelOnboardingResponse(
        rows=list(rows), live=live, source="test-spine",
        approvals_measured=approvals, invocations_measured=invocations,
        decommissions_measured=retirements,
    )


def _plan(
    monkeypatch,
    rows,
    *,
    rule=DenyPolicyRule.GATE_VERDICT_FAIL.value,
    log_roles=None,
    fleet_roles=None,
    log_err=None,
    fleet_err=None,
    truncated=False,
    non_role=0,
    log_counts=None,
    unidentified_roles=(),
    own_role="AVAGovernModelEvalRole",
    own_err=None,
    own_non_role=False,
    spine_kwargs=None,
) -> ModelDenyPlanResponse:
    """Build a plan with every AWS read stubbed. No AWS call is made by any test here.

    `log_counts` is the retained `cnt` column: `{role: {model_id: count}}`, where a None
    count means that cell was unparseable. It DEFAULTS TO ONE INVOCATION PER OBSERVED
    (role, model) PAIR rather than to `{}`, because the real `_discover_from_logs` populates
    `counts[role]` on exactly the rows that populate `log_roles[role]` -- a fixture with
    populated roles and empty counts is a shape the code cannot produce, and it would make
    every role read as measured-idle for the wrong reason.

    The traffic object is None iff `log_roles` is None, mirroring the service: there is one
    representation of "the log read did not answer", not two.
    """
    s = GovernModelEnforcementService(region="us-east-1")
    if log_roles is None:
        traffic = None
    else:
        counts = (
            log_counts
            if log_counts is not None
            else {role: {m: 1 for m in models} for role, models in log_roles.items()}
        )
        traffic = svc_mod._LogTraffic(
            counts=counts, unidentified_model_roles=frozenset(unidentified_roles)
        )
    monkeypatch.setattr(s, "_own_role_name", lambda: (own_role, own_err, own_non_role))
    monkeypatch.setattr(
        s, "_discover_from_logs", lambda: (log_roles, log_err, truncated, non_role, traffic)
    )
    monkeypatch.setattr(s, "_discover_fleet", lambda: (fleet_roles, fleet_err))
    return s.build_plan(rule, _spine(rows, **(spine_kwargs or {})))


# ═══════════ PAIR 1 — the single most dangerous fabrication on this surface ═══════════
#
# An empty affected-principal list reads as "nothing would be affected", i.e. safe to
# apply. The pair crosses the branch: BOTH reads failing vs BOTH reads answering empty.


def test_a_failed_principal_discovery_makes_the_list_null_never_empty(monkeypatch):
    p = _plan(
        monkeypatch, [_row("anthropic.claude-x-v1:0", gate="fail")],
        log_roles=None, fleet_roles=None,
        log_err="log group denied", fleet_err="ListAgentRuntimes AccessDenied",
    )
    assert p.affected_principals is None, "a failed discovery must be UNKNOWN, not []"
    assert p.affected_principals != []
    assert p.principals_measured is False
    assert p.principals_in_plan is None, "a count of 0 would read as 'nothing affected'"
    assert p.principals_excluded is None
    assert p.principals_unknown_reason
    assert "denied" in p.principals_unknown_reason
    assert p.plan_complete is False
    assert p.idempotency_key is None, "an incomplete plan must not hand out an apply handle"
    assert p.live is False


def test_a_discovery_that_answered_with_nothing_is_an_empty_list_not_null(monkeypatch):
    # THE OTHER SIDE OF THE BRANCH. Both reads ANSWERED and found no principals. That is a
    # real, measured finding and must be distinguishable from the failure above.
    p = _plan(
        monkeypatch, [_row("anthropic.claude-x-v1:0", gate="fail")],
        log_roles={}, fleet_roles={},
    )
    assert p.affected_principals == [], "an answered-and-empty read is [], not None"
    assert p.principals_measured is True
    assert p.principals_in_plan == 0
    assert p.principals_excluded == 0
    assert p.principals_unknown_reason is None


def test_one_half_of_discovery_failing_still_yields_a_list_but_an_incomplete_plan(monkeypatch):
    p = _plan(
        monkeypatch, [_row("anthropic.claude-x-v1:0", gate="fail")],
        log_roles=None, log_err="Logs Insights timed out",
        fleet_roles={"AmazonBedrockAgentCoreSDKRuntime-us-east-1-aaa": ["agentcore-1"]},
    )
    assert p.affected_principals is not None, "the fleet half answered, so there IS a list"
    assert p.principals_measured is True
    assert p.plan_complete is False, "half a discovery is not a reviewable blast radius"
    assert p.idempotency_key is None
    assert any("invocation half" in r for r in p.plan_incomplete_reasons)


# ═══════════ TOMBSTONES — a retired model is a third population, not a denial ═══════════
#
# A DECOMMISSIONED row carries gate_verdict="not_evaluated" and approved False-or-None, so
# every rule selects it unless something stops it. The gates below cross all five arms of
# `retirement_disposition`, and the two tri-state fields it reads are crossed in BOTH
# directions -- which is the only way to catch a truthiness bug that is invisible in one.


@pytest.mark.parametrize(
    "decommissioned,in_use,expected",
    [
        # The strongest enforcement case on the surface: we retired it, it is still called.
        (True, True, RetirementDisposition.DENY_STILL_IN_USE),
        # Retired and quiet. Nothing to prevent.
        (True, False, RetirementDisposition.EXCLUDED_NOT_IN_USE),
        # Retired, usage UNKNOWN. Could be hiding a live breach -- its own arm, never
        # folded into either neighbour.
        (True, None, RetirementDisposition.EXCLUDED_USE_UNKNOWN),
        # The decision store did not answer. Not a tombstone verdict either way.
        (None, True, RetirementDisposition.RETIREMENT_UNKNOWN),
        (None, False, RetirementDisposition.RETIREMENT_UNKNOWN),
        (None, None, RetirementDisposition.RETIREMENT_UNKNOWN),
        # A live candidate.
        (False, True, RetirementDisposition.NOT_RETIRED),
        (False, False, RetirementDisposition.NOT_RETIRED),
        (False, None, RetirementDisposition.NOT_RETIRED),
    ],
)
def test_retirement_disposition_crosses_both_tri_states_in_both_directions(
    decommissioned, in_use, expected
):
    assert retirement_disposition(decommissioned, in_use) is expected


def test_a_retired_model_still_in_use_IS_denied_under_its_own_reason(monkeypatch):
    # The case the coordinator flagged: do NOT reflexively drop tombstones, because this
    # intersection is a retirement nobody enforced.
    p = _plan(
        monkeypatch,
        [
            _row(
                "retired.still-called-v1:0", gate="not_evaluated", approved=False,
                in_use=True, invocations=410, decommissioned=True,
                decommissioned_at="2026-08-14T09:00:00Z", decommission_actor="alice",
            )
        ],
        log_roles={}, fleet_roles={},
    )
    assert [d.model_id for d in p.models_denied] == ["retired.still-called-v1:0"]
    one = p.models_denied[0]
    assert one.selected_by == SelectedBy.ENFORCED_RETIREMENT.value
    assert "RETIRED BY US AND STILL INVOKED" in one.reason
    assert "not an approval gap" in one.reason, "the reason must not read as an approval gap"
    assert "2026-08-14T09:00:00Z" in one.reason and "alice" in one.reason
    # The two populations are counted apart.
    assert p.models_denied_by_rule == 0
    assert p.models_denied_retired_in_use == 1
    assert p.models_retired_excluded == []


def test_the_retirement_arm_fires_even_under_the_narrowest_rule(monkeypatch):
    # UNCONDITIONAL. Under `gate_verdict_fail` the tombstone's verdict is `not_evaluated`,
    # which that rule correctly clears -- yet the retirement must still be enforced,
    # because a recorded decision outranks an evaluation verdict.
    p = _plan(
        monkeypatch,
        [_row("retired.x-v1:0", gate="not_evaluated", approved=True, in_use=True,
              decommissioned=True)],
        rule=DenyPolicyRule.GATE_VERDICT_FAIL.value,
        log_roles={}, fleet_roles={},
    )
    assert len(p.models_denied) == 1
    assert p.models_denied[0].selected_by == SelectedBy.ENFORCED_RETIREMENT.value
    assert "UNCONDITIONAL" in p.selection_describe
    assert "selected_by" in p.selection_describe, "the union must be published, not inferred"


def test_a_retired_model_NOT_in_use_is_excluded_and_reported_not_dropped(monkeypatch):
    p = _plan(
        monkeypatch,
        [
            _row("retired.quiet-v1:0", gate="not_evaluated", approved=False, in_use=False,
                 decommissioned=True, decommissioned_at="2026-05-02T00:00:00Z",
                 decommission_actor="bob", decommission_reason="superseded",
                 successor="newer.model-v2:0"),
            _row("live.bad-v1:0", gate="fail", approved=False, in_use=True),
        ],
        rule=DenyPolicyRule.NO_APPROVAL_OR_GATE_FAIL.value,
        log_roles={}, fleet_roles={},
    )
    # The retired one must NOT be in the deny set, and must NOT be attributed to approval.
    assert [d.model_id for d in p.models_denied] == ["live.bad-v1:0"]
    assert len(p.models_retired_excluded) == 1
    r = p.models_retired_excluded[0]
    assert r.model_id == "retired.quiet-v1:0"
    assert r.disposition == RetirementDisposition.EXCLUDED_NOT_IN_USE.value
    assert "nothing for enforcement to prevent" in r.reason
    # The retirement evidence travels with it, so a reviewer need not go back to the spine.
    assert r.decommission_actor == "bob"
    assert r.successor_model_id == "newer.model-v2:0"
    # And it is NOT in the rendered document, which is the number a reviewer anchors on.
    assert p.policy_document["Statement"][0]["Resource"] == [
        "arn:aws:bedrock:*::foundation-model/live.bad-v1:0"
    ]


def test_a_retired_model_with_unknown_usage_is_excluded_and_flagged_loudly(monkeypatch):
    p = _plan(
        monkeypatch,
        [_row("retired.unknown-use-v1:0", gate="not_evaluated", approved=False,
              in_use=None, decommissioned=True)],
        rule=DenyPolicyRule.NO_APPROVAL_OR_GATE_FAIL.value,
        log_roles={}, fleet_roles={}, spine_kwargs={"invocations": False},
    )
    assert p.models_denied == []
    assert len(p.models_retired_excluded) == 1
    assert (
        p.models_retired_excluded[0].disposition
        == RetirementDisposition.EXCLUDED_USE_UNKNOWN.value
    )
    assert p.plan_complete is False
    assert any(
        "strongest enforcement case" in r for r in p.plan_incomplete_reasons
    ), "an unreadable usage field on a tombstone must be loud, not quiet"
    assert p.models_denied_retired_in_use is None, "0 would read as 'no unenforced retirements'"


def test_an_unknown_retirement_status_still_applies_the_rule_but_flags_the_attribution(
    monkeypatch,
):
    # The decision store did not answer. The denial still rests on the measured approval
    # absence, so it stands -- but the REASON may be the wrong one, and that is published.
    p = _plan(
        monkeypatch,
        [_row("maybe-retired-v1:0", gate="pass", approved=False, in_use=True,
              decommissioned=None)],
        rule=DenyPolicyRule.NO_RECORDED_APPROVAL.value,
        log_roles={}, fleet_roles={}, spine_kwargs={"retirements": False},
    )
    assert [d.model_id for d in p.models_denied] == ["maybe-retired-v1:0"]
    one = p.models_denied[0]
    assert one.selected_by == SelectedBy.RULE.value
    assert one.retirement_status_unknown is True, (
        "a row denied without knowing whether it is a tombstone must say so"
    )
    assert p.retirements_measured is False
    assert p.plan_complete is False
    assert any("may be the wrong ones" in r for r in p.plan_incomplete_reasons)
    assert p.models_denied_retired_in_use is None


def test_the_denominator_is_the_whole_population_including_tombstones(monkeypatch):
    # The spine's `funnel.total` EXCLUDES tombstones; this surface's denominator does not,
    # and the difference is published rather than left to collide.
    p = _plan(
        monkeypatch,
        [
            _row("a.live-v1:0", gate="fail", in_use=True),
            _row("b.retired-v1:0", gate="not_evaluated", in_use=False, decommissioned=True),
        ],
        log_roles={}, fleet_roles={},
    )
    assert p.models_total == 2, "tombstones are in the denominator"
    assert len(p.models_denied) == 1
    assert len(p.models_retired_excluded) == 1
    assert "NOT the spine's `funnel.total`" in (
        ModelDenyPlanResponse.model_fields["models_total"].description
    )


# ═══════════ PAIR 2 — null means NOT MEASURED, and a rule may never deny on it ═══════════


def test_an_unmeasured_approval_is_undecidable_and_is_never_denied(monkeypatch):
    p = _plan(
        monkeypatch, [_row("anthropic.claude-x-v1:0", gate="pass", approved=None)],
        rule=DenyPolicyRule.NO_RECORDED_APPROVAL.value,
        log_roles={}, fleet_roles={},
        spine_kwargs={"approvals": False},
    )
    assert [d.model_id for d in p.models_denied] == [], "an unmeasured row must not be denied"
    assert [u.model_id for u in p.models_undecidable] == ["anthropic.claude-x-v1:0"]
    assert "UNKNOWN" in p.models_undecidable[0].reason
    assert p.plan_complete is False
    assert p.policy_document is None, "nothing selected means no document, not an empty one"


def test_a_measured_absence_of_approval_IS_denied(monkeypatch):
    # THE OTHER SIDE. `approved is False` means the approval store ANSWERED and holds
    # nothing -- an affirmative measured finding, which is what makes the denial defensible.
    p = _plan(
        monkeypatch, [_row("anthropic.claude-x-v1:0", gate="pass", approved=False)],
        rule=DenyPolicyRule.NO_RECORDED_APPROVAL.value,
        log_roles={}, fleet_roles={},
    )
    assert [d.model_id for d in p.models_denied] == ["anthropic.claude-x-v1:0"]
    assert p.models_undecidable == []
    assert "answered and holds no approval" in p.models_denied[0].reason


@pytest.mark.parametrize(
    "rule,gate,approved,expect",
    [
        # `undecidable` and `not_evaluated` are ABSENCES of evidence, not adverse findings.
        # A rule that denied on them would fire hardest where least is known.
        (DenyPolicyRule.GATE_VERDICT_FAIL.value, "undecidable", True, "clear"),
        (DenyPolicyRule.GATE_VERDICT_FAIL.value, "not_evaluated", True, "clear"),
        (DenyPolicyRule.GATE_VERDICT_FAIL.value, "fail", True, "deny"),
        (DenyPolicyRule.GATE_VERDICT_FAIL.value, "pass", False, "clear"),
        # The gate-fail rule must NOT consult approval at all, even unmeasured approval.
        (DenyPolicyRule.GATE_VERDICT_FAIL.value, "pass", None, "clear"),
        (DenyPolicyRule.NO_RECORDED_APPROVAL.value, "fail", True, "clear"),
        (DenyPolicyRule.NO_RECORDED_APPROVAL.value, "pass", None, "undecidable"),
        (DenyPolicyRule.NO_APPROVAL_OR_GATE_FAIL.value, "fail", None, "deny"),
        (DenyPolicyRule.NO_APPROVAL_OR_GATE_FAIL.value, "pass", None, "undecidable"),
        (DenyPolicyRule.NO_APPROVAL_OR_GATE_FAIL.value, "pass", False, "deny"),
    ],
)
def test_rule_selects_is_three_way_and_never_collapses_the_unmeasured_case(
    rule, gate, approved, expect
):
    selected, reason, undec = rule_selects(rule, gate, approved)
    got = "deny" if selected else ("undecidable" if undec else "clear")
    assert got == expect, f"{rule} / gate={gate} / approved={approved} -> {got}"
    # Exactly one of the two explanations is ever populated. A row that was both denied
    # and undecidable, or neither-with-a-reason, is an incoherent verdict.
    assert (reason is not None) != (undec is not None) or got == "clear"


def test_an_unknown_rule_raises_rather_than_defaulting():
    # A silent default would make a typo'd rule produce a plan under the wrong policy.
    with pytest.raises(ValueError):
        rule_selects("deny_everything", "pass", True)


# ═══════════ PAIR 3 — the document must never be wider than the measurement ═══════════


def test_a_wildcard_model_id_can_never_reach_the_policy_document():
    # THE SAFETY-CRITICAL REJECTION. Every other rejection in `foundation_model_arn` fails
    # closed and narrow; this one would fail OPEN -- `Resource: .../anthropic.*` denies
    # every Anthropic model, not the one that was measured.
    assert foundation_model_arn("anthropic.*") is None
    assert foundation_model_arn("*") is None
    doc = deny_policy_document(["anthropic.claude-x-v1:0", "anthropic.*"])
    rendered = json.dumps(doc)
    assert "*" not in json.dumps(doc["Statement"][0]["Resource"]).replace(
        "bedrock:*::foundation-model", ""
    ), f"a wildcard reached the resource list: {rendered}"
    assert doc["Statement"][0]["Resource"] == [
        "arn:aws:bedrock:*::foundation-model/anthropic.claude-x-v1:0"
    ]
    assert undenyable_models(["anthropic.claude-x-v1:0", "anthropic.*"]) == ["anthropic.*"]


def test_a_real_model_id_IS_rendered():
    # The other side: the rejection must not be so strict that nothing renders. A version
    # suffix and hyphens and digits are all normal in a real id.
    arn = foundation_model_arn("amazon.titan-embed-text-v2:0")
    assert arn == "arn:aws:bedrock:*::foundation-model/amazon.titan-embed-text-v2:0"
    assert undenyable_models(["amazon.titan-embed-text-v2:0"]) == []


@pytest.mark.parametrize(
    "bad",
    [
        "", "   ", None,
        "unknown",            # no provider separator
        "************",       # a masked value
        "custom/foo.bar",     # a custom-model ARN tail keeps its path
        "anthropic .claude",  # whitespace would also forge a log line
        "anthropic.claude\nx",
    ],
)
def test_an_unrenderable_id_is_rejected_rather_than_guessed(bad):
    assert foundation_model_arn(bad) is None


def test_an_empty_selection_renders_no_document_rather_than_a_wildcard_one():
    # The worst document this function could emit is `Resource: "*"`, which denies every
    # model. The second worst is `Resource: []`, which IAM rejects.
    assert deny_policy_document([]) is None
    assert deny_policy_document(["*", "x"]) is None


def test_the_rendered_document_carries_no_account_id():
    doc = deny_policy_document(
        ["anthropic.claude-x-v1:0", "amazon.titan-embed-text-v2:0"]
    )
    blob = json.dumps(doc)
    assert not re.search(r"\b\d{12}\b", blob), f"a 12-digit account id reached the document: {blob}"
    # The property that makes it true, asserted directly: a foundation-model ARN has an
    # EMPTY account segment. If a future edit put an inference-profile ARN in here this
    # would catch it even on an account whose id happens not to appear.
    for res in doc["Statement"][0]["Resource"]:
        assert "::foundation-model/" in res
        assert "inference-profile" not in res


def test_the_document_is_a_deny_on_model_invocation_only():
    doc = deny_policy_document(["anthropic.claude-x-v1:0"])
    stmt = doc["Statement"][0]
    assert stmt["Effect"] == "Deny"
    assert stmt["Action"] == list(MODEL_DENY_ACTIONS)
    # The omissions are the design: these stop the AGENT, not the model, and belong to the
    # kill switch. Folding them in would make a model finding take an agent offline.
    for leaked in ("bedrock:InvokeAgent", "bedrock-agentcore:*", "iam:*", "sts:*", "*"):
        assert leaked not in stmt["Action"]


def test_the_document_is_deterministic_and_deduplicated():
    a = deny_policy_document(["b.x-v1:0", "a.y-v1:0", "b.x-v1:0"])
    b = deny_policy_document(["a.y-v1:0", "b.x-v1:0"])
    assert a == b
    assert a["Statement"][0]["Resource"] == sorted(a["Statement"][0]["Resource"])


# ═══════════════════════════ SELF-LOCKOUT — the risk that matters ═══════════════════════════


def test_avas_own_roles_and_the_eval_role_are_never_in_the_plan(monkeypatch):
    # Role names below are the MEASURED ones from the live account (2026-11-03), not
    # invented: `AVAGovernTaskRole` appears in this repo's IAM doc but a paginated
    # list_roles over 360 roles shows it does not exist, so testing against it would be
    # testing a fiction.
    p = _plan(
        monkeypatch, [_row("anthropic.claude-x-v1:0", gate="fail")],
        log_roles={"AVAGovernEvalSchedulerRole": ["anthropic.claude-x-v1:0"]},
        fleet_roles={
            "AVAGovernModelEvalRole": ["eval"],
            "AmazonBedrockAgentCoreSDKRuntime-us-east-1-aaa": ["agentcore-1"],
        },
    )
    by_role = {x.role: x for x in p.affected_principals}
    assert by_role["AVAGovernEvalSchedulerRole"].in_plan is False
    assert (
        by_role["AVAGovernEvalSchedulerRole"].exclusion_reason
        == PrincipalExclusionReason.NEVER_DENY.value
    )
    assert by_role["AVAGovernModelEvalRole"].in_plan is False
    # The SELF-SEALING explanation specifically, not the generic control-plane one: longest
    # prefix must win, or the deadlock argument is never stated to the reviewer.
    assert "SELF-SEALING" in by_role["AVAGovernModelEvalRole"].exclusion_detail
    # And an ordinary fleet role inside the grant IS in the plan, so the exclusion is not
    # excluding everything.
    assert by_role["AmazonBedrockAgentCoreSDKRuntime-us-east-1-aaa"].in_plan is True


@pytest.mark.parametrize(
    "role,invocations",
    [
        # MEASURED 2026-11-03: both are eval-bearing and NEITHER name carries a marker a
        # prefix rule would have found. Together 73.6% of 30-day traffic. Before this pair
        # was added, the self-sealing deadlock the AVAGovernModelEval entry exists to
        # prevent was reachable through two unprotected roles.
        ("ai-trust-platform-api-lambda-role", 9563),
        ("Amazon-Bedrock-IAM-Role-20260209T092837", 5368),
    ],
)
def test_the_measured_eval_bearing_roles_are_protected_from_the_deadlock(
    monkeypatch, role, invocations
):
    assert never_deny_reason(role) is not None, f"{role} is eval-bearing and unprotected"
    assert "SELF-SEALING" in never_deny_reason(role)
    p = _plan(
        monkeypatch, [_row("anthropic.claude-x-v1:0", gate="fail")],
        log_roles={role: ["anthropic.claude-x-v1:0"]}, fleet_roles={},
    )
    one = p.affected_principals[0]
    assert one.in_plan is False
    assert one.exclusion_reason == PrincipalExclusionReason.NEVER_DENY.value


def test_the_never_deny_set_publishes_that_it_is_a_floor(monkeypatch):
    # Name matching cannot see eval-bearing, which is a property of a role's POLICY. The
    # gap must be stated, not inferred from the set's size.
    from models.govern_model_enforcement import NEVER_DENY_COMPLETENESS_NOTE

    assert "floor" in NEVER_DENY_COMPLETENESS_NOTE
    assert "CreateEvaluationJob" in NEVER_DENY_COMPLETENESS_NOTE, (
        "the note must name the POLICY property a name match cannot see"
    )
    # The numbers live in INVOKE_CAPABILITY_CENSUS and are asserted there, not here -- see
    # test_the_census_appears_exactly_once_in_the_published_method for why.
    p = _plan(monkeypatch, [_row("a.x-v1:0", gate="fail")], log_roles={}, fleet_roles={})
    assert NEVER_DENY_COMPLETENESS_NOTE in p.principal_discovery_method


def test_a_non_role_control_plane_identity_is_reported_in_both_directions(monkeypatch):
    # MEASURED 2026-11-03: this deployment resolves to an IAM USER (docker-compose mounts
    # ~/.aws read-only and sets no profile). That is a finding with two opposite halves and
    # the surface must state both -- a role Deny cannot lock the control plane out, and for
    # the same reason cannot govern it.
    p = _plan(
        monkeypatch, [_row("a.x-v1:0", gate="fail")],
        own_role=None, own_err=None, own_non_role=True,
        log_roles={"AmazonBedrockAgentCoreSDKRuntime-us-east-1-aaa": []}, fleet_roles={},
    )
    # RE-POINTED 2026-11-11. It read `plan_incomplete_reasons`, which is where the source
    # appended this despite the comment directly above that line saying "Not an
    # incompleteness: a measured finding, reported in the note rather than as a missing
    # input". The comment was right; the code was not. Both halves of the finding still
    # have to be STATED -- that is what this test is for -- they just no longer refuse.
    hits = [r for r in p.coverage_gaps if "NON-ROLE principal" in r]
    assert hits, "a non-role control-plane identity must be stated, not silently skipped"
    assert "cannot lock the control plane out" in hits[0]
    assert "cannot govern it" in hits[0], "the other half of the finding is the dangerous one"
    assert "rollback" in hits[0]
    # Not in the blocking list, and not blocking.
    assert not any("NON-ROLE principal" in r for r in p.plan_incomplete_reasons)
    assert p.plan_complete is True


def test_the_latent_capability_ceiling_is_published(monkeypatch):
    """Both discovery reads are traffic- or fleet-derived, so a role holding the grant that
    has not invoked is invisible to them. Measured: 124 of 360 capable, 17 invoked.

    ASSERTS ON THE CONSTANT, NOT ON A SUBSTRING, and that is the whole point of this
    version. A mutation changed the ceiling sentence's own "124" and this gate stayed
    GREEN, because a second hand-typed copy of the same number lived in
    NEVER_DENY_COMPLETENESS_NOTE and satisfied the substring match. The fix was to
    deduplicate the fact into INVOKE_CAPABILITY_CENSUS; the gate now checks that the ONE
    source reaches the response, so editing it cannot be masked by a sibling.
    """
    from models.govern_model_enforcement import INVOKE_CAPABILITY_CENSUS

    p = _plan(monkeypatch, [_row("a.x-v1:0", gate="fail")], log_roles={}, fleet_roles={})
    m = p.principal_discovery_method
    assert INVOKE_CAPABILITY_CENSUS in m
    assert "124 of 360" in INVOKE_CAPABILITY_CENSUS, "the census must carry its denominator"
    assert "LATENT" in INVOKE_CAPABILITY_CENSUS
    # The ceiling's own framing, which the census does not supply.
    assert "SECOND CEILING" in m
    assert "iam:GetAccountAuthorizationDetails is absent" in m, "name the grant that would close it"


def test_the_census_appears_exactly_once_in_the_published_method(monkeypatch):
    """One fact, one source, AND one occurrence per output.

    The second half is what M20 needed. With the census embedded in both the ceiling
    sentence and NEVER_DENY_COMPLETENESS_NOTE, the rendered method carried it twice, so
    deleting either copy left `INVOKE_CAPABILITY_CENSUS in m` satisfied by the other and
    the gate above could not fail. Counting, not membership, is what closes that.
    """
    from models.govern_model_enforcement import (
        INVOKE_CAPABILITY_CENSUS,
        NEVER_DENY_COMPLETENESS_NOTE,
    )

    p = _plan(monkeypatch, [_row("a.x-v1:0", gate="fail")], log_roles={}, fleet_roles={})
    assert p.principal_discovery_method.count(INVOKE_CAPABILITY_CENSUS) == 1
    # And the note must not smuggle a second copy back in by embedding it.
    assert INVOKE_CAPABILITY_CENSUS not in NEVER_DENY_COMPLETENESS_NOTE
    assert NEVER_DENY_COMPLETENESS_NOTE in p.principal_discovery_method


def test_the_invoke_capability_census_is_stated_in_exactly_one_place():
    """The measurement must appear once in source. A restated fact unfailables its own gate.

    This is the structural version of the lesson M20 taught: two copies of "124 of 360"
    existed, so the gate asserting one of them could be satisfied by the other.
    """
    import pathlib

    src = pathlib.Path(__file__).resolve().parent.parent / "src"
    hits = []
    for path in list(src.rglob("*.py")):
        body = path.read_text(encoding="utf-8")
        if "124 of 360" in body:
            hits.append((path.name, body.count("124 of 360")))
    assert hits == [("govern_model_enforcement.py", 1)], (
        f"the invoke-capability census is restated: {hits}. Import "
        "INVOKE_CAPABILITY_CENSUS instead of retyping the numbers."
    )


def test_the_backends_own_resolved_identity_is_excluded_even_under_an_unknown_name(monkeypatch):
    # The name list cannot cover a role an operator renamed. `sts:GetCallerIdentity` can.
    p = _plan(
        monkeypatch, [_row("anthropic.claude-x-v1:0", gate="fail")],
        own_role="AmazonBedrockAgentCoreSDKRuntime-us-east-1-ava",
        log_roles={"AmazonBedrockAgentCoreSDKRuntime-us-east-1-ava": []},
        fleet_roles={},
    )
    me = p.affected_principals[0]
    assert me.in_plan is False, "the role this backend runs as must never be targeted"
    assert me.exclusion_reason == PrincipalExclusionReason.NEVER_DENY.value
    assert "sts:GetCallerIdentity" in me.exclusion_detail


def test_an_unresolvable_own_identity_marks_the_plan_incomplete(monkeypatch):
    p = _plan(
        monkeypatch, [_row("anthropic.claude-x-v1:0", gate="fail")],
        own_role=None, own_err="sts:GetCallerIdentity raised ClientError",
        log_roles={"AmazonBedrockAgentCoreSDKRuntime-us-east-1-aaa": []}, fleet_roles={},
    )
    assert p.plan_complete is False
    assert p.idempotency_key is None
    assert any("its own identity" in r for r in p.plan_incomplete_reasons)


@pytest.mark.parametrize(
    "name",
    [
        "AVAGovernModelEvalRole",
        "AVAGovernEvalAutomationRole",
        "AVAGovernEvalSchedulerRole",
        "avagovernmodelevalrole",
        "ai-trust-platform-api-lambda-role",
        "Amazon-Bedrock-IAM-Role-20260209T092837",
    ],
)
def test_every_protected_role_is_also_outside_the_declared_write_grant(name):
    # THE LOAD-BEARING LAYER, asserted as a property rather than trusted. The never-deny
    # check in Python is the SECOND line of defence; this is the first -- the grant's own
    # resource scoping cannot write to these roles whatever the code decides. Both must
    # hold, which is what makes the design survive a bug in either one.
    assert within_write_grant(name) is False, f"{name} is reachable by the declared grant"
    assert never_deny_reason(name) is not None, f"{name} is not protected in code"


def test_an_unnameable_principal_is_excluded_rather_than_targeted():
    # A principal we cannot name is one we cannot prove is the right target. Fail safe.
    assert never_deny_reason(None) is not None
    assert never_deny_reason("") is not None
    assert within_write_grant(None) is False


# ═══════════════════ THE DEPLOYED GRANT — a parity gate, not a restatement ═══════════════════

_TEMPLATE = os.path.normpath(
    os.path.join(
        os.path.dirname(__file__), "..", "..", "infrastructure", "iam", "ava-govern-role.yaml"
    )
)


def _template_kill_switch_role_patterns() -> list[str]:
    """Role-name patterns rendered out of `FleetKillSwitchRolePolicy` in the template.

    Line-scanned rather than `yaml.safe_load`ed for the reason
    `test_govern_iam_action_inventory.py` records: the template is full of `!Sub`/`!If`
    intrinsics that PyYAML refuses outright.
    """
    lines = open(_TEMPLATE, encoding="utf-8").read().splitlines()
    out: list[str] = []
    inside = False
    in_resource = False
    for line in lines:
        if "Sid: FleetKillSwitchRolePolicy" in line:
            inside = True
            continue
        if not inside:
            continue
        if re.match(r"^\s*- Sid:", line):
            break
        if re.match(r"^\s*Resource:\s*$", line):
            in_resource = True
            continue
        if in_resource:
            m = re.search(r":role/(.+?)'", line)
            if m:
                out.append(m.group(1))
            elif not re.match(r"^\s*-", line) and line.strip():
                break
    return out


@pytest.mark.skipif(not os.path.isfile(_TEMPLATE), reason="CloudFormation template not in tree")
def test_the_write_grant_patterns_match_the_deployed_template():
    """The Python mirror equals the canonical CloudFormation source. Change one, change both.

    This is what keeps `OUTSIDE_WRITE_GRANT` an honest CAPABILITY measurement. If someone
    widens the template's Resource list -- to `role/*`, say, to clear a probe finding --
    this gate fails and the design doc's self-lockout argument gets re-read instead of
    silently becoming false.
    """
    from_template = _template_kill_switch_role_patterns()
    assert from_template, "the FleetKillSwitchRolePolicy statement was not found; the scanner broke"
    assert sorted(from_template) == sorted(WRITE_GRANT_ROLE_PATTERNS), (
        "WRITE_GRANT_ROLE_PATTERNS in models/govern_model_enforcement.py has drifted from "
        f"infrastructure/iam/ava-govern-role.yaml.\n  template: {sorted(from_template)}\n"
        f"  python:   {sorted(WRITE_GRANT_ROLE_PATTERNS)}"
    )


@pytest.mark.skipif(not os.path.isfile(_TEMPLATE), reason="CloudFormation template not in tree")
def test_the_template_still_has_no_deny_backstop_and_the_design_says_so():
    """Measured, not assumed: the template carries ZERO `Effect: Deny` statements.

    That is WHY the Python never-deny check exists. If a Deny backstop is ever added this
    gate fails, which is the signal to update the design doc's layer-3 recommendation --
    not to delete the check.
    """
    body = open(_TEMPLATE, encoding="utf-8").read()
    assert body.count("Effect: Deny") == 0, (
        "The template now contains an `Effect: Deny` statement. If it protects "
        "role/AVAGovern*, update docs/ava-govern-model-enforcement-design.md -- layer 3 of "
        "the self-lockout analysis has been closed and should no longer read as open."
    )


@pytest.mark.parametrize(
    "name,expected",
    [
        ("AmazonBedrockAgentCoreSDKRuntime-us-east-1-abc", True),
        ("AmazonBedrockAgentCoreHarnessDefaultServiceRole-pq9yn", True),
        ("AmazonBedrockExecutionRoleForAgents_ABC", True),
        ("service-role/AmazonBedrockAgentCoreXyz", True),
        ("soc-agent-bedrock-role", True),
        # Crosses the boundary the matcher branches on: a prefix that is ALMOST a match.
        ("AmazonBedrockAgentCoreSDKRuntim", False),
        ("soc-agent-bedrock-role-2", False),
        ("AVAGovernTaskRole", False),
        ("SomeoneElsesRole", False),
    ],
)
def test_write_grant_matching_is_iam_semantics_not_fnmatch(name, expected):
    assert within_write_grant(name) is expected


def test_a_bracket_in_a_PATTERN_is_a_literal_not_a_character_class():
    """IAM resource matching treats only `*` as a metacharacter. `fnmatch` does not.

    REWRITTEN 2026-11-03 AFTER A MUTATION CAME BACK GREEN. The first version asserted
    `within_write_grant("soc-agent-bedrock-rol[e]") is False` and swapping the matcher for
    `fnmatch.fnmatchcase` left it PASSING -- because the bracket was in the NAME, and
    fnmatch only treats brackets in the PATTERN as a class. With the five real patterns,
    which contain no brackets, the two matchers are indistinguishable, so no test phrased
    against `within_write_grant` can tell them apart. This one exercises the matcher
    directly against a bracket-bearing pattern, which is the only place the behaviours
    actually differ.
    """
    from models.govern_model_enforcement import _pattern_matches

    # IAM semantics: `[a]` is four literal characters.
    assert _pattern_matches("soc[a]-*", "soc[a]-x") is True
    assert _pattern_matches("soc[a]-*", "soca-x") is False
    # fnmatch would invert both of those, which is the mutation this gate now catches.
    import fnmatch

    assert fnmatch.fnmatchcase("soc[a]-x", "soc[a]-*") is False
    assert fnmatch.fnmatchcase("soca-x", "soc[a]-*") is True


# ═══════════════════════════ NO APPLY PATH — the hard boundary ═══════════════════════════


def test_the_apply_path_refuses_by_default_rather_than_not_existing():
    """RE-POINTED 2026-11-09. This asserted `apply_plan()` raises NotImplementedError.

    THE BOUNDARY MOVED DELIBERATELY, which is why this is re-pointed rather than deleted.
    `apply_plan` was a raising stub so that the next author would extend a reviewed design
    instead of inventing a second one somewhere else. It did its job: the apply path was
    built against `docs/ava-govern-model-enforcement-design.md` §5 and §6.4, at the
    operator's explicit direction, and the stub is gone.

    What replaces the "it cannot write" guarantee is "it refuses unless every §6.4
    condition is clear", and that is a stronger statement than the stub could make -- a
    stub proves only that THIS function does not write, while the refusal list proves the
    write is unreachable from an incomplete plan, a stale key, a trivial reason, an
    unsimulated role, an eval-bearing role, an UNREADABLE role, the caller's own role, or
    a dry run. Each of those is gated individually in
    tests/test_govern_model_enforcement_apply.py.

    Asserted here as well as there because this is the file a reviewer opens to ask "can
    this thing write yet", and the answer has changed.
    """
    from models.govern_model_enforcement import ApplyRefusal, apply_refusals

    # The worst-case caller: no plan, no key, no reason, no targets, dry run left on.
    worst = apply_refusals(
        plan_complete=False, plan_key=None, submitted_key=None, target_roles=[],
        reason=None, dry_run=True, armability={}, eval_capability={},
        caller_role_name=None,
    )
    codes = {code for code, _ in worst}
    for expected in (
        ApplyRefusal.PLAN_INCOMPLETE,
        ApplyRefusal.IDEMPOTENCY_MISMATCH,
        ApplyRefusal.NO_TARGET_ROLES,
        ApplyRefusal.REASON_MISSING_OR_TRIVIAL,
        ApplyRefusal.DRY_RUN_NOT_DISABLED,
    ):
        assert expected.value in codes, expected.value

    # AND THE DEFAULT IS STILL SAFE. dry_run left at its default refuses on its own, so
    # forgetting the flag cannot write -- the §5.2 argument, preserved as behaviour.
    only_dry_run = apply_refusals(
        plan_complete=True, plan_key='k', submitted_key='k', target_roles=['r'],
        reason='denying three unapproved models serving production traffic',
        dry_run=True, armability={'r': 'allowed'},
        eval_capability={'r': 'cannot'}, caller_role_name='other',
    )
    assert [c for c, _ in only_dry_run] == [ApplyRefusal.DRY_RUN_NOT_DISABLED.value]


#: Call forms that would mutate IAM, Organizations, or a policy store. Matched against the
#: SOURCE of the three new modules. boto3 snake_case is what the code would actually
#: contain; the IAM action strings are included because a policy document or a comment that
#: GRANTED them would be a design change too.
_FORBIDDEN_CALL_FORMS = (
    "put_role_policy", "attach_role_policy", "create_policy", "create_policy_version",
    "delete_role_policy", "detach_role_policy", "put_user_policy", "put_group_policy",
    "create_role", "update_assume_role_policy", "attach_policy", "create_policy(",
    "describe_organization", "list_policies_for_target", "enable_policy_type",
)

_OWNED_SOURCES = (
    "src/models/govern_model_enforcement.py",
    "src/services/govern_model_enforcement_service.py",
    "src/api/routes/govern_model_enforcement.py",
)


#: The ONE write this module is allowed, and the ONE file allowed to contain it.
#:
#: THE BOUNDARY MOVED ON 2026-11-09 AND THIS IS WHERE IT MOVED TO. The ban used to be
#: absolute across all three files. The apply path was then built, at the operator's
#: direction, against the reviewed design -- so an absolute ban would have had to be
#: deleted, and a deleted gate defends nothing. Narrowing it instead keeps every other
#: mutating form banned in every file, and keeps `put_role_policy` banned in the two files
#: that still must not write.
#:
#: `delete_role_policy` STAYS BANNED even though it is the rollback. Design 6.3 is explicit
#: that rollback is a human sequence: an automatic un-write issued in response to a failed
#: write means more writes into an identity layer whose state is already uncertain.
_WRITE_ALLOWED = {
    "src/services/govern_model_enforcement_service.py": {"put_role_policy"},
}


@pytest.mark.parametrize("rel", _OWNED_SOURCES)
def test_no_owned_source_file_contains_an_unpermitted_mutating_call(rel):
    """The hard boundary, enforced on the source rather than on intent.

    A reviewer cannot diff three files every time one of them changes. This gate can, and
    it fails on the CALL FORM, so adding a write requires editing `_WRITE_ALLOWED` above --
    a diff that names the file and the call, next to the reason the ban exists.
    """
    permitted = _WRITE_ALLOWED.get(rel, set())
    path = os.path.normpath(os.path.join(os.path.dirname(__file__), "..", rel))
    body = open(path, encoding="utf-8").read()
    # Strip comments and docstrings before matching: this module DISCUSSES iam:PutRolePolicy
    # at length and must be allowed to, while a real call must still fail the gate.
    code = "\n".join(
        line.split("#", 1)[0] for line in body.splitlines()
    )
    code = re.sub(r'"""[\s\S]*?"""', "", code)
    code = re.sub(r"'''[\s\S]*?'''", "", code)
    # String literals are kept: a call form hidden in a getattr string is still a call.
    for form in _FORBIDDEN_CALL_FORMS:
        if form in permitted:
            # NON-VACUITY, both directions. A permitted form must actually BE there -- a
            # stale entry would silently re-widen the ban's exception without any diff --
            # and it must be there in CODE, not only in the prose that discusses it.
            assert form in code, (
                f"{rel} is permitted {form!r} but does not contain it. Remove the "
                "entry from _WRITE_ALLOWED rather than leaving an unused exception."
            )
            continue
        assert form not in code, f"{rel} contains a mutating call form: {form!r}"


def test_the_write_permission_list_is_minimal_and_real():
    """Every exception in `_WRITE_ALLOWED` names a real file and a real forbidden form.

    The exception list is the only place a write can hide now, so it is pinned the way the
    repo pins every other hand-kept list: exact membership, and both directions checked.
    A file added here that does not exist, or a form that is not in the ban at all, would
    be an exception that defends nothing while reading as deliberate.
    """
    assert set(_WRITE_ALLOWED) <= set(_OWNED_SOURCES), "an exception names a file we do not own"
    for rel, forms in _WRITE_ALLOWED.items():
        for form in forms:
            assert form in _FORBIDDEN_CALL_FORMS, (
                f"{form!r} is permitted for {rel} but is not in the ban, so permitting it "
                "is a no-op that reads as a decision."
            )
    # CARDINALITY PIN. Exactly one file may write, and exactly one call. Growing either is
    # a visible diff rather than a line nobody re-reads.
    assert _WRITE_ALLOWED == {
        "src/services/govern_model_enforcement_service.py": {"put_role_policy"},
    }


def test_the_enforcement_service_public_surface_is_exactly_these_three():
    """Every public method, named, so a new one cannot slip in quietly.

    RE-POINTED 2026-11-09. This asserted `public == ["build_plan"]`, i.e. that the service
    could not do anything but read. The apply path was built against the reviewed design,
    so the census grew to three -- and the census is still the gate: a FOURTH method, or a
    rename, fails here and has to be argued for in the diff.

    The three are deliberately separate rather than one method with flags. `build_plan` is
    the artifact a reviewer opens freely; `estimate_apply` fires a per-role IAM simulation
    and several policy reads, which must not sit on the plan's arrival path; `apply` is the
    only one that can write, and only with `dry_run=False` passed explicitly.
    """
    public = sorted(
        n for n, _ in inspect.getmembers(GovernModelEnforcementService, inspect.isfunction)
        if not n.startswith("_")
    )
    assert public == ["apply", "build_plan", "estimate_apply"], (
        f"The enforcement service public surface changed: {public}. Any method beyond "
        "these three needs the design review in "
        "docs/ava-govern-model-enforcement-design.md."
    )


def test_apply_defaults_to_dry_run_by_SIGNATURE_not_by_convention():
    """`dry_run` is keyword-only AND defaults True, checked on the signature itself.

    Design 5.2's argument was that a parameter defaulting to false is still a working write
    path one edit away. The successor guarantee is that the default REFUSES: a caller who
    omits `dry_run` writes nothing, and `apply_refusals` reports why rather than returning
    a silent no-op. Asserted here as a signature property because a docstring claim about
    a default is the kind of thing that survives the default changing.
    """
    sig = inspect.signature(GovernModelEnforcementService.apply)
    dry = sig.parameters["dry_run"]
    assert dry.default is True, "apply must default to dry_run=True"
    assert dry.kind is dry.KEYWORD_ONLY, "dry_run must be keyword-only"
    # ...and so must the two confirm inputs, so no positional call can transpose them.
    for name in ("idempotency_key", "reason"):
        assert sig.parameters[name].kind is sig.parameters[name].KEYWORD_ONLY, name


def test_enforced_and_attached_are_literal_false_not_computed(monkeypatch):
    p = _plan(
        monkeypatch, [_row("anthropic.claude-x-v1:0", gate="fail")],
        log_roles={"AmazonBedrockAgentCoreSDKRuntime-us-east-1-aaa": []}, fleet_roles={},
    )
    assert p.enforced is False
    assert p.attached is False
    assert p.statement == NOT_ENFORCED_STATEMENT
    assert "NOTHING IS ATTACHED AND NOTHING IS ENFORCED" in p.statement


def test_not_enforced_statement_does_not_deny_the_apply_path_that_exists():
    """The statement reaches THREE screens verbatim, so its content is gated here.

    ADDED 2026-11-11. `NOT_ENFORCED_STATEMENT` carried the clause "and this deployment has
    no code path that can attach one". That was false from the moment `POST
    /model-deny-apply` shipped: `GovernModelEnforcementService.apply` calls
    `iam:PutRolePolicy`. The clause was rendered by the deny-plan panel, the apply arm's
    estimate block, and the model Enforce section -- and the panel mounted the apply arm
    directly beneath it.

    THE OLD GATE COULD NOT CATCH THIS. It asserted `p.statement == NOT_ENFORCED_STATEMENT`,
    which compares the constant to itself: editing the constant moves both sides and it
    stays green. That is the "a hand-maintained list summed over itself" shape in its
    two-element form, so the content is asserted against literals here instead.
    """
    # THE FALSE CLAUSE IS GONE. Paired with the positive assertions below, because an
    # absence check alone would pass over an empty string.
    assert "no code path" not in NOT_ENFORCED_STATEMENT
    assert "cannot attach" not in NOT_ENFORCED_STATEMENT
    assert "NotImplementedError" not in NOT_ENFORCED_STATEMENT

    # THE TRUE CLAUSES SURVIVE: the headline, that this is a plan, and that nothing was
    # created.
    assert NOT_ENFORCED_STATEMENT.startswith("NOTHING IS ATTACHED AND NOTHING IS ENFORCED")
    assert "This is a plan" in NOT_ENFORCED_STATEMENT
    assert "created, attached, or modified" in NOT_ENFORCED_STATEMENT

    # ── THE INVOCABILITY CLAUSE IS GONE, CORRECTED 2026-11-13 ───────────────────────────
    #
    # This gate asserted `"invocable right now" in NOT_ENFORCED_STATEMENT` and its comment
    # called that clause "load bearing" and true "at every call site". It was never
    # measured. Measured by attempting a real Converse call per model:
    #
    #     anthropic.claude-opus-5                    ValidationException (needs an inference
    #                                                profile; none exists in this account)
    #     anthropic.claude-3-5-sonnet-20240620-v1:0  ResourceNotFoundException
    #
    # Those were the only two models the narrow rule selected, so the headline was false
    # about 100% of the rows beneath it — and it is the clause that tells an operator the
    # Deny would have an EFFECT, which makes it the most consequential thing on the card.
    #
    # The gate was not merely wrong, it was ENFORCING the wrong claim: this assertion is why
    # the sentence could not have been corrected without a test failing. So the direction is
    # inverted now — the surface must NOT assert invocability, because a plan is a free read
    # and invocability can only be established by attempting a billable invocation.
    assert "invocable right now" not in NOT_ENFORCED_STATEMENT
    assert "invocable" not in NOT_ENFORCED_STATEMENT
    # Paired with a positive, so the absence check cannot pass over an empty string: the
    # weaker CHECKABLE claim must be there in its place.
    assert "present in the catalog and not retired" in NOT_ENFORCED_STATEMENT
    assert "NOT the same as callable" in NOT_ENFORCED_STATEMENT

    # The sibling constant must move with it, or the arm an operator reads AFTER a failed
    # write still publishes the unmeasured claim. These two constants exist precisely so no
    # path can be softer than the other.
    from models.govern_model_enforcement import WRITE_ATTEMPTED_NONE_WRITTEN_STATEMENT
    assert "invocable" not in WRITE_ATTEMPTED_NONE_WRITTEN_STATEMENT
    assert "NOT the same as callable" in WRITE_ATTEMPTED_NONE_WRITTEN_STATEMENT

    # AND IT NAMES THE CONTROL THAT DOES EXIST, so the correction is not merely a deletion
    # -- a reader must be able to tell that attaching is possible and gated, not absent.
    assert "ADMIN-only POST" in NOT_ENFORCED_STATEMENT
    assert "refuses" in NOT_ENFORCED_STATEMENT

    # It must not overshoot into claiming anything IS enforced.
    assert "is enforced" not in NOT_ENFORCED_STATEMENT.replace("NOTHING IS ENFORCED", "")


def test_the_all_writes_failed_arm_does_not_call_itself_a_plan():
    """The `written == 0` arm is NOT a plan, and it used to say it was.

    ADDED 2026-11-11. That arm is reachable only after `iam:PutRolePolicy` was issued for
    every target role and every call raised. It was publishing `NOT_ENFORCED_STATEMENT`,
    whose second clause is "This is a plan" -- and this string is rendered verbatim by
    `ModelDenyApplyArm`, so an operator whose write just errored on every role was told
    they were looking at a plan. A partial run can leave earlier roles carrying the policy,
    which is exactly when "the code path ran" is the fact that matters.

    A SECOND CONSTANT RATHER THAN A WIDENED ONE: the other four call sites really are
    plans, and bending one string to fit both is how a statement becomes true of nothing.
    """
    # The two constants are genuinely different strings, not an alias.
    assert WRITE_ATTEMPTED_NONE_WRITTEN_STATEMENT != NOT_ENFORCED_STATEMENT
    # Same unsoftened headline -- nothing is attached either way, and that must not weaken.
    assert WRITE_ATTEMPTED_NONE_WRITTEN_STATEMENT.startswith(
        "NOTHING IS ATTACHED AND NOTHING IS ENFORCED"
    )
    # It says the write was ATTEMPTED and names the call, which is the whole point.
    assert "iam:PutRolePolicy was attempted" in WRITE_ATTEMPTED_NONE_WRITTEN_STATEMENT
    assert "every call failed" in WRITE_ATTEMPTED_NONE_WRITTEN_STATEMENT
    assert "error code" in WRITE_ATTEMPTED_NONE_WRITTEN_STATEMENT
    # And it does NOT claim to be a plan or a refusal, which are the two things it is not.
    assert "This is NOT a plan and NOT a refusal" in WRITE_ATTEMPTED_NONE_WRITTEN_STATEMENT

    # THE WIRING, asserted over source: the service must use this constant on the
    # `written == 0` arm and the shared one must not be what that arm falls back to.
    import inspect

    from services import govern_model_enforcement_service as svc

    src = inspect.getsource(svc.GovernModelEnforcementService.apply)
    assert "if written else WRITE_ATTEMPTED_NONE_WRITTEN_STATEMENT" in src
    assert "if written else NOT_ENFORCED_STATEMENT" not in src
    # No input to the model can set them. Pydantic would accept a True if the field were
    # merely defaulted somewhere, so the default itself is asserted on the CLASS.
    assert ModelDenyPlanResponse.model_fields["enforced"].default is False

    # ── `attached` DEFAULTS TO None NOW, RE-POINTED 2026-11-13 ──────────────────────────
    #
    # This asserted `is False`, which was correct while `attached` was a hardcoded constant
    # documented as "ALWAYS False". It stopped being correct when a canary attach landed:
    # `iam:GetRolePolicy` showed the Deny on `soc-agent-bedrock-role` while the plan still
    # published `attached: False` and the headline "NOTHING IS ATTACHED".
    #
    # `attached` is MEASURED now, and the default must be None rather than False, because a
    # response that has not run the IAM read must not claim the control is absent. `False`
    # as a default is precisely the assumption-shaped-as-a-measurement this whole field was
    # changed to stop -- it would tell an operator they are unprotected whenever the read
    # had not happened.
    assert ModelDenyPlanResponse.model_fields["attached"].default is None, (
        "a plan that has not measured attachment must publish None, never False"
    )
    # And the type must admit the third state, or None is just an unannotated bug.
    import typing
    assert type(None) in typing.get_args(
        ModelDenyPlanResponse.model_fields["attached"].annotation
    ), "attached must be Optional[bool]: unknown is not the same as not-attached"


# ═══════════════════════════ DENOMINATORS AND DEGRADATION ═══════════════════════════


def test_a_failed_spine_makes_every_model_number_null_not_zero(monkeypatch):
    p = _plan(monkeypatch, [], log_roles={}, fleet_roles={}, spine_kwargs={"live": False})
    assert p.models_total is None, "0 would read as 'the estate has no models'"
    assert p.models_measured is False
    assert p.plan_complete is False
    assert p.idempotency_key is None


def test_a_live_spine_publishes_its_denominator(monkeypatch):
    p = _plan(
        monkeypatch,
        [_row("a.x-v1:0", gate="fail"), _row("b.y-v1:0", gate="pass"), _row("c.z-v1:0", gate="pass")],
        log_roles={}, fleet_roles={},
    )
    assert p.models_total == 3, "the denominator is what makes a 1 readable"
    assert len(p.models_denied) == 1


def test_models_in_use_denied_is_null_when_the_invocation_read_failed(monkeypatch):
    p = _plan(
        monkeypatch, [_row("a.x-v1:0", gate="fail", in_use=None)],
        log_roles={}, fleet_roles={}, spine_kwargs={"invocations": False},
    )
    assert p.models_in_use_denied is None, (
        "0 would publish 'this plan stops no live traffic' at the moment the surface lost "
        "the ability to tell whether it does"
    )
    assert p.models_denied[0].denied_in_production is False
    assert p.plan_complete is False


def test_models_in_use_denied_counts_only_measured_production_use(monkeypatch):
    p = _plan(
        monkeypatch,
        [
            _row("a.x-v1:0", gate="fail", in_use=True, invocations=12),
            _row("b.y-v1:0", gate="fail", in_use=False),
        ],
        log_roles={}, fleet_roles={},
    )
    assert p.models_in_use_denied == 1
    by_id = {d.model_id: d for d in p.models_denied}
    assert by_id["a.x-v1:0"].denied_in_production is True
    assert by_id["b.y-v1:0"].denied_in_production is False


def test_a_truncated_principal_query_marks_the_plan_incomplete(monkeypatch):
    p = _plan(
        monkeypatch, [_row("a.x-v1:0", gate="fail")],
        log_roles={"AmazonBedrockAgentCoreSDKRuntime-us-east-1-aaa": []}, fleet_roles={},
        truncated=True,
    )
    assert p.plan_complete is False
    assert p.idempotency_key is None
    assert any("TRUNCATED" in r for r in p.plan_incomplete_reasons)
    assert any("understates the blast radius" in r for r in p.plan_incomplete_reasons)


# ═════════ STOPPED TRAFFIC — the measured live-traffic cost, per principal ═════════
#
# BUILT 2026-11-09. `cnt` was always in `_PRINCIPAL_QUERY` and the row loop discarded it.
# These gates are about the three honesty properties, not about arithmetic: null is NOT
# MEASURED and never 0, a truncated read is a FLOOR, and an unreadable cell is unknown.

ROLE_A = "AmazonBedrockAgentCoreSDKRuntime-us-east-1-aaa"
ROLE_B = "AmazonBedrockAgentCoreSDKRuntime-us-east-1-bbb"


def test_the_per_principal_count_sums_ONLY_the_denied_models(monkeypatch):
    p = _plan(
        monkeypatch,
        [_row("a.x-v1:0", gate="fail"), _row("b.y-v1:0", gate="pass")],
        log_roles={ROLE_A: ["a.x-v1:0", "b.y-v1:0"]},
        log_counts={ROLE_A: {"a.x-v1:0": 100, "b.y-v1:0": 5000}},
        fleet_roles={},
    )
    principal = {x.role: x for x in p.affected_principals}[ROLE_A]
    # 100, NOT 5100: denying `a.x` does not stop the traffic to the model that passed.
    assert principal.invocations == 100, "the count must cover only the DENIED models"
    assert principal.models == ["a.x-v1:0"]
    assert principal.invocations_floor is False


def test_denying_BOTH_models_moves_the_count(monkeypatch):
    # THE OTHER SIDE OF THE FILTER. Without this, a mutation that sums every model would
    # still have to beat the 100-vs-5100 gate above -- but a mutation that counts NOTHING
    # but the first model would survive it. The pair pins the sum to the deny set.
    p = _plan(
        monkeypatch,
        [_row("a.x-v1:0", gate="fail"), _row("b.y-v1:0", gate="fail")],
        log_roles={ROLE_A: ["a.x-v1:0", "b.y-v1:0"]},
        log_counts={ROLE_A: {"a.x-v1:0": 100, "b.y-v1:0": 5000}},
        fleet_roles={},
    )
    assert {x.role: x for x in p.affected_principals}[ROLE_A].invocations == 5100


def test_a_FAILED_log_read_leaves_the_count_NULL_on_a_fleet_discovered_role(monkeypatch):
    """THE CASE A `cnt ?? 0` WOULD INVERT, and it is reachable on the live estate.

    The fleet half answered, so the principal EXISTS and is in the plan; the log half did
    not, so nothing is known about its traffic. A 0 here would publish "this role is idle,
    the safest possible target" about a role whose traffic was never read.
    """
    p = _plan(
        monkeypatch, [_row("a.x-v1:0", gate="fail")],
        log_roles=None, log_err="log group denied",
        fleet_roles={ROLE_A: ["agent-1"]},
    )
    principal = {x.role: x for x in p.affected_principals}[ROLE_A]
    assert principal.invocations is None, "an unread log half must be UNKNOWN, not idle"
    assert principal.invocations != 0
    assert principal.invocations_floor is False
    assert principal.in_plan is True, "the fixture must cross the branch it claims to"


def test_a_role_absent_from_a_COMPLETE_read_is_a_MEASURED_ZERO(monkeypatch):
    """THE OTHER SIDE OF THAT BRANCH, and the safest case in the product.

    The log read ANSWERED and this role is not in it, so it invoked nothing in the window.
    That is a measured finding and must be distinguishable from the failure above -- it is
    the one state that makes a role safe to apply a Deny to.
    """
    p = _plan(
        monkeypatch, [_row("a.x-v1:0", gate="fail")],
        log_roles={}, fleet_roles={ROLE_A: ["agent-1"]},
    )
    principal = {x.role: x for x in p.affected_principals}[ROLE_A]
    assert principal.invocations == 0
    assert principal.invocations is not None, "measured-idle must not collapse into unknown"
    assert principal.invocations_floor is False


def test_a_TRUNCATED_read_makes_every_count_a_FLOOR_and_absence_unknown(monkeypatch):
    p = _plan(
        monkeypatch, [_row("a.x-v1:0", gate="fail")],
        log_roles={ROLE_A: ["a.x-v1:0"]},
        log_counts={ROLE_A: {"a.x-v1:0": 42}},
        fleet_roles={ROLE_B: ["agent-1"]},
        truncated=True,
    )
    by_role = {x.role: x for x in p.affected_principals}
    # The role that IS in the read: its count is a floor, because dropped rows may hold
    # more (role, model) pairs for it.
    assert by_role[ROLE_A].invocations == 42
    assert by_role[ROLE_A].invocations_floor is True
    # The role that is NOT: absence is not evidence when rows were dropped, so null -- the
    # one case where a truncated read must NOT report the safest verdict.
    assert by_role[ROLE_B].invocations is None
    # And the floor is DISCLOSED in the plan's own incompleteness, not only in a flag.
    assert any("FLOOR" in r for r in p.plan_incomplete_reasons)
    assert any("invocations_floor" in r for r in p.plan_incomplete_reasons)


def test_an_UNPARSEABLE_cnt_cell_is_UNKNOWN_not_zero(monkeypatch):
    p = _plan(
        monkeypatch, [_row("a.x-v1:0", gate="fail")],
        log_roles={ROLE_A: ["a.x-v1:0"]},
        # What `_discover_from_logs` stores for a cell `parse_invocation_count` rejected.
        log_counts={ROLE_A: {"a.x-v1:0": None}},
        fleet_roles={},
    )
    principal = {x.role: x for x in p.affected_principals}[ROLE_A]
    assert principal.invocations is None
    assert principal.invocations != 0


def test_an_UNIDENTIFIABLE_model_row_makes_that_roles_count_a_FLOOR(monkeypatch):
    # Measured live 2026-11-09: 1 of 659 rows carried a modelId `canonical_model_id` could
    # not name. It may be a denied model, so the role's count is a floor, not exact.
    p = _plan(
        monkeypatch, [_row("a.x-v1:0", gate="fail")],
        log_roles={ROLE_A: ["a.x-v1:0"], ROLE_B: ["a.x-v1:0"]},
        log_counts={ROLE_A: {"a.x-v1:0": 9}, ROLE_B: {"a.x-v1:0": 9}},
        unidentified_roles=(ROLE_A,),
        fleet_roles={},
    )
    by_role = {x.role: x for x in p.affected_principals}
    assert by_role[ROLE_A].invocations == 9 and by_role[ROLE_A].invocations_floor is True
    # The role WITHOUT such a row, same count, is exact -- so the flag tracks the cause
    # rather than tracking the whole response.
    assert by_role[ROLE_B].invocations == 9 and by_role[ROLE_B].invocations_floor is False


# ─── the ROW LOOP itself, which every test above stubs out ───
#
# WHY THIS BLOCK EXISTS: `_plan` monkeypatches `_discover_from_logs` wholesale, so the 110
# gates above never execute the loop that parses `cnt`. The single most likely future
# regression -- `parse_invocation_count(...) or 0`, the `cnt ?? 0` shape -- lives THERE and
# was invisible to all of them. CLAUDE.md's own line: coverage of a helper says nothing
# about its caller. These drive the real loop with a faked Logs Insights response.

#: A caller ARN in the shape invocation records actually carry. The account segment is a
#: documentation placeholder, matching the ARNs already used in the service tests.
def _caller(role, session="sess-1"):
    return f"arn:aws:sts::123456789012:assumed-role/{role}/{session}"


def _lrow(model_id, caller, cnt):
    """One Logs Insights result row. `cnt` is a STRING, as measured on the live wire."""
    return [
        {"field": "modelId", "value": model_id},
        {"field": "caller", "value": caller},
        {"field": "cnt", "value": cnt},
    ]


def _drive_log_read(monkeypatch, rows, *, exists=True):
    """Run the REAL `_discover_from_logs` against a faked query response."""

    class FakeInvocations:
        def __init__(self, region=None):
            self.region = region

        def _logs(self):
            return object()

        def _log_group_exists(self, logs):
            return exists

        def _run_insights(self, logs, start_s, end_s, queries):
            # The no-second-query constraint, asserted where it is actually spent.
            assert list(queries) == ["principals"], queries
            return {"results": {"principals": rows}}

    monkeypatch.setattr(svc_mod, "GovernInvocationsService", FakeInvocations)
    return GovernModelEnforcementService(region="us-east-1")._discover_from_logs()


def test_the_row_loop_RETAINS_the_cnt_string_as_an_int(monkeypatch):
    roles, err, truncated, non_role, traffic = _drive_log_read(
        monkeypatch,
        [
            _lrow("a.x-v1:0", _caller(ROLE_A), "8938"),
            _lrow("b.y-v1:0", _caller(ROLE_A), "600"),
        ],
    )
    assert err is None and truncated is False and non_role == 0
    assert roles == {ROLE_A: ["a.x-v1:0", "b.y-v1:0"]}
    assert traffic is not None, "an answered read must carry traffic, not None"
    assert traffic.counts == {ROLE_A: {"a.x-v1:0": 8938, "b.y-v1:0": 600}}


def test_the_row_loop_SUMS_repeated_pairs_across_sessions(monkeypatch):
    # The query groups by (modelId, caller) and `caller` carries the SESSION name, so one
    # role reaches the loop as many rows. `_caller_role_name` collapses them to one role,
    # and their counts have to add rather than overwrite -- the live estate's busiest role
    # arrived as several hundred knowledge-base session rows.
    _, _, _, _, traffic = _drive_log_read(
        monkeypatch,
        [
            _lrow("a.x-v1:0", _caller(ROLE_A, "s1"), "10"),
            _lrow("a.x-v1:0", _caller(ROLE_A, "s2"), "5"),
            _lrow("a.x-v1:0", _caller(ROLE_A, "s3"), "1"),
        ],
    )
    assert traffic.counts == {ROLE_A: {"a.x-v1:0": 16}}


def test_the_row_loop_reads_a_NON_NUMERIC_cnt_as_UNKNOWN_not_zero(monkeypatch):
    """THE `cnt ?? 0` MUTATION'S HOME. A 0 here means measured-and-idle.

    Both orderings are driven, because None has to be STICKY: an unreadable row followed by
    a readable one must not recover to a number, or the pair reads as fully measured when
    part of it was never read.
    """
    for rows in (
        [_lrow("a.x-v1:0", _caller(ROLE_A), "n/a"), _lrow("a.x-v1:0", _caller(ROLE_A), "5")],
        [_lrow("a.x-v1:0", _caller(ROLE_A), "5"), _lrow("a.x-v1:0", _caller(ROLE_A), "n/a")],
    ):
        _, _, _, _, traffic = _drive_log_read(monkeypatch, rows)
        assert traffic.counts == {ROLE_A: {"a.x-v1:0": None}}, rows
        assert traffic.counts[ROLE_A]["a.x-v1:0"] != 0


def test_the_row_loop_reads_an_ABSENT_cnt_field_as_UNKNOWN_not_zero(monkeypatch):
    rows = [[{"field": "modelId", "value": "a.x-v1:0"}, {"field": "caller", "value": _caller(ROLE_A)}]]
    _, _, _, _, traffic = _drive_log_read(monkeypatch, rows)
    assert traffic.counts == {ROLE_A: {"a.x-v1:0": None}}


def test_the_row_loop_flags_a_role_whose_modelId_cannot_be_NAMED(monkeypatch):
    # Measured live 2026-11-09 as 1 of 659 rows. The role keeps its other counts and picks
    # up the floor marker; the unnameable row is NOT added to any model's count, because
    # there is no model to add it to.
    roles, _, _, _, traffic = _drive_log_read(
        monkeypatch,
        [
            _lrow("a.x-v1:0", _caller(ROLE_A), "7"),
            _lrow("", _caller(ROLE_A), "99"),
        ],
    )
    assert roles == {ROLE_A: ["a.x-v1:0"]}
    assert traffic.counts == {ROLE_A: {"a.x-v1:0": 7}}
    assert ROLE_A in traffic.unidentified_model_roles
    assert 99 not in traffic.counts[ROLE_A].values()


def test_the_row_loop_does_not_flag_a_role_whose_models_all_resolve(monkeypatch):
    # The other side of that branch: without it, a mutation that marks EVERY role as
    # unidentified would pass the test above.
    _, _, _, _, traffic = _drive_log_read(
        monkeypatch, [_lrow("a.x-v1:0", _caller(ROLE_A), "7")]
    )
    assert traffic.unidentified_model_roles == frozenset()


def test_the_row_loop_counts_a_NON_ROLE_caller_without_crediting_it_traffic(monkeypatch):
    roles, _, _, non_role, traffic = _drive_log_read(
        monkeypatch,
        [
            _lrow("a.x-v1:0", "arn:aws:iam::123456789012:user/an-admin", "500"),
            _lrow("a.x-v1:0", _caller(ROLE_A), "2"),
        ],
    )
    assert non_role == 1
    assert roles == {ROLE_A: ["a.x-v1:0"]}
    # The user's 500 invocations are a coverage gap, NOT traffic a role Deny would stop.
    assert traffic.counts == {ROLE_A: {"a.x-v1:0": 2}}


@pytest.mark.parametrize(
    "rows,expected",
    [
        (svc_mod._START_QUERY_LIMIT - 1, False),
        (svc_mod._START_QUERY_LIMIT, True),
        (svc_mod._START_QUERY_LIMIT + 1, True),
    ],
)
def test_truncation_is_DETECTED_at_the_start_query_cap(monkeypatch, rows, expected):
    """THE GATE THAT WAS MISSING, found by mutation M16 and it SURVIVED before this.

    `test_a_truncated_principal_query_marks_the_plan_incomplete` feeds `truncated=True`
    straight into the stubbed `_discover_from_logs`, so it proves what the PLAN does with
    truncation and says nothing about whether truncation is ever noticed. Setting
    `truncated = len(rows) >= _START_QUERY_LIMIT` to a flat `False` passed all 232 tests:
    the floor flags, the null-on-absence rule and the incompleteness reason all silently
    stopped firing, and every count in a truncated read would have been published as exact.

    Parametrised ACROSS the boundary on purpose -- `>=` vs `>` is a one-character error that
    a single 1,000-row fixture cannot distinguish from correct.
    """
    _, _, truncated, _, _ = _drive_log_read(
        monkeypatch,
        [_lrow("a.x-v1:0", _caller(ROLE_A, f"s{i}"), "1") for i in range(rows)],
    )
    assert truncated is expected


def test_a_FAILED_log_read_returns_NO_traffic_object_at_all(monkeypatch):
    # One representation of "did not answer". If traffic were an empty object here, every
    # principal would read as measured-idle off a read that never happened.
    roles, err, _, _, traffic = _drive_log_read(monkeypatch, [], exists=False)
    assert roles is None and traffic is None
    assert err and "UNKNOWN" in err


def test_an_ANSWERED_but_EMPTY_read_returns_an_EMPTY_traffic_object_not_None(monkeypatch):
    # THE OTHER SIDE. The read answered and found nothing, which is measured: every
    # principal is then idle at 0 rather than unknown.
    roles, err, _, _, traffic = _drive_log_read(monkeypatch, [])
    assert roles == {} and err is None
    assert traffic is not None, "an answered read is measured, even when it found nothing"
    assert traffic.counts == {}


def test_the_count_costs_no_second_query_the_cnt_is_already_in_the_one_query(monkeypatch):
    """THE CONSTRAINT THAT SHAPED THIS: no second billable Logs Insights query.

    Asserted structurally rather than in prose: the count is parsed out of the EXISTING
    query's rows, so the query string must already select it and `_run_insights` must be
    called exactly once. A future author reaching for a second read breaks this.
    """
    assert "count(*) as cnt" in svc_mod._PRINCIPAL_QUERY
    src = inspect.getsource(svc_mod.GovernModelEnforcementService._discover_from_logs)
    assert src.count("_run_insights") == 1, "a second Logs Insights call appeared"
    # And the retained field is read off the row, not re-derived from anything else.
    assert 'fields.get("cnt")' in src


def test_a_non_role_caller_is_reported_as_a_coverage_gap(monkeypatch):
    p = _plan(
        monkeypatch, [_row("a.x-v1:0", gate="fail")],
        log_roles={"AmazonBedrockAgentCoreSDKRuntime-us-east-1-aaa": []}, fleet_roles={},
        non_role=3,
    )
    # RE-POINTED 2026-11-11, AND THE OLD FORM CONTRADICTED THIS TEST'S OWN NAME: it is
    # called "...reported_as_a_coverage_gap" and asserted the entry landed in
    # `plan_incomplete_reasons` while setting `plan_complete False`. A coverage gap is a
    # MEASURED limit on reach, not a missing input, and gating the apply on it made the
    # control permanently unappliable -- a non-role caller (a service principal invoking
    # Bedrock) is normal and never goes away.
    assert any("not IAM roles" in r for r in p.coverage_gaps)
    # It must NOT be in the blocking list, and must not block. Paired with the positive
    # above so a deleted field cannot satisfy this by making both sides empty.
    assert not any("not IAM roles" in r for r in p.plan_incomplete_reasons)
    assert p.plan_complete is True, (
        "every input answered in this fixture; only reach is partial"
    )
    # And the reach limit must still be published -- the whole risk of this change is
    # trading a permanently-refusing control for a silently over-claiming one.
    assert p.principal_completeness == "floor"
    assert p.coverage_gaps, "the gap must reach the reader, not just leave the blocklist"


def test_a_read_failure_still_blocks_even_though_coverage_does_not(monkeypatch):
    """The other side of the split: an unanswered read must still refuse.

    Without this, the fix above is indistinguishable from "nothing blocks any more". The
    fixture crosses the boundary the code branches on: BOTH discovery halves fail, which
    is a genuine unknown, and the plan must stay incomplete and issue no key.
    """
    p = _plan(
        monkeypatch, [_row("a.x-v1:0", gate="fail")],
        log_roles=None, fleet_roles=None,
    )
    assert p.plan_complete is False
    assert p.idempotency_key is None
    assert any("did not answer" in r for r in p.plan_incomplete_reasons)
    # A failed discovery is UNKNOWN, never [], because [] reads as "nothing affected".
    assert p.affected_principals is None


def test_an_undenyable_selection_is_reported_not_dropped(monkeypatch):
    p = _plan(
        monkeypatch, [_row("unknown", gate="fail"), _row("a.x-v1:0", gate="fail")],
        log_roles={}, fleet_roles={},
    )
    assert "unknown" in p.undenyable
    assert len(p.models_denied) == 2, "both are selected by the rule"
    arns = p.policy_document["Statement"][0]["Resource"]
    assert len(arns) == 1, "but only one is covered by the document"
    assert p.plan_complete is False
    assert any("cannot be expressed" in r for r in p.plan_incomplete_reasons)
    # And the row itself says so, so a reader of the list does not have to cross-reference.
    by_id = {d.model_id: d for d in p.models_denied}
    assert by_id["unknown"].resource_arn is None
    assert by_id["a.x-v1:0"].resource_arn is not None


def test_an_excluded_principal_is_still_reported(monkeypatch):
    p = _plan(
        monkeypatch, [_row("a.x-v1:0", gate="fail")],
        log_roles={"SomeoneElsesRole": ["a.x-v1:0"]}, fleet_roles={},
    )
    assert len(p.affected_principals) == 1, (
        "dropping an excluded principal would make the discovery look smaller than it was"
    )
    one = p.affected_principals[0]
    assert one.in_plan is False
    assert one.exclusion_reason == PrincipalExclusionReason.OUTSIDE_WRITE_GRANT.value
    assert one.within_write_grant is False
    assert "cannot reach today" in one.exclusion_detail
    assert p.principals_in_plan == 0
    assert p.principals_excluded == 1


def test_a_default_service_role_is_excluded_for_its_own_reason(monkeypatch):
    # It is INSIDE the write grant (`AmazonBedrockAgentCoreHarness*` matches), so the
    # exclusion must come from the role CLASS, not from reach. That is the branch.
    name = "AmazonBedrockAgentCoreHarnessDefaultServiceRole-pq9yn"
    assert within_write_grant(name) is True
    p = _plan(monkeypatch, [_row("a.x-v1:0", gate="fail")], log_roles={name: []}, fleet_roles={})
    one = p.affected_principals[0]
    assert one.in_plan is False
    assert one.exclusion_reason == PrincipalExclusionReason.DEFAULT_SERVICE_ROLE.value
    assert one.within_write_grant is True, "excluded by class, not by reach"


def test_the_discovery_method_and_the_floor_are_always_published(monkeypatch):
    p = _plan(monkeypatch, [_row("a.x-v1:0", gate="fail")], log_roles={}, fleet_roles={})
    assert p.principal_completeness == "floor"
    assert "iam:PassRole" in p.principal_discovery_method
    assert "/aws/bedrock/model-invocations" in p.principal_discovery_method
    assert "720h" in p.principal_discovery_method
    assert "complete" not in p.principal_discovery_method.replace("not a complete set", "")
    # RE-POINTED 2026-11-11. This asserted `"no apply path" in p.method`, pinning a clause
    # of a RENDERED string that was false -- `POST /model-deny-apply` exists and calls
    # `iam:PutRolePolicy`. The honest claim a `method` field may make is about ITS OWN read,
    # so that is what is gated now, in both directions.
    assert p.method
    assert "This READ attaches nothing" in p.method
    assert "no iam:Put*, iam:Attach* or organizations:* call" in p.method
    # It must name the control that DOES exist, or the correction is just a deletion.
    assert "/model-deny-apply" in p.method
    assert "ADMIN-only" in p.method
    assert "no apply path" not in p.method
    assert "NotImplementedError" not in p.method
    assert p.scope_note and "region-wildcarded" in p.scope_note


def test_the_never_block_list_is_derived_from_the_code_that_excludes(monkeypatch):
    p = _plan(monkeypatch, [_row("a.x-v1:0", gate="fail")], log_roles={}, fleet_roles={})
    # Derived, not re-typed, so the rendered list and the exclusion logic cannot drift.
    for prefix in NEVER_DENY_ROLE_PREFIXES:
        assert any(x.startswith(f"{prefix}*:") for x in p.never_block), prefix
    assert any("not a rollback" in x or "iam:DeleteRolePolicy" in x for x in p.never_block)


# ═══════════════════════════════ IDEMPOTENCY KEY ═══════════════════════════════


def test_the_idempotency_key_is_deterministic_under_reordering():
    a = plan_idempotency_key("r", ["b", "a"], ["z", "y"], {"k": 1})
    b = plan_idempotency_key("r", ["a", "b"], ["y", "z"], {"k": 1})
    assert a == b, "discovery reads finish in arbitrary order; the key must not"
    assert a.startswith("mdp-")


@pytest.mark.parametrize(
    "rule,models,roles,doc",
    [
        ("other", ["a"], ["y"], {"k": 1}),
        ("r", ["a", "c"], ["y"], {"k": 1}),
        ("r", ["a"], ["y", "w"], {"k": 1}),
        ("r", ["a"], ["y"], {"k": 2}),
        ("r", ["a"], ["y"], None),
    ],
)
def test_every_input_changes_the_idempotency_key(rule, models, roles, doc):
    base = plan_idempotency_key("r", ["a"], ["y"], {"k": 1})
    assert plan_idempotency_key(rule, models, roles, doc) != base


def test_a_complete_plan_gets_a_key_and_an_incomplete_one_does_not(monkeypatch):
    ok = _plan(
        monkeypatch, [_row("a.x-v1:0", gate="fail")],
        log_roles={"AmazonBedrockAgentCoreSDKRuntime-us-east-1-aaa": ["a.x-v1:0"]},
        fleet_roles={},
    )
    assert ok.plan_complete is True
    assert ok.idempotency_key and ok.idempotency_key.startswith("mdp-")
    assert ok.note is None
    assert ok.live is True
    # Same estate, same rule -> same key, which is what lets a confirm step prove it is
    # confirming the plan it was shown.
    again = _plan(
        monkeypatch, [_row("a.x-v1:0", gate="fail")],
        log_roles={"AmazonBedrockAgentCoreSDKRuntime-us-east-1-aaa": ["a.x-v1:0"]},
        fleet_roles={},
    )
    assert again.idempotency_key == ok.idempotency_key


# ═══════════════════════════ COUPLING AND MASKING ═══════════════════════════


def test_the_reused_sibling_helpers_still_exist():
    """A rename in a sibling service must break a test, not this surface."""
    from services import govern_agent_killswitch_service as ks
    from services import govern_invocations_service as inv

    assert callable(ks._discover_fleet_roles)
    assert callable(ks.classify_execution_role)
    assert callable(ks._role_name_from_arn)
    assert hasattr(inv.GovernInvocationsService, "_run_insights")
    assert hasattr(inv.GovernInvocationsService, "_log_group_exists")
    assert hasattr(inv.GovernInvocationsService, "_logs")
    # The grouped-row cap is mirrored by value; a change there silently turns this
    # surface's truncation check into a check that can never fire.
    assert inv._START_QUERY_LIMIT == svc_mod._START_QUERY_LIMIT
    assert inv.LOG_GROUP == "/aws/bedrock/model-invocations"


@pytest.mark.parametrize(
    "identity,expected",
    [
        ("arn:aws:sts::123456789012:assumed-role/MyRole/session-abc", "MyRole"),
        ("arn:aws:sts::123456789012:assumed-role/MyRole/BedrockAgentCore-xyz", "MyRole"),
        ("arn:aws:iam::123456789012:role/path/MyRole", "MyRole"),
        # NOT a role we can deny. None, so the caller COUNTS it as a coverage gap rather
        # than dropping it -- an invocation this control cannot reach is a finding.
        ("arn:aws:iam::123456789012:user/alice", None),
        ("arn:aws:iam::123456789012:root", None),
        ("", None),
        (None, None),
    ],
)
def test_a_caller_identity_reduces_to_a_role_name_or_declines(identity, expected):
    assert svc_mod._caller_role_name(identity) == expected


def test_no_plan_response_leaks_an_account_id_or_a_full_arn(monkeypatch):
    p = _plan(
        monkeypatch, [_row("a.x-v1:0", gate="fail", in_use=True, invocations=5)],
        rule=DenyPolicyRule.NO_APPROVAL_OR_GATE_FAIL.value,
        log_roles={"AmazonSageMakerProvisioning-123456789012": ["a.x-v1:0"]},
        fleet_roles={"AmazonBedrockAgentCoreSDKRuntime-us-east-1-aaa": ["agentcore-1"]},
    )
    blob = p.model_dump_json()
    assert not re.search(r"\b\d{12}\b", blob), f"a 12-digit account id reached the response"
    # A generated role name can carry an account id inside it; the masker's own docstring
    # records that exact live shape. So the role field is masked even though it is a name.
    assert any("************" in x.role for x in p.affected_principals)


def test_the_region_scope_is_not_control_plane():
    """This module reads the governed account, so CONTROL_PLANE would be a false claim."""
    from api.routes.govern_model_enforcement import REGION_SCOPE
    from core import region_scope

    assert REGION_SCOPE != region_scope.CONTROL_PLANE
    assert REGION_SCOPE == region_scope.SINGLE_REGION
    scopes = region_scope.all_scopes()
    assert scopes["govern_model_enforcement"]["scope"] == region_scope.SINGLE_REGION
    # The sibling at the SAME prefix keeps its own, different, correct scope. That two
    # modules can share a prefix with different scopes is the arrangement this relies on.
    assert scopes["govern_enforcement"]["scope"] == region_scope.CONTROL_PLANE
    assert scopes["govern_model_enforcement"]["prefix"] == scopes["govern_enforcement"]["prefix"]


def test_the_route_surface_is_five_endpoints_and_exactly_two_may_write():
    """RE-POINTED 2026-11-14 WITH THE SCP APPLY ARM. The answer this time is YES.

    The point of this gate is not the number; it is that growing the set forces a reviewer
    through the file to ANSWER the question in its name: is the new endpoint a write?

    **`/model-scp-apply` IS a write, so the writer count moved 1 -> 2 and the test name
    changed with it.** It reaches `organizations:CreatePolicy`, `UpdatePolicy` and
    `AttachPolicy` in `services/govern_model_scp_service.py`. It is a POST with a body, so
    the contract still holds: a change to the organization is not reachable by editing a URL.

    THE PREVIOUS DOCSTRING'S EVIDENCE IS NOW FALSE AND IS QUOTED SO THE CHANGE IS VISIBLE.
    It read: "`/model-scp-plan` is a GET and plans only. There is no
    `organizations:UpdatePolicy` or `CreatePolicy` or `AttachPolicy` call anywhere in
    `backend/src` (verified by grep), and `grants_missing` reports all three as absent from
    the IAM template, so a write would fail at the IAM layer even if this handler tried to
    make one." The first clause is still true. **The grep claim is not** -- all three verbs
    now exist. And the last clause was always the weakest link in that argument: this backend
    runs with credentials far wider than the template describes, so "it would fail at the IAM
    layer" was never something to rely on. The apply arm refuses on the missing grants
    EXPLICITLY (`scp_write_grants_not_deployed`) rather than trusting them to stop it.

    RE-POINTED EARLIER 2026-11-13 (SCP plan, 3 -> 4 endpoints, writers unchanged) and
    2026-11-09 (the IAM apply arm, 1 -> 3). That is what this test is FOR. Bumping digits
    without reading the surface is how a write slides in next to a read.
    """
    from api.routes.govern_model_enforcement import router

    paths = {(r.path, tuple(sorted(r.methods))) for r in router.routes}
    assert paths == {
        ("/govern/enforcement/model-deny-plan", ("GET",)),
        ("/govern/enforcement/model-deny-estimate", ("GET",)),
        ("/govern/enforcement/model-deny-apply", ("POST",)),
        ("/govern/enforcement/model-scp-plan", ("GET",)),
        ("/govern/enforcement/model-scp-apply", ("POST",)),
    }, f"the enforcement surface changed; found {paths}"
    assert router.prefix == "/govern/enforcement", "it extends the existing surface"

    # EXACTLY TWO WRITE METHODS on the whole module, both POSTs, both named. A third, or a
    # PUT/PATCH/DELETE, fails here rather than inheriting these two endpoints' review by
    # sitting next to them.
    writers = {
        (r.path, m) for r in router.routes for m in r.methods
        if m not in {"GET", "HEAD", "OPTIONS"}
    }
    assert writers == {
        ("/govern/enforcement/model-deny-apply", "POST"),
        ("/govern/enforcement/model-scp-apply", "POST"),
    }, f"only the two apply endpoints may use a write method; found {writers}"


def test_the_reads_are_VIEWER_and_both_writes_are_ADMIN():
    """The ladder, asserted on the resolved dependencies rather than on the docstrings.

    VIEWER on the reads is deliberate and was argued for when the plan shipped: the blast
    radius is the artifact a reviewer needs BEFORE deciding whether the act should exist,
    so gating it behind OPERATOR would keep it from the people who most need it.

    ADMIN on both writes is the one place this module departs from the repo's usual ladder,
    where OPERATOR gates the kill switch. The kill switch SUPPRESSES. `model-deny-apply`
    writes `iam:PutRolePolicy` into a governed account's identity layer, the thing it denies
    is what AVA's own evaluation probe needs, and the undo requires the same credential.
    `model-scp-apply` is wider still: an SCP covers principals that do not exist yet and
    cannot be removed from inside a governed account, so if anything it is the stronger case.

    THE POPULATION WAS WRONG UNTIL 2026-11-14 AND THIS IS THE REAL FIX. The census was
    `n.startswith(("get_model_deny", "post_model_deny"))` -- a PREFIX FILTER, so the two SCP
    handlers were outside it entirely and their roles were pinned by nothing. The test was
    green the whole time and its name said "the two reads", which was true of the set it
    looked at and false of the module. A hand-shaped population that silently excludes
    exactly the handlers added since it was written is this repo's most-repeated gate defect.

    The population is now DERIVED from `router.routes`, which is the list the app itself
    maintains, so a new handler cannot be added without a role appearing in `expected`.
    """
    import inspect

    from api.routes import govern_model_enforcement as mod
    from api.routes.govern_model_enforcement import router

    expected = {
        "get_model_deny_plan": "VIEWER",
        "get_model_deny_estimate": "VIEWER",
        "post_model_deny_apply": "ADMIN",
        "get_model_scp_plan": "VIEWER",
        "post_model_scp_apply": "ADMIN",
    }
    # DERIVED FROM THE ROUTER, not from a name prefix. This is the population the
    # application maintains for its own sake, so it cannot drift away from the real surface.
    handlers = {r.endpoint.__name__ for r in router.routes}
    assert handlers == set(expected), f"handler census drifted: {handlers}"
    # Every write endpoint must be ADMIN -- checked against the ROUTER's own notion of which
    # methods write, so adding a POST and forgetting to list it as ADMIN fails here.
    writers = {
        r.endpoint.__name__ for r in router.routes
        for m in r.methods if m not in {"GET", "HEAD", "OPTIONS"}
    }
    for name in writers:
        assert expected[name] == "ADMIN", f"{name} is a write and must be ADMIN"
    assert len(writers) == 2, f"expected two writes, found {writers}"

    for name, role in expected.items():
        src = inspect.getsource(getattr(mod, name))
        assert f"require_role(Role.{role})" in src, f"{name} must require {role}"
        # ...and not ALSO a weaker one, which a second Depends could smuggle in.
        for weaker in ("VIEWER", "OPERATOR", "ADMIN"):
            if weaker != role:
                assert f"require_role(Role.{weaker})" not in src, (
                    f"{name} declares both {role} and {weaker}"
                )


def test_the_apply_request_defaults_dry_run_true_in_the_SCHEMA():
    """A caller who omits `dry_run` gets a refusal, not a write - pinned on the model.

    The service signature already defaults it (gated separately), but the HTTP boundary has
    its own default and they could diverge: a request body model defaulting to False would
    make the service's default unreachable from the API, which is the only way most callers
    arrive.
    """
    from models.govern_model_enforcement import ModelDenyApplyRequest

    assert ModelDenyApplyRequest.model_fields["dry_run"].default is True
    # `reason` is required at the schema boundary: a missing one should 422 rather than
    # reach the refusal list, while a TRIVIAL one is a runtime refusal a type cannot catch.
    assert ModelDenyApplyRequest.model_fields["reason"].is_required()
    assert ModelDenyApplyRequest.model_fields["rule"].is_required()
    # And the key is optional ON PURPOSE, so omitting it produces the named refusal rather
    # than a 422 that does not explain what an idempotency key is.
    assert not ModelDenyApplyRequest.model_fields["idempotency_key"].is_required()


def test_the_policy_name_is_not_the_kill_switchs():
    from services.govern_agent_killswitch_service import KILLSWITCH_POLICY_NAME

    assert MODEL_DENY_POLICY_NAME != KILLSWITCH_POLICY_NAME, (
        "sharing one inline policy name would make disarming either control silently "
        "disarm the other"
    )
    assert MODEL_DENY_POLICY_NAME.startswith("Ava")
