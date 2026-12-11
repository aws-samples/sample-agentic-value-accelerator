"""The /api/v1/agents responses must not publish an AWS account id.

MEASURED 2026-10-28 against the running backend: `GET /api/v1/agents/list` returned one
match for `[0-9]{12}` - the real account id - because `_to_ui` passed `recordArn` through
verbatim. `grep -c mask src/api/routes/agents.py` returned **0**. The registry record ARN
is `arn:aws:agent-registry:<region>:<account>:registry/<id>/record/<id>`, so the account
segment was in every row.

Nothing rendered the field, so it was never on screen. That is deliberately NOT the
standard this repo holds: the obligation is on the API RESPONSE, because the distance
between "returned" and "rendered" is one JSX line written by someone with no reason to
suspect the payload. The frontend type that carries `record_arn`
(components/agents/api.ts) was in fact authored while the backend was still leaking.

This gate asserts the property at the shape boundary - `_to_ui` - rather than through an
HTTP client, so it holds regardless of auth configuration, registry availability, or
whether the container has been rebuilt. It needs no credentials and no AWS.
"""

from __future__ import annotations

import re

import pytest

from api.routes.agents import _to_ui

#: Any 12-digit run. The same pattern the repo's own secret scanner looks for.
_TWELVE_DIGITS = re.compile(r"\b[0-9]{12}\b")

#: A syntactically real registry record ARN shape, with an account id that is obviously
#: synthetic but still matches the 12-digit pattern a scanner would flag.
_FAKE_ACCOUNT = "000000000000"
_RECORD_ARN = (
    f"arn:aws:agent-registry:us-east-1:{_FAKE_ACCOUNT}:registry/ABCDEFGH1234/record/XYZ123456789"
)


def _record(**over):
    base = {
        "recordId": "XYZ123456789",
        "recordArn": _RECORD_ARN,
        "name": "demo-agent",
        "displayName": "Demo Agent",
        "description": "d",
        "status": "DRAFT",
        "createdAt": "2026-01-01T00:00:00Z",
        "updatedAt": "2026-01-02T00:00:00Z",
        "descriptors": {"custom": {"dataParsed": {"runtime": "r", "runtime_ref": "rr"}}},
    }
    base.update(over)
    return base


def test_record_arn_is_masked():
    """THE GATE.

    Mutate `mask_arn(record.get("recordArn") or "") or ""` back to
    `record.get("recordArn") or ""` in api/routes/agents.py and this must go red.
    """
    out = _to_ui(_record())
    assert _FAKE_ACCOUNT not in str(out["record_arn"]), (
        f"record_arn published the account id: {out['record_arn']!r}"
    )


def test_no_field_anywhere_in_the_payload_carries_a_12_digit_run():
    """Scoped to the whole dict, not just record_arn.

    A future field reinstating the raw ARN - or any other account-bearing value - fails
    here even if nobody thinks to extend the test above. Asserting only on `record_arn`
    would be a gate around one field rather than around the property.
    """
    out = _to_ui(_record())
    offenders = {k: v for k, v in out.items() if _TWELVE_DIGITS.search(str(v))}
    assert not offenders, f"12-digit run(s) in the response payload: {offenders}"


def test_the_record_id_survives_masking():
    """POSITIVE CONTROL.

    Without this, blanking `record_arn` entirely - or returning a constant - would pass
    both tests above while destroying the field's only use. The masked value must still
    carry the record id tail, which is what makes it a mask rather than a deletion.
    """
    out = _to_ui(_record())
    assert "XYZ123456789" in str(out["record_arn"]), (
        f"masking removed the record identifier as well: {out['record_arn']!r}"
    )


def test_an_account_id_embedded_in_the_resource_name_is_also_masked():
    """The second pass matters, not just the ARN's account SEGMENT.

    Stripping to the resource tail does nothing about an account id baked into the resource
    NAME, and AWS conventions bake one in routinely. `mask_arn` runs a second pass for
    exactly this; mutate that second pass out and this reddens while the other tests do not.
    """
    arn = (
        f"arn:aws:agent-registry:us-east-1:{_FAKE_ACCOUNT}:registry/ABCDEFGH1234"
        f"/record/legacy-{_FAKE_ACCOUNT}-record"
    )
    out = _to_ui(_record(recordArn=arn))
    assert _FAKE_ACCOUNT not in str(out["record_arn"]), (
        f"account id embedded in the resource name survived: {out['record_arn']!r}"
    )


@pytest.mark.parametrize("value", [None, "", "not-an-arn"])
def test_a_missing_or_malformed_arn_does_not_raise(value):
    """Degrade, do not explode.

    `_to_ui` runs over every row of a list response, so one odd record must not 500 the
    whole endpoint. An empty value must stay empty rather than becoming the string 'None'.
    """
    out = _to_ui(_record(recordArn=value))
    assert isinstance(out["record_arn"], str)
    assert out["record_arn"] != "None"
