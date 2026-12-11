"""Routing a client through an assumed role gives it a ~50-minute hard boundary.

An ambient credential handle has no expiry this process can hit. A scoped one expires
about 50 minutes after it is issued (1 hour, minus the 10-minute refresh margin). So every
place that keeps something built from those credentials for longer than one request, or
that signs a promise with them, breaks ~50 minutes into a deployment that worked all
along - and it passes every test and every demo, because on the ambient path the boundary
does not exist.

Three boundaries are pinned here.

1. THE TRANSITIVE CACHE, and the gate for it.
   `core/aws_clients.process_cached` plus
   `test_govern_scoped_role_and_denial_attribution.py::test_no_module_level_client_cache_omits_the_credential_epoch`
   cover a module-level cache of a client ITSELF. They do not see a module-level cache of
   a SERVICE OBJECT that memoises its own client one level down, which is what nearly
   every route module had: `GovernCostService._client`, `GovernTrailService._ct`,
   `DeploymentService.dynamodb`, and 64 more. The client still outlives the credential
   boundary; the indirection just hides it from a gate that looks for `boto3.client` in
   the caching function's own body.

   Measured by AST on 2026-10-23: **70** process-wide caches held an object that
   transitively retains a boto3 client, across two shapes - 60 `global _svc` singletons
   and 11 `_svcs[region]` dicts. The dict shape needs no `global` declaration, so it was
   invisible to the shipped gate twice over.

   The count is deliberately not derived from the name `_svcs`. The last measurement in
   this area was taken by grepping an identifier name, reported ONE cache, and the real
   number was twelve. The gate below walks types, not names.

2. THE PRESIGNED URL. `min(ExpiresIn, credential time remaining)` is the real lifetime of
   a presigned URL, and the gap shows up as a signature error at click time - which reads
   as a broken link, not as an expiry.

3. THE KEY NAMESPACE that routing 70 sites through one `_handles` dict creates. Two
   modules choosing the same key would hand one module's service to the other, silently.
"""

from __future__ import annotations

import ast
import os
import re
from datetime import datetime, timedelta, timezone

import pytest

from core import aws_clients
from core.aws_clients import AssumedCredentials, RoleAssumptionError
from core.config import settings

ROLE = "arn:aws:iam::123456789012:role/ava-govern-readonly"
SRC = "src"


@pytest.fixture(autouse=True)
def _clean():
    """No cached credential, session or handle may cross a test boundary."""
    aws_clients.invalidate()
    yield
    aws_clients.invalidate()


# ===========================================================================
# The AST census. Shared by the gate below; see the module docstring on why
# this walks types rather than identifier names.
# ===========================================================================

_CLIENT_RECEIVERS = ("aws_clients", "boto3")


def _builds_client(node: ast.AST) -> bool:
    """`<aws_clients|boto3|*session*>.client(...)` / `.resource(...)`, or `<call>.client(...)`.

    The last form catches `boto3.session.Session().client(...)` - an inline throwaway
    session, which an earlier census missed entirely because it only classified
    `boto3.client` and `session.client`.
    """
    if not isinstance(node, ast.Call):
        return False
    f = node.func
    if not isinstance(f, ast.Attribute) or f.attr not in ("client", "resource"):
        return False
    v = f.value
    if isinstance(v, ast.Name) and (v.id in _CLIENT_RECEIVERS or "session" in v.id.lower()):
        return True
    if isinstance(v, ast.Attribute) and v.attr in _CLIENT_RECEIVERS:
        return True
    return isinstance(v, ast.Call)


def _contains_client_build(node: ast.AST) -> bool:
    return any(_builds_client(s) for s in ast.walk(node))


def _called_name(call: ast.Call):
    if isinstance(call.func, ast.Name):
        return call.func.id
    if isinstance(call.func, ast.Attribute):
        return call.func.attr
    return None


def _self_attr(target: ast.AST):
    """`self.X`, `self.X[...]` or `cls.X` -> the attribute name."""
    if isinstance(target, ast.Subscript):
        target = target.value
    if isinstance(target, ast.Attribute) and isinstance(target.value, ast.Name) \
            and target.value.id in ("self", "cls"):
        return target.attr
    return None


def _source_files():
    for dirpath, dirnames, filenames in os.walk(SRC):
        dirnames[:] = [d for d in dirnames if d != "__pycache__"]
        for fn in sorted(filenames):
            if fn.endswith(".py"):
                yield os.path.join(dirpath, fn).replace("\\", "/")


