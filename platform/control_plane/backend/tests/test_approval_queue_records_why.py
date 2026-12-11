"""The queue row must record WHY it was approved, not just that it was.

WHY THIS FILE EXISTS. `acd77a6c` (2026-11-13) added `governed` to the policy verdict for a
stated purpose -- its own field comment says the point is to make the ungoverned case
"legible to an auditor reading a queue row" -- and `approval_policy_engine.py` asserted in
prose that `governed` / `policy_read_ok` / `reason` are "persisted on the queue row".

Measured 2026-11-16: **none of them were.** No call site read `verdict.governed`, the
verdict was never persisted wholesale, and nothing on the approvals surface rendered it. The
analysis landed and the plumbing did not, so for every auto-approved registration the stored
record could not distinguish "policy `prod-allow` permitted this" from "no rule mentions
this kind".

AND SIX OF SEVEN ROUTES WROTE NO ROW AT ALL on auto-approve, which is the worse half: the
decisions nobody reviewed were the ones absent from the audit trail. `deployments.py` was
the only one already writing an audit-only row, which is why `enqueue_approval`'s
`initial_status='approved'` branch existed and was unreachable from the other six.

THE THREE STATES THIS FILE DEFENDS, because collapsing any pair reproduces the original
conflation one level up:

    verdict is None   -> policy was NEVER CONSULTED here      (a WIRING gap)
    governed = False  -> consulted, read fine, NO RULE MATCHED (a GOVERNANCE gap)
    governed = True   -> a real policy matched                 (governed)
"""

from __future__ import annotations

import ast
import sys
from pathlib import Path
from typing import Any, Dict, List

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "src"))

import services.agent_registry_client as arc  # noqa: E402

ROUTES = Path(__file__).resolve().parents[1] / "src" / "api" / "routes"


class FakeDdb:
    """Records the row instead of writing it. An unwanted call is visible as DATA."""

    def __init__(self) -> None:
        self.rows: List[Dict[str, Any]] = []

    def put_item(self, **kw):
        self.rows.append(kw["Item"])
        return {}


class Verdict:
    """A duck-typed stand-in. Attributes are set only when a test supplies them, so a
    MISSING attribute is testable -- which is the whole point of the default-value tests."""

    def __init__(self, **kw):
        for k, v in kw.items():
            setattr(self, k, v)


@pytest.fixture()
def ddb(monkeypatch) -> FakeDdb:
    """Stub the table at `aws_clients.resource`, which is where `enqueue_approval` gets it.

    My first draft patched guessed helper names (`_approvals_table`, `_table`, `_ddb`) and
    none existed, so the real client was reached and the suite's conftest guard blocked it
    with a message naming 251 rows that had previously reached a LIVE govern-audit table.
    That guard is the reason this is correct rather than quietly writing to us-west-2 —
    patch the actual accessor, read out of the source, not a plausible name.
    """
    fake = FakeDdb()

    class _Resource:
        def Table(self, _name):  # noqa: N802 - boto3's own casing
            return fake

    monkeypatch.setattr(arc.settings, "APPROVAL_REQUESTS_TABLE_NAME", "fake-table", raising=False)
    monkeypatch.setattr(arc.aws_clients, "resource", lambda *a, **k: _Resource())
    return fake


def enqueue(ddb: FakeDdb, **over) -> Dict[str, Any]:
    kw = dict(
        record={"recordId": "r-1", "recordArn": "", "displayName": "Thing", "name": "Thing"},
        kind="agent",
        requested_by="alice@example.com",
        justification="because",
    )
    kw.update(over)
    arc.enqueue_approval(**kw)
    assert ddb.rows, "no row was written; the table patch did not take"
    return ddb.rows[-1]


# ───────────────────── 1. the three audit fields reach the row ─────────────────────


