"""`enable_tracing` / `enable_transaction_search` must not publish the backend's own ARN.

THE DEFECT. Both handlers returned `"error": str(e)` on failure. A botocore
AccessDeniedException message quotes the DENIED PRINCIPAL verbatim:

    User: arn:aws:sts::<account>:assumed-role/<role>/<session> is not authorized to
    perform: xray:UpdateTraceSegmentDestination

so a 403 from either endpoint put the backend's own assumed-role ARN - including the
12-digit account id and the role name - into an API response body. There is no masking
middleware behind these routes. Both are ADMIN-gated, which limits who can trigger it and
does not make the payload safe: CLAUDE.md's rule is on the RESPONSE, not on the audience.

The same file already had the convention 157 lines earlier (`_err_code`), and
`security_utils` already had both helpers. This was a correction that never propagated,
not a missing capability.

THE REPO'S TWO-HELPER CONVENTION, and both are applied here:

    sanitize_error_message   for a RESPONSE - masks ARNs and account ids, strips file
                             paths, truncates to 100 chars
    mask_aws_error           for a LOG LINE - masks the identifiers, keeps the full
                             message and the AWS error code for diagnosis

`mask_aws_error`'s own docstring records that "it only goes to the log" is where three
previous leaks in this repo were sitting, so the log lines in these two handlers are
masked too - not just the response.

A STRUCTURED `error_code` IS ADDED alongside, because the previous payload's only
machine-readable signal WAS the raw message. Masking it without replacing it would have
traded a leak for an unusable error.

ASSERTED AT THE SHAPE BOUNDARY - the service method, with a stubbed client - rather than
over HTTP, so the gate holds with no credentials, no AWS, and regardless of whether the
container has been rebuilt. Same approach as `test_agents_route_masking.py`.
"""

from __future__ import annotations

import json
import re

import pytest
from botocore.exceptions import BotoCoreError, ClientError

from services.govern_agentcore_service import GovernAgentCoreService

REGION = "us-east-1"

#: Any 12-digit run - the same pattern the repo's own secret scanner looks for.
_TWELVE_DIGITS = re.compile(r"\b[0-9]{12}\b")

#: A real AccessDenied message shape. The account id here is the RFC-5737-style
#: placeholder 123456789012, never a real one - see CLAUDE.md on never quoting the value
#: you are removing.
DENIED_MESSAGE = (
    "User: arn:aws:sts::123456789012:assumed-role/ava-govern-role/BedrockAgentCore-x1b "
    "is not authorized to perform: xray:UpdateTraceSegmentDestination on resource: "
    "arn:aws:xray:us-east-1:123456789012:*"
)


def _access_denied() -> ClientError:
    return ClientError(
        {"Error": {"Code": "AccessDeniedException", "Message": DENIED_MESSAGE}},
        "UpdateTraceSegmentDestination",
    )


class _BotoCoreBoom(BotoCoreError):
    """BotoCoreError carries no response dict, so it exercises the other except arm."""

    fmt = DENIED_MESSAGE


def _assert_clean(payload: dict) -> None:
    """No account id and no raw ARN anywhere in the serialised response."""
    blob = json.dumps(payload)
    assert not _TWELVE_DIGITS.search(blob), f"12-digit run in response: {blob}"
    assert "arn:aws:sts::" not in blob, f"raw STS ARN in response: {blob}"
    assert "assumed-role/ava-govern-role" not in blob, f"role name in response: {blob}"


