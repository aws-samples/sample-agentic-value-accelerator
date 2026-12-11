"""Shared pytest configuration for the control-plane backend suite.

Two things live here: Hypothesis's per-example deadline is taken off the property
tests, and parametrize ids that start with "/" are prefixed so the run can print its
own summary line. See each section below.
"""

from hypothesis import HealthCheck, settings


# ---------------------------------------------------------------------------
# Hypothesis: no per-example wall-clock deadline.
#
# Hypothesis defaults to failing any example that takes over 200ms. Every property
# test in this suite is pure in-process work - build a MagicMock or a model, call the
# function, assert on the result - and not one of them asserts anything about how long
# that takes. So the deadline does not measure the property under test. It measures how
# busy the machine was, which means it fails under load and passes in isolation.
#
# That was observed, not theorised: test_event_service.py's
# test_detail_type_matches_event_type failed at 372ms inside the full suite and passed
# standalone on the same commit. Roughly fifty other @settings decorators across
# test_api_properties, test_deployment_failure, test_deployment_history,
# test_deployment_status_transitions, test_outputs_roundtrip, test_script_properties
# and test_transformation_value_model carry the same latent flake; the one that fired
# was chance.
#
# A red suite on a healthy codebase is worse than a slow one. It trains everyone to
# re-run until green, and a re-run-until-green habit is how a real regression ships. So
# this is set once here rather than fifty times inline, which also covers property tests
# added later - the failure mode is a property of the default, not of any one test.
#
# This weakens no assertion: every property still runs its full max_examples and every
# assert is unchanged. Only the clock is gone. If a genuine performance regression ever
# needs guarding, that belongs in an explicit benchmark asserting a real bound, not in a
# 200ms default nobody chose.
#
# too_slow is suppressed for the same reason and no other: it is the same clock
# complaining that data generation was slow, again a property of the host.
# ---------------------------------------------------------------------------
settings.register_profile(
    "no-deadline",
    deadline=None,
    suppress_health_check=[HealthCheck.too_slow],
)
settings.load_profile("no-deadline")


# ---------------------------------------------------------------------------
# Parametrize ids must not begin with "/", or the suite cannot report itself.
#
# pytest 9 renders its terminal summary through rich (_pytest/logging.py, in
# pytest_sessionfinish). rich treats "[/x]" as a CLOSING markup tag, so a test id of
# "/etc/shadow" produces the line "FAILED ...::test_y[/etc/shadow]", rich finds a
# closing tag with no opening tag, and raises:
#
#   rich.errors.MarkupError: closing tag '[/etc/shadow]' at position 101
#   doesn't match any open tag
#
# That exception lands in pytest_sessionfinish, which means it does not fail a test -
# it destroys the summary for the WHOLE session. The run stops after its last
# "ERROR tests/..." line and prints no "N failed, M passed" at all. Any `tail` of the
# output therefore reads like a clean finish.
#
# This was not theoretical: it cost a full day of gate readings. Several agents and a
# human all recorded "baselines" from a truncated tail, believing they could see their
# own result. The venv (pytest 7.4.4) still prints the line, so the breakage only
# appears under the newer pytest on PATH - which is the worst shape for a gate, because
# whether you can read it depends on which interpreter you happened to use.
#
# A collect-only sweep found 21 such ids, in several files, every one a URL or
# filesystem path: "/etc/shadow", "//attacker.example.com", "/api/v 2",
# "/govern/compliance-evidence/frameworks/soc2/export", and so on. They are all
# legitimate - these are path-jail, SSRF and routing tests, and the payload under test
# SHOULD be an absolute path. So the value must not change; only its display id.
#
# Measured against rich directly: breakage requires "[" to be immediately followed by
# "/". Any single safe character in between is enough - "_", ":", ".", "-" all render.
# "_" is used here because it leaves the path itself intact and readable, so `-k`
# selectors matching on the path substring keep working.
#
# Fixing it here rather than at the 21 sites is deliberate: a per-site fix cannot stop
# the 22nd. This hook is only consulted for parameters with no explicit id, which is
# exactly the set that can generate an unsafe one.
# ---------------------------------------------------------------------------
def pytest_make_parametrize_id(config, val, argname):
    """Prefix "_" onto any string parameter starting with "/". See above."""
    if isinstance(val, str) and val.startswith("/"):
        return f"_{val}"
    return None


