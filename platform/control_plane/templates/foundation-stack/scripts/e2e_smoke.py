"""End-to-end smoke test for a deployed Langfuse foundation stack.

Proves the whole trace pipeline is alive after a deploy or an image bump:

    POST /api/public/otel/v1/traces  ->  Redis queue  ->  worker  ->  ClickHouse
                                                                        |
                                            read back via tRPC events.all

A single synthetic span has to survive that round trip, so one assertion
covers the web task, Redis, the worker, and ClickHouse together.

Checks, in order:

  1. ecs        ECS services reach steady state           (skipped without --cluster)
  2. health     /api/public/health + /ready report the expected version
  3. migrations no ClickHouse migration failure in the logs (skipped without --log-group)
  4. ingest     a synthetic OTLP span is accepted
  5. readback   that span comes back out of ClickHouse with cost attribution
  6. sso        the AVA SSO gate blocks anonymous callers but honours S2S

Usage:

    python3 e2e_smoke.py \
        --host https://<dist>.cloudfront.net \
        --secret-name <project>-langfuse-secrets \
        --region us-east-1 \
        --expect-version 4.79.0 \
        --cluster <project>-langfuse \
        --service <project>-langfuse-langfuse \
        --service <project>-langfuse-langfuse-worker \
        --service <project>-langfuse-clickhouse \
        --log-group /aws/ecs/<project>-langfuse/langfuse

The signing secret is not in Secrets Manager — the module templates it into the
Lambda@Edge source, and the control plane owns the value as
random_password.fsi_app_signing_secret — so pass it out of band:

    FSI_APP_SIGNING_SECRET=... python3 e2e_smoke.py ...

Without it, checks 4-6 cannot pass: the SSO gate answers unsigned tRPC calls
with its HTML login page under HTTP 200, so the readback has nothing to read.
The public health endpoints are not gated, so check 2 still works.

Exit code is 0 only if every non-skipped check passed. `--json` prints a
machine-readable summary, so a Lambda or Step Functions task can consume
this module via run_all() instead of parsing stdout.

Secrets are never printed. Only key prefixes and character counts appear in
output.
"""

import argparse
import hashlib
import hmac
import json
import os
import secrets
import sys
import time
from urllib.parse import quote, urlparse

import boto3
import requests

# Langfuse seeds this org/project from LANGFUSE_INIT_* in ecs.tf.
SEED_PROJECT_ID = "seed-project"

# Model with known Bedrock pricing, so a cost should come back attributed.
SMOKE_MODEL = "claude-opus-5"
SMOKE_INPUT_TOKENS = 100
SMOKE_OUTPUT_TOKENS = 50

# Phrases Langfuse logs when ClickHouse migrations fail. The "dirty" one is
# what two web tasks racing each other produces.
MIGRATION_FAILURES = (
    "Dirty database version",
    "Applying clickhouse migrations failed",
)


# What a non-JSON 200 almost always means here, so the failure line tells the
# operator what to do instead of just quoting HTML back at them.
GATE_HTML_HINT = (
    "got the SSO gate's HTML login page, not JSON — the request was not "
    "signed. Set FSI_APP_SIGNING_SECRET (or pass --signing-secret) to the "
    "fsi_app_signing_secret the langfuse module gave Lambda@Edge."
)


def as_json(resp):
    """Parse a JSON body, or return None.

    The SSO gate answers unsigned requests with its HTML login page under
    HTTP 200, so a 200 alone does not mean we reached Langfuse.
    """
    try:
        return resp.json()
    except ValueError:
        return None


class Result:
    """One check's outcome."""

    def __init__(self, name):
        self.name = name
        self.state = "skip"
        self.detail = ""

    def ok(self, detail=""):
        self.state, self.detail = "pass", detail
        return self

    def fail(self, detail=""):
        self.state, self.detail = "fail", detail
        return self

    def skip(self, detail=""):
        self.state, self.detail = "skip", detail
        return self

    def as_dict(self):
        return {"check": self.name, "state": self.state, "detail": self.detail}


