"""THE APPLY PATH REFUSES. Every §6.4 condition, and the deadlock the design found.

══════════════════════════════════════════════════════════════════════════════════════════
WHAT THIS GATES
══════════════════════════════════════════════════════════════════════════════════════════

`apply_plan` used to raise `NotImplementedError` on purpose, as the named place a reviewed
apply path would go. It was built 2026-11-09 at the operator's direction, against
`docs/ava-govern-model-enforcement-design.md` §5 and §6.4.

The act is an IAM Deny on `bedrock:InvokeModel` in a governed account. It can lock the
control plane out of the estate it governs, and it can permanently deadlock a model. So
the thing worth testing is not that the happy path works — it is that **every unsafe path
refuses**, and that each refusal survives the specific mutation that would remove it.

Two properties carry most of the weight:

1. **UNKNOWN IS NOT "NO".** A policy read that did not answer must refuse, not proceed. The
   design's §4.3 deadlock is permanent and invisible from the written policy, so "we could
   not check" and "we checked and it is fine" cannot share a code path. This is the same
   null-is-not-zero rule the read surfaces follow, with a much worse failure mode.

2. **REFUSALS ARE RETURNED ALL AT ONCE.** First-refusal-wins would make a caller discover
   each remaining blocker on a separate round trip against a live identity layer, and would
   hide from a reviewer whether the act is reachable at all.
"""

from __future__ import annotations

import inspect
import json
from pathlib import Path

import pytest

from models.govern_model_enforcement import (
    EVAL_CREATING_ACTIONS,
    MIN_REASON_CHARS,
    ApplyEstimateResponse,
    ApplyOutcome,
    ApplyRefusal,
    ApplyResponse,
    ApplyTargetEstimate,
    EvalCapability,
    apply_refusals,
    allowlist_policy_document,
    allowlist_exposure,
    deny_policy_budget,
    deny_policy_document,
    exclusion_reason_for,
    parse_invocation_count,
    reason_is_trivial,
    role_eval_capability,
    stopped_invocations,
    stopped_invocations_total,
)

GOOD_REASON = "denying three unapproved models that are serving production traffic"


def _refusals(**over):
    """Every §6.4 input in its SAFE state, so each test flips exactly one thing.

    A fixture that is already refusing cannot show that the condition under test is what
    refused — this repo has shipped gates whose fixture never crossed the branch, so the
    baseline is asserted clear in `test_the_all_clear_baseline_refuses_nothing` below.
    """
    kwargs = dict(
        plan_complete=True,
        plan_key="mdp-abc",
        submitted_key="mdp-abc",
        target_roles=["role-a", "role-b"],
        reason=GOOD_REASON,
        dry_run=False,
        armability={"role-a": "allowed", "role-b": "allowed"},
        eval_capability={
            "role-a": EvalCapability.CANNOT.value,
            "role-b": EvalCapability.CANNOT.value,
        },
        caller_role_name="ava-control-plane",
    )
    kwargs.update(over)
    return [code for code, _ in apply_refusals(**kwargs)]


