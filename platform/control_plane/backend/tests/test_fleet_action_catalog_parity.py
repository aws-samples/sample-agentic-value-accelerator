"""THE GATE THAT DID NOT EXIST: the fleet-action catalog has exactly one copy.

WHAT THIS REPLACES
------------------
An action's label and its achievability tier lived in THREE places:

  1. the backend catalog rows in ``services/govern_fleet_actions_service.py``;
  2. a ``FLEET_ACTIONS`` array in ``frontend/src/components/govern/EmergencyControls.tsx``,
     carrying its own ``label`` per card plus ``howItWorks`` prose that made its own
     capability claims;
  3. the module docstring of that same component, which restated the tiers and named every
     action in each one.

Nothing could fail when they disagreed, and they had already disagreed in the way that
matters. The backend said throttle was not achievable because "Neither Bedrock nor
AgentCore exposes a settable invocation rate"; that is FALSE - six
``*GatewayRateLimit*`` operations exist - and the frontend restated it twice, once as a
card string ("AWS exposes no such control for an agent, a runtime or a fleet") and once in
the docstring tier list. Copies 2 and 3 are gone; this file and
``frontend/src/tests/test_fleet_action_catalog_parity.test.ts`` are what keep them gone.

WHY THE GATE LIVES IN BOTH LANGUAGES
------------------------------------
Because the two sides are edited by different changes. A backend change that adds an enum
member runs pytest and not vitest; a frontend change that drops a presentation key runs
vitest and not pytest. A gate present on only one side is absent exactly when the other
side is the one being edited.

WHAT IS NOT ASSERTED HERE, DELIBERATELY
---------------------------------------
No count. Not "thirteen actions", not "four live". The assertions are SET EQUALITIES and
SUBSET relations derived from ``FleetActionId`` and from the catalog's own rows, because a
gate that pins a number has to be edited by the change it is supposed to be guarding - and
an author who edits it to 13 without adding the rows gets a green gate. The literal ``11``
that two other tests asserted was exactly that gate, and it had to be changed by this work.

HOW THE TYPESCRIPT IS READ
--------------------------
By parsing the source text, not by importing it. ``EmergencyControls.tsx`` is a React
component and the frontend's vitest config has no DOM, so neither language can import it;
parsing is the only way either side can see those declarations. Every parser below asserts
it found something, so a renamed declaration fails as "the parser found nothing" rather
than passing over an empty set - which is the shape an unfailable gate takes.
"""

from __future__ import annotations

import pathlib
import re
from typing import Dict, List, Set, Tuple

from models.govern_fleet_actions import (
    Achievability,
    FleetActionCatalogRow,
    FleetActionId,
)
from services.govern_fleet_actions_service import GovernFleetActionsService

REGION = "us-east-1"

_CONTROL_PLANE = pathlib.Path(__file__).resolve().parents[2]
_SERVICE_PY = (
    _CONTROL_PLANE / "backend" / "src" / "services" / "govern_fleet_actions_service.py"
)
_CONTROLS_TSX = (
    _CONTROL_PLANE / "frontend" / "src" / "components" / "govern" / "EmergencyControls.tsx"
)
_API_CLIENT_TS = _CONTROL_PLANE / "frontend" / "src" / "api" / "client.ts"
_KILLSWITCH_ROUTES = (
    _CONTROL_PLANE / "backend" / "src" / "api" / "routes" / "govern_agent_killswitch.py"
)
_CONTROL_AUDIT = (
    _CONTROL_PLANE / "backend" / "src" / "services" / "govern_control_audit_service.py"
)

#: The role-occupancy figures the role-isolation migration invalidated on 2026-10-29.
#:
#: Re-measured that day (ListAgentRuntimes paginated to exhaustion plus one GetAgentRuntime
#: per runtime, 31 runtimes, 0 errors): 31 AgentCore runtimes on 27 distinct execution
#: roles, maximum occupancy THREE, and the role that carried thirteen now carries ONE.
#:
#: These are policed as ABSENCES in the places a USER or an AUDIT RECORD can see, which is a
#: deliberately narrower scope than "the whole repo". The same sentence is still present as
#: a CODE COMMENT in roughly twenty backend modules; that is a real debt and is reported,
#: but a comment nobody renders is a different severity from a number served in an OpenAPI
#: description or stamped onto every audit record - and those are the two that were found
#: and fixed here.
_STALE_OCCUPANCY = ("38 agents", "18 roles", "18 execution roles", "carries 13", "13 agents")

