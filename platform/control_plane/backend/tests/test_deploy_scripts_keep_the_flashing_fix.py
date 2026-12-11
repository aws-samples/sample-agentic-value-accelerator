"""The deploy scripts keep the properties that stop the Govern module flashing.

## WHY THIS IS A GATE AND NOT A COMMENT IN THE SCRIPT

The flashing fix is four properties of `deploy-frontend.sh`, and every one of them is a
one-character or one-line edit away from being undone, silently:

  * drop `--cache-control` from either upload,
  * put `index.html` back in the bulk sync so it uploads with the assets,
  * re-add `--delete` to the asset sync,
  * remove the pre-flight.

None of those changes fails anything. The deploy still exits 0, the site still loads for
whoever runs it, and the breakage only appears for OTHER people, minutes to an hour later,
as a page that reloads forever. That is the shape a gate is for: a defect whose author
cannot see it.

## THE DEFECT, MEASURED (2026-12-10, live CDN)

`index.html` returned **no `cache-control` header at all**, with `x-cache: Hit from
cloudfront` and `age: 1633` - so the file that NAMES the chunk hashes was edge-cached for up
to CloudFront's legacy DefaultTTL of 3600s with no revalidation. Meanwhile `s3 sync --delete`
had removed the previous generation of chunks (`assets/index-DX8_H4Nj.js` -> 404).

A client holding that cached index requests hashes that no longer exist, 404s, and the app
reloads: React Router's route-module loader calls `location.reload()` unthrottled on a failed
chunk, and Vite's `preloadError` handler reloads every 10s - back onto the same stale index.
Govern is almost entirely lazy tabs, so it is the module that shows it.

## WHAT THIS GATE DOES **NOT** CLAIM

**It does not make the flashing impossible.** It asserts that the tracked script still has
the properties that prevent it. A deploy done by hand - `aws s3 sync` typed at a prompt, which
is how the last several actually happened - bypasses this entirely and will reintroduce the
defect with nothing going red.

Closing that needs one of two things this gate cannot provide:

  1. a CloudFront **response-headers policy** plus an `/assets/*` cache behaviour, so the
     headers are a property of the DISTRIBUTION rather than of whoever uploaded. Then no
     uploader can get it wrong. This is the real "once and for all" and it is an
     infrastructure change, not a script change.
  2. a deploy path nobody can bypass - a pipeline rather than a laptop.

Both are recorded in the MR. This gate is the floor, not the ceiling, and saying so is the
point: a reader who thinks the script is the fix will stop looking for the policy.
"""

from __future__ import annotations

from pathlib import Path

import pytest

SCRIPTS = Path(__file__).resolve().parents[2] / "scripts"
FRONTEND = SCRIPTS / "deploy-frontend.sh"
BACKEND = SCRIPTS / "deploy-backend.sh"
DOCKERFILE = Path(__file__).resolve().parents[1] / "Dockerfile"


def _read(p: Path) -> str:
    assert p.exists(), f"{p} is missing - the deploy path cannot be gated if it is gone"
    return p.read_bytes().decode("utf-8")


# ─────────────────────────────────────────────────────────────────────────────────────
# The frontend script: the four properties that stop the flashing
# ─────────────────────────────────────────────────────────────────────────────────────


def test_index_html_is_uploaded_uncacheable():
    """`index.html` must carry a no-cache directive.

    It is the POINTER that names the chunk hashes. A cached pointer into deleted chunks is
    the entire defect, so this is the single most important line in the script.
    """
    src = _read(FRONTEND)
    assert "no-cache" in src, (
        "deploy-frontend.sh no longer sets a no-cache Cache-Control. Without it a cached "
        "index.html points at chunk hashes that may no longer exist, and the app reloads in "
        "a loop. Measured on the live CDN 2026-12-10: index.html had NO cache-control and "
        "was served with age=1633 from a CloudFront edge."
    )
    # And it must be applied to index.html specifically, not merely mentioned somewhere.
    assert "--cache-control \"no-cache, must-revalidate\"" in src, (
        "the no-cache directive is not being passed as --cache-control; a mention in a "
        "comment does not set a header"
    )


def test_assets_are_uploaded_immutable():
    """Content-hashed assets get a long max-age, which is safe BECAUSE they are hashed."""
    src = _read(FRONTEND)
    assert "max-age=31536000, immutable" in src, (
        "deploy-frontend.sh no longer marks assets immutable. This is not just a "
        "performance loss: without it every asset inherits CloudFront's 3600s default, "
        "which is the same mechanism that strands index.html."
    )


def test_assets_upload_before_the_index_that_names_them():
    """ORDER IS THE FIX, not a preference.

    If `index.html` lands first, every client that reads it immediately requests chunks that
    are still uploading - the same 404-into-reload-loop, just in a narrower window. So the
    content-addressed assets must become fetchable BEFORE the pointer flips.

    Asserted by POSITION in the file, because that is the thing that matters and no
    substring check can see it.
    """
    src = _read(FRONTEND)
    asset_sync = src.find('--exclude "index.html"')
    index_upload = src.find('for f in index.html build-info.json')
    assert asset_sync != -1, "the asset sync no longer excludes index.html, so they upload together"
    assert index_upload != -1, "the separate index.html upload step is gone"
    assert asset_sync < index_upload, (
        "index.html is uploaded BEFORE the assets it names. A client reading the new index "
        "will request chunks that have not landed yet and reload. Assets first, pointer last."
    )


