"""Answer "which commit is the demo running?" - and say so plainly when nothing can.

    python scripts/verify_deployed_provenance.py              # live read, both tiers
    python scripts/verify_deployed_provenance.py --self-test  # controls only, no AWS

Read-only. Makes no write of any kind and starts no deployment.

## WHY THIS EXISTS

Measured 2026-12-09 against `ava-demo`/us-east-1: the running backend image is tagged
`latest` and nothing else, its task definition references the ECR repo UNTAGGED, its image
config carries NO labels, and the served frontend bundle has empty S3 metadata and no build
stamp. So the question in this module's title had no answer at all, on either tier, while
every signal that LOOKS like provenance was present and healthy: new content-hashed asset
filenames, a fresh upload timestamp, and a CloudFront invalidation that completed 12 seconds
after the upload.

That combination is the whole hazard. The deploy looked current and was serving code from
~2026-11-21, twelve days older than its own timestamp. A content hash identifies BYTES, never
the commit that produced them, and a fresh timestamp dates the UPLOAD, never the source.

## THE ORDER OF PREFERENCE IS DELIBERATE

1. A commit STATED by the deployment (an ECR sha tag, an OCI revision label, S3 object
   metadata, a sha in `/health`). This is the only tier that is proof.
2. Failing that, route-inventory dating: ask the live app which routes it serves and bracket
   that against main's history. This is EVIDENCE, not proof - it bounds the build, and the
   bound is only as tight as the route churn in the window.

The script never silently promotes (2) to (1). A bracket is printed as a bracket.

## FOUR TRAPS THIS ENCODES, EACH PAID FOR

**Never probe routes through CloudFront.** WAF Bot Control returns a 403 to plain clients,
and it returns the SAME 403 - byte-identical, 919 bytes - for a route that cannot possibly
exist. Read as "403 means the route is there" that is a confident wrong answer about every
route at once. The API Gateway origin answers honestly (`401` with
`{"detail":"Missing authorization token"}` when a route exists, `404` with
`{"detail":"Not Found"}` when it does not), so the probe targets the origin and asserts BOTH
controls before believing any result.

**A bare router prefix 404s even when the router is mounted.** `/govern/auditability` is not
an endpoint; `/govern/auditability/statement` is. Probing the prefix reports every
prefix-only router as absent. Endpoint paths are parsed out of the route source.

**An author date is not a reachability date.** A commit authored on 2026-11-30 can reach main
on 2026-12-08, and dating a build against the author date puts the boundary eight days in the
wrong place. Two route files looked like 11-30/12-02 anchors and had both entered main in one
merge the day before this was written. Anchors therefore carry the date of the FIRST-PARENT
merge that brought them into main, which is when a build could first have contained them.

**Finding nothing is a broken probe until proven otherwise.** If the positive control is
absent, or the negative control is present, the run reports UNINFORMATIVE and exits non-zero
rather than reporting "very stale". Absence of evidence arrives looking exactly like evidence
of absence, and it is the reassuring direction that costs you a day.

## THE CHEAPEST FIX, FOR WHOEVER READS THIS NEXT

`GET /health` already returns `{"status","name","version"}` unauthenticated, with `version`
a hardcoded `"1.0.0"`. Bake the commit into that field at build time and provenance becomes
one unauthenticated request, with no AWS credentials needed at all. Everything below is the
fallback that exists because nothing states the commit today.
"""

from __future__ import annotations

import argparse
import json
import re
import subprocess
import sys
import urllib.error
import urllib.request
from pathlib import Path
from typing import Dict, List, Optional, Tuple

#: Repo root. `parents[4]` because this file sits at
#: platform/control_plane/backend/scripts/<this>.py - scripts, backend, control_plane,
#: platform, root. An off-by-one here makes every `git log` run outside the repo and return
#: nothing, which the self-test reports as "the git derivation is broken" rather than as an
#: empty anchor set, because an empty population is how a derived gate goes vacuous.
REPO = Path(__file__).resolve().parents[4]
ROUTES = REPO / "platform" / "control_plane" / "backend" / "src" / "api" / "routes"