def _parse_all():
    trees = {}
    for path in _source_files():
        with open(path, "r", encoding="utf-8") as fh:
            source = fh.read()
        try:
            trees[path] = ast.parse(source)
        except SyntaxError:                           # pragma: no cover
            continue
    return trees


def _client_retaining_classes(trees):
    """Classes that KEEP a client, directly or through something they keep.

    The distinction is the whole point: a service that builds a fresh client on every
    method call holds nothing stale, and caching one of those for the process lifetime is
    harmless. Only a class that RETAINS the client - stores it on an instance or class
    attribute, or under a `cached_property` - carries the credential boundary with it.

    Returns (retains: dict[qualname, bool], by_name: dict[str, list[qualname]], info).
    """
    info, by_name = {}, {}

    for path, tree in trees.items():
        for node in ast.walk(tree):
            if not isinstance(node, ast.ClassDef):
                continue
            qn = f"{path}:{node.name}"
            retains_client = False
            retained_types = set()
            evidence = []

            for sub in ast.walk(node):
                if isinstance(sub, (ast.Assign, ast.AnnAssign)):
                    targets = sub.targets if isinstance(sub, ast.Assign) else [sub.target]
                    if sub.value is None:
                        continue
                    for t in targets:
                        if _self_attr(t) is None:
                            continue
                        if _contains_client_build(sub.value):
                            retains_client = True
                            evidence.append(f"self.{_self_attr(t)} at line {sub.lineno}")
                        for c in ast.walk(sub.value):
                            if isinstance(c, ast.Call):
                                n = _called_name(c)
                                if n and n[:1].isupper():
                                    retained_types.add(n)
                # a client assigned in the CLASS BODY is retained for the process lifetime
                if isinstance(sub, (ast.Assign, ast.AnnAssign)) and sub in node.body \
                        and sub.value is not None and _contains_client_build(sub.value):
                    retains_client = True
                    evidence.append(f"class body at line {sub.lineno}")
                if isinstance(sub, (ast.FunctionDef, ast.AsyncFunctionDef)):
                    decs = " ".join(ast.unparse(d) for d in sub.decorator_list)
                    if "cached_property" in decs or "lru_cache" in decs or "functools.cache" in decs:
                        if _contains_client_build(sub):
                            retains_client = True
                            evidence.append(f"@{decs} {sub.name}() at line {sub.lineno}")
                        for c in ast.walk(sub):
                            if isinstance(c, ast.Call):
                                n = _called_name(c)
                                if n and n[:1].isupper():
                                    retained_types.add(n)

            info[qn] = {
                "name": node.name,
                "retains_client": retains_client,
                "retained_types": sorted(retained_types),
                "evidence": evidence,
            }
            by_name.setdefault(node.name, []).append(qn)

    memo = {}

    def retains(qn, stack=()):
        if qn in memo:
            return memo[qn]
        if qn in stack:
            return False
        if info[qn]["retains_client"]:
            memo[qn] = True
            return True
        for cname in info[qn]["retained_types"]:
            for sub in by_name.get(cname, []):
                if retains(sub, stack + (qn,)):
                    memo[qn] = True
                    return True
        memo[qn] = False
        return False

    for qn in list(info):
        retains(qn)
    return memo, by_name, info


