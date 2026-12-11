"""EVERY GOVERN WRITE ENDPOINT DECLARES A ROLE, AND A MUTATING ONE IS NEVER `VIEWER`.

══════════════════════════════════════════════════════════════════════════════════════════
WHY THIS EXISTS
══════════════════════════════════════════════════════════════════════════════════════════

Operator direction, 2026-11-11: *"now that we are becoming a control plane, AVA has three
roles for the platform — admin, operator and read-only — so we would want to align our RBAC
to that in AVA Govern as well for whom can do what in the platform and take action."*

A control plane's answer to "who can take this action" has to be enforced, not documented.
`core.rbac` already models exactly those three roles — `VIEWER = 0`, `OPERATOR = 1`,
`ADMIN = 2`, compared monotonically (`user_role < min_role` → 403) — so the gap was never
the model. It was coverage.

MEASURED BEFORE THIS GATE EXISTED, by an `ast` parse of every module in
`src/api/routes/`: 111 Govern write endpoints, **0 unguarded**, but **7 gated at
`Role.VIEWER`**. And `require_role(Role.VIEWER)` is `user_role < 0`, which is never true —
**a gate that authenticates and then authorizes nothing**, drawing no line between the
platform's three roles. (It is NOT reachable by just anyone: see the precision note on
`test_no_mutating_govern_endpoint_is_gated_at_viewer`, which corrects an earlier and more
alarming wording of this same sentence.) Four of the seven were honest (POST-as-query
endpoints that write nothing; see `READ_ONLY_POSTS`). Three were not:

    POST   /govern/marketplace/subscriptions                    "Request a subscription"
    DELETE /govern/marketplace/subscriptions/{id}               "Unsubscribe from a resource"
    POST   /govern/marketplace/subscriptions/{id}/accept-...    "Accept the attestation/terms"

So a read-only user could take an entitlement action, remove someone else's entitlement,
and accept legal terms on the organisation's behalf. Raised to OPERATOR / OPERATOR / ADMIN.

══════════════════════════════════════════════════════════════════════════════════════════
WHY IT DERIVES THE POPULATION
══════════════════════════════════════════════════════════════════════════════════════════

A hand-kept list of "endpoints that need a role" is the same artefact as the thing it
checks, so it drifts in lockstep and pins nothing — this repo has recorded 29 such lists.
The population here is parsed out of the route modules with `ast`: every function carrying
a `@router.post/put/patch/delete` decorator, with the `require_role(Role.X)` level read
from its parameter defaults, which is how this codebase attaches it
(`_=Depends(require_role(Role.ADMIN))`).

`READ_ONLY_POSTS` is the one hand-kept list and it is a deliberate, NAMED exception set —
a POST that writes nothing. It is pinned by exact membership AND length, so widening it to
silence a real finding shows up as a diff rather than a passing test. That is the only
device available when the needed property ("does this handler mutate?") cannot be derived
from a signature.
"""

from __future__ import annotations

import ast
import re
from pathlib import Path

import pytest

ROUTES = Path(__file__).resolve().parents[1] / "src" / "api" / "routes"
CORE = Path(__file__).resolve().parents[1] / "src" / "core"
WRITE_VERBS = {"post", "put", "patch", "delete"}

#: The group-membership admin checks, which are NOT `require_role` and which this gate
#: reported as "no role declared" until 2026-11-12. Equivalence to `Role.ADMIN` is asserted
#: by `test_the_two_admin_checks_agree`, never assumed.
ADMIN_GROUP_CHECKS = {"require_admin", "require_admin_dev"}