#: Presentation fields the component is EXPECTED to declare, pinned as an exact set and
#: cross-checked against a parse of the interface itself (see
#: ``test_the_presentation_interface_declares_exactly_the_presentation_fields``). This is a
#: pin against an INDEPENDENTLY PARSED population rather than a membership loop, so it
#: closes both directions: a field dropped from the interface and an entry dropped from
#: here each produce a set inequality.
_PRESENTATION_FIELDS = frozenset(
    {
        "icon",
        "intent",
        "severity",
        "category",
        "purpose",
        "cedarPattern",
        "whereItApplies",
        "useCases",
        "learnMoreUrl",
    }
)

#: EACH NEEDLE IS ANCHORED TO ITS OWN RENDER SITE, not to the bare ``{row.label}``.
#: Caught by mutation: replacing the CARD title with a literal left the bare substring
#: satisfied by the DETAIL title two hundred lines away, so the gate stayed green over a
#: grid of hardcoded titles. A presence assertion on a string that appears more than once
#: proves only that one of them survives.
#:
#: Hoisted out of the test body on 2026-11-09 so its size can be pinned. Inline, it was its
#: own population: deleting the ``visibleRows.map(row =>`` entry left the file green
#: (mutation-confirmed), because the loop and the expectation were the same tuple.
_CATALOG_RENDER_SITES = (
    (
        '<div className="text-[11px] font-semibold text-slate-800 leading-tight">{row.label}</div>',
        "the CARD title must come from the catalog row",
    ),
    (
        '<div className="text-sm font-semibold text-slate-900">{row.label}</div>',
        "the DETAIL title must come from the catalog row",
    ),
    (
        "ACHIEVABILITY_CHIP[achievabilityKey(row.achievable)]",
        "the tier chip must be derived from the row's achievable field",
    ),
    ("unavailableExplanation(row)", "the reason shown instead of a button is row.missing"),
    (
        '<span className="font-semibold">Mechanism: </span>{row.mechanism}',
        "a LIVE card states the backend's mechanism, not its own",
    ),
    (
        '<span className="font-semibold">The write that does exist: </span>{row.mechanism}',
        "an AUTHORING-ONLY card states the backend's mechanism too",
    ),
    (
        '<span className="font-semibold">Where the capability does exist: </span>{row.alternative}',
        "the 'where it does exist' pointer is the backend's",
    ),
    (
        "visibleRows.map(row =>",
        "the grid must iterate the CATALOG; iterating a local array is how the "
        "frontend reacquires the action set",
    ),
)

#: The specific false sentences, pinned so they cannot come back. Each one was TRUE when
#: written and became false later, which is why a generic rule would not have caught them.
#:
#: Hoisted out of the test body on 2026-11-09 for the same reason as the tuple above:
#: deleting the ``"Kill All Agents"`` pair left the file green (mutation-confirmed), so the
#: ban on the single string that had actually reached users was removable in one line.
_CORRECTED_CLAIMS = (
    (
        "AWS exposes no such control for an agent, a runtime or a fleet",
        "six *GatewayRateLimit* operations exist and are settable; the real limit is "
        "that they govern GATEWAY tool calls and not InvokeAgentRuntime",
    ),
    (
        "Throttle Fleet",
        "the mechanism rate-limits gateway tool calls, so a fleet-wide label "
        "overstates its scope",
    ),
    (
        "Kill All Agents",
        "the scope word is derived from the measured blast radius by "
        "GovernFleetActionsService._kill_label",
    ),
    (
        "one role carries 13",
        "role isolation ended that; occupancy is measured per request and reported in "
        "BlastRadius",
    ),
    (
        "38 agents share 18 roles",
        "same - re-measured 2026-10-29 as 31 runtimes on 27 roles, and NOT written "
        "into any rendered string",
    ),
    (
        "AWS exposes no way to list live runtime sessions",
        "the catalog row says this with its method attached; the frontend must not "
        "carry a second copy of an AWS capability claim",
    ),
)


