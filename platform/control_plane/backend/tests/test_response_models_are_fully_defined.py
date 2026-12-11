"""Every route's response_model must RESOLVE, not merely import.

THE DEFECT THIS EXISTS FOR, found 2026-11-19 by driving all 249 Govern GET routes against
a live account. `GET /govern/enforcement/model-scp-plan` returned 500 on every request:

    PydanticUserError: `ModelScpPlanResponse` is not fully defined;
    you should define `Any`, then call `ModelScpPlanResponse.model_rebuild()`

`ModelScpPlanResponse.policy_document` is `Dict[str, Any]` and the module imported
`Dict, List, Mapping, Optional, Sequence, Tuple` -- but not `Any`.

WHY NOTHING CAUGHT IT, which is the whole reason this file exists. The module has
`from __future__ import annotations`, so every annotation is a STRING and pydantic
resolves it lazily -- at the first model construction, inside a request -- rather than at
import time. So:

    the module imported cleanly              ... yes
    the app started                          ... yes
    the route was registered                 ... yes
    openapi.json rendered                    ... yes
    test_the_app_actually_starts passed      ... yes, because importing is what works
    the route returned 500 every single time ... yes

A deferred annotation turns a NameError that would have been caught at import into a
runtime 500 on one endpoint. Every gate that stops at "it imports" is blind to it by
construction.

WHAT THIS ASSERTS. For every route carrying a `response_model`, force pydantic to resolve
the model's annotations now -- which is precisely what the first request would do. No AWS,
no network, no handler execution: the model is rebuilt in isolation, so a failure here is
unambiguously a broken type reference and not a service problem.
"""
from __future__ import annotations

import pytest
from pydantic import BaseModel


def _response_models():
    """(path, methods, model) for every route that declares a response_model."""
    import main

    out = []
    for route in main.app.routes:
        model = getattr(route, "response_model", None)
        if model is None:
            continue
        if isinstance(model, type) and issubclass(model, BaseModel):
            methods = ",".join(sorted(getattr(route, "methods", set()) or set()))
            out.append((getattr(route, "path", "?"), methods, model))
    return out


def test_the_population_is_non_trivial():
    """Guards the gate: a route table that stopped resolving must not read as agreement."""
    models = _response_models()
    assert len(models) > 100, (
        f"only {len(models)} routes with a response_model were found. The app's route "
        f"table has stopped resolving, so the parametrised test below is vacuous."
    )


@pytest.mark.parametrize(
    "path,methods,model",
    _response_models(),
    ids=lambda v: v if isinstance(v, str) else getattr(v, "__name__", "?"),
)
def test_a_response_model_resolves_its_annotations(path, methods, model):
    """`model_rebuild(force=True)` does what the first request does, without the request.

    It raises PydanticUserError / NameError when an annotation names something the
    defining module never imported -- the exact failure that 500'd model-scp-plan.
    """
    try:
        model.model_rebuild(force=True)
    except Exception as e:  # noqa: BLE001
        pytest.fail(
            f"{model.__name__} (response_model for {methods} {path}) cannot resolve its "
            f"annotations, so EVERY request to that route returns 500 while the app "
            f"imports, starts and serves openapi.json perfectly well.\n"
            f"  {type(e).__name__}: {e}\n"
            f"Usual cause: a name used in an annotation is missing from the defining "
            f"module's imports, and `from __future__ import annotations` defers the error "
            f"from import time to request time."
        )