REGION = "us-east-1"
CLUSTER = "ava-cp-dev-110193-cluster"
SERVICE = "ava-cp-dev-110193-service"
ECR_REPO = "ava-cp-dev-110193-backend"
FRONTEND_BUCKET = "ava-cp-dev-110193-frontend"

#: The distribution is found by its ALIAS, not by a hardcoded id. Two reasons, and the second
#: is the one that matters: an id would not survive the distribution being replaced, and the
#: id appears in no tracked file in this repo today while this hostname already does - so
#: hardcoding it would put a new account-specific identifier into version control to save a
#: single API call.
DEMO_HOSTNAME = "ava-demo.fsi.pace.aws.dev"

#: A 7-to-40 char lowercase hex string: what a commit sha tag looks like. `latest` and
#: `UNTAGGED` must never satisfy this.
SHA_TAG = re.compile(r"^[0-9a-f]{7,40}$")

#: A route that cannot exist. The negative control: this MUST 404, or the probe is reading
#: something other than the app (a WAF, a proxy, an error page) and no result is believable.
IMPOSSIBLE_ROUTE = "/govern/audit/this-route-cannot-exist-9f3a2b"

#: A route old enough that every candidate build contains it. The positive control: this MUST
#: NOT 404. If it does, the base URL or prefix is wrong and every "absent" below is an
#: artefact of that, not a fact about the deployment.
ANCIENT_ROUTE = "/govern/audit/events"


def sh(*args: str, cwd: Optional[Path] = None) -> str:
    """Run a command and return stdout, or "" if it fails. Never raises."""
    try:
        out = subprocess.run(
            args, cwd=str(cwd or REPO), capture_output=True, timeout=120
        )
        return out.stdout.decode("utf-8", errors="replace").strip()
    except Exception:
        return ""


def aws_json(*args: str) -> Optional[dict]:
    """Call the AWS CLI with --output json and parse. None on any failure.

    The region is passed EXPLICITLY on every call. This host exports
    AWS_REGION=us-west-2, which is not one of this project's three region tiers, and a
    wrong-region read does not reliably come back empty - it can return a populated,
    self-consistent, completely wrong answer.
    """
    raw = sh("aws", *args, "--region", REGION, "--output", "json")
    if not raw:
        return None
    try:
        return json.loads(raw)
    except json.JSONDecodeError:
        return None


# ─────────────────────────────────────────────────────────────────────────────────────
# Tier 1: a commit STATED by the deployment
# ─────────────────────────────────────────────────────────────────────────────────────


def running_backend_digest() -> Tuple[Optional[str], List[str], bool]:
    """The digest the service actually runs, every task's digests, and whether they agree.

    Read from the running TASKS, not from the task definition. The task definition here
    references the repo untagged, so it names no digest at all - and even a tagged definition
    only states what a new task WOULD pull, never what the live ones are running. A fleet
    midway through a deployment runs two digests at once, and reporting either one as "the"
    deployed commit is how a half-rolled deploy reads as a finished one.
    """
    listed = aws_json("ecs", "list-tasks", "--cluster", CLUSTER, "--service-name", SERVICE)
    arns = (listed or {}).get("taskArns") or []
    if not arns:
        return None, [], True
    described = aws_json("ecs", "describe-tasks", "--cluster", CLUSTER, "--tasks", *arns)
    digests = []
    for task in (described or {}).get("tasks", []):
        for c in task.get("containers", []):
            if c.get("name") == "backend" and c.get("imageDigest"):
                digests.append(c["imageDigest"])
    uniq = sorted(set(digests))
    return (uniq[0] if uniq else None), digests, len(uniq) <= 1


