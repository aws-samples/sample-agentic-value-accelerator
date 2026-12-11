"""Every partition the transition path WRITES must be one the e2e probe REVERTS.

THE DEFECT THIS CLOSES, and it was live for the length of one commit. The promotion-readiness
policy was wired into `GovernUseCaseLifecycleService.transition()`, which made it write a
second partition - `USECASE_PROMOTION_DECISION` - on every transition. The e2e probe's revert
manifest listed exactly two deletions and had done since it was written, so a 13-stage walk
would have left THIRTEEN synthetic decision rows in the live estate.

WHY THAT IS THE WORST VERSION OF THE SYNTHETIC-ROW RULE BEING BROKEN. Those rows are read by
`GET /promotion-decisions` and by the counterfactual. A probe that leaves them behind is
contributing to the very figures it exists to measure honestly - and it would do so silently,
because a leftover row looks exactly like a real decision about a use case that no longer
exists.

AN ACCOUNTING IDENTITY, NOT A HAND-KEPT LIST. Both sides are derived from source:

  * what the service WRITES: every `"pk": <CONSTANT>` in a `put_item` payload, resolved to
    its value;
  * what the probe REVERTS: every pk namespace named in its delete calls and its manifest.

So the next person who adds a write to the transition path gets a RED here rather than a
silent leak. A test that merely asserted "the probe mentions USECASE_PROMOTION_DECISION"
would pass forever while a third partition went unreverted - which is the shape CLAUDE.md
records 29 times: a list that sums over itself.
"""

from __future__ import annotations

import ast
import pathlib
import re

BACKEND = pathlib.Path(__file__).resolve().parents[1]
SERVICE = BACKEND / "src/services/govern_use_case_lifecycle_service.py"
PROBE = BACKEND / "scripts/e2e_lifecycle_probe.py"


def _resolve_pk_constants(src: str) -> dict:
    """CONSTANT NAME -> string value, for module- and class-level `X = "..."` assignments.

    Needed because the service writes `"pk": self.PK_USE_CASE_LIFECYCLE`, not a literal, so a
    scan for literal strings in put_item payloads would find nothing and report a clean sweep.
    """
    out = {}
    for node in ast.walk(ast.parse(src)):
        if not isinstance(node, ast.Assign):
            continue
        if not isinstance(node.value, ast.Constant) or not isinstance(node.value.value, str):
            continue
        for target in node.targets:
            if isinstance(target, ast.Name):
                out[target.id] = node.value.value
            elif isinstance(target, ast.Attribute):
                out[target.attr] = node.value.value
    return out


def _pk_namespaces_written(src: str) -> set:
    """Every pk value this module puts into a DynamoDB item.

    Walks for a dict literal containing a `"pk"` key, which is the shape both `_to_item` and
    `_persist_promotion_decision` use. Resolves `self.X` / `X` against the constants above and
    against imported names whose value this module does not hold.
    """
    local = _resolve_pk_constants(src)
    # Constants defined in OTHER modules and imported for exactly this purpose. Resolved by
    # importing rather than re-typing, so a rename cannot leave a stale literal here.
    import sys

    sys.path.insert(0, str(BACKEND / "src"))
    from models.govern_use_case_promotion_record import PK_PROMOTION_DECISION

    local.setdefault("PK_PROMOTION_DECISION", PK_PROMOTION_DECISION)

    found = set()
    for node in ast.walk(ast.parse(src)):
        if not isinstance(node, ast.Dict):
            continue
        for key, value in zip(node.keys, node.values):
            if not (isinstance(key, ast.Constant) and key.value == "pk"):
                continue
            if isinstance(value, ast.Constant) and isinstance(value.value, str):
                found.add(value.value)
            elif isinstance(value, ast.Attribute):
                resolved = local.get(value.attr)
                if resolved:
                    found.add(resolved)
            elif isinstance(value, ast.Name):
                resolved = local.get(value.id)
                if resolved:
                    found.add(resolved)
    return found


def _code_only(src: str) -> str:
    """Source with comments and string DOCSTRINGS removed, keeping ordinary string literals.

    THE FIRST VERSION OF THIS GATE SCANNED RAW SOURCE AND A MUTATION WALKED PAST IT. Removing
    `USECASE_PROMOTION_DECISION` from the revert still left it in the module docstring, so the
    namespace was "found" and the gate stayed green - a source assertion satisfied by the
    prose that describes the line, which is a defect shape CLAUDE.md records three separate
    times.

    Ordinary string literals are KEPT deliberately: the namespaces this gate looks for ARE
    string literals in `delete_item` keys and query conditions. Only comments and the
    triple-quoted blocks are stripped.
    """
    without_docstrings = re.sub(r'"""(?:.|\n)*?"""', "", src)
    return re.sub(r"(?m)^\s*#.*$|(?<=\s)#\s.*$", "", without_docstrings)


def _pk_namespaces_deleted(src: str) -> set:
    """Namespaces the probe actually DELETES. The leak-preventing property.

    Scanned over `_code_only`, and restricted to the two shapes the probe uses: an exact
    `delete_item(Key={...})` and a `begins_with` query whose rows are deleted in a loop. Both
    reduce to the namespace appearing in a key condition or a Key dict, which is why matching
    the literal inside code is sufficient here - but it must be CODE, see above.
    """
    return set(re.findall(r'"(USECASE_[A-Z_]+)"', _code_only(src)))


def _pk_namespaces_manifested(src: str) -> set:
    """Namespaces named in the written MANIFEST. A DIFFERENT property from deletion.

    Separated after a mutation exposed that the first version conflated them. Removing a
    manifest entry does NOT leak a row - the delete still runs - it degrades the manifest a
    human would use to clean up after a crash. Both matter; they fail for different reasons
    and need different messages.
    """
    manifest = re.search(r'"to_delete"\s*:\s*\[(.*?)\n\s*\],', src, re.S)
    if manifest is None:
        return set()
    return set(re.findall(r'"(USECASE_[A-Z_]+)"', _code_only(manifest.group(1))))


