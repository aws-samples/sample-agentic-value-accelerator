"""AVA's PII-control posture, measured from CONFIGURATION ONLY.

WHY THIS IS NOT A COMPREHEND SCAN
=================================

The obvious-looking build here was a `comprehend:detect_pii_entities` call over
the Bedrock invocation logs, to put a number on how much PII is really in the
prompt/response traffic. It was assessed and rejected. The reasoning, because the
next person will have the same idea:

1. The native control already exists, is already on, and AVA was not reading it.
   The CloudWatch Logs destination for model invocations carries a data protection
   policy with managed data identifiers and a `Deidentify` operation. That is AWS's
   purpose-built PII detect-and-mask control for log content, it runs inside the
   log service, and it moves nothing. A Comprehend pass would be a second detector
   over the same bytes, answering a question the first one already answers.

2. Measuring it would require creating the exposure. `detect_pii_entities` takes
   TEXT. To call it, AVA would have to read the raw `inputBodyJson`/`outputBodyJson`
   fields out of the customer's log group into this process, hold them in memory,
   and ship them to a third AWS service. Every reader here deliberately declines
   to do that — govern_invocations_service aggregates inside CloudWatch and returns
   only counts, and govern_agentcore_service had `prompt_preview`/`response_preview`
   REMOVED and now emits `content_redacted: True`, guarded by a test that asserts no
   content-shaped key can ever appear. Adding a content reader to measure PII
   protection would make AVA a new place customer PII lives, in order to report
   that customer PII is somewhere it should not be. The cure is the disease.

3. It would answer the wrong question. A scan produces "there is PII in the logs",
   which is a data-exposure finding about the customer's traffic. The question a
   governance surface has to answer is "is PII detection and redaction configured
   and acting" — and that is answerable to the byte from configuration APIs, with
   no access to content whatsoever. This module takes that route.

So: nothing here reads a prompt, a completion, a log event body, or any S3 object.
Only `ListGuardrails`, `GetGuardrail`,
`GetModelInvocationLoggingConfiguration` and `GetDataProtectionPolicy` — four
describe-shaped reads. No field of the response can carry customer content,
because no customer content ever enters the process.

WHAT IT ADDS OVER WHAT WAS ALREADY THERE
========================================

Guardrail PII configuration was not aggregated anywhere. `/govern/guardrails/list`
returns per-guardrail templates and every consumer reduces `pii_entities` to
`length > 0`, so a 31-entity BLOCK guardrail and a 1-entity ANONYMIZE guardrail
produce the same green verdict. `/telemetry` reports CloudWatch
`InvocationsIntervened` for `SensitiveInformationPolicy`, which is an event count:
it is 0 for a perfectly configured guardrail nobody sent PII to AND 0 for a
guardrail with no PII policy, and the response cannot distinguish them.

And the logged-content half closes a real conflation. The existing NR-02 posture
finding tests `bool(policyDocument)` and reports `met`. A data protection policy
carrying only an `Audit` operation detects personal data, emits findings, and
leaves every byte in the log group. Only `Deidentify` masks. This service reports
those as two booleans so `audit_only` is a nameable state rather than a flavour of
"met".

A NOTE ON A STALE CLAIM IN THIS REPO
====================================

Several comments assert there is no CloudWatch data protection policy on the
invocation log groups (govern_agentcore_service, the AgentCore runtime template,
AgentCoreObservability.tsx). Measured live against the governed region on
2026-10-23 that is no longer true — a policy with both `Audit` and `Deidentify`
statements is attached to the invocation log group. The comments are stale rather
than wrong-at-the-time. This module measures the current state on every call
instead of restating any of them, which is the whole point of measuring.
"""

from __future__ import annotations

import json
import logging
import time
from typing import Any, Dict, List, Optional, Tuple

import boto3
import botocore.session
from botocore.config import Config as BotoConfig
from botocore.exceptions import BotoCoreError, ClientError

from core import region_config
from core.security_utils import mask_account_id, mask_arn_in_text
from core.ttl_cache import get_or_load
from core import aws_clients
from models.govern_pii_posture import (
    ContentCaptureState,
    GuardrailPiiCensus,
    GuardrailPiiRow,
    LoggedContentRedactionState,
    PiiControlPostureResponse,
)

logger = logging.getLogger(__name__)

