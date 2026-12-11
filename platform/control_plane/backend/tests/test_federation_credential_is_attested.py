"""Issuing an AWS console credential is a control action, and must be recorded as one.

WHAT WAS WRONG, measured 2026-11-12/13. `POST /frontier-agents/federate` calls
`sts:AssumeRole` against the federation role and exchanges the result for a one-time
console SigninToken. A successful call recorded NOTHING — the failure arms log, but the
success path did not, and the only `logger.warning` in that module is on the deploy path.
So "who obtained AWS console access to the operator app, and when" was unanswerable.

THE CLASSIFICATION ERROR IS THE INTERESTING PART, and it is why this test file exists
rather than a one-line logger call. An audit of this surface listed this endpoint as a
POST that "writes nothing", alongside `/fleet/attempt`. That is true of AWS STATE and
false of CONSEQUENCE: nothing durable changes in the account, and a human walks away with
console access AS the federation role for an hour. "Changes no state" and "is not an act"
are different claims. Conflating them left the most access-granting operation in the
product outside the audit log entirely, while a dry-run fleet action that touches nothing
was recorded.

THE SECOND PROPERTY IS A SECRET-HANDLING ONE and it is the one most likely to be broken by
a well-meaning future edit: the SigninToken and the assembled signin URL ARE the
credential. A receipt that carried either would turn the audit log — which is queryable
and retained — into a credential store. The recorder's signature deliberately cannot
accept them, and `test_no_secret_can_reach_the_recorder` pins that the parameters do not
exist rather than merely that nobody passes them today.
"""

from __future__ import annotations

import inspect
from typing import Optional

import pytest

from models.govern_control_audit import ControlAction


def _recorder():
    from services.govern_control_audit_service import GovernControlAuditService
    svc = GovernControlAuditService.__new__(GovernControlAuditService)
    captured: dict = {}

    def fake_record(**kwargs):
        captured.update(kwargs)
        return "RECEIPT"

    svc.record = fake_record  # type: ignore[method-assign]
    return svc, captured


# ───────────────────────── the action is classified as an act ─────────────────────────

def test_the_enum_has_a_value_for_issuing_a_credential() -> None:
    assert ControlAction.FEDERATION_CREDENTIAL_ISSUED.value == "federation_credential_issued"


def test_a_credential_issuance_is_recorded_as_APPLIED_not_as_a_dry_run() -> None:
    """There is no preview form of this endpoint: a credential either exists or it does not.

    `dry_run=True` here would place it alongside fleet PLANS in the feed, which is exactly
    the misreading that let it go unrecorded — a plan is reviewable, a minted credential is
    already in a browser.
    """
    svc, cap = _recorder()
    svc.record_federation_credential(
        endpoint="POST /frontier-agents/federate",
        agent_id="aws-devops",
        federation_role_arn="arn:aws:iam::000000000000:role/AvaFederation",
        duration_seconds=3600,
        principal="alice@example.com",
        reason=None,
    )
    assert cap["action"] is ControlAction.FEDERATION_CREDENTIAL_ISSUED
    assert cap["dry_run"] is False
    assert cap["outcome"] == "APPLIED"


def test_the_record_names_the_aws_call_the_role_and_the_requester() -> None:
    """The three facts the audit question actually needs."""
    svc, cap = _recorder()
    svc.record_federation_credential(
        endpoint="POST /frontier-agents/federate",
        agent_id="aws-security",
        federation_role_arn="arn:aws:iam::000000000000:role/AvaFederation",
        duration_seconds=3600,
        principal="bob@example.com",
        reason=None,
    )
    assert cap["principal"] == "bob@example.com"
    assert cap["agent_id"] == "aws-security"
    assert cap["execution_roles"] == ["arn:aws:iam::000000000000:role/AvaFederation"]
    assert [l.aws_api for l in cap["limbs"]] == ["sts:AssumeRole"]


def test_no_blast_radius_is_invented_for_a_single_grant() -> None:
    """A count of 1 would invite comparison with fleet role counts, which measure something
    else. The radius is stated in prose instead, including that no resource changed."""
    svc, cap = _recorder()
    svc.record_federation_credential(
        endpoint="e", agent_id="a",
        federation_role_arn="arn:aws:iam::000000000000:role/R",
        duration_seconds=3600, principal="p", reason=None,
    )
    assert cap["blast_radius_roles"] is None
    assert cap["blast_radius_agents"] is None
    assert cap["blast_radius_complete"] is None
    note = cap["blast_radius_note"]
    assert "No AWS resource" in note
    assert "3600s" in note


