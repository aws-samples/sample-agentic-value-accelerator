"""An unmounted router's service calls must still resolve, or mounting it is a trap.

## WHY THIS EXISTS, and the hazard is already documented one level up

`core/config.py` records that five settings "were referenced by `api/routes/litellm.py` and
declared nowhere. Two of them are read in a CLASS BODY at import time, so
`import api.routes.litellm` raised AttributeError ... the module was not importable at all.
It went unnoticed because its router is never mounted". It then says the fix was deliberate
and partial: *"Declared here rather than by deleting the module, and the router is
deliberately still NOT mounted - making dead code importable is a bug fix, exposing new
endpoints is a product decision."*

**THAT FIX MADE THE MODULE IMPORTABLE AND LEFT THE SAME CLASS OF TRAP ONE LEVEL IN.** Four of
its handlers call methods that do not exist on the service they resolve. The comment's own
phrase for what it fixed - "a latent startup crash waiting for whoever first wired the router
up" - applies verbatim here, except it is a latent 500 rather than a startup crash. Nothing
exercises it: an unmounted router is invisible to the route census, to
`test_the_app_actually_starts`, and to every request-level test in this suite.

## WHY A PIN RATHER THAN A FIX

The four missing methods are an **assignment store that does not exist** - no table, no
`guardrail_assignment` anything anywhere in `backend/src`. Implementing them is a product
decision, and so is deleting the routes; `config.py` already drew that line for this exact
module. So this pins the defect instead, which is this repo's stated device when no
independent population can be derived: assert exact membership so a change shows up in a diff.

**THE PIN HAS TWO HALVES AND THE SECOND IS THE LOAD-BEARING ONE.** Pinning "these four are
missing" alone would quietly accept the defect forever. It is paired with "and the router is
NOT mounted", because the missing methods are harmless only while unreachable. Mount the
router without implementing them and this file goes red - which is the notice the previous fix
did not leave behind.

## METHOD: AN AST WALK, NOT A GREP

A grep cannot tell which object a method is called on, and `svc.foo(` appears for several
different `svc`s in this one file. Measured by grep first, by AST second, and the two
disagreed: the grep found THREE missing methods and the AST found **four**
(`get_guardrail_for_use_case` was missed because its call site does not match the shape the
grep was built around). That is this repo's "an AST walk beats a grep for a call-site census"
rule earning itself again, so the walk is what runs here.
"""
import ast
import importlib
import inspect
from pathlib import Path

import pytest

import main  # noqa: F401  (import for side-effect parity with the app)
from api.routes import litellm as _litellm_probe  # noqa: F401  (must stay importable)


ROUTES_DIR = Path(inspect.getfile(_litellm_probe)).parent
SRC_DIR = ROUTES_DIR.parents[1]


def _unmounted_route_modules() -> list:
    """Route modules whose name appears in NEITHER wiring file.

    DERIVED FROM THE FILESYSTEM AND THE WIRING, so a second unmounted module enters this
    gate automatically rather than needing to be remembered. Deliberately NOT derived by
    comparing declared paths against `app.routes`: litellm declares generic sub-paths like
    `/guardrails`, and an `endswith` comparison matched them against OTHER routers' mounted
    paths, reporting zero unmounted modules across all 107. The import graph does not have
    that blind spot.
    """
    wiring = (ROUTES_DIR / "__init__.py").read_text(encoding="utf-8")
    wiring += (SRC_DIR / "main.py").read_text(encoding="utf-8")
    mods = sorted(p.stem for p in ROUTES_DIR.glob("*.py") if p.stem != "__init__")
    assert len(mods) > 50, f"only {len(mods)} route modules found; the glob is wrong"
    return [m for m in mods if m not in wiring]


def _service_call_sites(module_name: str) -> dict:
    """{(module, class): {method names called on an instance of it}} for one route module.

    Resolves each local variable assigned from a `_get_*_service()` factory, then collects
    the attribute calls made on that variable WITHIN THE SAME FUNCTION - function scope is
    what makes the variable-to-factory mapping sound.
    """
    path = ROUTES_DIR / f"{module_name}.py"
    tree = ast.parse(path.read_text(encoding="utf-8"))

    # factory name -> (module, class), resolved from the factory's own return annotation or
    # from the import inside its builder.
    factories = {}
    for fn in ast.walk(tree):
        if not isinstance(fn, ast.FunctionDef) or not fn.name.startswith("_get_"):
            continue
        cls = fn.returns.id if isinstance(fn.returns, ast.Name) else None
        if cls is None:
            for node in ast.walk(fn):
                if isinstance(node, ast.ImportFrom) and node.names:
                    factories[fn.name] = (node.module, node.names[0].name)
                    break
            continue
        for node in ast.walk(tree):
            if isinstance(node, ast.ImportFrom) and any(a.name == cls for a in node.names):
                factories[fn.name] = (node.module, cls)
                break

    out = {}
    for fn in ast.walk(tree):
        if not isinstance(fn, (ast.FunctionDef, ast.AsyncFunctionDef)):
            continue
        var_to_factory = {}
        for node in ast.walk(fn):
            if isinstance(node, ast.Assign) and isinstance(node.value, ast.Call):
                f = node.value.func
                name = f.id if isinstance(f, ast.Name) else None
                if name in factories:
                    for t in node.targets:
                        if isinstance(t, ast.Name):
                            var_to_factory[t.id] = name
        for node in ast.walk(fn):
            if (
                isinstance(node, ast.Call)
                and isinstance(node.func, ast.Attribute)
                and isinstance(node.func.value, ast.Name)
                and node.func.value.id in var_to_factory
            ):
                key = factories[var_to_factory[node.func.value.id]]
                out.setdefault(key, set()).add(node.func.attr)
    return out