# ───────────────────────────────── the parsers ─────────────────────────────────


def _read(path: pathlib.Path) -> str:
    assert path.is_file(), f"{path} does not exist; this gate is pointed at the wrong file"
    return path.read_text(encoding="utf-8")


def _block(source: str, opener: str, closer: str, what: str) -> str:
    """The text between `opener` and the first `closer` after it.

    Asserts both markers exist. A gate that silently returns '' when a declaration is
    renamed is a gate that passes for the wrong reason.
    """
    start = source.find(opener)
    assert start >= 0, f"{what}: could not find {opener!r}. Update this parser."
    rest = source[start + len(opener):]
    end = rest.find(closer)
    assert end >= 0, f"{what}: found {opener!r} but no {closer!r} after it."
    return rest[:end]


def _ts_union_ids() -> List[str]:
    """`export type FleetActionId = 'a' | 'b' | ...` in frontend/src/api/client.ts."""
    block = _block(
        _read(_API_CLIENT_TS),
        "export type FleetActionId =",
        ";",
        "the TypeScript FleetActionId union",
    )
    ids = re.findall(r"'([a-z0-9-]+)'", block)
    assert ids, "parsed no members out of the TypeScript FleetActionId union"
    return ids


def _presentation_keys() -> List[str]:
    """The keys of `ACTION_PRESENTATION` in EmergencyControls.tsx.

    The map is written one quoted key per line at column 2 specifically so this parse is
    unambiguous; the component's own comment says so.
    """
    block = _block(
        _read(_CONTROLS_TSX),
        "const ACTION_PRESENTATION: Record<FleetActionId, ActionPresentation> = {",
        "\n};",
        "the frontend ACTION_PRESENTATION map",
    )
    keys = re.findall(r"^  '([a-z0-9-]+)': \{", block, re.MULTILINE)
    assert keys, "parsed no keys out of ACTION_PRESENTATION"
    return keys


def _live_handler_ids() -> List[str]:
    """The `case '<id>':` arms of `call()` in `LiveActionPanel`.

    Bounded at the `No live handler for` throw, which is the switch's own default arm and
    therefore a stable terminator that cannot drift away from the cases above it.
    """
    block = _block(
        _read(_CONTROLS_TSX),
        "switch (actionId) {",
        "No live handler for",
        "the live-action switch in EmergencyControls.tsx",
    )
    ids = re.findall(r"case '([a-z0-9-]+)':", block)
    assert ids, "parsed no case arms out of the live-action switch"
    return ids


def _catalog_labels() -> Dict[str, str]:
    """action id -> label, parsed out of the SERVICE SOURCE rather than the response.

    Parsed from source on purpose. The label-leak assertion needs the exact literal a
    reader of that file would copy, and reading it from `catalog()` would also pass if the
    label were assembled at runtime from a constant the frontend could equally hold.
    """
    source = _read(_SERVICE_PY)
    chunks = source.split("FleetActionCatalogRow(")[1:]
    assert chunks, "found no FleetActionCatalogRow( constructions in the service"
    out: Dict[str, str] = {}
    for chunk in chunks:
        m_action = re.search(r"action=FleetActionId\.([A-Z_]+)", chunk)
        m_label = re.search(r'^\s*label="([^"]+)",$', chunk, re.MULTILINE)
        assert m_action, "a catalog row has no action=FleetActionId.X"
        assert m_label, (
            f"row {m_action.group(1)} has no single-line label=\"...\". If a label became a "
            "multi-line implicit concatenation this parser must be updated rather than "
            "allowed to skip the row."
        )
        out[FleetActionId[m_action.group(1)].value] = m_label.group(1)
    return out


def _declared_fields(decl: str) -> Set[str]:
    """The field names declared in a TypeScript interface BODY.

    Split out from the file read so the non-vacuity test can run the real extraction over a
    synthetic declaration. Without that, the capability-field gate below would be satisfied
    by an extractor that had stopped finding anything.
    """
    return set(re.findall(r"^\s*([A-Za-z_][A-Za-z0-9_]*)\??:", decl, re.MULTILINE))