def test_delete_is_not_unconditional():
    """`--delete` removed the previous generation the instant the new one landed.

    That is what turned a stale client into a HARD failure rather than a slow one. It is
    allowed only behind the explicit `--prune-assets` flag, so the destructive form is a
    decision rather than a default.
    """
    src = _read(FRONTEND)
    for line in src.splitlines():
        stripped = line.strip()
        if stripped.startswith("#") or "--delete" not in stripped:
            continue
        # The only permitted occurrence is inside the prune branch, which is guarded by the
        # flag. Locate it by the flag's own variable rather than by line number.
        prune_branch = src.find("if [[ $PRUNE_ASSETS -eq 1 ]]")
        occurrence = src.find(stripped)
        assert prune_branch != -1 and occurrence > prune_branch, (
            "a `--delete` appears outside the --prune-assets branch. Deleting the previous "
            "generation of chunks on every deploy is half of the flashing defect: a client "
            "holding the old index.html hard-fails instead of completing."
        )


def test_preflight_runs_before_anything_is_uploaded():
    """A deploy that fails HALFWAY is worse than one that refuses to start.

    Assets land, the index does not, and clients sit mid-generation. Asserted by position:
    the bucket/distribution checks must precede the first upload.
    """
    src = _read(FRONTEND)
    preflight = src.find("Pre-flight: confirming the bucket and distribution exist")
    first_upload = src.find("aws s3 sync")
    assert preflight != -1, "the frontend pre-flight check is gone"
    assert first_upload != -1, "no s3 sync found - has the script's shape changed?"
    assert preflight < first_upload, "the pre-flight runs AFTER the first upload, so it cannot prevent a partial deploy"


def test_the_invalidation_does_not_blow_away_the_immutable_assets():
    """Invalidating `/*` throws away a warm cache for files that cannot go stale."""
    src = _read(FRONTEND)
    assert "'/index.html' '/build-info.json' '/'" in src, (
        "the invalidation no longer targets just the uncacheable pointers"
    )
    assert "--paths '/*'" not in src, (
        "the invalidation is back to /*, which discards the immutable asset cache for no "
        "benefit and is the slow, billable form"
    )


# ─────────────────────────────────────────────────────────────────────────────────────
# The backend script and the image label: provenance, the other half of the deploy fix
# ─────────────────────────────────────────────────────────────────────────────────────


def test_backend_build_passes_the_commit_into_the_image():
    """The Dockerfile's OCI revision LABEL is useless unless the build arg is passed.

    A declared-but-never-populated field is the defect shape this repo keeps finding - the
    first version of `verify_deployed_provenance.py` carried an `oci_revision` key that
    nothing filled in, so it was structurally None for every image forever.
    """
    src = _read(BACKEND)
    assert "--build-arg \"AVA_BUILD_COMMIT=" in src, (
        "deploy-backend.sh no longer passes AVA_BUILD_COMMIT, so the image's OCI revision "
        "label ships EMPTY and 'which commit is the backend running' has no answer again"
    )


def test_the_dockerfile_declares_the_label_the_build_arg_feeds():
    """Both halves must exist, or the pair is decorative."""
    src = _read(DOCKERFILE)
    assert "ARG AVA_BUILD_COMMIT" in src, "the Dockerfile no longer accepts AVA_BUILD_COMMIT"
    assert "org.opencontainers.image.revision" in src, (
        "the OCI revision label is gone from the Dockerfile, so the build arg has nowhere to land"
    )


def test_the_commit_does_not_leak_onto_the_unauthenticated_health_endpoint():
    """`/health` is reachable on the API Gateway origin OUTSIDE the WAF - a plain curl gets 200.

    Putting the running commit there would tell any caller precisely which code to target.
    This was proposed as the "cheapest fix" three times before that was noticed, so it is
    pinned: provenance belongs where reading it already needs credentials.
    """
    main_py = Path(__file__).resolve().parents[1] / "src" / "main.py"
    src = _read(main_py)
    health_block = src[src.find("def health_stage"): src.find("def health_stage") + 600]
    for leak in ("AVA_BUILD_COMMIT", "image.revision", "build_commit", "GIT_SHA"):
        assert leak not in health_block, (
            f"{leak!r} appears in the unauthenticated /health handler. That endpoint is "
            "reachable outside the WAF, so this publishes the running commit to anyone."
        )


@pytest.mark.parametrize("script", [FRONTEND, BACKEND])
def test_discovery_refuses_on_ambiguity_rather_than_picking_one(script: Path):
    """A fallback to `[0]` has already resolved an unrelated app's gateway in this account.

    Six ECS clusters and 52 HTTP APIs live here. A confident wrong answer is worse than an
    exception, so discovery must error on anything but exactly one match.
    """
    src = _read(script)
    assert "ERROR:" in src, f"{script.name} has no error path at all"
    # Both scripts must refuse rather than default when resolution comes back empty.
    assert "exit 1" in src, f"{script.name} never exits non-zero, so a failed resolution proceeds"
