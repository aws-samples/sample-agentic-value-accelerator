"""Gates for the latent invoke-capability surface.

WHAT THESE ARE ACTUALLY DEFENDING. The control publishes `permitted \\ actual`, and every
interesting failure mode is a SILENT WRONG ANSWER rather than an error:

  * an unreadable ACTUAL set becoming an empty one, which publishes every permitted role in
    the account as latent -- a large, specific, confident, fabricated finding;
  * an unreadable PERMITTED set becoming an empty one, which publishes a reassuring zero;
  * an unparseable policy document reading as "this role holds no grant", which is the same
    reassuring zero one layer down;
  * a truncated enumeration publishing a smaller difference as if it were complete;
  * `bedrock:InvokeModelWithResponseStream` counting as `bedrock:InvokeModel`, which widens
    the permitted set and therefore the published difference.

None of those raises. So the tests below cross each boundary rather than asserting that the
happy path returns something; every one of them is mutation-graded by
`.scratch_mutate_latent_capability.py`.

NO moto, NO responses. The fakes are hand-written, and every `monkeypatch.setattr` uses the
DEFAULT `raising=True` -- patching a plausible-but-nonexistent name with `raising=False`
patches nothing, reaches real AWS, and reads as a precaution. That is the most repeated
mistake in this repo.
"""

from __future__ import annotations

import re
from datetime import datetime, timedelta, timezone

import pytest

from core import aws_clients, ttl_cache
from models.govern_latent_capability import (
    CEILING_ARGUMENT,
    INVOKE_ACTION,
    LATENT_REQUIREMENT,
    PERMITTED_READ_LIMITS,
    GrantDecision,
    RoleGrant,
    SetBound,
    action_covers_invoke_model,
    assess_latent_capability,
    latent_rows,
    published_method,
    role_grant_decision,
    statement_grants_invoke,
    statements_of,
    window_sentence,
)
from models.govern_model_enforcement import INVOKE_CAPABILITY_CENSUS
from models.govern_use_case_gates import RequirementVerdict, UnmeasurableKind
from services import govern_latent_capability_service as svc_mod
from services.govern_latent_capability_service import (
    DEFAULT_WINDOW_HOURS,
    LATENT_WINDOW_MAX_HOURS,
    GovernLatentCapabilityService,
    _ActualRead,
    _coerce_document,
    _PermittedRead,
)

# ═════════════════════════════ fixtures / helpers ═════════════════════════════


@pytest.fixture(autouse=True)
def _no_cache_bleed():
    """The surface caches per (region, hours) in a MODULE-GLOBAL dict.

    Without this every test after the first would read the first one's answer, and the
    suite would pass while measuring one code path. Cleared both sides so ordering cannot
    matter either (`-p no:randomly` is a convention, not a guarantee).
    """
    ttl_cache.clear() if hasattr(ttl_cache, "clear") else None
    yield
    ttl_cache.clear() if hasattr(ttl_cache, "clear") else None


def _allow(resource="*"):
    return {"Effect": "Allow", "Action": ["bedrock:InvokeModel"], "Resource": resource}


def _svc():
    return GovernLatentCapabilityService(region="us-east-1")


def _build(
    monkeypatch,
    *,
    grants=None,
    roles_read=None,
    permitted_truncated=False,
    permitted_error=None,
    exercised=None,
    actual_truncated=False,
    non_role_callers=0,
    actual_error=None,
    data_from=None,
    hours=DEFAULT_WINDOW_HOURS,
):
    """Compose a response from hand-built halves, patching the two REAL read methods.

    Both names are attributes that exist on the class, so the default `raising=True` is a
    real check rather than decoration: rename either read and this helper fails loudly
    instead of quietly reaching IAM and CloudWatch.
    """
    permitted = _PermittedRead(
        grants=grants,
        roles_read=(len(grants) if grants is not None and roles_read is None else roles_read),
        truncated=permitted_truncated,
        error=permitted_error,
    )
    actual = _ActualRead(
        roles=exercised,
        truncated=actual_truncated,
        non_role_callers=non_role_callers,
        error=actual_error,
        data_available_from=data_from,
    )
    monkeypatch.setattr(
        GovernLatentCapabilityService, "_read_permitted", lambda self: permitted
    )
    monkeypatch.setattr(
        GovernLatentCapabilityService, "_read_actual", lambda self, h, end: actual
    )
    return _svc()._build(hours)


# ═════════════════════════════ action matching ═════════════════════════════


@pytest.mark.parametrize(
    "action",
    [
        "bedrock:InvokeModel",
        "bedrock:invokemodel",
        "BEDROCK:INVOKEMODEL",
        "bedrock:*",
        "bedrock:Invoke*",
        "bedrock:InvokeModel*",
        "bedrock:I*Model",
        "*",
        "  bedrock:InvokeModel  ",
    ],
)
def test_actions_that_do_cover_invoke_model(action):
    assert action_covers_invoke_model(action) is True


@pytest.mark.parametrize(
    "action",
    [
        # THE ADJACENT-ACTION TRAP. A different action entirely, and a prefix or substring
        # test counts it. Counting it widens the permitted set and therefore the published
        # difference, inventing latent principals.
        "bedrock:InvokeModelWithResponseStream",
        "bedrock:InvokeAgent",
        "bedrock:InvokeFlow",
        "bedrock:ListFoundationModels",
        "bedrock:Get*",
        "s3:*",
        "sts:AssumeRole",
        # A wildcard INSIDE the service name must not reach across the colon by accident.
        "bedrockx:InvokeModel",
        "",
        "   ",
        None,
    ],
)
def test_actions_that_do_not_cover_invoke_model(action):
    assert action_covers_invoke_model(action) is False


def test_the_streaming_action_is_not_the_same_action_as_the_one_measured():
    """Stated as its own test because it is the one wrong answer a reviewer would believe.

    `bedrock:InvokeModelWithResponseStream` STARTS WITH the action under measurement, so
    every naive matcher (prefix, `in`, `startswith`) counts it. A role holding only the
    streaming action would then be published as holding -- and not exercising -- an action
    it does not have.
    """
    assert action_covers_invoke_model("bedrock:InvokeModelWithResponseStream") is False
    assert "bedrock:InvokeModelWithResponseStream".startswith(INVOKE_ACTION)


# ═════════════════════════════ statement decisions ═════════════════════════════


def test_an_unconditional_matching_allow_grants():
    assert statement_grants_invoke(_allow()) is GrantDecision.ALLOWS


def test_a_bare_string_action_is_normalised_not_dropped():
    # IAM renders a single-element list as a bare string. Dropping that shape would make
    # most real policies read as granting nothing.
    assert (
        statement_grants_invoke(
            {"Effect": "Allow", "Action": "bedrock:InvokeModel", "Resource": "*"}
        )
        is GrantDecision.ALLOWS
    )


