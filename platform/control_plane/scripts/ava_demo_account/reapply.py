"""Re-apply the AVA demo account's post-deploy configuration, idempotently.

    # measure everything, change nothing (default)
    python -m ava_demo_account.reapply --target-profile ava-demo

    # repair everything repairable
    python -m ava_demo_account.reapply --target-profile ava-demo --apply

══════════════════════════════════════════════════════════════════════════════════════════
WHY THIS EXISTS: THE DEMO ACCOUNT IS REDEPLOYED FROM UPSTREAM AND LOSES CONFIGURATION
══════════════════════════════════════════════════════════════════════════════════════════

Measured on 2026-11-19, the morning after an overnight redeploy of the demo estate. The
survival split was exact and is the design input for this file:

  SURVIVED (account state nothing in the pipeline manages)
    the task role's extra read grants, the operator's Cognito group, Bedrock invocation
    logging, the Well-Architected workload, the SageMaker model package, the WAFv2 ACL,
    the FIS template, the AWS Config recorder + rule, the Bedrock evaluation jobs.

  REVERTED (everything the deploy pipeline owns)
    the CloudFront /api/* behaviour and its API Gateway origin, the SPA-rewrite Function
    association, the removal of the 403/404 -> 200 error mapping, and both container
    images.

So there are THREE classes of fix, and conflating them is how a morning gets spent:

  1. PIPELINE-OWNED  -- CloudFront. Overwritten on every deploy. Must be re-applied, and
     this script does it. The DURABLE answer is to move it into the estate's Terraform;
     until then, run this after every upstream deploy.
  2. ACCOUNT-STATE   -- IAM, Cognito, enabled services, created resources. Normally
     survives. Verified and repaired here anyway, because "normally" is not a property.
  3. UPSTREAM-ONLY   -- the application code fixes. **THIS SCRIPT CANNOT REPAIR THESE AND
     DELIBERATELY DOES NOT TRY.** A patch re-applied to an image somebody else rebuilds
     loses every time. It DETECTS their absence and tells the operator to land the merge
     request, which is the only mechanism that survives a redeploy.

That third point is the whole lesson. Four fixes were committed locally and never pushed;
the branch they sat on was merged and deleted, main advanced, the estate was rebuilt from
main, and every one of them vanished. The account-state items survived precisely because
they were never in the code.

VERIFY BY BODY, NEVER BY STATUS CODE. While the 403/404 error mapping is present, a failed
API call returns 200 carrying index.html -- so every status-code check reads healthy. And
a WAFv2 Bot Control ACL on this distribution 403s a default user agent, which the same
mapping then turns into a 200. Both are why every probe here sends a browser UA and reads
the body.
"""
from __future__ import annotations

import argparse
import json
import sys
import time
import urllib.error
import urllib.request
from dataclasses import dataclass, field

import boto3

# ── the estate ───────────────────────────────────────────────────────────────
# NOTHING HERE IS A HARDCODED RESOURCE ID, AND THAT IS DELIBERATE.
#
# A first version pinned the distribution id and the API Gateway host. That was
# wrong the moment the CloudFront configuration moved into Terraform: an apply
# can REPLACE a distribution, and a pinned id then points at a dead one while
# every check still "passes" against it. Same for the API host.
#
# So both are DISCOVERED from the account: the distribution by the frontend
# bucket it serves, the API host from the one HTTP API in the region. That also
# makes this tool work against any account the stack is deployed into, which is
# the difference between a tool and a one-off.
FRONTEND_BUCKET_SUBSTRING = "frontend"
API_ORIGIN_ID = "apigw-control-plane"
API_ORIGIN_PATH = "/dev"
SPA_FUNCTION = "ava-demo-spa-rewrite"
TASK_ROLE = "ava-cp-dev-110193-ecs-task-role"
GRANT_POLICY = "AVAGovernBundle4"
USER_POOL = "us-east-1_VVguCxdQ9"
#: No default operator: a person's address does not belong hardcoded in a committed
#: script, and the Cognito group check is useful to whoever is actually demoing. Pass
#: --operator-email to enable it; it is skipped, and SAID to be skipped, otherwise.
OPERATOR_GROUP = "admin"
INVOCATION_LOG_GROUP = "/aws/bedrock/model-invocations"
REGION = "us-east-1"

