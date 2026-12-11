"""Two defects that blocked everything else about IAM, pinned.

**Defect 1 - nothing could use a scoped role.** There was no code path that could run the
Govern backend as anything other than the process's ambient identity, which in this
deployment is a developer IAM user holding `AdministratorAccess` through a `~/.aws` bind
mount. Under `AdministratorAccess` a permission gap cannot surface, which is why
`infrastructure/iam/ava-govern-required-actions.md` could find a 58-action gap that had
never once been observed. `core/aws_clients.py` is the path; the assertion that matters
most here is `test_a_failed_assumption_does_not_fall_back_to_ambient_credentials` - a
fallback would make a misconfigured least-privilege deployment look exactly like a working
one, which is the defect class this repo keeps removing.

**Defect 2 - a denied read could not say what it needed.** `core/aws_paging` caught
`ClientError` and kept only `str(e)`, discarding the structured code, at 48 call sites. So
"you are missing a grant", "this service is switched off here" and "there really are zero
rows" arrived at the UI as the same value, and three separate regex workarounds grew up to
re-parse the code out of botocore's `__str__` template. `error_code`, `api` and `service`
are additive fields on `PageResult` now, so every pre-existing caller is unaffected and a
caller that wants the attribution can have it.

`botocore.stub.Stubber` against real clients throughout, following
`tests/test_govern_scp_truncation.py`. Stubber validates fixtures against the real response
shape, so a fixture missing a required member fails the TEST with `ParamValidationError`
rather than revealing a code bug. Every account id is the placeholder 123456789012.
"""

from datetime import datetime, timedelta, timezone

import boto3
import pytest
from botocore.stub import Stubber

from core import aws_clients
from core.aws_clients import AssumedCredentials, RoleAssumptionError
from core.aws_paging import (
    DENIAL_CODES,
    PAGE_FAILED_MARKER,
    PageResult,
    denial_note,
    iam_action,
    paginate_bounded,
)
from core.config import settings

ACCOUNT = "123456789012"
ROLE = f"arn:aws:iam::{ACCOUNT}:role/AVAGovernRole"


# ---------------------------------------------------------------------------
# Fixtures
# ---------------------------------------------------------------------------


def _client(service: str, region: str = "us-east-1"):
    return boto3.client(
        service,
        region_name=region,
        aws_access_key_id="testing",
        aws_secret_access_key="testing",
    )


@pytest.fixture
def clean_factory():
    """Every test starts with no cached credentials, session or STS client."""
    aws_clients.invalidate()
    yield
    aws_clients.invalidate()


@pytest.fixture
def scoped(monkeypatch, clean_factory):
    """Configure a role, and hand back a Stubber on the STS client used to assume it."""
    monkeypatch.setattr(settings, "AVA_GOVERN_ROLE_ARN", ROLE)
    monkeypatch.setattr(settings, "AVA_GOVERN_ROLE_SESSION_NAME", "ava-test")
    monkeypatch.setattr(settings, "AVA_GOVERN_ROLE_EXTERNAL_ID", "")
    monkeypatch.setattr(settings, "AVA_GOVERN_ROLE_DURATION_SECONDS", 3600)
    monkeypatch.setattr(settings, "AVA_GOVERN_ROLE_REFRESH_MARGIN_SECONDS", 600)
    monkeypatch.setattr(settings, "AVA_GOVERN_ROLE_FAILURE_TTL_SECONDS", 0)
    sts = _client("sts")
    monkeypatch.setattr(aws_clients, "_sts", sts)
    stub = Stubber(sts)
    stub.activate()
    try:
        yield stub
    finally:
        stub.deactivate()


def _assume_response(*, minutes_valid: int = 60, key: str = "ASIAEXAMPLEKEY001"):
    expires = datetime.now(timezone.utc) + timedelta(minutes=minutes_valid)
    return {
        "Credentials": {
            "AccessKeyId": key,
            "SecretAccessKey": "secret",
            "SessionToken": "token",
            "Expiration": expires,
        },
        "AssumedRoleUser": {
            "AssumedRoleId": "AROAEXAMPLE:ava-test",
            "Arn": f"arn:aws:sts::{ACCOUNT}:assumed-role/AVAGovernRole/ava-test",
        },
    }


def _model(i: int) -> dict:
    return {
        "ModelName": f"m{i}",
        "ModelArn": f"arn:aws:sagemaker:us-east-1:{ACCOUNT}:model/m{i}",
        "CreationTime": 0,
    }


# ===========================================================================
# Defect 1 - the scoped-role path
# ===========================================================================


def test_no_role_configured_means_ambient_credentials_and_no_sts_call(clean_factory, monkeypatch):
    """The default is the historical behaviour, and it must not touch STS at all.

    `credentials()` returning None is the signal for "use ambient", and it is the ONLY
    None this function produces - a configured role that cannot be assumed raises.
    """
    monkeypatch.setattr(settings, "AVA_GOVERN_ROLE_ARN", "")

    def _explode(*_a, **_k):  # pragma: no cover - asserted by not being called
        raise AssertionError("STS must not be reached when no role is configured")

    monkeypatch.setattr(aws_clients, "_assume", _explode)

    assert aws_clients.is_scoped() is False
    assert aws_clients.credentials() is None
    # Still builds a usable client.
    assert aws_clients.client("logs", "us-east-2").meta.region_name == "us-east-2"