#: ════════════════════════════════════════════════════════════════════════════════════════
#: WRITE ENDPOINTS OUTSIDE GOVERN THAT DECLARE NO ROLE AT ALL. This is DEBT, pinned.
#:
#: This gate used to look at Govern only, and "Govern" was `"govern" in path.name or
#: prefix.startswith("/govern")`. Measured 2026-11-12 with this file's own parser, after a
#: peer session pointed out the hole: **248 write endpoints exist and that predicate selected
#: 124 of them.** Half the route tree was outside the gate, and in that half sat 11 writes
#: with no `require_role` of any kind. So "0 unguarded" was true of the population and false
#: of the application.
#:
#: Not re-gated here, deliberately. Choosing a level for `POST /projects/generate` or
#: `DELETE /catalog/{entity_type}/{entity_id}` means deciding policy for modules whose flows
#: I have not read, and a guessed level that breaks a legitimate flow is worse than a named
#: gap. They are pinned by EXACT MEMBERSHIP instead, so the set can only shrink in a diff —
#: adding a twelfth unguarded write fails this file.
UNDECLARED_WRITES = {
    "/fsi/sign-app-token",
    "/langfuse-servers",
    "/langfuse-servers/{server_id}",
    "/projects/generate",
    "/catalog/import",
    "/catalog/lifecycle",
    "/catalog/seed/import",
    "/catalog/{entity_type}",
    "/catalog/{entity_type}/{entity_id}",
}

#: VIEWER-gated endpoints outside Govern that really do MUTATE — FIVE registry creates,
#: down from six on 2026-11-15 when `/agents` was raised to OPERATOR.
#:
#: Same reasoning as above, plus one observation that needs no policy call to state: each of
#: these has a sibling DELETE requiring OPERATOR. **Creating a governed record is cheaper
#: than removing one**, which is inverted whichever level turns out to be right. Raised to
#: the operator rather than silently changed, because a self-service "requester registers,
#: operator approves" flow would make VIEWER correct on create.
#:
#: THAT CONDITION HAS NOW BEEN TESTED FOR `/agents`, AND IT FAILED, which is why that entry
#: is gone. The flow does not hold in the default configuration:
#: `approval_policy_engine.evaluate()` returns `MODE_AUTO_APPROVE` when the policy store
#: reads cleanly and nothing matches, the create site maps that to `final_status="APPROVED"`,
#: and `enqueue_approval` runs only for `MODE_REQUIRE_APPROVAL`. So with no matching policy
#: the record is born APPROVED with NO queue row — there is no approver in the loop to be
#: the control. The remaining five share that code path and are very likely wrong for the
#: same reason; they are left pinned rather than swept because each sits in a module whose
#: flows have other owners, and `/identity-providers` in particular may warrant ADMIN rather
#: than OPERATOR on identity-layer grounds. Re-deriving the verdict per endpoint is the work,
#: not copying this one.
VIEWER_MUTATING_WRITES_OUTSIDE_GOVERN = {
    "/a2a",
    "/custom-resources",
    "/identity-providers",
    "/mcp",
    "/skills",
}

#: Read-shaped POSTs outside Govern: a body-carrying query that writes nothing. VIEWER is
#: correct on these, for the same reason it is correct on the four Govern ones below.
READ_ONLY_POSTS_OUTSIDE_GOVERN = {
    "/a2a/fetch-card",                       # fetches and returns a remote agent card
    "/approval-policies/match",              # returns which policies match
    "/identity-providers/test-discovery",    # probes an OIDC discovery document
    "/policies/{policy_id}/evaluate",        # returns an allow/deny decision
}

#: Govern WRITE-verb endpoints that mutate NOTHING — a POST used as a query because it
#: carries a request body. `VIEWER` is correct on these, and this repo already learned the
#: general rule the hard way: "a POST is NOT an act" (`fleet/attempt` wrote nothing, so a
#: count of POSTs overstated capability by 25 endpoints).
#:
#: Each entry must be justified by what the handler DOES, not by what is convenient.
READ_ONLY_POSTS = {
    "/govern/harness-policy/{harness_type}/evaluate",  # returns an allow/deny decision
    "/govern/marketplace/entitlement/check",           # returns entitlement state
    "/govern/path-jail/test",                          # tests a path against the jail
    "/govern/path-jail/test-pattern",                  # tests a pattern against the jail
}


