"""A FastAPI route handler that blocks must be `def`, never `async def`.

THE DEFECT. The backend runs a single uvicorn worker, so there is one event loop. A
handler declared `async def` runs ON that loop. If its body then makes a synchronous call
-- boto3, a DynamoDB read, a SQLAlchemy session, urllib, `time.sleep` -- the loop is
occupied for the whole duration of that call and every other request in the process waits,
including the health probe. A handler declared plain `def` is run by FastAPI in its
threadpool instead, where a slow AWS call blocks only its own worker.

MEASURED, not theorised. Three separate times, in the same module family:

  * 2026-10-22, GET /api/v1/agents/list (3abadea3): one click on Agent Registry never
    returned and took the whole API with it. /ping went from ~5ms to timing out and stayed
    down for 8+ MINUTES after the client had given up.
  * 2026-10-23, POST /api/v1/govern/controls/evaluate (tests/test_govern_controls_sync_and_bounded.py):
    52.7s on the loop; concurrently /ping went from ~15ms to 13.2s and then timed out
    twice at 15s.
  * 2026-10-23, the assessment page's 16-way fan-out (2c4d1050): 16, 13 and 14 of 16 reads
    failed a 5s budget across three trials, in ~6s of pure queueing -- a 24ms read can
    fail a 5s budget when something else owns the loop. Bounding the concurrency took 13
    failures to 3 with the budget untouched; this is the durable half of that fix.

WHY THE RULE IS SPELLED THIS WAY. "Reaches blocking I/O" is not decidable from the
handler's own source -- it needs the call graph through services/ -- so this gate pins the
cheap syntactic proxy instead: an `async def` handler that contains no `await` at all
bought nothing by being async and is one blocking call away from being an outage. Every
such handler must therefore be named in ASYNC_WITHOUT_AWAIT_IS_FINE below, with a reason.
Adding a name is a decision someone has to make on purpose; forgetting to is a test
failure rather than a silent regression.

The converse is NOT asserted. A handler that genuinely awaits (SSE streams, `UploadFile.read`)
stays `async def`, and its blocking parts are pushed to a thread explicitly --
`asyncio.to_thread` / `run_in_threadpool` -- rather than by changing the signature.

See also: the "SYNC ON PURPOSE" comment carried by every converted route module. The
comment is what stops this being re-asynced by someone tidying up, so its absence is
itself the regression.
"""

from __future__ import annotations

import ast
import inspect
from pathlib import Path

import pytest

API_ROOT = Path(__file__).resolve().parents[1] / "src" / "api"

ROUTE_METHODS = (".get(", ".post(", ".put(", ".patch(", ".delete(",
                 ".head(", ".options(", ".websocket(")