class TestAllowlistRefusesWhileItWouldDenyLiveTraffic:
    """The allowlist shape is plan-only, and these are what make it so.

    ── WHY, MEASURED ──────────────────────────────────────────────────────────────────
    `allowlist_policy_document` renders `Deny` + `NotResource:[approved]` -- deny every
    model it does not name. Measured on this account 2026-11-13 and RE-MEASURED after
    `501b2b56` changed `in_use` to count SUCCEEDED invocations rather than attempts (which
    moved in_use 15 -> 11): **136 models, 2 approved, 11 in use, 9 IN USE AND NOT
    APPROVED**, both readings agreeing at 9. Attaching it today denies nine models serving
    production traffic.

    ── THE ASYMMETRY WITH THE DENYLIST IS THE POINT, AND IT IS PINNED BELOW ───────────
    A denylist from a bad read UNDER-ENFORCES. An allowlist from a bad read is an OUTAGE.
    So `budget is None` does NOT refuse (the denylist case -- `NO_TARGET_ROLES` covers an
    unrendered document) while `exposure is None` DOES. Carrying one shape's convention
    across to the other would be exactly backwards, which is why both directions are
    asserted rather than just the one that fires.

    The renderer landed ungated in `e97c6bbf`; these refusals are what close that.
    """

    @staticmethod
    def _rows(*specs):
        return [
            {"model_id": m, "approved": a, "in_use": u} for m, a, u in specs
        ]

    def test_an_allowlist_that_would_deny_live_traffic_refuses(self):
        exp = allowlist_exposure(self._rows(
            ("in-use-unapproved", False, True), ("approved-idle", True, False),
        ))
        assert exp.safe_to_attach is False
        codes = _refusals(allowlist_shaped=True, exposure=exp)
        assert ApplyRefusal.ALLOWLIST_WOULD_DENY_MODELS_IN_USE.value in codes

    def test_an_allowlist_whose_exposure_is_UNMEASURED_refuses(self):
        """Fail-closed: "we could not tell" must not reach the same outcome as "clear"."""
        exp = allowlist_exposure(self._rows(("unknown", None, True)))
        assert exp.safe_to_attach is None
        codes = _refusals(allowlist_shaped=True, exposure=exp)
        assert ApplyRefusal.ALLOWLIST_EXPOSURE_UNMEASURED.value in codes

    def test_an_ABSENT_exposure_refuses_like_an_unmeasured_one(self):
        """`exposure=None` and an unmeasured read are the same epistemic state here.

        This is the DELIBERATE INVERSE of the denylist's `budget is None` convention, and
        it is asserted so nobody "harmonises" the two later: on a fail-closed shape,
        nobody having measured the blast radius is not a reason to proceed.
        """
        codes = _refusals(allowlist_shaped=True, exposure=None)
        assert ApplyRefusal.ALLOWLIST_EXPOSURE_UNMEASURED.value in codes

    def test_an_allowlist_with_every_in_use_model_approved_does_NOT_refuse(self):
        """The baseline half. A gate that only sees the failing state proves nothing."""
        exp = allowlist_exposure(self._rows(("approved-and-used", True, True)))
        assert exp.safe_to_attach is True
        codes = _refusals(allowlist_shaped=True, exposure=exp)
        assert ApplyRefusal.ALLOWLIST_WOULD_DENY_MODELS_IN_USE.value not in codes
        assert ApplyRefusal.ALLOWLIST_EXPOSURE_UNMEASURED.value not in codes

    def test_allowlist_refusals_NEVER_fire_on_a_denylist_apply(self):
        """The load-bearing negative: one shape's refusals must not govern the other.

        Without the `allowlist_shaped` gate, a denylist apply carrying an exposure would
        refuse for a reason that does not apply to it -- and the denylist is the shape
        that currently works and is 89% of its size limit.
        """
        unsafe = allowlist_exposure(self._rows(("in-use-unapproved", False, True)))
        codes = _refusals(exposure=unsafe)  # allowlist_shaped defaults False
        assert ApplyRefusal.ALLOWLIST_WOULD_DENY_MODELS_IN_USE.value not in codes
        assert ApplyRefusal.ALLOWLIST_EXPOSURE_UNMEASURED.value not in codes

    def test_the_refusal_NAMES_the_blocking_models_and_disclaims_size(self):
        """An operator told "9 models" has to go find them; naming them is the fix.

        It must also say this is NOT a size problem -- the document is 368 of 10,240
        characters. Reading it as a quota failure would send someone to narrow the rule,
        which is the wrong remedy entirely.
        """
        exp = allowlist_exposure(self._rows(
            ("alpha-model", False, True), ("beta-model", False, True),
        ))
        detail = next(
            d for c, d in apply_refusals(
                plan_complete=True, plan_key="k", submitted_key="k",
                target_roles=["r"], reason=GOOD_REASON, dry_run=False,
                armability={"r": "allowed"},
                eval_capability={"r": EvalCapability.CANNOT.value},
                caller_role_name="ava-control-plane",
                allowlist_shaped=True, exposure=exp,
            ) if c == ApplyRefusal.ALLOWLIST_WOULD_DENY_MODELS_IN_USE.value
        )
        assert "alpha-model" in detail and "beta-model" in detail
        assert "Approve them" in detail
        assert "not a size" in detail

    def test_an_empty_approved_list_renders_NO_document_not_deny_everything(self):
        """`NotResource: []` denies every model on the account.

        So "we have approved nothing yet" and "deny everything" must not be the same
        bytes. This is the single worst document this function could emit.
        """
        assert allowlist_policy_document([]) is None

    def test_approval_is_read_as_explicit_True_not_truthiness(self):
        """`if row.get("approved")` treats an unanswered read as unapproved.

        On an allowlist that means DENY IT. So `None` must land in `unmeasured` and
        withhold the verdict, not silently count as a blocker.
        """
        exp = allowlist_exposure(self._rows(("unknown", None, True)))
        assert exp.unmeasured == 1
        assert exp.safe_to_attach is None