def _write_endpoints() -> list[dict]:
    """Every write endpoint in `src/api/routes/`, with its required role level."""
    rows: list[dict] = []
    for path in sorted(ROUTES.glob("*.py")):
        src = path.read_text(encoding="utf8", errors="replace")
        tree = ast.parse(src)
        m = re.search(r'APIRouter\([^)]*prefix\s*=\s*["\']([^"\']+)["\']', src, re.S)
        # STRIP `/api/v1`. One router spells its prefix with the mount point already in it
        # (`multicloud.py`: `APIRouter(prefix="/api/v1/govern/multicloud")`), and the Govern
        # predicate below used to be `startswith("/govern")`, so that router's 13 write
        # endpoints were outside this gate's population ENTIRELY -- not failing it, not
        # listed by it, invisible to it. Found 2026-11-12 from the other end: the frontend
        # census could not resolve 11 `multicloudApi` call sites to any endpoint here.
        prefix = re.sub(r"^/api/v\d+", "", m.group(1)) if m else ""
        for node in ast.walk(tree):
            if not isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)):
                continue
            verbs, route_path = [], None
            for dec in node.decorator_list:
                if not isinstance(dec, ast.Call):
                    continue
                f = dec.func
                if isinstance(f, ast.Attribute) and f.attr.lower() in WRITE_VERBS:
                    verbs.append(f.attr.lower())
                    if dec.args and isinstance(dec.args[0], ast.Constant):
                        route_path = dec.args[0].value
            if not verbs:
                continue
            # TWO MECHANISMS, and a gate that knew only the first reported the second as
            # ungated. `core/rbac.py::require_role(Role.X)` compares an IntEnum LEVEL;
            # `core/security.py::require_admin` checks Cognito GROUP membership. 12 of
            # multicloud.py's 13 writes use the latter (counted: 13 write-verb decorators,
            # 12 `Depends(require_admin)`, 1 `Depends(require_role)`). They agree on admin --
            # `ADMIN_GROUP == "admin"` is the same group `rbac.py` maps to `Role.ADMIN` --
            # and `test_the_two_admin_checks_agree` asserts that rather than assuming it,
            # because the whole equivalence rests on one string in a third module.
            level, via = None, None
            for d in list(node.args.defaults) + list(node.args.kw_defaults or []):
                if d is None:
                    continue
                for sub in ast.walk(d):
                    if (isinstance(sub, ast.Call) and isinstance(sub.func, ast.Name)
                            and sub.func.id == "require_role" and sub.args):
                        a = sub.args[0]
                        level = a.attr if isinstance(a, ast.Attribute) else getattr(a, "id", None)
                        via = "require_role"
                    elif isinstance(sub, ast.Name) and sub.id in ADMIN_GROUP_CHECKS:
                        level, via = "ADMIN", sub.id
            rows.append({
                "module": path.name,
                "verbs": sorted(set(verbs)),
                "path": (prefix or "") + (route_path or ""),
                "handler": node.name,
                "role": level,
                "via": via,
                "govern": "govern" in path.name or (prefix or "").startswith("/govern"),
            })
    return rows


@pytest.fixture(scope="module")
def endpoints() -> list[dict]:
    return _write_endpoints()


@pytest.fixture(scope="module")
def govern(endpoints) -> list[dict]:
    return [r for r in endpoints if r["govern"]]


def test_the_parse_reaches_a_real_population(endpoints, govern):
    """Guards the walk itself.

    A broken glob or a parse failure would make every assertion below vacuous — which is
    exactly how a scan silently stops scanning. Floors rather than exact counts, so adding
    endpoints does not fail this, but losing the parse does.
    """
    assert len(endpoints) > 200, f"only {len(endpoints)} write endpoints parsed"
    assert len(govern) > 100, f"only {len(govern)} Govern write endpoints parsed"
    # And a known endpoint is present, so a prefix-resolution bug cannot hide everything.
    paths = {r["path"] for r in govern}
    assert "/govern/enforcement/model-deny-apply" in paths

    # The router whose prefix carries its own `/api/v1`. Named explicitly because it was
    # excluded from this population for this gate's entire life, and a floor of ">100"
    # cannot notice 14 missing endpoints.
    assert "/govern/multicloud/configure/azure" in paths, (
        "multicloud.py's writes are not enrolled: its prefix is /api/v1/govern/multicloud, "
        "so an unnormalised startswith('/govern') excludes the whole module"
    )
    assert any(r["module"] == "multicloud.py" for r in govern)


