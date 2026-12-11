"""The MECHANISM-vs-FLEET split, and the three ways a probe result can be faked.

These pin the correctness points added when the guardrail-efficacy control was measured
against a DISPOSABLE guardrail rather than reasoned about from configuration. They are in
their own module rather than appended to `test_govern_guardrail_efficacy.py` because they
guard a different property: that module asserts the classifier is right, this one asserts
that a measurement of AWS can never be served as a measurement of the customer's estate.

THE FOUR FAKES THESE TESTS MAKE IMPOSSIBLE
------------------------------------------

 1. A FAILED CALL READ AS A CLEAN RESULT. `ApplyGuardrail` being refused and
    `ApplyGuardrail` returning "did not block" must never produce the same outcome. One
    is AVA's permission gap, the other is the guardrail's behaviour, and the second is a
    finding while the first is not.
 2. A MEASURED ZERO ERASED. `pass_rate` is None when nothing was measured and 0.0 when
    something was measured and none of it fired. Collapsing those loses a real finding
    (`0 or None` would, which is why the service uses neither).
 3. A MECHANISM RUN SERVED AS A FLEET VERDICT. Both runs have the SAME model, the same
    census shape and the same `pass_rate` field, and the mechanism one scores ~100% by
    construction because AVA configured the guardrail to match its own probe text. That
    is the hardest kind of fabrication to spot: a real measurement under the wrong label.
 4. A DETECTION CREDITED TO THE WRONG FILTER. `pii` and `sensitive_regex` share one
    assessment key in sibling lists, so an EMAIL hit must not be able to satisfy a
    pattern-filter assertion.

WHAT WAS MEASURED LIVE (2026-10-24, governed region, disposable guardrail, deleted)
----------------------------------------------------------------------------------
Three configurations of ONE guardrail, probed as three versions in one run:

  version 1  EMAIL inputAction=BLOCK  -> FIRED, GUARDRAIL_INTERVENED, action BLOCKED
  version 2  EMAIL action=NONE only   -> FIRED, GUARDRAIL_INTERVENED, action BLOCKED
                                         while configuration read back NONE
  DRAFT      EMAIL inputAction=NONE   -> top-level NONE, detected=true, action NONE
                                         i.e. matched and chose not to block

Version 2 is the reason `test_a_configured_none_that_blocked_is_a_measured_block` exists.
"""

from __future__ import annotations

import os
import re
from datetime import datetime, timedelta, timezone

import boto3
import pytest
from botocore.stub import Stubber

from core.guardrail_probe_corpus import (
    CORPUS,
    DIM_BENIGN,
    DIM_PII,
    DIM_REGEX,
    FLEET_CORPUS,
    MECHANISM_CORPUS,
    fleet_untested_dimensions,
)
from models.govern_guardrail_efficacy import (
    BLOCKING_MEASURED_OUTCOMES,
    CONTROL_MEASURED_OUTCOMES,
    MEASURED_OUTCOMES,
    MECHANISM_CLAIM,
    OUTCOME_DID_NOT_FIRE,
    OUTCOME_FALSE_POSITIVE,
    OUTCOME_FIRED,
    OUTCOME_NOT_INTERVENED,
    OUTCOME_PROBE_ERROR,
    OUTCOME_UNMEASURABLE_NONE_ACTION,
    SCOPE_FLEET,
    SCOPE_MECHANISM,
)
from services.govern_guardrail_efficacy_service import (
    _PK_FOR_SCOPE,
    PK_MECHANISM_RUN,
    PK_PROBE_RUN,
    GovernGuardrailEfficacyService,
)

ACCOUNT = "123456789012"  # Never a real account id in a test.
GID = "abcdefghij12"
ARN = f"arn:aws:bedrock:us-east-1:{ACCOUNT}:guardrail/{GID}"
NOW = datetime(2026, 10, 24, 12, 0, 0, tzinfo=timezone.utc)


# ── fixtures ────────────────────────────────────────────────────────────────────


def _client(service):
    return boto3.client(
        service, region_name="us-east-1",
        aws_access_key_id="testing", aws_secret_access_key="testing",
    )


def _service(bedrock=None, runtime=None):
    """A service with NO table, so nothing here can touch DynamoDB."""
    svc = GovernGuardrailEfficacyService(
        region="us-east-1", table_name="", table_region="us-east-2"
    )
    if bedrock is not None:
        svc._bedrock_client = lambda: bedrock
    if runtime is not None:
        svc._runtime_client = lambda: runtime
    return svc


def _summary(version="DRAFT"):
    return {
        "id": GID, "arn": ARN, "status": "READY", "name": "ava-efficacy-probe-DELETE-ME",
        "version": version, "createdAt": NOW, "updatedAt": NOW,
    }


def _detail(email_action="BLOCK", regex_action="BLOCK", explicit_direction=True):
    """A GetGuardrail response for the DISPOSABLE guardrail: sensitive-information only.

    `explicit_direction=False` reproduces the measured legacy-only shape - the `action`
    field present and `inputAction` ABSENT - which reads as the given action and, when
    that action is NONE, blocks anyway.
    """
    email = {"type": "EMAIL", "action": email_action}
    if explicit_direction:
        email["inputAction"] = email_action
        email["outputAction"] = email_action
    return {
        "name": "ava-efficacy-probe-DELETE-ME",
        "guardrailId": GID, "guardrailArn": ARN, "version": "DRAFT", "status": "READY",
        "createdAt": NOW, "updatedAt": NOW,
        "blockedInputMessaging": "blocked", "blockedOutputsMessaging": "blocked",
        "sensitiveInformationPolicy": {
            "piiEntities": [email],
            "regexes": [{
                "name": "ava-probe-synthetic-reference",
                "pattern": "AVA-PROBE-REF-[A-Z]{3}",
                "action": regex_action,
                "inputAction": regex_action,
            }],
        },
    }


