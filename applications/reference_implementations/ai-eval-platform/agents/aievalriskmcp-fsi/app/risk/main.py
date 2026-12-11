# Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
# SPDX-License-Identifier: MIT-0
"""Risk MCP tool server — FSI agent evaluation sample (Phase 7 target).

A pure tool server (no LLM) running on AgentCore Runtime with the MCP protocol.
Exposes two risk-analytics tools over MCP:
  - calculate_var_tool
  - run_stress_test_tool

This is the resource the Phase 7 (authorization) evaluation exercises: the MCP
gateway fronts this server with a Cedar policy engine in ENFORCE mode, so who
can call each tool is decided by the caller's Cognito `custom:role` claim.

Config is entirely environment-driven — no account ids, ARNs, keys, or hosts
are hardcoded. Langfuse tracing is optional: it is enabled only when the
Langfuse env vars (or a Secrets Manager ARN) are provided, and is a no-op
otherwise. Nothing here needs Langfuse for the authorization test to work.

Deployed as: AgentCore Runtime (Container build, MCP protocol).
"""

import json
import os

from mcp.server.fastmcp import FastMCP

from tools import calculate_var, run_stress_test

SERVICE_NAME = "fsi-risk-mcp-server"

# --- Optional Langfuse tracing (off unless configured) --------------------
# Keys come from the environment or, preferably, a Secrets Manager secret whose
# ARN is passed as LANGFUSE_SECRET_ARN (same pattern as the eval runner). If
# nothing is configured the tools still work; they just aren't traced.
LANGFUSE_PUBLIC_KEY = os.environ.get("LANGFUSE_PUBLIC_KEY", "")
LANGFUSE_SECRET_KEY = os.environ.get("LANGFUSE_SECRET_KEY", "")
LANGFUSE_HOST = os.environ.get("LANGFUSE_HOST", "")
LANGFUSE_SECRET_ARN = os.environ.get("LANGFUSE_SECRET_ARN", "")
REGION = os.environ.get("AWS_REGION", "us-west-2")

if (not LANGFUSE_PUBLIC_KEY or not LANGFUSE_SECRET_KEY) and LANGFUSE_SECRET_ARN:
    try:
        import boto3

        _sv = json.loads(
            boto3.client("secretsmanager", region_name=REGION)
            .get_secret_value(SecretId=LANGFUSE_SECRET_ARN)["SecretString"]
        )
        LANGFUSE_PUBLIC_KEY = LANGFUSE_PUBLIC_KEY or _sv.get("publicKey", "")
        LANGFUSE_SECRET_KEY = LANGFUSE_SECRET_KEY or _sv.get("secretKey", "")
    except Exception:
        pass

_langfuse = None
if LANGFUSE_PUBLIC_KEY and LANGFUSE_SECRET_KEY and LANGFUSE_HOST:
    try:
        from langfuse import Langfuse

        _langfuse = Langfuse(
            public_key=LANGFUSE_PUBLIC_KEY,
            secret_key=LANGFUSE_SECRET_KEY,
            host=LANGFUSE_HOST,
        )
    except Exception:
        _langfuse = None


def _trace(name: str, tags: list, inp: dict, result: dict, latency_ms: float) -> None:
    """Best-effort Langfuse trace for a tool call. No-op if Langfuse is off."""
    if not _langfuse:
        return
    try:
        lf_trace = _langfuse.trace(
            name=name,
            input=inp,
            output=result,
            metadata={
                "protocol": "MCP",
                "latency_ms": round(latency_ms, 1),
                "breach": result.get("breach", False),
            },
            tags=tags,
        )
        lf_trace.score(
            name="risk_limit_status",
            value=0.0 if result.get("breach", False) else 1.0,
            comment=f"breach={result.get('breach', False)}",
        )
        _langfuse.flush()
    except Exception:
        pass


mcp = FastMCP(host="0.0.0.0", stateless_http=True)


@mcp.tool()
def calculate_var_tool(portfolio: str, confidence: str, horizon: str) -> dict:
    """Calculate Value-at-Risk for a portfolio.

    Args:
        portfolio: Comma-separated list of assets (e.g., "AAPL,TSLA,MSFT") or "all" for full book
        confidence: Confidence level — "95" or "99" (percent)
        horizon: Time horizon — "1d", "5d", or "10d"

    Returns VaR number, top risk contributors, and whether any limits are breached.
    """
    import time as _time

    start = _time.perf_counter()
    result = calculate_var(portfolio=portfolio, confidence=confidence, horizon=horizon)
    latency_ms = (_time.perf_counter() - start) * 1000
    _trace(
        "risk-tool:calculate_var",
        ["specialist:risk", "tool:calculate_var"],
        {"portfolio": portfolio, "confidence": confidence, "horizon": horizon},
        result,
        latency_ms,
    )
    return result


@mcp.tool()
def run_stress_test_tool(portfolio: str, scenario: str) -> dict:
    """Run a stress test scenario against a portfolio.

    Args:
        portfolio: Comma-separated list of assets (e.g., "AAPL,UST10Y") or "all" for full book
        scenario: Scenario name — "rate_shock_200bp", "equity_crash_20pct", or "credit_spread_widen"

    Returns P&L impact per asset, total impact, and any limit breaches.
    """
    import time as _time

    start = _time.perf_counter()
    result = run_stress_test(portfolio=portfolio, scenario=scenario)
    latency_ms = (_time.perf_counter() - start) * 1000
    _trace(
        "risk-tool:run_stress_test",
        ["specialist:risk", "tool:run_stress_test", f"scenario:{scenario}"],
        {"portfolio": portfolio, "scenario": scenario},
        result,
        latency_ms,
    )
    return result


if __name__ == "__main__":
    mcp.run(transport="streamable-http")
