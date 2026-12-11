"""Govern Guardrails service — real Bedrock Guardrails telemetry, read-through + cached.

Joins two live AWS sources:
  - bedrock:ListGuardrails             → the configured guardrail fleet
  - cloudwatch AWS/Bedrock/Guardrails  → Invocations + InvocationsIntervened,
    per-guardrail (GuardrailArn+GuardrailVersion) and per-policy-type
    (GuardrailPolicyType+Operation=ApplyGuardrail).

Follows the govern_models / govern_evals convention: lazy boto3 clients, honest
live/source/note flags, graceful live=False fallback that never raises, short TTL.

Verified against the account: policy types emitting metrics are ContentPolicy,
TopicPolicy, WordPolicy, SensitiveInformationPolicy, ContextualGroundingPolicy;
the per-policy InvocationsIntervened series carry Operation=ApplyGuardrail.
"""

from __future__ import annotations

import logging
import time
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
from typing import Optional

import boto3
from botocore.exceptions import BotoCoreError, ClientError

from core.security_utils import mask_account_id
from core.ttl_cache import get_or_load
from core import aws_clients
from models.govern_guardrails import (
    GuardrailSummary,
    GuardrailTelemetryResponse,
    PolicyBreakdown,
)
from models.guardrail import (
    ContentFilterConfig,
    ContextualGroundingConfig,
    DeniedTopic,
    FilterStrength,
    FilterType,
    GuardrailStatus,
    GuardrailTemplate,
    PiiAction,
    PiiEntityConfig,
    PiiEntityType,
    SensitiveRegexConfig,
    WordFilterConfig,
)

logger = logging.getLogger(__name__)

#: Why `total_blocked` is null, in the words the surface will show.
#:
#: Published as a NOTE rather than left to the renderer to explain, because three
#: separate consumers read this field and each one invented its own story about the 0 it
#: used to see: TrustStack3Layer said "0 were outright refusals - the rest are masking"
#: (an inference from an absent metric), and ConfigGuardrailsSideBySide labelled
#: INTERVENTIONS as "blocked" and derived "allowed" by subtraction, publishing a 98.3%
#: refusal rate (9,500 of 9,660) on an estate where no refusal was ever measured.
BLOCKED_UNMEASURED_NOTE = (
    "Refusals are NOT MEASURED, not zero: AWS does not publish an InvocationsBlocked "
    "metric in AWS/Bedrock/Guardrails, so the split between refusals and other guardrail "
    "actions cannot be read from CloudWatch. Interventions are measured and are the "
    "figure to use; they count every guardrail action, including PII masking that lets "
    "the request through."
)


def _telemetry_note(total_invocations: int, total_blocked: Optional[int]) -> Optional[str]:
    """The honest-degrade note for a guardrail telemetry response.

    Two independent conditions, and both can hold at once - the previous version reported
    only the first and returned None whenever traffic existed, which is why a null
    `total_blocked` shipped with no explanation at all.
    """
    parts: list[str] = []
    if total_invocations <= 0:
        parts.append("Guardrails configured but no invocations recorded in the window yet.")
    if total_blocked is None:
        parts.append(BLOCKED_UNMEASURED_NOTE)
    return " ".join(parts) if parts else None

_TELEMETRY_TTL = 120  # 2 min
_LIST_TTL = 120  # 2 min — live guardrail config list

# Policy types Bedrock emits under GuardrailPolicyType, with display metadata.
_POLICY_TYPES = {
    "ContentPolicy": ("Content filters", "Hate, violence, insults, sexual, misconduct & prompt-attack"),
    "TopicPolicy": ("Denied topics", "Out-of-scope / prohibited subject matter"),
    "WordPolicy": ("Word filters", "Profanity & blocked terms"),
    "SensitiveInformationPolicy": ("PII / sensitive data", "PII, PHI & PCI detection / redaction"),
    "ContextualGroundingPolicy": ("Contextual grounding", "Hallucination & relevance thresholds"),
}