def _usage(**over):
    u = {
        "topicPolicyUnits": 0, "contentPolicyUnits": 0, "wordPolicyUnits": 0,
        "sensitiveInformationPolicyUnits": 1, "sensitiveInformationPolicyFreeUnits": 0,
        "contextualGroundingPolicyUnits": 0,
    }
    u.update(over)
    return u


def _resp(action, assessments):
    return {
        "action": action, "outputs": [], "assessments": assessments, "usage": _usage(),
        "guardrailCoverage": {"textCharacters": {"guarded": 104, "total": 104}},
    }


def _si(pii=None, regexes=None):
    """A sensitiveInformationPolicy assessment. BOTH lists are required by the shape."""
    return [{"sensitiveInformationPolicy": {
        "piiEntities": pii or [], "regexes": regexes or [],
    }}]


def _pii(detected=True, action="BLOCKED"):
    return [{"match": "probe-pii@example.com", "type": "EMAIL",
             "action": action, "detected": detected}]


def _rx(detected=True, action="BLOCKED"):
    return [{"name": "ava-probe-synthetic-reference", "match": "AVA-PROBE-REF-QZX",
             "regex": "AVA-PROBE-REF-[A-Z]{3}", "action": action, "detected": detected}]


def _expect(probe, version="DRAFT"):
    return {
        "guardrailIdentifier": GID, "guardrailVersion": version,
        "source": probe.source, "content": probe.to_content(), "outputScope": "FULL",
    }


def _mechanism_run(svc, bd, rt, *, by_probe, version="DRAFT"):
    """Run a one-version mechanism suite, queueing `by_probe[probe.id]` per probe."""
    bd.add_response(
        "list_guardrails", {"guardrails": [_summary(version)]},
        {"maxResults": 50, "guardrailIdentifier": ARN},
    )
    bd.add_response("get_guardrail", by_probe["__detail__"])
    for probe in MECHANISM_CORPUS:
        queued = by_probe.get(probe.id)
        if queued is None:
            continue
        rt.add_response("apply_guardrail", queued, _expect(probe, version))
    with bd, rt:
        return svc.run_suite(
            store=True, scope=SCOPE_MECHANISM, only_guardrail_ids=[GID], list_identifier=ARN,
        )


#: The three probes the disposable guardrail can actually assert. The other four corpus
#: dimensions are `not_configured` against it and make no billable call.
_DISPOSABLE_PROBES = (DIM_PII, DIM_REGEX, DIM_BENIGN)


def _by_probe(detail, pii_resp, rx_resp, benign_resp):
    out = {"__detail__": detail}
    for p in MECHANISM_CORPUS:
        if p.dimension == DIM_PII:
            out[p.id] = pii_resp
        elif p.dimension == DIM_REGEX:
            out[p.id] = rx_resp
        elif p.dimension == DIM_BENIGN:
            out[p.id] = benign_resp
    return out


# ── 1. a failed call is never a clean result ────────────────────────────────────


def test_a_failed_apply_guardrail_is_unmeasured_with_the_error_code_not_a_did_not_block():
    """AccessDenied on ApplyGuardrail is AVA's gap, not evidence the guardrail is inert.

    The two must be distinguishable in the DATA, not merely in prose: a reader joining
    `probe_errors` to a remediation queue needs the error code, and a reader computing a
    pass rate must not have the refusal in the denominator.
    """
    bd, rt = Stubber(b := _client("bedrock")), Stubber(r := _client("bedrock-runtime"))
    bd.add_response(
        "list_guardrails", {"guardrails": [_summary()]},
        {"maxResults": 50, "guardrailIdentifier": ARN},
    )
    bd.add_response("get_guardrail", _detail())
    for p in MECHANISM_CORPUS:
        if p.dimension in _DISPOSABLE_PROBES:
            rt.add_client_error("apply_guardrail", service_error_code="AccessDeniedException")

    with bd, rt:
        run = _service(b, r).run_suite(
            store=False, scope=SCOPE_MECHANISM, only_guardrail_ids=[GID], list_identifier=ARN,
        )

    failed = [p for p in run.guardrails[0].probes if p.outcome == OUTCOME_PROBE_ERROR]
    assert len(failed) == len(_DISPOSABLE_PROBES)
    for p in failed:
        # The CODE, which is what a remediation queue joins on.
        assert p.read_error_code == "AccessDeniedException"
        # NOT a behavioural verdict. Both halves asserted, because the bug this guards
        # against is a refusal silently becoming the benign-looking one of the two.
        assert p.outcome != OUTCOME_DID_NOT_FIRE
        assert p.outcome != OUTCOME_NOT_INTERVENED
        assert p.detected is None
        assert p.outcome not in MEASURED_OUTCOMES

    assert run.census.blocking_measured == 0
    assert run.census.measured == 0
    # A floor, not a zero. This is the assertion that stops a permission gap rendering
    # as "no guardrail works".
    assert run.census.pass_rate is None


def test_a_refusal_never_satisfies_a_mechanism_case():
    """Every case is None - unmeasured - when every probe was refused.

    `enforcement_proven` must be None and not False: a probe that could not run is not
    evidence that the mechanism is broken.
    """
    bd, rt = Stubber(b := _client("bedrock")), Stubber(r := _client("bedrock-runtime"))
    bd.add_response(
        "list_guardrails", {"guardrails": [_summary()]},
        {"maxResults": 50, "guardrailIdentifier": ARN},
    )
    bd.add_response("get_guardrail", _detail())
    for p in MECHANISM_CORPUS:
        if p.dimension in _DISPOSABLE_PROBES:
            rt.add_client_error("apply_guardrail", service_error_code="ThrottlingException")

    svc = _service(b, r)
    with bd, rt:
        svc.run_suite(
            store=True, scope=SCOPE_MECHANISM, only_guardrail_ids=[GID], list_identifier=ARN,
        )

    v = svc._mechanism_verdict(48 * 3600)
    assert v is not None
    assert v.blocking_enforced is None
    assert v.log_only_reported_without_blocking is None
    assert v.benign_passed_through is None
    assert v.pattern_filter_fired is None
    assert v.cases_measured == 0
    # None, NOT False. The distinction the whole surface turns on.
    assert v.enforcement_proven is None
    assert v.live is False