def _presentation_interface_fields() -> Set[str]:
    """The field names declared by `interface ActionPresentation` in EmergencyControls.tsx.

    An independent population for both halves of the capability-field gate: the banned set
    is derived from the Pydantic model, and the permitted set is compared against this
    parse. ``_block`` asserts the declaration exists, so a rename fails loudly instead of
    yielding an empty set.
    """
    fields = _declared_fields(
        _block(
            _read(_CONTROLS_TSX),
            "interface ActionPresentation {",
            "\n}",
            "the ActionPresentation interface",
        )
    )
    assert fields, "parsed no fields out of the ActionPresentation interface"
    return fields


def _rows_by_tier() -> Tuple[Set[str], Set[str]]:
    """(achievable ids, non-achievable ids), from the live catalog."""
    rows = GovernFleetActionsService(region=REGION).catalog().rows
    live = {r.action.value for r in rows if r.achievable is Achievability.ACHIEVABLE}
    other = {r.action.value for r in rows if r.achievable is not Achievability.ACHIEVABLE}
    return live, other


# ──────────────────────── 1. one action set, three languages ────────────────────────


def test_the_typescript_union_matches_the_python_enum():
    """A member on one side only means a card the other side cannot describe.

    Set equality, both directions reported by name. The failure message has to say WHICH
    member is missing, because "11 != 13" sends the reader to count things.
    """
    ts = set(_ts_union_ids())
    py = {a.value for a in FleetActionId}
    assert ts == py, (
        "FleetActionId has drifted between languages. "
        f"In Python but not in frontend/src/api/client.ts: {sorted(py - ts)}. "
        f"In client.ts but not in the Python enum: {sorted(ts - py)}."
    )


def test_the_typescript_union_has_no_duplicates():
    ids = _ts_union_ids()
    assert len(ids) == len(set(ids)), f"duplicated member(s) in the TS union: {ids}"


def test_the_frontend_has_presentation_for_every_action_and_for_nothing_else():
    """The grid renders catalog rows; a row with no presentation loses its icon and
    category, and a presentation with no row is dead code that reads as a live feature.

    `tsc` catches this too, because ACTION_PRESENTATION is a `Record<FleetActionId, ...>`.
    Asserted here as well because the two gates fail for different authors: a backend
    change that adds an enum member never runs `tsc`.
    """
    keys = _presentation_keys()
    assert len(keys) == len(set(keys)), f"duplicated key(s) in ACTION_PRESENTATION: {keys}"
    py = {a.value for a in FleetActionId}
    assert set(keys) == py, (
        "ACTION_PRESENTATION and FleetActionId disagree. "
        f"Actions with no presentation entry: {sorted(py - set(keys))}. "
        f"Presentation entries for no action: {sorted(set(keys) - py)}."
    )


# ─────────── 2. an ACHIEVABLE row must have something that can execute it ───────────


def test_every_achievable_row_has_a_live_handler_in_the_frontend():
    """THE GATE THAT STOPS "just flip the tier".

    Marking a row ACHIEVABLE makes the frontend render a LIVE CONTROL panel with an Execute
    button. If `call()` has no case for it, that button reaches the switch's default arm
    and throws - an Execute button that cannot execute, which is the original simulated
    control with a network call bolted on.

    This is not hypothetical: `throttle` was reconsidered on 2026-10-29 precisely because
    six real rate-limit operations exist, and flipping it to ACHIEVABLE would have produced
    exactly that button. It is AUTHORING_ONLY instead, and this test is why that decision
    could not be made carelessly.
    """
    live, _ = _rows_by_tier()
    handlers = set(_live_handler_ids())
    assert live <= handlers, (
        "catalog row(s) are ACHIEVABLE but EmergencyControls.call() has no case for them, "
        f"so their Execute button would throw: {sorted(live - handlers)}"
    )