# ---------------------------------------------------------------------------
# No test may reach a real DynamoDB table.
#
# Measured 2026-10-28: a test run wrote **251 rows** into the live
# `fsi-control-plane-govern-audit` table in us-east-2, naming fixture agents
# (`agentcore-r1`, `agentcore-r4`, `b`). They had to be deleted by hand.
#
# The cause is a combination that defeats ordinary care:
#   1. The control-audit recorders are wired into eight mutating route handlers, so ANY
#      test that POSTs a fleet action writes a row as a side effect - the test does not
#      mention audit, DynamoDB, or boto3 anywhere.
#   2. Both the recorder and `GovernAuditService.append()` wrap the write in a broad
#      `except Exception`, by design, so that an audit failure can never block
#      containment during an incident. The consequence is that a test CANNOT detect the
#      write by observing a failure - success and failure look identical.
#   3. The table region resolves differently per context, so "it would have gone to a
#      region with no table" is not a defence you can rely on.
#
# Stubbing per-file was the previous mitigation and it does not generalise: it protects
# the file that remembers to do it. This guard is autouse and session-wide, so a new test
# is protected by default and an attempt to reach DynamoDB fails LOUDLY instead of
# quietly persisting.
#
# A test that genuinely wants to exercise a DynamoDB path should request the
# `allow_real_dynamodb` fixture, which is explicit and greppable.
# ---------------------------------------------------------------------------

import os as _os

import pytest as _pytest


class _DynamoDBWriteBlocked(RuntimeError):
    """Raised when a test tries to construct a real DynamoDB client."""


@_pytest.fixture
def allow_real_dynamodb(monkeypatch):
    """Opt out of the guard below, explicitly and visibly."""
    monkeypatch.setenv("AVA_TEST_ALLOW_DYNAMODB", "1")
    return True


@_pytest.fixture(autouse=True)
def _block_real_dynamodb(monkeypatch):
    """Block real DynamoDB TRAFFIC, at the HTTP transport.

    The first version of this guard blocked CLIENT CONSTRUCTION, and that was wrong: it
    took the suite from 62 failures to 179. `botocore.stub.Stubber` wraps a REAL client
    object and intercepts above the transport, so a test using the standard stubbing
    pattern never sends a byte but does construct a client. Blocking construction failed
    ~117 tests that were already hermetic.

    Hooking the transport instead gets both properties: Stubber still works, because it
    short-circuits before `send` is ever reached, and anything that would actually leave
    the process raises. That is the real property worth asserting - not "no client was
    built" but "no request was sent".
    """
    import botocore.httpsession

    real_send = botocore.httpsession.URLLib3Session.send

    def guarded(self, request, *args, **kwargs):
        host = ""
        try:
            host = (request.url or "").split("/")[2].lower()
        except Exception:  # noqa: BLE001 - never let the guard mask the real error
            host = ""
        if "dynamodb" in host and not _os.getenv("AVA_TEST_ALLOW_DYNAMODB"):
            raise _DynamoDBWriteBlocked(
                f"A test sent a real request to {host}. Suite writes have reached the "
                f"live govern-audit table before (251 rows, 2026-10-28), and because the "
                f"audit path swallows exceptions by design the test could not tell. Stub "
                f"the client (botocore Stubber works fine under this guard), or request "
                f"the `allow_real_dynamodb` fixture if real traffic is genuinely intended."
            )
        return real_send(self, request, *args, **kwargs)

    monkeypatch.setattr(botocore.httpsession.URLLib3Session, "send", guarded)
    yield


# ---------------------------------------------------------------------------
# No cached AWS client may cross a test boundary.
#
# `core.aws_clients` caches constructed clients for the process lifetime (one per
# service/region/config/kwargs/credential-set, added 2026-12-03 to remove a measured
# 3-21 ms construction cost paid on every one of 336 call sites). That is process-wide
# state, so without this fixture one test's REAL client is served to the next.
#
# The guard above is not defeated by it - that one patches `URLLib3Session.send` on the
# CLASS, so a client built in an earlier test is still intercepted, and
# `test_aws_client_cache.py::test_the_dynamodb_write_block_guard_still_fires_on_a_cached_client`
# asserts exactly that rather than leaving it to reasoning. The leak this closes is the
# other common pattern: a test that monkeypatches `boto3.client` or `aws_clients.client`
# to intercept CONSTRUCTION gets nothing to intercept if a previous test already cached a
# real client under the same key.
#
# Declared after the DynamoDB guard on purpose, so on teardown the cache is emptied while
# that guard is still installed.
# ---------------------------------------------------------------------------


@_pytest.fixture(autouse=True)
def _reset_aws_client_cache():
    """Start and end every test with an empty `core.aws_clients` client cache."""
    from core import aws_clients

    aws_clients.reset_client_cache()
    yield
    aws_clients.reset_client_cache()
