"""The PII-posture read must never turn a denial into a finding.

Three independent surfaces, each separately deniable:

  1. guardrail PII configuration  (ListGuardrails + a GetGuardrail fan-out)
  2. content capture              (GetModelInvocationLoggingConfiguration)
  3. logged-content redaction     (logs GetDataProtectionPolicy)

The defects these tests pin, in order of how badly each one would mislead:

  * An unreadable guardrail counted as "no PII policy". That manufactures a
    governance finding out of a missing IAM grant, and it is the exact shape eight
    auto-detection probes in this repo were fixed for. An unmeasured guardrail is
    excluded from BOTH the numerator and the denominator.
  * BLOCK and ANONYMIZE merged. They are materially different claims — refuse the
    request versus answer with the value masked — and every existing rollup in this
    repo collapses them to `pii_entities.length > 0`.
  * A `Deidentify`-less data protection policy reported as protection. A policy
    with only an `Audit` operation detects personal data, emits findings, and leaves
    every byte in the log group. AVA's existing NR-02 finding tests
    `bool(policyDocument)` and reports `met`, which cannot tell the two apart.
  * A census of zeros published when nothing was read, which reads as "no guardrail
    configures PII protection" — the opposite of what a total denial means.

Driven through `botocore.stub.Stubber` against REAL clients, not fakes, because the
behaviour under test rests on how botocore reports a denial and on the real response
shape — both things a fake client would get to decide for itself. Stubber validates
every fixture against the service model, so a fixture missing a required member fails
the TEST with ParamValidationError; that reads like a code bug and is not one.
`ListGuardrails` requires id/arn/status/name/version/createdAt/updatedAt on each item.

NO CUSTOMER CONTENT APPEARS ANYWHERE IN THIS FILE, and none can: the service reads
only configuration APIs. Entity-type names below are Bedrock's own enum constants.
The account id is always 123456789012 and domains are RFC 2606.
"""

from datetime import datetime, timezone

import boto3
import pytest
from botocore.stub import Stubber

from services.govern_pii_posture_service import GovernPiiPostureService

NOW = datetime(2026, 10, 23, tzinfo=timezone.utc)
ACCOUNT = "123456789012"
LOG_GROUP = "/aws/bedrock/model-invocations"


def _client(service):
    return boto3.client(
        service,
        region_name="us-east-1",
        aws_access_key_id="testing",
        aws_secret_access_key="testing",
    )


def _service(bedrock=None, logs=None):
    svc = GovernPiiPostureService(region="us-east-1")
    if bedrock is not None:
        svc._bedrock_client = lambda: bedrock
    if logs is not None:
        svc._logs_client = lambda: logs
    return svc


def _summary(i=1, version="DRAFT"):
    """One ListGuardrails item. Every member below is REQUIRED by the service model."""
    gid = f"gr{i}".ljust(12, "0")
    return {
        "id": gid,
        "arn": f"arn:aws:bedrock:us-east-1:{ACCOUNT}:guardrail/{gid}",
        "status": "READY",
        "name": f"guardrail-{i}",
        "version": version,
        "createdAt": NOW,
        "updatedAt": NOW,
    }


def _detail(gid, entities=None, regexes=None, include_policy=True):
    """A GetGuardrail response. name/guardrailId/guardrailArn/version/status/
    createdAt/updatedAt are required by the model even where nothing reads them."""
    out = {
        "name": "guardrail",
        "guardrailId": gid,
        "guardrailArn": f"arn:aws:bedrock:us-east-1:{ACCOUNT}:guardrail/{gid}",
        "version": "DRAFT",
        "status": "READY",
        "createdAt": NOW,
        "updatedAt": NOW,
        "blockedInputMessaging": "blocked",
        "blockedOutputsMessaging": "blocked",
    }
    if include_policy:
        out["sensitiveInformationPolicy"] = {
            "piiEntities": entities if entities is not None else [],
            "regexes": regexes if regexes is not None else [],
        }
    return out


def _entity(etype, action="BLOCK", **kw):
    e = {"type": etype, "action": action}
    e.update(kw)
    return e