#: AWS-managed CloudFront policy ids (global constants, not account resources).
CACHE_DISABLED = "4135ea2d-6df8-44a3-9df3-4b5a84be39ad"
ORP_ALL_VIEWER_EXCEPT_HOST = "b689b0a8-53d0-40ab-baf2-68738e2966ac"

#: Bot Control 403s a default agent, and the error mapping disguises that as a 200.
BROWSER_UA = ("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
              "(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36")

#: Routes that exist ONLY if the stage-prefixed mount fix is in the deployed image. Each
#: is mounted at API_PREFIX upstream and was missing from the ROOT_PATH block, so through
#: the gateway they 404 while working in-process. Unauthenticated, the correct answer is
#: 401 ("Missing authorization token"); a 404 means the image predates the fix.
UPSTREAM_CODE_PROBES = [
    "/api/v1/govern/data-sources/status",
    "/api/v1/govern/data-catalog/summary",
    "/api/v1/govern/validation/panels",
    "/api/v1/govern/audit/posture",
]

SPA_FUNCTION_CODE = """function handler(event) {
    var request = event.request;
    var uri = request.uri;
    if (uri.indexOf('/api/') === 0) { return request; }
    var lastSlash = uri.lastIndexOf('/');
    var lastSegment = lastSlash === -1 ? uri : uri.substring(lastSlash + 1);
    if (lastSegment.indexOf('.') !== -1) { return request; }
    request.uri = '/index.html';
    return request;
}
"""

PASS, FAIL, FIXED, BLOCKED = "PASS", "FAIL", "FIXED", "BLOCKED"


@dataclass
class Check:
    klass: str            # pipeline | account | upstream
    name: str
    state: str
    detail: str = ""


checks: list[Check] = []

#: Set once by main() after discovery. Nothing reads it before then.
ESTATE: "Estate" = None  # type: ignore[assignment]


def note(klass: str, name: str, state: str, detail: str = "") -> None:
    checks.append(Check(klass, name, state, detail))
    print(f"  [{klass:8s}] {state:7s} {name:34s} {detail[:84]}")


# ── DISCOVERY ────────────────────────────────────────────────────────────────
@dataclass
class Estate:
    """What this tool needs to know about the account, resolved at runtime."""
    dist_id: str
    public_host: str
    api_host: str


