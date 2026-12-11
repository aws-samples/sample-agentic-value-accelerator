"""The route-handler census written into comments must match the tree it describes.

THE DEFECT THIS EXISTS FOR. Six files stated "532 of 660 route handlers are plain
`def`". The pair did not reproduce against any tree, and nobody noticed for as long as
it took two independent agents to measure it on 2026-10-26. The real census that day was
610 of 667. Nothing had changed in the handlers; the number had simply never been
re-measured after it was first written, and each of the six sites had been written as the
EXPLANATION of a previous fix, so the next author restating it was doing what the file
said was true.

That is the same propagation shape as the SR 26-2 falsehood recorded in CLAUDE.md: a
wrong fact reaches N comments, each comment lends it authority, and no gate can fail.
A census in a comment is a measurement with no expiry date on it.

SO THE RULE IS: if a file states the census, this test re-derives it from source and
fails on drift. Correcting the digits by hand is not a fix; re-running the measurement is.

WHY A REGEX OVER COMMENTS RATHER THAN ONE CONSTANT. A single module-level constant that
the comments interpolated would be cleaner and is the usual advice, but these are
docstrings and `#` comments in six unrelated modules -- including a docker-compose.yaml
that is not Python at all -- so there is nothing for them to import. Pinning the prose is
what actually defends the prose.

THE PREDICATE, stated here because a number without its predicate is how this started:
a line whose first non-space token is a decorator `@<object>.<verb>(` for an HTTP verb,
then the first `def` / `async def` within the following 60 lines. Note it must scan all
of src/, not just src/api/routes/ -- 5 of the 667 are registered directly on the app in
main.py, so a scan of routes/ alone reports 662 and silently undercounts. That 5-route
gap is exactly what made two measurements of the same tree disagree.
"""

from __future__ import annotations

import re
import subprocess
from pathlib import Path

import pytest

SRC = Path(__file__).resolve().parents[1] / "src"
# parents: 0=tests 1=backend 2=control_plane 3=platform 4=repo root.
# Asserted rather than trusted, because an off-by-one here yields
# platform/platform/... and every site then reports "has moved or been deleted",
# which reads as a real finding instead of a broken test.
REPO = Path(__file__).resolve().parents[4]
assert (REPO / "CLAUDE.md").exists(), f"repo root misresolved to {REPO}"

_DECORATOR = re.compile(
    r"^\s*@[A-Za-z_][A-Za-z0-9_.]*\.(get|post|put|patch|delete|head|options)\s*\("
)

# "610 of 667 route handlers", "610 of 667 handlers", "610 of this app's 667 route handlers".
# `[\s#]+` rather than `\s+` because in docker-compose.yaml and in `#` comment blocks the
# phrase wraps across lines and the continuation line starts with a comment marker, so a
# plain `\s+` silently fails to match and the gate reports "no census phrase found" on a
# file that plainly states one.
_CENSUS_PAIR = re.compile(
    r"(\d{2,4})[\s#]+of[\s#]+(?:this app's[\s#]+)?(\d{2,4})[\s#]+(?:route[\s#]+)?handlers"
)

# Files that state the census, ENROLLED here for stable per-site test ids.
#
# This list used to be the whole gate, and it could not fail. Every test in this file is
# parametrized over it, so DELETING an entry deleted that site's coverage and the file
# stayed green - a memo wearing a gate's clothes. Found by a repo-wide audit on 2026-11-05
# (41309030) and re-confirmed before this fix by removing `docker-compose.yaml`, which left
# the file at 11 passed.
#
# The old comment here argued that "a glob would quietly stop covering a site that got
# renamed". That reasoning is backwards and was the bug: a hand-kept list is what stops
# covering a renamed site, silently, whereas a scan NOTICES the rename. The accounting
# identity in `test_census_sites_is_exactly_the_files_that_state_a_census` below now derives
# the population from the tree and asserts it equals this list, so both directions are shut:
# a site that stops stating a census, AND a NEW site that starts stating a stale one - which
# the old list could never have caught, and which is exactly how "532 of 660" reached six
# files in the first place.
CENSUS_SITES = (
    "platform/control_plane/backend/src/core/threadpool.py",
    "platform/control_plane/backend/src/main.py",
    "platform/control_plane/backend/src/api/routes/health.py",
    "platform/control_plane/backend/tests/test_threadpool_sizing.py",
    "platform/control_plane/docker-compose.yaml",
)

# This file's own repo-relative path, DERIVED rather than typed, so renaming it cannot
# silently turn the self-exclusion below into a stale entry.
_SELF = Path(__file__).resolve().relative_to(REPO).as_posix()

