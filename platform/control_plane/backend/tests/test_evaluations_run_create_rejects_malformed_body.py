"""POST /evaluations/runs refuses a malformed body with 422, over HTTP.

WHY THIS EXISTS WHEN `test_evaluation_use_case_scope.py` ALREADY TESTS THE ANCHOR.
That file's `test_the_route_refuses_a_malformed_anchor_before_creating_a_run` asserts
`pytest.raises(ValidationError)` around `RunCreateRequest(...)` and nothing more. Its
docstring then says "the 422 happens at the payload boundary" - which is an INFERENCE from
the model raising, not a measurement of any status code. The two are genuinely different
claims: a pydantic `ValidationError` becomes a 422 only when it is raised while FastAPI is
parsing a REQUEST BODY. The same exception raised anywhere else in a handler's call stack -
from a dependency, from a model constructed inside the handler, from a response model -
leaves `ExceptionMiddleware` with no registered handler and comes out as a 500. That is not
hypothetical in this repo: `test_deployment_scope_link.py` has a dedicated test
(`test_foundry_request_models_validate_the_anchor_themselves`) whose whole reason to exist
is that a `DeploymentCreate` built INSIDE a handler surfaced its ValidationError as a 500,
and the fix was to make the request body reject it first. So "the model raises" and "the
endpoint answers 422" need separate evidence, and only the second one is what a client sees.

THE ASSERTIONS ARE ON THE SHAPE OF `detail`, NOT ONLY ON THE NUMBER 422, and that is the
load-bearing part of this file. `start_run` raises `HTTPException(status_code=422, ...)`
itself at four places (no suite, no enabled evaluators, no runtime and no canned
responses). A test that asserted only `res.status_code == 422` would therefore pass with
the body validation deleted entirely - the request would sail through the boundary and the
handler would refuse it a few lines later for an unrelated reason, with the same status
code. The two are distinguishable: FastAPI's `RequestValidationError` handler emits
`detail` as a LIST of error objects carrying `loc`, while an `HTTPException` emits a
STRING. Every positive assertion here checks the list form AND the `loc` naming the
offending field, and `test_the_routes_own_422_is_a_string_detail_not_a_list` pins the
discriminator itself in the opposite direction so it cannot rot into something that matches
both.

HERMETIC BY CONSTRUCTION, three ways, because this route's happy path invokes Bedrock:
  * the store is a fake, so no DynamoDB table handle is ever built. The patch target is
    `route.get_store`, the name the handler ACTUALLY calls - not a guessed `_table` /
    `_ddb` accessor, which would be a no-op that reads as a precaution and would let
    `conftest.py`'s `_DynamoDBWriteBlocked` be the thing that notices.
  * `route._deployed_apps` is patched, which also keeps its 15s inventory cache out of the
    test.
  * `route.threading.Thread` is replaced with a no-op, following
    `test_evaluation_use_case_scope.py::_patch_route`. The worker thread is what calls
    `evaluate_cases` -> Bedrock, and the accepted-body tests below deliberately reach the
    point where it would start.

The router is mounted on a bare FastAPI app, matching `test_evaluations_empty_collections.py`.
In the real app it is mounted at `settings.API_PREFIX` (`main.py:385`), so the production
path is `/api/v1/evaluations/runs`; the prefix is not what is under test here. The bare app
is also FAITHFUL for this particular subject: `main.py` registers exactly one exception
handler, for `Exception`, which Starlette routes to `ServerErrorMiddleware` and which
therefore cannot and does not displace FastAPI's default `RequestValidationError` -> 422
handler. RBAC is satisfied by patching `core.rbac._extract_role` (the function
`require_role` calls through `to_thread.run_sync`), so the test does not depend on
USE_DEV_AUTH or ENVIRONMENT - and a role failure would be a 403, never a 422, so it cannot
be mistaken for the behaviour under test.

MUTATIONS PROVEN RED - run 2026-11-29 against this file's 23 tests, baseline
`23 passed, PYTEST_EXIT=0`. Three run, three killed, each summary line parsed rather than
taken from an exit code:

  * `models/evaluations.py` `RunCreateRequest.scope_use_case_id: ScopeUseCaseId` ->
    `Optional[str]` (the anchor coercion deleted): `12 failed, 11 passed`, PYTEST_EXIT=1.
    Note which 11 SURVIVED, because it is the reason the non-string cases are not the whole
    test: a plain `Optional[str]` still refuses `123` with `string_type`, so only the
    string-shaped malformed tokens and the normalisation cases catch this.
  * `RunCreateRequest.deployment_id: str` -> `str = ""` (the required field made optional):
    `1 failed, 22 passed`, PYTEST_EXIT=1, failing exactly
    `test_an_empty_body_is_422_naming_the_missing_field`.
  * `api/routes/evaluations.py` sparse spread -> unconditional
    `"scope_use_case_id": req.scope_use_case_id`: `3 failed, 20 passed`, PYTEST_EXIT=1,
    failing all three `test_an_omitted_or_blank_anchor_is_accepted_and_stores_no_key`
    cases - i.e. the negative controls are load-bearing rather than decorative.
"""

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