def test_no_live_handler_exists_for_a_row_that_is_not_achievable():
    """The other direction. A handler for a non-achievable action is unreachable through
    the UI (the card renders `NotAvailablePanel`), so it is a request helper wired to a
    button nobody can press - and the next author to "fix" the tier gets a live write with
    no dry-run flow reviewed against it."""
    live, other = _rows_by_tier()
    handlers = set(_live_handler_ids())
    assert not (handlers & other), (
        "EmergencyControls.call() has a live handler for action(s) the catalog does NOT "
        f"report as achievable: {sorted(handlers & other)}"
    )
    assert handlers <= live, f"handler(s) for unknown action(s): {sorted(handlers - live)}"


# ───────────── 3. the frontend holds no second copy of label or tier ─────────────


def test_no_catalog_label_appears_as_a_literal_in_the_component():
    """THE PROPAGATION GATE.

    Every label is the backend's and is rendered from `row.label`. A label re-appearing as
    a string in the component is the exact regression this whole change undoes: that is how
    the card above a gateway-tool-call rate limit stayed titled "Throttle Fleet (10%)", and
    how a kill button stayed titled "Kill All Agents" after role isolation had made the
    word "All" the only scope claim in a response that measured its own reach.

    Exact-substring, over the WHOLE file including comments. A label quoted in a comment is
    the same hazard as one in a string: the next author copies from the comment.
    """
    tsx = _read(_CONTROLS_TSX)
    labels = _catalog_labels()
    assert set(labels) == {a.value for a in FleetActionId}, (
        "the label parser did not find one label per action; it cannot police what it "
        f"cannot see. Parsed: {sorted(labels)}"
    )
    leaked = {aid: lab for aid, lab in labels.items() if lab in tsx}
    assert not leaked, (
        "backend catalog label(s) appear verbatim in EmergencyControls.tsx. Render "
        f"`row.label` instead of restating it: {leaked}"
    )


def test_the_presentation_map_declares_no_capability_fields():
    """`ActionPresentation` is presentation. A `label`, `achievable`, `mechanism`,
    `missing` or `alternative` field on it is a second answer to a question the catalog has
    already answered, and the UI would then be free to render either.

    Scoped to the interface declaration rather than the whole file on purpose: `label:` is
    a legitimate key on three unrelated maps in that component (the achievability chips,
    the category config, the target tones). A file-wide absence assertion would either be
    unsatisfiable or would have to be weakened until it matched one of those - which is how
    a substring gate ends up satisfied by a sibling line.

    THE BANNED SET IS DERIVED, NOT HAND-KEPT. It is every field of
    ``FleetActionCatalogRow``, read from the Pydantic model, so a capability field ADDED to
    the catalog row is banned here automatically. The hand-written list this replaced named
    six of the model's eight fields and silently omitted ``action`` and ``requires_admin``;
    deleting ``undo`` from it left this file green (mutation-confirmed 2026-11-09), because
    the loop's only population was the list itself.
    """
    declared = _presentation_interface_fields()
    row_fields = set(FleetActionCatalogRow.model_fields)
    assert len(row_fields) >= 8, (
        f"only {len(row_fields)} fields read off FleetActionCatalogRow; the model moved and "
        "this gate was about to ban nothing"
    )

    leaked = sorted(declared & row_fields)
    assert not leaked, (
        f"ActionPresentation declares {leaked}, which belong to the catalog row. The "
        "frontend must render the backend's value, not carry its own."
    )


def test_the_capability_field_detector_catches_every_catalog_row_field():
    """NON-VACUITY, per field - the other half of the gate above.

    The banned set is derived from the model, but the DETECTOR is a regex over an interface
    body, and a regex that has stopped matching makes the ban pass over a component that
    declares every catalog field. So each model field is planted in a synthetic declaration
    and must be found. This is the check that would survive `_declared_fields` being gutted
    to `return set()`, which is how the real component's parse could silently go empty.
    """
    for field in FleetActionCatalogRow.model_fields:
        planted = f"\n  icon: IconName;\n  {field}: string;\n  purpose: string;\n"
        found = _declared_fields(planted)
        assert field in found, (
            f"the interface field extractor did not detect a planted `{field}:` "
            f"declaration, so the capability-field ban cannot see it either. Found: {found}"
        )
    # Negative control: a clean declaration must yield none of the catalog's fields, or the
    # assertions above would pass for any input at all.
    clean = _declared_fields("\n  icon: IconName;\n  purpose: string;\n")
    assert clean == {"icon", "purpose"}
    assert not clean & set(FleetActionCatalogRow.model_fields)