def _process_wide_caches(trees):
    """Every function that memoises something for the PROCESS lifetime.

    Four shapes, because the shipped gate saw only the first and two of the others were
    live in this tree:

      1. `global X` on a module-level name                     (60 sites)
      2. a module-level container mutated by `D[k] = ...`,
         `.setdefault`, `.append` or `.add` - needs NO `global`
         declaration, which is exactly why a gate keyed on
         `ast.Global` could not see it                         (11 sites)
      3. `@lru_cache` / `@functools.cache` on a module function (0 sites today)
      4. a module-level name assigned at IMPORT time            (0 sites today)

    Shapes 3 and 4 are measured at zero right now. They are checked anyway: the cost is a
    few lines and the alternative is a gate that is correct only for the shapes that
    happened to exist on the day it was written.
    """
    out = []
    for path, tree in trees.items():
        module_names = set()
        for node in tree.body:
            if isinstance(node, ast.Assign):
                module_names.update(t.id for t in node.targets if isinstance(t, ast.Name))
            elif isinstance(node, ast.AnnAssign) and isinstance(node.target, ast.Name):
                module_names.add(node.target.id)

        # shape 4: built at import time, so it can never be rebuilt at all
        for node in tree.body:
            if isinstance(node, (ast.Assign, ast.AnnAssign)) and node.value is not None:
                out.append({
                    "path": path, "func": "<module>", "lineno": node.lineno,
                    "shape": "import-time", "node": node,
                    "body_src": ast.unparse(node),
                })

        for node in ast.walk(tree):
            if not isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)):
                continue
            shapes = set()
            declared = {n for s in ast.walk(node) if isinstance(s, ast.Global) for n in s.names}
            if declared & module_names:
                shapes.add("global")
            for sub in ast.walk(node):
                if isinstance(sub, ast.Assign):
                    for t in sub.targets:
                        if isinstance(t, ast.Subscript) and isinstance(t.value, ast.Name) \
                                and t.value.id in module_names:
                            shapes.add("module-container")
                if isinstance(sub, ast.Call) and isinstance(sub.func, ast.Attribute) \
                        and sub.func.attr in ("setdefault", "append", "add") \
                        and isinstance(sub.func.value, ast.Name) \
                        and sub.func.value.id in module_names:
                    shapes.add("module-container")
            decs = [ast.unparse(d) for d in node.decorator_list]
            if any("lru_cache" in d or "functools.cache" in d or d.split(".")[-1] == "cache"
                   for d in decs):
                shapes.add("decorator")
            if shapes:
                out.append({
                    "path": path, "func": node.name, "lineno": node.lineno,
                    "shape": "+".join(sorted(shapes)), "node": node,
                    "body_src": ast.unparse(node),
                })
    return out


# ===========================================================================
# 1. The gate
# ===========================================================================

#: (path, function) pairs allowed to cache without the epoch. NAMED, never
#: pattern-matched: a pattern is how an exception becomes a loophole.
_ALLOWED = {
    # Built on AMBIENT credentials because it is what PRODUCES the epoch. Keying it on the
    # epoch would be circular. Same exception the direct gate names.
    ("src/core/aws_clients.py", "_sts_client"),
}


def test_no_process_wide_cache_of_a_client_holder_omits_the_credential_epoch():
    """THE TRANSITIVE GATE. A cached object that RETAINS a client is a cached client.

    Why a separate check from the direct one: a boto3 client built from an assumed session
    holds those credentials STATICALLY, and so does any object that stores that client on
    an attribute. Memoising such an object for the process lifetime therefore keeps
    presenting an expired session and starts failing with `ExpiredToken` about 50 minutes
    into a deployment that worked perfectly for the first 50. The direct gate looks for a
    client build inside the caching function's own body and sees none of this, because the
    build is a method call away.

    Measured 2026-10-23: 70 such caches, 0 of them keyed. All now go through
    `aws_clients.process_cached`.

    WHAT THIS CHECK IS AND IS NOT
    -----------------------------
    It is a real static check over the shapes that exist in this tree, and it is strictly
    stronger than the direct gate. It is NOT sound, and the ways it can miss are worth
    stating rather than implying:

      * Retention is followed through `self.X = <client>` and `self.X = SomeClass(...)`,
        with `SomeClass` resolved by bare name across all of `src/`. A name that exists in
        two modules is treated permissively (any match that retains counts), so that axis
        over-reports rather than under-reports.
      * It cannot see a client reached by `setattr`/`getattr`, one handed in through a
        constructor argument from a caller it cannot resolve, one returned by a
        module-level factory and stored on `self`, or one held inside a third-party object.
      * Four cache shapes are recognised (see `_process_wide_caches`). A fifth - say a
        cache inside a C extension, or one keyed on a frame local that escapes - would
        pass.

    A per-REQUEST instance is deliberately not flagged. It dies with the request that
    built it, so it cannot outlive anything.
    """
    trees = _parse_all()
    retains, by_name, info = _client_retaining_classes(trees)

    offenders = []
    for cache in _process_wide_caches(trees):
        if (cache["path"], cache["func"]) in _ALLOWED:
            continue
        if "credential_epoch" in cache["body_src"] or "process_cached" in cache["body_src"]:
            continue
        held = []
        for sub in ast.walk(cache["node"]):
            if isinstance(sub, ast.Call):
                n = _called_name(sub)
                if not n or not n[:1].isupper():
                    continue
                for qn in by_name.get(n, []):
                    if retains.get(qn):
                        held.append(qn)
        if not held:
            continue
        why = "; ".join(
            f"{qn} retains {info[qn]['evidence'][0] if info[qn]['evidence'] else 'a client transitively'}"
            for qn in sorted(set(held))
        )
        offenders.append(
            f"{cache['path']}:{cache['lineno']} {cache['func']}() [{cache['shape']}] -> {why}"
        )

    assert not offenders, (
        "These memoise an object that RETAINS a boto3 client for the process lifetime, "
        "without keying on aws_clients.credential_epoch(). The client outlives the "
        "credentials one level of indirection down, so each will start raising "
        "ExpiredToken about 50 minutes into a scoped-role deployment - and will pass "
        "every test and every demo, because the ambient path has no such boundary. Wrap "
        "the construction in aws_clients.process_cached(key, build): "
        + " | ".join(offenders)
    )