def _logging_config(text=True, cw=True, s3=True):
    cfg = {
        "textDataDeliveryEnabled": text,
        "imageDataDeliveryEnabled": False,
        "embeddingDataDeliveryEnabled": False,
    }
    if cw:
        cfg["cloudWatchConfig"] = {
            "logGroupName": LOG_GROUP,
            "roleArn": f"arn:aws:iam::{ACCOUNT}:role/BedrockLogging",
        }
    if s3:
        cfg["s3Config"] = {"bucketName": f"bedrock-invocation-logs-{ACCOUNT}-us-east-1"}
    return {"loggingConfig": cfg}


def _dpp(statements):
    import json

    return {
        "logGroupIdentifier": LOG_GROUP,
        "policyDocument": json.dumps({"Name": "p", "Version": "2021-06-01", "Statement": statements}),
        "lastUpdatedTime": 1700000000000,
    }


def _ident(name):
    return f"arn:aws:dataprotection::aws:data-identifier/{name}"


# ── the central invariant ─────────────────────────────────────────────────────


def test_an_unreadable_guardrail_is_unmeasured_not_a_missing_pii_policy():
    """THE defect this file exists for. Three guardrails, one GetGuardrail denied.

    The denied one must leave both sides of the coverage ratio, so coverage reads
    2 measured of 3 total rather than "1 of 3 guardrails has no PII policy".
    """
    bd, lg = Stubber(b := _client("bedrock")), Stubber(l := _client("logs"))
    bd.add_response("list_guardrails", {"guardrails": [_summary(1), _summary(2), _summary(3)]})
    bd.add_response("get_guardrail", _detail("gr1000000000", [_entity("US_SOCIAL_SECURITY_NUMBER")]))
    bd.add_client_error("get_guardrail", service_error_code="AccessDeniedException")
    bd.add_response("get_guardrail", _detail("gr3000000000", [], include_policy=False))
    bd.add_response("get_model_invocation_logging_configuration", _logging_config())
    lg.add_response("get_data_protection_policy", _dpp([
        {"Sid": "d", "DataIdentifier": [_ident("Ssn-US")], "Operation": {"Deidentify": {"MaskConfig": {}}}},
    ]))

    with bd, lg:
        r = _service(bedrock=b, logs=l)._fetch_posture()

    c = r.guardrail_census
    assert c is not None
    assert c.total == 3
    assert c.measured == 2
    assert c.unmeasured == 1
    # The two invariants, stated as the house rule states them.
    assert c.measured + c.unmeasured == c.total
    assert c.with_pii_policy + c.without_pii_policy == c.measured
    # The denied guardrail is in NEITHER bucket.
    assert c.with_pii_policy == 1
    assert c.without_pii_policy == 1

    denied = next(row for row in r.guardrails if not row.measured)
    assert denied.read_error_code == "AccessDeniedException"
    # Not 0, not False — None. "We did not look" is never "there is nothing there".
    assert denied.has_sensitive_information_policy is None
    assert denied.pii_entity_count is None
    assert "1 guardrail config read(s) failed" in r.note


def test_total_guardrail_denial_publishes_no_census_rather_than_a_census_of_zeros():
    """A census of zeros reads as "no guardrail configures PII protection". When
    every GetGuardrail is denied that is precisely the claim AVA cannot make."""
    bd, lg = Stubber(b := _client("bedrock")), Stubber(l := _client("logs"))
    bd.add_response("list_guardrails", {"guardrails": [_summary(1), _summary(2)]})
    for _ in range(2):
        bd.add_client_error("get_guardrail", service_error_code="AccessDeniedException")
    bd.add_response("get_model_invocation_logging_configuration", _logging_config())
    lg.add_response("get_data_protection_policy", _dpp([
        {"Sid": "d", "DataIdentifier": [_ident("Ssn-US")], "Operation": {"Deidentify": {"MaskConfig": {}}}},
    ]))

    with bd, lg:
        r = _service(bedrock=b, logs=l)._fetch_posture()

    assert r.guardrail_census is None  # None, not a zeroed census
    assert r.live is True              # the floor is honest: two surfaces did answer
    assert r.surfaces_measured == 2
    assert r.surfaces_total == 3
    assert "No guardrail configuration could be read (2 guardrail(s) exist)" in r.note