_TTL = 300  # 5 min — configuration posture, not real-time telemetry

#: Explicit cap on the GetGuardrail fan-out. `GetGuardrail` is one call PER
#: guardrail, so this is an N+1 on top of ListGuardrails. The cap and the deadline
#: below are BOTH needed: the cap bounds a large estate, the deadline bounds a slow
#: one, and neither subsumes the other. Guardrails past either bound are reported
#: as UNMEASURED with read_error_code 'cap'/'deadline' — never as "no PII policy".
_MAX_GUARDRAIL_READS = 50
_GUARDRAIL_BUDGET_S = 8.0

#: Pagination bound on ListGuardrails itself, so the list walk cannot run away
#: either. Kept above the read cap so truncation of the LIST is distinguishable
#: from truncation of the per-guardrail READS.
_MAX_GUARDRAILS_LISTED = 200

#: Explicit timeouts. With no `config=`, botocore defaults to 60s connect / 60s
#: read / 5 attempts, which on the per-guardrail fan-out is a ten-minute worst
#: case behind a page load. Same reasoning as agent_registry_client.
_BOTO = BotoConfig(
    connect_timeout=3,
    read_timeout=8,
    retries={"max_attempts": 2, "mode": "standard"},
)

#: Bedrock's own sensitive-information actions. Read as a frozenset only to decide
#: which actions COUNT AS ACTING; unknown actions are still reported verbatim in
#: `action_counts` rather than being silently bucketed.
_ACTING_ACTIONS = frozenset({"BLOCK", "ANONYMIZE"})


def _error_code(exc: BaseException) -> str:
    """AWS error code for `exc`, or the exception class name.

    Masked on the way out: a ClientError message can carry the caller's ARN and
    account id, and this value reaches both the log and the response.
    """
    if isinstance(exc, ClientError):
        code = (exc.response or {}).get("Error", {}).get("Code")
        if code:
            return str(code)
    return type(exc).__name__


def _pii_entity_types_available() -> int:
    """Size of botocore's GuardrailPiiEntityType enum — read, never hardcoded.

    This is the honest denominator for "how many PII entity types are configured":
    the set of values the Bedrock API the process is actually calling will accept.
    Reading it from the loaded service model means it cannot drift from the SDK on
    an SDK bump, which a literal would.

    Deliberately NOT taken from `models.guardrail.PiiEntityType`. That enum holds
    26 members against Bedrock's 31 and is a Pydantic validation surface, not a
    statement about AWS — using it here would publish a denominator smaller than
    the real one and make partial coverage look complete.
    """
    try:
        shape = (
            botocore.session.get_session()
            .get_service_model("bedrock")
            .operation_model("GetGuardrail")
            .output_shape.members["sensitiveInformationPolicy"]
            .members["piiEntities"]
            .member.members["type"]
        )
        return len(shape.enum or [])
    except Exception as exc:  # pragma: no cover - a broken service model is not a posture fact
        logger.info("Could not read GuardrailPiiEntityType enum from the service model: %s", exc)
        return 0


