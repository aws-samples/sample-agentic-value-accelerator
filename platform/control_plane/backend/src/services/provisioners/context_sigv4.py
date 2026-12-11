"""SigV4-signed HTTP client for the AWS Context private-preview service.

Context has no public boto3 service model — the preview is called from the
console and from internal tooling via REST at ``https://context.<region>.api.aws``,
SigV4-signed with service name ``context``. This helper packages the three
verbs the provisioner and routes need (GET / POST / DELETE), using
``botocore.auth.SigV4Auth`` for the signature and ``requests`` as the HTTP
transport.

Keep the surface tight: no retries beyond requests' defaults, no streaming,
no JSON schema validation — callers interpret the response.
"""
from __future__ import annotations

import json
import logging
from typing import Any

import boto3
import requests
from botocore.auth import SigV4Auth
from botocore.awsrequest import AWSRequest

from core.config import settings

logger = logging.getLogger(__name__)

SERVICE_NAME = "context"
MCP_SERVICE_NAME = "context-mcp"


class ContextApiError(RuntimeError):
    """Raised with the service's error payload when a Context call fails."""

    def __init__(self, method: str, path: str, status: int, body: str):
        super().__init__(f"{method} {path} -> {status}: {body[:400]}")
        self.method = method
        self.path = path
        self.status = status
        self.body = body


class ContextSigV4Client:
    """Thin SigV4-signed HTTP client for ``context.<region>.api.aws``.

    Reuses the boto3 session the rest of the backend uses, so credentials
    come from the ECS task role automatically (no shell exports needed).
    """

    def __init__(self, region: str | None = None, timeout: int = 30):
        self.region = region or settings.AWS_REGION
        self.timeout = timeout
        self.endpoint = f"https://context.{self.region}.api.aws"
        # Ambient boto3 Session picks up ECS task role creds exactly like
        # boto3.client(...) does elsewhere in the backend.
        self._session = boto3.Session(region_name=self.region)

    # ------------------------------------------------------------ signing

    def _sign_and_send(self, method: str, path: str, body: dict | None = None) -> Any:
        url = f"{self.endpoint}{path}"
        payload = json.dumps(body) if body is not None else ""
        headers = {"Content-Type": "application/json"} if body is not None else {}
        req = AWSRequest(method=method, url=url, data=payload, headers=headers)
        creds = self._session.get_credentials()
        if creds is None:
            raise RuntimeError("No AWS credentials available for Context SigV4 call")
        SigV4Auth(creds.get_frozen_credentials(), SERVICE_NAME, self.region).add_auth(req)
        prepared = requests.Request(
            method=method, url=url, data=payload, headers=dict(req.headers.items())
        ).prepare()
        with requests.Session() as http:
            resp = http.send(prepared, timeout=self.timeout)
        if resp.status_code >= 400:
            # 404 on a describe or list is often a "not found" rather than an
            # outage — let the caller decide how to handle it by inspecting the
            # exception's status.
            raise ContextApiError(method, path, resp.status_code, resp.text or "")
        if not resp.text:
            return {}
        try:
            return resp.json()
        except ValueError:
            return {"_raw": resp.text}

    # ------------------------------------------------------------ verbs

    def get(self, path: str) -> Any:
        return self._sign_and_send("GET", path)

    def post(self, path: str, body: dict) -> Any:
        return self._sign_and_send("POST", path, body=body)

    def delete(self, path: str) -> Any:
        return self._sign_and_send("DELETE", path)