# Bedrock guardrail status → GuardrailTemplate status. Anything unlisted falls back
# to the matching lowercase enum member when valid, else DRAFT (keeps the model valid).
_BEDROCK_STATUS_MAP = {
    "READY": GuardrailStatus.ACTIVE,
    "CREATING": GuardrailStatus.CREATING,
    "UPDATING": GuardrailStatus.UPDATING,
    "FAILED": GuardrailStatus.FAILED,
}


def _map_guardrail_status(bedrock_status: str | None) -> GuardrailStatus:
    """Map a Bedrock guardrail status to the GuardrailTemplate status enum."""
    s = (bedrock_status or "").upper()
    if s in _BEDROCK_STATUS_MAP:
        return _BEDROCK_STATUS_MAP[s]
    try:
        return GuardrailStatus(s.lower())
    except ValueError:
        return GuardrailStatus.DRAFT


def _safe_filter_strength(value: str | None) -> FilterStrength:
    """Coerce a Bedrock filter strength to the FilterStrength enum (MEDIUM fallback)."""
    try:
        return FilterStrength(value)
    except ValueError:
        return FilterStrength.MEDIUM



@dataclass(frozen=True)
class GuardrailListing:
    """One region's guardrail list, WITH the outcome of the read.

    `read_ok=False` means `ListGuardrails` did not answer, so `templates` being empty is
    the absence of a measurement rather than an empty estate. `dropped` counts guardrails
    that exist in the list but whose per-guardrail `GetGuardrail` failed — each one makes
    `len(templates)` a floor, and each used to vanish with only a log line behind it.
    """

    templates: list[GuardrailTemplate]
    read_ok: bool
    dropped: int
    read_error_code: Optional[str]