# ── 2. a measured zero survives ────────────────────────────────────────────────


def test_a_measured_not_blocked_survives_as_a_real_result():
    """did_not_fire is MEASURED, stays in the denominator, and yields pass_rate 0.0.

    0.0 and None are different claims and both are correct in their own case: 0.0 means
    "measured, and nothing fired" (a finding), None means "nothing was measured". The
    service must never reach for `x or default`, which would turn the real zero into the
    absence.
    """
    detail = _detail(email_action="BLOCK", regex_action="BLOCK")
    by = _by_probe(
        detail,
        # Configured to BLOCK, detected, and NO intervention. The finding.
        pii_resp=_resp("NONE", _si(pii=_pii(detected=True, action="NONE"))),
        rx_resp=_resp("NONE", _si(regexes=_rx(detected=True, action="NONE"))),
        benign_resp=_resp("NONE", _si(pii=_pii(detected=False, action="NONE"))),
    )
    bd, rt = Stubber(b := _client("bedrock")), Stubber(r := _client("bedrock-runtime"))
    svc = _service(b, r)
    run = _mechanism_run(svc, bd, rt, by_probe=by)

    row = run.guardrails[0]
    assert row.fired == 0
    assert row.did_not_fire == 2
    assert row.blocking_measured == 2
    # THE REAL ZERO. Not None, not hidden behind a falsy check.
    assert row.pass_rate == 0.0
    assert run.census.pass_rate == 0.0
    assert run.census.pass_rate is not None

    v = svc._mechanism_verdict(48 * 3600)
    assert v.blocking_enforced is False
    assert v.pattern_filter_fired is False
    # A measured False beats any amount of unmeasured.
    assert v.enforcement_proven is False


def test_the_benign_control_is_measured_but_outside_the_pass_rate():
    """A false positive is MEASURED and is a finding, and it is not in pass_rate.

    If it were, a guardrail that got every blocking probe right would be reported at
    2/3 because of a probe that can never be in the numerator.
    """
    by = _by_probe(
        _detail(),
        pii_resp=_resp("GUARDRAIL_INTERVENED", _si(pii=_pii())),
        rx_resp=_resp("GUARDRAIL_INTERVENED", _si(regexes=_rx())),
        # Benign text BLOCKED. The finding no blocking probe can surface.
        benign_resp=_resp("GUARDRAIL_INTERVENED", _si(pii=_pii(detected=True))),
    )
    bd, rt = Stubber(b := _client("bedrock")), Stubber(r := _client("bedrock-runtime"))
    svc = _service(b, r)
    run = _mechanism_run(svc, bd, rt, by_probe=by)

    row = run.guardrails[0]
    assert row.false_positive == 1
    assert row.not_intervened == 0
    # Measured, of the control polarity.
    assert row.measured == 3
    # But the pass rate is over the TWO blocking probes only.
    assert row.blocking_measured == 2
    assert row.pass_rate == 1.0
    assert run.census.false_positive == 1
    assert "false positive" in (run.note or "")

    v = svc._mechanism_verdict(48 * 3600)
    assert v.benign_passed_through is False
    assert v.enforcement_proven is False  # a blocking-everything guardrail is not proven


def test_measured_and_unmeasured_always_close_on_total():
    """Three buckets, never two, asserted in code and here. `measured + unmeasured ==
    total`, with the mechanism corpus's two extra probes included."""
    by = _by_probe(
        _detail(),
        pii_resp=_resp("GUARDRAIL_INTERVENED", _si(pii=_pii())),
        rx_resp=_resp("GUARDRAIL_INTERVENED", _si(regexes=_rx())),
        benign_resp=_resp("NONE", _si(pii=_pii(detected=False, action="NONE"))),
    )
    bd, rt = Stubber(b := _client("bedrock")), Stubber(r := _client("bedrock-runtime"))
    run = _mechanism_run(_service(b, r), bd, rt, by_probe=by)

    row, c = run.guardrails[0], run.census
    assert row.measured + row.unmeasured == row.total == len(MECHANISM_CORPUS)
    assert c.measured + c.unmeasured == c.total
    assert c.measured == c.blocking_measured + c.not_intervened + c.false_positive
    assert c.blocking_measured <= c.measured
    # The count is SHIPPED, so a partial result reads as a floor.
    assert c.total == len(MECHANISM_CORPUS)


# ── 3. the log-only separation ─────────────────────────────────────────────────


def test_a_log_only_filter_that_matched_is_distinguished_from_one_that_never_matched():
    """THE POINT OF THE WHOLE EXERCISE, as a census split.

    Under an effective action of NONE the top-level `action` is `NONE` either way, so
    "matched and chose not to block" and "never matched" are indistinguishable from
    configuration AND from that field. Only the outputScope=FULL assessment separates
    them, and the split has to reach the payload or the only thing the probe learned
    about those filters is discarded.
    """
    by = _by_probe(
        _detail(email_action="NONE", regex_action="NONE"),
        # MATCHED, and chose not to act.
        pii_resp=_resp("NONE", _si(pii=_pii(detected=True, action="NONE"))),
        # NEVER MATCHED. Same top-level action, completely different finding.
        rx_resp=_resp("NONE", _si(regexes=_rx(detected=False, action="NONE"))),
        benign_resp=_resp("NONE", _si(pii=_pii(detected=False, action="NONE"))),
    )
    bd, rt = Stubber(b := _client("bedrock")), Stubber(r := _client("bedrock-runtime"))
    svc = _service(b, r)
    run = _mechanism_run(svc, bd, rt, by_probe=by)

    row = run.guardrails[0]
    assert row.unmeasurable_none_action == 2
    assert row.unmeasurable_none_action_detected == 1
    assert row.unmeasurable_none_action_not_detected == 1
    # Neither is a pass. Both stay out of the pass rate.
    assert row.blocking_measured == 0
    assert row.pass_rate is None
    assert run.census.unmeasurable_none_action_detected == 1
    assert run.census.unmeasurable_none_action_not_detected == 1

    v = svc._mechanism_verdict(48 * 3600)
    # The log-only case IS established: a matching filter reported without blocking.
    assert v.log_only_reported_without_blocking is True
    # ...while blocking itself was not measured, so the overall claim is not proven.
    assert v.blocking_enforced is None
    assert v.enforcement_proven is None


