"""The SCP apply arm: what it refuses, and the guarantee that it refuses before it reaches AWS.

WHY THIS FILE EXISTS SEPARATELY FROM `test_govern_model_scp_plan.py`. The plan file tests a
pure document builder and a pure topology verdict. This one tests a method that can issue
`organizations:CreatePolicy` / `UpdatePolicy` / `AttachPolicy`, and the property that matters
most is NEGATIVE: that on every refusal path no Organizations client is ever constructed.
That is a different kind of assertion -- about what did NOT happen -- and mixing it in with
document-size arithmetic would bury it.

WHAT CANNOT BE TESTED HERE, STATED SO THE GREEN IS NOT OVERSOLD. This arm's write has never
run against AWS and cannot on this account: measured 2026-11-14 by driving
`GET /govern/enforcement/model-scp-plan`, `can_take_effect: false` with three independent
blockers (`is_management_account: true`, `account_count: 1`, `ou_count: 0`, `measured: true`,
`read_errors: []`). So the write branch is exercised here against a STUB client. A stub proves
the branch is reachable, calls the verbs in the right order, and reports partial state -- it
proves nothing about whether AWS accepts the document. `write_proven` stays False for exactly
that reason, and there is a test below asserting it stays False even on a stubbed success,
because "a 200 came back" is not the same claim as "the mechanism is proven".
"""

from __future__ import annotations

import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "src"))

from models.govern_model_enforcement import (  # noqa: E402
    SCP_APPLY_REFUSED_STATEMENT,
    AllowlistExposure,
    ApplyRefusal,
    ScpApplyRefusal,
    scp_apply_refusals,
    scp_plan_idempotency_key,
)
from services.govern_model_scp_service import (  # noqa: E402
    SCP_POLICY_NAME,
    SCP_WRITE_GRANTS,
    GovernModelScpService,
    ScpTopology,
)

GOOD_REASON = "Blocking two retired models after the November governance review signed off"


@pytest.fixture()
def svc() -> GovernModelScpService:
    return GovernModelScpService(region="us-east-1")


def governable_topology() -> ScpTopology:
    """A topology on which an SCP CAN take effect. Not this account's -- see the docstring."""
    return ScpTopology(
        policy_type_enabled=True,
        account_count=3,
        is_management_account=False,
        ou_count=2,
        measured=True,
    )


def safe_exposure() -> AllowlistExposure:
    return AllowlistExposure(
        approved=4, in_use=4, in_use_unapproved=0, in_use_unapproved_models=[],
        unmeasured=0, safe_to_attach=True,
    )


def codes(refusals) -> list[str]:
    return [c for c, _ in refusals]


def base_kwargs(**over):
    """Every refusal cleared. Each test flips exactly one thing, so a failure names a cause."""
    kw = dict(
        can_take_effect=True,
        cannot_reasons=[],
        approvals_measured=True,
        write_grants_missing=[],
        would_exceed_size=False,
        size_bytes=351,
        size_limit_bytes=5120,
        plan_key="scp-abc",
        submitted_key="scp-abc",
        reason=GOOD_REASON,
        dry_run=False,
        exposure=safe_exposure(),
    )
    kw.update(over)
    return kw


# ─────────────────── 1. the baseline: everything cleared means no refusal ───────────────────
#
# THIS TEST IS THE ONE THAT MAKES THE REST MEAN ANYTHING. Without it, a refusal set that
# returns a code unconditionally would pass every single negative test below -- each one would
# find its expected code and never notice the others were spurious. This is the fixture-does-
# not-cross-the-branch failure recorded in CLAUDE.md, and it is the cheapest one to prevent.


def test_a_fully_cleared_plan_produces_NO_refusals():
    assert scp_apply_refusals(**base_kwargs()) == []


# ─────────────────── 2. null is not false, which is the whole discipline ───────────────────


