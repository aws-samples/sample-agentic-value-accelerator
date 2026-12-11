"""Build AWS clients, optionally under an assumed least-privilege role.

Until this module existed there was **no code path that could use a scoped role**. The
backend reached AWS as whatever ambient identity the process held - in this deployment a
developer IAM user with `AdministratorAccess`, via the `~/.aws` bind mount in
`docker-compose.yaml` - and the single `sts.assume_role()` call in the whole backend
(`api/routes/frontier_agents.py`) is a console-federation convenience gated on
`FRONTIER_AGENTS_FEDERATION_ROLE_ARN`, which nothing in compose sets. So running Govern
under least privilege needed new code, not a `terraform apply`:
`infrastructure/iam/ava-govern-required-actions.md` section 2 is the measurement.

That module is also why nobody had ever seen the 58-action gap it documents. Under
`AdministratorAccess` a permission gap cannot surface.

## The failure mode is the feature

When `AVA_GOVERN_ROLE_ARN` is set and assumption fails, every client build raises
`RoleAssumptionError`. It does **not** fall back to ambient credentials.

That is deliberate and it is the whole reason this module is shaped this way. A fallback
would mean a misconfigured least-privilege deployment looked exactly like a working one:
the dashboard would fill in, every number would be real, and the role under test would
never have been exercised. The defect class this repo keeps removing is "a wrong answer
that presents as a right one", and a credential fallback is the largest available example
of it. A loud failure costs one unmistakable error; a quiet one costs the entire point of
deploying a scoped role.

Empty `AVA_GOVERN_ROLE_ARN` - the default - is the historical behaviour, unchanged: build
on ambient credentials and never call STS at all.

## The region tiers survive assumption

`core/region_config.py` defines three tiers and warns that getting them backwards fails
SILENTLY, because an AWS call against the wrong region returns that region's smaller or
empty inventory rather than raising. A credential layer is an easy place to collapse them,
so three rules are enforced here and pinned by tests:

1. **Every client's region still goes through `resolve_service_region`.** Tier 3 pins win
   over the caller's request exactly as before, including the two services
   (`health`, `support`) where botocore does *not* auto-pin and a wrong region is a real
   failure rather than a misleading one.
2. **Tier 2 regions pass through verbatim.** A governed region is never rewritten to the
   control-plane region, so `core.multiregion.run_over_regions` still fans out over the
   governed set and not over one region N times.
3. **The STS call that assumes the role does not use the caller's region.** It is pinned
   to the control-plane region once, so a tier-2 fan-out over three governed regions
   performs ONE assumption, and credentials are never implicitly scoped to whichever
   region happened to ask for them first. The credential cache key contains no region,
   for the same reason.

`region` is a required positional parameter rather than an optional keyword. A caller
cannot omit it by accident, which is the single mistake the tier model cannot detect
after the fact. `None` is still accepted - it is correct for a tier-3 pinned service -
and is logged when it reaches a regional service, so the fallback to the control-plane
region is visible rather than assumed.

## Timeouts, and a connection pool sized from the real concurrency ceiling

The default `botocore.config.Config` sets `connect_timeout`, `read_timeout` and
`max_pool_connections`, and **nothing else**. Retry count is left at botocore's default on
purpose: `retries={"max_attempts": 1}` reads like "try once" and means "do not retry", and
setting it measurably broke a working read in this codebase. `read_timeout` ships at
botocore's own 60s so the shipped behaviour is unchanged; `connect_timeout` drops from 60s
to 5s, which is the valuable half - `core/multiregion.py` records a not-enabled governed
region working through its full retry budget and taking the whole backend down with it.

`max_pool_connections` was set NOWHERE in this codebase until 2026-12-04, so every client
took botocore's default of 10 while the process's declared ceiling on concurrent blocking
handlers is 40. See `_pool_connections` for the derivation and for the measurement that
found it. The short version: past the pool size urllib3 does not queue, it opens a
connection, uses it once and DISCARDS it rather than returning it to a full pool, so the
next caller must negotiate TLS again. A shared client therefore manufactured handshakes in
proportion to how far concurrency exceeded 10.

Callers that already own a measured Config (there are seven distinct profiles in
`services/`, three of them with retry settings the code documents as load-bearing) pass
it through `config=` and it is used verbatim. This module does not flatten them.

## Coverage, measured rather than claimed

A credential path is only as scoped as the call sites that use it, and this one started
at 17 of 277 - it existed and almost nothing went through it, so `AVA_GOVERN_ROLE_ARN`
would have produced a dashboard that was scoped in four services and ambient everywhere
else. Widened 2026-10-23 to **280 of 280** client-construction sites in `src/`: every
one. Counted by AST over `boto3.client` / `boto3.resource` / `<session>.client` /
`<session>.resource`, which is why the number differs from a grep - five of the grep hits
are prose inside comments.

The denominator moved from 277 to 280 mid-widening, and that is a correction rather than
new code. The earlier AST pass classified only `boto3.client` / `boto3.resource` /
`session.client`, so it missed three sites of the form
`boto3.session.Session().client(...)` - an inline throwaway Session, in
`api/routes/evaluations.py`, `services/evaluation_runner.py` and
`services/evaluation_service.py`. They were never deliberately excluded; they were
invisible to the census. Anything measuring this coverage must match that shape too.

Two things previously recorded as deliberate exclusions were wrong, and are now routed:

  * `services/evaluation_runner.py` was described as building from a CALLER-SUPPLIED
    `boto3.Session`, which routing would discard. It is not caller-supplied: the Session
    is constructed locally, two lines above its own use, and the function takes no
    session parameter. Nothing's credentials are discarded by routing it.
  * `config_generator.py` x2 and `deployment_service._get_current_account` were recorded
    as UNDETERMINED because they pass no explicit `region_name`. Both are resolvable
    without guessing. The two in `config_generator` address AVA's OWN infrastructure -
    the `ava-litellm-config` bucket and the `ava-control-plane` ECS cluster - so they are
    tier 1 by the resources they name, confirmed against the sole caller. The `sts` one
    is region-AGNOSTIC: `get_caller_identity` answers from the credentials, not the
    endpoint, so there is no tier to get wrong. The same reasoning covers the four other
    bare `boto3.client("sts")` sites, which pass `region=None`.

Every site passes its pre-existing region expression through verbatim, so the tier is
preserved by construction - this module adds only the tier-3 pin, which is now declared
once in `region_config.resolve_service_region` instead of per site. The two services
where that pin is load-bearing rather than cosmetic (`health`, `support`) already pinned
themselves to the same value, verified, so nothing moved.

## Two things a scoped credential breaks that an ambient one cannot

Both have the same shape: a ~50-minute hard boundary appears where there was none, and
anything that reaches across it fails about 50 minutes into a deployment that worked all
along - passing every test and every demo, because the ambient path has no boundary to
cross.

1. **Anything cached for longer than one request.** Use `process_cached`, and read
   `credential_epoch` to understand why. That applies to a client, and equally to any
   OBJECT that retains a client - 70 process-wide caches of service objects were in the
   second category, one level of indirection below where the first gate could see them.

   Since 2026-12-03 `client` and `resource` cache the handles they build, keyed on the
   credential set among other things, so the FIRST half of that - a caller memoising a
   bare client - is now handled here and a caller does not need `process_cached` to get
   it right. The second half is unchanged and is where the 70 were: this module can key
   a client on the credential epoch, and it cannot do anything about a service OBJECT
   that holds one. The AST gate still requires `process_cached` for both, deliberately,
   because it cannot tell the two shapes apart and the pessimistic rule is the cheap one.
   See the "Client cache" section further down for the measurement and the bound.
2. **Anything presigned.** A presigned URL is honoured only while the credentials that
   signed it live, so its real lifetime is `min(ExpiresIn, credential time remaining)`.
   Use `presign_lifetime` and tell the caller the truth; raising `ExpiresIn` makes the
   promise more wrong, not the link longer-lived.

A third consequence is not a defect but an operational requirement: `sts:AssumeRole` from
this process now CHAINS from the scoped role, so a role it federates into must trust the
scoped role rather than the compute role. See `infrastructure/iam/README.md`.
"""

from __future__ import annotations

import hashlib
import logging
import os
import threading
import time
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
from typing import Any, Optional

import boto3
from botocore.config import MAX_POOL_CONNECTIONS, Config
from botocore.exceptions import BotoCoreError, ClientError