#: The methods called on `GuardrailService` by the unmounted litellm router that DO NOT
#: EXIST, measured by AST walk 2026-12-08. An assignment store does not exist anywhere in
#: `backend/src` - there is no table and no `guardrail_assignment` symbol - so these are a
#: product gap rather than a missing wire. Shrinking this set is good news and must show up
#: in a diff; growing it means somebody added a fifth call to a method they did not write.
_KNOWN_MISSING = {
    "assign_guardrail",
    "get_guardrail_for_use_case",
    "list_guardrail_assignments",
    "remove_guardrail_assignment",
}

#: Exactly one route module of 107 is unreferenced by the wiring, measured 2026-12-08.
_EXPECTED_UNMOUNTED = ["litellm"]


def test_exactly_one_route_module_is_unmounted():
    """A cardinality pin on the population itself.

    If a second module stops being wired, it joins this gate - and that is a thing to notice
    deliberately rather than discover when somebody mounts it.
    """
    assert _unmounted_route_modules() == _EXPECTED_UNMOUNTED


def test_the_unmounted_router_is_still_importable():
    """The previous fix's property, pinned so it cannot regress silently.

    `config.py` declared five settings specifically so this import would stop raising. An
    unmounted module that nothing imports would lose that protection without any test noticing
    - which is how it broke the first time.
    """
    mod = importlib.import_module("api.routes.litellm")
    assert hasattr(mod, "router")


@pytest.mark.parametrize("module_name", _EXPECTED_UNMOUNTED)
def test_unmounted_router_service_calls_are_pinned(module_name):
    calls = _service_call_sites(module_name)
    # NON-VACUOUS FIRST: a walk that resolved nothing would make every assertion below pass
    # while checking no call site at all. This is the shape that produced five unfailable
    # gates in this repo in one night.
    assert calls, f"{module_name}: the AST walk resolved no service call sites"
    total = sum(len(v) for v in calls.values())
    assert total >= 9, f"{module_name}: only {total} call sites resolved, expected >= 9"

    missing = set()
    for (mod_name, cls_name), methods in calls.items():
        assert mod_name and cls_name, f"unresolved factory target in {module_name}"
        obj = getattr(importlib.import_module(mod_name), cls_name)
        for m in sorted(methods):
            if not hasattr(obj, m):
                missing.add(m)

    # EXACT MEMBERSHIP, both directions. A new missing method is a new latent 500; a
    # disappearing one means somebody implemented it and this set should shrink in the diff.
    assert missing == _KNOWN_MISSING, (
        f"{module_name}: missing service methods are {sorted(missing)}, pinned at "
        f"{sorted(_KNOWN_MISSING)}. If one was implemented, remove it from _KNOWN_MISSING. "
        "If one was added, you have written a call to a method that does not exist."
    )


def test_the_missing_methods_are_only_safe_because_nothing_can_reach_them():
    """THE LOAD-BEARING HALF OF THE PIN.

    Four non-existent methods are harmless while unreachable and a guaranteed 500 the moment
    they are not. Mounting this router without implementing them turns this red, which is
    exactly the notice the previous partial fix did not leave behind.

    Checked against the live app rather than against the wiring text, because the wiring is
    what the population test above already reads - two assertions over one source would agree
    with each other and prove nothing about the running application.
    """
    from main import app

    litellm_mod = importlib.import_module("api.routes.litellm")
    mounted_endpoints = {getattr(r, "endpoint", None) for r in app.routes}
    handlers = [
        obj
        for _name, obj in vars(litellm_mod).items()
        if inspect.isfunction(obj) and obj.__module__ == litellm_mod.__name__
    ]
    assert handlers, "no handler functions found in the module; the filter is wrong"
    leaked = [h.__name__ for h in handlers if h in mounted_endpoints]
    assert not leaked, (
        f"litellm handlers are now MOUNTED: {leaked}. Four of this module's service calls "
        f"({sorted(_KNOWN_MISSING)}) do not exist, so those routes will raise AttributeError "
        "and return 500. Implement them, or do not mount the router."
    )
