"""THE SERVICE NEVER CALLS put_role_policy WHEN ANYTHING REFUSES.

══════════════════════════════════════════════════════════════════════════════════════════
WHY THIS FILE EXISTS, and it is a lesson this repo already wrote down
══════════════════════════════════════════════════════════════════════════════════════════

`tests/test_govern_model_enforcement_apply.py` proves the PURE refusal logic: 22 mutations,
22 killed. That told me nothing about the service that calls it. Mutation on the service
found three survivors, each a path to a real IAM write:

    `if refusals:` -> `if False:`              the write ran despite every refusal
    `_only_dry_run` loosened to `in`           `would_write` reported while blocked
    a failed LIST returning `[]` not `None`    an unreadable role read as "no policies",
                                               i.e. as safe to deny

All three survived because NOTHING TESTED THE SERVICE. CLAUDE.md's own words: "coverage of
a helper says nothing about its caller" — two service methods had zero coverage while their
pure function had full. Same shape, and this time the caller is the thing that writes.

── THE ONE ASSERTION THAT MATTERS ──────────────────────────────────────────────────────────
`put_role_policy` is recorded by a stub and asserted EMPTY on every refusing path. Asserting
the response shape is not enough: a response saying `enforced: False` while the write
already happened is the exact failure these tests exist to catch, and the response is
computed after the call.
"""

from __future__ import annotations

from typing import List, Optional

import pytest
from botocore.exceptions import ClientError

from models.govern_model_enforcement import (
    MODEL_DENY_POLICY_NAME,
    AffectedPrincipal,
    ApplyRefusal,
    DeniedModel,
    ModelDenyPlanResponse,
)
from services import govern_model_enforcement_service as svc_mod
from services.govern_model_enforcement_service import GovernModelEnforcementService

GOOD_REASON = "denying three unapproved models that are serving production traffic"
KEY = "mdp-deadbeefdeadbeefdeadbeefdeadbeef"

#: A policy document that does NOT grant CreateEvaluationJob, so the role is deny-safe.
SAFE_DOC = {"Statement": [{"Effect": "Allow", "Action": "s3:GetObject"}]}
#: The deadlock: this role runs evaluations.
EVAL_DOC = {"Statement": [{"Effect": "Allow", "Action": "bedrock:CreateEvaluationJob"}]}


class FakeIam:
    """Records every write. Reads are configurable per test.

    `put_role_policy` appends rather than no-ops so an unwanted call is VISIBLE as data
    rather than inferred from a response field computed after it.
    """

    def __init__(self, doc=SAFE_DOC, list_raises=False, get_raises=False, put_raises=False,
                 doc_by_role=None):
        self.writes: List[dict] = []
        self._doc = doc
        #: PER-ROLE policy documents, for a fixture that must MIX capabilities. Added
        #: 2026-11-11: `can_create` became a per-role exclusion rather than a plan-level
        #: veto, and a single-doc fake cannot express "one hazardous role among several"
        #: — which is precisely the case the exclusion exists for. Two mutations survived
        #: for want of this fixture.
        self._doc_by_role = doc_by_role or {}
        self._list_raises = list_raises
        self._get_raises = get_raises
        self._put_raises = put_raises

    def _err(self, op):
        return ClientError({"Error": {"Code": "AccessDenied", "Message": "no"}}, op)

    def list_attached_role_policies(self, **_):
        if self._list_raises:
            raise self._err("ListAttachedRolePolicies")
        return {"AttachedPolicies": []}

    def list_role_policies(self, **_):
        if self._list_raises:
            raise self._err("ListRolePolicies")
        return {"PolicyNames": ["inline-one"]}

    def get_role_policy(self, **kwargs):
        if self._get_raises:
            raise self._err("GetRolePolicy")
        role = kwargs.get("RoleName")
        return {"PolicyDocument": self._doc_by_role.get(role, self._doc)}

    def simulate_principal_policy(self, **_):
        return {"EvaluationResults": [{"EvalDecision": "allowed"}]}

    def put_role_policy(self, **kwargs):
        if self._put_raises:
            raise self._err("PutRolePolicy")
        self.writes.append(kwargs)
        return {}


class FakeSts:
    def __init__(self, arn="arn:aws:iam::123456789012:role/ava-control-plane"):
        self._arn = arn

    def get_caller_identity(self):
        return {"Arn": self._arn} if self._arn else {}


