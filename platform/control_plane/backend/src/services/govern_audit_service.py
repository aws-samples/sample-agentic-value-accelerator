"""Govern Audit service — DynamoDB-backed, append-only audit log.

Storage scheme (single-table):
    pk = "AUDIT"            sk = "<ts_iso>#<id>"   -> one audit event

All events share a single partition ("AUDIT") with a sortable sk of
"<timestamp>#<id>", so a Query returns them newest-first without a scan. The log
is append-only: create + list/get only (no update/delete) — it is an
examiner-facing system-of-record.

Mirrors the DDB shape/serialization used by OperatingModelService for
consistency across the control plane.

Two provenance facts a caller of this service needs and cannot infer:

  * `list()` returns a bare list and CANNOT say whether it came from the table or
    from `_mem`. `list_feed()` returns the same events wrapped in an AuditEventFeed
    carrying `live` / `source` / `note` + the three bucket counts. Anything that
    badges liveness must use the feed.
  * A seeded event is not a measurement. `is_seeded_event()` reads the AI Ops demo
    seeder's own marker vocabulary (see the block above AuditEventFeed) so the feed
    can report how many of the returned events were planted.
"""

from __future__ import annotations

import json
import logging
import time
from datetime import datetime, timedelta
from decimal import Decimal
from typing import Dict, List, Optional

import boto3
from boto3.dynamodb.conditions import Key
from botocore.exceptions import ClientError
from pydantic import BaseModel, Field

from core.security_utils import mask_aws_error
from core.ttl_cache import get_or_load, invalidate_prefix
from core import aws_clients
from core import region_config
from models.govern_audit import AuditCategory, AuditEvent, AuditEventCreate, AuditSeverity
from models.govern_control_audit import ControlActionRecord

logger = logging.getLogger(__name__)


class AuditEventReadUnavailable(Exception):
    """The audit store could not be read, so whether the event exists is UNKNOWN.

    A SEPARATE EXCEPTION RATHER THAN A NONE, because the two states it separates had been
    collapsed and the collapse was published as a fact. `GovernAuditService.get` returned
    None on a failed read, and the route turns None into `404 "Audit event not found"` - so
    an unreadable table asserted the non-existence of an audit record to a caller who was
    asking because they needed to know whether it existed.

    404 is the wrong code for this and 503 is the right one: the first is a statement about
    the resource, the second about the server. That distinction is the entire fix, and it is
    the direction document's §6 obligation 1 applied to a single-item read - *"a failure to
    EVALUATE must never render as 'nothing to do'"*.

    Carries the id and the underlying error so the route can name both without re-reading.
    """

    def __init__(self, event_id: str, cause: BaseException):
        self.event_id = event_id
        self.cause = cause
        super().__init__(
            f"the audit store could not be read, so whether event {event_id!r} exists is "
            f"UNKNOWN (not absent): {type(cause).__name__}"
        )

# How long a failed DynamoDB call keeps this service on its in-memory buffer before
# the next call is allowed to re-probe the table. Same tradeoff, and the same value,
# as govern_operations_service._TABLE_RETRY_COOLDOWN_SECONDS:
#
#   0s (re-probe every call) is what the audit path must NOT do - a failing PutItem
#   costs ~15ms plus botocore retries, and seeding thousands of events one at a time
#   against a table that genuinely is not provisioned is pathologically slow.
#
#   Infinity (the previous behaviour: a one-way latch, set False and never reset)
#   means one throttled PutItem sends every later event in the process to a buffer
#   that dies on restart, while the API keeps answering 200. That is silent loss of
#   the examiner-facing system of record.
#
# 60s keeps the absent-table cost at about one failed call per minute and bounds how
# much of the audit log a transient failure can divert.
_TABLE_RETRY_COOLDOWN_SECONDS = 60


def _event_dt(e) -> datetime:
    """Best-effort parse of an audit event ts (datetime or 'YYYY-MM-DD HH:mm')."""
    ts = getattr(e, "ts", None)
    if isinstance(ts, datetime):
        return ts
    if isinstance(ts, str):
        for fmt in ("%Y-%m-%dT%H:%M:%S.%f", "%Y-%m-%dT%H:%M:%S", "%Y-%m-%d %H:%M:%S", "%Y-%m-%d %H:%M", "%Y-%m-%d"):
            try:
                return datetime.strptime(ts[:26] if "." in ts else ts, fmt)
            except ValueError:
                continue
    return datetime.min


def _to_ddb(value):
    if isinstance(value, float):
        return Decimal(str(value))
    if isinstance(value, dict):
        return {k: _to_ddb(v) for k, v in value.items()}
    if isinstance(value, list):
        return [_to_ddb(v) for v in value]
    if isinstance(value, datetime):
        return value.isoformat()
    return value


def _from_ddb(value):
    if isinstance(value, Decimal):
        return float(value) if value % 1 else int(value)
    if isinstance(value, dict):
        return {k: _from_ddb(v) for k, v in value.items()}
    if isinstance(value, list):
        return [_from_ddb(v) for v in value]
    return value


