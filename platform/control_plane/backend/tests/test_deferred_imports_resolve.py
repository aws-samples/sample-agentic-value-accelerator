"""EVERY DEFERRED IN-PROJECT IMPORT MUST RESOLVE, BECAUSE NO IMPORT GATE CAN SEE THEM.

WHY THIS EXISTS. `scripts/check-staged-imports.sh` is the blocking pre-commit gate that asks
whether the STAGED TREE imports - added after `944d3c8f` shipped a HEAD that could not start.
It catches a module-level `from core.model_decision_store import ...` whose module was never
staged. It is structurally blind to this:

    def _compliance_evidence_service():
        from api.routes.govern_compliance_evidence import _get_service as _svc
        return _svc()

An import inside a function body runs at CALL time, so a wrong module or a wrong symbol
passes every import check and raises when a request arrives. **I wrote exactly that bug on
2026-11-30** - `api.routes.govern_compliance.get_evidence_service`, wrong module AND wrong
name - and caught it by grepping for the symbol, not by any gate.

## THE BLIND SPOT IS MEASURED, NOT REASONED - and getting that measurement took three tries

Planted a wrong deferred SYMBOL (right module, `get_evidence_service` instead of
`_get_service`) in `govern_use_case_portfolio.py`, staged it, and ran both gates on the same
tree:

    check-staged-imports.sh  ->  exit 0, "clean (IMPORT_OK 734 routes)"   BLIND
    this file                ->  3 failed                                 CATCHES IT

**The first two attempts at that measurement were both wrong, in opposite directions**, and
the reason is worth recording because it is a hazard for any future measurement here. I ran
the gate via `subprocess.run(["bash", "scripts/check-staged-imports.sh"])` from a Python
harness. It returned exit 1 with `ModuleNotFoundError: No module named 'main'` - which I
first read as "the gate caught it", then, after the same failure appeared on a NO-OP change,
as "the gate is broken".

Both readings were artefacts of the harness. The gate runs `git archive | tar` into
`mktemp -d` and passes that `/tmp/...` path to the venv's **Windows** `python.exe`; MSYS
translates POSIX paths for native child processes when the parent is an MSYS shell, and does
not do so the same way when `bash` was itself spawned by Windows Python. Invoked from Bash -
which is how the commit workflow invokes it - the gate reports `IMPORT_OK 734 routes` and
exit 0 on both a no-op and the planted bug.

So: **no defect in `check-staged-imports.sh`**, and the no-op probe is what separated the
three explanations. A measurement harness is itself a thing under test.

## MEASURED SCOPE, 2026-11-30

An `ast` walk over `src/` for `ImportFrom` nodes inside function bodies targeting `api.*`,
`services.*`, `core.*` or `models.*`:

  * **250 import SITES in 69 files**
  * **220 distinct (module, symbol) targets** - the gap is duplication, e.g.
    `govern_fleet.get_service` is imported in four different functions
  * **13 target PRIVATE symbols**, where a leading underscore is the convention for "may be
    renamed without notice"

All 220 resolve at HEAD, so this gate is PREVENTIVE rather than a bug report. It is worth
having anyway: the cost of one of them being wrong is a 500 on a live request, and the
deferred pattern is used deliberately and widely here (an import failure in another
workstream's module must degrade ONE requirement rather than take down a whole surface), so
the population only grows.

## WHY A SUBPROCESS

Resolving 220 targets means importing 220 modules. **A module that mutates global state on
import would contaminate every test that runs after this one, and it would do so BEFORE this
test could report it.** That is not hypothetical: on 2026-11-30 `scripts/census_drift.py`
did `os.environ.setdefault("AWS_PROFILE", ...)` at module scope, a test imported it, and
`test_govern_model_enforcement_plan.py` then failed in the full suite while passing in
isolation - bisected by running each new test file immediately before it.

So the imports happen in a child process and only a JSON verdict crosses back. Measured
7.5s for all 220, which is ~2% of the full suite. The child also reports any environment
variable it added or changed, so this gate doubles as a side-effect detector for the same
class of bug - and reports it instead of suffering it.
"""

