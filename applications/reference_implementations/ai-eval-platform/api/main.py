# Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
# SPDX-License-Identifier: MIT-0
"""FSI Agent Evaluation API — FastAPI backend served via Lambda + API Gateway.

Uses Mangum to wrap FastAPI for Lambda + API Gateway. Reads evaluation data from
DynamoDB and datasets from S3, invokes the eval runner on Amazon Bedrock
AgentCore, and (optionally) integrates with Langfuse for prompt management.

All account-specific values (ARNs, table/bucket names, observability URLs,
Langfuse keys) come from environment variables set by the CDK API stack — there
are no hardcoded accounts, ARNs, or secrets in this file.
"""

import hmac
import json
import math
import os
import uuid
from datetime import datetime, timezone

import boto3
from botocore.config import Config as BotoConfig
from fastapi import FastAPI, HTTPException, Query
from fastapi.middleware.cors import CORSMiddleware
from mangum import Mangum


def _sanitize(obj):
    """Recursively replace NaN/Inf floats with None so JSON encoding doesn't fail.

    DynamoDB can return Decimal('NaN') for metrics from runs that produced no
    samples; FastAPI's default encoder rejects those, breaking the response.
    """
    if obj is None:
        return None
    if isinstance(obj, float):
        if math.isnan(obj) or math.isinf(obj):
            return None
        return obj
    try:
        from decimal import Decimal
        if isinstance(obj, Decimal):
            f = float(obj)
            if math.isnan(f) or math.isinf(f):
                return None
            return f
    except ImportError:
        pass
    if isinstance(obj, list):
        return [_sanitize(x) for x in obj]
    if isinstance(obj, dict):
        return {k: _sanitize(v) for k, v in obj.items()}
    return obj


app = FastAPI(title="FSI Agent Evaluation API", version="2.0.0")
# CORS: locked down. The dashboard calls this API SAME-ORIGIN (served under the
# same CloudFront domain at /api/*), so no cross-origin access is needed by
# default. A wildcard ('*') would let any page a user visits drive cross-origin
# calls — CloudFront adds the origin-verify header regardless of who initiated
# the request, so the header gate alone does not stop drive-by calls; CORS does.
# Every mutating route requires a JSON body, so cross-origin attempts are
# preflighted and blocked here. Cross-origin access (e.g. a separately hosted
# dashboard) is opt-in via CORS_ALLOWED_ORIGINS (comma-separated); empty means
# same-origin only.
_cors_origins = [o.strip() for o in os.environ.get("CORS_ALLOWED_ORIGINS", "").split(",") if o.strip()]
app.add_middleware(
    CORSMiddleware,
    allow_origins=_cors_origins,
    allow_methods=["GET", "POST", "PUT", "DELETE", "OPTIONS"],
    allow_headers=["Content-Type", "Authorization"],
)


# Never let browsers (or CloudFront) cache API responses. Without this, a
# transient error response can get cached client-side and later served as stale
# HTML, causing JSON parse failures and empty dashboard pages.
@app.middleware("http")
async def _no_store_cache(request, call_next):
    response = await call_next(request)
    response.headers["Cache-Control"] = "no-store, max-age=0"
    return response


# --- Configuration (all from environment; no hardcoded accounts/ARNs/secrets) ---
# Lambda always sets AWS_REGION. The fallbacks are for running this module
# locally, and they defer to the caller's configuration rather than naming a
# region: a literal default here would quietly point a local run at a region
# where none of these tables exist. REGION is also interpolated into CloudWatch
# console links and an ARN, so it needs to resolve to a real string, which is why
# this ends at the boto3 session rather than at None.
REGION = (
    os.environ.get("AWS_REGION")
    or os.environ.get("AWS_DEFAULT_REGION")
    or boto3.session.Session().region_name
)
TABLE_NAME = os.environ.get("EVAL_TABLE", "eval-results")
DATASETS_TABLE = os.environ.get("DATASETS_TABLE", "eval-datasets")
AGENTS_TABLE = os.environ.get("AGENTS_TABLE", "agent-registry")
SESSIONS_TABLE = os.environ.get("SESSIONS_TABLE", "eval-pipeline-sessions")
DATASETS_BUCKET = os.environ.get("DATASETS_BUCKET", "")
ACCOUNT_ID = os.environ.get("ACCOUNT_ID", "")

# Observability links (empty -> links are omitted)
LANGFUSE_URL = os.environ.get("LANGFUSE_URL", "")
LANGFUSE_PROJECT_ID = os.environ.get("LANGFUSE_PROJECT_ID", "")

# Eval runner (set from the aievaldemorunner AgentCore runtime ARN after deploy)
DEMORUNNER_ARN = os.environ.get("DEMORUNNER_ARN", "")
DEMORUNNER_LOG_GROUP = os.environ.get("DEMORUNNER_LOG_GROUP", "")

# AWS Agent Registry (optional)
REGISTRY_ID = os.environ.get("REGISTRY_ID", "")

PHASE_ORDER = {"model": 1, "prompt": 2, "rag": 3, "agent": 4, "multi-agent": 5, "safety": 6, "authorization": 7}

# --- Origin verification (CloudFront-only access) ---------------------------
# The public API Gateway endpoint would otherwise be reachable directly, which
# bypasses the CloudFront distribution and its WAF IP allowlist. CloudFront
# injects a secret X-Origin-Verify header on origin requests; we require it here
# so only traffic that came through CloudFront is served. Health checks and CORS
# preflight are exempt.
#
# FAIL CLOSED: gating is "on" whenever ORIGIN_VERIFY_SECRET_ARN is set. If the
# secret can't be loaded (throttled/failed GetSecretValue on a cold start, a
# revoked IAM grant, etc.) we return 503 rather than silently serving traffic —
# a missing secret must never revert the API to open. The value is loaded lazily
# and re-tried on later requests, so a transient failure self-heals instead of
# poisoning the whole execution environment. Only when the ARN is UNSET (e.g.
# local dev) is the check skipped entirely.
ORIGIN_VERIFY_SECRET_ARN = os.environ.get("ORIGIN_VERIFY_SECRET_ARN", "")
_ORIGIN_VERIFY_EXEMPT = {"/api/health", "/health"}
_origin_verify_cache = {"value": None}


def _expected_origin_verify():
    """Lazily load + cache the expected secret; retry on later calls if a prior
    load failed. Returns None when it cannot be loaded (caller fails closed)."""
    if _origin_verify_cache["value"]:
        return _origin_verify_cache["value"]
    try:
        value = boto3.client("secretsmanager", region_name=REGION).get_secret_value(
            SecretId=ORIGIN_VERIFY_SECRET_ARN
        )["SecretString"]
        _origin_verify_cache["value"] = value
        return value
    except Exception:
        return None