def test_a_governed_verdict_records_governed_TRUE_and_names_the_policy(ddb):
    row = enqueue(
        ddb,
        initial_status="approved",
        verdict=Verdict(
            mode="auto_approve", governed=True, policy_read_ok=True,
            policy_id="pol-7", policy_name="prod-allow", reason="matched prod-allow",
        ),
    )
    assert row["governed"] is True
    assert row["policy_evaluated"] is True
    assert row["policy_read_ok"] is True
    assert row["policy_reason"] == "matched prod-allow"
    # And the synthetic decision names WHICH policy, so the row explains itself.
    comment = row["decisions"][0]["comment"]
    assert "prod-allow" in comment and "pol-7" in comment


def test_an_UNGOVERNED_auto_approve_is_recorded_as_a_GAP_not_an_approval(ddb):
    """The defect this file is named for.

    The stored comment read "Auto-approved by policy (audit-only row)" UNCONDITIONALLY --
    attributing the decision to a policy that, in this case, does not exist. A fabricated
    attribution in an audit trail, the same class as a random number labelled SHA-256
    elsewhere in this repo.
    """
    row = enqueue(
        ddb,
        initial_status="approved",
        verdict=Verdict(
            mode="auto_approve", governed=False, policy_read_ok=True,
            policy_id="", policy_name="", reason="no policy matched kind=agent",
        ),
    )
    assert row["governed"] is False
    assert row["policy_evaluated"] is True, "it WAS consulted; only no rule matched"
    comment = row["decisions"][0]["comment"]
    assert "GOVERNANCE GAP" in comment.upper()
    assert "no rule" in comment.lower() or "nothing decided it" in comment.lower()
    # It must NOT claim a policy did this.
    assert "by policy" not in comment.lower()
    # The engine's own sentence rides along so the row is self-explaining.
    assert "no policy matched" in comment


def test_a_verdict_that_was_NEVER_SUPPLIED_is_a_WIRING_gap_not_a_policy_gap(ddb):
    """The third state, and the one a boolean cannot carry.

    `verdict=None` is a LEGAL call -- `enqueue_approval`'s own docstring offers it. It means
    the policy engine was never consulted on this path, which is a different problem with a
    different fix from "no rule was written". Collapsing the two would make a gap-rate
    measurement add them together and size the blast radius wrong.
    """
    row = enqueue(ddb, initial_status="approved", verdict=None)
    assert row["policy_evaluated"] is False
    assert row["governed"] is False
    comment = row["decisions"][0]["comment"]
    assert "WIRING" in comment.upper()
    assert "never consulted" in comment.lower() or "no verdict" in comment.lower()
    assert "by policy" not in comment.lower()


# ───────────────── 2. the DEFAULTS, which are where a fabrication would enter ─────────────────


def test_a_verdict_MISSING_the_governed_attribute_defaults_to_FALSE(ddb):
    """The single most important assertion here.

    Every other default in that `getattr` block is a benign fallback ("OPERATOR", 1, 72), so
    the symmetrical-looking choice is `getattr(verdict, "governed", True)` to match the
    dataclass default. **That is wrong**: it would stamp `governed: true` on exactly the
    rows that never had a policy near them -- a fabricated governance claim, under the field
    built to expose fabricated governance claims.

    An audit trail must not upgrade "unknown provenance" to "a policy approved it".
    """
    row = enqueue(
        ddb, initial_status="approved",
        verdict=Verdict(mode="auto_approve"),  # no governed, no policy_read_ok, no reason
    )
    assert row["governed"] is False
    assert row["policy_read_ok"] is False
    assert row["policy_reason"] == ""
    # `policy_evaluated` is True here: a verdict WAS supplied, it just lacks the field.
    assert row["policy_evaluated"] is True