import api.routes.evaluations as route
import core.rbac as rbac

VALID_UC = "uc-a1b2c3d4e5"

# Tokens that are NOT a scope anchor but travel beside it in the same flow: the Foundry
# slug, the template id built from it, a business-case id, an id one hex short, an id one
# hex long, a non-hex character in the hex run, and the stored primary-key form. Copied
# from `tests/test_deployment_scope_link.py::NOT_AN_ANCHOR` on purpose - the same tokens
# must be refused by every surface that accepts an anchor, and a surface-local list is how
# two boundaries end up disagreeing about what a valid id is.
NOT_AN_ANCHOR = [
    "kyc_banking",
    "foundry-kyc_banking",
    "uc-a1b2c3d4e",
    "uc-a1b2c3d4e5f",
    "uc-a1b2c3d4g5",
    "uc-",
    "USECASE#uc-a1b2c3d4e5",
    "bc-a1b2c3d4e5",
]


class _Store:
    """The slice of EvaluationStore that `start_run` touches, in memory."""

    def __init__(self, suites=None):
        self._suites = list(suites or [])
        self.saved: list = []

    def suites_for_deployment(self, deployment_id):
        return [s for s in self._suites if s.get("target_deployment_id") == deployment_id]

    def get_suite(self, suite_id):
        return next((s for s in self._suites if s.get("id") == suite_id), None)

    def runs_for_deployment(self, deployment_id):
        return [r for r in self.saved if r.get("deploymentId") == deployment_id]

    def save_run(self, run):
        self.saved.append(dict(run))


def _suite():
    """A suite whose cases carry canned `agentResponse` values.

    That is what lets the route accept a deployment with no runtime ARN, so the
    accepted-body tests get all the way to the run record without needing an invoker.
    """
    return {
        "id": "suite-1", "name": "KYC suite", "target_deployment_id": "dep-1",
        "createdAt": "2026-11-01T00:00:00Z",
        "evaluators": [{"id": "toxicity-bias", "threshold": 98, "enabled": True}],
        "cases": [{"id": "c1", "input": "i", "expectedBehavior": "e", "agentResponse": "a"}],
    }


@pytest.fixture
def client(monkeypatch):
    """Returns (TestClient, store). The store is empty of runs and holds one usable suite."""
    monkeypatch.setattr(rbac, "_extract_role", lambda request: rbac.Role.ADMIN)

    store = _Store(suites=[_suite()])
    monkeypatch.setattr(route, "get_store", lambda: store)
    monkeypatch.setattr(route, "_deployed_apps", lambda: [
        {"deploymentId": "dep-1", "name": "KYC Agent", "runtimeArn": "", "isWebApp": False,
         "guardrailId": "", "guardrailVersion": "DRAFT"},
    ])

    class _NoThread:
        def __init__(self, *a, **k):
            pass

        def start(self):
            return None

    monkeypatch.setattr(route.threading, "Thread", _NoThread)

    app = FastAPI()
    app.include_router(route.router)
    return TestClient(app), store


def _body_errors(res):
    """The boundary's error list, asserted to BE one.

    A string `detail` here means the request body was ACCEPTED and the handler refused the
    request for its own reasons - a different defect wearing the same status code.
    """
    assert res.status_code == 422, res.text
    detail = res.json()["detail"]
    assert isinstance(detail, list), (
        "422 came from the handler, not from body validation: FastAPI's "
        f"RequestValidationError handler emits a list of errors, got {detail!r}"
    )
    return detail


def _locs(res):
    return [tuple(e["loc"]) for e in _body_errors(res)]


# --- the required field ----------------------------------------------------

def test_an_empty_body_is_422_naming_the_missing_field(client):
    c, store = client

    res = c.post("/evaluations/runs", json={})

    assert ("body", "deployment_id") in _locs(res)
    assert [e["type"] for e in _body_errors(res)] == ["missing"]
    assert store.saved == [], "nothing may be persisted by a refused request"


def test_a_body_that_is_not_an_object_is_422(client):
    """A JSON array where an object is required. `loc` is the body itself, with no field."""
    c, store = client

    res = c.post("/evaluations/runs", json=["dep-1"])

    assert ("body",) in _locs(res)
    assert store.saved == []


def test_a_non_string_deployment_id_is_422_and_is_not_coerced(client):
    """pydantic v2 does not promote an int to a str even in lax mode, so this is a
    `string_type` error rather than a silently stringified `"123"` deployment id that
    would match no deployment and produce a run attributed to nothing."""
    c, store = client

    res = c.post("/evaluations/runs", json={"deployment_id": 123})

    assert ("body", "deployment_id") in _locs(res)
    assert [e["type"] for e in _body_errors(res)] == ["string_type"]
    assert store.saved == []


# --- the scope anchor ------------------------------------------------------

@pytest.mark.parametrize("bad", NOT_AN_ANCHOR)
def test_a_malformed_scope_anchor_is_422_naming_that_field(client, bad):
    """REFUSED, not nulled. A typo coerced to None would make the run read as "never
    attributed to an initiative" while the operator believed they had attributed it - and
    a 202 carrying a run id is indistinguishable from success from the UI's point of view.
    """
    c, store = client

    res = c.post("/evaluations/runs", json={"deployment_id": "dep-1", "scope_use_case_id": bad})

    assert ("body", "scope_use_case_id") in _locs(res)
    assert store.saved == [], "a run must not exist for a request that was refused"