# ---------------------------------------------------------------------------
# Seeded-event provenance — ONE marker vocabulary, shared with the AI Ops seeder
#
# scripts/demo/seed_ai_ops_demo.py marks every row it writes TWICE: the human-visible
# field carries the "[DEMO] " prefix, and the literal token "AVA-DEMO-SEED:<slug>" lands
# in a free-text field of the record — incidents put it in a `tags` entry, changes in
# `notes`, SLA targets in `description`. The frontend reads those same two markers in
# components/govern/operations/incidentProvenance.ts.
#
# An AuditEvent has no `tags` list, so a seeded audit event takes the FREE-TEXT arm of
# that same scheme, exactly as changes and SLA targets do: the marker goes in
# `decision_context` and `summary` is the human-visible field that carries the prefix.
# Deliberately not a second vocabulary — the token, the prefix and the slug shape are
# the seeder's, so one teardown grep finds all of it.
#
# BOTH markers are required, because `decision_context` is a field this repo also QUOTES
# INTO. The attestation route copies an attestation's `notes` there verbatim, so a
# seeded note makes a GENUINE audit record carry the token. See `is_seeded_event` for the
# 16 rows this misclassified and the measurement that caught it.
#
# WHY THIS EXISTS. `live: true` is the backend's honest answer about the TRANSPORT: the
# table was reachable and it answered. It is not an answer to "is this row a measurement
# of my estate". POST /govern/graduation/seed writes thousands of dated APPROVAL events
# that came back from this API indistinguishable from recorded ones, so every surface
# computing off the audit log was presenting seeded decisions under a Live badge.
# ---------------------------------------------------------------------------

DEMO_SEED_MARKER = "AVA-DEMO-SEED"
DEMO_TITLE_PREFIX = "[DEMO] "

# The `created_by` literal the demo seeders write. Recognised as the WEAKEST of the three
# signals and only as a fallback: rows already sitting in a live table were written before
# the marker above existed, and they are seeded whether or not this code can see a marker.
# `core.rbac.audit_actor` resolves a token claim, then the x-user-email header, then
# "unknown" — it never produces this literal — so the false-positive surface is a dev
# caller who sets the header to exactly "seed", which is the safe direction to be wrong in.
SEED_ATTRIBUTION = "seed"

# Free-text fields a marker may legitimately be carried in, mirroring `marked_slug`'s
# haystack in seed_ai_ops_demo.py. `decision_context` is where this repo WRITES it; the
# others are read so a marker is still found if a future seeder picks a different field.
_MARKER_FIELDS = ("decision_context", "evidence", "summary", "action")


def seed_marker(slug: str) -> str:
    """The token a seeder embeds in an audit event's free text, e.g. `[AVA-DEMO-SEED:x]`.

    Bracketed because this is the free-text arm of the scheme (changes -> `notes`, SLA
    targets -> `description` are bracketed for the same reason); the incident arm is an
    unbracketed `tags` entry. `slug` must be alnum/`-`/`_` so the seeder's slug parser
    can read it back out.
    """
    return f"[{DEMO_SEED_MARKER}:{slug}]"


def is_seeded_event(e) -> bool:
    """Is this audit event seeded demo data rather than something that happened?

    REQUIRES BOTH MARKERS, and the ANY-one-signal rule that used to be here was wrong in
    a way that was measured on this table. The reasoning for ANY was that withholding a
    Live badge is the conservative direction, so a row that looks seeded by any measure
    should not count as a measurement. That is sound for a row a seeder wrote. It is not
    sound for a row that merely QUOTES one.

    THE 16 ROWS. `PUT /govern/compliance/.../attestation` composes
    `decision_context` by quoting the attestation's own `notes` and `owner` (see
    `_emit_compliance_audit`'s caller in api/routes/govern_compliance.py), and the demo
    seeder writes the token INTO those notes. So 16 genuine `attestation-update`
    records - real evidence of writes that really happened - carried the token in
    `decision_context` while carrying no `[DEMO] ` prefix, because the route composes
    that summary itself. Measured live on 2026-10-26: the feed reported
    `seeded=20, measured=1` over 21 rows when the truth is `seeded=4, measured=17`. A
    token-only rule marked 16 real audit records as plants, and the Demo badge then
    attributed all 20 to the graduation backfill.

    So the rule is the seeder's own: the human-visible field carries the prefix AND a
    free-text field carries the token. This is the same rule
    `components/govern/operations/alertRuleProvenance.ts` already applies, for the same
    reason and against the same 16 rows, and the same rule the TEARDOWN uses
    (`marked_slug` in scripts/demo/seed_ai_ops_demo.py) - which matters more than the
    badge: a token-only teardown would have DELETED those 16 real records. Teardown and
    this classifier now agree about every row, which they did not before.

    Neither marker alone is sufficient, and each fails in its own direction: the token
    alone is quotable (the 16 rows), and the prefix alone is user-editable free text that
    any caller can type into a summary.

    `created_by == "seed"` survives as an independent third signal, NOT as a third
    marker-equivalent. It is the literal the demo seeders pass, `core.rbac.audit_actor`
    can never produce it, and rows written before the marker scheme existed are seeded
    whether or not a marker is visible. Genuine attestation rows carry the actor's email
    here, so it does not readmit them.
    """
    if (getattr(e, "created_by", None) or "") == SEED_ATTRIBUTION:
        return True
    # The human-visible half. Checked first because it is the cheap half and the one a
    # quoted note cannot forge.
    if not (getattr(e, "summary", None) or "").startswith(DEMO_TITLE_PREFIX):
        return False
    return any(
        value and f"{DEMO_SEED_MARKER}:" in str(value)
        for value in (getattr(e, field, None) for field in _MARKER_FIELDS)
    )