def test_the_probe_DELETES_every_partition_the_transition_path_writes():
    """THE IDENTITY, and the one that prevents a leak."""
    written = _pk_namespaces_written(SERVICE.read_text(encoding="utf-8"))
    deleted = _pk_namespaces_deleted(PROBE.read_text(encoding="utf-8"))

    assert "USECASE_LIFECYCLE" in written
    assert "USECASE_PROMOTION_DECISION" in written, (
        "the promotion decision write was not found; if it moved out of this service, this "
        "gate needs re-pointing rather than relaxing"
    )

    undeleted = sorted(written - deleted)
    assert undeleted == [], (
        "the e2e probe writes partition(s) it never deletes, so a walk would leave synthetic "
        "rows in the live estate - and they would be counted by the decision log and the "
        f"counterfactual: {undeleted}"
    )


def test_the_MANIFEST_names_every_partition_the_probe_deletes():
    """A DIFFERENT property from deletion, separated after a mutation conflated them.

    Removing a manifest entry leaks nothing - the delete still runs. What it degrades is the
    record a human uses to clean up by hand after a crash, which is the manifest's whole
    stated purpose. Worth its own assertion and its own message.
    """
    written = _pk_namespaces_written(SERVICE.read_text(encoding="utf-8"))
    manifested = _pk_namespaces_manifested(PROBE.read_text(encoding="utf-8"))
    assert manifested, (
        "no pk namespaces found in the `to_delete` manifest - the extraction has probably "
        "moved rather than the manifest having emptied"
    )
    missing = sorted(written - manifested)
    assert missing == [], (
        "the revert manifest does not name partition(s) a walk writes, so a hand cleanup "
        f"after a crash would miss them: {missing}"
    )


def test_the_probe_does_not_claim_to_revert_something_it_never_writes():
    """The other direction, which is the one that rots.

    A stale entry is a promise about a partition nothing produces. It costs nothing at
    runtime, but it makes the manifest a less reliable description of what a walk touched.
    """
    written = _pk_namespaces_written(SERVICE.read_text(encoding="utf-8"))
    deleted = _pk_namespaces_deleted(PROBE.read_text(encoding="utf-8"))
    stale = sorted(deleted - written)
    assert stale == [], (
        f"the probe deletes partition(s) the transition path does not write: {stale}"
    )


def test_the_write_scan_REFUSES_a_source_that_writes_nothing():
    """THE POSITIVE CONTROL ON THE SCAN, because the floor fires on nothing otherwise.

    `assert len(written) >= 2` in the first version survived being lowered to `>= 0`: the
    real service writes two namespaces, so the floor never fired and the mutation changed
    nothing observable. A floor needs a population it can fail against - the fifth instance
    of that lesson on this branch - so the scan is fired directly at sources that write none
    and one, instead of asserting a number about the real tree.
    """
    assert _pk_namespaces_written("x = 1\n") == set(), (
        "the write scan found a pk namespace in a module that has none"
    )
    one = _pk_namespaces_written(
        'def f(t):\n    t.put_item(Item={"pk": "USECASE_SYNTHETIC", "sk": "s"})\n'
    )
    assert one == {"USECASE_SYNTHETIC"}, one
    # ...and it must resolve a CONSTANT, not only a literal, since the real service writes
    # `"pk": self.PK_USE_CASE_LIFECYCLE`.
    via_constant = _pk_namespaces_written(
        'PK_X = "USECASE_VIA_CONSTANT"\n'
        'def f(t):\n    t.put_item(Item={"pk": PK_X, "sk": "s"})\n'
    )
    assert via_constant == {"USECASE_VIA_CONSTANT"}, via_constant


def test_the_dry_run_plan_names_every_partition_it_would_delete():
    """A dry run that understates its own deletions is worse than no plan.

    The reader approves a smaller action than the one that runs. This caught the plan text
    still saying "delete the lifecycle row and the use case" after a third deletion was added.
    """
    src = PROBE.read_text(encoding="utf-8")
    plan = re.search(r"3\. delete(.{0,400}?)\"\s*\)", src, re.S)
    assert plan is not None, "the dry-run plan line has moved; re-point this gate"
    body = plan.group(1)
    for namespace in _pk_namespaces_written(SERVICE.read_text(encoding="utf-8")):
        if namespace == "USECASE_LIFECYCLE":
            assert "lifecycle" in body.lower()
        else:
            assert namespace in body, (
                f"the dry-run plan does not name {namespace}, so it understates what a walk "
                f"would delete"
            )


def test_the_revert_verifies_from_a_FRESH_read_not_its_own_tally():
    """The delete loop's counter is not evidence that the rows are gone.

    The deletes run inside a broad `except`, so a partial failure would leave rows behind
    while the counter still reported whatever it managed before raising. The probe's own
    docstring already insists on independent verification for the other two deletions; this
    pins it for the third.
    """
    # CODE ONLY. Asserted over raw source, both of these would be satisfied by the comments
    # that explain them - and the `UNVERIFIED` one WAS: a mutation removing the sentinel from
    # the code left the word in a comment three lines above and the gate stayed green.
    code = _code_only(PROBE.read_text(encoding="utf-8"))
    assert 'Select="COUNT"' in code, (
        "the decision-row revert is not verified by a fresh count; it would be trusting the "
        "delete loop's own account of itself"
    )
    assert "UNVERIFIED" in code, (
        "a failed verification read is reported as zero rows remaining - 'none remain' and "
        "'we could not find out' are opposite claims about a synthetic row in a live estate"
    )
