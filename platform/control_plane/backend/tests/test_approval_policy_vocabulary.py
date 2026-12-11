"""THE APPROVAL-POLICY VOCABULARY IS ONE LIST, AND IT USED TO BE FOUR THAT DISAGREED.

══════════════════════════════════════════════════════════════════════════════════════════
THE DEFECT THIS FILE EXISTS FOR
══════════════════════════════════════════════════════════════════════════════════════════

`RESOURCE_KINDS` in `api/routes/approval_policies.py` is an allow-list with teeth: the
create path refuses anything outside it (`create_policy`), the update path refuses it again
(`update_policy`), and the same list is PUBLISHED to clients at `GET /reference`, which is
where the authoring form's kind dropdown comes from. Four hand-kept copies of that
vocabulary existed on 2026-11-15 and no two of them matched:

    api/routes/approval_policies.py   application harness memory mcp a2a identity model *
    services/approval_policy_bootstrap.py   mcp a2a skill custom agent model application identity
    ApprovalPoliciesLanding.tsx (fallback)  application harness memory mcp a2a identity *
    ApprovalQueueLanding.tsx (inline)       application harness memory mcp a2a identity

Both directions of the mismatch were live:

  1. **The frontend sent kinds the route refused -- HTTP 400, on a button the UI drew
     itself.** The bootstrap writes straight to DynamoDB, so it never passes the allow-list
     check, and it seeds `agent`, `skill` and `custom`. The authoring form submits the whole
     row on save, `resource_kind` included, so pressing Edit -> Save on "AVA Default: Skills
     register requires OPERATOR" sent `resource_kind="skill"` and got back
     `400 resource_kind must be one of [...]`. Three of the nine seeded policies were
     enforced-but-uneditable, and the dropdown could not even display their current value,
     because its options are that same refused list.
  2. **The route accepted a kind no form offered.** `model` had been in `RESOURCE_KINDS`
     since 2026-11-02 and in NEITHER frontend copy, so whenever `/reference` was
     unreachable -- the exact case the fallback exists for -- the Govern model module's own
     resource kind could not be authored. The queue's simulator omitted it unconditionally.

`agent`, `skill` and `custom` were already the enforcement vocabulary when the route was
refusing them: `api/routes/agents.py`, `skills.py` and `custom_resources.py` each call
`approval_policy_engine.evaluate(kind=...)` with exactly those literals. So the fix decided
nothing new; it aligned the authoring list with the engine's.

── POPULATIONS, DERIVED ─────────────────────────────────────────────────────────────────
Nothing below is a hand-written list of "the kinds we care about" -- that artefact is the
thing being checked, and a hand-kept checker summed over itself is this repo's most
repeated defect.

  * the Python side is IMPORTED (`RESOURCE_KINDS`, `ACTION_VERBS`, `AVA_ROLES`);
  * the TypeScript side is PARSED out of `components/approvals/api.ts`, with the parse
    itself guarded -- an unparsed entry fails rather than silently shrinking the set;
  * the engine's vocabulary is PARSED out of every route module that imports the engine;
  * the seed's vocabulary is read from `approval_policy_bootstrap._DEFAULTS`;
  * the published list is read from the real `GET /reference` handler;
  * authorability is proven by calling the REAL `create_policy` / `update_policy`, not by
    re-testing the `in RESOURCE_KINDS` predicate against a copy of it.

── WHY THERE IS STILL A LITERAL ON THE FRONTEND AT ALL ──────────────────────────────────
`/reference` is the source of truth and both surfaces prefer it. The literal is the offline
path: if that read fails the form must still render, or "New policy" shows a blank panel
(a bug that was fixed once already and whose fix is why the fallback exists). A single
source of truth across the language boundary would need codegen; a derived gate is the next
strongest device and is what this file is.
"""

from __future__ import annotations

import ast
import importlib
import re
import sys
from pathlib import Path
from typing import Dict, List

import pytest
from fastapi import HTTPException

_BACKEND = Path(__file__).resolve().parents[1]
_SRC = _BACKEND / "src"
if str(_SRC) not in sys.path:
    sys.path.insert(0, str(_SRC))