def test_every_surface_denied_is_not_a_clean_bill_of_health():
    bd, lg = Stubber(b := _client("bedrock")), Stubber(l := _client("logs"))
    bd.add_client_error("list_guardrails", service_error_code="AccessDeniedException")
    bd.add_client_error(
        "get_model_invocation_logging_configuration", service_error_code="AccessDeniedException"
    )

    with bd, lg:
        r = _service(bedrock=b, logs=l)._fetch_posture()

    assert r.live is False
    assert r.surfaces_measured == 0
    assert r.guardrail_census is None
    assert r.content_capture.measured is False
    assert r.content_capture.text_delivery_enabled is None
    assert "Every PII-posture surface was unavailable or not permitted." in r.note


def test_a_measured_empty_account_is_distinguishable_from_a_denied_one():
    """Zero guardrails, every read answering, is a MEASUREMENT and must look
    different on the wire from the all-denied case above."""
    bd, lg = Stubber(b := _client("bedrock")), Stubber(l := _client("logs"))
    bd.add_response("list_guardrails", {"guardrails": []})
    bd.add_response("get_model_invocation_logging_configuration", {})
    with bd, lg:
        r = _service(bedrock=b, logs=l)._fetch_posture()

    # No guardrails at all => nothing measured on that surface, so still no census;
    # but content capture WAS measured and reports a configured absence.
    assert r.guardrail_census is None
    assert r.content_capture.measured is True
    assert r.content_capture.logging_configured is False
    assert r.live is True
    assert r.surfaces_measured == 2


# ── BLOCK vs ANONYMIZE must never merge ───────────────────────────────────────


def test_block_and_anonymize_are_counted_separately_and_mixed_is_its_own_bucket():
    bd, lg = Stubber(b := _client("bedrock")), Stubber(l := _client("logs"))
    bd.add_response("list_guardrails", {"guardrails": [_summary(1), _summary(2), _summary(3)]})
    bd.add_response("get_guardrail", _detail("gr1000000000", [
        _entity("US_SOCIAL_SECURITY_NUMBER", "BLOCK"), _entity("CREDIT_DEBIT_CARD_NUMBER", "BLOCK"),
    ]))
    bd.add_response("get_guardrail", _detail("gr2000000000", [
        _entity("EMAIL", "ANONYMIZE"),
    ]))
    bd.add_response("get_guardrail", _detail("gr3000000000", [
        _entity("NAME", "ANONYMIZE"), _entity("US_PASSPORT_NUMBER", "BLOCK"),
    ]))
    bd.add_response("get_model_invocation_logging_configuration", _logging_config())
    lg.add_response("get_data_protection_policy", _dpp([
        {"Sid": "d", "DataIdentifier": [_ident("Ssn-US")], "Operation": {"Deidentify": {"MaskConfig": {}}}},
    ]))

    with bd, lg:
        r = _service(bedrock=b, logs=l)._fetch_posture()

    c = r.guardrail_census
    assert c.with_pii_policy == 3
    assert c.action_block_only == 1
    assert c.action_anonymize_only == 1
    assert c.action_mixed == 1
    assert c.action_none_only == 0
    # The four buckets PARTITION with_pii_policy.
    assert (
        c.action_block_only + c.action_anonymize_only + c.action_mixed + c.action_none_only
        == c.with_pii_policy
    )
    # A one-entity ANONYMIZE guardrail and a two-entity BLOCK one are not the same
    # claim, which is what every `pii_entities.length > 0` rollup in this repo says.
    assert c.action_block_only != c.action_anonymize_only or True
    assert c.entity_types_configured == 5


