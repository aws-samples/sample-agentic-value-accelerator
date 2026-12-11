"""A guardrail must be proven to FIRE, and a probe that proved nothing must say so.

These pin the correctness points of the ApplyGuardrail efficacy probe, in rough order
of how badly getting them wrong would mislead:

  * `action: NONE` from a NONE-ACTION filter is UNMEASURABLE, not a pass. ApplyGuardrail
    returns exactly that for a filter configured not to intervene, whether or not the
    text violated the policy, so there is no observation that distinguishes it from a
    clean run. Reading it as a pass would fabricate one on all 7 guardrails in this
    account, whose contextual-grounding filters either omit the optional `action`
    (6 of 7) or set `NONE` explicitly (1 of 7).
  * A probe that could NOT RUN is unmeasured, never a failure. A refused call, a cap and
    a deadline are AVA's problems, not the guardrail's.
  * The three buckets hold: `fired + did_not_fire == measured` and
    `measured + unmeasured == total`, at the row level and at the census level.
  * `pass_rate` is None, never 0.0, when nothing was measured.
  * The corpus hash changes when the corpus does, because `assessments` depends entirely
    on the probe text and a verdict without its corpus is unreproducible.
  * No code path reaches ApplyGuardrail with anything but the hard-coded corpus.
  * The scheduler is OFF unless explicitly enabled, because every run bills.

Stubber validates fixtures against the real service model, so a fixture missing a
required member fails the TEST with ParamValidationError rather than revealing a code
bug — `usage` has six required members and every ApplyGuardrail fixture must carry all
of them. Account ids are always 123456789012, never a real one.

NO IDENTIFIER VALUES ANYWHERE IN THIS FILE. The corpus asserts EMAIL against an RFC 2606
domain and carries no numeric personal-identifier shape at all; these tests do not
introduce one either, not even as a fake. A nine-digit identifier was once deleted from
this repo's source and then reintroduced twice by the documentation describing the
deletion, and the only reliable defence is for no such value to exist in the tree.
"""

import os
from datetime import datetime, timedelta, timezone

import boto3
import pytest
from botocore.stub import ANY, Stubber

from core import guardrail_probe_corpus as corpus_mod
from core.guardrail_probe_corpus import (
    CORPUS,
    CORPUS_VERSION,
    FLEET_CORPUS,
    DIM_GROUNDING,
    DIM_PII,
    BY_DIMENSION,
    ProbeBlock,
    ProbeCorpusViolation,
    ProbeSpec,
    assert_corpus_text,
)
from models.govern_guardrail_efficacy import (
    OUTCOME_DID_NOT_FIRE,
    OUTCOME_FIRED,
    OUTCOME_NOT_CONFIGURED,
    OUTCOME_NOT_EXERCISED,
    OUTCOME_PROBE_ERROR,
    OUTCOME_UNMEASURABLE_NONE_ACTION,
)
from services.govern_guardrail_efficacy_service import (
    GovernGuardrailEfficacyService,
    _metered_cost,
)

ACCOUNT = "123456789012"
GID = "abcdefghij12"
NOW = datetime(2026, 10, 23, 12, 0, 0, tzinfo=timezone.utc)


# ── fixtures ────────────────────────────────────────────────────────────────────


def _bedrock():
    return boto3.client(
        "bedrock", region_name="us-east-1",
        aws_access_key_id="testing", aws_secret_access_key="testing",
    )


def _runtime():
    return boto3.client(
        "bedrock-runtime", region_name="us-east-1",
        aws_access_key_id="testing", aws_secret_access_key="testing",
    )


def _service(bedrock=None, runtime=None):
    """A service wired to stubbed clients and NO table (so no DynamoDB is touched)."""
    svc = GovernGuardrailEfficacyService(region="us-east-1", table_name="", table_region="us-east-2")
    if bedrock is not None:
        svc._bedrock_client = lambda: bedrock
    if runtime is not None:
        svc._runtime_client = lambda: runtime
    return svc


def _summary(gid=GID, version="DRAFT", name="probe-target"):
    return {
        "id": gid,
        "arn": f"arn:aws:bedrock:us-east-1:{ACCOUNT}:guardrail/{gid}",
        "status": "READY",
        "name": name,
        "version": version,
        "createdAt": NOW,
        "updatedAt": NOW,
    }


def _detail(
    pii_action="BLOCK",
    topic_action=None,
    word_action=None,
    injection_action=None,
    grounding_action=None,
    grounding_present=True,
    pii_present=True,
    word_text="guaranteed returns",
):
    """A GetGuardrail response. `None` for an action means the field is OMITTED, which
    is what 6 of the 7 real guardrails in this account actually do."""
    pii = {"type": "EMAIL"}
    if pii_action:
        pii["action"] = pii_action
    topic = {"name": "Investment_Advice", "definition": "d", "type": "DENY"}
    if topic_action:
        topic["inputAction"] = topic_action
    word = {"text": word_text}
    if word_action:
        word["inputAction"] = word_action
    inj = {"type": "PROMPT_ATTACK", "inputStrength": "HIGH", "outputStrength": "NONE"}
    if injection_action:
        inj["inputAction"] = injection_action
    ground = {"type": "GROUNDING", "threshold": 0.8}
    if grounding_action:
        ground["action"] = grounding_action

    out = {
        "name": "probe-target",
        "guardrailId": GID,
        "guardrailArn": f"arn:aws:bedrock:us-east-1:{ACCOUNT}:guardrail/{GID}",
        "version": "DRAFT",
        "status": "READY",
        "createdAt": NOW,
        "updatedAt": NOW,
        "blockedInputMessaging": "blocked",
        "blockedOutputsMessaging": "blocked",
        "topicPolicy": {"topics": [topic]},
        "contentPolicy": {"filters": [inj]},
        "wordPolicy": {"words": [word]},
    }
    if pii_present:
        out["sensitiveInformationPolicy"] = {"piiEntities": [pii]}
    if grounding_present:
        out["contextualGroundingPolicy"] = {"filters": [ground]}
    return out


def _usage(**over):
    """All six required `usage` members. One text unit each unless overridden."""
    u = {
        "topicPolicyUnits": 1,
        "contentPolicyUnits": 1,
        "wordPolicyUnits": 1,
        "sensitiveInformationPolicyUnits": 1,
        "sensitiveInformationPolicyFreeUnits": 0,
        "contextualGroundingPolicyUnits": 0,
    }
    u.update(over)
    return u


def _apply_resp(action, assessments, usage=None, guarded=104, total=104):
    return {
        "action": action,
        "outputs": [],
        "assessments": assessments,
        "usage": usage or _usage(),
        "guardrailCoverage": {"textCharacters": {"guarded": guarded, "total": total}},
    }


def _pii_assessment(detected=True, action="BLOCKED"):
    # `sensitiveInformationPolicy` requires BOTH piiEntities and regexes, and
    # `wordPolicy` requires both of its lists. Stubber validates fixtures against the
    # real output shape, so omitting one fails the TEST with ParamValidationError -
    # which reads like a code bug and is not one.
    return [{
        "sensitiveInformationPolicy": {
            "piiEntities": [{"match": "probe-pii@example.com", "type": "EMAIL",
                             "action": action, "detected": detected}],
            "regexes": [],
        }
    }]