from core.config import settings
from core.region_config import control_region, resolve_service_region
from core.security_utils import mask_account_id
from core.threadpool import ENV_VAR as THREADPOOL_ENV_VAR, resolve_total_tokens

logger = logging.getLogger(__name__)


class RoleAssumptionError(RuntimeError):
    """A configured role could not be assumed. Never degrade past this.

    Carries the structured AWS error code so a caller can phrase the denial the same way
    `core.aws_paging.PageResult` does - `AccessDenied` on the trust policy and
    `ExpiredToken` on the ambient credentials that were trying to assume are different
    operator actions, and both present as "no data" otherwise.

    The ARN is masked in the message. botocore's own AccessDenied text for AssumeRole
    names the account id and both role names, and this message reaches logs.
    """

    def __init__(self, role_arn: str, error_code: Optional[str], detail: str) -> None:
        self.role_arn = mask_account_id(role_arn) or role_arn
        self.error_code = error_code
        self.detail = detail
        super().__init__(
            f"Could not assume {self.role_arn} "
            f"({error_code or 'no AWS error code'}): {detail}. AWS reads are failing "
            "rather than falling back to ambient credentials, which would hide the "
            "misconfiguration."
        )


@dataclass(frozen=True)
class AssumedCredentials:
    """One STS session, with the instant it stops being usable."""

    access_key_id: str
    secret_access_key: str
    session_token: str
    expires_at: datetime           # tz-aware UTC

    def stale(self, margin_s: int, now: Optional[datetime] = None) -> bool:
        """True when these should be replaced BEFORE being handed to a client.

        Compared against `expires_at` minus a margin, not against `expires_at`: a
        credential set that is valid at the moment of the check can still expire during
        the read it was fetched for, and an expired credential mid-call surfaces as
        `ExpiredToken` - which reads like a permission problem.
        """
        now = now or datetime.now(timezone.utc)
        return now >= (self.expires_at - timedelta(seconds=margin_s))


# ---------------------------------------------------------------------------
# Credential cache. One assumption per refresh window, process-wide.
# ---------------------------------------------------------------------------

_lock = threading.RLock()
_creds: Optional[AssumedCredentials] = None
#: (monotonic deadline, the error) for a failed assumption. Short-lived by design: a
#: failure is a cached BRAKE, never a cached measurement. Without it, one unreachable STS
#: turns a single Govern page load into dozens of serialized connect-timeouts, because a
#: page load builds dozens of clients.
_failure: Optional[tuple[float, RoleAssumptionError]] = None
#: boto3 Session built from the current credentials, keyed by their access key id.
#: Re-created only when the credentials rotate (~hourly), so botocore's per-session
#: service-model loader cache stays warm instead of re-reading JSON per client build.
_session: Optional[tuple[str, boto3.Session]] = None
#: The STS client used to assume. Built once, on the control-plane region - see rule 3 in
#: the module docstring.
_sts: Any = None


def is_scoped() -> bool:
    """Whether a role is configured. False means ambient credentials, as before."""
    return bool((settings.AVA_GOVERN_ROLE_ARN or "").strip())


def _pool_connections(tokens: int) -> int:
    """How many connections ONE client may RETAIN, derived from the process's own ceiling.

    ── THE ARITHMETIC ────────────────────────────────────────────────────────────────

    `tokens` is `core.threadpool.resolve_total_tokens()`, i.e. anyio's default thread
    limiter size (40, or `BACKEND_THREADPOOL_SIZE`). That is the number of blocking route
    handlers that can run at once, and the Dockerfile's CMD carries no `--workers`, so
    uvicorn runs ONE process and that limiter is the whole deployment's ceiling. Since
    2026-12-03 one client is SHARED process-wide per (service, region, config, kwargs,
    credential set), so every one of those handlers borrows from the SAME pool. Stated
    exactly, because the two directions are different claims: `tokens` is how many threads
    can be inside one client's pool when a handler makes its AWS calls directly, and it is
    the FLOOR on that number once nested executors are counted - never the ceiling. See the
    last section.

    The pool is therefore sized at the limiter, with a floor at botocore's own
    `MAX_POOL_CONNECTIONS` (10) so that lowering `BACKEND_THREADPOOL_SIZE` - the resolver
    accepts values down to 4 - cannot make connection reuse WORSE than the shipped default.
    Both terms are read from their source rather than restated here: a hardcoded literal
    beside a configurable limiter is the stale-figure pattern this repo keeps paying for.

    ── IT IS A RETENTION CEILING, NOT A PREALLOCATION ────────────────────────────────

    Read this before "optimising" the number back down. `max_pool_connections` becomes
    urllib3's `maxsize` (`botocore.httpsession.URLLib3Session` passes it straight into the
    PoolManager's `connection_pool_kw`), and urllib3 pre-fills the pool with `maxsize`
    None placeholders, not with connections. A connection is created on demand and the
    size is only the number the pool will KEEP. So raising this costs nothing - no socket,
    no memory, no file descriptor - until the concurrency is actually there.

    IT ALSO DOES NOT RAISE THE PEAK SOCKET COUNT, which is the one cost worth checking on
    this host: `WinError 10055` (the host running out of socket buffer space) is a recorded
    failure here. A connection exists only because a call created it, so peak simultaneous
    sockets is set by peak concurrency either way - at 10 the excess was opened, used and
    CLOSED, at 40 the same sockets are opened, used and KEPT. What changes is the number of
    IDLE sockets held after a burst, bounded by that burst's own width and decaying as the
    remote end closes them. The trade is idle sockets for TLS handshakes, and a handshake
    costs a round trip plus a certificate verification where an idle socket costs a buffer.

    ── THE DEFECT THIS FIXES, MEASURED 2026-12-04 ────────────────────────────────────

    `max_pool_connections` was set nowhere in the codebase, so every client took botocore's
    10 against a declared ceiling of 40. Measured against ONE shared cached client:

        concurrent calls | TLS handshakes | urllib3 "pool is full, discarding" warnings
                       5 |              5 | 0
                      10 |              5 | 0     <- reuse works below the ceiling
                      20 |              8 | 8
                      40 |             17 | 17

    Handshakes track overflow 1:1 because `urllib3.connectionpool.HTTPConnectionPool
    ._put_conn` does not queue a return into a full pool: it closes the connection and logs
    "Connection pool is full, discarding connection", so the next caller must handshake
    again. The system manufactured handshakes in proportion to how far concurrency exceeded
    10.

    ── WHAT THIS DOES NOT CLAIM ──────────────────────────────────────────────────────

    It is NOT a fix for the `access violation` (SIGSEGV-equivalent) the host-run backend
    took on 2026-12-03/04, whose one captured faulthandler trace puts the faulting thread in
    `ssl.do_handshake` under `urllib3.util.ssl_.ssl_wrap_socket`. That crash is intermittent
    and FOUR reproduction attempts failed - 168 isolated handshakes to 64 concurrent, both
    OpenSSL runtimes exercised together to 128 threads, the fatal request profile (invalid,
    because the TTL cache served everything after the first wave) and six startup trials,
    0 of 3 faulting with prewarm on and 0 of 3 with it off. So the cause is unestablished.
    What is established is that this reduces TRAFFIC on the faulting path, by not
    re-negotiating TLS for every call past the tenth, and that it fixes a measured scaling
    defect in its own right.

    ── AND IT DOES NOT MAKE THE SYSTEM UNBOUNDED-SAFE ────────────────────────────────

    This bounds the PER-CLIENT case only. **30** `ThreadPoolExecutor` construction sites exist
    in `src/`, across 27 files, every one of them passing an explicit `max_workers` - counted
    by AST on 2026-12-04, which is why the number is 30 and not the 31 a grep for
    `ThreadPoolExecutor(` reports: the 31st hit is prose inside `core/threadpool.py`'s own
    docstring. Each is individually bounded but NESTED inside the limiter, so real concurrency is
    `tokens x per-handler fan-out` rather than `tokens` - `core/threadpool.py` states that
    arithmetic and holds the limiter at 40 because of it. Two background producers also sit
    OUTSIDE the limiter (`core/llm_quality_producer.py` calls boto3 directly on a daemon
    thread; `core/cache_prewarm.py` goes over HTTP and so does draw tokens). A fan-out wide
    enough to exceed this pool degrades exactly as it did before: urllib3 opens, uses and
    discards, which is slow rather than wrong.
    """
    return max(tokens, MAX_POOL_CONNECTIONS)