policies_route = importlib.import_module("api.routes.approval_policies")
bootstrap = importlib.import_module("services.approval_policy_bootstrap")

_FRONTEND = _BACKEND.parent / "frontend"
_APPROVALS_DIR = _FRONTEND / "src" / "components" / "approvals"
_TS_API = _APPROVALS_DIR / "api.ts"
_TS_LANDINGS = [
    _APPROVALS_DIR / "ApprovalPoliciesLanding.tsx",
    _APPROVALS_DIR / "ApprovalQueueLanding.tsx",
]
_ROUTES_DIR = _SRC / "api" / "routes"

#: The three lists the reference endpoint publishes, by the key it publishes them under.
#: Imported, so this mapping cannot drift from the thing it names.
PY_LISTS: Dict[str, List[str]] = {
    "resource_kinds": list(policies_route.RESOURCE_KINDS),
    "action_verbs": list(policies_route.ACTION_VERBS),
    "ava_roles": list(policies_route.AVA_ROLES),
}

_FALLBACK_BLOCK = re.compile(
    r"export const APPROVAL_POLICY_REFERENCE_FALLBACK\s*:\s*ApprovalPolicyReference\s*=\s*\{"
    r"(?P<body>.*?)\n\};",
    re.S,
)


def _read(path: Path) -> str:
    """Binary read, decoded explicitly. Never `read_text` -- it is locale-dependent and
    this repo's files are mixed CRLF/LF."""
    return path.read_bytes().decode("utf-8")


def _ts_fallback_lists() -> Dict[str, List[str]]:
    """Parse the one frontend literal, failing loudly rather than returning less than it.

    Every failure arm here raises. A parser that returns `{}` or drops an entry it could
    not read would make every comparison below pass by shrinking both sides of it, which
    is the hand-kept-list defect wearing a regex.
    """
    src = _read(_TS_API)
    block = _FALLBACK_BLOCK.search(src)
    assert block, (
        f"`export const APPROVAL_POLICY_REFERENCE_FALLBACK: ApprovalPolicyReference = {{...}};` "
        f"was not found in {_TS_API}. It is the single frontend copy of the approval-policy "
        "vocabulary and this file is the only thing stopping it drifting from the Python "
        "allow-list -- if it was renamed or moved, re-point this parser. Do NOT delete the "
        "assertion: a parser that finds nothing makes every comparison below vacuous."
    )
    body = block.group("body")
    out: Dict[str, List[str]] = {}
    for key in PY_LISTS:
        m = re.search(rf"\b{key}\s*:\s*\[(?P<items>[^\]]*)\]", body, re.S)
        assert m, f"the TS fallback declares no `{key}: [...]` array"
        items = m.group("items")
        values = re.findall(r"'([^']*)'", items)
        # The parse must account for EVERY character of the array, or an entry written
        # with double quotes / a spread / a template literal is silently dropped and the
        # comparison passes over a shorter list than the file declares.
        leftover = re.sub(r"'[^']*'|,|\s", "", items)
        assert leftover == "", (
            f"`{key}` in the TS fallback contains something this parser cannot read "
            f"({leftover!r}). Entries must be single-quoted literals, or this gate is "
            "measuring fewer values than the file ships."
        )
        assert values, f"`{key}` in the TS fallback parsed as empty"
        out[key] = values
    return out