class AuditEventFeed(BaseModel):
    """The audit events PLUS the provenance of the read that produced them.

    `GET /govern/audit/events` returns a BARE LIST, so a caller's only available test for
    liveness was "did the call return" — and `_list_feed_impl` serves the in-memory buffer
    at HTTP 200 when DynamoDB throws. Measured symptom: three reloads of /govern/audit over
    an unchanged data state badged Demo, then Live, then Live. The service already knew
    which arm it had taken and threw that away at the return statement.

    THREE BUCKETS, NEVER TWO: `seeded + measured == total`, and every count here describes
    THIS RESPONSE rather than the store — `total` is how many events are in `events`, not a
    claim about how many the log holds. `truncated` is what turns that into a floor.

    The split that matters, and the half that gets forgotten:
      * read failed      -> live=False, source="memory", note names it. A count of 0 here
                            is "nothing buffered", NOT "the log is empty".
      * read succeeded,
        zero rows        -> live=True, source="dynamodb", total=0, and the note says the
                            zero is measured. An empty live read is a real 0 and must
                            render as one, never as a degrade.
    """

    events: List[AuditEvent] = Field(default_factory=list)
    total: int = Field(
        0,
        description=(
            "Events in THIS response. A floor rather than a total when `truncated` is "
            "true; never a claim about the store's size."
        ),
    )
    seeded: int = Field(
        0,
        description=(
            "How many of `events` carry the demo seed marker (see is_seeded_event). "
            "A surface badging liveness wants `live && seeded == 0`."
        ),
    )
    measured: int = Field(
        0, description="total - seeded: events with no seed marker on them.",
    )
    truncated: bool = Field(
        False,
        description=(
            "True when the store held more than this page, so `total` is a floor. "
            "Category filtering is applied AFTER the page cap, so a filtered count is a "
            "floor too whenever this is true."
        ),
    )
    live: bool = Field(
        False,
        description=(
            "True only when the DynamoDB read SUCCEEDED. It is a statement about the "
            "read, not about the row count and not about the rows' provenance."
        ),
    )
    source: str = Field(
        "dynamodb", description="What was actually read: dynamodb | memory | not-configured",
    )
    note: Optional[str] = Field(
        None, description="Plain-language caveat: why live is False, or why a zero is measured.",
    )

    @classmethod
    def build(
        cls,
        events: List[AuditEvent],
        *,
        live: bool,
        source: str,
        note: Optional[str] = None,
        truncated: bool = False,
    ) -> "AuditEventFeed":
        """Count the three buckets off one list so they cannot disagree."""
        seeded = sum(1 for e in events if is_seeded_event(e))
        return cls(
            events=events,
            total=len(events),
            seeded=seeded,
            measured=len(events) - seeded,
            truncated=truncated,
            live=live,
            source=source,
            note=note,
        )


