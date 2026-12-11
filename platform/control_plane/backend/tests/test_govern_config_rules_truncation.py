"""AWS Config rules must report their bounds in FIELDS, not only in note prose.

`AwsConfigRulesResponse` disclosed its two bounded walks only in the `note` string, so two
frontend surfaces were pattern-matching that prose with a regex to decide whether a count
was a floor (`configRulesTruncation()` in ComplianceCenter.tsx and `catalogueTruncation`
in operations/RemediationPlaybooks.tsx), and each one's own comment named that as the
argument for fixing the endpoint. The same field also carries a cache-age stamp, so "a
note exists" was never "truncated" - the regex had to match FLOOR WORDING, which is a
contract nobody declared and nothing tested.

Four things pinned here:

  * Truncation comes from the paginator's own `resume_token`, NOT from comparing a
    collected length against the cap. A walk that returns EXACTLY the cap is complete, and
    a length test cannot tell those two cases apart. (`core/aws_paging` establishes this;
    this module pins that `_fetch_config_rules` actually inherits it.)

  * The TWO bounds point OPPOSITE WAYS and are therefore two fields, not one. A short
    compliance join makes `insufficient_data` an UPPER bound (every unread verdict
    defaults into it) while `compliant`/`noncompliant`/`not_applicable` are FLOORS; a
    short rule enumeration makes everything a floor.

  * `notes` are MERGED, not assigned, so two disclosures coexist.

  * A COMPLETE compliance walk that AWS answered only partially is disclosed too, and is
    NOT reported as truncation. This is the live case: measured 2026-10-23 against the
    governed region, DescribeConfigRules returned 710 rules and
    DescribeComplianceByConfigRule returned 25 records with no NextToken, so 685 rules
    were defaulted into INSUFFICIENT_DATA and the response published
    `insufficient_data: 689` with `note: null` under `live: true`.

Stubber validates fixtures against the response shape, so a fixture missing a required
member fails the TEST with ParamValidationError rather than revealing a code bug. Verified
against botocore 1.43.108: ConfigRule requires `Source`, Source requires `Owner`;
ComplianceByConfigRule, Compliance and ComplianceContributorCount require nothing. Account
ids are always 123456789012 - never a real one.
"""

import boto3
import pytest
from botocore.stub import Stubber

from services import govern_controls_service as mod
from services.govern_controls_service import GovernControlsService

ACCOUNT = "123456789012"


def _client():
    return boto3.client(
        "config",
        region_name="us-east-1",
        aws_access_key_id="testing",
        aws_secret_access_key="testing",
    )


def _service(config_client):
    svc = GovernControlsService(region="us-east-1")
    # Pre-seed the lazy client cache so _get_client hands back the stubbed client. Done by
    # injection rather than by patching boto3.client so the real botocore serializer,
    # paginator and response parser all still run.
    svc._clients["config"] = config_client
    return svc


def _rule(i, owner="AWS"):
    """One DescribeConfigRules item. `Source.Owner` is the only required member."""
    return {
        "ConfigRuleName": f"rule-{i}",
        "ConfigRuleArn": f"arn:aws:config:us-east-1:{ACCOUNT}:config-rule/config-rule-{i}",
        "ConfigRuleId": f"config-rule-{i}",
        "Description": f"rule {i}",
        "Source": {"Owner": owner, "SourceIdentifier": f"IDENT_{i}"},
        "ConfigRuleState": "ACTIVE",
    }


def _verdict(i, compliance="COMPLIANT", capped=None):
    """One DescribeComplianceByConfigRule item."""
    comp = {"ComplianceType": compliance}
    if capped is not None:
        comp["ComplianceContributorCount"] = {"CappedCount": capped, "CapExceeded": False}
    return {"ConfigRuleName": f"rule-{i}", "Compliance": comp}


# ─────────────────── 1. The complete walk keeps a clean envelope ───────────────────


def test_a_complete_walk_reports_no_bound_at_all():
    """`note is None` is load-bearing: it is the difference between "this is the total"
    and "this is a floor". An exact count must not acquire a reflexive caveat, and now
    must not acquire a reflexive `truncated` either."""
    stub = Stubber(c := _client())
    stub.add_response("describe_config_rules", {"ConfigRules": [_rule(1), _rule(2)]})
    stub.add_response(
        "describe_compliance_by_config_rule",
        {"ComplianceByConfigRules": [_verdict(1), _verdict(2, "NON_COMPLIANT", capped=3)]},
    )

    with stub:
        r = _service(c)._fetch_config_rules(max_items=10)

    assert r.live is True
    assert r.truncated is False
    assert r.rules_truncated is False
    assert r.compliance_truncated is False
    assert r.total == 2
    assert r.scanned == 2
    assert r.compliance_scanned == 2
    assert r.compliant == 1
    assert r.noncompliant == 1
    assert r.insufficient_data == 0
    assert r.note is None


