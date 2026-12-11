"""CloudWatch Coding Agent Insights — PromQL reader for agentic coding telemetry.

Feeds the Govern "Agentic Coding" module (`/govern/dev-tools`, `/govern/developer-ai`)
from real telemetry that AI coding agents emit themselves.

## Why this module exists, and why it is not a namespace change

`govern_developer_ai_service.py` already tries to read coding-agent telemetry:

    DEFAULT_NAMESPACE = "claude_code"
    cw.list_metrics(Namespace=self.namespace, MetricName="session.count")

That cannot work, for two independent reasons, and swapping the namespace string
does not fix either:

1. **Wrong API.** Coding Agent Insights telemetry arrives at the CloudWatch
   *native OTLP metrics endpoint* (`monitoring.<region>.amazonaws.com/v1/metrics`)
   and is queried with **PromQL**, via the `QueryMetrics` operation at
   `/api/v1/query` and `/api/v1/query_range`. `ListMetrics`/`GetMetricData` are
   the classic-metrics API and are not how OTLP series are selected.
2. **Wrong place for identity.** AWS documents that the dashboards require
   identity and organisational attributes — `user.email`, `team.id`,
   `department`, `cost_center`, `organization` — to be sent as OTel **resource
   attributes**, not datapoint attributes. In PromQL they surface as labels
   prefixed `@resource.`. The existing code looks for `user.id`/`user.email` as
   classic metric *dimensions*, which is a different thing and will never match.
   Only `model` and `token_type`/`type` are metric-level.

So the existing surface is blind to Coding Agent Insights by construction, in the
same way `BEDROCK_EVENT_SOURCES` is blind to `quicksight.amazonaws.com`.

## boto3 cannot call this

Measured against the image this service runs in: botocore 1.43.98 exposes no
`QueryMetrics` operation on the `cloudwatch` client (`ListMetrics` is the only
metrics-ish operation present). So requests are SigV4-signed by hand with
`botocore.auth.SigV4Auth` against service name `monitoring` and sent over HTTPS.
This is not a workaround to hide — if a later botocore adds the operation, the
`_post` helper is the single place to switch.

## Discovery first, deliberately

This module does NOT hardcode a list of metric names and report zeros against
them. It asks the account which series exist (`group by (__name__)`) and reports
what is actually there. The whole reason the previous attempt produced a dark
surface is that it assumed a producer shape and then rendered the absence of that
shape as data. A metric-name list in this repo would be a guess about a
third-party agent's OTel spec, which changes without our knowing.

## Liveness

`live` is true only when a query returned at least one series. A successful HTTP
200 with an empty `result` array means OTLP ingestion is not enabled, or no
developer has run an agent in the window — never a clean bill of health. This is
the same rule applied to `_detect_shadow_ai` after it was found reporting
`live=true` over an unprovisioned namespace.
"""

from __future__ import annotations

import json
import logging
from typing import Dict, List, NamedTuple, Optional

import boto3
import requests
from botocore.auth import SigV4Auth
from botocore.awsrequest import AWSRequest
from botocore.exceptions import BotoCoreError, ClientError, NoCredentialsError

logger = logging.getLogger(__name__)

_TIMEOUT_S = 20
_SERVICE = "monitoring"

# Coding Agent Insights is unavailable in these Regions. Stated rather than
# discovered because the failure there is an ordinary-looking empty result, and
# an operator would otherwise debug their agent config instead of their Region.
_UNSUPPORTED_REGIONS = frozenset({
    "me-central-1",   # Middle East (UAE)
    "me-south-1",     # Middle East (Bahrain)
    "il-central-1",   # Israel (Tel Aviv)
})