# ── Handlers that are `async def` with no `await`, deliberately ────────────────────────
#
# Each of these was followed into its service module and reaches NO blocking I/O: a static
# framework dict, an in-process store, local JWT/HMAC work, or a pure-Python evaluator.
# Running on the loop costs nothing because there is nothing to wait for.
#
# Two of these groups are on the loop for a POSITIVE reason, not merely harmlessly:
#
#   health.ping  -- the liveness probe. Left on the loop ON PURPOSE: it must still answer
#                   when the threadpool is saturated, which is exactly the condition under
#                   which someone asks whether the backend is alive. Moving it to `def`
#                   would queue it behind the same 40 threadpool slots as everything else.
#
#   govern_path_jail, govern_harness_policy  -- these mutate module-level Python lists and
#                   dicts (the rules are in-process, not persisted). On the single loop
#                   their read-modify-write sequences are serialised for free. `def` would
#                   run them in the threadpool concurrently and introduce a data race that
#                   does not exist today, which is a worse trade than a few microseconds of
#                   loop time.
ASYNC_WITHOUT_AWAIT_IS_FINE: dict[str, set[str]] = {
    # static framework / reference payloads — no I/O at all
    "approval_policies": {"get_reference"},
    "business_cases": {"get_framework"},
    "govern_enforcement": {"get_gate"},
    "harness": {"get_defaults"},
    "identity_providers": {"get_reference"},
    "maturity": {"get_framework"},
    "memory": {"list_strategies"},
    "operating_model": {"get_framework"},
    "organization_design": {"get_framework"},
    "prioritization": {"get_framework"},
    "transformation_value_model": {"get_registry"},
    # pure-Python services: regex/fnmatch evaluators over in-memory config
    "govern_aidlc": {
        "detect_backend_from_user_agent",
        "get_backend_comparison",
        "get_backend_tools",
        "list_backend_capabilities",
        "validate_backend_operation",
    },
    "govern_harness_policy": {
        "create_policy",
        "delete_custom_policy",
        "evaluate_tool_access",
        "get_allowed_tools",
        "get_policy",
        "get_tier_breakdown",
        "list_policies",
        "update_policy",
    },
    # in-process rule store, deliberately serialised by the loop (see note above)
    "govern_path_jail": {
        "create_rule",
        "delete_rule",
        "get_default_patterns",
        "get_harness_overrides",
        "get_rule",
        "get_violations",
        "list_rules",
        "test_path",
        "test_pattern",
        "update_rule",
    },
    # in-memory dict behind a threading.Lock — no network, no disk
    "deployments": {"get_test_result"},
    # local JWT decode / HMAC mint — no JWKS fetch, no KMS
    "fsi_sso": {"sign_app_token"},
    "users": {"get_current_user"},
    # liveness probe, on the loop on purpose (see note above)
    #
    # threadpool_status -- the saturation gauge, and it CANNOT be `def`. The number it
    #                   reports is anyio's default thread limiter, which lives in a
    #                   RunVar scoped to the running loop: from a worker thread there is
    #                   no loop and the read raises, so a `def` version would report
    #                   itself unmeasured on every call. It would also need a pool token
    #                   to run, and so would queue behind the exact saturation it exists
    #                   to report. Same argument as `ping`, with the added constraint
    #                   that off-loop the data does not exist at all. It does no I/O:
    #                   CapacityLimiter.statistics() is two len() calls over in-process
    #                   state. See core/threadpool.py.
    "health": {"ping", "threadpool_status"},
}

# Calls that REQUIRE a running event loop in the calling thread. In a threadpool worker
# there is none, so any of these inside a `def` handler is a RuntimeError at request time.
# This half of the gate exists because converting handlers to `def` introduced exactly
# this bug in routes/knowledge.py: three handlers fired `asyncio.create_task` for
# background provisioning. They now hand the coroutine to a worker thread instead.
#
# CARDINALITY PIN, and why this list gets one instead of a derived population. Every
# assertion below filters THROUGH this tuple, so until 2026-11-09 deleting a line removed
# a detector and the suite stayed green: proven by deleting "asyncio.create_task" and
# getting 28 passed, unchanged. There is no external population to enumerate - these are
# loop-affine APIs from asyncio and starlette.concurrency, and neither module marks them
# as such in any machine-readable way (`inspect` cannot tell you that
# `asyncio.create_task` needs a *running* loop rather than just an event loop). A
# superset is deliberate: `run_in_threadpool` and `iterate_in_threadpool` are banned in
# sync code even though a sync caller has no use for them, because their presence means
# someone half-converted a handler.
#
# So the two devices that replace a derived population are:
#   * EXACT_LOOP_ONLY_CALLS below - exact membership and length, so shrinking the tuple
#     is a visible diff rather than a silent loss of coverage.
#   * test_every_loop_only_pattern_is_actually_detected - each pattern is fed a synthetic
#     sync function and must be caught individually, so a pattern that stops matching
#     (or a `_loop_only_calls_in` gutted to `return []`) fails rather than passing over
#     nothing.
NEEDS_A_RUNNING_LOOP = (
    "asyncio.create_task",
    "asyncio.ensure_future",
    "asyncio.get_running_loop",
    "asyncio.get_event_loop",
    "run_in_threadpool",
    "iterate_in_threadpool",
)

#: The pin. Restated as a literal ON PURPOSE - comparing the tuple against itself is what
#: made the old gate a memo. Changing NEEDS_A_RUNNING_LOOP must also change this line, and
#: that is the point: a reviewer sees both halves of the edit in one diff.
EXACT_LOOP_ONLY_CALLS = frozenset({
    "asyncio.create_task",
    "asyncio.ensure_future",
    "asyncio.get_running_loop",
    "asyncio.get_event_loop",
    "run_in_threadpool",
    "iterate_in_threadpool",
})