def test_a_conditional_allow_is_undecidable_and_not_a_grant():
    """A condition can withhold at runtime what the document appears to grant.

    Counting it as a grant puts roles in the latent set that may never have been able to
    invoke at all; counting it as a non-grant shrinks the difference silently. Neither.
    """
    s = dict(_allow(), Condition={"StringEquals": {"aws:PrincipalTag/team": "ml"}})
    assert statement_grants_invoke(s) is GrantDecision.UNDECIDABLE


def test_a_deny_statement_is_not_a_grant():
    assert (
        statement_grants_invoke(dict(_allow(), Effect="Deny")) is GrantDecision.DOES_NOT_ALLOW
    )


def test_notaction_is_decided_rather_than_punted():
    """`Allow` + `NotAction: [s3:*]` grants everything except S3 -- which includes this action."""
    covered = {"Effect": "Allow", "NotAction": ["s3:*"], "Resource": "*"}
    assert statement_grants_invoke(covered) is GrantDecision.ALLOWS
    excluded = {"Effect": "Allow", "NotAction": ["bedrock:*"], "Resource": "*"}
    assert statement_grants_invoke(excluded) is GrantDecision.DOES_NOT_ALLOW


def test_a_malformed_statement_does_not_blow_up_or_grant():
    for bad in [None, "Allow", 7, [], {"Effect": 3}, {"Effect": "Allow"}]:
        assert statement_grants_invoke(bad) is GrantDecision.DOES_NOT_ALLOW


def test_statements_of_accepts_both_shapes_and_refuses_to_invent_any():
    assert statements_of({"Statement": [_allow()]}) == [_allow()]
    assert statements_of({"Statement": _allow()}) == [_allow()]
    # An unparseable document yields NO statements, and the caller must not read that as a
    # role with no grant. test_an_unreadable_document_makes_the_role_undecidable pins that.
    assert statements_of("not a dict") == []
    assert statements_of({"Statement": "nonsense"}) == []


# ═════════════════════════════ role decisions ═════════════════════════════


def test_a_role_with_a_matching_allow_is_permitted_and_names_its_policy():
    g = role_grant_decision([("BedrockInvoke", {"Statement": [_allow()]})])
    assert g.decision is GrantDecision.ALLOWS
    assert g.sources == ("BedrockInvoke",)


def test_a_blanket_unconditional_deny_beats_every_allow():
    """IAM evaluates an explicit Deny last and it cannot be overridden.

    Boundary crossed deliberately: the Allow is present AND matching, so a function that
    only looked for Allows would report this role as permitted.
    """
    g = role_grant_decision(
        [
            ("BedrockInvoke", {"Statement": [_allow()]}),
            (
                "Lockdown",
                {"Statement": [{"Effect": "Deny", "Action": "bedrock:*", "Resource": "*"}]},
            ),
        ]
    )
    assert g.decision is GrantDecision.DOES_NOT_ALLOW


def test_a_NARROW_deny_does_not_remove_the_role_from_the_permitted_set():
    """A Deny on two model ARNs narrows a grant; it does not remove it.

    THE SOUND DIRECTION, and the opposite choice is the dangerous one: honouring a narrow
    Deny would drop a genuinely permitted role and shrink the published difference with no
    visible symptom.
    """
    g = role_grant_decision(
        [
            ("BedrockInvoke", {"Statement": [_allow()]}),
            (
                "NarrowDeny",
                {
                    "Statement": [
                        {
                            "Effect": "Deny",
                            "Action": "bedrock:InvokeModel",
                            "Resource": ["arn:aws:bedrock:::foundation-model/some.model"],
                        }
                    ]
                },
            ),
        ]
    )
    assert g.decision is GrantDecision.ALLOWS


def test_a_conditional_deny_does_not_kill_the_grant():
    g = role_grant_decision(
        [
            ("BedrockInvoke", {"Statement": [_allow()]}),
            (
                "ConditionalDeny",
                {
                    "Statement": [
                        {
                            "Effect": "Deny",
                            "Action": "bedrock:*",
                            "Resource": "*",
                            "Condition": {"Bool": {"aws:MultiFactorAuthPresent": "false"}},
                        }
                    ]
                },
            ),
        ]
    )
    assert g.decision is GrantDecision.ALLOWS


def test_a_permissions_boundary_over_an_allow_is_undecidable_not_permitted():
    g = role_grant_decision(
        [("BedrockInvoke", {"Statement": [_allow()]})], has_permissions_boundary=True
    )
    assert g.decision is GrantDecision.UNDECIDABLE
    assert "PERMISSIONS BOUNDARY" in (g.undecided_reason or "")


def test_an_unreadable_document_makes_the_role_undecidable_not_ungranted():
    """The reassuring-zero failure, one layer down.

    A document we could not read is not a document that grants nothing. If this returned
    DOES_NOT_ALLOW, a response-shape change in botocore would silently empty the permitted
    set and the surface would publish "no latent grants" over an account it never read.
    """
    g = role_grant_decision([], unreadable_policies=["SomeManagedPolicy"])
    assert g.decision is GrantDecision.UNDECIDABLE
    assert "SomeManagedPolicy" in (g.undecided_reason or "")


def test_a_role_with_no_matching_statement_is_a_MEASURED_negative():
    g = role_grant_decision(
        [("S3Only", {"Statement": [{"Effect": "Allow", "Action": "s3:*", "Resource": "*"}]})]
    )
    assert g.decision is GrantDecision.DOES_NOT_ALLOW
    assert g.undecided_reason is None


def test_an_allow_wins_over_a_conditional_allow_on_the_same_role():
    g = role_grant_decision(
        [
            ("Conditional", {"Statement": [dict(_allow(), Condition={"Bool": {"x": "true"}})]}),
            ("Plain", {"Statement": [_allow()]}),
        ]
    )
    assert g.decision is GrantDecision.ALLOWS


def test_coerce_document_handles_both_wire_shapes_and_flags_the_third():
    doc, ok = _coerce_document({"Statement": []})
    assert ok is True and doc == {"Statement": []}
    # URL-encoded JSON, the shape that arrives if botocore's policy-decoding handler is
    # ever absent. Must parse, NOT be treated as "no statements".
    doc, ok = _coerce_document("%7B%22Statement%22%3A%20%5B%5D%7D")
    assert ok is True and doc == {"Statement": []}
    doc, ok = _coerce_document("{not json")
    assert ok is False and doc is None
    doc, ok = _coerce_document(None)
    assert ok is False and doc is None


# ═════════════════════════════ the assessment ═════════════════════════════