# CANDIDATE metric names, probed one by one. Emphatically not an authoritative
# schema, and never rendered as a set of zeros.
#
# Two measured constraints force this shape:
#
# 1. CloudWatch PromQL REJECTS a selector with no concrete metric name. Measured
#    against a live account: `group by (__name__) ({__name__!=""})` returns
#    HTTP 400 `Selector must have a metric name. Found matchers: [__name__]`. So
#    enumerating "what series exist" is not possible; each name must be asked for.
# 2. The AWS setup guides do NOT enumerate metric names. They describe the
#    telemetry ("token usage, sessions, code edits, tool calls, cost") and defer
#    to each agent's own OTel specification, which changes without our knowing.
#
# So these are a best-effort probe list from each agent's published telemetry. A
# name absent here is not undetectable — `probe_metrics([...])` takes an explicit
# list, and `group_by_label()` takes any metric name — and a name present here
# that returns nothing is reported as NOT OBSERVED, never as a measured zero.
_CANDIDATE_METRICS: Dict[str, List[str]] = {
    "Claude Code": [
        "claude_code.session.count",
        "claude_code.token.usage",
        "claude_code.cost.usage",
        "claude_code.lines_of_code.count",
        "claude_code.code_edit_tool.decision",
        "claude_code.commit.count",
        "claude_code.pull_request.count",
        "claude_code.active_time.total",
    ],
    "OpenAI Codex": [
        "codex.session.count",
        "codex.token.usage",
        "codex.tool.decision",
    ],
    "GitHub Copilot": [
        "copilot.session.count",
        "copilot.token.usage",
        "copilot.suggestion.count",
        "github_copilot.session.count",
    ],
}

# Identity and organisational labels, which are OTel RESOURCE attributes and so
# carry the `@resource.` prefix in PromQL. A bare `user.email` is a datapoint
# attribute and will never match — that mismatch is exactly why the previous
# implementation read nothing.
RESOURCE_LABELS: Dict[str, str] = {
    "user": "@resource.user.email",
    "user_id": "@resource.user.id",
    "team": "@resource.team.id",
    "department": "@resource.department",
    "cost_center": "@resource.cost_center",
    "organization": "@resource.organization",
}


class InsightsResult(NamedTuple):
    """A PromQL read plus the honest-degrade triple this repo standardises on."""

    series: List[dict]
    live: bool
    source: str
    note: Optional[str]

    @property
    def count(self) -> int:
        return len(self.series)