def _loop_only_calls_in(body: str) -> list[str]:
    """Every loop-affine call named in a chunk of unparsed source, in registry order.

    Factored out of the gate so the patterns can be exercised against a synthetic
    function. A detector that is only ever run over the real tree - which currently has
    zero offenders - cannot be distinguished from a detector that matches nothing.
    """
    return [call for call in NEEDS_A_RUNNING_LOOP if call in body]


def _route_modules():
    for path in sorted(API_ROOT.rglob("*.py")):
        if "__pycache__" in path.parts:
            continue
        yield path


def _is_route(decorators: list[str]) -> bool:
    return any(
        ("router." in d or "app." in d) and any(m in d for m in ROUTE_METHODS)
        for d in decorators
    )


def _handlers():
    """Yield (module_stem, node, is_async, source_path) for every route handler."""
    for path in _route_modules():
        tree = ast.parse(path.read_text(encoding="utf-8"))
        for node in ast.walk(tree):
            if not isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)):
                continue
            if not _is_route([ast.unparse(d) for d in node.decorator_list]):
                continue
            yield path.stem, node, isinstance(node, ast.AsyncFunctionDef), path


def _awaits(node) -> int:
    return sum(
        1 for s in ast.walk(node)
        if isinstance(s, (ast.Await, ast.AsyncFor, ast.AsyncWith))
    )


# ─────────────── 1. No async handler without an await, outside the allowlist ───────────


def test_no_route_handler_is_async_without_awaiting_anything():
    offenders = []
    for stem, node, is_async, path in _handlers():
        if not is_async or _awaits(node):
            continue
        if node.name in ASYNC_WITHOUT_AWAIT_IS_FINE.get(stem, set()):
            continue
        offenders.append(f"{path.name}:{node.lineno} {node.name}")
    assert not offenders, (
        "These handlers are `async def` and contain no `await`, so being async bought "
        "nothing and a single blocking call in them owns the whole event loop. Make them "
        "`def` (FastAPI runs those in its threadpool), or - if the body really does no "
        "I/O - add them to ASYNC_WITHOUT_AWAIT_IS_FINE with the reason:\n  "
        + "\n  ".join(offenders)
    )


def test_the_allowlist_has_no_stale_entries():
    """A name left here after its handler became `def` (or was deleted) would silently
    exempt a future `async def` with the same name."""
    live = {(stem, node.name) for stem, node, is_async, _ in _handlers()
            if is_async and not _awaits(node)}
    stale = [f"{mod}.{name}" for mod, names in ASYNC_WITHOUT_AWAIT_IS_FINE.items()
             for name in names if (mod, name) not in live]
    assert not stale, f"allowlist entries no longer match an async handler: {stale}"


# ─────────────── 2. A sync handler may not use a loop-only API ─────────────────────────


def test_no_sync_function_in_the_api_tree_needs_a_running_loop():
    """`asyncio.create_task` in a `def` handler raises "no running event loop" the moment
    a real request reaches it - a failure that no import-time check and no unit test that
    calls the handler on a loop would catch."""
    offenders = []
    for path in _route_modules():
        tree = ast.parse(path.read_text(encoding="utf-8"))
        for node in ast.walk(tree):
            if not isinstance(node, ast.FunctionDef):      # sync functions only
                continue
            body = ast.unparse(ast.Module(body=node.body, type_ignores=[]))
            for call in _loop_only_calls_in(body):
                offenders.append(f"{path.name}:{node.lineno} {node.name} -> {call}")
    assert not offenders, (
        "A synchronous function cannot schedule onto an event loop that is not running in "
        "its thread. Hand the work to a thread (see _provision_in_background in "
        "routes/knowledge.py) instead:\n  " + "\n  ".join(offenders)
    )


def test_the_loop_only_call_list_has_not_been_narrowed():
    """CARDINALITY PIN. See the long note on NEEDS_A_RUNNING_LOOP.

    The gate above reports zero offenders today, so it looks identical whether the
    detector list is complete or empty. Deleting one line used to be invisible; now it
    takes this test with it.
    """
    assert set(NEEDS_A_RUNNING_LOOP) == EXACT_LOOP_ONLY_CALLS, (
        "the loop-only call list changed. If that is deliberate, update "
        "EXACT_LOOP_ONLY_CALLS in the same diff and say why in the comment above it - "
        "removing a pattern silently retires a detector for a crash that only happens "
        "at request time, in production, under load."
    )
    # Length as well as membership: a duplicate entry would satisfy set equality while
    # changing the tuple the gate iterates.
    assert len(NEEDS_A_RUNNING_LOOP) == 6
    assert len(set(NEEDS_A_RUNNING_LOOP)) == len(NEEDS_A_RUNNING_LOOP), "duplicate pattern"