#: (signature, the Config, its cache token). Memoised because CONSTRUCTING a
#: botocore Config measured at 20.9 us and 320 of the 336 call sites in `src/` take the
#: default, so before the client cache existed that cost was invisible beside an 8-27 ms
#: client build and afterwards it was 20 us of the 33 us a cache HIT cost - the single
#: largest remaining item, spent building an object that is then thrown away.
#:
#: Keyed on every value it is derived from, so a change is picked up rather than pinned.
#: That is now THREE inputs, not two: the raw `BACKEND_THREADPOOL_SIZE` string joined the
#: signature in the same edit that made the pool size depend on it. A derived input left
#: out of a memo signature is a pinned stale value, which is the defect this cache would
#: otherwise have acquired.
#:
#: The RAW env string is the key rather than the resolved token count, because the raw
#: string is what `resolve_total_tokens` reads and it costs one dict lookup, where the
#: resolver also validates and can LOG - and this runs on every client build. Two raw
#: strings that resolve to the same count (any invalid value falls back to the default)
#: therefore cost one extra Config construction and nothing else.
#:
#: COSTED, because this module has a history of caring: MEASURED 2026-12-04, the added
#: `os.environ.get` is 0.68 us, the whole memo hit is 0.72 us, and a `client()` cache hit is
#: 2.1 us - inside the 1.3-8.4 us range recorded for a hit before this change. So it is a
#: third of a cache hit and ~8 us on the twelve-way `/govern/command-center` fan-out, against
#: handler durations of 2.9-51.7 s. The cheaper alternative - resolve once at import - would
#: save that 0.68 us by PINNING the value for the process lifetime, which is exactly the
#: stale-derived-input defect the paragraph above is about. Not worth 0.68 us.
#:
#: Safe to share: `default_config()` has no caller outside this module (three, all here),
#: nothing in `src/` mutates a Config, and botocore does not either - `client.meta.config`
#: is a NEW merged Config, not the one handed in.
_default_config_cache: Optional[tuple[tuple[Any, ...], Config, Optional[str]]] = None


def default_config() -> Config:
    """Timeouts and a derived connection pool. Nothing else.

    See the module docstring on why retries are left alone, and `_pool_connections` for
    where the pool size comes from. Callers that pass their own `config=` get it verbatim -
    seven distinct profiles exist in `services/`, three with retry settings the code
    documents as load-bearing - so only the DEFAULT config gains the pool size.
    """
    global _default_config_cache
    signature = (
        settings.AVA_AWS_CONNECT_TIMEOUT_SECONDS,
        settings.AVA_AWS_READ_TIMEOUT_SECONDS,
        os.environ.get(THREADPOOL_ENV_VAR),
    )
    cached = _default_config_cache
    if cached is not None and cached[0] == signature:
        return cached[1]
    tokens, _source = resolve_total_tokens()
    cfg = Config(
        connect_timeout=signature[0],
        read_timeout=signature[1],
        max_pool_connections=_pool_connections(tokens),
    )
    # The token is computed here too, so the hot path can skip `_config_token` entirely
    # on an `is` match. Deliberately not under `_lock`: this is one atomic tuple rebind,
    # and two threads racing it produce two equal-valued Configs, which is harmless
    # because every identity in this module is derived from VALUES rather than addresses.
    _default_config_cache = (signature, cfg, _config_token(cfg))
    return cfg


def _sts_client() -> Any:
    """STS client for the assumption itself, pinned to the control-plane region.

    Deliberately not the caller's region. A tier-2 fan-out over three governed regions
    must perform ONE assumption, and credentials must not be implicitly tied to whichever
    governed region asked first. Built on ambient credentials - this is the one call that
    has to be, since it is what produces the scoped ones.
    """
    global _sts
    if _sts is None:
        _sts = boto3.client("sts", region_name=control_region(), config=default_config())
    return _sts


def _assume() -> AssumedCredentials:
    """One sts:AssumeRole. Raises RoleAssumptionError; never returns ambient credentials."""
    role_arn = (settings.AVA_GOVERN_ROLE_ARN or "").strip()
    kwargs: dict[str, Any] = {
        "RoleArn": role_arn,
        "RoleSessionName": (settings.AVA_GOVERN_ROLE_SESSION_NAME or "ava-control-plane"),
        "DurationSeconds": int(settings.AVA_GOVERN_ROLE_DURATION_SECONDS or 3600),
    }
    external_id = (settings.AVA_GOVERN_ROLE_EXTERNAL_ID or "").strip()
    if external_id:
        # Only when non-empty: ExternalId="" is a ParamValidationError, not a no-op.
        kwargs["ExternalId"] = external_id

    try:
        resp = _sts_client().assume_role(**kwargs)
    except ClientError as e:
        code = (e.response.get("Error", {}) or {}).get("Code") or None
        # The AWS message names the account id and both role names, so it is logged
        # (where masking is applied at the point of use) and not carried into the raise.
        logger.error(
            "AssumeRole on %s failed: %s", mask_account_id(role_arn), code or "ClientError"
        )
        raise RoleAssumptionError(role_arn, code, "AWS refused the assumption") from e
    except BotoCoreError as e:
        # Never reached STS: no credentials at all, an unresolvable endpoint, a connect
        # timeout. A different operator action from a refusal, so it must not be given a
        # synthetic error code.
        logger.error("AssumeRole on %s could not be attempted: %r", mask_account_id(role_arn), e)
        raise RoleAssumptionError(role_arn, None, type(e).__name__) from e

    c = resp.get("Credentials") or {}
    expires = c.get("Expiration")
    if not (c.get("AccessKeyId") and c.get("SecretAccessKey") and c.get("SessionToken")):
        raise RoleAssumptionError(role_arn, None, "STS returned no usable credentials")
    if not isinstance(expires, datetime):
        # botocore parses Expiration to an aware datetime. If it ever does not, treat the
        # session as already due for refresh rather than guessing a lifetime - an
        # invented expiry is how a credential set gets used past its end.
        expires = datetime.now(timezone.utc)
    elif expires.tzinfo is None:
        expires = expires.replace(tzinfo=timezone.utc)

    logger.info(
        "Assumed %s; session valid until %s",
        mask_account_id(role_arn), expires.isoformat(),
    )
    return AssumedCredentials(
        access_key_id=c["AccessKeyId"],
        secret_access_key=c["SecretAccessKey"],
        session_token=c["SessionToken"],
        expires_at=expires,
    )


def credentials() -> Optional[AssumedCredentials]:
    """Current scoped credentials, assuming or refreshing as needed.

    Returns None when no role is configured, which means "use ambient credentials" and is
    the only None this function produces - a configured role that cannot be assumed
    raises.

    The STS call happens under the lock. That serializes a burst of concurrent client
    builds onto one assumption instead of N, which is the point; the call is one
    round-trip and the alternative is a thundering herd on every expiry boundary.
    """
    global _creds, _failure
    if not is_scoped():
        return None

    margin = int(settings.AVA_GOVERN_ROLE_REFRESH_MARGIN_SECONDS or 600)
    with _lock:
        if _creds is not None and not _creds.stale(margin):
            return _creds

        if _failure is not None:
            deadline, err = _failure
            if time.monotonic() < deadline:
                # Re-raise the SAME error rather than a summary of it, so an operator is
                # not told two different stories about one misconfiguration.
                raise err
            _failure = None

        try:
            _creds = _assume()
        except RoleAssumptionError as e:
            _creds = None
            ttl = max(0, int(settings.AVA_GOVERN_ROLE_FAILURE_TTL_SECONDS or 0))
            _failure = (time.monotonic() + ttl, e) if ttl else None
            raise
        return _creds