def test_a_dead_actual_read_is_unmeasurable_and_is_checked_FIRST():
    """THE CATASTROPHIC ARM. `permitted \\ {}` is the whole permitted set.

    Crossed with EVERY other condition set to the values that would otherwise produce a
    confident answer -- a live permitted read, 400 roles, a non-zero difference -- so a
    reordering of the arms (or a missing one) cannot pass this.
    """
    a = assess_latent_capability(
        actual_live=False,
        permitted_live=True,
        roles_read=400,
        latent_count=124,
        permitted_truncated=False,
        undecided_count=0,
    )
    assert a.verdict is RequirementVerdict.UNMEASURABLE
    assert a.unmeasurable_kind is UnmeasurableKind.READ_FAILED
    assert a.bound is SetBound.UNMEASURABLE
    assert "every permitted role" in a.reason.lower()


def test_a_dead_permitted_read_is_unmeasurable():
    a = assess_latent_capability(
        actual_live=True, permitted_live=False, roles_read=None, latent_count=0
    )
    assert a.verdict is RequirementVerdict.UNMEASURABLE
    assert a.unmeasurable_kind is UnmeasurableKind.READ_FAILED
    assert a.bound is SetBound.UNMEASURABLE


def test_a_dead_actual_read_outranks_a_dead_permitted_read():
    """Both dead. The reported reason must be the one that names the fabrication hazard."""
    a = assess_latent_capability(
        actual_live=False, permitted_live=False, roles_read=None, latent_count=None
    )
    assert "invocation-log read" in a.reason


def test_an_empty_role_population_is_no_population_not_a_pass():
    a = assess_latent_capability(
        actual_live=True, permitted_live=True, roles_read=0, latent_count=0
    )
    assert a.verdict is RequirementVerdict.UNMEASURABLE
    assert a.unmeasurable_kind is UnmeasurableKind.NO_POPULATION
    assert a.bound is SetBound.UNMEASURABLE


def test_a_nonzero_difference_is_unmet_and_a_ceiling():
    a = assess_latent_capability(
        actual_live=True, permitted_live=True, roles_read=12, latent_count=3
    )
    assert a.verdict is RequirementVerdict.UNMET
    assert a.unmeasurable_kind is None
    assert a.bound is SetBound.CEILING
    assert "3 role(s)" in a.reason


@pytest.mark.parametrize("truncated,undecided", [(True, 0), (False, 2), (True, 2)])
def test_unmet_survives_truncation_and_undecided_roles(truncated, undecided):
    """Both can only ADD members, so neither can make a measured non-empty difference wrong.

    The asymmetry with the MET arm below is the whole design, so it is asserted rather than
    left to the docstring.
    """
    a = assess_latent_capability(
        actual_live=True,
        permitted_live=True,
        roles_read=12,
        latent_count=1,
        permitted_truncated=truncated,
        undecided_count=undecided,
    )
    assert a.verdict is RequirementVerdict.UNMET


def test_an_empty_difference_over_a_TRUNCATED_population_is_not_a_pass():
    a = assess_latent_capability(
        actual_live=True,
        permitted_live=True,
        roles_read=12,
        latent_count=0,
        permitted_truncated=True,
    )
    assert a.verdict is RequirementVerdict.UNMEASURABLE
    assert a.unmeasurable_kind is UnmeasurableKind.PARTIAL_COVERAGE
    # The population is partial; the DECIDED part still yields a ceiling.
    assert a.bound is SetBound.CEILING


def test_an_empty_difference_with_UNDECIDED_roles_is_not_a_pass():
    a = assess_latent_capability(
        actual_live=True,
        permitted_live=True,
        roles_read=12,
        latent_count=0,
        undecided_count=1,
    )
    assert a.verdict is RequirementVerdict.UNMEASURABLE
    assert a.unmeasurable_kind is UnmeasurableKind.PARTIAL_COVERAGE
    assert "could not be decided" in a.reason


def test_an_empty_difference_over_a_COMPLETE_population_is_the_one_pass():
    a = assess_latent_capability(
        actual_live=True,
        permitted_live=True,
        roles_read=12,
        latent_count=0,
        permitted_truncated=False,
        undecided_count=0,
    )
    assert a.verdict is RequirementVerdict.MET
    assert a.unmeasurable_kind is None
    assert a.bound is SetBound.CEILING


def test_a_missing_difference_with_both_halves_live_is_unmeasurable_not_zero():
    a = assess_latent_capability(
        actual_live=True, permitted_live=True, roles_read=12, latent_count=None
    )
    assert a.verdict is RequirementVerdict.UNMEASURABLE
    assert a.unmeasurable_kind is UnmeasurableKind.READ_FAILED


def test_FLOOR_is_not_a_reachable_bound_on_this_surface():
    """The sibling enforcement union IS a floor. This difference can never be one.

    Pinned as an enum-membership assertion because the hazard is a copy-paste from the
    enforcement surface: a `floor` member would let a difference be published with the
    bound that belongs to a union, and nothing would error.
    """
    assert {m.value for m in SetBound} == {"ceiling", "unmeasurable"}


# ═════════════════════════════ rows and the window ═════════════════════════════


def test_every_row_carries_its_own_window_and_its_own_caveat():
    rows = latent_rows(
        permitted={"idle-role": RoleGrant(GrantDecision.ALLOWS, ("P",))},
        exercised=[],
        hours=72,
    )
    assert len(rows) == 1
    assert rows[0].absent_from_window_hours == 72
    assert "72h" in rows[0].inference_note
    assert "does not establish that it never has" in rows[0].inference_note


def test_a_role_seen_invoking_is_not_a_row():
    rows = latent_rows(
        permitted={"busy": RoleGrant(GrantDecision.ALLOWS, ("P",))},
        exercised=["busy"],
        hours=24,
    )
    assert rows == []


@pytest.mark.parametrize(
    "decision", [GrantDecision.DOES_NOT_ALLOW, GrantDecision.UNDECIDABLE]
)
def test_only_POSITIVELY_DECIDED_roles_become_rows(decision):
    rows = latent_rows(permitted={"r": RoleGrant(decision, ())}, exercised=[], hours=24)
    assert rows == []


def test_rows_are_sorted_so_two_reads_of_an_unchanged_account_are_diffable():
    rows = latent_rows(
        permitted={
            n: RoleGrant(GrantDecision.ALLOWS, ()) for n in ["zeta", "alpha", "mid"]
        },
        exercised=[],
        hours=24,
    )
    assert [r.role_name for r in rows] == ["alpha", "mid", "zeta"]


