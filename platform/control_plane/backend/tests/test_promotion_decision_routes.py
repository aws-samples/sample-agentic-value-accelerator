"""The promotion decision log and counterfactual, over HTTP.

WHY ROUTE-LEVEL TESTS AND NOT JUST MODEL TESTS. This repo has a recorded case where 25 model
tests passed against a route whose single line of glue referenced two names that had never
existed - the module imported, the app started, OpenAPI advertised the route as healthy, and
every call returned a 500. Only a route-level test could catch it, and there was none.

THREE THINGS DEFENDED HERE THAT THE MODEL TESTS CANNOT SEE:
  * ROUTE ORDERING. `/promotion-decisions` is a static path on a router that also declares
    `/{use_case_id}`. Declared in the wrong order, FastAPI binds the parameterised route
    first and the literal string "promotion-decisions" arrives as a use-case id.
  * THE HONESTY FIELDS SURVIVE TO THE WIRE. A report that drops `truncated` or
    `decisions_measured` on serialisation reads as a complete measured history.
  * A TYPO IN A CANDIDATE POLICY IS REFUSED. Silently ignoring an unknown verdict class
    scores as "a policy that changes nothing", which is indistinguishable from a correct
    answer about a policy that genuinely changes nothing.
"""

from __future__ import annotations

import json

import pytest
from botocore.exceptions import ClientError
from fastapi import FastAPI
from fastapi.testclient import TestClient

from api.routes import govern_use_case_portfolio as routes
from core import rbac, ttl_cache
from core.rbac import Role
from models.govern_use_case_lifecycle import LifecycleStage
from models.govern_use_case_promotion_policy import verdict_classes
from models.govern_use_case_promotion_record import (
    PK_PROMOTION_DECISION,
    record_from_decision,
)
from models.govern_use_case_promotion_policy import decide_promotion
from models.govern_use_case_gates import RequirementResult, RequirementVerdict

BASE = "/api/v1/govern/use-case-portfolio"
UC = "uc-0000000001"
STAGE = LifecycleStage.RISK_ASSESSED
PREDECESSOR = LifecycleStage.SUBMITTED


@pytest.fixture(autouse=True)
def _clean_cache():
    ttl_cache.clear_all()
    yield
    ttl_cache.clear_all()


def _unmet_results(stage: LifecycleStage):
    from models.govern_use_case_gates import GATE_REQUIREMENTS

    return [
        RequirementResult(
            id=spec.id,
            name=spec.name,
            verdict=RequirementVerdict.UNMET,
            source_check=spec.source_check,
            signal="synthetic:signal",
            reason="synthetic reason",
        )
        for spec in GATE_REQUIREMENTS[stage].requirements
    ]


def _stored(n: int = 1, uc: str = UC):
    """n stored rows, in the shape `read_promotion_decisions` rehydrates from."""
    items = []
    for _ in range(n):
        rec = record_from_decision(
            decide_promotion(PREDECESSOR, STAGE, _unmet_results(STAGE)), uc
        )
        payload = rec.model_dump(mode="json")
        items.append(
            {
                "pk": PK_PROMOTION_DECISION,
                "sk": f"{uc}#{payload['recorded_at']}#{rec.decision_id}",
                "data": json.dumps(payload),
            }
        )
    return items


class _FakeTable:
    def __init__(self, items=None, error_code=None):
        self.items = items if items is not None else []
        self.error_code = error_code
        self.last_kwargs = None

    def query(self, **kw):
        self.last_kwargs = kw
        if self.error_code:
            raise ClientError({"Error": {"Code": self.error_code, "Message": "x"}}, "Query")
        limit = kw.get("Limit")
        return {"Items": self.items[:limit] if limit else self.items}


def _client(monkeypatch, table, role: Role = Role.ADMIN) -> TestClient:
    monkeypatch.setattr(rbac, "_extract_role", lambda _request: role)
    svc = routes.get_lifecycle_service()
    monkeypatch.setattr(svc, "_table", table, raising=False)
    monkeypatch.setattr(svc, "table_name", "t", raising=False)
    monkeypatch.setattr(routes, "get_lifecycle_service", lambda: svc)
    app = FastAPI(title="t")
    app.include_router(routes.router, prefix="/api/v1")
    return TestClient(app)


# ───────────────────── the ordering trap ─────────────────────