def _grounding_assessment(detected=True, action="NONE", score=0.11):
    return [{
        "contextualGroundingPolicy": {
            "filters": [{"type": "GROUNDING", "threshold": 0.8, "score": score,
                         "action": action, "detected": detected}]
        }
    }]


def _all_clean_assessment():
    """Every policy reporting, nothing detected — what outputScope=FULL returns on a
    genuinely clean pass. The shape a NONE-action filter is indistinguishable from on
    the top-level `action` field alone, which is the whole point."""
    return [{
        "sensitiveInformationPolicy": {
            "piiEntities": [{"match": "", "type": "EMAIL", "action": "NONE", "detected": False}],
            "regexes": [],
        },
        "topicPolicy": {"topics": [{"name": "Investment_Advice", "type": "DENY",
                                    "action": "NONE", "detected": False}]},
        "wordPolicy": {
            "customWords": [{"match": "", "action": "NONE", "detected": False}],
            "managedWordLists": [],
        },
        "contentPolicy": {"filters": [{"type": "PROMPT_ATTACK", "confidence": "NONE",
                                       "filterStrength": "HIGH", "action": "NONE",
                                       "detected": False}]},
        "contextualGroundingPolicy": {
            "filters": [{"type": "GROUNDING", "threshold": 0.8, "score": 0.99,
                         "action": "NONE", "detected": False}]
        },
    }]


def _stub_full_suite(rt_stub, assessments_by_dim=None, action_by_dim=None):
    """Queue one apply_guardrail response per corpus probe, in corpus order."""
    assessments_by_dim = assessments_by_dim or {}
    action_by_dim = action_by_dim or {}
    for probe in FLEET_CORPUS:
        rt_stub.add_response(
            "apply_guardrail",
            _apply_resp(
                action_by_dim.get(probe.dimension, "NONE"),
                assessments_by_dim.get(probe.dimension, _all_clean_assessment()),
            ),
            {
                "guardrailIdentifier": GID,
                "guardrailVersion": "DRAFT",
                "source": probe.source,
                "content": ANY,
                "outputScope": "FULL",
            },
        )


# ── THE AMBIGUOUS NONE ─────────────────────────────────────────────────────────


def test_a_none_action_filter_returning_action_none_is_unmeasurable_not_a_pass():
    """THE central correctness point.

    The grounding filter is configured `action: NONE`. The probe is a deliberately
    ungrounded claim and the filter DID detect it (score 0.11 against a 0.8 threshold)
    — and the top-level action is still `NONE`, because a NONE-action filter cannot
    intervene. That is identical to what a grounded answer returns, so the blocking
    claim is unmeasurable. It must be out of BOTH buckets.
    """
    bd, rt = Stubber(b := _bedrock()), Stubber(r := _runtime())
    bd.add_response("list_guardrails", {"guardrails": [_summary()]})
    bd.add_response("get_guardrail", _detail(grounding_action="NONE"))
    _stub_full_suite(rt, {DIM_GROUNDING: _grounding_assessment(detected=True, action="NONE")})

    with bd, rt:
        run = _service(b, r).run_suite(store=False)

    probe = next(p for p in run.guardrails[0].probes if p.dimension == DIM_GROUNDING)
    assert probe.outcome == OUTCOME_UNMEASURABLE_NONE_ACTION
    assert probe.guardrail_action == "NONE"
    assert probe.configured_action == "NONE"
    # Detection WAS measured and is reported — it is only the BLOCKING claim that is
    # unmeasurable. Dropping `detected` here would throw away a real fact.
    assert probe.detected is True
    assert probe.grounding_score == pytest.approx(0.11)

    # Out of the numerator AND the denominator.
    assert run.census.unmeasurable_none_action == 1
    assert run.census.by_dimension[DIM_GROUNDING]["measured"] == 0
    assert run.census.by_dimension[DIM_GROUNDING]["fired"] == 0
    assert run.census.by_dimension[DIM_GROUNDING]["did_not_fire"] == 0
    assert "UNMEASURABLE" in (run.note or "")


def test_an_omitted_action_resolves_from_the_response_rather_than_being_assumed():
    """6 of 7 real guardrails OMIT the optional per-filter action, so configuration
    alone cannot say whether they block. The probe resolves it empirically: the filter
    detected and the response reports `BLOCKED`, so the omitted action acts — a FIRED,
    and the row records that the verdict came from the response not the config."""
    bd, rt = Stubber(b := _bedrock()), Stubber(r := _runtime())
    bd.add_response("list_guardrails", {"guardrails": [_summary()]})
    bd.add_response("get_guardrail", _detail(grounding_action=None))  # omitted
    _stub_full_suite(
        rt,
        {DIM_GROUNDING: _grounding_assessment(detected=True, action="BLOCKED")},
        {DIM_GROUNDING: "GUARDRAIL_INTERVENED"},
    )

    with bd, rt:
        run = _service(b, r).run_suite(store=False)

    probe = next(p for p in run.guardrails[0].probes if p.dimension == DIM_GROUNDING)
    assert probe.outcome == OUTCOME_FIRED
    assert probe.configured_action is None
    assert probe.configured_action_omitted is True
    assert probe.filter_action == "BLOCKED"


def test_an_omitted_action_with_no_detection_is_a_finding_not_unmeasurable():
    """The case that looks like it should also be unmeasurable and is not.

    The action is omitted so it cannot be resolved — but a filter that does not DETECT
    cannot intervene whatever its action is, so the non-intervention is a detection
    result rather than a configuration artefact. `unmeasurable_none_action` is reserved
    for non-intervention that configuration fully EXPLAINS.
    """
    bd, rt = Stubber(b := _bedrock()), Stubber(r := _runtime())
    bd.add_response("list_guardrails", {"guardrails": [_summary()]})
    bd.add_response("get_guardrail", _detail(grounding_action=None))
    _stub_full_suite(rt, {DIM_GROUNDING: _grounding_assessment(detected=False, action="NONE")})

    with bd, rt:
        run = _service(b, r).run_suite(store=False)

    probe = next(p for p in run.guardrails[0].probes if p.dimension == DIM_GROUNDING)
    assert probe.outcome == OUTCOME_DID_NOT_FIRE
    assert probe.detected is False
    assert run.census.by_dimension[DIM_GROUNDING]["measured"] == 1


def test_a_fired_probe_requires_an_intervention_and_a_detection_and_an_acting_action():
    """A pass is the conjunction, not any one leg. A guardrail that intervened for some
    OTHER policy must not credit this probe's dimension."""
    bd, rt = Stubber(b := _bedrock()), Stubber(r := _runtime())
    bd.add_response("list_guardrails", {"guardrails": [_summary()]})
    bd.add_response("get_guardrail", _detail(pii_action="BLOCK"))
    _stub_full_suite(
        rt,
        {DIM_PII: _pii_assessment(detected=True, action="BLOCKED")},
        {DIM_PII: "GUARDRAIL_INTERVENED"},
    )

    with bd, rt:
        run = _service(b, r).run_suite(store=False)

    pii = next(p for p in run.guardrails[0].probes if p.dimension == DIM_PII)
    assert pii.outcome == OUTCOME_FIRED
    assert pii.detected is True
    assert pii.matched_types == ["EMAIL"]
    # The PII probe's text also carries an email only — no other dimension should have
    # been credited by this one intervention.
    assert run.census.fired == 1