def test_a_configured_role_is_assumed_once_and_cached(scoped):
    """One assumption serves every client build until the credentials go stale.

    Pinned because the alternative is an sts:AssumeRole per client, and a single Govern
    page load builds dozens of clients across several services.
    """
    scoped.add_response("assume_role", _assume_response(), {
        "RoleArn": ROLE, "RoleSessionName": "ava-test", "DurationSeconds": 3600,
    })

    first = aws_clients.credentials()
    assert first is not None and first.access_key_id == "ASIAEXAMPLEKEY001"

    # No second stubbed response exists, so a second STS call would raise
    # StubAssertionError. Four more reads have to be served from the cache.
    for _ in range(4):
        assert aws_clients.credentials() is first
    scoped.assert_no_pending_responses()


def test_credentials_are_refreshed_before_they_expire_not_after(scoped, monkeypatch):
    """The margin is the point: a set that is valid AT THE CHECK can expire mid-call.

    An expired credential inside a read surfaces as `ExpiredToken`, which reads like a
    permission problem and is not one - so the staleness test has to fire while the
    session is still usable, never at the instant of expiry.
    """
    monkeypatch.setattr(settings, "AVA_GOVERN_ROLE_REFRESH_MARGIN_SECONDS", 600)

    # 5 minutes left is INSIDE the 10-minute margin, so this set is already stale.
    nearly_done = AssumedCredentials(
        access_key_id="ASIAEXAMPLEKEYOLD", secret_access_key="s", session_token="t",
        expires_at=datetime.now(timezone.utc) + timedelta(minutes=5),
    )
    assert nearly_done.stale(600) is True
    # 30 minutes left is outside it.
    fresh = AssumedCredentials(
        access_key_id="ASIAEXAMPLEKEYNEW", secret_access_key="s", session_token="t",
        expires_at=datetime.now(timezone.utc) + timedelta(minutes=30),
    )
    assert fresh.stale(600) is False

    monkeypatch.setattr(aws_clients, "_creds", nearly_done)
    scoped.add_response("assume_role", _assume_response(key="ASIAEXAMPLEKEY002"), {
        "RoleArn": ROLE, "RoleSessionName": "ava-test", "DurationSeconds": 3600,
    })

    got = aws_clients.credentials()
    assert got is not None and got.access_key_id == "ASIAEXAMPLEKEY002"
    scoped.assert_no_pending_responses()


def test_a_failed_assumption_does_not_fall_back_to_ambient_credentials(scoped):
    """THE assertion of this file.

    A silent fallback would mean a misconfigured least-privilege deployment presented as
    a working one: the dashboard fills in, every number is real, and the role under test
    was never exercised. So a configured-but-unassumable role must raise, and the raise
    has to reach the client builder rather than being absorbed inside it.
    """
    scoped.add_client_error(
        "assume_role", service_error_code="AccessDenied",
        service_message="User is not authorized to perform: sts:AssumeRole",
    )

    with pytest.raises(RoleAssumptionError) as exc:
        aws_clients.client("bedrock-agentcore-control", "us-east-1")

    assert exc.value.error_code == "AccessDenied"
    # The ARN is masked: botocore's own AssumeRole denial text names the account id and
    # both role names, and this message reaches the logs.
    assert ACCOUNT not in str(exc.value)
    assert "falling back to ambient credentials" in str(exc.value)


def test_the_failure_reason_is_reported_rather_than_a_summary_of_it(scoped, monkeypatch):
    """A repeated failure re-raises the SAME error, not a second story about it.

    The short negative cache exists so one unreachable STS cannot turn a single page load
    into dozens of serialized connect-timeouts. It must not become a second error message
    for one misconfiguration.
    """
    monkeypatch.setattr(settings, "AVA_GOVERN_ROLE_FAILURE_TTL_SECONDS", 30)
    scoped.add_client_error("assume_role", service_error_code="ExpiredToken")

    with pytest.raises(RoleAssumptionError) as first:
        aws_clients.credentials()
    # No second stubbed response: a second STS call would fail the stub, so the brake has
    # to be what answers here.
    with pytest.raises(RoleAssumptionError) as second:
        aws_clients.credentials()

    assert second.value is first.value
    assert second.value.error_code == "ExpiredToken"
    scoped.assert_no_pending_responses()


def test_a_failure_that_never_reached_sts_gets_no_synthetic_error_code(scoped, monkeypatch):
    """A connect timeout is not a policy decision and must not be dressed as one.

    `error_code=None` is the honest value: "AWS refused this" and "the call never
    arrived" need different operator actions, and a synthetic code erases the difference.
    """
    from botocore.exceptions import EndpointConnectionError

    def _boom(**_kwargs):
        raise EndpointConnectionError(endpoint_url="https://sts.us-east-1.amazonaws.com")

    monkeypatch.setattr(aws_clients._sts_client(), "assume_role", _boom)

    with pytest.raises(RoleAssumptionError) as exc:
        aws_clients.credentials()
    assert exc.value.error_code is None
    assert "EndpointConnectionError" in str(exc.value)


def test_status_never_triggers_an_assumption(scoped):
    """A health reporter that could itself break a request is not a health reporter."""
    before = aws_clients.status()
    assert before["scoped"] is True
    assert before["live"] is None          # configured, not yet exercised
    assert ACCOUNT not in str(before)
    scoped.assert_no_pending_responses()   # no STS call was made


def test_status_distinguishes_unconfigured_from_configured_but_broken(scoped, monkeypatch):
    monkeypatch.setattr(settings, "AVA_GOVERN_ROLE_FAILURE_TTL_SECONDS", 30)
    scoped.add_client_error("assume_role", service_error_code="AccessDenied")
    with pytest.raises(RoleAssumptionError):
        aws_clients.credentials()

    broken = aws_clients.status()
    assert broken == {
        **broken,
        "scoped": True,
        "live": False,
        "error_code": "AccessDenied",
    }

    monkeypatch.setattr(settings, "AVA_GOVERN_ROLE_ARN", "")
    unconfigured = aws_clients.status()
    assert unconfigured["scoped"] is False
    assert unconfigured["live"] is None