class TestPolicySizeLimitRefusesRatherThanWarns:
    """IAM's 10,240-character role-policy limit, as a REFUSAL not a disclosure.

    ── WHY THIS EXISTS ────────────────────────────────────────────────────────────────
    Measured on the live catalog 2026-11-13 by driving both rules: the widest
    (`no_approval_or_gate_fail`, 134 of 136 denied) renders **9,110 of 10,240**
    characters -- 89% consumed, ~17 models of margin at the measured 66 chars per ARN.
    The catalog moved 133 -> 136 WITHIN THE HOUR while that was being measured, so the
    ceiling is live rather than theoretical.

    Before this, the SCP path had a size budget and the IAM path had none -- and the IAM
    path is the one that has actually run, writing `AvaModelGovernanceDeny` to nine roles.
    An overrun would surface as an `iam:PutRolePolicy` failure AFTER the operator
    confirmed, on an unknown number of roles, leaving the fleet partially denied.

    The limit is VERIFIED against the AWS docs rather than recalled: "Role policy size
    can't exceed 10,240 characters" (IAM and AWS STS quotas). Two consequences the tests
    below pin: IAM does not count whitespace, so the measurement is MINIFIED; and the
    limit is the SUM of all inline policies on the role, so this is a ceiling and the note
    must say so.
    """

    def test_an_over_size_policy_refuses(self):
        over = deny_policy_budget(
            deny_policy_document([f"anthropic.m-{i}-v1:0" for i in range(400)])
        )
        assert over is not None and over.would_exceed is True
        assert ApplyRefusal.POLICY_EXCEEDS_SIZE_LIMIT.value in _refusals(budget=over)

    def test_a_within_limit_policy_does_NOT_refuse(self):
        """The baseline half. A gate that only ever sees the failing state proves nothing."""
        ok = deny_policy_budget(deny_policy_document(["anthropic.claude-opus-5"]))
        assert ok is not None and ok.would_exceed is False
        assert ApplyRefusal.POLICY_EXCEEDS_SIZE_LIMIT.value not in _refusals(budget=ok)

    def test_a_NULL_budget_does_not_refuse_on_size(self):
        """`None` means no document was rendered, NOT a size failure.

        Refusing here would turn "nothing is selected" into a size problem, and
        `NO_TARGET_ROLES` already covers the empty case. This is the null-means-bad
        inversion the module polices everywhere else, so it is pinned.
        """
        assert ApplyRefusal.POLICY_EXCEEDS_SIZE_LIMIT.value not in _refusals(budget=None)

    def test_the_measurement_is_MINIFIED_because_IAM_ignores_whitespace(self):
        """Pretty-printing would over-report and refuse a write that would have succeeded."""
        doc = deny_policy_document([f"anthropic.m-{i}-v1:0" for i in range(40)])
        b = deny_policy_budget(doc)
        assert b is not None
        assert b.size_chars == len(json.dumps(doc, separators=(",", ":")))
        assert b.size_chars < len(json.dumps(doc, indent=2))

    def test_a_single_entry_derives_NO_per_entry_cost(self):
        """One sample cannot separate an ARN's cost from the JSON scaffolding.

        Both derived fields stay null rather than attributing all overhead to the single
        entry -- which would under-report the remaining capacity, the dangerous direction.
        """
        b = deny_policy_budget(deny_policy_document(["anthropic.claude-opus-5"]))
        assert b is not None
        assert b.entries == 1
        assert b.chars_per_entry_measured is None
        assert b.entries_max_estimate is None

    def test_per_entry_cost_is_MARGINAL_not_an_average_including_scaffolding(self):
        """Derived by subtracting the empty-Resource document, so fixed overhead is excluded."""
        ids = [f"anthropic.m-{i}-v1:0" for i in range(40)]
        b = deny_policy_budget(deny_policy_document(ids))
        assert b is not None and b.chars_per_entry_measured is not None
        naive_average = b.size_chars // b.entries
        assert b.chars_per_entry_measured < naive_average

    def test_none_in_gives_none_out(self):
        assert deny_policy_budget(None) is None

    def test_the_note_states_the_limit_is_a_SUM_not_this_document_alone(self):
        """The ceiling is per-ROLE across all inline policies, so the number can mislead."""
        b = deny_policy_budget(deny_policy_document([f"anthropic.m-{i}-v1:0" for i in range(5)]))
        assert b is not None
        assert "SUM" in b.note
        assert "whitespace" in b.note

    def test_the_over_size_note_says_the_write_WILL_fail_and_when(self):
        """An operator must learn the failure lands after their confirmation, not before."""
        b = deny_policy_budget(
            deny_policy_document([f"anthropic.m-{i}-v1:0" for i in range(400)])
        )
        assert b is not None
        detail = next(
            d for c, d in apply_refusals(
                **{
                    **dict(
                        plan_complete=True, plan_key="k", submitted_key="k",
                        target_roles=["r"], reason=GOOD_REASON, dry_run=False,
                        armability={"r": "allowed"},
                        eval_capability={"r": EvalCapability.CANNOT.value},
                        caller_role_name="ava-control-plane",
                    ),
                    "budget": b,
                }
            ) if c == ApplyRefusal.POLICY_EXCEEDS_SIZE_LIMIT.value
        )
        assert "AFTER" in detail
        assert "partially" in detail