class GovernPiiPostureService:
    """Reads the three PII-control surfaces in the GOVERNED region.

    Region is tier 2 (`region_config.get_governed_regions()`), not the control
    plane: guardrails and invocation-logging config belong to the customer's AI
    estate. Getting this backwards fails SILENTLY — AWS answers the wrong region
    with that region's (smaller, often empty) inventory rather than an error, so a
    misrouted read renders as "no guardrails configure PII protection".
    """

    def __init__(self, region: Optional[str] = None):
        self.region = (region or region_config.get_governed_regions()[0]).strip()
        self._bedrock = None
        self._logs = None

    def _bedrock_client(self):
        if self._bedrock is None:
            self._bedrock = aws_clients.client("bedrock", self.region, config=_BOTO)
        return self._bedrock

    def _logs_client(self):
        if self._logs is None:
            self._logs = aws_clients.client("logs", self.region, config=_BOTO)
        return self._logs

    # ── public ────────────────────────────────────────────────────────────────

    def get_posture(self) -> PiiControlPostureResponse:
        """Cached PII-control posture (5 min TTL); only a live result is cached."""
        result, cached_at = get_or_load(
            f"pii-posture:{self.region}", _TTL, self._fetch_posture,
            should_cache=lambda r: r.live,
        )
        if result.live and (time.time() - cached_at) >= 2:
            stamp = f"Cached {int(time.time() - cached_at)}s ago"
            # ttl_cache returns the object it still holds, so mutating `note` would
            # append a stamp per hit and grow the cached note without bound.
            # model_copy swaps only this top-level scalar.
            result = result.model_copy(
                update={"note": f"{result.note} · {stamp}" if result.note else stamp}
            )
        return result

    # ── surface 1: guardrail PII configuration ────────────────────────────────

    def _list_guardrails(self) -> List[dict]:
        """Every guardrail in the region (paginated, bounded). Raises on failure."""
        client = self._bedrock_client()
        out: List[dict] = []
        token = None
        while len(out) < _MAX_GUARDRAILS_LISTED:
            kwargs: Dict[str, Any] = {"maxResults": 50}
            if token:
                kwargs["nextToken"] = token
            resp = client.list_guardrails(**kwargs)
            out.extend(resp.get("guardrails") or [])
            token = resp.get("nextToken")
            if not token:
                break
        return out

    def _read_one_guardrail(self, summary: dict) -> GuardrailPiiRow:
        """One GetGuardrail → a measured row, or an unmeasured row naming the error.

        Reads the guardrail's OWN version from the summary rather than hardcoding
        "DRAFT". The existing govern_guardrails_service always asks for DRAFT,
        which on a published guardrail reports the draft config instead of the one
        that is actually enforced — a different guardrail wearing the same id.
        """
        gid = summary.get("id") or ""
        version = summary.get("version") or "DRAFT"
        base = {"guardrail_id": gid, "name": summary.get("name") or gid, "version": version}
        try:
            detail = self._bedrock_client().get_guardrail(
                guardrailIdentifier=gid, guardrailVersion=version
            )
        except (ClientError, BotoCoreError) as exc:
            # Counted, not collapsed into "not configured". A denial on GetGuardrail
            # is the single most likely way this surface degrades, and reporting it
            # as an absent PII policy would invent a finding out of a permission gap.
            logger.info(
                "bedrock:GetGuardrail failed for %s: %s",
                gid, mask_account_id(mask_arn_in_text(str(exc))),
            )
            return GuardrailPiiRow(measured=False, read_error_code=_error_code(exc), **base)

        sip = detail.get("sensitiveInformationPolicy") or {}
        entities = sip.get("piiEntities") or []
        regexes = sip.get("regexes") or []

        action_counts: Dict[str, int] = {}
        disabled_both = 0
        for item in list(entities) + list(regexes):
            action = str(item.get("action") or "UNSPECIFIED")
            action_counts[action] = action_counts.get(action, 0) + 1
            # `inputEnabled`/`outputEnabled` are optional and default to on when
            # absent, so only an explicit False counts as switched off. Treating
            # None as False would report every pre-feature guardrail as inert.
            if item.get("inputEnabled") is False and item.get("outputEnabled") is False:
                disabled_both += 1

        total_items = len(entities) + len(regexes)
        acting = sum(n for a, n in action_counts.items() if a in _ACTING_ACTIONS)
        has_policy = bool(sip) and total_items > 0
        inert = has_policy and (acting == 0 or disabled_both == total_items)

        return GuardrailPiiRow(
            measured=True,
            has_sensitive_information_policy=has_policy,
            pii_entity_count=len(entities),
            # Entity types are Bedrock's own enum constants, not customer data.
            pii_entity_types=sorted({str(e.get("type")) for e in entities if e.get("type")}),
            # Regex NAMES and PATTERNS are deliberately NOT surfaced. A custom
            # regex in an FSI guardrail is routinely written to match a specific
            # internal identifier format, so the pattern itself is sensitive
            # configuration. The count is the governance fact; the pattern is not.
            regex_count=len(regexes),
            action_counts=action_counts,
            disabled_both_directions=disabled_both,
            inert=inert,
            **base,
        )

    def _guardrail_surface(self) -> Tuple[List[GuardrailPiiRow], Optional[GuardrailPiiCensus], bool, List[str]]:
        """(rows, census, measured_anything, notes) for the guardrail surface."""
        notes: List[str] = []
        try:
            summaries = self._list_guardrails()
        except (ClientError, BotoCoreError) as exc:
            logger.info(
                "bedrock:ListGuardrails failed in %s: %s",
                self.region, mask_account_id(mask_arn_in_text(str(exc))),
            )
            return [], None, False, [f"Guardrail inventory unreadable ({_error_code(exc)})."]

        rows: List[GuardrailPiiRow] = []
        deadline = time.monotonic() + _GUARDRAIL_BUDGET_S
        reads = 0
        capped = deadlined = 0

        for summary in summaries:
            gid = summary.get("id") or ""
            base = {
                "guardrail_id": gid,
                "name": summary.get("name") or gid,
                "version": summary.get("version") or "DRAFT",
            }
            if reads >= _MAX_GUARDRAIL_READS:
                capped += 1
                rows.append(GuardrailPiiRow(measured=False, read_error_code="cap", **base))
                continue
            if time.monotonic() >= deadline:
                deadlined += 1
                rows.append(GuardrailPiiRow(measured=False, read_error_code="deadline", **base))
                continue
            reads += 1
            rows.append(self._read_one_guardrail(summary))

        measured_rows = [r for r in rows if r.measured]
        failures = sum(1 for r in rows if not r.measured and r.read_error_code not in ("cap", "deadline"))

        # The bounds are disclosed ONLY when they actually bit. A note that always
        # mentions a cap trains the reader to ignore it.
        if capped:
            notes.append(
                f"{capped} guardrail(s) beyond the {_MAX_GUARDRAIL_READS}-read cap were not "
                "inspected and are counted as unmeasured."
            )
        if deadlined:
            notes.append(
                f"{deadlined} guardrail(s) were not inspected: the "
                f"{_GUARDRAIL_BUDGET_S:.0f}s GetGuardrail budget was exhausted."
            )
        if failures:
            notes.append(f"{failures} guardrail config read(s) failed and are counted as unmeasured.")
        if len(summaries) >= _MAX_GUARDRAILS_LISTED:
            notes.append(f"Guardrail list truncated at {_MAX_GUARDRAILS_LISTED}.")

        if not measured_rows:
            # No census. A census of zeros reads as "no guardrail configures PII
            # protection", which is the opposite of what a total denial means.
            if summaries:
                notes.append(
                    f"No guardrail configuration could be read ({len(summaries)} guardrail(s) "
                    "exist), so no PII-configuration coverage is published."
                )
            return rows, None, False, notes

        with_policy = [r for r in measured_rows if r.has_sensitive_information_policy]
        block_only = anon_only = mixed = none_only = 0
        for r in with_policy:
            actions = {a for a, n in (r.action_counts or {}).items() if n}
            has_block = "BLOCK" in actions
            has_anon = "ANONYMIZE" in actions
            if has_block and has_anon:
                mixed += 1
            elif has_block:
                block_only += 1
            elif has_anon:
                anon_only += 1
            else:
                none_only += 1

        types: set[str] = set()
        for r in measured_rows:
            types.update(r.pii_entity_types or [])

        census = GuardrailPiiCensus(
            total=len(rows),
            measured=len(measured_rows),
            unmeasured=len(rows) - len(measured_rows),
            with_pii_policy=len(with_policy),
            without_pii_policy=len(measured_rows) - len(with_policy),
            action_block_only=block_only,
            action_anonymize_only=anon_only,
            action_mixed=mixed,
            action_none_only=none_only,
            inert_count=sum(1 for r in with_policy if r.inert),
            entity_types_configured=len(types),
            entity_types_available=_pii_entity_types_available(),
        )
        return rows, census, True, notes

    # ── surface 2: is prompt/response content captured at all ─────────────────

    def _content_capture_surface(self) -> Tuple[ContentCaptureState, Optional[str], List[str]]:
        """(state, cloudwatch_log_group, notes). The log group feeds surface 3."""
        try:
            resp = self._bedrock_client().get_model_invocation_logging_configuration()
        except (ClientError, BotoCoreError) as exc:
            logger.info(
                "bedrock:GetModelInvocationLoggingConfiguration failed in %s: %s",
                self.region, mask_account_id(mask_arn_in_text(str(exc))),
            )
            return (
                ContentCaptureState(measured=False, read_error_code=_error_code(exc)),
                None,
                [f"Invocation-logging configuration unreadable ({_error_code(exc)})."],
            )

        # Not configured => HTTP 200 with no `loggingConfig`. That is an ANSWER, so
        # measured stays True and `logging_configured` records the absence.
        cfg = resp.get("loggingConfig") or {}
        cw = cfg.get("cloudWatchConfig") or {}
        s3 = cfg.get("s3Config") or {}
        destinations: List[str] = []
        if cw.get("logGroupName"):
            destinations.append("cloudwatch-logs")
        if s3.get("bucketName"):
            destinations.append("s3")

        notes: List[str] = []
        text_on = bool(cfg.get("textDataDeliveryEnabled"))
        if cfg and not text_on:
            notes.append(
                "Invocation logging is on but text delivery is off, so prompt and completion "
                "bodies are not retained — the logged-content redaction surface has nothing to "
                "protect."
            )
        return (
            ContentCaptureState(
                measured=True,
                logging_configured=bool(cfg),
                text_delivery_enabled=text_on,
                destinations=destinations,
                log_group_present=bool(cw.get("logGroupName")),
            ),
            # Deliberately not returned on the response model. The log group NAME is
            # not sensitive, but the bucket name is (it embeds the account id), and
            # publishing one destination identifier and not the other invites the
            # next person to add the other. Neither is a posture fact.
            cw.get("logGroupName"),
            notes,
        )

    # ── surface 3: is the logged content actually masked ──────────────────────

    def _redaction_surface(
        self, log_group: Optional[str], destinations: List[str], capture_measured: bool
    ) -> Tuple[LoggedContentRedactionState, bool, List[str]]:
        """(state, measured, notes) for the CloudWatch Logs data protection policy."""
        # S3 has no data-protection-policy equivalent, so that copy of the content
        # is outside this mechanism whatever the policy says. Stated whenever S3 is
        # a destination, independently of whether the policy read succeeds.
        no_mechanism = ["s3"] if "s3" in destinations else []

        # This surface is DOWNSTREAM of the capture read: the log group to check
        # comes from the invocation-logging config. When that read was denied,
        # `log_group` is None because we could not look, which is a different fact
        # from a configured absence of a CloudWatch destination — and the arm below
        # would publish it as the latter, reporting measured=True off the back of a
        # denial. One unknown must not cascade into a second measurement.
        if not capture_measured:
            return (
                LoggedContentRedactionState(
                    measured=False,
                    read_error_code="LoggingConfigurationUnreadable",
                    destinations_without_policy_mechanism=no_mechanism,
                ),
                False,
                ["The invocation-logging destination could not be read, so whether logged "
                 "content is masked is unmeasured."],
            )

        if not log_group:
            return (
                LoggedContentRedactionState(
                    measured=True,
                    log_group_checked=False,
                    policy_present=None,
                    destinations_without_policy_mechanism=no_mechanism,
                ),
                True,
                ["No CloudWatch Logs destination is configured, so there is no log-group data "
                 "protection policy to read."],
            )

        try:
            resp = self._logs_client().get_data_protection_policy(logGroupIdentifier=log_group)
        except (ClientError, BotoCoreError) as exc:
            code = _error_code(exc)
            logger.info(
                "logs:GetDataProtectionPolicy failed for the invocation log group: %s",
                mask_account_id(mask_arn_in_text(str(exc))),
            )
            # ResourceNotFoundException is a MISSING GROUP, which is a different fact
            # from the group having no policy — and it is not an absence of a control.
            note = (
                "The configured invocation log group does not exist, so no data protection "
                "policy can be read from it."
                if code == "ResourceNotFoundException"
                else f"Log-group data protection policy unreadable ({code})."
            )
            return (
                LoggedContentRedactionState(
                    measured=False, read_error_code=code, log_group_checked=True,
                    destinations_without_policy_mechanism=no_mechanism,
                ),
                False,
                [note],
            )

        doc_raw = resp.get("policyDocument")
        notes: List[str] = []
        if not doc_raw:
            # HTTP 200 with an empty body is this API's confirmation of absence.
            return (
                LoggedContentRedactionState(
                    measured=True, log_group_checked=True, policy_present=False,
                    deidentify=False, audit_only=False, managed_identifier_count=0,
                    statement_count=0,
                    destinations_without_policy_mechanism=no_mechanism,
                ),
                True,
                ["The invocation log group has no data protection policy, so nothing masks "
                 "personal data in retained prompts and completions."],
            )

        identifiers: set[str] = set()
        has_deidentify = has_audit = False
        statements: List[dict] = []
        try:
            doc = json.loads(doc_raw)
            statements = [s for s in (doc.get("Statement") or []) if isinstance(s, dict)]
        except (ValueError, TypeError, AttributeError) as exc:
            # A policy we cannot parse is UNMEASURED, not an absent control.
            logger.info("Data protection policy document unparseable: %s", type(exc).__name__)
            return (
                LoggedContentRedactionState(
                    measured=False, read_error_code="UnparseablePolicyDocument",
                    log_group_checked=True, policy_present=True,
                    destinations_without_policy_mechanism=no_mechanism,
                ),
                False,
                ["A data protection policy is attached but its document could not be parsed, "
                 "so whether it masks or only audits is unmeasured."],
            )

        for st in statements:
            ops = st.get("Operation") or {}
            if isinstance(ops, dict):
                if "Deidentify" in ops:
                    has_deidentify = True
                if "Audit" in ops:
                    has_audit = True
            for ident in st.get("DataIdentifier") or []:
                # Managed identifiers are ARN-shaped AWS catalogue constants
                # (arn:aws:dataprotection::aws:data-identifier/Ssn-US). Reduced to
                # the trailing name so nothing ARN-shaped reaches the count, and the
                # names themselves are never published — only how many.
                identifiers.add(str(ident).rsplit("/", 1)[-1])

        audit_only = has_audit and not has_deidentify
        if audit_only:
            notes.append(
                "The invocation log group's data protection policy only AUDITS: personal data "
                "is detected and reported, and left unmasked in the retained logs."
            )
        if no_mechanism:
            notes.append(
                "Invocation logs are also delivered to S3, which has no data-protection-policy "
                "equivalent — that copy is not masked by this control."
            )
        return (
            LoggedContentRedactionState(
                measured=True,
                log_group_checked=True,
                policy_present=True,
                deidentify=has_deidentify,
                audit_only=audit_only,
                managed_identifier_count=len(identifiers),
                statement_count=len(statements),
                destinations_without_policy_mechanism=no_mechanism,
            ),
            True,
            notes,
        )

    # ── assembly ──────────────────────────────────────────────────────────────

    def _fetch_posture(self) -> PiiControlPostureResponse:
        rows, census, guardrails_measured, g_notes = self._guardrail_surface()
        capture, log_group, c_notes = self._content_capture_surface()
        redaction, redaction_measured, r_notes = self._redaction_surface(
            log_group, capture.destinations or [], capture.measured
        )

        surfaces = [
            ("guardrail PII configuration", guardrails_measured),
            ("content capture", capture.measured),
            ("logged-content redaction", redaction_measured),
        ]
        measured = sum(1 for _n, ok in surfaces if ok)
        unread = [n for n, ok in surfaces if not ok]

        notes = list(g_notes) + list(c_notes) + list(r_notes)

        # The headline honesty statement, and the reason this endpoint exists. A
        # configured guardrail enforces nothing until it is attached to something,
        # and attachment is measured elsewhere (GetAgent.guardrailConfiguration in
        # govern_fleet_service). Saying so in the payload keeps a consumer from
        # rendering with_pii_policy as fleet protection.
        if census and census.with_pii_policy:
            notes.append(
                "Configuration only: these guardrails CONFIGURE PII policies. Whether any is "
                "attached to an agent is a separate measurement (per-agent guardrail "
                "attachment) and is not asserted here."
            )
        if census and census.inert_count:
            notes.append(
                f"{census.inert_count} guardrail(s) configure a sensitive-information policy "
                "that cannot fire (every action NONE, or every entity disabled on both input "
                "and output)."
            )

        if measured == 0:
            notes.insert(0, "Every PII-posture surface was unavailable or not permitted.")
        elif unread:
            notes.insert(
                0,
                f"{len(unread)} of {len(surfaces)} surfaces could not be read: "
                + ", ".join(unread) + ".",
            )

        return PiiControlPostureResponse(
            guardrail_census=census,
            guardrails=rows,
            content_capture=capture,
            logged_content_redaction=redaction,
            region=self.region,
            live=measured > 0,
            surfaces_measured=measured,
            surfaces_total=len(surfaces),
            source="bedrock-guardrails+bedrock-logging-config+cloudwatch-logs-data-protection",
            note=" ".join(notes) if notes else None,
        )