def credential_epoch() -> Optional[str]:
    """Identity of the credential set clients are CURRENTLY being built from.

    `None` means the ambient path, where nothing under this module's control rotates.
    Under a scoped role it is the live session's access key id, which changes on every
    re-assumption (hourly by default, `AVA_GOVERN_ROLE_REFRESH_MARGIN_SECONDS` early).

    REQUIRED IN THE CACHE KEY OF ANY CALLER THAT CACHES A CLIENT FOR LONGER THAN ONE
    REQUEST. A boto3 client built from an assumed session holds those credentials
    STATICALLY - it does not follow a later re-assumption. So a client cached in a
    process-lifetime dict keeps presenting the expired session and starts failing with
    `ExpiredToken` about 50 minutes in, on a deployment that worked perfectly for the
    first 50. The ambient path has no such boundary, which is exactly why this would
    pass every test and every demo and only break a long-running scoped deployment.

    Keying a cache on this value turns a rotation into an ordinary cache miss: the next
    build makes a fresh client on the fresh session and the stale entry is simply never
    read again. `process_cached` does exactly that and is what callers should use; this
    function is the primitive underneath it.

    This docstring used to claim only ONE cache in the backend needed it -
    `services/govern_data_source_probes._clients`, "the only module-level (process
    lifetime) client cache". That was wrong when written and badly wrong afterwards. It
    was measured by grepping for the NAME `_clients`, so it saw the one cache that
    happened to be spelled that way and missed every cache spelled `_table`, `_ddb`,
    `_control`, `_control_client`, `_data_client` or `_bedrock_client`. Re-measured by AST
    on 2026-10-23 - a function declaring `global X` on a module-level name and building a
    client in its body - the real count was TWELVE, of which exactly one keyed on the
    epoch. Two predated the routing widening; nine were created by it, because routing a
    site turns an ambient handle (no expiry boundary) into a scoped one (a hard 50-minute
    boundary) without changing a line of the cache around it.

    All of them now route through `process_cached`, and
    `test_no_module_level_client_cache_omits_the_credential_epoch` is an AST gate that
    fails on the next one. `_sts_client` in this module is the one allowed exception, and
    it is named in that test rather than pattern-matched: it is built on AMBIENT
    credentials because it is what PRODUCES the epoch, so keying it on the epoch would be
    circular.

    ## The transitive layer, which is where the rest of them were

    This docstring went on to say "per-instance caches are unaffected - they die with the
    request that built them". That is true of an instance built per request and FALSE of
    the ones that mattered, because the instance itself was in a process-wide cache.

    Re-measured the same day, by walking types rather than names: **70** process-wide
    caches held a SERVICE OBJECT that memoises its own client on an instance attribute -
    `GovernCostService._client`, `GovernTrailService._ct`, `DeploymentService.dynamodb`,
    and 64 more across 67 distinct classes. 60 were `global _svc` singletons; 11 were
    `_svcs[region]` dicts, a shape that needs no `global` declaration and so was invisible
    to the direct gate twice over. The client still outlived the credential boundary; the
    indirection only hid it from a check that looks for `boto3.client` in the caching
    function's own body.

    All 70 now call `process_cached` too, which is the same mechanism applied to the
    object that actually holds the credential rather than a second mechanism beside it.
    Three alternatives were considered and rejected on measurement:

      * Stop retaining, i.e. have every service build its client per call. The deepest
        fix, and a 67-class refactor that would also have to rewrite every use of
        `DeploymentService.table`, a resource bound at construction.
      * Drop the process-wide caches and construct per request. Measured: 34 of the 59
        constructors are lazy and cost ~0.001 ms, but 25 build a client eagerly and cost
        6-31 ms each, and `/govern/command-center` builds ten of them per request. So this
        adds 100-300 ms to the heaviest page - rejected on a number, not on a feeling.
      * Notify the caches from here on rotation. Smaller diff, but push-based: correctness
        would depend on a callback arriving and not raising inside the credential refresh,
        and the invariant would be invisible at the cache's own read path.

    A genuinely per-request instance is still unaffected - it dies with the request.

    `tests/test_credential_lifetime_boundaries.py` holds the transitive gate, which walks
    the type graph to decide whether a cached object RETAINS a client (as opposed to
    building a fresh one per call, which is harmless). It is a real static check and it is
    not sound; the ways it can miss are listed in its own docstring rather than implied.

    The lesson is about the measurement, not the count: a coverage claim derived from one
    identifier name reads as exhaustive and is not - and the same mistake repeated one
    level down, where "per-instance" was taken to mean "per-request" without checking who
    held the instance.

    Deliberately shares `credentials()` rather than reading `_creds` directly, so the key
    reflects the credentials the very next `client()` call will use rather than the ones
    the last one happened to use. It can therefore raise `RoleAssumptionError` - which is
    correct and is the point: the client build it is keying would raise anyway, and a
    cache key computed from a stale-but-readable global would quietly pin a dead session.

    A DIGEST, not the access key id itself. The value's only job is to CHANGE when the
    session rotates, and it is about to be embedded in a dict key that some future debug
    line may well print. An `ASIA...` identifier in a log is the same class of mistake as
    an unmasked account id, so the one shape that cannot leak is shipped instead of the
    one that would need a masking rule written for it later.
    """
    return credential_epoch_of(credentials())


def credential_epoch_of(creds: Optional[AssumedCredentials]) -> Optional[str]:
    """`credential_epoch` for a credential set ALREADY IN HAND. See that docstring.

    Exists so a caller that is about to build a client from `creds` can key its cache on
    exactly the credentials it is building from, rather than on a second, independent
    `credentials()` call. The two can disagree: `credentials()` re-assumes once the
    session is inside the refresh margin, so a caller that resolves credentials and then
    asks `credential_epoch()` separately can straddle a rotation and cache a client built
    on the OLD session under the NEW session's key. That is the exact defect this module
    exists to prevent, so the primitive takes the credentials rather than fetching them.
    """
    if creds is None:
        return None
    return hashlib.sha256(creds.access_key_id.encode("utf-8")).hexdigest()[:16]


#: Process-lifetime AWS handles, keyed by the caller's string key. The VALUE carries the
#: credential epoch it was built on, so a rotation replaces the entry rather than adding
#: one - see `process_cached`.
_handles: dict[str, tuple[Optional[str], Any]] = {}


def process_cached(key: str, build: Any) -> Any:
    """Memoise an AWS handle for the process lifetime, rebuilding when credentials rotate.

    The mechanical form of the rule `credential_epoch` states. A client or resource built
    from an assumed session holds those credentials STATICALLY, so a handle memoised in a
    module-level global keeps presenting the expired session and starts failing with
    `ExpiredToken` about 50 minutes into a deployment that worked perfectly for the first
    50. The ambient path has no such boundary, which is why this passes every test and
    every demo and only breaks a long-running scoped deployment.

    Exists because that rule was getting re-implemented per module and mostly not at all:
    measured 2026-10-23, twelve module-level client caches existed and exactly one
    (`services/govern_data_source_probes._client`) keyed on the epoch. One subtle rule in
    one place beats ten copies of it, in the same spirit as `core.ttl_cache.get_or_load`.

    `key` names the cache slot, not the credentials - do NOT put the epoch in it. Exactly
    one entry is held per key and a rotation OVERWRITES it, so the table cannot grow with
    uptime; a key that embedded the epoch would leak one dead handle per rotation.

    `build` is called outside the lock, because building a client loads a service model
    and serializing every caller behind an unrelated slow build is its own outage. The
    epoch is re-checked after the lock is re-acquired, so a concurrent winner's handle is
    returned rather than two being handed out.

    Can raise `RoleAssumptionError`, from `credential_epoch`. That is correct: the handle
    this is keying could not have been built either, and a key computed from a
    stale-but-readable global would quietly pin a dead session.
    """
    epoch = credential_epoch()              # may raise; must not be caught here
    with _lock:
        cached = _handles.get(key)
        if cached is not None and cached[0] == epoch:
            return cached[1]

    built = build()

    with _lock:
        cached = _handles.get(key)
        if cached is not None and cached[0] == epoch:
            # Another thread built the same slot on the same credentials while this one
            # was outside the lock. Hand back theirs so one process holds one handle.
            return cached[1]
        _handles[key] = (epoch, built)
        return built