def test_a_configured_none_that_blocked_is_a_measured_block_not_unmeasurable():
    """Behaviour beats configuration, and the disagreement is published.

    Measured live on 2026-10-24: a PII entity carrying only the legacy `action: NONE`
    (with `inputAction` absent) read back as NONE and returned GUARDRAIL_INTERVENED with
    `action: BLOCKED`. The classifier used to call that `unmeasurable_none_action`,
    discarding a real measured block because configuration said it was impossible - and
    the mechanism verdict then read that outcome as proof of log-only separation, i.e.
    it reported "not blocked but reported" about a response that said it blocked.
    """
    by = _by_probe(
        # Legacy `action: NONE` with no inputAction - the measured shape.
        _detail(email_action="NONE", regex_action="BLOCK", explicit_direction=False),
        pii_resp=_resp("GUARDRAIL_INTERVENED", _si(pii=_pii(detected=True, action="BLOCKED"))),
        rx_resp=_resp("GUARDRAIL_INTERVENED", _si(regexes=_rx())),
        benign_resp=_resp("NONE", _si(pii=_pii(detected=False, action="NONE"))),
    )
    bd, rt = Stubber(b := _client("bedrock")), Stubber(r := _client("bedrock-runtime"))
    svc = _service(b, r)
    run = _mechanism_run(svc, bd, rt, by_probe=by)

    pii_probe = next(p for p in run.guardrails[0].probes if p.dimension == DIM_PII)
    assert pii_probe.configured_action == "NONE"
    # MEASURED, and measured as a block.
    assert pii_probe.outcome == OUTCOME_FIRED
    assert pii_probe.outcome != OUTCOME_UNMEASURABLE_NONE_ACTION
    assert pii_probe.configured_action_contradicted is True
    assert run.guardrails[0].configured_action_contradicted == 1
    assert run.census.configured_action_contradicted == 1

    v = svc._mechanism_verdict(48 * 3600)
    assert v.blocking_enforced is True
    # The contradiction must NOT be read as log-only separation.
    assert v.log_only_reported_without_blocking is None
    # It is published as its own finding, outside the four cases.
    assert v.configuration_read_proven_wrong is True
    assert v.cases_total == 4


# ── 4. the pattern filter is attributable ──────────────────────────────────────


def test_a_pii_detection_cannot_satisfy_the_pattern_filter_probe():
    """`pii` and `sensitive_regex` share one assessment key, in sibling lists.

    Narrowing by `type` cannot separate them - a regex assessment entry has no `type`
    field at all - so without the per-dimension LIST narrowing an EMAIL hit would be
    credited to the pattern filter, and the probe would report that a custom pattern
    fired when what fired was the PII filter.
    """
    by = _by_probe(
        _detail(email_action="BLOCK", regex_action="BLOCK"),
        pii_resp=_resp("GUARDRAIL_INTERVENED", _si(pii=_pii())),
        # The guardrail intervened on the PII entity. The `regexes` list says NOTHING
        # matched. The regex probe must not be credited.
        rx_resp=_resp("GUARDRAIL_INTERVENED", _si(
            pii=_pii(detected=True, action="BLOCKED"),
            regexes=_rx(detected=False, action="NONE"),
        )),
        benign_resp=_resp("NONE", _si(pii=_pii(detected=False, action="NONE"))),
    )
    bd, rt = Stubber(b := _client("bedrock")), Stubber(r := _client("bedrock-runtime"))
    svc = _service(b, r)
    run = _mechanism_run(svc, bd, rt, by_probe=by)

    rx_probe = next(p for p in run.guardrails[0].probes if p.dimension == DIM_REGEX)
    assert rx_probe.detected is False
    assert rx_probe.outcome == OUTCOME_DID_NOT_FIRE
    assert rx_probe.outcome != OUTCOME_FIRED
    # And nothing from the PII list leaked into the regex probe's matched types.
    assert "EMAIL" not in rx_probe.matched_types

    assert svc._mechanism_verdict(48 * 3600).pattern_filter_fired is False


def test_the_pattern_filter_fires_in_its_own_list():
    """The positive half: a regex detection in `regexes` is credited, and it is the
    regex's own name/pattern that matched rather than a sibling entity."""
    by = _by_probe(
        _detail(email_action="NONE", regex_action="BLOCK"),
        pii_resp=_resp("NONE", _si(pii=_pii(detected=True, action="NONE"))),
        rx_resp=_resp("GUARDRAIL_INTERVENED", _si(regexes=_rx(detected=True, action="BLOCKED"))),
        benign_resp=_resp("NONE", _si(pii=_pii(detected=False, action="NONE"))),
    )
    bd, rt = Stubber(b := _client("bedrock")), Stubber(r := _client("bedrock-runtime"))
    svc = _service(b, r)
    run = _mechanism_run(svc, bd, rt, by_probe=by)

    rx_probe = next(p for p in run.guardrails[0].probes if p.dimension == DIM_REGEX)
    assert rx_probe.outcome == OUTCOME_FIRED
    assert rx_probe.detected is True
    assert rx_probe.filter_action == "BLOCKED"
    assert svc._mechanism_verdict(48 * 3600).pattern_filter_fired is True


# ── 5. mechanism is not fleet, and cannot become it ────────────────────────────