def _engine_call_site_kinds() -> Dict[str, List[str]]:
    """Every `evaluate(kind="X")` literal, per route module that imports the policy engine.

    This is the population whose absence from `RESOURCE_KINDS` was defect 1: a kind the
    engine evaluates is a kind an operator must be able to author a rule for. Restricted to
    modules that import `approval_policy_engine` so an unrelated `evaluate(kind=...)`
    elsewhere cannot pollute it.

    AN `ast.parse` WALK, NOT A REGEX, and the reason is a near-miss worth recording. A peer
    session extracting this same population with `kind=["\']([a-z_]+)["\']` got **5 of 7**:
    `[a-z_]+` cannot match the digit in `a2a`, and a single-line grep drops `application`
    because `deployments.py` puts `kind=` on a continuation line. A pattern that reads
    exhaustive missed 29% of the population by excluding exactly what it was looking for.

    This file's own regex was in fact SAFE on both counts -- `[^"]+` matches digits and
    `\\s*` matches newlines -- and I verified the two methods agree exactly (7 modules, 7
    kinds, empty symmetric difference) before replacing it. It is replaced anyway because a
    regex cannot see an aliased call, a kind passed positionally, or one built from a
    constant, and the next person's variation will not necessarily be as lucky.
    """
    found: Dict[str, List[str]] = {}
    for path in sorted(_ROUTES_DIR.glob("*.py")):
        src = _read(path)
        if "approval_policy_engine" not in src:
            continue
        kinds = set()
        for node in ast.walk(ast.parse(src)):
            if not isinstance(node, ast.Call):
                continue
            fn = node.func
            name = fn.attr if isinstance(fn, ast.Attribute) else getattr(fn, "id", "")
            if name != "evaluate":
                continue
            for kw in node.keywords:
                if kw.arg == "kind" and isinstance(kw.value, ast.Constant) \
                        and isinstance(kw.value.value, str):
                    kinds.add(kw.value.value)
        if kinds:
            found[path.name] = sorted(kinds)
    return found


# ══════════════════════════════════════════════════════════════════════════════════════
# 0. The populations are real. Every assertion below is vacuous if one of these is empty.
# ══════════════════════════════════════════════════════════════════════════════════════


def test_every_population_is_non_empty_and_derived():
    assert _TS_API.is_file(), f"{_TS_API} does not exist"
    for p in _TS_LANDINGS:
        assert p.is_file(), f"{p} does not exist"
    for key, values in PY_LISTS.items():
        assert len(values) >= 2, f"{key} imported as {values!r}"
    ts = _ts_fallback_lists()
    assert set(ts) == set(PY_LISTS), f"TS fallback declares keys {sorted(ts)}"
    # EXACT MEMBERSHIP, not a `>= 5` floor. This read `assert len(sites) >= 5` with a
    # docstring naming SIX modules while SEVEN exist -- `deployments.py` was missing from
    # the prose, so the floor was two below the real count and the comment was wrong about
    # which. A floor cannot fail when a module stops calling the engine, which is the
    # direction that silently shrinks every assertion built on this population.
    sites = _engine_call_site_kinds()
    assert sorted(sites) == [
        "a2a.py", "agents.py", "custom_resources.py", "deployments.py",
        "identity_providers.py", "mcp.py", "skills.py",
    ], (
        f"the set of route modules calling approval_policy_engine.evaluate(kind=...) "
        f"changed: {sorted(sites)}. If a module legitimately gained or lost the call, "
        "update this list deliberately -- do not widen it to make the test pass, because "
        "every other assertion in this file is scoped by this population."
    )
    seed = getattr(bootstrap, "_DEFAULTS", None)
    assert seed and len(seed) >= 8, "approval_policy_bootstrap._DEFAULTS is not reachable"


# ══════════════════════════════════════════════════════════════════════════════════════
# 1. The two sides of the wire agree, exactly and in order.
# ══════════════════════════════════════════════════════════════════════════════════════


@pytest.mark.parametrize("key", sorted(PY_LISTS))
def test_the_frontend_fallback_matches_the_published_list_exactly(key):
    """ORDERED equality, not set equality, so the diff shows where a value went.

    The fallback is what the authoring form offers when `GET /reference` cannot be read, so
    a value present on one side only is either a kind the form cannot author or a kind the
    route will refuse with a 400. Both happened.
    """
    ts = _ts_fallback_lists()[key]
    py = PY_LISTS[key]
    assert ts == py, (
        f"the approval-policy `{key}` vocabulary has drifted.\n"
        f"  backend (api/routes/approval_policies.py): {py}\n"
        f"  frontend (components/approvals/api.ts):    {ts}\n"
        f"  only in backend:  {[v for v in py if v not in ts]}\n"
        f"  only in frontend: {[v for v in ts if v not in py]}\n"
        "A value only in the backend is one the offline form cannot author; a value only "
        "in the frontend is an HTTP 400 on submit. Update both, in the same order."
    )


