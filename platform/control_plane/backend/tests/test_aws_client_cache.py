"""`core.aws_clients` caches constructed clients. These are the traps it must not fall into.

## Why the cache exists

Measured 2026-12-03 on venv312 / boto3 1.43.118, botocore's loader pre-warmed, with
`client()` returning a fresh object on every call. Serial per-construction cost,
best-of-5, range across THREE independent interleaved runs: `cloudwatch` 3.1-5.1 ms,
`s3` 5.2-12.1 ms, `ec2` 16.6-20.5 ms. An AST census finds 336 call sites in `src/`
(281 `client`, 55 `resource`), and `/govern/command-center` fans out twelve ways inside
one anyio token, so construction alone was a per-request cost in the hundreds of
milliseconds. After the cache: 1.3-8.4 us per call.

Construction also gets WORSE under concurrency. Uncached throughput from 4 to 24 threads
fell in all three interleaved runs for `ec2` (-25%, -34%, -24%) and `cloudwatch`
(-17%, -12%, -11%), and in two of three for `s3` (-14%, +1%, -17%). Cached, over the same
4-to-24 span: `s3` -7%, `cloudwatch` +18%, `ec2` +42% - no decline.

HOW THAT WAS MEASURED MATTERS MORE THAN THE NUMBERS. Three back-to-back runs of the
pre-change code gave serial figures of 5.5, 12.2 and 15.8 ms - a run-to-run spread wider
than the effect - so two separate runs cannot distinguish a fix from host drift. A first
sweep done that way reported NO collapse for `cloudwatch` and a collapse for `s3`, and
both conclusions reversed once the measurement was fixed. The shape that works is to run
cached and uncached ALTERNATELY INSIDE ONE PROCESS and report best-of-N, since host noise
can only add time. Anything re-measuring this should do the same or it will draw a
confident wrong conclusion, as the first pass here did.

NOT a claimed fix for anything else. The host-run backend exited 139 (SIGSEGV) on
2026-12-03 after 828 requests; 576 concurrent constructions across 24 threads reproduced
no crash, so that cause is unestablished and nothing here addresses it.

## The six traps

Each of these is a way a client cache produces a WRONG answer rather than a slow one,
which is the defect class this repo keeps removing:

1. The config must be in the key. Callers pass measured retry profiles and `client`
   promises they are "used verbatim", so collapsing two configs hands a caller someone
   else's retry budget. And the identity must come from the config's VALUES: `id()` is
   recycled after garbage collection, so it would alias two different configs. That is not
   theoretical - the resource-threading probe for this change observed 1,060 distinct
   `id()` values over 1,200 objects, because the collected ones had their addresses reused.
2. `**kwargs` must be in the key. `endpoint_url` changes which endpoint is reached.
3. Credential changes must not be pinned. See `_ambient_generation` for what is and is not
   true about the ambient path, measured rather than inferred.
4. The scoped path too - a role rotation must not keep serving clients on the old session.
5. Test isolation. A process-wide cache of real clients outlives the test that built it.
6. The key space must be bounded. `resolve_service_region` does not validate the region
   and two call sites pass a request-supplied one.
"""

from __future__ import annotations

import ast
import os
import threading
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timedelta, timezone

import boto3
import pytest
from botocore.config import Config
from botocore.credentials import Credentials, RefreshableCredentials

from core import aws_clients, threadpool
from core.aws_clients import AssumedCredentials
from core.config import settings

REGION = "us-east-1"
ROLE = "arn:aws:iam::123456789012:role/ava-govern-readonly"

#: "No attribute of that name", distinguished from "its value is None" - several Config
#: options legitimately default to None, so None cannot double as absent.
_ABSENT = object()

#: Not real. Enough for botocore to sign with, so a test can reach the transport without
#: needing credentials on the host running the suite.
FAKE_CREDS = {
    "aws_access_key_id": "AKIAIOSFODNN7EXAMPLE",
    "aws_secret_access_key": "wJalrXUtnFEMI-K7MDENG-bPxRfiCYEXAMPLEKEY",
    "aws_session_token": "FAKE-SESSION-TOKEN-FOR-TESTS",
}


@pytest.fixture(autouse=True)
def _ambient_and_empty(monkeypatch):
    """Ambient path, empty cache, and boto3's default session left exactly as found.

    THE RESTORE IS NOT TIDINESS. Three tests below replace
    `boto3.DEFAULT_SESSION._session._credentials` to simulate a rotation, and that is
    PROCESS-WIDE state shared with all ~10,000 other tests in this suite. Without the
    restore, every test that ran after one of them would be handed this module's fake
    credentials - and because collection order is randomized by pytest-randomly, the
    victim would change between runs, which is the signature of the inter-test state leak
    that plugin exists to surface. Found by reading this file back rather than by a
    failure, because under `-p no:randomly` it happened to break nothing.

    Snapshotted rather than monkeypatched: the default session is created lazily, so at
    fixture setup there may be no session and no attribute for monkeypatch to record.
    """
    monkeypatch.setattr(settings, "AVA_GOVERN_ROLE_ARN", "")
    aws_clients.invalidate()
    session_before = getattr(boto3, "DEFAULT_SESSION", None)
    creds_before = (
        getattr(session_before._session, "_credentials", None)
        if session_before is not None
        else None
    )
    # The restore, enforced rather than claimed. This runs before EVERY test in the
    # module, so a broken restore fails the very next test whatever the random order is -
    # which a single sentinel test could not promise, since it might run first.
    # Read out of __dict__ so no property is touched: RefreshableCredentials.access_key
    # is a property that calls _refresh(), and the fetch closure it would call belongs to
    # a test that has already finished.
    leaked = None
    if creds_before is not None:
        for attr in ("access_key", "_access_key"):
            value = creds_before.__dict__.get(attr)
            if isinstance(value, str) and value.startswith(("AKIA-", "ASIA-")):
                leaked = value
    assert leaked is None, (
        "a previous test in this module leaked fake credentials onto boto3's default "
        f"session ({leaked}); every other test in the suite would inherit them. The "
        "restore in this fixture's finally block is what stops it."
    )

    try:
        yield
    finally:
        session_now = getattr(boto3, "DEFAULT_SESSION", None)
        if session_now is not None:
            if session_now is session_before:
                session_now._session._credentials = creds_before
            else:
                # A test in this module created (or replaced) the default session. Clear
                # the memo rather than guessing a value, so the next caller re-resolves
                # from the real provider chain instead of inheriting a fixture's fake.
                session_now._session._credentials = None
        aws_clients.invalidate()