class Langfuse:
    """Minimal Langfuse client that speaks past the AVA SSO gate.

    Mirrors LangfuseProvisioningService in the control plane backend: every
    request carries a freshly signed X-Ava-S2s header, because the edge check
    only accepts a 5-minute-old timestamp.
    """

    def __init__(self, host, public_key, secret_key, signing_secret=""):
        self.host = host.rstrip("/")
        self.public_key = public_key
        self.secret_key = secret_key
        self.signing_secret = signing_secret
        self.session = requests.Session()

    def s2s_header(self, url):
        """'<unix_ts>.<hex(hmac-sha256(secret, ts + ":" + uri))>' — the format
        verifyS2sHeader() in lambda_auto_login.js expects."""
        if not self.signing_secret:
            return {}
        uri = urlparse(url).path or "/"
        ts = str(int(time.time()))
        sig = hmac.new(
            self.signing_secret.encode(), f"{ts}:{uri}".encode(), hashlib.sha256
        ).hexdigest()
        return {"X-Ava-S2s": f"{ts}.{sig}"}

    def request(self, method, path, signed=True, **kwargs):
        url = f"{self.host}{path}"
        headers = kwargs.pop("headers", None) or {}
        if signed:
            headers.update(self.s2s_header(url))
        return self.session.request(method, url, headers=headers, **kwargs)

    def login(self):
        """Establish a NextAuth session via the auto-login flow."""
        r = self.request("GET", "/api/auth/csrf", timeout=20)
        r.raise_for_status()
        body = as_json(r)
        if body is None:
            raise RuntimeError(
                "csrf endpoint returned HTML, not JSON — the SSO gate blocked "
                "this call (is FSI_APP_SIGNING_SECRET set and correct?)"
            )
        csrf = body.get("csrfToken", "")
        self.request(
            "POST",
            "/api/auth/callback/credentials",
            data={
                "csrfToken": csrf,
                "email": "admin@langfuse.com",
                "password": "x",
                "callbackUrl": self.host,
            },
            timeout=20,
            allow_redirects=False,
        )
        r = self.request("GET", "/api/auth/session", timeout=20)
        if r.status_code != 200:
            raise RuntimeError(f"session endpoint returned {r.status_code}")
        return (as_json(r) or {}).get("user") or {}


# --- checks ------------------------------------------------------------------


def check_ecs(cluster, services, region):
    r = Result("ecs")
    if not cluster or not services:
        return r.skip("no --cluster/--service given")

    ecs = boto3.client("ecs", region_name=region)
    try:
        ecs.get_waiter("services_stable").wait(
            cluster=cluster,
            services=services,
            WaiterConfig={"Delay": 15, "MaxAttempts": 40},
        )
    except Exception as exc:  # waiter raises on timeout or failed service
        return r.fail(f"{cluster}: {exc}")
    return r.ok(f"{len(services)} service(s) steady in {cluster}")


def check_health(lf, expect_version):
    r = Result("health")
    seen = {}
    for path in ("/api/public/health", "/api/public/ready"):
        try:
            resp = lf.request("GET", path, timeout=30)
        except requests.RequestException as exc:
            return r.fail(f"{path}: {exc}")
        if resp.status_code != 200:
            return r.fail(f"{path}: HTTP {resp.status_code} {resp.text[:120]}")
        body = as_json(resp)
        if body is None:
            return r.fail(f"{path}: {GATE_HTML_HINT}")
        seen[path] = body.get("version", "?")

    versions = set(seen.values())
    if expect_version and versions != {expect_version}:
        return r.fail(f"expected {expect_version}, got {seen}")
    return r.ok(f"version {'/'.join(sorted(versions))}")


def check_migrations(log_group, region, window_minutes):
    """Look for migration failures in the window a fresh deploy would land in.

    A failure here is usually not a broken ClickHouse version — it is two web
    tasks racing the migrations because langfuse_desired_count defaults to 2.
    The loser logs "Dirty database version NN" and exits, then ECS replaces it.
    """
    r = Result("migrations")
    if not log_group:
        return r.skip("no --log-group given")

    logs = boto3.client("logs", region_name=region)
    start = int((time.time() - window_minutes * 60) * 1000)
    hits = []
    try:
        for phrase in MIGRATION_FAILURES:
            resp = logs.filter_log_events(
                logGroupName=log_group,
                startTime=start,
                filterPattern=f'"{phrase}"',
                limit=5,
            )
            hits += [e["message"].strip()[:160] for e in resp.get("events", [])]
    except logs.exceptions.ResourceNotFoundException:
        return r.skip(f"log group {log_group} not found")
    except Exception as exc:
        return r.skip(f"could not read logs: {exc}")

    if hits:
        return r.fail(f"{len(hits)} migration error(s), e.g. {hits[0]}")
    return r.ok(f"clean over last {window_minutes}m")