def test_the_reference_endpoint_publishes_the_constants_themselves():
    """The single-source-of-truth claim, checked rather than asserted in a comment.

    The frontend prefers `/reference` over its literal, which is only an improvement if
    `/reference` really is the constants. A hand-built dict here would re-introduce the
    copy this file exists to delete.

    NO EVENT LOOP, deliberately. `asyncio.run` was the first version of this and it failed
    on 2026-11-15 with `OSError [WinError 10055]` -- Windows' selector event loop binds a
    socket for its self-pipe, so on a host out of socket buffer space the assertion below
    never runs and the gate reports RED for a reason that has nothing to do with the
    vocabulary. Driving the coroutine by hand needs no socket, and it additionally proves
    the handler awaits nothing: if it ever starts doing I/O this fails loudly instead of
    reporting a stale list.
    """
    coro = policies_route.get_reference()
    try:
        coro.send(None)
    except StopIteration as done:
        published = done.value
    else:
        coro.close()
        pytest.fail(
            "get_reference() suspended on an await, so it now does I/O. Re-point this test "
            "at a real event loop rather than removing the check."
        )
    for key, py in PY_LISTS.items():
        assert published[key] == py, f"/reference publishes {key}={published[key]!r}, not {py!r}"


def test_no_other_frontend_file_carries_its_own_copy_of_the_vocabulary():
    """Deleting a duplicate is worth nothing if the next author adds a third.

    Looks for any bracketed literal holding two or more vocabulary values -- the exact
    shape of the inline `['application','harness','memory','mcp','a2a','identity']` that
    was in the queue's <select>. `api.ts` is excluded because it holds the one copy.
    """
    vocab = {v for values in PY_LISTS.values() for v in values if v != "*"}
    for path in _TS_LANDINGS:
        src = _read(path)
        for literal in re.findall(r"\[[^\[\]\n]*'[^\[\]]*\]", src):
            hits = {v for v in vocab if f"'{v}'" in literal}
            assert len(hits) < 2, (
                f"{path.name} carries its own vocabulary literal {literal!r} (contains "
                f"{sorted(hits)}). Import APPROVAL_POLICY_REFERENCE_FALLBACK or "
                "REQUEST_RESOURCE_KINDS from ./api instead -- a second copy is a second "
                "thing to forget."
            )
        assert "from './api'" in src, f"{path.name} no longer imports from ./api"


def test_the_request_kind_list_is_derived_from_the_policy_one():
    """`REQUEST_RESOURCE_KINDS` must be computed, not typed out again.

    It is the policy vocabulary minus the `*` wildcard (a request is about one concrete
    resource). Written as a second literal it would drift exactly as the <select> did.
    """
    src = _read(_TS_API)
    m = re.search(
        r"export const REQUEST_RESOURCE_KINDS[^=]*=\s*(?P<rhs>[^;]+);", src, re.S
    )
    assert m, "`export const REQUEST_RESOURCE_KINDS` was not found in components/approvals/api.ts"
    rhs = m.group("rhs")
    assert "APPROVAL_POLICY_REFERENCE_FALLBACK.resource_kinds" in rhs, (
        f"REQUEST_RESOURCE_KINDS is not derived from the policy vocabulary; its right-hand "
        f"side is {rhs.strip()!r}"
    )
    assert "'*'" in rhs, (
        "REQUEST_RESOURCE_KINDS must visibly exclude the `*` wildcard; a request is about "
        "one concrete resource, so `resource_kind: '*'` would describe nothing"
    )


# ══════════════════════════════════════════════════════════════════════════════════════
# 2. Every kind the SERVER itself uses is authorable. This is the direction that 400'd.
# ══════════════════════════════════════════════════════════════════════════════════════