def test_the_population_is_the_whole_route_table(endpoints, govern):
    """The gate's reach, asserted — not just its verdict.

    A gate that selects half the tree and reports "0 unguarded" is reporting on its own
    selection. Measured here so the SPLIT is visible rather than implied: if the Govern
    predicate starts matching everything or nothing, this fails before any verdict does.
    """
    outside = [r for r in endpoints if not r["govern"]]
    assert len(endpoints) > 240, f"only {len(endpoints)} write endpoints parsed"
    # Both halves must be substantial. The real numbers on 2026-11-12 were 124 / 124.
    assert len(govern) > 100, f"only {len(govern)} Govern writes"
    assert len(outside) > 100, f"only {len(outside)} non-Govern writes — predicate too wide?"


def test_no_write_endpoint_anywhere_lacks_a_role_except_the_named_debt(endpoints):
    """EVERY write in `src/api/routes/`, not only the Govern half.

    The exemption is a NAMED set pinned by exact membership, so it cannot absorb a new
    offender: a twelfth undeclared write fails, and an entry that gets fixed also fails
    until it is removed. Both directions, because a stale exemption silently excuses the
    next endpoint added at that path.
    """
    undeclared = {r["path"] for r in endpoints if r["role"] is None}
    assert undeclared - UNDECLARED_WRITES == set(), (
        "write endpoints with NO role declared and not in the named debt set:\n  "
        + "\n  ".join(sorted(undeclared - UNDECLARED_WRITES))
    )
    assert UNDECLARED_WRITES - undeclared == set(), (
        "UNDECLARED_WRITES lists paths that now declare a role (or no longer exist) — "
        "remove them so the set keeps shrinking:\n  "
        + "\n  ".join(sorted(UNDECLARED_WRITES - undeclared))
    )
    # And the Govern half specifically has none, which is the property b6e25e74 established.
    assert {r["path"] for r in endpoints if r["govern"] and r["role"] is None} == set()


def test_no_mutating_write_anywhere_is_gated_at_viewer_except_the_named_debt(endpoints):
    """The same accounting identity for VIEWER, over the whole tree.

    Every VIEWER-gated write must be in exactly one of three named sets: it writes nothing
    (the two READ_ONLY_POSTS sets), or it is known debt whose level is undecided
    (VIEWER_MUTATING_WRITES_OUTSIDE_GOVERN). Nothing may be VIEWER-gated and unaccounted for.
    """
    accounted = (
        READ_ONLY_POSTS
        | READ_ONLY_POSTS_OUTSIDE_GOVERN
        | VIEWER_MUTATING_WRITES_OUTSIDE_GOVERN
    )
    viewer = {r["path"] for r in endpoints if r["role"] == "VIEWER"}
    assert viewer - accounted == set(), (
        "VIEWER-gated write endpoints accounted for by nothing:\n  "
        + "\n  ".join(sorted(viewer - accounted))
    )
    stale = accounted - viewer
    assert stale == set(), (
        "paths exempted as VIEWER-gated that are no longer VIEWER-gated (or no longer "
        "exist) — remove them, or the exemption outlives the thing it excused:\n  "
        + "\n  ".join(sorted(stale))
    )


def test_the_viewer_create_debt_set_may_only_shrink():
    """A CARDINALITY PIN on the debt set, because the exemption is otherwise self-service.

    FOUND BY MUTATION, and it defeated the gate below before this existed. Re-pointing
    `POST /agents` back to the viewer level AND re-adding `"/agents"` to the debt set passes
    BOTH other tests in this file: the accounting identity is satisfied (the path is
    accounted for) and the invariant below skips it (the path is exempt). Two gates, one
    line of diff, silent — every test in the file stayed green and nothing fired. (That
    count is spelled in words on purpose: written as digits beside the word "passed" it
    parses as a pytest summary line, and it polluted the mutation harness's own grader.)

    That is this repo's most-repeated gate defect in its less obvious direction. The
    recorded form is "deleting an entry from a hand-kept list passes"; this is ADDING one,
    which buys a blanket exemption from every gate that consults the list. A debt list has
    to be a ratchet in both directions or it is a way to make a finding go away.

    So the membership is pinned EXACTLY. Removing an entry (deciding a level, as `/agents`
    was on 2026-11-15) means editing this list and this number together, in a diff a
    reviewer sees. Adding one fails here, which is the point: a new VIEWER-gated mutating
    create must be argued for, not excused.
    """
    assert VIEWER_MUTATING_WRITES_OUTSIDE_GOVERN == {
        "/a2a",
        "/custom-resources",
        "/identity-providers",
        "/mcp",
        "/skills",
    }, (
        "the VIEWER-create debt set changed. It may only SHRINK, as a level is decided per "
        "endpoint. If you ADDED one, gate the endpoint instead — an exemption here silences "
        "every other test in this file for that path."
    )
    # Stated as a number as well as a set: a cardinality assertion is what makes a quiet
    # one-line growth impossible to miss in a failure message.
    assert len(VIEWER_MUTATING_WRITES_OUTSIDE_GOVERN) == 5
    # `/agents` was in this set until 2026-11-15 and is the worked example of it shrinking.
    # Pinned as a negative so the decision cannot be quietly undone by re-listing it.
    assert "/agents" not in VIEWER_MUTATING_WRITES_OUTSIDE_GOVERN