def backend_stated_commit(digest: Optional[str]) -> Dict[str, object]:
    """Every place the backend could state its commit, each reported separately.

    Separately on purpose: "the sha tag is missing" and "the OCI label is missing" are
    different repairs, and a single boolean would hide which one to make.
    """
    out: Dict[str, object] = {
        "digest": digest,
        "tags": [],
        "sha_tag": None,
        "oci_revision": None,
        "health_version": None,
        "tag_mutability": None,
    }
    repo = aws_json("ecr", "describe-repositories", "--repository-names", ECR_REPO)
    for r in (repo or {}).get("repositories", []):
        out["tag_mutability"] = r.get("imageTagMutability")

    if digest:
        imgs = aws_json(
            "ecr", "describe-images", "--repository-name", ECR_REPO,
            "--image-ids", f"imageDigest={digest}",
        )
        for d in (imgs or {}).get("imageDetails", []):
            tags = d.get("imageTags") or []
            out["tags"] = tags
            for t in tags:
                # `latest` is hex-free so it cannot match, but exclude it explicitly: the
                # point of this field is a commit, and a tag that merely LOOKS like one is
                # worse than none.
                if t != "latest" and SHA_TAG.match(t):
                    out["sha_tag"] = t
        out["oci_revision"] = oci_revision(digest)
    return out


def cache_header_posture() -> Dict[str, object]:
    """Does the LIVE frontend carry the headers that stop the Govern module flashing?

    ## WHY THIS LIVES HERE AND NOT ONLY IN A TEST
    `test_deploy_scripts_keep_the_flashing_fix.py` pins the properties of the deploy SCRIPT.
    That is worth having, and it CANNOT catch the case that actually caused the outage: a
    deploy typed at a prompt. `aws s3 sync` by hand sets no headers, and no test in the repo
    goes red. Measured 2026-12-10, that is exactly how the live bucket ended up with **no
    `Cache-Control` on any of its 148 objects**.

    So the durable detector has to read the DEPLOYMENT, not the deploy tooling. This answers
    "is the live site currently in the flashing-prone state?" regardless of who deployed it
    or how.

    ## THE TWO HEADERS AND WHY THEY DIFFER
    * `index.html` is the POINTER that names the content-hashed chunks. It must revalidate,
      or a client holds hashes that a later deploy deleted, 404s, and reloads in a loop -
      React Router's route-module loader reloads unthrottled, Vite's `preloadError` every
      10s. Govern shows it worst because nearly all its tabs are lazy chunks.
    * `assets/*` may cache for a year BECAUSE the names carry a content hash: changed bytes
      get a new name, so a long max-age can never serve stale content.

    Read from S3 rather than through CloudFront on purpose. The CDN answer depends on edge
    state and WAF (a plain client gets a 403 from Bot Control here), while the S3 object
    header is the thing a deploy sets and the thing CloudFront derives its TTL from. An
    absent header is the defect whether or not an edge happens to be holding a copy.
    """
    out: Dict[str, object] = {"index": None, "assets_sampled": 0, "assets_uncached": 0}

    head = aws_json("s3api", "head-object", "--bucket", FRONTEND_BUCKET, "--key", "index.html")
    out["index"] = (head or {}).get("CacheControl")

    listed = aws_json(
        "s3api", "list-objects-v2", "--bucket", FRONTEND_BUCKET, "--prefix", "assets/",
    )
    keys = [o["Key"] for o in (listed or {}).get("Contents", [])]
    # Sample rather than head every object: 115 round trips to answer a yes/no costs more
    # than it tells you, and the failure mode here is uniform - a sync either set the header
    # for the whole upload or for none of it.
    for key in keys[:8]:
        h = aws_json("s3api", "head-object", "--bucket", FRONTEND_BUCKET, "--key", key)
        out["assets_sampled"] = int(out["assets_sampled"]) + 1
        if "immutable" not in ((h or {}).get("CacheControl") or ""):
            out["assets_uncached"] = int(out["assets_uncached"]) + 1

    index_cc = out["index"] or ""
    out["index_ok"] = "no-cache" in index_cc or "max-age=0" in index_cc
    out["assets_ok"] = out["assets_sampled"] > 0 and out["assets_uncached"] == 0
    out["flashing_prone"] = not out["index_ok"]
    return out


