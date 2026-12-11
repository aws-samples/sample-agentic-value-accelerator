"""Every router mounted at API_PREFIX must also be mounted behind the stage prefix.

THE DEFECT THIS EXISTS FOR, measured on the deployed demo account 2026-11-18.
`main.py` mounts each router twice: once at `API_PREFIX`, and again at
`ROOT_PATH + API_PREFIX` so the app answers behind an API Gateway stage. The second
block is a hand-written restatement of the first, and nothing compared them. Block 1
carried 103 distinct routers, block 2 carried 99, and four routes -- data-sources,
data-catalog, validation and audit-posture -- returned 404 through the `/dev` stage
while working perfectly in-process.

WHY NO EXISTING TEST CAUGHT IT, which is the reason this one is static rather than
functional. Every test in this suite imports the app and exercises routes at
`API_PREFIX`; so does local dev; so do the container's own internal calls. The
divergence is observable ONLY through a stage prefix, i.e. only in a deployed
environment, which is precisely where nothing was asserting. The deployed log contained
both answers for one path seconds apart -- 401 on `/api/v1/govern/data-sources/status`
from 127.0.0.1, and 404 on `/dev/api/v1/govern/data-sources/status` from the gateway.

It was also invisible as a 404: CloudFront rewrites 404 to /index.html with status 200
for SPA routing, so the browser got HTML for an API call and the UI rendered every data
source as "not probed". A missing mount wearing the costume of a measurement gap.

THE POPULATION IS main.py ITSELF, parsed -- not a list maintained here. A hand-kept
list of expected routers in this file would reproduce the exact bug it is meant to
catch, one level up.
"""
from __future__ import annotations

import re
from pathlib import Path

import pytest

MAIN = Path(__file__).resolve().parents[1] / "src" / "main.py"

#: The comment that separates the two mount blocks. Asserted to exist, because if this
#: marker is ever reworded the split silently collapses and the test would compare the
#: file against itself and pass -- the unfailable-gate shape this repo keeps finding.
MARKER = "# Include routers with stage prefix for API Gateway"

INCLUDE = re.compile(
    r"app\.include_router\(\s*([A-Za-z0-9_]+)\s*(?:,\s*prefix\s*=\s*(.+?))?\s*\)",
    re.DOTALL,
)


def _mounts(text: str) -> list[tuple[str, str]]:
    out = []
    for m in INCLUDE.finditer(text):
        prefix = (m.group(2) or "").strip()
        out.append((m.group(1), prefix))
    return out


@pytest.fixture(scope="module")
def blocks() -> tuple[list[tuple[str, str]], list[tuple[str, str]]]:
    text = MAIN.read_text(encoding="utf-8")
    assert MARKER in text, (
        f"the stage-prefix marker comment is gone from {MAIN.name}. This test splits the "
        f"file on it; without the marker it cannot tell the two mount blocks apart and "
        f"would pass vacuously. Restore the comment or update MARKER here."
    )
    i = text.index(MARKER)
    return _mounts(text[:i]), _mounts(text[i:])


def test_the_two_blocks_are_both_non_trivial(blocks):
    """Guards the gate itself: a regex that stops matching must not read as agreement."""
    plain, staged = blocks
    assert len(plain) > 50, (
        f"only {len(plain)} include_router calls found before the marker. The regex has "
        f"stopped matching the real code, so every assertion below is vacuous."
    )
    assert len(staged) > 50, (
        f"only {len(staged)} include_router calls found after the marker."
    )


def test_every_router_mounted_at_api_prefix_is_also_mounted_behind_the_stage(blocks):
    plain, staged = blocks
    missing = sorted({r for r, _ in plain} - {r for r, _ in staged})
    assert not missing, (
        "These routers are mounted above but NOT behind the stage prefix, so every route "
        "they own returns 404 when the app is reached through an API Gateway stage -- and "
        "CloudFront rewrites that 404 to index.html with status 200, so the caller sees "
        "HTML instead of JSON and no error anywhere:\n  "
        + "\n  ".join(missing)
        + "\n\nAdd `app.include_router(<router>, "
        "prefix=f'{settings.ROOT_PATH}{settings.API_PREFIX}')` inside the "
        "`if settings.ROOT_PATH:` block."
    )


def test_no_router_is_mounted_only_behind_the_stage(blocks):
    """The other direction: a stage-only mount is unreachable in local dev and in tests."""
    plain, staged = blocks
    orphan = sorted({r for r, _ in staged} - {r for r, _ in plain})
    assert not orphan, (
        "These routers are mounted ONLY behind the stage prefix, so they do not exist in "
        "local development, in this test suite, or on any deployment without ROOT_PATH "
        "set:\n  " + "\n  ".join(orphan)
    )


def test_staged_prefixes_all_carry_root_path(blocks):
    """A staged mount that forgets ROOT_PATH is a duplicate mount, not a stage mount.

    Without this, pasting a line into the stage block and leaving its prefix as plain
    `settings.API_PREFIX` would satisfy the set comparison above while mounting nothing
    new -- the route would still 404 behind the stage and the gate would be green.
    """
    _plain, staged = blocks
    bad = [(r, p) for r, p in staged if "ROOT_PATH" not in p]
    assert not bad, (
        "These mounts sit inside the stage block but their prefix does not reference "
        "settings.ROOT_PATH, so they re-mount the router at the same path instead of "
        "behind the stage:\n  "
        + "\n  ".join(f"{r} -> prefix={p!r}" for r, p in bad)
    )