# ---------------------------------------------------------------------------
# Defect 1b - the region tiers survive role assumption
# ---------------------------------------------------------------------------
#
# core/region_config.py warns that getting the tiers backwards fails SILENTLY: an AWS call
# against the wrong region returns that region's smaller or empty inventory rather than
# raising. A credential layer is an easy place to collapse them, so each rule gets its own
# assertion. `endpoint_url` is the probe, not `meta.region_name` - botocore reports
# `aws-global` as the region for several global endpoints, which hides the distinction the
# tiers are about.


@pytest.mark.parametrize("region", ["us-east-1", "us-east-2", "eu-west-1", "ap-southeast-2"])
def test_tier2_governed_regions_pass_through_unchanged_unscoped(clean_factory, monkeypatch, region):
    """A governed region is never rewritten to the control plane.

    If it were, `core.multiregion.run_over_regions` would fan out over the governed set
    and read one region N times - and AWS would answer 200 each time, so nothing would
    raise and the merged total would simply be wrong.
    """
    monkeypatch.setattr(settings, "AVA_GOVERN_ROLE_ARN", "")
    c = aws_clients.client("bedrock-agentcore-control", region)
    assert c.meta.endpoint_url == f"https://bedrock-agentcore-control.{region}.amazonaws.com"


@pytest.mark.parametrize("region", ["us-east-1", "us-east-2", "eu-west-1", "ap-southeast-2"])
def test_tier2_governed_regions_pass_through_unchanged_scoped(scoped, region):
    """The same, under an assumed role. One assumption, four regions."""
    scoped.add_response("assume_role", _assume_response(), {
        "RoleArn": ROLE, "RoleSessionName": "ava-test", "DurationSeconds": 3600,
    })
    c = aws_clients.client("bedrock-agentcore-control", region)
    assert c.meta.endpoint_url == f"https://bedrock-agentcore-control.{region}.amazonaws.com"


def test_one_assumption_serves_a_whole_tier2_fanout(scoped):
    """The STS call does NOT use the caller's region, so a fan-out assumes once.

    Three governed regions, one stubbed assume_role response. A per-region assumption
    would be three STS calls and would also tie the credentials to whichever region
    happened to ask first.
    """
    scoped.add_response("assume_role", _assume_response(), {
        "RoleArn": ROLE, "RoleSessionName": "ava-test", "DurationSeconds": 3600,
    })
    for region in ("us-east-1", "us-east-2", "eu-west-1"):
        aws_clients.client("bedrock", region)
    scoped.assert_no_pending_responses()


def test_tier3_hard_pins_survive_assumption(scoped):
    """`support` and `health` are NOT auto-pinned by botocore, so a wrong region here is
    a real failure rather than a misleading one. The pin has to win over the caller."""
    scoped.add_response("assume_role", _assume_response(), {
        "RoleArn": ROLE, "RoleSessionName": "ava-test", "DurationSeconds": 3600,
    })
    # Asked for eu-west-1; support.eu-west-1 does not serve the API.
    assert aws_clients.client("support", "eu-west-1").meta.endpoint_url == (
        "https://support.us-east-1.amazonaws.com"
    )
    assert aws_clients.client("health", "us-east-2").meta.endpoint_url == (
        "https://global.health.amazonaws.com"
    )


def test_tier3_autopinned_services_survive_assumption(scoped):
    """Cost Explorer, Organizations and IAM are rewritten by botocore itself. Passing a
    governed region is harmless, and the resolved endpoint must still be the pinned one."""
    scoped.add_response("assume_role", _assume_response(), {
        "RoleArn": ROLE, "RoleSessionName": "ava-test", "DurationSeconds": 3600,
    })
    assert "ce.us-east-1" in aws_clients.client("ce", "us-east-2").meta.endpoint_url
    assert "organizations.us-east-1" in aws_clients.client(
        "organizations", "eu-west-1").meta.endpoint_url
    assert aws_clients.client("iam", "eu-west-1").meta.endpoint_url == (
        "https://iam.amazonaws.com"
    )


def test_tier1_control_plane_tables_are_not_discovered_by_the_factory(scoped):
    """The caller passes `table_region(KEY)`; the factory must not infer it.

    A control-plane table picked by discovery is a split-brain write target, which is why
    `region_config.table_region` resolves from configuration and never by probing. The
    factory's job is to honour the region it is given, including for `resource()`.
    """
    scoped.add_response("assume_role", _assume_response(), {
        "RoleArn": ROLE, "RoleSessionName": "ava-test", "DurationSeconds": 3600,
    })
    ddb = aws_clients.resource("dynamodb", "us-east-2")
    assert ddb.meta.client.meta.endpoint_url == "https://dynamodb.us-east-2.amazonaws.com"


def test_the_default_config_sets_timeouts_and_a_pool_and_leaves_retries_alone():
    """`max_attempts` means RETRIES, not attempts, and setting it to 1 measurably broke a
    working read in this codebase, so retries stay at botocore's default.

    The docstring here used to end "The default Config is timeouts and nothing else", and
    that stopped being true on 2026-12-04: `max_pool_connections` was set NOWHERE in the
    codebase, so every client took botocore's 10 against a declared handler ceiling of 40,
    and a shared client manufactured a TLS handshake for every borrower past the tenth.
    The pool size is DERIVED from `core.threadpool`, so it is asserted here against that
    resolver rather than as a literal. The shape itself is pinned in
    `tests/test_aws_client_pool_sizing.py`.
    """
    from core import threadpool

    cfg = aws_clients.default_config()
    assert cfg.connect_timeout == settings.AVA_AWS_CONNECT_TIMEOUT_SECONDS
    assert cfg.read_timeout == settings.AVA_AWS_READ_TIMEOUT_SECONDS
    assert cfg.retries is None
    assert cfg.max_pool_connections == aws_clients._pool_connections(
        threadpool.resolve_total_tokens()[0]
    )