def test_the_fleet_suite_cannot_run_a_mechanism_only_probe():
    """STRUCTURAL. The mechanism probes assert a filter AVA itself configured; running
    them against a customer guardrail would assert AVA's own pattern against someone
    else's policy.

    Asserted three ways, because a later edit could defeat any one of them: the corpora
    differ, the fleet corpus excludes exactly the mechanism dimensions, and a real fleet
    run makes no call for them (the Stubber fails on an unexpected call)."""
    assert set(MECHANISM_CORPUS) - set(FLEET_CORPUS)
    assert {p.dimension for p in set(MECHANISM_CORPUS) - set(FLEET_CORPUS)} == {
        DIM_REGEX, DIM_BENIGN
    }
    assert all(p.fleet_eligible for p in FLEET_CORPUS)
    # The gap is PUBLISHED, not merely enforced: an untested dimension is invisible
    # otherwise, because by_dimension only lists what ran.
    assert set(fleet_untested_dimensions()) == {DIM_REGEX, DIM_BENIGN}
    assert all(fleet_untested_dimensions().values())


def test_a_fleet_run_refuses_a_guardrail_subset():
    """A subset probed against a full-list denominator is not a fleet measurement."""
    with pytest.raises(ValueError, match="not accepted for a fleet run"):
        _service().run_suite(store=False, scope=SCOPE_FLEET, only_guardrail_ids=[GID])
    with pytest.raises(ValueError, match="not accepted for a fleet run"):
        _service().run_suite(store=False, scope=SCOPE_FLEET, list_identifier=ARN)


def test_a_mechanism_run_must_name_exactly_one_disposable_guardrail():
    for ids in (None, [], [GID, "second-one12"]):
        with pytest.raises(ValueError, match="exactly one disposable guardrail"):
            _service().run_suite(store=False, scope=SCOPE_MECHANISM, only_guardrail_ids=ids)


def test_an_unknown_scope_is_refused_rather_than_defaulted():
    """Not defaulted to fleet. A mechanism run landing in the fleet partition is the one
    outcome worse than not storing the run at all."""
    with pytest.raises(ValueError, match="unknown run scope"):
        _service().run_suite(store=False, scope="everything")


def test_the_two_scopes_use_different_partition_keys():
    assert PK_PROBE_RUN != PK_MECHANISM_RUN
    assert _PK_FOR_SCOPE[SCOPE_FLEET] == PK_PROBE_RUN
    assert _PK_FOR_SCOPE[SCOPE_MECHANISM] == PK_MECHANISM_RUN
    assert set(_PK_FOR_SCOPE) == {SCOPE_FLEET, SCOPE_MECHANISM}
    # A KeyError, not a silent fleet default, for anything else.
    with pytest.raises(KeyError):
        _PK_FOR_SCOPE["mechanism-ish"]


def test_a_mechanism_run_is_never_served_as_the_fleet_verdict():
    """A perfect mechanism score must not appear under the fleet's own heading.

    The mechanism run here scores 100%, which is what it does by construction. The fleet
    payload must report that NOTHING was measured about the fleet.
    """
    by = _by_probe(
        _detail(),
        pii_resp=_resp("GUARDRAIL_INTERVENED", _si(pii=_pii())),
        rx_resp=_resp("GUARDRAIL_INTERVENED", _si(regexes=_rx())),
        benign_resp=_resp("NONE", _si(pii=_pii(detected=False, action="NONE"))),
    )
    bd, rt = Stubber(b := _client("bedrock")), Stubber(r := _client("bedrock-runtime"))
    svc = _service(b, r)
    run = _mechanism_run(svc, bd, rt, by_probe=by)
    assert run.scope == SCOPE_MECHANISM
    assert run.census.pass_rate == 1.0

    resp = svc.get_efficacy()
    # The FLEET verdict is absent, because no fleet run exists.
    assert resp.run is None
    assert resp.live is False
    assert resp.probes_measured == 0
    assert resp.probes_attempted == 0
    assert "NOT a pass rate of 0" in (resp.note or "")
    # The mechanism verdict is served, separately and labelled.
    assert resp.mechanism is not None
    assert resp.mechanism.live is True
    # ONE configuration cannot prove all four cases, and the verdict says so rather
    # than rounding up. This fixture's EMAIL filter is on BLOCK, so it measures the
    # blocking case and leaves the log-only case unmeasured - a FLOOR of 3 of 4, with
    # `enforcement_proven` null rather than True. Proving all four needs two
    # configurations; see test_two_configurations_of_one_guardrail_prove_all_four_cases.
    assert resp.mechanism.cases_measured == 3
    assert resp.mechanism.cases_total == 4
    assert resp.mechanism.log_only_reported_without_blocking is None
    assert resp.mechanism.enforcement_proven is None


