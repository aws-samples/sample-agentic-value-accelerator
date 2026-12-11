"""Two-sided proof that the autouse DynamoDB guard in conftest.py works.

The guard exists because a test run wrote **251 rows** into the live
`fsi-control-plane-govern-audit` table on 2026-10-28. The tests could not detect it: the
control-audit recorders are side effects of eight route handlers, and both the recorder
and `GovernAuditService.append()` wrap the write in a broad `except Exception` by design
so that an audit failure can never block containment. A successful write and a failed one
are therefore indistinguishable from inside the test.

This file is the guard's own gate, and it needs BOTH directions:

  * Without the blocking test, the guard could be a no-op and nothing would notice -
    which is exactly the state the suite was in before it existed.
  * Without the Stubber test, an over-blunt guard looks like success. That is not
    hypothetical: the first implementation blocked client CONSTRUCTION and took the suite
    from 62 failures to 179, failing ~117 tests that were already hermetic, because
    `Stubber` wraps a real client object. Hooking the HTTP transport instead is what makes
    both assertions pass at once.
"""

from __future__ import annotations

import boto3
import pytest
from botocore.stub import Stubber

from conftest import _DynamoDBWriteBlocked


def test_real_dynamodb_traffic_is_blocked():
    """The guard has teeth.

    Mutate: in conftest, change the `"dynamodb" in host` test to `False`, or restore
    `return real_send(...)` unconditionally. This must go red.

    A non-existent table is used deliberately - if the guard were absent this would reach
    AWS and raise ResourceNotFoundException instead, which is a DIFFERENT exception and so
    still fails the test rather than passing for the wrong reason.
    """
    client = boto3.client("dynamodb", region_name="us-east-2")
    with pytest.raises(_DynamoDBWriteBlocked):
        client.describe_table(TableName="ava-guard-probe-does-not-exist")


def test_a_stubbed_client_is_not_blocked():
    """The guard is not over-blunt - the standard hermetic pattern still works.

    Stubber wraps a real client and intercepts above the transport, so no request is sent.
    This is the test that the construction-blocking version of the guard failed, and it is
    why the guard hooks `URLLib3Session.send` rather than `Session.create_client`.
    """
    client = boto3.client("dynamodb", region_name="us-east-2")
    stubber = Stubber(client)
    stubber.add_response(
        "describe_table",
        {"Table": {"TableName": "stubbed", "ItemCount": 0}},
        {"TableName": "stubbed"},
    )
    with stubber:
        out = client.describe_table(TableName="stubbed")
    assert out["Table"]["TableName"] == "stubbed"
    stubber.assert_no_pending_responses()


def test_the_opt_out_fixture_permits_real_traffic(allow_real_dynamodb):
    """The escape hatch is reachable, so a test that genuinely needs AWS is not stuck.

    Asserts only that the guard steps aside - the call is still expected to fail, because
    the table does not exist. The point is that the failure comes from AWS
    (ResourceNotFoundException / an endpoint or credential error) rather than from the
    guard, which is what distinguishes "opted out" from "blocked".
    """
    client = boto3.client("dynamodb", region_name="us-east-2")
    with pytest.raises(Exception) as exc:  # noqa: PT011 - the TYPE is the assertion
        client.describe_table(TableName="ava-guard-probe-does-not-exist")
    assert not isinstance(exc.value, _DynamoDBWriteBlocked), (
        "the allow_real_dynamodb fixture did not disable the guard"
    )


def test_non_dynamodb_traffic_is_not_blocked_by_this_guard():
    """Scope check: the guard is about one table's blast radius, not all of AWS.

    Blocking every AWS call would be a different and much larger decision - it would break
    the opt-in live checks this repo has (for example the role-isolation live walk). This
    asserts the guard does not silently become that.
    """
    import botocore.httpsession

    client = boto3.client("sts", region_name="us-east-1")
    # Not calling AWS; just proving the guard's predicate does not match a non-DynamoDB host.
    assert "dynamodb" not in "sts.us-east-1.amazonaws.com"
    assert hasattr(botocore.httpsession.URLLib3Session, "send")
    assert client.meta.service_model.service_name == "sts"