def _scoped_creds(key_id: str) -> AssumedCredentials:
    return AssumedCredentials(
        access_key_id=key_id,
        secret_access_key="secret",
        session_token="token",
        expires_at=datetime.now(timezone.utc) + timedelta(hours=1),
    )


# ===========================================================================
# The basic property: one construction per distinct client
# ===========================================================================


def test_a_cache_hit_returns_the_same_object():
    """The whole point. Before this, 336 call sites each paid 8-27 ms per call."""
    first = aws_clients.client("cloudwatch", REGION)
    second = aws_clients.client("cloudwatch", REGION)
    assert first is second
    assert aws_clients.client_cache_size() == 1


def test_a_cache_hit_does_not_construct_again():
    """Asserted by counting constructions, not by object identity alone.

    `is` could be satisfied by a cache that rebuilt and then happened to return the stored
    copy. Counting the calls into boto3 is the property that actually saves the time.
    """
    calls = []
    real = boto3.client

    def counting(*a, **kw):
        calls.append(a[0])
        return real(*a, **kw)

    aws_clients.reset_client_cache()
    import unittest.mock as mock

    with mock.patch.object(boto3, "client", counting):
        aws_clients.client("logs", REGION)
        aws_clients.client("logs", REGION)
        aws_clients.client("logs", REGION)
    assert calls == ["logs"], f"expected one construction, got {calls}"


def test_a_resource_is_cached_and_is_not_confused_with_a_client():
    """`kind` is the first key component, so these can never alias."""
    res_a = aws_clients.resource("dynamodb", REGION)
    res_b = aws_clients.resource("dynamodb", REGION)
    cli = aws_clients.client("dynamodb", REGION)
    assert res_a is res_b
    assert res_a is not cli
    assert aws_clients.client_cache_size() == 2


# ===========================================================================
# Trap 1 / 2 - everything that changes the client must change the key
# ===========================================================================


def test_a_different_service_gets_a_different_client():
    assert aws_clients.client("cloudwatch", REGION) is not aws_clients.client("logs", REGION)


def test_a_different_region_gets_a_different_client():
    """A tier-2 fan-out over governed regions must not be served one region's client."""
    a = aws_clients.client("cloudwatch", "us-east-1")
    b = aws_clients.client("cloudwatch", "us-west-2")
    assert a is not b
    assert a.meta.region_name == "us-east-1"
    assert b.meta.region_name == "us-west-2"


def test_a_different_config_gets_a_different_client():
    """Seven measured retry profiles exist in `services/`; three are load-bearing."""
    patient = Config(connect_timeout=5, read_timeout=60)
    impatient = Config(connect_timeout=1, read_timeout=2)
    a = aws_clients.client("cloudwatch", REGION, config=patient)
    b = aws_clients.client("cloudwatch", REGION, config=impatient)
    assert a is not b
    assert a.meta.config.read_timeout == 60
    assert b.meta.config.read_timeout == 2


def test_a_different_retry_profile_gets_a_different_client():
    """The nested-dict case. `retries` is a dict, so a shallow identity would collapse it."""
    a = aws_clients.client(
        "bedrock", REGION, config=Config(retries={"max_attempts": 8, "mode": "adaptive"})
    )
    b = aws_clients.client(
        "bedrock", REGION, config=Config(retries={"max_attempts": 4, "mode": "adaptive"})
    )
    assert a is not b
    # botocore rewrites `max_attempts: N` to `total_max_attempts: N + 1` on the way into
    # the client, so the assertion is on the value the client actually carries.
    assert a.meta.config.retries["total_max_attempts"] == 9
    assert b.meta.config.retries["total_max_attempts"] == 5


def test_two_configs_with_equal_values_share_one_client():
    """The identity is by VALUE, which is what makes `default_config()` cacheable at all.

    `default_config()` builds a fresh `Config` on every call, so an identity-based key
    would miss every time and the cache would never serve anything on the default path -
    which is 320 of the 336 call sites.
    """
    a = aws_clients.client("ce", REGION, config=Config(connect_timeout=5, read_timeout=25))
    b = aws_clients.client("ce", REGION, config=Config(connect_timeout=5, read_timeout=25))
    assert a is b


def test_the_config_identity_is_not_the_object_address():
    """Directly pins the `id()` trap, deterministically and in both directions.

    An earlier version of this test tried to free a `Config` and land a different one on
    its address. That is the real failure mode - the resource-threading probe for this
    change saw 1,060 distinct `id()` values over 1,200 objects - but it is not reliably
    reproducible, and a test that SKIPS is not a test that passes. These two implications
    are equivalent to the ban and always run:

      * equal values at different addresses give the SAME token, which no `id()`-based
        identity can do;
      * different values give a DIFFERENT token even though both are `Config` objects,
        which an identity that ignored values could not do;
      * and no address appears in the token at all, so there is nothing to be recycled.
    """
    cfg = Config(connect_timeout=11, read_timeout=13)
    token = aws_clients._config_token(cfg)
    assert token is not None
    assert "connect_timeout=int:11" in token
    assert "read_timeout=int:13" in token

    assert str(id(cfg)) not in token
    assert hex(id(cfg)) not in token
    assert "0x" not in token
    assert " object at " not in token

    twin = Config(connect_timeout=11, read_timeout=13)
    assert id(twin) != id(cfg)
    assert aws_clients._config_token(twin) == token

    assert aws_clients._config_token(Config(connect_timeout=11, read_timeout=14)) != token
    assert aws_clients._config_token(Config(connect_timeout=12, read_timeout=13)) != token


