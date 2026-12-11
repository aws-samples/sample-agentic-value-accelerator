"""`POST /govern/cost/controls` over HTTP. It could not execute at all.

THE DEFECT, AND WHY 25 PASSING TESTS SAID NOTHING ABOUT IT
----------------------------------------------------------
The handler body was `_svc_for(_primary_region()).plan_cost_controls(...)`. NEITHER name
has ever existed in `api/routes/govern_cost.py` - the body was copied from one of the
multi-region routers into this ACCOUNT_PINNED one, which builds a single lazily-cached
service from the pinned Cost Explorer region. Python resolves a module global at CALL
time, so:

  * the module imported cleanly,
  * the app started,
  * OpenAPI advertised the route as healthy,
  * and every ADMIN call returned a 500 `NameError`.

`tests/test_cost_controls.py` reported 25 passed against it, because it imports only
`core.cost_controls` and asserts the PURE spec builders. Those were always correct. The
mutation was already in the tree: the route's one line of glue. A route-level test is the
only thing that could have caught it, and there was none - this file is it.

WHAT IS FAKED, AND WHAT IS NOT
------------------------------
The real `GovernCostService.plan_cost_controls` runs, including the real
`core.cost_controls` spec builders. Only the boto3 seam is replaced, via
`core.aws_clients.client`, and the fake records every call so "nothing was written" is
read off a call list rather than inferred from a 200. A dry run must perform exactly the
two READS needed to diff (`describe_budgets`, `get_anomaly_monitors`) plus the
`get_caller_identity` the first one needs, and NO `create_budget` /
`create_anomaly_monitor`.
"""

from __future__ import annotations

import pytest
from botocore.exceptions import ClientError
from fastapi import FastAPI
from fastapi.testclient import TestClient

from api.routes import govern_cost as routes
from core import rbac, ttl_cache
from core.rbac import Role

CONTROLS = "/api/v1/govern/cost/controls"
ACCOUNT = "123456789012"


@pytest.fixture(autouse=True)
def _clean_cache():
    ttl_cache.clear_all()
    yield
    ttl_cache.clear_all()


class _RecordedAws:
    """Records every boto3 call so a no-write assertion reads a list, not a status code."""

    def __init__(self, budgets=None, monitors=None, fail=None):
        self.calls: list[tuple[str, str]] = []
        self._budgets = budgets if budgets is not None else []
        self._monitors = monitors if monitors is not None else []
        self._fail = fail or set()

    def client(self, service, *_a, **_k):
        return _ServiceStub(self, service)


class _ServiceStub:
    def __init__(self, parent: _RecordedAws, service: str):
        self._p = parent
        self._s = service

    def _record(self, op):
        self._p.calls.append((self._s, op))
        if op in self._p._fail:
            raise ClientError(
                {"Error": {"Code": "AccessDeniedException", "Message": f"denied {op}"}}, op
            )

    def get_caller_identity(self, **_k):
        self._record("get_caller_identity")
        return {"Account": ACCOUNT}

    def describe_budgets(self, **_k):
        self._record("describe_budgets")
        return {"Budgets": [{"BudgetName": n} for n in self._p._budgets]}

    def get_anomaly_monitors(self, **_k):
        self._record("get_anomaly_monitors")
        return {"AnomalyMonitors": [{"MonitorName": n} for n in self._p._monitors]}

    def create_budget(self, **_k):
        self._record("create_budget")
        return {}

    def create_anomaly_monitor(self, **_k):
        self._record("create_anomaly_monitor")
        return {"MonitorArn": "arn:aws:ce::123456789012:anomalymonitor/x"}


def _client(monkeypatch, role: Role = Role.ADMIN, aws: _RecordedAws | None = None) -> TestClient:
    """A TestClient over the real router, with the role pinned below the auth layer."""
    monkeypatch.setattr(rbac, "_extract_role", lambda _request: role)
    recorded = aws if aws is not None else _RecordedAws()
    # Patched in BOTH namespaces: the service module imported `aws_clients` and calls
    # `aws_clients.client`, so patching the attribute on the module object is what the
    # service sees.
    monkeypatch.setattr("core.aws_clients.client", recorded.client)
    # The route caches its service in `aws_clients.process_cached`, which would otherwise
    # hand back a service built by another test in the same process.
    monkeypatch.setattr("core.aws_clients.process_cached", lambda _k, build: build())
    app = FastAPI(title="t")
    app.include_router(routes.router, prefix="/api/v1")
    # raise_server_exceptions default (True): the NameError this file exists for must
    # surface as a test error, not as a 500 an assertion could mistake for a refusal.
    return TestClient(app)


# ───────────────────── the handler can execute at all ─────────────────────


def test_the_handler_resolves_its_service(monkeypatch):
    """THE GATE FOR THE DEFECT. `_svc_for` / `_primary_region` do not exist in this module.

    Named explicitly rather than only asserting a 200, so a future copy-paste of another
    router's body is caught by the reason as well as the symptom.
    """
    assert not hasattr(routes, "_svc_for")
    assert not hasattr(routes, "_primary_region")
    aws = _RecordedAws()
    c = _client(monkeypatch, aws=aws)

    r = c.post(CONTROLS, params={"apply": False})

    assert r.status_code == 200, r.text