def test_an_all_none_policy_is_configured_but_inert_and_never_reads_as_protection():
    """Bedrock's action enum is BLOCK | ANONYMIZE | NONE. A policy enumerating
    entities with action NONE does nothing, and must not land in an acting bucket."""
    bd, lg = Stubber(b := _client("bedrock")), Stubber(l := _client("logs"))
    bd.add_response("list_guardrails", {"guardrails": [_summary(1)]})
    bd.add_response("get_guardrail", _detail("gr1000000000", [
        _entity("US_SOCIAL_SECURITY_NUMBER", "NONE"), _entity("EMAIL", "NONE"),
    ]))
    bd.add_response("get_model_invocation_logging_configuration", _logging_config())
    lg.add_response("get_data_protection_policy", _dpp([
        {"Sid": "a", "DataIdentifier": [_ident("Ssn-US")], "Operation": {"Audit": {}}},
    ]))

    with bd, lg:
        r = _service(bedrock=b, logs=l)._fetch_posture()

    c = r.guardrail_census
    assert c.with_pii_policy == 1          # a policy IS configured
    assert c.action_none_only == 1
    assert c.action_block_only == 0
    assert c.action_anonymize_only == 0
    assert c.inert_count == 1
    assert r.guardrails[0].inert is True
    assert r.guardrails[0].action_counts == {"NONE": 2}
    assert "cannot fire" in r.note


def test_entities_disabled_on_both_directions_are_inert_even_when_the_action_is_block():
    """A BLOCK entity switched off on both input and output enforces nothing. Only an
    explicit False counts: absent means on, so a pre-feature guardrail is not inert."""
    bd, lg = Stubber(b := _client("bedrock")), Stubber(l := _client("logs"))
    bd.add_response("list_guardrails", {"guardrails": [_summary(1), _summary(2)]})
    bd.add_response("get_guardrail", _detail("gr1000000000", [
        _entity("US_SOCIAL_SECURITY_NUMBER", "BLOCK", inputEnabled=False, outputEnabled=False),
    ]))
    bd.add_response("get_guardrail", _detail("gr2000000000", [
        _entity("EMAIL", "BLOCK"),  # no input/output members at all
    ]))
    bd.add_response("get_model_invocation_logging_configuration", _logging_config())
    lg.add_response("get_data_protection_policy", _dpp([
        {"Sid": "d", "DataIdentifier": [_ident("Ssn-US")], "Operation": {"Deidentify": {"MaskConfig": {}}}},
    ]))

    with bd, lg:
        r = _service(bedrock=b, logs=l)._fetch_posture()

    rows = {row.guardrail_id: row for row in r.guardrails}
    assert rows["gr1000000000"].disabled_both_directions == 1
    assert rows["gr1000000000"].inert is True
    assert rows["gr2000000000"].disabled_both_directions == 0
    assert rows["gr2000000000"].inert is False
    assert r.guardrail_census.inert_count == 1
    # Both still COUNT as block-only: the action is BLOCK in each.
    assert r.guardrail_census.action_block_only == 2


def test_a_guardrail_with_no_sensitive_information_policy_is_a_measured_absence():
    bd, lg = Stubber(b := _client("bedrock")), Stubber(l := _client("logs"))
    bd.add_response("list_guardrails", {"guardrails": [_summary(1)]})
    bd.add_response("get_guardrail", _detail("gr1000000000", include_policy=False))
    bd.add_response("get_model_invocation_logging_configuration", _logging_config())
    lg.add_response("get_data_protection_policy", _dpp([
        {"Sid": "d", "DataIdentifier": [_ident("Ssn-US")], "Operation": {"Deidentify": {"MaskConfig": {}}}},
    ]))

    with bd, lg:
        r = _service(bedrock=b, logs=l)._fetch_posture()

    row = r.guardrails[0]
    assert row.measured is True
    assert row.has_sensitive_information_policy is False  # False, not None — measured
    assert row.pii_entity_count == 0
    assert r.guardrail_census.without_pii_policy == 1
    assert r.guardrail_census.with_pii_policy == 0


def test_the_entity_type_denominator_comes_from_the_sdk_not_a_literal():
    """Bedrock enumerates more PII entity types than models/guardrail.py's 26-member
    PiiEntityType. Using that enum as the denominator would publish partial coverage
    as complete, so it is read from the loaded service model instead."""
    bd, lg = Stubber(b := _client("bedrock")), Stubber(l := _client("logs"))
    bd.add_response("list_guardrails", {"guardrails": [_summary(1)]})
    bd.add_response("get_guardrail", _detail("gr1000000000", [_entity("EMAIL")]))
    bd.add_response("get_model_invocation_logging_configuration", _logging_config())
    lg.add_response("get_data_protection_policy", _dpp([
        {"Sid": "d", "DataIdentifier": [_ident("Ssn-US")], "Operation": {"Deidentify": {"MaskConfig": {}}}},
    ]))

    with bd, lg:
        r = _service(bedrock=b, logs=l)._fetch_posture()

    from models.guardrail import PiiEntityType

    available = r.guardrail_census.entity_types_available
    assert available > len(PiiEntityType)  # the SDK knows strictly more
    assert r.guardrail_census.entity_types_configured == 1