def test_a_different_endpoint_url_gets_a_different_client():
    """`endpoint_url` rides **kwargs and changes which endpoint is reached."""
    a = aws_clients.client("s3", REGION, endpoint_url="https://one.example.com")
    b = aws_clients.client("s3", REGION, endpoint_url="https://two.example.com")
    assert a is not b
    assert a.meta.endpoint_url == "https://one.example.com"
    assert b.meta.endpoint_url == "https://two.example.com"


def test_no_kwargs_and_an_endpoint_url_do_not_share_a_client():
    plain = aws_clients.client("s3", REGION)
    pinned = aws_clients.client("s3", REGION, endpoint_url="https://one.example.com")
    assert plain is not pinned


def test_a_client_cached_before_a_construction_patch_is_not_served_past_it(monkeypatch):
    """A cached client must not defeat a monkeypatch on CONSTRUCTION.

    THE HOLE THIS CLOSES, reproduced before it was fixed. `reset_client_cache()` is autouse
    in `conftest.py`, which covers the case ACROSS tests. WITHIN one test it does not: build
    anything first, then install the patch, and the cache hands back the REAL client while
    the patch intercepts nothing. Measured both directions - patch-first intercepted,
    build-first did not.

    This is the family that once wrote 251 rows into a live DynamoDB table, and it is
    dangerous for the reason `conftest.py` already documents about patching a name that does
    not exist: it is a no-op that READS as a precaution, so the test looks careful and is not.
    """
    sentinel = object()
    # Warm the cache with a real client FIRST - this is the ordering that used to defeat it.
    first = aws_clients.client("dynamodb", REGION)
    assert first is not sentinel

    monkeypatch.setattr(boto3, "client", lambda *a, **k: sentinel)
    assert aws_clients.client("dynamodb", REGION) is sentinel

    # And the reverse direction still works, so the fix did not trade one order for the other.
    aws_clients.reset_client_cache()
    assert aws_clients.client("dynamodb", REGION) is sentinel


def test_the_scoped_path_is_not_served_past_a_session_constructor_patch(monkeypatch):
    """The SCOPED path builds through `Session.client`, not `boto3.client`.

    ADDED BECAUSE A MUTATION SURVIVED. Dropping `boto3.Session.client` and
    `boto3.Session.resource` from `_constructor_identity()` left all 41 tests green - so the
    scoped half of that tuple was shipped untested, and a mutation that quietly removes it is
    exactly how a component becomes decoration. A surviving mutation is a statement about the
    gate, not about the code.

    The two paths are genuinely different seams: the ambient one calls the module-level
    `boto3.client`, the scoped one calls the method on an assumed Session, so a patch on
    either must invalidate independently.
    """
    monkeypatch.setattr(settings, "AVA_GOVERN_ROLE_ARN", ROLE)
    monkeypatch.setattr(aws_clients, "_assume", lambda: _scoped_creds("ASIA-CTOR-PATCH"))
    first = aws_clients.client("dynamodb", REGION)
    assert first is not None

    sentinel = object()
    monkeypatch.setattr(boto3.Session, "client", lambda self, *a, **k: sentinel)
    assert aws_clients.client("dynamodb", REGION) is sentinel


def test_flipping_a_constructor_patch_does_not_grow_the_cache():
    """The constructor identity rides the VALUE, like the credential token.

    Were it in the KEY, every patch/unpatch cycle would add an entry - the same unbounded
    growth that keying on the credential epoch caused, where the 256 cap was reached on the
    second rotation and the cache went silently dead. A test suite patches constantly, so
    this is the path that would actually have hit it.
    """
    real = boto3.client
    sentinel = object()
    try:
        for i in range(6):
            boto3.client = (lambda *a, **k: sentinel) if i % 2 else real
            aws_clients.client("dynamodb", REGION)
    finally:
        boto3.client = real
    assert aws_clients.client_cache_size() == 1


def test_an_unset_option_and_an_explicitly_set_one_do_not_share_a_client():
    """An option left UNSET is not the same config as the same option set to the value its
    property happens to report, and botocore branches on the difference.

    THE DEFECT THIS CLOSES, measured against botocore 1.43.118. `_config_token` read the
    PUBLIC attribute, and `inject_host_prefix` is a property returning True when the option
    was never supplied, while the real state is an `'UNSET'` sentinel in the private twin. So
    these two configs produced an IDENTICAL token and shared one client. botocore branches on
    the SENTINEL (`botocore/args.py`) and only consults `AWS_DISABLE_HOST_PREFIX_INJECTION`
    when it is unset - so with that variable set, one of these should have host-prefix
    injection OFF and the other ON. Two behaviours, one cache entry, first builder wins.
    Unreachable from today's call sites (0 of 336 pass it), which is why it was latent rather
    than a live wrong answer.
    """
    unset = Config(connect_timeout=5, read_timeout=60)
    explicit = Config(connect_timeout=5, read_timeout=60, inject_host_prefix=True)
    # The premise, asserted rather than assumed: the PROPERTY cannot tell these apart, so a
    # token built from public attributes necessarily collides. If botocore ever stops
    # reporting them identically this test's reason has gone and it should be revisited.
    assert unset.inject_host_prefix == explicit.inject_host_prefix
    assert aws_clients._config_token(unset) != aws_clients._config_token(explicit)
    assert aws_clients.client("s3", REGION, config=unset) is not aws_clients.client(
        "s3", REGION, config=explicit
    )