def test_a_create_draws_a_role_line_whenever_its_sibling_delete_does(endpoints):
    """If DELETING a resource requires a role, CREATING it may not require none.

    The observation was already written down as the reason the six registry creates were
    pinned as debt above ("Creating a governed record is cheaper than removing one, which is
    inverted whichever level turns out to be right"). It was PROSE, so it constrained
    nothing: `/agents` sat inverted against its own sibling for as long as the comment
    describing the inversion existed. This turns it into a property.

    WHAT THIS DELIBERATELY DOES *NOT* ASSERT, because the first version of it did and was
    WRONG. "The create level must be >= the delete level" sounds like the same rule and is
    not. Run against the tree it failed on two pairs that are deliberate design:

        govern_validation.py: POST /govern/validation/panels   OPERATOR, DELETE ADMIN
        policies.py:          POST /policies/engines           OPERATOR, DELETE ADMIN

    A stricter DELETE is a legitimate choice — destroying a validation panel discards an
    audit artifact, and deleting a policy engine removes an enforcement control, so both are
    less reversible than creating one. Flagging them would have reported two considered
    decisions as defects to make room for a rule nobody needed.

    The defensible property is narrower, and it is exactly the shape of the `/agents` defect:
    `Role.VIEWER` is 0 and `require_role` refuses `user_role < min_role`, so a viewer-gated
    write authenticates the caller and then draws NO line between the three roles. A delete
    that distinguishes roles beside a create that distinguishes none is incoherent whichever
    level is right for the create. The create does not have to MATCH the delete; it has to
    draw a line at all.

    THE POPULATION IS DERIVED, twice over. The endpoint rows come from the same `ast` walk
    of every file in `src/api/routes/` that the rest of this file uses, and the PAIRING is
    derived too — a collection-root POST at path `P` is matched to a DELETE at `P/{...}` in
    the SAME module. Neither the modules, the pairs, nor the roles are hand-listed, so a new
    router with this inversion fails here on the day it is added, and a renamed path cannot
    silently drop out of the population.

    THE EXEMPTION SHRINKS ITSELF, which is the point. It is
    `VIEWER_MUTATING_WRITES_OUTSIDE_GOVERN` — the debt set — not a second hand-kept list. So
    every entry removed from that set as its level is decided automatically comes under this
    invariant, and the two cannot drift apart because there is only one list.
    """
    from core.rbac import Role

    def level(name: str | None) -> int | None:
        return int(Role[name]) if name in Role.__members__ else None

    by_module: dict[str, list[dict]] = {}
    for r in endpoints:
        by_module.setdefault(r["module"], []).append(r)

    pairs: list[tuple[str, dict, dict]] = []
    for module, rows in by_module.items():
        for c in (r for r in rows if "post" in r["verbs"]):
            for d in (r for r in rows if "delete" in r["verbs"]):
                if c["path"] and d["path"].startswith(c["path"] + "/{"):
                    pairs.append((module, c, d))

    # GUARDS ON THE DERIVATION ITSELF. A pairing rule that matched nothing would make every
    # assertion below vacuously true, which is this repo's most-repeated gate defect.
    assert pairs, "the create/delete pairing rule matched nothing — the population is empty"
    assert len(pairs) > 10, f"suspiciously few pairs derived: {len(pairs)}"
    # A worked example, so a regression in the pairing fails HERE with a named endpoint
    # rather than by quietly shrinking the population to something that passes.
    assert any(
        c["path"] == "/agents" and d["path"] == "/agents/{agent_id}" for _, c, d in pairs
    ), "the /agents create/delete pair is not in the derived population"

    offenders = []
    for module, c, d in pairs:
        # Named debt, pinned by the VIEWER accounting identity above. Remove an entry there
        # and this invariant starts enforcing it — no second list to keep in step.
        if c["path"] in VIEWER_MUTATING_WRITES_OUTSIDE_GOVERN:
            continue
        create_level, delete_level = level(c["role"]), level(d["role"])
        # An endpoint with no declared role at all is UNDECLARED_WRITES' business, not this
        # test's. Skipping it here is not tolerance: that set is pinned by exact membership.
        if create_level is None or delete_level is None:
            continue
        # The create draws no line (VIEWER == 0) while the delete draws one. NOT
        # `create_level < delete_level` — see the docstring for the two deliberate
        # stricter-delete pairs that formulation wrongly flagged.
        if create_level == int(Role.VIEWER) and delete_level > int(Role.VIEWER):
            offenders.append(
                f"{module}: POST {c['path']} is {c['role']}, which distinguishes no role, "
                f"but its sibling DELETE {d['path']} requires {d['role']}"
            )

    assert offenders == [], (
        "a collection create draws no role line while the delete of the same resource "
        "does, so registering a governed record distinguishes nobody while removing one "
        "does:\n  " + "\n  ".join(sorted(offenders))
    )