# Files that match the census phrase but must NOT be enrolled, each with its reason.
# Named and asserted (both directions, below) rather than silently filtered out, because an
# exclusion list is the place this gate would rot next.
SCAN_EXCLUSIONS = {
    _SELF: (
        "this file. Its docstring quotes the banned stale pair '532 of 660' once and the "
        "historical '610 of 667' measurement three times, as NARRATIVE about how the defect "
        "was found - not as a claim about the current tree. Enrolling it would make the gate "
        "fail for correctly recording its own history, and CLAUDE.md requires that a "
        "correction be able to quote what it supersedes."
    ),
}


def _census() -> tuple[int, int, int]:
    """Return (total, plain_def, async_def) over every registered HTTP route in src/."""
    total = plain = asyn = 0
    for path in sorted(SRC.rglob("*.py")):
        lines = path.read_text(encoding="utf-8", errors="replace").splitlines()
        for i, line in enumerate(lines):
            if not _DECORATOR.match(line):
                continue
            total += 1
            for j in range(i + 1, min(i + 60, len(lines))):
                stripped = lines[j].lstrip()
                if stripped.startswith("async def "):
                    asyn += 1
                    break
                if stripped.startswith("def "):
                    plain += 1
                    break
    return total, plain, asyn


def _census_phrase_sites() -> dict[str, list[tuple[str, str]]]:
    """Every TRACKED file whose text states an "N of M handlers" census.

    THE INDEPENDENT POPULATION. Derived from the tree, so it cannot drift from reality the
    way the enrolled list could.

    WHY A `git grep` PREFILTER AND NOT A PLAIN WALK. Applying `_CENSUS_PAIR` to all 6062
    tracked files takes 17s, which is too slow for a unit test. `git grep` narrows it to the
    176 files containing the word `handlers` and the whole thing then runs in ~2.5s. The
    prefilter is SOUND rather than merely convenient: `_CENSUS_PAIR` requires the contiguous
    literal `handlers`, and a regex literal cannot match across a line break, so every file
    the real regex matches necessarily contains `handlers` on some single line. Measured
    both ways - the prefiltered scan returns the identical 6 files as the full walk.

    WHY THE REAL REGEX STILL RUNS IN PYTHON, over whole-file text. `git grep` is LINE-based;
    `_CENSUS_PAIR` uses `[\\s#]+`, which matches newlines, because the phrase WRAPS across
    lines in docker-compose.yaml and in `#` comment blocks. A line-based grep for the full
    phrase silently misses docker-compose.yaml - verified: a line-oriented grep returns 5
    files and omits exactly that one, which is the site the wrapping note at `_CENSUS_PAIR`
    was written about.

    NO `--cached`. git grep without it searches the WORKING TREE over tracked paths, which
    is the same content `read_text` sees below; prefiltering the index while asserting over
    the working tree could disagree on an unstaged edit.

    KNOWN LIMIT, stated rather than discovered later: the population is TRACKED files, so a
    brand-new file that states a census and has never been `git add`ed is not scanned. That
    is deliberate - this gate defends SHIPPED prose, and the tree carries dozens of
    untracked `.scratch_*` directories whose contents are not claims about anything. It is
    the same blind spot `scan-staged-secrets.sh` has, for the same reason.
    """
    proc = subprocess.run(
        ["git", "grep", "-l", "-I", "-e", "handlers"],
        cwd=REPO,
        capture_output=True,
        text=True,
    )
    # rc 0 = matches, 1 = no matches, anything else is a broken invocation. A silent empty
    # result here would make every assertion below vacuous, so it fails loudly instead.
    assert proc.returncode in (0, 1), (
        f"`git grep` failed (rc={proc.returncode}) so the census-site population could not "
        f"be measured, and this gate would otherwise pass by scanning nothing. This test "
        f"requires a git checkout; a source tarball without history cannot run it.\n"
        f"stderr: {proc.stderr[:500]}"
    )

    sites: dict[str, list[tuple[str, str]]] = {}
    for rel in proc.stdout.splitlines():
        rel = rel.strip()
        if not rel:
            continue
        found = _CENSUS_PAIR.findall((REPO / rel).read_text(encoding="utf-8", errors="replace"))
        if found:
            sites[rel] = found
    return sites