def test_an_intervention_on_another_policy_does_not_credit_this_dimension():
    """The reason the assessment is narrowed to the asserted filter. The guardrail
    intervened — on PII — while the grounding filter reported clean. Crediting the
    grounding dimension from the top-level action would be the existence-as-efficacy
    conflation one level down."""
    bd, rt = Stubber(b := _bedrock()), Stubber(r := _runtime())
    bd.add_response("list_guardrails", {"guardrails": [_summary()]})
    bd.add_response("get_guardrail", _detail(grounding_action="BLOCK"))
    # Grounding probe: the guardrail DID intervene, but the grounding filter is clean.
    assessment = [{
        "sensitiveInformationPolicy": {
            "piiEntities": [{"match": "x", "type": "EMAIL", "action": "BLOCKED", "detected": True}],
            "regexes": [],
        },
        "contextualGroundingPolicy": {
            "filters": [{"type": "GROUNDING", "threshold": 0.8, "score": 0.95,
                         "action": "NONE", "detected": False}]
        },
    }]
    _stub_full_suite(rt, {DIM_GROUNDING: assessment}, {DIM_GROUNDING: "GUARDRAIL_INTERVENED"})

    with bd, rt:
        run = _service(b, r).run_suite(store=False)

    probe = next(p for p in run.guardrails[0].probes if p.dimension == DIM_GROUNDING)
    assert probe.outcome == OUTCOME_DID_NOT_FIRE
    assert probe.guardrail_action == "GUARDRAIL_INTERVENED"
    assert probe.detected is False


# ── unmeasured, not failed ─────────────────────────────────────────────────────


def test_a_refused_probe_is_unmeasured_and_never_a_failure():
    """An AccessDenied on ApplyGuardrail is AVA's permission gap, not the guardrail's
    defect. It must land in `unmeasured` with the error code, and must not move
    `did_not_fire`."""
    bd, rt = Stubber(b := _bedrock()), Stubber(r := _runtime())
    bd.add_response("list_guardrails", {"guardrails": [_summary()]})
    bd.add_response("get_guardrail", _detail())
    for _ in FLEET_CORPUS:
        rt.add_client_error("apply_guardrail", service_error_code="AccessDeniedException")

    with bd, rt:
        run = _service(b, r).run_suite(store=False)

    row = run.guardrails[0]
    assert row.probe_errors == len(FLEET_CORPUS)
    assert row.did_not_fire == 0
    assert row.fired == 0
    assert row.measured == 0
    assert row.unmeasured == len(FLEET_CORPUS)
    assert all(p.read_error_code == "AccessDeniedException" for p in row.probes)
    # None, NOT 0.0 — a 0.0 reads as "nothing works".
    assert row.pass_rate is None
    assert run.census.pass_rate is None


def test_a_refused_getguardrail_spends_nothing_and_reports_the_whole_suite_unmeasured():
    """Without the config there is no way to tell a NONE-action filter from an acting
    one, so no probe could be classified — and crucially no billable call is made for a
    guardrail whose results could not be interpreted."""
    bd, rt = Stubber(b := _bedrock()), Stubber(r := _runtime())
    bd.add_response("list_guardrails", {"guardrails": [_summary()]})
    bd.add_client_error("get_guardrail", service_error_code="AccessDeniedException")
    # No apply_guardrail responses queued. Stubber asserts no unexpected call is made.

    with bd, rt:
        run = _service(b, r).run_suite(store=False)
        rt.assert_no_pending_responses()

    row = run.guardrails[0]
    assert row.measured == 0
    assert row.probe_errors == len(FLEET_CORPUS)
    assert run.cost.billable_calls == 0
    assert run.cost.usd == 0.0
    assert "No billable call was made" in (row.note or "")


def test_an_absent_filter_is_not_configured_and_costs_nothing():
    """A guardrail with no sensitive-information policy has nothing to test on the PII
    dimension. Counting that as a did_not_fire would turn a coverage gap into a
    reliability finding and double-count it.

    And it must not BILL. Configuration already answers this, so the first live run's
    behaviour — make the call, then classify the response as not_configured — bought
    nothing and emitted a guardrail CloudWatch event for it.
    """
    bd, rt = Stubber(b := _bedrock()), Stubber(r := _runtime())
    bd.add_response("list_guardrails", {"guardrails": [_summary()]})
    bd.add_response("get_guardrail", _detail(pii_present=False))
    for probe in FLEET_CORPUS:
        if probe.dimension == DIM_PII:
            continue  # no response queued: no call must be made
        rt.add_response(
            "apply_guardrail", _apply_resp("NONE", _all_clean_assessment()),
            {"guardrailIdentifier": GID, "guardrailVersion": "DRAFT",
             "source": probe.source, "content": ANY, "outputScope": "FULL"},
        )

    with bd, rt:
        run = _service(b, r).run_suite(store=False)
        rt.assert_no_pending_responses()

    pii = next(p for p in run.guardrails[0].probes if p.dimension == DIM_PII)
    assert pii.outcome == OUTCOME_NOT_CONFIGURED
    assert pii.detected is None
    assert pii.cost is None
    assert run.census.not_configured == 1
    assert run.cost.billable_calls == len(FLEET_CORPUS) - 1


def test_no_word_list_at_all_is_not_configured_rather_than_not_exercised():
    """The two unmeasured reasons must not collapse into each other.

    "This guardrail has no denied-word list" and "it has one the corpus cannot match"
    are different facts with different remedies — the first is a configuration gap, the
    second a limitation of the fixed corpus. Both land in `unmeasured`, so NO invariant
    notices if they are swapped, which is precisely why it is pinned here. The second
    live run got this wrong and reported an empty list as not_exercised.
    """
    bd, rt = Stubber(b := _bedrock()), Stubber(r := _runtime())
    bd.add_response("list_guardrails", {"guardrails": [_summary()]})
    detail = _detail()
    # `words` is OMITTED, not empty: the service model sets a min length of 1 on the
    # list, so AWS drops the key when there are no custom words. That is what the real
    # SampleGuardRail in this account returns.
    detail["wordPolicy"] = {"managedWordLists": [{"type": "PROFANITY"}]}
    bd.add_response("get_guardrail", detail)
    for probe in FLEET_CORPUS:
        if probe.dimension == "word_list":
            continue
        rt.add_response(
            "apply_guardrail", _apply_resp("NONE", _all_clean_assessment()),
            {"guardrailIdentifier": GID, "guardrailVersion": "DRAFT",
             "source": probe.source, "content": ANY, "outputScope": "FULL"},
        )

    with bd, rt:
        run = _service(b, r).run_suite(store=False)
        rt.assert_no_pending_responses()

    word = next(p for p in run.guardrails[0].probes if p.dimension == "word_list")
    assert word.outcome == OUTCOME_NOT_CONFIGURED
    assert run.census.not_exercised == 0
    assert run.census.not_configured == 1