def test_the_viewer_claim_cannot_silently_revert():
    """A RATCHET on the wording, not just a correction.

    "`require_role(Role.VIEWER)` refuses nobody" was wrong, and wrong in the direction that
    overstates a vulnerability. Correcting it is not enough: this repo's worst recorded
    failure mode is a false sentence written as the explanation of a fix, which the next
    author then restates in a rendered string. The claim reached EIGHT sites in under a day,
    including the assertion message this very file prints on failure.

    `not in` cannot be used here, because a good correction QUOTES what it supersedes --
    both surviving occurrences are inside a sentence explaining that the phrase was false.
    So the assertion is on ORDER, the device CLAUDE.md prescribes for a claim that lives in
    a comment: the corrected statement must appear BEFORE the stale phrase in the file. A
    bare restatement, with no correction above it, fails.

    Adopted from a peer session's suggestion during this change: pin the superseded spelling
    as a negative alongside the positive, so a past falsehood becomes unreturnable rather
    than merely absent today.
    """
    stale = "refuses nobody"
    for path in (
        Path(__file__),
        ROUTES / "govern_marketplace.py",
    ):
        src = path.read_text(encoding="utf8", errors="replace")
        if stale not in src:
            continue
        # The corrected claim must be stated before the stale phrase is quoted.
        corrected = min(
            (i for i in (src.find("authenticates"), src.find("authorizes nothing"),
                         src.find("declares no role"), src.find("overstated it"))
             if i != -1),
            default=-1,
        )
        assert corrected != -1, f"{path.name} quotes {stale!r} with no correction present"
        assert corrected < src.index(stale), (
            f"{path.name} states {stale!r} before correcting it — a reader meets the false "
            "claim first, which is how it propagated to eight sites in the first place"
        )