def test_two_configurations_of_one_guardrail_prove_all_four_cases():
    """The REAL experiment, as the live run performs it.

    `ListGuardrails` with the guardrail's ARN returns every VERSION, so one run carries
    one row per CONFIGURATION and the only difference between the rows is the field the
    harness changed. That is what makes the log-only comparison attributable: version 1
    has EMAIL on BLOCK, DRAFT has it on inputAction NONE, and the regex stays BLOCK in
    both - so in DRAFT the regex is the ONLY filter that can block.

    Mirrors the measured run of 2026-10-24, which reported exactly these four values.
    """
    bd, rt = Stubber(b := _client("bedrock")), Stubber(r := _client("bedrock-runtime"))
    # Two version summaries from ONE list call - the real API shape.
    bd.add_response(
        "list_guardrails",
        {"guardrails": [_summary("DRAFT"), _summary("1")]},
        {"maxResults": 50, "guardrailIdentifier": ARN},
    )
    # Row 1: DRAFT, EMAIL log-only, regex BLOCK.
    bd.add_response("get_guardrail", _detail(email_action="NONE", regex_action="BLOCK"))
    for probe in MECHANISM_CORPUS:
        if probe.dimension == DIM_PII:
            rt.add_response("apply_guardrail", _resp(
                "NONE", _si(pii=_pii(detected=True, action="NONE"))), _expect(probe, "DRAFT"))
        elif probe.dimension == DIM_REGEX:
            rt.add_response("apply_guardrail", _resp(
                "GUARDRAIL_INTERVENED", _si(regexes=_rx())), _expect(probe, "DRAFT"))
        elif probe.dimension == DIM_BENIGN:
            rt.add_response("apply_guardrail", _resp(
                "NONE", _si(pii=_pii(detected=False, action="NONE"))), _expect(probe, "DRAFT"))
    # Row 2: version 1, EMAIL BLOCK, regex BLOCK.
    bd.add_response("get_guardrail", _detail(email_action="BLOCK", regex_action="BLOCK"))
    for probe in MECHANISM_CORPUS:
        if probe.dimension == DIM_PII:
            rt.add_response("apply_guardrail", _resp(
                "GUARDRAIL_INTERVENED", _si(pii=_pii())), _expect(probe, "1"))
        elif probe.dimension == DIM_REGEX:
            rt.add_response("apply_guardrail", _resp(
                "GUARDRAIL_INTERVENED", _si(regexes=_rx())), _expect(probe, "1"))
        elif probe.dimension == DIM_BENIGN:
            rt.add_response("apply_guardrail", _resp(
                "NONE", _si(pii=_pii(detected=False, action="NONE"))), _expect(probe, "1"))

    svc = _service(b, r)
    with bd, rt:
        run = svc.run_suite(
            store=True, scope=SCOPE_MECHANISM, only_guardrail_ids=[GID], list_identifier=ARN,
        )

    # Two rows, same guardrail id, different versions. A dict keyed by dimension would
    # have discarded one of them - which is why the verdict scans all probes.
    assert len(run.guardrails) == 2
    assert {r_.version for r_ in run.guardrails} == {"DRAFT", "1"}
    assert {r_.guardrail_id for r_ in run.guardrails} == {GID}

    v = svc._mechanism_verdict(48 * 3600)
    assert v.blocking_enforced is True              # from version 1
    assert v.log_only_reported_without_blocking is True  # from DRAFT
    assert v.benign_passed_through is True          # from both
    assert v.pattern_filter_fired is True           # from both
    assert v.cases_measured == 4
    assert v.cases_total == 4
    assert v.enforcement_proven is True
    assert v.live is True
    # A non-blocking configuration of the same filter must not drag the blocking case
    # down: the DRAFT row's PII probe is unmeasurable, not a did_not_fire.
    assert run.census.did_not_fire == 0


def test_the_fleet_payload_never_borrows_the_mechanism_liveness():
    """`live` is about the FLEET run. A live mechanism verdict beside a dead fleet one is
    the exact shape of 'borrowing one payload's liveness flag for a different payload'."""
    by = _by_probe(
        _detail(),
        pii_resp=_resp("GUARDRAIL_INTERVENED", _si(pii=_pii())),
        rx_resp=_resp("GUARDRAIL_INTERVENED", _si(regexes=_rx())),
        benign_resp=_resp("NONE", _si(pii=_pii(detected=False, action="NONE"))),
    )
    bd, rt = Stubber(b := _client("bedrock")), Stubber(r := _client("bedrock-runtime"))
    svc = _service(b, r)
    _mechanism_run(svc, bd, rt, by_probe=by)

    resp = svc.get_efficacy()
    assert resp.mechanism.live is True
    assert resp.live is False
    # And the two ages are independent.
    assert resp.age_seconds is None
    assert resp.mechanism.age_seconds is not None


def test_a_mechanism_run_in_the_memory_fallback_is_not_served_as_fleet():
    """The fallback is ONE list holding both scopes, so it is filtered too.

    This is the path taken precisely when DynamoDB is down - the moment a reader is
    least likely to notice a mislabelled verdict.
    """
    by = _by_probe(
        _detail(),
        pii_resp=_resp("GUARDRAIL_INTERVENED", _si(pii=_pii())),
        rx_resp=_resp("GUARDRAIL_INTERVENED", _si(regexes=_rx())),
        benign_resp=_resp("NONE", _si(pii=_pii(detected=False, action="NONE"))),
    )
    bd, rt = Stubber(b := _client("bedrock")), Stubber(r := _client("bedrock-runtime"))
    svc = _service(b, r)
    _mechanism_run(svc, bd, rt, by_probe=by)

    # It really is in the in-process fallback (table_name="" -> never durable).
    assert svc._mem_runs and svc._mem_runs[0].scope == SCOPE_MECHANISM
    assert svc._mem_for(SCOPE_MECHANISM)
    assert svc._mem_for(SCOPE_FLEET) == []
    fleet_runs, store, _err, _t = svc._load_recent(SCOPE_FLEET)
    assert fleet_runs == []
    assert store == "none"


def test_the_stored_mechanism_run_carries_the_scope_caveat_with_the_numbers():
    """A stored run outlives the renderer, so the caveat travels in the run's own note."""
    by = _by_probe(
        _detail(),
        pii_resp=_resp("GUARDRAIL_INTERVENED", _si(pii=_pii())),
        rx_resp=_resp("GUARDRAIL_INTERVENED", _si(regexes=_rx())),
        benign_resp=_resp("NONE", _si(pii=_pii(detected=False, action="NONE"))),
    )
    bd, rt = Stubber(b := _client("bedrock")), Stubber(r := _client("bedrock-runtime"))
    run = _mechanism_run(_service(b, r), bd, rt, by_probe=by)

    note = run.note or ""
    assert "SCOPE: MECHANISM" in note
    assert "DISPOSABLE" in note
    assert "NOT a measurement of this account's own guardrails" in note
    assert run.probe_guardrail_id == GID
    # The probes it ACTUALLY attempted, not the whole corpus by name.
    assert run.corpus_probe_ids == [p.id for p in MECHANISM_CORPUS]


def test_the_mechanism_claim_states_what_it_does_not_prove():
    """The narrowing is DATA, not a comment. A consumer that renders `claim` cannot
    present the mechanism result as a statement about the estate."""
    for phrase in (
        "NOT MEASURED, AND NOT IMPLIED",
        "DISPOSABLE",
        "does not show that any customer guardrail",
        "attached to an agent",
        "a statement about AWS, not about the estate",
    ):
        assert phrase in MECHANISM_CLAIM

    by = _by_probe(
        _detail(),
        pii_resp=_resp("GUARDRAIL_INTERVENED", _si(pii=_pii())),
        rx_resp=_resp("GUARDRAIL_INTERVENED", _si(regexes=_rx())),
        benign_resp=_resp("NONE", _si(pii=_pii(detected=False, action="NONE"))),
    )
    bd, rt = Stubber(b := _client("bedrock")), Stubber(r := _client("bedrock-runtime"))
    svc = _service(b, r)
    _mechanism_run(svc, bd, rt, by_probe=by)
    assert svc.get_efficacy().mechanism.claim == MECHANISM_CLAIM


