"""The application must import, and every exported router must be reachable on it.

THE DEFECT THIS EXISTS FOR, measured 2026-11-03.

The backend was crash-looping on import with:

    File "/app/src/main.py", line 375, in <module>
      app.include_router(govern_model_enforcement_router, prefix=settings.API_PREFIX)
    NameError: name 'govern_model_enforcement_router' is not defined

Two agents edited `main.py` concurrently. One added the `include_router(...)` call at :375
and :486; the other's edit to the single long `from api.routes import ...` line at :312
landed without the new name. The router was correctly exported from
`api/routes/__init__.py` and correctly listed in its `__all__` -- it simply was never
imported into `main`.

AND THE WHOLE TEST SUITE PASSED: 6257 passed / 9 skipped / 0 failed, with the application
unable to start. Verified afterwards by grep: **not one test in this directory imported
`main`**. Every test builds its own FastAPI app or calls services directly, so the module
that actually wires the product together had no coverage at all. That is the
"gates ran green and HEAD was broken" shape CLAUDE.md records from 2026-10-27.

A missing import is not an exotic failure. It is the single most likely outcome of two
people editing a 100+ name import line, and that line is how every route reaches the app.

WHY THE SECOND TEST IS THE LOAD-BEARING ONE. Importing `main` catches a NameError, but it
would NOT have caught the inverse and equally likely mistake: adding the import and
forgetting the `include_router` call. Then the app starts, the suite is green, and the
endpoint 404s in front of a customer. So the real gate compares what `api.routes` EXPORTS
against what the app actually SERVES, in both directions.
"""

from __future__ import annotations

import importlib
import sys
from pathlib import Path

import pytest

SRC = Path(__file__).resolve().parents[1] / "src"


def _main_module():
    """Import `main` the way uvicorn does, from src/ on the path."""
    if str(SRC) not in sys.path:
        sys.path.insert(0, str(SRC))
    return importlib.import_module("main")


def test_the_application_module_imports():
    """The most basic gate there was not one of: does the product start.

    A NameError, a bad settings reference or a circular import in `main` all land here.
    """
    main = _main_module()
    assert main.app is not None
    # A real app has the full route table, not a handful. If this ever drops to single
    # digits something has stopped being wired rather than merely changed.
    assert len(main.app.routes) > 100, (
        f"only {len(main.app.routes)} routes on the app -- routers have stopped being included"
    )


def _exported_router_names() -> list[str]:
    if str(SRC) not in sys.path:
        sys.path.insert(0, str(SRC))
    routes_pkg = importlib.import_module("api.routes")
    return sorted(n for n in getattr(routes_pkg, "__all__", []) if n.endswith("_router"))


def test_every_exported_router_is_actually_included_in_the_app():
    """Exported but not mounted is a 404 in front of a customer; mounted but not imported
    is a crash on boot. This catches both directions.

    THE COMPARISON IS ON EACH ROUTER'S OWN ROUTE PATHS, NOT ITS PREFIX, and that detail is
    the whole gate. The first version of this test matched on `router.prefix`, and a
    mutation removing the `include_router(govern_model_enforcement_router, ...)` call
    SURVIVED it: that router's prefix is `/govern/enforcement`, which is also the prefix of
    the pre-existing `govern_enforcement_router`, so the prefix stayed on the app while
    none of the new router's endpoints did. **Two routers sharing a prefix mask each
    other** -- a prefix is not a unique key, and the mutation is what proved it. Matching
    on the full path set cannot be fooled that way.

    The variable NAME is also not usable as the key: the name is what drifted in the
    original defect.
    """
    main = _main_module()
    routes_pkg = importlib.import_module("api.routes")

    app_paths = {getattr(r, "path", "") for r in main.app.routes}

    missing: list[str] = []
    for name in _exported_router_names():
        router = getattr(routes_pkg, name, None)
        if router is None:
            missing.append(f"{name}: in __all__ but not an attribute of api.routes")
            continue
        # NOT `prefix + path`: an APIRouter's own `routes[].path` ALREADY carries the
        # router's prefix. Prepending it produced `/projects/projects/generate` and failed
        # 60-odd routers on the first run -- a reminder to read the failure rather than
        # trust the construction.
        own = {getattr(r, "path", "") for r in getattr(router, "routes", [])}
        if not own:
            # A router with no routes of its own can only be checked by prefix, and an
            # empty router is itself worth saying out loud rather than passing silently.
            missing.append(f"{name}: exports no routes at all")
            continue
        # Every one of its own paths must appear on the app, allowing for the API prefix
        # main.py mounts it under. A SUBSET check, not an any() -- `any` passes as soon as
        # one endpoint of a partially-mounted router is present.
        absent = [p for p in sorted(own) if not any(path.endswith(p) for path in app_paths)]
        if absent:
            missing.append(
                f"{name}: {len(absent)} of {len(own)} of its paths are on no app route, "
                f"e.g. {absent[0]!r}"
            )

    assert not missing, (
        "router(s) exported from api.routes but not reachable on the app:\n  "
        + "\n  ".join(missing)
        + "\n\nEither add the name to main.py's `from api.routes import ...` line AND an "
        "`app.include_router(...)` call, or remove it from __all__. The failure that "
        "created this test was the import half being missed while the include was added."
    )


def test_the_import_line_and_the_include_calls_agree():
    """Source-level companion: every `include_router(X)` in main.py must have X imported.

    The runtime tests above cannot see this when the app happens to start -- e.g. a name
    imported from somewhere else entirely. This reads main.py and checks the two lists
    against each other directly, which is exactly the pair that drifted.
    """
    import re

    text = (SRC / "main.py").read_text(encoding="utf-8")

    included = set(re.findall(r"include_router\(\s*([A-Za-z_][A-Za-z0-9_]*)", text))
    imported: set[str] = set()
    for line in text.splitlines():
        stripped = line.strip()
        if stripped.startswith("from api.routes import "):
            names = stripped[len("from api.routes import "):]
            imported |= {n.strip() for n in names.split(",") if n.strip()}
        elif stripped.startswith("from api.routes.") and " import " in stripped:
            imported |= {
                n.strip().split(" as ")[-1].strip()
                for n in stripped.split(" import ", 1)[1].split(",")
                if n.strip()
            }

    undefined = sorted(n for n in included if n not in imported)
    assert not undefined, (
        f"main.py calls include_router() on name(s) it never imports: {undefined}. "
        "This is the exact NameError that crash-looped the backend on 2026-11-03."
    )


@pytest.mark.parametrize("path_fragment", [
    # A few load-bearing prefixes, spot-checked so a wholesale regression in router
    # inclusion is loud rather than subtle. Not exhaustive by design -- the exported-router
    # test above is the exhaustive one.
    "/govern/models",
    "/govern/enforcement",
    "/govern/audit",
    "/health",
])
def test_a_load_bearing_prefix_is_served(path_fragment):
    main = _main_module()
    paths = {getattr(r, "path", "") for r in main.app.routes}
    assert any(path_fragment in p for p in paths), f"nothing serves {path_fragment}"