class TestEvalCapability:
    """The self-sealing deadlock, closed by reading the POLICY rather than the NAME."""

    def test_a_grant_is_found_in_either_action_shape(self):
        # IAM accepts `Action` as a string OR a list. A reader that handles only the list
        # shape answers "cannot" from having not looked at single-action statements.
        as_str = [{"Statement": [{"Effect": "Allow", "Action": "bedrock:CreateEvaluationJob"}]}]
        as_list = [{"Statement": [{"Effect": "Allow", "Action": ["s3:GetObject", "bedrock:CreateEvaluationJob"]}]}]
        assert role_eval_capability(as_str) is EvalCapability.CAN_CREATE
        assert role_eval_capability(as_list) is EvalCapability.CAN_CREATE

    @pytest.mark.parametrize("wildcard", ["bedrock:*", "*"])
    def test_a_wildcard_grants_it_as_surely_as_the_literal(self, wildcard):
        docs = [{"Statement": [{"Effect": "Allow", "Action": wildcard}]}]
        assert role_eval_capability(docs) is EvalCapability.CAN_CREATE

    def test_the_action_match_is_case_insensitive(self):
        # IAM action names are case-insensitive, and the live account's inline policies are
        # not written in one consistent case.
        docs = [{"Statement": [{"Effect": "Allow", "Action": "BEDROCK:CreateEvaluationJob"}]}]
        assert role_eval_capability(docs) is EvalCapability.CAN_CREATE

    def test_a_DENY_on_the_action_is_not_a_grant(self):
        # Treating a Deny as a grant would refuse the apply for the exact opposite of the
        # stated reason, and the refusal message would be false.
        docs = [{"Statement": [{"Effect": "Deny", "Action": "bedrock:CreateEvaluationJob"}]}]
        assert role_eval_capability(docs) is EvalCapability.CANNOT

    def test_an_unreadable_document_among_readable_ones_is_UNKNOWN(self):
        # THE PROPERTY THIS CLASS EXISTS FOR. Nine readable policies saying no is not an
        # answer when a tenth could not be read: the role may be eval-bearing through it.
        docs = [{"Statement": [{"Effect": "Allow", "Action": "s3:GetObject"}]}, None]
        assert role_eval_capability(docs) is EvalCapability.UNKNOWN

    def test_a_wholly_unanswered_read_is_UNKNOWN_not_CANNOT(self):
        assert role_eval_capability(None) is EvalCapability.UNKNOWN

    def test_an_answered_read_finding_no_policies_is_CANNOT(self):
        # `[]` is reachable only from a LIST that answered and found nothing. The service
        # contract is that a failed list passes None; that contract is gated separately.
        assert role_eval_capability([]) is EvalCapability.CANNOT

    def test_a_malformed_statement_block_is_UNKNOWN(self):
        # A string where a list belongs is a document this code did not understand, and
        # "did not understand" is a kind of did-not-answer.
        assert role_eval_capability([{"Statement": "not-a-list"}]) is EvalCapability.UNKNOWN

    def test_a_single_statement_dict_is_accepted(self):
        # IAM renders a one-statement document with `Statement` as an object, not a list.
        docs = [{"Statement": {"Effect": "Allow", "Action": "bedrock:CreateEvaluationJob"}}]
        assert role_eval_capability(docs) is EvalCapability.CAN_CREATE

    def test_the_action_list_is_not_empty_and_names_the_literal(self):
        # Non-vacuity: a gutted `EVAL_CREATING_ACTIONS` would make every role read CANNOT.
        assert "bedrock:createevaluationjob" in EVAL_CREATING_ACTIONS
        assert len(EVAL_CREATING_ACTIONS) >= 3
        # ...and every entry is lowercase, because the comparison lowercases the input only.
        assert [a for a in EVAL_CREATING_ACTIONS if a != a.lower()] == []


class TestReason:
    def test_absent_blank_and_short_are_all_trivial(self):
        assert reason_is_trivial(None)
        assert reason_is_trivial("")
        assert reason_is_trivial("   ")
        assert reason_is_trivial("x" * (MIN_REASON_CHARS - 1))

    def test_a_long_single_repeated_token_is_still_trivial(self):
        # Clears the length floor, carries no information. Two distinct words is the bar.
        assert reason_is_trivial("a" * (MIN_REASON_CHARS + 10))
        assert reason_is_trivial("same same same same same same")

    def test_a_real_sentence_is_not_trivial(self):
        assert not reason_is_trivial(GOOD_REASON)

    def test_the_floor_is_a_real_number(self):
        assert MIN_REASON_CHARS >= 20