def test_the_static_log_route_is_not_captured_by_the_use_case_id_route():
    """`/promotion-decisions` must NOT arrive as a use-case id.

    Declared after `/{use_case_id}`, FastAPI binds the parameterised route first and this
    returns the anchor-validation error instead of a log. The repo's own portfolio router
    already carries an explicit comment about this hazard on another route.
    """
    with pytest.MonkeyPatch.context() as mp:
        client = _client(mp, _FakeTable(items=_stored(1)))
        body = client.get(f"{BASE}/promotion-decisions").json()

    assert "detail" not in body, (
        f"the static route was captured by /{{use_case_id}}: {body.get('detail', '')[:120]}"
    )
    assert "decisions_measured" in body


def test_the_counterfactual_route_is_also_reachable():
    with pytest.MonkeyPatch.context() as mp:
        client = _client(mp, _FakeTable(items=_stored(1)))
        resp = client.post(f"{BASE}/promotion-counterfactual", json={})
    assert resp.status_code == 200, resp.text
    assert "would_refuse" in resp.json()


# ───────────────────── the log ─────────────────────


def test_a_read_that_SUCCEEDS_with_no_rows_is_a_finding_not_an_unknown():
    with pytest.MonkeyPatch.context() as mp:
        client = _client(mp, _FakeTable(items=[]))
        body = client.get(f"{BASE}/promotion-decisions").json()

    assert body["records"] == []
    assert body["decisions_measured"] is True, (
        "an empty-but-successful read was reported as unmeasured, which turns a FINDING "
        "(nothing has been evaluated) into an unanswered question"
    )
    assert body["live"] is True
    assert body["truncated"] is False, "a complete read must say so, not leave it unknown"


def test_a_FAILED_read_is_not_an_empty_log():
    with pytest.MonkeyPatch.context() as mp:
        client = _client(mp, _FakeTable(error_code="AccessDeniedException"))
        body = client.get(f"{BASE}/promotion-decisions").json()

    assert body["records"] == []
    assert body["decisions_measured"] is False, (
        "a failed read and an empty decision log were byte-identical on the wire - the "
        "defect this repo already shipped once on the enforcement audit trail"
    )
    assert body["live"] is False
    assert body["truncated"] is None, "truncation is UNKNOWN when nothing was read"
    assert "could not be read" in (body["note"] or "")


def test_a_CAPPED_read_says_so():
    """A count over a capped history is a FLOOR, and a reader must be able to tell."""
    with pytest.MonkeyPatch.context() as mp:
        client = _client(mp, _FakeTable(items=_stored(6)))
        body = client.get(f"{BASE}/promotion-decisions?limit=3").json()

    assert len(body["records"]) == 3
    assert body["truncated"] is True
    assert "FLOOR" in (body["note"] or ""), (
        "a capped read did not warn that counts derived from it are floors"
    )


def test_a_malformed_anchor_is_reported_without_a_lookup():
    with pytest.MonkeyPatch.context() as mp:
        client = _client(mp, _FakeTable(items=_stored(1)))
        body = client.get(f"{BASE}/not-an-anchor/promotion-decisions").json()

    assert body["decisions_measured"] is False
    assert body["source"] == "invalid-id"
    assert "not a use-case anchor" in (body["note"] or "")


def test_one_use_cases_history_is_a_begins_with_query_not_a_scan():
    table = _FakeTable(items=_stored(2))
    with pytest.MonkeyPatch.context() as mp:
        client = _client(mp, table)
        client.get(f"{BASE}/{UC}/promotion-decisions")

    assert "begins_with(sk, :sk)" in table.last_kwargs["KeyConditionExpression"], (
        "per-use-case history fell back to scanning the whole partition"
    )
    assert table.last_kwargs["ExpressionAttributeValues"][":sk"] == f"{UC}#"


def test_an_unparseable_stored_row_is_counted_not_dropped_silently():
    bad = {"pk": PK_PROMOTION_DECISION, "sk": f"{UC}#x#pd-bad", "data": "{not json"}
    with pytest.MonkeyPatch.context() as mp:
        client = _client(mp, _FakeTable(items=_stored(1) + [bad]))
        body = client.get(f"{BASE}/promotion-decisions").json()

    assert len(body["records"]) == 1
    assert "could not be parsed" in (body["note"] or ""), (
        "a row an operator believes is in the audit trail vanished without a count"
    )


# ───────────────────── the counterfactual ─────────────────────


def test_a_candidate_policy_is_scored_over_HTTP():
    deny_unmet = {vc: ("deny" if vc == "unmet" else "allow") for vc in verdict_classes()}
    with pytest.MonkeyPatch.context() as mp:
        client = _client(mp, _FakeTable(items=_stored(2)))
        body = client.post(
            f"{BASE}/promotion-counterfactual", json={"defaults": deny_unmet}
        ).json()

    assert body["in_scope"] == 2
    assert body["would_refuse"] == 2, (
        "a candidate denying `unmet` did not refuse two recorded unmet gates"
    )
    assert body["refusals_by_stage"] == {STAGE.value: 2}
    assert body["refusals_resting_on_unreadable_signals"] == 0, (
        "refusals on MEASURED unmet verdicts were blamed on unreadable signals"
    )