def oci_revision(digest: str) -> Optional[str]:
    """`org.opencontainers.image.revision` from the image config blob, or None.

    WHY THIS IS READ AND NOT MERELY DECLARED. The first version of this script carried an
    `oci_revision` key that nothing ever populated, so it was structurally None for every
    image forever - a field that reads as a measurement and is a constant. That is the same
    defect shape this repo already records for `bedrock_total_measured`, and it would have
    quietly made the Dockerfile's new LABEL unreadable by the one tool meant to read it.

    The label is NOT in `describe-images`; it lives inside the config blob the manifest
    points at, which has to be fetched separately. A tag can be moved (this repo is
    MUTABLE) but a label travels inside the image, so this survives `latest` being
    repointed - which is precisely the failure that made provenance unanswerable here.
    """
    got = aws_json(
        "ecr", "batch-get-image", "--repository-name", ECR_REPO,
        "--image-ids", f"imageDigest={digest}",
        "--accepted-media-types",
        "application/vnd.docker.distribution.manifest.v2+json",
        "application/vnd.oci.image.manifest.v1+json",
    )
    images = (got or {}).get("images") or []
    if not images:
        return None
    try:
        manifest = json.loads(images[0]["imageManifest"])
        config_digest = manifest["config"]["digest"]
    except (KeyError, json.JSONDecodeError):
        return None

    url_doc = aws_json(
        "ecr", "get-download-url-for-layer", "--repository-name", ECR_REPO,
        "--layer-digest", config_digest,
    )
    url = (url_doc or {}).get("downloadUrl")
    if not url:
        return None
    try:
        with urllib.request.urlopen(url, timeout=60) as resp:
            cfg = json.loads(resp.read())
    except Exception:
        return None
    return revision_from_config(cfg)


def revision_from_config(cfg: dict) -> Optional[str]:
    """The label-reading half, kept PURE so both directions are testable without Docker.

    Split out deliberately. `oci_revision` does three AWS calls and an HTTP fetch, so it can
    only be exercised against a real image - and today's real image has no label, which
    proves only the None branch. A gate that can only go one way is the thing this repo
    keeps finding, so the parsing lives here where the self-test can hand it a config WITH a
    label and a config WITHOUT one.
    """
    labels = ((cfg.get("config") or {}).get("Labels") or {})
    rev = labels.get("org.opencontainers.image.revision") or ""
    # An empty label is an UNSET build arg, not a commit. Returning "" here would make the
    # caller print a blank as though something had been stated.
    return rev.strip() or None


def frontend_stated_commit() -> Dict[str, object]:
    """S3 object metadata on the served entrypoint, plus the deploy instant.

    `Metadata: {}` is the measured state today. The fix is one flag on the sync:
    `aws s3 sync ... --metadata commit=<sha>`.
    """
    head = aws_json(
        "s3api", "head-object", "--bucket", FRONTEND_BUCKET, "--key", "index.html"
    )
    meta = (head or {}).get("Metadata") or {}
    return {
        "last_modified": (head or {}).get("LastModified"),
        "metadata": meta,
        "commit": meta.get("commit") or meta.get("Commit"),
    }


# ─────────────────────────────────────────────────────────────────────────────────────
# Tier 2: route-inventory dating
# ─────────────────────────────────────────────────────────────────────────────────────