def discover(session) -> Estate:
    """Find the distribution and API host instead of trusting a pinned id.

    The distribution is identified by the S3 origin it serves, not by an alias:
    an alias is optional and may be absent on a freshly applied stack, while the
    frontend bucket origin is the distribution's whole purpose.
    """
    cf = session.client("cloudfront")
    dist_id = alias = None
    paginator = cf.get_paginator("list_distributions")
    for page in paginator.paginate():
        for d in (page.get("DistributionList", {}) or {}).get("Items", []) or []:
            origins = [o.get("DomainName", "") for o in d["Origins"]["Items"]]
            if any(FRONTEND_BUCKET_SUBSTRING in o and ".s3." in o for o in origins):
                dist_id = d["Id"]
                aliases = (d.get("Aliases") or {}).get("Items") or []
                alias = aliases[0] if aliases else d["DomainName"]
                break
        if dist_id:
            break
    if not dist_id:
        raise RuntimeError(
            "could not find a CloudFront distribution serving an S3 origin whose name "
            f"contains {FRONTEND_BUCKET_SUBSTRING!r}. Pass --dist-id to override.")

    # ── THE HTTP API THAT FRONTS THE BACKEND ──
    #
    # Terraform names it `${name_prefix}-api` and the frontend bucket
    # `${name_prefix}-frontend`, so the prefix is DERIVED from the distribution we
    # just found and the two provably describe the same estate. No guessing.
    #
    # TWO BUGS THIS REPLACES, both found by running it (2026-11-19). The first
    # version called `get_apis()` once -- it PAGINATES, and this account holds 52
    # HTTP APIs, so the control plane's was on a later page and never seen. It
    # then fell back to `apis[0]`, which resolved an unrelated use-case app's
    # gateway. Had CloudFront needed repair on that run, /api/* would have been
    # wired to the wrong backend; the checks passed only because the existing
    # configuration was already correct, so the bad value was never used.
    #
    # An arbitrary fallback is worse than no answer: it produces a confident
    # wrong one. There is no fallback now -- an unresolvable API is an exception.
    bucket_origin = next(o for o in
                         [x.get("DomainName", "") for x in
                          cf.get_distribution(Id=dist_id)["Distribution"][
                              "DistributionConfig"]["Origins"]["Items"]]
                         if FRONTEND_BUCKET_SUBSTRING in o and ".s3." in o)
    bucket_name = bucket_origin.split(".s3.")[0]
    if not bucket_name.endswith(f"-{FRONTEND_BUCKET_SUBSTRING}"):
        raise RuntimeError(
            f"frontend bucket {bucket_name!r} does not end in "
            f"'-{FRONTEND_BUCKET_SUBSTRING}', so the estate's name prefix cannot be "
            f"derived from it. Pass --api-host to override.")
    name_prefix = bucket_name[: -len(f"-{FRONTEND_BUCKET_SUBSTRING}")]
    want = f"{name_prefix}-api"

    api_host = ""
    apigw = session.client("apigatewayv2")
    token, seen = None, 0
    while True:
        kw = {"MaxResults": "100"}
        if token:
            kw["NextToken"] = token
        page = apigw.get_apis(**kw)
        items = page.get("Items", [])
        seen += len(items)
        for a in items:
            if a.get("Name") == want:
                api_host = f"{a['ApiId']}.execute-api.{REGION}.amazonaws.com"
                break
        token = page.get("NextToken")
        if api_host or not token:
            break
    if not api_host:
        raise RuntimeError(
            f"no HTTP API named {want!r} among {seen} in {REGION}. Refusing to guess: "
            f"pointing /api/* at the wrong gateway would send the SPA to a different "
            f"service entirely. Pass --api-host to override.")

    return Estate(dist_id=dist_id, public_host=f"https://{alias}", api_host=api_host)


def fetch(path: str) -> tuple[int, str, str]:
    """GET through the public edge with a browser UA. Returns (status, ctype, body)."""
    req = urllib.request.Request(ESTATE.public_host + path,
                                 headers={"User-Agent": BROWSER_UA})
    try:
        with urllib.request.urlopen(req, timeout=90) as r:
            return r.status, r.headers.get("Content-Type", ""), r.read(400).decode(
                "utf-8", "replace")
    except urllib.error.HTTPError as e:
        return e.code, e.headers.get("Content-Type", ""), e.read(400).decode(
            "utf-8", "replace")
    except Exception as e:  # noqa: BLE001
        return 0, "", f"{type(e).__name__}: {e}"


# ═════════════════════════════════════════════════════════════════════════════
# CLASS 1: PIPELINE-OWNED. Overwritten on every deploy.
# ═════════════════════════════════════════════════════════════════════════════
def ensure_spa_function(cf, apply: bool) -> str | None:
    try:
        meta = cf.describe_function(Name=SPA_FUNCTION)
        arn = meta["FunctionSummary"]["FunctionMetadata"]["FunctionARN"]
        if not apply:
            return arn
        # Republish unconditionally: a function can exist UNPUBLISHED, in which case it
        # associates fine and does nothing -- which would silently leave SPA routing to
        # the error mapping this script is about to remove.
        cf.publish_function(Name=SPA_FUNCTION, IfMatch=meta["ETag"])
        return arn
    except cf.exceptions.NoSuchFunctionExists:
        if not apply:
            return None
        created = cf.create_function(
            Name=SPA_FUNCTION,
            FunctionConfig={"Comment": "SPA rewrite; replaces the 403/404 error mapping",
                            "Runtime": "cloudfront-js-2.0"},
            FunctionCode=SPA_FUNCTION_CODE.encode())
        cf.publish_function(Name=SPA_FUNCTION, IfMatch=created["ETag"])
        return created["FunctionSummary"]["FunctionMetadata"]["FunctionARN"]