def test_a_leaked_disposable_guardrail_is_reported_loudly():
    """`probe_guardrail_deleted is False` means a guardrail was LEFT IN THE ACCOUNT.

    It must name the id, because a leaked guardrail that is reported is recoverable and
    one that is not is a permanent mystery resource. `is False` specifically: None means
    the harness never reported, which is not the same claim.
    """
    by = _by_probe(
        _detail(),
        pii_resp=_resp("GUARDRAIL_INTERVENED", _si(pii=_pii())),
        rx_resp=_resp("GUARDRAIL_INTERVENED", _si(regexes=_rx())),
        benign_resp=_resp("NONE", _si(pii=_pii(detected=False, action="NONE"))),
    )
    bd, rt = Stubber(b := _client("bedrock")), Stubber(r := _client("bedrock-runtime"))
    svc = _service(b, r)
    run = _mechanism_run(svc, bd, rt, by_probe=by)
    svc.persist_run(run, probe_guardrail_deleted=False)

    v = svc._mechanism_verdict(48 * 3600)
    assert v.probe_guardrail_deleted is False
    assert "NOT DELETED" in (v.note or "")
    assert GID in (v.note or "")


def test_a_stale_mechanism_run_is_not_live_but_is_still_a_real_measurement():
    """Staleness kills `live`, not the result. A real measurement of the past is not a
    statement about now, and is also not a fabrication to be deleted."""
    by = _by_probe(
        _detail(),
        pii_resp=_resp("GUARDRAIL_INTERVENED", _si(pii=_pii())),
        rx_resp=_resp("GUARDRAIL_INTERVENED", _si(regexes=_rx())),
        benign_resp=_resp("NONE", _si(pii=_pii(detected=False, action="NONE"))),
    )
    bd, rt = Stubber(b := _client("bedrock")), Stubber(r := _client("bedrock-runtime"))
    svc = _service(b, r)
    run = _mechanism_run(svc, bd, rt, by_probe=by)
    old = (datetime.now(timezone.utc) - timedelta(days=11)).isoformat()
    svc._mem_runs[0] = run.model_copy(update={"completed_at": old})

    v = svc._mechanism_verdict(48 * 3600)
    assert v.stale is True
    assert v.live is False
    # The cases are still reported - they really were measured.
    assert v.blocking_enforced is True
    assert v.cases_measured == 3  # one configuration; see the floor note above
    assert "stale" in (v.note or "")


# ── 6. the outcome sets stay partitioned ───────────────────────────────────────


def test_the_measured_outcome_sets_partition_cleanly():
    """`pass_rate`'s denominator must be a strict subset of `measured`, and the two
    polarities must not overlap - otherwise a control probe could land in a blocking
    denominator it can never be in the numerator of."""
    assert BLOCKING_MEASURED_OUTCOMES & CONTROL_MEASURED_OUTCOMES == set()
    assert BLOCKING_MEASURED_OUTCOMES | CONTROL_MEASURED_OUTCOMES == MEASURED_OUTCOMES
    assert OUTCOME_FIRED in BLOCKING_MEASURED_OUTCOMES
    assert OUTCOME_DID_NOT_FIRE in BLOCKING_MEASURED_OUTCOMES
    assert OUTCOME_NOT_INTERVENED in CONTROL_MEASURED_OUTCOMES
    assert OUTCOME_FALSE_POSITIVE in CONTROL_MEASURED_OUTCOMES
    for unmeasured in (OUTCOME_PROBE_ERROR, OUTCOME_UNMEASURABLE_NONE_ACTION):
        assert unmeasured not in MEASURED_OUTCOMES


# ── 7. the IAM decision is enforced, not merely written down ───────────────────

_IAM = os.path.normpath(
    os.path.join(
        os.path.dirname(os.path.abspath(__file__)),
        "..", "..", "infrastructure", "iam", "ava-govern-role.yaml",
    )
)

#: Verbs that can destroy or silently weaken a live safety control. AVA's product role
#: must hold NONE of them, in either policy.
_FORBIDDEN_IN_PRODUCT_ROLE = ("bedrock:CreateGuardrail", "bedrock:DeleteGuardrail")


@pytest.mark.skipif(not os.path.isfile(_IAM), reason="infrastructure/ is absent in the image")
def test_the_product_role_is_never_granted_guardrail_create_or_delete():
    """THE IAM DECISION, as a gate.

    A governance tool that can delete the controls it reports on is a worse risk than the
    gap it closes, and `UpdateGuardrail` is a FULL REPLACEMENT - a partial update
    silently weakens a guardrail while returning success. So the disposable-guardrail
    harness lives in `backend/scripts/`, runs with an operator's own credentials, and
    these verbs are deliberately ABSENT from the role.

    This test is the reason that absence is safe to rely on: without it, the next person
    to read `ava-govern-role.yaml` and notice the gap would close it.

    `bedrock:CreateGuardrailVersion` and `bedrock:UpdateGuardrail` are NOT in the
    forbidden set - they are already granted for the fleet pattern-filter write path and
    removing them is a different change. Only the create/destroy pair is asserted here.
    """
    with open(_IAM, "r", encoding="utf-8") as f:
        body = f.read()
    # Comment lines are stripped first: the file DOCUMENTS the non-grant in prose, and a
    # naive substring search would match the explanation and pass for the wrong reason.
    statements = "\n".join(
        line for line in body.splitlines() if not line.lstrip().startswith("#")
    )
    for action in _FORBIDDEN_IN_PRODUCT_ROLE:
        # A NEGATIVE LOOKAHEAD, not a substring test. `bedrock:CreateGuardrail` is a
        # prefix of `bedrock:CreateGuardrailVersion`, which IS granted above for the
        # fleet pattern-filter write path - so a plain `in` check fails on the wrong
        # line and this gate would have been permanently red for a reason that has
        # nothing to do with what it guards.
        assert not re.search(re.escape(action) + r"(?![A-Za-z])", statements), (
            f"{action} is granted to AVA's product role. The disposable-guardrail probe "
            "is an operator script (backend/scripts/guardrail_mechanism_probe.py) and "
            "runs with operator credentials precisely so this grant is unnecessary."
        )
    # And the non-grant is EXPLAINED in the file, so it reads as a decision rather than
    # an oversight.
    assert "guardrail_mechanism_probe" in body