def api_base() -> Optional[str]:
    """The API origin the demo actually uses, DISCOVERED from the distribution.

    Not hardcoded and not taken from a list of the account's APIs. `apigateway get-rest-apis`
    returns dozens here, and picking `[0]` has already selected the wrong gateway in this
    account once. The distribution's own origin is the authoritative statement of what the
    demo talks to, including its stage path.
    """
    listed = aws_json("cloudfront", "list-distributions")
    items = ((listed or {}).get("DistributionList") or {}).get("Items") or []
    for dist in items:
        aliases = (dist.get("Aliases") or {}).get("Items") or []
        if DEMO_HOSTNAME not in aliases:
            continue
        for o in (dist.get("Origins") or {}).get("Items", []):
            dom = o.get("DomainName", "")
            if "execute-api" in dom:
                return f"https://{dom}{o.get('OriginPath') or ''}/api/v1"
    return None


def probe(base: str, path: str) -> Tuple[Optional[int], str]:
    """GET base+path, returning (status, body-prefix). A 401/403/404 is a RESULT, not an error."""
    req = urllib.request.Request(base + path, method="GET")
    try:
        with urllib.request.urlopen(req, timeout=30) as resp:
            return resp.status, resp.read(200).decode("utf-8", errors="replace")
    except urllib.error.HTTPError as e:
        return e.code, e.read(200).decode("utf-8", errors="replace")
    except Exception as e:  # network, DNS, TLS
        return None, repr(e)


def endpoint_paths(route_file: Path) -> List[str]:
    """Real endpoint paths from a route module: prefix + each decorator path.

    Parsed rather than guessed, and the bare prefix is deliberately NOT returned on its own.
    A router with no root endpoint 404s on its prefix while being perfectly well mounted,
    which reports a present router as absent.
    """
    try:
        src = route_file.read_bytes().decode("utf-8", errors="replace")
    except OSError:
        return []
    m = re.search(r'APIRouter\(\s*prefix="([^"]+)"', src)
    if not m:
        return []
    prefix = m.group(1)
    paths = []
    for dec in re.finditer(r'@router\.get\(\s*"([^"]*)"', src):
        tail = dec.group(1)
        if "{" in tail:  # a path parameter needs a real id; not usable as an anchor
            continue
        if tail:
            paths.append(prefix + tail)
    return paths


def route_anchors(limit: int = 12) -> List[Tuple[str, str, str]]:
    """(reachability_date, merge_sha, endpoint_path), newest first.

    The date is that of the FIRST-PARENT merge that brought the route file into main - the
    earliest instant at which any build could have contained it. See the module docstring on
    why an author date is the wrong clock.
    """
    listing = sh(
        "git", "log", "--first-parent", "--diff-filter=A", "--format=",
        "--name-only", "origin/main", "--", str(ROUTES),
    )
    anchors: List[Tuple[str, str, str]] = []
    seen = set()
    for rel in listing.splitlines():
        rel = rel.strip()
        if not rel or rel in seen or not rel.endswith(".py"):
            continue
        seen.add(rel)
        meta = sh(
            "git", "log", "--first-parent", "--diff-filter=A", "-1",
            "--format=%ci|%h", "origin/main", "--", rel,
        )
        if "|" not in meta:
            continue
        when, sha = meta.split("|", 1)
        for p in endpoint_paths(REPO / rel)[:1]:
            anchors.append((when.strip()[:19], sha.strip(), p))
    anchors.sort(reverse=True)
    return anchors[:limit]