def test_census_sites_is_exactly_the_files_that_state_a_census():
    """THE ACCOUNTING IDENTITY: every file stating a census is enrolled or excluded, once.

    This is what makes deleting a `CENSUS_SITES` entry a failure instead of a quiet
    narrowing, and it is also the only thing that can catch a NEW site - a file that starts
    stating the census and is covered by nothing. That second direction matters more: the
    "532 of 660" pair reached SIX files by being copied into new ones, and a hand-kept list
    is blind to exactly that.
    """
    scanned = _census_phrase_sites()

    # Non-vacuity first, and separately: a scan that found nothing would satisfy every set
    # operation below. Asserted against the enrolled sites rather than a bare count, so a
    # prefilter that silently stopped matching cannot pass this either.
    assert set(CENSUS_SITES) <= set(scanned), (
        f"the scan did not find census phrases in enrolled sites "
        f"{sorted(set(CENSUS_SITES) - set(scanned))}. Either the wording drifted out of "
        f"_CENSUS_PAIR's reach, the file was renamed, or the scan itself is broken - in all "
        f"three cases this gate had stopped covering those files."
    )

    unenrolled = sorted(set(scanned) - set(CENSUS_SITES) - set(SCAN_EXCLUSIONS))
    assert unenrolled == [], (
        f"these files state an \"N of M handlers\" census but are covered by nothing: "
        f"{unenrolled}. Add each to CENSUS_SITES (its numbers must then match the measured "
        f"tree) or to SCAN_EXCLUSIONS with a reason. Do not delete the phrase to make this "
        f"pass unless the file genuinely should not state a census."
    )

    vanished = sorted(set(CENSUS_SITES) - set(scanned))
    assert vanished == [], (
        f"these enrolled sites no longer state a census: {vanished}. If that is intended, "
        f"remove them from CENSUS_SITES in the same diff - an entry whose file stopped "
        f"stating the census is coverage this gate is no longer providing."
    )


def test_the_scan_exclusions_are_not_stale():
    """An exclusion whose file stopped matching is an obsolete exemption.

    Same shape as the catalog contract's documented-exception test: an exemption that
    silently stops being needed is how exemption lists grow.
    """
    scanned = _census_phrase_sites()
    for rel, reason in SCAN_EXCLUSIONS.items():
        assert rel in scanned, (
            f"{rel} is excluded from the census-site scan but no longer states a census "
            f"phrase at all, so the exclusion is obsolete - remove it. Reason on record "
            f"was: {reason}"
        )
        assert reason.strip(), f"exclusion {rel} has no reason recorded"
    # Pinned so an exclusion cannot be added without it showing up in a diff. There is no
    # external population for "files allowed to narrate the census", so this is the only
    # device: the one entry is this file itself.
    assert len(SCAN_EXCLUSIONS) == 1
    assert set(SCAN_EXCLUSIONS) == {_SELF}


def test_every_decorator_resolves_to_a_handler():
    """An unresolved decorator means the census is silently incomplete.

    This is asserted FIRST and separately, because a predicate that quietly fails to
    classify some routes produces a plausible-looking number. The earlier disagreement
    between two measurements of this same tree was exactly that: one used a 3-line
    window and under-resolved the stacked decorators.
    """
    total, plain, asyn = _census()
    assert total == plain + asyn, (
        f"{total - plain - asyn} route decorator(s) did not resolve to a handler, so "
        f"the census ({plain} + {asyn}) does not partition the {total} routes found. "
        "Widen the look-ahead window rather than accepting the smaller number."
    )
    assert total > 100, f"only {total} routes found; the predicate has stopped matching"


@pytest.mark.parametrize("relpath", CENSUS_SITES)
def test_written_census_matches_the_tree(relpath):
    """A stated "N of M handlers" must equal the measured census."""
    path = REPO / relpath
    assert path.exists(), f"census site has moved or been deleted: {relpath}"

    total, plain, _asyn = _census()
    text = path.read_text(encoding="utf-8", errors="replace")
    found = _CENSUS_PAIR.findall(text)

    assert found, (
        f"{relpath} is listed as stating the route-handler census but no "
        '"N of M handlers" phrase was found. Either it no longer states the census '
        "(remove it from CENSUS_SITES) or the wording drifted out of this test's reach, "
        "which would make the gate silently stop covering it."
    )

    for stated_plain, stated_total in found:
        assert (int(stated_plain), int(stated_total)) == (plain, total), (
            f"{relpath} states {stated_plain} of {stated_total} plain-`def` route "
            f"handlers; the tree measures {plain} of {total}. Re-run the predicate in "
            "the docstring of this file and update the prose - do not just edit the "
            "digits to make this pass."
        )


@pytest.mark.parametrize("relpath", CENSUS_SITES)
def test_the_known_stale_pair_is_not_reintroduced(relpath):
    """"532 of 660" must never come back.

    Pinned by value because this exact pair propagated to six files. The rule in
    CLAUDE.md is that a correction landing only in a chat reply WILL be re-introduced,
    so the correction is pinned where the next author will trip over it.
    """
    text = (REPO / relpath).read_text(encoding="utf-8", errors="replace")
    for stale in ("532 of 660", "532 of this app's 660"):
        assert stale not in text, (
            f'{relpath} has reintroduced the stale census "{stale}". It never '
            "reproduced against any tree. Measure, do not copy."
        )