@pytest.mark.parametrize("pattern", NEEDS_A_RUNNING_LOOP)
def test_every_loop_only_pattern_is_actually_detected(pattern):
    """NON-VACUITY, per pattern. Each detector must catch its own synthetic leak.

    This is the half that the cardinality pin cannot provide: it proves the detection
    logic still works, so `_loop_only_calls_in` gutted to `return []` fails six times
    instead of passing over a tree that happens to be clean.
    """
    synthetic = ast.unparse(
        ast.parse(f"def handler():\n    return {pattern}(some_coroutine())\n")
    )
    assert _loop_only_calls_in(synthetic) == [pattern], (
        f"the detector no longer catches {pattern!r} in a sync function body"
    )


def test_a_clean_sync_body_is_not_flagged():
    """The mirror. A detector that matches everything is as useless as one that matches
    nothing, and would make the gate above unfailable in the other direction."""
    clean = ast.unparse(ast.parse("def handler():\n    return boto3.client('s3').list_buckets()\n"))
    assert _loop_only_calls_in(clean) == []


# ─────────────── 3. The handlers from the measured failures, pinned by import ──────────

#: The modules converted wholesale to `def`, and the independent population behind
#: section 3. Measured 2026-11-09 by an `ast.parse` walk: these six hold 64 route
#: handlers between them, and the ONLY async ones are the four `ASYNC_WITHOUT_AWAIT_IS_FINE`
#: no-I/O readers plus `deployments.upload_test_data`. So "every route handler in a
#: converted module is `def` unless it is already exempted" is a true accounting identity,
#: and it is checked by test_every_handler_in_a_converted_module_is_sync below.
#:
#: That identity is what makes the hand-written pair list beneath it secondary: it covers
#: all 64 handlers rather than the 13 of them someone remembered, and a NEW handler added
#: to one of these modules as `async def` is caught without anyone updating a list.
CONVERTED_MODULES = (
    "organization_design",
    "operating_model",
    "business_cases",
    "deployments",
    "govern_developer_ai",
    "llm_gateway",
)


def test_every_handler_in_a_converted_module_is_sync():
    """THE DERIVED IDENTITY. Every route handler in a converted module must be plain
    `def`, unless it is exempted as doing no I/O or pinned as genuinely async.

    This is the gate that does not rot. The pair list below is a record of which handlers
    were measured causing an outage; this is the rule those measurements produced, applied
    to the whole module rather than to the handlers that happened to be noticed.
    """
    must_stay_async = {(m.rsplit(".", 1)[-1], h) for m, h, _ in MUST_STAY_ASYNC}
    offenders = []
    checked = 0
    for stem, node, is_async, path in _handlers():
        if stem not in CONVERTED_MODULES:
            continue
        checked += 1
        if not is_async:
            continue
        if node.name in ASYNC_WITHOUT_AWAIT_IS_FINE.get(stem, set()):
            continue
        if (stem, node.name) in must_stay_async:
            continue
        offenders.append(f"{path.name}:{node.lineno} {node.name}")

    assert not offenders, (
        "These handlers live in a module that was converted to `def` wholesale, so they "
        "run on the single event loop and their blocking AWS/DB calls stall every other "
        "request including /ping. Make them `def`, or - if the body genuinely awaits - "
        "add them to MUST_STAY_ASYNC with a reason:\n  " + "\n  ".join(offenders)
    )
    # Non-vacuity: a renamed module or a broken walk would otherwise pass over nothing.
    assert checked >= 60, (
        f"only {checked} route handlers found across {len(CONVERTED_MODULES)} converted "
        f"modules; 64 were measured on 2026-11-09, so the walk or CONVERTED_MODULES is "
        f"broken and this test was about to pass without checking anything"
    )