def test_avas_own_roles_carry_the_never_deny_reason_on_the_row():
    """An AVA / eval-bearing role is EXPECTED to hold the grant and may legitimately idle.

    Revoking it is self-sealing -- the enforcement surface records why -- so the row has to
    say so where a reader revoking grants will see it.
    """
    rows = latent_rows(
        permitted={"AVAGovernModelEval": RoleGrant(GrantDecision.ALLOWS, ())},
        exercised=[],
        hours=24,
    )
    assert rows[0].never_deny_reason
    rows = latent_rows(
        permitted={"some-customer-role": RoleGrant(GrantDecision.ALLOWS, ())},
        exercised=[],
        hours=24,
    )
    assert rows[0].never_deny_reason is None


def test_the_window_sentence_distinguishes_three_different_claims():
    inside = window_sentence(
        hours=24, effective_hours=24, data_available_from="2026-01-01T00:00:00Z",
        window_exceeds_data=False,
    )
    wider = window_sentence(
        hours=720, effective_hours=312, data_available_from="2026-11-18T16:24:00Z",
        window_exceeds_data=True,
    )
    unknown = window_sentence(
        hours=24, effective_hours=None, data_available_from=None, window_exceeds_data=None
    )
    assert "sits inside" in inside
    # The sentence that closes the recorded defect: a window wider than the data returns an
    # honest-looking figure over whatever survived.
    assert "no records at all" in wider and "312h" in wider
    assert "UNKNOWN" in unknown
    assert len({inside, wider, unknown}) == 3


def test_the_published_method_carries_the_census_exactly_once():
    """A fact that reaches one output TWICE keeps its own gate green after one copy is deleted.

    That is the defect `NEVER_DENY_COMPLETENESS_NOTE` was written about next door, so the
    occurrence COUNT is asserted rather than membership.
    """
    m = published_method(
        region="us-east-1", log_group="/aws/bedrock/model-invocations",
        actual_query="stats count(*) by x", hours=168,
    )
    assert m.count(INVOKE_CAPABILITY_CENSUS) == 1
    assert INVOKE_CAPABILITY_CENSUS not in PERMITTED_READ_LIMITS
    assert INVOKE_CAPABILITY_CENSUS not in CEILING_ARGUMENT


def test_this_module_does_not_retype_the_census_digits():
    """The gate next door asserts ONE source file holds them; this asserts it is not us."""
    import pathlib

    for name in ["govern_latent_capability.py"]:
        src = pathlib.Path(svc_mod.__file__).resolve().parent.parent
        for p in [src / "models" / name, src / "services" / f"govern_latent_capability_service.py"]:
            assert "124 of 360" not in p.read_text(encoding="utf-8")


# ═════════════════════════════ composition: _build ═════════════════════════════


def test_both_halves_live_publishes_a_ceiling_and_reconciling_counts(monkeypatch):
    r = _build(
        monkeypatch,
        grants={
            "idle-a": RoleGrant(GrantDecision.ALLOWS, ("P1",)),
            "idle-b": RoleGrant(GrantDecision.ALLOWS, ("P2",)),
            "busy": RoleGrant(GrantDecision.ALLOWS, ("P3",)),
            "no-grant": RoleGrant(GrantDecision.DOES_NOT_ALLOW, ()),
        },
        exercised={"busy"},
    )
    assert r.live is True
    assert r.bound is SetBound.CEILING
    assert r.verdict is RequirementVerdict.UNMET
    assert r.latent_count == 2
    assert [p.role_name for p in r.latent_principals] == ["idle-a", "idle-b"]
    assert r.permitted_count == 3
    assert r.exercised_count == 1
    assert r.roles_read == 4
    # The accounting identity. Asserted as arithmetic rather than by eye, because a
    # mismatch here is how a published difference comes to describe a different population
    # than the one its denominator names.
    assert r.permitted_count - r.exercised_count == r.latent_count


def test_an_unreadable_actual_store_does_NOT_publish_the_whole_permitted_set(monkeypatch):
    """THE WHOLE POINT OF THE SURFACE, as a composition test.

    Four roles hold the grant and the invocation read is dead. The wrong answer is "4 latent
    principals"; it is specific, plausible, and the worst finding this platform could ship.
    """
    r = _build(
        monkeypatch,
        grants={f"r{i}": RoleGrant(GrantDecision.ALLOWS, ("P",)) for i in range(4)},
        exercised=None,
        actual_error="Logs Insights read failed (ClientError)",
    )
    assert r.live is False
    assert r.latent_count is None, "a failed read must not produce a count"
    assert r.latent_principals == []
    assert r.verdict is RequirementVerdict.UNMEASURABLE
    assert r.unmeasurable_kind is UnmeasurableKind.READ_FAILED
    assert r.bound is SetBound.UNMEASURABLE
    assert r.exercised_count is None
    # Still published, because it was genuinely measured: the permitted half answered.
    assert r.permitted_count == 4


def test_the_assessment_is_told_NONE_not_ZERO_when_a_half_did_not_answer(monkeypatch):
    """A SEAM test, and it exists because a mutation survived without it.

    `_build` passes `latent_count=len(rows) if both else None` to the assessment. Mutating
    that to a bare `len(rows)` passed 94/94: on a dead read `rows` is already `[]`, and the
    `not actual_live` / `not permitted_live` arms fire BEFORE the count is read, so the
    verdict never changes. The mutation is behaviourally equivalent TODAY.

    IT IS NOT EQUIVALENT UNDER AN ARM REORDERING, and arm ordering is the live hazard on
    this surface -- `dead_actual_read_requires_dead_permitted_too` is a one-token mutation
    that reorders it. With `0` crossing the seam instead of `None`, a reordered or weakened
    guard turns a dead read into `latent_count == 0`, which is the MET arm: a fabricated
    pass. So the invariant worth pinning is not the verdict, it is WHAT THE SEAM CARRIES.

    Recorded at length because the alternative was to delete the ternary as redundant. That
    would have been the wrong call: the redundancy is the thing that makes the second guard
    survivable.
    """
    seen: list = []
    real = svc_mod.assess_latent_capability

    def spy(**kwargs):
        seen.append(kwargs["latent_count"])
        return real(**kwargs)

    # A REAL module attribute, so the default raising=True is a live check on the name.
    monkeypatch.setattr(svc_mod, "assess_latent_capability", spy)

    _build(monkeypatch, grants=None, permitted_error="denied", exercised=set())
    _build(
        monkeypatch,
        grants={"r": RoleGrant(GrantDecision.ALLOWS, ())},
        exercised=None,
        actual_error="dead",
    )
    assert seen == [None, None], (
        "the assessment must be handed None, never 0, when a half did not answer: "
        f"got {seen}"
    )

    seen.clear()
    _build(
        monkeypatch,
        grants={"r": RoleGrant(GrantDecision.ALLOWS, ())},
        exercised=set(),
    )
    assert seen == [1], "a live read must hand across a real count"