def test_an_unmeasured_topology_refuses_under_its_OWN_code_not_the_blocker_code():
    """`None` and `False` are different findings and must never share a code.

    "SPCs cannot govern this account" is a believable thing to conclude from an
    `AccessDeniedException` on `organizations:DescribeOrganization`, which is exactly why a
    shared code would be dangerous rather than merely imprecise: the operator would go and
    create a member account to fix a permissions problem.
    """
    got = codes(scp_apply_refusals(**base_kwargs(can_take_effect=None)))
    assert ScpApplyRefusal.SCP_TOPOLOGY_UNMEASURED.value in got
    assert ScpApplyRefusal.SCP_CANNOT_TAKE_EFFECT.value not in got


def test_a_measured_blocker_refuses_under_the_blocker_code_and_quotes_the_reasons():
    refusals = scp_apply_refusals(**base_kwargs(
        can_take_effect=False,
        cannot_reasons=["This account is the organization's MANAGEMENT account."],
    ))
    got = codes(refusals)
    assert ScpApplyRefusal.SCP_CANNOT_TAKE_EFFECT.value in got
    assert ScpApplyRefusal.SCP_TOPOLOGY_UNMEASURED.value not in got
    detail = dict(refusals)[ScpApplyRefusal.SCP_CANNOT_TAKE_EFFECT.value]
    # The REASONS must reach the detail. A refusal that says only "cannot take effect" sends
    # the operator back to the plan to find out why, and the plan is a different request.
    assert "MANAGEMENT account" in detail
    # And it must say why a successful write would be worse than this refusal.
    assert "prevent nothing" in detail


def test_can_take_effect_False_with_no_reasons_still_refuses_and_names_that_as_a_defect():
    """A `False` verdict with an empty reason list is itself a bug, and must not read clean."""
    detail = dict(scp_apply_refusals(**base_kwargs(
        can_take_effect=False, cannot_reasons=[],
    )))[ScpApplyRefusal.SCP_CANNOT_TAKE_EFFECT.value]
    assert "itself a defect" in detail


# ─────────────── 3. the shared allowlist refusals, and the deliberate asymmetry ───────────────


def test_an_ABSENT_exposure_refuses_even_though_an_absent_budget_would_not():
    """The asymmetry between the two shapes, asserted rather than commented.

    `budget is None` does NOT refuse on the denylist arm (an unrendered document is covered
    by other checks). `exposure is None` DOES refuse here. That is deliberate: a denylist
    built from a bad read UNDER-ENFORCES, an allowlist built from a bad read is an OUTAGE, so
    "nobody measured the blast radius" and "it is fine" must not reach the same outcome.
    """
    got = codes(scp_apply_refusals(**base_kwargs(exposure=None)))
    assert ApplyRefusal.ALLOWLIST_EXPOSURE_UNMEASURED.value in got


def test_an_UNMEASURED_exposure_refuses_and_reports_the_row_count():
    exposure = AllowlistExposure(
        approved=2, in_use=None, in_use_unapproved=None, unmeasured=7, safe_to_attach=None,
    )
    refusals = scp_apply_refusals(**base_kwargs(exposure=exposure))
    detail = dict(refusals)[ApplyRefusal.ALLOWLIST_EXPOSURE_UNMEASURED.value]
    assert "7 row(s)" in detail
    # UNKNOWN, not false -- the word is load-bearing and is what distinguishes this from a
    # clean read.
    assert "UNKNOWN rather than false" in detail


def test_models_in_use_and_unapproved_refuse_and_are_NAMED():
    """Named, not counted. An operator told "9 would be denied" has to go and find them."""
    exposure = AllowlistExposure(
        approved=2, in_use=11, in_use_unapproved=3,
        in_use_unapproved_models=["anthropic.claude-x", "amazon.titan-y", "meta.llama-z"],
        unmeasured=0, safe_to_attach=False,
    )
    refusals = scp_apply_refusals(**base_kwargs(exposure=exposure))
    got = codes(refusals)
    assert ApplyRefusal.ALLOWLIST_WOULD_DENY_MODELS_IN_USE.value in got
    # And NOT the unmeasured code: a measured negative is not an absent measurement.
    assert ApplyRefusal.ALLOWLIST_EXPOSURE_UNMEASURED.value not in got
    detail = dict(refusals)[ApplyRefusal.ALLOWLIST_WOULD_DENY_MODELS_IN_USE.value]
    for model_id in ("anthropic.claude-x", "amazon.titan-y", "meta.llama-z"):
        assert model_id in detail
    assert "3 model(s)" in detail