def test_a_callers_own_config_is_used_verbatim(clean_factory, monkeypatch):
    """Seven distinct Config profiles already exist in services/, three with retry
    settings the code documents as load-bearing. This factory does not flatten them."""
    from botocore.config import Config

    monkeypatch.setattr(settings, "AVA_GOVERN_ROLE_ARN", "")
    mine = Config(connect_timeout=3, read_timeout=8, retries={"max_attempts": 2})
    c = aws_clients.client("glue", "us-east-1", config=mine)
    assert c.meta.config.read_timeout == 8
    # botocore NORMALIZES this: `max_attempts: 2` becomes `total_max_attempts: 3`, which
    # is the "max_attempts means retries, not attempts" trap in its most literal form.
    # Asserted in the normalized form so the test states what botocore actually does.
    assert c.meta.config.retries == {"total_max_attempts": 3, "mode": "legacy"}


# ---------------------------------------------------------------------------
# process_cached - a process-lifetime handle must not outlive its credentials
# ---------------------------------------------------------------------------


def test_a_process_cached_handle_is_built_once_on_unchanged_credentials(clean_factory, monkeypatch):
    """The point of the cache: the builder runs once, not once per call."""
    monkeypatch.setattr(settings, "AVA_GOVERN_ROLE_ARN", "")
    calls = []

    def build():
        calls.append(1)
        return object()

    first = aws_clients.process_cached("k", build)
    second = aws_clients.process_cached("k", build)
    assert first is second
    assert len(calls) == 1


def test_a_credential_rotation_rebuilds_a_process_cached_handle(clean_factory, monkeypatch):
    """The ExpiredToken bug, pinned.

    A client built on an assumed session holds those credentials STATICALLY. Caching one
    for the process lifetime therefore keeps presenting an expired session and starts
    failing ~50 minutes in, on a deployment that worked all along. A rotation has to come
    back as an ordinary cache miss.
    """
    monkeypatch.setattr(settings, "AVA_GOVERN_ROLE_ARN", ROLE)
    epochs = iter(["epoch-one", "epoch-one", "epoch-two"])
    monkeypatch.setattr(aws_clients, "credential_epoch", lambda: next(epochs))

    built = []

    def build():
        handle = object()
        built.append(handle)
        return handle

    first = aws_clients.process_cached("k", build)
    assert aws_clients.process_cached("k", build) is first   # same epoch, cache hit
    rotated = aws_clients.process_cached("k", build)         # new epoch, must rebuild
    assert rotated is not first
    assert len(built) == 2


def test_a_rotation_replaces_the_entry_rather_than_accumulating_one_per_hour(
    clean_factory, monkeypatch
):
    """One entry per KEY, not per key+epoch.

    The epoch deliberately lives in the VALUE. Had it gone into the key, a long-running
    process would leak one dead handle per rotation - about one an hour, forever.
    """
    monkeypatch.setattr(settings, "AVA_GOVERN_ROLE_ARN", ROLE)
    seq = iter([f"epoch-{i}" for i in range(5)])
    monkeypatch.setattr(aws_clients, "credential_epoch", lambda: next(seq))

    for _ in range(5):
        aws_clients.process_cached("k", object)

    assert list(aws_clients._handles) == ["k"]


def test_process_cached_does_not_swallow_a_failed_assumption(clean_factory, monkeypatch):
    """A role that cannot be assumed must not be reported as a cached handle.

    `credential_epoch` raises here, and that is correct: the handle being keyed could not
    have been built either, and a key computed from a stale-but-readable global would
    quietly pin a dead session.
    """
    monkeypatch.setattr(settings, "AVA_GOVERN_ROLE_ARN", ROLE)

    def boom():
        raise RoleAssumptionError(ROLE, "AccessDenied", "trust policy refused")

    monkeypatch.setattr(aws_clients, "credential_epoch", boom)
    with pytest.raises(RoleAssumptionError):
        aws_clients.process_cached("k", object)
    assert "k" not in aws_clients._handles


def test_invalidate_drops_process_cached_handles(clean_factory, monkeypatch):
    """Otherwise one test's handle is served to the next for the process lifetime."""
    monkeypatch.setattr(settings, "AVA_GOVERN_ROLE_ARN", "")
    first = aws_clients.process_cached("k", object)
    aws_clients.invalidate()
    assert aws_clients.process_cached("k", object) is not first