def date_the_backend(base: str) -> Dict[str, object]:
    """Bracket the deployed build by which routes it serves. Controls first, always."""
    pos_code, _ = probe(base, ANCIENT_ROUTE)
    neg_code, neg_body = probe(base, IMPOSSIBLE_ROUTE)

    controls_ok = pos_code is not None and pos_code != 404 and neg_code == 404
    result: Dict[str, object] = {
        "controls_ok": controls_ok,
        "positive_control": [ANCIENT_ROUTE, pos_code],
        "negative_control": [IMPOSSIBLE_ROUTE, neg_code],
        "present": [],
        "absent": [],
    }
    if not controls_ok:
        result["why"] = (
            "UNINFORMATIVE. A positive control that 404s means the base URL or prefix is "
            "wrong; a negative control that does NOT 404 means something other than the app "
            "is answering (a WAF returns an identical 403 for every path, including "
            "impossible ones). No 'absent' below would be a fact about the deployment."
        )
        return result

    for when, sha, path in route_anchors():
        code, _ = probe(base, path)
        row = {"reached_main": when, "merge": sha, "path": path, "status": code}
        (result["absent"] if code == 404 else result["present"]).append(row)
    return result


# ─────────────────────────────────────────────────────────────────────────────────────
# Self-test: the controls, without AWS
# ─────────────────────────────────────────────────────────────────────────────────────


def self_test() -> int:
    """Prove the parts that do not need AWS still behave. A gate you cannot read is worse
    than no gate, so this asserts rather than printing and hoping."""
    failures = []

    if SHA_TAG.match("latest"):
        failures.append("SHA_TAG matched 'latest' - it would report a commit that is not one")
    if not SHA_TAG.match("963ea7cf"):
        failures.append("SHA_TAG rejected a real short sha")
    if SHA_TAG.match("UNTAGGED"):
        failures.append("SHA_TAG matched 'UNTAGGED'")

    # The OCI label, BOTH directions. The live image carries no label, so a live run only
    # ever exercises the None branch - which would leave the Dockerfile's LABEL unproven
    # until the next deploy, and an unread stamp is the same as no stamp.
    sha = "77acc90e95d5939cc9654024b4e029ee6034160e"
    if revision_from_config({"config": {"Labels": {"org.opencontainers.image.revision": sha}}}) != sha:
        failures.append("revision_from_config did not read a present OCI revision label")
    if revision_from_config({"config": {"Labels": {}}}) is not None:
        failures.append("revision_from_config returned a value for an image with no labels")
    if revision_from_config({"config": {"Labels": {"org.opencontainers.image.revision": "  "}}}) is not None:
        failures.append(
            "revision_from_config returned a blank as though a commit had been stated - an "
            "empty label is an UNSET --build-arg, not a commit"
        )
    if revision_from_config({}) is not None:
        failures.append("revision_from_config did not tolerate a config with no 'config' key")

    anchors = route_anchors(limit=5)
    if not anchors:
        failures.append("route_anchors() returned nothing - the git derivation is broken")
    for when, _sha, path in anchors:
        if not path.startswith("/"):
            failures.append(f"anchor path is not absolute: {path!r}")
        if not re.match(r"^\d{4}-\d{2}-\d{2}", when):
            failures.append(f"anchor date is not a date: {when!r}")

    # A prefix-only router must not contribute its bare prefix as an anchor.
    probe_file = ROUTES / "govern_auditability.py"
    if probe_file.exists():
        paths = endpoint_paths(probe_file)
        if "/govern/auditability" in paths:
            failures.append(
                "endpoint_paths() returned a bare router prefix; a prefix-only router 404s "
                "while being correctly mounted, so this would report it absent"
            )

    for f in failures:
        print(f"  FAIL  {f}")
    print(f"\nself-test: {'PASS' if not failures else 'FAIL'} "
          f"({len(anchors)} anchors derived, {len(failures)} failures)")
    return 1 if failures else 0


