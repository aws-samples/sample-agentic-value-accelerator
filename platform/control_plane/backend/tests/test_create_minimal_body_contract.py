"""The create endpoints must accept the minimal body their own OpenAPI schema advertises.

`POST /api/v1/business-cases` and `POST /api/v1/prioritization` returned **500** for a request
carrying nothing but `name` -- a body both schemas describe as valid. Reproduced live before
the fix; the backend log named it exactly:

    pydantic_core._pydantic_core.ValidationError: 2 validation errors for UseCase
      Input should be a valid dictionary or instance of Scores
          [type=model_type, input_value=None, input_type=NoneType]
      Input should be a valid dictionary or instance of DimensionWeights
          [type=model_type, input_value=None, input_type=NoneType]

The cause is a shape mismatch between the request model and the persisted model. The `*Create`
models declare their nested models `Optional[...] = None`; the persisted models declare the
same fields non-Optional **with defaults**. `model_dump(exclude_none=False)` therefore
forwarded an explicit `None` for every omitted nested field, and an explicit `None`
**overrides a default** rather than falling back to it. The route turned that into a bare 500,
so the published contract and the runtime disagreed and the error said nothing useful.

Why `exclude_none=True` is right rather than merely sufficient: on CREATE there is no prior
value a caller could be trying to clear, so a `None` carries no information that a default
does not already express. The UPDATE paths in both services already did this.

These tests assert the CONTRACT (a minimal body is accepted and the defaults materialise),
not the mechanism, so they keep holding if the implementation changes. The fields each model
drops are asserted explicitly, because the failure mode if a persisted field ever loses its
default is a "field required" error -- a different 500, and one this file should catch.
"""

from __future__ import annotations

from typing import Any, Dict, List, Optional

import pytest

from models.business_case import BusinessCase, BusinessCaseCreate
from models.prioritization import DimensionWeights, Scores, UseCase, UseCaseCreate
from services.business_case_service import BusinessCaseService
from services.prioritization_service import PrioritizationService


class _FakeTable:
    """Records writes; answers get_item/delete_item enough for the create path."""

    def __init__(self) -> None:
        self.puts: List[Dict[str, Any]] = []

    def put_item(self, Item=None, **kwargs):  # noqa: N803 - boto3's keyword
        self.puts.append(Item if Item is not None else kwargs.get("Item"))
        return {}

    def get_item(self, Key):  # noqa: N803 - boto3's keyword
        return {}

    def delete_item(self, Key):  # noqa: N803 - boto3's keyword
        return {}


def _prioritization() -> tuple[PrioritizationService, _FakeTable]:
    svc = PrioritizationService(table_name="test-prioritization", region="us-east-1")
    table = _FakeTable()
    svc.table = table  # type: ignore[assignment]
    return svc, table


def _business_case() -> tuple[BusinessCaseService, _FakeTable]:
    svc = BusinessCaseService(table_name="test-business-cases", region="us-east-1")
    table = _FakeTable()
    svc.table = table  # type: ignore[assignment]
    return svc, table


# ── the contract ───────────────────────────────────────────────────────────────────────


def test_use_case_create_accepts_a_name_only_body():
    """The exact request that used to 500."""
    svc, table = _prioritization()
    uc = svc.create(UseCaseCreate(name="Probe Item"))

    assert uc.name == "Probe Item"
    # The nested models must be real instances, not None -- that is the whole defect.
    assert isinstance(uc.scores, Scores)
    assert isinstance(uc.weights, DimensionWeights)
    assert table.puts, "nothing was persisted"


def test_business_case_create_accepts_a_name_only_body():
    svc, table = _business_case()
    bc = svc.create(BusinessCaseCreate(name="Probe Case"))

    assert bc.name == "Probe Case"
    # Five nested models were reported in the original ValidationError; none may be None.
    for field in ("benefits", "costs", "inputs", "risk_scores", "risk_weights"):
        assert getattr(bc, field) is not None, f"{field} came through as None"
    assert table.puts, "nothing was persisted"


# ── the guard against trading one 500 for another ──────────────────────────────────────


@pytest.mark.parametrize(
    "create_model, persisted_model",
    [(UseCaseCreate, UseCase), (BusinessCaseCreate, BusinessCase)],
)
def test_every_field_dropped_on_create_has_a_default(create_model, persisted_model):
    """`exclude_none=True` is only safe while each dropped field has a default.

    If a persisted field ever becomes required, dropping it raises "field required" -- still a
    500, just with a different message. This asserts the precondition directly rather than
    trusting that it stays true.
    """
    minimal = create_model(name="Probe")
    dropped = set(minimal.model_dump(exclude_none=False)) - set(
        minimal.model_dump(exclude_none=True)
    )
    assert dropped, "nothing is dropped, so this test is no longer measuring anything"

    required_but_dropped = [
        f for f in dropped
        if f in persisted_model.model_fields and persisted_model.model_fields[f].is_required()
    ]
    assert not required_but_dropped, (
        f"{persisted_model.__name__} requires {required_but_dropped}, which the create path "
        "drops; give them defaults or send them explicitly"
    )


@pytest.mark.parametrize(
    "create_model, persisted_model",
    [(UseCaseCreate, UseCase), (BusinessCaseCreate, BusinessCase)],
)
def test_name_is_never_dropped(create_model, persisted_model):
    """`name` is the only required field on either persisted model, so it is the one field
    whose omission would be fatal. It is required on the create models too, hence never None,
    hence never dropped -- asserted rather than assumed."""
    assert persisted_model.model_fields["name"].is_required()
    assert create_model.model_fields["name"].is_required()
    assert "name" in create_model(name="Probe").model_dump(exclude_none=True)
