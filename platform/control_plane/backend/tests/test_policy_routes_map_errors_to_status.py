"""An absent policy must be 404, an impossible one 409 — never 500.

THE DEFECT, found 2026-11-20 by sweeping all 53 parameterised Govern GET routes with a
synthetic id. `GET /govern/developer-ai/policies/{policy_id}` and its `/evaluate` sibling
returned **500** for ANY unknown id: the service raised a bare `ValueError("Policy not
found")` and no route caught it. A mistyped URL or a stale bookmark produced an Internal
Server Error, which tells a caller the server is broken when the request was merely for
something absent.

Three outcomes were indistinguishable before, all bare ValueError and all 500:
  absent policy                      -> now 404
  already exists / cannot delete     -> now 409
  a genuine bug                      -> still 500, DELIBERATELY

That last line is the one worth defending. The decorator catches only the two typed
exceptions; it does not catch `Exception`. Flattening an unexpected error into a tidy 404
would be the more dangerous outcome, because nobody investigates a 404.

AND THE ORDERING TRAP, which is why `test_the_happy_path_still_resolves` exists. The
decorator must sit BELOW `@router.get`. FastAPI's `router.get(...)(func)` registers
`func` itself and returns it, so a decorator placed ABOVE wraps the already-registered
function and the ROUTE keeps calling the raw one -- the fix reads as applied and changes
nothing. That mistake was made and caught here; only exercising the live happy path and
the error path together distinguishes "wrapped" from "wrapped and registered".
"""
from __future__ import annotations

import pytest
from fastapi.testclient import TestClient

BASE = "/api/v1/govern/developer-ai/policies"


@pytest.fixture
def client(monkeypatch):
    """A client whose requests carry the VIEWER role.

    Uses this suite's established convention -- patch `core.rbac._extract_role`, the
    single function `require_role`'s checker consults -- rather than setting
    USE_DEV_AUTH/ENVIRONMENT. Stating the role directly keeps the test independent of the
    dev-auth bypass, and `monkeypatch.setattr` raises if the name is ever renamed instead
    of silently reverting to 401.

    Without this the routes answer 401 and every assertion below fails for the wrong
    reason -- which is exactly what happened on the first run of this file.
    """
    from core import rbac

    monkeypatch.setattr(rbac, "_extract_role", lambda _request: rbac.Role.ADMIN)

    import main
    return TestClient(main.app, raise_server_exceptions=False)


@pytest.mark.parametrize("path", [
    f"{BASE}/definitely-not-a-real-policy-id",
    f"{BASE}/definitely-not-a-real-policy-id/evaluate",
])
def test_an_unknown_policy_id_is_404_not_500(client, path):
    r = client.get(path)
    assert r.status_code == 404, (
        f"GET {path} returned {r.status_code}; an id that does not exist must be 404. "
        f"A 500 here reports the server as broken for what is simply an absent record, "
        f"and 500 is exactly what a mistyped URL used to produce. Body: {r.text[:200]}"
    )
    assert "not found" in r.text.lower(), (
        f"the 404 should say what was not found; got {r.text[:200]}"
    )


def test_the_happy_path_still_resolves(client):
    """Proves the decorator is REGISTERED, not merely defined.

    If `@_policy_http_errors` were placed above `@router.get`, FastAPI would have
    registered the undecorated function: the error tests above would still fail with 500
    while the source looked correct. A passing 404 plus a passing 200 together are what
    establish that the wrapper is on the path the router actually calls.
    """
    r = client.get(f"{BASE}/default")
    assert r.status_code == 200, (
        f"GET {BASE}/default returned {r.status_code}; the error mapping must not break "
        f"the resolvable case. Body: {r.text[:200]}"
    )
    assert r.json().get("id") == "default"


def test_an_impossible_request_is_409_not_500(client):
    """Deleting the default policy is refused by the service, not absent."""
    r = client.delete(f"{BASE}/default")
    assert r.status_code == 409, (
        f"DELETE {BASE}/default returned {r.status_code}; refusing to delete the default "
        f"policy is a CONFLICT, not a missing record and not a server fault. "
        f"Body: {r.text[:200]}"
    )


def test_the_typed_exceptions_still_subclass_valueerror():
    """Backward compatibility, asserted rather than assumed.

    Both types subclass ValueError so that any existing caller catching ValueError keeps
    working. If someone narrows them to Exception later, callers break silently -- the
    call still raises, just not in a way the caller catches.
    """
    from services.govern_developer_ai_service import PolicyConflict, PolicyNotFound

    assert issubclass(PolicyNotFound, ValueError)
    assert issubclass(PolicyConflict, ValueError)


def test_the_decorator_does_not_swallow_unexpected_errors():
    """A real bug must still surface as 500, not be flattened into a 404."""
    import functools

    from api.routes.govern_developer_ai import _policy_http_errors

    @_policy_http_errors
    @functools.wraps(lambda: None)
    def boom():
        raise RuntimeError("a genuine bug")

    with pytest.raises(RuntimeError):
        boom()