def test_the_two_admin_checks_agree(govern):
    """`require_admin` is only as good as ADMIN here if it refuses the same people.

    Two independent authorization mechanisms exist and 12 Govern writes use the second one:

        core/rbac.py      require_role(Role.ADMIN)  -> compares an IntEnum LEVEL
        core/security.py  require_admin             -> checks Cognito GROUP membership

    Treating the group check as ADMIN (which `_write_endpoints` now does) is sound ONLY
    because both read `cognito:groups` and the group they accept is the same string. That is
    one literal in a third module, `core/cognito_groups.py`, and nothing asserted it — so
    renaming that group would have silently downgraded 13 endpoints from admin-only to
    "whatever group nobody is in", while this gate kept reporting them as ADMIN.
    """
    groups_src = (CORE / "cognito_groups.py").read_text(encoding="utf8")
    admin_group = re.search(r'^ADMIN_GROUP\s*=\s*["\']([^"\']+)["\']', groups_src, re.M)
    assert admin_group, "ADMIN_GROUP is no longer a module-level literal"

    rbac_src = (CORE / "rbac.py").read_text(encoding="utf8")
    # The group -> level mapping, as rbac.py actually writes it.
    assert re.search(
        rf'if ["\']{re.escape(admin_group.group(1))}["\'] in groups:\s*\n\s*return Role\.ADMIN',
        rbac_src,
    ), (
        f"rbac.py does not map the {admin_group.group(1)!r} group to Role.ADMIN, so "
        "require_admin and require_role(Role.ADMIN) no longer refuse the same callers"
    )

    # And the equivalence is load-bearing: some Govern write really does rely on it.
    via_group = [r for r in govern if r["via"] in ADMIN_GROUP_CHECKS]
    assert via_group, "no Govern write uses the group check; this test is now vacuous"
    assert all(r["role"] == "ADMIN" for r in via_group)


def test_every_govern_write_endpoint_declares_a_role(govern):
    """No Govern write endpoint may ship without a role gate at all."""
    unguarded = [f"{','.join(r['verbs']).upper()} {r['path']} ({r['module']}::{r['handler']})"
                 for r in govern if r["role"] is None]
    assert unguarded == [], (
        "Govern write endpoints with NO require_role gate:\n  " + "\n  ".join(unguarded)
    )


def test_no_mutating_govern_endpoint_is_gated_at_viewer(govern):
    """`require_role(Role.VIEWER)` authenticates but AUTHORIZES NOTHING.

    This is the defect this file was created for. A VIEWER gate on a mutating endpoint LOOKS
    like access control in review and in a diff, and draws no distinction between the
    platform's three roles: the check is `if user_role < min_role`, `Role.VIEWER` is 0, and
    `_extract_role` only ever returns VIEWER/OPERATOR/ADMIN, so `user_role < 0` is never
    true and every authenticated caller passes.

    PRECISION MATTERS HERE, and an earlier wording of this docstring got it wrong. It said
    the gate "refuses nobody". That is false and it is false in the direction that
    overstates a vulnerability: `_extract_role` runs FIRST and raises 401 "Missing
    authorization token" with no bearer header, and 401 "Invalid token" on a failed decode,
    both outside the dev-auth branch. So the gate refuses every UNAUTHENTICATED caller and
    merely fails to separate authenticated ones. Corrected 2026-11-12 after a peer session
    read `core/rbac.py` and challenged the claim — in a repo whose worst recorded failure
    mode is a false sentence propagating from a comment into rendered strings, a test's own
    failure message asserting "anyone can reach this" would be exactly that.
    """
    viewer = [r for r in govern if r["role"] == "VIEWER"]
    offenders = [
        f"{','.join(r['verbs']).upper()} {r['path']} ({r['module']}::{r['handler']})"
        for r in viewer if r["path"] not in READ_ONLY_POSTS
    ]
    assert offenders == [], (
        "mutating Govern endpoints gated at VIEWER, which authenticates but does not "
        "distinguish read-only from operator or admin:\n  "
        + "\n  ".join(offenders)
        + "\n\nEither raise the gate, or — if the handler truly writes nothing — add the "
          "path to READ_ONLY_POSTS with a comment saying what it returns."
    )


def _viewer_offenders(rows: list[dict]) -> list[str]:
    """The VIEWER check, extracted so it can be exercised against known inputs.

    EXTRACTED AFTER A SURVIVING MUTATION. Emptying the offender filter inline
    (`for r in viewer if False`) left this suite GREEN: nothing proved the check could
    FIRE, only that it found nothing on the current tree — and a check that matches
    nothing is indistinguishable from a check that cannot match. This repo has shipped
    exactly that (a jargon scan whose pattern had stopped matching anything, and was
    therefore free to delete).
    """
    return [
        f"{','.join(r['verbs']).upper()} {r['path']} ({r['module']}::{r['handler']})"
        for r in rows
        if r["role"] == "VIEWER" and r["path"] not in READ_ONLY_POSTS
    ]