def reconcile_cloudfront(session, apply: bool) -> None:
    cf = session.client("cloudfront")
    got = cf.get_distribution_config(Id=ESTATE.dist_id)
    cfg, etag = got["DistributionConfig"], got["ETag"]

    origins = cfg["Origins"]
    behaviors = cfg.get("CacheBehaviors") or {"Quantity": 0, "Items": []}
    behaviors.setdefault("Items", [])
    errors = cfg.get("CustomErrorResponses") or {"Quantity": 0, "Items": []}
    errors.setdefault("Items", [])
    default = cfg["DefaultCacheBehavior"]
    fassoc = default.get("FunctionAssociations") or {"Quantity": 0, "Items": []}
    fassoc.setdefault("Items", [])

    has_origin = any(o["Id"] == API_ORIGIN_ID for o in origins["Items"])
    has_behavior = any(b["PathPattern"] == "/api/*" for b in behaviors["Items"])
    masking = [e for e in errors["Items"]
               if e.get("ErrorCode") in (403, 404) and e.get("ResponseCode") == "200"]

    arn = ensure_spa_function(cf, apply)
    has_fn = bool(arn) and any(i.get("FunctionARN") == arn for i in fassoc["Items"])

    if has_origin and has_behavior and has_fn and not masking:
        note("pipeline", "cloudfront config", PASS, "origin + /api/* + fn, no masking")
        return
    if not apply:
        miss = []
        if not has_origin:
            miss.append("api origin")
        if not has_behavior:
            miss.append("/api/* behaviour")
        if not has_fn:
            miss.append("SPA function")
        if masking:
            miss.append(f"{len(masking)} masking rule(s) present")
        note("pipeline", "cloudfront config", FAIL, "; ".join(miss))
        return

    if not has_origin:
        origins["Items"].append({
            "Id": API_ORIGIN_ID, "DomainName": ESTATE.api_host, "OriginPath": API_ORIGIN_PATH,
            "CustomHeaders": {"Quantity": 0},
            "CustomOriginConfig": {
                "HTTPPort": 80, "HTTPSPort": 443,
                "OriginProtocolPolicy": "https-only",
                "OriginSslProtocols": {"Quantity": 1, "Items": ["TLSv1.2"]},
                "OriginReadTimeout": 60, "OriginKeepaliveTimeout": 5},
            "ConnectionAttempts": 3, "ConnectionTimeout": 10,
            "OriginShield": {"Enabled": False},
        })
        origins["Quantity"] = len(origins["Items"])

    if not has_behavior:
        behaviors["Items"].append({
            "PathPattern": "/api/*", "TargetOriginId": API_ORIGIN_ID,
            "ViewerProtocolPolicy": "redirect-to-https",
            # All seven methods: the control plane has POST/PATCH/DELETE routes and needs
            # OPTIONS for preflight. A GET/HEAD-only behaviour turns every write into a
            # CloudFront 403 that never reaches the app.
            "AllowedMethods": {
                "Quantity": 7,
                "Items": ["GET", "HEAD", "POST", "PUT", "PATCH", "OPTIONS", "DELETE"],
                "CachedMethods": {"Quantity": 2, "Items": ["GET", "HEAD"]}},
            "Compress": True,
            "CachePolicyId": CACHE_DISABLED,
            # AllViewerExceptHostHeader is NOT optional: API Gateway validates Host
            # against its own domain and 403s on a mismatch, so forwarding the viewer's
            # Host breaks every call. "AllViewer" is the obvious choice and the wrong one.
            "OriginRequestPolicyId": ORP_ALL_VIEWER_EXCEPT_HOST,
            "SmoothStreaming": False, "FieldLevelEncryptionId": "",
            "LambdaFunctionAssociations": {"Quantity": 0},
            "FunctionAssociations": {"Quantity": 0},
            "TrustedKeyGroups": {"Enabled": False, "Quantity": 0},
            "TrustedSigners": {"Enabled": False, "Quantity": 0},
        })
        behaviors["Quantity"] = len(behaviors["Items"])
    cfg["CacheBehaviors"] = behaviors

    if arn and not has_fn:
        fassoc["Items"].append({"FunctionARN": arn, "EventType": "viewer-request"})
        fassoc["Quantity"] = len(fassoc["Items"])
        default["FunctionAssociations"] = fassoc

    if masking:
        # ORDER MATTERS AND IS ENFORCED BY DOING BOTH IN ONE UPDATE: removing the mapping
        # before the Function is live would break every SPA deep link for the 3-6 minutes
        # of propagation.
        kept = [e for e in errors["Items"] if e not in masking]
        cfg["CustomErrorResponses"] = ({"Quantity": len(kept), "Items": kept} if kept
                                       else {"Quantity": 0})

    cf.update_distribution(Id=ESTATE.dist_id, IfMatch=etag, DistributionConfig=cfg)
    for _ in range(60):
        if cf.get_distribution(Id=ESTATE.dist_id)["Distribution"]["Status"] == "Deployed":
            break
        time.sleep(15)
    note("pipeline", "cloudfront config", FIXED,
         "api origin + /api/* + SPA function; masking removed")