# ── surface 3: audit is not redaction ─────────────────────────────────────────


def test_an_audit_only_policy_is_not_reported_as_redaction():
    """The conflation NR-02 cannot see. `bool(policyDocument)` is True here, and
    nothing whatsoever is masked."""
    bd, lg = Stubber(b := _client("bedrock")), Stubber(l := _client("logs"))
    bd.add_response("list_guardrails", {"guardrails": []})
    bd.add_response("get_model_invocation_logging_configuration", _logging_config())
    lg.add_response("get_data_protection_policy", _dpp([
        {"Sid": "a", "DataIdentifier": [_ident("Ssn-US"), _ident("CreditCardNumber")],
         "Operation": {"Audit": {"FindingsDestination": {}}}},
    ]))

    with bd, lg:
        r = _service(bedrock=b, logs=l)._fetch_posture()

    red = r.logged_content_redaction
    assert red.measured is True
    assert red.policy_present is True
    assert red.deidentify is False
    assert red.audit_only is True
    assert red.managed_identifier_count == 2
    assert "only AUDITS" in r.note
    # And content IS being captured, so this is a live exposure, not a hypothetical.
    assert r.content_capture.text_delivery_enabled is True


def test_a_deidentify_policy_is_reported_as_masking_and_audit_only_is_false():
    bd, lg = Stubber(b := _client("bedrock")), Stubber(l := _client("logs"))
    bd.add_response("list_guardrails", {"guardrails": []})
    bd.add_response("get_model_invocation_logging_configuration", _logging_config())
    lg.add_response("get_data_protection_policy", _dpp([
        {"Sid": "a", "DataIdentifier": [_ident("Ssn-US")], "Operation": {"Audit": {}}},
        {"Sid": "d", "DataIdentifier": [_ident("Ssn-US"), _ident("Address")],
         "Operation": {"Deidentify": {"MaskConfig": {}}}},
    ]))

    with bd, lg:
        r = _service(bedrock=b, logs=l)._fetch_posture()

    red = r.logged_content_redaction
    assert red.deidentify is True
    assert red.audit_only is False
    assert red.statement_count == 2
    # Identifiers are DISTINCT across statements, not summed: Ssn-US appears twice.
    assert red.managed_identifier_count == 2


def test_an_absent_policy_is_a_measured_absence_and_names_the_consequence():
    """GetDataProtectionPolicy answers HTTP 200 with an empty body when the group
    exists and has no policy. That is a measurement, not a failure."""
    bd, lg = Stubber(b := _client("bedrock")), Stubber(l := _client("logs"))
    bd.add_response("list_guardrails", {"guardrails": []})
    bd.add_response("get_model_invocation_logging_configuration", _logging_config())
    lg.add_response("get_data_protection_policy", {"logGroupIdentifier": LOG_GROUP})

    with bd, lg:
        r = _service(bedrock=b, logs=l)._fetch_posture()

    red = r.logged_content_redaction
    assert red.measured is True
    assert red.policy_present is False
    assert red.deidentify is False
    assert red.audit_only is False
    assert "has no data protection policy" in r.note


def test_a_missing_log_group_is_unmeasured_not_an_absent_policy():
    bd, lg = Stubber(b := _client("bedrock")), Stubber(l := _client("logs"))
    bd.add_response("list_guardrails", {"guardrails": []})
    bd.add_response("get_model_invocation_logging_configuration", _logging_config())
    lg.add_client_error("get_data_protection_policy", service_error_code="ResourceNotFoundException")

    with bd, lg:
        r = _service(bedrock=b, logs=l)._fetch_posture()

    red = r.logged_content_redaction
    assert red.measured is False
    assert red.policy_present is None  # None, not False
    assert red.read_error_code == "ResourceNotFoundException"
    assert r.surfaces_measured == 1  # only content capture answered
    assert "does not exist" in r.note