class GovernGuardrailsService:
    def __init__(self, region: str = "us-east-1"):
        self.region = region
        self._bedrock = None
        self._cw = None

    def _bedrock_client(self):
        if self._bedrock is None:
            self._bedrock = aws_clients.client("bedrock", self.region)
        return self._bedrock

    def _cw_client(self):
        if self._cw is None:
            self._cw = aws_clients.client("cloudwatch", self.region)
        return self._cw

    def get_telemetry(self, days: int = 30) -> GuardrailTelemetryResponse:
        """Cached wrapper around the live guardrail-telemetry fetch (2 min TTL)."""
        result, cached_at = get_or_load(
            f"guardrails:telemetry:{self.region}:{days}", _TELEMETRY_TTL,
            lambda: self._fetch_telemetry(days), should_cache=lambda r: r.live,
        )
        if result.live and (time.time() - cached_at) >= 2:
            stamp = f"Cached {int(time.time() - cached_at)}s ago"
            # ttl_cache hands back the object it still holds, so mutating result.note
            # would append a stamp per hit and grow the cached note without bound.
            # model_copy swaps only this top-level scalar, leaving the cache entry intact.
            result = result.model_copy(
                update={"note": f"{result.note} · {stamp}" if result.note else stamp}
            )
        return result

    def _fetch_telemetry(self, days: int = 30) -> GuardrailTelemetryResponse:
        try:
            guardrails, arn_by_id = self._list_guardrails()
            if not guardrails:
                return GuardrailTelemetryResponse(
                    guardrails=[], window_days=days, live=False, source="no-guardrails",
                    note="No Bedrock guardrails configured in this account/region.",
                )

            end = datetime.now(timezone.utc)
            start = end - timedelta(days=days)
            period = 86400 * max(1, days)  # single bucket over the whole window

            # 1) Per-guardrail Invocations + InvocationsIntervened (by ARN+Version).
            per_guardrail = self._per_guardrail_metrics(guardrails, arn_by_id, start, end, period)
            for g in guardrails:
                m = per_guardrail.get(g.guardrail_id) or {}
                # Invocations / InvocationsIntervened ARE emitted by AWS, so an absent
                # value for them genuinely means "this guardrail saw no traffic" and 0 is
                # the right reading. `blocked` is different in kind - see below - and
                # must not be coerced.
                inv = m.get("Invocations") or 0
                intv = m.get("InvocationsIntervened") or 0
                g.invocations = inv
                g.interventions = intv
                g.blocked = m.get("InvocationsBlocked")  # None when unmeasured
                g.has_metrics = (inv > 0 or intv > 0)
                g.intervention_rate_pct = round((intv / inv * 100), 2) if inv > 0 else 0.0

            # 2) Per-policy-type interventions across the account.
            by_policy = self._per_policy_metrics(start, end, period)

            total_inv = sum(g.invocations for g in guardrails)
            total_intv = sum(g.interventions for g in guardrails)
            # None unless AT LEAST ONE guardrail reported a real InvocationsBlocked value.
            # Summing `g.blocked or 0` would rebuild the fabricated zero this fix removes.
            blocked_vals = [g.blocked for g in guardrails if g.blocked is not None]
            total_blocked = sum(blocked_vals) if blocked_vals else None
            with_metrics = sum(1 for g in guardrails if g.has_metrics)
            guardrails.sort(key=lambda g: (g.interventions, g.invocations), reverse=True)

            return GuardrailTelemetryResponse(
                guardrails=guardrails,
                by_policy=by_policy,
                total_guardrails=len(guardrails),
                total_invocations=total_inv,
                total_interventions=total_intv,
                total_blocked=total_blocked,
                intervention_rate_pct=round((total_intv / total_inv * 100), 2) if total_inv > 0 else 0.0,
                guardrails_with_metrics=with_metrics,
                window_days=days,
                live=True,
                source="bedrock-guardrails+cloudwatch",
                note=_telemetry_note(total_inv, total_blocked),
            )
        except (ClientError, BotoCoreError, KeyError, ValueError) as e:
            logger.warning("Guardrail telemetry unavailable, returning fallback: %s", e)
            return GuardrailTelemetryResponse(
                guardrails=[], window_days=days, live=False, source="unavailable-fallback",
                note="Bedrock/CloudWatch unreachable or bedrock:ListGuardrails not granted.",
            )

    def _list_guardrails(self) -> tuple[list[GuardrailSummary], dict[str, str]]:
        """The account's configured guardrails (bedrock:ListGuardrails, paginated).

        Returns the summaries plus an id→ARN map (the ARN is only needed to key the
        CloudWatch GuardrailArn dimension, so it is not surfaced on the model).
        """
        client = self._bedrock_client()
        out: list[GuardrailSummary] = []
        arn_by_id: dict[str, str] = {}
        token = None
        while len(out) < 100:
            kwargs = {"maxResults": 50}
            if token:
                kwargs["nextToken"] = token
            resp = client.list_guardrails(**kwargs)
            for g in resp.get("guardrails", []):
                gid = g.get("id", "")
                ct = g.get("createdAt")
                if g.get("arn"):
                    arn_by_id[gid] = g["arn"]
                out.append(GuardrailSummary(
                    guardrail_id=gid,
                    name=g.get("name", gid),
                    region=self.region,
                    status=g.get("status", ""),
                    version=g.get("version", ""),
                    description=g.get("description"),
                    created_at=ct.isoformat() if hasattr(ct, "isoformat") else (str(ct) if ct else None),
                ))
            token = resp.get("nextToken")
            if not token:
                break
        return out, arn_by_id

    #: CloudWatch metrics fetched per guardrail. Intervened and Blocked are NOT the
    #: same measurement and must not be substituted for one another: an intervention
    #: is any guardrail action, which includes masking PII and letting the request
    #: through, while blocked counts only refusals. Reporting interventions as blocks
    #: overstates refusals by however much PII masking is in use.
    #:
    #: `InvocationsBlocked` IS NOT PUBLISHED BY AWS, measured 2026-11-01 in us-east-1:
    #: `list_metrics(Namespace="AWS/Bedrock/Guardrails")` returns 128 metrics across
    #: exactly four names - InvocationsIntervened (39), TextUnitCount (39),
    #: Invocations (25), InvocationLatency (25). No InvocationsBlocked series exists.
    #:
    #: The query is KEPT rather than deleted, deliberately, for two reasons: AWS may
    #: start emitting it (in which case this begins reporting a real number with no code
    #: change), and `get_metric_data` charges per metric queried whether or not a series
    #: exists, so dropping it saves a trivial amount while losing the forward
    #: compatibility. What was WRONG was never the query - it was coercing its empty
    #: result to 0 and publishing that as a refusal count under live=true.
    _PER_GUARDRAIL_METRICS = ("Invocations", "InvocationsIntervened", "InvocationsBlocked")

    def _per_guardrail_metrics(
        self, guardrails, arn_by_id, start, end, period
    ) -> dict[str, dict[str, Optional[int]]]:
        """Sum of Invocations / InvocationsIntervened / InvocationsBlocked per guardrail id."""
        cw = self._cw_client()
        queries = []
        qid_map: dict[str, tuple[str, str]] = {}  # query id -> (guardrail_id, metric)
        for i, g in enumerate(guardrails):
            arn = arn_by_id.get(g.guardrail_id) or f"arn:aws:bedrock:{self.region}::guardrail/{g.guardrail_id}"
            for j, metric in enumerate(self._PER_GUARDRAIL_METRICS):
                qid = f"g{i}_{j}"
                qid_map[qid] = (g.guardrail_id, metric)
                queries.append({
                    "Id": qid,
                    "MetricStat": {
                        "Metric": {
                            "Namespace": "AWS/Bedrock/Guardrails",
                            "MetricName": metric,
                            "Dimensions": [
                                {"Name": "GuardrailArn", "Value": arn},
                                {"Name": "GuardrailVersion", "Value": g.version or "DRAFT"},
                            ],
                        },
                        "Period": period,
                        "Stat": "Sum",
                    },
                    "ReturnData": True,
                })

        # TRI-STATE, and this is the whole point of the dict being Optional-valued.
        #
        # This used to read `sum(vals) if vals else 0.0`, which collapsed "CloudWatch
        # returned no datapoints for this series" into a MEASURED ZERO. For
        # `InvocationsBlocked` that was not an edge case, it was every single run:
        # measured 2026-11-01 in us-east-1, `AWS/Bedrock/Guardrails` publishes 128
        # metrics across exactly FOUR names - InvocationsIntervened (39), TextUnitCount
        # (39), Invocations (25), InvocationLatency (25). There is no InvocationsBlocked
        # series at all, so `total_blocked` was 0 forever and shipped under live=true.
        #
        # An empty `Values` now yields None and stays None through the aggregation, so a
        # metric AWS does not emit reports as UNMEASURED rather than as a refusal count
        # of zero. See `_PER_GUARDRAIL_METRICS` for why the query is still issued.
        results: dict[str, Optional[float]] = {}
        for k in range(0, len(queries), 450):
            chunk = queries[k:k + 450]
            if not chunk:
                continue
            resp = cw.get_metric_data(MetricDataQueries=chunk, StartTime=start, EndTime=end)
            for r in resp.get("MetricDataResults", []):
                vals = r.get("Values", [])
                results[r["Id"]] = sum(vals) if vals else None

        agg: dict[str, dict[str, Optional[float]]] = {}
        for qid, (gid, metric) in qid_map.items():
            # `.get(qid)` with NO default: a query id absent from the response is also
            # unmeasured, not zero.
            agg.setdefault(gid, {})[metric] = results.get(qid)
        return {
            gid: {
                m: (None if v.get(m) is None else int(v[m]))
                for m in self._PER_GUARDRAIL_METRICS
            }
            for gid, v in agg.items()
        }

    def _per_policy_metrics(self, start, end, period) -> list[PolicyBreakdown]:
        """InvocationsIntervened per GuardrailPolicyType (Operation=ApplyGuardrail)."""
        cw = self._cw_client()
        queries = []
        qid_map: dict[str, str] = {}
        for i, pt in enumerate(_POLICY_TYPES):
            qid = f"p{i}"
            qid_map[qid] = pt
            queries.append({
                "Id": qid,
                "MetricStat": {
                    "Metric": {
                        "Namespace": "AWS/Bedrock/Guardrails",
                        "MetricName": "InvocationsIntervened",
                        "Dimensions": [
                            {"Name": "GuardrailPolicyType", "Value": pt},
                            {"Name": "Operation", "Value": "ApplyGuardrail"},
                        ],
                    },
                    "Period": period,
                    "Stat": "Sum",
                },
                "ReturnData": True,
            })

        resp = cw.get_metric_data(MetricDataQueries=queries, StartTime=start, EndTime=end)
        totals: dict[str, int] = {}
        for r in resp.get("MetricDataResults", []):
            vals = r.get("Values", [])
            totals[qid_map[r["Id"]]] = int(sum(vals)) if vals else 0

        out = [
            PolicyBreakdown(
                policy_type=pt,
                label=_POLICY_TYPES[pt][0],
                dimension=_POLICY_TYPES[pt][1],
                interventions=totals.get(pt, 0),
            )
            for pt in _POLICY_TYPES
        ]
        out.sort(key=lambda p: p.interventions, reverse=True)
        return out

    # --- Live guardrail config list (Secure module's GuardrailTemplate shape) ---

    def get_guardrails_list(self) -> list[GuardrailTemplate]:
        """Live Bedrock guardrails in this region as GuardrailTemplate records (2 min TTL).

        Kept for callers that only want the rows. Prefer `get_guardrails_listing()`,
        which also reports whether the read SUCCEEDED and how many rows it had to drop —
        facts a bare list cannot carry and which this method therefore discards.
        """
        return self.get_guardrails_listing().templates

    def get_guardrails_listing(self) -> GuardrailListing:
        """Guardrails in this region, WITH the outcome of the read (2 min TTL).

        WHY THE OUTCOME IS A RETURN VALUE AND NOT A LOG LINE.
        ----------------------------------------------------
        `_fetch_guardrails_list` caught `ClientError` and returned `[]`, and the route
        served that as a bare JSON array. The Prompt Governance panel then printed
        "read successfully and is empty" for an AccessDenied, a throttle, and an
        unreachable region alike — the exact fail-open shape this module's sibling
        routes exist to avoid (`/telemetry` publishes live/source/note for the same
        estate). Worse, a per-row `GetGuardrail` failure dropped that guardrail with NO
        counter anywhere, so an undercount was indistinguishable from a smaller fleet.

        Cached only when the LIST read succeeded. Previously the predicate was
        `bool(r)` — non-empty — which is subtly different and wrong in one direction:
        a successful read of an estate with genuinely zero guardrails was never cached
        and re-ran every 120s, while this predicate caches the measured zero and still
        refuses to pin a failure.
        """
        result, _cached_at = get_or_load(
            f"guardrails:listing:{self.region}", _LIST_TTL,
            self._fetch_guardrails_listing, should_cache=lambda r: r.read_ok,
        )
        return result

    def _fetch_guardrails_listing(self) -> GuardrailListing:
        try:
            client = self._bedrock_client()
            summaries: list[dict] = []
            token = None
            while len(summaries) < 200:
                kwargs = {"maxResults": 50}
                if token:
                    kwargs["nextToken"] = token
                resp = client.list_guardrails(**kwargs)
                summaries.extend(resp.get("guardrails", []))
                token = resp.get("nextToken")
                if not token:
                    break
        except (ClientError, BotoCoreError) as e:
            code = ""
            if isinstance(e, ClientError):
                code = (e.response.get("Error", {}) or {}).get("Code", "") or ""
            logger.warning("bedrock:ListGuardrails unavailable: %s", e)
            return GuardrailListing(
                templates=[], read_ok=False, dropped=0, read_error_code=code or "ReadFailed",
            )

        templates: list[GuardrailTemplate] = []
        dropped: list[str] = []
        for summary in summaries:
            gid = summary.get("id", "")
            if not gid:
                continue
            try:
                templates.append(self._guardrail_to_template(client, summary))
            except (ClientError, BotoCoreError, ValueError, KeyError) as e:
                # COUNTED, not just logged. Each of these is a guardrail that EXISTS and
                # is missing from the response, which makes the count a floor.
                dropped.append(gid)
                logger.warning("Skipping guardrail %s (get_guardrail failed): %s", gid, e)
        if dropped:
            logger.warning(
                "%s: %d of %d guardrails dropped because GetGuardrail failed (%s); the "
                "returned count is a FLOOR",
                self.region, len(dropped), len(summaries), ", ".join(sorted(dropped)),
            )
        return GuardrailListing(
            templates=templates, read_ok=True, dropped=len(dropped), read_error_code=None,
        )

    def _guardrail_to_template(self, client, summary: dict) -> GuardrailTemplate:
        """Map one Bedrock guardrail (+ its DRAFT config) to a GuardrailTemplate.

        Mirrors the Secure guardrail service's Bedrock→template field mapping so both
        surfaces render identically; account IDs in the ARN are masked.
        """
        gid = summary["id"]
        version = summary.get("version") or "DRAFT"
        detail = client.get_guardrail(guardrailIdentifier=gid, guardrailVersion="DRAFT")

        # Content filters ← contentPolicy.filters (skip types this model doesn't know).
        valid_filter_types = {t.value for t in FilterType}
        content_filters: list[ContentFilterConfig] = []
        for f in (detail.get("contentPolicy") or {}).get("filters", []) or []:
            ftype = f.get("type")
            if ftype not in valid_filter_types:
                continue
            content_filters.append(ContentFilterConfig(
                type=FilterType(ftype),
                input_strength=_safe_filter_strength(f.get("inputStrength")),
                output_strength=_safe_filter_strength(f.get("outputStrength")),
            ))

        # Denied topics ← topicPolicy.topics (DENY).
        denied_topics: list[DeniedTopic] = []
        for t in (detail.get("topicPolicy") or {}).get("topics", []) or []:
            if t.get("type") and t.get("type") != "DENY":
                continue
            denied_topics.append(DeniedTopic(
                name=t.get("name", ""),
                definition=t.get("definition") or "",
                examples=t.get("examples", []) or [],
            ))

        # PII entities + custom regexes ← sensitiveInformationPolicy.
        si = detail.get("sensitiveInformationPolicy") or {}
        pii_entities: list[PiiEntityConfig] = []
        for p in si.get("piiEntities", []) or []:
            try:
                pii_entities.append(PiiEntityConfig(
                    type=PiiEntityType(p.get("type")),
                    action=PiiAction(p.get("action", "ANONYMIZE")),
                ))
            except ValueError:
                continue  # entity type this model doesn't enumerate
        sensitive_regexes: list[SensitiveRegexConfig] = []
        for r in si.get("regexes", []) or []:
            try:
                sensitive_regexes.append(SensitiveRegexConfig(
                    name=r.get("name") or "pattern",
                    pattern=r.get("pattern") or "",
                    description=r.get("description"),
                    action=PiiAction(r.get("action", "BLOCK")),
                ))
            except ValueError:
                continue

        # Word filter ← wordPolicy.
        word_filter = None
        wp = detail.get("wordPolicy") or {}
        managed = wp.get("managedWordLists", []) or []
        words = wp.get("words", []) or []
        if managed or words:
            word_filter = WordFilterConfig(
                enable_profanity=any(m.get("type") == "PROFANITY" for m in managed),
                blocked_words=[w.get("text", "") for w in words if w.get("text")],
            )

        # Contextual grounding ← contextualGroundingPolicy.filters.
        contextual_grounding = None
        cg_filters = (detail.get("contextualGroundingPolicy") or {}).get("filters", []) or []
        if cg_filters:
            thresholds = {c.get("type"): c.get("threshold") for c in cg_filters}
            contextual_grounding = ContextualGroundingConfig(
                enabled=True,
                grounding_threshold=float(thresholds.get("GROUNDING") or 0.0),
                relevance_threshold=float(thresholds.get("RELEVANCE") or 0.0),
            )

        arn = detail.get("guardrailArn") or summary.get("arn")
        return GuardrailTemplate(
            template_id=gid,  # stable, unique key for the frontend
            name=detail.get("name") or summary.get("name") or gid,
            description=detail.get("description"),
            status=_map_guardrail_status(detail.get("status") or summary.get("status")),
            guardrail_id=gid,
            guardrail_arn=mask_account_id(arn),
            guardrail_version=version,
            content_filters=content_filters,
            denied_topics=denied_topics,
            pii_entities=pii_entities,
            sensitive_regexes=sensitive_regexes,
            word_filter=word_filter,
            contextual_grounding=contextual_grounding,
            created_by="bedrock-live",
        )