def test_the_transitive_gate_can_actually_fail():
    """A gate that cannot fail is worse than none, so prove this one bites.

    Measured rather than asserted: the real tree is clean, so a clean run says nothing
    about whether the check works. This re-runs the same logic over a synthetic module
    carrying the exact defect - a module-level dict of a service that memoises its own
    client, the `_svcs` shape the shipped direct gate cannot see - and requires a hit.
    """
    import tempfile
    import textwrap

    offending = textwrap.dedent(
        '''
        from core import aws_clients

        class _FakeRetainingService:
            def __init__(self, region):
                self.region = region
                self._c = None

            def _client(self):
                if self._c is None:
                    self._c = aws_clients.client("s3", self.region)
                return self._c

        _svcs = {}

        def _svc_for(region):
            if region not in _svcs:
                _svcs[region] = _FakeRetainingService(region)
            return _svcs[region]
        '''
    )
    with tempfile.TemporaryDirectory() as d:
        path = os.path.join(d, "offender.py")
        with open(path, "w", encoding="utf-8") as fh:
            fh.write(offending)
        trees = {"offender.py": ast.parse(offending)}
        retains, by_name, _ = _client_retaining_classes(trees)
        assert retains["offender.py:_FakeRetainingService"], (
            "the retention walk missed a client memoised on an instance attribute"
        )
        caches = [
            c for c in _process_wide_caches(trees)
            if c["func"] == "_svc_for" and "module-container" in c["shape"]
        ]
        assert caches, "the cache walk missed a module-level dict mutated by subscript"
        held = [
            qn
            for sub in ast.walk(caches[0]["node"]) if isinstance(sub, ast.Call)
            for qn in by_name.get(_called_name(sub) or "", []) if retains.get(qn)
        ]
        assert held, "the two halves did not join: the gate would not have fired"


def test_every_process_cached_key_is_unique_across_the_backend():
    """The namespace risk that routing 70 sites through one `_handles` dict creates.

    `process_cached` holds one flat process-wide dict, so two modules that pick the same
    key share one slot - and the second caller gets the FIRST module's object, of the
    wrong type, for the process lifetime. That is a silent wrong answer rather than an
    error, which is the defect class this repo removes, and it is a brand-new failure mode
    introduced by routing the service caches through a shared table. Nothing else checks
    it.

    Keys are compared on their literal PREFIX, i.e. the part before any f-string
    interpolation, because the region-keyed sites look like
    `f"govern_models:svc_for:{region}"`. Two sites sharing a prefix but distinguished only
    by an interpolated value would still collide for whatever value they share, so the
    prefix is the right unit.
    """
    seen = {}
    dupes = []
    for path, tree in _parse_all().items():
        for node in ast.walk(tree):
            if not (isinstance(node, ast.Call) and isinstance(node.func, ast.Attribute)
                    and node.func.attr == "process_cached" and node.args):
                continue
            key = node.args[0]
            if isinstance(key, ast.Constant) and isinstance(key.value, str):
                literal = key.value
            elif isinstance(key, ast.JoinedStr):
                parts = []
                for v in key.values:
                    if isinstance(v, ast.Constant) and isinstance(v.value, str):
                        parts.append(v.value)
                    else:
                        break
                literal = "".join(parts)
            else:
                continue                      # not statically readable; nothing to compare
            where = f"{path}:{node.lineno}"
            if literal in seen:
                dupes.append(f"{literal!r} at {seen[literal]} and {where}")
            else:
                seen[literal] = where

    assert not dupes, (
        "Two aws_clients.process_cached call sites share a cache key. They share one slot "
        "in one process-wide dict, so one of them will silently receive the other's "
        "object - of the wrong type, for the process lifetime: "
        + "; ".join(dupes)
    )
    # Guards against the check passing because nothing was found.
    assert len(seen) > 50, f"expected the backend's process_cached sites, found {len(seen)}"


# ===========================================================================
# 1b. A rotation must not leave a stale object at the TRANSITIVE layer either
# ===========================================================================