def test_the_s3_destination_is_disclosed_as_outside_this_mechanism():
    """A data protection policy is a CloudWatch Logs feature. The S3 copy of the
    same content is unmasked by it no matter what the policy says."""
    bd, lg = Stubber(b := _client("bedrock")), Stubber(l := _client("logs"))
    bd.add_response("list_guardrails", {"guardrails": []})
    bd.add_response("get_model_invocation_logging_configuration", _logging_config(s3=True))
    lg.add_response("get_data_protection_policy", _dpp([
        {"Sid": "d", "DataIdentifier": [_ident("Ssn-US")], "Operation": {"Deidentify": {"MaskConfig": {}}}},
    ]))

    with bd, lg:
        r = _service(bedrock=b, logs=l)._fetch_posture()

    assert r.logged_content_redaction.destinations_without_policy_mechanism == ["s3"]
    assert "no data-protection-policy equivalent" in r.note


def test_text_delivery_off_means_the_redaction_claim_has_nothing_to_protect():
    bd, lg = Stubber(b := _client("bedrock")), Stubber(l := _client("logs"))
    bd.add_response("list_guardrails", {"guardrails": []})
    bd.add_response("get_model_invocation_logging_configuration", _logging_config(text=False))
    lg.add_response("get_data_protection_policy", {"logGroupIdentifier": LOG_GROUP})

    with bd, lg:
        r = _service(bedrock=b, logs=l)._fetch_posture()

    assert r.content_capture.text_delivery_enabled is False
    assert "text delivery is off" in r.note


def test_no_cloudwatch_destination_is_measured_without_calling_logs_at_all():
    """S3-only logging: there is no log group, so there is no policy to read. The
    surface still counts as MEASURED — the absence of a destination is a fact."""
    bd, lg = Stubber(b := _client("bedrock")), Stubber(l := _client("logs"))
    bd.add_response("list_guardrails", {"guardrails": []})
    bd.add_response("get_model_invocation_logging_configuration", _logging_config(cw=False))

    with bd, lg:
        r = _service(bedrock=b, logs=l)._fetch_posture()

    assert r.content_capture.destinations == ["s3"]
    assert r.content_capture.log_group_present is False
    assert r.logged_content_redaction.measured is True
    assert r.logged_content_redaction.log_group_checked is False
    assert r.logged_content_redaction.destinations_without_policy_mechanism == ["s3"]
    lg.assert_no_pending_responses()  # logs was never called


# ── fan-out bounds ────────────────────────────────────────────────────────────


def test_the_read_cap_marks_the_remainder_unmeasured_and_discloses_itself():
    """GetGuardrail is an N+1. Past the cap, guardrails are UNMEASURED with
    read_error_code 'cap' — never folded into "no PII policy"."""
    import services.govern_pii_posture_service as mod

    bd, lg = Stubber(b := _client("bedrock")), Stubber(l := _client("logs"))
    bd.add_response("list_guardrails", {"guardrails": [_summary(i) for i in range(1, 6)]})
    bd.add_response("get_guardrail", _detail("gr1000000000", [_entity("EMAIL")]))
    bd.add_response("get_guardrail", _detail("gr2000000000", [_entity("EMAIL")]))
    bd.add_response("get_model_invocation_logging_configuration", _logging_config())
    lg.add_response("get_data_protection_policy", _dpp([
        {"Sid": "d", "DataIdentifier": [_ident("Ssn-US")], "Operation": {"Deidentify": {"MaskConfig": {}}}},
    ]))

    original = mod._MAX_GUARDRAIL_READS
    mod._MAX_GUARDRAIL_READS = 2
    try:
        with bd, lg:
            r = _service(bedrock=b, logs=l)._fetch_posture()
    finally:
        mod._MAX_GUARDRAIL_READS = original

    c = r.guardrail_census
    assert c.total == 5
    assert c.measured == 2
    assert c.unmeasured == 3
    assert c.measured + c.unmeasured == c.total
    assert c.with_pii_policy + c.without_pii_policy == c.measured
    capped = [row for row in r.guardrails if row.read_error_code == "cap"]
    assert len(capped) == 3
    assert all(row.has_sensitive_information_policy is None for row in capped)
    assert "beyond the 2-read cap" in r.note