def test_a_long_blocker_list_is_truncated_but_SAYS_it_was_truncated():
    """Silent truncation of a blast-radius list would understate the blast radius."""
    many = [f"vendor.model-{i}" for i in range(14)]
    exposure = AllowlistExposure(
        approved=1, in_use=14, in_use_unapproved=14, in_use_unapproved_models=many,
        unmeasured=0, safe_to_attach=False,
    )
    detail = dict(scp_apply_refusals(**base_kwargs(exposure=exposure)))[
        ApplyRefusal.ALLOWLIST_WOULD_DENY_MODELS_IN_USE.value
    ]
    assert "+4 more" in detail
    assert "14 model(s)" in detail


def test_a_SAFE_exposure_raises_neither_allowlist_code():
    got = codes(scp_apply_refusals(**base_kwargs(exposure=safe_exposure())))
    assert ApplyRefusal.ALLOWLIST_WOULD_DENY_MODELS_IN_USE.value not in got
    assert ApplyRefusal.ALLOWLIST_EXPOSURE_UNMEASURED.value not in got


def test_the_two_mechanisms_share_the_allowlist_CODES():
    """One condition, one code, across both arms.

    If the SCP arm minted its own `scp_allowlist_would_deny_...`, one surface could render
    "safe to attach" while the other refused on the same estate, and no gate would see it.
    """
    exposure = AllowlistExposure(
        approved=1, in_use=2, in_use_unapproved=1, in_use_unapproved_models=["a.b"],
        unmeasured=0, safe_to_attach=False,
    )
    got = codes(scp_apply_refusals(**base_kwargs(exposure=exposure)))
    assert ApplyRefusal.ALLOWLIST_WOULD_DENY_MODELS_IN_USE.value in got
    # And the SCP enum must NOT have grown a duplicate of it.
    assert not [
        e for e in ScpApplyRefusal
        if "allowlist" in e.value
    ], "the SCP enum has forked an allowlist code; both arms must share one"


# ─────────────────── 4. the approval store, which is the sharpest refusal ───────────────────


def test_an_unreadable_approval_store_refuses_because_an_empty_allowlist_denies_everything():
    refusals = scp_apply_refusals(**base_kwargs(approvals_measured=False))
    got = codes(refusals)
    assert ScpApplyRefusal.SCP_APPROVALS_UNMEASURED.value in got
    detail = dict(refusals)[ScpApplyRefusal.SCP_APPROVALS_UNMEASURED.value]
    # The CONSEQUENCE must be in the sentence. "The approval store did not answer" alone
    # reads like a degraded read; the point is that it denies the entire catalog.
    assert "ENTIRE catalog" in detail


# ─────────────────── 5. grants, size, key, reason, dry-run ───────────────────


def test_missing_organizations_write_verbs_refuse_and_are_named():
    refusals = scp_apply_refusals(**base_kwargs(
        write_grants_missing=["organizations:AttachPolicy", "organizations:CreatePolicy"],
    ))
    detail = dict(refusals)[ScpApplyRefusal.SCP_WRITE_GRANTS_NOT_DEPLOYED.value]
    assert "organizations:AttachPolicy" in detail
    assert "organizations:CreatePolicy" in detail
    # TEMPLATE, not account. This distinction has already produced one wrong conclusion in
    # this repo, so the refusal text has to carry it.
    assert "TEMPLATE, not the account" in detail
    # And it must not claim the call would fail anyway -- this backend's credentials are
    # wider than the template, so the write might well succeed while being ungoverned.
    assert "SUCCEED" in detail


def test_an_oversize_document_refuses_before_AWS_rejects_it():
    refusals = scp_apply_refusals(**base_kwargs(
        would_exceed_size=True, size_bytes=8632, size_limit_bytes=5120,
    ))
    detail = dict(refusals)[ScpApplyRefusal.SCP_POLICY_EXCEEDS_SIZE_LIMIT.value]
    assert "8632" in detail and "5120" in detail
    assert "after the operator confirmed" in detail