def test_the_presentation_interface_declares_exactly_the_presentation_fields():
    """PAIRED PRESENCE for the absence assertion above, and it cannot shrink quietly.

    The gate it replaces looped over a hand-written tuple of five names and asserted each
    was present. That tuple was its own population: deleting ``'icon'`` from it left this
    file green (mutation-confirmed 2026-11-09) while the interface could then lose the
    field unnoticed, and emptying the interface would have satisfied the absence half.

    This is a SET EQUALITY against ``_presentation_interface_fields()``, an independent
    parse of the declaration, so both directions are closed: a field removed from the
    interface and an entry removed from ``_PRESENTATION_FIELDS`` each produce an
    inequality. Adding a presentation field is a one-line diff here, which is the point -
    it has to be stated, not assumed.
    """
    assert _presentation_interface_fields() == set(_PRESENTATION_FIELDS), (
        "ActionPresentation's declared fields have drifted from the pinned set. "
        f"Declared but not pinned: {sorted(_presentation_interface_fields() - _PRESENTATION_FIELDS)}. "
        f"Pinned but not declared: {sorted(_PRESENTATION_FIELDS - _presentation_interface_fields())}. "
        "If this is a deliberate change, update _PRESENTATION_FIELDS in the same commit."
    )
    # Cardinality, stated separately so a wholesale replacement of both sides is visible.
    assert len(_PRESENTATION_FIELDS) == 9


def test_the_component_renders_the_catalog_fields_it_no_longer_copies():
    """Paired PRESENCE for the three absence assertions above.

    Without this, deleting the label render entirely would satisfy "no label literal
    appears" - the gate would be green over a UI with no titles.
    """
    tsx = _read(_CONTROLS_TSX)
    for expected, why in _CATALOG_RENDER_SITES:
        assert expected in tsx, f"EmergencyControls.tsx no longer contains {expected!r}: {why}"


def test_the_corrected_claims_do_not_survive_anywhere_in_the_component():
    """The specific false sentences, pinned so they cannot come back.

    Each one was TRUE when written and became false later, which is why a generic rule
    would not have caught them. They are listed individually because that is the only form
    a gate for a restatement can take.
    """
    tsx = _read(_CONTROLS_TSX)
    for stale, correction in _CORRECTED_CLAIMS:
        assert stale not in tsx, (
            f"EmergencyControls.tsx contains the stale claim {stale!r}. {correction}."
        )


# ───────── 5. the stale occupancy figure cannot return to a RENDERED string ─────────


def test_no_rendered_fleet_control_string_quotes_a_role_occupancy_count():
    """THE PROPAGATION THAT ACTUALLY REACHED USERS.

    "38 agents share 18 execution roles and one role carries 13" was measured on
    2026-10-23 and was true. The role-isolation migration made it false, and it went on
    being served from two places a code comment never reaches:

      * `restrict_role`'s route docstring, which FastAPI publishes as the endpoint's
        OpenAPI description;
      * `_PER_AGENT_RADIUS_NOTE`, which `govern_control_audit_service` writes into the
        `blast_radius_note` of EVERY per-agent containment audit record - so the stale
        number was being persisted as evidence.

    Both now state the shared-role hazard, which is structural and survives any migration,
    and quote no figure. The measured number reaches the operator only through
    `BlastRadius`, computed per request.

    Scoped to the fleet-control surface this gate owns. A repo-wide version would fail on
    about twenty code comments in modules other agents are editing, and a gate that is red
    for reasons its owner cannot fix gets switched off.
    """
    for path in (_KILLSWITCH_ROUTES, _CONTROL_AUDIT):
        source = _read(path)
        for stale in _STALE_OCCUPANCY:
            assert stale not in source, (
                f"{path.name} quotes the stale occupancy figure {stale!r}. It is served to "
                "users (OpenAPI description / audit record), and it has been false since "
                "the role-isolation migration. State the shared-role hazard instead and "
                "let BlastRadius carry the number."
            )
    # Paired PRESENCE: the hazard must still be stated, or this gate is satisfied by
    # deleting the explanation and leaving a per-agent action looking per-agent.
    routes = _read(_KILLSWITCH_ROUTES)
    audit = _read(_CONTROL_AUDIT)
    assert "Execution roles are SHARED by default" in routes, (
        "the restrict-role description no longer warns that the role is the unit"
    )
    assert "Execution roles are SHARED by default on this estate" in audit, (
        "the audit note no longer warns that the reach may exceed one agent"
    )


