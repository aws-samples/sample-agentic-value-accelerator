"""Tests for the two doors on the development auth bypass.

`get_current_user_dev` ignores the credential it is handed and returns an admin
unconditionally, so `USE_DEV_AUTH` is not a convenience flag - it is the whole
authentication decision. A working bypass is indistinguishable from working auth
from the outside, which is why this needs tests rather than review: every path
returns the answer a reader wants to see.

The bypass requires BOTH an explicit `USE_DEV_AUTH` (or `DEBUG`) AND a dev
`ENVIRONMENT`. Either alone is insufficient.

**`USE_DEV_AUTH`'s default changed from True to False on 2026-10-28.** The old
default was the actual defect: the failure mode was not "someone switched auth
off" but "nobody switched it on". Under it, an anonymous POST to
`/govern/agent-killswitch/{id}/arm` satisfied `require_role(Role.ADMIN)` and could
attach a real IAM Deny to a live agent's execution role. Any comment or doc still
saying the default is True is stale - the gate below is the current statement.
"""

from __future__ import annotations

import pytest

from core.config import Settings

# Every variable that feeds the gate. Cleared before each case so a real .env or a
# shell export in the developer's environment cannot decide the outcome - which
# would make these tests pass or fail for reasons unrelated to the code.
_GATE_VARS = ("ENVIRONMENT", "USE_DEV_AUTH", "DEBUG")


@pytest.fixture
def clean_env(monkeypatch):
    for var in _GATE_VARS:
        monkeypatch.delenv(var, raising=False)
    return monkeypatch


@pytest.mark.parametrize("environment", ["development", "dev", "local", "test"])
def test_bypass_is_permitted_in_development_environments(clean_env, environment):
    """The deployments that rely on this must keep working.

    docker-compose.yaml sets USE_DEV_AUTH=true and no ENVIRONMENT (so it inherits
    the "development" default); environments/dev/main.tf sets it with "dev".
    """
    settings = Settings(ENVIRONMENT=environment, USE_DEV_AUTH=True)
    assert settings.USE_DEV_AUTH is True


def test_compose_configuration_still_bypasses(clean_env):
    """The exact shape of docker-compose.yaml:122 - USE_DEV_AUTH set, ENVIRONMENT not."""
    settings = Settings(USE_DEV_AUTH=True)
    assert settings.ENVIRONMENT == "development"
    assert settings.USE_DEV_AUTH is True


@pytest.mark.parametrize("environment", ["production", "prod", "staging", "gamma"])
def test_bypass_is_refused_outside_development(clean_env, environment):
    settings = Settings(ENVIRONMENT=environment, USE_DEV_AUTH=True)
    assert settings.USE_DEV_AUTH is False


def test_nobody_setting_anything_in_production_is_refused(clean_env):
    """The case that actually ships.

    Previously this was defended only by the ENVIRONMENT door: USE_DEV_AUTH's
    default was True, so a deployment that never mentioned the variable relied
    entirely on someone having set ENVIRONMENT correctly. Now both doors are shut.
    """
    settings = Settings(ENVIRONMENT="production")
    assert settings.USE_DEV_AUTH is False


def test_a_deployment_that_configures_NOTHING_fails_closed(clean_env):
    """THE GATE. No ENVIRONMENT, no USE_DEV_AUTH, no DEBUG - the forgotten deployment.

    This is the case the old default got wrong, and it is the one no reader catches,
    because `ENVIRONMENT` defaults to "development" and so the ENVIRONMENT door is
    WIDE OPEN here. The only thing standing between a fresh deployment and an
    unauthenticated admin API is USE_DEV_AUTH's default.

    Mutate `USE_DEV_AUTH: bool = Field(default=False)` back to `default=True` in
    core/config.py and this test must go red. If it does not, the gate is decoration:
    every other case in this file passes under either default.
    """
    settings = Settings()
    assert settings.ENVIRONMENT == "development", (
        "precondition: the ENVIRONMENT door is open by default, which is exactly why "
        "the USE_DEV_AUTH default has to carry the weight"
    )
    assert settings.USE_DEV_AUTH is False, (
        "a deployment that configures nothing must NOT bypass authentication"
    )


def test_an_explicit_opt_in_still_works(clean_env):
    """Positive control.

    Without this, flipping the default to False and then breaking the bypass
    entirely would still pass the gate above - and local development, demo-check.sh
    and the dev stamp all depend on the bypass being reachable when asked for.
    """
    settings = Settings(USE_DEV_AUTH=True)
    assert settings.USE_DEV_AUTH is True