def _creds(access_key: str, ttl_s: int = 3600) -> AssumedCredentials:
    return AssumedCredentials(
        access_key_id=access_key,
        secret_access_key="secret",            # noqa: S106 - not a real credential
        session_token="token",
        expires_at=datetime.now(timezone.utc) + timedelta(seconds=ttl_s),
    )


def test_a_rotation_rebuilds_a_cached_service_not_just_a_cached_client(monkeypatch):
    """The transitive bug, end to end, through a real route accessor.

    `govern_models._svc_for` memoises a `GovernModelsService`, which memoises its own
    `bedrock` client on `self._bedrock`. Before this change the route dict was keyed on
    the region alone, so after a credential rotation the SAME service instance came back
    holding the SAME client built on the EXPIRED session. Nothing in the route or the
    service would notice; the next Bedrock call would fail with `ExpiredToken`.
    """
    from api.routes import govern_models

    monkeypatch.setattr(settings, "AVA_GOVERN_ROLE_ARN", ROLE)
    rotations = iter([_creds("ASIAFIRST"), _creds("ASIASECOND")])
    monkeypatch.setattr(aws_clients, "_assume", lambda: next(rotations))

    first = govern_models._svc_for("us-east-1")
    assert govern_models._svc_for("us-east-1") is first, "same credentials must hit the cache"

    # Force the next read to re-assume, exactly as the refresh margin does in production.
    aws_clients._creds = None
    rotated = govern_models._svc_for("us-east-1")

    assert rotated is not first, (
        "a credential rotation returned the SAME service instance, which still holds the "
        "client built on the expired session - this is the ExpiredToken-at-50-minutes bug"
    )


def test_a_rotation_keeps_one_entry_per_service_not_one_per_hour(monkeypatch):
    """The epoch lives in the VALUE, so a rotation REPLACES rather than accumulates.

    Had the service caches put the epoch in the key, a long-running process would leak one
    dead service - each holding a dead client and a dead connection pool - every hour,
    forever.
    """
    from api.routes import govern_models

    monkeypatch.setattr(settings, "AVA_GOVERN_ROLE_ARN", ROLE)
    seq = iter([_creds(f"ASIA{i}") for i in range(6)])
    monkeypatch.setattr(aws_clients, "_assume", lambda: next(seq))

    for _ in range(6):
        aws_clients._creds = None
        govern_models._svc_for("us-east-1")

    keys = [k for k in aws_clients._handles if k.startswith("govern_models:")]
    assert keys == ["govern_models:svc_for:us-east-1"], (
        f"expected exactly one slot for this region, found {keys}"
    )


def test_distinct_regions_still_get_distinct_services(monkeypatch):
    """The region dimension the `_svcs[region]` dicts carried must survive the move.

    Collapsing it would be the region-tier failure `core/region_config.py` warns about: a
    governed-region read served by a control-region service answers with the wrong
    region's inventory and raises nothing.
    """
    from api.routes import govern_models

    monkeypatch.setattr(settings, "AVA_GOVERN_ROLE_ARN", "")
    east = govern_models._svc_for("us-east-1")
    west = govern_models._svc_for("us-west-2")
    assert east is not west
    assert east.region == "us-east-1" and west.region == "us-west-2"
    assert govern_models._svc_for("us-east-1") is east


def test_a_failed_assumption_does_not_hand_back_the_previous_service(monkeypatch):
    """A role that stops being assumable must not quietly serve the stale instance.

    Serving it would be the worst outcome available: the page would keep rendering from a
    client whose session is dead, so the misconfiguration would surface as scattered
    `ExpiredToken` noise instead of as the one error that names it.
    """
    from api.routes import govern_models

    monkeypatch.setattr(settings, "AVA_GOVERN_ROLE_ARN", ROLE)
    monkeypatch.setattr(aws_clients, "_assume", lambda: _creds("ASIAFIRST"))
    first = govern_models._svc_for("us-east-1")
    assert first is not None

    def refuse():
        raise RoleAssumptionError(ROLE, "AccessDenied", "trust policy refused")

    aws_clients._creds = None
    monkeypatch.setattr(aws_clients, "_assume", refuse)
    with pytest.raises(RoleAssumptionError):
        govern_models._svc_for("us-east-1")