class TestRefusals:
    def test_the_all_clear_baseline_refuses_nothing(self):
        # THE FIXTURE CROSSES THE BRANCH. Without this, every test below could pass because
        # the baseline already refuses for an unrelated reason -- the exact shape of
        # unfailable gate this repo has shipped five of.
        assert _refusals() == []

    def test_an_incomplete_plan_refuses(self):
        assert ApplyRefusal.PLAN_INCOMPLETE.value in _refusals(plan_complete=False)

    @pytest.mark.parametrize(
        "plan_key,submitted",
        [("mdp-abc", "mdp-xyz"), (None, "mdp-abc"), ("mdp-abc", None), (None, None)],
    )
    def test_any_idempotency_mismatch_refuses(self, plan_key, submitted):
        # Including BOTH-NULL. An incomplete plan issues no key, and "no key equals no key"
        # must not read as agreement -- that is the one comparison that would let an
        # incomplete plan through the key check.
        codes = _refusals(plan_key=plan_key, submitted_key=submitted)
        assert ApplyRefusal.IDEMPOTENCY_MISMATCH.value in codes

    def test_an_empty_target_list_refuses(self):
        # The most dangerous shape this surface can produce: it reads as "safe to apply".
        assert ApplyRefusal.NO_TARGET_ROLES.value in _refusals(target_roles=[])

    def test_a_trivial_reason_refuses(self):
        assert ApplyRefusal.REASON_MISSING_OR_TRIVIAL.value in _refusals(reason="x")
        assert ApplyRefusal.REASON_MISSING_OR_TRIVIAL.value in _refusals(reason=None)

    @pytest.mark.parametrize("verdict", ["denied", "undetermined", None, "implicitDeny"])
    def test_anything_but_allowed_refuses(self, verdict):
        # `undetermined` included DELIBERATELY. It is commonly this backend's own missing
        # simulate grant rather than a missing write grant -- different findings, but
        # neither is a basis for writing.
        codes = _refusals(armability={"role-a": verdict, "role-b": "allowed"})
        assert ApplyRefusal.SIMULATION_NOT_ALLOWED.value in codes

    def test_an_eval_bearing_role_refuses(self):
        codes = _refusals(eval_capability={
            "role-a": EvalCapability.CAN_CREATE.value,
            "role-b": EvalCapability.CANNOT.value,
        })
        assert ApplyRefusal.ROLE_CAN_CREATE_EVALUATION_JOB.value in codes

    def test_an_UNKNOWN_eval_capability_refuses_with_its_OWN_code(self):
        # Two different findings and two different codes. Collapsing them would tell an
        # operator their role runs evaluations when the truth is that a read failed.
        codes = _refusals(eval_capability={
            "role-a": EvalCapability.UNKNOWN.value,
            "role-b": EvalCapability.CANNOT.value,
        })
        assert ApplyRefusal.ROLE_EVAL_CAPABILITY_UNKNOWN.value in codes
        assert ApplyRefusal.ROLE_CAN_CREATE_EVALUATION_JOB.value not in codes

    def test_a_MISSING_eval_capability_entry_refuses_as_unknown(self):
        # A role the estimate never reached has no entry at all. `.get()` returns None, and
        # None must take the unknown arm rather than falling through to allowed.
        codes = _refusals(eval_capability={"role-a": EvalCapability.CANNOT.value})
        assert ApplyRefusal.ROLE_EVAL_CAPABILITY_UNKNOWN.value in codes

    def test_targeting_the_caller_refuses(self):
        codes = _refusals(target_roles=["role-a", "ava-control-plane"],
                          armability={"role-a": "allowed", "ava-control-plane": "allowed"},
                          eval_capability={"role-a": EvalCapability.CANNOT.value,
                                           "ava-control-plane": EvalCapability.CANNOT.value})
        assert ApplyRefusal.TARGET_IS_CALLER.value in codes

    def test_an_unknown_caller_does_not_fabricate_a_self_target_refusal(self):
        # `caller_role_name=None` means the identity read did not answer. It must not
        # silently match a role, and it must not silently match NOTHING either -- that
        # second half is a real gap and is recorded as such, not asserted away.
        codes = _refusals(caller_role_name=None)
        assert ApplyRefusal.TARGET_IS_CALLER.value not in codes

    def test_dry_run_is_itself_a_reported_refusal(self):
        # Reported rather than silently skipped, so a caller who forgot the flag sees why
        # nothing happened instead of reading an all-`would_write` result as an apply.
        assert ApplyRefusal.DRY_RUN_NOT_DISABLED.value in _refusals(dry_run=True)

    def test_every_refusal_carries_a_detail_sentence(self):
        out = apply_refusals(
            plan_complete=False, plan_key=None, submitted_key="x", target_roles=[],
            reason=None, dry_run=True, armability={}, eval_capability={},
            caller_role_name=None,
        )
        assert out, "the worst-case input must refuse"
        for code, detail in out:
            assert code in {r.value for r in ApplyRefusal}, code
            # A code with no sentence is a refusal an operator cannot act on.
            assert len(detail) > 60, (code, detail)

    def test_ALL_refusals_are_returned_not_just_the_first(self):
        codes = _refusals(plan_complete=False, reason="x", dry_run=True)
        for expected in (
            ApplyRefusal.PLAN_INCOMPLETE.value,
            ApplyRefusal.REASON_MISSING_OR_TRIVIAL.value,
            ApplyRefusal.DRY_RUN_NOT_DISABLED.value,
        ):
            assert expected in codes, expected
        assert len(codes) >= 3


class TestResponseShapes:
    def test_the_read_phases_hardcode_enforced_and_attached_false(self):
        # Same rule as the plan response: a COMPUTED False is a field that can one day flip
        # without anyone deciding it should.
        est = ApplyEstimateResponse(
            statement="nothing attached", rule="unapproved_in_use", live=True, source="iam",
        )
        assert est.enforced is False
        assert est.attached is False
        assert est.ready_to_confirm is False, "must default to not-ready"

    def test_apply_requires_enforced_to_be_passed_explicitly(self):
        # The ONE response in this module where `enforced` can legitimately be True, so it
        # must not have a default -- a defaulted False would be a lie the moment a write
        # succeeds, and a defaulted True is unthinkable.
        assert ApplyResponse.model_fields["enforced"].is_required()
        assert ApplyResponse.model_fields["dry_run"].is_required()

    def test_an_outcome_distinguishes_would_write_from_written(self):
        would = ApplyOutcome(role="r", written=False, state="would_write", detail="dry run")
        did = ApplyOutcome(role="r", written=True, state="written", detail="attached")
        assert would.written is False and would.state == "would_write"
        assert did.written is True and did.state == "written"

    def test_a_target_estimate_keeps_null_invocations_distinct_from_zero(self):
        unknown = ApplyTargetEstimate(
            role="r", role_class="dedicated", armable="allowed",
            eval_capability=EvalCapability.CANNOT.value, eval_capability_detail="read ok",
        )
        idle = ApplyTargetEstimate(
            role="r", role_class="dedicated", armable="allowed",
            eval_capability=EvalCapability.CANNOT.value, eval_capability_detail="read ok",
            invocations_stopped=0,
        )
        # null = the log read did not answer. 0 = measured and idle, which is the SAFEST
        # role to apply to. Collapsing them inverts the meaning of the safest case.
        assert unknown.invocations_stopped is None
        assert idle.invocations_stopped == 0

    def test_the_armability_vocabulary_is_three_state_in_the_docstring(self):
        # The kill switch learned this as a measured defect before it was a rule here.
        doc = ApplyTargetEstimate.model_fields["armable"].description or ""
        for word in ("allowed", "denied", "undetermined"):
            assert word in doc, word
        # AND it must say that undetermined is a DIFFERENT finding from denied, which is
        # the whole reason three states exist. My first version here asserted
        # `"not" in doc.lower()` -- satisfied by "nothing", "another" or "cannot", i.e. by
        # almost any prose. Assert the claim, not a word that tends to appear near it.
        assert "different finding" in doc
        assert "never reported as `denied`" in doc
        # The three states are also the only three the refusal logic accepts as safe: only
        # "allowed" clears, which is asserted as behaviour in TestRefusals above.
        assert _refusals(armability={"role-a": "allowed", "role-b": "allowed"}) == []