def test_reason_supplied_is_honest_when_the_request_carries_no_reason() -> None:
    """An audit trail of invented reasons is worse than an explicit 'none supplied'."""
    svc, cap = _recorder()
    svc.record_federation_credential(
        endpoint="e", agent_id="a",
        federation_role_arn="arn:aws:iam::000000000000:role/R",
        duration_seconds=3600, principal="p", reason=None,
    )
    assert cap["reason_supplied"] is False
    assert cap["reason"] is None

    svc2, cap2 = _recorder()
    svc2.record_federation_credential(
        endpoint="e", agent_id="a",
        federation_role_arn="arn:aws:iam::000000000000:role/R",
        duration_seconds=3600, principal="p", reason="incident 42",
    )
    # The other side of the branch, so the assertion above is not satisfied by an
    # implementation that hardcodes False.
    assert cap2["reason_supplied"] is True


# ───────────────────────── the credential never reaches the log ─────────────────────────

def test_no_secret_can_reach_the_recorder() -> None:
    """Pins the SIGNATURE, not just today's call sites.

    The SigninToken and the signin URL are the credential. Asserting "nobody passes them"
    would be satisfied the moment someone adds a parameter and a caller; asserting the
    parameters do not EXIST means a future edit has to change this test to break the
    property, which is the point of a gate.
    """
    from services.govern_control_audit_service import GovernControlAuditService

    params = set(
        inspect.signature(
            GovernControlAuditService.record_federation_credential
        ).parameters
    )
    for forbidden in (
        "signin_token", "signin_url", "token", "url", "credentials",
        "session_token", "secret_access_key", "access_key_id",
    ):
        assert forbidden not in params, (
            f"record_federation_credential accepts {forbidden!r}. The token and URL ARE "
            f"the credential; a receipt carrying either turns the retained, queryable "
            f"audit log into a credential store."
        )


def test_the_recorded_values_contain_no_credential_material() -> None:
    """Belt and braces on the data actually written, not only on the signature."""
    svc, cap = _recorder()
    svc.record_federation_credential(
        endpoint="POST /frontier-agents/federate", agent_id="aws-devops",
        federation_role_arn="arn:aws:iam::000000000000:role/AvaFederation",
        duration_seconds=3600, principal="alice", reason=None,
    )
    blob = repr(cap).lower()
    for marker in ("signintoken", "signin.aws.amazon.com", "sessionkey", "sessiontoken"):
        assert marker not in blob, f"credential material {marker!r} reached the record"


# ───────────────────────── the route's wiring ─────────────────────────

def test_the_response_model_carries_a_receipt_and_explains_a_null() -> None:
    """A null must not be read as 'no credential was issued' — that would prompt a retry
    and mint a second one."""
    import api.routes.frontier_agents as route

    fields = route.FrontierAgentFederateResponse.model_fields
    assert "audit" in fields
    desc = (fields["audit"].description or "").lower()
    assert "unattested" in desc
    assert "not un-issued" in desc or "not un issued" in desc
    # The distinction that caused the original misclassification is stated on the wire.
    assert "changes no aws state" in desc


def test_the_handler_takes_a_Request_so_the_principal_is_the_verified_one() -> None:
    """Without `Request` there is no verified identity, and the only alternative is a
    client-supplied header — which makes 'who got console access' spoofable by anyone who
    can reach the route."""
    import api.routes.frontier_agents as route

    params = inspect.signature(route.federate_operator_app).parameters
    assert "request" in params, "the handler must take Request to derive a verified principal"


def test_the_route_records_after_the_token_exists_not_before() -> None:
    """Ordering: a receipt written before the mint could attest a grant that never
    materialised. Asserted on ORDER in the source, since the two statements are both
    present and only their sequence encodes the property."""
    from pathlib import Path

    src = Path(route_file()).read_text(encoding="utf-8")
    mint = src.index('signin_token = token_payload["SigninToken"]')
    record = src.index("record_federation_credential(")
    assert mint < record, (
        "the audit receipt is written before the SigninToken is obtained, so it could "
        "attest a credential that was never issued"
    )