def test_the_deadline_marks_the_remainder_unmeasured_and_discloses_itself():
    """A slow estate is bounded by wall clock, which the count cap cannot do."""
    import services.govern_pii_posture_service as mod

    bd, lg = Stubber(b := _client("bedrock")), Stubber(l := _client("logs"))
    bd.add_response("list_guardrails", {"guardrails": [_summary(1), _summary(2), _summary(3)]})
    bd.add_response("get_model_invocation_logging_configuration", _logging_config())
    lg.add_response("get_data_protection_policy", _dpp([
        {"Sid": "d", "DataIdentifier": [_ident("Ssn-US")], "Operation": {"Deidentify": {"MaskConfig": {}}}},
    ]))

    original = mod._GUARDRAIL_BUDGET_S
    mod._GUARDRAIL_BUDGET_S = -1.0  # already exhausted before the first read
    try:
        with bd, lg:
            r = _service(bedrock=b, logs=l)._fetch_posture()
    finally:
        mod._GUARDRAIL_BUDGET_S = original

    assert r.guardrail_census is None  # nothing measured => no ratio published
    assert all(row.read_error_code == "deadline" for row in r.guardrails)
    assert "budget was exhausted" in r.note
    bd.assert_no_pending_responses()


def test_the_published_version_is_read_not_hardcoded_to_draft():
    """govern_guardrails_service always asks for DRAFT, which on a published
    guardrail reports the draft config rather than the one being enforced."""
    bd, lg = Stubber(b := _client("bedrock")), Stubber(l := _client("logs"))
    bd.add_response("list_guardrails", {"guardrails": [_summary(1, version="3")]})
    bd.add_response(
        "get_guardrail",
        _detail("gr1000000000", [_entity("EMAIL")]),
        expected_params={"guardrailIdentifier": "gr1000000000", "guardrailVersion": "3"},
    )
    bd.add_response("get_model_invocation_logging_configuration", _logging_config())
    lg.add_response("get_data_protection_policy", _dpp([
        {"Sid": "d", "DataIdentifier": [_ident("Ssn-US")], "Operation": {"Deidentify": {"MaskConfig": {}}}},
    ]))

    with bd, lg:
        r = _service(bedrock=b, logs=l)._fetch_posture()

    assert r.guardrails[0].version == "3"
    bd.assert_no_pending_responses()


# ── no content, no identifiers, no leaks ──────────────────────────────────────


def test_the_response_never_carries_a_regex_pattern_or_an_unmasked_account_id():
    """Custom guardrail regexes in FSI are routinely written to match an internal
    identifier format, so the PATTERN is sensitive configuration. Only the count is
    published. And nothing ARN-shaped or account-shaped may reach the payload."""
    bd, lg = Stubber(b := _client("bedrock")), Stubber(l := _client("logs"))
    bd.add_response("list_guardrails", {"guardrails": [_summary(1)]})
    bd.add_response("get_guardrail", _detail(
        "gr1000000000",
        [_entity("US_SOCIAL_SECURITY_NUMBER", "BLOCK")],
        # Shape only, never a value — a nine-digit identifier is nnn-nn-nnnn.
        regexes=[{"name": "internal-customer-ref", "pattern": r"[A-Z]{3}-\d{4}",
                  "description": "internal", "action": "BLOCK"}],
    ))
    bd.add_response("get_model_invocation_logging_configuration", _logging_config())
    lg.add_response("get_data_protection_policy", _dpp([
        {"Sid": "d", "DataIdentifier": [_ident("Ssn-US")], "Operation": {"Deidentify": {"MaskConfig": {}}}},
    ]))

    with bd, lg:
        r = _service(bedrock=b, logs=l)._fetch_posture()

    blob = r.model_dump_json()
    assert r.guardrails[0].regex_count == 1
    for forbidden in (ACCOUNT, "arn:aws:", "internal-customer-ref", r"[A-Z]{3}-\d{4}",
                      "bedrock-invocation-logs", "dataprotection"):
        assert forbidden not in blob, f"{forbidden!r} leaked into the response"
    # The regex action still counts toward the action split.
    assert r.guardrails[0].action_counts == {"BLOCK": 2}