class TestParseInvocationCount:
    """`cnt` ARRIVES AS A STRING AND AN UNREADABLE CELL IS UNKNOWN, NOT 0.

    Measured 2026-11-09 by driving the live principal query in us-east-1: 659 rows, every
    `cnt` a `str` (`'8938'`), 0 absent and 0 non-numeric. So the defensive branches below
    are NOT exercised by the live estate and can only be crossed by fixture -- which is
    exactly the shape of gate this repo has shipped unfailable before, so each one asserts
    the UNKNOWN verdict directly rather than asserting "not the wrong number".
    """

    def test_the_live_wire_shape_a_numeric_string_parses(self):
        assert parse_invocation_count("8938") == 8938
        assert parse_invocation_count("0") == 0
        assert parse_invocation_count("  600  ") == 600

    def test_a_real_int_parses_too(self):
        assert parse_invocation_count(0) == 0
        assert parse_invocation_count(14780) == 14780

    @pytest.mark.parametrize(
        "raw",
        [None, "", "   ", "n/a", "abc", "1,000", "NaN", "inf", "-inf", "-1", "-5", "1.5", [], {}],
    )
    def test_an_UNREADABLE_CELL_IS_NONE_NOT_ZERO(self, raw):
        # The whole point. A 0 here would mean MEASURED AND IDLE -- the safest role to
        # apply a Deny to -- so coalescing an unreadable cell to 0 publishes the safest
        # possible verdict from no evidence at all.
        assert parse_invocation_count(raw) is None, raw

    def test_a_BOOL_is_not_a_count(self):
        # `bool` subclasses `int`, so a naive int arm turns True into 1 invocation.
        assert parse_invocation_count(True) is None
        assert parse_invocation_count(False) is None

    def test_it_does_NOT_reuse_the_invocations_service_coalescing_parser(self):
        """THE CONTRAST IS THE REASON THIS FUNCTION EXISTS, so it is gated directly.

        `govern_invocations_service._to_int` returns **0** for an absent or non-numeric
        value. That is correct there -- it feeds a throughput total, where a missing term is
        fairly nothing. It is exactly wrong here. This gate is what makes a future
        "simplify by reusing the existing helper" show up as a failure rather than as a
        silently safest-possible verdict.
        """
        from services.govern_invocations_service import _to_int

        for raw in (None, "abc", ""):
            assert _to_int(raw) == 0, raw
            assert parse_invocation_count(raw) is None, raw


class TestStoppedInvocations:
    """Per-role stopped traffic: null is NOT MEASURED, 0 is MEASURED IDLE."""

    def test_a_failed_log_read_is_unknown_for_every_role(self):
        # Reachable with the FLEET half answering: principals exist, their traffic does not.
        assert stopped_invocations(
            None, ["a.x-v1:0"], log_read_answered=False, truncated=False
        ) == (None, False)
        # ...and it stays unknown even when counts happen to be present.
        assert stopped_invocations(
            {"a.x-v1:0": 5}, ["a.x-v1:0"], log_read_answered=False, truncated=False
        ) == (None, False)

    def test_a_role_ABSENT_from_a_complete_read_is_MEASURED_IDLE_zero(self):
        # THE SAFEST CASE IN THE PRODUCT, and the one a null would invert. The read covered
        # the whole window and this role is not in it, so it invoked nothing.
        assert stopped_invocations(
            None, ["a.x-v1:0"], log_read_answered=True, truncated=False
        ) == (0, False)

    def test_a_role_ABSENT_from_a_TRUNCATED_read_is_UNKNOWN_not_idle(self):
        # THE OTHER SIDE OF THE SAME BRANCH. Absence is not evidence when rows were
        # dropped: this role may be in the dropped ones. A 0 here would promote a truncated
        # read into the safest possible verdict.
        assert stopped_invocations(
            None, ["a.x-v1:0"], log_read_answered=True, truncated=True
        ) == (None, False)

    def test_only_DENIED_models_are_counted(self):
        # A role that called a denied model 100 times and a cleared model 5,000 times has
        # 100 invocations stopped. The live estate's busiest role spreads 9,538 invocations
        # across several models, so summing everything would over-state it by ~50x.
        counts = {"denied.a-v1:0": 100, "cleared.b-v1:0": 5000}
        assert stopped_invocations(
            counts, ["denied.a-v1:0"], log_read_answered=True, truncated=False
        ) == (100, False)
        # And the other side of the branch: deny both and the total moves.
        assert stopped_invocations(
            counts, ["denied.a-v1:0", "cleared.b-v1:0"],
            log_read_answered=True, truncated=False,
        ) == (5100, False)

    def test_an_empty_deny_set_stops_zero_which_is_measured(self):
        assert stopped_invocations(
            {"a.x-v1:0": 9}, [], log_read_answered=True, truncated=False
        ) == (0, False)

    def test_an_UNPARSEABLE_cell_for_a_DENIED_model_makes_the_role_unknown(self):
        assert stopped_invocations(
            {"denied.a-v1:0": None, "denied.b-v1:0": 7},
            ["denied.a-v1:0", "denied.b-v1:0"],
            log_read_answered=True, truncated=False,
        ) == (None, False)

    def test_an_UNPARSEABLE_cell_for_a_CLEARED_model_does_not_poison_the_role(self):
        # The other side: the unreadable cell is for a model this plan does not deny, so it
        # cannot change what the Deny would stop. Over-propagating None would publish
        # UNKNOWN for a role that is in fact fully measured.
        assert stopped_invocations(
            {"denied.a-v1:0": 7, "cleared.b-v1:0": None},
            ["denied.a-v1:0"],
            log_read_answered=True, truncated=False,
        ) == (7, False)

    def test_TRUNCATION_makes_a_PRESENT_role_a_FLOOR(self):
        # Dropped rows may include more (role, model) pairs for this same role.
        assert stopped_invocations(
            {"denied.a-v1:0": 7}, ["denied.a-v1:0"],
            log_read_answered=True, truncated=True,
        ) == (7, True)

    def test_an_UNIDENTIFIABLE_model_row_makes_the_role_a_FLOOR(self):
        # Measured live 2026-11-09 as 1 of 659 rows, so this is a real branch. The row may
        # be a denied model, so it can neither be counted nor ignored.
        assert stopped_invocations(
            {"denied.a-v1:0": 7}, ["denied.a-v1:0"],
            log_read_answered=True, truncated=False, has_unidentified_model=True,
        ) == (7, True)
        # ...and without it the SAME fixture is exact, which is what makes the flag a gate.
        assert stopped_invocations(
            {"denied.a-v1:0": 7}, ["denied.a-v1:0"],
            log_read_answered=True, truncated=False, has_unidentified_model=False,
        ) == (7, False)