def test_exactly_the_cap_is_not_truncation():
    """THE reason truncation is read from `resume_token` and not from
    `len(items) >= max_items`. AWS returned everything it had and it happened to fill the
    cap exactly; a length test calls that truncated and publishes a false floor."""
    stub = Stubber(c := _client())
    stub.add_response("describe_config_rules", {"ConfigRules": [_rule(1), _rule(2)]})
    stub.add_response(
        "describe_compliance_by_config_rule",
        {"ComplianceByConfigRules": [_verdict(1), _verdict(2)]},
    )

    with stub:
        r = _service(c)._fetch_config_rules(max_items=2)

    assert r.total == 2
    assert r.truncated is False
    assert r.rules_truncated is False
    assert r.compliance_truncated is False
    assert "floor" not in (r.note or "")


def test_scanned_is_each_walks_own_reach_not_a_copy_of_total():
    """`total` is the UNION of the two walks, so a rule the compliance join named but the
    enumeration missed still counts toward it. `scanned` is where the enumeration itself
    got to, and the gap between them is the measurement - deriving one from the other
    would erase it."""
    stub = Stubber(c := _client())
    stub.add_response("describe_config_rules", {"ConfigRules": [_rule(1), _rule(2)]})
    stub.add_response(
        "describe_compliance_by_config_rule",
        {"ComplianceByConfigRules": [_verdict(1), _verdict(2), _verdict(3)]},
    )

    with stub:
        r = _service(c)._fetch_config_rules(max_items=10)

    assert r.total == 3              # union
    assert r.scanned == 2            # enumeration's own reach
    assert r.compliance_scanned == 3
    assert r.truncated is False      # neither walk was bounded


# ─────────────────── 2. The rule enumeration bound: everything is a FLOOR ───────────────


def test_a_bounded_rule_enumeration_sets_rules_truncated_and_says_floor():
    """A NextToken the paginator declines to follow means more rules exist. `total` is then
    a floor and the response has to carry that as a field, not only as prose."""
    stub = Stubber(c := _client())
    stub.add_response(
        "describe_config_rules",
        {"ConfigRules": [_rule(1), _rule(2)], "NextToken": "more-rules-exist"},
    )
    stub.add_response(
        "describe_compliance_by_config_rule",
        {"ComplianceByConfigRules": [_verdict(1)]},
    )

    with stub:
        r = _service(c)._fetch_config_rules(max_items=2)

    assert r.live is True            # the two that were read are real
    assert r.truncated is True
    assert r.rules_truncated is True
    assert r.compliance_truncated is False
    assert r.total == 2              # a FLOOR
    assert r.scanned == 2
    assert "floor, not a total" in r.note
    # rule-2 has no verdict, so it defaults into the INSUFFICIENT_DATA bucket, and that
    # default is disclosed rather than published as AWS's own verdict.
    assert r.insufficient_data == 1
    assert "no record was returned for them" in r.note


# ─────────────── 3. The compliance bound: INSUFFICIENT_DATA is a CEILING ───────────────


def test_a_bounded_compliance_join_is_a_separate_flag_from_the_rule_bound():
    """The subtler of the two bounds, and the one that points the other way. The rule walk
    here is COMPLETE at exactly the cap, so flattening the two into one boolean would blame
    the wrong walk and point a reader at the wrong number."""
    stub = Stubber(c := _client())
    stub.add_response("describe_config_rules", {"ConfigRules": [_rule(1), _rule(2)]})
    stub.add_response(
        "describe_compliance_by_config_rule",
        {
            "ComplianceByConfigRules": [_verdict(1), _verdict(2)],
            "NextToken": "more-verdicts-exist",
        },
    )

    with stub:
        r = _service(c)._fetch_config_rules(max_items=2)

    assert r.truncated is True
    assert r.rules_truncated is False      # the enumeration was complete
    assert r.compliance_truncated is True  # the join was not
    assert r.compliance_scanned == 2
    # The bound-direction explainer, which is what tells a reader WHICH count is
    # overstated and which is understated.
    assert "upper bound" in r.note
    assert "compliant/noncompliant counts are floors" in r.note