class GovernAuditService:
    PK = "AUDIT"

    # TTLs for cached data (in seconds)
    _TTL_LIST = 60  # List results change frequently (events appended)
    _TTL_QUERY = 60  # Query results for agreement rate, signals
    _TTL_COUNT = 60  # Count results for SR 26-2 evidence

    # Ephemeral in-memory audit buffer used when the audit table isn't provisioned
    # (e.g. running locally without the DynamoDB backend). The audit log is the hub
    # the governance signals compute off — seeded/enforcement/A2A events land here
    # so graduation signals, SR 26-2 evidence, and the audit feed all still work
    # table-free. Not durable across restarts. Class-level so it's shared across the
    # lazy-singleton services.
    _mem: List[AuditEvent] = []
    _MEM_CAP = 50000  # bound the buffer so a long-running local process can't grow unbounded
    # Tri-state cache of table availability: None=unknown, True=live, False=the last
    # call failed. Once we learn the table is unavailable we skip the boto3 round-trip
    # entirely — a failing PutItem per event is ~15ms, which makes seeding thousands of
    # events pathologically slow. Class-level so it's shared across services.
    #
    # False is a TEMPORARY state, not a latch: _table_failed_at records when it was set
    # and the next call after _TABLE_RETRY_COOLDOWN_SECONDS re-probes the table. A
    # throttle, a brief network partition, or a table created after this process
    # started therefore heals on its own. It used to be permanent, which meant one bad
    # PutItem quietly downgraded the whole audit log - the append-only examiner record -
    # to an in-memory buffer for the process lifetime.
    _table_ok: Optional[bool] = None
    _table_failed_at: Optional[float] = None

    def __init__(self, table_name: str, region: str | None = None):
        region = region or region_config.control_region()
        self.table_name = table_name
        self.region = region
        self._dynamodb = aws_clients.resource("dynamodb", region)
        self.table = self._dynamodb.Table(table_name)

    # --- Table availability (temporary degrade, not a latch) ----------------

    @classmethod
    def _table_available(cls) -> bool:
        """Whether a DynamoDB call should be attempted right now.

        Only False during the cool-off window after a failure. Monotonic clock so a
        wall-clock adjustment cannot extend or skip the window.
        """
        if cls._table_ok is not False:
            return True
        if cls._table_failed_at is None:
            return True
        return (time.monotonic() - cls._table_failed_at) >= _TABLE_RETRY_COOLDOWN_SECONDS

    @classmethod
    def _mark_table_ok(cls) -> None:
        """Record that the table answered - clears any pending cool-off."""
        cls._table_ok = True
        cls._table_failed_at = None

    @classmethod
    def _mark_table_failed(cls) -> None:
        """Record a failure and start the cool-off before the next probe."""
        cls._table_ok = False
        cls._table_failed_at = time.monotonic()

    # --- DDB shape ---------------------------------------------------------

    def _sk(self, ts: datetime, event_id: str) -> str:
        return f"{ts.isoformat()}#{event_id}"

    def _to_item(self, e: AuditEvent) -> dict:
        body = e.model_dump(mode="json")
        return _to_ddb({
            "pk": self.PK,
            "sk": self._sk(e.ts, e.id),
            "id": e.id,
            "ts": body["ts"],
            "category": e.category.value,
            "severity": e.severity.value,
            "data": json.dumps(body),
        })

    def _from_item(self, item: dict) -> AuditEvent:
        body = _from_ddb(json.loads(item["data"]))
        return AuditEvent.model_validate(body)

    # --- Append-only CRUD --------------------------------------------------

    def append(
        self,
        req: AuditEventCreate,
        created_by: Optional[str] = None,
        ts: Optional[datetime] = None,
        control_action: Optional[ControlActionRecord] = None,
    ) -> AuditEvent:
        """Append one event. Returns the event; never raises on a storage failure.

        `control_action` is the structured fleet-control record, and it is a KEYWORD here
        rather than a field on `req` for a privilege reason spelled out on the field itself
        in models/govern_audit.py: `AuditEventCreate` is the body of an OPERATOR-gated POST
        route, and a record of an ADMIN-only containment action must not be client
        -suppliable. Routing it through this parameter means only server code can set it.
        """
        # `ts` lets callers backdate an event (e.g. seeding a historical roster);
        # when omitted the model's default_factory stamps it at "now".
        fields = req.model_dump(exclude_none=False)
        if ts is not None:
            fields["ts"] = ts
        e = AuditEvent(**fields, created_by=created_by, control_action=control_action)
        # Skip the (slow, failing) boto3 call while a recent failure is still cooling
        # off; _table_available() lets the next append after the cool-off try again.
        if not self._table_available():
            self._buffer(e)
            self._invalidate_caches()
            return e
        try:
            self.table.put_item(Item=self._to_item(e))
            self._mark_table_ok()
        except Exception as ex:
            # Table not provisioned (local / no DynamoDB backend), throttled, or denied:
            # buffer in memory so the audit hub still feeds the compute-on-read
            # differentiators. Logged at warning because a buffered audit event is a
            # record that will not be there for an examiner after the next restart.
            self._mark_table_failed()
            logger.warning(
                "Audit event %s buffered in memory: put_item on '%s' (%s) failed (%s); "
                "retrying the table in ~%ss.",
                e.id, self.table_name, self.region, mask_aws_error(str(ex)),
                _TABLE_RETRY_COOLDOWN_SECONDS,
            )
            self._buffer(e)
        self._invalidate_caches()
        return e

    def _invalidate_caches(self) -> None:
        """Invalidate audit-related caches after a write operation.

        PREFIX, not exact. The list cache is keyed `audit:list:<table>:<category>:<limit>`,
        so `invalidate("audit:list:<table>")` matched none of those keys and popped nothing
        - invalidate() matches the key EXACTLY and fails silently (core/ttl_cache.py). This
        was a no-op pretending to be cache maintenance: a just-appended event stayed absent
        from the feed, and from the seeded/measured counts computed off it, until the 60s
        TTL expired on its own.

        Query/count caches are deliberately left to their own 60s TTL: their keys embed
        agent/severity/window combinations whose staleness is bounded and which the
        graduation seed appends to thousands of times in a row.
        """
        invalidate_prefix(f"audit:list:{self.table_name}")

    # --- Cache provenance -----------------------------------------------------

    @staticmethod
    def _degrade_flag() -> Dict[str, bool]:
        """A fresh flag the read impls stamp when they fall back to the buffer.

        For the query/count paths, whose return values (an int, a dict, a bare list) cannot
        carry their own provenance. The list path no longer needs it: `_list_feed_impl`
        returns an AuditEventFeed that states `live` itself, so `should_cache=lambda r:
        r.live` reads the same fact off the payload.

        Every cached read here has to answer one question before it is stored: did this
        value come from the table, or from the in-memory buffer? A buffer-served value
        cached for the TTL means the table can recover and no request is able to refresh
        it - the exact "one transient failure degrades the endpoint for a whole TTL" bug
        the retry cool-off above was added to prevent, reintroduced one layer up.

        Two properties matter:

          - It tests PROVENANCE, not the value. `bool(result)` would refuse to cache a
            legitimately empty list, a count of 0, or an agent with no events, and would
            re-query DynamoDB on every request for those - while conflating "measured
            empty" with "degraded". A measured zero from a reachable table is live data
            and must cache.
          - It is closure-local, not the class-level _table_ok. _table_ok is shared by
            every instance and every call path; an append failing between this loader
            returning and the predicate being evaluated would flip it and suppress
            caching of a value that genuinely came from the table (and the reverse: a
            successful append would let a buffer-served value be cached). The dict is
            written only by the load it belongs to, so it cannot be wrong about it.
        """
        return {"table_read_failed": False}

    def _buffered_shadow(self, events: List[AuditEvent]) -> List[AuditEvent]:
        """Buffered events missing from `events` (which came from the table).

        This closes the hazard the retry cool-off opens. An event appended while
        DynamoDB was unavailable lands in _mem; the moment the table answers again every
        read path switches to the table arm, and that event silently vanishes from the
        audit feed and from the signals computed off it - even though it was never
        written anywhere durable. Under the old permanent latch the buffer stayed
        visible for the process lifetime, so recovery could not lose it; now it can.

        Matching on id cannot double-count: append() either puts OR buffers, never both,
        so _mem holds exactly the events that are not in the table.
        """
        if not type(self)._mem:
            return []
        seen = {e.id for e in events}
        return [e for e in type(self)._mem if e.id not in seen]

    def _buffer(self, e: AuditEvent) -> None:
        type(self)._mem.append(e)
        if len(type(self)._mem) > self._MEM_CAP:
            del type(self)._mem[: len(type(self)._mem) - self._MEM_CAP]

    def _from_buffer(self, event_id: str) -> Optional[AuditEvent]:
        """Look an event up in the in-memory buffer."""
        return next((e for e in type(self)._mem if e.id == event_id), None)

    def was_buffered(self, event_id: str) -> bool:
        """Did this event FAIL to reach DynamoDB and land in the in-memory buffer?

        The public, non-racy answer to "is my just-appended event durable". `append()`
        either puts OR buffers and never both - which is the same invariant
        `_buffered_shadow` relies on - so the event's presence in `_mem` is exactly
        equivalent to its absence from the table.

        WHY NOT JUST READ `_table_ok`. Because it is wrong for this question, for the
        reason `_degrade_flag` already documents at length: `_table_ok` is CLASS-level and
        shared by every instance and every call path, so any other request's append or
        read between the caller's append and its check will flip it. A caller would then be
        told its own durable write was buffered, or - far worse on an audit path - that its
        buffered write was durable. Event ids are uuid4-derived and unique, so this
        predicate is about one specific event and nothing else can perturb it.
        """
        return self._from_buffer(event_id) is not None

    def get(self, event_id: str, ts: Optional[str] = None) -> Optional[AuditEvent]:
        """One event, or None when the store ANSWERED and does not hold it.

        RAISES `AuditEventReadUnavailable` WHEN THE READ ITSELF FAILED, and that is the
        whole point of this signature. It used to return None in that case, and the route
        turns None into `404 "Audit event not found"` - so a failed DynamoDB read became a
        POSITIVE CLAIM THAT THE EVENT DOES NOT EXIST, on the audit log, to whoever was
        asking precisely because they needed to know whether it did.

        That is the defect the direction document's §6 obligation 1 names: *"no
        `except: return []` on a path whose emptiness is read as a verdict."* Here it was
        worse than an empty list, because 404 is not an empty answer - it is an assertion.
        `list_feed()` twenty lines below has carried the honest contract all along (`live`
        is about the READ, never the row count); this method simply never got it.

        The buffer fallback is KEPT and is not the problem: during a table outage an event
        may legitimately live only in memory, so a buffer HIT after a failed read is a real
        event and is returned. Only a buffer MISS after a failed read is unanswerable, and
        that is what now raises.
        """
        # When ts is known, do a direct GetItem; otherwise fall back to a
        # bounded query filtering by id (id is embedded in the sk).
        try:
            if ts:
                resp = self.table.get_item(Key={"pk": self.PK, "sk": f"{ts}#{event_id}"})
                self._mark_table_ok()
                item = resp.get("Item")
                if item:
                    return self._from_item(item)
                # The table ANSWERED and holds no such key, so a buffer miss here is a
                # MEASURED absence and None is the honest answer.
                return self._from_buffer(event_id)
            resp = self.table.query(
                KeyConditionExpression=Key("pk").eq(self.PK),
                ScanIndexForward=False,
            )
            # A successful read clears the cool-off, so the next append writes to the
            # table instead of waiting out its own timer.
            self._mark_table_ok()
        except Exception as exc:  # noqa: BLE001 - any read failure is the same unknown
            self._mark_table_failed()
            buffered = self._from_buffer(event_id)
            if buffered is not None:
                # Real event, held only in memory because the table is down. Returning it
                # is correct; the caller gets the record it asked for.
                return buffered
            logger.warning(
                "audit event read failed and the buffer does not hold it id=%s",
                event_id,
                exc_info=True,
            )
            raise AuditEventReadUnavailable(event_id, exc) from exc
        for item in resp.get("Items", []):
            if item.get("id") == event_id:
                return self._from_item(item)
        # A miss against a healthy table is not proof the event does not exist: it may
        # have been buffered during an outage and never written (see _buffered_shadow).
        # Returning None here made a real event 404 the instant the table recovered.
        return self._from_buffer(event_id)

    def list(
        self,
        category: Optional[AuditCategory] = None,
        limit: int = 200,
    ) -> List[AuditEvent]:
        """The events only, as a bare list.

        Kept at this shape on purpose: `GET /govern/audit/events` publishes a bare list and
        callers on the wire already parse it. Everything that needs to know WHERE the list
        came from calls list_feed() instead — a caller of this method cannot tell a read
        from a fallback, which is the whole defect AuditEventFeed exists to close.
        """
        return self.list_feed(category=category, limit=limit).events

    def list_feed(
        self,
        category: Optional[AuditCategory] = None,
        limit: int = 200,
    ) -> AuditEventFeed:
        """The events plus the honest-degrade triple for the read that produced them."""
        cat_key = category.value if category else "all"
        cache_key = f"audit:list:{self.table_name}:{cat_key}:{limit}"
        # `r.live` is the same provenance predicate _degrade_flag() describes, read off the
        # payload instead of a closure: this loader STAMPS its provenance, so there is no
        # second place for the two to disagree. (The query/count paths below still need the
        # closure dict — an int or a plain list cannot carry its own provenance.) Without
        # should_cache, get_or_load stores whatever the loader returned
        # (core/ttl_cache.py:83), so a buffer-served list would be pinned for the whole TTL
        # even after DynamoDB recovered. Note what is NOT tested: `bool(r.events)`. A
        # measured-empty log is live data and must cache.
        result, _ = get_or_load(
            cache_key, self._TTL_LIST,
            lambda: self._list_feed_impl(category, limit),
            should_cache=lambda r: r.live,
        )
        return result

    def _list_feed_impl(
        self,
        category: Optional[AuditCategory],
        limit: int,
    ) -> AuditEventFeed:
        cap = max(1, min(limit, 1000))
        for_cat = f" in category '{category.value}'" if category else ""
        # Only when there IS something buffered: "0 event(s) are held in memory" invites the
        # reader to believe an empty buffer is the same as an empty log, which is the exact
        # conflation the rest of this note exists to prevent.
        buffered = (
            f" {len(type(self)._mem)} event(s) are held in memory and lost on restart."
            if type(self)._mem else ""
        )

        # Before the read, because an unset table name is also why no call can be made, and
        # a DynamoDB failure note would name the wrong cause. Mirrors
        # GovernOperationsService._store_provenance's ordering.
        if not self.table_name:
            events = sorted(type(self)._mem, key=_event_dt, reverse=True)[:cap]
            if category:
                events = [e for e in events if e.category == category]
            return AuditEventFeed.build(
                events, live=False, source="not-configured",
                note=(
                    "Audit store not configured - set GOVERN_AUDIT_TABLE_NAME. These "
                    f"events were never written to any table.{buffered}"
                ),
            )

        query_kwargs = {
            "KeyConditionExpression": Key("pk").eq(self.PK),
            "ScanIndexForward": False,  # newest-first
            "Limit": cap,
        }
        try:
            resp = self.table.query(**query_kwargs)
            self._mark_table_ok()
        except Exception as e:
            # Table not provisioned (local / no DynamoDB backend), denied or throttled:
            # serve the in-memory buffer (newest-first) rather than 500-ing - but say so.
            # live=False is what stops the caller reading HTTP 200 as "the log answered".
            self._mark_table_failed()
            logger.info("Audit list served from in-memory buffer (%s)", mask_aws_error(str(e)))
            events = sorted(type(self)._mem, key=_event_dt, reverse=True)[:cap]
            if category:
                events = [e for e in events if e.category == category]
            return AuditEventFeed.build(
                events, live=False, source="memory",
                note=(
                    f"Audit store unreachable - the most recent DynamoDB query against "
                    f"'{self.table_name}' in {self.region} failed (commonly: not "
                    "provisioned in that region, access denied, or throttling; the error is "
                    "not distinguished here). These counts describe the in-memory buffer, "
                    "NOT the audit log, so a zero here is not a measured zero. The table is "
                    f"re-probed on the next read.{buffered}"
                ),
            )
        events = [self._from_item(i) for i in resp.get("Items", [])]
        # A page cut short by the server-side Limit (or by DynamoDB's own 1 MB page) leaves
        # LastEvaluatedKey set, which is the only honest way to say the count below is a
        # floor. The category filter is applied AFTER the cap - by design at control-plane
        # volume - so the floor caveat covers the filtered count too.
        truncated = bool(resp.get("LastEvaluatedKey"))
        # Union in anything still only in the buffer. The read itself succeeded, so this
        # result is NOT degraded and is safe to cache - the merge exists so recovery does
        # not hide unpersisted events, not because the table failed.
        shadow = self._buffered_shadow(events)
        if shadow:
            events = sorted(events + shadow, key=_event_dt, reverse=True)[:cap]
        if category:
            events = [e for e in events if e.category == category]

        notes: List[str] = []
        if truncated:
            notes.append(
                f"Read the newest {cap} rows of the audit log and the store holds more, so "
                "this count is a floor rather than a total."
            )
        elif not events:
            notes.append(
                f"No audit events{for_cat} in the log - a measured zero from a table that "
                "answered, not a failed lookup."
            )
        if shadow:
            notes.append(
                f"{len(shadow)} of these events were never written to '{self.table_name}' "
                "and will be lost on restart."
            )
        return AuditEventFeed.build(
            events, live=True, source="dynamodb", truncated=truncated,
            note=" ".join(notes) if notes else None,
        )

    # --- Query primitives (for earned-autonomy signals + SR 26-2 evidence) --

    def query_events(
        self,
        agent: Optional[str] = None,
        category: Optional[AuditCategory] = None,
        severity: Optional[AuditSeverity] = None,
        since_days: Optional[int] = None,
        scan_limit: int = 1000,
    ) -> List[AuditEvent]:
        """Filtered fetch: by agent, category, severity, and/or a trailing window.

        Note: filtering is applied client-side over a newest-first page (single
        partition, sortable sk) — fine at demo/control-plane volume. `since_days`
        filters on the event ts. This is the primitive earned-autonomy (agreement
        rate) and SR 26-2 (evidence-backed) evaluation both consume.
        """
        agent_key = agent or "all"
        cat_key = category.value if category else "all"
        sev_key = severity.value if severity else "all"
        days_key = str(since_days) if since_days is not None else "all"
        cache_key = f"audit:query:{self.table_name}:{agent_key}:{cat_key}:{sev_key}:{days_key}:{scan_limit}"
        # Provenance predicate, see _degrade_flag. This one matters most: the
        # earned-autonomy agreement rate and the SR 26-2 evidence counts are computed off
        # this result, so caching a buffer-served answer would freeze a governance
        # decision on incomplete data for the TTL.
        degraded = self._degrade_flag()
        result, _ = get_or_load(
            cache_key, self._TTL_QUERY,
            lambda: self._query_events_impl(
                agent, category, severity, since_days, scan_limit, degraded
            ),
            should_cache=lambda _r: not degraded["table_read_failed"],
        )
        return result

    def _query_events_impl(
        self,
        agent: Optional[str],
        category: Optional[AuditCategory],
        severity: Optional[AuditSeverity],
        since_days: Optional[int],
        scan_limit: int,
        degraded: Optional[Dict[str, bool]] = None,
    ) -> List[AuditEvent]:
        # Graceful when the audit table isn't provisioned (local / no DynamoDB backend): filter the
        # in-memory buffer instead of raising, so downstream compute-on-read
        # consumers (SR 26-2 evaluate, earned-autonomy signals) still see the
        # seeded/enforcement/A2A events.
        #
        # from_table drives WHERE the scan_limit applies: for the DynamoDB query
        # the Limit is applied server-side over the newest page (pre-filter, by
        # design at control-plane volume); for the in-memory buffer we filter
        # FIRST, then cap — otherwise a per-agent query over a large shared buffer
        # would only see its slice of the newest N events and undercount.
        from_table = False
        try:
            resp = self.table.query(
                KeyConditionExpression=Key("pk").eq(self.PK),
                ScanIndexForward=False,
                Limit=max(1, min(scan_limit, 5000)),
            )
            # Marked before parsing: the table answered, which is the only thing this
            # flag is about. A successful read here also clears a cool-off started by a
            # failed append, so the next append goes to the table.
            self._mark_table_ok()
            events = [self._from_item(i) for i in resp.get("Items", [])]
            from_table = True
            # Events buffered during an earlier outage are still real and still not
            # durable; the table answering must not make them disappear. Merging shifts
            # this to the filter-first/cap-after path below, because the server-side
            # Limit no longer describes the list we actually hold.
            shadow = self._buffered_shadow(events)
            if shadow:
                events = sorted(events + shadow, key=_event_dt, reverse=True)
                from_table = False
        except Exception:
            self._mark_table_failed()
            if degraded is not None:
                degraded["table_read_failed"] = True
            events = sorted(type(self)._mem, key=_event_dt, reverse=True)
        cutoff = None
        if since_days is not None:
            cutoff = datetime.utcnow() - timedelta(days=since_days)
        out: List[AuditEvent] = []
        for e in events:
            if agent and e.agent != agent:
                continue
            if category and e.category != category:
                continue
            if severity and e.severity != severity:
                continue
            if cutoff is not None and _event_dt(e) < cutoff:
                continue
            out.append(e)
        # Buffer path, and the merged path: cap AFTER filtering so per-agent counts
        # aren't truncated by unrelated agents' events crowding the newest page. Only an
        # unmerged table page is already capped server-side.
        if not from_table:
            out = out[: max(1, min(scan_limit, 5000))]
        return out

    def count_events(
        self,
        category: Optional[AuditCategory] = None,
        severity_min: Optional[AuditSeverity] = None,
        agent: Optional[str] = None,
        since_days: Optional[int] = None,
    ) -> int:
        """Count events matching filters — the primitive SR 26-2 evaluate() uses
        to resolve a control's windowed expectation (e.g. 'guardrail interventions
        in last 30d'). severity_min applies an ordered floor (low<medium<high<critical)."""
        cat_key = category.value if category else "all"
        sev_key = severity_min.value if severity_min else "all"
        agent_key = agent or "all"
        days_key = str(since_days) if since_days is not None else "all"
        cache_key = f"audit:count:{self.table_name}:{cat_key}:{sev_key}:{agent_key}:{days_key}"
        # Provenance predicate, see _degrade_flag. Note what is NOT used here: bool(result)
        # or result > 0. A control whose expectation is "0 guardrail breaches in 30d" is
        # SATISFIED by a measured 0, and refusing to cache that would re-scan DynamoDB on
        # every SR 26-2 evaluation while implying the store was broken.
        degraded = self._degrade_flag()
        result, _ = get_or_load(
            cache_key, self._TTL_COUNT,
            lambda: self._count_events_impl(category, severity_min, agent, since_days, degraded),
            should_cache=lambda _r: not degraded["table_read_failed"],
        )
        return result

    def _count_events_impl(
        self,
        category: Optional[AuditCategory],
        severity_min: Optional[AuditSeverity],
        agent: Optional[str],
        since_days: Optional[int],
        degraded: Optional[Dict[str, bool]] = None,
    ) -> int:
        order = {AuditSeverity.LOW: 0, AuditSeverity.MEDIUM: 1, AuditSeverity.HIGH: 2, AuditSeverity.CRITICAL: 3}
        floor = order.get(severity_min) if severity_min else None
        # The flag is threaded down because the count itself cannot show its provenance:
        # a 0 from a reachable table and a 0 from an empty buffer are the same integer.
        events = self._query_events_impl(
            agent=agent, category=category, severity=None, since_days=since_days,
            scan_limit=1000, degraded=degraded,
        )
        if floor is not None:
            events = [e for e in events if order.get(e.severity, 0) >= floor]
        return len(events)

    def count_by_action(
        self,
        agent: str,
        category: AuditCategory = AuditCategory.APPROVAL,
        since_days: Optional[int] = None,
    ) -> Dict[str, int]:
        """Count events for an agent bucketed by their `action` value.

        The agreement-rate numerator/denominator: e.g. {"approve": 12,
        "reject": 2, "escalate": 1, ...}. Empty dict if the agent has no events.
        """
        cat_key = category.value
        days_key = str(since_days) if since_days is not None else "all"
        cache_key = f"audit:count_by_action:{self.table_name}:{agent}:{cat_key}:{days_key}"
        # Provenance predicate, see _degrade_flag. An empty dict is the correct answer for
        # an agent with no approvals yet, so truthiness would permanently uncache exactly
        # the agents that are cheapest to serve and most often asked about.
        degraded = self._degrade_flag()
        result, _ = get_or_load(
            cache_key, self._TTL_COUNT,
            lambda: self._count_by_action_impl(agent, category, since_days, degraded),
            should_cache=lambda _r: not degraded["table_read_failed"],
        )
        return result

    def _count_by_action_impl(
        self,
        agent: str,
        category: AuditCategory,
        since_days: Optional[int],
        degraded: Optional[Dict[str, bool]] = None,
    ) -> Dict[str, int]:
        events = self._query_events_impl(
            agent=agent, category=category, severity=None, since_days=since_days,
            scan_limit=1000, degraded=degraded,
        )
        counts: Dict[str, int] = {}
        for e in events:
            key = (e.action or "").strip().lower()
            counts[key] = counts.get(key, 0) + 1
        return counts