class TestTransactionSearchFailureIsMasked:
    def _svc(self, monkeypatch, exc):
        svc = GovernAgentCoreService(region=REGION)

        class _Xray:
            def update_trace_segment_destination(self, **_kw):
                raise exc

        monkeypatch.setattr(
            "core.aws_clients.client", lambda service, region=None, **_k: _Xray()
        )
        return svc

    def test_access_denied_leaks_no_account_id_or_arn(self, monkeypatch):
        """THE regression. `"error": str(e)` is what this forbids."""
        svc = self._svc(monkeypatch, _access_denied())
        out = svc.enable_transaction_search()
        assert out["success"] is False
        _assert_clean(out)

    def test_the_error_is_still_identifiable(self, monkeypatch):
        """Masking must not leave the caller with nothing to branch on."""
        svc = self._svc(monkeypatch, _access_denied())
        out = svc.enable_transaction_search()
        assert out["error_code"] == "AccessDeniedException"

    def test_the_actionable_guidance_survives(self, monkeypatch):
        svc = self._svc(monkeypatch, _access_denied())
        out = svc.enable_transaction_search()
        assert "xray:UpdateTraceSegmentDestination" in out["message"]

    def test_the_botocore_arm_is_masked_too(self, monkeypatch):
        """A BotoCoreError has no response dict, so it takes a different except arm -
        and that arm had the identical `str(e)`."""
        svc = self._svc(monkeypatch, _BotoCoreBoom())
        out = svc.enable_transaction_search()
        assert out["success"] is False
        _assert_clean(out)
        assert out["error_code"] == "_BotoCoreBoom"

    def test_the_already_enabled_path_still_reports_success(self, monkeypatch):
        """The happy-ish path must not be collateral damage: AWS answers an
        already-configured destination with an error, which this reads as success."""
        exc = ClientError(
            {"Error": {"Code": "ValidationException",
                       "Message": "Destination is already set to CloudWatchLogs"}},
            "UpdateTraceSegmentDestination",
        )
        svc = self._svc(monkeypatch, exc)
        out = svc.enable_transaction_search()
        assert out["success"] is True

    def test_success_is_unchanged(self, monkeypatch):
        svc = GovernAgentCoreService(region=REGION)

        class _Xray:
            def update_trace_segment_destination(self, **_kw):
                return {}

        monkeypatch.setattr(
            "core.aws_clients.client", lambda service, region=None, **_k: _Xray()
        )
        out = svc.enable_transaction_search()
        assert out["success"] is True
        _assert_clean(out)


class TestEnableTracingFailureIsMasked:
    def test_access_denied_leaks_no_account_id_or_arn(self, monkeypatch):
        svc = GovernAgentCoreService(region=REGION)

        # Fail at the first AWS touch inside the try, so the except arm under test runs.
        def _boom(service, region=None, **_k):
            raise _access_denied()

        monkeypatch.setattr("core.aws_clients.client", _boom)
        out = svc.enable_tracing("agent-x")
        assert out["success"] is False
        _assert_clean(out)
        assert out["error_code"] == "AccessDeniedException"

    def test_the_guidance_names_the_missing_permissions(self, monkeypatch):
        svc = GovernAgentCoreService(region=REGION)
        monkeypatch.setattr(
            "core.aws_clients.client",
            lambda service, region=None, **_k: (_ for _ in ()).throw(_access_denied()),
        )
        out = svc.enable_tracing("agent-x")
        assert "logs:PutDeliverySource" in out["message"]

    def test_the_agent_not_found_path_carries_no_aws_identifiers(self, monkeypatch):
        """This arm never touched `str(e)`, but it echoes a caller-supplied id - so it is
        asserted rather than assumed, in case someone passes an ARN as the agent id."""
        svc = GovernAgentCoreService(region=REGION)

        class _Stub:
            def get_caller_identity(self):
                return {"Account": "123456789012"}

            def create_log_group(self, **_kw):
                return {}

        monkeypatch.setattr(
            "core.aws_clients.client", lambda service, region=None, **_k: _Stub()
        )

        class _Empty:
            agents: list = []

        monkeypatch.setattr(svc, "get_agents", lambda: _Empty())
        out = svc.enable_tracing("no-such-agent")
        assert out["success"] is False
        _assert_clean(out)


class TestTheHelpersThemselves:
    """Pin the two helpers against this exact message, so a change to either is caught
    here rather than in whichever handler happens to be read next."""

    def test_sanitize_strips_account_and_role_for_a_response(self):
        from core.security_utils import sanitize_error_message

        out = sanitize_error_message(DENIED_MESSAGE) or ""
        assert not _TWELVE_DIGITS.search(out)
        assert "ava-govern-role" not in out

    def test_mask_aws_error_strips_them_for_a_log_too(self):
        from core.security_utils import mask_aws_error

        out = mask_aws_error(DENIED_MESSAGE) or ""
        assert not _TWELVE_DIGITS.search(out)
        assert "ava-govern-role" not in out

    def test_the_log_form_keeps_the_action_for_diagnosis(self):
        """The whole reason logs get a different helper from responses."""
        from core.security_utils import mask_aws_error

        assert "xray:UpdateTraceSegmentDestination" in (mask_aws_error(DENIED_MESSAGE) or "")

    @pytest.mark.parametrize("value", [None, "", "no identifiers here"])
    def test_neither_helper_raises_on_a_benign_input(self, value):
        from core.security_utils import mask_aws_error, sanitize_error_message

        sanitize_error_message(value)
        mask_aws_error(value)
