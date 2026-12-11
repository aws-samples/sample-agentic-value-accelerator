"""The SCP walk must say when it stopped at its cap, and must not call unknown "zero".

`_load_scp_policies` caps ListPolicies with `PaginationConfig={"MaxItems": max_policies}`
and used to disclose NOTHING when that cap bit: `total` was `len(policies)` and `note` was
assigned by a single if/else on `custom_count == 0`, so the field could only ever carry the
unrelated "no custom restrictive SCPs exist" message. An org with more SCPs than the cap
published the cap as its total under `live=True`.

Two further things pinned here:

  * Truncation is detected from the paginator's own `resume_token`, NOT from comparing
    `len(policies)` against the cap. An org holding exactly `max_policies` SCPs is not
    truncated, and the length test cannot tell those two cases apart.

  * `attached_target_count` is Optional, and the distinction is load-bearing: 0 means an SCP
    attached to nothing (a finding), None means the attachment walk never reached this
    policy. The frontend tests `typeof === 'number'`, so a None degrades to "unknown"; a 0
    would assert the finding.

Stubber validates fixtures against the response shape, so a fixture missing a required
member fails the TEST with ParamValidationError rather than revealing a code bug. Account
ids are always 123456789012 - never a real one.
"""

import boto3
from botocore.stub import Stubber

from services.govern_governance_service import GovernGovernanceService

ACCOUNT = "123456789012"


def _client():
    return boto3.client(
        "organizations",
        region_name="us-east-1",
        aws_access_key_id="testing",
        aws_secret_access_key="testing",
    )


def _service(org):
    svc = GovernGovernanceService(region="us-east-1")
    svc._org_client = lambda: org
    return svc


def _policy(i, managed=False):
    pid = f"p-{i:08d}"
    return {
        "Id": pid,
        "Arn": f"arn:aws:organizations::{ACCOUNT}:policy/o-exampleorg/service_control_policy/{pid}",
        "Name": f"scp-{i}",
        "Description": f"policy {i}",
        "Type": "SERVICE_CONTROL_POLICY",
        "AwsManaged": managed,
    }


def _target(i):
    return {
        "TargetId": ACCOUNT,
        "Arn": f"arn:aws:organizations::{ACCOUNT}:account/o-exampleorg/{ACCOUNT}",
        "Name": f"acct-{i}",
        "Type": "ACCOUNT",
    }


def test_a_complete_walk_is_not_marked_truncated():
    org = Stubber(c := _client())
    org.add_response("list_policies", {"Policies": [_policy(1), _policy(2, managed=True)]})
    org.add_response("list_targets_for_policy", {"Targets": [_target(1)]})
    org.add_response("list_targets_for_policy", {"Targets": []})

    with org:
        result = _service(c)._load_scp_policies(max_policies=10)

    assert result.live is True
    assert result.truncated is False
    assert result.total == 2
    assert result.custom_count == 1
    assert result.aws_managed_count == 1
    assert result.target_counts_complete is True
    # A measured zero survives as 0, not as None - this SCP really is attached to nothing.
    assert result.policies[1].attached_target_count == 0


def test_exactly_max_policies_is_not_truncation():
    """The reason `resume_token` is used instead of `len(policies) >= max_policies`. The
    service returned everything it had and happened to fill the cap exactly."""
    org = Stubber(c := _client())
    org.add_response("list_policies", {"Policies": [_policy(1), _policy(2)]})
    org.add_response("list_targets_for_policy", {"Targets": []})
    org.add_response("list_targets_for_policy", {"Targets": []})

    with org:
        result = _service(c)._load_scp_policies(max_policies=2)

    assert result.total == 2
    assert result.truncated is False
    assert "floor" not in (result.note or "")


def test_hitting_the_cap_publishes_a_floor_and_says_so():
    """The defect. A NextToken the paginator declines to follow means more exist."""
    org = Stubber(c := _client())
    org.add_response(
        "list_policies",
        {"Policies": [_policy(1), _policy(2)], "NextToken": "more-exist"},
    )
    org.add_response("list_targets_for_policy", {"Targets": []})
    org.add_response("list_targets_for_policy", {"Targets": []})

    with org:
        result = _service(c)._load_scp_policies(max_policies=2)

    assert result.live is True           # the two that were read are real
    assert result.truncated is True
    assert result.total == 2             # a FLOOR, and the note has to say so
    assert "More than 2 SCPs exist" in result.note
    assert "floor rather than a total" in result.note


def test_the_no_custom_scps_finding_is_not_asserted_over_a_truncated_walk():
    """"No custom restrictive SCPs are defined" is a FINDING, not a caveat. Beyond the cap
    there may well be custom SCPs, so the claim is unsupportable once truncated."""
    org = Stubber(c := _client())
    org.add_response(
        "list_policies",
        {"Policies": [_policy(1, managed=True)], "NextToken": "more-exist"},
    )
    org.add_response("list_targets_for_policy", {"Targets": []})

    with org:
        result = _service(c)._load_scp_policies(max_policies=1)

    assert result.custom_count == 0
    assert result.truncated is True
    assert "no custom" not in (result.note or "").lower()
    assert "floor rather than a total" in result.note


def test_both_disclosures_coexist_rather_than_overwriting_each_other():
    """The note was an if/else, so only one message could ever be carried. A denied
    attachment walk and the no-custom-SCPs finding must both survive."""
    org = Stubber(c := _client())
    org.add_response("list_policies", {"Policies": [_policy(1, managed=True)]})
    org.add_client_error("list_targets_for_policy", service_error_code="AccessDeniedException")

    with org:
        result = _service(c)._load_scp_policies(max_policies=10)

    assert result.truncated is False
    assert result.custom_count == 0
    assert "no custom restrictive SCPs" in result.note
    assert "Attachment count unavailable for 1 of 1" in result.note
    assert result.target_counts_complete is False
    # Unknown, NOT zero. A 0 here would assert an unattached SCP, which is a finding.
    assert result.policies[0].attached_target_count is None


def test_a_refused_attachment_walk_leaves_the_policy_list_intact():
    """One failing leg must not blank the inventory - the policies themselves were read."""
    org = Stubber(c := _client())
    org.add_response("list_policies", {"Policies": [_policy(1), _policy(2)]})
    org.add_client_error("list_targets_for_policy", service_error_code="AccessDeniedException")
    org.add_response("list_targets_for_policy", {"Targets": [_target(1), _target(2)]})

    with org:
        result = _service(c)._load_scp_policies(max_policies=10)

    assert result.total == 2
    assert result.live is True
    assert result.policies[0].attached_target_count is None   # refused
    assert result.policies[1].attached_target_count == 2      # measured
    assert result.target_counts_complete is False
    assert "1 of 2" in result.note


def test_the_policy_arn_is_account_masked():
    """These ARNs carry the org's account id and reach an API response."""
    org = Stubber(c := _client())
    org.add_response("list_policies", {"Policies": [_policy(1)]})
    org.add_response("list_targets_for_policy", {"Targets": []})

    with org:
        result = _service(c)._load_scp_policies(max_policies=10)

    assert ACCOUNT not in (result.policies[0].arn or "")