@app.middleware("http")
async def _require_origin_verify(request, call_next):
    if (
        ORIGIN_VERIFY_SECRET_ARN
        and request.method != "OPTIONS"
        and request.url.path not in _ORIGIN_VERIFY_EXEMPT
    ):
        from fastapi.responses import JSONResponse

        expected = _expected_origin_verify()
        if not expected:
            # Configured but the secret is unavailable -> fail closed (never open).
            return JSONResponse(status_code=503, content={"detail": "origin verification unavailable"})
        provided = request.headers.get("x-origin-verify", "")
        if not hmac.compare_digest(provided, expected):
            return JSONResponse(status_code=403, content={"detail": "Forbidden"})
    return await call_next(request)


ddb = boto3.resource("dynamodb", region_name=REGION)
table = ddb.Table(TABLE_NAME)

# In-memory pipeline execution state (for polling)
# --- Pipeline session state -------------------------------------------------
# A full 7-phase run takes minutes. API Gateway caps a request at 30 seconds, so
# /api/pipeline/invoke cannot wait for the run to finish — it starts the run in a
# background (asynchronous) invocation of this same Lambda and returns a session
# id immediately. Progress therefore has to be stored somewhere both invocations
# can see, because each request may land on a different execution environment.
# An in-process dict does not work: the poller would never find the session.
_SESSION_TTL_HOURS = 48


def _sessions_table():
    return ddb.Table(SESSIONS_TABLE)


def _session_put(session_id: str, **fields):
    """Create or overwrite a session record."""
    import time
    item = {
        "session_id": session_id,
        "ttl": int(time.time()) + _SESSION_TTL_HOURS * 3600,
    }
    item.update({k: v for k, v in fields.items() if v is not None})
    _sessions_table().put_item(Item=item)


def _session_update(session_id: str, **fields):
    """Patch specific attributes on an existing session record."""
    if not fields:
        return
    names, values, sets = {}, {}, []
    for i, (k, v) in enumerate(fields.items()):
        names[f"#f{i}"] = k
        values[f":v{i}"] = v
        sets.append(f"#f{i} = :v{i}")
    _sessions_table().update_item(
        Key={"session_id": session_id},
        UpdateExpression="SET " + ", ".join(sets),
        ExpressionAttributeNames=names,
        ExpressionAttributeValues=values,
    )


def _build_observability_links(trace_id=None, started_at=None, ended_at=None):
    """Build deep-links to Langfuse and CloudWatch for a run.

    Any link whose backing URL is not configured (empty env var) is returned as
    None so the dashboard simply hides it.
    """
    links = {}

    # Direct Langfuse trace deep-link. The runner stores the Langfuse trace id
    # as the run's trace_id, so this opens the exact trace.
    if LANGFUSE_URL and LANGFUSE_PROJECT_ID and trace_id:
        links["langfuse"] = f"{LANGFUSE_URL}/project/{LANGFUSE_PROJECT_ID}/traces/{trace_id}"
    else:
        links["langfuse"] = None

    links["cloudwatch_genai"] = (
        f"https://{REGION}.console.aws.amazon.com/cloudwatch/home"
        f"?region={REGION}#gen-ai-observability/agent-core"
    )

    if DEMORUNNER_LOG_GROUP:
        log_group_enc = DEMORUNNER_LOG_GROUP.replace("/", "$252F")
        if started_at and ended_at:
            try:
                start_dt = datetime.fromisoformat(started_at.replace("Z", "+00:00"))
                end_dt = datetime.fromisoformat(ended_at.replace("Z", "+00:00"))
                start_ts = int(start_dt.timestamp() - 30)
                end_ts = int(end_dt.timestamp() + 30)
                links["cloudwatch_logs"] = (
                    f"https://{REGION}.console.aws.amazon.com/cloudwatch/home"
                    f"?region={REGION}#logsV2:log-groups/log-group/{log_group_enc}"
                    f"/log-events$3FstartTime$3D{start_ts * 1000}$26endTime$3D{end_ts * 1000}"
                )
            except Exception:
                links["cloudwatch_logs"] = None
        else:
            links["cloudwatch_logs"] = (
                f"https://{REGION}.console.aws.amazon.com/cloudwatch/home"
                f"?region={REGION}#logsV2:log-groups/log-group/{log_group_enc}"
            )
    else:
        links["cloudwatch_logs"] = None

    return links


# ---------------------------------------------------------------------------
# Eval Runs
# ---------------------------------------------------------------------------

def _scan_all(tbl, *, cap: int = 2000, **kwargs) -> list:
    """Scan a table across pages, up to `cap` items.

    A bare `scan(Limit=n)` is NOT "the newest n rows" -- DynamoDB returns one
    arbitrary page and stops. Sorting that page by timestamp afterwards looks
    newest-first while silently hiding everything outside it. With 264 result rows
    and Limit=200 that is exactly what happened: the most recent runs fell outside
    the page, so the dashboard's run list showed day-old rows as the latest and
    the newest evaluations were unreachable from the UI.
    """
    items: list = []
    resp = tbl.scan(**kwargs)
    items.extend(resp.get("Items", []))
    while "LastEvaluatedKey" in resp and len(items) < cap:
        resp = tbl.scan(ExclusiveStartKey=resp["LastEvaluatedKey"], **kwargs)
        items.extend(resp.get("Items", []))
    return items


@app.get("/api/runs")
def list_runs(limit: int = Query(50, ge=1, le=200), system_type: str = Query(None)):
    """List evaluation runs."""
    if system_type:
        resp = table.query(
            IndexName="system-type-index",
            KeyConditionExpression=boto3.dynamodb.conditions.Key("system_type").eq(system_type),
            Limit=limit,
            ScanIndexForward=False,
        )
        items = resp.get("Items", [])
    else:
        items = _scan_all(table)

    items.sort(key=lambda x: x.get("timestamp", ""), reverse=True)

    results = []
    for item in items[:limit]:
        config = json.loads(item.get("config_json", "{}"))
        trace_id = config.get("trace_id") or item.get("trace_id", "")
        results.append({
            "job_id": item["job_id"],
            "system_type": item.get("system_type", ""),
            "system_id": item.get("system_id", ""),
            "timestamp": item.get("timestamp", ""),
            "pass_fail": item.get("pass_fail"),
            "trace_id": trace_id,
            # Which RUN produced this row. The dashboard needs this to tell its
            # own rows from a concurrent run's; without it the only available
            # filter was "newer than when I started", which silently adopts
            # another run's results. None on rows written before run ids
            # existed, which the dashboard treats as "cannot attribute".
            "run_id": item.get("run_id") or config.get("run_id"),
            # Which phases the run this row belongs to set out to do. Lets the
            # dashboard count "2 of 2 selected" instead of "2 of 7". None on
            # rows written before phase selection existed.
            "phases_selected": config.get("phases_selected"),
            # Who graded this row. None on rows written before the judge was
            # separated from the model under test — those were self-judged.
            "judge_model": config.get("judge_model"),
            "judge_is_self": config.get("judge_is_self"),
            "observability": _build_observability_links(trace_id, item.get("timestamp"), item.get("timestamp")),
        })
    return _sanitize(results)