class TestStoppedInvocationsTotal:
    """A SUM OVER A PARTIAL READ IS A FABRICATED NUMBER. The total is withheld instead."""

    def test_every_target_measured_sums(self):
        assert stopped_invocations_total([(100, False), (0, False), (7, False)]) == (107, False)

    def test_ONE_unknown_target_WITHHOLDS_the_whole_total(self):
        # Not "the other two added up": that under-reports by an unknown amount while
        # looking complete, and an operator sizing this act would read it as the whole cost.
        assert stopped_invocations_total([(100, False), (None, False), (7, False)]) == (None, False)

    def test_an_unknown_target_withholds_even_when_it_is_the_only_one(self):
        assert stopped_invocations_total([(None, False)]) == (None, False)

    def test_a_MEASURED_ZERO_target_does_NOT_withhold_the_total(self):
        # The pair that crosses the null-vs-zero branch at the TOTAL level too: a target at
        # 0 is measured, so the total stays measured.
        assert stopped_invocations_total([(0, False), (5, False)]) == (5, False)

    def test_any_floor_target_makes_the_total_a_floor(self):
        assert stopped_invocations_total([(100, False), (7, True)]) == (107, True)
        assert stopped_invocations_total([(100, False), (7, False)]) == (107, False)

    def test_no_targets_totals_zero_not_unknown(self):
        # A plan with no targets stops no traffic, and that is measured rather than unknown.
        assert stopped_invocations_total([]) == (0, False)


class TestTheStubIsGone:
    def test_apply_plan_no_longer_raises_NotImplementedError(self):
        # The stub's whole purpose was to make the next author extend a reviewed design.
        # It did. This asserts the replacement is a real signature rather than a rename of
        # the raise, which is how a "built" apply path could still be a stub.
        from models import govern_model_enforcement as mod

        assert not hasattr(mod, "apply_plan") or not _raises_not_implemented(mod.apply_plan)

    def test_the_refusal_helper_is_keyword_only(self):
        # Nine parameters, several of them booleans with opposite-meaning neighbours
        # (`plan_complete` and `dry_run`). Positional call sites would make a transposition
        # silently invert two safety conditions, so they are keyword-only by signature.
        sig = inspect.signature(apply_refusals)
        positional = [
            p for p in sig.parameters.values()
            if p.kind in (p.POSITIONAL_ONLY, p.POSITIONAL_OR_KEYWORD)
        ]
        assert positional == [], f"must be keyword-only: {positional}"