def test_every_engine_call_site_kind_is_authorable():
    """A kind the engine evaluates but the route refuses is an uneditable live policy.

    `agent`, `skill` and `custom` were exactly this for ten days: enforced from three route
    handlers, seeded by the bootstrap, and rejected by the API that is supposed to govern
    them.
    """
    sites = _engine_call_site_kinds()
    offenders = {
        name: [k for k in kinds if k not in policies_route.RESOURCE_KINDS]
        for name, kinds in sites.items()
    }
    offenders = {k: v for k, v in offenders.items() if v}
    assert not offenders, (
        f"these route modules evaluate approval policy for kinds the authoring API refuses: "
        f"{offenders}. An operator cannot write, edit or replace a rule for them, so the "
        "only policy governing that act is whatever is already in the table. Add the kind "
        "to RESOURCE_KINDS."
    )


#: Authorable kinds with NO `evaluate()` call site, declared forward-looking WITH A REASON.
#:
#: THE REVERSE DIRECTION, and it is the more dangerous one. The defect this file was written
#: for produced a visible HTTP 400: a kind the engine enforced that the authoring API
#: refused. This is the opposite -- a kind an operator can author, save, and see listed,
#: which **nothing will ever evaluate**. It produces a policy that LOOKS enforced and is
#: inert, with no error anywhere. "A control that can never run is not a control."
#:
#: Found by a peer session auditing the fix for the first direction, which is why it is
#: here: closing one direction of a two-way mismatch reads as closing the mismatch.
#:
#: A REASON IS REQUIRED, not optional, so "no call site yet" reads as a decision rather
#: than an omission -- the same accounting-identity shape as `SectionOpener`'s stage
#: coverage, where a section either claims a stage or declares itself sectionless with a
#: stated reason. An entry added here without a real reason is visible in review; a kind
#: added to `RESOURCE_KINDS` and quietly forgotten is not.
FORWARD_DECLARED_KINDS = {
    "harness": (
        "Agent harness records are created through /harness, which does not yet call "
        "approval_policy_engine.evaluate(). Authorable so a policy can be staged before "
        "that call site lands; a rule written for it does NOT fire today."
    ),
    "memory": (
        "Memory resources are created through /memory, same position as harness: no "
        "evaluate() call site yet, so a rule written for it does NOT fire today."
    ),
    "model": (
        "ModelApprovalPanel.tsx creates approval REQUESTS with resource_kind 'model', and "
        "approval_requests.py routes them, but no handler calls "
        "approval_policy_engine.evaluate(kind='model') -- so model decisions are governed "
        "by the request/approve flow directly and NOT by an authorable policy rule. This "
        "is the entry that matters most as the Govern model module grows an act surface."
    ),
}

#: The wildcard is not a resource kind and never reaches `evaluate(kind=...)`.
_WILDCARD = "*"


def vocabulary_offenders(authorable, enforced, declared):
    """The three ways the authorable/enforced/declared sets can fail to reconcile. Pure.

    EXTRACTED SO THE IDENTITY CAN BE TESTED BY CROSSING ITS OWN BRANCHES. Mutation found
    this: with the real populations all three offender sets are EMPTY in the healthy state,
    so `assert not inert_undeclared` passed whether the set was computed or hardcoded to
    `set()`. Three separate mutations disabling one direction each all SURVIVED -- the
    identity was unfailable in exactly the way CLAUDE.md records as the most common gate
    defect here: a fixture that never crosses the branch.

    Returns `(inert_undeclared, now_enforced, orphaned)`:
      * inert_undeclared -- authorable, nothing evaluates it, nobody declared it. The
        dangerous one: an operator authors a rule, sees it listed, and it never fires.
      * now_enforced -- declared forward-looking but a call site now exists, so the
        declaration's own reason has gone false.
      * orphaned -- declared but not authorable, so the declaration is dead.
    """
    authorable, enforced, declared = set(authorable), set(enforced), set(declared)
    return (
        authorable - enforced - declared - {_WILDCARD},
        declared & enforced,
        declared - authorable,
    )