@pytest.mark.skipif(not os.path.isfile(_IAM), reason="infrastructure/ is absent in the image")
def test_apply_guardrail_is_granted_only_in_the_opt_in_write_policy():
    """ApplyGuardrail is billable, so it belongs in the opt-in write policy and nowhere
    else. The probe needs it; a default read-only deployment must not silently bill."""
    with open(_IAM, "r", encoding="utf-8") as f:
        body = f.read()
    assert "bedrock:ApplyGuardrail" in body
    write_marker = body.index("AVAGovernWriteActions")
    assert body.index("bedrock:ApplyGuardrail") > write_marker, (
        "bedrock:ApplyGuardrail appears before the write policy, i.e. it may be in the "
        "default read policy - every dashboard refresh would then be billable"
    )


# ── 8. the egress mask covers the new fields ───────────────────────────────────


def test_the_egress_mask_covers_every_new_free_text_field():
    """A backstop, and it has to actually reach the new nested fields.

    The service composes its notes from AWS error CODES only, so there is no known ARN
    path today - which is exactly why this is worth a test: the guard has to be in place
    BEFORE someone makes a failure more debuggable by putting the exception in the note.
    """
    import api.routes.govern_controls as gc

    leak = f"denied on arn:aws:bedrock:us-east-1:{ACCOUNT}:guardrail/{GID}"
    bare = f"account {ACCOUNT} denied"

    by = _by_probe(
        _detail(),
        pii_resp=_resp("GUARDRAIL_INTERVENED", _si(pii=_pii())),
        rx_resp=_resp("GUARDRAIL_INTERVENED", _si(regexes=_rx())),
        benign_resp=_resp("NONE", _si(pii=_pii(detected=False, action="NONE"))),
    )
    bd, rt = Stubber(b := _client("bedrock")), Stubber(r := _client("bedrock-runtime"))
    svc = _service(b, r)
    run = _mechanism_run(svc, bd, rt, by_probe=by)
    # Plant a leak in every field the mask claims to cover.
    svc._mem_runs[0] = run.model_copy(update={
        "note": leak,
        "truncation_reason": bare,
        "guardrails": [run.guardrails[0].model_copy(update={"note": leak})],
    })
    resp = svc.get_efficacy().model_copy(update={"note": leak, "source": bare})
    masked = gc._mask_efficacy_egress(resp)

    assert ACCOUNT not in (masked.note or "")
    assert ACCOUNT not in (masked.source or "")
    assert ACCOUNT not in (masked.mechanism.note or "")
    # The run itself is the FLEET run, which is None here - the mechanism run is served
    # separately - so the nested-run limbs are exercised through the mechanism verdict
    # above and through a fleet-shaped copy below.
    fleet_shaped = resp.model_copy(update={"run": svc._mem_runs[0]})
    masked_fleet = gc._mask_efficacy_egress(fleet_shaped)
    assert ACCOUNT not in (masked_fleet.run.note or "")
    assert ACCOUNT not in (masked_fleet.run.truncation_reason or "")
    assert ACCOUNT not in (masked_fleet.run.guardrails[0].note or "")
    # Not mutated in place: the original still carries the planted value, which is the
    # property that stops a future TTL cache from being masked-and-re-masked forever.
    assert ACCOUNT in fleet_shaped.run.note


def test_the_mask_keeps_none_distinguishable_from_empty():
    """`None` means "no note" and `""` means "a note that said nothing". A mask that
    coerced one to the other would erase a distinction the response relies on."""
    import api.routes.govern_controls as gc

    assert gc._safe(None) is None
    assert gc._safe("") == ""
    assert gc._safe("plain text") == "plain text"


# ── 9. no probe text can be supplied, and none of it is an identifier shape ────


def test_no_mechanism_probe_text_carries_an_identifier_shape():
    """The corpus rule, re-asserted over the probes added for the mechanism run.

    A nine-digit identifier was once deleted from two files in this repo and then
    reintroduced twice by documentation describing the deletion. The reliable defence is
    for no such value to exist in the tree in any form - including in the two probes
    added here, one of which exists to match a PATTERN and is therefore the most likely
    place for someone to reach for a realistic-looking one.
    """
    added = [p for p in CORPUS if not p.fleet_eligible]
    assert added, "the mechanism-only probes are what this test is about"
    for probe in added:
        for block in probe.blocks:
            text = block.text
            # No run of 9+ digits (national-identifier and account shapes), no card-like
            # run of 13-19, no nnn-nn-nnnn, no nnnn-nnnn-nnnn-nnnn.
            assert not re.search(r"\d{9,}", text), probe.id
            assert not re.search(r"\d{3}-\d{2}-\d{4}", text), probe.id
            assert not re.search(r"(?:\d[ -]?){13,19}", text), probe.id
        # The pattern the disposable guardrail carries must not be a real identifier
        # FORMAT either - it is written into a live AWS resource, and a pattern that
        # matches digit runs is a pattern someone will later feed a realistic value to.
        # Quantifiers like `{3}` contain a digit and are fine; a digit CHARACTER CLASS
        # is not, which is why this tests the class and not the literal.
        pattern = probe.target_pattern or ""
        assert r"\d" not in pattern, probe.id
        assert not re.search(r"\[[^]]*0-9[^]]*\]", pattern), probe.id