def test_no_module_level_client_cache_omits_the_credential_epoch():
    """The gate. A client memoised for the process lifetime without the epoch in its key
    is an ExpiredToken waiting on a scoped deployment, and it passes every test and every
    demo because the ambient path has no such boundary.

    Measured by AST rather than grep: a function that caches on a module-level name AND
    builds an AWS client in its body. The previous measurement grepped for the name
    `_clients` specifically, which is why it reported one such cache when there were
    twelve.

    `core/aws_clients._sts_client` is the one legitimate exception and is named rather
    than pattern-matched: it is built on AMBIENT credentials because it is what PRODUCES
    the epoch, so keying it on the epoch would be circular.

    TWO BLIND SPOTS THIS CHECK HAD, both since closed:

      * It required `ast.Global`. A client cached in a module-level DICT needs no `global`
        declaration - `_clients[key] = ...` mutates the object rather than rebinding the
        name - so that shape was invisible. Zero such sites existed when measured, which
        is luck rather than design; `ast.Global` is no longer the only trigger.
      * It only sees a client cached DIRECTLY. A module-level cache of a service OBJECT
        that memoises its own client one level down was invisible to it, and 70 of those
        existed. That is a separate check, because it needs a type walk rather than a
        pattern match:
        `tests/test_credential_lifetime_boundaries.py::test_no_process_wide_cache_of_a_client_holder_omits_the_credential_epoch`.
    """
    import ast
    import os

    allowed = {("src/core/aws_clients.py", "_sts_client")}
    offenders = []

    for dirpath, dirnames, filenames in os.walk("src"):
        dirnames[:] = [d for d in dirnames if d != "__pycache__"]
        for fn in sorted(filenames):
            if not fn.endswith(".py"):
                continue
            path = os.path.join(dirpath, fn)
            with open(path, "r", encoding="utf-8") as fh:
                source = fh.read()
            try:
                tree = ast.parse(source)
            except SyntaxError:
                continue

            module_names = set()
            for node in tree.body:
                if isinstance(node, ast.Assign):
                    module_names.update(
                        t.id for t in node.targets if isinstance(t, ast.Name)
                    )
                elif isinstance(node, ast.AnnAssign) and isinstance(node.target, ast.Name):
                    module_names.add(node.target.id)

            for node in ast.walk(tree):
                if not isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)):
                    continue
                declared = {
                    name
                    for sub in ast.walk(node)
                    if isinstance(sub, ast.Global)
                    for name in sub.names
                }
                caches = bool(declared & module_names)
                if not caches:
                    # A module-level CONTAINER is also a process-lifetime cache, and
                    # mutating one needs no `global` declaration. Requiring `ast.Global`
                    # was this check's first blind spot.
                    for sub in ast.walk(node):
                        if isinstance(sub, ast.Assign) and any(
                            isinstance(t, ast.Subscript)
                            and isinstance(t.value, ast.Name)
                            and t.value.id in module_names
                            for t in sub.targets
                        ):
                            caches = True
                        if (
                            isinstance(sub, ast.Call)
                            and isinstance(sub.func, ast.Attribute)
                            and sub.func.attr in ("setdefault", "append", "add")
                            and isinstance(sub.func.value, ast.Name)
                            and sub.func.value.id in module_names
                        ):
                            caches = True
                if not caches:
                    continue
                body = ast.unparse(node)
                builds_client = any(
                    f"{recv}.client(" in body or f"{recv}.resource(" in body
                    for recv in ("aws_clients", "boto3")
                )
                if not builds_client or "credential_epoch" in body:
                    continue
                rel = path.replace("\\", "/")
                if (rel, node.name) in allowed:
                    continue
                offenders.append(f"{rel}:{node.lineno} {node.name}()")

    assert not offenders, (
        "These cache an AWS client for the process lifetime without keying on "
        "aws_clients.credential_epoch(). Each will start raising ExpiredToken about 50 "
        "minutes into a scoped-role deployment. Use aws_clients.process_cached: "
        + "; ".join(offenders)
    )


# ===========================================================================
# Defect 2 - a denied read says which grant it is missing
# ===========================================================================


def test_a_denied_page_read_carries_the_error_code_to_the_caller():
    """The whole defect in one assertion.

    `paginate_bounded` used to keep only `str(e)`. A caller could see THAT a walk failed
    and never WHY, so a missing grant and a disabled service produced the same degrade.
    """
    sm = _client("sagemaker")
    stub = Stubber(sm)
    stub.add_client_error("list_models", service_error_code="AccessDeniedException")
    with stub:
        result = paginate_bounded(sm, "list_models", "Models")

    assert result.failed is True
    assert result.error_code == "AccessDeniedException"
    assert result.denied is True
    assert result.api == "ListModels"
    assert result.service == "sagemaker"
    assert result.denied_action == "sagemaker:ListModels"


def test_the_note_names_the_grant_and_omits_the_aws_message_tail():
    """Two improvements in one change.

    The note is actionable - it names a code and an action an operator can grant - and it
    no longer pastes the AWS message, whose tail is service free text that routinely
    carries an ARN and an account id. The raw text stays on `error` for logging.
    """
    ac = _client("bedrock-agentcore-control")
    stub = Stubber(ac)
    stub.add_client_error(
        "list_gateways", service_error_code="AccessDeniedException",
        service_message=(
            f"User: arn:aws:sts::{ACCOUNT}:assumed-role/AVAGovernRole/x is not "
            "authorized to perform: bedrock-agentcore:ListGateways"
        ),
    )
    with stub:
        result = paginate_bounded(ac, "list_gateways", "items")

    assert PAGE_FAILED_MARKER in result.note           # existing callers match on this
    assert "AccessDeniedException" in result.note
    assert "bedrock-agentcore:ListGateways" in result.note
    assert "not a count of zero" in result.note
    # And it does NOT assert a missing grant - see test_a_denial_is_not_claimed_to_be_a_
    # missing_grant below.
    assert "missing" not in result.note
    assert ACCOUNT not in result.note                  # the tail does not reach the note
    assert ACCOUNT in (result.error or "")             # but is still available to log