def _plan(
    *, complete=True, key=KEY, roles=("target-role",), traffic=None
) -> ModelDenyPlanResponse:
    """A hand-built plan. `traffic` maps a role to `(invocations, is_floor)`.

    A role ABSENT from `traffic` gets `invocations=None` -- NOT MEASURED -- which is the
    right default for a plan that never ran a log read, and is what every pre-existing test
    in this file relies on.
    """
    traffic = traffic or {}
    return ModelDenyPlanResponse(
        statement="nothing is enforced",
        rule="unapproved_in_use",
        rule_describe="d",
        selection_describe="s",
        models_denied=[
            DeniedModel(
                model_id="anthropic.claude-3-haiku-20240307-v1:0",
                selected_by="rule",
                reason="no approval on record",
            )
        ],
        affected_principals=[
            AffectedPrincipal(
                role=r, role_class="dedicated", in_plan=True, within_write_grant=True,
                discovered_via="invocation-log", models=["anthropic.claude-3-haiku-20240307-v1:0"],
                invocations=traffic.get(r, (None, False))[0],
                invocations_floor=traffic.get(r, (None, False))[1],
            )
            for r in roles
        ],
        retirements_measured=True,
        models_measured=True,
        principals_measured=True,
        principal_completeness="floor",
        principal_discovery_method="invocation-log + fleet",
        policy_document_note="n",
        scope_note="single region",
        plan_complete=complete,
        idempotency_key=key if complete else None,
        live=True,
        source="test",
        method="stubbed for the service tests",
    )


@pytest.fixture
def wired(monkeypatch):
    """Returns `(service, iam)` with the plan stubbed and both AWS clients faked.

    `build_plan` is stubbed rather than driven: this file is about what `apply` DOES with a
    plan, and composing a real one would make every assertion here depend on the 110 gates
    that already cover the plan.
    """
    def _make(iam=None, plan=None, sts_arn="arn:aws:iam::123456789012:role/ava-control-plane"):
        iam = iam or FakeIam()
        sts = FakeSts(sts_arn)
        monkeypatch.setattr(
            svc_mod.aws_clients, "client",
            lambda name, region=None, *a, **k: iam if name == "iam" else sts,
        )
        svc = GovernModelEnforcementService(region="us-east-1")
        monkeypatch.setattr(svc, "build_plan", lambda rule, onboarding: plan or _plan())
        return svc, iam
    return _make


# ════════════════════════════ the write never happens under refusal ════════════════════════