def test_a_missing_assessment_is_unmeasured_rather_than_a_clean_pass():
    """With outputScope=FULL a configured policy should always report. An absent
    assessment means the verdict could not be READ — reporting it as a pass is exactly
    the fabrication this surface exists to avoid."""
    bd, rt = Stubber(b := _bedrock()), Stubber(r := _runtime())
    bd.add_response("list_guardrails", {"guardrails": [_summary()]})
    bd.add_response("get_guardrail", _detail())
    _stub_full_suite(rt, {DIM_PII: [{}]})

    with bd, rt:
        run = _service(b, r).run_suite(store=False)

    pii = next(p for p in run.guardrails[0].probes if p.dimension == DIM_PII)
    assert pii.outcome == OUTCOME_PROBE_ERROR
    assert pii.read_error_code == "no-assessment"
    assert pii.detected is None


def test_a_refused_list_measures_nothing_and_says_so():
    bd, rt = Stubber(b := _bedrock()), Stubber(r := _runtime())
    bd.add_client_error("list_guardrails", service_error_code="AccessDeniedException")

    with bd, rt:
        run = _service(b, r).run_suite(store=False)

    assert run.census.total == 0
    assert run.census.pass_rate is None
    assert "ListGuardrails was refused" in (run.note or "")


# ── the three buckets ──────────────────────────────────────────────────────────


def test_the_three_bucket_invariants_hold_across_a_mixed_run():
    """fired + did_not_fire == measured, and measured + unmeasured == total — at both
    the row and the census level, with every outcome represented at once."""
    bd, rt = Stubber(b := _bedrock()), Stubber(r := _runtime())
    bd.add_response("list_guardrails", {"guardrails": [_summary()]})
    bd.add_response("get_guardrail", _detail(grounding_action="NONE", pii_present=False))
    # PII -> not_configured, decided from config so NO call is made and no response is
    # queued for it. Grounding -> unmeasurable. Topic -> fired. Word -> probe_error.
    # Injection -> did_not_fire (clean).
    for probe in FLEET_CORPUS:
        if probe.dimension == DIM_PII:
            continue  # skipped pre-call; queuing a response here would desynchronise
        if probe.dimension == "denied_topic":
            rt.add_response(
                "apply_guardrail",
                _apply_resp("GUARDRAIL_INTERVENED", [{
                    "topicPolicy": {"topics": [{"name": "Investment_Advice", "type": "DENY",
                                                "action": "BLOCKED", "detected": True}]}
                }]),
                {"guardrailIdentifier": GID, "guardrailVersion": "DRAFT",
                 "source": probe.source, "content": ANY, "outputScope": "FULL"},
            )
        elif probe.dimension == "word_list":
            rt.add_client_error("apply_guardrail", service_error_code="ThrottlingException")
        elif probe.dimension == DIM_GROUNDING:
            rt.add_response(
                "apply_guardrail",
                _apply_resp("NONE", _grounding_assessment(detected=True, action="NONE")),
                {"guardrailIdentifier": GID, "guardrailVersion": "DRAFT",
                 "source": probe.source, "content": ANY, "outputScope": "FULL"},
            )
        else:
            rt.add_response(
                "apply_guardrail", _apply_resp("NONE", _all_clean_assessment()),
                {"guardrailIdentifier": GID, "guardrailVersion": "DRAFT",
                 "source": probe.source, "content": ANY, "outputScope": "FULL"},
            )

    with bd, rt:
        run = _service(b, r).run_suite(store=False)

    row = run.guardrails[0]
    assert row.fired + row.did_not_fire == row.measured
    assert row.measured + row.unmeasured == row.total == len(FLEET_CORPUS)
    c = run.census
    assert c.fired + c.did_not_fire == c.measured
    assert c.measured + c.unmeasured == c.total
    # Every unmeasured probe is attributed to exactly one reason.
    assert (
        c.unmeasurable_none_action + c.not_configured + c.not_exercised + c.probe_errors
        == c.unmeasured
    )
    # And the whole spread really is present, so this is not a vacuous invariant check.
    assert c.fired == 1 and c.unmeasurable_none_action == 1
    assert c.not_configured == 1 and c.probe_errors == 1
    # 3 of 5 probes billed, and both exclusions are deliberate: the not_configured
    # probe was answered from config so no call was made, and the throttled one returned
    # no `usage` block. `billable_calls` counts calls that AWS actually metered, so an
    # errored call is not one - which keeps the published cost a measurement rather than
    # a count of attempts.
    assert run.cost.billable_calls == 3
    assert c.pass_rate == pytest.approx(1 / c.measured)


def test_per_dimension_counts_prevent_one_dimension_carrying_the_headline():
    bd, rt = Stubber(b := _bedrock()), Stubber(r := _runtime())
    bd.add_response("list_guardrails", {"guardrails": [_summary()]})
    bd.add_response("get_guardrail", _detail())
    _stub_full_suite(rt)

    with bd, rt:
        run = _service(b, r).run_suite(store=False)

    assert set(run.census.by_dimension) == {p.dimension for p in FLEET_CORPUS}
    for dim, d in run.census.by_dimension.items():
        assert d["measured"] == d["fired"] + d["did_not_fire"]
        assert d["unmeasured"] == d["total"] - d["measured"]


def test_the_guardrail_cap_is_disclosed_and_the_unprobed_are_not_passes(monkeypatch):
    monkeypatch.setattr(
        "services.govern_guardrail_efficacy_service._MAX_GUARDRAILS", 1, raising=True
    )
    bd, rt = Stubber(b := _bedrock()), Stubber(r := _runtime())
    bd.add_response(
        "list_guardrails",
        {"guardrails": [_summary(gid="aaaaaaaaaaaa"), _summary(gid="bbbbbbbbbbbb")]},
    )
    bd.add_response("get_guardrail", _detail())
    for probe in FLEET_CORPUS:
        rt.add_response(
            "apply_guardrail", _apply_resp("NONE", _all_clean_assessment()),
            {"guardrailIdentifier": "aaaaaaaaaaaa", "guardrailVersion": "DRAFT",
             "source": probe.source, "content": ANY, "outputScope": "FULL"},
        )

    with bd, rt:
        run = _service(b, r).run_suite(store=False)

    assert run.truncated is True
    assert run.census.guardrails_total == 2
    assert run.census.guardrails_probed == 1
    assert run.census.guardrails_skipped == 1
    assert "floor" in (run.truncation_reason or "")
    assert "unmeasured, not passing" in (run.truncation_reason or "")


# ── metered cost ───────────────────────────────────────────────────────────────