@pytest.mark.parametrize(
    "plan_key,submitted",
    [(None, "scp-abc"), ("scp-abc", None), ("scp-abc", "scp-stale"), (None, None)],
)
def test_every_key_mismatch_shape_refuses(plan_key, submitted):
    got = codes(scp_apply_refusals(**base_kwargs(
        plan_key=plan_key, submitted_key=submitted,
    )))
    assert ScpApplyRefusal.SCP_IDEMPOTENCY_MISMATCH.value in got


@pytest.mark.parametrize("reason", [None, "", "x", "ok", "fix fix fix fix fix fix fix"])
def test_a_trivial_reason_refuses(reason):
    got = codes(scp_apply_refusals(**base_kwargs(reason=reason)))
    assert ScpApplyRefusal.SCP_REASON_MISSING_OR_TRIVIAL.value in got


def test_dry_run_is_itself_a_refusal_rather_than_a_silent_no_op():
    refusals = scp_apply_refusals(**base_kwargs(dry_run=True))
    got = codes(refusals)
    assert ScpApplyRefusal.SCP_DRY_RUN_NOT_DISABLED.value in got
    assert "completed apply" in dict(refusals)[
        ScpApplyRefusal.SCP_DRY_RUN_NOT_DISABLED.value
    ]


# ─────────────────── 6. ALL of them, never the first ───────────────────


def test_every_holding_condition_is_reported_at_once():
    """On this account the topology blocker fires on every call, so a short-circuiting
    implementation would report it and stop -- and the operator would never learn that the
    same document denies models serving live traffic. That is not a style preference: the
    day a member account appears the topology refusal lifts and the exposure refusal becomes
    the only guard, and discovering it then is one click from an org-wide outage.
    """
    exposure = AllowlistExposure(
        approved=2, in_use=11, in_use_unapproved=9,
        in_use_unapproved_models=[f"m{i}" for i in range(9)],
        unmeasured=0, safe_to_attach=False,
    )
    got = codes(scp_apply_refusals(
        can_take_effect=False,
        cannot_reasons=["management account"],
        approvals_measured=False,
        write_grants_missing=list(SCP_WRITE_GRANTS),
        would_exceed_size=True,
        size_bytes=9000,
        size_limit_bytes=5120,
        plan_key=None,
        submitted_key="stale",
        reason="x",
        dry_run=True,
        exposure=exposure,
    ))
    expected = {
        ScpApplyRefusal.SCP_CANNOT_TAKE_EFFECT.value,
        ScpApplyRefusal.SCP_APPROVALS_UNMEASURED.value,
        ScpApplyRefusal.SCP_WRITE_GRANTS_NOT_DEPLOYED.value,
        ScpApplyRefusal.SCP_POLICY_EXCEEDS_SIZE_LIMIT.value,
        ScpApplyRefusal.SCP_IDEMPOTENCY_MISMATCH.value,
        ScpApplyRefusal.SCP_REASON_MISSING_OR_TRIVIAL.value,
        ScpApplyRefusal.SCP_DRY_RUN_NOT_DISABLED.value,
        ApplyRefusal.ALLOWLIST_WOULD_DENY_MODELS_IN_USE.value,
    }
    assert expected.issubset(set(got)), f"missing: {expected - set(got)}"
    # EXACT, so a future refusal added without a thought about this case shows up in a diff
    # rather than being absorbed by a subset check.
    assert len(got) == len(expected)


def test_refusal_codes_are_all_real_enum_values():
    """Guards the bug this module already shipped once on the sibling arm: a BARE STRING
    appended to a list of `(code, detail)` tuples, which then iterated into characters.
    """
    valid = {e.value for e in ScpApplyRefusal} | {e.value for e in ApplyRefusal}
    for shape in (
        base_kwargs(can_take_effect=None, exposure=None, approvals_measured=False),
        base_kwargs(can_take_effect=False, cannot_reasons=["r"], dry_run=True),
        base_kwargs(would_exceed_size=True, write_grants_missing=["organizations:X"]),
    ):
        for code, detail in scp_apply_refusals(**shape):
            assert code in valid, code
            assert isinstance(detail, str) and len(detail) > 40, code