def test_every_option_whose_private_twin_diverges_is_read_from_the_twin():
    """DERIVED, so this does not quietly become a one-option special case.

    The fix reads `_<name>` when it exists and falls back to the property otherwise, which
    covers any future option botocore implements with a sentinel. This asserts the real
    divergence set is non-empty - so a botocore change that removes the pattern makes the
    test above vacuous LOUDLY rather than silently - and that every member of it is
    distinguished by the token.
    """
    probe = Config(connect_timeout=5, read_timeout=60)
    diverging = [
        name
        for name in Config.OPTION_DEFAULTS
        if getattr(probe, f"_{name}", _ABSENT) is not _ABSENT
        and getattr(probe, f"_{name}") != getattr(probe, name, None)
    ]
    # Non-empty today (`inject_host_prefix`). If this ever empties, the collision it guards
    # against is gone and so is the reason for the private-twin read - which is worth
    # discovering here rather than inferring from a passing suite.
    assert diverging, "no Config option diverges from its property; revisit _config_token"
    for name in diverging:
        a = Config(connect_timeout=5, read_timeout=60)
        b = Config(connect_timeout=5, read_timeout=60, **{name: getattr(a, name)})
        assert aws_clients._config_token(a) != aws_clients._config_token(
            b
        ), f"{name} diverges from its property but the token cannot tell the two apart"


def test_a_value_with_no_derivable_identity_bypasses_the_cache():
    """A kwarg this module cannot identify by value must NOT be cached.

    The alternative is `id()` or a default `repr()` (which embeds the address), and both
    are recycled - so two different objects could present one token and one caller would
    receive the other's client. Bypassing is slow and right.
    """

    class Opaque:
        pass

    opaque = Opaque()
    assert aws_clients._value_token(opaque) is None
    assert aws_clients._kwargs_token({"verify": opaque}) is None
    assert (
        aws_clients._cache_key("client", "s3", REGION, aws_clients.default_config(), {"verify": opaque}, None)
        is None
    )


def test_the_value_token_separates_values_that_compare_or_print_as_equal():
    """`True == 1` and `hash(True) == hash(1)`, so a key that compared values rather than
    tokens would collapse `tcp_keepalive=True` onto `tcp_keepalive=1`. And `str(1)` is
    `str("1")`, so the token must be built from `repr` rather than `str`.

    MUTATION NOTE, recorded because it corrects this test's first version. That version
    claimed the `type(value).__name__` prefix on the SCALAR branch was what separated
    these, and mutation proved otherwise: removing the prefix left every assertion here
    passing, because `repr` already separates `True`/`1`/`1.0`/`"1"`. The prefix is
    belt-and-braces on scalars. It IS load-bearing on the CONTAINER branch, which is the
    last assertion below, and that is where the mutation now lands.
    """
    assert aws_clients._value_token(True) != aws_clients._value_token(1)
    assert aws_clients._value_token(1) != aws_clients._value_token(1.0)
    assert aws_clients._value_token("1") != aws_clients._value_token(1)
    assert aws_clients._value_token(0) != aws_clients._value_token(False)
    # The container type is not recoverable from the contents, so it must be in the token.
    assert aws_clients._value_token([1, 2]) != aws_clients._value_token((1, 2))


def test_the_config_token_covers_every_option_botocore_defines():
    """The forward-compatibility gate.

    `_config_token` enumerates `Config.OPTION_DEFAULTS` so a botocore upgrade that adds an
    option is covered without anyone remembering. This asserts that enumeration really is
    the whole surface - if botocore ever stores a config value outside it, two configs
    differing only in that value would silently share a client.
    """
    cfg = Config()
    public = {
        name
        for name in dir(cfg)
        if not name.startswith("_") and not callable(getattr(cfg, name, None))
    }
    uncovered = public - set(Config.OPTION_DEFAULTS) - {"OPTION_DEFAULTS", "NON_LEGACY_OPTION_DEFAULTS"}
    assert not uncovered, (
        "botocore Config carries options _config_token does not read, so two configs "
        f"differing only in these would share one client: {sorted(uncovered)}"
    )


def test_the_config_token_changes_for_every_single_option():
    """Mutation-proofing the token itself: no option may be ignored.

    A token built from a hand-picked subset would pass every test above (they all vary
    timeouts or retries). This varies each of the ~30 options in turn.
    """
    base = aws_clients._config_token(Config())
    unchanged = []
    samples = {
        bool: True,
        int: 7,
        float: 7.5,
        str: "x",
        type(None): "set-me",
    }
    for name, default in Config.OPTION_DEFAULTS.items():
        if default is None:
            value = samples[type(None)]
        elif isinstance(default, bool):
            value = not default
        elif isinstance(default, (int, float)):
            value = default + 13
        elif isinstance(default, str):
            value = default + "-changed"
        elif isinstance(default, dict):
            value = {"ava-probe": 1}
        else:
            continue
        try:
            token = aws_clients._config_token(Config(**{name: value}))
        except Exception:  # noqa: BLE001 - botocore validates some options eagerly
            continue
        if token == base:
            unchanged.append(name)
    assert not unchanged, f"_config_token ignores these Config options: {unchanged}"


def test_the_default_config_is_memoised():
    """Constructing a botocore Config measured at 20.9 us, and 320 of 336 call sites take
    the default - so before this it was the largest single item in a 33 us cache hit,
    spent building an object immediately thrown away.
    """
    assert aws_clients.default_config() is aws_clients.default_config()