def test_the_pending_path_also_carries_the_fields(ddb):
    """A row awaiting a human still needs its provenance, so the approver can see whether a
    policy routed it here or the fail-closed arm did."""
    row = enqueue(
        ddb, initial_status="pending",
        verdict=Verdict(
            mode="require_approval", governed=True, policy_read_ok=True,
            policy_id="pol-2", policy_name="needs-review", reason="matched needs-review",
        ),
    )
    assert row["governed"] is True
    assert row["policy_read_ok"] is True
    assert row["status"] == "pending"
    # No synthetic decision on a pending row -- a human has not decided yet.
    assert row["decisions"] == []


def test_an_unreadable_store_is_distinguishable_from_an_unmatched_rule(ddb):
    """`policy_read_ok=False` and `governed=False` are different facts and both must land.

    The engine fails CLOSED on an unreadable store (require_approval), so this row is
    `pending` rather than audit-only -- but an auditor still needs to tell "no rule matched"
    from "we could not look".
    """
    row = enqueue(
        ddb, initial_status="pending",
        verdict=Verdict(
            mode="require_approval", governed=False, policy_read_ok=False,
            policy_id="", policy_name="", reason="policy store unreadable",
        ),
    )
    assert row["governed"] is False
    assert row["policy_read_ok"] is False
    assert row["policy_evaluated"] is True


# ───────────── 3. EVERY route that evaluates must also write a row. DERIVED. ─────────────


def _routes_calling(func: str) -> set[str]:
    """Route modules containing a call to `func`, by AST rather than regex.

    AST because a regex over `evaluate(kind=...)` has already proved fragile here: a peer's
    `[a-z_]+` dropped `a2a` on the digit and a single-line pattern dropped `application` on
    a continuation line -- 5 of 7, from a pattern that reads exhaustive.
    """
    out = set()
    for path in sorted(ROUTES.glob("*.py")):
        src = path.read_text(encoding="utf-8")
        for node in ast.walk(ast.parse(src)):
            if not isinstance(node, ast.Call):
                continue
            fn = node.func
            name = fn.attr if isinstance(fn, ast.Attribute) else getattr(fn, "id", "")
            if name == func:
                out.add(path.name)
    return out


def test_every_route_that_consults_the_policy_engine_also_writes_a_queue_row():
    """The accounting identity, with the population derived from the route tree.

    A route that asks the engine for a verdict and then writes no row on auto-approve is
    the six-of-seven defect: the decisions nobody reviewed are the ones missing from the
    audit trail. Derived rather than listed, so a NEW registration route cannot be added
    without either writing a row or failing here.
    """
    evaluators = {
        f for f in _routes_calling("evaluate")
        if "approval_policy_engine" in (ROUTES / f).read_text(encoding="utf-8")
    }
    enqueuers = _routes_calling("enqueue_approval")

    # Vacuity guard: if either population is empty the identity below proves nothing.
    assert len(evaluators) >= 7, f"evaluator population looks truncated: {sorted(evaluators)}"
    assert len(enqueuers) >= 7, f"enqueuer population looks truncated: {sorted(enqueuers)}"

    missing = sorted(evaluators - enqueuers)
    assert not missing, (
        f"these routes consult approval_policy_engine but never call enqueue_approval: "
        f"{missing}. An auto-approved decision there leaves no audit row at all."
    )


def test_no_route_gates_its_queue_row_on_REQUIRE_APPROVAL_alone():
    """The exact shape that hid the defect for six routes.

    `if verdict.mode == policy.MODE_REQUIRE_APPROVAL: enqueue_approval(...)` writes a row
    only for the decisions a human WILL review, and silently drops every auto-approval.
    Asserted on the source because the alternative is driving seven live registrations.
    """
    offenders = []
    for path in sorted(ROUTES.glob("*.py")):
        src = path.read_text(encoding="utf-8")
        if "enqueue_approval" not in src:
            continue
        idx = src.find("enqueue_approval(")
        window = src[max(0, idx - 400):idx]
        # The guard immediately above the call must not be an equality test against
        # REQUIRE_APPROVAL -- that is the exclusion. A `!=` against MODE_DENY is fine.
        if "== policy.MODE_REQUIRE_APPROVAL:" in window or "== MODE_REQUIRE_APPROVAL:" in window:
            offenders.append(path.name)
    assert not offenders, (
        f"these routes write a queue row ONLY when a human will review it, so every "
        f"auto-approval is absent from the audit trail: {offenders}"
    )