def test_the_ambient_path_is_unchanged(monkeypatch):
    """No role configured means no STS call and a stable singleton, exactly as before.

    This is the shipped default, so the whole change has to be invisible here.
    """
    from api.routes import govern_trail

    monkeypatch.setattr(settings, "AVA_GOVERN_ROLE_ARN", "")

    def must_not_assume():                              # pragma: no cover
        raise AssertionError("the ambient path must never call sts:AssumeRole")

    monkeypatch.setattr(aws_clients, "_assume", must_not_assume)
    first = govern_trail.get_service()
    assert govern_trail.get_service() is first
    assert aws_clients.credential_epoch() is None


# ===========================================================================
# 2. A presigned URL must not promise a lifetime it cannot honour
# ===========================================================================


def test_an_unmeasurable_credential_expiry_is_none_not_the_requested_lifetime(monkeypatch):
    """The doctrine case. Unmeasured is EXCLUDED, never defaulted.

    On the ambient path this process genuinely cannot tell whether it holds a long-lived
    IAM user key, an instance profile botocore refreshes, or an SSO session that ends in
    twenty minutes - and `docker-compose.yaml` bind-mounts `~/.aws`, so the short-lived
    case is real here. `credential_s` is therefore None and `expires_at` is None: a
    derived `now + 900` would be a fabricated expiry, indistinguishable from a measured
    one. The note carries the honest sentence instead.
    """
    monkeypatch.setattr(settings, "AVA_GOVERN_ROLE_ARN", "")
    lt = aws_clients.presign_lifetime(900)

    assert lt.credential_s is None, "an unmeasured expiry must not be given a number"
    assert lt.expires_at is None, "an unmeasured expiry must not be derived"
    assert lt.effective_s == 900, "nothing is known that would justify shortening it"
    assert lt.note and "may stop working" in lt.note, (
        "the caller must be TOLD the link may expire sooner than stated - in the "
        "response, not in a comment"
    )
    assert not lt.shortened


def test_a_scoped_role_shortens_the_promise_to_what_it_can_honour(monkeypatch):
    """`min(900, credential time remaining)`, which is the whole fix.

    900 was a flat literal. Under a scoped role the credentials in hand have between the
    refresh margin (600s) and the full duration (3600s) left, so a URL stamped
    `ExpiresIn=900` just before a refresh really lasted about 600 seconds - and the
    shortfall arrived later, as a signature error at click time.
    """
    monkeypatch.setattr(settings, "AVA_GOVERN_ROLE_ARN", ROLE)
    monkeypatch.setattr(aws_clients, "_assume", lambda: _creds("ASIASHORT", ttl_s=640))

    lt = aws_clients.presign_lifetime(900)

    assert lt.requested_s == 900
    assert 630 <= lt.effective_s <= 640, f"expected ~640s of real lifetime, got {lt.effective_s}"
    assert lt.shortened
    assert lt.credential_s is not None and lt.credential_s <= 640
    assert lt.expires_at is not None
    assert str(lt.effective_s) in lt.note and "900" in lt.note, (
        "the note must state both the real lifetime and the one that was requested"
    )


def test_a_long_credential_does_not_lengthen_the_promise(monkeypatch):
    """`min`, not `max`. A 3600s session must not turn `ExpiresIn=900` into 3600."""
    monkeypatch.setattr(settings, "AVA_GOVERN_ROLE_ARN", ROLE)
    monkeypatch.setattr(aws_clients, "_assume", lambda: _creds("ASIALONG", ttl_s=3600))

    lt = aws_clients.presign_lifetime(900)
    assert lt.effective_s == 900
    assert lt.note is None, "nothing was shortened, so there is nothing to disclose"
    assert not lt.shortened


def test_the_seven_day_default_collapses_to_the_session(monkeypatch):
    """`S3Service.generate_presigned_url` defaulted to SEVEN DAYS.

    Under an assumed role the credentials behind it last about an hour, so that default
    was wrong by roughly two orders of magnitude - and `projects.py` PERSISTED the
    corresponding `now + 7 days` into `projects.expires_at`, so the row went on asserting
    it long after the link had died.
    """
    monkeypatch.setattr(settings, "AVA_GOVERN_ROLE_ARN", ROLE)
    monkeypatch.setattr(aws_clients, "_assume", lambda: _creds("ASIAWEEK", ttl_s=3600))

    lt = aws_clients.presign_lifetime(604800)
    assert lt.effective_s <= 3600
    assert lt.shortened
    assert lt.expires_at is not None
    assert lt.expires_at < datetime.now(timezone.utc) + timedelta(hours=1, minutes=1)