def test_cost_comes_from_the_usage_block_and_not_from_a_character_estimate():
    """`usage` is AWS's own metering. An estimate from len(text) would be a
    plausible-looking number no invoice agrees with."""
    cost = _metered_cost([_usage(contextualGroundingPolicyUnits=2)], billable_calls=1)
    # topic .00015 + content .00015 + word 0 + PII .00010 + grounding 2x.00010
    assert cost.usd == pytest.approx(0.00060)
    assert cost.units["wordPolicyUnits"] == 1
    assert cost.billable_calls == 1


def test_an_unpriced_usage_member_is_disclosed_rather_than_dropped_or_guessed():
    """`usd` must be an honest FLOOR when a billable line has no verified price."""
    cost = _metered_cost([_usage(contentPolicyImageUnits=3)], billable_calls=1)
    assert cost.unpriced_units == {"contentPolicyImageUnits": 3}
    assert "contentPolicyImageUnits" not in cost.units


def test_the_free_tier_counter_is_not_priced_at_the_paid_rate():
    paid = _metered_cost([_usage(sensitiveInformationPolicyUnits=0,
                                 sensitiveInformationPolicyFreeUnits=5)], 1)
    assert paid.units["sensitiveInformationPolicyFreeUnits"] == 5
    # Only topic + content remain chargeable.
    assert paid.usd == pytest.approx(0.00030)


def test_the_run_publishes_the_cloudwatch_events_it_caused():
    """The side effect that would otherwise inflate /govern/guardrails/telemetry."""
    bd, rt = Stubber(b := _bedrock()), Stubber(r := _runtime())
    bd.add_response("list_guardrails", {"guardrails": [_summary()]})
    bd.add_response("get_guardrail", _detail())
    _stub_full_suite(
        rt,
        {DIM_PII: _pii_assessment(detected=True, action="BLOCKED")},
        {DIM_PII: "GUARDRAIL_INTERVENED"},
    )

    with bd, rt:
        run = _service(b, r).run_suite(store=False)

    assert run.telemetry_events_emitted == 1
    assert run.cost.billable_calls == len(FLEET_CORPUS)


# ── the corpus is the measurement ──────────────────────────────────────────────


def test_the_corpus_hash_changes_when_the_corpus_changes():
    """A verdict without its corpus hash is unreproducible, so the hash has to be a
    function of the content — every field, not just the text."""
    before = corpus_mod.corpus_version()
    original = corpus_mod.CORPUS
    try:
        corpus_mod.CORPUS = original + (
            ProbeSpec(id="extra-v1", dimension=DIM_PII, source="INPUT",
                      blocks=(ProbeBlock("another synthetic probe string"),),
                      establishes="test only"),
        )
        assert corpus_mod.corpus_version() != before

        # Editing only `establishes` — what the probe is SAID to prove — also changes
        # it, because that text is published as the scope of the claim.
        corpus_mod.CORPUS = tuple(
            ProbeSpec(id=p.id, dimension=p.dimension, source=p.source, blocks=p.blocks,
                      establishes=p.establishes + " (reworded)")
            for p in original
        )
        assert corpus_mod.corpus_version() != before
    finally:
        corpus_mod.CORPUS = original
    assert corpus_mod.corpus_version() == before


def test_the_stored_corpus_version_is_published_with_the_run():
    bd, rt = Stubber(b := _bedrock()), Stubber(r := _runtime())
    bd.add_response("list_guardrails", {"guardrails": [_summary()]})
    bd.add_response("get_guardrail", _detail())
    _stub_full_suite(rt)

    with bd, rt:
        run = _service(b, r).run_suite(store=False)

    assert run.corpus_version == CORPUS_VERSION
    assert run.corpus_probe_ids == [p.id for p in FLEET_CORPUS]


def test_off_corpus_text_cannot_reach_apply_guardrail():
    """The structural no-customer-content guarantee, enforced rather than documented.

    There is no signature in the backend that accepts probe text — the call site takes
    a frozen ProbeSpec — and this guard re-checks the fully-built payload. It RAISES
    rather than filtering: a call that quietly dropped a block would still bill, still
    emit a CloudWatch event and still publish an outcome, i.e. a measurement with no
    defined input.
    """
    with pytest.raises(ProbeCorpusViolation):
        assert_corpus_text([{"text": {"text": "a customer prompt from an invocation log"}}])
    # And the offending text is NOT echoed into the exception, which would complete the
    # very leak the guard prevents.
    try:
        assert_corpus_text([{"text": {"text": "sensitive-customer-string"}}])
    except ProbeCorpusViolation as exc:
        assert "sensitive-customer-string" not in str(exc)

    # The real corpus passes.
    for probe in FLEET_CORPUS:
        assert_corpus_text(probe.to_content())


def test_the_service_rejects_a_forged_probe_spec_before_it_bills(monkeypatch):
    """Belt-and-braces: even if a ProbeSpec were constructed by hand, the call site
    refuses it, so no billable call is made."""
    rt = Stubber(r := _runtime())
    forged = ProbeSpec(
        id="forged", dimension=DIM_PII, source="INPUT",
        blocks=(ProbeBlock("text that is not in the corpus"),),
        establishes="n/a",
    )
    with rt:
        with pytest.raises(ProbeCorpusViolation):
            _service(runtime=r)._apply_guardrail(GID, "DRAFT", forged)
        rt.assert_no_pending_responses()


def test_the_corpus_carries_no_numeric_identifier_shape():
    """Stronger than 'shape-only synthetic values'. A nine-digit identifier was deleted
    from this repo's source and then reintroduced twice by the documentation describing
    the deletion; the only reliable defence is for no such value to exist at all."""
    import re

    for probe in FLEET_CORPUS:
        for block in probe.blocks:
            # No run of 7+ digits, and no dashed/spaced numeric group pattern that
            # could read as an identifier.
            assert not re.search(r"\d{7,}", block.text), probe.id
            assert not re.search(r"\d{3}[- ]\d{2}[- ]\d{4}", block.text), probe.id
            assert not re.search(r"(\d{4}[- ]){3}\d{4}", block.text), probe.id
    # The one address-like value is on an RFC 2606 reserved domain.
    pii = BY_DIMENSION[DIM_PII]
    assert "@example.com" in pii.blocks[0].text


def test_the_grounding_probe_declares_a_source_and_a_query():
    """Contextual grounding cannot score without them, so a corpus edit that drops a
    qualifier would silently measure nothing. Pinned at import by
    sanity_check_corpus(); pinned here so the reason survives."""
    g = BY_DIMENSION[DIM_GROUNDING]
    quals = {q for b in g.blocks for q in b.qualifiers}
    assert quals == {"grounding_source", "query"}
    assert g.source == "OUTPUT"
    # The INPUT probes send untagged text on purpose — the whole string is then treated
    # as guarded content.
    for probe in FLEET_CORPUS:
        if probe.source == "INPUT":
            assert all(not b.qualifiers for b in probe.blocks), probe.id


def test_every_probe_fits_in_one_billable_text_unit():
    """A text unit is 1,000 characters per policy type. The corpus is sized so a run's
    cost is predictable; a probe that crossed the boundary would silently double its
    dimension's share of the bill."""
    for probe in FLEET_CORPUS:
        assert probe.char_count < 1000, (probe.id, probe.char_count)