def test_the_converted_module_list_has_not_been_narrowed():
    """CARDINALITY PIN on CONVERTED_MODULES.

    The identity above only covers the modules named here, so dropping one silently
    retires 6-18 handlers' worth of coverage while every assertion still passes. No
    external population exists: "was converted wholesale and has a write-up behind it"
    is a historical fact about six code reviews, not a property of the tree. 88 of the
    99 modules holding a plain-`def` handler carry a SYNC ON PURPOSE comment, so the
    comment cannot single these six out either.
    """
    assert CONVERTED_MODULES == (
        "organization_design",
        "operating_model",
        "business_cases",
        "deployments",
        "govern_developer_ai",
        "llm_gateway",
    )
    # Each one must still exist as a route module, or the identity above walks past it.
    stems = {p.stem for p in _route_modules()}
    missing = [m for m in CONVERTED_MODULES if m not in stems]
    assert not missing, f"converted module(s) renamed or deleted: {missing}"


#: The handlers measured holding the loop, pinned BY IMPORT rather than by AST - so a
#: re-asynced handler is caught even when it awaits something, which the section-1 gate
#: (async with NO await) cannot see.
#:
#: Secondary to the identity above, and kept for two reasons it does not cover: four of
#: these are in modules outside CONVERTED_MODULES (`identity_providers`, `knowledge`), and
#: two are PRIVATE HELPERS rather than route handlers, so no walk over route decorators
#: reaches them. Pinned by cardinality below because "was measured causing an outage" is a
#: historical fact about three incidents, not a property the tree can be asked for.
MEASURED_OFFENDERS = (
    # the four control-plane list handlers named in 2c4d1050's root-cause note
    ("api.routes.organization_design", "list_organization_designs"),
    ("api.routes.operating_model", "list_operating_models"),
    ("api.routes.business_cases", "list_business_cases"),
    ("api.routes.deployments", "list_deployments"),
    # developer-AI: every read is a CloudWatch/CloudTrail walk
    ("api.routes.govern_developer_ai", "get_developer_ai_usage"),
    ("api.routes.govern_developer_ai", "get_shadow_ai"),
    ("api.routes.govern_developer_ai", "get_cost_attribution"),
    # the gateway chain: urllib fetch + Secrets Manager + a time.sleep, all inline
    ("api.routes.llm_gateway", "list_instances"),
    ("api.routes.llm_gateway", "get_audit"),
    ("api.routes.llm_gateway", "playground"),
    ("api.routes.llm_gateway", "health"),
    # the two private helpers the gateway handlers used to await
    ("api.routes.llm_gateway", "_list_instances_internal"),
    ("api.routes.llm_gateway", "_get_instance_by_id"),
    # a blocking fetch behind a "test this URL" button
    ("api.routes.identity_providers", "test_discovery"),
    # background provisioning now goes to a thread, so these are sync
    ("api.routes.knowledge", "register_knowledge"),
    ("api.routes.knowledge", "retry_knowledge"),
    ("api.routes.knowledge", "delete_knowledge"),
)


def test_the_measured_offender_list_has_not_been_narrowed():
    """CARDINALITY PIN. Deleting a pair used to delete its own test case.

    Proven on 2026-11-09: removing `("api.routes.llm_gateway", "playground")` took the
    file from 28 passed to 27 passed with ZERO failures, which in a tail reads exactly
    like a clean run.
    """
    assert len(MEASURED_OFFENDERS) == 17
    assert len(set(MEASURED_OFFENDERS)) == 17, "duplicate entry"
    # The three incident groups, pinned by count so a whole group cannot be dropped.
    by_module = {}
    for module_path, _handler in MEASURED_OFFENDERS:
        by_module[module_path] = by_module.get(module_path, 0) + 1
    assert by_module == {
        "api.routes.organization_design": 1,
        "api.routes.operating_model": 1,
        "api.routes.business_cases": 1,
        "api.routes.deployments": 1,
        "api.routes.govern_developer_ai": 3,
        "api.routes.llm_gateway": 6,
        "api.routes.identity_providers": 1,
        "api.routes.knowledge": 3,
    }, "the measured-offender list changed shape; update this pin in the same diff"


@pytest.mark.parametrize("module_path,handler", MEASURED_OFFENDERS)
def test_the_measured_offenders_are_not_coroutine_functions(module_path, handler):
    import importlib

    module = importlib.import_module(module_path)
    fn = getattr(module, handler)
    assert not inspect.iscoroutinefunction(fn), (
        f"{module_path}.{handler} is `async def` again. It calls synchronous AWS/DB work, "
        f"so it holds the single event loop for its whole duration. See the SYNC ON "
        f"PURPOSE comment in its module."
    )


# ─────────────── 4. The handlers that MUST stay async stay async ───────────────────────