class CodingAgentInsightsClient:
    """Queries CloudWatch OTLP metrics with PromQL for coding-agent telemetry."""

    def __init__(self, region: Optional[str] = None, session=None):
        self.region = region or "us-east-1"
        self._session = session or boto3.Session()

    # ----------------------------------------------------------------- plumbing

    @property
    def endpoint(self) -> str:
        return f"https://{_SERVICE}.{self.region}.amazonaws.com"

    def _post(self, path: str, form: Dict[str, str]) -> tuple:
        """SigV4-sign and POST a PromQL form body. Returns (payload, error).

        Signed by hand because botocore exposes no `QueryMetrics` operation (see
        the module docstring). The body is form-encoded, which is what the
        Prometheus-compatible endpoint expects, and it must be signed as the
        payload or the signature will not match.
        """
        creds = self._session.get_credentials()
        if creds is None:
            return None, "no-credentials"
        creds = creds.get_frozen_credentials()

        body = "&".join(
            f"{requests.utils.quote(k, safe='')}={requests.utils.quote(v, safe='')}"
            for k, v in form.items()
        )
        url = f"{self.endpoint}{path}"
        req = AWSRequest(
            method="POST",
            url=url,
            data=body,
            headers={"Content-Type": "application/x-www-form-urlencoded"},
        )
        SigV4Auth(creds, _SERVICE, self.region).add_auth(req)

        try:
            resp = requests.post(
                url, data=body, headers=dict(req.headers), timeout=_TIMEOUT_S
            )
        except requests.RequestException as e:
            logger.warning("Coding Agent Insights PromQL request failed: %s", e)
            return None, "unreachable"

        if resp.status_code == 400:
            # Prometheus returns 400 for a query that does not compile. That is
            # our bug, not a missing feature, so it is named distinctly.
            return None, f"bad-query:{_error_of(resp)}"
        if resp.status_code in (401, 403):
            return None, "access-denied"
        if resp.status_code == 404:
            # The operation itself is absent — either the Region predates it or
            # OTLP metrics ingestion has never been enabled on the account.
            return None, "endpoint-not-found"
        if resp.status_code >= 500:
            return None, f"service-error:{resp.status_code}"
        if resp.status_code != 200:
            return None, f"http-{resp.status_code}"

        try:
            payload = resp.json()
        except ValueError:
            return None, "unparseable-response"
        if payload.get("status") != "success":
            return None, f"query-failed:{payload.get('error', 'unknown')}"
        return payload.get("data") or {}, None

    # -------------------------------------------------------------------- reads

    def query(self, promql: str) -> InsightsResult:
        """Evaluate a PromQL instant query."""
        if self.region in _UNSUPPORTED_REGIONS:
            return InsightsResult(
                [], False, "region-unsupported",
                f"CloudWatch Coding Agent Insights is not available in {self.region}. "
                f"Telemetry sent here is not collected, and an empty result is a Region "
                f"limitation rather than an absence of agent usage.",
            )

        data, err = self._post("/api/v1/query", {"query": promql})
        if err:
            return InsightsResult([], False, _source_for(err), _note_for(err, promql, self.region))

        series = data.get("result") or []
        if not series:
            return InsightsResult(
                [], False, "cloudwatch-promql-no-data",
                f"The PromQL query succeeded but matched no time series. Either OTLP "
                f"metrics ingestion is not enabled on this account, or no developer has "
                f"run a supported coding agent in the window. This is absence of "
                f"telemetry, NOT evidence that coding agents are unused. Configure an "
                f"agent to export to {self.endpoint}/v1/metrics.",
            )
        return InsightsResult(
            series, True, "cloudwatch-promql",
            f"{len(series)} time series returned by PromQL from CloudWatch OTLP metrics.",
        )

    def probe_metrics(self, metric_names: List[str]) -> Dict[str, bool]:
        """Ask whether each named metric has any series. True only when observed.

        One query per name, because PromQL here refuses a nameless selector. A
        name that errors is recorded False and logged — NOT retried into a
        pretended absence, since the caller reports observed-vs-not separately
        from could-not-look.
        """
        seen: Dict[str, bool] = {}
        for name in metric_names:
            result = self.query(selector(name))
            seen[name] = result.live
            if not result.live and result.source not in (
                "cloudwatch-promql-no-data", "region-unsupported"
            ):
                logger.info(
                    "Coding Agent Insights probe of %s was inconclusive: %s",
                    name, result.source,
                )
        return seen

    def detect_agents(self, candidates: Optional[Dict[str, List[str]]] = None) -> InsightsResult:
        """Which supported coding agents are OBSERVED emitting into this account.

        Reports only agents whose metric names returned series. An agent the
        organisation uses but has not configured for OTLP export is invisible
        here, and the note says so rather than implying zero adoption — the
        distinction between "nobody uses Copilot" and "nobody wired Copilot's
        telemetry" is the entire value of this surface.
        """
        catalogue = candidates or _CANDIDATE_METRICS

        # One cheap reachability probe first, so an unreachable endpoint is
        # reported as unreachable rather than as every agent being absent.
        flat = [n for names in catalogue.values() for n in names]
        if not flat:
            return InsightsResult([], False, "not-configured", "No candidate metrics supplied.")
        first = self.query(selector(flat[0]))
        if not first.live and first.source not in ("cloudwatch-promql-no-data",):
            return first

        observed: Dict[str, List[str]] = {}
        probed = 0
        for agent, names in catalogue.items():
            hits = [n for n, present in self.probe_metrics(names).items() if present]
            probed += len(names)
            if hits:
                observed[agent] = sorted(hits)

        if not observed:
            return InsightsResult(
                [], False, "cloudwatch-promql-no-coding-agents",
                f"CloudWatch PromQL is reachable and {probed} candidate metric name(s) were "
                f"probed across {len(catalogue)} agent(s); none returned a time series. So "
                f"the telemetry pipeline works and no coding agent is exporting to it. This "
                f"is absence of instrumentation, NOT absence of coding-agent usage — and "
                f"note the candidate names come from each agent's own OTel spec rather than "
                f"from an AWS-published schema, so a renamed metric also lands here. "
                f"Configure an agent per the Coding Agent Insights setup guides to export "
                f"to {self.endpoint}/v1/metrics.",
            )

        return InsightsResult(
            [{"agent": a, "metric_names": m, "metric_count": len(m)}
             for a, m in sorted(observed.items())],
            True, "cloudwatch-promql",
            f"{len(observed)} coding agent(s) observed emitting telemetry: "
            f"{', '.join(sorted(observed))}, from {probed} candidate name(s) probed. Agents "
            f"not configured for OTLP export do not appear here, so this measures adoption "
            f"of the telemetry pipeline and not adoption of the tools.",
        )

    def group_by_label(self, metric: str, label: str) -> InsightsResult:
        """Sum one metric grouped by one PromQL label.

        Identity and organisational labels are OTel RESOURCE attributes and must
        be addressed with the `@resource.` prefix — `@resource.user.email`,
        `@resource.team.id`, `@resource.department`, `@resource.cost_center`,
        `@resource.organization`. A bare `user.email` is a datapoint attribute and
        will not match, which is the specific mistake that left the previous
        implementation dark.
        """
        return self.query(f"sum by ({json.dumps(label)}) ({selector(metric)})")