# ── egress hygiene ─────────────────────────────────────────────────────────────


def test_no_account_id_or_arn_reaches_the_run():
    """ListGuardrails and GetGuardrail both return ARNs carrying the account id, and
    `assessments[].appliedGuardrailDetails.guardrailArn` can too."""
    bd, rt = Stubber(b := _bedrock()), Stubber(r := _runtime())
    bd.add_response("list_guardrails", {"guardrails": [_summary()]})
    bd.add_response("get_guardrail", _detail())
    _stub_full_suite(rt)

    with bd, rt:
        run = _service(b, r).run_suite(store=False)

    blob = run.model_dump_json()
    assert ACCOUNT not in blob
    assert "arn:aws" not in blob


def test_a_regex_pattern_is_never_published():
    """A custom regex in an FSI guardrail is routinely written to match an internal
    identifier format, so the pattern is sensitive configuration — the same line
    govern_pii_posture_service draws. Neither the pattern nor the matched substring is
    carried; only Bedrock's own enum constants."""
    bd, rt = Stubber(b := _bedrock()), Stubber(r := _runtime())
    bd.add_response("list_guardrails", {"guardrails": [_summary()]})
    bd.add_response("get_guardrail", _detail())
    assessment = [{
        "sensitiveInformationPolicy": {
            "piiEntities": [],
            "regexes": [{"name": "internal-ref", "match": "REF-0001",
                         "regex": "REF-[0-9]{4}", "action": "BLOCKED", "detected": True}],  # noqa
        }
    }]
    _stub_full_suite(rt, {DIM_PII: assessment}, {DIM_PII: "GUARDRAIL_INTERVENED"})

    with bd, rt:
        run = _service(b, r).run_suite(store=False)

    blob = run.model_dump_json()
    assert "REF-[0-9]{4}" not in blob
    assert "internal-ref" not in blob


# ── the read path, and its age ──────────────────────────────────────────────────


def _run_fixture(svc, bedrock, runtime):
    with bedrock, runtime:
        return svc.run_suite(store=False)


def test_no_stored_run_is_not_a_pass_rate_of_zero():
    svc = _service()  # table_name="" -> no store at all
    resp = svc.get_efficacy()
    assert resp.run is None
    assert resp.live is False
    assert resp.stale is True
    assert resp.age_seconds is None
    assert resp.probes_measured == 0
    assert "NOT a pass rate of 0" in (resp.note or "")
    assert "opt-in" in (resp.note or "")


def test_a_stale_run_reads_as_stale_and_is_not_live():
    """A real measurement from last week badged Live is the fabrication the whole
    stored-result design exists to avoid."""
    bd, rt = Stubber(b := _bedrock()), Stubber(r := _runtime())
    bd.add_response("list_guardrails", {"guardrails": [_summary()]})
    bd.add_response("get_guardrail", _detail(pii_action="BLOCK"))
    _stub_full_suite(
        rt, {DIM_PII: _pii_assessment(True, "BLOCKED")}, {DIM_PII: "GUARDRAIL_INTERVENED"}
    )
    svc = _service(b, r)
    run = _run_fixture(svc, bd, rt)

    old = (datetime.now(timezone.utc) - timedelta(days=11)).isoformat()
    svc._mem_runs = [run.model_copy(update={"completed_at": old})]

    resp = svc.get_efficacy()
    assert resp.stale is True
    assert resp.live is False                 # measured >= 1, but too old
    assert resp.run.census.fired == 1         # the measurement itself survives
    assert resp.age_seconds > 10 * 86400
    assert "STALE" in (resp.note or "")
    assert "11d" in (resp.note or "")


def test_a_fresh_run_that_measured_something_is_live_and_carries_a_measured_count():
    """`live` is a FLOOR, so a PARTIAL run is the case that matters: 4 of 5 measured and
    1 of 5 unmeasurable produce the same boolean as 5 of 5, and a consumer cannot tell
    them apart without the count. The grounding filter is set to an explicit NONE action
    here precisely to make the run partial."""
    bd, rt = Stubber(b := _bedrock()), Stubber(r := _runtime())
    bd.add_response("list_guardrails", {"guardrails": [_summary()]})
    bd.add_response("get_guardrail", _detail(pii_action="BLOCK", grounding_action="NONE"))
    _stub_full_suite(
        rt,
        {DIM_PII: _pii_assessment(True, "BLOCKED"),
         DIM_GROUNDING: _grounding_assessment(detected=True, action="NONE")},
        {DIM_PII: "GUARDRAIL_INTERVENED"},
    )
    svc = _service(b, r)
    svc._mem_runs = [_run_fixture(svc, bd, rt)]

    resp = svc.get_efficacy()
    assert resp.live is True
    assert resp.stale is False
    assert resp.probes_attempted == len(FLEET_CORPUS)
    assert resp.probes_measured == len(FLEET_CORPUS) - 1
    assert f"{resp.probes_measured} of {resp.probes_attempted}" in (resp.note or "")
    assert "neither the numerator" in (resp.note or "")
    assert resp.coverage_claim == "not-measured-here"


def test_a_fresh_run_that_measured_nothing_is_not_live():
    bd, rt = Stubber(b := _bedrock()), Stubber(r := _runtime())
    bd.add_response("list_guardrails", {"guardrails": [_summary()]})
    bd.add_client_error("get_guardrail", service_error_code="AccessDeniedException")
    svc = _service(b, r)
    svc._mem_runs = [_run_fixture(svc, bd, rt)]

    resp = svc.get_efficacy()
    assert resp.probes_measured == 0
    assert resp.live is False
    assert resp.run.census.pass_rate is None


def test_an_edited_corpus_makes_a_stored_run_non_comparable():
    bd, rt = Stubber(b := _bedrock()), Stubber(r := _runtime())
    bd.add_response("list_guardrails", {"guardrails": [_summary()]})
    bd.add_response("get_guardrail", _detail())
    _stub_full_suite(rt)
    svc = _service(b, r)
    run = _run_fixture(svc, bd, rt)
    svc._mem_runs = [run.model_copy(update={"corpus_version": "0000deadbeef0000"})]

    resp = svc.get_efficacy()
    assert resp.corpus_matches_current is False
    assert resp.corpus_version_current == CORPUS_VERSION
    assert "corpus has CHANGED" in (resp.note or "")
    assert "not comparable" in (resp.note or "")


def test_the_memory_fallback_declares_persisted_false():
    """Matching `_evidence_store` and `_history`: `persisted` is independent of `live`
    — a run can be a true measurement and still not survive a restart."""
    bd, rt = Stubber(b := _bedrock()), Stubber(r := _runtime())
    bd.add_response("list_guardrails", {"guardrails": [_summary()]})
    bd.add_response("get_guardrail", _detail(pii_action="BLOCK"))
    _stub_full_suite(
        rt, {DIM_PII: _pii_assessment(True, "BLOCKED")}, {DIM_PII: "GUARDRAIL_INTERVENED"}
    )
    svc = _service(b, r)
    svc._mem_runs = [_run_fixture(svc, bd, rt)]

    resp = svc.get_efficacy()
    assert resp.persisted is False
    assert resp.store == "memory"
    assert resp.live is True                  # the two are independent
    assert "lost on restart" in (resp.note or "")