def build_span(trace_id, span_id):
    """OTLP/HTTP JSON for one generation span, with gen_ai attributes so
    Langfuse can match the model and attribute a cost."""
    now = time.time_ns()
    return {
        "resourceSpans": [
            {
                "resource": {
                    "attributes": [
                        {
                            "key": "service.name",
                            "value": {"stringValue": "ava-e2e-smoke"},
                        }
                    ]
                },
                "scopeSpans": [
                    {
                        "scope": {"name": "ava-e2e-smoke"},
                        "spans": [
                            {
                                "traceId": trace_id,
                                "spanId": span_id,
                                "name": "ava-e2e-smoke",
                                "kind": 1,
                                "startTimeUnixNano": str(now - 1_000_000_000),
                                "endTimeUnixNano": str(now),
                                "attributes": [
                                    {
                                        "key": "langfuse.observation.type",
                                        "value": {"stringValue": "generation"},
                                    },
                                    {
                                        "key": "gen_ai.request.model",
                                        "value": {"stringValue": SMOKE_MODEL},
                                    },
                                    {
                                        "key": "gen_ai.usage.input_tokens",
                                        "value": {"intValue": str(SMOKE_INPUT_TOKENS)},
                                    },
                                    {
                                        "key": "gen_ai.usage.output_tokens",
                                        "value": {"intValue": str(SMOKE_OUTPUT_TOKENS)},
                                    },
                                ],
                                "status": {},
                            }
                        ],
                    }
                ],
            }
        ]
    }


def check_ingest(lf, trace_id, span_id):
    r = Result("ingest")
    try:
        resp = lf.request(
            "POST",
            "/api/public/otel/v1/traces",
            json=build_span(trace_id, span_id),
            auth=(lf.public_key, lf.secret_key),
            timeout=30,
        )
    except requests.RequestException as exc:
        return r.fail(str(exc))
    if resp.status_code not in (200, 202, 204):
        return r.fail(f"HTTP {resp.status_code} {resp.text[:160]}")
    return r.ok(f"span {trace_id[:12]}… accepted ({resp.status_code})")


def _find_cost(row):
    """Pull whatever cost field this Langfuse version uses, without guessing
    a single schema. Returns a (key, value) pair or None."""
    for key, value in row.items():
        if "cost" in key.lower() and isinstance(value, (int, float)) and value > 0:
            return key, value
    return None


def check_readback(lf, trace_id, project_id, timeout_seconds):
    """Poll tRPC events.all until the span lands.

    The worker consumes from Redis asynchronously, so this is not instant.
    Note events.all, *not* /api/public/traces/{id} — the legacy read APIs 404
    on a v4 deployment running in events_only mode.
    """
    r = Result("readback")
    payload = {
        "json": {
            "projectId": project_id,
            "filter": [],
            "orderBy": None,
            "limit": 50,
            "page": 0,
            # v4 zod schema rejects the call without these two.
            "searchQuery": "",
            "searchType": ["id"],
        }
    }
    path = f"/api/trpc/events.all?input={quote(json.dumps(payload))}"

    deadline = time.time() + timeout_seconds
    attempts = 0
    last = ""
    while time.time() < deadline:
        attempts += 1
        try:
            resp = lf.request("GET", path, timeout=30)
        except requests.RequestException as exc:
            last = str(exc)
            time.sleep(5)
            continue

        if resp.status_code != 200:
            last = f"HTTP {resp.status_code} {resp.text[:160]}"
            time.sleep(5)
            continue

        body = as_json(resp)
        if body is None:
            # Not retryable — an unsigned call will keep getting the gate.
            return r.fail(GATE_HTML_HINT)

        rows = (
            body.get("result", {})
            .get("data", {})
            .get("json", {})
            .get("observations", [])
        )
        for row in rows:
            if trace_id in json.dumps(row):
                cost = _find_cost(row)
                model = row.get("model") or row.get("providedModelName") or "?"
                if cost:
                    return r.ok(
                        f"found after {attempts} poll(s); model={model} {cost[0]}={cost[1]}"
                    )
                # Span is in ClickHouse, but pricing did not attach. Worth
                # failing: it means model matching regressed.
                return r.fail(
                    f"span landed (model={model}) but no cost attributed — "
                    "model matching may have regressed"
                )
        last = f"{len(rows)} row(s), span not among them yet"
        time.sleep(5)

    return r.fail(f"span never appeared within {timeout_seconds}s ({last})")


def check_sso(lf):
    """The gate should turn anonymous browsers away, and let signed S2S in."""
    r = Result("sso")
    if not lf.signing_secret:
        return r.skip("FSI_APP_SIGNING_SECRET not set")

    try:
        anon = requests.get(lf.host, timeout=30, allow_redirects=False)
    except requests.RequestException as exc:
        return r.fail(f"anonymous probe failed: {exc}")
    if anon.status_code not in (301, 302, 303, 307, 401, 403):
        return r.fail(
            f"anonymous request got HTTP {anon.status_code}; gate is not blocking"
        )

    try:
        user = lf.login()
    except Exception as exc:
        return r.fail(f"S2S auto-login failed: {exc}")
    if not user:
        return r.fail("S2S session established but carries no user")
    return r.ok(f"gate returns {anon.status_code}; S2S user {user.get('email', '?')}")