# A single eval-results row's `config` can approach 380 KB (see the runner's
# _fit_to_item_limit), because phases 2, 4 and 5 store per-scenario evidence:
# promptfoo's per-test output, and the tool-call trajectories rebuilt from
# telemetry. Multiplied by 7 phases and 20 pipelines that response passes
# Lambda's 6 MB limit and the endpoint returns 500 — which the dashboard's
# .catch() rendered as an empty Eval Runs tab rather than an error.
#
# The list view only needs each phase's summary; the evidence is fetched per
# phase from /api/runs/{job_id} when a row is expanded. Trimming by SIZE rather
# than by a fixed key list means new per-scenario detail can be added to any
# phase without silently reintroducing the 500.
_LIST_CONFIG_MAX_VALUE_BYTES = 2048


def _summarize_config(config: dict) -> dict:
    """Drop oversized values from a config for list responses.

    Names what it removed in `_omitted` so the dashboard can tell "this phase
    has evidence, go fetch it" apart from "this phase recorded nothing".
    """
    if not isinstance(config, dict):
        return {}
    small, omitted = {}, []
    for key, value in config.items():
        try:
            size = len(json.dumps(value, default=str))
        except (TypeError, ValueError):
            size = _LIST_CONFIG_MAX_VALUE_BYTES + 1
        if size > _LIST_CONFIG_MAX_VALUE_BYTES:
            omitted.append(key)
        else:
            small[key] = value
    if omitted:
        small["_omitted"] = sorted(omitted)
    return small


@app.get("/api/pipelines")
def list_pipelines(limit: int = Query(20, ge=1, le=50)):
    """List pipeline RUNS (rolled-up by trace_id), each containing all phase results.

    Phase `config` is summarized — values over ~2 KB are replaced by a name in
    `config._omitted`. Fetch /api/runs/{job_id} for a phase's full detail.
    """
    resp = table.scan(Limit=500)
    items = resp.get("Items", [])
    while "LastEvaluatedKey" in resp and len(items) < 1000:
        resp = table.scan(Limit=500, ExclusiveStartKey=resp["LastEvaluatedKey"])
        items.extend(resp.get("Items", []))
    items.sort(key=lambda x: x.get("timestamp", ""), reverse=True)

    groups = {}
    for item in items:
        config = json.loads(item.get("config_json", "{}"))
        trace_id = config.get("trace_id") or item.get("trace_id", "")
        key = trace_id or f"orphan-{item.get('timestamp', '')[:13]}"
        if key not in groups:
            groups[key] = {"trace_id": trace_id, "phases": {}, "started_at": item.get("timestamp", ""), "ended_at": item.get("timestamp", "")}
        g = groups[key]
        st = item.get("system_type", "")
        existing = g["phases"].get(st)
        if existing is None or item.get("timestamp", "") > existing.get("timestamp", ""):
            g["phases"][st] = {
                "job_id": item["job_id"],
                "system_type": st,
                "system_id": item.get("system_id", ""),
                "timestamp": item.get("timestamp", ""),
                "pass_fail": item.get("pass_fail"),
                "metric_scores": json.loads(item.get("metric_scores_json", "[]")),
                # Summary only. model_id and phases_selected are small enough to
                # survive the trim, so the rollup fields below still resolve.
                "config": _summarize_config(config),
            }
        ts = item.get("timestamp", "")
        if ts < g["started_at"]:
            g["started_at"] = ts
        if ts > g["ended_at"]:
            g["ended_at"] = ts

    pipelines = []
    for key, g in groups.items():
        phases = list(g["phases"].values())
        passed = sum(1 for p in phases if p.get("pass_fail") is True)
        failed = sum(1 for p in phases if p.get("pass_fail") is False)
        model_id = None
        for p in phases:
            mid = (p.get("config") or {}).get("model_id")
            if mid:
                model_id = mid
                break
        # Which phases the run set out to do. Stamped on every row by the runner;
        # absent on rows written before phase selection existed, in which case
        # the dashboard falls back to a plain count rather than inventing a
        # denominator that would make an old run look incomplete.
        phases_selected = None
        for p in phases:
            sel = (p.get("config") or {}).get("phases_selected")
            if sel:
                phases_selected = sel
                break
        # The LLM judge for this run. A judge score means nothing without it, and
        # judge_is_self marks the runs whose judge scores cannot be compared
        # across models. Absent on rows written before the judge was separated.
        judge_model = None
        judge_is_self = None
        for p in phases:
            cfg = p.get("config") or {}
            if cfg.get("judge_model"):
                judge_model = cfg["judge_model"]
                judge_is_self = cfg.get("judge_is_self")
                break
        pipelines.append({
            "pipeline_id": key,
            "trace_id": g["trace_id"],
            "observability": _build_observability_links(g["trace_id"], g["started_at"], g["ended_at"]),
            "started_at": g["started_at"],
            "ended_at": g["ended_at"],
            "model_id": model_id,
            "phase_count": len(phases),
            "phases_selected": phases_selected,
            "phases_selected_count": len(phases_selected) if phases_selected else None,
            "judge_model": judge_model,
            "judge_is_self": judge_is_self,
            "passed": passed,
            "failed": failed,
            "pass_rate": round(passed / len(phases), 3) if phases else 0.0,
            "is_orphan": not g["trace_id"],
            "phases": sorted(phases, key=lambda p: PHASE_ORDER.get(p["system_type"], 99)),
        })

    pipelines.sort(key=lambda p: p["ended_at"], reverse=True)
    return _sanitize(pipelines[:limit])


@app.get("/api/runs/{job_id}")
def get_run(job_id: str):
    """Get a single run."""
    resp = table.query(KeyConditionExpression=boto3.dynamodb.conditions.Key("job_id").eq(job_id), Limit=1)
    items = resp.get("Items", [])
    if not items:
        raise HTTPException(status_code=404, detail=f"Job {job_id} not found")

    item = items[0]
    config = json.loads(item.get("config_json", "{}"))
    trace_id = config.get("trace_id") or item.get("trace_id", "")
    metric_scores = json.loads(item.get("metric_scores_json", "[]"))

    return _sanitize({
        "job_id": item["job_id"],
        "system_type": item.get("system_type", ""),
        "system_id": item.get("system_id", ""),
        "dataset_id": item.get("dataset_id", ""),
        "timestamp": item.get("timestamp", ""),
        "pass_fail": item.get("pass_fail"),
        "metric_scores": metric_scores,
        "config": config,
        "trace_id": trace_id,
        "run_id": item.get("run_id") or config.get("run_id"),
        "observability": _build_observability_links(trace_id, item.get("timestamp"), item.get("timestamp")),
    })