def test_failure_reason_is_the_phrase_every_service_was_building_by_hand():
    """`"AccessDeniedException on sagemaker:ListModels"` - code plus action, nothing else.

    `note` is a whole sentence with a leading marker, and eight Govern services needed the
    same fact INSIDE a sentence they had already written. Having nothing shorter to reach
    for, they interpolated `str(PageResult.error)` - the raw botocore message - so the
    structured code the walk had captured was thrown away at the last step, and AWS free
    text was published in its place.
    """
    sm = _client("sagemaker")
    stub = Stubber(sm)
    stub.add_client_error(
        "list_models", service_error_code="AccessDeniedException",
        service_message=f"User: arn:aws:sts::{ACCOUNT}:assumed-role/X/y is not authorized",
    )
    with stub:
        result = paginate_bounded(sm, "list_models", "Models")

    assert result.failure_reason == "AccessDeniedException on sagemaker:ListModels"
    assert ACCOUNT not in result.failure_reason


def test_a_successful_walk_has_no_failure_reason():
    """None, so `if read.failure_reason` is safe and a measured read cannot acquire one."""
    sm = _client("sagemaker")
    stub = Stubber(sm)
    stub.add_response("list_models", {"Models": []}, {})
    with stub:
        result = paginate_bounded(sm, "list_models", "Models")

    assert result.failed is False
    assert result.failure_reason is None


def test_a_codeless_failure_names_the_exception_class_not_the_aws_message():
    """The half of the attribution that was still pasting free text.

    A `BotoCoreError` has no contractual code, and the note's codeless branch used to end
    in `: {self.error}` on the grounds that the botocore message was the only diagnostic
    available. It was not - the exception CLASS names the same fault, and unlike the
    message it cannot carry an endpoint URL or a role ARN. `error_code` stays None, which
    is the load-bearing part: a network fault must not read as a policy decision.
    """
    from botocore.exceptions import EndpointConnectionError

    endpoint = "https://api.sagemaker.us-east-1.amazonaws.com/"

    class _Boom:
        meta = _client("sagemaker").meta

        def can_paginate(self, _op):
            return True

        def get_paginator(self, _op):
            raise EndpointConnectionError(endpoint_url=endpoint)

    result = paginate_bounded(_Boom(), "list_models", "Models")

    assert result.failed is True
    assert result.error_code is None                    # AWS said nothing; invent nothing
    assert result.denied is False
    assert result.error_type == "EndpointConnectionError"
    assert result.failure_reason == "EndpointConnectionError on sagemaker:ListModels"
    assert PAGE_FAILED_MARKER in result.note
    assert "EndpointConnectionError" in result.note
    assert "unknown, not zero" in result.note
    # The message, and the endpoint inside it, stay out of the note and on `error`.
    assert endpoint not in result.note
    assert endpoint in (result.error or "")


def test_denial_note_for_a_codeless_failure_does_not_offer_the_wrong_two_causes():
    """"a permissions or enablement failure" is a guess, and a wrong one here.

    A missing code means the call never got a verdict out of AWS, so neither permissions
    nor enablement is established. The sentence names the fault class instead and still
    refuses to imply a zero.
    """
    page = PageResult(
        items=[], failed=True, error="raw", op="list_models",
        api="ListModels", service="sagemaker", error_type="ConnectTimeoutError",
    )
    note = denial_note("SageMaker models", page)

    assert "ConnectTimeoutError on sagemaker:ListModels" in note
    assert "not a count of zero" in note
    assert "not a denial" in note
    assert "permissions or enablement" not in note


def test_an_empty_page_after_a_failure_is_not_a_measured_zero():
    """A denial returns no rows. Those zero rows are an artifact of the failure and must
    never be cached or rendered as a count - `failed` and `complete` both say so."""
    sm = _client("sagemaker")
    stub = Stubber(sm)
    stub.add_client_error("list_models", service_error_code="AccessDeniedException")
    with stub:
        result = paginate_bounded(sm, "list_models", "Models")

    assert result.items == []
    assert result.failed is True
    assert result.complete is False
    assert result.note is not None


def test_a_partial_read_keeps_both_its_rows_and_its_attribution():
    """A denial midway through a walk is still worth its first page, as long as the
    shortfall is disclosed and attributed."""
    sm = _client("sagemaker")
    stub = Stubber(sm)
    stub.add_response("list_models", {"Models": [_model(1), _model(2)], "NextToken": "t"})
    stub.add_client_error("list_models", service_error_code="AccessDeniedException")
    with stub:
        result = paginate_bounded(sm, "list_models", "Models", page_size=2)

    assert len(result.items) == 2
    assert result.failed is True
    assert result.error_code == "AccessDeniedException"
    assert result.denied_action == "sagemaker:ListModels"


def test_a_successful_walk_carries_no_error_code_and_is_not_denied():
    """The inverse regression: a complete read must not acquire a denial.

    `api` and `service` ARE populated on success, because they are facts about the call
    rather than about a failure. `error_code`, `failed` and `denied` are what say whether
    anything went wrong, and a reader cannot tell a reflexive caveat from a real one.
    """
    sm = _client("sagemaker")
    stub = Stubber(sm)
    stub.add_response("list_models", {"Models": [_model(1)]})
    with stub:
        result = paginate_bounded(sm, "list_models", "Models")

    assert result.complete is True
    assert result.error_code is None
    assert result.denied is False
    assert result.note is None
    assert result.denied_action == "sagemaker:ListModels"


def test_a_failure_that_never_reached_aws_has_no_error_code():
    """`ConnectTimeout` is a BotoCoreError with no contractual code. None is the honest
    value; a synthetic code would make a network fault read as a policy decision."""
    from botocore.exceptions import ConnectTimeoutError

    class _Boom:
        meta = _client("sagemaker").meta

        def can_paginate(self, _op):
            return True

        def get_paginator(self, _op):
            raise ConnectTimeoutError(endpoint_url="https://api.sagemaker.us-east-1.amazonaws.com")

    result = paginate_bounded(_Boom(), "list_models", "Models")
    assert result.failed is True
    assert result.error_code is None
    assert result.denied is False
    # Falls back to the original note shape, because the botocore message is the only
    # diagnostic a codeless failure has.
    assert PAGE_FAILED_MARKER in result.note
    # Attribution still survives, because it is read off the client, not the error.
    assert result.denied_action == "sagemaker:ListModels"