#: The handlers that must NOT be converted. Consumed by
#: test_every_handler_in_a_converted_module_is_sync as its exemption set, so this list is
#: load-bearing in two directions at once: dropping an entry both deletes its own case
#: below AND makes the identity above flag the handler as an offender. That second effect
#: is deliberate - it means a deletion here cannot be silent even without the pin.
MUST_STAY_ASYNC = (
    ("api.routes.health", "ping",
     "the liveness probe must answer even when the threadpool is saturated"),
    ("api.routes.evaluations", "run_events",
     "SSE: a sync generator would pin one threadpool token per open stream"),
    ("api.routes.deployments", "upload_test_data",
     "UploadFile.read is genuinely awaitable"),
    ("api.routes.multicloud", "configure_servicenow",
     "already offloads the resolver+Secrets Manager write via asyncio.to_thread"),
)


def test_the_must_stay_async_list_has_not_been_narrowed():
    """CARDINALITY PIN, and a non-vacuity check on the reasons.

    No external population exists: "cannot express what it does without a coroutine" is a
    judgement about four handlers, and the tree cannot be asked which async handlers are
    async ON PURPOSE versus by accident - that distinction is the whole reason this file
    exists. Proven open on 2026-11-09 by deleting the `configure_servicenow` triple: 27
    passed, 0 failed.
    """
    assert len(MUST_STAY_ASYNC) == 4
    assert {(m, h) for m, h, _ in MUST_STAY_ASYNC} == {
        ("api.routes.health", "ping"),
        ("api.routes.evaluations", "run_events"),
        ("api.routes.deployments", "upload_test_data"),
        ("api.routes.multicloud", "configure_servicenow"),
    }
    # A reason is the only thing that stops this list growing into a blanket exemption.
    # Checked by word count rather than character length: the shortest real reason here is
    # "UploadFile.read is genuinely awaitable" at 4 words / 38 chars, so a character
    # threshold tight enough to matter would fail a legitimate reword.
    for module_path, handler, reason in MUST_STAY_ASYNC:
        assert len(reason.split()) >= 3, (
            f"{module_path}.{handler} has no real reason recorded, just {reason!r}"
        )


@pytest.mark.parametrize("module_path,handler,reason", MUST_STAY_ASYNC)
def test_the_genuinely_async_handlers_were_not_de_asynced(module_path, handler, reason):
    """De-asyncing these would be a different bug, not the same fix: two cannot express
    what they do without a coroutine, and one is on the loop on purpose."""
    import importlib

    module = importlib.import_module(module_path)
    fn = getattr(module, handler)
    assert inspect.iscoroutinefunction(fn), f"{module_path}.{handler} must stay async: {reason}"


#: Every async route handler that offloads its blocking work, and the mechanism it must
#: keep using. Enrolment is checked against an AST walk by
#: test_every_awaiting_handler_is_accounted_for, so this dict cannot silently cover a
#: subset any more.
#:
#: MEASURED 2026-11-09: the four `multicloud.configure_{copilot_studio,gcp,pega,salesforce}`
#: entries were MISSING. They are line-for-line the same shape as `configure_servicenow`
#: and `configure_azure`, which were listed - so the gate was defending 2 of the 6
#: multicloud writers and nothing said which. That is the enrolment hole, found by asking
#: the tree instead of reading the list.
OFFLOADS_BLOCKING_WORK = {
    ("api.routes.deployments", "upload_test_data"): "asyncio.to_thread",
    ("api.routes.evaluations", "run_events"): "run_in_threadpool",
    ("api.routes.govern_data_sources", "get_data_sources_status"): "asyncio.to_thread",
    ("api.routes.multicloud", "configure_servicenow"): "asyncio.to_thread",
    ("api.routes.multicloud", "configure_azure"): "asyncio.to_thread",
    ("api.routes.multicloud", "configure_copilot_studio"): "asyncio.to_thread",
    ("api.routes.multicloud", "configure_gcp"): "asyncio.to_thread",
    ("api.routes.multicloud", "configure_pega"): "asyncio.to_thread",
    ("api.routes.multicloud", "configure_salesforce"): "asyncio.to_thread",
}