class TestNoWriteWhenRefused:
    def test_the_default_call_writes_NOTHING(self, wired):
        # `dry_run` is not passed at all, which is the shape a forgetful caller produces.
        svc, iam = wired()
        out = svc.apply("unapproved_in_use", None, idempotency_key=KEY, reason=GOOD_REASON)
        assert iam.writes == [], "the default call must not write"
        assert out.dry_run is True
        assert out.enforced is False
        assert out.refusals == [ApplyRefusal.DRY_RUN_NOT_DISABLED.value]
        # ...and it says it WOULD have worked, because nothing else refused.
        assert [o.state for o in out.outcomes] == ["would_write"]

    def test_a_stale_idempotency_key_writes_NOTHING(self, wired):
        svc, iam = wired()
        out = svc.apply(
            "unapproved_in_use", None,
            idempotency_key="mdp-stale", reason=GOOD_REASON, dry_run=False,
        )
        assert iam.writes == []
        assert ApplyRefusal.IDEMPOTENCY_MISMATCH.value in out.refusals
        assert out.enforced is False
        # NOT `would_write`: something other than dry_run refused, so the caller must not
        # read this as "ready".
        assert [o.state for o in out.outcomes] == ["refused"]

    def test_a_DRY_RUN_that_also_has_another_refusal_says_refused_not_would_write(self, wired):
        """THE CASE MUTATION FOUND UNCOVERED, and it is the one that misleads.

        Every other test here has either `dry_run=True` and nothing else wrong, or
        `dry_run=False` and one thing wrong. Loosening `_only_dry_run` from `==` to `in`
        survived all of them: with `dry_run=False` the dry-run code is absent from the list
        so both forms agree, and with only dry_run refusing they also agree.

        The combination is where they differ, and it is the dangerous reading: a dry run
        against an eval-bearing role reporting `would_write` tells an operator the act is
        ready when applying it would permanently deadlock a model. `would_write` must mean
        "dry_run is the ONLY thing standing between this and a write".
        """
        # RE-FIXTURED 2026-11-11, keeping the property and changing the companion refusal.
        # It used `doc=EVAL_DOC`, which is now an EXCLUSION rather than a refusal — the
        # role would be reported `skipped`, so the fixture no longer produces the
        # "dry run PLUS another refusal on a writable role" combination this test is about.
        # `list_raises` does: the capability read fails, so the role is UNKNOWN, which
        # still refuses and is NOT excluded.
        svc, iam = wired(iam=FakeIam(list_raises=True))
        out = svc.apply(
            "unapproved_in_use", None,
            idempotency_key=KEY, reason=GOOD_REASON, dry_run=True,
        )
        assert iam.writes == []
        assert ApplyRefusal.DRY_RUN_NOT_DISABLED.value in out.refusals
        assert ApplyRefusal.ROLE_EVAL_CAPABILITY_UNKNOWN.value in out.refusals
        assert [o.state for o in out.outcomes] == ["refused"], (
            "a dry run with another refusal must NOT claim it would have written"
        )
        assert all("Would attach" not in o.detail for o in out.outcomes)

    def test_a_trivial_reason_writes_NOTHING(self, wired):
        svc, iam = wired()
        out = svc.apply("unapproved_in_use", None, idempotency_key=KEY, reason="x", dry_run=False)
        assert iam.writes == []
        assert ApplyRefusal.REASON_MISSING_OR_TRIVIAL.value in out.refusals

    def test_an_incomplete_plan_writes_NOTHING(self, wired):
        svc, iam = wired(plan=_plan(complete=False))
        out = svc.apply("unapproved_in_use", None, idempotency_key=KEY, reason=GOOD_REASON, dry_run=False)
        assert iam.writes == []
        assert ApplyRefusal.PLAN_INCOMPLETE.value in out.refusals

    def test_an_EVAL_BEARING_role_writes_NOTHING(self, wired):
        # THE SELF-SEALING DEADLOCK. The role is simulated `allowed` and the key matches, so
        # this refuses on the policy READ alone -- which is the half a name list could not do.
        #
        # RE-POINTED 2026-11-11. `can_create` became a per-role EXCLUSION rather than a
        # plan-level veto (one such role was refusing the write for nine clear ones). In
        # THIS fixture the eval-bearing role is the ONLY target, so excluding it empties
        # the target set and `NO_TARGET_ROLES` refuses instead. The property this test
        # exists for is unchanged and is still the first assertion: NOTHING IS WRITTEN.
        svc, iam = wired(iam=FakeIam(doc=EVAL_DOC))
        out = svc.apply("unapproved_in_use", None, idempotency_key=KEY, reason=GOOD_REASON, dry_run=False)
        assert iam.writes == []
        assert ApplyRefusal.NO_TARGET_ROLES.value in out.refusals
        # An all-excluded apply must NOT report success. This is the case the exclusion
        # could most easily have turned into a silent no-op that claims `enforced`.
        assert out.enforced is False
        assert out.roles_written == 0
        # And the skipped role is still reported, with its reason, rather than vanishing.
        assert [o.state for o in out.outcomes] == ["skipped"]
        assert "self-sealing" in out.outcomes[0].detail

    def test_an_eval_bearing_role_is_SKIPPED_while_its_peers_are_WRITTEN(self, wired):
        """THE ACTUAL POINT OF THE EXCLUSION, and the test the mutation run demanded.

        Two targets, one eval-bearing and one clear. Before 2026-11-11 the eval-bearing
        one vetoed both; now it is skipped by name and the clear one is written. Measured
        on the live account, that was the difference between 0 roles enforced and 9.

        The fixture CROSSES the boundary: a single-role fixture (either kind) cannot show
        that the exclusion is per-role rather than global, which is exactly what the two
        surviving mutations exploited.
        """
        svc, iam = wired(
            plan=_plan(roles=("role-eval", "role-clear")),
            iam=FakeIam(doc_by_role={"role-eval": EVAL_DOC, "role-clear": SAFE_DOC}),
        )
        out = svc.apply(
            "unapproved_in_use", None,
            idempotency_key=KEY, reason=GOOD_REASON, dry_run=False,
        )
        # The clear role WAS written, and the eval-bearing one was not. Asserted on the
        # recorded CALLS rather than on a response field, because the response is computed
        # after the write and a bug in that arithmetic would hide an unwanted call.
        assert [w["RoleName"] for w in iam.writes] == ["role-clear"]
        assert out.roles_written == 1
        assert out.enforced is True
        states = {o.role: o.state for o in out.outcomes}
        assert states == {"role-eval": "skipped", "role-clear": "written"}
        # Every target in the plan is still accounted for in the outcomes.
        assert len(out.outcomes) == 2
        # No refusal: one hazardous role must no longer speak for the others.
        assert ApplyRefusal.ROLE_CAN_CREATE_EVALUATION_JOB.value not in out.refusals
        assert out.refusals == []

    def test_an_UNREADABLE_role_writes_NOTHING(self, wired):
        # A failed LIST must read as UNKNOWN, never as "no policies". This is the mutation
        # that survived with no service test: `return []` instead of `return None`.
        svc, iam = wired(iam=FakeIam(list_raises=True))
        out = svc.apply("unapproved_in_use", None, idempotency_key=KEY, reason=GOOD_REASON, dry_run=False)
        assert iam.writes == []
        assert ApplyRefusal.ROLE_EVAL_CAPABILITY_UNKNOWN.value in out.refusals

    def test_a_role_with_ONE_unreadable_document_writes_NOTHING(self, wired):
        # The list answered; a GET failed. Nine readable policies saying no is not an answer.
        svc, iam = wired(iam=FakeIam(get_raises=True))
        out = svc.apply("unapproved_in_use", None, idempotency_key=KEY, reason=GOOD_REASON, dry_run=False)
        assert iam.writes == []
        assert ApplyRefusal.ROLE_EVAL_CAPABILITY_UNKNOWN.value in out.refusals

    def test_targeting_the_backends_OWN_role_writes_NOTHING(self, wired):
        svc, iam = wired(plan=_plan(roles=("ava-control-plane",)))
        out = svc.apply("unapproved_in_use", None, idempotency_key=KEY, reason=GOOD_REASON, dry_run=False)
        assert iam.writes == []
        assert ApplyRefusal.TARGET_IS_CALLER.value in out.refusals

    def test_an_unresolvable_caller_identity_writes_NOTHING(self, wired):
        # No caller ARN => no account id => no concrete resource ARN to simulate against,
        # so armability is UNDETERMINED, which refuses. It must NOT fall through to allowed.
        svc, iam = wired(sts_arn=None)
        out = svc.apply("unapproved_in_use", None, idempotency_key=KEY, reason=GOOD_REASON, dry_run=False)
        assert iam.writes == []
        assert ApplyRefusal.SIMULATION_NOT_ALLOWED.value in out.refusals