def test_the_memoised_default_config_follows_a_settings_change(monkeypatch):
    """Keyed on the settings values, so a reconfigured timeout is not pinned.

    This is the branch that makes memoising safe at all: `default_config`'s whole contract
    is "whatever the settings say now".
    """
    first = aws_clients.default_config()
    assert first.read_timeout == settings.AVA_AWS_READ_TIMEOUT_SECONDS
    monkeypatch.setattr(settings, "AVA_AWS_READ_TIMEOUT_SECONDS", 41)
    second = aws_clients.default_config()
    assert second is not first
    assert second.read_timeout == 41
    monkeypatch.setattr(settings, "AVA_AWS_CONNECT_TIMEOUT_SECONDS", 7)
    third = aws_clients.default_config()
    assert third is not second
    assert third.connect_timeout == 7
    assert third.read_timeout == 41


def test_the_fast_token_path_agrees_with_the_slow_one():
    """`_config_token` short-circuits on an `is` match against the memoised default.

    A fast path that disagreed with the general one would silently split or merge cache
    entries, so the two are compared directly rather than trusted to match.

    THE TWIN MUST BE REBUILT WHENEVER THE DEFAULT CONFIG'S SHAPE CHANGES, and this test is
    the thing that notices. It went red on 2026-12-04 when `default_config()` gained
    `max_pool_connections` - correctly, because at that moment a hand-built timeouts-only
    Config really did stop being the same client as the default. The pool size is derived
    here from the same resolver rather than written as 40, so this does not become the
    stale literal that the derivation exists to avoid. See
    `tests/test_aws_client_pool_sizing.py`.
    """
    default = aws_clients.default_config()
    fast = aws_clients._config_token(default)
    twin = Config(
        connect_timeout=settings.AVA_AWS_CONNECT_TIMEOUT_SECONDS,
        read_timeout=settings.AVA_AWS_READ_TIMEOUT_SECONDS,
        max_pool_connections=aws_clients._pool_connections(
            threadpool.resolve_total_tokens()[0]
        ),
    )
    assert twin is not default
    slow = aws_clients._config_token(twin)
    assert fast == slow, "the memoised token disagrees with the value-derived one"
    # And the equality is load-bearing: a caller that builds the default config by hand
    # must share the client with a caller that omitted `config=`.
    assert aws_clients.client("kms", REGION) is aws_clients.client("kms", REGION, config=twin)


# ===========================================================================
# Trap 3 - the ambient path's credential semantics
# ===========================================================================


def test_replacing_the_ambient_credentials_object_gets_a_new_client():
    """The ambient invalidation branch, crossed.

    `_ambient_generation` detects the credential object (or the session holding it) being
    REPLACED, which is what `boto3.setup_default_session()` does. A new generation makes
    the next build an ordinary cache miss.
    """
    aws_clients.client("cloudwatch", REGION)  # ensure boto3.DEFAULT_SESSION exists
    session = boto3.DEFAULT_SESSION
    assert session is not None

    first = aws_clients.client("cloudwatch", REGION)
    gen_before = aws_clients._ambient_generation()

    session._session._credentials = Credentials("AKIA-AMBIENT-ROTATED", "new-secret", "new-token")

    gen_after = aws_clients._ambient_generation()
    assert gen_after != gen_before, "a replaced credential object must change the generation"

    second = aws_clients.client("cloudwatch", REGION)
    assert second is not first, "a credential change must not be served the old client"
    assert (
        second._request_signer._credentials.get_frozen_credentials().access_key
        == "AKIA-AMBIENT-ROTATED"
    ), "the new client must be built on the NEW credentials"


def test_a_cached_client_follows_a_refreshable_credential_rotation():
    """The strongest form of "picked up without a restart", and the one that matters.

    An SSO profile, an assume-role profile, and an instance or container role all resolve
    to `RefreshableCredentials`, which rotates IN PLACE. A client holding it re-freezes per
    request, so the CACHED client presents the new key with no invalidation at all. This is
    why the ambient key is a generation over object identity rather than the access key id:
    the key does not need to change, and reading the key id would cost 88.7 us per call
    (measured) for information that is not needed.
    """
    rotations = [
        {
            "access_key": "AKIA-REFRESHABLE-1ST",
            "secret_key": "s1",
            "token": "t1",
            "expiry_time": (datetime.now(timezone.utc) + timedelta(seconds=1)).isoformat(),
        },
        {
            "access_key": "AKIA-REFRESHABLE-2ND",
            "secret_key": "s2",
            "token": "t2",
            "expiry_time": (datetime.now(timezone.utc) + timedelta(hours=9)).isoformat(),
        },
    ]
    calls = {"n": 0}

    def fetch():
        value = rotations[min(calls["n"], len(rotations) - 1)]
        calls["n"] += 1
        return value

    refreshable = RefreshableCredentials.create_from_metadata(fetch(), fetch, "ava-test")

    aws_clients.client("cloudwatch", REGION)
    boto3.DEFAULT_SESSION._session._credentials = refreshable
    aws_clients.reset_client_cache()

    cached = aws_clients.client("cloudwatch", REGION)
    assert aws_clients.client("cloudwatch", REGION) is cached, "must be the cached object"

    # The first credential set is already inside its refresh window, so the next freeze
    # rotates it - on the SAME object, with no new client built.
    key_now = cached._request_signer._credentials.get_frozen_credentials().access_key
    assert key_now == "AKIA-REFRESHABLE-2ND", (
        "a cached client did NOT follow a refreshable credential rotation; it reported "
        f"{key_now}"
    )
    assert aws_clients.client("cloudwatch", REGION) is cached, (
        "and it did so without being rebuilt"
    )