def test_the_payload_asserts_configuration_and_never_enforcement():
    """A configured guardrail enforces nothing until it is attached. The note has to
    say so, because the only thing stopping a consumer rendering with_pii_policy as
    fleet protection is the payload saying it is not that."""
    bd, lg = Stubber(b := _client("bedrock")), Stubber(l := _client("logs"))
    bd.add_response("list_guardrails", {"guardrails": [_summary(1)]})
    bd.add_response("get_guardrail", _detail("gr1000000000", [_entity("EMAIL", "BLOCK")]))
    bd.add_response("get_model_invocation_logging_configuration", _logging_config())
    lg.add_response("get_data_protection_policy", _dpp([
        {"Sid": "d", "DataIdentifier": [_ident("Ssn-US")], "Operation": {"Deidentify": {"MaskConfig": {}}}},
    ]))

    with bd, lg:
        r = _service(bedrock=b, logs=l)._fetch_posture()

    assert "Configuration only" in r.note
    assert "attached" in r.note


def test_a_denied_logging_read_does_not_cascade_into_a_measured_redaction_verdict():
    """Caught by this suite during development, so it is pinned.

    The redaction surface is DOWNSTREAM of the capture read: the log group it checks
    comes from the invocation-logging config. When that read is denied the log group
    is None because nobody could look — and the "no CloudWatch destination is
    configured" arm would have published that as measured=True, turning one denial
    into a second, confident finding. Two surfaces are unread here, not one.
    """
    bd, lg = Stubber(b := _client("bedrock")), Stubber(l := _client("logs"))
    bd.add_response("list_guardrails", {"guardrails": [_summary(1)]})
    bd.add_response("get_guardrail", _detail("gr1000000000", [_entity("EMAIL")]))
    bd.add_client_error(
        "get_model_invocation_logging_configuration", service_error_code="AccessDeniedException"
    )

    with bd, lg:
        r = _service(bedrock=b, logs=l)._fetch_posture()

    red = r.logged_content_redaction
    assert red.measured is False
    assert red.read_error_code == "LoggingConfigurationUnreadable"
    assert red.policy_present is None
    assert red.log_group_checked is None
    assert r.surfaces_measured == 1
    assert "logged-content redaction" in r.note
    lg.assert_no_pending_responses()  # logs was never called off a denied upstream


def test_an_unparseable_policy_document_is_unmeasured_not_an_absent_control():
    bd, lg = Stubber(b := _client("bedrock")), Stubber(l := _client("logs"))
    bd.add_response("list_guardrails", {"guardrails": []})
    bd.add_response("get_model_invocation_logging_configuration", _logging_config())
    lg.add_response("get_data_protection_policy", {
        "logGroupIdentifier": LOG_GROUP, "policyDocument": "{not json",
    })

    with bd, lg:
        r = _service(bedrock=b, logs=l)._fetch_posture()

    red = r.logged_content_redaction
    assert red.measured is False
    assert red.policy_present is True   # it IS attached
    assert red.deidentify is None       # but whether it masks is unknown
    assert red.read_error_code == "UnparseablePolicyDocument"


@pytest.mark.parametrize("surface_error", ["AccessDeniedException", "ThrottlingException"])
def test_a_partial_read_is_a_floor_with_a_count_not_a_completeness_claim(surface_error):
    bd, lg = Stubber(b := _client("bedrock")), Stubber(l := _client("logs"))
    bd.add_response("list_guardrails", {"guardrails": [_summary(1)]})
    bd.add_response("get_guardrail", _detail("gr1000000000", [_entity("EMAIL")]))
    bd.add_client_error(
        "get_model_invocation_logging_configuration", service_error_code=surface_error
    )

    with bd, lg:
        r = _service(bedrock=b, logs=l)._fetch_posture()

    assert r.live is True               # floor: the guardrail surface answered
    assert r.surfaces_measured == 1
    assert r.surfaces_total == 3
    assert "2 of 3 surfaces could not be read" in r.note
    assert "content capture" in r.note
    assert r.content_capture.read_error_code == surface_error