def test_debug_alone_does_not_bypass_auth_in_production(clean_env):
    """DEBUG was the second door.

    core/auth.py switched on `USE_DEV_AUTH or DEBUG`, so DEBUG=true replaced every
    route's auth dependency even with USE_DEV_AUTH explicitly false.
    """
    settings = Settings(ENVIRONMENT="production", USE_DEV_AUTH=False, DEBUG=True)
    assert settings.USE_DEV_AUTH is False


def test_debug_still_bypasses_in_development(clean_env):
    """Folding DEBUG in must not silently remove the behaviour it used to have."""
    settings = Settings(ENVIRONMENT="development", USE_DEV_AUTH=False, DEBUG=True)
    assert settings.USE_DEV_AUTH is True


@pytest.mark.parametrize("environment", ["PRODUCTION", "Production", "  production  "])
def test_the_gate_is_case_and_whitespace_insensitive(clean_env, environment):
    """An env var set to "Production" must not read as an unrecognised value that
    happens to fail open somewhere else later."""
    settings = Settings(ENVIRONMENT=environment, USE_DEV_AUTH=True)
    assert settings.USE_DEV_AUTH is False


@pytest.mark.parametrize("environment", ["", "banana", "dev-2", "development-eu"])
def test_an_unrecognised_environment_fails_closed(clean_env, environment):
    """Including the empty string, and including values that merely LOOK dev-ish.

    "dev-2" and "development-eu" are the tempting near-misses: a substring or
    prefix match would admit them, and a stamp named that way would be silently
    unauthenticated.
    """
    settings = Settings(ENVIRONMENT=environment, USE_DEV_AUTH=True)
    assert settings.USE_DEV_AUTH is False


def test_auth_module_reads_only_the_resolved_flag():
    """core/auth.py must not re-add `or settings.DEBUG`.

    Reading DEBUG again at the import site would reopen the door the gate closes,
    and it would do so invisibly, because config would still report the correct
    resolved value.
    """
    from pathlib import Path

    source = Path(__file__).resolve().parents[1] / "src" / "core" / "auth.py"
    text = source.read_text(encoding="utf-8")
    # Strip comments so the explanatory note mentioning DEBUG does not fail this.
    code = "\n".join(line.split("#", 1)[0] for line in text.splitlines())
    assert "settings.DEBUG" not in code
    assert "settings.USE_DEV_AUTH" in code


# ---------------------------------------------------------------------------
# The behavioural half. The settings gate above proves the FLAG is closed; these
# prove the REQUEST PATH acts on it. They are separate on purpose: the flag being
# False means nothing if _extract_role reaches its dev branch anyway, and the two
# failures look identical from outside.
# ---------------------------------------------------------------------------


class _FakeRequest:
    """Minimal stand-in for starlette's Request - rbac only reads `.headers`."""

    def __init__(self, headers: dict | None = None):
        self.headers = headers or {}


def _extract(headers=None):
    from core import rbac

    return rbac._extract_role(_FakeRequest(headers))


def test_an_anonymous_request_is_not_admin_when_the_bypass_is_off(clean_env, monkeypatch):
    """THE VULNERABILITY, asserted directly.

    `_extract_role` substitutes a default `x-user-email` of "admin@example.com"
    when the header is absent and returns ADMIN *before* the Authorization header
    is examined (core/rbac.py:311-322). With the bypass off that branch must not be
    reached, and an unauthenticated caller must be refused - not silently promoted.

    Mutate `if dev_auth_allowed:` at core/rbac.py:310 to `if True:` and this must go
    red. The settings tests above cannot catch that mutation at all.
    """
    from fastapi import HTTPException

    from core import rbac

    monkeypatch.setattr(rbac, "_is_dev_auth_allowed", lambda: False)
    with pytest.raises(HTTPException) as exc:
        _extract()
    assert exc.value.status_code == 401


def test_a_forged_user_email_header_is_not_admin_when_the_bypass_is_off(clean_env, monkeypatch):
    """x-user-email is caller-supplied and therefore spoofable.

    With the bypass off it must carry no authority whatsoever.
    """
    from fastapi import HTTPException

    from core import rbac

    monkeypatch.setattr(rbac, "_is_dev_auth_allowed", lambda: False)
    with pytest.raises(HTTPException) as exc:
        _extract({"x-user-email": "admin@example.com"})
    assert exc.value.status_code == 401


def test_the_dev_bypass_still_grants_admin_when_explicitly_enabled(clean_env, monkeypatch):
    """Positive control for the two tests above.

    Without it, rbac refusing EVERYTHING would pass them both - and local dev,
    demo-check.sh and the dev stamp all require the bypass to work when asked for.
    """
    from core import rbac
    from core.rbac import Role

    monkeypatch.setattr(rbac, "_is_dev_auth_allowed", lambda: True)
    assert _extract() is Role.ADMIN