# ───────── 4. ONE derivation of mode -> (record status, row status) ─────────
#
# Found 2026-11-16 by mutation AND by a peer review landing on the same asymmetry. Two
# mutations SURVIVED the first sweep -- a call site could hardcode
# `initial_status="approved"` and every test stayed green -- while the peer independently
# noticed the record status and the row status were keyed on DIFFERENT constants with
# OPPOSITE fallbacks. Same defect, two instruments.


def test_an_unknown_mode_falls_STRICT_on_BOTH_statuses():
    """The asymmetry that made a latent fourth mode dangerous.

    Record status was `"APPROVED" if mode == MODE_AUTO_APPROVE else "PENDING_APPROVAL"` --
    strict fallback. Row status was `"pending" if mode == MODE_REQUIRE_APPROVAL else
    "approved"` -- PERMISSIVE fallback. An unrecognised mode therefore produced a record
    stuck pending forever BESIDE a queue row asserting it was approved, carrying a synthetic
    decision naming a policy that never decided.

    "I do not recognise this mode" must read as "a human looks at it", never "it is
    approved".
    """
    for unknown in ("a_fourth_mode", "", None, "AUTO_APPROVE", "escalate"):
        record_status, row_status = arc.statuses_for_mode(unknown)
        assert record_status == "PENDING_APPROVAL", unknown
        assert row_status == "pending", unknown


def test_the_two_known_modes_map_as_before_so_this_is_not_a_behaviour_change():
    """The collapse must be a refactor, not a silent policy change on live paths."""
    assert arc.statuses_for_mode("auto_approve") == ("APPROVED", "approved")
    assert arc.statuses_for_mode("require_approval") == ("PENDING_APPROVAL", "pending")
    # DENY never reaches the enqueue (call sites raise 403 first), but the table is total
    # over the engine's modes so a reader need not go and check.
    assert arc.statuses_for_mode("deny") == ("PENDING_APPROVAL", "pending")


def test_the_table_is_TOTAL_over_the_engines_actual_modes():
    """Derived from the engine's own constants, so a new mode fails here until mapped.

    A hand-kept mapping that happens to cover today's modes is this repo's most-repeated
    defect. The population is the engine's `MODE_*` constants, not a list in this file.
    """
    import services.approval_policy_engine as eng

    modes = {
        v for k, v in vars(eng).items()
        if k.startswith("MODE_") and isinstance(v, str)
    }
    assert len(modes) >= 3, f"mode population looks truncated: {sorted(modes)}"
    unmapped = sorted(modes - set(arc._MODE_STATUSES))
    assert not unmapped, (
        f"these engine modes have no entry in _MODE_STATUSES: {unmapped}. They would fall "
        "to the strict default, which is safe but undeclared -- decide and map them."
    )


def test_NO_route_spells_the_mode_to_status_mapping_itself():
    """The identity that stops a fifth spelling appearing.

    There were FOUR across seven routes: two keyed on different constants with opposite
    fallbacks, one comparing the string literal `"auto_approve"` (so renaming the constant
    would silently match nothing), and one two-step via a local. All now call
    `statuses_for_mode`.
    """
    offenders: dict[str, list[str]] = {}
    patterns = [
        '"APPROVED" if',            # the record-status spelling
        '== policy.MODE_AUTO_APPROVE',
        '== "auto_approve"',        # the string-literal spelling
        '== policy.MODE_REQUIRE_APPROVAL',
    ]
    for path in sorted(ROUTES.glob("*.py")):
        src = path.read_text(encoding="utf-8")
        if "enqueue_approval" not in src:
            continue
        # Strip comments so the docblocks EXPLAINING the old spellings do not count as
        # offenders -- a positive source assertion is otherwise satisfied by the comment
        # describing the line, which has caught this repo three times.
        code = "\n".join(
            l for l in src.split("\n") if not l.lstrip().startswith("#")
        )
        hits = [p for p in patterns if p in code]
        if hits:
            offenders[path.name] = hits
    assert not offenders, (
        f"these routes derive an approval status themselves instead of calling "
        f"statuses_for_mode: {offenders}. One value read twice with different fallbacks is "
        "how an unrecognised mode landed strict on the record and permissive on the row."
    )