# ─────────────────── 7. the idempotency key ───────────────────


def test_the_key_is_order_insensitive_over_the_approval_set():
    """The spine's reads run concurrently. Hashing in arrival order would mint a new key for
    an identical plan and make the key decorative.
    """
    doc = {"Statement": [{"Effect": "Deny"}]}
    assert scp_plan_idempotency_key("P", ["b", "a"], doc) == scp_plan_idempotency_key(
        "P", ["a", "b"], doc
    )
    assert scp_plan_idempotency_key("P", ["a", "a", "b"], doc) == scp_plan_idempotency_key(
        "P", ["a", "b"], doc
    )


def test_the_key_changes_with_the_approval_set_the_document_and_the_policy_name():
    doc = {"Statement": [{"Effect": "Deny"}]}
    base = scp_plan_idempotency_key("P", ["a"], doc)
    assert scp_plan_idempotency_key("P", ["a", "b"], doc) != base
    assert scp_plan_idempotency_key("P", ["a"], {"Statement": []}) != base
    assert scp_plan_idempotency_key("OTHER", ["a"], doc) != base


def test_the_key_is_prefixed_so_it_cannot_be_confused_with_the_IAM_arms_key():
    """`mdp-` and `scp-` are different acts. An operator pasting one into the other must get
    a mismatch refusal rather than a hash collision's worth of luck.
    """
    assert scp_plan_idempotency_key("P", ["a"], {}).startswith("scp-")


# ─────── 8. THE STRUCTURAL GUARANTEE: no client is constructed on a refusal path ───────


def test_a_refused_apply_NEVER_CONSTRUCTS_an_organizations_client(svc, monkeypatch):
    """The assertion that cannot be faked by response-shaping.

    Reading `refusals` out of the response proves the response SAYS it refused. This proves
    no AWS call could have happened, which is a different and stronger claim -- and it is the
    one that survives someone reordering two lines so the client is built before the branch.
    """
    def explode(*_a, **_k):  # pragma: no cover - the point is that it is never reached
        raise AssertionError("an Organizations client was constructed on a refusal path")

    monkeypatch.setattr(svc, "_org", explode)

    result = svc.apply(
        topology=ScpTopology(
            policy_type_enabled=True, account_count=1, is_management_account=True,
            ou_count=0, measured=True,
        ),
        approved_model_ids=["amazon.nova-micro-v1:0"],
        approvals_measured=True,
        exposure=safe_exposure(),
        idempotency_key=None,
        reason=GOOD_REASON,
        dry_run=False,
    )
    assert result["enforced"] is False
    assert result["policy_id"] is None
    assert result["attached_targets"] == []
    assert result["source"] == "refused before any organizations call"
    assert result["statement"] == SCP_APPLY_REFUSED_STATEMENT
    assert ScpApplyRefusal.SCP_CANNOT_TAKE_EFFECT.value in result["refusals"]


def test_this_accounts_measured_topology_refuses(svc, monkeypatch):
    """The live posture, pinned. Measured 2026-11-14 via GET /model-scp-plan: HTTP 200,
    can_take_effect false, is_management_account true, account_count 1, ou_count 0,
    measured true, read_errors []. If this ever stops refusing, the organization changed and
    the module's prose about it is stale.
    """
    monkeypatch.setattr(
        svc, "_org", lambda: (_ for _ in ()).throw(AssertionError("reached AWS")),
    )
    result = svc.apply(
        topology=ScpTopology(
            policy_type_enabled=True, account_count=1, is_management_account=True,
            ou_count=0, measured=True,
        ),
        approved_model_ids=["amazon.nova-micro-v1:0", "amazon.nova-pro-v1:0"],
        approvals_measured=True,
        exposure=safe_exposure(),
        idempotency_key="whatever",
        reason=GOOD_REASON,
        dry_run=False,
    )
    assert result["enforced"] is False
    assert ScpApplyRefusal.SCP_CANNOT_TAKE_EFFECT.value in result["refusals"]
    # And the write-grant refusal rides along, because the template grants none of the three.
    assert ScpApplyRefusal.SCP_WRITE_GRANTS_NOT_DEPLOYED.value in result["refusals"]