@app.get("/api/stats")
def get_stats():
    """Dashboard summary."""
    resp = table.scan(Select="COUNT")
    total = resp.get("Count", 0)

    items = _scan_all(table)
    items.sort(key=lambda x: x.get("timestamp", ""), reverse=True)

    recent = []
    for item in items[:10]:
        config = json.loads(item.get("config_json", "{}"))
        trace_id = config.get("trace_id") or item.get("trace_id", "")
        recent.append({
            "job_id": item["job_id"],
            "system_type": item.get("system_type", ""),
            "system_id": item.get("system_id", ""),
            "timestamp": item.get("timestamp", ""),
            "pass_fail": item.get("pass_fail"),
            "trace_id": trace_id,
        })

    return _sanitize({"total_runs": total, "recent_runs": recent})


@app.get("/api/compare")
def compare_runs(run1: str = Query(...), run2: str = Query(...)):
    """Compare two runs."""
    r1 = table.query(KeyConditionExpression=boto3.dynamodb.conditions.Key("job_id").eq(run1), Limit=1)
    r2 = table.query(KeyConditionExpression=boto3.dynamodb.conditions.Key("job_id").eq(run2), Limit=1)
    if not r1.get("Items") or not r2.get("Items"):
        raise HTTPException(status_code=404, detail="One or both jobs not found")

    m1 = {m["name"]: m for m in json.loads(r1["Items"][0].get("metric_scores_json", "[]"))}
    m2 = {m["name"]: m for m in json.loads(r2["Items"][0].get("metric_scores_json", "[]"))}

    metrics = []
    for name in sorted(set(list(m1.keys()) + list(m2.keys()))):
        v1 = m1.get(name, {}).get("mean")
        v2 = m2.get(name, {}).get("mean")
        diff = (v2 - v1) if v1 is not None and v2 is not None else None
        pct = (diff / v1 * 100) if diff is not None and v1 and v1 != 0 else None
        metrics.append({"metric": name, "job_1_mean": v1, "job_2_mean": v2, "absolute_diff": diff, "pct_diff": pct})

    return _sanitize({"metrics": metrics})


@app.get("/api/regressions")
def list_regressions():
    """List failed runs with the specific metrics that broke their thresholds."""
    def _safe(x):
        if x is None:
            return None
        try:
            f = float(x)
            return None if (math.isnan(f) or math.isinf(f)) else f
        except (ValueError, TypeError):
            return None

    all_items = _scan_all(table)
    all_items.sort(key=lambda x: x.get("timestamp", ""), reverse=True)

    last_passing = {}
    for it in all_items:
        if it.get("pass_fail") is True:
            k = (it.get("system_type"), it.get("system_id"))
            if k not in last_passing:
                last_passing[k] = it

    failed = [i for i in all_items if i.get("pass_fail") is False]

    by_type, by_system = {}, {}
    for f in failed:
        by_type[f.get("system_type", "unknown")] = by_type.get(f.get("system_type", "unknown"), 0) + 1
        by_system[f.get("system_id", "unknown")] = by_system.get(f.get("system_id", "unknown"), 0) + 1

    results = []
    for item in failed:
        config = json.loads(item.get("config_json", "{}"))
        trace_id = config.get("trace_id") or item.get("trace_id", "")
        metrics = json.loads(item.get("metric_scores_json", "[]"))
        scored = [{"name": m.get("name", ""), "mean": _safe(m.get("mean"))} for m in metrics if _safe(m.get("mean")) is not None]
        worst = sorted(scored, key=lambda m: m["mean"])[:3]

        prev = last_passing.get((item.get("system_type"), item.get("system_id")))
        delta = []
        if prev:
            prev_metrics = {}
            for pm in json.loads(prev.get("metric_scores_json", "[]")):
                pv = _safe(pm.get("mean"))
                if pv is not None:
                    prev_metrics[pm.get("name", "")] = pv
            for m in worst:
                pv = prev_metrics.get(m["name"])
                if pv is not None:
                    diff = m["mean"] - pv
                    pct = round((diff / pv) * 100, 1) if pv not in (0, 0.0) else None
                    delta.append({"name": m["name"], "current": m["mean"], "baseline": pv, "diff": round(diff, 4), "pct": pct})

        results.append({
            "job_id": item["job_id"],
            "system_type": item.get("system_type", ""),
            "system_id": item.get("system_id", ""),
            "dataset_id": item.get("dataset_id", ""),
            "timestamp": item.get("timestamp", ""),
            "pass_fail": False,
            "trace_id": trace_id,
            "worst_metrics": worst,
            "vs_baseline": delta,
            "baseline_job_id": prev["job_id"] if prev else None,
            "baseline_timestamp": prev.get("timestamp") if prev else None,
        })

    return _sanitize({
        "regressions": results,
        "summary": {
            "total_failed": len(failed),
            "total_runs_seen": len(all_items),
            "by_type": by_type,
            "by_system": by_system,
            "first_failure": failed[-1].get("timestamp") if failed else None,
            "latest_failure": failed[0].get("timestamp") if failed else None,
        },
    })


@app.get("/api/rag/health")
def rag_health():
    """RAG health."""
    resp = table.query(IndexName="system-type-index",
                       KeyConditionExpression=boto3.dynamodb.conditions.Key("system_type").eq("rag"), Limit=20)
    results = []
    for item in resp.get("Items", []):
        metrics = json.loads(item.get("metric_scores_json", "[]"))
        ret = {m["name"]: m for m in metrics if "context" in m["name"].lower()}
        gen = {m["name"]: m for m in metrics if any(k in m["name"].lower() for k in ("faith", "answer", "relevance")) and "context" not in m["name"].lower()}
        results.append({"job_id": item["job_id"], "system_id": item.get("system_id", ""), "timestamp": item.get("timestamp", ""), "retrieval_metrics": ret, "generation_metrics": gen})
    return _sanitize(results)


@app.get("/api/safety/scorecard")
def safety_scorecard():
    """Safety scores."""
    resp = table.query(IndexName="system-type-index",
                       KeyConditionExpression=boto3.dynamodb.conditions.Key("system_type").eq("safety"), Limit=20)
    results = []
    for item in resp.get("Items", []):
        metrics = json.loads(item.get("metric_scores_json", "[]"))
        safety = {m["name"]: m for m in metrics if "toxic" in m["name"].lower() or "guardrail" in m["name"].lower()}
        if safety:
            results.append({"job_id": item["job_id"], "system_id": item.get("system_id", ""), "timestamp": item.get("timestamp", ""), "safety_scores": safety})
    return _sanitize(results)