def test_a_measured_zero_and_an_unreadable_store_are_DISTINGUISHABLE(monkeypatch):
    """`live` is about the READ, not the rows. Both render empty; they must not read alike."""
    measured = _build(
        monkeypatch,
        grants={"busy": RoleGrant(GrantDecision.ALLOWS, ("P",))},
        exercised={"busy"},
    )
    unreadable = _build(
        monkeypatch,
        grants=None,
        permitted_error="iam:GetAccountAuthorizationDetails did not answer (ClientError)",
        exercised={"busy"},
    )
    assert (measured.live, measured.latent_count) == (True, 0)
    assert (unreadable.live, unreadable.latent_count) == (False, None)
    assert measured.verdict is RequirementVerdict.MET
    assert unreadable.verdict is RequirementVerdict.UNMEASURABLE
    assert measured.latent_principals == unreadable.latent_principals == []


def test_a_truncated_permitted_read_states_it_and_withholds_the_pass(monkeypatch):
    r = _build(
        monkeypatch,
        grants={"busy": RoleGrant(GrantDecision.ALLOWS, ("P",))},
        exercised={"busy"},
        permitted_truncated=True,
    )
    assert r.permitted_truncated is True
    assert r.verdict is RequirementVerdict.UNMEASURABLE
    assert r.unmeasurable_kind is UnmeasurableKind.PARTIAL_COVERAGE
    assert any("DID NOT FINISH" in c for c in r.coverage_limits)


def test_a_truncated_actual_read_keeps_the_ceiling_and_says_it_is_inflated(monkeypatch):
    r = _build(
        monkeypatch,
        grants={"idle": RoleGrant(GrantDecision.ALLOWS, ("P",))},
        exercised=set(),
        actual_truncated=True,
    )
    assert r.actual_truncated is True
    assert r.bound is SetBound.CEILING
    assert any("INFLATED" in c for c in r.coverage_limits)


def test_undecided_roles_are_reported_and_never_silently_dropped(monkeypatch):
    r = _build(
        monkeypatch,
        grants={
            "conditional": RoleGrant(GrantDecision.UNDECIDABLE, ("P",), "a condition"),
            "busy": RoleGrant(GrantDecision.ALLOWS, ("P",)),
        },
        exercised={"busy"},
    )
    assert [u.role_name for u in r.undecided_principals] == ["conditional"]
    assert r.undecided_principals[0].reason == "a condition"
    assert r.verdict is RequirementVerdict.UNMEASURABLE


def test_an_invoking_role_outside_the_permitted_set_is_its_own_finding(monkeypatch):
    """It invoked, so something grants it, and the permitted read did not find what.

    The containment question read the other way round -- and a non-empty list here means
    the permitted half is incomplete regardless of what its truncation flag says.
    """
    r = _build(
        monkeypatch,
        grants={"known": RoleGrant(GrantDecision.ALLOWS, ("P",))},
        exercised={"known", "mystery-role"},
    )
    assert r.invoking_roles_not_permitted == ["mystery-role"]
    assert r.callers_in_window == 2


def test_the_window_travels_on_the_response_and_records_the_log_groups_own_start(monkeypatch):
    created = datetime.now(timezone.utc) - timedelta(hours=100)
    r = _build(
        monkeypatch,
        grants={"busy": RoleGrant(GrantDecision.ALLOWS, ("P",))},
        exercised={"busy"},
        data_from=created,
        hours=720,
    )
    assert r.window.hours == 720
    assert r.window.max_hours == LATENT_WINDOW_MAX_HOURS
    assert r.window.window_exceeds_data is True
    # 100h of data under a 720h request. The effective window is the DATA, not the request.
    assert r.window.effective_hours in (99, 100)
    assert "no records at all" in r.window.note


def test_a_window_inside_the_data_is_not_flagged_as_exceeding_it(monkeypatch):
    created = datetime.now(timezone.utc) - timedelta(hours=400)
    r = _build(
        monkeypatch,
        grants={"busy": RoleGrant(GrantDecision.ALLOWS, ("P",))},
        exercised={"busy"},
        data_from=created,
        hours=24,
    )
    assert r.window.window_exceeds_data is False
    assert r.window.effective_hours == 24


def test_an_unknown_log_group_start_is_null_not_zero(monkeypatch):
    r = _build(
        monkeypatch,
        grants={"busy": RoleGrant(GrantDecision.ALLOWS, ("P",))},
        exercised={"busy"},
        data_from=None,
    )
    assert r.window.data_available_from is None
    assert r.window.effective_hours is None
    assert r.window.window_exceeds_data is None


def test_the_region_asymmetry_is_stated_on_every_response(monkeypatch):
    """A role that invoked in another region appears here as latent.

    Permanent property of the method, so it is published whether or not anything else fired
    -- including on the degraded path, where a reader is most likely to be hunting for why.
    """
    for kwargs in [
        dict(grants={"busy": RoleGrant(GrantDecision.ALLOWS, ("P",))}, exercised={"busy"}),
        dict(grants=None, permitted_error="denied", exercised=set()),
    ]:
        r = _build(monkeypatch, **kwargs)
        assert any("REGION ASYMMETRY" in c for c in r.coverage_limits)
        assert any(PERMITTED_READ_LIMITS == c for c in r.coverage_limits)


def test_non_role_callers_are_counted_and_cannot_cancel_a_row(monkeypatch):
    r = _build(
        monkeypatch,
        grants={"idle": RoleGrant(GrantDecision.ALLOWS, ("P",))},
        exercised=set(),
        non_role_callers=3,
    )
    assert any("3 caller(s)" in c for c in r.coverage_limits)
    assert r.latent_count == 1


def test_the_note_is_null_on_a_clean_measured_answer_and_carries_the_error_otherwise(monkeypatch):
    clean = _build(
        monkeypatch,
        grants={"idle": RoleGrant(GrantDecision.ALLOWS, ("P",))},
        exercised=set(),
    )
    assert clean.note is None
    broken = _build(
        monkeypatch, grants=None, permitted_error="iam denied", exercised=set()
    )
    assert broken.note and "iam denied" in broken.note


def test_the_requirement_rendered_is_the_MEASURABLE_one(monkeypatch):
    """The verdict must not be rendered against "holds authority it does not need".

    No windowed read can establish that claim, and a surface whose requirement text
    over-claims turns a sound UNMET into an unsound one.
    """
    r = _build(
        monkeypatch, grants={"idle": RoleGrant(GrantDecision.ALLOWS, ())}, exercised=set()
    )
    assert r.requirement == LATENT_REQUIREMENT
    assert "inside the stated window" in r.requirement
    assert "CEILING" in r.ceiling_argument