@dataclass(frozen=True)
class PresignLifetime:
    """How long a URL presigned RIGHT NOW will actually be honoured.

    A presigned URL is signed WITH the caller's credentials, so S3 stops accepting it the
    moment those credentials expire - whatever `ExpiresIn` said. Under a scoped role the
    real lifetime is therefore `min(ExpiresIn, credential time remaining)`, and the
    refresh margin puts a floor rather than a ceiling on the second term: `credentials()`
    re-assumes once the session is within `AVA_GOVERN_ROLE_REFRESH_MARGIN_SECONDS` of
    expiry, so the credentials in hand always have at least the margin (10 minutes by
    default) and at most the full duration (1 hour) left. A URL stamped `ExpiresIn=900`
    just before a refresh really lasts about 600 seconds.

    That failure is invisible at the moment of the mistake. The URL is handed out
    successfully, and the signature error arrives later, at the moment somebody clicks it,
    where it reads as a broken link rather than as an expiry. Raising `ExpiresIn` makes it
    strictly worse: it does not extend the credential, it only widens the gap between the
    promise and the truth.

    Attributes:
        requested_s: what the caller asked for.
        effective_s: what is actually passed to `ExpiresIn` - never more than the
            credentials can honour.
        credential_s: seconds of credential validity remaining, or **None** on the ambient
            path. None means UNMEASURED, not unlimited. Ambient credentials may be a
            long-lived IAM user key, or an instance profile botocore refreshes
            transparently, or an SSO session that expires in twenty minutes - this module
            cannot tell which, and `docker-compose.yaml` bind-mounts `~/.aws`, so the
            short-lived case is real here. An unmeasured expiry is excluded rather than
            defaulted, which is why it is None and not `requested_s`.
        expires_at: the instant the URL stops working, when that is MEASURED. None
            whenever `credential_s` is None - a derived `now + requested_s` would be a
            fabricated expiry, and an invented expiry is exactly how a credential set gets
            relied on past its end.
        note: the honest sentence for the caller, when there is one to tell. Present
            whenever the lifetime was shortened, and whenever it could not be measured.
            It belongs in the RESPONSE, not only in a comment: the person who receives the
            URL is the one who finds out it stopped working.
    """

    requested_s: int
    effective_s: int
    credential_s: Optional[int]
    expires_at: Optional[datetime]
    note: Optional[str]

    @property
    def shortened(self) -> bool:
        """True when the credentials cannot honour what the caller asked for."""
        return self.credential_s is not None and self.effective_s < self.requested_s


def presign_lifetime(requested_seconds: int, now: Optional[datetime] = None) -> PresignLifetime:
    """The honest `ExpiresIn` for a presign about to happen, plus what to tell the caller.

    Reads `credentials()` rather than the `_creds` global, deliberately and for the same
    reason `credential_epoch` does: that refreshes a stale session first, so the answer
    describes the credentials the presign is about to be signed with rather than the ones
    the last call happened to use. It can raise `RoleAssumptionError`, which is correct -
    the presign could not have been signed either.

    Call it BEFORE building the client, so one measurement covers both.
    """
    requested = max(0, int(requested_seconds))
    creds = credentials()                   # may raise; must not be caught here
    if creds is None:
        return PresignLifetime(
            requested_s=requested,
            effective_s=requested,
            credential_s=None,
            expires_at=None,
            note=(
                "This link is signed with the backend's ambient AWS credentials, whose own "
                "expiry is not measured here. S3 stops accepting a presigned URL when the "
                f"credentials that signed it expire, so it may stop working before the "
                f"{requested} seconds requested."
            ),
        )

    now = now or datetime.now(timezone.utc)
    remaining = max(0, int((creds.expires_at - now).total_seconds()))
    effective = min(requested, remaining)
    note = None
    if effective < requested:
        note = (
            f"This link expires in {effective} seconds, not the {requested} requested: it "
            "is signed with an assumed role whose session ends first, and S3 stops "
            "accepting a presigned URL when the credentials that signed it expire."
        )
    return PresignLifetime(
        requested_s=requested,
        effective_s=effective,
        credential_s=remaining,
        expires_at=now + timedelta(seconds=effective),
        note=note,
    )


def invalidate() -> None:
    """Drop every cached credential, session, STS client, memoised handle and client.

    For tests, and for the config-reload case. Not called on an AWS error: a single
    `AccessDenied` on one read says nothing about the session's validity, and
    re-assuming on it would turn a permission gap into an STS call per denied read.
    """
    global _creds, _failure, _session, _sts
    with _lock:
        _creds = None
        _failure = None
        _session = None
        _sts = None
        _handles.clear()
    reset_client_cache()


# ---------------------------------------------------------------------------
# Client cache. One construction per distinct client instead of one per call.
# ---------------------------------------------------------------------------
#
# MEASURED, 2026-12-03, venv312 / boto3 1.43.118 on this host, loader pre-warmed, with
# `client()` returning a fresh object on every call. Serial per-construction cost,
# best-of-5, with the range across THREE independent interleaved runs: cloudwatch
# 3.1-5.1 ms, s3 5.2-12.1 ms, ec2 16.6-20.5 ms. 336 call sites build clients through this
# module and a single `/govern/command-center` request fans out 12 ways, so construction
# alone was a per-request cost in the hundreds of milliseconds. boto3 clients are
# documented as safe to USE concurrently once built; it is construction that is expensive,
# so caching removes the cost without changing the concurrency contract. After: 1.3-8.4 us
# per call, i.e. 611x to 8,608x faster depending on service and thread count.
#
# IT ALSO GETS WORSE UNDER CONCURRENCY, which took some care to establish. Uncached
# throughput from 4 to 24 threads fell in all three interleaved runs for ec2 (-25%, -34%,
# -24%) and cloudwatch (-17%, -12%, -11%), and in two of three for s3 (-14%, +1%, -17%).
# Cached, over the same 4-to-24 span: s3 -7%, cloudwatch +18%, ec2 +42% - no decline.
#
# HOW THAT WAS MEASURED MATTERS MORE THAN THE NUMBERS, because the first attempt here got
# it WRONG in both directions. Three back-to-back runs of the pre-change code gave serial
# figures of 5.5, 12.2 and 15.8 ms - a spread wider than the effect - so separate before
# and after runs cannot tell a fix from host drift, and a first sweep duly reported no
# collapse for cloudwatch and a collapse for s3, both of which later reversed. Measure
# cached and uncached ALTERNATELY INSIDE ONE PROCESS, which is what
# `tests/test_aws_client_cache.py` documents and what the figures above come from.
#
# WHAT THIS DOES NOT CLAIM: it is not a fix for the exit-139 (SIGSEGV) the host-run
# backend took on 2026-12-03 after 828 requests. Concurrent construction on boto3's
# module-level default session was the hypothesis, and the benchmarks above ran about
# 45,000 uncached constructions across 4, 12 and 24 threads with zero errors and no
# crash, so it is NOT reproduced and the cause is unestablished. Nothing here should be
# read as addressing it.

#: Hard ceiling on cached clients. DERIVED, not picked: an AST census of `src/` finds 56
#: distinct literal service names plus 5 call sites whose service is a runtime value (61),
#: and the deployed configuration resolves two regions (tier-1 control plane, tier-2
#: governed). 16 distinct `config=` expressions exist but they collapse to roughly one
#: profile per service, and ZERO of the 336 call sites passes any extra `**kwargs`. So the
#: expected steady state is about 61 x 2 = 122 entries; at 246 KiB per client (measured by
#: tracemalloc over 200 clients) that is ~30 MiB. 256 is double the expected product, which
#: also covers four regions at one config per service, and caps the resident cost at ~62 MiB.
#:
#: The cap is not decoration. `region_config.resolve_service_region` does not validate the
#: region against an allowlist, and two call sites pass a REQUEST-supplied region
#: (`req.aws_region`, `deployment.aws_region or settings.AWS_REGION`), so without a ceiling
#: this is a dict keyed partly on caller-supplied strings.
#:
#: On overflow the cache is BYPASSED rather than evicted: behaviour degrades to exactly
#: what it was before this cache existed, which is correct and merely slow, where an
#: eviction policy under a fan-out would thrash and be both slow and hard to reason about.
_CLIENT_CACHE_MAX = 256

#: (kind, service, resolved_region, config token, kwargs token) -> (credential token, client).
#: Every component is derived from a VALUE, never from `id()`, which is reused after
#: garbage collection and would alias two different configs onto one client.
#:
#: THE CREDENTIAL TOKEN IS IN THE VALUE, NOT THE KEY, AND THAT IS LOAD-BEARING. It was in the
#: key until 2026-12-03, which made a rotation an ordinary cache MISS - correct for staleness
#: and wrong for growth, because nothing purges a retired epoch. `_client_cache.clear()` has
#: exactly one call site (`reset_client_cache`), whose only production caller is
#: `invalidate()`, and nothing calls that on rotation. So each rotation added a full set of
#: live keys and kept the dead ones resident. Measured over simulated hourly rotations at
#: ~122 keys per epoch: the 256 cap is reached on the SECOND rotation, and because overflow
#: BYPASSES rather than evicts, from roughly two hours into a scoped deployment every client
#: is built per call again - the optimisation silently and permanently dead, behind one
#: WARNING logged once, with 256 dead clients still held.
#:
#: `process_cached` in this same module had already written the rule down at its own
#: docstring: "do NOT put the epoch in it ... a key that embedded the epoch would leak one
#: dead handle per rotation." Keeping the token beside the value instead means a rotation
#: OVERWRITES the one entry for that slot, so the table is bounded by the key space alone and
#: cannot grow with uptime, while a stale entry is still never served.
_client_cache: dict[tuple, tuple[tuple, Any]] = {}