# ════════════════════════════════ and when nothing refuses ═════════════════════════════════


class TestTheWriteWhenClear:
    def test_an_all_clear_apply_writes_exactly_one_policy_per_role(self, wired):
        svc, iam = wired(plan=_plan(roles=("role-a", "role-b")))
        out = svc.apply("unapproved_in_use", None, idempotency_key=KEY, reason=GOOD_REASON, dry_run=False)
        assert out.refusals == []
        assert len(iam.writes) == 2
        assert {w["RoleName"] for w in iam.writes} == {"role-a", "role-b"}
        # The policy NAME is the one the idempotency key hashed, so a retry is idempotent.
        assert {w["PolicyName"] for w in iam.writes} == {MODEL_DENY_POLICY_NAME}
        assert out.enforced is True
        assert out.roles_written == 2 and out.roles_failed == 0
        assert out.dry_run is False

    def test_the_written_document_denies_the_planned_model(self, wired):
        import json
        svc, iam = wired()
        svc.apply("unapproved_in_use", None, idempotency_key=KEY, reason=GOOD_REASON, dry_run=False)
        doc = json.loads(iam.writes[0]["PolicyDocument"])
        rendered = json.dumps(doc)
        assert "claude-3-haiku" in rendered, "the planned model must be in the document"
        assert '"Effect": "Deny"' in rendered or doc["Statement"][0]["Effect"] == "Deny"

    def test_a_PARTIAL_failure_is_reported_and_NOT_rolled_back(self, wired):
        # Design 5: best-effort per limb. An automatic un-write would issue MORE writes into
        # an identity layer whose state is already uncertain.
        svc, iam = wired(iam=FakeIam(put_raises=True), plan=_plan(roles=("role-a", "role-b")))
        out = svc.apply("unapproved_in_use", None, idempotency_key=KEY, reason=GOOD_REASON, dry_run=False)
        assert iam.writes == []            # both raised
        assert out.roles_failed == 2 and out.roles_written == 0
        assert out.enforced is False, "no successful write means not enforced"
        assert all(o.state == "failed" for o in out.outcomes)
        # The rollback instruction travels with the failure, because the operator has to
        # assume earlier roles may already carry the Deny.
        assert any("DeleteRolePolicy" in o.detail for o in out.outcomes)

    def test_enforced_is_FALSE_when_every_write_failed(self, wired):
        svc, _ = wired(iam=FakeIam(put_raises=True))
        out = svc.apply("unapproved_in_use", None, idempotency_key=KEY, reason=GOOD_REASON, dry_run=False)
        assert out.enforced is False