def test_a_static_ambient_key_pair_is_pinned_by_boto3_not_by_this_cache():
    """Pins the measurement that corrects this module's own comment.

    `client`'s ambient branch used to say it uses boto3's module-level default session "so
    refreshed profile credentials are still picked up without a restart". For a static key
    pair - which is what `awssave` writes - that is false, and the cache is not what makes
    it false: `botocore.session.Session.get_credentials` memoises the resolved object on
    the session, so a BRAND NEW client built with no cache anywhere still presents the old
    key. Asserted here so the corrected comment cannot rot back.
    """
    aws_clients.client("cloudwatch", REGION)
    session = boto3.DEFAULT_SESSION._session
    session._credentials = Credentials("AKIA-STATIC-ON-DISK", "s", "t")

    uncached = boto3.client("cloudwatch", region_name=REGION)
    assert (
        uncached._request_signer._credentials.get_frozen_credentials().access_key
        == "AKIA-STATIC-ON-DISK"
    )

    # Now the file on disk changes but nothing clears the session's memo. An uncached
    # client is served the stale object just the same.
    stale = session._credentials
    again = boto3.client("cloudwatch", region_name=REGION)
    assert again._request_signer._credentials is stale, (
        "if this fails, boto3 stopped memoising session credentials and the ambient "
        "comment in aws_clients.client should be revisited"
    )


def test_invalidate_is_the_handle_for_a_static_credential_change():
    """Option (b), alongside the generation key. The operator case has an answer."""
    first = aws_clients.client("cloudwatch", REGION)
    aws_clients.invalidate()
    assert aws_clients.client_cache_size() == 0
    assert aws_clients.client("cloudwatch", REGION) is not first


# ===========================================================================
# Trap 4 - the scoped path
# ===========================================================================


def test_the_scoped_path_is_cached(monkeypatch):
    monkeypatch.setattr(settings, "AVA_GOVERN_ROLE_ARN", ROLE)
    monkeypatch.setattr(aws_clients, "_assume", lambda: _scoped_creds("ASIA-SCOPED-SESSION1"))
    first = aws_clients.client("cloudwatch", REGION)
    assert aws_clients.client("cloudwatch", REGION) is first


def test_a_role_rotation_is_not_served_a_client_on_the_old_session(monkeypatch):
    """Requirement 4. A client built from an assumed session holds those credentials
    STATICALLY, so serving it past a rotation is an ExpiredToken ~50 minutes in - on a
    deployment that worked perfectly for the first 50.
    """
    monkeypatch.setattr(settings, "AVA_GOVERN_ROLE_ARN", ROLE)
    monkeypatch.setattr(aws_clients, "_assume", lambda: _scoped_creds("ASIA-SCOPED-SESSION1"))
    first = aws_clients.client("cloudwatch", REGION)
    first_key = first._request_signer._credentials.get_frozen_credentials().access_key
    assert first_key == "ASIA-SCOPED-SESSION1"

    monkeypatch.setattr(aws_clients, "_assume", lambda: _scoped_creds("ASIA-SCOPED-SESSION2"))
    aws_clients._creds = None  # the rotation: next credentials() re-assumes

    second = aws_clients.client("cloudwatch", REGION)
    assert second is not first
    assert (
        second._request_signer._credentials.get_frozen_credentials().access_key
        == "ASIA-SCOPED-SESSION2"
    )


def test_the_scoped_and_ambient_paths_never_share_a_client(monkeypatch):
    """The credential token carries which path built it, so these cannot alias."""
    ambient = aws_clients.client("cloudwatch", REGION)
    monkeypatch.setattr(settings, "AVA_GOVERN_ROLE_ARN", ROLE)
    monkeypatch.setattr(aws_clients, "_assume", lambda: _scoped_creds("ASIA-SCOPED-SESSION1"))
    scoped = aws_clients.client("cloudwatch", REGION)
    assert scoped is not ambient


def test_the_credential_epoch_tokens_the_scoped_entry_without_keying_it(monkeypatch):
    """The epoch discriminates, and it does so from the VALUE rather than from the key.

    THIS TEST USED TO PIN THE OPPOSITE AND IT WAS PINNING A DEFECT. It read "The key's
    credential component on the scoped path IS `credential_epoch_of`" and asserted
    `("scoped", epoch) in key`. The assertion was true; the design it protected was wrong.
    Nothing purges a retired epoch - `_client_cache.clear()` has one call site, reached only
    from `invalidate()`, which no rotation calls - so keying on the epoch added a full set of
    live keys per rotation and kept the dead ones. Measured at ~122 keys per epoch for this
    estate, the 256 cap lands on the SECOND rotation, and because overflow BYPASSES rather
    than evicts, the cache is silently and permanently dead about two hours into a scoped
    deployment. `process_cached` in the same module had already written the rule down.

    The discrimination property is UNCHANGED and is asserted below. The growth property is
    NEW, and its absence was the whole defect - so this test is larger than the one it
    replaces, not smaller.
    """
    monkeypatch.setattr(settings, "AVA_GOVERN_ROLE_ARN", ROLE)
    creds = _scoped_creds("ASIA-SCOPED-SESSION1")
    monkeypatch.setattr(aws_clients, "_assume", lambda: creds)
    aws_clients.client("cloudwatch", REGION)

    # DISCRIMINATION: the epoch is in the stored token, and it is nowhere in the key.
    #
    # The token is a COMPOSITE - (credential token, constructor identity) - because a second
    # thing also has to invalidate without keying: a monkeypatch on construction. So the
    # credential half is read by position rather than compared whole, and the composite's own
    # shape is asserted here so this test fails loudly if a THIRD component is added without
    # anyone revisiting it, rather than silently reading the wrong half.
    (slot,) = list(aws_clients._client_cache)
    stored_token, _cached = aws_clients._client_cache[slot]
    assert len(stored_token) == 2, "token shape changed; re-check which half is the credential"
    assert stored_token[0] == ("scoped", aws_clients.credential_epoch_of(creds))
    epoch = aws_clients.credential_epoch_of(creds) or ""
    assert epoch not in repr(slot)
    assert "scoped" not in repr(slot)

    # GROWTH: a rotation OVERWRITES the slot. One entry before, one entry after - this is
    # the assertion whose absence let the table grow with uptime.
    monkeypatch.setattr(aws_clients, "_assume", lambda: _scoped_creds("ASIA-SCOPED-SESSION2"))
    aws_clients._creds = None  # the rotation: next credentials() re-assumes
    rotated_client = aws_clients.client("cloudwatch", REGION)
    assert aws_clients.client_cache_size() == 1
    assert list(aws_clients._client_cache) == [slot]  # the same slot, not a second one

    # And the rotated client is the one now stored, signing with the NEW session.
    new_token, new_cached = aws_clients._client_cache[slot]
    assert new_token != stored_token
    assert new_cached is rotated_client
    assert (
        rotated_client._request_signer._credentials.get_frozen_credentials().access_key
        == "ASIA-SCOPED-SESSION2"
    )


