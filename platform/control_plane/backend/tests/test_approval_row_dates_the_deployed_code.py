"""An approval row lacking `policy_evaluated` was written by pre-2026-11-16 code.

WHY THIS IS WORTH A GATE RATHER THAN A COMMENT. The deployed image's commit is currently
UNANSWERABLE: CLAUDE.md records that the sha-tag discipline held for exactly one deploy and
was then dropped, so the running image is tagged `latest` and nothing else and the task
definition references the repo untagged. There is no ECR-side answer to "which commit is the
backend running".

The approval store answers it anyway, from the other end. `enqueue_approval` writes
`policy_evaluated` on EVERY row, and that field entered the writer in `ee7e2fd9` (2026-11-16,
merged to main 2026-11-18 via `92455ac3`). So a stored row without it dates the code that
wrote it: older than 2026-11-16.

MEASURED 2026-12-02 against the deployed table (89 rows, boto3, complete pagination): one row
created `2026-11-24T15:25:23` carries no `policy_evaluated` and carries the
"Auto-approved by AVA policy" wording that dates from `9420791d` (2026-08-08). Two independent
code-dating signals agreeing, six days after the fix was in main. That settles §10.10's live
item as a STALE DEPLOYED IMAGE rather than a second write path bypassing `evaluate()`.

WHAT THIS GATE PROTECTS. The inference above is only sound while EVERY write path stores the
field. An eighth writer that omits it would make a pre-fix row and a current row
indistinguishable, and the probe would silently stop working - reporting "fresh" for stale
code, which is the reassuring direction and therefore the dangerous one.
"""

from __future__ import annotations

import ast
import re
from pathlib import Path

SRC = Path(__file__).resolve().parents[1] / "src"
WRITER = SRC / "services" / "agent_registry_client.py"

#: Every file holding an `enqueue_approval(` CALL. A cardinality pin, which the repo's own
#: rules name as the only device left when no independent population can exist: there is no
#: route table or filesystem walk that enumerates "code that enqueues an approval", so the
#: membership is asserted exactly and an eighth writer shows up in a diff rather than
#: silently widening the set.
EXPECTED_CALLERS = {
    "a2a.py",
    "agents.py",
    "custom_resources.py",
    "deployments.py",
    "identity_providers.py",
    "mcp.py",
    "skills.py",
}

#: Written on every row by the single writer. `policy_evaluated` is the one that dates the
#: code; the other two are asserted with it because they landed in the same commit and a
#: partial write would make the census's tri-state unreadable for a different reason.
REQUIRED_WRITTEN_KEYS = ("policy_evaluated", "governed", "policy_read_ok")


def _enqueue_callers() -> set:
    """Files containing a CALL to `enqueue_approval`, found by AST rather than by grep.

    An AST walk, because a grep for `enqueue_approval(` also matches the definition, a
    docstring, and the several comments in `approval_policy_engine.py` that quote the call -
    one of which is a comment recording a previously FALSE claim about it. Matching prose
    would make this gate's population depend on how the prose is worded.
    """
    found = set()
    for path in SRC.rglob("*.py"):
        if "__pycache__" in str(path):
            continue
        try:
            tree = ast.parse(path.read_bytes().decode("utf-8"))
        except SyntaxError:
            continue
        for node in ast.walk(tree):
            if not isinstance(node, ast.Call):
                continue
            fn = node.func
            name = (
                fn.attr if isinstance(fn, ast.Attribute)
                else fn.id if isinstance(fn, ast.Name)
                else None
            )
            if name == "enqueue_approval":
                found.add(path.name)
    return found


def test_every_enqueue_caller_is_known():
    """The pin. An eighth writer must be a deliberate decision, not a silent widening."""
    callers = _enqueue_callers() - {"agent_registry_client.py"}
    assert callers == EXPECTED_CALLERS, (
        "the set of files enqueueing an approval changed.\n"
        f"  added:   {sorted(callers - EXPECTED_CALLERS)}\n"
        f"  removed: {sorted(EXPECTED_CALLERS - callers)}\n"
        "Every caller must reach the single `enqueue_approval`, which is what makes a row "
        "missing `policy_evaluated` provably the work of pre-2026-11-16 code. A writer that "
        "bypasses it breaks that inference silently."
    )


def test_the_single_writer_stores_the_code_dating_fields():
    """`policy_evaluated` must be a WRITTEN KEY, not merely a computed local.

    Asserted as a dict key in the item (`"policy_evaluated":`), not as a bare identifier: the
    name appears several times in that module as a local variable and in prose, so a
    substring match would stay green if the key were dropped from the stored item while the
    computation survived - which is exactly the shape that produces rows indistinguishable
    from pre-fix ones.
    """
    source = WRITER.read_bytes().decode("utf-8")
    for key in REQUIRED_WRITTEN_KEYS:
        assert f'"{key}":' in source, (
            f"the writer no longer stores {key!r} as an item key. Rows it writes become "
            "indistinguishable from rows written before 2026-11-16, and the deployed-code "
            "freshness probe in this file's docstring stops working."
        )


def test_the_writer_does_not_default_policy_evaluated_to_a_plausible_value():
    """A default would make the field decorative and the probe useless.

    `policy_evaluated = verdict is not None` is the honest derivation: it reports whether the
    engine was consulted. A literal `True` would assert consultation that may not have
    happened AND would make every row look post-fix.
    """
    source = WRITER.read_bytes().decode("utf-8")
    assert re.search(r"policy_evaluated\s*=\s*verdict is not None", source), (
        "`policy_evaluated` is no longer derived from whether a verdict was supplied. If it "
        "is now a literal or a default, it has stopped measuring anything."
    )
    assert not re.search(r"policy_evaluated\s*=\s*(True|False)\b", source), (
        "`policy_evaluated` is assigned a literal, so it no longer reports whether the "
        "policy engine was actually consulted on this path"
    )


def test_the_stored_action_is_NOT_the_evaluated_action_and_that_is_not_a_defect():
    """A CORRECTION TO A CLAIM I MADE, pinned so it is not re-made.

    §10.10 originally offered "`action: publish` is not among the seven `(kind, action)` pairs
    the engine's coverage table enumerates" as supporting evidence that a row had bypassed
    `evaluate()`. THAT INFERENCE IS INVALID. The route evaluates with `action="register"`
    while the stored row records `action="publish"` - the stored value is the REGISTRY's
    label, not the evaluated action. Measured 2026-12-02: 14 of the 35 rows that DID match a
    policy store `publish`, which is only possible if a stored `publish` is compatible with
    the engine having been consulted on `register`.

    So a stored action can never be evidence about what the engine was asked. Reconciling a
    row against the coverage table requires the route's literal, which is what this pins.
    """
    agents = (SRC / "api" / "routes" / "agents.py").read_bytes().decode("utf-8")
    assert 'action="register"' in agents, (
        "agents.py no longer evaluates with action='register'. If the evaluated action now "
        "matches the stored one, delete this test - but check the coverage table first, "
        "because the seven covered pairs are keyed on the EVALUATED action."
    )