def test_no_route_passes_a_LITERAL_initial_status():
    """Closes the hole that let two mutations survive twice.

    `test_NO_route_spells_the_mode_to_status_mapping_itself` checks a route does not
    re-derive the mapping. It does NOT check that the route USES the derived value -- so
    hardcoding `initial_status="approved"` passed it, and passed every other test, in two
    successive mutation sweeps. A route that ignores the derivation is identical in effect
    to one that never had it.

    Asserted by AST on the keyword's VALUE NODE: a `Constant` is a hardcoded status, a
    `Name`/`Attribute`/`Call` is derived. A source-text check cannot tell
    `initial_status="approved"` from `initial_status=_row_status` without reimplementing a
    parser.
    """
    offenders: dict[str, str] = {}
    for path in sorted(ROUTES.glob("*.py")):
        src = path.read_text(encoding="utf-8")
        if "enqueue_approval" not in src:
            continue
        for node in ast.walk(ast.parse(src)):
            if not isinstance(node, ast.Call):
                continue
            fn = node.func
            name = fn.attr if isinstance(fn, ast.Attribute) else getattr(fn, "id", "")
            if name != "enqueue_approval":
                continue
            for kw in node.keywords:
                if kw.arg == "initial_status" and isinstance(kw.value, ast.Constant):
                    offenders[path.name] = repr(kw.value.value)
    assert not offenders, (
        f"these routes pass a HARDCODED initial_status instead of the value derived from "
        f"statuses_for_mode: {offenders}. A row stamped 'approved' regardless of mode is "
        "the fabricated-approval defect with extra steps."
    )
    # And the positive half, so this cannot pass by finding no call sites at all.
    derived = 0
    for path in sorted(ROUTES.glob("*.py")):
        src = path.read_text(encoding="utf-8")
        if "enqueue_approval" not in src:
            continue
        for node in ast.walk(ast.parse(src)):
            if isinstance(node, ast.Call):
                fn = node.func
                nm = fn.attr if isinstance(fn, ast.Attribute) else getattr(fn, "id", "")
                if nm == "enqueue_approval" and any(
                    kw.arg == "initial_status" for kw in node.keywords
                ):
                    derived += 1
    assert derived >= 7, f"only {derived} call sites pass initial_status at all; expected 7"


def test_all_four_audit_fields_are_actually_written_to_the_row():
    """Pins the WRITER, not another module's prose.

    My first draft asserted `"persisted on the queue row" in approval_policy_engine.py`, to
    couple the claim to the behaviour. That was wrong twice over: a peer had already
    DELETED that false sentence (correctly, as a superseded claim), so the test failed on a
    good change; and coupling a gate to a sibling module's comment wording makes the gate
    fail whenever someone improves the prose. Assert the behaviour where it lives.
    """
    writer = (
        Path(__file__).resolve().parents[1] / "src" / "services" / "agent_registry_client.py"
    ).read_text(encoding="utf-8")
    # Count the occurrences: each must appear as a ROW KEY exactly once. A `toContain`-style
    # check is satisfied by the comment block that explains the field.
    for field in ('"governed":', '"policy_read_ok":', '"policy_reason":', '"policy_evaluated":'):
        assert writer.count(field) == 1, (
            f"{field} appears {writer.count(field)}x as a row key; expected exactly 1"
        )