def test_presign_lifetime_refreshes_rather_than_reporting_a_dying_session(monkeypatch):
    """It must describe the credentials the presign is ABOUT to use.

    Reading the `_creds` global directly would report the session that is one millisecond
    from the refresh margin, and the URL would then be signed with the fresh session - so
    the disclosed lifetime would be wrong in the pessimistic direction, and a caller would
    be told a 15-minute link lasts 1 second.
    """
    monkeypatch.setattr(settings, "AVA_GOVERN_ROLE_ARN", ROLE)
    monkeypatch.setattr(settings, "AVA_GOVERN_ROLE_REFRESH_MARGIN_SECONDS", 600)
    # Already inside the refresh margin, so `credentials()` must re-assume before answering.
    aws_clients._creds = _creds("ASIASTALE", ttl_s=30)
    monkeypatch.setattr(aws_clients, "_assume", lambda: _creds("ASIAFRESH", ttl_s=3600))

    lt = aws_clients.presign_lifetime(900)
    assert lt.effective_s == 900, (
        "a stale session was reported instead of the fresh one the presign will use"
    )


def test_a_failed_assumption_is_not_reported_as_an_unlimited_lifetime(monkeypatch):
    """It must raise, not fall through to the ambient branch.

    Returning `credential_s=None` on a FAILED assumption would be the exact confusion this
    codebase forbids: a failed read presenting as an unmeasured one. The presign could not
    have been signed either.
    """
    monkeypatch.setattr(settings, "AVA_GOVERN_ROLE_ARN", ROLE)

    def refuse():
        raise RoleAssumptionError(ROLE, "AccessDenied", "trust policy refused")

    monkeypatch.setattr(aws_clients, "_assume", refuse)
    with pytest.raises(RoleAssumptionError):
        aws_clients.presign_lifetime(900)


def test_no_presign_site_passes_a_hardcoded_expires_in():
    """The gate for item 2. A literal `ExpiresIn` is a promise the credentials may not keep.

    Raising the literal is strictly worse than leaving it: it does not extend the
    credential, it only widens the gap between the promise and the truth. Every site must
    derive it from `presign_lifetime`.
    """
    offenders = []
    for path, tree in _parse_all().items():
        for node in ast.walk(tree):
            if not (isinstance(node, ast.Call) and isinstance(node.func, ast.Attribute)
                    and node.func.attr.startswith("generate_presigned_")):
                continue
            for kw in node.keywords:
                if kw.arg == "ExpiresIn" and isinstance(kw.value, ast.Constant):
                    offenders.append(f"{path}:{node.lineno} ExpiresIn={kw.value.value!r}")
    assert not offenders, (
        "A presigned URL is only honoured while the credentials that signed it live, so a "
        "literal ExpiresIn is a promise that may be broken by up to its whole value. "
        "Derive it from aws_clients.presign_lifetime(...).effective_s and surface the real "
        "expiry to the caller: " + "; ".join(offenders)
    )


def test_the_source_zip_route_discloses_the_real_expiry():
    """The specific endpoint from item 2, read as source.

    The URL and its expiry leave the process together, so the expiry has to travel in the
    RESPONSE. A comment cannot reach the person holding the link, and that person is the
    one who finds out it stopped working.
    """
    with open("src/api/routes/deployments.py", "r", encoding="utf-8") as fh:
        src = fh.read()
    fn = re.search(
        r"def get_deployment_source_zip\(.*?\n(?=\n*@router|\n*def |\Z)", src, re.S
    )
    assert fn, "get_deployment_source_zip not found - has it been renamed?"
    body = fn.group(0)
    # Comments stripped before the literal check. The comment explaining the defect quotes
    # `ExpiresIn=900` verbatim, and the right answer to that is to look at the code rather
    # than to delete the explanation so a grep passes.
    code = "\n".join(line.split("#", 1)[0] for line in body.splitlines())

    assert "presign_lifetime" in code, "ExpiresIn is not derived from the credentials"
    assert "ExpiresIn=lifetime.effective_s" in code
    assert not re.search(r"ExpiresIn\s*=\s*\d", code), "a hardcoded ExpiresIn is back"
    for field in ("expires_in_seconds", "expires_at", "note"):
        assert field in code, f"the response does not disclose {field}"


def test_the_fabricated_expiry_helper_cannot_be_used_again():
    """`S3Service.get_expiration_time()` returned `utcnow() + 7 days`.

    It consulted nothing - not the credentials, not even the URL - so every value it ever
    produced was invented, and `projects.py` wrote them to the database. Deleting it
    outright would break an out-of-tree caller silently at import; raising makes the
    removal loud at the call site, which is where the decision has to be re-made.
    """
    from services.s3_service import S3Service

    svc = S3Service.__new__(S3Service)        # no AWS client needed to prove this
    with pytest.raises(NotImplementedError) as excinfo:
        svc.get_expiration_time()
    assert "expires_at" in str(excinfo.value)