def test_both_bounds_coexist_in_the_note_rather_than_overwriting_each_other():
    """Notes are MERGED, not assigned. Two bounded walks are two disclosures, and an
    if/else would publish only the last one written - the defect fixed for SCPs in
    `_load_scp_policies`."""
    stub = Stubber(c := _client())
    stub.add_response(
        "describe_config_rules",
        {"ConfigRules": [_rule(1), _rule(2)], "NextToken": "more-rules"},
    )
    stub.add_response(
        "describe_compliance_by_config_rule",
        {"ComplianceByConfigRules": [_verdict(1), _verdict(2)], "NextToken": "more-verdicts"},
    )

    with stub:
        r = _service(c)._fetch_config_rules(max_items=2)

    assert r.rules_truncated is True
    assert r.compliance_truncated is True
    assert r.truncated is True
    # Both walks named, plus the direction explainer: three disclosures in one field.
    assert "describe_config_rules" in r.note
    assert "describe_compliance_by_config_rule" in r.note
    assert "upper bound" in r.note


# ───────── 4. A COMPLETE walk that AWS answered partially is still disclosed ─────────


def test_a_silent_source_is_disclosed_without_claiming_truncation():
    """THE LIVE CASE on the governed region. The walk is not bounded - AWS returned fewer
    compliance records than rules and no NextToken - so `truncated` must stay False, and
    the 'no record returned' shortfall must still be disclosed. Before this, the response
    published the padded INSUFFICIENT_DATA bucket with `note: null` under `live: true`,
    which asserts an exact measurement."""
    stub = Stubber(c := _client())
    stub.add_response(
        "describe_config_rules",
        {"ConfigRules": [_rule(1), _rule(2), _rule(3), _rule(4)]},
    )
    stub.add_response(
        "describe_compliance_by_config_rule",
        {"ComplianceByConfigRules": [_verdict(1), _verdict(2, "INSUFFICIENT_DATA")]},
    )

    with stub:
        r = _service(c)._fetch_config_rules(max_items=10)

    assert r.truncated is False            # nothing was BOUNDED
    assert r.rules_truncated is False
    assert r.compliance_truncated is False
    assert r.total == 4
    assert r.compliance_scanned == 2       # the shortfall is readable as a number
    # 1 that AWS called INSUFFICIENT_DATA + 2 for which it returned nothing at all.
    assert r.insufficient_data == 3
    assert "verdict for only 2 of 4 rules" in r.note
    assert "not because AWS evaluated them as such" in r.note


# ─────────────────── 5. Zero rules: the flags matter most here ───────────────────


def test_a_walk_that_collected_nothing_does_not_claim_an_empty_account(monkeypatch):
    """Zero rules under truncated=False is a measured empty account. Zero rules under
    truncated=True is a walk that never got anywhere, and the old response shape made
    those two indistinguishable - both rendered as "AWS Config has no rules configured".

    Driven through the WALL-CLOCK budget rather than the item cap, because the item cap
    cannot produce a truncated walk with zero items: reaching it requires collecting at
    least `max_items`. A zero-budget walk reads its first page and stops, which is the
    `timed_out` arm - a different fact from the item cap, with the same consequence for
    every count."""
    monkeypatch.setattr(mod, "_CONFIG_RULES_BUDGET_S", 0.0)

    stub = Stubber(c := _client())
    stub.add_response(
        "describe_config_rules", {"ConfigRules": [], "NextToken": "page-2-never-read"}
    )
    stub.add_response(
        "describe_compliance_by_config_rule",
        {"ComplianceByConfigRules": [], "NextToken": "page-2-never-read"},
    )

    with stub:
        r = _service(c)._fetch_config_rules(max_items=10)

    assert r.total == 0
    assert r.live is True
    assert r.truncated is True
    assert r.rules_truncated is True
    assert r.scanned == 0
    assert "no rules configured" not in (r.note or "")
    assert "time budget" in r.note


# ─────────────────── 6. Failure arms assert nothing at all ───────────────────


@pytest.mark.parametrize("failing_op", ["describe_config_rules", "describe_compliance_by_config_rule"])
def test_a_refused_walk_is_not_live_and_is_not_truncated(failing_op):
    """live=False already says nothing here is a measurement. Setting `truncated` on top of
    that would claim the walk got partway, which it may not have."""
    stub = Stubber(c := _client())
    if failing_op == "describe_compliance_by_config_rule":
        stub.add_response("describe_config_rules", {"ConfigRules": [_rule(1)]})
    stub.add_client_error(
        failing_op,
        service_error_code="AccessDeniedException",
        service_message=(
            f"User: arn:aws:sts::{ACCOUNT}:assumed-role/ava-backend/session is not "
            f"authorized to perform: config:Describe*"
        ),
    )

    with stub:
        r = _service(c)._fetch_config_rules(max_items=10)

    assert r.live is False
    assert r.truncated is False
    assert r.total == 0
    assert r.scanned == 0
    # The AccessDenied quotes the caller's own role ARN. It is logged masked and kept out
    # of the response entirely.
    assert ACCOUNT not in (r.note or "")
    assert "assumed-role" not in (r.note or "")