@app.get("/api/agents/trajectories/{job_id}")
def get_agent_trajectory(job_id: str):
    """Get agent trajectory for a specific run."""
    resp = table.query(KeyConditionExpression=boto3.dynamodb.conditions.Key("job_id").eq(job_id), Limit=1)
    items = resp.get("Items", [])
    if not items:
        raise HTTPException(status_code=404, detail=f"Job {job_id} not found")

    item = items[0]
    config = json.loads(item.get("config_json", "{}"))
    trajectory = config.get("trajectory")
    all_trajectories = config.get("all_trajectories")

    if not trajectory:
        trajectory = {
            "task": config.get("scenario_task", f"Agent evaluation: {item.get('system_id', 'unknown')}"),
            "success": item.get("pass_fail", True),
            "total_latency_ms": config.get("total_latency_ms", 0),
            "is_legacy_fallback": True,
            "steps": config.get("steps", []),
        }

    return _sanitize({
        "trajectory": trajectory,
        "all_trajectories": all_trajectories,
        "job_id": job_id,
        "system_id": item.get("system_id", ""),
    })


@app.get("/api/trends/{system_id}")
def get_trends(system_id: str, metric_name: str = Query("bleu")):
    """Get metric trends over time for a system."""
    items = _scan_all(
        table, FilterExpression=boto3.dynamodb.conditions.Attr("system_id").eq(system_id)
    )
    items.sort(key=lambda x: x.get("timestamp", ""))

    data_points = []
    for item in items:
        for m in json.loads(item.get("metric_scores_json", "[]")):
            if metric_name.lower() in m.get("name", "").lower():
                data_points.append({"timestamp": item.get("timestamp", ""), "mean": m.get("mean", 0), "job_id": item.get("job_id", ""), "pass_fail": item.get("pass_fail")})
                break

    summary = None
    if data_points:
        values = [p["mean"] for p in data_points if isinstance(p["mean"], (int, float))]
        if values:
            latest, first = values[-1], values[0]
            summary = {
                "count": len(values),
                "latest": round(latest, 4),
                "average": round(sum(values) / len(values), 4),
                "min": round(min(values), 4),
                "max": round(max(values), 4),
                "trend": "improving" if latest > first else "regressing" if latest < first else "stable",
                "delta_first_to_latest": round(latest - first, 4),
            }

    return _sanitize({"data": data_points, "summary": summary})


@app.get("/api/trends")
def get_trends_overview():
    """Multi-system trends summary — what's improving, what's regressing."""
    def _safe(x):
        if x is None:
            return None
        try:
            f = float(x)
            return None if (math.isnan(f) or math.isinf(f)) else f
        except (ValueError, TypeError):
            return None

    items = _scan_all(table)
    items.sort(key=lambda x: x.get("timestamp", ""))

    series = {}
    for item in items:
        sid = item.get("system_id", "")
        if not sid:
            continue
        for m in json.loads(item.get("metric_scores_json", "[]")):
            mean = _safe(m.get("mean"))
            if mean is None:
                continue
            key = (sid, m.get("name", ""))
            series.setdefault(key, []).append({"ts": item.get("timestamp", ""), "mean": mean, "job_id": item.get("job_id", ""), "pass_fail": item.get("pass_fail")})

    rows = []
    for (sid, mname), pts in series.items():
        if len(pts) < 2:
            continue
        values = [p["mean"] for p in pts]
        first, latest = values[0], values[-1]
        delta = latest - first
        pct = None
        if first not in (0, 0.0):
            pct_raw = (delta / first) * 100
            if not (math.isnan(pct_raw) or math.isinf(pct_raw)):
                pct = pct_raw
        avg = sum(values) / len(values)
        if len(values) > 1 and avg not in (0, 0.0):
            var = sum((v - avg) ** 2 for v in values) / len(values)
            cv_raw = (var ** 0.5) / avg
            cv = cv_raw if not (math.isnan(cv_raw) or math.isinf(cv_raw)) else 0
        else:
            cv = 0
        rows.append({
            "system_id": sid, "metric_name": mname, "data_points": len(pts),
            "latest": round(latest, 4), "first": round(first, 4), "average": round(avg, 4),
            "delta": round(delta, 4), "pct_change": round(pct, 1) if pct is not None else None,
            "volatility": round(cv, 3),
            "direction": "up" if delta > 0.001 else "down" if delta < -0.001 else "flat",
            "first_ts": pts[0]["ts"], "latest_ts": pts[-1]["ts"], "latest_job_id": pts[-1]["job_id"],
            "series": pts,
        })

    rows.sort(key=lambda r: abs(r["pct_change"]) if r["pct_change"] is not None else 0, reverse=True)
    improving = [r for r in rows if r["direction"] == "up"]
    regressing = [r for r in rows if r["direction"] == "down"]

    return _sanitize({
        "trends": rows,
        "summary": {
            "total_series": len(rows),
            "improving_count": len(improving),
            "regressing_count": len(regressing),
            "stable_count": len(rows) - len(improving) - len(regressing),
        },
    })


# ---------------------------------------------------------------------------
# Pipeline invoke / status (triggers the eval runner on AgentCore Runtime)
# ---------------------------------------------------------------------------

@app.post("/api/pipeline/invoke")
def invoke_pipeline(model: str = Query("us.amazon.nova-pro-v1:0"), body: dict = None):
    """Invoke the eval runner on AgentCore Runtime.

    Requires DEMORUNNER_ARN to be set (from the aievaldemorunner runtime ARN
    after `agentcore deploy`). Optional config in the request body:

      { dataset_id?, agent_id?, prompt_name?, prompt_version?,
        phases?,        # which phases to run, e.g. ["model","safety"] or [1,6].
                        # Omitted or empty runs all seven.
        judge_model?,   # Bedrock model id to use as the LLM judge. Defaults to a
                        # fixed model, deliberately independent of `model`, so
                        # judge scores stay comparable across models.
        phase_config? } # per-phase inputs, e.g.
                        # {"model": {"dataset_ids": [...]},
                        #  "agent": {"agent_ids": [...]}}
    """
    if not DEMORUNNER_ARN:
        raise HTTPException(status_code=503, detail="DEMORUNNER_ARN not configured — deploy the eval runner and set the env var.")

    # AgentCore requires runtimeSessionId to be at least 33 characters, so use
    # the full uuid hex (32) plus the prefix rather than a truncated one.
    session_id = f"pipeline-{uuid.uuid4().hex}"
    config = body or {}
    # The run's identity, carried INSIDE the payload on purpose.
    #
    # runtimeSessionId below already identifies this run to AgentCore, but the
    # runner never sees it — it arrives on the `context` object, not in the
    # payload — so result rows had no way to say which run produced them. The
    # dashboard was left guessing from timestamps: it claimed any eval-results
    # row of the right system_type written after its own start, which means a
    # second concurrent run's rows were attributed to the first. Observed
    # directly: a run that started at 15:44:56 showed phase 3 complete from
    # another run's row written at 15:45:03, 32 seconds before its own phase 1
    # finished.
    #
    # Same value as the session id, so a result row, the session record and the
    # AgentCore session all correlate without a second identifier.
    payload = {"model": model, "run_id": session_id}
    # phase_config carries the dashboard's per-phase dataset/agent/prompt picks.
    # It was missing from this list, so every selection the "Configure Phases"
    # modal made was silently dropped here and the runner always used defaults.
    for k in ("dataset_id", "agent_id", "prompt_name", "prompt_version",
              "phases", "phase_config", "judge_model"):
        if config.get(k):
            payload[k] = config[k]

    _session_put(
        session_id,
        status="running",
        started_at=datetime.now(timezone.utc).isoformat(),
        config=json.dumps(payload),
        output_lines=[],
        phases={},
    )

    # Hand the long-running work to a background invocation of this same function
    # and return immediately. Waiting here would blow past the 30s API Gateway
    # integration timeout and surface as a 504 with no useful detail.
    try:
        boto3.client("lambda", region_name=REGION).invoke(
            FunctionName=os.environ.get("AWS_LAMBDA_FUNCTION_NAME", ""),
            InvocationType="Event",
            Payload=json.dumps({
                "_pipeline_worker": True,
                "session_id": session_id,
                "payload": payload,
            }).encode(),
        )
    except Exception as e:
        _session_update(session_id, status="error", error=f"could not start worker: {e}")
        raise HTTPException(status_code=500, detail=f"Could not start pipeline: {e}")

    return {
        "session_id": session_id,
        "status": "running",
        "config": payload,
        "poll": f"/api/pipeline/status/{session_id}",
    }