class ContextMcpClient:
    """Minimal MCP client against ``context-mcp.<region>.api.aws/mcp``.

    AWS Context exposes SearchContextGraph / TraverseContextGraph /
    AgenticRetrieve / CreateChangeSet as MCP tools, not REST endpoints.
    The transport is JSON-RPC 2.0 over HTTPS, SigV4-signed with service
    name ``context-mcp``. This client handles the initialize handshake
    and the ``tools/call`` round-trip; session continuity (if the server
    requires it) is kept via the ``Mcp-Session-Id`` header.
    """

    PROTOCOL_VERSION = "2025-06-18"

    def __init__(self, region: str | None = None, timeout: int = 60):
        self.region = region or settings.AWS_REGION
        self.timeout = timeout
        self.endpoint = f"https://context-mcp.{self.region}.api.aws/mcp"
        self._session = boto3.Session(region_name=self.region)
        self._req_id = 0
        self._mcp_session_id: str | None = None

    # ------------------------------------------------------------ signing

    def _post_signed(self, body: dict, extra_headers: dict | None = None) -> requests.Response:
        payload = json.dumps(body)
        headers: dict[str, str] = {
            "Content-Type": "application/json",
            # Streamable HTTP transport requires BOTH application/json and
            # text/event-stream — servers may upgrade to SSE on their side.
            "Accept": "application/json, text/event-stream",
        }
        if extra_headers:
            headers.update(extra_headers)
        if self._mcp_session_id:
            headers["Mcp-Session-Id"] = self._mcp_session_id
        req = AWSRequest(method="POST", url=self.endpoint, data=payload, headers=headers)
        creds = self._session.get_credentials()
        if creds is None:
            raise RuntimeError("No AWS credentials available for MCP SigV4 call")
        SigV4Auth(creds.get_frozen_credentials(), MCP_SERVICE_NAME, self.region).add_auth(req)
        prepared = requests.Request(
            method="POST", url=self.endpoint, data=payload, headers=dict(req.headers.items())
        ).prepare()
        with requests.Session() as http:
            return http.send(prepared, timeout=self.timeout)

    def _next_id(self) -> int:
        self._req_id += 1
        return self._req_id

    def _parse(self, resp: requests.Response) -> dict:
        """JSON-RPC response reader that also handles SSE-wrapped payloads."""
        if resp.status_code >= 400:
            raise ContextApiError("POST", "/mcp", resp.status_code, resp.text or "")
        # Streamable HTTP servers may send SSE even for a single response —
        # the useful payload sits on a ``data:`` line.
        ctype = (resp.headers.get("Content-Type") or "").lower()
        sid = resp.headers.get("Mcp-Session-Id")
        if sid:
            self._mcp_session_id = sid
        if "text/event-stream" in ctype:
            for line in (resp.text or "").splitlines():
                if line.startswith("data:"):
                    try:
                        return json.loads(line[5:].strip())
                    except ValueError:
                        continue
            raise ContextApiError("POST", "/mcp", 502, "SSE response had no data frame")
        try:
            return resp.json()
        except ValueError:
            raise ContextApiError("POST", "/mcp", 502, (resp.text or "")[:400])

    # ------------------------------------------------------------ MCP ops

    def _ensure_initialized(self) -> None:
        if self._mcp_session_id is not None:
            return
        body = {
            "jsonrpc": "2.0",
            "id": self._next_id(),
            "method": "initialize",
            "params": {
                "protocolVersion": self.PROTOCOL_VERSION,
                "capabilities": {"tools": {}},
                "clientInfo": {"name": "ava-context-proxy", "version": "1.0"},
            },
        }
        self._parse(self._post_signed(body))
        # ``notifications/initialized`` tells the server we're ready to issue
        # tool calls on this session. Many MCP implementations require it.
        self._post_signed({
            "jsonrpc": "2.0",
            "method": "notifications/initialized",
            "params": {},
        })

    def call_tool(self, name: str, arguments: dict) -> dict:
        """Call a tool by name. Returns the raw JSON-RPC result."""
        self._ensure_initialized()
        body = {
            "jsonrpc": "2.0",
            "id": self._next_id(),
            "method": "tools/call",
            "params": {"name": name, "arguments": arguments},
        }
        resp = self._parse(self._post_signed(body))
        if "error" in resp:
            err = resp["error"]
            raise ContextApiError(
                "POST", "/mcp",
                int(err.get("code", 500)) if isinstance(err.get("code"), int) else 500,
                str(err.get("message", err))[:400],
            )
        return resp.get("result", resp)

    def list_tools(self) -> dict:
        """Introspect the MCP server's tool catalog.

        Post-GA (2026-12), tools/list is paginated via ``nextCursor`` and the
        first page returns only a subset — e.g. four tools out of eighteen on
        us-east-1 — none of which are the Search/Traverse tools the Interact
        tab uses. Without following the cursor, the name-remap in the
        ``/invoke`` route can't resolve ``SearchAgentContext`` and the server
        rejects the UI-supplied label as ``Unknown tool``.
        """
        self._ensure_initialized()
        tools: list[dict] = []
        cursor: str | None = None
        while True:
            params: dict = {}
            if cursor:
                params["cursor"] = cursor
            body = {
                "jsonrpc": "2.0",
                "id": self._next_id(),
                "method": "tools/list",
                "params": params,
            }
            result = self._parse(self._post_signed(body)).get("result", {}) or {}
            tools.extend(result.get("tools", []) or [])
            cursor = result.get("nextCursor")
            if not cursor:
                break
        return {"tools": tools}