def route_file() -> str:
    import api.routes.frontier_agents as route
    return route.__file__


# ───────────── the handler is INVOKED, because static checks missed the defect ─────────────
#
# EVERY ROUTE TEST ABOVE IS STATIC — a signature, a model field, an ordering in the source
# — and a mutation run proved that is not enough. Wrapping the recording call in
# `None if True else GovernControlAuditService().record_federation_credential(...)`
# reintroduces the ORIGINAL defect (a successful mint recorded nowhere) and **survived all
# of them**, because `record_federation_credential(` is still present in the source and
# every signature is unchanged. Only invoking the handler and inspecting the response
# distinguishes "the call is written" from "the call runs".

def _stub_federation(monkeypatch, *, fail_audit: bool = False):
    """Stub STS + the signin-token fetch so the handler reaches its success path."""
    import api.routes.frontier_agents as route

    monkeypatch.setenv("FRONTIER_AGENTS_FEDERATION_ROLE_ARN",
                       "arn:aws:iam::000000000000:role/AvaFederation")

    class _Sts:
        def assume_role(self, **kw):
            assert kw["DurationSeconds"] == 3600
            return {"Credentials": {
                "AccessKeyId": "ASIAFAKE", "SecretAccessKey": "fakesecret",
                "SessionToken": "faketoken",
            }}

    monkeypatch.setattr(route.aws_clients, "client", lambda *a, **k: _Sts())
    monkeypatch.setattr(route.safe_fetch, "fetch_json",
                        lambda *a, **k: {"SigninToken": "SIGNIN-TOKEN-SECRET"})
    monkeypatch.setattr(route, "authenticated_principal", lambda r: "alice@example.com")

    calls: list = []

    class _Audit:
        def record_federation_credential(self, **kwargs):
            calls.append(kwargs)
            if fail_audit:
                raise RuntimeError("dynamodb unreachable")
            # A REAL receipt, not a sentinel string. The first draft returned "RECEIPT"
            # and pydantic rejected it at the response boundary -- which is the response
            # model correctly enforcing its type, and worth keeping as a reminder that a
            # loosely-typed stub can hide a contract.
            return _receipt()

    monkeypatch.setattr(route, "GovernControlAuditService", lambda: _Audit())
    return route, calls


def _req(route):
    return route.FrontierAgentFederateRequest(
        agent_id="aws-devops", operator_app_url="https://example.invalid/app",
    )


class _FakeRequest:
    headers: dict = {}


def _receipt():
    from models.govern_control_audit import ControlAuditReceipt
    return ControlAuditReceipt(recorded=True, live=True, source="control-audit")


def test_INVOKING_the_handler_produces_a_receipt(monkeypatch) -> None:
    """The behavioural test the static ones could not replace."""
    route, calls = _stub_federation(monkeypatch)
    out = route.federate_operator_app(req=_req(route), request=_FakeRequest())

    assert len(calls) == 1, "a successful credential mint must record exactly one receipt"
    assert out.audit is not None and out.audit.recorded is True
    # And the recorded principal is the VERIFIED one, not a header.
    assert calls[0]["principal"] == "alice@example.com"
    assert calls[0]["agent_id"] == "aws-devops"
    assert calls[0]["duration_seconds"] == 3600


def test_the_handler_never_hands_the_token_to_the_recorder(monkeypatch) -> None:
    """End-to-end version of the secret check: the real token flows through the handler."""
    route, calls = _stub_federation(monkeypatch)
    out = route.federate_operator_app(req=_req(route), request=_FakeRequest())

    # The token really did reach the response, so this test is not vacuous.
    assert "SIGNIN-TOKEN-SECRET" in out.signin_url
    blob = repr(calls[0])
    assert "SIGNIN-TOKEN-SECRET" not in blob
    assert "fakesecret" not in blob and "faketoken" not in blob


def test_an_audit_failure_still_returns_the_credential(monkeypatch) -> None:
    """The grant has happened. Re-raising would 500 a successful mint and the caller would
    retry, minting a SECOND credential."""
    route, _ = _stub_federation(monkeypatch, fail_audit=True)
    out = route.federate_operator_app(req=_req(route), request=_FakeRequest())
    assert out.audit is None
    assert out.signin_url, "the credential must still be returned"