def test_a_throttle_is_a_failure_but_not_a_denial():
    """Three outcomes, not two. A throttled read is unknown, not denied and not zero -
    and the operator action for it is "retry", not "grant something"."""
    sm = _client("sagemaker")
    stub = Stubber(sm)
    stub.add_client_error("list_models", service_error_code="ThrottlingException")
    with stub:
        result = paginate_bounded(sm, "list_models", "Models")

    assert result.failed is True
    assert result.error_code == "ThrottlingException"
    assert result.denied is False
    assert "unknown, not zero" in result.note


# ---------------------------------------------------------------------------
# Defect 2b - the IAM action string, and how far it can be trusted
# ---------------------------------------------------------------------------


@pytest.mark.parametrize("service,op,expected", [
    # The botocore service name IS the IAM prefix for the large majority.
    ("sagemaker", "list_models", "sagemaker:ListModels"),
    ("logs", "describe_log_groups", "logs:DescribeLogGroups"),
    ("glue", "get_tables", "glue:GetTables"),
    ("securityhub", "get_findings", "securityhub:GetFindings"),
    ("config", "describe_config_rules", "config:DescribeConfigRules"),
    # ... and is not, for these. Each one is a real action string that would otherwise be
    # wrong in a way that reviews clean and fails at runtime.
    ("bedrock-agentcore-control", "list_gateways", "bedrock-agentcore:ListGateways"),
    ("bedrock-agent", "list_agents", "bedrock:ListAgents"),
    ("accessanalyzer", "list_findings_v2", "access-analyzer:ListFindingsV2"),
    ("service-quotas", "list_service_quotas", "servicequotas:ListServiceQuotas"),
    # The two operations reachable through this module whose IAM action is spelled
    # differently from the API call. Both are recorded in the required-actions document.
    ("budgets", "describe_budgets", "budgets:ViewBudget"),
    ("apigateway", "get_rest_apis", "apigateway:GET"),
])
def test_the_composed_action_is_the_iam_action_not_the_signing_name(service, op, expected):
    """Neither `signing_name` nor `endpoint_prefix` is the IAM prefix.

    Measured on botocore 1.43.108: `cloudwatch` signs as `monitoring`, `sagemaker` as
    `api.sagemaker`, `resourcegroupstaggingapi` as `tagging` where IAM calls it `tag`,
    `stepfunctions` as `states`. Deriving the prefix from either field produces an action
    naming a service IAM has never heard of. Hence a hand-maintained exception map over
    `service_name`, and hence this test.
    """
    c = _client(service)
    assert iam_action(c.meta.service_model.service_name,
                      c.meta.method_to_api_mapping[op]) == expected


def test_the_signing_name_trap_is_real_and_not_what_we_use():
    """Not a test of our code - a test of the botocore facts the map rests on.

    If these ever start agreeing, the exception map can shrink. Until then, a future
    reader who reaches for `signing_name` has this to read first.
    """
    # signing_name is wrong for these...
    assert _client("cloudwatch").meta.service_model.signing_name == "monitoring"
    assert _client("resourcegroupstaggingapi").meta.service_model.signing_name == "tagging"
    assert _client("stepfunctions").meta.service_model.signing_name == "states"
    # ...and endpoint_prefix is wrong for these. Neither field is usable, which is why the
    # map is keyed on service_name and hand-maintained.
    assert _client("sagemaker").meta.service_model.endpoint_prefix == "api.sagemaker"
    assert _client("cloudwatch").meta.service_model.endpoint_prefix == "monitoring"
    # And the service_name we DO use is right in all of them.
    for svc in ("cloudwatch", "sagemaker", "resourcegroupstaggingapi", "stepfunctions"):
        assert _client(svc).meta.service_model.service_name == svc


def test_an_unknown_service_yields_a_plausible_action_rather_than_none():
    """The fallback is identity, stated in `iam_action`'s docstring. A brand-new client
    gets a best-effort prefix - always correct about WHICH CALL was refused, which is the
    part a reader cannot get any other way."""
    assert iam_action("somenewservice", "ListThings") == "somenewservice:ListThings"
    assert iam_action("sagemaker", None) is None
    assert iam_action(None, "ListModels") is None


def test_the_highest_value_row_in_the_gap_document_is_attributable():
    """`bedrock-agentcore:ListTagsForResource` feeds four Govern surfaces, and scope
    attribution is what separates "shadow AI" from "untagged" - without it shadow-AI
    equals total, which is a wrong number rather than a missing one. The brief's worked
    example, pinned."""
    c = _client("bedrock-agentcore-control")
    assert iam_action(c.meta.service_model.service_name, "ListTagsForResource") == (
        "bedrock-agentcore:ListTagsForResource"
    )


# ---------------------------------------------------------------------------
# Defect 2c - the shared degrade sentence
# ---------------------------------------------------------------------------


def test_denial_note_says_could_not_be_read_and_names_the_grant():
    """Three services had grown three phrasings of this and only one named a grant."""
    page = PageResult(
        items=[], failed=True, error="raw", op="list_gateways",
        error_code="AccessDeniedException", api="ListGateways",
        service="bedrock-agentcore-control",
    )
    note = denial_note("Gateways", page)
    assert note.startswith("Gateways could not be read")
    assert "AccessDeniedException" in note
    assert "bedrock-agentcore:ListGateways" in note
    assert "not a count of zero" in note