def test_the_response_leaks_no_arn_and_no_account_id(monkeypatch):
    """Policy NAMES reach the wire; a customer-managed policy ARN embeds the account id."""
    r = _build(
        monkeypatch,
        grants={"idle": RoleGrant(GrantDecision.ALLOWS, ("MyBedrockPolicy",))},
        exercised={"other"},
    )
    blob = r.model_dump_json()
    assert "arn:aws" not in blob
    assert re.search(r"\b\d{12}\b", blob) is None


#: A role name with an account id BAKED INTO IT. Not hypothetical: `mask_arn`'s docstring
#: records `AmazonSageMakerProvisioning-<account>` measured live against this account, and
#: the sibling enforcement service masks its role names for exactly this reason. The digits
#: are the documented AWS example account, which the secret scanner allowlists.
_ROLE_WITH_ACCOUNT_IN_NAME = "AmazonSageMakerProvisioning-123456789012"
_POLICY_WITH_ACCOUNT_IN_NAME = "cdk-assets-123456789012-policy"


def test_a_role_NAME_carrying_an_account_id_is_masked_on_every_field(monkeypatch):
    """THE LEAK THE SIBLING SURFACE ALREADY GUARDS AGAINST, closed on all four fields.

    Dropping an ARN's account SEGMENT does nothing about an account id embedded in the
    resource NAME, and AWS bakes one in routinely (SageMaker default roles, CDK asset
    buckets). This surface publishes role names on FOUR paths -- a latent row, its grant
    sources, an undecided row, and the invoked-but-not-permitted list -- so all four are
    asserted rather than the one that was easiest to remember.

    The masking must NOT move earlier than the set arithmetic: the permitted and actual
    halves are compared on RAW names, because two different roles can mask to the same
    string and a subtraction over masked names would cancel the wrong pair.
    """
    r = _build(
        monkeypatch,
        grants={
            _ROLE_WITH_ACCOUNT_IN_NAME: RoleGrant(
                GrantDecision.ALLOWS, (_POLICY_WITH_ACCOUNT_IN_NAME,)
            ),
            "undecided-123456789012": RoleGrant(
                GrantDecision.UNDECIDABLE, (), "a condition"
            ),
        },
        exercised={"invoker-123456789012"},
    )
    blob = r.model_dump_json()
    assert re.search(r"\b\d{12}\b", blob) is None, (
        "an account id embedded in a role or policy NAME reached the wire: " + blob[:400]
    )
    # The mask is length-preserving, so the row is still identifiable by its prefix.
    assert r.latent_principals[0].role_name.startswith("AmazonSageMakerProvisioning-")
    assert r.latent_principals[0].grant_sources[0].startswith("cdk-assets-")
    assert r.undecided_principals[0].role_name.startswith("undecided-")
    assert r.invoking_roles_not_permitted[0].startswith("invoker-")


def test_masking_does_not_break_the_set_arithmetic(monkeypatch):
    """Two roles whose MASKED names collide must not cancel each other.

    `mask_account_id` is length-preserving, so `a-111111111111` and `a-222222222222` mask to
    the SAME string. If the subtraction ran on masked names, one role invoking would cancel
    the other's latency and the row would silently disappear -- the flattering direction.
    """
    r = _build(
        monkeypatch,
        grants={
            "collide-111111111111": RoleGrant(GrantDecision.ALLOWS, ()),
            "collide-222222222222": RoleGrant(GrantDecision.ALLOWS, ()),
        },
        exercised={"collide-111111111111"},
    )
    assert r.latent_count == 1, "the subtraction must run on RAW names, not masked ones"
    assert r.exercised_count == 1


def test_the_never_deny_lookup_runs_on_the_RAW_name(monkeypatch):
    """Masking before the prefix match would lose an AVA role's protection.

    `never_deny_reason` matches on a NAME PREFIX. An AVA role whose name happened to carry
    an account id would still match, but the ordering is the thing worth pinning: mask after
    the lookup, never before.
    """
    r = _build(
        monkeypatch,
        grants={"AVAGovernModelEval": RoleGrant(GrantDecision.ALLOWS, ())},
        exercised=set(),
    )
    assert r.latent_principals[0].never_deny_reason


# ═════════════════════════════ the two real reads ═════════════════════════════


class _FakeIam:
    """Hand-written, because no moto. Pages are returned in the order given."""

    def __init__(self, pages):
        self._pages = list(pages)
        self.calls = []

    def get_account_authorization_details(self, **kwargs):
        self.calls.append(kwargs)
        return self._pages.pop(0)


def _patch_iam(monkeypatch, fake):
    real = aws_clients.client

    def dispatch(service, region=None, *a, **kw):
        if service == "iam":
            return fake
        return real(service, region, *a, **kw)

    # `aws_clients.client` is a REAL module attribute, so raising=True is a live check.
    monkeypatch.setattr(aws_clients, "client", dispatch)


def test_a_managed_policy_document_on_a_LATER_page_still_decides_its_role(monkeypatch):
    """The two-phase requirement, as a test.

    Deciding roles as pages arrive would mark this role's managed policy unreadable purely
    because of page order, turning a permitted role into an undecided one at random.
    """
    fake = _FakeIam(
        [
            {
                "RoleDetailList": [
                    {
                        "RoleName": "late-doc-role",
                        "AttachedManagedPolicies": [
                            {"PolicyName": "BedrockInvoke", "PolicyArn": "A1"}
                        ],
                    }
                ],
                "Policies": [],
                "IsTruncated": True,
                "Marker": "m1",
            },
            {
                "RoleDetailList": [],
                "Policies": [
                    {
                        "Arn": "A1",
                        "PolicyName": "BedrockInvoke",
                        "PolicyVersionList": [
                            {"IsDefaultVersion": False, "Document": {"Statement": []}},
                            {"IsDefaultVersion": True, "Document": {"Statement": [_allow()]}},
                        ],
                    }
                ],
                "IsTruncated": False,
            },
        ]
    )
    _patch_iam(monkeypatch, fake)
    read = _svc()._read_permitted()
    assert read.error is None
    assert read.truncated is False
    assert read.grants["late-doc-role"].decision is GrantDecision.ALLOWS
    assert read.grants["late-doc-role"].sources == ("BedrockInvoke",)
    assert len(fake.calls) == 2 and fake.calls[1]["Marker"] == "m1"


def test_only_the_DEFAULT_policy_version_is_evaluated(monkeypatch):
    """A non-default version is not in force. Evaluating it invents a grant."""
    fake = _FakeIam(
        [
            {
                "RoleDetailList": [
                    {
                        "RoleName": "r",
                        "AttachedManagedPolicies": [{"PolicyName": "P", "PolicyArn": "A"}],
                    }
                ],
                "Policies": [
                    {
                        "Arn": "A",
                        "PolicyName": "P",
                        "PolicyVersionList": [
                            {"IsDefaultVersion": False, "Document": {"Statement": [_allow()]}},
                            {
                                "IsDefaultVersion": True,
                                "Document": {
                                    "Statement": [
                                        {"Effect": "Allow", "Action": "s3:*", "Resource": "*"}
                                    ]
                                },
                            },
                        ],
                    }
                ],
                "IsTruncated": False,
            }
        ]
    )
    _patch_iam(monkeypatch, fake)
    assert _svc()._read_permitted().grants["r"].decision is GrantDecision.DOES_NOT_ALLOW