from __future__ import annotations

import json
import subprocess
import sys
from pathlib import Path
from typing import Dict, List, Tuple

import pytest

_BACKEND = Path(__file__).resolve().parents[1]
_SRC = _BACKEND / "src"

#: Package prefixes that are THIS project. A deferred `import boto3` is a third-party
#: dependency whose presence is the venv's problem, not this gate's.
_PREFIXES = ("api.", "services.", "core.", "models.")

#: The resolver, run in a CHILD process. Written to `tmp_path` rather than passed with
#: `-c` so a failure can be re-run by hand, which matters for a gate whose output is a list
#: of 220 things.
_RESOLVER = '''
import ast, importlib, json, os, pathlib, sys

src = pathlib.Path(sys.argv[1])
sys.path.insert(0, str(src))
prefixes = tuple(sys.argv[2].split(","))

targets = set()
for p in sorted(src.rglob("*.py")):
    try:
        tree = ast.parse(p.read_text(encoding="utf-8"))
    except SyntaxError:
        continue
    for fn in [n for n in ast.walk(tree)
               if isinstance(n, (ast.FunctionDef, ast.AsyncFunctionDef))]:
        for node in ast.walk(fn):
            if isinstance(node, ast.ImportFrom) and (node.module or "").startswith(prefixes):
                for alias in node.names:
                    targets.add((node.module, alias.name))

before = dict(os.environ)
missing, failed = [], []
for mod, name in sorted(targets):
    try:
        module = importlib.import_module(mod)
    except Exception as exc:
        failed.append({"module": mod, "symbol": name, "error": type(exc).__name__})
        continue
    if not hasattr(module, name):
        missing.append({"module": mod, "symbol": name})

env_added = sorted(k for k in os.environ if k not in before)
env_changed = sorted(k for k in before if os.environ.get(k) != before[k])

print(json.dumps({
    "target_count": len(targets),
    "targets": sorted([list(t) for t in targets]),
    "missing": missing,
    "failed": failed,
    "env_added": env_added,
    "env_changed": env_changed,
}))
'''


def _run_resolver(script_text: str, directory: Path) -> Dict:
    """Run a resolver script in a child process and return its JSON verdict.

    EXTRACTED FROM THE FIXTURE SO THE DEAD-CHILD GUARD CAN BE TESTED. Inline, a mutation
    deleting that guard SURVIVED the whole sweep - because the child never dies in the
    happy path, so nothing exercised it. A guard on a failure mode that no test can trigger
    is decoration. `test_a_resolver_that_DIES_is_not_a_clean_verdict` now feeds it a child
    that exits non-zero.
    """
    script = directory / "resolve_deferred_imports.py"
    script.write_text(script_text, encoding="utf-8")
    proc = subprocess.run(
        [sys.executable, "-I", str(script), str(_SRC), ",".join(_PREFIXES)],
        cwd=_BACKEND,
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
        timeout=600,
    )
    # A CHILD THAT DIED IS NOT A PASS. Raising rather than returning an empty verdict is the
    # same rule the mutation harnesses follow: a gate whose output cannot be read is worse
    # than a red one, because absence of findings reads as absence of problems.
    if proc.returncode != 0 or not (proc.stdout or "").strip():
        raise AssertionError(
            "the deferred-import resolver did not produce a verdict "
            f"(exit {proc.returncode}).\nstdout tail:\n{(proc.stdout or '')[-1500:]}\n"
            f"stderr tail:\n{(proc.stderr or '')[-2000:]}"
        )
    return json.loads(proc.stdout.strip().splitlines()[-1])


@pytest.fixture(scope="module")
def resolution(tmp_path_factory) -> Dict:
    """Resolve every deferred in-project import ONCE, in a child process.

    `scope="module"` because the run costs ~7.5s and four tests read it. Keeping it at
    function scope would pay it four times for identical information.
    """
    return _run_resolver(_RESOLVER, tmp_path_factory.mktemp("deferred"))