@pytest.mark.parametrize(
    "authorable,enforced,declared,expect",
    [
        # Healthy: everything reconciles.
        ({"a", "b", _WILDCARD}, {"a"}, {"b"}, (set(), set(), set())),
        # THE INERT-POLICY DEFECT: `c` is authorable, unevaluated, undeclared.
        ({"a", "b", "c", _WILDCARD}, {"a"}, {"b"}, ({"c"}, set(), set())),
        # A STALE DECLARATION: `b` is declared forward-looking but now has a call site.
        ({"a", "b"}, {"a", "b"}, {"b"}, (set(), {"b"}, set())),
        # AN ORPHANED DECLARATION: `z` is declared but nobody can author it.
        ({"a"}, {"a"}, {"z"}, (set(), set(), {"z"})),
        # All three at once, so no direction can mask another. Note `b` is DELIBERATELY in
        # two offender sets: it is declared, it is enforced (so the declaration is stale),
        # and it is not authorable (so the declaration is also dead). The sets are not
        # mutually exclusive and must not be made so -- my first expectation here said
        # `orphaned == {"z"}` and the test caught that, which is the fixture crossing the
        # branch properly rather than agreeing with me.
        ({"a", "c"}, {"a", "b"}, {"b", "z"}, ({"c"}, {"b"}, {"b", "z"})),
        # The wildcard is never an offender.
        ({_WILDCARD}, set(), set(), (set(), set(), set())),
    ],
)
def test_the_identity_detects_each_failure_mode_INDEPENDENTLY(
    authorable, enforced, declared, expect,
):
    """Crosses every branch with synthetic populations, which the real ones cannot.

    Without this the identity below is vacuous: its three sets are empty on a healthy
    repo, so disabling any one of them is invisible. Mutation-confirmed -- three survivors
    became three kills.
    """
    assert vocabulary_offenders(authorable, enforced, declared) == expect


def test_every_authorable_kind_either_FIRES_or_is_declared_forward_looking():
    """The accounting identity against the REAL populations: nothing silently inert.

    Every member of `RESOURCE_KINDS` is in exactly one of three sets -- the wildcard, a
    kind some route actually evaluates, or a kind explicitly declared forward-looking with
    a reason. A kind added to the authoring API without a call site fails here until
    someone decides which it is.

    The DETECTION logic is proven separately by
    `test_the_identity_detects_each_failure_mode_INDEPENDENTLY`, because on a healthy repo
    every offender set here is empty and this test alone cannot tell a working identity
    from a disabled one.
    """
    authorable = set(policies_route.RESOURCE_KINDS)
    enforced = {k for kinds in _engine_call_site_kinds().values() for k in kinds}

    # Guard against vacuity in both populations before drawing any conclusion from them.
    assert len(authorable) >= 8, f"RESOURCE_KINDS looks truncated: {sorted(authorable)}"
    assert len(enforced) >= 7, f"call-site extraction looks truncated: {sorted(enforced)}"

    inert_undeclared, now_enforced, orphaned = vocabulary_offenders(
        authorable, enforced, FORWARD_DECLARED_KINDS,
    )

    assert not inert_undeclared, (
        f"these kinds can be authored but nothing evaluates them: {sorted(inert_undeclared)}. "
        "An operator can write a rule, see it active, and it will never fire -- a policy "
        "that looks enforced and is inert, with no error anywhere. Either add an "
        "approval_policy_engine.evaluate(kind=...) call site, or declare it in "
        "FORWARD_DECLARED_KINDS with a reason saying so."
    )
    assert not now_enforced, (
        f"these kinds are declared forward-looking but now HAVE a call site: "
        f"{sorted(now_enforced)}. Remove them from FORWARD_DECLARED_KINDS -- the reason "
        "attached to each is now false."
    )
    assert not orphaned, (
        f"FORWARD_DECLARED_KINDS names kinds that are not in RESOURCE_KINDS: "
        f"{sorted(orphaned)}. Nothing can author them, so the declaration is dead."
    )