def test_the_project_record_can_represent_an_unmeasured_expiry():
    """`projects.expires_at` was NOT NULL, which is what FORCED the fabrication.

    With no way to store "not measurable", the only writer had to invent a date. Three
    layers have to agree that null is representable, or the honest value fails at whichever
    one still refuses it.
    """
    from models.project import Project
    from schemas.project import ProjectResponse

    assert Project.__table__.c.expires_at.nullable, (
        "a NOT NULL expiry forces a fabricated one on the ambient path"
    )
    assert ProjectResponse.model_fields["expires_at"].default is None
    assert not ProjectResponse.model_fields["expires_at"].is_required()


# ===========================================================================
# 3. The federation chain fails loudly and says who was refused
# ===========================================================================


def test_the_federation_denial_names_both_roles_and_masks_both():
    """Item 3's two requirements, which pull against each other.

    Attribution: once `AVA_GOVERN_ROLE_ARN` is set the federation is a CHAIN, so "the task
    role lacks sts:AssumeRole" and "the federation role does not trust the scoped role"
    are different fixes that otherwise present identically. The log has to name which role
    could not assume which.

    Masking: botocore's own AccessDenied text is the only other place the calling
    principal appears, and it quotes the account id and both role names. So the principal
    must be named EXPLICITLY and masked, rather than left to arrive unmasked inside the
    exception. `mask_aws_error` applies ARN masking before account-id masking, which is
    the only order that works - masking the account first breaks the ARN pattern and
    leaves `assumed-role/<role>/<session>` exposed.
    """
    with open("src/api/routes/frontier_agents.py", "r", encoding="utf-8") as fh:
        src = fh.read()
    tree = ast.parse(src)

    calls = [
        n for n in ast.walk(tree)
        if isinstance(n, ast.Call) and isinstance(n.func, ast.Attribute)
        and n.func.attr == "error" and isinstance(n.func.value, ast.Name)
        and n.func.value.id == "logger"
        and "AssumeRole" in (ast.unparse(n.args[0]) if n.args else "")
    ]
    assert calls, "the AssumeRole failure log line is gone - has it been renamed?"

    for call in calls:
        rendered = ast.unparse(call)
        assert "attempted by" in rendered, (
            "the log does not name WHICH principal was refused, so a missing grant and a "
            "missing trust statement are indistinguishable"
        )
        assert "mask_arn(federation_role_arn)" in rendered, (
            "the federation role ARN reaches the log unmasked"
        )
        assert "mask_aws_error" in rendered, (
            "botocore's AccessDenied text reaches the log unmasked; it quotes the account "
            "id and both role names"
        )
        assert "%r\", federation_role_arn" not in rendered


def test_the_trust_policy_requirement_is_documented_where_an_operator_looks():
    """It breaks on deployment and nowhere earlier, so a comment in Python is not enough.

    An operator reaching this failure is looking at the CloudFormation template or the
    IAM README, not at a route module. Both have to carry it, and both have to say the
    requirement is on the FEDERATION role's trust policy - the one role the template does
    not create.
    """
    base = "../infrastructure/iam"
    if not os.path.isdir(base):                        # pragma: no cover
        pytest.skip("infrastructure/ is not present in this image")

    with open(f"{base}/ava-govern-role.yaml", "r", encoding="utf-8") as fh:
        yaml_src = fh.read()
    with open(f"{base}/README.md", "r", encoding="utf-8") as fh:
        readme = fh.read()

    for text, where in ((yaml_src, "ava-govern-role.yaml"), (readme, "iam/README.md")):
        low = text.lower()
        assert "frontier_agents_federation_role_arn" in low, f"{where} does not name the env var"
        assert "trust policy" in low, f"{where} does not state the trust-policy requirement"
        assert "ava_govern_role_arn" in low, (
            f"{where} does not say that setting the scoped role is what changes the caller"
        )

    # The requirement must appear next to the role's OWN trust policy, not buried in the
    # header, because that is the block an operator edits when AssumeRole is refused.
    at = yaml_src.find("AssumeRolePolicyDocument")
    assert at > 0
    preamble = yaml_src[max(0, at - 3000):at]
    assert "FRONTIER_AGENTS_FEDERATION_ROLE_ARN" in preamble, (
        "the federation requirement is in the template but not near AssumeRolePolicyDocument"
    )
