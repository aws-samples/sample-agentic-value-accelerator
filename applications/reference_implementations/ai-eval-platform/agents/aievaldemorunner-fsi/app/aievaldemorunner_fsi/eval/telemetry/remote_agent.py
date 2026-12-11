# Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
# SPDX-License-Identifier: MIT-0
"""Invoke a deployed agent and correlate its telemetry with the invocation.

The evaluator generates the trace id, hands it to the agent as a W3C traceparent,
and later reads that exact trace back out of the telemetry backend. Generating it
on this side rather than trusting the agent to return one matters for two reasons:
the evaluator can find the trace even if the agent's response is malformed or the
call times out, and the agent cannot influence which trace it is judged on.

This module deliberately knows nothing about *what* the agent is. Any AgentCore
runtime that accepts a prompt works; nothing here is specific to the agent that
ships with this sample.
"""

from __future__ import annotations

import json
import secrets
import uuid
from dataclasses import dataclass
from typing import Any


def new_traceparent() -> tuple[str, str]:
    """Return (traceparent header value, trace id as 32 lowercase hex chars).

    The hex trace id is what the telemetry backend keys the trace on, so it is the
    handle used to read the trace back. `sampled` is set, because an unsampled
    trace would produce no spans and therefore no trajectory.
    """
    trace_id = secrets.randbits(128)
    span_id = secrets.randbits(64)
    return f"00-{trace_id:032x}-{span_id:016x}-01", f"{trace_id:032x}"


def new_session_id() -> str:
    """AgentCore requires a runtime session id of at least 33 characters."""
    return f"eval-{uuid.uuid4().hex}"


@dataclass
class RemoteAgentResult:
    """What the agent returned. Notably NOT where the trajectory comes from."""

    text: str
    trace_id_reported: str | None
    telemetry: dict
    raw: str

    @property
    def telemetry_error(self) -> str | None:
        return (self.telemetry or {}).get("error")

    @property
    def telemetry_exported(self) -> bool:
        return bool((self.telemetry or {}).get("exported"))


class RemoteAgentInvoker:
    """Calls a deployed AgentCore runtime."""

    def __init__(self, region: str, client: Any | None = None) -> None:
        self.region = region
        self._client = client

    @property
    def client(self):
        if self._client is None:
            import boto3

            self._client = boto3.client("bedrock-agentcore", region_name=self.region)
        return self._client

    def invoke(
        self,
        agent_arn: str,
        prompt: str,
        *,
        model_id: str,
        traceparent: str,
        session_id: str | None = None,
        extra_payload: dict | None = None,
    ) -> RemoteAgentResult:
        """Invoke the agent, passing the traceparent so its spans join our trace."""
        payload = {
            "prompt": prompt,
            "model": model_id,
            "traceparent": traceparent,
        }
        if extra_payload:
            payload.update(extra_payload)

        resp = self.client.invoke_agent_runtime(
            agentRuntimeArn=agent_arn,
            runtimeSessionId=session_id or new_session_id(),
            payload=json.dumps(payload).encode(),
        )
        body = resp.get("response", "")
        raw = body.read().decode("utf-8") if hasattr(body, "read") else (str(body) if body else "")
        return _parse_response(raw)


def _parse_response(raw: str) -> RemoteAgentResult:
    """Pull the answer out of the response, tolerating several shapes.

    An agent may return bare text, a JSON object, or newline-delimited JSON chunks
    from a streaming entrypoint. Only the final answer is taken from here; the
    trajectory is never read from the response.
    """
    text = raw.strip()
    trace_id = None
    telemetry: dict = {}

    if not text:
        return RemoteAgentResult(text="", trace_id_reported=None, telemetry={}, raw=raw)

    # Prefer the last parseable JSON object; a streaming entrypoint yields several.
    for line in reversed([ln for ln in text.split("\n") if ln.strip()]):
        try:
            obj = json.loads(line)
        except (ValueError, TypeError):
            continue
        if isinstance(obj, dict):
            text = str(obj.get("response") or obj.get("output") or obj.get("text") or text)
            trace_id = obj.get("trace_id") or None
            telemetry = obj.get("telemetry") or {}
            break

    return RemoteAgentResult(
        text=text, trace_id_reported=trace_id, telemetry=telemetry, raw=raw
    )