# ═════════════════════════════════════ the estimate ════════════════════════════════════════


class TestEstimate:
    def test_the_estimate_writes_NOTHING_ever(self, wired):
        svc, iam = wired()
        svc.estimate_apply("unapproved_in_use", None)
        assert iam.writes == []

    def test_the_estimate_is_ready_when_the_plan_is_clear(self, wired):
        svc, _ = wired()
        est = svc.estimate_apply("unapproved_in_use", None)
        assert est.enforced is False and est.attached is False
        assert est.ready_to_confirm is True
        assert est.refusals == []
        assert [t.armable for t in est.targets] == ["allowed"]
        assert [t.eval_capability for t in est.targets] == ["cannot"]

    def test_the_estimate_is_NOT_ready_when_EVERY_role_is_eval_bearing(self, wired):
        """An all-excluded estimate must not read as ready.

        RE-POINTED 2026-11-11. `can_create` is a per-role exclusion now, so the single
        eval-bearing role in this fixture is skipped rather than vetoing — which empties
        the target set, and `NO_TARGET_ROLES` is what must then refuse. The property under
        test is unchanged and is the first assertion: NOT ready.

        This is the failure mode the exclusion could most easily have introduced: an apply
        with every target skipped, reporting ready and then writing nothing while claiming
        success.
        """
        svc, _ = wired(iam=FakeIam(doc=EVAL_DOC))
        est = svc.estimate_apply("unapproved_in_use", None)
        assert est.ready_to_confirm is False
        assert ApplyRefusal.NO_TARGET_ROLES.value in est.refusals
        # The role is still LISTED with its reason, so the reviewer sees why it is empty.
        assert len(est.targets) == 1
        assert est.targets[0].excluded_reason is not None

    def test_the_estimate_IS_ready_when_only_SOME_roles_are_eval_bearing(self, wired):
        """The other side of the boundary, and the whole reason for the change.

        Without this, the test above is satisfied by an exclusion that never lets anything
        through. Measured on the live account: 9 roles clear, 1 eval-bearing — previously
        `ready_to_confirm: False` for all ten, now ready with one skipped.
        """
        svc, _ = wired(
            plan=_plan(roles=("role-eval", "role-clear")),
            iam=FakeIam(doc_by_role={"role-eval": EVAL_DOC, "role-clear": SAFE_DOC}),
        )
        est = svc.estimate_apply("unapproved_in_use", None)
        assert est.ready_to_confirm is True
        assert est.refusals == []
        by_role = {t.role: t for t in est.targets}
        assert by_role["role-eval"].excluded_reason is not None
        assert by_role["role-clear"].excluded_reason is None

    def test_the_estimate_does_not_report_reason_or_dry_run_as_blockers(self, wired):
        # They are things a CONFIRM supplies. Listing them here would tell a reviewer the
        # act is blocked by inputs they have not been asked for yet.
        svc, _ = wired()
        est = svc.estimate_apply("unapproved_in_use", None)
        assert ApplyRefusal.REASON_MISSING_OR_TRIVIAL.value not in est.refusals
        assert ApplyRefusal.DRY_RUN_NOT_DISABLED.value not in est.refusals

    def test_an_UNMEASURED_target_withholds_the_total_and_the_note_says_so(self, wired):
        # The hand-built plan carries no traffic, so this target is NOT MEASURED. The field
        # alone cannot say which kind of null it is, so the note must.
        svc, _ = wired()
        est = svc.estimate_apply("unapproved_in_use", None)
        assert all(t.invocations_stopped is None for t in est.targets)
        assert est.invocations_stopped_total is None
        assert est.invocations_stopped_total_is_floor is False
        note = est.note or ""
        assert "withheld" in note.lower(), note
        assert "1 of 1 target(s) could not be measured" in note, note

    def test_the_total_is_MEASURED_when_every_target_is(self, wired):
        svc, _ = wired(plan=_plan(
            roles=("role-a", "role-b"), traffic={"role-a": (100, False), "role-b": (7, False)}
        ))
        est = svc.estimate_apply("unapproved_in_use", None)
        assert [t.invocations_stopped for t in est.targets] == [100, 7]
        assert est.invocations_stopped_total == 107
        assert est.invocations_stopped_total_is_floor is False
        assert "107 invocation(s)" in (est.note or "")
        assert "MEASURED" in (est.note or "")

    def test_a_MEASURED_ZERO_target_is_kept_and_does_NOT_withhold_the_total(self, wired):
        # 0 = measured and idle, the safest role to apply to. It must stay a 0 on the wire
        # and it must not be mistaken for the unmeasured case above.
        svc, _ = wired(plan=_plan(
            roles=("role-a", "role-b"), traffic={"role-a": (0, False), "role-b": (5, False)}
        ))
        est = svc.estimate_apply("unapproved_in_use", None)
        assert [t.invocations_stopped for t in est.targets] == [0, 5]
        assert est.invocations_stopped_total == 5
        assert "withheld" not in (est.note or "").lower()

    def test_ONE_unmeasured_target_among_measured_ones_WITHHOLDS_the_total(self, wired):
        """THE MUTATION THAT MATTERS MOST ON THIS SURFACE.

        Summing the two that answered would publish 107 as the blast radius of an act whose
        real cost is 107 PLUS whatever the third role does. It under-reports by an unknown
        amount while looking like a complete figure.
        """
        svc, _ = wired(plan=_plan(
            roles=("role-a", "role-b", "role-c"),
            traffic={"role-a": (100, False), "role-b": (7, False)},
        ))
        est = svc.estimate_apply("unapproved_in_use", None)
        assert [t.invocations_stopped for t in est.targets] == [100, 7, None]
        assert est.invocations_stopped_total is None, "a partial sum is a fabricated number"
        assert est.invocations_stopped_total != 107
        assert "1 of 3 target(s) could not be measured" in (est.note or "")

    def test_a_FLOOR_target_makes_the_total_a_FLOOR_and_the_note_says_at_least(self, wired):
        svc, _ = wired(plan=_plan(
            roles=("role-a", "role-b"), traffic={"role-a": (100, True), "role-b": (7, False)}
        ))
        est = svc.estimate_apply("unapproved_in_use", None)
        assert [t.invocations_stopped_is_floor for t in est.targets] == [True, False]
        assert est.invocations_stopped_total == 107
        assert est.invocations_stopped_total_is_floor is True, "a floor target floors the total"
        note = est.note or ""
        assert "FLOOR" in note, note
        assert "at least 107" in note, note

    def test_the_note_no_longer_claims_the_count_is_NOT_RETAINED(self, wired):
        """THE CORRECTION, GATED AT THE RENDERED STRING.

        The note used to read "the plan's log read does not retain its per-role count ...
        The stopped-traffic estimate is not implemented". Both halves became false the
        moment the count was retained. This asserts over the RESPONSE rather than the
        source, because the source legitimately quotes the superseded sentence -- a
        correction that does not say what it supersedes gets re-introduced, and the
        order-of-appearance gate below is what covers the source copy.
        """
        for plan in (_plan(), _plan(traffic={"target-role": (5, False)})):
            svc, _ = wired(plan=plan)
            note = svc.estimate_apply("unapproved_in_use", None).note or ""
            assert "not retain" not in note, note
            assert "does not retain" not in note, note
            assert "not implemented" not in note, note

    def test_the_superseded_claim_is_QUOTED_AFTER_its_correction_in_the_source(self):
        """A stale claim in a COMMENT cannot be gated by absence -- the fix must quote it.

        So the gate is ORDER: the supersession marker must appear BEFORE the sentence it
        supersedes. That goes red if someone deletes the marker and leaves the old prose,
        or re-asserts the old prose above it as current fact. `codeOnly`-style comment
        stripping is the wrong tool here for the reason CLAUDE.md records: it would delete
        the claim and the correction alike, and the gate could never fail.
        """
        import inspect

        src = inspect.getsource(svc_mod)
        stale = "retain it, and re-reading would fire a second"
        marker = "SUPERSEDED 2026-11-09"
        assert stale in src, "the correction must quote the claim it replaces"
        assert marker in src
        assert src.index(marker) < src.index(stale), (
            "the superseded claim appears before any supersession marker, so a reader "
            "meets it as current fact"
        )

    def test_the_estimate_source_states_that_no_second_query_was_added(self, wired):
        # The constraint the whole mechanism was shaped by. Published on the response, so a
        # reviewer reading the estimate can see the traffic number was not separately paid
        # for.
        svc, _ = wired()
        est = svc.estimate_apply("unapproved_in_use", None)
        assert "no additional query" in est.source