def test_dry_run_is_the_default_and_writes_nothing(monkeypatch):
    """`apply` omitted entirely — the shape a forgetful caller actually sends."""
    aws = _RecordedAws()
    c = _client(monkeypatch, aws=aws)

    body = c.post(CONTROLS).json()

    assert body["dry_run"] is True
    assert body["applied"] == []
    ops = {op for _svc, op in aws.calls}
    assert "describe_budgets" in ops, "the diff read must still happen on a dry run"
    assert "get_anomaly_monitors" in ops
    assert "create_budget" not in ops
    assert "create_anomaly_monitor" not in ops


def test_no_limit_skips_the_budget_with_its_reason(monkeypatch):
    """`limit_usd` has NO default on either side, and the skip reason is the answer."""
    c = _client(monkeypatch)

    body = c.post(CONTROLS, params={"apply": False}).json()

    assert body["to_create"] == []
    assert any("no limit supplied" in s for s in body["skipped"])
    assert any("limit_usd" in s for s in body["skipped"])


def test_a_limit_plans_the_budget_but_still_creates_nothing(monkeypatch):
    aws = _RecordedAws()
    c = _client(monkeypatch, aws=aws)

    body = c.post(
        CONTROLS,
        params={"apply": False, "limit_usd": 8000, "subscriber_email": "finops@example.com"},
    ).json()

    assert body["dry_run"] is True
    assert len(body["to_create"]) == 1, body["to_create"]
    assert body["applied"] == []
    assert "create_budget" not in {op for _s, op in aws.calls}
    # Every spec carries its own enforcement string, and the UI renders it verbatim.
    assert body["specs"] and all(s["enforcement"] for s in body["specs"])
    assert body["specs"][0]["limit_usd"] == 8000.0
    assert any("DRY RUN" in (body["note"] or "") for _ in [0])


def test_the_service_scoped_anomaly_monitor_is_reported_impossible(monkeypatch):
    """AWS rejects a CUSTOM monitor naming a SERVICE dimension, so the spec is always None.

    Pinned here because the route's own docstring and the README both described this
    endpoint as planning "an AI-spend budget and anomaly monitor", i.e. two controls.
    """
    c = _client(monkeypatch)
    body = c.post(CONTROLS, params={"apply": False, "limit_usd": 100}).json()

    assert all("anomaly" not in n.lower() for n in body["to_create"])
    assert any("Dimension" in s or "monitor" in s.lower() for s in body["skipped"])


def test_a_failed_existing_read_is_not_live_and_blocks_an_apply(monkeypatch):
    """`live=False` means the plan was diffed against an incomplete set."""
    aws = _RecordedAws(fail={"describe_budgets"})
    c = _client(monkeypatch, aws=aws)

    body = c.post(
        CONTROLS,
        params={"apply": True, "limit_usd": 500, "subscriber_email": "a@example.com"},
    ).json()

    assert body["live"] is False
    assert body["applied"] == []
    assert "create_budget" not in {op for _s, op in aws.calls}
    assert "Nothing was applied" in (body["note"] or "")


def test_an_existing_ava_budget_is_not_duplicated(monkeypatch):
    """The diff read is what makes apply idempotent; this pins that it is consulted."""
    # Plan once with no existing controls to learn the name the planner would use.
    c0 = _client(monkeypatch)
    planned = c0.post(CONTROLS, params={"apply": False, "limit_usd": 100}).json()["to_create"]
    assert len(planned) == 1
    name = planned[0]

    ttl_cache.clear_all()
    aws = _RecordedAws(budgets=[name])
    c = _client(monkeypatch, aws=aws)
    body = c.post(CONTROLS, params={"apply": False, "limit_usd": 100}).json()

    assert body["to_create"] == []
    assert body["existing"] == [name]


def test_foreign_controls_are_reported_and_never_touched(monkeypatch):
    aws = _RecordedAws(budgets=["Demo-Monthly-Cost-Budget"], monitors=["Default-Services-Monitor"])
    c = _client(monkeypatch, aws=aws)

    body = c.post(CONTROLS, params={"apply": False, "limit_usd": 100}).json()

    assert sorted(body["foreign"]) == ["Default-Services-Monitor", "Demo-Monthly-Cost-Budget"]
    ops = {op for _s, op in aws.calls}
    assert "create_budget" not in ops and "create_anomaly_monitor" not in ops


def test_per_agent_budget_is_reported_impossible_with_the_reason(monkeypatch):
    """A budget filtered on `agent` would match nothing and render an unattributable
    agent as one comfortably under budget — a false pass, worse than a missing one."""
    c = _client(monkeypatch)
    body = c.post(CONTROLS, params={"apply": False, "limit_usd": 100}).json()

    assert body["per_agent_budget_possible"] is False
    assert body["per_agent_budget_reason"]


# ───────────────────── RBAC ─────────────────────


def test_viewer_is_refused(monkeypatch):
    aws = _RecordedAws()
    c = _client(monkeypatch, role=Role.VIEWER, aws=aws)

    r = c.post(CONTROLS, params={"apply": True, "limit_usd": 100})

    assert r.status_code == 403
    assert aws.calls == [], "a refused request must not reach AWS at all"