def test_the_key_is_WITHHELD_when_the_plan_is_a_floor(svc, monkeypatch):
    """An unmeasured topology or an unreadable approval store means there is nothing
    legitimate to confirm against, so no key is issued and the mismatch refusal fires.
    """
    monkeypatch.setattr(svc, "_org", lambda: None)
    for topo, approvals in (
        (ScpTopology(measured=False), True),
        (governable_topology(), False),
    ):
        result = svc.apply(
            topology=topo, approved_model_ids=["a"], approvals_measured=approvals,
            exposure=safe_exposure(), idempotency_key="anything",
            reason=GOOD_REASON, dry_run=False,
        )
        assert result["idempotency_key"] is None
        assert ScpApplyRefusal.SCP_IDEMPOTENCY_MISMATCH.value in result["refusals"]


# ─────────────────── 9. the write branch, against a stub ───────────────────
#
# EXERCISED SO IT IS NOT DEAD CODE. A branch that nothing ever enters is not reviewable:
# `policy_id` could be assigned from the wrong key, the verbs could be called in the wrong
# order, the attach could be skipped. A stub catches all three. It catches NOTHING about
# whether AWS accepts the document, which is why `write_proven` stays False.


class StubOrg:
    """Minimal Organizations stand-in. Records calls so order and arguments are assertable."""

    def __init__(self, existing_policy=None, roots=None, fail_on=None):
        self.existing_policy = existing_policy
        self.roots = roots if roots is not None else [{"Id": "r-abcd"}]
        self.fail_on = fail_on
        self.calls: list[str] = []

    def _maybe_fail(self, name):
        self.calls.append(name)
        if self.fail_on == name:
            raise RuntimeError(f"stub failure on {name}")

    def get_paginator(self, name):
        assert name == "list_policies"
        outer = self

        class _P:
            def paginate(self, **_kw):
                outer._maybe_fail("list_policies")
                return [{"Policies": [outer.existing_policy] if outer.existing_policy else []}]

        return _P()

    def create_policy(self, **kw):
        self._maybe_fail("create_policy")
        self.create_kwargs = kw
        return {"Policy": {"PolicySummary": {"Id": "p-new"}}}

    def update_policy(self, **kw):
        self._maybe_fail("update_policy")
        self.update_kwargs = kw
        return {}

    def list_roots(self):
        self._maybe_fail("list_roots")
        return {"Roots": self.roots}

    def attach_policy(self, **kw):
        self._maybe_fail("attach_policy")
        self.attach_kwargs = kw
        return {}


def cleared_apply(svc, stub, **over):
    """Drive `apply` with every refusal cleared. Needs the grant list stubbed too."""
    monkey = over.pop("monkeypatch")
    monkey.setattr(svc, "_org", lambda: stub)
    monkey.setattr(svc, "grants_missing", lambda template_text=None: [])
    document, _size = svc.build_document(["amazon.nova-micro-v1:0"])
    key = scp_plan_idempotency_key(SCP_POLICY_NAME, ["amazon.nova-micro-v1:0"], document)
    kw = dict(
        topology=governable_topology(),
        approved_model_ids=["amazon.nova-micro-v1:0"],
        approvals_measured=True,
        exposure=safe_exposure(),
        idempotency_key=key,
        reason=GOOD_REASON,
        dry_run=False,
    )
    kw.update(over)
    return svc.apply(**kw)


def test_with_no_policy_present_it_CREATES_then_attaches_to_the_root(svc, monkeypatch):
    stub = StubOrg(existing_policy=None)
    result = cleared_apply(svc, stub, monkeypatch=monkeypatch)
    assert result["refusals"] == [], result["refusals"]
    assert stub.calls == ["list_policies", "create_policy", "list_roots", "attach_policy"]
    assert result["policy_id"] == "p-new"
    assert result["attached_targets"] == ["r-abcd"]
    assert result["enforced"] is True
    assert stub.create_kwargs["Type"] == "SERVICE_CONTROL_POLICY"
    assert stub.create_kwargs["Name"] == SCP_POLICY_NAME
    assert stub.attach_kwargs == {"PolicyId": "p-new", "TargetId": "r-abcd"}