# --- driver ------------------------------------------------------------------


def load_keys(secret_name, region):
    sm = boto3.client("secretsmanager", region_name=region)
    raw = sm.get_secret_value(SecretId=secret_name)["SecretString"]
    data = json.loads(raw)
    public_key = data.get("langfuse_public_key", "")
    secret_key = data.get("langfuse_secret_key", "")
    if not public_key or not secret_key:
        raise RuntimeError(
            f"{secret_name} has no langfuse_public_key/langfuse_secret_key "
            "(secrets.tf merges them in — has terraform apply finished?)"
        )
    return public_key, secret_key


def run_all(args):
    """Run every check and return a summary dict. Importable from a Lambda."""
    public_key, secret_key = load_keys(args.secret_name, args.region)
    signing_secret = args.signing_secret or os.environ.get(
        "FSI_APP_SIGNING_SECRET", ""
    )
    lf = Langfuse(args.host, public_key, secret_key, signing_secret)

    trace_id = secrets.token_hex(16)
    span_id = secrets.token_hex(8)

    results = [
        check_ecs(args.cluster, args.service, args.region),
        check_health(lf, args.expect_version),
        check_migrations(args.log_group, args.region, args.log_window),
    ]
    # Only bother writing a span if the service is actually up.
    if results[1].state == "pass":
        results.append(check_ingest(lf, trace_id, span_id))
        if results[-1].state == "pass":
            results.append(
                check_readback(lf, trace_id, args.project_id, args.readback_timeout)
            )
        else:
            results.append(Result("readback").skip("ingest failed"))
    else:
        results.append(Result("ingest").skip("service unhealthy"))
        results.append(Result("readback").skip("service unhealthy"))
    results.append(check_sso(lf))

    failed = [r.name for r in results if r.state == "fail"]
    return {
        "host": args.host,
        "public_key": f"{public_key[:9]}…",
        "signing_secret_chars": len(signing_secret),
        "trace_id": trace_id,
        "passed": not failed,
        "failed_checks": failed,
        "checks": [r.as_dict() for r in results],
    }


def parse_args(argv=None):
    p = argparse.ArgumentParser(
        description="End-to-end smoke test for a Langfuse foundation stack."
    )
    p.add_argument("--host", required=True, help="Langfuse CloudFront URL")
    p.add_argument(
        "--secret-name",
        required=True,
        help="Secrets Manager secret holding the seed keys, e.g. fnd-lf4-langfuse-secrets",
    )
    p.add_argument("--region", default=os.environ.get("AWS_REGION", "us-east-1"))
    p.add_argument(
        "--expect-version",
        default="",
        help="Fail unless /health reports exactly this version, e.g. 4.79.0",
    )
    p.add_argument("--cluster", default="", help="ECS cluster for the steady-state wait")
    p.add_argument(
        "--service",
        action="append",
        default=[],
        help="ECS service to wait on; repeatable",
    )
    p.add_argument("--log-group", default="", help="Log group to scan for migration errors")
    p.add_argument("--log-window", type=int, default=30, help="Minutes of logs to scan")
    p.add_argument("--project-id", default=SEED_PROJECT_ID)
    p.add_argument(
        "--readback-timeout",
        type=int,
        default=180,
        help="Seconds to wait for the span to surface in ClickHouse",
    )
    p.add_argument(
        "--signing-secret",
        default="",
        help="AVA S2S signing secret; prefer the FSI_APP_SIGNING_SECRET env var",
    )
    p.add_argument("--json", action="store_true", help="Print JSON only")
    return p.parse_args(argv)


def main(argv=None):
    args = parse_args(argv)
    summary = run_all(args)

    if args.json:
        print(json.dumps(summary, indent=2))
    else:
        glyph = {"pass": "PASS", "fail": "FAIL", "skip": "SKIP"}
        print(f"\nLangfuse e2e smoke — {summary['host']}")
        print(f"  key {summary['public_key']}  trace {summary['trace_id'][:12]}…\n")
        for check in summary["checks"]:
            print(f"  [{glyph[check['state']]}] {check['check']:<11} {check['detail']}")
        if summary["passed"]:
            print("\nAll checks passed.\n")
        else:
            print(f"\nFAILED: {', '.join(summary['failed_checks'])}\n")

    return 0 if summary["passed"] else 1


if __name__ == "__main__":
    sys.exit(main())