# ─────────────────────────────────────────────────────────────────────────────────────


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--self-test", action="store_true",
                    help="controls and git derivation only; makes no AWS or HTTP call")
    args = ap.parse_args()

    if args.self_test:
        return self_test()

    print("=" * 78)
    print("TIER 1 - a commit STATED by the deployment (the only tier that is proof)")
    print("=" * 78)

    digest, all_digests, agree = running_backend_digest()
    be = backend_stated_commit(digest)
    print(f"  running digest    : {digest}")
    if not agree:
        print(f"  !! TASKS DISAGREE : {len(set(all_digests))} distinct digests across "
              f"{len(all_digests)} containers - a deployment is mid-roll, so no single "
              f"commit describes what is serving")
    print(f"  ECR tags          : {be['tags'] or 'UNTAGGED'}")
    print(f"  sha tag           : {be['sha_tag'] or 'NONE'}")
    print(f"  OCI revision label: {be['oci_revision'] or 'NONE'}")
    print(f"  tag mutability    : {be['tag_mutability']}")

    fe = frontend_stated_commit()
    print(f"  frontend uploaded : {fe['last_modified']}")
    print(f"  S3 metadata       : {fe['metadata'] or '{} (EMPTY)'}")
    print(f"  frontend commit   : {fe['commit'] or 'NONE'}")

    # The flashing check. Printed with TIER 1 because it is the same question one level out:
    # not "which commit is served" but "is what is served loadable by a client who was here
    # before the last deploy".
    cc = cache_header_posture()
    print()
    print("  CACHE HEADERS (the Govern-flashing check, independent of how it was deployed)")
    print(f"    index.html      : {cc['index'] or 'NONE SET'}  -> {'ok' if cc['index_ok'] else 'FLASHING-PRONE'}")
    print(f"    assets sampled  : {cc['assets_sampled']}, without immutable: {cc['assets_uncached']}"
          f"  -> {'ok' if cc['assets_ok'] else 'not cached as immutable'}")
    if cc["flashing_prone"]:
        print("    !! index.html does NOT revalidate. A client holding a cached copy will")
        print("       request chunk hashes a later deploy deleted, 404, and reload in a loop.")
        print("       Fix: deploy via scripts/deploy-frontend.sh, or set the header in place.")

    stated = be["sha_tag"] or be["oci_revision"] or fe["commit"]
    if stated:
        known = sh("git", "cat-file", "-t", str(stated))
        print(f"\n  STATED COMMIT: {stated} "
              f"({'a real commit in this repo' if known == 'commit' else 'NOT a commit in this repo'})")
        return 0

    print("\n  NO COMMIT IS STATED BY EITHER TIER.")
    print("  A content-hashed asset filename and a fresh upload timestamp are NOT provenance:")
    print("  the hash identifies bytes and the timestamp dates the upload, never the source.")

    print()
    print("=" * 78)
    print("TIER 2 - route-inventory dating (EVIDENCE, not proof: a bound, not a commit)")
    print("=" * 78)

    base = api_base()
    if not base:
        print("  could not discover the API origin from the distribution; cannot date.")
        return 2
    print(f"  probing origin    : {base}")
    print("  (the API origin, never CloudFront: WAF returns an identical 403 for every")
    print("   path, including impossible ones, so CloudFront cannot answer this at all)")

    d = date_the_backend(base)
    print(f"  positive control  : {d['positive_control']}")
    print(f"  negative control  : {d['negative_control']}")
    if not d["controls_ok"]:
        print(f"\n  {d['why']}")
        return 2

    for row in d["present"]:
        print(f"    PRESENT  reached main {row['reached_main']}  {row['path']}")
    for row in d["absent"]:
        print(f"    ABSENT   reached main {row['reached_main']}  {row['path']}")

    newest_present = max((r["reached_main"] for r in d["present"]), default=None)
    oldest_absent = min((r["reached_main"] for r in d["absent"]), default=None)
    print()
    if oldest_absent:
        print(f"  BRACKET: the build LACKS a route that reached main {oldest_absent}, so it "
              f"predates that merge.")
    if newest_present:
        print(f"           It HAS a route that reached main {newest_present}.")
    print("  This bounds the build; it does not name the commit. Only a stamp does that -")
    print("  and `GET /health` already returns a `version` field to put one in.")
    return 2


if __name__ == "__main__":
    sys.exit(main())