#: Monotonic counter for the ambient path's credential identity, plus the (session,
#: credentials) pair it was computed from - held as STRONG references and compared with
#: `is`, so the objects cannot be collected and have their identity recycled underneath us.
_ambient_generation_counter: int = 0
_ambient_identity: tuple[Any, Any] = (None, None)

#: Logged once, not per call: an overflow is a standing condition, not an event.
_cache_overflow_logged = False


def reset_client_cache() -> None:
    """Empty the client cache. Required by the test suite; see `tests/conftest.py`.

    A process-wide cache of real AWS clients is state that outlives the test that created
    it, and `tests/conftest.py` exists because a suite run once wrote 251 rows into a live
    DynamoDB table. The transport guard there patches `URLLib3Session.send` on the CLASS,
    so it does still cover a client cached by an earlier test - verified, and asserted in
    `test_aws_client_cache.py`. But plenty of tests instead monkeypatch `boto3.client` or
    `aws_clients.client` itself, and for those a cache populated before the patch is
    installed hands back a REAL client and the patch intercepts nothing. So the cache is
    emptied around every test rather than relied upon to be harmless.

    Also resets the ambient generation, so a test cannot inherit a counter value and
    accidentally collide with a key another test wrote.
    """
    global _ambient_generation_counter, _ambient_identity, _cache_overflow_logged
    with _lock:
        _client_cache.clear()
        _ambient_generation_counter = 0
        _ambient_identity = (None, None)
        _cache_overflow_logged = False


def client_cache_size() -> int:
    """How many clients are cached. For the bound's test and for a debug line."""
    with _lock:
        return len(_client_cache)


def _value_token(value: Any) -> Optional[str]:
    """A stable identity for `value` derived from the value itself, or None.

    None means "this value has no identity that can be compared by value", and the only
    safe response to that is to not cache - see `_cache_key`. The alternative would be
    `id()` or a default `repr()` (which embeds the address), and both are reused after
    garbage collection, so two genuinely different objects can present the same token and
    one caller would be handed the other's client. `botocore.UNSIGNED` is a live example
    of the shape: its repr is address-based. No call site in `src/` passes it today.

    The type name is part of the token on the CONTAINER branches because it is not
    recoverable from the contents: without it `[1, 2]` and `(1, 2)` produce one token.

    On the SCALAR branch it is belt-and-braces, and saying otherwise is this docstring's
    own correction. It first claimed the prefix was what separated `True` from `1`;
    mutation refuted that - removing the prefix left every assertion in
    `test_aws_client_cache.py` green, because `repr` already separates `True` / `1` /
    `1.0` / `"1"`. What IS load-bearing on scalars is `repr` rather than `str`: `str(1)`
    and `str("1")` are the same string, and that mutation does go red. Recorded rather
    than quietly fixed, because an unfailable assertion dressed as a guard is worse than
    no guard.
    """
    if value is None or isinstance(value, (bool, int, float, str, bytes)):
        return f"{type(value).__name__}:{value!r}"
    if isinstance(value, (list, tuple)):
        parts = [_value_token(v) for v in value]
        if any(p is None for p in parts):
            return None
        return f"{type(value).__name__}[" + ",".join(parts) + "]"
    if isinstance(value, dict):
        out = []
        for k in sorted(value, key=repr):
            kt, vt = _value_token(k), _value_token(value[k])
            if kt is None or vt is None:
                return None
            out.append(f"{kt}={vt}")
        return "{" + ",".join(out) + "}"
    return None


#: Distinguishes "this option has no private twin" from "its private twin is None", which a
#: plain `getattr(..., None)` default cannot. Needed because a real option value of None is
#: meaningful - several `Config` options default to None - so None cannot double as "absent".
_NO_PRIVATE_TWIN = object()


def _config_token(cfg: Config) -> Optional[str]:
    """Identity of a botocore Config, derived from its actual option values.

    `Config` is not hashable and callers own their own instances, so there is nothing to
    compare but the options. Two callers asking for the same service and region with
    DIFFERENT configs must get different clients: `services/` holds seven distinct
    profiles, three with retry settings the code documents as load-bearing, and `client`
    promises they are "used verbatim". Collapsing them would silently hand a caller
    someone else's retry budget - the sort of wrong answer that presents as a right one.

    Enumerated from `Config.OPTION_DEFAULTS` rather than from a hand-written list, so a
    botocore upgrade that adds an option is covered without anyone remembering to. That
    `OPTION_DEFAULTS` really is the whole surface is asserted in `test_aws_client_cache.py`
    rather than assumed - `Config.__init__` rejects anything else, but that is botocore's
    invariant and not ours.

    THE PRIVATE ATTRIBUTE WINS OVER THE PROPERTY, AND THAT IS A FIX, NOT A STYLE CHOICE.
    Reading the public attribute aliased two configs onto one client. `inject_host_prefix`
    is a PROPERTY that returns True when the option was never set, while the real state is
    an `'UNSET'` sentinel in `_inject_host_prefix` - so `Config(connect_timeout=5,
    read_timeout=60)` and the same plus `inject_host_prefix=True` produced an IDENTICAL
    token. botocore branches on the SENTINEL, not the property, and consults
    `AWS_DISABLE_HOST_PREFIX_INJECTION` only when it is unset: measured with that variable
    set, the first config yields a client with host-prefix injection OFF and the second ON.
    Two behaviours behind one cache entry, first builder wins.

    Derived rather than special-cased: any option with a private twin is read from the twin,
    so a future botocore option implemented the same way is covered without an edit here.
    Verified against botocore 1.43.118 that `inject_host_prefix` is today the ONLY name in
    `OPTION_DEFAULTS` whose private attribute differs from its property, and the test asserts
    that set is fully covered rather than assuming it stays a set of one.
    """
    cached = _default_config_cache
    if cached is not None and cached[1] is cfg:
        # The default, which 320 of the 336 call sites take. An `is` match on an object
        # this module holds a strong reference to, so there is no `id()` reuse to alias.
        return cached[2]
    parts = []
    for name in Config.OPTION_DEFAULTS:
        value = getattr(cfg, f"_{name}", _NO_PRIVATE_TWIN)
        if value is _NO_PRIVATE_TWIN:
            value = getattr(cfg, name, None)
        token = _value_token(value)
        if token is None:
            return None
        parts.append(f"{name}={token}")
    return "|".join(parts)


def _kwargs_token(kwargs: dict[str, Any]) -> Optional[str]:
    """Identity of the **kwargs forwarded to the constructor.

    `endpoint_url` arrives this way and changes which endpoint is reached, so two callers
    differing only by it must not share a client. The same goes for `aws_access_key_id`
    and friends, `verify`, and `use_ssl`.

    Measured: ZERO of the 336 call sites in `src/` passes any extra kwarg today, so this
    is almost always the empty token. It is here because the signature permits them and a
    future call site that passes one must not quietly alias onto another caller's client.
    """
    if not kwargs:
        return ""
    return _value_token(kwargs)