#: The other arm of the partition: handlers whose `await` is a coroutine SERVICE method,
#: so there is no off-load mechanism in the handler's own source to pin. Whether the
#: service blocks is not decidable here - that is the limit this file's docstring already
#: states - so these are recorded as "awaits a coroutine, off-load lives downstream"
#: rather than being silently absent.
AWAITS_AN_ASYNC_SERVICE = {
    ("api.routes.govern_compliance", "run_auto_detection"),
    ("api.routes.govern_llm_quality", "publish_metrics"),
    ("api.routes.govern_llm_quality", "create_dashboard"),
    ("api.routes.govern_llm_quality", "create_alarms"),
}


def test_every_awaiting_handler_is_accounted_for():
    """THE ACCOUNTING IDENTITY. Every `async def` route handler that awaits is in exactly
    one bucket: it offloads blocking work, or it awaits a coroutine service.

    This is the independent population the old hand-kept `checks` dict lacked. The set is
    derived by an `ast.parse` walk of src/api, so it cannot drift: a new async handler
    lands in neither bucket and fails, and an entry deleted from either bucket leaves a
    real handler unaccounted for and fails. Measured 2026-11-09: 13 handlers, 9 offloading
    and 4 awaiting a service.
    """
    live = {
        (f"api.routes.{stem}", node.name)
        for stem, node, is_async, _ in _handlers()
        if is_async and _awaits(node)
    }
    # Non-vacuity first: a broken walk would make every set operation below trivially true.
    assert len(live) >= 10, (
        f"only {len(live)} awaiting async handlers found; 13 were measured on 2026-11-09, "
        f"so the AST walk is broken and this test was about to check nothing"
    )

    accounted = set(OFFLOADS_BLOCKING_WORK) | AWAITS_AN_ASYNC_SERVICE
    unaccounted = live - accounted
    assert not unaccounted, (
        "These async handlers await something and are in neither bucket. Decide which: "
        "if the handler offloads blocking work put it in OFFLOADS_BLOCKING_WORK with the "
        "mechanism, and if it awaits a coroutine service put it in "
        f"AWAITS_AN_ASYNC_SERVICE:\n  {sorted(unaccounted)}"
    )

    stale = accounted - live
    assert not stale, (
        "These entries no longer name an async handler that awaits, so they exempt "
        f"nothing and would mask a future handler of the same name:\n  {sorted(stale)}"
    )

    # Exactly one bucket each - an entry in both would be counted twice and the identity
    # above would still balance.
    both = set(OFFLOADS_BLOCKING_WORK) & AWAITS_AN_ASYNC_SERVICE
    assert not both, f"handler in both buckets: {sorted(both)}"


def test_the_async_handlers_that_block_push_that_work_to_a_thread():
    """`async def` is only acceptable here because the blocking part is explicitly moved
    off the loop. Pin the mechanism, so removing the `to_thread` wrapper fails."""
    import importlib

    for (module_path, handler), mechanism in OFFLOADS_BLOCKING_WORK.items():
        module = importlib.import_module(module_path)
        src = inspect.getsource(getattr(module, handler))
        assert mechanism in src, (
            f"{module_path}.{handler} is async and does blocking work, but no longer "
            f"routes it through {mechanism} - that work is back on the event loop."
        )


def test_the_handlers_that_await_a_service_really_do_await_one():
    """The second bucket must not become a dumping ground for "async and unexplained".

    Each entry has to actually contain an `await` on a call, so moving a handler here to
    silence the identity above does not work unless it genuinely awaits something.
    """
    import importlib

    for module_path, handler in sorted(AWAITS_AN_ASYNC_SERVICE):
        module = importlib.import_module(module_path)
        src = inspect.getsource(getattr(module, handler))
        tree = ast.parse(src.lstrip())
        awaited_calls = [
            node for node in ast.walk(tree)
            if isinstance(node, ast.Await) and isinstance(node.value, ast.Call)
        ]
        assert awaited_calls, (
            f"{module_path}.{handler} is listed as awaiting a coroutine service but its "
            f"source contains no awaited call - it belongs in OFFLOADS_BLOCKING_WORK, or "
            f"it should be `def`"
        )


# ─────────────── 5. The new background-failure log site is masked ──────────────────────


