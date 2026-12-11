"""
Audit-trail read API for the Secure AgentCore demo.

Reconstructs, purely from CloudWatch Logs, the complete end-to-end trace of
each agent transaction:

    user  ->  agent  ->  tool  (on behalf of user)  ->  API authorization
          ->  decision (allowed / blocked / consent required)  ->  result

This is the server-side proof that full attribution ("who asked to do what,
with which tool, on whose behalf, and was it blocked") survives regardless of
the identity provider — it is captured at the agent + API-authorizer layers.

GET /audit?limit=50
  -> {
       "traces":  [ {traceId, startTime, user{sub,email}, agent, tool, method,
                     onBehalfOf, outcome, blocked, steps:[...]} ... ],
       "events":  [ ...flat rows (back-compat)... ],
       "count": N, "lookbackMinutes": M
     }

Sources:
  * Agent runtime log group  — user -> tool invocation, consent handoff, result
  * Authorizer Lambda log group — allow/deny authorization decisions

Cognito `sub` UUIDs are resolved to emails (best-effort, cached).

Environment:
  AGENT_RUNTIME_LOG_GROUP, AUTHORIZER_LOG_GROUP, COGNITO_USER_POOL_ID,
  ALLOW_ORIGIN, LOOKBACK_MINUTES
"""

import json
import os
import re
import time
import logging

import boto3

logger = logging.getLogger()
logger.setLevel(logging.INFO)

AGENT_LOG_GROUP = os.environ.get("AGENT_RUNTIME_LOG_GROUP", "")
AUTHORIZER_LOG_GROUP = os.environ.get("AUTHORIZER_LOG_GROUP", "")
USER_POOL_ID = os.environ.get("COGNITO_USER_POOL_ID", "")
ALLOW_ORIGIN = os.environ.get("ALLOW_ORIGIN", "*")
LOOKBACK_MINUTES = int(os.environ.get("LOOKBACK_MINUTES", "60"))
AGENT_NAME = os.environ.get("AGENT_NAME", "order-agent")

_logs = boto3.client("logs")
_cognito = boto3.client("cognito-idp")

_email_cache = {}

# Agent log patterns (plain-text INFO/WARNING lines from order_agent.py)
_RE_INVOKE = re.compile(r"(?P<who>\S+) requested to invoke (?P<tool>\S+) tool\.")
_RE_SUCCESS = re.compile(r"(?P<who>\S+) successfully invoked (?P<tool>\S+) tool\.")
_RE_BLOCKED = re.compile(r"(?P<who>\S+) was blocked from invoking (?P<tool>\S+) tool\.")
_RE_OAUTH = re.compile(r"OAuth authentication required for tool: (?P<tool>[^,]+), auth_url=")
_RE_EMAIL_EXTRACT = re.compile(r"User email extracted from token: (?P<who>\S+)")
_RE_TRACE = re.compile(r"trace_id=(?P<trace>[0-9a-f]+)")
# Authorizer patterns
_RE_AUTH_GRANT = re.compile(r"Authorization granted for (?P<who>\S+) to (?P<method>\S+) (?P<res>\S+)")
_RE_AUTH_DENY = re.compile(r"Authorization denied for (?P<who>\S+) to (?P<method>\S+) (?P<res>\S+)")

# tool <-> HTTP method, so we can correlate the authorizer decision with the tool
_TOOL_METHOD = {"getOrders": "GET", "createOrder": "POST", "updateOrder": "PUT"}
_METHOD_TOOL = {v: k for k, v in _TOOL_METHOD.items()}


def _resolve_email(who):
    if not who or who == "unknown-user":
        return who
    if "@" in who:
        return who
    if who in _email_cache:
        return _email_cache[who]
    email = who
    if USER_POOL_ID:
        try:
            resp = _cognito.admin_get_user(UserPoolId=USER_POOL_ID, Username=who)
            for attr in resp.get("UserAttributes", []):
                if attr["Name"] == "email":
                    email = attr["Value"]
                    break
        except Exception as e:
            logger.info("Could not resolve sub %s: %s", who, e)
    _email_cache[who] = email
    return email


def _tool_label(tool):
    return tool.split("___")[-1] if "___" in tool else tool