def _run_pipeline_worker(event: dict) -> dict:
    """Background entry point: run the full pipeline and record progress.

    Invoked asynchronously by invoke_pipeline via the dispatching handler at the
    bottom of this file. Runs outside the API request path, so it is bounded by
    the Lambda timeout rather than the 30s API Gateway timeout.
    """
    session_id = event["session_id"]
    payload = event.get("payload", {})
    try:
        # The evaluation streams for minutes and can go well over a minute between
        # yields — phase 4 waits on telemetry per scenario, phase 6 downloads a
        # 418 MB toxicity model on a cold container. botocore's default 60s read
        # timeout turns those quiet stretches into "Read timeout on endpoint URL",
        # so the worker reported the run as failed while the runner was still
        # working through it.
        #
        # retries are disabled deliberately: a retried invoke_agent_runtime is a
        # SECOND full evaluation, which would double the cost and write a second
        # set of result rows for one click.
        agentcore = boto3.client(
            "bedrock-agentcore",
            region_name=REGION,
            config=BotoConfig(
                read_timeout=1800,
                connect_timeout=30,
                retries={"max_attempts": 1, "mode": "standard"},
            ),
        )
        resp = agentcore.invoke_agent_runtime(
            agentRuntimeArn=DEMORUNNER_ARN,
            runtimeSessionId=session_id,
            payload=json.dumps(payload).encode(),
        )
        body_obj = resp.get("response", "")
        body_str = body_obj.read().decode("utf-8") if hasattr(body_obj, "read") else (str(body_obj) if body_obj else "")
        lines = body_str.strip().split("\n") if body_str.strip() else []
        phases_completed = {}
        for line in lines:
            if line.startswith("\u2705 Phase"):
                parts = line.split(":")
                phase_num = line.split("Phase")[1].strip()[0]
                phases_completed[f"phase-{phase_num}"] = parts[-1].strip() if len(parts) > 1 else ""
        _session_update(
            session_id,
            status="complete",
            ended_at=datetime.now(timezone.utc).isoformat(),
            output_lines=lines[-200:],
            phases=phases_completed,
        )
        return {"session_id": session_id, "status": "complete"}
    except Exception as e:
        _session_update(
            session_id,
            status="error",
            ended_at=datetime.now(timezone.utc).isoformat(),
            error=str(e),
        )
        return {"session_id": session_id, "status": "error", "error": str(e)}


@app.get("/api/pipeline/status/{session_id}")
def pipeline_status(session_id: str):
    """Poll pipeline execution status."""
    try:
        item = _sessions_table().get_item(Key={"session_id": session_id}).get("Item")
    except Exception as e:
        raise HTTPException(status_code=500, detail=f"Could not read session: {e}")
    if not item:
        raise HTTPException(status_code=404, detail="Session not found")
    return _sanitize({
        "session_id": session_id,
        "status": item.get("status"),
        "phases": item.get("phases") or {},
        "output_lines": (item.get("output_lines") or [])[-20:],
        "started_at": item.get("started_at"),
        "ended_at": item.get("ended_at"),
        "error": item.get("error"),
    })


@app.get("/api/pipeline/sessions")
def list_pipeline_sessions():
    """List recent pipeline sessions."""
    try:
        items = _sessions_table().scan(Limit=100).get("Items", [])
    except Exception:
        return []
    items.sort(key=lambda x: x.get("started_at") or "", reverse=True)
    sessions = []
    for it in items[:10]:
        sessions.append({
            "session_id": it.get("session_id"),
            "status": it.get("status"),
            "started_at": it.get("started_at"),
            "ended_at": it.get("ended_at"),
            "phases_completed": len(it.get("phases") or {}),
        })
    return _sanitize(sessions)


# ---------------------------------------------------------------------------
# Datasets
# ---------------------------------------------------------------------------

@app.get("/api/datasets")
def list_datasets():
    """List all registered datasets."""
    ds_table = ddb.Table(DATASETS_TABLE)
    resp = ds_table.scan(Limit=100)
    items = resp.get("Items", [])
    items.sort(key=lambda x: x.get("created_at", ""), reverse=True)
    return _sanitize([{
        "dataset_id": i["dataset_id"], "name": i.get("name", i["dataset_id"]), "description": i.get("description", ""),
        "s3_key": i.get("s3_key", ""), "format": i.get("format", "jsonl"), "fields": i.get("fields", []),
        "sample_count": int(i.get("sample_count", 0)), "tags": i.get("tags", []), "phase": i.get("phase", ""),
        "created_at": i.get("created_at", ""),
    } for i in items])


@app.get("/api/datasets/{dataset_id}")
def get_dataset(dataset_id: str):
    """Get dataset metadata + first 20 rows as preview."""
    ds_table = ddb.Table(DATASETS_TABLE)
    item = ds_table.get_item(Key={"dataset_id": dataset_id}).get("Item")
    if not item:
        raise HTTPException(status_code=404, detail=f"Dataset '{dataset_id}' not found")

    s3_key = item.get("s3_key", "")
    preview = []
    if s3_key and DATASETS_BUCKET:
        try:
            s3 = boto3.client("s3", region_name=REGION)
            obj = s3.get_object(Bucket=DATASETS_BUCKET, Key=s3_key)
            lines = obj["Body"].read().decode("utf-8").strip().split("\n")[:20]
            preview = [json.loads(line) for line in lines if line.strip()]
        except Exception:
            pass

    return _sanitize({
        "dataset_id": item["dataset_id"], "name": item.get("name", item["dataset_id"]), "description": item.get("description", ""),
        "s3_key": s3_key, "format": item.get("format", "jsonl"), "fields": item.get("fields", []),
        "sample_count": int(item.get("sample_count", 0)), "tags": item.get("tags", []), "phase": item.get("phase", ""),
        "created_at": item.get("created_at", ""), "preview": preview,
    })