def test_credential_epoch_of_takes_the_credentials_rather_than_fetching_them():
    """Why the primitive is shaped that way.

    A caller that resolves credentials and then calls `credential_epoch()` separately can
    straddle a refresh and cache a client built on the OLD session under the NEW key.
    """
    a, b = _scoped_creds("ASIA-EPOCH-INPUT-A"), _scoped_creds("ASIA-EPOCH-INPUT-B")
    assert aws_clients.credential_epoch_of(a) != aws_clients.credential_epoch_of(b)
    assert aws_clients.credential_epoch_of(None) is None
    assert aws_clients.credential_epoch_of(a) == aws_clients.credential_epoch_of(
        _scoped_creds("ASIA-EPOCH-INPUT-A")
    )
    # A digest, not the key id - this value lands in a dict key a debug line may print.
    assert "ASIA-EPOCH-INPUT-A" not in (aws_clients.credential_epoch_of(a) or "")


# ===========================================================================
# Trap 5 - test isolation, and the write-block guard
# ===========================================================================


def test_the_reset_hook_empties_the_cache():
    aws_clients.client("cloudwatch", REGION)
    aws_clients.client("logs", REGION)
    assert aws_clients.client_cache_size() == 2
    aws_clients.reset_client_cache()
    assert aws_clients.client_cache_size() == 0
    assert aws_clients._client_cache == {}


def test_the_reset_hook_is_wired_into_conftest_as_an_autouse_fixture():
    """A reset hook nobody calls is not test isolation.

    Asserted against the file rather than by behaviour, because the behaviour it provides
    is "no leak", which a passing test cannot distinguish from "no leak happened to occur".
    """
    path = os.path.join("tests", "conftest.py")
    with open(path, "rb") as fh:
        source = fh.read().decode("utf-8")
    tree = ast.parse(source)
    fixtures = [
        node
        for node in tree.body
        if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef))
        and "reset_client_cache" in ast.unparse(node)
    ]
    assert fixtures, "tests/conftest.py does not call aws_clients.reset_client_cache()"
    decorators = " ".join(ast.unparse(d) for f in fixtures for d in f.decorator_list)
    assert "autouse=True" in decorators, (
        "the reset is not autouse, so it protects only the tests that remember to ask"
    )


def test_the_cache_is_empty_at_the_start_of_every_test():
    """Reads the state the autouse fixtures left, having had neighbours build clients."""
    assert aws_clients.client_cache_size() == 0


def test_the_dynamodb_write_block_guard_still_fires():
    """Requirement 5, asserted rather than assumed.

    A suite run once wrote 251 rows into the live govern-audit table. The guard in
    `tests/conftest.py` must still stop a real request after this change.

    Explicit fake credentials are passed so this is deterministic on a host with no AWS
    credentials: without them botocore raises NoCredentialsError at signing time, BEFORE
    the transport, and the test would pass for the wrong reason.
    """
    ddb = aws_clients.client("dynamodb", REGION, **FAKE_CREDS)
    with pytest.raises(RuntimeError) as excinfo:
        ddb.list_tables()
    message = str(excinfo.value)
    assert "dynamodb" in message
    assert "251 rows" in message, (
        "the guard fired but its message has lost the incident it names; that message is "
        f"what makes the failure legible in seconds: {message}"
    )


def test_the_dynamodb_write_block_guard_still_fires_on_a_cached_client():
    """The specific leak requirement 5 is about, measured.

    The guard patches `URLLib3Session.send` on the CLASS, so it does cover a client built
    before the patch existed - but that is reasoning, and this is the assertion. Builds a
    client, caches it, re-installs a guard over the top as a later test's fixture would,
    and shows the cached client is still intercepted.
    """
    import botocore.httpsession

    ddb = aws_clients.client("dynamodb", REGION, **FAKE_CREDS)
    assert aws_clients.client("dynamodb", REGION, **FAKE_CREDS) is ddb

    fired = []
    real_send = botocore.httpsession.URLLib3Session.send

    def second_guard(self, request, *a, **kw):
        fired.append(request.url)
        raise RuntimeError("second guard reached by a CACHED client")

    botocore.httpsession.URLLib3Session.send = second_guard
    try:
        with pytest.raises(RuntimeError, match="second guard"):
            ddb.list_tables()
    finally:
        botocore.httpsession.URLLib3Session.send = real_send
    assert fired, "a cached client bypassed a transport guard installed after it was built"


# ===========================================================================
# Trap 6 - the bound
# ===========================================================================