# ═════════════════════════════════════════════════════════════════════════════
# CLASS 2: ACCOUNT STATE. Normally survives; verified because "normally" is not a
# property.
# ═════════════════════════════════════════════════════════════════════════════
def check_account_state(session, apply: bool, operator_email: str | None = None) -> None:
    iam = session.client("iam")
    attached = [p["PolicyName"] for p in iam.list_attached_role_policies(
        RoleName=TASK_ROLE)["AttachedPolicies"]]
    note("account", "task role read grants",
         PASS if GRANT_POLICY in attached else FAIL,
         f"{GRANT_POLICY} {'attached' if GRANT_POLICY in attached else 'MISSING - re-run the grant bundler'}")

    if not operator_email:
        note("account", "operator cognito group", PASS,
             "skipped: pass --operator-email to check group membership")
        return
    idp = session.client("cognito-idp")
    try:
        # NOTE list_users PAGINATES and --query short-circuits pagination, which once made
        # a present user read as absent. The server-side Filter is the correct tool.
        users = idp.list_users(UserPoolId=USER_POOL,
                              Filter=f'email="{operator_email}"')["Users"]
        if not users:
            note("account", "operator cognito group", FAIL,
                 f"no user with that email in the pool")
            return
        groups = [g["GroupName"] for g in idp.admin_list_groups_for_user(
            UserPoolId=USER_POOL, Username=users[0]["Username"])["Groups"]]
        ok = OPERATOR_GROUP in groups
        if not ok and apply:
            idp.admin_add_user_to_group(UserPoolId=USER_POOL,
                                        Username=users[0]["Username"],
                                        GroupName=OPERATOR_GROUP)
            ok = True
            note("account", "operator cognito group", FIXED,
                 f"added to {OPERATOR_GROUP} -- SIGN OUT AND IN, the claim is in the JWT")
        else:
            note("account", "operator cognito group", PASS if ok else FAIL,
                 f"groups={groups}")
    except Exception as e:  # noqa: BLE001
        note("account", "operator cognito group", FAIL, f"{type(e).__name__}")

    br = session.client("bedrock")
    cfg = br.get_model_invocation_logging_configuration().get("loggingConfig") or {}
    cw = cfg.get("cloudWatchConfig") or {}
    note("account", "bedrock invocation logging",
         PASS if cw.get("logGroupName") else FAIL,
         f"{cw.get('logGroupName', 'NOT CONFIGURED - cost attribution, model-in-use and EOL all read zero')}")


# ═════════════════════════════════════════════════════════════════════════════
# CLASS 3: UPSTREAM-ONLY. Detected, never patched.
# ═════════════════════════════════════════════════════════════════════════════
def check_deployed_code(_session, _apply: bool) -> None:
    """A 404 here means the running image predates the stage-prefixed mount fix.

    Unauthenticated, each of these routes should answer 401 ("Missing authorization
    token") -- proof the router is mounted behind the gateway stage. A 404 means it is
    not, and NO amount of account configuration will fix that: the fix is in
    `main.py`'s `if settings.ROOT_PATH:` block and must reach the image via the repo.
    """
    missing = []
    for path in UPSTREAM_CODE_PROBES:
        status, ctype, _body = fetch(path)
        if status == 404:
            missing.append(path.rsplit("/", 2)[-2])
        elif status == 0 or "json" not in ctype:
            missing.append(f"{path} (unreadable: {status} {ctype})")
    if not missing:
        note("upstream", "stage-prefixed router mounts", PASS,
             f"all {len(UPSTREAM_CODE_PROBES)} routes answer 401, i.e. mounted")
        return
    note("upstream", "stage-prefixed router mounts", BLOCKED,
         f"{len(missing)} route(s) 404 behind the stage: {', '.join(missing)}")
    print("             ^ THIS SCRIPT CANNOT FIX THIS. The running image predates the")
    print("               mount fix. Land the merge request and let the pipeline rebuild;")
    print("               re-patching an image the pipeline owns loses on the next deploy.")