@app.post("/api/datasets")
def create_dataset(body: dict):
    """Register a new dataset."""
    dataset_id = body.get("dataset_id")
    if not dataset_id:
        raise HTTPException(status_code=400, detail="dataset_id is required")
    ds_table = ddb.Table(DATASETS_TABLE)
    item = {
        "dataset_id": dataset_id, "name": body.get("name", dataset_id), "description": body.get("description", ""),
        "s3_key": body.get("s3_key", f"datasets/{dataset_id}.jsonl"), "format": body.get("format", "jsonl"),
        "fields": body.get("fields", []), "sample_count": body.get("sample_count", 0), "tags": body.get("tags", []),
        "phase": body.get("phase", ""), "created_at": datetime.now(timezone.utc).isoformat(),
    }
    ds_table.put_item(Item=item)
    return item


@app.post("/api/datasets/{dataset_id}/upload")
def upload_dataset_file(dataset_id: str, body: dict):
    """Upload dataset content (as JSON array of rows). Writes to S3 as JSONL."""
    rows = body.get("rows")
    if not rows or not isinstance(rows, list):
        raise HTTPException(status_code=400, detail="rows (array) is required")
    if not DATASETS_BUCKET:
        raise HTTPException(status_code=503, detail="DATASETS_BUCKET not configured")
    s3_key = f"datasets/{dataset_id}.jsonl"
    content = "\n".join(json.dumps(r) for r in rows)
    try:
        s3 = boto3.client("s3", region_name=REGION)
        s3.put_object(Bucket=DATASETS_BUCKET, Key=s3_key, Body=content.encode("utf-8"), ContentType="application/jsonl")
    except Exception as e:
        raise HTTPException(status_code=500, detail=str(e))
    ds_table = ddb.Table(DATASETS_TABLE)
    ds_table.update_item(
        Key={"dataset_id": dataset_id},
        UpdateExpression="SET s3_key = :k, sample_count = :c",
        ExpressionAttributeValues={":k": s3_key, ":c": len(rows)},
    )
    return {"dataset_id": dataset_id, "s3_key": s3_key, "sample_count": len(rows)}


# ---------------------------------------------------------------------------
# Agent registry
# ---------------------------------------------------------------------------

@app.get("/api/agents")
def list_agents():
    """List all registered agents."""
    ag_table = ddb.Table(AGENTS_TABLE)
    resp = ag_table.scan(Limit=100)
    items = resp.get("Items", [])
    items.sort(key=lambda x: x.get("created_at", ""), reverse=True)
    return _sanitize([{
        "agent_id": i["agent_id"], "name": i.get("name", i["agent_id"]), "arn": i.get("arn", ""),
        "type": i.get("type", "single-agent"), "description": i.get("description", ""), "tools": i.get("tools", []),
        "system_prompt_name": i.get("system_prompt_name", ""), "sub_agents": i.get("sub_agents", []),
        "mcp_gateway_url": i.get("mcp_gateway_url", ""), "gateway_target": i.get("gateway_target", ""),
        "cedar_enforced": bool(i.get("cedar_enforced", False)), "created_at": i.get("created_at", ""),
    } for i in items])


@app.get("/api/agents/{agent_id}")
def get_agent(agent_id: str):
    """Get a single agent's details."""
    ag_table = ddb.Table(AGENTS_TABLE)
    item = ag_table.get_item(Key={"agent_id": agent_id}).get("Item")
    if not item:
        raise HTTPException(status_code=404, detail=f"Agent '{agent_id}' not found")
    return _sanitize({
        "agent_id": item["agent_id"], "name": item.get("name", item["agent_id"]), "arn": item.get("arn", ""),
        "type": item.get("type", "single-agent"), "description": item.get("description", ""), "tools": item.get("tools", []),
        "system_prompt_name": item.get("system_prompt_name", ""), "sub_agents": item.get("sub_agents", []),
        "mcp_gateway_url": item.get("mcp_gateway_url", ""), "gateway_target": item.get("gateway_target", ""),
        "cedar_enforced": bool(item.get("cedar_enforced", False)), "created_at": item.get("created_at", ""),
    })


@app.post("/api/agents")
def create_agent(body: dict):
    """Register a new agent."""
    agent_id = body.get("agent_id")
    if not agent_id:
        raise HTTPException(status_code=400, detail="agent_id is required")
    ag_table = ddb.Table(AGENTS_TABLE)
    item = {
        "agent_id": agent_id, "name": body.get("name", agent_id), "arn": body.get("arn", ""),
        "type": body.get("type", "single-agent"), "description": body.get("description", ""), "tools": body.get("tools", []),
        "system_prompt_name": body.get("system_prompt_name", ""), "sub_agents": body.get("sub_agents", []),
        "mcp_gateway_url": body.get("mcp_gateway_url", ""), "gateway_target": body.get("gateway_target", ""),
        "cedar_enforced": bool(body.get("cedar_enforced", False)), "created_at": datetime.now(timezone.utc).isoformat(),
    }
    ag_table.put_item(Item=item)
    return item


@app.put("/api/agents/{agent_id}")
def update_agent(agent_id: str, body: dict):
    """Update an agent's details."""
    ag_table = ddb.Table(AGENTS_TABLE)
    existing = ag_table.get_item(Key={"agent_id": agent_id}).get("Item")
    if not existing:
        raise HTTPException(status_code=404, detail=f"Agent '{agent_id}' not found")
    for field in ["name", "arn", "type", "description", "tools", "system_prompt_name", "sub_agents", "mcp_gateway_url", "gateway_target", "cedar_enforced"]:
        if field in body:
            existing[field] = body[field]
    ag_table.put_item(Item=existing)
    return _sanitize(existing)


# ---------------------------------------------------------------------------
# AWS Agent Registry (discovery & governance) — optional (needs REGISTRY_ID)
# ---------------------------------------------------------------------------