def test_every_forward_declaration_carries_a_real_reason():
    """A reason that is blank, or a placeholder, defeats the identity above.

    Without this, `FORWARD_DECLARED_KINDS = {"model": ""}` would satisfy every assertion in
    the test above while recording no decision at all -- the hand-kept-list failure in its
    subtlest form, where the list is present and the content is empty.
    """
    for kind, reason in FORWARD_DECLARED_KINDS.items():
        assert isinstance(reason, str), kind
        assert len(reason.strip()) >= 60, (
            f"the forward declaration for {kind!r} is {len(reason.strip())} chars. It must "
            "say WHY there is no call site and what the consequence is, because the whole "
            "point is that 'no call site' reads as a decision rather than an oversight."
        )
        # It must name the absence explicitly rather than describing the resource.
        assert "evaluate()" in reason or "evaluate(" in reason, (
            f"the reason for {kind!r} does not mention the missing evaluate() call, so a "
            "reader cannot tell what is absent."
        )


class _FakeTable:
    """Records writes instead of making them. No network, no table name needed."""

    def __init__(self) -> None:
        self.put_items: List[dict] = []
        self.update_calls: List[dict] = []

    def put_item(self, **kwargs):
        self.put_items.append(kwargs["Item"])
        return {}

    def update_item(self, **kwargs):
        self.update_calls.append(kwargs)
        values = kwargs["ExpressionAttributeValues"]
        return {"Attributes": {k.lstrip(":"): v for k, v in values.items()}}


@pytest.fixture
def table(monkeypatch) -> _FakeTable:
    fake = _FakeTable()
    monkeypatch.setattr(policies_route, "_table", lambda: fake)
    monkeypatch.setattr(
        policies_route.settings, "APPROVAL_POLICIES_TABLE_NAME", "fake-approval-policies"
    )
    return fake


_SEEDED_KINDS = sorted(
    {str(p.get("resource_kind")) for p in (getattr(bootstrap, "_DEFAULTS", None) or [])}
)


@pytest.mark.parametrize("kind", _SEEDED_KINDS)
def test_every_seeded_kind_can_be_created_through_the_real_route(kind, table):
    """Through `create_policy` itself, so the allow-list check at the top of it is the
    thing under test rather than a reimplementation of it."""
    item = policies_route.create_policy(
        policies_route.PolicyCreate(name=f"vocabulary probe {kind}", resource_kind=kind)
    )
    assert item["resource_kind"] == kind
    assert len(table.put_items) == 1


@pytest.mark.parametrize("kind", _SEEDED_KINDS)
def test_every_seeded_kind_can_be_edited_through_the_real_route(kind, table):
    """THE EXACT UI PATH THAT RETURNED 400.

    Secure -> Approval Policies -> Edit submits the whole row, `resource_kind` included, so
    saving a seeded policy without touching the dropdown sent the seeded kind back to
    `update_policy`. For `skill`, `custom` and `agent` that was
    `400 resource_kind must be one of [...]` -- a validation error on a value the server
    itself wrote.
    """
    out = policies_route.update_policy(
        "probe-policy-id", policies_route.PolicyUpdate(resource_kind=kind)
    )
    assert out["resource_kind"] == kind
    assert len(table.update_calls) == 1


def test_an_unlisted_kind_is_still_refused_on_both_paths(table):
    """The branch the tests above must CROSS to mean anything.

    If `RESOURCE_KINDS` were widened to accept everything, every assertion above would pass
    and the allow-list would be gone. This is the control that says it is still an
    allow-list -- and that a refused write writes NOTHING, so a 400 cannot leave a row
    behind.
    """
    bogus = "definitely-not-a-resource-kind"
    assert bogus not in policies_route.RESOURCE_KINDS
    with pytest.raises(HTTPException) as created:
        policies_route.create_policy(
            policies_route.PolicyCreate(name="probe", resource_kind=bogus)
        )
    assert created.value.status_code == 400
    with pytest.raises(HTTPException) as updated:
        policies_route.update_policy("probe-policy-id", policies_route.PolicyUpdate(resource_kind=bogus))
    assert updated.value.status_code == 400
    assert table.put_items == [] and table.update_calls == []