def test_a_resolver_that_DIES_is_not_a_clean_verdict(tmp_path):
    """THE GUARD ON THE HARNESS, added because a mutation deleting it SURVIVED.

    If the child crashes - a syntax error, an OOM, a `src/` that will not parse - and the
    fixture returned `{}` instead of raising, every assertion in this file would pass over
    an empty verdict: no missing imports, no env changes, and a private-symbol set that
    matches nothing. **Zero findings would read as zero problems**, which is the exact
    failure this repo records for a blind census tick reporting "no drift".

    Feeds it a child that exits non-zero with no stdout, which is what a crash looks like.
    """
    with pytest.raises(AssertionError, match="did not produce a verdict"):
        _run_resolver("import sys\nsys.exit(3)\n", tmp_path)


def test_a_resolver_that_prints_NOTHING_is_also_refused(tmp_path):
    """Exit 0 with no output is the quieter half, and it looks like success.

    A resolver whose print was removed, or whose output was swallowed, exits cleanly and
    hands back nothing. `returncode != 0` alone would not catch it - hence the `or not
    stdout` half of the guard, which this pins separately.
    """
    with pytest.raises(AssertionError, match="did not produce a verdict"):
        _run_resolver("pass\n", tmp_path)


def _as_pairs(raw: List) -> List[Tuple[str, str]]:
    return [(m, s) for m, s in raw]


# ═════════════════════════ the property ═════════════════════════


def test_every_deferred_in_project_import_resolves(resolution):
    """THE GATE. A wrong module or symbol in a function-body import raises at REQUEST time.

    Reported as the full list rather than a count, because the actionable thing is which
    one - and a gate over 220 targets whose failure says "1 missing" costs the reader the
    whole investigation.
    """
    missing = resolution["missing"]
    failed = resolution["failed"]
    assert missing == [], (
        "a deferred import names a symbol its module does not have. This passes "
        "`check-staged-imports.sh` and raises when a request reaches that code path:\n  "
        + "\n  ".join(f"{m['module']}.{m['symbol']}" for m in missing)
    )
    assert failed == [], (
        "a module named by a deferred import could not be imported at all:\n  "
        + "\n  ".join(f"{f['module']} ({f['error']})" for f in failed)
    )


def test_the_population_is_not_vacuous(resolution):
    """THE GUARD ON THE GATE. An `ast` walk that matches nothing passes silently.

    If the prefix list, the `ImportFrom` filter or the function-body scoping ever breaks,
    the gate above inspects an empty set and reports green over 220 unchecked imports -
    "a pattern that matches nothing is free to delete", applied to a population rather than
    a regex.

    A FLOOR, NOT AN EXACT COUNT. 220 at the time of writing; the deferred pattern is used
    deliberately here so the number grows, and pinning it exactly would make this a
    tollbooth on unrelated work. 150 is low enough to never fire spuriously and high enough
    that no plausible extraction bug survives it.
    """
    assert resolution["target_count"] >= 150, (
        f"only {resolution['target_count']} deferred in-project imports found; 220 were "
        f"measured on 2026-11-30, so the extraction has probably broken rather than the "
        f"codebase having shed 70 of them"
    )
    # And a known member, so a filter that matches a DIFFERENT 150 things still fails.
    pairs = _as_pairs(resolution["targets"])
    assert ("api.routes.govern_compliance_evidence", "_get_service") in pairs, (
        "the known deferred import that motivated this gate is not in the population"
    )


def test_resolving_them_mutates_no_environment_variable(resolution):
    """THIS GATE DOUBLES AS A SIDE-EFFECT DETECTOR, in the child where it is harmless.

    A module that writes `os.environ` on import contaminates every test that runs after it.
    `scripts/census_drift.py` did exactly that on 2026-11-30 (`os.environ.setdefault(
    "AWS_PROFILE", ...)` at module scope) and broke an unrelated enforcement test in the
    full suite while passing in isolation.

    Importing 220 modules is the broadest sweep of that risk available, and doing it in a
    child process means a finding is REPORTED rather than suffered.
    """
    assert resolution["env_added"] == [], (
        "importing the deferred-import targets ADDED environment variables, so any test "
        f"running after an in-process version of this would resolve differently: "
        f"{resolution['env_added']}"
    )
    assert resolution["env_changed"] == [], (
        f"importing the deferred-import targets CHANGED environment variables: "
        f"{resolution['env_changed']}"
    )