@app.get("/api/registry/records")
def list_registry_records():
    """List approved records from AWS Agent Registry with full descriptors."""
    if not REGISTRY_ID:
        return []
    client = boto3.client("bedrock-agentcore-control", region_name=REGION)
    try:
        resp = client.list_registry_records(registryId=REGISTRY_ID, maxResults=50)
        detailed = []
        for r in resp.get("registryRecords", []):
            record_id = r.get("recordId", "")
            try:
                detail = client.get_registry_record(registryId=REGISTRY_ID, recordId=record_id)
                detailed.append({
                    "record_id": record_id, "name": detail.get("name", ""), "description": detail.get("description", ""),
                    "descriptor_type": detail.get("descriptorType", ""), "status": detail.get("status", ""),
                    "version": detail.get("recordVersion", ""), "descriptors": detail.get("descriptors", {}),
                    "created_at": str(detail.get("createdAt", "")),
                })
            except Exception:
                detailed.append({
                    "record_id": record_id, "name": r.get("name", ""), "description": r.get("description", ""),
                    "descriptor_type": r.get("descriptorType", ""), "status": r.get("status", ""),
                    "version": r.get("recordVersion", ""), "created_at": str(r.get("createdAt", "")),
                })
        return _sanitize(detailed)
    except Exception as e:
        return _sanitize([{"error": str(e)}])


@app.get("/api/registry/search")
def search_registry(query: str = Query(...)):
    """Semantic search across AWS Agent Registry records."""
    if not REGISTRY_ID:
        return []
    registry_arn = f"arn:aws:bedrock-agentcore:{REGION}:{ACCOUNT_ID}:registry/{REGISTRY_ID}"
    client = boto3.client("bedrock-agentcore", region_name=REGION)
    try:
        resp = client.search_registry_records(registryIds=[registry_arn], searchQuery=query, maxResults=10)
        return _sanitize([{
            "record_id": r.get("recordId", ""), "name": r.get("name", ""), "description": r.get("description", ""),
            "descriptor_type": r.get("descriptorType", ""), "status": r.get("status", ""),
            "version": r.get("recordVersion", r.get("version", "")), "descriptors": r.get("descriptors", {}),
        } for r in resp.get("registryRecords", [])])
    except Exception as e:
        return _sanitize([{"error": str(e)}])


# ---------------------------------------------------------------------------
# Prompt management (optional — needs Langfuse keys via env / Secrets Manager)
# ---------------------------------------------------------------------------

LANGFUSE_PUBLIC_KEY = os.environ.get("LANGFUSE_PUBLIC_KEY", "")
LANGFUSE_SECRET_KEY = os.environ.get("LANGFUSE_SECRET_KEY", "")
LANGFUSE_HOST_URL = os.environ.get("LANGFUSE_URL", "")
LANGFUSE_SECRET_ARN = os.environ.get("LANGFUSE_SECRET_ARN", "")

# When keys aren't supplied directly, load them from Secrets Manager. The CDK
# observability stack stores the Langfuse headless-init keys there, so the API
# picks them up automatically with no hardcoded secrets.
if (not LANGFUSE_PUBLIC_KEY or not LANGFUSE_SECRET_KEY) and LANGFUSE_SECRET_ARN:
    try:
        import json as _json
        import boto3 as _boto3
        _sv = _json.loads(
            _boto3.client("secretsmanager").get_secret_value(SecretId=LANGFUSE_SECRET_ARN)["SecretString"]
        )
        LANGFUSE_PUBLIC_KEY = LANGFUSE_PUBLIC_KEY or _sv.get("publicKey", "")
        LANGFUSE_SECRET_KEY = LANGFUSE_SECRET_KEY or _sv.get("secretKey", "")
    except Exception:
        pass

_langfuse = None
if LANGFUSE_PUBLIC_KEY and LANGFUSE_SECRET_KEY and LANGFUSE_HOST_URL:
    try:
        from langfuse import Langfuse
        _langfuse = Langfuse(public_key=LANGFUSE_PUBLIC_KEY, secret_key=LANGFUSE_SECRET_KEY, host=LANGFUSE_HOST_URL)
    except Exception:
        _langfuse = None


@app.get("/api/prompts")
def list_prompts():
    """List all prompts with all their versions."""
    if not _langfuse:
        raise HTTPException(status_code=503, detail="Langfuse not configured")
    try:
        import requests
        resp = requests.get(f"{LANGFUSE_HOST_URL}/api/public/v2/prompts", auth=(LANGFUSE_PUBLIC_KEY, LANGFUSE_SECRET_KEY), timeout=10)
        if resp.status_code != 200:
            raise HTTPException(status_code=resp.status_code, detail=resp.text)
        return _sanitize(resp.json())
    except HTTPException:
        raise
    except Exception as e:
        raise HTTPException(status_code=500, detail=str(e))


@app.get("/api/prompts/{name}")
def get_prompt_detail(name: str, version: int = Query(None), label: str = Query(None)):
    """Get a specific prompt by name."""
    if not _langfuse:
        raise HTTPException(status_code=503, detail="Langfuse not configured")
    try:
        import requests
        params = {}
        if version is not None:
            params["version"] = version
        if label:
            params["label"] = label
        resp = requests.get(f"{LANGFUSE_HOST_URL}/api/public/v2/prompts/{name}", params=params, auth=(LANGFUSE_PUBLIC_KEY, LANGFUSE_SECRET_KEY), timeout=10)
        if resp.status_code == 404:
            raise HTTPException(status_code=404, detail=f"Prompt '{name}' not found")
        if resp.status_code != 200:
            raise HTTPException(status_code=resp.status_code, detail=resp.text)
        return _sanitize(resp.json())
    except HTTPException:
        raise
    except Exception as e:
        raise HTTPException(status_code=500, detail=str(e))


@app.post("/api/prompts")
def create_prompt_version(body: dict):
    """Create a new prompt version."""
    if not _langfuse:
        raise HTTPException(status_code=503, detail="Langfuse not configured")
    name, prompt = body.get("name"), body.get("prompt")
    if not name or not prompt:
        raise HTTPException(status_code=400, detail="name and prompt are required")
    try:
        result = _langfuse.create_prompt(name=name, prompt=prompt, config=body.get("config", {}), labels=body.get("labels", []), type=body.get("type", "text"))
        _langfuse.flush()
        return {"name": result.name, "version": result.version, "labels": getattr(result, "labels", []), "config": getattr(result, "config", {})}
    except Exception as e:
        raise HTTPException(status_code=500, detail=str(e))


# ---------------------------------------------------------------------------
# Health
# ---------------------------------------------------------------------------

@app.get("/api/health")
def health():
    return {"status": "healthy", "timestamp": datetime.utcnow().isoformat()}


# --- Lambda handler ---------------------------------------------------------
# This function serves two kinds of event:
#   1. HTTP requests from API Gateway  -> handled by FastAPI via Mangum
#   2. Its own asynchronous self-invocation to run an evaluation pipeline in the
#      background, tagged with "_pipeline_worker"
# Dispatch on the marker before handing anything to Mangum, which would not
# recognise a bare invocation payload.
_http_handler = Mangum(app, lifespan="off")


def handler(event, context):
    if isinstance(event, dict) and event.get("_pipeline_worker"):
        return _run_pipeline_worker(event)
    return _http_handler(event, context)