def test_the_cache_is_bounded():
    """An unbounded dict keyed partly on caller-supplied strings is a slow leak.

    `resolve_service_region` does not validate the region against an allowlist, and two
    call sites pass a request-supplied one (`req.aws_region`,
    `deployment.aws_region or settings.AWS_REGION`).
    """
    cap = aws_clients._CLIENT_CACHE_MAX
    assert isinstance(cap, int) and cap > 0
    for i in range(cap + 25):
        aws_clients.client("cloudwatch", f"us-fake-{i}")
    assert aws_clients.client_cache_size() == cap, (
        "the cache grew past its own ceiling"
    )


def test_a_call_past_the_bound_still_returns_a_working_client():
    """On overflow the cache is BYPASSED, not evicted: behaviour degrades to what it was
    before the cache existed, which is correct and merely slow.
    """
    cap = aws_clients._CLIENT_CACHE_MAX
    for i in range(cap):
        aws_clients.client("cloudwatch", f"us-fake-{i}")
    assert aws_clients.client_cache_size() == cap
    overflow = aws_clients.client("cloudwatch", "us-overflow-1")
    assert overflow is not None
    assert overflow.meta.region_name == "us-overflow-1"
    # And it is genuinely not cached, so nothing was silently evicted to make room.
    assert aws_clients.client("cloudwatch", "us-overflow-1") is not overflow
    assert aws_clients.client_cache_size() == cap


def test_the_bound_covers_the_measured_key_space():
    """The cap is derived from this codebase, so it must still cover it.

    56 distinct literal service names plus 5 runtime-valued call sites = 61, times the two
    regions the deployed configuration resolves, is 122. The cap is deliberately above
    that; if `src/` grows past it the cache starts bypassing and the warning fires.
    """
    services = set()
    dynamic = 0
    for dirpath, dirnames, filenames in os.walk("src"):
        dirnames[:] = [d for d in dirnames if d != "__pycache__"]
        for fn in filenames:
            if not fn.endswith(".py"):
                continue
            with open(os.path.join(dirpath, fn), "rb") as fh:
                text = fh.read().decode("utf-8", errors="replace")
            try:
                tree = ast.parse(text)
            except SyntaxError:
                continue
            for node in ast.walk(tree):
                if not isinstance(node, ast.Call):
                    continue
                f = node.func
                hit = (
                    isinstance(f, ast.Attribute)
                    and f.attr in ("client", "resource")
                    and isinstance(f.value, ast.Name)
                    and f.value.id == "aws_clients"
                ) or (
                    isinstance(f, ast.Name)
                    and f.id in ("client", "resource")
                    and "from core.aws_clients import" in text
                )
                if not hit:
                    continue
                if node.args and isinstance(node.args[0], ast.Constant):
                    services.add(node.args[0].value)
                else:
                    dynamic += 1
    distinct = len(services) + dynamic
    assert distinct * 2 <= aws_clients._CLIENT_CACHE_MAX, (
        f"{len(services)} literal services + {dynamic} runtime-valued sites = {distinct}; "
        f"at two regions that needs {distinct * 2} entries but the cap is "
        f"{aws_clients._CLIENT_CACHE_MAX}. Raise the cap and re-measure the memory, or the "
        "cache silently starts bypassing."
    )


# ===========================================================================
# Concurrency - the shape the measurement used
# ===========================================================================


def test_concurrent_callers_converge_on_one_client():
    """Construction happens OUTSIDE the lock, so two threads can both build one key.

    One entry is kept and the loser's client is dropped, so the process holds one client
    per key. Serializing every caller behind one unrelated slow build would be its own
    outage - the reasoning `process_cached` already records.
    """
    got: list[object] = []
    lock = threading.Lock()

    def work(_: int) -> None:
        local = [aws_clients.client("cloudwatch", REGION) for _ in range(10)]
        with lock:
            got.extend(local)

    with ThreadPoolExecutor(max_workers=24) as ex:
        list(ex.map(work, range(24)))

    assert len(got) == 240
    assert aws_clients.client_cache_size() == 1
    final = aws_clients.client("cloudwatch", REGION)
    assert all(c is final for c in got[-24:]), (
        "callers after the race settled were not served one shared client"
    )


def test_a_cold_session_does_not_give_concurrent_callers_different_generations():
    """The cold-start race, pinned. Found by measurement, not by inspection.

    `botocore.session.Session.get_credentials` is
    `if self._credentials is None: self._credentials = load()`, which is not atomic. With
    the session's credential memo EMPTY, every concurrent first-caller could resolve its
    own `Credentials` object, compute its own generation from it, and store a separate
    cache entry for one logical client - 24 threads produced 4. Those duplicates are
    never read again and they consume the `_CLIENT_CACHE_MAX` budget.

    Clearing the memo is what makes this reproducible; in a long-lived process the window
    is only the cold start, which is exactly why it survived several green runs.
    """
    aws_clients.client("cloudwatch", REGION)
    session = boto3.DEFAULT_SESSION
    session._session._credentials = None       # back to the cold state
    aws_clients.reset_client_cache()

    generations: list[int] = []
    lock = threading.Lock()

    def work(_: int) -> None:
        local = [aws_clients._ambient_generation() for _ in range(5)]
        clients = [aws_clients.client("logs", REGION) for _ in range(5)]
        assert all(c is not None for c in clients)
        with lock:
            generations.extend(g for g in local if g is not None)

    with ThreadPoolExecutor(max_workers=24) as ex:
        list(ex.map(work, range(24)))

    assert len(set(generations)) == 1, (
        "concurrent callers on a cold session disagreed about the credential generation, "
        f"so one client was cached once per generation: {sorted(set(generations))}"
    )
    assert aws_clients.client_cache_size() == 1, (
        f"one logical client was cached {aws_clients.client_cache_size()} times"
    )