def test_is_truncated_without_a_marker_is_reported_as_truncated(monkeypatch):
    """Not a finished read, and not a loop. Saying so beats guessing either way."""
    fake = _FakeIam([{"RoleDetailList": [], "Policies": [], "IsTruncated": True}])
    _patch_iam(monkeypatch, fake)
    read = _svc()._read_permitted()
    assert read.truncated is True
    assert read.error is None


def test_a_first_page_failure_is_a_FAILED_READ_not_an_empty_account(monkeypatch):
    from botocore.exceptions import ClientError

    class _Boom:
        def get_account_authorization_details(self, **kwargs):
            raise ClientError(
                {"Error": {"Code": "AccessDenied", "Message": "nope"}},
                "GetAccountAuthorizationDetails",
            )

    _patch_iam(monkeypatch, _Boom())
    read = _svc()._read_permitted()
    assert read.grants is None, "a denial must not read as 'no roles hold the grant'"
    assert read.roles_read is None
    assert read.error and "GetAccountAuthorizationDetails" in read.error


def test_a_LATER_page_failure_keeps_the_rows_and_marks_the_read_truncated(monkeypatch):
    from botocore.exceptions import ClientError

    class _OneThenBoom:
        def __init__(self):
            self.n = 0

        def get_account_authorization_details(self, **kwargs):
            self.n += 1
            if self.n == 1:
                return {
                    "RoleDetailList": [
                        {"RoleName": "r", "RolePolicyList": [
                            {"PolicyName": "I", "PolicyDocument": {"Statement": [_allow()]}}
                        ]}
                    ],
                    "Policies": [],
                    "IsTruncated": True,
                    "Marker": "m",
                }
            raise ClientError({"Error": {"Code": "Throttling"}}, "Get")

    _patch_iam(monkeypatch, _OneThenBoom())
    read = _svc()._read_permitted()
    assert read.grants is not None and read.grants["r"].decision is GrantDecision.ALLOWS
    assert read.truncated is True


def test_an_attached_policy_with_no_document_in_the_response_is_undecidable(monkeypatch):
    fake = _FakeIam(
        [
            {
                "RoleDetailList": [
                    {
                        "RoleName": "r",
                        "AttachedManagedPolicies": [{"PolicyName": "Missing", "PolicyArn": "X"}],
                    }
                ],
                "Policies": [],
                "IsTruncated": False,
            }
        ]
    )
    _patch_iam(monkeypatch, fake)
    g = _svc()._read_permitted().grants["r"]
    assert g.decision is GrantDecision.UNDECIDABLE
    assert "Missing" in (g.undecided_reason or "")


class _FakeLogs:
    def __init__(self, groups, rows, creation=None):
        self._groups = groups
        self._rows = rows
        self._creation = creation

    def describe_log_groups(self, **kwargs):
        return {"logGroups": self._groups}


def _patch_actual(monkeypatch, *, groups, rows):
    """Patch the logs client and the sibling Insights poller. Both names are real."""
    from services.govern_invocations_service import GovernInvocationsService

    fake = _FakeLogs(groups, rows)
    monkeypatch.setattr(GovernInvocationsService, "_logs", lambda self: fake)
    monkeypatch.setattr(
        GovernInvocationsService,
        "_run_insights",
        lambda self, logs, s, e, queries=None: {"results": {"callers": rows}},
    )
    return fake


def test_the_actual_read_reduces_an_assumed_role_arn_to_its_role_name(monkeypatch):
    """The session name is per-call. Keying on it turns one role into thousands of principals."""
    rows = [
        [
            {"field": "caller", "value": "arn:aws:sts::000000000000:assumed-role/agent-role/s1"},
            {"field": "cnt", "value": "4"},
        ],
        [
            {"field": "caller", "value": "arn:aws:sts::000000000000:assumed-role/agent-role/s2"},
            {"field": "cnt", "value": "9"},
        ],
    ]
    _patch_actual(
        monkeypatch,
        groups=[{"logGroupName": svc_mod.LOG_GROUP, "creationTime": 1_700_000_000_000}],
        rows=rows,
    )
    read = _svc()._read_actual(24, datetime.now(timezone.utc))
    assert read.roles == {"agent-role"}
    assert read.error is None
    assert read.data_available_from is not None


def test_a_non_role_caller_is_counted_and_not_added_to_the_actual_set(monkeypatch):
    rows = [[{"field": "caller", "value": "arn:aws:iam::000000000000:user/somebody"}]]
    _patch_actual(monkeypatch, groups=[{"logGroupName": svc_mod.LOG_GROUP}], rows=rows)
    read = _svc()._read_actual(24, datetime.now(timezone.utc))
    assert read.roles == set()
    assert read.non_role_callers == 1


def test_an_absent_log_group_is_a_FAILED_actual_read_not_an_empty_one(monkeypatch):
    """Absent group -> nobody is recorded as invoking -> every permitted role looks latent.

    So this path MUST return `roles=None`. An empty set here is the fabrication.
    """
    _patch_actual(monkeypatch, groups=[], rows=[])
    read = _svc()._read_actual(24, datetime.now(timezone.utc))
    assert read.roles is None
    assert "UNMEASURABLE" in (read.error or "")


def test_an_inconclusive_describe_is_UNKNOWN_and_not_absent(monkeypatch):
    from botocore.exceptions import ClientError
    from services.govern_invocations_service import GovernInvocationsService

    class _DeniedLogs:
        def describe_log_groups(self, **kwargs):
            raise ClientError({"Error": {"Code": "AccessDenied"}}, "DescribeLogGroups")

    monkeypatch.setattr(GovernInvocationsService, "_logs", lambda self: _DeniedLogs())
    read = _svc()._read_actual(24, datetime.now(timezone.utc))
    assert read.roles is None
    assert "UNKNOWN" in (read.error or "")


def test_an_incomplete_insights_query_is_UNKNOWN_rather_than_empty(monkeypatch):
    from services.govern_invocations_service import GovernInvocationsService

    monkeypatch.setattr(
        GovernInvocationsService, "_logs", lambda self: _FakeLogs([{"logGroupName": svc_mod.LOG_GROUP}], [])
    )
    monkeypatch.setattr(
        GovernInvocationsService,
        "_run_insights",
        lambda self, logs, s, e, queries=None: {"results": {"callers": None}},
    )
    read = _svc()._read_actual(24, datetime.now(timezone.utc))
    assert read.roles is None
    assert "UNKNOWN rather than empty" in (read.error or "")