def test_omitting_the_candidate_replays_the_SHIPPED_policy():
    """Answers "what is the current policy doing?" - which today is: refusing nothing."""
    with pytest.MonkeyPatch.context() as mp:
        client = _client(mp, _FakeTable(items=_stored(2)))
        body = client.post(f"{BASE}/promotion-counterfactual", json={}).json()
    assert body["would_refuse"] == 0
    assert body["would_allow"] == 2


def test_the_report_CARRIES_the_logs_honesty_fields():
    """THE `replay_log` GUARANTEE. Bare records would make these default to optimistic."""
    with pytest.MonkeyPatch.context() as mp:
        client = _client(mp, _FakeTable(error_code="ThrottlingException"))
        body = client.post(f"{BASE}/promotion-counterfactual", json={}).json()

    assert body["decisions_measured"] is False, (
        "a counterfactual over an UNREADABLE history reported itself as measured - a "
        "statement about nothing, rendered as a measurement"
    )
    assert body["truncated"] is None
    assert body["considered"] == 0


def test_a_truncated_history_marks_the_report_truncated():
    with pytest.MonkeyPatch.context() as mp:
        client = _client(mp, _FakeTable(items=_stored(6)))
        body = client.post(f"{BASE}/promotion-counterfactual?limit=3", json={}).json()
    assert body["truncated"] is True, (
        "`would_refuse` over a capped history is a floor and the report did not say so"
    )


def test_an_unknown_verdict_class_is_REFUSED_not_ignored():
    """A silently-dropped typo scores as "a policy that changes nothing"."""
    with pytest.MonkeyPatch.context() as mp:
        client = _client(mp, _FakeTable(items=_stored(1)))
        resp = client.post(
            f"{BASE}/promotion-counterfactual", json={"defaults": {"unmett": "deny"}}
        )
    assert resp.status_code == 422, resp.text
    assert "not a verdict class" in resp.text


def test_an_unknown_disposition_is_refused():
    with pytest.MonkeyPatch.context() as mp:
        client = _client(mp, _FakeTable(items=_stored(1)))
        resp = client.post(
            f"{BASE}/promotion-counterfactual", json={"defaults": {"unmet": "refuse"}}
        )
    assert resp.status_code == 422
    assert "not a disposition" in resp.text


def test_an_unknown_stage_override_is_refused():
    with pytest.MonkeyPatch.context() as mp:
        client = _client(mp, _FakeTable(items=_stored(1)))
        resp = client.post(
            f"{BASE}/promotion-counterfactual",
            json={"stage_overrides": {"Risk Assesed": {"unmet": "deny"}}},
        )
    assert resp.status_code == 422
    assert "not a lifecycle stage" in resp.text


def test_a_stage_override_is_applied_per_stage():
    with pytest.MonkeyPatch.context() as mp:
        client = _client(mp, _FakeTable(items=_stored(2)))
        hit = client.post(
            f"{BASE}/promotion-counterfactual",
            json={"stage_overrides": {STAGE.value: {"unmet": "deny"}}},
        ).json()
        miss = client.post(
            f"{BASE}/promotion-counterfactual",
            json={"stage_overrides": {LifecycleStage.APPROVED.value: {"unmet": "deny"}}},
        ).json()

    assert hit["would_refuse"] == 2
    assert miss["would_refuse"] == 0, (
        "an override on a DIFFERENT stage changed this stage's outcome, so the per-stage "
        "granularity the operator chose is not actually per-stage"
    )


def test_the_counterfactual_WRITES_NOTHING():
    """A POST that is a pure computation. The body is structured input, not a mutation."""
    table = _FakeTable(items=_stored(2))
    calls = []
    table.put_item = lambda **kw: calls.append(kw)  # type: ignore[attr-defined]
    with pytest.MonkeyPatch.context() as mp:
        client = _client(mp, table)
        client.post(f"{BASE}/promotion-counterfactual", json={})
    assert calls == [], "the counterfactual wrote to the table"


def test_the_counterfactual_needs_OPERATOR_not_viewer():
    """It enumerates governance history per use case - a wider read than a viewer aggregate."""
    with pytest.MonkeyPatch.context() as mp:
        client = _client(mp, _FakeTable(items=_stored(1)), role=Role.VIEWER)
        resp = client.post(f"{BASE}/promotion-counterfactual", json={})
    assert resp.status_code in (401, 403), (
        f"a VIEWER reached the counterfactual (got {resp.status_code})"
    )