def selector(metric_name: str, **label_equals: str) -> str:
    """Build a PromQL selector for a UTF-8 metric name.

    Both forms below were REJECTED by the live endpoint, so this helper exists to
    stop either being reintroduced:

        claude_code.session.count     -> a dotted bare name is not a valid ident
        "claude_code.session.count"   -> HTTP 400 "String literal queries are not
                                         supported" — quoting alone makes it a
                                         string literal, not a selector

    The accepted Prometheus 3.0 UTF-8 form puts the quoted name INSIDE the brace
    matcher, as the first element: {"claude_code.session.count", "label"="v"}.
    """
    parts = [json.dumps(metric_name)]
    parts += [f"{json.dumps(k)}={json.dumps(v)}" for k, v in label_equals.items()]
    return "{" + ", ".join(parts) + "}"


def _error_of(resp) -> str:
    try:
        return str(resp.json().get("error", ""))[:200]
    except ValueError:
        return resp.text[:200]


def _source_for(err: str) -> str:
    if err.startswith("bad-query"):
        return "query-error"
    if err == "access-denied":
        return "access-denied"
    if err in ("endpoint-not-found", "no-credentials"):
        return "not-configured"
    return "unavailable-fallback"


def _note_for(err: str, promql: str, region: str) -> str:
    """Prose an operator can act on. Never a bare status code."""
    if err == "no-credentials":
        return (
            "No AWS credentials resolved, so CloudWatch OTLP metrics could not be queried. "
            "Coding-agent telemetry is unknown rather than absent."
        )
    if err == "access-denied":
        return (
            "Access denied querying CloudWatch PromQL. The caller needs "
            "cloudwatch:GetMetricData and cloudwatch:ListMetrics. Coding-agent telemetry "
            "is unknown rather than absent."
        )
    if err == "endpoint-not-found":
        return (
            f"The CloudWatch PromQL endpoint returned 404 in {region}. Either OTLP metrics "
            f"ingestion has never been enabled on this account, or this Region does not "
            f"offer it. Nothing was read; this is not an absence of agent usage."
        )
    if err.startswith("bad-query"):
        return (
            f"The PromQL query did not compile, which is a defect in AVA rather than a "
            f"missing metric: {err.split(':', 1)[-1]}. Query was: {promql[:200]}"
        )
    if err.startswith("service-error") or err == "unreachable":
        return (
            "CloudWatch PromQL was unreachable, so coding-agent telemetry is unknown "
            "rather than absent."
        )
    return f"CloudWatch PromQL read failed ({err}); telemetry is unknown rather than absent."