def test_with_its_own_policy_already_present_it_UPDATES_rather_than_creating_a_second(
    svc, monkeypatch,
):
    """A drift of duplicate near-identical SCPs is both a quota problem and an unanswerable
    "which one is in force?". The stable policy name exists to prevent it; this asserts the
    name is actually USED to find and update, not just to create.
    """
    stub = StubOrg(existing_policy={"Name": SCP_POLICY_NAME, "Id": "p-existing"})
    result = cleared_apply(svc, stub, monkeypatch=monkeypatch)
    assert "create_policy" not in stub.calls
    assert "update_policy" in stub.calls
    assert result["policy_id"] == "p-existing"
    assert result["enforced"] is True


def test_a_policy_with_a_DIFFERENT_name_does_not_count_as_ours(svc, monkeypatch):
    stub = StubOrg(existing_policy={"Name": "SomeoneElsesPolicy", "Id": "p-theirs"})
    result = cleared_apply(svc, stub, monkeypatch=monkeypatch)
    assert "create_policy" in stub.calls
    assert result["policy_id"] == "p-new"


def test_dry_run_true_refuses_and_reaches_no_write_even_with_everything_else_cleared(
    svc, monkeypatch,
):
    stub = StubOrg()
    result = cleared_apply(svc, stub, monkeypatch=monkeypatch, dry_run=True)
    assert stub.calls == []
    assert ScpApplyRefusal.SCP_DRY_RUN_NOT_DISABLED.value in result["refusals"]
    assert result["enforced"] is False


def test_an_attach_failure_after_a_create_REPORTS_the_orphan_and_does_not_roll_back(
    svc, monkeypatch,
):
    """An automatic compensating delete would issue more writes into an organization whose
    state is already uncertain. The policy id is returned instead, so the orphan is
    addressable by hand rather than invisible.
    """
    stub = StubOrg(existing_policy=None, fail_on="attach_policy")
    result = cleared_apply(svc, stub, monkeypatch=monkeypatch)
    assert result["enforced"] is False
    assert result["policy_id"] == "p-new", "the orphaned policy id must be reported"
    assert result["attached_targets"] == []
    assert "stub failure on attach_policy" in (result["note"] or "")
    assert "NOTHING IS ENFORCED" in result["statement"]
    # No delete was attempted.
    assert "delete_policy" not in stub.calls


def test_a_failure_with_no_captured_error_names_itself_as_a_defect(svc, monkeypatch):
    """`enforced: False` with an empty note would be an unexplained non-event."""
    stub = StubOrg(existing_policy=None, roots=[])
    result = cleared_apply(svc, stub, monkeypatch=monkeypatch)
    assert result["enforced"] is False
    assert "itself a defect" in result["statement"]


# ─────────────────── 10. built is not proven ───────────────────


def test_write_proven_is_False_even_on_a_STUBBED_SUCCESS(svc, monkeypatch):
    """The field this whole file exists to protect.

    A 200 from a stub -- or from AWS -- answers "did this call work". `write_proven` answers
    "has this mechanism been exercised end to end", which for the IAM sibling means a write
    that reached nine real roles, was read back with `iam:GetRolePolicy` on all nine, and was
    reverted. Deriving this field from a successful response is the "built equals proven"
    conflation that reached eighteen sites in this module on 2026-11-12.
    """
    stub = StubOrg(existing_policy=None)
    result = cleared_apply(svc, stub, monkeypatch=monkeypatch)
    assert result["enforced"] is True
    assert result["write_proven"] is False