def _ambient_generation() -> Optional[int]:
    """Credential identity for the AMBIENT path, as a cheap generation counter.

    None means the identity cannot be established, and the caller must not cache.

    ## Why this is a generation and not the access key id

    Requirement: an operator who runs `awssave` expects the process to pick up the new
    credentials without a restart, and the comment on the ambient path in `client` says
    that is why it uses boto3's module-level default session. **Measured 2026-12-03, that
    comment is not true for a static key pair, and it is not the cache that breaks it.**
    `botocore.session.Session.get_credentials` memoises the resolved credential object on
    the session (`if self._credentials is None: ...`), and a profile holding a plain
    `aws_access_key_id` / `aws_secret_access_key` resolves to a non-refreshable
    `Credentials`. Probed directly: write key A to a credentials file, build a client,
    rewrite the file with key B, build a BRAND NEW client with no cache anywhere - and the
    new client still presents key A. So the pre-cache code pinned static ambient
    credentials at the first client build of the process too. Caching introduces no
    regression there, and `reset_client_cache()` / `invalidate()` is the handle for the
    operator case.

    What a cache genuinely must not break is the REFRESHABLE case - an SSO profile, an
    assume-role profile, a container or instance role. Those resolve to a
    `RefreshableCredentials` that rotates IN PLACE, and a client holding it re-freezes per
    request, so a cached client follows the rotation on its own. That is asserted rather
    than reasoned about, in `test_aws_client_cache.py`.

    So the only ambient change a cache could miss is the credential OBJECT, or the session
    holding it, being REPLACED - which is what `boto3.setup_default_session()` does. This
    detects exactly that, by `is`-comparing against strong references it retains. Strong
    rather than weak, and `is` rather than `id()`, because an `id()` is reused after
    garbage collection: a replaced credential object could land on the address of the one
    it replaced and the cache would serve clients built on dead credentials.

    Cost matters, because this runs on every call including every cache hit.
    `boto3.Session.get_credentials()` measured at 0.125 us. The obvious alternative,
    `get_frozen_credentials().access_key`, measured 88.7 us on a `RefreshableCredentials`
    (it runs a `refresh_needed` clock check through `tzlocal()`), which is 700x more
    expensive for information this does not need.

    One frequency note, because `get_credentials()` is cheap only once it has succeeded:
    botocore memoises the resolved object on the session, but if resolution FAILS it
    leaves `_credentials` as None and re-runs the whole provider chain (including IMDS)
    on the next call. That is not a regression from caching - `Session.create_client`
    calls `get_credentials()` on every construction too, so the call frequency is
    unchanged and the construction that used to accompany it is now skipped.
    """
    global _ambient_generation_counter, _ambient_identity

    try:
        session = getattr(boto3, "DEFAULT_SESSION", None)
        if session is None:
            # First ambient call in the process. Create the default session HERE rather
            # than keying against one that does not exist yet, which would spend the
            # first build uncached and then immediately invalidate it when the session
            # appeared. This is not a behaviour change: `boto3.client`'s own
            # `_get_default_session()` calls exactly this, with the same (no) arguments,
            # microseconds later on the line below.
            boto3.setup_default_session()
            session = boto3.DEFAULT_SESSION
        if session is None:
            return None
        # Read the pair ONCE into a local. Two separate global subscripts could straddle
        # a rebind by another thread and compare halves of two different identities.
        seen = _ambient_identity
        if seen[0] is session:
            if seen[1] is session.get_credentials():
                return _ambient_generation_counter
    except Exception:  # noqa: BLE001 - an unreadable identity must not fail the build
        logger.debug("Could not read ambient credentials for the cache key", exc_info=True)
        return None

    # THE DECISION IS MADE UNDER THE LOCK, AND `get_credentials()` IS RE-READ INSIDE IT.
    # Not defensive tidying - this was a measured defect. `botocore.session.Session.
    # get_credentials` is `if self._credentials is None: self._credentials = load()`,
    # which is not atomic, so on a session whose credentials are NOT YET RESOLVED every
    # concurrent first-caller can resolve its OWN Credentials object and get that object
    # back. Each then computes a different generation, and one logical client lands in the
    # cache N times - 24 threads produced 4 duplicate entries for a single key, which is
    # a cold-start cost that also eats the `_CLIENT_CACHE_MAX` budget with handles nothing
    # will ever read again.
    #
    # Resolving inside the lock serializes that first resolution: the winner populates
    # botocore's memo, and everyone behind it re-reads the SAME object and agrees on one
    # generation. The client each of them then builds also goes through
    # `session.get_credentials()`, so it is built on the same memoised object the key
    # names - key and client cannot disagree.
    #
    # Found by a test fixture that clears the session's credential memo between tests. It
    # had been invisible because the memo normally survives from the process's first
    # client build onwards, so the race only exists in the cold window.
    try:
        with _lock:
            creds = session.get_credentials()
            seen = _ambient_identity
            if seen[0] is session and seen[1] is creds:
                return _ambient_generation_counter
            _ambient_identity = (session, creds)
            _ambient_generation_counter += 1
            logger.debug(
                "Ambient AWS credentials changed identity; client cache generation is now %d",
                _ambient_generation_counter,
            )
            return _ambient_generation_counter
    except Exception:  # noqa: BLE001 - an unreadable identity must not fail the build
        logger.debug("Could not read ambient credentials for the cache key", exc_info=True)
        return None


def _constructor_identity() -> tuple:
    """The boto3 constructors this module builds through, as identities.

    WHY THIS IS IN THE CACHE TOKEN. A cached client defeats a monkeypatch on CONSTRUCTION.
    Reproduced 2026-12-03: patch `boto3.client` BEFORE any build and it intercepts; build
    first and then patch, and `client()` hands back the REAL client it already holds while
    the patch intercepts nothing. `reset_client_cache()` is autouse in `tests/conftest.py`,
    which closes the case ACROSS tests but not WITHIN one - a test that reads anything
    before installing its patch is served a live client.

    That is the family that once wrote 251 rows into a live DynamoDB table, and the thing
    that makes it dangerous is the same thing `conftest.py` documents about a patch on a name
    that does not exist: it is a no-op that READS as a precaution. The test looks careful.

    So a replaced constructor is an ordinary cache MISS. Returned as identities and compared
    with `==`, which for functions is identity - no `id()`, which this module bans because it
    is recycled after collection. Both the module-level functions (the ambient path) and the
    Session methods (the scoped path) are covered, so neither path can serve past a patch.

    Four attribute reads and a tuple build, no lock: a stale read here can only cause an
    extra miss, never a stale serve, because the comparison is against the token stored with
    the entry rather than against shared mutable state.
    """
    return (boto3.client, boto3.resource, boto3.Session.client, boto3.Session.resource)


def _cache_key(
    kind: str,
    service: str,
    resolved_region: str,
    cfg: Config,
    kwargs: dict[str, Any],
    epoch: Optional[str],
) -> Optional[tuple]:
    """`(slot, credential token)`, or None when this call must not be cached.

    THE SLOT AND THE CREDENTIAL TOKEN ARE RETURNED SEPARATELY ON PURPOSE. The slot names a
    logical client - kind, service, region, config, kwargs - and nothing about whose
    credentials built it. The token is compared against the one stored beside the cached
    client, so a rotation is still never SERVED a stale client, but it overwrites that one
    slot instead of adding a second entry. See the `_client_cache` comment for the measured
    growth defect this shape exists to prevent, and `process_cached`, which wrote the rule
    down first.

    `epoch` is `credential_epoch_of` the credentials the client is about to be built from:
    None on the ambient path, the session digest under a scoped role.
    """
    cfg_token = _config_token(cfg)
    if cfg_token is None:
        return None
    kw_token = _kwargs_token(kwargs)
    if kw_token is None:
        return None
    if epoch is None:
        generation = _ambient_generation()
        if generation is None:
            return None
        cred_token: tuple = ("ambient", generation)
    else:
        cred_token = ("scoped", epoch)
    return (
        (kind, service, resolved_region, cfg_token, kw_token),
        (cred_token, _constructor_identity()),
    )


def _cache_get(key: Optional[tuple]) -> Any:
    """The cached client for `key`, or None. A None key means "do not cache" - see
    `_cache_key` - and returns None so the caller falls through to an ordinary build.

    `key` is the `(slot, credential token)` pair from `_cache_key`. An entry whose stored
    token differs is a MISS, not a hit: the credentials that built it have been retired, so
    serving it would hand back a client signing with a dead session. It is left in place for
    `_cache_put` to overwrite rather than deleted here, so the read path stays a pure lookup
    and one slot can never hold two generations.

    The lock costs 0.59 us of a 4.3 us cache hit (measured), so it is kept rather than
    relying on a bare dict read being atomic under the GIL: that is true today in CPython
    and is a property of the interpreter rather than of this code.
    """
    if key is None:
        return None
    slot, cred_token = key
    with _lock:
        entry = _client_cache.get(slot)
    if entry is None:
        return None
    stored_token, cached = entry
    return cached if stored_token == cred_token else None