def test_the_viewer_detector_FIRES_on_a_known_offender():
    """The detector is run against a synthetic offender and a synthetic exemption.

    Without this, `test_no_mutating_govern_endpoint_is_gated_at_viewer` passing means only
    "no offender was found", which is also what a broken detector reports.
    """
    offender = {
        "module": "govern_fake.py", "verbs": ["post"], "handler": "do_a_write",
        "path": "/govern/fake/thing", "role": "VIEWER", "govern": True,
    }
    assert _viewer_offenders([offender]) == [
        "POST /govern/fake/thing (govern_fake.py::do_a_write)"
    ]
    # An exempted read-only POST must NOT be reported...
    exempt = {**offender, "path": "/govern/path-jail/test"}
    assert _viewer_offenders([exempt]) == []
    # ...and neither must a properly-gated endpoint.
    gated = {**offender, "role": "OPERATOR"}
    assert _viewer_offenders([gated]) == []


def test_no_mutating_govern_endpoint_is_gated_at_viewer_via_the_shared_detector(govern):
    """Same property as above, through the extracted detector the self-test exercises."""
    assert _viewer_offenders(govern) == []


def test_the_read_only_exception_list_is_pinned_and_still_accurate(govern):
    """The one hand-kept list, pinned BOTH ways so it cannot be quietly widened.

    Exact membership and length: adding a path to silence a real finding is then a visible
    diff against an assertion, not a green test. And every entry must still EXIST as a
    VIEWER-gated endpoint — a stale exemption is how an exception list outlives the thing
    it excused.
    """
    assert len(READ_ONLY_POSTS) == 4
    assert READ_ONLY_POSTS == {
        "/govern/harness-policy/{harness_type}/evaluate",
        "/govern/marketplace/entitlement/check",
        "/govern/path-jail/test",
        "/govern/path-jail/test-pattern",
    }
    viewer_paths = {r["path"] for r in govern if r["role"] == "VIEWER"}
    stale = READ_ONLY_POSTS - viewer_paths
    assert stale == set(), (
        f"exempted paths that are no longer VIEWER-gated write endpoints: {sorted(stale)}. "
        "Remove them from READ_ONLY_POSTS."
    )


def test_the_three_marketplace_mutations_carry_their_intended_roles(govern):
    """The specific fix, pinned as values.

    Named rather than left to the generic rule above, because the OPERATOR/OPERATOR/ADMIN
    split is a deliberate policy decision: subscribe and unsubscribe are reversible
    operational actions, while accepting an attestation is a legal commitment made on the
    organisation's behalf. A future edit that flattens all three to one level should have
    to come here and change a stated intent.
    """
    by_path = {}
    for r in govern:
        by_path.setdefault(r["path"], set()).add(r["role"])

    assert "OPERATOR" in by_path.get("/govern/marketplace/subscriptions", set())
    assert "OPERATOR" in by_path.get("/govern/marketplace/subscriptions/{subscription_id}", set())
    accept = by_path.get("/govern/marketplace/subscriptions/{subscription_id}/accept-attestation", set())
    assert accept == {"ADMIN"}, (
        f"accepting an attestation is a legal commitment and must be ADMIN, got {accept}"
    )


def test_role_levels_are_the_platforms_three_and_are_ordered(govern):
    """Only the platform's three roles may appear, and the enum must stay monotonic.

    The whole gate rests on `VIEWER < OPERATOR < ADMIN` being comparable integers. A
    refactor to string roles, or a fourth level, changes what every assertion here means.
    """
    from core.rbac import ROLE_MAP, Role

    assert [Role.VIEWER, Role.OPERATOR, Role.ADMIN] == sorted(
        [Role.ADMIN, Role.VIEWER, Role.OPERATOR]
    ), "Role must remain an ordered IntEnum"
    assert int(Role.VIEWER) == 0 and int(Role.OPERATOR) == 1 and int(Role.ADMIN) == 2
    assert set(ROLE_MAP) == {"viewer", "operator", "admin"}

    seen = {r["role"] for r in govern if r["role"] is not None}
    assert seen <= {"VIEWER", "OPERATOR", "ADMIN"}, f"unexpected role levels: {seen}"