def test_dry_run_is_guarded_a_SECOND_time_inside_enforced(svc, monkeypatch):
    """The defence-in-depth guard, tested by removing the thing that makes it redundant.

    `enforced = bool(not dry_run and ...)` is UNREACHABLE with `dry_run=True` today, because
    the dry-run refusal fires first and the write branch is never entered. So a mutation
    deleting `not dry_run` survives every other test in this file -- it is an equivalent
    mutant under current behaviour, which is precisely the state in which a redundant guard
    silently stops being redundant.

    This crosses that branch by simulating the future the guard exists for: a refusal set
    that no longer reports dry-run. If `not dry_run` is ever dropped, this goes red, which is
    the only reason the conjunct is worth keeping.
    """
    import services.govern_model_scp_service as mod

    stub = StubOrg(existing_policy=None)
    monkeypatch.setattr(svc, "_org", lambda: stub)
    monkeypatch.setattr(svc, "grants_missing", lambda template_text=None: [])
    # Stand in for a future in which the dry-run refusal was removed or reordered.
    monkeypatch.setattr(
        mod, "scp_apply_refusals", lambda **_kw: [], raising=False,
    )
    import models.govern_model_enforcement as mdl

    monkeypatch.setattr(mdl, "scp_apply_refusals", lambda **_kw: [])

    result = svc.apply(
        topology=governable_topology(),
        approved_model_ids=["amazon.nova-micro-v1:0"],
        approvals_measured=True,
        exposure=safe_exposure(),
        idempotency_key="ignored-now",
        reason=GOOD_REASON,
        dry_run=True,
    )
    # The write branch WAS entered -- that is what makes this test meaningful rather than a
    # restatement of the refusal test.
    assert stub.calls, "the write branch was not reached; this test proves nothing"
    # And `enforced` still refuses to claim a dry run enforced anything.
    assert result["enforced"] is False, (
        "enforced became True on a dry run once the refusal was removed -- the second guard "
        "inside the enforced computation is load-bearing and was dropped"
    )


def test_write_proven_is_False_on_the_refusal_path_too(svc, monkeypatch):
    monkeypatch.setattr(svc, "_org", lambda: None)
    result = svc.apply(
        topology=ScpTopology(measured=False), approved_model_ids=[],
        approvals_measured=True, exposure=safe_exposure(), idempotency_key=None,
        reason=GOOD_REASON, dry_run=True,
    )
    assert result["write_proven"] is False


def test_the_refusal_statement_does_not_claim_a_write_is_impossible_in_general():
    """It must survive the day the topology blocker lifts.

    "An SCP cannot be written here" would become false the moment a member account appears,
    and a constant that goes false silently is how this module accumulated eighteen stale
    claims. It says what happened -- nothing was written -- and why, and asserts nothing
    about what is possible.
    """
    s = SCP_APPLY_REFUSED_STATEMENT
    assert "NOTHING WAS WRITTEN" in s
    for forbidden in ("cannot be written", "impossible", "never be", "no apply path"):
        assert forbidden not in s.lower(), forbidden


# ─────────────────── 11. the route wiring ───────────────────


def test_the_route_is_a_POST_with_a_body_and_requires_ADMIN():
    """A GET with an `apply` flag would make an organization-wide write reachable by editing
    a URL. Asserted on the source because the alternative is driving a live write.
    """
    src = (
        Path(__file__).resolve().parents[1]
        / "src" / "api" / "routes" / "govern_model_enforcement.py"
    ).read_text(encoding="utf-8")
    assert '@router.post("/model-scp-apply", response_model=ScpApplyResponse)' in src
    # The decorator and the ADMIN dependency must be on the SAME handler, so slice the
    # handler body rather than matching the strings anywhere in a 500-line file.
    start = src.index('@router.post("/model-scp-apply"')
    body = src[start:start + 400]
    assert "body: ModelScpApplyRequest" in body
    assert "require_role(Role.ADMIN)" in body
    assert "Role.OPERATOR" not in body and "Role.VIEWER" not in body


def test_the_apply_route_reads_fields_that_exist_on_the_spine():
    """The defect this file's sibling caught on the plan route: `r.canonical_model_id` 500'd
    because the HELPER that produces the id is named that and the FIELD is not. The unit
    tests were green throughout -- they never touched the spine. Same shape, same guard.
    """
    from services.govern_model_onboarding_service import ModelOnboardingRow

    fields = set(ModelOnboardingRow.model_fields)
    for name in ("model_id", "approved", "in_use"):
        assert name in fields, f"the apply route reads `{name}`, which the spine lacks"
    assert "canonical_model_id" not in fields, (
        "if this field now exists the route's comment about the helper name is stale"
    )