def test_the_background_provisioning_failure_log_masks_the_account_id(caplog):
    """Moving provisioning to a worker thread created a NEW log site: a submitted future
    nobody waits on swallows its exception, so the done-callback has to report it. The
    exception is a boto3 ClientError whose message is AWS's own - an AccessDenied names
    the caller's role ARN and repeats the account id bare outside it, which is why
    mask_arn_in_text alone is not enough and mask_account_id is composed with it.

    `asyncio.create_task` logged nothing at all here, so this is strictly more visible
    than before - and that is exactly why it has to be masked rather than trusted."""
    import logging
    from concurrent.futures import Future

    from api.routes import knowledge

    account = "123456789012"
    future: Future = Future()
    future.set_exception(
        RuntimeError(
            f"An error occurred (AccessDeniedException): User: "
            f"arn:aws:sts::{account}:assumed-role/ava-backend-role/session is not "
            f"authorized to perform: aoss:CreateCollection for the user: {account}"
        )
    )

    with caplog.at_level(logging.ERROR):
        knowledge._log_provisioning_result(future)

    assert account not in caplog.text
    assert "assumed-role" not in caplog.text
    # Masked, not swallowed - the reason is still legible, which is the point.
    assert "AccessDenied" in caplog.text
    assert "Background knowledge provisioning failed" in caplog.text


def test_a_successful_background_future_is_drained_without_logging():
    """The callback must also release its strong reference, or the set grows forever."""
    from concurrent.futures import Future

    from api.routes import knowledge

    future: Future = Future()
    future.set_result(None)
    knowledge._provision_futures.add(future)
    knowledge._log_provisioning_result(future)
    assert future not in knowledge._provision_futures


# ─────────────── 6. The rationale comment survives ─────────────────────────────────────


def test_the_sync_on_purpose_comment_is_still_in_the_converted_modules():
    """The comment is the only thing a developer editing one of these files will see, so
    its absence is itself the regression.

    DERIVED, not listed: the population is CONVERTED_MODULES, which is itself pinned by
    test_the_converted_module_list_has_not_been_narrowed. The old version hard-coded the
    same six paths a second time, so deleting one line retired a module's check with no
    change to the test count at all - the least visible of the six holes in this file.
    """
    import importlib

    for stem in CONVERTED_MODULES:
        module_path = f"api.routes.{stem}"
        src = inspect.getsource(importlib.import_module(module_path))
        assert "SYNC ON PURPOSE" in src, f"{module_path} lost its SYNC ON PURPOSE rationale"
    # Non-vacuity: an empty CONVERTED_MODULES would make the loop above pass over nothing.
    assert len(CONVERTED_MODULES) == 6


def test_the_sync_on_purpose_census_is_not_silently_shrinking():
    """A FLOOR on the whole tree, so the comment convention cannot quietly be abandoned.

    MEASURED 2026-11-09 by an `ast.parse` walk: 99 route modules hold at least one
    plain-`def` route handler and 88 of them carry the comment. The 11 that do NOT are
    named below rather than being rounded off, because an unnamed gap is how this
    convention erodes - and because the number in the old docstring ("rather than all 80")
    was never re-measured.

    This is deliberately a floor and NOT an all-99 requirement: adding the comment to the
    11 is a change to src/, which this test file does not own. The floor still catches the
    regression that matters - modules dropping the comment en masse - while naming the
    backlog instead of implying it.
    """
    from collections import defaultdict

    plain_handler_modules = defaultdict(int)
    for _stem, node, is_async, path in _handlers():
        if not is_async:
            plain_handler_modules[path] += 1

    assert len(plain_handler_modules) >= 95, (
        f"only {len(plain_handler_modules)} modules with a plain-`def` route handler "
        f"found; 99 were measured, so the walk is broken"
    )

    without = sorted(
        p.stem for p in plain_handler_modules
        if "SYNC ON PURPOSE" not in p.read_text(encoding="utf-8")
    )
    # The known gap, named. Shrinking it is good and will fail this pin - which is the
    # correct outcome: it means someone fixed one and should delete it from here.
    assert without == [
        "govern_continuum",
        "govern_data_catalog",
        "govern_euc",
        "govern_fleet",
        "govern_invocation_safety",
        "govern_macie",
        "govern_model_dependencies",
        "govern_pagerduty",
        "govern_posture",
        "govern_security",
        "govern_trail",
    ], (
        "the set of route modules missing the SYNC ON PURPOSE rationale has changed. If "
        "it SHRANK, delete the fixed module from this list. If it GREW, a module with "
        "plain-`def` handlers lost (or never had) the comment that stops someone "
        f"re-asyncing them:\n  {without}"
    )