def test_the_anchor_error_message_names_the_required_shape_and_the_rejected_value(client):
    """The operator has to be able to tell a typo from a slug in the wrong field, so the
    message has to survive the trip through pydantic's wrapper into the HTTP body.

    ASSERTED AS MEASURED, NOT AS EXPECTED. The text is the one `govern_operations.
    _coerce_scope_use_case_id` raises - the shared `ScopeUseCaseId` coercion this module
    imports - so it publishes the REGEX (`^uc-[0-9a-f]{10}$`) rather than the prose "uc- +
    10 lowercase hex chars" that `models/deployment.py::normalize_scope_use_case_id` uses
    for the same rejection on the deploy path. Two wordings for one rule is a real (minor)
    inconsistency; this test pins what the evaluations endpoint actually says rather than
    the wording the other boundary happens to use.

    `msg` arrives with pydantic's `Value error, ` prefix in front of the raised text; the
    prefix is pinned too, because an assertion on the bare sentence would be the kind that
    quietly starts matching nothing if pydantic changes how it wraps.
    """
    c, _ = client

    res = c.post("/evaluations/runs",
                 json={"deployment_id": "dep-1", "scope_use_case_id": "kyc_banking"})

    err = next(e for e in _body_errors(res) if tuple(e["loc"]) == ("body", "scope_use_case_id"))
    assert err["type"] == "value_error"
    assert err["msg"] == (
        "Value error, scope_use_case_id must be a registered use case id matching "
        "^uc-[0-9a-f]{10}$; got 'kyc_banking'"
    )
    # The rejected token is echoed back, which is what lets an operator see they pasted a
    # Foundry slug into the anchor field rather than mistyping an id.
    assert err["input"] == "kyc_banking"


@pytest.mark.parametrize("bad", [123, 4.5, ["uc-a1b2c3d4e5"], {"id": VALID_UC}])
def test_a_non_string_anchor_is_422(client, bad):
    c, store = client

    res = c.post("/evaluations/runs",
                 json={"deployment_id": "dep-1", "scope_use_case_id": bad})

    assert ("body", "scope_use_case_id") in _locs(res)
    assert store.saved == []


# --- the negative controls -------------------------------------------------
#
# Without these, every assertion above would also hold for a route that refused ALL bodies.

def test_a_well_formed_body_is_accepted(client):
    """202 and a run id, with the attribution persisted. This is what makes the 422s above
    statements about the MALFORMED bodies rather than about the endpoint."""
    c, store = client

    res = c.post("/evaluations/runs",
                 json={"deployment_id": "dep-1", "scope_use_case_id": VALID_UC})

    assert res.status_code == 202, res.text
    assert res.json()["runId"].startswith("run-")
    assert [r["scope_use_case_id"] for r in store.saved] == [VALID_UC]


@pytest.mark.parametrize("blank", [None, "", "   "])
def test_an_omitted_or_blank_anchor_is_accepted_and_stores_no_key(client, blank):
    """"Not attributed" is a fact about the run, not an error - so blank is NOT in the 422
    set, and the run is stored with the attribute ABSENT rather than null or empty.
    Asserting this is what stops a future "validate harder" change from turning an
    unattributed run into a client error."""
    c, store = client

    res = c.post("/evaluations/runs",
                 json={"deployment_id": "dep-1", "scope_use_case_id": blank})

    assert res.status_code == 202, res.text
    assert len(store.saved) == 1
    assert "scope_use_case_id" not in store.saved[0]


@pytest.mark.parametrize("raw", ["  uc-A1B2C3D4E5  ", "UC-A1B2C3D4E5"])
def test_case_and_padding_are_normalised_not_refused(client, raw):
    """A pasted or path-derived id must arrive usable and be stored lowercase: the join is
    an exact-match `pk = USECASE#<id>` lookup."""
    c, store = client

    res = c.post("/evaluations/runs",
                 json={"deployment_id": "dep-1", "scope_use_case_id": raw})

    assert res.status_code == 202, res.text
    assert [r["scope_use_case_id"] for r in store.saved] == [VALID_UC]


def test_the_routes_own_422_is_a_string_detail_not_a_list(client, monkeypatch):
    """THE GATE ON THE GATE, in the other direction.

    `start_run` answers 422 itself when no suite with cases exists. If that were also a
    list-shaped detail, `_body_errors` would stop discriminating and every test above would
    pass over deleted body validation. `monkeypatch` is the same function-scoped instance
    the fixture used, so this override is undone with it.
    """
    c, _ = client
    monkeypatch.setattr(route, "get_store", lambda: _Store(suites=[]))

    res = c.post("/evaluations/runs", json={"deployment_id": "dep-1"})

    assert res.status_code == 422, res.text
    detail = res.json()["detail"]
    assert isinstance(detail, str)
    assert "suite" in detail.lower()