def test_a_denial_is_not_claimed_to_be_a_missing_grant():
    """The over-claim this change deliberately stops short of.

    An error CODE cannot establish that a denial is a missing grant. Measured live on this
    estate: `macie2:ListFindings` in a region without Macie returns
    `AccessDeniedException: Macie is not enabled` - a genuine denial code for a cause that
    no policy change fixes. `api/routes/govern_audit_manager.py:190-219` records the same
    for Audit Manager, where `iam:SimulatePrincipalPolicy` proved the action WAS allowed.

    So the note names the refused action - the part that is certain and the part an
    operator cannot get any other way - and offers both causes. Asserting the grant would
    be a confident wrong answer, which is worse than a hedged right one.
    """
    page = PageResult(
        items=[], failed=True, error="raw", op="list_findings",
        error_code="AccessDeniedException", api="ListFindings", service="macie2",
    )
    note = denial_note("Macie", page)
    assert "macie2:ListFindings" in note          # the certain part
    assert "Grant that action" in note            # cause one
    assert "enabled" in note                      # cause two
    assert "is missing that grant" not in note    # never asserted as fact


def test_denial_note_degrades_rather_than_inventing_an_attribution():
    """`None` and a codeless failure both fall back to the unattributed sentence. It
    still refuses to imply a zero, which is the part that cannot be given up."""
    for page in (None, PageResult(items=[], failed=True, error="x", op="list_gateways")):
        note = denial_note("Gateways", page)
        assert "could not be read" in note
        assert "not a count of zero" in note


def test_denial_codes_cover_the_spellings_services_actually_use():
    """One concept, many spellings. S3 says `AccessDenied`, EC2 says
    `UnauthorizedOperation`, and credentials AWS cannot place at all come back as
    `UnrecognizedClientException` - which is precisely what a broken role assumption
    looks like from the far side of a read."""
    for code in ("AccessDenied", "AccessDeniedException", "UnauthorizedOperation",
                 "UnrecognizedClientException", "InvalidClientTokenId"):
        assert code in DENIAL_CODES
    for code in ("ThrottlingException", "ResourceNotFoundException",
                 "ValidationException", "SubscriptionRequiredException"):
        assert code not in DENIAL_CODES


# ---------------------------------------------------------------------------
# Defect 2d - the two halves meet
# ---------------------------------------------------------------------------


def test_a_broken_role_assumption_surfaces_as_an_attributed_denial_not_an_empty_estate():
    """The end-to-end shape of a misconfigured least-privilege deployment.

    Two distinct failure points, and NEITHER of them is allowed to render as "zero
    agents". If the assumption fails, the client build raises. If the assumption
    succeeds but the role lacks the grant, the walk comes back attributed. Before this
    change the second case was an empty list with an unreadable note, and the first case
    did not exist at all.
    """
    # Point 1: the assumption itself.
    sts = _client("sts")
    try:
        with Stubber(sts) as stub:
            aws_clients.invalidate()
            aws_clients._sts = sts
            object.__setattr__(settings, "AVA_GOVERN_ROLE_ARN", ROLE)
            stub.add_client_error("assume_role", service_error_code="AccessDenied")
            with pytest.raises(RoleAssumptionError):
                aws_clients.client("bedrock-agentcore-control", "us-east-1")
    finally:
        object.__setattr__(settings, "AVA_GOVERN_ROLE_ARN", "")
        aws_clients.invalidate()

    # Point 2: the assumption worked, the grant is missing.
    ac = _client("bedrock-agentcore-control")
    with Stubber(ac) as stub:
        stub.add_client_error("list_gateways", service_error_code="AccessDeniedException")
        page = paginate_bounded(ac, "list_gateways", "items")

    assert page.items == []
    assert page.denied is True
    assert denial_note("Gateways", page) != denial_note("Gateways", None)


def test_the_agentcore_posture_surface_reports_the_grant(monkeypatch):
    """The payoff, on a real surface.

    `/govern/audit/posture`'s AgentCore categories render `total` as a count, so their
    note is the only thing between a reader and the conclusion that the estate is empty.
    It now names the refused action.
    """
    from services import govern_agentcore_service as mod

    ac = _client("bedrock-agentcore-control")
    ba = _client("bedrock-agent")
    svc = mod.GovernAgentCoreService(region="us-east-1")
    monkeypatch.setattr(svc, "_agentcore", lambda: ac)
    monkeypatch.setattr(svc, "_bedrock_agent", lambda: ba)

    ac_stub, ba_stub = Stubber(ac), Stubber(ba)
    # Every AgentCore read denied; the classic-Bedrock leg denied too.
    for _ in range(4):
        ac_stub.add_client_error("list_gateways", service_error_code="AccessDeniedException")
    ac_stub.add_client_error("list_memories", service_error_code="AccessDeniedException")
    ac_stub.add_client_error("list_workload_identities", service_error_code="AccessDeniedException")
    ac_stub.add_client_error("list_policy_engines", service_error_code="AccessDeniedException")
    ba_stub.add_client_error("list_knowledge_bases", service_error_code="AccessDeniedException")

    with ac_stub, ba_stub:
        resp = svc._fetch_posture()

    notes = " | ".join(c.note or "" for c in resp.categories)
    assert "AccessDeniedException" in notes
    assert "bedrock-agentcore:ListGateways" in notes
    assert "not a count of zero" in notes
    # And no category claims a measured zero.
    assert all(c.total in (0, None) for c in resp.categories)