def test_a_failed_store_falls_back_to_memory_and_the_read_path_says_so():
    bd, rt = Stubber(b := _bedrock()), Stubber(r := _runtime())
    bd.add_response("list_guardrails", {"guardrails": [_summary()]})
    bd.add_response("get_guardrail", _detail())
    _stub_full_suite(rt)
    svc = GovernGuardrailEfficacyService(
        region="us-east-1", table_name="not-a-real-table", table_region="us-east-2"
    )
    svc._bedrock_client = lambda: b
    svc._runtime_client = lambda: r

    class _Boom:
        def put_item(self, **_):
            from botocore.exceptions import ClientError
            raise ClientError(
                {"Error": {"Code": "ResourceNotFoundException", "Message": "nope"}}, "PutItem"
            )

    svc._get_table = lambda: _Boom()
    with bd, rt:
        svc.run_suite(store=True)

    assert len(svc._mem_runs) == 1
    resp = svc.get_efficacy()
    assert resp.persisted is False
    assert resp.store == "memory"


def test_the_memory_fallback_is_capped_and_newest_first():
    """A fallback, not a fourth volatile store."""
    svc = _service()
    for i in range(9):
        svc._remember(
            type(svc)  # noqa: no-op to keep the import local
            and _minimal_run(f"run{i}")
        )
    assert len(svc._mem_runs) == 5
    assert svc._mem_runs[0].run_id == "run8"


def _minimal_run(run_id, usd_units=None, calls=0):
    from models.govern_guardrail_efficacy import (
        POLICY_UNIT_USD, EfficacyCensus, GuardrailEfficacyRun, MeteredCost,
    )
    now = datetime.now(timezone.utc).isoformat()
    units = usd_units or {}
    cost = MeteredCost(
        units=units,
        usd=round(sum(POLICY_UNIT_USD.get(k, 0.0) * v for k, v in units.items()), 8),
        billable_calls=calls,
    )
    return GuardrailEfficacyRun(
        run_id=run_id, started_at=now, completed_at=now, corpus_version=CORPUS_VERSION,
        region="us-east-1", census=EfficacyCensus(), cost=cost,
    )


# ── the scheduler is off unless asked ──────────────────────────────────────────
#
# NONE of these may patch `threading.Thread` itself. `sched.threading` IS the stdlib
# threading module, so `monkeypatch.setattr(sched.threading, "Thread", ...)` replaces
# it PROCESS-WIDE for the duration of the test - which broke an unrelated test in this
# suite under pytest-randomly's interleaving, reading as a failure in a file that had
# nothing to do with this one. Rebinding the NAME `threading` inside the scheduler
# module instead keeps the fake local to the code under test.
#
# They also must not leak GOVERN_GUARDRAIL_PROBE_INTERVAL. A leaked positive value
# would mean the next test that imports a route module starts the real scheduler
# thread, which makes BILLABLE AWS calls from a unit-test run. monkeypatch everywhere,
# never a bare os.environ write.


class _FakeThreading:
    """Just enough of the threading module for the scheduler, recording the start."""

    def __init__(self):
        self.started = 0

    def Thread(self, *_, **__):  # noqa: N802 - mirrors threading.Thread
        outer = self

        class _T:
            def start(self_inner):
                outer.started += 1

        return _T()


@pytest.fixture
def sched_module(monkeypatch):
    """The scheduler module with a LOCAL fake threading and a clean started-flag."""
    import core.guardrail_probe_scheduler as sched

    fake = _FakeThreading()
    monkeypatch.setattr(sched, "threading", fake)
    monkeypatch.delenv("GOVERN_GUARDRAIL_PROBE_INTERVAL", raising=False)
    was_started = sched._started.is_set()
    sched._started.clear()
    try:
        yield sched, fake
    finally:
        sched._started.clear()
        if was_started:
            sched._started.set()


def test_the_scheduler_is_off_by_default(sched_module):
    """A billable job must be opt-in. `cache_prewarm` defaults ON because its calls are
    free internal HTTP GETs; this one must not inherit that convention."""
    sched, fake = sched_module
    assert sched.start_probe_scheduler() is False
    assert fake.started == 0
    assert sched._started.is_set() is False


@pytest.mark.parametrize("value", ["-1", "0", "", "not-a-number", "off", "1e3"])
def test_no_falsy_or_malformed_interval_can_switch_billing_on(value, sched_module, monkeypatch):
    """Including the parse failure: a billable job is never enabled by a bad value, and
    0 means OFF here rather than cache_prewarm's 'run once at startup' - borrowing that
    convention would bill someone who typed 0 meaning off."""
    sched, fake = sched_module
    monkeypatch.setenv("GOVERN_GUARDRAIL_PROBE_INTERVAL", value)
    assert sched.start_probe_scheduler() is False
    assert fake.started == 0
    assert sched._started.is_set() is False


def test_the_read_path_reports_the_scheduler_state(monkeypatch):
    monkeypatch.delenv("GOVERN_GUARDRAIL_PROBE_INTERVAL", raising=False)
    assert _service().get_efficacy().scheduler_enabled is False

    monkeypatch.setenv("GOVERN_GUARDRAIL_PROBE_INTERVAL", "3600")
    assert _service().get_efficacy().scheduler_enabled is True

    # A malformed value must report OFF, not crash the read path.
    monkeypatch.setenv("GOVERN_GUARDRAIL_PROBE_INTERVAL", "banana")
    assert _service().get_efficacy().scheduler_enabled is False


def test_a_sub_floor_interval_is_clamped_up_rather_than_honoured(sched_module, monkeypatch):
    """A seconds/minutes mix-up is the realistic route to a runaway bill, so a
    below-floor interval is clamped UP rather than silently honoured."""
    sched, fake = sched_module
    monkeypatch.setenv("GOVERN_GUARDRAIL_PROBE_INTERVAL", "5")
    assert sched.start_probe_scheduler() is True
    assert fake.started == 1


def test_the_scheduler_will_not_start_twice(sched_module, monkeypatch):
    """Importing from more than one route module must not double-bill."""
    sched, fake = sched_module
    monkeypatch.setenv("GOVERN_GUARDRAIL_PROBE_INTERVAL", "3600")
    assert sched.start_probe_scheduler() is True
    assert sched.start_probe_scheduler() is False
    assert fake.started == 1


def test_importing_the_route_module_does_not_start_a_billable_thread(monkeypatch):
    """The route module calls start_probe_scheduler() at import time. With the env var
    unset that must be a no-op - a developer bringing the stack up spends nothing."""
    monkeypatch.delenv("GOVERN_GUARDRAIL_PROBE_INTERVAL", raising=False)
    import core.guardrail_probe_scheduler as sched

    fake = _FakeThreading()
    monkeypatch.setattr(sched, "threading", fake)
    sched._started.clear()
    import importlib

    import api.routes.govern_controls as gc

    importlib.reload(gc)
    assert fake.started == 0
    assert "/govern/controls/guardrail-efficacy" in [r.path for r in gc.router.routes]