#: Deferred imports onto PRIVATE symbols, measured 2026-11-30. Pinned BY VALUE because a
#: leading underscore is the convention for "may be renamed without notice", so each of
#: these is a cross-module dependency on something its owner has declared unstable.
#:
#: PINNED, UNLIKE THE TOTAL, because this list should NOT grow casually: adding one is a
#: decision to depend on another module's private surface, and it belongs in a diff a
#: reviewer sees. Two have a stated justification - `_get_service` and `_svc_for` are the
#: `aws_clients.process_cached` memos, i.e. the ONE decision about which table, region and
#: fallback a service reads, so constructing a second instance would be cheap and wrong.
_PRIVATE_TARGETS = {
    ("api.routes.govern_agentcore", "_svc_for"),
    ("api.routes.govern_compliance_evidence", "_get_service"),
    ("core.harness_killswitch", "_check_env_var"),
    ("core.harness_killswitch", "_check_sentinel_file"),
    ("core.rbac", "_decode_jwt"),
    ("core.rbac", "_is_dev_auth_allowed"),
    ("services.agent_registry_client", "_registry_id"),
    ("services.evaluation_runner", "_parse_judge_json"),
    ("services.govern_agent_killswitch_service", "_discover_fleet_roles"),
    ("services.govern_iam_service", "_extract_allow"),
    ("services.govern_iam_service", "_fetch_managed_policy"),
    ("services.govern_iam_service", "_is_sensitive"),
    ("services.seed_importer", "_ENTITY_KEY_TO_SLUG"),
}
#: THE FIRST VERSION OF THIS SET CONTAINED A SYMBOL I INVENTED.
#:
#: I built it from a console listing truncated at 12 of 13 and guessed the thirteenth as
#: `govern_resilience_assurance_service._window_days`, which does not exist. The real
#: thirteenth is `seed_importer._ENTITY_KEY_TO_SLUG`. **This gate caught it on its first
#: run** - both directions fired, `added` on the real entry and `gone` on the invented one -
#: which is a fair demonstration of why the pin is asserted in both directions rather than
#: as a count.
#:
#: It is also the fourth time in two iterations that a number or name I produced from
#: memory rather than measurement was wrong (12 vs 21 vs 220 import counts, and this). The
#: rule that keeps being relearned: derive it in the same breath as you write it down.


def test_the_private_symbol_dependencies_are_exactly_the_recorded_set(resolution):
    """A NEW dependency on another module's PRIVATE surface must appear in a diff.

    Not a style objection - these resolve and they work. The point is that the owner of a
    `_name` has said it may change without notice, and a deferred import onto one is
    invisible to every import gate, so the failure mode is a 500 on a live request after a
    refactor nobody thought was breaking.

    Asserted in BOTH directions. A new entry needs a deliberate decision; a stale one means
    the dependency is gone and the pin should shrink, which is the direction a hand-kept
    list always forgets.
    """
    actual = {(m, s) for m, s in _as_pairs(resolution["targets"]) if s.startswith("_")}
    added = sorted(actual - _PRIVATE_TARGETS)
    gone = sorted(_PRIVATE_TARGETS - actual)
    assert added == [], (
        "new deferred import(s) onto another module's PRIVATE symbol. Each is a dependency "
        "on a surface its owner has declared unstable, and no import gate can see it:\n  "
        + "\n  ".join(f"{m}.{s}" for m, s in added)
    )
    assert gone == [], (
        "recorded private-symbol dependencies that no longer exist - shrink the pin:\n  "
        + "\n  ".join(f"{m}.{s}" for m, s in gone)
    )