def _cache_put(key: Optional[tuple], built: Any) -> Any:
    """Store `built` under `key`, or hand back a concurrent winner's client.

    Returns whatever the process should hold for that key. Construction happens OUTSIDE
    the lock - serializing every caller behind one unrelated slow build is its own outage,
    which is the same reasoning `process_cached` records - so two threads can both build
    the same key. One entry is kept and the loser's client is dropped on the floor, which
    is correct: a boto3 client holds no resource that needs closing until it is used.
    """
    global _cache_overflow_logged
    if key is None:
        return built
    slot, cred_token = key
    with _lock:
        existing = _client_cache.get(slot)
        if existing is not None:
            stored_token, cached = existing
            if stored_token == cred_token:
                # A concurrent winner built the same thing under the same credentials.
                return cached
            # A ROTATION. The slot is OVERWRITTEN rather than added to, which is the whole
            # reason the token lives in the value: the table stays bounded by the key space
            # and cannot grow with uptime. The retired client is dropped here and becomes
            # garbage - a boto3 client holds no resource needing a close until it is used.
            _client_cache[slot] = (cred_token, built)
            return built
        if len(_client_cache) >= _CLIENT_CACHE_MAX:
            if not _cache_overflow_logged:
                _cache_overflow_logged = True
                logger.warning(
                    "AWS client cache is full at %d entries; further distinct clients are "
                    "built per call, as they were before the cache existed. The key space "
                    "is service x region x config x kwargs - an unexpected number of "
                    "regions or Config profiles is the usual cause. Credential rotation is "
                    "NOT a cause: a rotation overwrites a slot rather than adding one.",
                    _CLIENT_CACHE_MAX,
                )
            return built
        _client_cache[slot] = (cred_token, built)
        return built


def _scoped_session(creds: AssumedCredentials) -> boto3.Session:
    """boto3 Session on the scoped credentials, re-used until they rotate."""
    global _session
    with _lock:
        if _session is not None and _session[0] == creds.access_key_id:
            return _session[1]
        sess = boto3.Session(
            aws_access_key_id=creds.access_key_id,
            aws_secret_access_key=creds.secret_access_key,
            aws_session_token=creds.session_token,
        )
        _session = (creds.access_key_id, sess)
        return sess


def _resolved_region(service: str, region: Optional[str]) -> str:
    """Tier-correct region for one client, with an omitted region made visible."""
    svc = (service or "").strip().lower()
    resolved = resolve_service_region(svc, region)
    if region is None and resolved == control_region():
        # Not an error - a single-region deployment is the common case - but it is also
        # exactly how a governed-fleet read ends up pointed at the control plane, and the
        # resolved value alone cannot tell those two apart.
        logger.debug(
            "No region given for %s; using the control-plane region %s. If this reads "
            "the governed fleet, pass a governed region explicitly.",
            svc, resolved,
        )
    return resolved


def client(
    service: str,
    region: Optional[str],
    *,
    config: Optional[Config] = None,
    **kwargs: Any,
) -> Any:
    """Build a boto3 client, under the scoped role when one is configured.

    Args:
        service: botocore service name, e.g. "bedrock-agentcore-control".
        region: required positionally, may be None. None is correct for a tier-3 pinned
            service and is logged for anything else - see the module docstring on why
            this is not an optional keyword.
        config: used verbatim when given, so a caller's measured retry profile survives -
            including its pool size, which stays at botocore's 10 for a caller-supplied
            config.
            Omit it for the default, which carries timeouts AND a connection-pool size
            derived from the handler ceiling. It said "the timeouts-only default" until
            2026-12-04, which stopped being true when the pool size was added; a caller
            reading that would reasonably expect to supply their own config to get pooling
            and would get the opposite.
        **kwargs: forwarded to the client constructor (endpoint_url, and so on).

    Raises:
        RoleAssumptionError: a role is configured and could not be assumed. There is
            deliberately no fallback to ambient credentials.

    Cached. One client per distinct (service, region, config, kwargs, credential set);
    see `_CLIENT_CACHE_MAX` and `_cache_key`. boto3 clients are documented as safe to use
    concurrently once built, so sharing one is the contract and not a shortcut.
    """
    creds = credentials()                       # may raise; must not be caught here
    resolved = _resolved_region(service, region)
    cfg = config if config is not None else default_config()
    epoch = credential_epoch_of(creds)
    key = _cache_key("client", service, resolved, cfg, kwargs, epoch)
    cached = _cache_get(key)
    if cached is not None:
        return cached

    if creds is None:
        # Ambient path: boto3's module-level default session, as the direct boto3.client
        # call this replaced used. Note what that does and does not buy, measured
        # 2026-12-03 - see `_ambient_generation`: a refreshable provider (SSO, assume-role,
        # instance or container role) rotates in place and a client built on it follows the
        # rotation, but a STATIC key pair is memoised on the session, so an `awssave` is
        # not picked up without `invalidate()` whether a client is cached or not.
        built = boto3.client(service, region_name=resolved, config=cfg, **kwargs)
    else:
        built = _scoped_session(creds).client(
            service, region_name=resolved, config=cfg, **kwargs
        )
    return _cache_put(key, built)


def resource(
    service: str,
    region: Optional[str],
    *,
    config: Optional[Config] = None,
    **kwargs: Any,
) -> Any:
    """Same contract as `client`, for the boto3 resource interface.

    Exists for the tier-1 case: AVA's own DynamoDB tables are reached through
    `boto3.resource("dynamodb", ...)`, so without this the control-plane tables could
    never run under the scoped role and the path would be complete only for tier 2.
    Callers pass `region_config.table_region(<KEY>)`, which this function does not and
    must not try to infer - a control-plane table picked by discovery is a split-brain
    write target.

    Cached on the same terms as `client`, under a key whose first component is "resource",
    so a client and a resource for one service are never confused for each other.

    THAT NEEDED CHECKING RATHER THAN ASSUMING, because boto3's guide says resource
    instances are not thread safe where it says clients ARE - and that text is not in the
    installed package, so it can be neither cited nor dismissed from source. What the
    source does settle: an AST walk finds 55 `resource(...)` sites in `src/`, ALL of them
    dynamodb, and every attribute taken off one is `.Table` - 16 directly and the rest via
    a stored handle, with ZERO non-`.Table` uses. So the ServiceResource is only ever used
    as a factory here. Probed 2026-12-03 at that shape: 1,200 concurrent `.Table()` calls
    across 24 threads on ONE shared resource gave 0 errors and 1,200 distinct Table
    objects, and the underlying client is a single shared object (which is the part boto3
    documents as safe).

    The hazard the guide is about is real and this does not reach it: it is concurrent
    `.load()` / `.reload()` / collection iteration on ONE resource INSTANCE, which mutates
    that instance's `meta.data`. `.Table()` returns a fresh instance per call, so each
    caller mutates only its own. A future call site that `.load()`s a shared handle would
    be outside what was verified here.
    """
    creds = credentials()
    resolved = _resolved_region(service, region)
    cfg = config if config is not None else default_config()
    epoch = credential_epoch_of(creds)
    key = _cache_key("resource", service, resolved, cfg, kwargs, epoch)
    cached = _cache_get(key)
    if cached is not None:
        return cached

    if creds is None:
        built = boto3.resource(service, region_name=resolved, config=cfg, **kwargs)
    else:
        built = _scoped_session(creds).resource(
            service, region_name=resolved, config=cfg, **kwargs
        )
    return _cache_put(key, built)


def status() -> dict:
    """Whether the scoped path is configured and healthy, for startup logs and probes.

    Never raises and never triggers an assumption: it reports what is already known, so
    calling it cannot itself be what breaks a request. `live=None` means "configured but
    not yet exercised", which is a third state and not a failure.
    """
    with _lock:
        if not is_scoped():
            return {
                "scoped": False,
                "live": None,
                "note": (
                    "No AVA_GOVERN_ROLE_ARN set, so AWS is read with the process's "
                    "ambient credentials. Under an AdministratorAccess identity no "
                    "permission gap can surface - see "
                    "infrastructure/iam/ava-govern-required-actions.md."
                ),
            }
        if _creds is not None:
            return {
                "scoped": True,
                "live": True,
                "role": mask_account_id(settings.AVA_GOVERN_ROLE_ARN),
                "expires_at": _creds.expires_at.isoformat(),
                "note": None,
            }
        if _failure is not None:
            return {
                "scoped": True,
                "live": False,
                "role": mask_account_id(settings.AVA_GOVERN_ROLE_ARN),
                "error_code": _failure[1].error_code,
                "note": str(_failure[1]),
            }
        return {
            "scoped": True,
            "live": None,
            "role": mask_account_id(settings.AVA_GOVERN_ROLE_ARN),
            "note": "Role configured; no AWS read has been attempted yet.",
        }