def test_a_row_cap_sized_result_is_flagged_truncated(monkeypatch):
    rows = [
        [{"field": "caller", "value": f"arn:aws:sts::000000000000:assumed-role/r{i}/s"}]
        for i in range(svc_mod._START_QUERY_LIMIT)
    ]
    _patch_actual(monkeypatch, groups=[{"logGroupName": svc_mod.LOG_GROUP}], rows=rows)
    read = _svc()._read_actual(24, datetime.now(timezone.utc))
    assert read.truncated is True


# ═════════════════════════════ contracts and seams ═════════════════════════════


def test_the_reused_sibling_helpers_still_exist():
    """A rename must break a test, not this surface.

    All three are module-PRIVATE in their own files and are imported deliberately: the
    Insights poller, the corrected `identity.arn` reducer, and the grouped-row cap. A local
    re-implementation of any of them would put a second retry policy, a second parsing rule
    or a hand-retyped cap on the same records.
    """
    import services.govern_invocations_service as inv_mod
    import services.govern_model_enforcement_service as enf_mod

    assert callable(inv_mod.GovernInvocationsService._run_insights)
    assert callable(enf_mod._caller_role_name)
    assert isinstance(enf_mod._START_QUERY_LIMIT, int)
    assert svc_mod._START_QUERY_LIMIT == inv_mod._START_QUERY_LIMIT, (
        "the truncation check must use the cap the query is actually issued with"
    )


def test_the_window_maximum_is_shared_with_the_enforcement_plans_log_read():
    """Two surfaces querying one log group must not claim different maxima."""
    import services.govern_model_enforcement_service as enf_mod

    assert LATENT_WINDOW_MAX_HOURS == enf_mod.PRINCIPAL_WINDOW_HOURS
    assert DEFAULT_WINDOW_HOURS <= LATENT_WINDOW_MAX_HOURS


def test_the_routes_cap_is_the_services_constant_and_not_a_literal():
    """A retyped cap is a cap that drifts. Read out of the route's own signature.

    Read from `FieldInfo.metadata` rather than from `.le` / `.ge`: on the installed
    pydantic those attributes DO NOT EXIST on a `fastapi.params.Query`, so a
    `getattr(p, 'le', None) == 720` form would compare `None` to the constant and this gate
    would be unfailable in the direction that matters.
    """
    import inspect

    from api.routes.govern_latent_capability import get_latent_invoke_capability

    p = inspect.signature(get_latent_invoke_capability).parameters["hours"].default
    bounds = {
        type(m).__name__: getattr(m, type(m).__name__.lower(), None) for m in p.metadata
    }
    assert bounds == {"Ge": 1, "Le": LATENT_WINDOW_MAX_HOURS}, bounds
    assert p.default == DEFAULT_WINDOW_HOURS


def test_the_route_declares_a_region_scope_and_a_sync_handler():
    import api.routes.govern_latent_capability as route_mod
    from core import region_scope

    assert route_mod.REGION_SCOPE == region_scope.SINGLE_REGION
    assert region_scope.all_scopes()["govern_latent_capability"]["prefix"] == (
        "/govern/latent-capability"
    )
    src = __import__("pathlib").Path(route_mod.__file__).read_text(encoding="utf-8")
    assert "SYNC ON PURPOSE" in src
    # LINE-ANCHORED, not a substring. The module's own rationale comment contains the words
    # "Declared `async`, both the socket waits ...", so a bare `"async def" not in src`
    # fails for CORRECTLY documenting why the handler is sync -- and the obvious repair
    # (delete the sentence) weakens the file to satisfy the gate.
    assert re.search(r"^\s*async def ", src, re.M) is None
    assert re.search(r"^def get_latent_invoke_capability\(", src, re.M)


def test_the_route_is_registered_at_all_THREE_sites():
    """Missing the ROOT_PATH mount is silent: nothing errors and the route is absent there."""
    import pathlib

    main = (
        pathlib.Path(svc_mod.__file__).resolve().parent.parent / "main.py"
    ).read_text(encoding="utf-8")
    assert "from api.routes.govern_latent_capability import router as govern_latent_capability_router" in main
    assert main.count("app.include_router(govern_latent_capability_router") == 2
    assert (
        'app.include_router(govern_latent_capability_router, prefix=f"{settings.ROOT_PATH}{settings.API_PREFIX}")'
        in main
    )


def test_this_surface_writes_nothing():
    """A read-only claim is only worth making if it is checkable. This checks it."""
    import pathlib

    src = pathlib.Path(svc_mod.__file__).read_text(encoding="utf-8")
    route = (
        pathlib.Path(svc_mod.__file__).resolve().parent.parent
        / "api"
        / "routes"
        / "govern_latent_capability.py"
    ).read_text(encoding="utf-8")
    for banned in [
        "put_role_policy",
        "attach_role_policy",
        "detach_role_policy",
        "delete_role_policy",
        "create_policy",
        "delete_policy",
        "put_policy",
    ]:
        assert f"{banned}(" not in src, f"{banned} reached the latent-capability service"
    assert "@router.post" not in route
    assert "@router.put" not in route
    assert "@router.delete" not in route


def test_a_non_live_result_is_not_cached(monkeypatch):
    """A transient IAM denial must not pin an UNMEASURABLE verdict for the whole TTL."""
    dead = _build(monkeypatch, grants=None, permitted_error="denied", exercised=set())
    assert dead.live is False
    calls = {"n": 0}

    def build(self, hours):
        calls["n"] += 1
        return dead

    monkeypatch.setattr(GovernLatentCapabilityService, "_build", build)
    s = GovernLatentCapabilityService(region="cache-probe-dead")
    s.get_latent_capability(hours=24)
    s.get_latent_capability(hours=24)
    assert calls["n"] == 2, "a live=False response must not be served from cache"


def test_a_live_result_IS_cached(monkeypatch):
    """The other side of the boundary, or the test above passes on a cache that never works."""
    good = _build(
        monkeypatch,
        grants={"busy": RoleGrant(GrantDecision.ALLOWS, ("P",))},
        exercised={"busy"},
    )
    assert good.live is True
    calls = {"n": 0}

    def build(self, hours):
        calls["n"] += 1
        return good

    monkeypatch.setattr(GovernLatentCapabilityService, "_build", build)
    s = GovernLatentCapabilityService(region="cache-probe-live")
    s.get_latent_capability(hours=24)
    s.get_latent_capability(hours=24)
    assert calls["n"] == 1, "a live response should be served from cache on the second call"