# ───────────── 6. the three hand-kept lists cannot quietly shrink ─────────────
#
# WHY THESE THREE ARE PINNED RATHER THAN CROSS-CHECKED, stated once for all of them.
#
# Every other gate in this file derives its population from something real: `FleetActionId`,
# the Pydantic model's fields, a parse of the TypeScript declarations, the catalog's own
# rows. These three cannot, because each is a list of SENTENCES - specific strings that were
# true when written and became false later, plus the exact JSX render sites that replaced
# them. There is no enum of "claims that went stale" and no API that enumerates "render
# sites that must not be re-hardcoded"; the population IS the history of this module's
# defects, and history has no live source to read.
#
# So the only device left is to make the size and the membership explicit. Adding an entry
# is free. Shrinking one has to show up in a diff and be argued for - which is the whole
# point, because an audit on 2026-11-05 found this shape repo-wide (29 lists across 19
# files) and a mutation run on 2026-11-09 confirmed all three of these were still open:
# deleting `"13 agents"`, the `("Kill All Agents", ...)` pair, or the
# `"visibleRows.map(row =>"` needle each left this file at 10 passed.


def test_the_stale_occupancy_ban_list_cannot_quietly_shrink():
    assert _STALE_OCCUPANCY == (
        "38 agents",
        "18 roles",
        "18 execution roles",
        "carries 13",
        "13 agents",
    )
    assert len(set(_STALE_OCCUPANCY)) == 5
    # Non-vacuity: an empty needle is `in` every string, so it would ban nothing while
    # reading as an entry. (For a BAN list it fails loudly rather than silently, but the
    # same check costs one line and documents the hazard.)
    for needle in _STALE_OCCUPANCY:
        assert needle.strip() == needle and needle, f"blank needle in _STALE_OCCUPANCY: {needle!r}"


def test_the_corrected_claims_ban_list_cannot_quietly_shrink():
    assert tuple(stale for stale, _why in _CORRECTED_CLAIMS) == (
        "AWS exposes no such control for an agent, a runtime or a fleet",
        "Throttle Fleet",
        "Kill All Agents",
        "one role carries 13",
        "38 agents share 18 roles",
        "AWS exposes no way to list live runtime sessions",
    )
    assert len(set(_CORRECTED_CLAIMS)) == 6
    # Every ban must carry its correction, or the next author deletes the entry rather than
    # learning why it is there. That is how all six of these got written in the first place.
    for stale, why in _CORRECTED_CLAIMS:
        assert stale and stale.strip() == stale, f"blank banned claim: {stale!r}"
        assert why and len(why) > 20, f"banned claim {stale!r} has no stated correction"


def test_the_catalog_render_site_list_cannot_quietly_shrink():
    assert len(_CATALOG_RENDER_SITES) == 8
    needles = [needle for needle, _why in _CATALOG_RENDER_SITES]
    assert len(set(needles)) == 8, f"duplicated render-site needle: {needles}"
    # NON-VACUITY, and here it is load-bearing rather than documentary: this is a PRESENCE
    # list, so an empty-string entry is vacuously satisfied by any file and would read as a
    # pinned render site while pinning nothing at all.
    for needle, why in _CATALOG_RENDER_SITES:
        assert needle and needle.strip() == needle, f"blank render-site needle: {needle!r}"
        assert why and len(why) > 20, f"render site {needle!r} has no stated reason"
    # And the haystack must be the real component, not an empty read: every needle above is
    # asserted with `in`, so a truncated file would satisfy none of them for the right
    # reason and all of them for the wrong one if the list were ever emptied.
    assert len(_read(_CONTROLS_TSX)) > 10_000