def _scan(group, start_ms, kind):
    """Return parsed rows from a log group."""
    rows = []
    if not group:
        return rows
    markers = ("requested to invoke", "successfully invoked", "was blocked",
               "OAuth authentication required", "Authorization granted",
               "Authorization denied", "User email extracted from token",
               "AUTHORIZATION_ATTEMPT", "AUTHENTICATION_FAILURE")
    try:
        paginator = _logs.get_paginator("filter_log_events")
        pages = paginator.paginate(
            logGroupName=group, startTime=start_ms,
            PaginationConfig={"MaxItems": 5000, "PageSize": 1000},
        )
        for page in pages:
            for ev in page.get("events", []):
                msg = ev.get("message", "")
                if not any(m in msg for m in markers):
                    continue
                if msg.lstrip().startswith("{"):  # skip OTel JSON duplicate
                    continue
                row = _parse_line(msg, ev.get("timestamp", 0), kind)
                if row:
                    rows.append(row)
    except Exception as e:
        logger.warning("Scan of %s failed: %s", group, e)
    return rows


def _parse_line(msg, ts_ms, kind):
    trace = None
    m = _RE_TRACE.search(msg)
    if m:
        trace = m.group("trace")

    row = None
    if kind == "agent":
        if (m := _RE_INVOKE.search(msg)):
            row = {"action": "tool.invoke", "tool": _tool_label(m.group("tool")),
                   "who": m.group("who"), "decision": "requested"}
        elif (m := _RE_SUCCESS.search(msg)):
            row = {"action": "tool.result", "tool": _tool_label(m.group("tool")),
                   "who": m.group("who"), "decision": "success"}
        elif (m := _RE_BLOCKED.search(msg)):
            row = {"action": "tool.result", "tool": _tool_label(m.group("tool")),
                   "who": m.group("who"), "decision": "blocked"}
        elif (m := _RE_OAUTH.search(msg)):
            row = {"action": "oauth.delegated", "tool": _tool_label(m.group("tool").strip()),
                   "who": None, "decision": "consent_required"}
        elif (m := _RE_EMAIL_EXTRACT.search(msg)):
            row = {"action": "user.identified", "tool": None,
                   "who": m.group("who"), "decision": "authenticated"}
    else:  # authorizer — parse the structured AUTHORIZATION_ATTEMPT JSON (authoritative)
        try:
            # line is: "[LEVEL]\t<ts>\t<reqid>\t{json}" — take the JSON tail.
            brace = msg.find("{")
            if brace >= 0:
                j = json.loads(msg[brace:])
                if j.get("event_type") in ("AUTHORIZATION_ATTEMPT", "AUTHENTICATION_FAILURE"):
                    row = {
                        "action": "api.authorize",
                        "method": j.get("method"),
                        "resource": j.get("resource"),
                        "who": (j.get("user") or {}).get("email"),
                        "decision": (j.get("decision") or "deny").lower(),
                        "reason": j.get("reason"),
                        "requestId": j.get("request_id"),
                    }
        except (ValueError, TypeError):
            pass
        # fall back to the plain "Authorization granted/denied for" text lines
        if not row and (m := _RE_AUTH_GRANT.search(msg)):
            row = {"action": "api.authorize", "method": m.group("method"),
                   "who": m.group("who"), "decision": "allow"}
        elif not row and (m := _RE_AUTH_DENY.search(msg)):
            row = {"action": "api.authorize", "method": m.group("method"),
                   "who": m.group("who"), "decision": "deny"}

    if not row:
        return None
    row["timestamp"] = ts_ms
    row["traceId"] = trace
    row["source"] = kind
    row["raw"] = msg.strip()[:500]  # verbatim log line (truncated) as proof
    return row