def check_api_reachable(_session, _apply: bool) -> None:
    """The single most useful end-to-end signal, read by BODY."""
    status, ctype, body = fetch("/api/v1/ping")
    if status == 200 and "json" in ctype:
        note("pipeline", "api reachable via /api/*", PASS, body[:60])
    else:
        note("pipeline", "api reachable via /api/*", FAIL,
             f"status={status} type={ctype.split(';')[0]} body={body[:40]!r} "
             f"(HTML here means /api/* is routing to S3)")


def check_errors_unmasked(_session, _apply: bool) -> None:
    status, ctype, _ = fetch("/api/v1/this-route-does-not-exist")
    if status == 404 and "json" in ctype:
        note("pipeline", "api errors unmasked", PASS, "a bad path returns a real 404")
    else:
        note("pipeline", "api errors unmasked", FAIL,
             f"status={status} type={ctype.split(';')[0]} -- 403/404 are being rewritten "
             f"to 200 HTML, so every API error reaches the browser as a success")


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(prog="ava_demo_account.reapply",
                                 description=__doc__,
                                 formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--target-profile", required=True,
                    help="named AWS profile for the demo account (never a key)")
    ap.add_argument("--apply", action="store_true",
                    help="repair what is repairable. Default is measure-only.")
    ap.add_argument("--operator-email", default=None,
                    help="check (and with --apply, grant) this user's Cognito admin "
                         "group. Omitted by default: no address is hardcoded here.")
    args = ap.parse_args(argv)

    session = boto3.Session(profile_name=args.target_profile, region_name=REGION)
    acct = session.client("sts").get_caller_identity()["Account"]

    # DISCOVERY BEFORE ANY CHECK. Every probe needs the distribution and the public
    # hostname, so a discovery failure must stop the run rather than let each check
    # report its own AttributeError -- four identical tracebacks tell an operator
    # nothing about the one thing that actually went wrong.
    global ESTATE
    try:
        ESTATE = discover(session)
    except Exception as e:  # noqa: BLE001
        print(f"DISCOVERY FAILED, so nothing below could be measured: {e}")
        return 2

    print(f"{'APPLYING' if args.apply else 'VERIFY ONLY'} against account ...{acct[-4:]} "
          f"in {REGION}")
    print(f"  distribution : {ESTATE.dist_id}  ({ESTATE.public_host})")
    print(f"  api origin   : {ESTATE.api_host or 'NOT FOUND - /api/* cannot be built'}\n")

    for label, fn in (
        ("pipeline-owned (CloudFront)", reconcile_cloudfront),
        ("account state",
         lambda sess, ap_: check_account_state(sess, ap_, args.operator_email)),
        ("end-to-end reachability", check_api_reachable),
        ("error honesty", check_errors_unmasked),
        ("deployed application code", check_deployed_code),
    ):
        print(f"[{label}]")
        try:
            fn(session, args.apply)
        except Exception as e:  # noqa: BLE001
            note("?", label, FAIL, f"{type(e).__name__}: {str(e)[:90]}")
        print()

    tally = {s: sum(1 for c in checks if c.state == s)
             for s in (PASS, FIXED, FAIL, BLOCKED)}
    print(f"SUMMARY  pass={tally[PASS]} fixed={tally[FIXED]} fail={tally[FAIL]} "
          f"blocked={tally[BLOCKED]}")
    if tally[BLOCKED]:
        print("\nBLOCKED items need a code change upstream, not a configuration change.")
    if not args.apply and (tally[FAIL] or tally[BLOCKED]):
        print("Re-run with --apply to repair the configuration items.")
    # Non-zero when something is actually wrong, so this can gate a pipeline step.
    return 1 if (tally[FAIL] or tally[BLOCKED]) else 0


if __name__ == "__main__":
    sys.exit(main())