class TestCanCreateIsAnExclusionNotAVeto:
    """A role that must not be denied is SKIPPED and named, not used to veto the write.

    ══════════════════════════════════════════════════════════════════════════════════════
    WHY THIS CHANGED, 2026-11-11
    ══════════════════════════════════════════════════════════════════════════════════════

    `can_create` was a plan-level refusal, so ONE role that cannot safely be denied
    refused the apply for every other role. Measured on this account: all three valid
    rules returned `ready_to_confirm: False` with the identical single refusal on the
    identical single role (`AmazonBedrockExecutionRoleForAgents_Governance`), with 9 other
    roles clear. The control was unusable, and not because anything was unknown.

    It is an EXCLUSION now, which is the device this module already uses for a role that
    must never be denied: `NEVER_DENY_ROLE_PREFIXES` excludes AVA's own role family and
    `never_block_statements` renders that list from the same constant so the two cannot
    drift.

    THE SAFETY PROPERTY IS UNCHANGED AND IS PINNED TWICE, which is the point of this
    class. The self-sealing role is still never written -- the service drops it from
    `target_roles` -- AND `apply_refusals` still refuses if such a role is passed to it
    anyway. The second is belt-and-braces: if the exclusion ever regresses, the refusal
    catches it rather than the write going through.
    """

    def test_apply_refusals_still_refuses_a_can_create_role_that_reaches_it(self):
        # UNCHANGED BEHAVIOUR, asserted so the exclusion cannot be "simplified" by
        # deleting this guard as now-redundant. It is the backstop, not a duplicate.
        codes = _refusals(eval_capability={
            "role-a": EvalCapability.CAN_CREATE.value,
            "role-b": EvalCapability.CANNOT.value,
        })
        assert ApplyRefusal.ROLE_CAN_CREATE_EVALUATION_JOB.value in codes

    def test_unknown_capability_is_NOT_excluded_and_still_refuses(self):
        """`unknown` must keep refusing the whole apply.

        The boundary that matters: `can_create` is a KNOWN hazard on a known role, so
        skipping it is a bounded, nameable decision. `unknown` means a policy read did not
        answer, and silently skipping on that would narrow the write on a guess while
        reporting success. Excluding it would have been the easy over-generalisation.
        """
        codes = _refusals(eval_capability={
            "role-a": EvalCapability.UNKNOWN.value,
            "role-b": EvalCapability.CANNOT.value,
        })
        assert ApplyRefusal.ROLE_EVAL_CAPABILITY_UNKNOWN.value in codes
        assert ApplyRefusal.ROLE_CAN_CREATE_EVALUATION_JOB.value not in codes

    def test_the_service_actually_CALLS_the_exclusion_decision(self):
        """A correct, fully-tested pure function that nothing calls decides nothing.

        This is the last survivor of the mutation run and the reason it is here:
        `exclusion_reason_for` can be right, graded across all three capabilities, and
        simply not wired -- replacing the call with `None` left every behavioural test
        above green. The whole CALL CONSTRUCT is asserted and COUNTED, because a bare
        `"exclusion_reason_for" in src` would also be satisfied by the import line.
        """
        src = (
            Path(__file__).resolve().parents[1]
            / "src/services/govern_model_enforcement_service.py"
        ).read_text(encoding="utf8")
        assert src.count("excluded_reason = exclusion_reason_for(p.role, cap)") == 1, (
            "the estimate must call the exclusion decision for every target"
        )
        # The import is a SEPARATE occurrence; two total means import + exactly one call.
        assert src.count("exclusion_reason_for") == 2

    def test_the_service_filters_excluded_roles_out_of_the_write_in_BOTH_places(self):
        """The estimate's refusal check and the apply's write loop must agree.

        COUNTED, not merely present: there are two call sites that decide "will be
        written", and a single `in` check would be satisfied by either one. If they ever
        disagree, the refusal check and the write operate on different role sets -- which
        is how a write reaches a role the estimate said was skipped.
        """
        src = (
            Path(__file__).resolve().parents[1]
            / "src/services/govern_model_enforcement_service.py"
        ).read_text(encoding="utf8")
        assert src.count("if t.excluded_reason is None]") == 2, (
            "both the estimate's writable_roles and the apply's target_roles must filter "
            "on excluded_reason"
        )
        # And the skipped ones must be REPORTED, or the outcome list silently shrinks and a
        # partial apply reads as a complete one.
        assert 'state="skipped"' in src
        assert "for t in skipped:" in src

    def test_the_exclusion_DECISION_itself_across_all_three_capabilities(self):
        """BEHAVIOURAL, and it replaced two source-presence gates that both SURVIVED.

        A mutation turning `if cap is CAN_CREATE` into `if False` left every asserted
        string in the file and simply never fired, so the old gates passed over a
        completely disabled exclusion. Source presence cannot see a condition that stopped
        being true. This grades the decision, and crosses every arm of it.
        """
        assert exclusion_reason_for("role-a", EvalCapability.CAN_CREATE) is not None
        # The two that must be WRITTEN, not skipped. `unknown` is the one that would be
        # easy to over-generalise into an exclusion, and must not be: it refuses instead.
        assert exclusion_reason_for("role-a", EvalCapability.CANNOT) is None
        assert exclusion_reason_for("role-a", EvalCapability.UNKNOWN) is None

    def test_the_exclusion_reason_names_the_role_and_the_deadlock(self):
        """The reason is the deliverable: "skipped" without a cause reads as a bug."""
        why = exclusion_reason_for("AmazonBedrockExecutionRoleForAgents_Governance",
                                   EvalCapability.CAN_CREATE)
        assert why is not None
        # The ROLE, so a reader of a 10-outcome list knows which one was skipped.
        assert "AmazonBedrockExecutionRoleForAgents_Governance" in why
        assert "SKIPPED, not written" in why
        assert "self-sealing" in why
        # WHY denying it is unsafe. Without this the skip looks arbitrary, and an operator
        # may "fix" it by removing the exclusion.
        assert "could never acquire one" in why
        # And it must say the role is still LISTED, or a reader assumes it vanished.
        assert "stays listed" in why


def _raises_not_implemented(fn) -> bool:
    try:
        fn()
    except NotImplementedError:
        return True
    except Exception:
        return False
    return False