def _build_traces(agent_rows, authz_rows):
    """Group agent rows by trace_id into end-to-end transactions, and attach the
    matching API-authorization decision (correlated by user + tool/method +
    time proximity, since the authorizer runs as a separate invocation)."""
    # index authorizer decisions by user sub for correlation
    authz_by_user = {}
    for a in authz_rows:
        authz_by_user.setdefault(a["who"], []).append(a)

    traces = {}
    for r in agent_rows:
        tid = r["traceId"] or f"notrace-{r['timestamp']}"
        t = traces.setdefault(tid, {
            "traceId": r["traceId"], "startTime": r["timestamp"],
            "user": None, "agent": AGENT_NAME, "tool": None, "method": None,
            "steps": [], "outcome": None, "blocked": False,
        })
        t["startTime"] = min(t["startTime"], r["timestamp"])
        if r.get("who") and r["who"] != "unknown-user" and not t["user"]:
            t["user"] = r["who"]
        if r.get("tool") and not t["tool"]:
            t["tool"] = r["tool"]
            t["method"] = _TOOL_METHOD.get(r["tool"])
        t["steps"].append(r)

    out = []
    for tid, t in traces.items():
        who = t["user"]
        email = _resolve_email(who) if who else None
        tool = t["tool"]
        method = t["method"]

        # find the closest authorizer decision for this user near this trace
        authz = None
        if who and who in authz_by_user:
            cands = authz_by_user[who]
            # prefer same method, nearest in time to the trace start
            same_method = [a for a in cands if not method or a.get("method") == method]
            pool = same_method or cands
            authz = min(pool, key=lambda a: abs(a["timestamp"] - t["startTime"]), default=None)

        # determine outcome (from real log decisions only)
        decisions = [s["decision"] for s in t["steps"]]
        if "blocked" in decisions or (authz and authz["decision"] == "deny"):
            outcome, blocked = "blocked", True
        elif "success" in decisions:
            outcome, blocked = "success", False
        elif "consent_required" in decisions:
            outcome, blocked = "consent_required", False
        else:
            outcome, blocked = "pending", False

        # Build the ordered evidence steps. Each step is derived DIRECTLY from a
        # real log line and carries that verbatim line + its source log group +
        # how it is linked (hard trace_id vs correlation). No invented prose.
        steps = sorted(t["steps"], key=lambda s: s["timestamp"])
        evidence = []
        for s in steps:
            evidence.append({
                "timestamp": s["timestamp"],
                "source": "agent-runtime",
                "link": "trace_id" if s.get("traceId") else "none",
                "field_who": _resolve_email(s["who"]) if s.get("who") else None,
                "field_tool": s.get("tool"),
                "field_decision": s["decision"],
                "raw": s.get("raw"),
            })
        if authz:
            evidence.append({
                "timestamp": authz["timestamp"],
                "source": "api-authorizer",
                # honest about the link: no shared id exists, matched by sub+method+time
                "link": "correlated(user+method+time)",
                "field_who": _resolve_email(authz["who"]) if authz.get("who") else None,
                "field_tool": f'{authz.get("method","")} {authz.get("resource","")}'.strip(),
                "field_decision": authz["decision"],
                "field_reason": authz.get("reason"),
                "requestId": authz.get("requestId"),
                "raw": authz.get("raw"),
            })
        evidence.sort(key=lambda e: e["timestamp"])

        out.append({
            "traceId": t["traceId"],
            "startTime": t["startTime"],
            "userSub": who,
            "userEmail": email,
            "agent": AGENT_NAME,
            "tool": tool,
            "method": method,
            "onBehalfOf": email,
            "authorization": authz["decision"] if authz else None,
            "authzReason": authz.get("reason") if authz else None,
            "authzLink": "correlated(user+method+time)" if authz else None,
            "outcome": outcome,
            "blocked": blocked,
            "evidence": evidence,
        })

    out.sort(key=lambda x: x["startTime"], reverse=True)
    return out


def _cors():
    return {
        "Content-Type": "application/json",
        "Access-Control-Allow-Origin": ALLOW_ORIGIN,
        "Access-Control-Allow-Headers": "content-type,authorization",
        "Access-Control-Allow-Methods": "GET,OPTIONS",
    }


def handler(event, context):
    method = (event.get("requestContext", {}).get("http", {}) or {}).get("method") \
        or event.get("httpMethod") or "GET"
    if method == "OPTIONS":
        return {"statusCode": 204, "headers": _cors(), "body": ""}

    qs = event.get("queryStringParameters") or {}
    try:
        limit = min(int(qs.get("limit", "40")), 200)
    except (TypeError, ValueError):
        limit = 40

    start_ms = int((time.time() - LOOKBACK_MINUTES * 60) * 1000)

    agent_rows = _scan(AGENT_LOG_GROUP, start_ms, "agent")
    authz_rows = _scan(AUTHORIZER_LOG_GROUP, start_ms, "authorizer")

    traces = _build_traces(agent_rows, authz_rows)[:limit]

    # flat events kept for back-compat / debugging
    flat = []
    for r in agent_rows + authz_rows:
        flat.append({
            "timestamp": r["timestamp"],
            "userEmail": _resolve_email(r["who"]) if r.get("who") else None,
            "tool": r.get("tool") or r.get("method"),
            "decision": r["decision"],
            "traceId": r["traceId"],
            "source": r["source"],
        })
    flat.sort(key=lambda r: r["timestamp"], reverse=True)

    body = {
        "traces": traces,
        "events": flat[:limit],
        "count": len(traces),
        "lookbackMinutes": LOOKBACK_MINUTES,
    }
    return {"statusCode": 200, "headers": _cors(), "body": json.dumps(body)}
