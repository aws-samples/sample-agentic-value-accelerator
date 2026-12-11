"""The AI-DLC service must never publish fabricated data.

WHAT WAS THERE, removed 2026-11-19. Five routes returned hardcoded data behind
`live: false, source: "mock"`:

    projects   two invented repositories ("Payment Service Refactor",
               "KYC Automation Agent") with invented team members and progress
    findings   a "Hardcoded API key detected in config.ts" at line 42, and a
               missing-validation finding in payment.ts
    metrics    invented evaluator pass rates
    audit      invented audit entries, each asserting an actor and a timestamp
    harnesses  invented harness instances with total_users=23,
               total_requests=4610 and detection_confidence=0.65

139 lines of it. `live: false` made it honest by the letter of the badge contract, and
the content still made it the worst kind of demo data: specific, plausible, and about
files, people and events that do not exist in any account.

THE ACTUAL DEFECT WAS NOT THE MOCK, IT WAS WHAT THE MOCK REPLACED. In
`discover_projects`, `live` is set True by a SUCCESSFUL `list_repositories` call, and the
code then did:

    if not projects:
        return self._get_mock_projects(limit)

A MEASURED ZERO -- CodeCommit answered and no repository carries an aidlc-docs/
directory -- was thrown away and replaced with fiction. Two conditions that mean opposite
things ("the read failed" and "the read succeeded and found nothing") both became the
same mock.

These tests pin the DISTINCTION rather than the absence of a string, because an
absence-only test is satisfied by renaming the field.
"""
from __future__ import annotations

import ast
from pathlib import Path

import pytest

SERVICE = (Path(__file__).resolve().parents[1] / "src" / "services"
           / "govern_aidlc_service.py")


def _code_only(src: str) -> str:
    """Source with docstrings and comments removed.

    Required, and the reason is recorded in this repo already: a source assertion is
    otherwise satisfied by the COMMENT that describes the line. Every mention of `mock`
    left in this file is prose explaining what was deleted, and a naive grep would match
    those and fail for documenting its own fix.
    """
    tree = ast.parse(src)
    docstrings = set()
    for node in ast.walk(tree):
        if isinstance(node, (ast.Module, ast.ClassDef, ast.FunctionDef,
                             ast.AsyncFunctionDef)):
            doc = ast.get_docstring(node, clean=False)
            if doc:
                docstrings.add(doc)
    out = []
    for node in ast.walk(tree):
        if isinstance(node, ast.Constant) and isinstance(node.value, str):
            if node.value in docstrings:
                continue
            out.append(node.value)
        elif isinstance(node, ast.Name):
            out.append(node.id)
        elif isinstance(node, ast.Attribute):
            out.append(node.attr)
    return "\n".join(out)


@pytest.fixture(scope="module")
def code() -> str:
    return _code_only(SERVICE.read_text(encoding="utf-8"))


def test_the_extraction_is_non_trivial(code: str):
    """Guards the gate: an AST walk that returns nothing must not read as clean."""
    assert len(code) > 2000, (
        f"only {len(code)} chars of code-only text extracted from "
        f"{SERVICE.name}; the AST walk has stopped working and every assertion below "
        f"is vacuous."
    )


def test_no_response_claims_to_be_mock(code: str):
    assert "mock" not in code.lower(), (
        "the AI-DLC service emits `mock` somewhere in CODE (not prose). Fabricated "
        "projects, findings, evaluator metrics, audit entries and harness instances were "
        "removed on 2026-11-19; publishing invented data on a governance surface is worse "
        "than publishing an empty one, because a specific finding is the kind of row "
        "somebody acts on."
    )


def test_no_mock_producer_methods_remain(code: str):
    tree = ast.parse(SERVICE.read_text(encoding="utf-8"))
    offenders = [
        n.name for n in ast.walk(tree)
        if isinstance(n, (ast.FunctionDef, ast.AsyncFunctionDef))
        and ("mock" in n.name.lower() or "fake" in n.name.lower()
             or "sample" in n.name.lower())
    ]
    assert not offenders, (
        f"mock-producing methods are back in the AI-DLC service: {offenders}. "
        f"Two were deleted (139 lines); a response must report what it measured."
    )


def test_a_successful_but_empty_read_is_live_and_a_failed_one_is_not():
    """The distinction the mock destroyed, asserted functionally.

    No AWS: the CodeCommit client is stubbed. A successful list returning zero repos is a
    MEASURED ZERO (`live=True`); a client error is UNKNOWN (`live=False`). Both produce an
    empty project list, so `live` and `note` are the only things telling them apart -- and
    the old code answered both with the same fabricated projects.
    """
    from botocore.exceptions import ClientError

    from services.govern_aidlc_service import GovernAidlcService

    class _EmptyButHealthy:
        class exceptions:
            class FolderDoesNotExistException(Exception):
                pass

        def list_repositories(self):
            return {"repositories": []}

    class _Broken(_EmptyButHealthy):
        def list_repositories(self):
            raise ClientError(
                {"Error": {"Code": "AccessDeniedException", "Message": "nope"}},
                "ListRepositories")

    svc = GovernAidlcService()
    svc._cc_client = _EmptyButHealthy()
    ok = svc.discover_projects(limit=10)
    assert ok.projects == [] and ok.total == 0
    assert ok.live is True, (
        "a successful list_repositories returning zero repos is a MEASURED ZERO; "
        "live=False would report it as a failed read."
    )
    assert ok.note and "measured zero" in ok.note.lower(), (
        f"the measured-zero case must say so in its note; got {ok.note!r}"
    )

    svc2 = GovernAidlcService()
    svc2._cc_client = _Broken()
    bad = svc2.discover_projects(limit=10)
    assert bad.projects == [] and bad.total == 0
    assert bad.live is False, (
        "a failed read must not claim live=True: the project population is UNKNOWN."
    )
    assert bad.note and "unknown" in bad.note.lower(), (
        f"the failed-read case must say the population is UNKNOWN; got {bad.note!r}"
    )
    assert "nope" not in (bad.note or ""), (
        "the raw botocore message must not be echoed into a note -- it embeds the "
        "caller's ARN and account id. Only the error CODE belongs there."
    )