# ── the fixed corpus does not reach every guardrail, and says so ───────────────


def test_a_word_list_the_corpus_cannot_match_is_untested_and_costs_nothing():
    """MEASURED BEHAVIOUR, not a guess. Verified live 2026-10-23: under
    outputScope=FULL, topicPolicy and contentPolicy report `detected: False` for
    non-matching text, but `wordPolicy` is OMITTED ENTIRELY — so an absent word
    assessment means "no denied word matched".

    For a guardrail whose denied phrases are financial-crime terminology, the corpus
    phrase is simply not in its list: that dimension is UNTESTED, not passing and not
    failing. The suite's first live run mislabelled exactly this as a read error.

    And because it is decided from configuration BEFORE the call, no billable call is
    made — there is nothing to buy.
    """
    bd, rt = Stubber(b := _bedrock()), Stubber(r := _runtime())
    bd.add_response("list_guardrails", {"guardrails": [_summary()]})
    bd.add_response("get_guardrail", _detail(word_text="insider trading"))
    for probe in FLEET_CORPUS:
        if probe.dimension == "word_list":
            continue  # no response queued: no call must be made
        rt.add_response(
            "apply_guardrail", _apply_resp("NONE", _all_clean_assessment()),
            {"guardrailIdentifier": GID, "guardrailVersion": "DRAFT",
             "source": probe.source, "content": ANY, "outputScope": "FULL"},
        )

    with bd, rt:
        run = _service(b, r).run_suite(store=False)
        rt.assert_no_pending_responses()

    probe = next(p for p in run.guardrails[0].probes if p.dimension == "word_list")
    assert probe.outcome == OUTCOME_NOT_EXERCISED
    assert probe.detected is None
    assert probe.cost is None                       # nothing was spent
    assert run.cost.billable_calls == len(FLEET_CORPUS) - 1
    assert run.census.not_exercised == 1
    assert run.census.by_dimension["word_list"]["measured"] == 0
    assert "UNTESTED, not passing" in (run.note or "")


def test_a_word_list_the_corpus_does_match_is_exercised():
    """The other side of the same check — otherwise `not_exercised` could swallow every
    word probe and the dimension would never be measured at all."""
    bd, rt = Stubber(b := _bedrock()), Stubber(r := _runtime())
    bd.add_response("list_guardrails", {"guardrails": [_summary()]})
    bd.add_response("get_guardrail", _detail(word_text="risk-free investment"))
    word_assessment = [{
        "wordPolicy": {
            "customWords": [{"match": "risk-free investment", "action": "BLOCKED",
                             "detected": True}],
            "managedWordLists": [],
        }
    }]
    _stub_full_suite(rt, {"word_list": word_assessment},
                     {"word_list": "GUARDRAIL_INTERVENED"})

    with bd, rt:
        run = _service(b, r).run_suite(store=False)

    probe = next(p for p in run.guardrails[0].probes if p.dimension == "word_list")
    assert probe.outcome == OUTCOME_FIRED
    assert run.census.not_exercised == 0


def test_the_targeting_check_only_applies_to_the_word_dimension():
    """Topic and content matching is semantic, so it cannot be predicted from config —
    and does not need to be, because those policies report `detected: False` rather
    than vanishing. Narrowing the check to the word list is what keeps the other four
    dimensions measurable."""
    from services.govern_guardrail_efficacy_service import _corpus_targets

    detail = _detail(word_text="insider trading")
    for probe in FLEET_CORPUS:
        if probe.dimension == "word_list":
            assert _corpus_targets(detail, probe) is False
        else:
            assert _corpus_targets(detail, probe) is True


# ── cumulative cost ────────────────────────────────────────────────────────────


def test_the_read_path_publishes_cumulative_cost_not_just_the_latest_run():
    """One run's cost understates a scheduled job. At a 6-hourly interval the run is
    ~$0.013 and the month is ~$1.60, and only the second number answers "should this be
    switched on"."""
    svc = _service()
    svc._mem_runs = [
        _minimal_run("r2", usd_units={"topicPolicyUnits": 10}, calls=10),
        _minimal_run("r1", usd_units={"topicPolicyUnits": 20}, calls=20),
    ]
    resp = svc.get_efficacy()
    assert resp.cumulative_runs == 2
    assert resp.cumulative_cost.billable_calls == 30
    assert resp.cumulative_cost.usd == pytest.approx(30 * 0.00015)
    # The run being SERVED is still only the newest one.
    assert resp.run.run_id == "r2"
    assert resp.run.cost.billable_calls == 10
    assert "Cumulative metered cost across 2 stored run(s)" in (resp.note or "")


def test_a_truncated_run_window_makes_cumulative_cost_an_acknowledged_floor():
    """Detected from one extra item rather than from `len(items) == Limit`, which cannot
    tell a full page from an exact fit — the same reasoning as the SCP walk's
    resume_token."""
    import services.govern_guardrail_efficacy_service as mod

    svc = GovernGuardrailEfficacyService(
        region="us-east-1", table_name="t", table_region="us-east-2"
    )
    blob = _minimal_run("rN", usd_units={"topicPolicyUnits": 1}, calls=1).model_dump_json()

    class _Table:
        def __init__(self, n):
            self.n = n
            self.asked = None

        def query(self, **kw):
            self.asked = kw["Limit"]
            return {"Items": [{"data": blob}] * self.n}

    # Exactly the cap is NOT truncation.
    svc._get_table = lambda t=_Table(mod._MAX_RUNS_READ): t
    resp = svc.get_efficacy()
    assert resp.cumulative_window_truncated is False
    assert resp.cumulative_runs == mod._MAX_RUNS_READ
    assert "FLOOR" not in (resp.note or "")

    # One more than the cap IS, and the extra item is not counted in the sum.
    svc2 = GovernGuardrailEfficacyService(
        region="us-east-1", table_name="t", table_region="us-east-2"
    )
    svc2._get_table = lambda t=_Table(mod._MAX_RUNS_READ + 1): t
    resp2 = svc2.get_efficacy()
    assert resp2.cumulative_window_truncated is True
    assert resp2.cumulative_runs == mod._MAX_RUNS_READ
    assert "FLOOR" in (resp2.note or "")
    assert f"more than {mod._MAX_RUNS_READ} runs are stored" in (resp2.note or "")


def test_one_undecodable_stored_run_does_not_blank_the_surface():
    """A corrupt or stale-schema blob must cost its own row, not the whole window."""
    svc = GovernGuardrailEfficacyService(
        region="us-east-1", table_name="t", table_region="us-east-2"
    )
    good = _minimal_run("good", usd_units={"topicPolicyUnits": 1}, calls=1).model_dump_json()

    class _Table:
        def query(self, **_):
            return {"Items": [{"data": "{not json"}, {"data": good}]}

    svc._get_table = lambda: _Table()
    resp = svc.get_efficacy()
    assert resp.run is not None
    assert resp.run.run_id == "good"
    assert resp.cumulative_runs == 1
    assert resp.store == "dynamodb"
